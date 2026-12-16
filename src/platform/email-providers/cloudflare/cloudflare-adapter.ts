import type { RecipientOutcome } from "@/platform/email-providers/recipient-outcomes";
import crypto from "node:crypto";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import { z } from "zod";
import type { DeliveryStatus } from "@/generated/prisma/enums";
import {
  ProviderSendError,
  type FrozenOutboundMessage,
  type InboundNotice,
  type ProviderAdapter,
  type ProviderCapability,
  type ProviderWebhookCodec,
  type RawInboundEmail,
  type ReceivingProvider,
  type SendingProvider,
  type SignedRequest,
  type VerifiedWebhook,
} from "@/platform/email-providers/capabilities";
import {
  MailProviderError,
  type MailDomainProvider,
  type ProviderDnsRecord,
  type ProviderDomainSnapshot,
  type ProviderWebhookSnapshot,
} from "@/platform/email-providers/mail-provider";
import {
  CloudflareApi,
  CloudflareRequestError,
  parseCloudflareCredential,
  r2S3Credentials,
  serializeCloudflareCredential,
  type CloudflareCredential,
} from "@/platform/email-providers/cloudflare/cloudflare-api";
import {
  DROP_BOX_BUCKET,
  DROP_BOX_EXPIRY_DAYS,
  isRelayKey,
  relayDomainKey,
  relayScriptName,
  RELAY_WORKER_SOURCE,
} from "@/platform/email-providers/cloudflare/relay-worker";

/** Cloudflare's inbound and outbound limit (Email Routing and Email Sending). */
export const CLOUDFLARE_MAX_RAW_BYTES = 25 * 1024 * 1024;
/** Email Routing's receiving servers stamp `Authentication-Results: mx.cloudflare.net`. */
export const CLOUDFLARE_TRUSTED_AUTHSERV_IDS = ["mx.cloudflare.net"] as const;
const NOTICE_REPLAY_WINDOW_S = 5 * 60;
const MAX_NOTICE_BYTES = 16 * 1024;
const RELAY_COMPATIBILITY_DATE = "2026-01-01";

// ---------------------------------------------------------------- notices

const noticeSchema = z
  .object({
    key: z.string().max(200),
    to: z.string().min(3).max(320),
    size: z.number().int().nonnegative(),
    receivedAt: z.string().datetime({ offset: true }),
  })
  .strict();

export class CloudflareNoticeError extends Error {
  constructor(public readonly code: "INVALID_SIGNATURE" | "INVALID_PAYLOAD") {
    super(code);
    this.name = "CloudflareNoticeError";
  }
}

function hmac(secret: string, data: string) {
  return crypto.createHmac("sha256", secret).update(data).digest("hex");
}

/** Signs a notice the way the relay does; for tests and the contract suite. */
export function signRelayNotice(secret: string, body: string, timestamp: number) {
  return `v1=${hmac(secret, `${timestamp}.${body}`)}`;
}

/**
 * The relay's signed notices: HMAC-SHA256 over `<timestamp>.<body>` with the
 * domain's relay secret, within a five-minute window. Content-free: the
 * email stays in the drop box.
 */
export const cloudflareWebhookCodec: ProviderWebhookCodec = {
  provider: "cloudflare",
  maxBodyBytes: MAX_NOTICE_BYTES,
  verify(request: SignedRequest, secret: string): VerifiedWebhook {
    const timestamp = Number(request.header("x-bat-relay-timestamp"));
    const signature = request.header("x-bat-relay-signature") ?? "";
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isInteger(timestamp) || Math.abs(now - timestamp) > NOTICE_REPLAY_WINDOW_S) {
      throw new CloudflareNoticeError("INVALID_SIGNATURE");
    }
    const expected = Buffer.from(signRelayNotice(secret, request.body.toString("utf8"), timestamp));
    const given = Buffer.from(signature);
    if (expected.byteLength !== given.byteLength || !crypto.timingSafeEqual(expected, given)) {
      throw new CloudflareNoticeError("INVALID_SIGNATURE");
    }
    let payload: unknown;
    try {
      payload = JSON.parse(request.body.toString("utf8"));
    } catch {
      throw new CloudflareNoticeError("INVALID_PAYLOAD");
    }
    const notice = noticeSchema.safeParse(payload);
    if (!notice.success || !isRelayKey(notice.data.key)) {
      throw new CloudflareNoticeError("INVALID_PAYLOAD");
    }
    return {
      eventId: notice.data.key,
      eventType: "email.received",
      payload: notice.data,
      payloadHash: crypto.createHash("sha256").update(request.body).digest("hex"),
    };
  },
  parseNotification(webhook) {
    const notice = noticeSchema.parse(webhook.payload);
    return {
      providerMessageId: notice.key,
      recipients: [notice.to],
      providerEventId: webhook.eventId,
      payloadHash: webhook.payloadHash,
      occurredAt: new Date(notice.receivedAt),
    };
  },
  // Cloudflare's sending has no delivery events.
  parseDeliveryEvent: () => null,
};

