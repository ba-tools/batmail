import type { RequestContext } from "@/platform/context";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/platform/db/prisma";
import { logPrivateError } from "@/platform/telemetry/safe-logging";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import { recordValidDomainWebhook } from "@/modules/domains";
import {
  InboundIngestionError,
  recordWebhookReceipt,
} from "@/modules/inbound/infrastructure/inbound-receipts";
import { normalizeMailboxAddress } from "@/modules/inbound/domain/inbound-normalization";
import {
  DeliveryEventError,
  recordDeliveryEvent,
} from "@/modules/outbound";
import { webhookCodecFor } from "@/platform/email-providers/registry";
import type {
  ProviderName,
  VerifiedWebhook,
} from "@/platform/email-providers/capabilities";
import { receivedBeforeBoundary } from "@/modules/domains";
import { resolveSetupWebhookSecret } from "@/platform/vault/infrastructure/domain-secrets";
import { clientAddress } from "@/platform/session/request-checks";
import { WebhookRateLimiter } from "@/modules/inbound/domain/webhook-rate-limit";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function readRawBody(
  request: NextRequest,
  maximumBytes: number,
): Promise<Buffer | null> {
  const declaredLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maximumBytes) {
    return null;
  }
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > maximumBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, totalBytes);
}

/** One limiter per web process for every webhook route. */
const webhookRateLimiter = new WebhookRateLimiter();

function tooManyRequests(retryAfterSeconds: number) {
  return NextResponse.json(
    { error: "Too many requests" },
    { status: 429, headers: { "Retry-After": String(retryAfterSeconds), "Cache-Control": "no-store" } },
  );
}

/**
 * One signed provider notification for one domain. The
 * request only verifies, stores a content-free receipt or delivery event,
 * and answers; everything slow happens in the worker. Provider error
 * details are never returned. Each source and each domain's webhook is
 * rate-limited before any other work; a refused request costs its source
 * more, so forged traffic is slowed first.
 */
export async function handleProviderWebhook(
  ctx: RequestContext, request: NextRequest,
  provider: ProviderName,
  domainId: string,
  options: { limiter?: WebhookRateLimiter; now?: () => number } = {},
) {
  const limiter = options.limiter ?? webhookRateLimiter;
  const now = options.now ?? Date.now;
  const source = clientAddress(request);
  const validDomain = UUID_RE.test(domainId);
  const decision = limiter.take({
    source,
    domain: validDomain ? `${provider}:${domainId.toLowerCase()}` : "unknown",
    now: now(),
  });
  if (!decision.allowed) return tooManyRequests(decision.retryAfterSeconds);
  const response = await verifyAndRecord(ctx, request, provider, domainId, validDomain);
  if (response.status >= 400 && response.status < 500) {
    limiter.refused({ source, now: now() });
  }
  return response;
}

