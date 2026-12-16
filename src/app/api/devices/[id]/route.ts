import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireSession } from "@/platform/session";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import {
  PushDeviceError,
  revokePushDevice,
  touchPushDevice,
  updatePushDevice,
} from "@/modules/notifications/infrastructure/push-devices";

const updateSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    enabled: z.boolean().optional(),
    contentMode: z.enum(["SENDER_AND_SUBJECT", "NO_CONTENT"]).optional(),
  })
  .strict();

const idSchema = z.string().uuid();

// POST /api/devices/:id — this device is still here. A removed device stays
// removed: the answer is 404 and the browser drops its subscription.
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  const { id } = await params;
  if (
    !idSchema.safeParse(id).success ||
    !(await touchPushDevice(ctx, { deviceId: id, sessionId: auth.session.id }))
  ) {
    return NextResponse.json({ error: "DEVICE_NOT_FOUND" }, { status: 404 });
  }
  return NextResponse.json({ success: true });
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  const { id } = await params;
  const parsed = updateSchema.safeParse(await request.json().catch(() => null));
  if (!idSchema.safeParse(id).success || !parsed.success) {
    return NextResponse.json({ error: "Invalid change" }, { status: 400 });
  }
  const correlationId = requestCorrelationId(request);
  try {
    await updatePushDevice(ctx, {
      deviceId: id,
      changes: parsed.data,
    });
    return withCorrelationId(NextResponse.json({ success: true }), correlationId);
  } catch (error) {
    if (error instanceof PushDeviceError) {
      return NextResponse.json({ error: error.code }, { status: 404 });
    }
    throw error;
  }
}

// DELETE /api/devices/:id?reason=signed_out — stop notifications for a device
// and delete its subscription.
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  const { id } = await params;
  if (!idSchema.safeParse(id).success) {
    return NextResponse.json({ error: "DEVICE_NOT_FOUND" }, { status: 404 });
  }
  const correlationId = requestCorrelationId(request);
  try {
    await revokePushDevice(ctx, {
      deviceId: id,
      reason: request.nextUrl.searchParams.get("reason") === "signed_out" ? "signed_out" : "removed",
    });
    return withCorrelationId(NextResponse.json({ success: true }), correlationId);
  } catch (error) {
    if (error instanceof PushDeviceError) {
      return NextResponse.json({ error: error.code }, { status: 404 });
    }
    throw error;
  }
}
