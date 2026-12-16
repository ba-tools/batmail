import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "@/platform/session";
import { internalErrorResponse } from "@/platform/http/api-errors";
import { requestBackupNow } from "@/modules/operations";

// POST /api/operations/backups/run: "Back up now" (the worker runs it).
export async function POST(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  try {
    const result = await requestBackupNow(auth.ctx);
    return NextResponse.json({ data: result }, { status: result.queued ? 202 : 200 });
  } catch (error) {
    return internalErrorResponse("backup_request_failed", error);
  }
}