// -------------------------------------------------------------- receiving

function dropBoxClient(credential: CloudflareCredential) {
  return new S3Client({
    region: "auto",
    endpoint: `https://${credential.accountId}.r2.cloudflarestorage.com`,
    credentials: r2S3Credentials(credential),
    forcePathStyle: true,
  });
}

/** Deletes every file under a prefix; a missing bucket has none. */
async function deleteDropBoxFiles(s3: S3Client, prefix: string) {
  let token: string | undefined;
  for (let page = 0; page < 1000; page += 1) {
    let listed;
    try {
      listed = await s3.send(
        new ListObjectsV2Command({ Bucket: DROP_BOX_BUCKET, Prefix: prefix, ContinuationToken: token }),
      );
    } catch (error) {
      if ((error as { name?: string })?.name === "NoSuchBucket") return;
      throw dropBoxFailure(error);
    }
    for (const item of listed.Contents ?? []) {
      if (!item.Key) continue;
      try {
        await s3.send(new DeleteObjectCommand({ Bucket: DROP_BOX_BUCKET, Key: item.Key }));
      } catch (error) {
        const mapped = dropBoxFailure(error);
        if (mapped.code !== "CLOUDFLARE_DROP_BOX_MISSING") throw mapped;
      }
    }
    if (!listed.IsTruncated || !listed.NextContinuationToken) return;
    token = listed.NextContinuationToken;
  }
  throw new MailProviderError("CLOUDFLARE_DROP_BOX_TOO_LARGE", true, "TEMPORARY");
}

function dropBoxFailure(error: unknown): MailProviderError {
  const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
  if (status === 401 || status === 403) {
    return new MailProviderError("CLOUDFLARE_DROP_BOX_DENIED", false, "INSUFFICIENT_PERMISSION");
  }
  if (status === 404) return new MailProviderError("CLOUDFLARE_DROP_BOX_MISSING", true, "TEMPORARY");
  return new MailProviderError("CLOUDFLARE_DROP_BOX_UNAVAILABLE", true, "TEMPORARY");
}

/**
 * Receiving through the R2 drop box: the relay wrote each
 * email there; this reads, lists and, after the commit, deletes them.
 */
export class CloudflareReceiving implements ReceivingProvider {
  readonly provider = "cloudflare" as const;
  readonly maxRawBytes = CLOUDFLARE_MAX_RAW_BYTES;
  readonly trustedAuthServIds = CLOUDFLARE_TRUSTED_AUTHSERV_IDS;
  readonly pollsForMail = true;
  readonly noticePerRecipient = true;

  constructor(
    private readonly s3: S3Client,
    private readonly pageSize = 100,
  ) {}

  async fetchRaw(notice: InboundNotice): Promise<RawInboundEmail> {
    if (!isRelayKey(notice.providerMessageId)) {
      throw new MailProviderError("CLOUDFLARE_DROP_BOX_KEY_INVALID", false, "INVALID_INPUT");
    }
    let object;
    try {
      object = await this.s3.send(
        new GetObjectCommand({ Bucket: DROP_BOX_BUCKET, Key: notice.providerMessageId }),
      );
    } catch (error) {
      throw dropBoxFailure(error);
    }
    if ((object.ContentLength ?? 0) > this.maxRawBytes) {
      throw new MailProviderError("RAW_SOURCE_TOO_LARGE", false, "INVALID_INPUT");
    }
    const bytes = await object.Body?.transformToByteArray();
    if (!bytes) throw new MailProviderError("CLOUDFLARE_DROP_BOX_EMPTY", true, "TEMPORARY");
    const to = object.Metadata?.to;
    const received = new Date(object.Metadata?.received ?? "");
    return {
      providerMessageId: notice.providerMessageId,
      bytes,
      receivedAt: Number.isNaN(received.getTime()) ? new Date() : received,
      // Email Routing hands the relay one envelope recipient per email.
      envelopeRecipients: to ? [to] : notice.recipients,
      verdict: null,
    };
  }

  async acknowledge(notice: InboundNotice): Promise<void> {
    if (!isRelayKey(notice.providerMessageId)) return;
    try {
      await this.s3.send(
        new DeleteObjectCommand({ Bucket: DROP_BOX_BUCKET, Key: notice.providerMessageId }),
      );
    } catch (error) {
      throw dropBoxFailure(error);
    }
  }

