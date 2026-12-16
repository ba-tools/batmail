import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireSession } from "@/platform/session";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import { internalErrorResponse } from "@/platform/http/api-errors";
import { logPrivateError } from "@/platform/telemetry/safe-logging";
import {
  createDomainControl,
  DomainControlError,
  isCloudflareDnsConfigured,
  listDomainControl,
} from "@/modules/domains/infrastructure/domain-control";
import { PROVIDER_NAMES } from "@/platform/email-providers/capabilities";

const DOMAIN_RE =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

const directionSchema = z
  .object({
    provider: z.enum(PROVIDER_NAMES),
    // Omitted: the provider's default connection.
    connectionId: z.string().uuid().optional(),
  })
  .strict()
  .nullable();

const createDomainSchema = z
  .object({
    domain: z.string().max(253).regex(DOMAIN_RE, "Invalid domain format"),
    receiving: directionSchema,
    sending: directionSchema,
    // Start afresh beside an archive of the same name.
    fresh: z.boolean().optional(),
    // Add the domain now and choose its providers afterwards.
    providersLater: z.literal(true).optional(),
  })
  .strict()
  .refine((value) => value.receiving || value.sending || value.providersLater, {
    message: "Pick how the domain receives or sends",
  })
  .refine((value) => !value.providersLater || (!value.receiving && !value.sending), {
    message: "Providers are chosen later",
  });

export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  try {
    const data = await listDomainControl(ctx);
    return NextResponse.json({
      data,
      integrations: {
        cloudflareDns: { configured: isCloudflareDnsConfigured() },
      },
    });
  } catch (error) {
    return internalErrorResponse("domain_control_list_failed", error, {
    });
  }
}

export async function POST(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  const body = await request.json().catch(() => null);
  const parsed = createDomainSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Invalid request body" },
      { status: 400 },
    );
  }
  const correlationId = requestCorrelationId(request);
  try {
    const data = await createDomainControl(
      ctx,
      {
        name: parsed.data.domain,
        receiving: parsed.data.receiving,
        sending: parsed.data.sending,
        fresh: parsed.data.fresh,
        providersLater: parsed.data.providersLater,
      },
    );
    return withCorrelationId(
      NextResponse.json({ data }, { status: 201 }),
      correlationId,
    );
  } catch (error) {
    if (error instanceof DomainControlError) {
      logPrivateError("domain_control_create_rejected", {
        correlationId,
        errorCode: error.code,
        httpStatus: error.status,
      });
      return withCorrelationId(
        NextResponse.json(
          { error: "Domain operation failed", code: error.code },
          { status: error.status },
        ),
        correlationId,
      );
    }
    return internalErrorResponse("domain_control_create_failed", error, {
      correlationId,
    });
  }
}
