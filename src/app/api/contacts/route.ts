import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "@/platform/session";
import { internalErrorResponse } from "@/platform/http/api-errors";
import { suggestContacts } from "@/modules/contacts/infrastructure/contact-suggestions";

// GET /api/contacts?q=…&exclude=… — autocomplete for recipients.
export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  const params = request.nextUrl.searchParams;
  try {
    const data = await suggestContacts(ctx, {
      query: params.get("q") ?? "",
      exclude: params.getAll("exclude"),
    });
    return NextResponse.json({ data }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return internalErrorResponse("contact_suggestions_failed", error, {
    });
  }
}
