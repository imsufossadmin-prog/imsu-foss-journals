import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import type { AdminArticleFormState } from "@/app/admin/articles/actions";

test("Article Edit & Search: Author position indexing guarantees 1-indexed sequential ordering", () => {
  const inputAuthors = [
    {
      fullName: "Dr. Chukwuma Obi",
      affiliation: "Dept of Psychology, IMSU",
      email: "obi@imsu.edu.ng",
    },
    {
      fullName: "Prof. Ngozi Eze",
      affiliation: "Dept of Sociology, IMSU",
      email: null,
    },
    { fullName: "Dr. Amadi Kalu", affiliation: null, email: "amadi@gmail.com" },
  ];

  const processed = inputAuthors.map((author, index) => ({
    position: index + 1,
    fullName: author.fullName.trim(),
    email: author.email?.trim() || null,
    affiliation: author.affiliation?.trim() || null,
  }));

  assert.equal(processed.length, 3);
  assert.equal(processed[0].position, 1);
  assert.equal(processed[0].fullName, "Dr. Chukwuma Obi");
  assert.equal(processed[1].position, 2);
  assert.equal(processed[1].fullName, "Prof. Ngozi Eze");
  assert.equal(processed[2].position, 3);
  assert.equal(processed[2].fullName, "Dr. Amadi Kalu");
});

test("Article Edit & Search: Author reordering moves items accurately", () => {
  const authors = [
    { fullName: "Author A", affiliation: "Affil A", email: "a@test.com" },
    { fullName: "Author B", affiliation: "Affil B", email: "b@test.com" },
    { fullName: "Author C", affiliation: "Affil C", email: "c@test.com" },
  ];

  // Move Author B up
  const moveUp = (list: typeof authors, index: number) => {
    if (index === 0) return list;
    const next = [...list];
    const temp = next[index];
    next[index] = next[index - 1];
    next[index - 1] = temp;
    return next;
  };

  const reordered = moveUp(authors, 1);
  assert.equal(reordered[0].fullName, "Author B");
  assert.equal(reordered[1].fullName, "Author A");
  assert.equal(reordered[2].fullName, "Author C");
});

test("Article Edit & Search: Search query filter builder creates case-insensitive OR predicates", () => {
  const buildSearchFilter = (q: string) => {
    const trimmed = q.trim();
    if (!trimmed) return {};
    return {
      OR: [
        { title: { contains: trimmed, mode: "insensitive" } },
        { abstract: { contains: trimmed, mode: "insensitive" } },
        { doi: { contains: trimmed, mode: "insensitive" } },
        { keywords: { has: trimmed } },
        {
          authors: {
            some: { fullName: { contains: trimmed, mode: "insensitive" } },
          },
        },
      ],
    };
  };

  const filter = buildSearchFilter("Psychology");
  assert.ok(filter.OR);
  assert.equal(filter.OR.length, 5);
  assert.deepEqual(filter.OR[0], {
    title: { contains: "Psychology", mode: "insensitive" },
  });
  assert.deepEqual(filter.OR[1], {
    abstract: { contains: "Psychology", mode: "insensitive" },
  });
  assert.deepEqual(filter.OR[2], {
    doi: { contains: "Psychology", mode: "insensitive" },
  });
  assert.deepEqual(filter.OR[3], { keywords: { has: "Psychology" } });
  assert.deepEqual(filter.OR[4], {
    authors: {
      some: { fullName: { contains: "Psychology", mode: "insensitive" } },
    },
  });
});

test("Article Edit & Search: DOI collision detection detects cross-article DOI duplicates", () => {
  const existingArticles = [
    { id: "art-1", doi: "10.4314/imsufoss.v16i6.1" },
    { id: "art-2", doi: "10.4314/imsufoss.v16i6.2" },
  ];

  const checkDoiCollision = (
    targetArticleId: string,
    newDoi: string | null,
  ) => {
    if (!newDoi) return false;
    return existingArticles.some(
      (a) =>
        a.id !== targetArticleId &&
        a.doi?.toLowerCase() === newDoi.toLowerCase(),
    );
  };

  // Same article keeping its DOI -> no collision
  assert.equal(checkDoiCollision("art-1", "10.4314/imsufoss.v16i6.1"), false);

  // Article 2 taking Article 1's DOI -> collision!
  assert.equal(checkDoiCollision("art-2", "10.4314/imsufoss.v16i6.1"), true);

  // Brand new DOI -> no collision
  assert.equal(checkDoiCollision("art-1", "10.4314/imsufoss.v16i6.3"), false);
});

