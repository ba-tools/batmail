import {
  bareAddress,
  safeDetail,
  type OutcomeKind,
  type RecipientOutcome,
} from "@/platform/email-providers/recipient-outcomes";
import crypto from "node:crypto";
import { Resend } from "resend";
import { Webhook } from "svix";
import { z } from "zod";
import type { DeliveryStatus } from "@/generated/prisma/enums";
import {
  ProviderSendError,
  type DeliveryEvent,
  type FrozenOutboundMessage,
  type InboundNotice,
  type ProviderAdapter,
  type ProviderCapability,
  type ProviderSendRecord,
  type ProviderWebhookCodec,
  type RawInboundEmail,
  type ReceivingProvider,
  type SendingProvider,
  type SignedRequest,
  type VerifiedWebhook,
} from "@/platform/email-providers/capabilities";
import { MailProviderError } from "@/platform/email-providers/mail-provider";
import {
  providerFailure,
  ResendDomainProvider,
} from "@/platform/email-providers/resend/resend-domain-provider";

/** Resend's limit on one email, attachments included. */
export const RESEND_MAX_RAW_BYTES = 40 * 1024 * 1024;
/** Resend keeps an idempotency key for 24 hours. */
export const RESEND_IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60 * 1000;
/**
 * The servers that stamp `Authentication-Results` on top of mail Resend
 * receives. Domains added since late 2026 receive at
 * `receive.forge.rmta.net`, which stamps its own name (seen on a real
 * received email, 2 Dec 2026). Older domains whose MX still
 * points at Amazon SES get `amazonses.com`. Only the topmost header is read,
 * and the receiving server always writes it, so a sender cannot supply it.
 */
export const RESEND_TRUSTED_AUTHSERV_IDS = [
  "receive.forge.rmta.net",
  "amazonses.com",
] as const;
const MAX_WEBHOOK_BYTES = 256 * 1024;
const RAW_DOWNLOAD_TIMEOUT_MS = 60_000;

const deliveryStatusByEvent: Record<string, DeliveryStatus> = {
  "email.sent": "ACCEPTED",
  "email.delivered": "DELIVERED",
  "email.delivery_delayed": "DELAYED",
  "email.bounced": "BOUNCED",
  "email.complained": "COMPLAINED",
  "email.failed": "FAILED",
  "email.suppressed": "FAILED",
};

/**
 * The latest event Resend keeps on a sent email, read by polling. Opens and
 * clicks come only after delivery. "sent", "queued" and "scheduled" add
 * nothing to "accepted".
 */
const deliveryStatusByLastEvent: Record<string, DeliveryStatus> = {
  delivered: "DELIVERED",
  opened: "DELIVERED",
  clicked: "DELIVERED",
  delivery_delayed: "DELAYED",
  bounced: "BOUNCED",
  complained: "COMPLAINED",
  failed: "FAILED",
  suppressed: "FAILED",
  canceled: "CANCELLED",
};

/**
 * What Resend's latest event on a send says about its recipients. The record
 * doesn't say whether a bounce was permanent (a full mailbox bounces too),
 * so a bounce read this way suppresses nobody. Resend stops sending to an
 * address that bounced for good, and the next email to it comes back
 * "suppressed": that one does.
 */
function lastEventOutcomes(record: ProviderSendRecord, lastEvent: string): RecipientOutcome[] | undefined {
  const kind: OutcomeKind | null =
    lastEvent === "complained"
      ? "COMPLAINT"
      : lastEvent === "suppressed"
        ? "HARD_BOUNCE"
        : lastEvent === "bounced"
          ? "UNDETERMINED_BOUNCE"
          : null;
  if (!kind) return undefined;
  const detail = lastEvent === "suppressed" ? "Suppressed" : undefined;
  return [...record.to, ...record.cc, ...record.bcc].flatMap((value) => {
    const address = bareAddress(value);
    return address ? [{ address, kind, exact: false, ...(detail ? { detail } : {}) }] : [];
  });
}