  async listRecent(cursor?: string, scope?: { domainName: string }) {
    const prefix = scope ? `domains/${relayDomainKey(scope.domainName)}/` : "domains/";
    let page;
    try {
      page = await this.s3.send(
        new ListObjectsV2Command({
          Bucket: DROP_BOX_BUCKET,
          Prefix: prefix,
          MaxKeys: this.pageSize,
          ContinuationToken: cursor,
        }),
      );
    } catch (error) {
      throw dropBoxFailure(error);
    }
    const keys = (page.Contents ?? [])
      .map((item) => item.Key ?? "")
      .filter((key) => isRelayKey(key));
    const notices: InboundNotice[] = [];
    for (const key of keys) {
      // The listing has no metadata; the recipient is on the object.
      let head;
      try {
        head = await this.s3.send(new HeadObjectCommand({ Bucket: DROP_BOX_BUCKET, Key: key }));
      } catch (error) {
        const mapped = dropBoxFailure(error);
        if (mapped.code === "CLOUDFLARE_DROP_BOX_MISSING") continue; // taken meanwhile
        throw mapped;
      }
      const received = new Date(head.Metadata?.received ?? "");
      notices.push({
        providerMessageId: key,
        recipients: head.Metadata?.to ? [head.Metadata.to] : [],
        occurredAt: Number.isNaN(received.getTime()) ? undefined : received,
      });
    }
    return {
      notices,
      next: page.IsTruncated ? page.NextContinuationToken : undefined,
    };
  }
}

// ---------------------------------------------------------------- sending

const sendResultSchema = z.object({
  message_id: z.string().min(1),
  delivered: z.array(z.string()).optional().default([]),
  queued: z.array(z.string()).optional().default([]),
  permanent_bounces: z.array(z.string()).optional().default([]),
  suppressed_recipients: z.array(z.string()).optional().default([]),
});

function bareAddress(value: string) {
  const match = value.match(/<([^<>]+)>/);
  return (match?.[1] ?? value).trim().toLowerCase();
}

/**
 * Cloudflare's Email Sending, strictly: it has no idempotency
 * key and no look-up, so a send that may have reached Cloudflare is never
 * retried. Only a definite refusal (validation, permission, rate limit) is.
 */
export class CloudflareSending implements SendingProvider {
  readonly provider = "cloudflare" as const;
  // No idempotency: any retry after a send started needs review.
  readonly idempotencyWindowMs = 0;

  constructor(private readonly api: CloudflareApi) {}

  async send(message: FrozenOutboundMessage) {
    const recipients = [...message.to, ...message.cc, ...message.bcc];
    if (recipients.length > 50) {
      throw new ProviderSendError("PERMANENT", "CLOUDFLARE_TOO_MANY_RECIPIENTS", true);
    }
    let response: Response;
    try {
      response = await this.api.raw(`/accounts/${this.api.accountId}/email/sending/send`, {
        method: "POST",
        body: JSON.stringify({
          from: message.from,
          to: message.to,
          ...(message.cc.length ? { cc: message.cc } : {}),
          ...(message.bcc.length ? { bcc: message.bcc } : {}),
          ...(message.replyTo.length ? { reply_to: message.replyTo[0] } : {}),
          subject: message.subject,
          ...(message.text ? { text: message.text } : {}),
          ...(message.html ? { html: message.html } : {}),
          ...(Object.keys(message.headers).length ? { headers: message.headers } : {}),
          ...(message.attachments.length
            ? {
                attachments: message.attachments.map((attachment) => ({
                  content: Buffer.from(attachment.bytes).toString("base64"),
                  filename: attachment.filename,
                  type: attachment.contentType ?? "application/octet-stream",
                  disposition: "attachment",
                })),
              }
            : {}),
        }),
      });
    } catch {
      // No answer: it may have been sent.
      throw new ProviderSendError("AMBIGUOUS", "PROVIDER_OUTCOME_AMBIGUOUS");
    }
    const body = (await response.json().catch(() => null)) as {
      success?: boolean;
      result?: unknown;
      errors?: Array<{ code?: number }>;
    } | null;
    if (response.status === 429) {
      throw new ProviderSendError("RATE_LIMITED", "CLOUDFLARE_THROTTLED", true);
    }
    if ([400, 401, 403, 404].includes(response.status)) {
      const code = body?.errors?.[0]?.code;
      throw new ProviderSendError("PERMANENT", `CLOUDFLARE_SEND_REFUSED${code ? `_${code}` : ""}`, true);
    }
    const result = sendResultSchema.safeParse(body?.result);
    if (!response.ok || !body?.success || !result.success) {
      throw new ProviderSendError("AMBIGUOUS", "PROVIDER_OUTCOME_AMBIGUOUS");
    }
    const all = new Set(recipients.map(bareAddress));
    const of = (list: string[]) => list.filter((address) => all.has(bareAddress(address))).length;
    const bounced = of(result.data.permanent_bounces) + of(result.data.suppressed_recipients);
    const status: DeliveryStatus | undefined =
      bounced === all.size && all.size > 0
        ? "BOUNCED"
        : of(result.data.delivered) === all.size && all.size > 0
          ? "DELIVERED"
          : undefined;
    // Who Cloudflare already knows bounced or blocks: suppressed here too.
    const recipientOutcomes: RecipientOutcome[] = [
      ...result.data.permanent_bounces.map((address) => ({ address, detail: "PermanentBounce" })),
      ...result.data.suppressed_recipients.map((address) => ({ address, detail: "Suppressed" })),
    ].flatMap(({ address, detail }) => {
      const bare = bareAddress(address);
      return bare && all.has(bare)
        ? [{ address: bare, kind: "HARD_BOUNCE" as const, exact: true, detail }]
        : [];
    });
    return {
      providerMessageId: result.data.message_id,
      ...(status ? { status } : {}),
      ...(recipientOutcomes.length ? { recipientOutcomes } : {}),
    };
  }

