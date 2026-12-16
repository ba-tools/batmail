import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { ownerDomainMutation } from "@/app/api/_lib/domain-routes";
import { changeDomainProviders } from "@/modules/domains/infrastructure/domain-control";
import { PROVIDER_NAMES } from "@/platform/email-providers/capabilities";

const directionSchema = z
  .object({
    provider: z.enum(PROVIDER_NAMES),
    connectionId: z.string().uuid().optional(),
  })
  .strict()
  .nullable();

const changeSchema = z
  .object({ receiving: directionSchema, sending: directionSchema })
  .strict()
  .refine((value) => value.receiving || value.sending, {
    message: "Pick how the domain receives or sends",
  });

/** Moves the domain to other providers; the old receiving one stays on until finished. */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const parsed = changeSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success || !z.string().uuid().safeParse(id).success) {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }
  return ownerDomainMutation(request, "domain_providers_change", (ctx) =>
    changeDomainProviders(ctx, id, parsed.data),
  );
}
