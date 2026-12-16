import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "@/platform/session";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import { internalErrorResponse } from "@/platform/http/api-errors";
import {
  changeOnboarding,
  loadOnboarding,
  OnboardingError,
  OnboardingRuleError,
  onboardingUpdateSchema,
} from "@/modules/onboarding";

// GET /api/onboarding — where the guided setup is, and what the install has.
export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const correlationId = requestCorrelationId(request);
  try {
    return withCorrelationId(NextResponse.json({ data: await loadOnboarding(auth.ctx) }), correlationId);
  } catch (error) {
    return internalErrorResponse("onboarding_read_failed", error, { correlationId });
  }
}

// PATCH /api/onboarding — moves the guided setup on, keeps a choice, or
// sets it aside ("Finish later") or done.
export async function PATCH(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const correlationId = requestCorrelationId(request);
  const parsed = onboardingUpdateSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return withCorrelationId(NextResponse.json({ error: "Validation error" }, { status: 400 }), correlationId);
  }
  try {
    const data = await changeOnboarding(auth.ctx, parsed.data);
    return withCorrelationId(NextResponse.json({ data }), correlationId);
  } catch (error) {
    if (error instanceof OnboardingError) {
      return withCorrelationId(NextResponse.json({ error: error.code, code: error.code }, { status: 409 }), correlationId);
    }
    if (error instanceof OnboardingRuleError) {
      return withCorrelationId(NextResponse.json({ error: error.code, code: error.code }, { status: 400 }), correlationId);
    }
    return internalErrorResponse("onboarding_update_failed", error, { correlationId });
  }
}
