"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { requireGlobalRole } from "@/lib/auth/authorization";
import { prisma } from "@/lib/db/prisma";
import {
  EditorialMutationError,
  recordRevision,
} from "@/lib/editorial/mutations";
import {
  createSubmissionObjectPath,
  storageBuckets,
} from "@/lib/storage/paths";
import {
  changeDraftJournal,
  deleteDraftFileRecord,
  deleteDraftRecord,
  finalizeSubmission,
  getDraftFileForRemoval,
  getDraftFilesForDeletion,
  saveDraftAuthors,
  saveDraftDeclarations,
  saveDraftDetails,
  SubmissionMutationError,
} from "@/lib/submissions/mutations";
import {
  DirectSubmissionError,
  createDirectArticleSubmission,
} from "@/lib/submissions/direct-submission";
import type {
  ActionState,
  SubmissionAuthorInput,
} from "@/lib/submissions/types";
import {
  matchesUploadSignature,
  normalizeKeywords,
  validateUploadFile,
} from "@/lib/submissions/validation";
import { getStorageAdapter } from "@/lib/storage/adapter";

function actionError(error: unknown): ActionState {
  if (
    error instanceof SubmissionMutationError ||
    error instanceof EditorialMutationError ||
    error instanceof DirectSubmissionError
  ) {
    return { error: error.message, fieldErrors: error.fieldErrors };
  }
  return { error: "We couldn’t save that change. Please try again." };
}

function numberField(formData: FormData, name: string) {
  const value = Number(formData.get(name));
  return Number.isInteger(value) && value > 0 ? value : 0;
}

export async function createDraftAction(
  _previousState: ActionState,
  formData: FormData,
): Promise<ActionState> {
  void _previousState;
  void formData;
  await requireGlobalRole("AUTHOR");
  redirect("/author/requests/new");
}

export async function saveJournalAction(
  submissionId: string,
  _previousState: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const user = await requireGlobalRole("AUTHOR");
  try {
    await changeDraftJournal({
      ownerId: user.id,
      submissionId,
      journalId: String(formData.get("journalId") ?? ""),
      version: numberField(formData, "version"),
    });
  } catch (error) {
    return actionError(error);
  }
  revalidatePath("/author");
  redirect(`/author/submissions/${submissionId}/edit/details`);
}

export async function saveDetailsAction(
  submissionId: string,
  _previousState: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const user = await requireGlobalRole("AUTHOR");
  try {
    await saveDraftDetails({
      ownerId: user.id,
      submissionId,
      version: numberField(formData, "version"),
      title: String(formData.get("title") ?? ""),
      abstract: String(formData.get("abstract") ?? ""),
      keywords: normalizeKeywords(String(formData.get("keywords") ?? "")),
    });
  } catch (error) {
    return actionError(error);
  }
  revalidatePath("/author");
  redirect(`/author/submissions/${submissionId}/edit/authors`);
}

export async function saveAuthorsAction(
  submissionId: string,
  _previousState: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const user = await requireGlobalRole("AUTHOR");
  let authors: SubmissionAuthorInput[];
  try {
    authors = JSON.parse(String(formData.get("authors") ?? "[]"));
    if (!Array.isArray(authors)) throw new Error("Invalid authors");
  } catch {
    return { error: "The author list could not be read. Please try again." };
  }
  try {
    await saveDraftAuthors({
      ownerId: user.id,
      submissionId,
      version: numberField(formData, "version"),
      authors,
    });
  } catch (error) {
    return actionError(error);
  }
  revalidatePath("/author");
  redirect(`/author/submissions/${submissionId}/edit/files`);
}

export async function saveDeclarationsAction(
  submissionId: string,
  _previousState: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const user = await requireGlobalRole("AUTHOR");
  try {
    await saveDraftDeclarations({
      ownerId: user.id,
      submissionId,
      version: numberField(formData, "version"),
      declarationAccuracy: formData.get("declarationAccuracy") === "on",
      declarationAuthority: formData.get("declarationAuthority") === "on",
      declarationReadiness: formData.get("declarationReadiness") === "on",
    });
  } catch (error) {
    return actionError(error);
  }
  revalidatePath("/author");
  redirect(`/author/submissions/${submissionId}/edit/review`);
}

