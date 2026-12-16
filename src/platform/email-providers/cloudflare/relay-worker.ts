import crypto from "node:crypto";

/**
 * The relay Email Worker batmail uploads into the user's Cloudflare
 * account, one per domain. Email Routing hands it each received
 * email. It must never depend on batmail being reachable: a Worker that
 * fails makes the sender's server bounce the mail. So it first writes the
 * raw email to the private R2 drop box, and only then, best effort, sends
 * batmail a signed notice. If batmail doesn't hear it, catch-up finds
 * the email in the drop box.
 *
 * Keys sort newest first (an inverted millisecond timestamp), under a
 * per-domain prefix. Bindings: DROP_BOX, DOMAIN_KEY, NOTIFY_URL and
 * SIGNING_SECRET (empty until the webhook is set up).
 */
export const RELAY_WORKER_SOURCE = String.raw`
const MAX_RAW_BYTES = 25 * 1024 * 1024;
const encoder = new TextEncoder();

async function sign(secret, data) {
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
  return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function notify(env, notice) {
  if (!env.NOTIFY_URL || !env.SIGNING_SECRET) return;
  const body = JSON.stringify(notice);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = await sign(env.SIGNING_SECRET, timestamp + "." + body);
  await fetch(env.NOTIFY_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-bat-relay-id": notice.key,
      "x-bat-relay-timestamp": timestamp,
      "x-bat-relay-signature": "v1=" + signature,
    },
    body,
  });
}

export default {
  async email(message, env, ctx) {
    if (message.rawSize > MAX_RAW_BYTES) {
      message.setReject("Message too large");
      return;
    }
    const bytes = await new Response(message.raw).arrayBuffer();
    const now = Date.now();
    const order = String(9999999999999 - now).padStart(13, "0");
    const key = "domains/" + env.DOMAIN_KEY + "/" + order + "-" + crypto.randomUUID() + ".eml";
    const receivedAt = new Date(now).toISOString();
    await env.DROP_BOX.put(key, bytes, {
      httpMetadata: { contentType: "message/rfc822" },
      customMetadata: { to: message.to, received: receivedAt },
    });
    ctx.waitUntil(
      notify(env, { key, to: message.to, size: bytes.byteLength, receivedAt }).catch(() => {}),
    );
  },
};
`;

/** The per-domain part of the drop box: a hash, so no name appears in keys. */
export function relayDomainKey(domainName: string) {
  return crypto.createHash("sha256").update(domainName.toLowerCase()).digest("hex").slice(0, 24);
}

/** The relay's script name: one per domain, at most 63 characters. */
export function relayScriptName(domainName: string) {
  return `batmail-relay-${relayDomainKey(domainName)}`;
}

/** The drop box bucket, one per Cloudflare account. */
export const DROP_BOX_BUCKET = "batmail-drop-box";
/** Leftovers expire: catch-up has two weeks to bring them in. */
export const DROP_BOX_EXPIRY_DAYS = 14;

const KEY_RE = /^domains\/[0-9a-f]{24}\/\d{13}-[0-9a-f-]{36}\.eml$/;

/** Only keys the relay writes can be fetched or deleted. */
export function isRelayKey(key: string, domainName?: string) {
  if (!KEY_RE.test(key)) return false;
  return domainName ? key.startsWith(`domains/${relayDomainKey(domainName)}/`) : true;
}
