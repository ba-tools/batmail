import { NextRequest, NextResponse } from "next/server";
import { openMailObjectStream } from "@/platform/storage/mail-objects";
import { requireSession } from "@/platform/session";
import { attachmentDisposition } from "@/platform/http/content-disposition";
import {
  auditRiskyDownload,
  findDownloadableAttachment,
} from "@/modules/attachments/infrastructure/attachment-download";

// Downloads stream through the app after the authorization check; storage is
// never reachable from the browser.
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  const attachment = await findDownloadableAttachment(ctx, (await params).id);
  if (!attachment) {
    return NextResponse.json(
      { error: "Attachment unavailable" },
      { status: 404 },
    );
  }
  // A risky file downloads only after "I understand the risk", asked
  // by this app: a link from elsewhere (a received email's, say) can't say it.
  if (attachment.risks.length > 0) {
    if (request.nextUrl.searchParams.get("risk") !== "accepted") {
      return NextResponse.json(
        { error: "This file needs your confirmation", code: "RISK_NOT_ACCEPTED", reasons: attachment.risks },
        { status: 409, headers: { "Cache-Control": "no-store" } },
      );
    }
    const site = request.headers.get("sec-fetch-site");
    if (site && site !== "same-origin") {
      return NextResponse.json(
        { error: "This file needs your confirmation", code: "RISK_NOT_ACCEPTED" },
        { status: 403, headers: { "Cache-Control": "no-store" } },
      );
    }
    await auditRiskyDownload(ctx, {
      attachmentId: attachment.id,
    });
  }
  // Streamed from storage, never held whole in the web process.
  const object = await openMailObjectStream({
    bucket: "attachments",
    key: attachment.objectKey,
  });
  return new NextResponse(object.stream, {
    status: 200,
    headers: {
      // Always a download, never rendered: the sender chose the type.
      "Content-Type": "application/octet-stream",
      ...(object.sizeBytes === null ? {} : { "Content-Length": String(object.sizeBytes) }),
      "Content-Disposition": attachmentDisposition(attachment.filename),
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": "private, no-store",
    },
  });
}
