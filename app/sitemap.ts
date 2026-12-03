import type { MetadataRoute } from "next";
import { prisma } from "@/lib/db/prisma";
import {
  DIRECT_PUBLISH_JOURNAL_ORDER,
  resolveCanonicalJournalSlug,
} from "@/lib/editorial/editorial-board-data";

export const revalidate = 86400;

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const baseUrl = (
    process.env.NEXT_PUBLIC_APP_URL || "https://imsufoss.com"
  ).replace(/\/$/, "");

  // Static core routes
  const staticRoutes: MetadataRoute.Sitemap = [
    "",
    "/about",
    "/editorial-board",
    "/current-issue",
    "/archives",
    "/announcements",
    "/submit",
    "/contact",
    ...DIRECT_PUBLISH_JOURNAL_ORDER.map((slug) => `/journals/${slug}`),
  ].map((route) => ({
    url: `${baseUrl}${route}`,
    lastModified: new Date(),
    changeFrequency: "weekly" as const,
    priority: route === "" ? 1.0 : 0.8,
  }));

  // Fetch published issues and published articles concurrently
  const [publishedIssues, publishedArticles] = await Promise.all([
    prisma.issue.findMany({
      where: {
        isPublished: true,
        articles: { some: { isPublished: true } },
      },
      select: {
        id: true,
        updatedAt: true,
        publishedAt: true,
        volume: {
          select: {
            journal: { select: { slug: true } },
          },
        },
      },
    }),
    prisma.article.findMany({
      where: { isPublished: true },
      select: { slug: true, updatedAt: true, publishedAt: true },
    }),
  ]);

  const issueRoutes: MetadataRoute.Sitemap = publishedIssues.map((issue) => {
    const canonicalSlug = resolveCanonicalJournalSlug(
      issue.volume.journal.slug,
    );
    return {
      url: `${baseUrl}/journals/${canonicalSlug}/issues/${issue.id}`,
      lastModified: issue.updatedAt || issue.publishedAt || new Date(),
      changeFrequency: "monthly" as const,
      priority: 0.85,
    };
  });

  const articleRoutes: MetadataRoute.Sitemap = publishedArticles.map(
    (article) => ({
      url: `${baseUrl}/articles/${article.slug}`,
      lastModified: article.updatedAt || article.publishedAt || new Date(),
      changeFrequency: "monthly" as const,
      priority: 0.9,
    }),
  );

  return [...staticRoutes, ...issueRoutes, ...articleRoutes];
}
