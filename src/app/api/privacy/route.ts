import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireSession } from "@/platform/session";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import { getPrivacySettings, updatePrivacySettings } from "@/modules/privacy/infrastructure/privacy-settings";
import { REMOTE_CONTENT_DEFAULTS } from "@/modules/privacy/domain/privacy-settings";

// GET /api/privacy — the install's privacy choices.
export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  return NextResponse.json({ data: await getPrivacySettings(auth.ctx) });
}

const updateSchema = z.object({ remoteContent: z.enum(REMOTE_CONTENT_DEFAULTS) }).strict();

// PATCH /api/privacy — change how remote content shows by default.
export async function PATCH(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const parsed = updateSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Validation error" }, { status: 400 });
  }
  const data = await updatePrivacySettings(auth.ctx, parsed.data);
  return withCorrelationId(NextResponse.json({ data }), requestCorrelationId(request));
}
