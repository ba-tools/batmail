import { NextRequest } from "next/server";
import { z } from "zod";
import { rotateProviderConnectionKey } from "@/modules/providers/infrastructure/provider-connections";
import { invalidBody, ownerProviderMutation, readJson } from "@/app/api/_lib/provider-routes";

const rotateSchema = z.object({ secret: z.string().min(8).max(4096) }).strict();

/** Checks a new key and makes it active; the old one is kept as retiring. */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const parsed = rotateSchema.safeParse(await readJson(request));
  if (!parsed.success || !z.string().uuid().safeParse(id).success) {
    return invalidBody();
  }
  return ownerProviderMutation(request, "provider_connection_rotate", (ctx) =>
    rotateProviderConnectionKey(ctx, id, parsed.data.secret),
  );
}
