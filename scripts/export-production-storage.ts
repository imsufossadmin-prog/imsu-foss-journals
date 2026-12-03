import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StorageClient } from "@supabase/storage-js";
import dotenv from "dotenv";
import pg from "pg";

dotenv.config();

const TARGET_BUCKETS = [
  "published-articles",
  "academic-private",
  "private-academic-files",
] as const;

const PAGE_LIMIT = 1000;
const DOWNLOAD_CONCURRENCY = 5;
const MAX_RETRIES = 3;

interface StoredFileRow {
  id: string;
  bucket: string;
  objectPath: string;
  originalFileName: string;
  mimeType: string;
  sizeBytes: string; // pg returns bigint as string
  checksumSha256: string | null;
}

interface DiscoveredStorageObject {
  bucket: string;
  objectPath: string;
  storageObjectId: string;
  storageSizeBytes: number | null;
  storageMimeType: string | null;
  updatedAt: string | null;
}

type ExportFileStatus =
  | "downloaded"
  | "reused_existing"
  | "missing_in_storage"
  | "conflict_existing_size_mismatch"
  | "failed";

interface ManifestFileEntry {
  bucket: string;
  objectPath: string;
  relativePath: string;
  inStoredFile: boolean;
  inStorageListing: boolean;
  storedFileId: string | null;
  storageObjectId: string | null;
  originalFileName: string | null;
  mimeType: string | null;
  expectedBytes: number | null;
  storageMetadataBytes: number | null;
  downloadedBytes: number | null;
  sha256: string | null;
  sizeMismatch: boolean;
  zeroByte: boolean;
  status: ExportFileStatus;
  error?: string;
}

interface StorageManifest {
  generatedAt: string;
  backupRoot: string;
  bucketsScanned: string[];
  summary: {
    storedFileRows: number;
    discoveredStorageObjects: number;
    totalReconciledKeys: number;
    indexedAndPresent: number;
    unindexedInStorage: number;
    missingFromStorage: number;
    downloadedOk: number;
    reusedExisting: number;
    failedDownloads: number;
    sizeMismatches: number;
    zeroByteFiles: number;
    totalVerifiedBytes: number;
  };
  perBucketSummary: Record<
    string,
    {
      storedFileRows: number;
      discoveredStorageObjects: number;
      unindexedInStorage: number;
      missingFromStorage: number;
      downloadedOk: number;
      reusedExisting: number;
      failedDownloads: number;
      totalVerifiedBytes: number;
    }
  >;
  reconciliation: {
    unindexedObjects: Array<{
      bucket: string;
      objectPath: string;
      storageObjectId: string | null;
      downloadedBytes: number | null;
      sha256: string | null;
      status: ExportFileStatus;
    }>;
    missingFromStorage: Array<{
      bucket: string;
      objectPath: string;
      storedFileId: string;
      expectedBytes: number | null;
      error?: string;
    }>;
    sizeMismatches: Array<{
      bucket: string;
      objectPath: string;
      expectedBytes: number | null;
      storageMetadataBytes: number | null;
      downloadedBytes: number | null;
    }>;
    failedDownloads: Array<{
      bucket: string;
      objectPath: string;
      status: ExportFileStatus;
      error: string;
    }>;
  };
  files: ManifestFileEntry[];
}

function getBackupRoot(): string {
  const configured = process.env.BACKUP_ROOT?.trim();
  const root = path.resolve(
    configured || path.join(os.homedir(), "imsufoss-backups"),
  );
  const repoRoot = path.resolve(process.cwd());

  if (root === repoRoot || root.startsWith(`${repoRoot}${path.sep}`)) {
    throw new Error(
      `Refusing to write backups inside repository directory (${repoRoot}). Set BACKUP_ROOT outside the repo.`,
    );
  }

  return root;
}

function sanitizeDatabaseUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.port === "6543" || !parsed.port) {
    parsed.port = "5432";
  }
  for (const param of [
    "pgbouncer",
    "connection_limit",
    "pool_timeout",
    "schema",
    "sslmode",
  ]) {
    parsed.searchParams.delete(param);
  }
  return parsed.toString();
}

function normalizeObjectPath(objectPath: string): string {
  return objectPath.replace(/^\/+/, "");
}

function makeObjectKey(bucket: string, objectPath: string): string {
  return `${bucket}::${normalizeObjectPath(objectPath)}`;
}

