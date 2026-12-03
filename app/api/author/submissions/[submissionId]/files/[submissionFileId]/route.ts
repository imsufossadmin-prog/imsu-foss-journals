import { NextResponse } from "next/server";

import { serveSubmissionFileDownload } from "@/lib/storage/access";

export async function GET(
  _request: Request,
  {
    params,
  }: {
    params: Promise<{ submissionId: string; submissionFileId: string }>;
  },
) {
  const { submissionId, submissionFileId } = await params;
  try {
    return await serveSubmissionFileDownload(submissionFileId, submissionId);
  } catch {
    return NextResponse.json({ error: "File unavailable." }, { status: 404 });
  }
}
