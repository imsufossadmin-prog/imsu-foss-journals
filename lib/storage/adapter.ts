import "server-only";

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

import {
  encodeStorageObjectPath,
  getStorageDriver,
  type StorageDriver,
} from "@/lib/storage/media-url";
import { storageBuckets } from "@/lib/storage/paths";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  getSupabaseEnvironment,
  hasSupabaseEnvironment,
} from "@/lib/supabase/config";

export interface StorageByteRange {
  start: number;
  end: number;
}

export interface StorageUploadParams {
  bucket: string;
  objectPath: string;
  body: Buffer | Uint8Array;
  contentType?: string;
  upsert?: boolean;
}

export interface StorageObjectMetadata {
  sizeBytes: number;
  lastModified?: Date;
}

export interface StorageReadStreamResult {
  stream: ReadableStream<Uint8Array>;
  totalSize: number | null;
  contentLength: number | null;
  isPartial: boolean;
  contentRange?: string;
  lastModified?: Date;
  contentType?: string;
}

export interface StorageAdapter {
  readonly driver: StorageDriver;
  upload(params: StorageUploadParams): Promise<void>;
  remove(bucket: string, objectPaths: string[]): Promise<void>;
  head(
    bucket: string,
    objectPath: string,
  ): Promise<StorageObjectMetadata | null>;
  readStream(params: {
    bucket: string;
    objectPath: string;
    range?: StorageByteRange | null;
  }): Promise<StorageReadStreamResult | null>;
  getPublicUrl(bucket: string, objectPath: string): string;
  createSignedDownloadUrl(
    bucket: string,
    objectPath: string,
    expiresInSeconds: number,
  ): Promise<string | null>;
}

const VALID_BUCKET_RE = /^[a-z0-9][a-z0-9-]*$/;

export class StoragePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoragePathError";
  }
}

export function getLocalStorageRoot(override?: string | null): string {
  const raw = (override ?? process.env.LOCAL_STORAGE_ROOT ?? "").trim();
  return path.resolve(
    /* turbopackIgnore: true */ raw || "/data/imsufoss-storage",
  );
}

export function resolveSafeLocalPath(
  storageRoot: string,
  bucket: string,
  objectPath: string,
): string {
  if (!VALID_BUCKET_RE.test(bucket)) {
    throw new StoragePathError(`Invalid storage bucket name: ${bucket}`);
  }
  if (!objectPath || objectPath.includes("\0")) {
    throw new StoragePathError("Invalid storage object path.");
  }

  const normalized = objectPath.replace(/^\/+/, "");
  if (!normalized) {
    throw new StoragePathError("Empty storage object path.");
  }

  // Reject explicit traversal segments before resolution as defense in depth
  const rawSegments = normalized.split(/[\\/]+/);
  if (rawSegments.some((seg) => seg === ".." || seg === ".")) {
    throw new StoragePathError(
      `Path traversal segment rejected: ${bucket}/${objectPath}`,
    );
  }

  const resolvedRoot = path.resolve(/* turbopackIgnore: true */ storageRoot);
  const bucketRoot = path.resolve(
    /* turbopackIgnore: true */ resolvedRoot,
    bucket,
  );
  if (
    bucketRoot !== resolvedRoot &&
    !bucketRoot.startsWith(`${resolvedRoot}${path.sep}`)
  ) {
    throw new StoragePathError("Bucket root escaped storage root.");
  }

  const dest = path.resolve(/* turbopackIgnore: true */ bucketRoot, normalized);
  if (!dest.startsWith(`${bucketRoot}${path.sep}`)) {
    throw new StoragePathError(
      `Resolved path escaped bucket root: ${bucket}/${objectPath}`,
    );
  }

  return dest;
}

export class LocalStorageAdapter implements StorageAdapter {
  readonly driver: StorageDriver = "local";
  private readonly rootDir: string;

  constructor(rootDir?: string) {
    this.rootDir = getLocalStorageRoot(rootDir);
  }

  async upload(params: StorageUploadParams): Promise<void> {
    const dest = resolveSafeLocalPath(
      this.rootDir,
      params.bucket,
      params.objectPath,
    );
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    const flag = params.upsert ? "w" : "wx";
    await fsp.writeFile(dest, params.body, { flag });
  }