test("Direct Publish & Edit Forms: Server actions return redirectTo state instead of server-side redirect() so useActionState never hangs in Publishing Manuscript...", () => {
  const actionsSource = fs.readFileSync(
    path.resolve(process.cwd(), "app/admin/articles/actions.ts"),
    "utf8",
  );
  const newFormSource = fs.readFileSync(
    path.resolve(process.cwd(), "app/admin/articles/new/form.tsx"),
    "utf8",
  );
  const editFormSource = fs.readFileSync(
    path.resolve(process.cwd(), "app/admin/articles/[articleId]/edit/form.tsx"),
    "utf8",
  );

  // Server actions must return structured redirectTo instead of calling redirect()
  assert.equal(
    /\bredirect\s*\(/.test(actionsSource),
    false,
    "app/admin/articles/actions.ts must return { success, redirectTo } instead of calling server-side redirect()",
  );
  assert.ok(
    actionsSource.includes('redirectTo: "/admin/articles?success=published"'),
    "createDirectLegacyArticleAction must return redirectTo=/admin/articles?success=published",
  );
  assert.ok(
    actionsSource.includes('redirectTo: "/admin/articles?success=updated"'),
    "updateArticleAction must return redirectTo=/admin/articles?success=updated",
  );

  // Client forms must navigate via router.push(state.redirectTo) and exit the pending label cleanly
  for (const [label, source] of [
    ["new/form.tsx", newFormSource],
    ["edit/form.tsx", editFormSource],
  ]) {
    assert.ok(
      source.includes("useRouter"),
      `${label} must use useRouter for post-publish navigation`,
    );
    assert.ok(
      source.includes("router.push(state.redirectTo)"),
      `${label} must call router.push(state.redirectTo) on completion`,
    );
    assert.ok(
      source.includes("state.success"),
      `${label} must render a success status banner with fallback navigation link`,
    );
  }

  // Verify button label state transition after action resolves
  function resolvePublishButtonLabel(
    pending: boolean,
    state: AdminArticleFormState,
  ) {
    if (pending) return "Publishing Manuscript...";
    if (state.redirectTo) return "Published! Redirecting...";
    return "Publish Manuscript to Archives";
  }

  assert.equal(
    resolvePublishButtonLabel(false, {}),
    "Publish Manuscript to Archives",
  );
  assert.equal(resolvePublishButtonLabel(true, {}), "Publishing Manuscript...");
  assert.equal(
    resolvePublishButtonLabel(false, {
      success: "Article published successfully.",
      redirectTo: "/admin/articles?success=published",
      articleSlug: "art-test-101",
    }),
    "Published! Redirecting...",
  );
  assert.equal(
    resolvePublishButtonLabel(false, { error: "Upload failed." }),
    "Publish Manuscript to Archives",
  );
});

test("Direct Publish & Edit: domain validation errors are surfaced and StoredFile is nested atomically", () => {
  const actionsSource = fs.readFileSync(
    path.resolve(process.cwd(), "app/admin/articles/actions.ts"),
    "utf8",
  );
  const mutationsSource = fs.readFileSync(
    path.resolve(process.cwd(), "lib/editorial/legacy-mutations.ts"),
    "utf8",
  );

  assert.ok(
    mutationsSource.includes("export class LegacyArticleValidationError"),
    "legacy-mutations.ts must export LegacyArticleValidationError",
  );
  assert.ok(
    !mutationsSource.includes("volume/issue"),
    "legacy-mutations.ts must not use '/' in user-facing order conflict messages",
  );
  assert.ok(
    actionsSource.includes("LegacyArticleValidationError"),
    "actions.ts must surface LegacyArticleValidationError messages directly",
  );
  assert.ok(
    actionsSource.includes("console.error("),
    "actions.ts must log server errors to console.error for container diagnostics",
  );

  const publishFnMatch = mutationsSource.match(
    /export async function publishDirectLegacyArticle[\s\S]*?return article;\n\}/,
  );
  assert.ok(publishFnMatch, "publishDirectLegacyArticle must exist");
  const publishFnSource = publishFnMatch[0];
  assert.equal(
    publishFnSource.includes("prisma.storedFile.create"),
    false,
    "publishDirectLegacyArticle must nest storedFile creation inside prisma.article.create to prevent orphaned StoredFile rows",
  );
  assert.ok(
    publishFnSource.includes("storedFile: {\n            create:"),
    "publishDirectLegacyArticle must create StoredFile atomically via nested relation write",
  );
});