  // Cloudflare has no look-up of a sent message.
  async lookUp(): Promise<null> {
    return null;
  }
}

// ----------------------------------------------------------- domain setup

type Zone = { id: string; name: string; status: string };
type DnsRecord = { type: string; name: string; content: string; priority?: number | null };

function normalize(value: string) {
  return value.trim().replace(/\.$/, "").replace(/^"|"$/g, "").toLowerCase();
}

function fullName(name: string, zone: string) {
  const record = normalize(name);
  if (!record || record === "@") return zone;
  return record === zone || record.endsWith(`.${zone}`) ? record : `${record}.${zone}`;
}

function setupId(zoneId: string, domainName: string) {
  return `${zoneId}:${domainName}`;
}

function parseSetupId(providerDomainId: string) {
  const [zoneId, domainName] = providerDomainId.split(":");
  if (!/^[0-9a-f]{32}$/i.test(zoneId ?? "") || !domainName) {
    throw new MailProviderError("CLOUDFLARE_SETUP_ID_INVALID", false, "INVALID_INPUT");
  }
  return { zoneId, domainName };
}

/**
 * Sets a domain up on its Cloudflare zone: Email Routing with a catch-all to
 * the domain's relay Worker and the account's drop box (receiving), and an
 * Email Sending domain (sending). The zone must be on this account. Nothing
 * unrelated is changed: an existing catch-all that isn't ours stops setup.
 */
export class CloudflareDomainSetup implements MailDomainProvider {
  readonly name = "cloudflare" as const;

  constructor(
    private readonly api: CloudflareApi,
    /** The R2 drop box, for deleting a cleaned-up domain's files. */
    private readonly dropBox: (() => S3Client) | null = null,
  ) {}

  async validateCredential() {
    await this.api.request(`/accounts/${this.api.accountId}/tokens/verify`);
  }

  private async zoneFor(domainName: string): Promise<Zone | null> {
    // The longest zone the domain sits in, on this account.
    const labels = domainName.toLowerCase().split(".");
    for (let start = 0; start < labels.length - 1; start += 1) {
      const candidate = labels.slice(start).join(".");
      const query = new URLSearchParams({ name: candidate, "account.id": this.api.accountId });
      const { result } = await this.api.request<Zone[]>(`/zones?${query}`);
      const zone = result.find((item) => item.name.toLowerCase() === candidate);
      if (zone) return zone;
    }
    return null;
  }

  private async zoneRecords(zoneId: string) {
    const records: DnsRecord[] = [];
    for (let page = 1; page <= 10; page += 1) {
      const { result, info } = await this.api.request<DnsRecord[]>(
        `/zones/${zoneId}/dns_records?per_page=500&page=${page}`,
      );
      records.push(...result);
      if (!info?.total_pages || page >= info.total_pages) break;
    }
    return records;
  }

  private async catchAll(zoneId: string) {
    return this.api.find<{
      enabled?: boolean;
      actions?: Array<{ type: string; value?: string[] }>;
    }>(`/zones/${zoneId}/email/routing/rules/catch_all`);
  }