  async remove(bucket: string, objectPaths: string[]): Promise<void> {
    if (!objectPaths.length) return;
    await Promise.all(
      objectPaths.map(async (objectPath) => {
        try {
          const dest = resolveSafeLocalPath(this.rootDir, bucket, objectPath);
          await fsp.unlink(dest);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code !== "ENOENT") {
            throw err;
          }
        }
      }),
    );
  }

  async head(
    bucket: string,
    objectPath: string,
  ): Promise<StorageObjectMetadata | null> {
    try {
      const dest = resolveSafeLocalPath(this.rootDir, bucket, objectPath);
      const stat = await fsp.stat(dest);
      if (!stat.isFile()) return null;
      return {
        sizeBytes: stat.size,
        lastModified: stat.mtime,
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || err instanceof StoragePathError) {
        return null;
      }
      throw err;
    }
  }

  async readStream(params: {
    bucket: string;
    objectPath: string;
    range?: StorageByteRange | null;
  }): Promise<StorageReadStreamResult | null> {
    let dest: string;
    try {
      dest = resolveSafeLocalPath(
        this.rootDir,
        params.bucket,
        params.objectPath,
      );
    } catch {
      return null;
    }

    let stat: fs.Stats;
    try {
      stat = await fsp.stat(dest);
      if (!stat.isFile()) return null;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") return null;
      throw err;
    }

    const totalSize = stat.size;
    if (params.range) {
      const start = Math.max(0, params.range.start);
      const end = Math.min(totalSize - 1, params.range.end);
      if (start > end || start >= totalSize) {
        return null;
      }
      const nodeStream = fs.createReadStream(dest, { start, end });
      const webStream = Readable.toWeb(
        nodeStream,
      ) as unknown as ReadableStream<Uint8Array>;
      return {
        stream: webStream,
        totalSize,
        contentLength: end - start + 1,
        isPartial: true,
        contentRange: `bytes ${start}-${end}/${totalSize}`,
        lastModified: stat.mtime,
      };
    }

    const nodeStream = fs.createReadStream(dest);
    const webStream = Readable.toWeb(
      nodeStream,
    ) as unknown as ReadableStream<Uint8Array>;
    return {
      stream: webStream,
      totalSize,
      contentLength: totalSize,
      isPartial: false,
      lastModified: stat.mtime,
    };
  }

  getPublicUrl(bucket: string, objectPath: string): string {
    if (bucket !== storageBuckets.publishedArticleFiles) {
      throw new StoragePathError(
        `Public URLs are only permitted for "${storageBuckets.publishedArticleFiles}".`,
      );
    }
    // Validate traversal safety before generating public URL
    resolveSafeLocalPath(this.rootDir, bucket, objectPath);
    return `/api/media/${encodeStorageObjectPath(objectPath)}`;
  }

  async createSignedDownloadUrl(): Promise<string | null> {
    // Local storage streams directly via authenticated server routes rather than redirecting
    return null;
  }
}

export class SupabaseStorageAdapter implements StorageAdapter {
  readonly driver: StorageDriver = "supabase";

  async upload(params: StorageUploadParams): Promise<void> {
    const supabase = createAdminClient();
    const { error } = await supabase.storage
      .from(params.bucket)
      .upload(params.objectPath, params.body, {
        contentType: params.contentType,
        upsert: params.upsert ?? false,
        duplex: "half",
      });
    if (error) {
      throw new Error(error.message || "Supabase storage upload failed.");
    }
  }

  async remove(bucket: string, objectPaths: string[]): Promise<void> {
    if (!objectPaths.length) return;
    if (!process.env.SUPABASE_SECRET_KEY?.trim()) return;
    const supabase = createAdminClient();
    const { error } = await supabase.storage.from(bucket).remove(objectPaths);
    if (error) {
      throw new Error(error.message || "Supabase storage remove failed.");
    }
  }

  async head(
    bucket: string,
    objectPath: string,
  ): Promise<StorageObjectMetadata | null> {
    if (
      bucket === storageBuckets.publishedArticleFiles &&
      hasSupabaseEnvironment()
    ) {
      try {
        const publicUrl = this.getPublicUrl(bucket, objectPath);
        const res = await fetch(publicUrl, {
          method: "HEAD",
          cache: "no-store",
        });
        if (!res.ok) return null;
        const cl = res.headers.get("content-length");
        const lm = res.headers.get("last-modified");
        return {
          sizeBytes: cl ? Number(cl) : 0,
          lastModified: lm ? new Date(lm) : undefined,
        };
      } catch {
        return null;
      }
    }
    return null;
  }

