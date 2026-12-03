import "server-only";

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

import {
  encodeStorageObjectPath,
  type StorageDriver,
} from "@/lib/storage/media-url";
import { storageBuckets } from "@/lib/storage/paths";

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

export function getStorageAdapter(options?: {
  driver?: StorageDriver;
  localRoot?: string;
}): StorageAdapter {
  return new LocalStorageAdapter(options?.localRoot);
}