/** The event a polled Resend record amounts to, or null when it adds nothing. */
export function resendEventFromRecord(record: ProviderSendRecord, checkedAt: Date): DeliveryEvent | null {
  const lastEvent = record.lastEvent;
  if (!lastEvent) return null;
  const status = deliveryStatusByLastEvent[lastEvent];
  if (!status) return null;
  const recipients = lastEventOutcomes(record, lastEvent);
  return {
    // One event per state a send reaches, however often it is read.
    providerEventId: `lookup:${record.providerMessageId}:${lastEvent}`,
    providerMessageId: record.providerMessageId,
    eventType: `email.${lastEvent}`,
    status,
    occurredAt: checkedAt,
    ...(recipients ? { recipients } : {}),
  };
}

const receivedEventSchema = z.object({
  type: z.literal("email.received"),
  created_at: z.string().datetime({ offset: true }).optional(),
  data: z.object({
    email_id: z.string().min(1).max(256),
    to: z.array(z.string().min(3).max(320)).min(1).max(100),
  }),
});

const envelopeSchema = z.object({ type: z.string().min(1).max(128) });

const deliveryEventSchema = z.object({
  type: z.enum(Object.keys(deliveryStatusByEvent) as [string, ...string[]]),
  created_at: z.string().datetime({ offset: true }).optional(),
  data: z.object({
    email_id: z.string().min(1).max(256),
    // The email's recipients: Resend doesn't say which of them bounced.
    to: z.array(z.string().max(512)).max(100).optional(),
    bounce: z.object({ type: z.string().max(64).optional(), subType: z.string().max(64).optional() }).optional(),
  }),
});

/** What a Resend event says about the email's recipients. */
function resendOutcomes(event: z.infer<typeof deliveryEventSchema>): RecipientOutcome[] | undefined {
  const kind: OutcomeKind | null =
    event.type === "email.complained"
      ? "COMPLAINT"
      : event.type === "email.suppressed"
        ? "HARD_BOUNCE"
        : event.type === "email.bounced"
          ? event.data.bounce?.type === "Permanent"
            ? "HARD_BOUNCE"
            : event.data.bounce?.type === "Transient"
              ? "SOFT_BOUNCE"
              : "UNDETERMINED_BOUNCE"
          : null;
  if (!kind) return undefined;
  const detail = safeDetail(event.type === "email.suppressed" ? "Suppressed" : event.data.bounce?.subType);
  return (event.data.to ?? []).flatMap((value) => {
    const address = bareAddress(value);
    return address ? [{ address, kind, exact: false, ...(detail ? { detail } : {}) }] : [];
  });
}

export class ResendWebhookError extends Error {
  constructor(public readonly code: "INVALID_SIGNATURE" | "INVALID_PAYLOAD") {
    super(code);
    this.name = "ResendWebhookError";
  }
}

