import type { RecipientOutcome } from "@/platform/email-providers/recipient-outcomes";
import type { DeliveryStatus } from "@/generated/prisma/enums";
import type { MailDomainProvider } from "@/platform/email-providers/mail-provider";

/**
 * The provider capability interfaces. The mail core depends
 * only on these; each provider adapter implements the ones it can serve.
 */

export const PROVIDER_NAMES = ["resend", "cloudflare", "ses"] as const;
export type ProviderName = (typeof PROVIDER_NAMES)[number];

export const PROVIDER_CAPABILITIES = [
  "receiving",
  "sending",
  "domain_setup",
] as const;
export type ProviderCapability = (typeof PROVIDER_CAPABILITIES)[number];

export function isProviderName(value: string): value is ProviderName {
  return (PROVIDER_NAMES as readonly string[]).includes(value);
}

/** A provider's request as it reached the webhook, before verification. */
export interface SignedRequest {
  header(name: string): string | null;
  body: Buffer;
}

/** A request whose signature and replay window were checked. */
export interface VerifiedWebhook {
  eventId: string;
  eventType: string;
  payload: unknown;
  /** SHA-256 of the exact signed body. */
  payloadHash: string;
}

/** A received email the provider told us about; content-free. */
export interface InboundNotice {
  providerMessageId: string;
  /** Recipients as the notification names them, for a quick match. */
  recipients: string[];
  providerEventId?: string;
  payloadHash?: string;
  occurredAt?: Date;
}

export const AUTH_RESULTS = [
  "pass",
  "fail",
  "softfail",
  "neutral",
  "none",
  "temperror",
  "permerror",
  "policy",
] as const;
export type AuthResult = (typeof AUTH_RESULTS)[number];

export interface AuthenticationVerdict {
  spf: AuthResult | null;
  dkim: AuthResult | null;
  dmarc: AuthResult | null;
}

/** The original RFC 5322 bytes of a received email, as the provider kept them. */
export interface RawInboundEmail {
  providerMessageId: string;
  bytes: Uint8Array;
  receivedAt: Date;
  /** Who the provider delivered it to; mailboxes are matched on these. */
  envelopeRecipients: string[];
  /** The provider's own SPF/DKIM/DMARC verdict, when it gives one. */
  verdict: AuthenticationVerdict | null;
}

export interface ReceivingProvider {
  readonly provider: ProviderName;
  /** Largest raw email the provider accepts; bigger ones are refused. */
  readonly maxRawBytes: number;
  /**
   * Authentication-Results authserv-ids this provider's receiving servers
   * write. Only the topmost such header is trusted.
   */
  readonly trustedAuthServIds: readonly string[];
  /** Fetch the raw bytes for a notice. */
  fetchRaw(notice: InboundNotice): Promise<RawInboundEmail>;
  /**
   * Tell the provider the email is safely ours (e.g. delete it from an SES
   * drop box). Called only after the message is committed, so a retry can
   * still fetch it.
   */
  acknowledge(notice: InboundNotice): Promise<void>;
  /** Recent received mail, newest first, for catch-up after an outage. */
  listRecent(
    cursor?: string,
    scope?: { domainName: string },
  ): Promise<{ notices: InboundNotice[]; next?: string }>;
  /**
   * Mail waits in a drop box the provider never pushes from reliably (the
   * notice is best effort), so the worker also looks on a schedule.
   */
  readonly pollsForMail?: boolean;
  /**
   * The list holds the mail of every domain on the account, and the worker
   * reads it on a timer. One email can be for addresses on several of them.
   */
  readonly accountInbox?: boolean;
  /** One notice per recipient: identical copies join one message. */
  readonly noticePerRecipient?: boolean;
}

/** An outbound message frozen at send time. */
export interface FrozenOutboundMessage {
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  replyTo: string[];
  subject: string;
  text: string | null;
  html: string | null;
  headers: Record<string, string>;
  attachments: Array<{
    filename: string;
    contentType: string | null;
    bytes: Uint8Array;
  }>;
}

export interface DeliveryEvent {
  providerEventId: string;
  providerMessageId: string;
  /** The provider's own event name, kept for history. */
  eventType: string;
  status: DeliveryStatus;
  occurredAt: Date;
  /**
   * The recipients a bounce or complaint concerns, and what happened to
   * each. Read only to suppress addresses; never shown as provider text.
   */
  recipients?: RecipientOutcome[];
}