  private async sendingDomain(zoneId: string, domainName: string) {
    const list = await this.api
      .request<Array<{ tag: string; name: string; enabled?: boolean }>>(
        `/zones/${zoneId}/email/sending/subdomains`,
      )
      .then(({ result }) => result)
      .catch((error: unknown) => {
        if (error instanceof CloudflareRequestError && !error.retryable) return null;
        throw error;
      });
    return { available: list !== null, domain: list?.find((item) => normalize(item.name) === domainName) ?? null };
  }

  private async snapshot(zone: Zone, domainName: string): Promise<ProviderDomainSnapshot> {
    const script = relayScriptName(domainName);
    const [routing, catchAll, sending, existing] = await Promise.all([
      this.api.find<{ enabled?: boolean; status?: string }>(`/zones/${zone.id}/email/routing`),
      this.catchAll(zone.id),
      this.sendingDomain(zone.id, domainName),
      this.zoneRecords(zone.id),
    ]);
    const ours = Boolean(
      catchAll?.enabled &&
        catchAll.actions?.some((action) => action.type === "worker" && action.value?.includes(script)),
    );
    const receivingEnabled = Boolean(routing?.enabled) && ours;
    const sendingEnabled = Boolean(sending.domain?.enabled ?? sending.domain);
    const wanted: Array<Omit<ProviderDnsRecord, "status">> = [];
    // Email Routing's state is the zone apex's; a subdomain has its own
    // records and problems, read with ?subdomain= (seen on a real zone).
    const subdomain = domainName !== normalize(zone.name);
    let routingReady = routing?.status === "ready";
    if (receivingEnabled) {
      // A failed read fails the check: never "no records needed".
      const { result } = await this.api.request<
        Array<DnsRecord & { ttl?: number }> | { errors?: unknown[] | null; records?: DnsRecord[] }
      >(`/zones/${zone.id}/email/routing/dns${subdomain ? `?subdomain=${encodeURIComponent(domainName)}` : ""}`);
      const dns = Array.isArray(result) ? result : (result.records ?? []);
      if (subdomain) routingReady = !Array.isArray(result) && !(result.errors ?? []).length;
      wanted.push(
        ...dns.map((record) => ({
          record: record.type === "MX" ? "Receiving" : "SPF",
          name: record.name,
          type: record.type,
          value: record.content,
          ttl: null,
          priority: record.priority ?? null,
        })),
      );
    }
    if (sending.domain) {
      const { result: dns } = await this.api.request<DnsRecord[]>(
        `/zones/${zone.id}/email/sending/subdomains/${sending.domain.tag}/dns`,
      );
      wanted.push(
        ...dns.map((record) => ({
          record: record.name.includes("_domainkey")
            ? "DKIM"
            : record.name.startsWith("_dmarc")
              ? "DMARC"
              : record.type === "MX"
                ? "Bounce MX"
                : "SPF",
          name: record.name,
          type: record.type,
          value: record.content,
          ttl: null,
          priority: record.priority ?? null,
        })),
      );
    }
    const found = (record: Omit<ProviderDnsRecord, "status">) =>
      existing.some(
        (candidate) =>
          candidate.type === record.type &&
          fullName(candidate.name, zone.name) === fullName(record.name, zone.name) &&
          normalize(candidate.content) === normalize(record.value),
      );
    const records: ProviderDnsRecord[] = wanted.map((record) => ({
      ...record,
      status: found(record) ? "VERIFIED" : "PENDING",
    }));
    const ready =
      (!receivingEnabled || routingReady) &&
      (receivingEnabled || sendingEnabled) &&
      records.length > 0 &&
      records.every((record) => record.status === "VERIFIED");
    return {
      provider: "cloudflare",
      id: setupId(zone.id, domainName),
      name: domainName,
      region: null,
      verificationStatus:
        !receivingEnabled && !sendingEnabled ? "NOT_STARTED" : ready ? "VERIFIED" : "PENDING",
      sendingEnabled,
      receivingEnabled,
      records,
      state: {
        zoneId: zone.id,
        zoneName: zone.name,
        relayScript: script,
        dropBox: DROP_BOX_BUCKET,
        routingStatus: subdomain && receivingEnabled
          ? routingReady ? "ready" : "misconfigured"
          : routing?.status ?? "unconfigured",
        // What this zone can serve, for the domain screen.
        canReceive: true,
        canSend: sending.available,
        sendingNote: sending.available ? null : "SENDING_NEEDS_WORKERS_PAID",
      },
    };
  }

  async findDomainByName(name: string) {
    const domainName = name.trim().toLowerCase();
    const zone = await this.zoneFor(domainName);
    return zone ? this.snapshot(zone, domainName) : null;
  }

