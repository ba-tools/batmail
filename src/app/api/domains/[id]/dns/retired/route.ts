import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { ownerDomainMutation } from "@/app/api/_lib/domain-routes";
import { clearRetiredRecords } from "@/modules/domains/infrastructure/domain-control";

// The owner says these records, the ones they were shown, are gone from DNS.
const recordSchema = z
  .object({
    type: z.string().min(1).max(16),
    name: z.string().min(1).max(255),
    value: z.string().min(1).max(4096),
    priority: z.number().int().min(0).max(65535).nullable(),
  })
  .strict();
const clearSchema = z.object({ removed: z.literal(true), records: z.array(recordSchema).min(1).max(100) }).strict();

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const parsed = clearSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success || !z.string().uuid().safeParse(id).success) {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }
  return ownerDomainMutation(request, "domain_retired_records_clear", (ctx) =>
    clearRetiredRecords(ctx, id, parsed.data.records),
  );
}
