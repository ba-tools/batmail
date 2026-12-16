import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { internalErrorResponse } from "@/platform/http/api-errors";
import { requireSession } from "@/platform/session";
import {
  createProviderConnection,
  listProviderConnections,
} from "@/modules/providers/infrastructure/provider-connections";
import { supportedProviders } from "@/platform/email-providers/registry";
import { PROVIDER_NAMES } from "@/platform/email-providers/capabilities";
import { invalidBody, ownerProviderMutation, readJson } from "@/app/api/_lib/provider-routes";

const createSchema = z
  .object({
    provider: z.enum(PROVIDER_NAMES),
    name: z.string().trim().min(1).max(80),
    secret: z.string().min(8).max(4096),
    makeDefault: z.boolean().optional(),
  })
  .strict();

export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  try {
    return NextResponse.json({
      data: await listProviderConnections(ctx),
      // Which providers this build can connect today.
      available: supportedProviders(),
    });
  } catch (error) {
    return internalErrorResponse("provider_connection_list_failed", error, {
    });
  }
}

export async function POST(request: NextRequest) {
  const body = await readJson(request);
  const parsed = createSchema.safeParse(body);
  if (!parsed.success) return invalidBody();
  return ownerProviderMutation(
    request,
    "provider_connection_create",
    (ctx) => createProviderConnection(ctx, parsed.data),
    201,
  );
}