  async createDomain(
    name: string,
    input: { sendingEnabled: boolean; receivingEnabled: boolean },
  ) {
    const domainName = name.trim().toLowerCase();
    const zone = await this.zoneFor(domainName);
    if (!zone) {
      throw new MailProviderError("CLOUDFLARE_ZONE_NOT_FOUND", false, "INVALID_INPUT");
    }
    return this.configureDomainCapabilities(setupId(zone.id, domainName), input);
  }

  async getDomain(providerDomainId: string) {
    const { zoneId, domainName } = parseSetupId(providerDomainId);
    const zone = await this.api.request<Zone>(`/zones/${zoneId}`).then(({ result }) => result);
    return this.snapshot(zone, domainName);
  }

  async verifyDomain(providerDomainId: string) {
    return this.getDomain(providerDomainId);
  }

  private async ensureDropBox() {
    const existing = await this.api.find(`/accounts/${this.api.accountId}/r2/buckets/${DROP_BOX_BUCKET}`);
    if (!existing) {
      await this.api.request(`/accounts/${this.api.accountId}/r2/buckets`, {
        method: "POST",
        body: JSON.stringify({ name: DROP_BOX_BUCKET }),
      });
    }
    await this.api.request(`/accounts/${this.api.accountId}/r2/buckets/${DROP_BOX_BUCKET}/lifecycle`, {
      method: "PUT",
      body: JSON.stringify({
        rules: [
          {
            id: "batmail-expire-leftovers",
            enabled: true,
            conditions: { prefix: "domains/" },
            deleteObjectsTransition: {
              condition: { type: "Age", maxAge: DROP_BOX_EXPIRY_DAYS * 24 * 60 * 60 },
            },
          },
        ],
      }),
    });
  }

  private async deployRelay(domainName: string, notify: { url: string; secret: string } | null) {
    const metadata = {
      main_module: "relay.mjs",
      compatibility_date: RELAY_COMPATIBILITY_DATE,
      bindings: [
        { type: "r2_bucket", name: "DROP_BOX", bucket_name: DROP_BOX_BUCKET },
        { type: "plain_text", name: "DOMAIN_KEY", text: relayDomainKey(domainName) },
        { type: "plain_text", name: "NOTIFY_URL", text: notify?.url ?? "" },
        { type: "secret_text", name: "SIGNING_SECRET", text: notify?.secret ?? "" },
      ],
    };
    const form = new FormData();
    form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
    form.append(
      "relay.mjs",
      new Blob([RELAY_WORKER_SOURCE], { type: "application/javascript+module" }),
      "relay.mjs",
    );
    await this.api.request(
      `/accounts/${this.api.accountId}/workers/scripts/${relayScriptName(domainName)}`,
      { method: "PUT", body: form },
    );
  }

  async configureDomainCapabilities(
    providerDomainId: string,
    input: { sendingEnabled: boolean; receivingEnabled: boolean },
  ) {
    const { zoneId, domainName } = parseSetupId(providerDomainId);
    const script = relayScriptName(domainName);
    const catchAll = await this.catchAll(zoneId);
    const ours = catchAll?.actions?.some(
      (action) => action.type === "worker" && action.value?.includes(script),
    );
    if (input.receivingEnabled) {
      // Never take over a catch-all someone else set up.
      if (catchAll?.enabled && !ours && catchAll.actions?.some((action) => action.type !== "drop")) {
        throw new MailProviderError("CLOUDFLARE_CATCH_ALL_IN_USE", false, "INVALID_INPUT");
      }
      await this.ensureDropBox();
      // Deployed without a notice target first; the webhook step adds it.
      const relay = await this.api.find(`/accounts/${this.api.accountId}/workers/scripts/${script}/settings`);
      if (!relay) await this.deployRelay(domainName, null);
      const routing = await this.api.find<{ enabled?: boolean }>(`/zones/${zoneId}/email/routing`);
      if (!routing?.enabled) {
        // Adds and locks Email Routing's MX and SPF records.
        await this.api.request(`/zones/${zoneId}/email/routing/dns`, {
          method: "POST",
          body: JSON.stringify({ name: domainName }),
        });
      }
      await this.api.request(`/zones/${zoneId}/email/routing/rules/catch_all`, {
        method: "PUT",
        body: JSON.stringify({
          name: "batmail",
          enabled: true,
          matchers: [{ type: "all" }],
          actions: [{ type: "worker", value: [script] }],
        }),
      });
    } else if (ours && catchAll?.enabled) {
      // Stop receiving here; mail now goes elsewhere.
      await this.api.request(`/zones/${zoneId}/email/routing/rules/catch_all`, {
        method: "PUT",
        body: JSON.stringify({
          name: "batmail",
          enabled: false,
          matchers: [{ type: "all" }],
          actions: [{ type: "worker", value: [script] }],
        }),
      });
    }
    if (input.sendingEnabled) {
      const sending = await this.sendingDomain(zoneId, domainName);
      if (!sending.available) {
        throw new MailProviderError("CLOUDFLARE_SENDING_UNAVAILABLE", false, "INSUFFICIENT_PERMISSION");
      }
      if (!sending.domain) {
        await this.api.request(`/zones/${zoneId}/email/sending/subdomains`, {
          method: "POST",
          body: JSON.stringify({ name: domainName }),
        });
      }
    }
    return this.getDomain(providerDomainId);
  }

