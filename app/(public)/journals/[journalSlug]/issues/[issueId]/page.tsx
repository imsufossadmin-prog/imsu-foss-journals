import { cache } from "react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { Container } from "@/components/ui/container";
import { TOCDownloadMenu } from "@/components/editorial/toc-download-menu";
import { prisma } from "@/lib/db/prisma";
import {
  getJournalDbSlugs,
  getJournalMetadata,
  getOfficialJournalFullName,
  resolveCanonicalJournalSlug,
} from "@/lib/editorial/editorial-board-data";
import { splitAuthorNames } from "@/lib/metadata/scholar";
import { resolvePublicMediaUrl } from "@/lib/storage/media-url";

export const revalidate = 3600;
export const dynamicParams = true;

export async function generateStaticParams() {
  return [];
}

const getPublishedIssueById = cache(async (issueId: string) => {
  return prisma.issue.findFirst({
    where: {
      id: issueId,
      isPublished: true,
    },
    include: {
      volume: {
        include: {
          journal: {
            select: {
              id: true,
              name: true,
              slug: true,
              shortName: true,
              department: { select: { name: true } },
            },
          },
        },
      },
      articles: {
        where: { isPublished: true },
        orderBy: [
          { issueOrder: "asc" },
          { pageStart: "asc" },
          { publishedAt: "desc" },
          { title: "asc" },
        ],
        include: {
          authors: { orderBy: { position: "asc" } },
        },
      },
    },
  });
});

export async function generateMetadata({
  params,
}: {
  params: Promise<{ journalSlug: string; issueId: string }>;
}): Promise<Metadata> {
  const { journalSlug, issueId } = await params;
  const issue = await getPublishedIssueById(issueId);
  if (!issue) return { title: "Issue Not Found" };

  const canonicalJournalSlug = resolveCanonicalJournalSlug(
    issue.volume.journal.slug,
  );
  const requestedCanonical = resolveCanonicalJournalSlug(journalSlug);
  const dbSlugs = getJournalDbSlugs(requestedCanonical);
  if (!dbSlugs.includes(issue.volume.journal.slug)) {
    return { title: "Issue Not Found" };
  }

  const journalName = getOfficialJournalFullName(
    issue.volume.journal.slug,
    issue.volume.journal.name,
  );
  const title = `Vol. ${issue.volume.number}, Issue ${issue.number} (${issue.volume.year}) — ${journalName}`;

  return {
    title: `${title} | IMSU FOSS Journals`,
    description: `Table of Contents and peer-reviewed scholarly articles published in ${journalName}, Volume ${issue.volume.number}, Issue ${issue.number} (${issue.volume.year}).`,
    alternates: {
      canonical: `/journals/${canonicalJournalSlug}/issues/${issue.id}`,
    },
  };
}

