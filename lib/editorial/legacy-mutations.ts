import { prisma } from "@/lib/db/prisma";
import { getJournalDbSlugs } from "@/lib/editorial/editorial-board-data";
import { getStorageAdapter } from "@/lib/storage/adapter";
import { extractPublishedMediaObjectPath } from "@/lib/storage/media-url";
import { storageBuckets } from "@/lib/storage/paths";
import { normalizeOrcid } from "@/lib/utils/orcid";

export class LegacyArticleValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LegacyArticleValidationError";
  }
}

export type DirectLegacyArticleInput = {
  adminId: string;
  journalSlug: string;
  title: string;
  abstract?: string | null;
  keywords?: string[];
  volume: number;
  issue: number;
  year?: number;
  pageStart?: string | null;
  pageEnd?: string | null;
  doi?: string | null;
  coverImageUrl?: string | null;
  publishedAt?: Date | null;
  issueOrder?: number | null;
  manuscriptFile: {
    bucket: string;
    objectPath: string;
    originalFileName: string;
    sizeBytes: number;
    mimeType: string;
  };
  authors: Array<{
    fullName: string;
    email?: string | null;
    affiliation?: string | null;
    orcid?: string | null;
  }>;
};

export async function publishDirectLegacyArticle(
  input: DirectLegacyArticleInput,
) {
  const journal = await prisma.journal.findFirst({
    where: { slug: { in: getJournalDbSlugs(input.journalSlug) } },
  });

  if (!journal) {
    throw new LegacyArticleValidationError("Target journal not found.");
  }

  const pubYear = input.year ?? new Date().getFullYear();

  // Atomic Volume upsert
  const volume = await prisma.volume.upsert({
    where: {
      journalId_year_number: {
        journalId: journal.id,
        year: pubYear,
        number: input.volume,
      },
    },
    update: {},
    create: {
      journalId: journal.id,
      number: input.volume,
      year: pubYear,
    },
  });

  // Atomic Issue upsert
  const issue = await prisma.issue.upsert({
    where: {
      volumeId_number: {
        volumeId: volume.id,
        number: input.issue,
      },
    },
    update: {},
    create: {
      volumeId: volume.id,
      number: input.issue,
      isPublished: true,
      publishedAt: input.publishedAt ?? new Date(),
    },
  });

  const baseSlug =
    input.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, "")
      .slice(0, 40) || "article";

  const slug = `art-${baseSlug}-${Date.now().toString(36)}`;

  const occupiedArticles = await prisma.article.findMany({
    where: { issueId: issue.id },
    select: { issueOrder: true },
  });

  let finalOrder: number;
  if (input.issueOrder != null && input.issueOrder > 0) {
    const isTaken = occupiedArticles.some(
      (a) => a.issueOrder === input.issueOrder,
    );
    if (isTaken) {
      throw new LegacyArticleValidationError(
        `Article order ${input.issueOrder} is already used in this volume and issue. Please choose another order.`,
      );
    }
    finalOrder = input.issueOrder;
  } else {
    const maxOrder = occupiedArticles.reduce(
      (max, a) => (a.issueOrder && a.issueOrder > max ? a.issueOrder : max),
      0,
    );
    finalOrder = maxOrder + 1;
  }

  const article = await prisma.article.create({
    data: {
      issueId: issue.id,
      title: input.title,
      slug,
      abstract: input.abstract,
      keywords: input.keywords ?? [],
      doi: input.doi || null,
      pageStart: input.pageStart,
      pageEnd: input.pageEnd,
      issueOrder: finalOrder,
      coverImageUrl: input.coverImageUrl,
      isPublished: true,
      publishedAt: input.publishedAt ?? new Date(),

      authors: {
        create: input.authors.map((author, index) => ({
          position: index + 1,
          fullName: author.fullName,
          email: author.email || null,
          affiliation: author.affiliation || null,
          orcid: author.orcid ? normalizeOrcid(author.orcid) : null,
        })),
      },
      files: {
        create: {
          type: "PUBLISHED_PDF",
          storedFile: {
            create: {
              bucket: input.manuscriptFile.bucket,
              objectPath: input.manuscriptFile.objectPath,
              originalFileName: input.manuscriptFile.originalFileName,
              mimeType: input.manuscriptFile.mimeType,
              sizeBytes: BigInt(input.manuscriptFile.sizeBytes),
              uploaderId: input.adminId,
            },
          },
        },
      },
    },
    include: {
      authors: true,
      issue: {
        include: {
          volume: {
            include: {
              journal: true,
            },
          },
        },
      },
    },
  });

  return article;
}

