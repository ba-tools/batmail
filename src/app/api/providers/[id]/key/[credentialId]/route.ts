import { NextRequest } from "next/server";
import { z } from "zod";
import { retireProviderConnectionKey } from "@/modules/providers/infrastructure/provider-connections";
import { invalidBody, ownerProviderMutation, readJson } from "@/app/api/_lib/provider-routes";

const retireSchema = z.object({ confirmRevoked: z.literal(true) }).strict();

/** Deletes a retiring key's stored copy, once it is revoked at the provider. */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; credentialId: string }> },
) {
  const { id, credentialId } = await params;
  const parsed = retireSchema.safeParse(await readJson(request));
  const ids = z.string().uuid();
  if (!parsed.success || !ids.safeParse(id).success || !ids.safeParse(credentialId).success) {
    return invalidBody();
  }
  return ownerProviderMutation(request, "provider_connection_retire_key", (ctx) =>
    retireProviderConnectionKey(ctx, id, credentialId),
  );
}
