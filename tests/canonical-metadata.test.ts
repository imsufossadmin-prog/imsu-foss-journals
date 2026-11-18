import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

test("Root layout does not declare a fallback canonical that child routes inherit", () => {
  const layoutPath = path.join(process.cwd(), "app", "layout.tsx");
  const content = fs.readFileSync(layoutPath, "utf-8");

  // Ensure alternates with canonical is NOT declared in RootLayout metadata
  const hasRootCanonical =
    /alternates:\s*\{\s*canonical:\s*["'][^"']+["']\s*\}/.test(content);
  assert.equal(
    hasRootCanonical,
    false,
    "app/layout.tsx metadata must not set alternates.canonical to prevent child routes inheriting '/'",
  );
});

test("Public pages define explicit self-referencing canonical URLs", () => {
  const publicRoutes = [
    { file: "app/(public)/page.tsx", canonical: "/" },
    { file: "app/(public)/about/page.tsx", canonical: "/about" },
    { file: "app/(public)/archives/page.tsx", canonical: "/archives" },
    {
      file: "app/(public)/current-issue/page.tsx",
      canonical: "/current-issue",
    },
    {
      file: "app/(public)/editorial-board/page.tsx",
      canonical: "/editorial-board",
    },
    {
      file: "app/(public)/announcements/page.tsx",
      canonical: "/announcements",
    },
    { file: "app/(public)/contact/page.tsx", canonical: "/contact" },
    { file: "app/(public)/submissions/page.tsx", canonical: "/submissions" },
    {
      file: "app/(public)/apply-reviewer/page.tsx",
      canonical: "/apply-reviewer",
    },
  ];

  for (const { file, canonical } of publicRoutes) {
    const filePath = path.join(process.cwd(), file);
    assert.ok(fs.existsSync(filePath), `Route file ${file} must exist`);
    const content = fs.readFileSync(filePath, "utf-8");

    const hasCanonical = content.includes(`canonical: "${canonical}"`);
    assert.ok(
      hasCanonical,
      `${file} must explicitly define alternates.canonical as "${canonical}"`,
    );
  }
});

test("Dynamic article and journal routes define dynamic canonical URLs", () => {
  const articlePage = path.join(
    process.cwd(),
    "app",
    "(public)",
    "articles",
    "[articleSlug]",
    "page.tsx",
  );
  const articleContent = fs.readFileSync(articlePage, "utf-8");
  assert.ok(
    articleContent.includes("canonical: `/articles/${article.slug}`"),
    "Article page must dynamically construct canonical URL from article slug",
  );

  const journalPage = path.join(
    process.cwd(),
    "app",
    "(public)",
    "journals",
    "[journalSlug]",
    "page.tsx",
  );
  const journalContent = fs.readFileSync(journalPage, "utf-8");
  assert.ok(
    journalContent.includes("canonical: `/journals/${canonical}`"),
    "Journal page must dynamically construct canonical URL from canonical slug",
  );
});

test("Public pages and sitemap define ISR revalidation instead of force-dynamic", () => {
  const isrRoutes = [
    { file: "app/(public)/page.tsx", minRevalidate: 3600 },
    { file: "app/(public)/archives/page.tsx", minRevalidate: 3600 },
    { file: "app/(public)/current-issue/page.tsx", minRevalidate: 3600 },
    {
      file: "app/(public)/journals/[journalSlug]/page.tsx",
      minRevalidate: 3600,
    },
    {
      file: "app/(public)/articles/[articleSlug]/page.tsx",
      minRevalidate: 86400,
    },
    { file: "app/sitemap.ts", minRevalidate: 86400 },
  ];

  for (const { file, minRevalidate } of isrRoutes) {
    const filePath = path.join(process.cwd(), file);
    const content = fs.readFileSync(filePath, "utf-8");

    assert.ok(
      !content.includes('dynamic = "force-dynamic"'),
      `${file} must not use force-dynamic SSR`,
    );
    assert.ok(
      content.includes(`revalidate = ${minRevalidate}`),
      `${file} must define revalidate = ${minRevalidate}`,
    );
  }
});
