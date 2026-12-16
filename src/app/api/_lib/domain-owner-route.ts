import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireSession } from "@/platform/session";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import { internalErrorResponse } from "@/platform/http/api-errors";
import type { RequestContext } from "@/platform/context";
import { DomainControlError } from "@/modules/domains/infrastructure/domain-control";
import { PROVIDER_NAMES } from "@/platform/email-providers/capabilities";

/** A provider for one direction; omitted connection: the provider's default. */
export const directionSchema = z
  .object({
    provider: z.enum(PROVIDER_NAMES),
    connectionId: z.string().uuid().optional(),
  })
  .strict()
  .nullable();

/** Checklist items: ids the plan offered. */
export const optionIds = z.array(z.string().min(1).max(80)).max(200);

export const planHashSchema = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * Runs an owner-only domain operation (the lifecycle routes): the owner's
 * context, a body parsed with `schema` (an empty body reads as `{}`), and
 * DomainControlError codes answered with their status.
 */
export async function ownerDomainRoute<T extends z.ZodTypeAny, R>(
  request: NextRequest,
  params: Promise<{ id: string }>,
  label: string,
  schema: T | null,
  run: (ctx: RequestContext, domainId: string, body: z.infer<T>) => Promise<R>,
) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  let body: unknown = {};
  if (schema) {
    const text = await request.text().catch(() => "");
    try {
      body = text.trim() ? JSON.parse(text) : {};
    } catch {
      body = null;
    }
  }
  const parsed = schema ? schema.safeParse(body) : null;
  if (parsed && !parsed.success) {
    return NextResponse.json({ error: "Invalid request", code: "VALIDATION_ERROR" }, { status: 422 });
  }
  const correlationId = requestCorrelationId(request);
  const { id } = await params;
  try {
    const data = await run(ctx, id, (parsed?.data ?? {}) as z.infer<T>);
    return withCorrelationId(NextResponse.json({ data }), correlationId);
  } catch (error) {
    if (error instanceof DomainControlError) {
      return withCorrelationId(
        NextResponse.json(
          {
            error: "Domain operation failed",
            code: error.code,
            ...(error.addresses ? { addresses: error.addresses } : {}),
          },
          { status: error.status },
        ),
        correlationId,
      );
    }
    return internalErrorResponse(label, error, {
      domainId: id,
      correlationId,
    });
  }
}
