import { NextResponse } from "next/server";

import { getCurrentUser } from "@/lib/auth/authorization";
import { isSuperAdmin } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { streamPrivateFileResponse } from "@/lib/storage/private-response";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ requestId: string; attachmentId: string }> },
) {
  const user = await getCurrentUser();
  if (!user?.isActive)
    return NextResponse.json({ error: "Sign in again." }, { status: 401 });
  const { requestId, attachmentId } = await params;
  const attachment = await prisma.conversationAttachment.findFirst({
    where: { id: attachmentId, message: { requestId } },
    select: {
      storedFile: {
        select: {
          bucket: true,
          objectPath: true,
          originalFileName: true,
          mimeType: true,
        },
      },
      message: {
        select: { request: { select: { authorId: true, journalId: true } } },
      },
    },
  });
  if (!attachment)
    return NextResponse.json({ error: "File unavailable." }, { status: 404 });
  const scope = attachment.message.request;
  const allowed =
    scope.authorId === user.id ||
    isSuperAdmin(user) ||
    user.journalRoles.some(
      ({ role, journal }) =>
        role === "JOURNAL_ADMIN" && journal.id === scope.journalId,
    );
  if (!allowed)
    return NextResponse.json({ error: "File unavailable." }, { status: 404 });

  return streamPrivateFileResponse({
    bucket: attachment.storedFile.bucket,
    objectPath: attachment.storedFile.objectPath,
    originalFileName: attachment.storedFile.originalFileName,
    mimeType: attachment.storedFile.mimeType,
    expiresInSeconds: 60,
  });
}