  async removeDomain(providerDomainId: string) {
    // Undo only what is ours: stop the catch-all to our relay. A failure is
    // reported: removing a domain tries again.
    await this.configureDomainCapabilities(providerDomainId, {
      receivingEnabled: false,
      sendingEnabled: false,
    });
  }

  /**
   * Removing a domain: the zone's catch-all goes back to Cloudflare's
   * default (off, dropping mail) if it still points at our relay, then the
   * domain's relay Worker is deleted, then its files still in the drop box.
   * The zone, its Email Routing setting and the account's drop box bucket
   * aren't the domain's alone: they stay. Its DNS records are in the
   * owner's checklist.
   */
  async removeOwnResources(providerDomainId: string) {
    const { zoneId, domainName } = parseSetupId(providerDomainId);
    const script = relayScriptName(domainName);
    const catchAll = await this.catchAll(zoneId);
    if (catchAll?.actions?.some((action) => action.type === "worker" && action.value?.includes(script))) {
      await this.api.request(`/zones/${zoneId}/email/routing/rules/catch_all`, {
        method: "PUT",
        body: JSON.stringify({ enabled: false, matchers: [{ type: "all" }], actions: [{ type: "drop" }] }),
      });
    }
    try {
      await this.api.request(`/accounts/${this.api.accountId}/workers/scripts/${script}`, { method: "DELETE" });
    } catch (error) {
      if (!(error instanceof CloudflareRequestError && error.httpStatus === 404)) throw error;
    }
    if (this.dropBox) await deleteDropBoxFiles(this.dropBox(), `domains/${relayDomainKey(domainName)}/`);
  }

  /**
   * The domain's Email Sending domain, when the owner leaves it ticked.
   * Gone is confirmed by listing again, so a call that
   * doesn't take, or a check that can't be read, leaves the removal
   * unfinished rather than reported done.
   * Not yet checked against a real account.
   */
  async deleteProviderDomain(providerDomainId: string) {
    const { zoneId, domainName } = parseSetupId(providerDomainId);
    const found = await this.sendingDomain(zoneId, domainName);
    if (!found.available) {
      throw new MailProviderError("CLOUDFLARE_SENDING_UNAVAILABLE", false, "INSUFFICIENT_PERMISSION");
    }
    if (!found.domain) return;
    try {
      await this.api.request(`/zones/${zoneId}/email/sending/subdomains/${found.domain.tag}`, { method: "DELETE" });
    } catch (error) {
      if (!(error instanceof CloudflareRequestError && error.httpStatus === 404)) throw error;
    }
    // Done only on a read that worked: gone, or
    // still listed with sending off, as Cloudflare leaves it while Email
    // Routing stays on for the zone.
    const after = await this.sendingDomain(zoneId, domainName);
    if (!after.available) {
      throw new MailProviderError("CLOUDFLARE_SENDING_UNAVAILABLE", false, "INSUFFICIENT_PERMISSION");
    }
    if (after.domain && after.domain.enabled !== false) {
      throw new MailProviderError("CLOUDFLARE_SENDING_DOMAIN_STILL_PRESENT", true, "TEMPORARY");
    }
  }

  async getWebhook(providerWebhookId: string): Promise<ProviderWebhookSnapshot> {
    const relay = await this.api.find(`/accounts/${this.api.accountId}/workers/scripts/${providerWebhookId}/settings`);
    return {
      provider: "cloudflare",
      id: providerWebhookId,
      endpoint: "",
      status: relay ? "ENABLED" : "MISSING",
      events: ["email.received"],
    };
  }

  async findWebhookByEndpoint(): Promise<ProviderWebhookSnapshot | null> {
    // The relay is found by name; deploying it again is harmless.
    return null;
  }