export default async function JournalIssueTocPage({
  params,
}: {
  params: Promise<{ journalSlug: string; issueId: string }>;
}) {
  const { journalSlug, issueId } = await params;
  const issue = await getPublishedIssueById(issueId);

  if (!issue) {
    notFound();
  }

  const requestedCanonical = resolveCanonicalJournalSlug(journalSlug);
  const allowedDbSlugs = getJournalDbSlugs(requestedCanonical);
  if (!allowedDbSlugs.includes(issue.volume.journal.slug)) {
    notFound();
  }

  const canonicalJournalSlug = resolveCanonicalJournalSlug(
    issue.volume.journal.slug,
  );
  const journalMeta = getJournalMetadata(canonicalJournalSlug);
  const officialJournalName = getOfficialJournalFullName(
    issue.volume.journal.slug,
    issue.volume.journal.name,
  );

  const rawCover =
    issue.articles.find((a) => a.coverImageUrl)?.coverImageUrl ?? null;
  const coverImageUrl = resolvePublicMediaUrl(rawCover);

  return (
    <div className="space-y-12 py-12 sm:py-16">
      <section>
        <Container>
          {/* Breadcrumb */}
          <nav
            aria-label="Breadcrumb"
            className="mb-6 flex flex-wrap items-center gap-2 font-mono text-xs"
          >
            <Link
              href="/"
              className="text-[color:var(--color-subtle)] hover:text-[color:var(--color-accent)]"
            >
              Home
            </Link>
            <span className="text-[color:var(--color-border)]">/</span>
            <Link
              href={`/journals/${canonicalJournalSlug}`}
              className="text-[color:var(--color-subtle)] hover:text-[color:var(--color-accent)]"
            >
              {journalMeta?.shortName || officialJournalName}
            </Link>
            <span className="text-[color:var(--color-border)]">/</span>
            <span className="font-semibold text-[color:var(--color-accent)]">
              Vol. {issue.volume.number}, Issue {issue.number} (
              {issue.volume.year})
            </span>
          </nav>

          <div className="rounded-[var(--radius-xl)] border border-[color:var(--color-border)] bg-[color:var(--color-surface-raised)] p-6 sm:p-8">
            <div className="flex flex-col gap-6 md:flex-row md:items-center md:justify-between">
              <div className="flex items-start gap-5">
                {coverImageUrl ? (
                  <div className="hidden h-28 w-20 shrink-0 items-center justify-center overflow-hidden rounded-[var(--radius-md)] border border-[color:var(--color-border)] bg-black/50 p-1 sm:flex">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={coverImageUrl}
                      alt={`${officialJournalName} Vol. ${issue.volume.number} Issue ${issue.number}`}
                      className="max-h-24 w-auto object-contain"
                    />
                  </div>
                ) : null}

                <div className="space-y-2">
                  <p className="font-mono text-xs font-bold text-[color:var(--color-accent)] uppercase">
                    {officialJournalName}
                  </p>
                  <h1 className="font-serif text-2xl font-bold tracking-tight text-[color:var(--color-foreground)] sm:text-3xl">
                    Volume {issue.volume.number}, Issue {issue.number} (
                    {issue.volume.year})
                  </h1>
                  <p className="text-xs text-[color:var(--color-muted)]">
                    Table of Contents — {issue.articles.length}{" "}
                    {issue.articles.length === 1 ? "article" : "articles"}
                    {journalMeta?.issnPrint
                      ? ` · ISSN ${journalMeta.issnPrint}`
                      : ""}
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <TOCDownloadMenu issueId={issue.id} />
                <Link
                  href={`/journals/${canonicalJournalSlug}`}
                  className="button-secondary px-4 py-2 text-xs font-semibold"
                >
                  ← Back to Journal
                </Link>
              </div>
            </div>
          </div>
        </Container>
      </section>

      <section>
        <Container>
          {issue.articles.length === 0 ? (
            <div className="rounded-[var(--radius-lg)] border border-dashed border-[color:var(--color-border)] bg-[color:var(--color-surface-raised)] p-10 text-center text-sm text-[color:var(--color-muted)]">
              No published articles in this issue yet.
            </div>
          ) : (
            <ol className="space-y-4">
              {issue.articles.map((article, index) => {
                const authors = splitAuthorNames(article.authors);
                return (
                  <li
                    key={article.id}
                    className="rounded-[var(--radius-lg)] border border-[color:var(--color-border)] bg-[color:var(--color-surface-raised)] p-5 transition hover:border-[color:var(--color-accent)] sm:p-6"
                  >
                    <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                      <div className="min-w-0 space-y-2">
                        <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-[color:var(--color-subtle)]">
                          <span className="font-bold text-[color:var(--color-accent)]">
                            #
                            {String(article.issueOrder ?? index + 1).padStart(
                              2,
                              "0",
                            )}
                          </span>
                          {article.pageStart ? (
                            <>
                              <span>·</span>
                              <span>
                                pp. {article.pageStart}
                                {article.pageEnd ? `–${article.pageEnd}` : ""}
                              </span>
                            </>
                          ) : null}
                          {article.doi ? (
                            <>
                              <span>·</span>
                              <span className="text-[color:var(--color-accent)]">
                                DOI: {article.doi}
                              </span>
                            </>
                          ) : null}
                        </div>

                        <h2 className="font-serif text-lg leading-snug font-semibold text-[color:var(--color-foreground)] sm:text-xl">
                          <Link
                            href={`/articles/${article.slug}`}
                            className="hover:text-[color:var(--color-accent)] hover:underline"
                          >
                            {article.title}
                          </Link>
                        </h2>

                        {authors.length > 0 ? (
                          <p className="font-mono text-xs text-[color:var(--color-subtle)]">
                            {authors.join(", ")}
                          </p>
                        ) : null}

                        {article.abstract ? (
                          <p className="line-clamp-3 text-xs leading-relaxed text-[color:var(--color-muted)]">
                            {article.abstract}
                          </p>
                        ) : null}
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-2">
                        <Link
                          href={`/articles/${article.slug}`}
                          className="button-primary inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold"
                        >
                          <span>Read Article</span>
                          <span>→</span>
                        </Link>
                        <a
                          href={`/articles/${article.slug}/${article.slug}.pdf`}
                          className="button-secondary inline-flex items-center px-3 py-2 text-xs font-semibold"
                        >
                          <span>PDF</span>
                        </a>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
        </Container>
      </section>
    </div>
  );
}
