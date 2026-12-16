import { NextResponse, NextRequest } from "next/server";
import { requireSession } from "@/platform/session";
import { getMailboxSummary } from "@/modules/mailbox/infrastructure/mailbox-service";

export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;

  return NextResponse.json({
    data: await getMailboxSummary(ctx),
  });
}
