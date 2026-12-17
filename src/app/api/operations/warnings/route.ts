import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "@/platform/session";
import { internalErrorResponse } from "@/platform/http/api-errors";
import { listHealthWarnings } from "@/modules/operations";

// GET /api/operations/warnings: what keeps failing and needs the owner
// (a provider key, DNS records, fetching or sending mail).
export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  try {
    return NextResponse.json({ data: await listHealthWarnings(auth.ctx) }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return internalErrorResponse("health_warnings_failed", error);
  }
}