function validDate(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** Svix-signed webhooks; the library enforces a five-minute replay window. */
export const resendWebhookCodec: ProviderWebhookCodec = {
  provider: "resend",
  maxBodyBytes: MAX_WEBHOOK_BYTES,
  verify(request: SignedRequest, secret: string): VerifiedWebhook {
    const eventId = request.header("svix-id") ?? "";
    let payload: unknown;
    try {
      payload = new Webhook(secret).verify(request.body, {
        "svix-id": eventId,
        "svix-timestamp": request.header("svix-timestamp") ?? "",
        "svix-signature": request.header("svix-signature") ?? "",
      });
    } catch {
      throw new ResendWebhookError("INVALID_SIGNATURE");
    }
    const envelope = envelopeSchema.safeParse(payload);
    if (!envelope.success || !eventId) {
      throw new ResendWebhookError("INVALID_PAYLOAD");
    }
    return {
      eventId,
      eventType: envelope.data.type,
      payload,
      payloadHash: crypto
        .createHash("sha256")
        .update(request.body)
        .digest("hex"),
    };
  },
  parseNotification(webhook) {
    if (webhook.eventType !== "email.received") return null;
    const event = receivedEventSchema.safeParse(webhook.payload);
    if (!event.success) throw new ResendWebhookError("INVALID_PAYLOAD");
    return {
      providerMessageId: event.data.data.email_id,
      recipients: event.data.data.to,
      providerEventId: webhook.eventId,
      payloadHash: webhook.payloadHash,
      occurredAt: validDate(event.data.created_at),
    };
  },
  parseDeliveryEvent(webhook): DeliveryEvent | null {
    const status = deliveryStatusByEvent[webhook.eventType];
    if (!status) return null;
    const event = deliveryEventSchema.safeParse(webhook.payload);
    if (!event.success) return null;
    return {
      providerEventId: webhook.eventId,
      providerMessageId: event.data.data.email_id,
      eventType: event.data.type,
      status,
      occurredAt: validDate(event.data.created_at) ?? new Date(),
      ...(resendOutcomes(event.data) ? { recipients: resendOutcomes(event.data) } : {}),
    };
  },
};

function receivingFailure(code: string, retryable = true) {
  return new MailProviderError(code, retryable);
}

async function download(url: string, maximumBytes: number) {
  let response: Response;
  try {
    response = await fetch(url, {
      signal: AbortSignal.timeout(RAW_DOWNLOAD_TIMEOUT_MS),
    });
  } catch {
    throw receivingFailure("RESEND_RAW_DOWNLOAD_TIMEOUT");
  }
  if (!response.ok) throw receivingFailure("RESEND_RAW_DOWNLOAD_FAILED");
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maximumBytes) {
    throw receivingFailure("RAW_SOURCE_TOO_LARGE", false);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maximumBytes) {
    throw receivingFailure("RAW_SOURCE_TOO_LARGE", false);
  }
  return bytes;
}

export class ResendReceiving implements ReceivingProvider {
  readonly provider = "resend" as const;
  readonly maxRawBytes = RESEND_MAX_RAW_BYTES;
  readonly trustedAuthServIds = RESEND_TRUSTED_AUTHSERV_IDS;
  readonly accountInbox = true;

  constructor(private readonly resend: Resend) {}

  async fetchRaw(notice: InboundNotice): Promise<RawInboundEmail> {
    let result: Awaited<ReturnType<Resend["emails"]["receiving"]["get"]>>;
    try {
      result = await this.resend.emails.receiving.get(notice.providerMessageId);
    } catch {
      throw receivingFailure("RESEND_RECEIVING_TIMEOUT");
    }
    const { data, error } = result;
    if (error || !data) throw providerFailure(error);
    if (data.id !== notice.providerMessageId) {
      throw receivingFailure("PROVIDER_EMAIL_ID_MISMATCH", false);
    }
    // Resend keeps the original for a while; without it there is nothing
    // to store yet, so try again later rather than keep a lesser copy.
    if (!data.raw?.download_url) {
      throw receivingFailure("RAW_SOURCE_UNAVAILABLE");
    }
    const created = new Date(data.created_at);
    return {
      providerMessageId: data.id,
      bytes: await download(data.raw.download_url, this.maxRawBytes),
      receivedAt: Number.isNaN(created.getTime()) ? new Date() : created,
      envelopeRecipients: [
        ...data.to,
        ...(data.cc ?? []),
        ...(data.bcc ?? []),
        ...(data.received_for ?? []),
      ],
      verdict: null,
    };
  }

  async acknowledge(): Promise<void> {
    // Resend keeps received mail on its side; nothing to clean up.
  }

  async listRecent(cursor?: string) {
    let result: Awaited<ReturnType<Resend["emails"]["receiving"]["list"]>>;
    try {
      result = await this.resend.emails.receiving.list({
        limit: 100,
        ...(cursor ? { after: cursor } : {}),
      });
    } catch {
      throw receivingFailure("RESEND_LIST_TIMEOUT");
    }
    const { data, error } = result;
    if (error || !data) throw providerFailure(error);
    const notices: InboundNotice[] = data.data.map((email) => ({
      providerMessageId: email.id,
      recipients: [
        ...email.to,
        ...(email.cc ?? []),
        ...(email.bcc ?? []),
        ...(email.received_for ?? []),
      ],
      occurredAt: validDate(email.created_at),
    }));
    const last = data.data.at(-1)?.id;
    if (data.has_more && (!last || last === cursor)) {
      throw receivingFailure("PROVIDER_CURSOR_INVALID", false);
    }
    return { notices, next: data.has_more ? last : undefined };
  }
}