  async configureWebhook(input: {
    providerWebhookId?: string | null;
    providerDomainId: string;
    endpoint: string;
  }): Promise<ProviderWebhookSnapshot> {
    const { domainName } = parseSetupId(input.providerDomainId);
    // A fresh secret each time: the stored one is replaced with it.
    const secret = crypto.randomBytes(32).toString("base64url");
    await this.deployRelay(domainName, { url: input.endpoint, secret });
    return {
      provider: "cloudflare",
      id: relayScriptName(domainName),
      endpoint: input.endpoint,
      status: "ENABLED",
      events: ["email.received"],
      signingSecret: secret,
    };
  }

  /**
   * The relay also receives the mail; undoing a failed webhook step must
   * never take it away. A relay left with a secret batmail didn't
   * keep only sends notices that fail; its mail still waits in the drop box
   * for the next look. So there is nothing to undo.
   */
  async removeWebhook(): Promise<void> {}
}

// ----------------------------------------------------------- credentials

/** How many of the account's zones the key check looks at. */
const CHECKED_ZONES = 50;

/**
 * Checks a Cloudflare key: the token is live, then what it can reach. It
 * must list the account's zones (domain setup); receiving needs Workers
 * scripts, R2 and Email Routing; sending needs Email Sending.
 */
async function checkCloudflareCredential(api: CloudflareApi): Promise<{
  capabilities: ProviderCapability[];
  tokenId: string;
}> {
  const verified = await api
    .request<{ id: string; status: string }>(`/accounts/${api.accountId}/tokens/verify`)
    .catch(async (error: unknown) => {
      // A user-owned token verifies on the user path.
      if (error instanceof CloudflareRequestError && !error.retryable) {
        return api.request<{ id: string; status: string }>("/user/tokens/verify");
      }
      throw error;
    });
  if (verified.result.status !== "active") {
    throw new MailProviderError("CLOUDFLARE_TOKEN_INACTIVE", false, "INVALID_CREDENTIAL");
  }
  const allowed = async (path: string) =>
    api.request(path).then(
      () => true,
      (error: unknown) => {
        if (error instanceof CloudflareRequestError && !error.retryable) return false;
        throw error;
      },
    );
  const zones = await api
    .request<Zone[]>(`/zones?account.id=${api.accountId}&per_page=${CHECKED_ZONES}`)
    .then(({ result }) => result)
    .catch((error: unknown) => {
      if (error instanceof CloudflareRequestError && !error.retryable) return null;
      throw error;
    });
  if (!zones) {
    throw new MailProviderError("CLOUDFLARE_ZONES_DENIED", false, "INSUFFICIENT_PERMISSION");
  }
  const capabilities: ProviderCapability[] = ["domain_setup"];
  // Zone permissions are per zone, and the listing shows zones the token
  // can't use: a token limited to some zones may be refused on the
  // first one. Email Routing and Sending count if any listed zone allows them.
  const anyZone = async (path: (zoneId: string) => string) => {
    for (let index = 0; index < zones.length; index += 5) {
      const results = await Promise.all(zones.slice(index, index + 5).map((zone) => allowed(path(zone.id))));
      if (results.some(Boolean)) return true;
    }
    return false;
  };
  const [scripts, buckets, routing, sending] = await Promise.all([
    allowed(`/accounts/${api.accountId}/workers/scripts`),
    allowed(`/accounts/${api.accountId}/r2/buckets?per_page=1`),
    anyZone((zoneId) => `/zones/${zoneId}/email/routing`),
    anyZone((zoneId) => `/zones/${zoneId}/email/sending/subdomains`),
  ]);
  if (scripts && buckets && routing) capabilities.unshift("receiving");
  if (sending) capabilities.splice(capabilities.indexOf("domain_setup"), 0, "sending");
  return { capabilities, tokenId: verified.result.id };
}

export function createCloudflareAdapter(secret: string): ProviderAdapter {
  let credential = parseCloudflareCredential(secret);
  let api = new CloudflareApi(credential);
  return {
    provider: "cloudflare",
    async checkCredential() {
      const { capabilities, tokenId } = await checkCloudflareCredential(api);
      credential = { ...credential, tokenId };
      api = new CloudflareApi(credential);
      return capabilities;
    },
    async storedSecret() {
      return serializeCloudflareCredential(credential);
    },
    get receiving() {
      return credential.tokenId ? new CloudflareReceiving(dropBoxClient(credential)) : undefined;
    },
    get sending() {
      return new CloudflareSending(api);
    },
    get domainSetup() {
      const current = credential;
      return new CloudflareDomainSetup(api, current.tokenId ? () => dropBoxClient(current) : null);
    },
  };
}
