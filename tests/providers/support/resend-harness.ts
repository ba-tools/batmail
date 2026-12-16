import crypto from "node:crypto";
import type { Resend } from "resend";
import { Webhook } from "svix";
import {
  RESEND_MAX_RAW_BYTES,
  ResendReceiving,
  resendWebhookCodec,
} from "@/platform/email-providers/resend/resend-adapter";
import type { ReceivingHarness } from "./receiving-harness";

/**
 * Resend as the contract suite sees it: the real adapter and webhook codec,
 * with Resend's receiving API and raw-download links answered from memory.
 */
export function createResendHarness(): ReceivingHarness {
  const store = new Map<string, { raw: Uint8Array; recipients: string[]; createdAt: Date }>();
  let nextFetch: "timeout" | "error" | null = null;
  const fakeResend = {
    emails: {
      receiving: {
        async get(id: string) {
          const email = store.get(id);
          if (!email) {
            return { data: null, error: { name: "not_found", statusCode: 404, message: "nope" } };
          }
          return {
            data: {
              object: "email",
              id,
              to: email.recipients,
              cc: [],
              bcc: [],
              reply_to: [],
              received_for: email.recipients,
              from: "sender@example.net",
              created_at: email.createdAt.toISOString(),
              subject: "",
              html: null,
              text: null,
              headers: {},
              message_id: `<${id}@example.net>`,
              attachments: [],
              raw: {
                download_url: `https://raw.resend.example/${id}`,
                expires_at: new Date(Date.now() + 3_600_000).toISOString(),
              },
            },
            error: null,
          };
        },
        async list(options: { limit: number; after?: string }) {
          const all = [...store.entries()]
            .sort(([, a], [, b]) => b.createdAt.getTime() - a.createdAt.getTime())
            .map(([id, email]) => ({
              id,
              to: email.recipients,
              cc: [],
              bcc: [],
              received_for: email.recipients,
              created_at: email.createdAt.toISOString(),
            }));
          const start = options.after ? all.findIndex((item) => item.id === options.after) + 1 : 0;
          const page = all.slice(start, start + options.limit);
          return {
            data: { object: "list", has_more: start + options.limit < all.length, data: page },
            error: null,
          };
        },
      },
    },
  } as unknown as Resend;

  const fetchRaw = async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    const failure = nextFetch;
    nextFetch = null;
    if (failure === "timeout") {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }
    if (failure === "error") return new Response("unavailable", { status: 503 });
    const id = url.split("/").at(-1) ?? "";
    const email = store.get(id);
    if (!email) return new Response("missing", { status: 404 });
    return new Response(Buffer.from(email.raw), {
      status: 200,
      headers: { "content-length": String(email.raw.byteLength) },
    });
  };

  let clock = Date.now();
  return {
    provider: "resend",
    maxRawBytes: RESEND_MAX_RAW_BYTES,
    receiving: new ResendReceiving(fakeResend),
    codec: resendWebhookCodec,
    fetch: fetchRaw,
    distinctEventIds: true,
    acknowledgeRemoves: false,
    deliver(email) {
      clock += 1_000;
      store.set(email.providerMessageId, {
        raw: email.raw,
        recipients: email.recipients,
        createdAt: new Date(clock),
      });
      // Resend makes one provider message for all recipients.
      return [{ providerMessageId: email.providerMessageId, recipients: email.recipients }];
    },
    holds(providerMessageId) {
      return store.has(providerMessageId);
    },
    failDeletes() {
      // Resend keeps received mail; there is nothing to delete.
    },
    failNextFetch(kind) {
      nextFetch = kind;
    },
    signInbound(event, secret, sentAt = new Date()) {
      return sign(secret, event.eventId, sentAt, {
        type: "email.received",
        created_at: sentAt.toISOString(),
        data: { email_id: event.providerMessageId, to: event.recipients },
      });
    },
    signDelivery(event, secret, sentAt = new Date()) {
      return sign(secret, event.eventId, sentAt, {
        type: { ACCEPTED: "email.sent", DELIVERED: "email.delivered", BOUNCED: "email.bounced" }[event.status],
        created_at: event.occurredAt.toISOString(),
        data: { email_id: event.providerMessageId },
      });
    },
    newWebhookSecret() {
      return `whsec_${crypto.randomBytes(24).toString("base64")}`;
    },
  };
}

function sign(secret: string, eventId: string, sentAt: Date, payload: unknown) {
  const body = JSON.stringify(payload);
  const signature = new Webhook(secret).sign(eventId, sentAt, body);
  return {
    body,
    headers: {
      "content-type": "application/json",
      "svix-id": eventId,
      "svix-timestamp": String(Math.floor(sentAt.getTime() / 1000)),
      "svix-signature": signature,
    },
  };
}