const permanentSendErrors = new Set([
  "validation_error",
  "invalid_from_address",
  "invalid_attachment",
  "missing_required_field",
  "invalid_parameter",
]);

export class ResendSending implements SendingProvider {
  readonly provider = "resend" as const;
  readonly idempotencyWindowMs = RESEND_IDEMPOTENCY_WINDOW_MS;
  // Resend sends through Amazon SES, which replaces our Message-ID; Resend
  // reports the new one as `message_id` about a second after accepting the
  // send, not in its answer (seen 2 Dec 2026).
  readonly reportsDeliveredMessageIdLater = true;

  constructor(private readonly resend: Resend) {}

  async send(message: FrozenOutboundMessage, idempotencyKey: string) {
    let response: Awaited<ReturnType<Resend["emails"]["send"]>>;
    try {
      response = await this.resend.emails.send(
        {
          from: message.from,
          to: message.to,
          cc: message.cc,
          bcc: message.bcc,
          replyTo: message.replyTo,
          subject: message.subject,
          text: message.text ?? undefined,
          html: message.html ?? undefined,
          headers: message.headers,
          ...(message.attachments.length > 0
            ? {
                attachments: message.attachments.map((attachment) => ({
                  filename: attachment.filename,
                  content: Buffer.from(attachment.bytes),
                  contentType: attachment.contentType ?? undefined,
                })),
              }
            : {}),
        } as Parameters<Resend["emails"]["send"]>[0],
        { idempotencyKey },
      );
    } catch {
      // The request may or may not have reached Resend.
      throw new ProviderSendError("AMBIGUOUS", "PROVIDER_OUTCOME_AMBIGUOUS");
    }
    if (response.error || !response.data) {
      const code = response.error?.name ?? "PROVIDER_SEND_FAILED";
      // No answer at all (the SDK turns a failed fetch into an
      // `application_error` with no status): Resend may have taken it.
      if (!response.error || response.error.statusCode == null) {
        throw new ProviderSendError("AMBIGUOUS", "PROVIDER_OUTCOME_AMBIGUOUS");
      }
      throw new ProviderSendError(
        permanentSendErrors.has(code)
          ? "PERMANENT"
          : code === "rate_limit_exceeded"
            ? "RATE_LIMITED"
            : "TRANSIENT",
        code,
      );
    }
    return { providerMessageId: response.data.id };
  }

  deliveryEventFromRecord(record: ProviderSendRecord, checkedAt: Date): DeliveryEvent | null {
    return resendEventFromRecord(record, checkedAt);
  }

  async lookUp(providerMessageId: string): Promise<ProviderSendRecord | null> {
    const { data, error } = await this.resend.emails.get(providerMessageId);
    if (error) {
      if (error.statusCode === 404) return null;
      throw providerFailure(error);
    }
    if (!data) return null;
    return {
      providerMessageId: data.id,
      from: data.from,
      to: data.to ?? [],
      cc: data.cc ?? [],
      bcc: data.bcc ?? [],
      replyTo: data.reply_to ?? [],
      subject: data.subject,
      createdAt: new Date(data.created_at),
      lastEvent: data.last_event ?? null,
      deliveredMessageId: data.message_id || null,
    };
  }
}

/**
 * A full-access Resend key does all three; a sending-only key is refused,
 * because batmail also sets up the domain and its webhook with it.
 */
async function checkResendCredential(
  domains: ResendDomainProvider,
): Promise<ProviderCapability[]> {
  await domains.validateCredential();
  return ["receiving", "sending", "domain_setup"];
}

export function createResendAdapter(apiKey: string): ProviderAdapter {
  const resend = new Resend(apiKey);
  const domainSetup = new ResendDomainProvider(resend);
  return {
    provider: "resend",
    checkCredential: () => checkResendCredential(domainSetup),
    receiving: new ResendReceiving(resend),
    sending: new ResendSending(resend),
    domainSetup,
  };
}