function resolveSafeDestination(
  storageRoot: string,
  bucket: string,
  objectPath: string,
): string {
  const normalized = normalizeObjectPath(objectPath);
  const bucketRoot = path.resolve(storageRoot, bucket);
  const dest = path.resolve(bucketRoot, normalized);

  if (dest !== bucketRoot && !dest.startsWith(`${bucketRoot}${path.sep}`)) {
    throw new Error(
      `Blocked unsafe object path traversal attempt: ${bucket}/${objectPath}`,
    );
  }

  return dest;
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withRetries<T>(
  label: string,
  operation: () => Promise<T>,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt < MAX_RETRIES) {
        const backoffMs = 500 * Math.pow(2, attempt - 1);
        console.warn(
          `[Retry ${attempt}/${MAX_RETRIES - 1}] ${label} failed; waiting ${backoffMs}ms...`,
        );
        await sleep(backoffMs);
      }
    }
  }
  throw lastError;
}

async function fetchStoredFiles(databaseUrl: string): Promise<StoredFileRow[]> {
  const client = new pg.Client({
    connectionString: sanitizeDatabaseUrl(databaseUrl),
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();
  try {
    const { rows } = await client.query<StoredFileRow>(`
      SELECT
        id,
        bucket,
        "objectPath",
        "originalFileName",
        "mimeType",
        "sizeBytes"::text AS "sizeBytes",
        "checksumSha256"
      FROM public."StoredFile"
      ORDER BY bucket ASC, "objectPath" ASC;
    `);
    return rows;
  } finally {
    await client.end();
  }
}

async function listBucketRecursively(
  storage: StorageClient,
  bucket: string,
): Promise<DiscoveredStorageObject[]> {
  const discovered: DiscoveredStorageObject[] = [];
  const prefixQueue: string[] = [""];
  const visitedPrefixes = new Set<string>();

  while (prefixQueue.length > 0) {
    const prefix = prefixQueue.shift()!;
    if (visitedPrefixes.has(prefix)) continue;
    visitedPrefixes.add(prefix);

    let offset = 0;

    while (true) {
      const page = await withRetries(
        `list ${bucket}/${prefix || "(root)"} offset=${offset}`,
        async () => {
          const { data, error } = await storage.from(bucket).list(prefix, {
            limit: PAGE_LIMIT,
            offset,
            sortBy: { column: "name", order: "asc" },
          });
          if (error) {
            throw new Error(error.message || "Storage list error");
          }
          return data ?? [];
        },
      );

      if (page.length === 0) {
        break;
      }

      for (const item of page) {
        if (!item.name) continue;
        const fullPath = prefix ? `${prefix}/${item.name}` : item.name;

        // In Supabase Storage, virtual folders have id === null and metadata === null
        if (item.id === null) {
          prefixQueue.push(fullPath);
        } else {
          const metadata = item.metadata as
            { size?: number; mimetype?: string } | null | undefined;
          discovered.push({
            bucket,
            objectPath: normalizeObjectPath(fullPath),
            storageObjectId: item.id,
            storageSizeBytes:
              typeof metadata?.size === "number" ? metadata.size : null,
            storageMimeType:
              typeof metadata?.mimetype === "string" ? metadata.mimetype : null,
            updatedAt: item.updated_at ?? null,
          });
        }
      }

      if (page.length < PAGE_LIMIT) {
        break;
      }

      offset += page.length;
    }
  }

  return discovered;
}

async function sha256OfFile(filePath: string): Promise<{
  sha256: string;
  sizeBytes: number;
}> {
  const buffer = await fsp.readFile(filePath);
  const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
  return { sha256, sizeBytes: buffer.byteLength };
}

async function exportSingleObject(
  storage: StorageClient,
  storageRoot: string,
  entry: {
    bucket: string;
    objectPath: string;
    storedFile?: StoredFileRow;
    discovered?: DiscoveredStorageObject;
  },
): Promise<ManifestFileEntry> {
  const { bucket, objectPath, storedFile, discovered } = entry;
  const expectedBytes = storedFile ? Number(storedFile.sizeBytes) : null;
  const storageMetadataBytes = discovered?.storageSizeBytes ?? null;
  const relativePath = path.posix.join("storage", bucket, objectPath);

  const baseEntry: Omit<
    ManifestFileEntry,
    "downloadedBytes" | "sha256" | "sizeMismatch" | "zeroByte" | "status"
  > = {
    bucket,
    objectPath,
    relativePath,
    inStoredFile: Boolean(storedFile),
    inStorageListing: Boolean(discovered),
    storedFileId: storedFile?.id ?? null,
    storageObjectId: discovered?.storageObjectId ?? null,
    originalFileName: storedFile?.originalFileName ?? null,
    mimeType: storedFile?.mimeType ?? discovered?.storageMimeType ?? null,
    expectedBytes,
    storageMetadataBytes,
  };

  let destPath: string;
  try {
    destPath = resolveSafeDestination(storageRoot, bucket, objectPath);
  } catch (error) {
    return {
      ...baseEntry,
      downloadedBytes: null,
      sha256: null,
      sizeMismatch: false,
      zeroByte: false,
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
    };
  }

  // Never overwrite existing files: verify and reuse if already present with matching size
  if (fs.existsSync(destPath)) {
    const existing = await sha256OfFile(destPath);
    const referenceBytes = expectedBytes ?? storageMetadataBytes;
    if (referenceBytes !== null && existing.sizeBytes !== referenceBytes) {
      return {
        ...baseEntry,
        downloadedBytes: existing.sizeBytes,
        sha256: existing.sha256,
        sizeMismatch: true,
        zeroByte: existing.sizeBytes === 0,
        status: "conflict_existing_size_mismatch",
        error: `Existing local file size (${existing.sizeBytes}) does not match expected size (${referenceBytes}); refusing to overwrite.`,
      };
    }

    return {
      ...baseEntry,
      downloadedBytes: existing.sizeBytes,
      sha256: existing.sha256,
      sizeMismatch: false,
      zeroByte: existing.sizeBytes === 0,
      status: "reused_existing",
    };
  }

  try {
    const buffer = await withRetries(
      `download ${bucket}/${objectPath}`,
      async () => {
        const { data, error } = await storage.from(bucket).download(objectPath);
        if (error || !data) {
          const message = error?.message || "Empty download payload";
          const wrapped = new Error(message) as Error & {
            statusCode?: number;
          };
          if (
            message.toLowerCase().includes("not found") ||
            message.includes("404")
          ) {
            wrapped.statusCode = 404;
          }
          throw wrapped;
        }
        return Buffer.from(await data.arrayBuffer());
      },
    );

    const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
    const downloadedBytes = buffer.byteLength;

    await fsp.mkdir(path.dirname(destPath), { recursive: true, mode: 0o700 });
    // Exclusive write ('wx') guarantees we never overwrite an existing file
    await fsp.writeFile(destPath, buffer, { flag: "wx", mode: 0o600 });

    const sizeMismatch =
      (expectedBytes !== null && downloadedBytes !== expectedBytes) ||
      (storageMetadataBytes !== null &&
        downloadedBytes !== storageMetadataBytes);

    return {
      ...baseEntry,
      downloadedBytes,
      sha256,
      sizeMismatch,
      zeroByte: downloadedBytes === 0,
      status: "downloaded",
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const isNotFound =
      !discovered &&
      (message.toLowerCase().includes("not found") ||
        message.includes("404") ||
        message.toLowerCase().includes("object not found"));

    return {
      ...baseEntry,
      downloadedBytes: null,
      sha256: null,
      sizeMismatch: false,
      zeroByte: false,
      status: isNotFound ? "missing_in_storage" : "failed",
      error: message,
    };
  }
}

async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function consume() {
    while (true) {
      const current = nextIndex++;
      if (current >= items.length) return;
      results[current] = await worker(items[current], current);
    }
  }

  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    () => consume(),
  );
  await Promise.all(workers);
  return results;
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const secretKey = process.env.SUPABASE_SECRET_KEY?.trim();

  if (!databaseUrl || !supabaseUrl || !secretKey) {
    throw new Error(
      "Missing required environment variables: DATABASE_URL, NEXT_PUBLIC_SUPABASE_URL, and SUPABASE_SECRET_KEY are required.",
    );
  }

  const backupRoot = getBackupRoot();
  const storageRoot = path.join(backupRoot, "storage");
  const manifestsDir = path.join(backupRoot, "manifests");
  const manifestPath = path.join(manifestsDir, "storage_manifest.json");

  await fsp.mkdir(storageRoot, { recursive: true, mode: 0o700 });
  await fsp.mkdir(manifestsDir, { recursive: true, mode: 0o700 });

  console.log("=== IMSUFOSS PRODUCTION STORAGE EXPORT & RECONCILIATION ===");
  console.log(`Backup Root: ${backupRoot}`);
  console.log(`Buckets:     ${TARGET_BUCKETS.join(", ")}\n`);

  // 1. Load all indexed StoredFile records from PostgreSQL
  const storedFiles = await fetchStoredFiles(databaseUrl);
  const storedFileMap = new Map<string, StoredFileRow>();
  for (const row of storedFiles) {
    const normalizedPath = normalizeObjectPath(row.objectPath);
    storedFileMap.set(makeObjectKey(row.bucket, normalizedPath), {
      ...row,
      objectPath: normalizedPath,
    });
  }
  console.log(`Loaded ${storedFiles.length} rows from public."StoredFile".`);

  // 2. Recursively list every object across all target buckets
  const storage = new StorageClient(`${supabaseUrl}/storage/v1`, {
    apikey: secretKey,
    Authorization: `Bearer ${secretKey}`,
  });

  const discoveredMap = new Map<string, DiscoveredStorageObject>();
  for (const bucket of TARGET_BUCKETS) {
    const objects = await listBucketRecursively(storage, bucket);
    console.log(
      `Discovered ${objects.length} storage objects in bucket "${bucket}".`,
    );
    for (const obj of objects) {
      discoveredMap.set(makeObjectKey(obj.bucket, obj.objectPath), obj);
    }
  }
  console.log(
    `Total discovered objects across buckets: ${discoveredMap.size}\n`,
  );

  // 3. Build union of all keys (StoredFile U storage.objects)
  const allKeys = Array.from(
    new Set<string>([...storedFileMap.keys(), ...discoveredMap.keys()]),
  ).sort();

  const workItems = allKeys.map((key) => {
    const storedFile = storedFileMap.get(key);
    const discovered = discoveredMap.get(key);
    const bucket = (discovered?.bucket ?? storedFile!.bucket)!;
    const objectPath = (discovered?.objectPath ?? storedFile!.objectPath)!;
    return { bucket, objectPath, storedFile, discovered };
  });

  console.log(
    `Exporting ${workItems.length} total unique objects (concurrency=${DOWNLOAD_CONCURRENCY})...`,
  );

  let completedCount = 0;
  const manifestFiles = await runWithConcurrency(
    workItems,
    DOWNLOAD_CONCURRENCY,
    async (item) => {
      const result = await exportSingleObject(storage, storageRoot, item);
      completedCount++;
      if (completedCount % 100 === 0 || completedCount === workItems.length) {
        console.log(
          `Progress: ${completedCount}/${workItems.length} objects processed.`,
        );
      }
      return result;
    },
  );

  // 4. Compute reconciliation & per-bucket summary
  const perBucketSummary: StorageManifest["perBucketSummary"] = {};
  for (const bucket of new Set([
    ...TARGET_BUCKETS,
    ...manifestFiles.map((f) => f.bucket),
  ])) {
    perBucketSummary[bucket] = {
      storedFileRows: 0,
      discoveredStorageObjects: 0,
      unindexedInStorage: 0,
      missingFromStorage: 0,
      downloadedOk: 0,
      reusedExisting: 0,
      failedDownloads: 0,
      totalVerifiedBytes: 0,
    };
  }

  let indexedAndPresent = 0;
  let unindexedInStorage = 0;
  let missingFromStorage = 0;
  let downloadedOk = 0;
  let reusedExisting = 0;
  let failedDownloads = 0;
  let sizeMismatches = 0;
  let zeroByteFiles = 0;
  let totalVerifiedBytes = 0;

  const unindexedObjects: StorageManifest["reconciliation"]["unindexedObjects"] =
    [];
  const missingList: StorageManifest["reconciliation"]["missingFromStorage"] =
    [];
  const sizeMismatchList: StorageManifest["reconciliation"]["sizeMismatches"] =
    [];
  const failedList: StorageManifest["reconciliation"]["failedDownloads"] = [];

  for (const file of manifestFiles) {
    const bucketStats = perBucketSummary[file.bucket];

    if (file.inStoredFile) bucketStats.storedFileRows++;
    if (file.inStorageListing) bucketStats.discoveredStorageObjects++;

    if (file.inStoredFile && file.inStorageListing) {
      indexedAndPresent++;
    } else if (!file.inStoredFile && file.inStorageListing) {
      unindexedInStorage++;
      bucketStats.unindexedInStorage++;
      unindexedObjects.push({
        bucket: file.bucket,
        objectPath: file.objectPath,
        storageObjectId: file.storageObjectId,
        downloadedBytes: file.downloadedBytes,
        sha256: file.sha256,
        status: file.status,
      });
    } else if (
      file.inStoredFile &&
      !file.inStorageListing &&
      file.status === "missing_in_storage"
    ) {
      missingFromStorage++;
      bucketStats.missingFromStorage++;
      missingList.push({
        bucket: file.bucket,
        objectPath: file.objectPath,
        storedFileId: file.storedFileId!,
        expectedBytes: file.expectedBytes,
        error: file.error,
      });
    }

    if (file.status === "downloaded") {
      downloadedOk++;
      bucketStats.downloadedOk++;
      totalVerifiedBytes += file.downloadedBytes ?? 0;
      bucketStats.totalVerifiedBytes += file.downloadedBytes ?? 0;
    } else if (file.status === "reused_existing") {
      reusedExisting++;
      bucketStats.reusedExisting++;
      totalVerifiedBytes += file.downloadedBytes ?? 0;
      bucketStats.totalVerifiedBytes += file.downloadedBytes ?? 0;
    } else if (file.status !== "missing_in_storage") {
      failedDownloads++;
      bucketStats.failedDownloads++;
      failedList.push({
        bucket: file.bucket,
        objectPath: file.objectPath,
        status: file.status,
        error: file.error ?? "Unknown error",
      });
    }

    if (file.sizeMismatch) {
      sizeMismatches++;
      sizeMismatchList.push({
        bucket: file.bucket,
        objectPath: file.objectPath,
        expectedBytes: file.expectedBytes,
        storageMetadataBytes: file.storageMetadataBytes,
        downloadedBytes: file.downloadedBytes,
      });
    }

    if (file.zeroByte) {
      zeroByteFiles++;
    }
  }

  const manifest: StorageManifest = {
    generatedAt: new Date().toISOString(),
    backupRoot,
    bucketsScanned: [...TARGET_BUCKETS],
    summary: {
      storedFileRows: storedFiles.length,
      discoveredStorageObjects: discoveredMap.size,
      totalReconciledKeys: manifestFiles.length,
      indexedAndPresent,
      unindexedInStorage,
      missingFromStorage,
      downloadedOk,
      reusedExisting,
      failedDownloads,
      sizeMismatches,
      zeroByteFiles,
      totalVerifiedBytes,
    },
    perBucketSummary,
    reconciliation: {
      unindexedObjects,
      missingFromStorage: missingList,
      sizeMismatches: sizeMismatchList,
      failedDownloads: failedList,
    },
    files: manifestFiles,
  };

  await fsp.writeFile(manifestPath, JSON.stringify(manifest, null, 2), {
    mode: 0o600,
  });

  console.log("\n=== STORAGE EXPORT SUMMARY ===");
  console.log(`Manifest Written:           ${manifestPath}`);
  console.log(`StoredFile Rows (DB):       ${manifest.summary.storedFileRows}`);
  console.log(
    `Discovered Storage Objects: ${manifest.summary.discoveredStorageObjects}`,
  );
  console.log(
    `Indexed & Present:          ${manifest.summary.indexedAndPresent}`,
  );
  console.log(
    `Unindexed (Still Exported): ${manifest.summary.unindexedInStorage}`,
  );
  console.log(
    `Missing From Storage:       ${manifest.summary.missingFromStorage}`,
  );
  console.log(`Downloaded OK:              ${manifest.summary.downloadedOk}`);
  console.log(`Reused Existing:            ${manifest.summary.reusedExisting}`);
  console.log(
    `Failed Downloads:           ${manifest.summary.failedDownloads}`,
  );
  console.log(`Size Mismatches:            ${manifest.summary.sizeMismatches}`);
  console.log(`Zero-Byte Files:            ${manifest.summary.zeroByteFiles}`);
  console.log(
    `Total Verified Volume:      ${(manifest.summary.totalVerifiedBytes / (1024 * 1024)).toFixed(2)} MB`,
  );

  if (failedDownloads > 0 || sizeMismatches > 0 || missingFromStorage > 0) {
    console.error(
      "\n⚠️ Export completed with reconciliation anomalies. Inspect storage_manifest.json before proceeding.",
    );
    process.exitCode = 1;
  } else {
    console.log("\n✅ Storage export and reconciliation completed cleanly.");
  }
}

main().catch((err) => {
  console.error(
    "Storage export aborted:",
    err instanceof Error ? err.message : err,
  );
  process.exit(1);
});