/** What the provider recorded for a send, for recovery (never resend). */
export interface ProviderSendRecord {
  providerMessageId: string;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  replyTo: string[];
  subject: string;
  createdAt: Date;
  lastEvent: string | null;
  /**
   * The Message-ID the email went out with, once the provider knows it
   * (Resend reports it a moment after accepting the send).
   */
  deliveredMessageId?: string | null;
}

export type SendErrorCategory =
  | "TRANSIENT"
  | "PERMANENT"
  | "AMBIGUOUS"
  | "RATE_LIMITED";

/** A send that did not succeed, classified for retry rules. */
export class ProviderSendError extends Error {
  constructor(
    public readonly category: SendErrorCategory,
    public readonly code: string,
    /** The provider refused before sending anything: a retry can't double-send. */
    public readonly notSent = false,
  ) {
    super(code);
    this.name = "ProviderSendError";
  }
}

export interface SendingProvider {
  readonly provider: ProviderName;
  /**
   * How long the provider honours an idempotency key. Automatic retries
   * stop at this window; afterwards the send needs review.
   */
  readonly idempotencyWindowMs: number;
  send(
    message: FrozenOutboundMessage,
    idempotencyKey: string,
  ): Promise<{
    providerMessageId: string;
    status?: DeliveryStatus;
    /**
     * The Message-ID the email went out with, when the provider replaced ours
     * (Amazon SES). Recorded so replies to it thread.
     */
    deliveredMessageId?: string;
    /** Recipients the provider already knows bounced or are blocked (Cloudflare). */
    recipientOutcomes?: RecipientOutcome[];
  }>;
  /**
   * The provider replaces our Message-ID but only reports its own after the
   * send has left its queue (Resend): the worker looks it up shortly after
   * acceptance instead.
   */
  readonly reportsDeliveredMessageIdLater?: boolean;
  lookUp(providerMessageId: string): Promise<ProviderSendRecord | null>;
  /**
   * What the provider's own record of a send says happened to it (Resend
   * keeps its latest event there), as the event it amounts to; null when it
   * says nothing beyond "accepted". Read where no event reaches batmail, so
   * without a public address a sent email still shows how it went.
   */
  deliveryEventFromRecord?(record: ProviderSendRecord, checkedAt: Date): DeliveryEvent | null;
}

/**
 * Reads a provider's signed notifications. Needs only the signing secret,
 * never the provider key, so the web can verify without decrypting keys.
 */
export interface ProviderWebhookCodec {
  readonly provider: ProviderName;
  readonly maxBodyBytes: number;
  /** Throws when the signature or replay window does not check out. */
  verify(request: SignedRequest, secret: string): VerifiedWebhook;
  /** The received email this event announces, or null for other events. */
  parseNotification(webhook: VerifiedWebhook): InboundNotice | null;
  /** The delivery event this is, or null for other events. */
  parseDeliveryEvent(webhook: VerifiedWebhook): DeliveryEvent | null;
}

/** Sets a domain up at the provider: its domain record, DNS and webhook. */
export type DomainSetupProvider = MailDomainProvider;

/** One waiting notice in a provider's queue (SES: SNS into SQS). */
export type QueuedNotice = {
  /** Removes it from the queue once handled; changes on every read. */
  handle: string;
} & (
  | { kind: "inbound"; notice: InboundNotice }
  | { kind: "delivery"; event: DeliveryEvent; payloadHash: string }
  | { kind: "ignored"; reason?: string }
);

/**
 * A provider that leaves its notices in a queue the worker reads, rather
 * than calling a webhook. A read notice stays hidden for a
 * while and comes back unless it is removed, so a failed one is retried.
 */
export interface NoticeQueue {
  readonly provider: ProviderName;
  read(scope: { domainName: string }, max: number): Promise<QueuedNotice[]>;
  remove(scope: { domainName: string }, handle: string): Promise<void>;
  /** Keeps a notice hidden longer: mail nobody can take yet waits there. */
  postpone(scope: { domainName: string }, handle: string, seconds: number): Promise<void>;
}

/** Everything one provider connection's key can do. */
export interface ProviderAdapter {
  readonly provider: ProviderName;
  /** Live check of the key; returns what it allows. */
  checkCredential(): Promise<ProviderCapability[]>;
  /**
   * The form to store after a successful check, when it differs from what
   * the owner typed (e.g. with ids read during the check).
   */
  storedSecret?(): Promise<string>;
  /**
   * Whether a stored key of this connection reaches the same account (and
   * region), for providers where a key for another one would still check
   * out against every domain (SES).
   */
  sameAccount?(storedSecret: string): boolean;
  receiving?: ReceivingProvider;
  sending?: SendingProvider;
  domainSetup?: DomainSetupProvider;
  noticeQueue?: NoticeQueue;
}
