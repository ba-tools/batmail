import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { ownerDomainMutation } from "@/app/api/_lib/domain-routes";
import { finishProviderSwitch } from "@/modules/domains/infrastructure/domain-control";

// The old provider stops taking mail: only once the owner says DNS moved.
// It names the switch the owner confirmed, never a newer one.
const finishSchema = z.object({ dnsMoved: z.literal(true), switchId: z.string().uuid() }).strict();

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const parsed = finishSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success || !z.string().uuid().safeParse(id).success) {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }
  return ownerDomainMutation(request, "domain_providers_finish", (ctx) =>
    finishProviderSwitch(ctx, id, parsed.data.switchId),
  );
}
