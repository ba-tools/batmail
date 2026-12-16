import {
  bareAddress as bareRecipient,
  safeDetail,
  type OutcomeKind,
  type RecipientOutcome,
} from "@/platform/email-providers/recipient-outcomes";
import crypto from "node:crypto";
import { z } from "zod";
import type { DeliveryStatus } from "@/generated/prisma/enums";
import type { DeliveryEvent, InboundNotice } from "@/platform/email-providers/capabilities";
import { isSesDropBoxKey } from "@/platform/email-providers/ses/ses-credential";

/**
 * SES's notices as they wait in the domain's SQS queue: SNS envelopes,
 * each signed by SNS. The queue only accepts the domain's own topic, and a
 * notice is used only when its signature checks out against an SNS
 * certificate and it names that topic; anything else is dropped.
 */

const MAX_MESSAGE_BYTES = 256 * 1024;

const envelopeSchema = z.object({
  Type: z.literal("Notification"),
  MessageId: z.string().min(1).max(100),
  TopicArn: z.string().startsWith("arn:aws"),
  Subject: z.string().optional(),
  Message: z.string().max(MAX_MESSAGE_BYTES),
  Timestamp: z.string().min(1),
  SignatureVersion: z.enum(["1", "2"]),
  Signature: z.string().min(1),
  SigningCertURL: z.string().url(),
});

export type SnsEnvelope = z.infer<typeof envelopeSchema>;

export class SesNoticeError extends Error {
  constructor(public readonly code: "INVALID_SIGNATURE" | "INVALID_PAYLOAD" | "WRONG_TOPIC") {
    super(code);
    this.name = "SesNoticeError";
  }
}

/** Only certificates SNS itself serves. */
export function isSnsCertificateUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    !url.port &&
    /^sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/.test(url.hostname) &&
    /^\/SimpleNotificationService-[A-Za-z0-9]+\.pem$/.test(url.pathname) &&
    !url.search
  );
}

/** SNS's canonical string for a Notification. */
export function snsStringToSign(envelope: Pick<SnsEnvelope, "Message" | "MessageId" | "Subject" | "Timestamp" | "TopicArn" | "Type">) {
  return [
    "Message", envelope.Message,
    "MessageId", envelope.MessageId,
    ...(envelope.Subject !== undefined ? ["Subject", envelope.Subject] : []),
    "Timestamp", envelope.Timestamp,
    "TopicArn", envelope.TopicArn,
    "Type", envelope.Type,
  ].join("\n") + "\n";
}

export type CertificateFetcher = (url: string) => Promise<string>;

const certificateCache = new Map<string, Promise<string>>();

/** Fetches an SNS signing certificate once per process. */
export const fetchSnsCertificate: CertificateFetcher = (url) => {
  let cached = certificateCache.get(url);
  if (!cached) {
    cached = fetch(url, { redirect: "error", signal: AbortSignal.timeout(10_000) }).then(async (response) => {
      if (!response.ok) throw new Error("SNS_CERTIFICATE_UNAVAILABLE");
      const text = await response.text();
      if (!text.includes("BEGIN CERTIFICATE") || text.length > 16 * 1024) {
        throw new Error("SNS_CERTIFICATE_INVALID");
      }
      return text;
    });
    cached.catch(() => certificateCache.delete(url));
    certificateCache.set(url, cached);
  }
  return cached;
};

/**
 * Checks an SNS envelope from the queue: its shape, that it comes from the
 * expected topic, and SNS's signature. Throws SesNoticeError otherwise; a
 * certificate that can't be fetched throws a plain error (try again later).
 */
export async function verifySnsEnvelope(
  body: string,
  expectedTopicArn: string,
  fetchCertificate: CertificateFetcher = fetchSnsCertificate,
): Promise<SnsEnvelope> {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new SesNoticeError("INVALID_PAYLOAD");
  }
  const parsed = envelopeSchema.safeParse(value);
  if (!parsed.success) throw new SesNoticeError("INVALID_PAYLOAD");
  const envelope = parsed.data;
  if (envelope.TopicArn !== expectedTopicArn) throw new SesNoticeError("WRONG_TOPIC");
  if (!isSnsCertificateUrl(envelope.SigningCertURL)) throw new SesNoticeError("INVALID_SIGNATURE");
  const certificate = await fetchCertificate(envelope.SigningCertURL);
  let valid = false;
  try {
    valid = crypto.verify(
      envelope.SignatureVersion === "1" ? "RSA-SHA1" : "RSA-SHA256",
      Buffer.from(snsStringToSign(envelope), "utf8"),
      crypto.createPublicKey(certificate),
      Buffer.from(envelope.Signature, "base64"),
    );
  } catch {
    valid = false;
  }
  if (!valid) throw new SesNoticeError("INVALID_SIGNATURE");
  return envelope;
}

// --------------------------------------------------------------- contents

const verdictSchema = z.object({ status: z.string() }).partial().optional();