export async function finalizeSubmissionAction(
  submissionId: string,
  _previousState: ActionState,
): Promise<ActionState> {
  void _previousState;
  const user = await requireGlobalRole("AUTHOR");
  try {
    await finalizeSubmission(user.id, submissionId);
  } catch (error) {
    return actionError(error);
  }
  revalidatePath("/author");
  redirect(`/author/submissions/${submissionId}/submitted`);
}

export async function removeSubmissionFileAction(
  submissionId: string,
  _previousState: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const user = await requireGlobalRole("AUTHOR");
  try {
    const file = await getDraftFileForRemoval({
      ownerId: user.id,
      submissionId,
      submissionFileId: String(formData.get("submissionFileId") ?? ""),
    });
    await deleteDraftFileRecord({
      ownerId: user.id,
      submissionId,
      submissionFileId: file.id,
      storedFileId: file.storedFileId,
      version: numberField(formData, "version"),
    });
    const storage = getStorageAdapter();
    try {
      await storage.remove(file.storedFile.bucket, [
        file.storedFile.objectPath,
      ]);
    } catch (err) {
      console.error(
        "Draft file cleanup failed",
        err instanceof Error ? err.message : String(err),
      );
    }
  } catch (error) {
    return actionError(error);
  }
  revalidatePath(`/author/submissions/${submissionId}/edit/files`);
  return {};
}

export async function deleteDraftAction(
  submissionId: string,
  _formData: FormData,
) {
  void _formData;
  const user = await requireGlobalRole("AUTHOR");

  const linkedRequest = await prisma.submissionRequest.findFirst({
    where: { submissionId, authorId: user.id },
    select: { id: true },
  });

  const files = await getDraftFilesForDeletion(user.id, submissionId);
  if (files.length > 0) {
    const storage = getStorageAdapter();
    const grouped = new Map<string, typeof files>();
    for (const file of files) {
      const bucketFiles = grouped.get(file.storedFile.bucket) ?? [];
      bucketFiles.push(file);
      grouped.set(file.storedFile.bucket, bucketFiles);
    }
    for (const [bucket, bucketFiles] of grouped.entries()) {
      try {
        await storage.remove(
          bucket,
          bucketFiles.map(({ storedFile }) => storedFile.objectPath),
        );
      } catch {
        throw new SubmissionMutationError(
          "Private files could not be cleaned up. The draft was not deleted.",
        );
      }
    }
  }
  await deleteDraftRecord(
    user.id,
    submissionId,
    files.map(({ storedFileId }) => storedFileId),
  );
  revalidatePath("/author");
  revalidatePath("/author/requests");
  if (linkedRequest) {
    revalidatePath(`/author/requests/${linkedRequest.id}`);
  }
  revalidatePath("/author/submissions");
  revalidatePath("/admin/submissions");

  if (linkedRequest) {
    redirect(`/author/requests/${linkedRequest.id}`);
  } else {
    redirect("/author");
  }
}

