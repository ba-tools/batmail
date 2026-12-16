import { NextRequest } from "next/server";
import { z } from "zod";
import {
  removeProviderConnection,
  updateProviderConnection,
} from "@/modules/providers/infrastructure/provider-connections";
import { invalidBody, ownerProviderMutation, readJson } from "@/app/api/_lib/provider-routes";

const updateSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    makeDefault: z.literal(true).optional(),
  })
  .strict()
  .refine((value) => value.name !== undefined || value.makeDefault, {
    message: "Nothing to change",
  });

// Removing deletes the stored keys: only after the owner says they are
// revoked at the provider.
const removeSchema = z.object({ confirmRevoked: z.literal(true) }).strict();

type Params = { params: Promise<{ id: string }> };

export async function PATCH(request: NextRequest, { params }: Params) {
  const { id } = await params;
  const parsed = updateSchema.safeParse(await readJson(request));
  if (!parsed.success || !z.string().uuid().safeParse(id).success) {
    return invalidBody();
  }
  return ownerProviderMutation(request, "provider_connection_update", (ctx) =>
    updateProviderConnection(ctx, id, parsed.data),
  );
}

export async function DELETE(request: NextRequest, { params }: Params) {
  const { id } = await params;
  const parsed = removeSchema.safeParse(await readJson(request));
  if (!parsed.success || !z.string().uuid().safeParse(id).success) {
    return invalidBody();
  }
  return ownerProviderMutation(
    request,
    "provider_connection_remove",
    (ctx) => removeProviderConnection(ctx, id),
    204,
  );
}