const receivedSchema = z.object({
  notificationType: z.literal("Received"),
  mail: z.object({
    timestamp: z.string().datetime({ offset: true }),
    messageId: z.string().min(1),
  }),
  receipt: z.object({
    recipients: z.array(z.string().min(3).max(320)).min(1).max(100),
    virusVerdict: verdictSchema,
    spamVerdict: verdictSchema,
    action: z.object({
      type: z.literal("S3"),
      bucketName: z.string().min(3),
      objectKey: z.string().min(1).max(200),
    }),
  }),
});

const eventSchema = z.object({
  eventType: z.string(),
  mail: z.object({ messageId: z.string().min(1), timestamp: z.string() }),
  delivery: z.object({ timestamp: z.string() }).partial().optional(),
  bounce: z
    .object({
      timestamp: z.string(),
      bounceType: z.string(),
      bounceSubType: z.string(),
      bouncedRecipients: z.array(z.object({ emailAddress: z.string().max(512) })).max(100),
    })
    .partial()
    .optional(),
  complaint: z
    .object({
      timestamp: z.string(),
      complaintFeedbackType: z.string(),
      complainedRecipients: z.array(z.object({ emailAddress: z.string().max(512) })).max(100),
    })
    .partial()
    .optional(),
  deliveryDelay: z.object({ timestamp: z.string() }).partial().optional(),
  reject: z.object({}).passthrough().optional(),
});

const statusByEvent: Record<string, DeliveryStatus> = {
  Send: "ACCEPTED",
  Delivery: "DELIVERED",
  DeliveryDelay: "DELAYED",
  Bounce: "BOUNCED",
  Complaint: "COMPLAINED",
  Reject: "FAILED",
  RenderingFailure: "FAILED",
};

/** SES names each recipient a bounce or complaint concerns. */
function sesOutcomes(data: z.infer<typeof eventSchema>): RecipientOutcome[] | undefined {
  if (data.eventType === "Bounce" && data.bounce) {
    const kind: OutcomeKind =
      data.bounce.bounceType === "Permanent"
        ? "HARD_BOUNCE"
        : data.bounce.bounceType === "Transient"
          ? "SOFT_BOUNCE"
          : "UNDETERMINED_BOUNCE";
    const detail = safeDetail(data.bounce.bounceSubType);
    return (data.bounce.bouncedRecipients ?? []).flatMap(({ emailAddress }) => {
      const address = bareRecipient(emailAddress);
      return address ? [{ address, kind, exact: true, ...(detail ? { detail } : {}) }] : [];
    });
  }
  // A receiver's "not spam" feedback isn't a complaint.
  if (data.eventType === "Complaint" && data.complaint && data.complaint.complaintFeedbackType !== "not-spam") {
    const detail = safeDetail(data.complaint.complaintFeedbackType);
    return (data.complaint.complainedRecipients ?? []).flatMap(({ emailAddress }) => {
      const address = bareRecipient(emailAddress);
      return address ? [{ address, kind: "COMPLAINT" as const, exact: true, ...(detail ? { detail } : {}) }] : [];
    });
  }
  return undefined;
}

export type SesNotice =
  | { kind: "inbound"; notice: InboundNotice }
  | { kind: "delivery"; event: DeliveryEvent; payloadHash: string }
  | { kind: "ignored" };

function time(value: string | undefined, fallback: string) {
  const parsed = new Date(value ?? fallback);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

/** What a verified envelope announces, for the domain's drop box. */
export function readSesNotice(
  envelope: SnsEnvelope,
  expected: { bucket: string; domainName: string },
): SesNotice {
  const payloadHash = crypto.createHash("sha256").update(envelope.Message).digest("hex");
  let message: unknown;
  try {
    message = JSON.parse(envelope.Message);
  } catch {
    throw new SesNoticeError("INVALID_PAYLOAD");
  }
  const received = receivedSchema.safeParse(message);
  if (received.success) {
    const { action, recipients } = received.data.receipt;
    if (action.bucketName !== expected.bucket || !isSesDropBoxKey(action.objectKey, expected.domainName)) {
      throw new SesNoticeError("INVALID_PAYLOAD");
    }
    return {
      kind: "inbound",
      notice: {
        providerMessageId: action.objectKey,
        recipients,
        providerEventId: envelope.MessageId,
        payloadHash,
        occurredAt: time(received.data.mail.timestamp, envelope.Timestamp),
      },
    };
  }
  const event = eventSchema.safeParse(message);
  if (event.success && statusByEvent[event.data.eventType]) {
    const data = event.data;
    const at =
      data.delivery?.timestamp ??
      data.bounce?.timestamp ??
      data.complaint?.timestamp ??
      data.deliveryDelay?.timestamp ??
      // Send, Reject and the like happen when the mail was sent, never
      // when SNS published them: a late "sent" must not look newest.
      data.mail.timestamp;
    return {
      kind: "delivery",
      event: {
        providerEventId: envelope.MessageId,
        providerMessageId: data.mail.messageId,
        eventType: `ses.${data.eventType}`,
        status: statusByEvent[data.eventType]!,
        occurredAt: time(at, envelope.Timestamp),
        ...(sesOutcomes(data) ? { recipients: sesOutcomes(data) } : {}),
      },
      payloadHash,
    };
  }
  // SES's own test notices, subscription events and the like.
  return { kind: "ignored" };
}
