import path from "node:path";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getStorageAdapter } from "@/lib/storage/adapter";
import {
  extractPublishedMediaObjectPath,
  resolvePublicMediaUrl,
} from "@/lib/storage/media-url";
import { storageBuckets } from "@/lib/storage/paths";

function inferImageContentType(
  objectPath: string,
  fallback?: string | null,
): string {
  if (fallback && fallback.trim()) return fallback.trim();
  const ext = path.extname(objectPath).toLowerCase();
  switch (ext) {
    case ".png":
      return "image/png";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".svg":
      return "image/svg+xml";
    default:
      return "image/jpeg";
  }
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ articleSlug: string }> },
) {
  const { articleSlug } = await params;
  const article = await prisma.article.findUnique({
    where: { slug: articleSlug },
    include: {
      files: {
        where: { type: "COVER_IMAGE" },
        include: { storedFile: true },
        take: 1,
      },
    },
  });

  if (!article || !article.isPublished) {
    return NextResponse.json(
      { error: "Article cover unavailable." },
      { status: 404 },
    );
  }

  const storage = getStorageAdapter();

  if (article.files.length > 0 && article.files[0].storedFile) {
    const file = article.files[0].storedFile;
    if (file.bucket !== storageBuckets.publishedArticleFiles) {
      return NextResponse.json(
        { error: "Cover unavailable." },
        { status: 404 },
      );
    }

    if (storage.driver === "supabase") {
      const signedUrl = await storage.createSignedDownloadUrl(
        file.bucket,
        file.objectPath,
        3600,
      );
      if (!signedUrl) {
        return NextResponse.json(
          { error: "Cover unavailable." },
          { status: 404 },
        );
      }
      return NextResponse.redirect(signedUrl);
    }

    const readResult = await storage.readStream({
      bucket: file.bucket,
      objectPath: file.objectPath,
    });
    if (!readResult) {
      return NextResponse.json(
        { error: "Cover unavailable." },
        { status: 404 },
      );
    }
    return new Response(readResult.stream, {
      status: 200,
      headers: {
        "Content-Type": inferImageContentType(
          file.objectPath,
          file.mimeType ?? readResult.contentType,
        ),
        "Cache-Control":
          "public, max-age=86400, s-maxage=31536000, stale-while-revalidate=86400",
        "X-Content-Type-Options": "nosniff",
        ...(readResult.contentLength !== null
          ? { "Content-Length": String(readResult.contentLength) }
          : {}),
      },
    });
  }

  if (article.coverImageUrl) {
    if (storage.driver === "local") {
      const objectPath = extractPublishedMediaObjectPath(article.coverImageUrl);
      if (objectPath) {
        const readResult = await storage.readStream({
          bucket: storageBuckets.publishedArticleFiles,
          objectPath,
        });
        if (!readResult) {
          return NextResponse.json(
            { error: "Cover unavailable." },
            { status: 404 },
          );
        }
        return new Response(readResult.stream, {
          status: 200,
          headers: {
            "Content-Type": inferImageContentType(
              objectPath,
              readResult.contentType,
            ),
            "Cache-Control":
              "public, max-age=86400, s-maxage=31536000, stale-while-revalidate=86400",
            "X-Content-Type-Options": "nosniff",
            ...(readResult.contentLength !== null
              ? { "Content-Length": String(readResult.contentLength) }
              : {}),
          },
        });
      }
    }

    const resolved = resolvePublicMediaUrl(article.coverImageUrl);
    if (resolved) {
      return NextResponse.redirect(resolved);
    }
  }

  return NextResponse.json(
    { error: "No cover page found for this article." },
    { status: 404 },
  );
}
