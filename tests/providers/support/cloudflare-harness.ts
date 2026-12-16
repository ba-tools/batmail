import crypto from "node:crypto";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  type S3Client,
} from "@aws-sdk/client-s3";
import {
  CLOUDFLARE_MAX_RAW_BYTES,
  CloudflareReceiving,
  cloudflareWebhookCodec,
  signRelayNotice,
} from "@/platform/email-providers/cloudflare/cloudflare-adapter";
import { relayDomainKey } from "@/platform/email-providers/cloudflare/relay-worker";
import type { Delivery, ReceivingHarness } from "./receiving-harness";

/**
 * Cloudflare as the contract suite sees it: the real drop-box adapter and
 * relay notice codec. The relay's side is simulated: one object per
 * recipient in an in-memory R2 bucket, keyed the way the relay keys them,
 * and notices signed the way the relay signs them.
 */
export function createCloudflareHarness(): ReceivingHarness {
  const objects = new Map<string, { bytes: Uint8Array; to: string; received: string }>();
  const byEmail = new Map<string, Delivery[]>();
  let nextFailure: "timeout" | "error" | null = null;
  let deletesFail = false;
  let clock = Date.now();

  const s3 = {
    async send(command: unknown) {
      if (command instanceof GetObjectCommand) {
        const failure = nextFailure;
        nextFailure = null;
        if (failure === "timeout") throw Object.assign(new Error("socket timeout"), { name: "TimeoutError" });
        if (failure === "error") throw Object.assign(new Error("unavailable"), { $metadata: { httpStatusCode: 503 } });
        const object = objects.get(command.input.Key ?? "");
        if (!object) throw Object.assign(new Error("NoSuchKey"), { $metadata: { httpStatusCode: 404 } });
        return {
          ContentLength: object.bytes.byteLength,
          Metadata: { to: object.to, received: object.received },
          Body: { transformToByteArray: async () => object.bytes },
        };
      }
      if (command instanceof HeadObjectCommand) {
        const object = objects.get(command.input.Key ?? "");
        if (!object) throw Object.assign(new Error("NotFound"), { $metadata: { httpStatusCode: 404 } });
        return { ContentLength: object.bytes.byteLength, Metadata: { to: object.to, received: object.received } };
      }
      if (command instanceof ListObjectsV2Command) {
        // Like S3, the token marks a key, not a position: deleting keys
        // already listed doesn't move the next page.
        const after = command.input.ContinuationToken ?? "";
        const keys = [...objects.keys()]
          .filter((key) => key.startsWith(command.input.Prefix ?? "") && key > after)
          .sort();
        const page = keys.slice(0, command.input.MaxKeys ?? 1000);
        const more = page.length < keys.length;
        return {
          Contents: page.map((Key) => ({ Key })),
          IsTruncated: more,
          NextContinuationToken: more ? page[page.length - 1] : undefined,
        };
      }
      if (command instanceof DeleteObjectCommand) {
        if (deletesFail) throw Object.assign(new Error("unavailable"), { $metadata: { httpStatusCode: 503 } });
        objects.delete(command.input.Key ?? "");
        return {};
      }
      throw new Error("Unexpected drop box command");
    },
  } as unknown as S3Client;

  return {
    provider: "cloudflare",
    maxRawBytes: CLOUDFLARE_MAX_RAW_BYTES,
    // One object per page, so a few emails span several pages.
    receiving: new CloudflareReceiving(s3, 1),
    codec: cloudflareWebhookCodec,
    distinctEventIds: false,
    acknowledgeRemoves: true,
    fetch: async () => new Response("no network in the contract suite", { status: 599 }),
    deliver(email) {
      const existing = byEmail.get(email.providerMessageId);
      if (existing) {
        // The same email again: the relay's objects now hold these bytes.
        for (const delivery of existing) {
          const object = objects.get(delivery.providerMessageId);
          if (object) object.bytes = email.raw;
        }
        return existing;
      }
      // Email Routing runs the relay once per recipient.
      const deliveries = email.recipients.map((to) => {
        clock += 1_000;
        const domain = to.split("@")[1] ?? "";
        const order = String(9999999999999 - clock).padStart(13, "0");
        const key = `domains/${relayDomainKey(domain)}/${order}-${crypto.randomUUID()}.eml`;
        objects.set(key, { bytes: email.raw, to, received: new Date(clock).toISOString() });
        return { providerMessageId: key, recipients: [to] };
      });
      byEmail.set(email.providerMessageId, deliveries);
      return deliveries;
    },
    holds(providerMessageId) {
      return objects.has(providerMessageId);
    },
    failNextFetch(kind) {
      nextFailure = kind;
    },
    failDeletes(on) {
      deletesFail = on;
    },
    signInbound(event, secret, sentAt = new Date()) {
      const object = objects.get(event.providerMessageId);
      const body = JSON.stringify({
        key: event.providerMessageId,
        to: event.recipients[0] ?? "nobody@example.com",
        size: object?.bytes.byteLength ?? 0,
        receivedAt: object?.received ?? sentAt.toISOString(),
      });
      const timestamp = Math.floor(sentAt.getTime() / 1000);
      return {
        body,
        headers: {
          "content-type": "application/json",
          "x-bat-relay-id": event.providerMessageId,
          "x-bat-relay-timestamp": String(timestamp),
          "x-bat-relay-signature": signRelayNotice(secret, body, timestamp),
        },
      };
    },
    // Cloudflare's sending has no delivery events.
    signDelivery: undefined,
    newWebhookSecret() {
      return crypto.randomBytes(32).toString("base64url");
    },
  };
}