export async function submitAuthorCorrectionAction(
  submissionId: string,
  _previousState: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const user = await requireGlobalRole("AUTHOR");
  const authorNote = String(
    formData.get("authorNote") ??
      formData.get("message") ??
      formData.get("body") ??
      "",
  ).trim();

  if (!authorNote) {
    return {
      error: "Add a short note explaining the changes in this revision.",
    };
  }

  const rawFiles = formData.getAll("attachments");
  const files: File[] = rawFiles.filter(
    (item): item is File => item instanceof File && item.size > 0,
  );

  if (files.length === 0) {
    return { error: "Please attach your corrected manuscript file." };
  }

  for (const file of files) {
    const error = validateUploadFile(file);
    if (error) return { error };
    const signature = new Uint8Array(await file.slice(0, 8).arrayBuffer());
    if (!matchesUploadSignature(file.type, signature)) {
      return {
        error: `File '${file.name}' does not match its supported PDF or DOCX format.`,
      };
    }
  }

  const submission = await prisma.submission.findFirst({
    where: {
      id: submissionId,
      ownerId: user.id,
      status: { in: ["CORRECTION_REQUESTED", "REVISION_REQUESTED"] },
    },
    select: {
      id: true,
      journalId: true,
      request: { select: { id: true } },
      journal: { select: { slug: true } },
    },
  });

  if (!submission) {
    return { error: "This submission is not awaiting a revision." };
  }

  const primaryManuscript = files[0];
  const responseFile = files.length > 1 ? files[1] : null;
  const additionalFiles = files.slice(2);

  const bucket = storageBuckets.privateAcademicFiles;
  const paths = files.map((file) =>
    createSubmissionObjectPath({
      journalId: submission.journalId,
      submissionId,
      originalFileName: file.name,
    }),
  );

  const storage = getStorageAdapter();
  const uploaded: string[] = [];

  try {
    for (const [index, file] of files.entries()) {
      const fileBuffer = Buffer.from(await file.arrayBuffer());
      try {
        await storage.upload({
          bucket,
          objectPath: paths[index],
          body: fileBuffer,
          contentType: file.type,
          upsert: false,
        });
      } catch {
        throw new Error("Upload failed. Try again.");
      }
      uploaded.push(paths[index]);
    }

    const metadata = (file: File, objectPath: string) => ({
      bucket,
      objectPath,
      originalFileName: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
    });

    const version = await recordRevision({
      ownerId: user.id,
      submissionId,
      authorNote,
      manuscript: metadata(primaryManuscript, paths[0]),
      response: responseFile ? metadata(responseFile, paths[1]) : null,
      additionalAttachments: additionalFiles.map((file, idx) =>
        metadata(file, paths[2 + idx]),
      ),
    });

    revalidatePath(`/author/submissions/${submissionId}`);
    revalidatePath("/author/submissions");
    if (submission.request) {
      revalidatePath(`/author/requests/${submission.request.id}`);
      revalidatePath(
        `/admin/${submission.journal.slug}/requests/${submission.request.id}`,
      );
    }
    revalidatePath(
      `/admin/${submission.journal.slug}/submissions/${submissionId}`,
    );

    return {
      message: `Correction submitted (Manuscript version ${version.versionNumber}).`,
    };
  } catch (error) {
    if (uploaded.length > 0) {
      await storage.remove(bucket, uploaded).catch(() => undefined);
    }
    return actionError(error);
  }
}

export async function submitDirectArticleAction(
  _previousState: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const user = await requireGlobalRole("AUTHOR");
  const journalSlug = String(formData.get("journalSlug") ?? "").trim();
  const title = String(formData.get("title") ?? "").trim();
  const abstract = String(formData.get("abstract") ?? "").trim();
  const keywordsStr = String(formData.get("keywords") ?? "").trim();
  const manuscriptFile = formData.get("manuscriptFile") as File | null;

  let authors: SubmissionAuthorInput[] = [];
  try {
    const rawAuthors = formData.get("authors");
    if (typeof rawAuthors === "string") {
      authors = JSON.parse(rawAuthors);
    }
  } catch {
    return { error: "The author details could not be parsed." };
  }

  if (!manuscriptFile || manuscriptFile.size === 0) {
    return {
      error: "Please choose a manuscript file (.docx or .pdf) to upload.",
    };
  }

  let submissionId = "";
  try {
    const result = await createDirectArticleSubmission({
      authorId: user.id,
      journalSlug,
      title,
      abstract,
      keywords: normalizeKeywords(keywordsStr),
      authors,
      file: manuscriptFile,
    });
    submissionId = result.submissionId;
  } catch (error) {
    return actionError(error);
  }

  revalidatePath("/author");
  revalidatePath("/author/submissions");
  revalidatePath(`/admin/${journalSlug}`);
  revalidatePath(`/admin/${journalSlug}/submissions`);

  redirect(`/author/submissions/${submissionId}`);
}