function articleScope(articleId: string, journalIds: string[] | null) {
  return {
    id: articleId,
    ...(journalIds
      ? { issue: { volume: { journalId: { in: journalIds } } } }
      : {}),
  };
}

export async function unpublishArticle(
  articleId: string,
  journalIds: string[] | null,
) {
  return prisma.article.updateMany({
    where: articleScope(articleId, journalIds),
    data: { isPublished: false },
  });
}

export async function publishArticle(
  articleId: string,
  journalIds: string[] | null,
) {
  return prisma.article.updateMany({
    where: articleScope(articleId, journalIds),
    data: { isPublished: true, publishedAt: new Date() },
  });
}

export async function deleteArticle(
  articleId: string,
  journalIds: string[] | null,
) {
  const article = await prisma.article.findFirst({
    where: articleScope(articleId, journalIds),
    include: {
      files: { include: { storedFile: true } },
    },
  });

  if (!article) throw new Error("Article unavailable.");

  if (article.files.length > 0) {
    const storage = getStorageAdapter();
    const byBucket = new Map<string, Array<{ objectPath: string }>>();
    for (const { storedFile } of article.files) {
      const files = byBucket.get(storedFile.bucket) ?? [];
      files.push({ objectPath: storedFile.objectPath });
      byBucket.set(storedFile.bucket, files);
    }
    for (const [bucket, files] of byBucket) {
      try {
        await storage.remove(
          bucket,
          files.map(({ objectPath }) => objectPath),
        );
      } catch {
        throw new Error("Article files could not be removed.");
      }
    }
  }

  const storedFileIds = article.files.map(({ storedFileId }) => storedFileId);
  const result = await prisma.$transaction([
    prisma.article.delete({ where: { id: article.id } }),
    prisma.storedFile.deleteMany({ where: { id: { in: storedFileIds } } }),
  ]);

  // Clean up unshared local cover image if no other article references it
  if (article.coverImageUrl) {
    const coverPath = extractPublishedMediaObjectPath(article.coverImageUrl);
    if (coverPath) {
      const remainingRefs = await prisma.article.count({
        where: { coverImageUrl: article.coverImageUrl },
      });
      if (remainingRefs === 0) {
        await getStorageAdapter()
          .remove(storageBuckets.publishedArticleFiles, [coverPath])
          .catch(() => undefined);
      }
    }
  }

  return result;
}

export type UpdateDirectLegacyArticleInput = {
  articleId: string;
  journalIds: string[] | null;
  adminId: string;
  title: string;
  abstract?: string | null;
  keywords?: string[];
  volume: number;
  issue: number;
  year?: number;
  pageStart?: string | null;
  pageEnd?: string | null;
  doi?: string | null;
  coverImageUrl?: string | null;
  publishedAt?: Date | null;
  issueOrder?: number | null;
  manuscriptFile?: {
    bucket: string;
    objectPath: string;
    originalFileName: string;
    sizeBytes: number;
    mimeType: string;
  } | null;
  authors: Array<{
    fullName: string;
    email?: string | null;
    affiliation?: string | null;
    orcid?: string | null;
  }>;
};

