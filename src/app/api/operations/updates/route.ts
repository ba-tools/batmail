import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "@/platform/session";
import { internalErrorResponse } from "@/platform/http/api-errors";
import { getUpdateStatus } from "@/modules/operations";

// GET /api/operations/updates: the running version and the newest release
// the worker found (it looks once a day unless UPDATE_CHECK=off).
export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  try {
    return NextResponse.json({ data: await getUpdateStatus(auth.ctx) }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return internalErrorResponse("update_status_failed", error);
  }
}