async function verifyAndRecord(
  ctx: RequestContext, request: NextRequest,
  provider: ProviderName,
  domainId: string,
  validDomain: boolean,
) {
  const correlationId = requestCorrelationId(request);
  const codec = webhookCodecFor(provider);
  const rawBody = await readRawBody(request, codec.maxBodyBytes);
  if (!rawBody) {
    return NextResponse.json({ error: "Payload too large" }, { status: 413 });
  }
  if (!validDomain) {
    return NextResponse.json({ error: "Unknown domain" }, { status: 404 });
  }

  const setup = await prisma.domainProviderSetup.findFirst({
    // A deleted domain's webhook is refused, even before its provider
    // setup is undone. An archived one still records delivery events
    // for the mail it sent; it takes no mail in (below).
    where: { domainId, provider, domain: { lifecycle: { not: "DELETED" } } },
    select: {
      id: true,
      domainId: true,
      provider: true,
      connectionId: true,
      receivingEnabled: true,
      webhookSecretVaultItemId: true,
      domain: { select: { receivingConnectionId: true, lifecycle: true, receivingSince: true } },
    },
  });
  if (!setup) {
    return NextResponse.json({ error: "Unknown domain" }, { status: 404 });
  }

  // Fail closed: a setup without a signing secret takes no public traffic.
  let secret: string | null;
  try {
    secret = await resolveSetupWebhookSecret(ctx, setup);
  } catch {
    logPrivateError("provider_webhook_secret_unavailable", {
      domainId,
      provider,
    });
    secret = null;
  }
  if (!secret) {
    return NextResponse.json({ error: "Webhook unavailable" }, { status: 503 });
  }

  let verified: VerifiedWebhook;
  try {
    verified = codec.verify(
      { header: (name) => request.headers.get(name), body: rawBody },
      secret,
    );
  } catch (error) {
    const invalidPayload =
      error instanceof Error && error.message === "INVALID_PAYLOAD";
    return NextResponse.json(
      { error: "Invalid webhook" },
      { status: invalidPayload ? 400 : 401 },
    );
  }
  await recordValidDomainWebhook(ctx, setup.id);

  let notice;
  try {
    notice = codec.parseNotification(verified);
  } catch {
    return NextResponse.json({ error: "Invalid webhook" }, { status: 400 });
  }

  if (!notice) {
    const event = codec.parseDeliveryEvent(verified);
    if (!event) return NextResponse.json({ received: true, ignored: true });
    try {
      const result = await recordDeliveryEvent(ctx, {
        domainId,
        provider,
        event,
        payloadHash: verified.payloadHash,
      });
      return withCorrelationId(
        NextResponse.json({
          received: true,
          duplicate: result.duplicate,
          matched: result.matched,
        }),
        correlationId,
      );
    } catch (error) {
      logPrivateError("provider_delivery_event_failed", {
        domainId,
        provider,
        errorCode:
          error instanceof DeliveryEventError ? error.code : "DELIVERY_EVENT_FAILED",
        correlationId,
      });
      return NextResponse.json(
        { error: "Webhook processing unavailable" },
        { status: 503 },
      );
    }
  }

  // Mail arrives through the domain's receiving connection, and during a
  // switch through the old one too until it is finished (nothing is lost
  // while DNS moves).
  if (setup.domain.receivingConnectionId !== setup.connectionId && !setup.receivingEnabled) {
    return NextResponse.json({ received: true, ignored: true });
  }
  // Only an active domain takes mail in, and never mail the provider
  // received before its boundary (archived-period mail). Answered as
  // handled, so the provider stops retrying; a restore collects what came
  // after its start through catch-up.
  if (
    setup.domain.lifecycle !== "ACTIVE" ||
    receivedBeforeBoundary(notice.occurredAt, setup.domain.receivingSince)
  ) {
    return NextResponse.json({ received: true, ignored: true });
  }

  try {
    const recipients = notice.recipients
      .map(normalizeMailboxAddress)
      .filter((item): item is string => item !== null);
    const account =
      recipients.length === 0
        ? null
        : await prisma.account.findFirst({
            where: {
              domainId,
              isActive: true,
              emailAddress: { in: recipients },
            },
            select: { id: true },
          });
    if (!account) {
      return NextResponse.json({ received: true, matched: false });
    }

    const result = await recordWebhookReceipt(ctx, {
      domainId,
      connectionId: setup.connectionId,
      provider,
      providerMessageId: notice.providerMessageId,
      providerEventId: notice.providerEventId,
      payloadHash: notice.payloadHash,
      correlationId,
    });
    if (result.status === "domain_removed") {
      return NextResponse.json({ received: true, matched: false });
    }
    return withCorrelationId(
      NextResponse.json({
        received: true,
        queued: true,
        duplicate: result.status === "duplicate",
      }),
      correlationId,
    );
  } catch (error) {
    logPrivateError("provider_webhook_processing_failed", {
      domainId,
      provider,
      errorCode:
        error instanceof InboundIngestionError
          ? error.code
          : "INBOUND_PROCESSING_FAILED",
      correlationId,
    });
    // A 5xx asks the provider to retry; a failed receipt is never acknowledged.
    return NextResponse.json(
      { error: "Webhook processing unavailable" },
      { status: 503 },
    );
  }
}
