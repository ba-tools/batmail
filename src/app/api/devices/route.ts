import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireSession } from "@/platform/session";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import {
  endPushForEndedSessions,
  listPushDevices,
  pushSubscriptionSchema,
  registerPushDevice,
} from "@/modules/notifications/infrastructure/push-devices";
import { classifyError, logPrivateError } from "@/platform/telemetry/safe-logging";

const registerSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    subscription: pushSubscriptionSchema,
  })
  .strict();

// GET /api/devices — devices with notifications on. Never endpoints or keys.
export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  // A device whose browser signed out is gone before the list is shown.
  await endPushForEndedSessions(ctx).catch((error: unknown) =>
    logPrivateError("push_devices_session_sweep_failed", classifyError(error)),
  );
  return NextResponse.json({ data: await listPushDevices(ctx) });
}

// POST /api/devices — register this browser, or note that it was seen again.
export async function POST(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  const parsed = registerSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid device" }, { status: 400 });
  }
  const correlationId = requestCorrelationId(request);
  const device = await registerPushDevice(ctx, {
    name: parsed.data.name,
    subscription: parsed.data.subscription,
    sessionId: auth.session.id,
  });
  return withCorrelationId(
    NextResponse.json({ data: device }, { status: device.created ? 201 : 200 }),
    correlationId,
  );
}
