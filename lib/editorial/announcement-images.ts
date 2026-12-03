import { getStorageAdapter } from "@/lib/storage/adapter";
import { storageBuckets } from "@/lib/storage/paths";

export const ALLOWED_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
]);

export const MAX_IMAGE_SIZE_BYTES = 15 * 1024 * 1024; // 15MB

export function validateAnnouncementImageFile(
  file: { size: number; type?: string } | null | undefined,
): { valid: boolean; error?: string } {
  if (!file || file.size === 0) {
    return { valid: true };
  }

  if (file.size > MAX_IMAGE_SIZE_BYTES) {
    return {
      valid: false,
      error: "Image exceeds 15MB limit. Please upload an image under 15MB.",
    };
  }

  const mimeType = file.type?.toLowerCase();
  if (mimeType && !ALLOWED_IMAGE_TYPES.has(mimeType)) {
    return {
      valid: false,
      error:
        "Unsupported image format. Please upload a JPG, PNG, WEBP, or GIF image.",
    };
  }

  return { valid: true };
}

export async function uploadAnnouncementImage(
  imageFile: File,
): Promise<{ url?: string; error?: string }> {
  const validation = validateAnnouncementImageFile(imageFile);
  if (!validation.valid) {
    return { error: validation.error };
  }

  try {
    const storage = getStorageAdapter();
    const imgArrayBuffer = await imageFile.arrayBuffer();
    const imgBuffer = Buffer.from(imgArrayBuffer);
    const imgFileName = imageFile.name.replace(/[^a-zA-Z0-9.-]/g, "_");
    const imgPath = `announcements/${Date.now()}_${imgFileName}`;

    const mimeType = imageFile.type?.toLowerCase() || "image/jpeg";
    await storage.upload({
      bucket: storageBuckets.publishedArticleFiles,
      objectPath: imgPath,
      body: imgBuffer,
      contentType: mimeType,
      upsert: true,
    });

    const publicUrl = storage.getPublicUrl(
      storageBuckets.publishedArticleFiles,
      imgPath,
    );

    return { url: publicUrl };
  } catch (err) {
    console.error("Storage upload exception:", err);
    return {
      error: `Storage upload error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
