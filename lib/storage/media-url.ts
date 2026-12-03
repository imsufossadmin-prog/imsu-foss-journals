export type StorageDriver = "supabase" | "local";

const SUPABASE_PUBLISHED_PREFIX_RE =
  /^https?:\/\/[^/]+\/storage\/v1\/object\/public\/published-articles\/([^?#]+)/i;
const LOCAL_MEDIA_PREFIX_RE = /^\/api\/media\/([^?#]+)/i;

export function getStorageDriver(override?: string | null): StorageDriver {
  const raw = (override ?? process.env.STORAGE_DRIVER ?? "")
    .trim()
    .toLowerCase();
  if (raw === "supabase") return "supabase";
  return "local";
}

export function encodeStorageObjectPath(objectPath: string): string {
  return objectPath
    .replace(/^\/+/, "")
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/**
 * Extracts the bucket-relative object path inside `published-articles`
 * from either a legacy Supabase public URL or a first-party `/api/media/...` URL.
 */
export function extractPublishedMediaObjectPath(
  url: string | null | undefined,
): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;

  const supabaseMatch = trimmed.match(SUPABASE_PUBLISHED_PREFIX_RE);
  if (supabaseMatch?.[1]) {
    try {
      return decodeURIComponent(supabaseMatch[1]).replace(/^\/+/, "");
    } catch {
      return supabaseMatch[1].replace(/^\/+/, "");
    }
  }

  const localMatch = trimmed.match(LOCAL_MEDIA_PREFIX_RE);
  if (localMatch?.[1]) {
    try {
      return decodeURIComponent(localMatch[1]).replace(/^\/+/, "");
    } catch {
      return localMatch[1].replace(/^\/+/, "");
    }
  }

  return null;
}

/**
 * Transparently resolves public media URLs (`Article.coverImageUrl`, `Announcement.imageUrl`).
 * When `STORAGE_DRIVER="local"`, legacy Supabase Storage public URLs pointing to
 * `published-articles` are rewritten to first-party `/api/media/<objectPath>`.
 * When `STORAGE_DRIVER="supabase"` (default), existing URLs are preserved verbatim.
 */
export function resolvePublicMediaUrl(
  url: string | null | undefined,
  options?: { driver?: StorageDriver },
): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;

  const driver = options?.driver ?? getStorageDriver();
  if (driver !== "local") {
    return trimmed;
  }

  const supabaseMatch = trimmed.match(SUPABASE_PUBLISHED_PREFIX_RE);
  if (supabaseMatch?.[1]) {
    const rawPath = supabaseMatch[1].replace(/^\/+/, "");
    let decodedPath = rawPath;
    try {
      decodedPath = decodeURIComponent(rawPath);
    } catch {
      // Keep original path segments if malformed percent encoding
    }
    return `/api/media/${encodeStorageObjectPath(decodedPath)}`;
  }

  return trimmed;
}