export async function updateDirectLegacyArticle(
  input: UpdateDirectLegacyArticleInput,
) {
  const existingArticle = await prisma.article.findFirst({
    where: articleScope(input.articleId, input.journalIds),
    include: {
      issue: {
        include: {
          volume: {
            include: {
              journal: true,
            },
          },
        },
      },
      files: {
        where: { type: { in: ["PUBLISHED_PDF", "PRODUCTION_FILE"] } },
        include: { storedFile: true },
      },
    },
  });

  if (!existingArticle) {
    throw new Error("Article unavailable.");
  }

  const journal = existingArticle.issue.volume.journal;
  const pubYear = input.year ?? new Date().getFullYear();

  // Atomic Volume upsert
  const volume = await prisma.volume.upsert({
    where: {
      journalId_year_number: {
        journalId: journal.id,
        year: pubYear,
        number: input.volume,
      },
    },
    update: {
      updatedAt: new Date(),
    },
    create: {
      journalId: journal.id,
      number: input.volume,
      year: pubYear,
    },
  });

  // Atomic Issue upsert
  const issue = await prisma.issue.upsert({
    where: {
      volumeId_number: {
        volumeId: volume.id,
        number: input.issue,
      },
    },
    update: {
      isPublished: true,
      updatedAt: new Date(),
      ...(input.publishedAt ? { publishedAt: input.publishedAt } : {}),
    },
    create: {
      volumeId: volume.id,
      number: input.issue,
      isPublished: true,
      publishedAt: input.publishedAt ?? new Date(),
    },
  });

  // Validate issueOrder uniqueness
  const occupiedArticles = await prisma.article.findMany({
    where: {
      issueId: issue.id,
      id: { not: existingArticle.id },
    },
    select: { issueOrder: true },
  });

  let finalOrder: number;
  if (input.issueOrder != null && input.issueOrder > 0) {
    const isTaken = occupiedArticles.some(
      (a) => a.issueOrder === input.issueOrder,
    );
    if (isTaken) {
      throw new LegacyArticleValidationError(
        `Article order ${input.issueOrder} is already used in this volume and issue. Please choose another order.`,
      );
    }
    finalOrder = input.issueOrder;
  } else if (
    existingArticle.issueId === issue.id &&
    existingArticle.issueOrder
  ) {
    finalOrder = existingArticle.issueOrder;
  } else {
    const maxOrder = occupiedArticles.reduce(
      (max, a) => (a.issueOrder && a.issueOrder > max ? a.issueOrder : max),
      0,
    );
    finalOrder = maxOrder + 1;
  }

  // Handle optional manuscript PDF replacement
  let newStoredFileId: string | null = null;
  let oldStoredFileToDelete: {
    bucket: string;
    objectPath: string;
    id: string;
  } | null = null;

  if (input.manuscriptFile) {
    const storedFile = await prisma.storedFile.create({
      data: {
        bucket: input.manuscriptFile.bucket,
        objectPath: input.manuscriptFile.objectPath,
        originalFileName: input.manuscriptFile.originalFileName,
        mimeType: input.manuscriptFile.mimeType,
        sizeBytes: BigInt(input.manuscriptFile.sizeBytes),
        uploaderId: input.adminId,
      },
    });
    newStoredFileId = storedFile.id;

    if (existingArticle.files.length > 0) {
      const old = existingArticle.files[0].storedFile;
      oldStoredFileToDelete = {
        bucket: old.bucket,
        objectPath: old.objectPath,
        id: old.id,
      };
    }
  }

  // Update Article
  const article = await prisma.article.update({
    where: { id: existingArticle.id },
    data: {
      issueId: issue.id,
      title: input.title,
      abstract: input.abstract,
      keywords: input.keywords ?? [],
      doi: input.doi || null,
      pageStart: input.pageStart,
      pageEnd: input.pageEnd,
      issueOrder: finalOrder,
      ...(input.coverImageUrl !== undefined
        ? { coverImageUrl: input.coverImageUrl }
        : {}),
      ...(input.publishedAt ? { publishedAt: input.publishedAt } : {}),
      ...(newStoredFileId
        ? {
            files: {
              deleteMany: {},
              create: {
                storedFileId: newStoredFileId,
                type: "PUBLISHED_PDF",
              },
            },
          }
        : {}),
    },
    include: {
      authors: true,
      issue: {
        include: {
          volume: {
            include: {
              journal: true,
            },
          },
        },
      },
    },
  });

  // Synchronize Authors
  await prisma.articleAuthor.deleteMany({
    where: { articleId: existingArticle.id },
  });

  if (input.authors.length > 0) {
    await prisma.articleAuthor.createMany({
      data: input.authors.map((author, index) => ({
        articleId: existingArticle.id,
        position: index + 1,
        fullName: author.fullName,
        email: author.email || null,
        affiliation: author.affiliation || null,
        orcid: author.orcid ? normalizeOrcid(author.orcid) : null,
      })),
    });
  }

  // Cleanup old storage file if replaced
  if (oldStoredFileToDelete) {
    try {
      const storage = getStorageAdapter();
      await storage.remove(oldStoredFileToDelete.bucket, [
        oldStoredFileToDelete.objectPath,
      ]);
      await prisma.storedFile.delete({
        where: { id: oldStoredFileToDelete.id },
      });
    } catch (cleanupErr) {
      console.error("Failed to cleanup replaced PDF file:", cleanupErr);
    }
  }

  return article;
}