  async readStream(params: {
    bucket: string;
    objectPath: string;
    range?: StorageByteRange | null;
  }): Promise<StorageReadStreamResult | null> {
    const { bucket, objectPath, range } = params;

    // 1. Direct public fetch for published-articles with upstream Range pass-through
    if (
      bucket === storageBuckets.publishedArticleFiles &&
      hasSupabaseEnvironment()
    ) {
      try {
        const publicUrl = this.getPublicUrl(bucket, objectPath);
        const upstreamHeaders: Record<string, string> = {};
        if (range) {
          upstreamHeaders["Range"] = `bytes=${range.start}-${range.end}`;
        }

        const upstreamRes = await fetch(publicUrl, {
          headers: upstreamHeaders,
          cache: "no-store",
        });

        if (upstreamRes.ok && upstreamRes.body) {
          const contentType =
            upstreamRes.headers.get("content-type") || undefined;
          const lm = upstreamRes.headers.get("last-modified");
          const lastModified = lm ? new Date(lm) : undefined;

          if (upstreamRes.status === 206) {
            const contentRange =
              upstreamRes.headers.get("content-range") || undefined;
            const clHeader = upstreamRes.headers.get("content-length");
            const contentLength = clHeader
              ? Number(clHeader)
              : range
                ? range.end - range.start + 1
                : null;
            const totalMatch = contentRange?.match(/\/(\d+)$/);
            const totalSize = totalMatch ? Number(totalMatch[1]) : null;

            return {
              stream: upstreamRes.body,
              totalSize,
              contentLength,
              isPartial: true,
              contentRange,
              lastModified,
              contentType,
            };
          }

          if (range) {
            const fullBuffer = await upstreamRes.arrayBuffer();
            const sliced = fullBuffer.slice(range.start, range.end + 1);
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array(sliced));
                controller.close();
              },
            });
            return {
              stream,
              totalSize: fullBuffer.byteLength,
              contentLength: sliced.byteLength,
              isPartial: true,
              contentRange: `bytes ${range.start}-${range.end}/${fullBuffer.byteLength}`,
              lastModified,
              contentType,
            };
          }

          const clHeader = upstreamRes.headers.get("content-length");
          const size = clHeader ? Number(clHeader) : null;
          return {
            stream: upstreamRes.body,
            totalSize: size,
            contentLength: size,
            isPartial: false,
            lastModified,
            contentType,
          };
        }
      } catch {
        // Fall through to Admin SDK download
      }
    }

    // 2. Admin SDK fallback download
    if (!process.env.SUPABASE_SECRET_KEY?.trim()) {
      return null;
    }

    try {
      const supabase = createAdminClient();
      const { data, error } = await supabase.storage
        .from(bucket)
        .download(objectPath);
      if (error || !data) return null;

      if (range) {
        const arrayBuffer = await data.arrayBuffer();
        const end = Math.min(range.end, arrayBuffer.byteLength - 1);
        const sliced = arrayBuffer.slice(range.start, end + 1);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(sliced));
            controller.close();
          },
        });
        return {
          stream,
          totalSize: arrayBuffer.byteLength,
          contentLength: sliced.byteLength,
          isPartial: true,
          contentRange: `bytes ${range.start}-${end}/${arrayBuffer.byteLength}`,
          contentType: data.type || undefined,
        };
      }

      return {
        stream: data.stream() as unknown as ReadableStream<Uint8Array>,
        totalSize: data.size,
        contentLength: data.size,
        isPartial: false,
        contentType: data.type || undefined,
      };
    } catch {
      return null;
    }
  }

  getPublicUrl(bucket: string, objectPath: string): string {
    const { url } = getSupabaseEnvironment();
    const cleanBase = url.replace(/\/$/, "");
    const cleanPath = encodeStorageObjectPath(objectPath);
    return `${cleanBase}/storage/v1/object/public/${bucket}/${cleanPath}`;
  }

  async createSignedDownloadUrl(
    bucket: string,
    objectPath: string,
    expiresInSeconds: number,
  ): Promise<string | null> {
    const supabase = createAdminClient();
    const { data, error } = await supabase.storage
      .from(bucket)
      .createSignedUrl(objectPath, expiresInSeconds);
    if (error || !data?.signedUrl) {
      return null;
    }
    return data.signedUrl;
  }
}

export function getStorageAdapter(options?: {
  driver?: StorageDriver;
  localRoot?: string;
}): StorageAdapter {
  const driver = options?.driver ?? getStorageDriver();
  if (driver === "local") {
    return new LocalStorageAdapter(options?.localRoot);
  }
  return new SupabaseStorageAdapter();
}
