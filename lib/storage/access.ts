import "server-only";

import { requireSubmissionFileAccess } from "@/lib/auth/authorization";
import { prisma } from "@/lib/db/prisma";
import { getStorageAdapter } from "@/lib/storage/adapter";
import { streamPrivateFileResponse } from "@/lib/storage/private-response";

export async function serveSubmissionFileDownload(
  submissionFileId: string,
  expectedSubmissionId?: string,
): Promise<Response> {
  const submissionFile = await prisma.submissionFile.findUnique({
    where: { id: submissionFileId },
    select: {
      submissionId: true,
      type: true,
      storedFile: {
        select: {
          bucket: true,
          objectPath: true,
          originalFileName: true,
          mimeType: true,
        },
      },
    },
  });

  if (!submissionFile) throw new Error("Submission file not found.");
  if (
    expectedSubmissionId &&
    submissionFile.submissionId !== expectedSubmissionId
  ) {
    throw new Error("Submission file not found.");
  }

  await requireSubmissionFileAccess(
    submissionFile.submissionId,
    submissionFile.type,
  );

  return streamPrivateFileResponse({
    bucket: submissionFile.storedFile.bucket,
    objectPath: submissionFile.storedFile.objectPath,
    originalFileName: submissionFile.storedFile.originalFileName,
    mimeType: submissionFile.storedFile.mimeType,
    expiresInSeconds: 60,
  });
}

export async function createSubmissionFileDownloadUrl(
  submissionFileId: string,
  expectedSubmissionId?: string,
) {
  const submissionFile = await prisma.submissionFile.findUnique({
    where: { id: submissionFileId },
    select: {
      submissionId: true,
      type: true,
      storedFile: { select: { bucket: true, objectPath: true } },
    },
  });

  if (!submissionFile) throw new Error("Submission file not found.");
  if (
    expectedSubmissionId &&
    submissionFile.submissionId !== expectedSubmissionId
  ) {
    throw new Error("Submission file not found.");
  }

  await requireSubmissionFileAccess(
    submissionFile.submissionId,
    submissionFile.type,
  );

  const adapter = getStorageAdapter();
  const signedUrl = await adapter.createSignedDownloadUrl(
    submissionFile.storedFile.bucket,
    submissionFile.storedFile.objectPath,
    60,
  );

  if (!signedUrl) {
    throw new Error("Signed download URL unavailable for this storage driver.");
  }

  return signedUrl;
}
