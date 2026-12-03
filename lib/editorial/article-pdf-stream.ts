import "server-only";

import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getStorageAdapter } from "@/lib/storage/adapter";
import { storageBuckets } from "@/lib/storage/paths";

interface ParsedRange {
  start: number;
  end: number;
}

export function evaluateIfRange(
  ifRangeHeader: string | null | undefined,
  currentEtag: string,
  lastModifiedTime?: number | null,
): boolean {
  if (!ifRangeHeader) return true;

  const cleanHeader = ifRangeHeader.trim();
  const cleanCurrentEtag = currentEtag.trim();

  // Strong ETag comparison (RFC 9110 Section 13.1.5)
  if (cleanHeader.startsWith('"') || cleanHeader.startsWith('W/"')) {
    const rawClient = cleanHeader.replace(/^W\//, "");
    const rawCurrent = cleanCurrentEtag.replace(/^W\//, "");
    return rawClient === rawCurrent;
  }

  // HTTP-Date comparison (RFC 9110 Section 13.1.5)
  if (lastModifiedTime) {
    const clientTime = new Date(cleanHeader).getTime();
    if (!isNaN(clientTime)) {
      const lastModifiedSec = Math.floor(lastModifiedTime / 1000) * 1000;
      return clientTime === lastModifiedSec;
    }
  }

  return false;
}

export function parseRangeHeader(
  rangeHeader: string,
  totalSize: number,
): ParsedRange | "invalid" | "unsatisfiable" {
  const match = rangeHeader.trim().match(/^bytes=(\d*)-(\d*)$/);
  if (!match) return "invalid";

  const [, startStr, endStr] = match;
  if (startStr === "" && endStr === "") return "invalid";

  let start: number;
  let end: number;

  if (startStr === "") {
    const suffixLength = parseInt(endStr, 10);
    if (isNaN(suffixLength) || suffixLength <= 0) return "invalid";
    start = Math.max(0, totalSize - suffixLength);
    end = totalSize - 1;
  } else if (endStr === "") {
    start = parseInt(startStr, 10);
    if (isNaN(start) || start < 0) return "invalid";
    if (start >= totalSize) return "unsatisfiable";
    end = totalSize - 1;
  } else {
    start = parseInt(startStr, 10);
    end = parseInt(endStr, 10);
    if (isNaN(start) || isNaN(end) || start < 0 || start > end)
      return "invalid";
    if (start >= totalSize) return "unsatisfiable";
    end = Math.min(end, totalSize - 1);
  }

  return { start, end };
}

export async function serveArticlePdf(
  articleSlug: string,
  request?: Request,
): Promise<Response> {
  const article = await prisma.article.findUnique({
    where: { slug: articleSlug },
    include: {
      files: {
        where: { type: { in: ["PRODUCTION_FILE", "PUBLISHED_PDF"] } },
        include: { storedFile: true },
        orderBy: { createdAt: "desc" },
        take: 1,
      },
    },
  });

  if (!article || !article.isPublished) {
    return NextResponse.json(
      { error: "Article unavailable." },
      { status: 404 },
    );
  }

  // Generate deterministic ETag based on article slug and update timestamp
  const lastModifiedTime = article.updatedAt ? article.updatedAt.getTime() : 0;
  const etag = `"${article.slug}-${lastModifiedTime}"`;

  const commonCacheHeaders: Record<string, string> = {
    ETag: etag,
    "Cache-Control":
      "public, max-age=86400, s-maxage=31536000, stale-while-revalidate=86400",
    "CDN-Cache-Control": "public, s-maxage=31536000",
    "Vercel-CDN-Cache-Control": "public, s-maxage=31536000",
    "Accept-Ranges": "bytes",
    "X-Robots-Tag": "all",
  };

  if (article.updatedAt) {
    commonCacheHeaders["Last-Modified"] = article.updatedAt.toUTCString();
  }

  // Handle conditional GET / HEAD: If-None-Match
  const clientEtag = request?.headers.get("if-none-match");
  if (clientEtag) {
    const cleanClientEtag = clientEtag.trim().replace(/^W\//, "");
    if (cleanClientEtag === etag || clientEtag.includes(etag)) {
      return new Response(null, {
        status: 304,
        headers: commonCacheHeaders,
      });
    }
  }

  // Handle conditional GET / HEAD: If-Modified-Since
  const clientModifiedSince = request?.headers.get("if-modified-since");
  if (clientModifiedSince && article.updatedAt) {
    const clientTime = new Date(clientModifiedSince).getTime();
    const lastModifiedSec = Math.floor(lastModifiedTime / 1000) * 1000;
    if (!isNaN(clientTime) && clientTime >= lastModifiedSec) {
      return new Response(null, {
        status: 304,
        headers: commonCacheHeaders,
      });
    }
  }

  let fileBucket: string | null = null;
  let fileObjectPath: string | null = null;
  let fileSizeBytes: bigint | null = null;

  if (article.files.length > 0 && article.files[0].storedFile) {
    fileBucket = article.files[0].storedFile.bucket;
    fileObjectPath = article.files[0].storedFile.objectPath;
    fileSizeBytes = article.files[0].storedFile.sizeBytes;
  } else {
    const submissionId = article.slug.startsWith("art-")
      ? article.slug.replace("art-", "")
      : null;

    if (submissionId) {
      const version = await prisma.submissionVersion.findFirst({
        where: { submissionId },
        orderBy: { versionNumber: "desc" },
        select: {
          manuscriptStoredFile: {
            select: { bucket: true, objectPath: true, sizeBytes: true },
          },
        },
      });
      if (version?.manuscriptStoredFile) {
        fileBucket = version.manuscriptStoredFile.bucket;
        fileObjectPath = version.manuscriptStoredFile.objectPath;
        fileSizeBytes = version.manuscriptStoredFile.sizeBytes;
      }
    }
  }

  // Strict trust-boundary check: Public article routes must ONLY serve from 'published-articles'.
  // Objects in 'academic-private' or other buckets must NEVER be served publicly.
  if (
    !fileBucket ||
    !fileObjectPath ||
    fileBucket !== storageBuckets.publishedArticleFiles
  ) {
    return NextResponse.json({ error: "PDF unavailable." }, { status: 404 });
  }

  const adapter = getStorageAdapter();
  const filename = `${article.slug}.pdf`;
  let totalSize = fileSizeBytes ? Number(fileSizeBytes) : null;

  if (totalSize === null && adapter.driver === "local") {
    const meta = await adapter.head(fileBucket, fileObjectPath);
    if (!meta) {
      return NextResponse.json({ error: "PDF unavailable." }, { status: 404 });
    }
    totalSize = meta.sizeBytes;
  }

  // Handle HEAD requests: return exact headers with 0 bytes body
  const isHead = request?.method?.toUpperCase() === "HEAD";
  if (isHead) {
    if (adapter.driver === "local") {
      const meta = await adapter.head(fileBucket, fileObjectPath);
      if (!meta) {
        return NextResponse.json(
          { error: "PDF unavailable." },
          { status: 404 },
        );
      }
      if (totalSize === null) totalSize = meta.sizeBytes;
    }

    return new Response(null, {
      status: 200,
      headers: {
        ...commonCacheHeaders,
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="${filename}"`,
        ...(totalSize !== null ? { "Content-Length": String(totalSize) } : {}),
      },
    });
  }

  // Handle Range and If-Range requests (RFC 9110 Section 13.1.5)
  const rangeHeader = request?.headers.get("range");
  const ifRangeHeader = request?.headers.get("if-range");
  let parsedRange: ParsedRange | null = null;

  if (rangeHeader && totalSize !== null) {
    // If-Range: if validator fails, Range MUST be ignored and full 200 OK representation served
    const ifRangeMatches = evaluateIfRange(
      ifRangeHeader,
      etag,
      lastModifiedTime,
    );

    if (ifRangeMatches) {
      const rangeResult = parseRangeHeader(rangeHeader, totalSize);
      if (rangeResult === "unsatisfiable") {
        return new Response(null, {
          status: 416,
          headers: {
            ...commonCacheHeaders,
            "Content-Range": `bytes */${totalSize}`,
          },
        });
      } else if (rangeResult !== "invalid") {
        parsedRange = rangeResult;
      }
    }
  }

  try {
    const readResult = await adapter.readStream({
      bucket: fileBucket,
      objectPath: fileObjectPath,
      range: parsedRange,
    });

    if (!readResult) {
      return NextResponse.json({ error: "PDF unavailable." }, { status: 404 });
    }

    if (readResult.isPartial) {
      const contentRange =
        readResult.contentRange ||
        (parsedRange
          ? `bytes ${parsedRange.start}-${parsedRange.end}/${readResult.totalSize ?? totalSize ?? "*"}`
          : undefined);
      const contentLength =
        readResult.contentLength !== null
          ? String(readResult.contentLength)
          : parsedRange
            ? String(parsedRange.end - parsedRange.start + 1)
            : undefined;

      return new Response(readResult.stream, {
        status: 206,
        headers: {
          ...commonCacheHeaders,
          "Content-Type": "application/pdf",
          "Content-Disposition": `inline; filename="${filename}"`,
          ...(contentRange ? { "Content-Range": contentRange } : {}),
          ...(contentLength ? { "Content-Length": contentLength } : {}),
        },
      });
    }

    const contentLength =
      readResult.contentLength !== null
        ? String(readResult.contentLength)
        : totalSize !== null
          ? String(totalSize)
          : undefined;

    return new Response(readResult.stream, {
      status: 200,
      headers: {
        ...commonCacheHeaders,
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="${filename}"`,
        ...(contentLength ? { "Content-Length": contentLength } : {}),
      },
    });
  } catch {
    return NextResponse.json({ error: "PDF unavailable." }, { status: 404 });
  }
}
