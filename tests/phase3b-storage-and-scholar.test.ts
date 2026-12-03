import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import React from "react";

import nextConfig from "@/next.config";
import robots from "@/app/robots";
import {
  GET as mediaGet,
  HEAD as mediaHead,
} from "@/app/api/media/[...path]/route";
import { CrawlableArticleDirectory } from "@/components/public/crawlable-article-directory";
import { prisma } from "@/lib/db/prisma";
import { serveArticlePdf } from "@/lib/editorial/article-pdf-stream";
import { buildGoogleScholarMetadata } from "@/lib/metadata/scholar";
import {
  LocalStorageAdapter,
  StoragePathError,
  resolveSafeLocalPath,
} from "@/lib/storage/adapter";
import {
  extractPublishedMediaObjectPath,
  resolvePublicMediaUrl,
} from "@/lib/storage/media-url";
import { streamPrivateFileResponse } from "@/lib/storage/private-response";
import { isAuthSessionPath } from "@/lib/auth/proxy";

async function readWebStream(
  stream: ReadableStream<Uint8Array>,
): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  return Buffer.concat(chunks);
}

describe("Phase 3B: Storage Adapter, Public Media, and Google Scholar Crawlability", () => {
  after(async () => {
    await prisma.$disconnect();
    // @ts-expect-error test pool cleanup
    await globalThis.pgPool?.end();
  });

  describe("LocalStorageAdapter", () => {
    it("uploads, reads full stream, reads 206 byte ranges, and removes files safely", async () => {
      const tmpRoot = await fsp.mkdtemp(
        path.join(os.tmpdir(), "imsufoss-local-storage-"),
      );
      try {
        const adapter = new LocalStorageAdapter(tmpRoot);
        const payload = Buffer.from(
          "%PDF-1.7\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n",
          "utf8",
        );
        const objectPath = "ajsbs/v16-i6/sample-paper.pdf";

        await adapter.upload({
          bucket: "published-articles",
          objectPath,
          body: payload,
          contentType: "application/pdf",
          upsert: false,
        });

        // Duplicate write with upsert: false must fail
        await assert.rejects(
          () =>
            adapter.upload({
              bucket: "published-articles",
              objectPath,
              body: payload,
              contentType: "application/pdf",
              upsert: false,
            }),
          /EEXIST/,
        );

        // head returns exact size
        const meta = await adapter.head("published-articles", objectPath);
        assert.ok(meta);
        assert.equal(meta.sizeBytes, payload.byteLength);

        // Full readStream
        const full = await adapter.readStream({
          bucket: "published-articles",
          objectPath,
        });
        assert.ok(full);
        assert.equal(full.isPartial, false);
        assert.equal(full.contentLength, payload.byteLength);
        const fullBuf = await readWebStream(full.stream);
        assert.deepEqual(fullBuf, payload);

        // Partial byte-range readStream
        const partial = await adapter.readStream({
          bucket: "published-articles",
          objectPath,
          range: { start: 0, end: 7 },
        });
        assert.ok(partial);
        assert.equal(partial.isPartial, true);
        assert.equal(partial.contentLength, 8);
        assert.equal(partial.contentRange, `bytes 0-7/${payload.byteLength}`);
        const partialBuf = await readWebStream(partial.stream);
        assert.equal(partialBuf.toString("utf8"), "%PDF-1.7");

        // getPublicUrl generates first-party /api/media path
        assert.equal(
          adapter.getPublicUrl("published-articles", objectPath),
          "/api/media/ajsbs/v16-i6/sample-paper.pdf",
        );

        // remove deletes file and is idempotent
        await adapter.remove("published-articles", [objectPath]);
        assert.equal(
          await adapter.head("published-articles", objectPath),
          null,
        );
        await adapter.remove("published-articles", [objectPath]);
      } finally {
        await fsp.rm(tmpRoot, { recursive: true, force: true });
      }
    });

    it("rejects path traversal attempts and private-bucket public URLs", () => {
      const root = "/data/imsufoss-storage";
      assert.throws(
        () => resolveSafeLocalPath(root, "published-articles", "../secret.txt"),
        StoragePathError,
      );
      assert.throws(
        () =>
          resolveSafeLocalPath(
            root,
            "published-articles",
            "a/../../academic-private/doc.docx",
          ),
        StoragePathError,
      );
      assert.throws(
        () => resolveSafeLocalPath(root, "../etc", "passwd"),
        StoragePathError,
      );
      assert.throws(
        () => resolveSafeLocalPath(root, "published-articles", "bad\0name.pdf"),
        StoragePathError,
      );

      const adapter = new LocalStorageAdapter(root);
      assert.throws(
        () =>
          adapter.getPublicUrl(
            "academic-private",
            "journal/j1/submission/s1/file.docx",
          ),
        StoragePathError,
      );
    });
  });

  describe("resolvePublicMediaUrl & extractPublishedMediaObjectPath", () => {
    const legacySupabaseCover =
      "https://pcscnigceelxlnssuivc.supabase.co/storage/v1/object/public/published-articles/published-covers/ajsbs/v16-i6/cover.jpg";

    it("rewrites legacy Supabase public URLs to /api/media/... under local driver", () => {
      assert.equal(
        resolvePublicMediaUrl(legacySupabaseCover, { driver: "local" }),
        "/api/media/published-covers/ajsbs/v16-i6/cover.jpg",
      );
      assert.equal(
        resolvePublicMediaUrl("/api/media/announcements/poster.png", {
          driver: "local",
        }),
        "/api/media/announcements/poster.png",
      );
    });

    it("preserves legacy Supabase URLs verbatim under supabase driver", () => {
      assert.equal(
        resolvePublicMediaUrl(legacySupabaseCover, { driver: "supabase" }),
        legacySupabaseCover,
      );
    });

    it("extracts bucket-relative object paths from both Supabase and local media URLs", () => {
      assert.equal(
        extractPublishedMediaObjectPath(legacySupabaseCover),
        "published-covers/ajsbs/v16-i6/cover.jpg",
      );
      assert.equal(
        extractPublishedMediaObjectPath(
          "/api/media/announcements/1792095043811_poster.png",
        ),
        "announcements/1792095043811_poster.png",
      );
    });
  });

  describe("/api/media/[...path] & Private File Streaming under STORAGE_DRIVER=local", () => {
    it("serves published-articles media with ETag/304/HEAD and blocks traversal & private files", async () => {
      const tmpRoot = await fsp.mkdtemp(
        path.join(os.tmpdir(), "imsufoss-media-route-"),
      );
      const prevDriver = process.env.STORAGE_DRIVER;
      const prevRoot = process.env.LOCAL_STORAGE_ROOT;
      try {
        process.env.STORAGE_DRIVER = "local";
        process.env.LOCAL_STORAGE_ROOT = tmpRoot;

        const adapter = new LocalStorageAdapter(tmpRoot);
        const imgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
        await adapter.upload({
          bucket: "published-articles",
          objectPath: "published-covers/ajsbs/cover.jpg",
          body: imgBytes,
          contentType: "image/jpeg",
        });

        const privateBytes = Buffer.from("CONFIDENTIAL MANUSCRIPT");
        await adapter.upload({
          bucket: "academic-private",
          objectPath: "journal/j1/submission/s1/secret.docx",
          body: privateBytes,
          contentType:
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        });

        // GET 200
        const getRes = await mediaGet(
          new Request(
            "https://imsufoss.com/api/media/published-covers/ajsbs/cover.jpg",
          ),
          {
            params: Promise.resolve({
              path: ["published-covers", "ajsbs", "cover.jpg"],
            }),
          },
        );
        assert.equal(getRes.status, 200);
        assert.equal(getRes.headers.get("content-type"), "image/jpeg");
        assert.match(getRes.headers.get("cache-control") ?? "", /immutable/);
        const etag = getRes.headers.get("etag");
        assert.ok(etag);
        assert.deepEqual(Buffer.from(await getRes.arrayBuffer()), imgBytes);

        // HEAD 200 with 0-byte body
        const headRes = await mediaHead(
          new Request(
            "https://imsufoss.com/api/media/published-covers/ajsbs/cover.jpg",
            {
              method: "HEAD",
            },
          ),
          {
            params: Promise.resolve({
              path: ["published-covers", "ajsbs", "cover.jpg"],
            }),
          },
        );
        assert.equal(headRes.status, 200);
        assert.equal(
          headRes.headers.get("content-length"),
          String(imgBytes.byteLength),
        );
        assert.equal((await headRes.arrayBuffer()).byteLength, 0);

        // Conditional If-None-Match 304
        const notModRes = await mediaGet(
          new Request(
            "https://imsufoss.com/api/media/published-covers/ajsbs/cover.jpg",
            {
              headers: { "If-None-Match": etag },
            },
          ),
          {
            params: Promise.resolve({
              path: ["published-covers", "ajsbs", "cover.jpg"],
            }),
          },
        );
        assert.equal(notModRes.status, 304);

        // Traversal rejected (400)
        const traversalRes = await mediaGet(
          new Request(
            "https://imsufoss.com/api/media/../academic-private/secret.docx",
          ),
          {
            params: Promise.resolve({
              path: ["..", "academic-private", "secret.docx"],
            }),
          },
        );
        assert.equal(traversalRes.status, 400);

        // Missing file returns 404
        const missingRes = await mediaGet(
          new Request("https://imsufoss.com/api/media/does-not-exist.png"),
          { params: Promise.resolve({ path: ["does-not-exist.png"] }) },
        );
        assert.equal(missingRes.status, 404);

        // streamPrivateFileResponse streams directly with private, no-store headers
        const privRes = await streamPrivateFileResponse({
          bucket: "academic-private",
          objectPath: "journal/j1/submission/s1/secret.docx",
          originalFileName: "my-paper.docx",
        });
        assert.equal(privRes.status, 200);
        assert.equal(
          privRes.headers.get("cache-control"),
          "private, no-store, max-age=0",
        );
        assert.match(
          privRes.headers.get("content-disposition") ?? "",
          /my-paper\.docx/,
        );
        assert.deepEqual(
          Buffer.from(await privRes.arrayBuffer()),
          privateBytes,
        );
      } finally {
        if (prevDriver === undefined) delete process.env.STORAGE_DRIVER;
        else process.env.STORAGE_DRIVER = prevDriver;
        if (prevRoot === undefined) delete process.env.LOCAL_STORAGE_ROOT;
        else process.env.LOCAL_STORAGE_ROOT = prevRoot;
        await fsp.rm(tmpRoot, { recursive: true, force: true });
      }
    });
  });

  describe("Google Scholar Crawlability, <head> Metadata & Local PDF Streaming", () => {
    it("configures Next.js standalone output and disables streaming metadata for all crawlers (including Googlebot)", () => {
      assert.equal(nextConfig.output, "standalone");
      assert.ok(nextConfig.htmlLimitedBots instanceof RegExp);
      assert.equal(
        nextConfig.htmlLimitedBots.test(
          "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
        ),
        true,
      );
      assert.equal(nextConfig.htmlLimitedBots.test("Google-Scholar"), true);
      assert.equal(nextConfig.htmlLimitedBots.test("curl/8.4.0"), true);
    });

    it("skips auth session handling on public crawlable routes and matches only authenticated routes", () => {
      const publicPaths = [
        "/",
        "/articles/ajsbs-v16-i6-1-sample",
        "/articles/ajsbs-v16-i6-1-sample/ajsbs-v16-i6-1-sample.pdf",
        "/journals/ajsbs",
        "/journals/ajsbs/issues/issue-123",
        "/archives",
        "/current-issue",
        "/announcements",
        "/sitemap.xml",
        "/robots.txt",
        "/api/articles/sample/pdf",
        "/api/articles/sample/cover",
        "/api/issues/issue-123/toc",
        "/api/media/published-covers/ajsbs/cover.jpg",
        "/api/health",
      ];
      for (const p of publicPaths) {
        assert.equal(
          isAuthSessionPath(p),
          false,
          `Expected public route ${p} to skip auth session handling`,
        );
      }

      const authPaths = [
        "/admin",
        "/admin/articles",
        "/author",
        "/author/submissions",
        "/editor/ajsbs",
        "/login",
        "/auth/callback",
        "/api/auth/callback/google",
        "/api/requests/req-1/attachments",
        "/api/notifications",
      ];
      for (const p of authPaths) {
        assert.equal(
          isAuthSessionPath(p),
          true,
          `Expected auth route ${p} to match auth session path`,
        );
      }
    });

    it("emits complete Highwire Press citation_* tags with deterministic volume-year fallback", () => {
      const meta = buildGoogleScholarMetadata(
        {
          title: "Institutional Dynamics in Social Research",
          slug: "ajsbs-v16-i6-institutional-dynamics",
          abstract: "An empirical examination of institutional dynamics.",
          doi: "10.68442/ajsbs/2026/v16i6.1",
          pageStart: "12–29",
          pageEnd: null,
          publishedAt: null,
          issue: {
            number: 6,
            volume: {
              number: 16,
              year: 2026,
              journal: { name: "AJSBS", slug: "ajsbs" },
            },
          },
          authors: [{ fullName: "Adaeze Okafor & Chinedu Eze" }],
        },
        "https://imsufoss.com",
      );

      assert.equal(meta.other.citation_publication_date, "2026");
      assert.equal(
        meta.other.citation_publisher,
        "Faculty of Social Sciences, Imo State University",
      );
      assert.equal(meta.other.citation_language, "en");
      assert.deepEqual(meta.other.citation_author, [
        "Adaeze Okafor",
        "Chinedu Eze",
      ]);
      assert.equal(meta.other.citation_firstpage, "12");
      assert.equal(meta.other.citation_lastpage, "29");
      assert.equal(meta.other.citation_issn, "2141-209X");
      assert.equal(
        meta.other.citation_pdf_url,
        "https://imsufoss.com/articles/ajsbs-v16-i6-institutional-dynamics/ajsbs-v16-i6-institutional-dynamics.pdf",
      );
    });

    it("renders CrawlDirectory with plain <a href> issue, article, and PDF links (no <details> wrapper) and allows /api/media/ in robots.txt", () => {
      const tree = CrawlableArticleDirectory({
        issueGroups: [
          {
            coverImageUrl: null,
            issue: {
              id: "iss-42",
              number: 6,
              isClosed: true,
              volume: {
                number: 16,
                year: 2026,
                journal: {
                  name: "African Journal of Social and Behavioural Sciences",
                  slug: "ajsbs",
                  shortName: "AJSBS",
                  department: null,
                },
              },
            },
            articles: [
              {
                id: "art-1",
                title: "Sample Crawlable Paper",
                slug: "ajsbs-v16-i6-sample-paper",
                abstract: "Abstract text",
                doi: null,
                pageStart: "1",
                pageEnd: "12",
                issueOrder: 1,
                coverImageUrl: null,
                publishedAt: "2026-09-01T00:00:00.000Z",
                authors: [{ fullName: "Dr. Jane Doe" }],
                issue: {
                  id: "iss-42",
                  number: 6,
                  isClosed: true,
                  volume: {
                    number: 16,
                    year: 2026,
                    journal: {
                      name: "African Journal of Social and Behavioural Sciences",
                      slug: "ajsbs",
                      shortName: "AJSBS",
                      department: null,
                    },
                  },
                },
              },
            ],
          },
        ],
      });

      const foundTags = new Set<string>();
      const anchorHrefs: string[] = [];

      function walk(node: React.ReactNode) {
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node)) {
          for (const child of node) walk(child);
          return;
        }
        if (React.isValidElement(node)) {
          if (typeof node.type === "string") {
            foundTags.add(node.type);
            const props = node.props as {
              href?: string;
              children?: React.ReactNode;
            };
            if (node.type === "a" && typeof props.href === "string") {
              anchorHrefs.push(props.href);
            }
            if (props.children) walk(props.children);
          }
        }
      }

      walk(tree);

      assert.equal(foundTags.has("details"), false);
      assert.ok(anchorHrefs.includes("/journals/ajsbs"));
      assert.ok(anchorHrefs.includes("/journals/ajsbs/issues/iss-42"));
      assert.ok(anchorHrefs.includes("/articles/ajsbs-v16-i6-sample-paper"));
      assert.ok(
        anchorHrefs.includes(
          "/articles/ajsbs-v16-i6-sample-paper/ajsbs-v16-i6-sample-paper.pdf",
        ),
      );

      const robotsConfig = robots();
      const firstRule = Array.isArray(robotsConfig.rules)
        ? robotsConfig.rules[0]
        : robotsConfig.rules;
      const allowList = Array.isArray(firstRule.allow) ? firstRule.allow : [];
      assert.ok(allowList.includes("/api/articles/"));
      assert.ok(allowList.includes("/api/issues/"));
      assert.ok(allowList.includes("/api/media/"));
    });

    it("streams published article PDFs directly under STORAGE_DRIVER=local with HEAD, 200, 206 Range, 304, and 416", async () => {
      const article = await prisma.article.findFirst({
        where: {
          isPublished: true,
          files: {
            some: {
              type: { in: ["PRODUCTION_FILE", "PUBLISHED_PDF"] },
              storedFile: { bucket: "published-articles" },
            },
          },
        },
        include: {
          files: {
            where: { type: { in: ["PRODUCTION_FILE", "PUBLISHED_PDF"] } },
            include: { storedFile: true },
            orderBy: { createdAt: "desc" },
            take: 1,
          },
        },
      });
      if (!article || !article.files[0]?.storedFile) return;

      const stored = article.files[0].storedFile;
      const tmpRoot = await fsp.mkdtemp(
        path.join(os.tmpdir(), "imsufoss-pdf-stream-"),
      );
      const prevDriver = process.env.STORAGE_DRIVER;
      const prevRoot = process.env.LOCAL_STORAGE_ROOT;

      try {
        process.env.STORAGE_DRIVER = "local";
        process.env.LOCAL_STORAGE_ROOT = tmpRoot;

        const pdfContent = Buffer.from(
          "%PDF-1.7\n%IMSUFOSS LOCAL STREAM TEST\n" +
            "0".repeat(256) +
            "\n%%EOF\n",
          "utf8",
        );
        const adapter = new LocalStorageAdapter(tmpRoot);
        await adapter.upload({
          bucket: "published-articles",
          objectPath: stored.objectPath,
          body: pdfContent,
          contentType: "application/pdf",
        });

        const url = `https://imsufoss.com/articles/${article.slug}/${article.slug}.pdf`;

        // 1. HEAD 200 (0 bytes, application/pdf, X-Robots-Tag: all)
        const headRes = await serveArticlePdf(
          article.slug,
          new Request(url, { method: "HEAD" }),
        );
        assert.equal(headRes.status, 200);
        assert.equal(headRes.headers.get("content-type"), "application/pdf");
        assert.equal(headRes.headers.get("x-robots-tag"), "all");
        assert.equal(headRes.headers.get("accept-ranges"), "bytes");
        assert.equal((await headRes.arrayBuffer()).byteLength, 0);
        const etag = headRes.headers.get("etag");
        assert.ok(etag);

        // 2. Full GET 200 (zero redirects)
        const fullRes = await serveArticlePdf(article.slug, new Request(url));
        assert.equal(fullRes.status, 200);
        assert.equal(fullRes.headers.get("location"), null);
        assert.equal(fullRes.headers.get("content-type"), "application/pdf");
        assert.deepEqual(Buffer.from(await fullRes.arrayBuffer()), pdfContent);

        // 3. Partial GET 206 Range: bytes=0-15
        const rangeRes = await serveArticlePdf(
          article.slug,
          new Request(url, { headers: { Range: "bytes=0-15" } }),
        );
        assert.equal(rangeRes.status, 206);
        assert.equal(rangeRes.headers.get("content-length"), "16");
        assert.match(
          rangeRes.headers.get("content-range") ?? "",
          /^bytes 0-15\/\d+$/,
        );
        assert.deepEqual(
          Buffer.from(await rangeRes.arrayBuffer()),
          pdfContent.subarray(0, 16),
        );

        // 4. Conditional If-None-Match -> 304
        const notModRes = await serveArticlePdf(
          article.slug,
          new Request(url, { headers: { "If-None-Match": etag } }),
        );
        assert.equal(notModRes.status, 304);

        // 5. Unsatisfiable Range -> 416
        const unsatRes = await serveArticlePdf(
          article.slug,
          new Request(url, { headers: { Range: "bytes=999999999-" } }),
        );
        assert.equal(unsatRes.status, 416);
      } finally {
        if (prevDriver === undefined) delete process.env.STORAGE_DRIVER;
        else process.env.STORAGE_DRIVER = prevDriver;
        if (prevRoot === undefined) delete process.env.LOCAL_STORAGE_ROOT;
        else process.env.LOCAL_STORAGE_ROOT = prevRoot;
        await fsp.rm(tmpRoot, { recursive: true, force: true });
      }
    });
  });
});
