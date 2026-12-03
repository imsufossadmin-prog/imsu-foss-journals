import path from "node:path";
import { NextResponse } from "next/server";

import { getStorageAdapter, StoragePathError } from "@/lib/storage/adapter";
import { storageBuckets } from "@/lib/storage/paths";

export const runtime = "nodejs";

const PUBLIC_MEDIA_MIME_BY_EXT: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".pdf": "application/pdf",
};

function getMediaContentType(objectPath: string, fallback?: string): string {
  const ext = path.extname(objectPath).toLowerCase();
  return (
    PUBLIC_MEDIA_MIME_BY_EXT[ext] ?? fallback ?? "application/octet-stream"
  );
}

function buildPublicMediaHeaders(input: {
  etag: string;
  contentType: string;
  contentLength: number | null;
  lastModified?: Date;
}): Record<string, string> {
  return {
    "Content-Type": input.contentType,
    ETag: input.etag,
    "Cache-Control": "public, max-age=31536000, immutable",
    "CDN-Cache-Control": "public, max-age=31536000, immutable",
    "X-Content-Type-Options": "nosniff",
    ...(input.lastModified
      ? { "Last-Modified": input.lastModified.toUTCString() }
      : {}),
    ...(input.contentLength !== null
      ? { "Content-Length": String(input.contentLength) }
      : {}),
  };
}

function validateAndJoinPathSegments(segments: string[]): string | null {
  if (!segments || segments.length === 0) return null;
  const decodedSegments: string[] = [];
  for (const seg of segments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return null;
    }
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0")
    ) {
      return null;
    }
    decodedSegments.push(decoded);
  }
  return decodedSegments.join("/");
}

async function handleMediaRequest(
  request: Request,
  segments: string[],
  isHead: boolean,
): Promise<Response> {
  const objectPath = validateAndJoinPathSegments(segments);
  if (!objectPath) {
    return NextResponse.json({ error: "Invalid media path." }, { status: 400 });
  }

  const adapter = getStorageAdapter();
  const bucket = storageBuckets.publishedArticleFiles;

  try {
    const meta = await adapter.head(bucket, objectPath);
    if (!meta && adapter.driver === "local") {
      return NextResponse.json({ error: "Media not found." }, { status: 404 });
    }

    const mtimeMs = meta?.lastModified ? meta.lastModified.getTime() : 0;
    const sizeKey = meta ? meta.sizeBytes : 0;
    const etag = `"media-${sizeKey}-${mtimeMs}"`;
    const contentType = getMediaContentType(objectPath);

    const ifNoneMatch = request.headers.get("if-none-match");
    if (meta && ifNoneMatch) {
      const clean = ifNoneMatch.trim().replace(/^W\//, "");
      if (clean === etag || ifNoneMatch.includes(etag)) {
        return new Response(null, {
          status: 304,
          headers: buildPublicMediaHeaders({
            etag,
            contentType,
            contentLength: null,
            lastModified: meta.lastModified,
          }),
        });
      }
    }

    if (isHead) {
      if (!meta) {
        return NextResponse.json(
          { error: "Media not found." },
          { status: 404 },
        );
      }
      return new Response(null, {
        status: 200,
        headers: buildPublicMediaHeaders({
          etag,
          contentType,
          contentLength: meta.sizeBytes,
          lastModified: meta.lastModified,
        }),
      });
    }

    const readResult = await adapter.readStream({ bucket, objectPath });
    if (!readResult) {
      return NextResponse.json({ error: "Media not found." }, { status: 404 });
    }

    const finalMtime = readResult.lastModified ?? meta?.lastModified;
    const finalSize = readResult.contentLength ?? meta?.sizeBytes ?? null;
    const finalEtag = `"media-${finalSize ?? 0}-${finalMtime ? finalMtime.getTime() : 0}"`;

    return new Response(readResult.stream, {
      status: 200,
      headers: buildPublicMediaHeaders({
        etag: finalEtag,
        contentType: getMediaContentType(objectPath, readResult.contentType),
        contentLength: finalSize,
        lastModified: finalMtime,
      }),
    });
  } catch (err) {
    if (err instanceof StoragePathError) {
      return NextResponse.json(
        { error: "Invalid media path." },
        { status: 400 },
      );
    }
    return NextResponse.json({ error: "Media unavailable." }, { status: 500 });
  }
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ path: string[] }> },
) {
  const { path: segments } = await params;
  return handleMediaRequest(request, segments, false);
}

export async function HEAD(
  request: Request,
  { params }: { params: Promise<{ path: string[] }> },
) {
  const { path: segments } = await params;
  return handleMediaRequest(request, segments, true);
}
