import { NextResponse, NextRequest } from "next/server";
import { getPushEnvironment } from "@/platform/config/push-environment";
import { requireSession } from "@/platform/session";

// GET /api/push/config — whether push is set up, and the public VAPID key a
// browser subscribes with. The private key never leaves the server.
export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const push = getPushEnvironment();
  return NextResponse.json({ enabled: Boolean(push), publicKey: push?.publicKey ?? null });
}
