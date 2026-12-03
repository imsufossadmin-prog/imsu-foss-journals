import "server-only";

import path from "node:path";
import { NextResponse } from "next/server";

import { getStorageAdapter } from "@/lib/storage/adapter";

function inferContentType(
  objectPath: string,
  mimeType?: string | null,
): string {
  if (mimeType && mimeType.trim()) return mimeType.trim();
  const ext = path.extname(objectPath).toLowerCase();
  switch (ext) {
    case ".pdf":
      return "application/pdf";
    case ".docx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case ".doc":
      return "application/msword";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    default:
      return "application/octet-stream";
  }
}

function sanitizeDownloadFilename(
  originalFileName?: string | null,
  fallbackPath?: string,
): string {
  const raw =
    originalFileName?.trim() ||
    (fallbackPath ? path.basename(fallbackPath) : "download");
  return raw.replace(/[\r\n"\\]/g, "_");
}

/**
 * Serves an already-authorized private file.
 * - Under `STORAGE_DRIVER="supabase"`: preserves short-lived signed URL redirect via Admin client
 *   (avoiding split-brain user-JWT Storage RLS dependencies).
 * - Under `STORAGE_DRIVER="local"`: streams bytes directly from `LOCAL_STORAGE_ROOT` with
 *   `Cache-Control: private, no-store` and safe `Content-Disposition`.
 */
export async function streamPrivateFileResponse(input: {
  bucket: string;
  objectPath: string;
  originalFileName?: string | null;
  mimeType?: string | null;
  expiresInSeconds?: number;
  notFoundMessage?: string;
  errorStatus?: number;
}): Promise<Response> {
  const adapter = getStorageAdapter();
  const notFoundMessage = input.notFoundMessage ?? "File unavailable.";

  if (adapter.driver === "supabase") {
    const signedUrl = await adapter.createSignedDownloadUrl(
      input.bucket,
      input.objectPath,
      input.expiresInSeconds ?? 60,
    );
    if (!signedUrl) {
      return NextResponse.json(
        { error: notFoundMessage },
        { status: input.errorStatus ?? 404 },
      );
    }
    return NextResponse.redirect(signedUrl);
  }

  const readResult = await adapter.readStream({
    bucket: input.bucket,
    objectPath: input.objectPath,
  });

  if (!readResult) {
    return NextResponse.json({ error: notFoundMessage }, { status: 404 });
  }

  const filename = sanitizeDownloadFilename(
    input.originalFileName,
    input.objectPath,
  );
  const contentType = inferContentType(
    input.objectPath,
    input.mimeType ?? readResult.contentType,
  );

  return new Response(readResult.stream, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Disposition": `inline; filename="${filename}"`,
      "Cache-Control": "private, no-store, max-age=0",
      "X-Content-Type-Options": "nosniff",
      ...(readResult.contentLength !== null
        ? { "Content-Length": String(readResult.contentLength) }
        : {}),
    },
  });
}
