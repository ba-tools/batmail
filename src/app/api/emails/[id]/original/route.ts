import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { findOriginalSource } from "@/modules/mailbox/infrastructure/original-source";
import { openMailObjectStream } from "@/platform/storage/mail-objects";
import { requireSession } from "@/platform/session";
import { attachmentDisposition } from "@/platform/http/content-disposition";

/**
 * The original email exactly as it was received, as a `.eml`
 * download. Same rules as attachments: only while a mailbox still has a
 * live copy, streamed through the app, never rendered.
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireSession(_request);
  if (auth.response) return auth.response;
  const id = (await params).id;
  if (!z.string().uuid().safeParse(id).success) {
    return NextResponse.json({ error: "Original unavailable" }, { status: 404 });
  }
  const object = await findOriginalSource(id);
  if (!object) {
    return NextResponse.json({ error: "Original unavailable" }, { status: 404 });
  }
  // Streamed from storage, never held whole in the web process.
  const original = await openMailObjectStream({ bucket: "bodies", key: object.objectKey });
  return new NextResponse(original.stream, {
    status: 200,
    headers: {
      "Content-Type": "application/octet-stream",
      ...(original.sizeBytes === null ? {} : { "Content-Length": String(original.sizeBytes) }),
      "Content-Disposition": attachmentDisposition("original.eml"),
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": "private, no-store",
    },
  });
}
