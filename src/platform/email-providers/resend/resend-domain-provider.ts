import {
  Resend,
  type DomainRecords,
  type DomainStatus,
  type WebhookEvent,
} from "resend";
import {
  MailProviderError,
  type MailDomainProvider,
  type ProviderDnsRecord,
  type ProviderDnsRecordStatus,
  type ProviderDomainSnapshot,
  type ProviderDomainVerificationStatus,
  type ProviderWebhookSnapshot,
} from "@/platform/email-providers/mail-provider";

export const STEP_ONE_WEBHOOK_EVENTS = [
  "email.received",
  "email.sent",
  "email.delivered",
  "email.delivery_delayed",
  "email.complained",
  "email.bounced",
  "email.failed",
  "email.suppressed",
] as const;

const MAIL_PROVIDER = "resend" as const;

const supportedWebhookEvents = new Set<WebhookEvent>([
  "email.received",
  "email.sent",
  "email.delivered",
  "email.delivery_delayed",
  "email.complained",
  "email.bounced",
  "email.failed",
  "email.suppressed",
]);

function verificationStatus(
  status: DomainStatus,
): ProviderDomainVerificationStatus {
  const mapped: Record<DomainStatus, ProviderDomainVerificationStatus> = {
    pending: "PENDING",
    verified: "VERIFIED",
    failed: "FAILED",
    not_started: "NOT_STARTED",
    partially_verified: "PARTIALLY_VERIFIED",
    partially_failed: "PARTIALLY_FAILED",
  };
  return mapped[status] ?? "UNKNOWN";
}

function dnsRecordStatus(status: string): ProviderDnsRecordStatus {
  const mapped: Record<string, ProviderDnsRecordStatus> = {
    pending: "PENDING",
    verified: "VERIFIED",
    failed: "FAILED",
    temporary_failure: "TEMPORARY_FAILURE",
    not_started: "NOT_STARTED",
  };
  return mapped[status] ?? "UNKNOWN";
}

function mapRecord(record: DomainRecords): ProviderDnsRecord {
  return {
    record: record.record,
    // Resend represents an apex receiving MX record with an empty name.
    // Persist the conventional DNS apex marker so the normalized snapshot
    // remains non-empty and satisfies the domain-record invariant.
    name: record.name || "@",
    type: record.type,
    value: record.value,
    ttl: record.ttl ?? null,
    priority: "priority" in record ? (record.priority ?? null) : null,
    status: dnsRecordStatus(record.status),
  };
}

function mapDomain(domain: {
  id: string;
  name: string;
  region: string;
  status: DomainStatus;
  capabilities: {
    sending: "enabled" | "disabled";
    receiving: "enabled" | "disabled";
  };
  records: DomainRecords[];
}): ProviderDomainSnapshot {
  return {
    provider: MAIL_PROVIDER,
    id: domain.id,
    name: domain.name.toLowerCase(),
    region: domain.region,
    verificationStatus: verificationStatus(domain.status),
    sendingEnabled: domain.capabilities.sending === "enabled",
    receivingEnabled: domain.capabilities.receiving === "enabled",
    records: domain.records.map(mapRecord),
  };
}

/**
 * Resend sends one `validation_error` for very different refusals, and only
 * its message tells them apart. The message is matched, never kept.
 */
const VALIDATION_REFUSALS = [
  { message: /api key is invalid/i, code: "RESEND_INVALID_API_KEY", reason: "INVALID_CREDENTIAL" },
  { message: /domain limit/i, code: "RESEND_DOMAIN_LIMIT_REACHED", reason: "INVALID_INPUT" },
  { message: /domain has been registered already/i, code: "RESEND_DOMAIN_REGISTERED_ELSEWHERE", reason: "INVALID_INPUT" },
] as const;

export function providerFailure(
  error: {
    name?: string;
    message?: string;
    statusCode?: number | null;
  } | null,
): MailProviderError {
  const status = error?.statusCode ?? null;
  if (error?.name === "validation_error") {
    const refusal = VALIDATION_REFUSALS.find(({ message }) => message.test(error.message ?? ""));
    if (refusal) return new MailProviderError(refusal.code, false, refusal.reason);
  }
  // Only a plain error name becomes part of the code; anything else the
  // provider says (which could quote the request) is dropped.
  const code = error?.name && /^[a-z][a-z0-9_]{0,63}$/i.test(error.name)
    ? `RESEND_${error.name.toUpperCase()}`
    : "RESEND_REQUEST_FAILED";
  const reason = (() => {
    if (
      code === "RESEND_INVALID_API_KEY" ||
      code === "RESEND_MISSING_API_KEY"
    ) {
      return "INVALID_CREDENTIAL" as const;
    }
    if (
      code === "RESEND_RESTRICTED_API_KEY" ||
      code === "RESEND_INVALID_ACCESS"
    ) {
      return "INSUFFICIENT_PERMISSION" as const;
    }
    if (
      code === "RESEND_VALIDATION_ERROR" ||
      code === "RESEND_INVALID_PARAMETER" ||
      code === "RESEND_INVALID_REGION" ||
      code === "RESEND_MISSING_REQUIRED_FIELD"
    ) {
      return "INVALID_INPUT" as const;
    }
    // The SDK reports a request that never got an answer (DNS, socket,
    // fetch failure) as `application_error` with no status: try again.
    if (
      status === 429 ||
      (status !== null && status >= 500) ||
      (status === null && code === "RESEND_APPLICATION_ERROR")
    ) {
      return "TEMPORARY" as const;
    }
    return "UNKNOWN" as const;
  })();
  return new MailProviderError(code, reason === "TEMPORARY", reason);
}

function isNotFound(error: { name?: string; statusCode?: number | null }) {
  return error.statusCode === 404 || error.name === "not_found";
}

function checkedEvents(events: readonly string[]): WebhookEvent[] {
  const result: WebhookEvent[] = [];
  for (const event of events) {
    if (!supportedWebhookEvents.has(event as WebhookEvent)) {
      throw new MailProviderError("RESEND_WEBHOOK_EVENT_UNSUPPORTED", false);
    }
    result.push(event as WebhookEvent);
  }
  return result;
}

export class ResendDomainProvider implements MailDomainProvider {
  readonly name = MAIL_PROVIDER;

  readonly removeDeletesDomain = true;

  constructor(private readonly resend: Resend) {}

  static fromApiKey(apiKey: string) {
    return new ResendDomainProvider(new Resend(apiKey));
  }

  async validateCredential(): Promise<void> {
    const { error } = await this.resend.domains.list();
    if (error) throw providerFailure(error);
  }

  async findDomainByName(name: string): Promise<ProviderDomainSnapshot | null> {
    const normalizedName = name.trim().toLowerCase();
    let after: string | undefined;
    const matches: string[] = [];
    for (let page = 0; page < 20; page += 1) {
      const { data, error } = await this.resend.domains.list({
        limit: 100,
        ...(after ? { after } : {}),
      });
      if (error || !data) throw providerFailure(error);
      matches.push(
        ...data.data
          .filter((domain) => domain.name.toLowerCase() === normalizedName)
          .map((domain) => domain.id),
      );
      if (!data.has_more) break;
      const last = data.data.at(-1);
      if (!last || page === 19) {
        throw new MailProviderError("RESEND_DOMAIN_LIST_AMBIGUOUS", false);
      }
      after = last.id;
    }
    if (matches.length > 1) {
      throw new MailProviderError("RESEND_DOMAIN_MATCH_AMBIGUOUS", false);
    }
    return matches[0] ? this.getDomain(matches[0]) : null;
  }

  async createDomain(
    name: string,
    input: {
      idempotencyKey?: string;
      sendingEnabled: boolean;
      receivingEnabled: boolean;
    },
  ): Promise<ProviderDomainSnapshot> {
    const payload = {
      name,
      capabilities: {
        sending: input.sendingEnabled ? ("enabled" as const) : ("disabled" as const),
        receiving: input.receivingEnabled ? ("enabled" as const) : ("disabled" as const),
      },
    };
    const { data, error } = input.idempotencyKey
      ? await this.resend.domains.create(payload, {
          headers: { "Idempotency-Key": input.idempotencyKey },
        })
      : await this.resend.domains.create(payload);
    if (error || !data) throw providerFailure(error);
    return mapDomain(data);
  }

  async getDomain(providerDomainId: string): Promise<ProviderDomainSnapshot> {
    const { data, error } = await this.resend.domains.get(providerDomainId);
    if (error || !data) throw providerFailure(error);
    return mapDomain(data);
  }

  async configureDomainCapabilities(
    providerDomainId: string,
    input: { sendingEnabled: boolean; receivingEnabled: boolean },
  ): Promise<ProviderDomainSnapshot> {
    const { data, error } = await this.resend.domains.update({
      id: providerDomainId,
      capabilities: {
        sending: input.sendingEnabled ? "enabled" : "disabled",
        receiving: input.receivingEnabled ? "enabled" : "disabled",
      },
    });
    if (error || !data) throw providerFailure(error);
    return this.getDomain(providerDomainId);
  }

  async verifyDomain(
    providerDomainId: string,
  ): Promise<ProviderDomainSnapshot> {
    const { data, error } = await this.resend.domains.verify(providerDomainId);
    if (error || !data) throw providerFailure(error);
    const snapshot = await this.getDomain(providerDomainId);
    // Resend starts looking a moment after it is asked.
    return snapshot.verificationStatus === "NOT_STARTED" ? { ...snapshot, verificationStatus: "PENDING" } : snapshot;
  }

  async releaseDomain(
    providerDomainId: string,
    capabilities: { sendingEnabled: boolean; receivingEnabled: boolean },
  ): Promise<void> {
    const { error } = await this.resend.domains.update({
      id: providerDomainId,
      capabilities: {
        sending: capabilities.sendingEnabled ? "enabled" : "disabled",
        receiving: capabilities.receivingEnabled ? "enabled" : "disabled",
      },
    });
    // Already gone counts as done.
    if (error && !isNotFound(error)) throw providerFailure(error);
  }

  async removeDomain(providerDomainId: string): Promise<void> {
    const { error } = await this.resend.domains.remove(providerDomainId);
    // Already gone counts as done: removal is tried again after a failure.
    if (error && !isNotFound(error)) throw providerFailure(error);
  }

  /** The Resend domain itself, when the owner leaves it ticked. */
  async deleteProviderDomain(providerDomainId: string): Promise<void> {
    await this.removeDomain(providerDomainId);
  }

  async getWebhook(
    providerWebhookId: string,
  ): Promise<ProviderWebhookSnapshot> {
    const { data, error } = await this.resend.webhooks.get(providerWebhookId);
    if (error || !data) throw providerFailure(error);
    return {
      provider: MAIL_PROVIDER,
      id: data.id,
      endpoint: data.endpoint,
      status: data.status === "enabled" ? "ENABLED" : "DISABLED",
      events: data.events ?? [],
      signingSecret: data.signing_secret,
    };
  }

  async findWebhookByEndpoint(
    endpoint: string,
  ): Promise<ProviderWebhookSnapshot | null> {
    let after: string | undefined;
    const matches: string[] = [];
    for (let page = 0; page < 20; page += 1) {
      const { data, error } = await this.resend.webhooks.list({
        limit: 100,
        ...(after ? { after } : {}),
      });
      if (error || !data) throw providerFailure(error);
      matches.push(
        ...data.data
          .filter((webhook) => webhook.endpoint === endpoint)
          .map((webhook) => webhook.id),
      );
      if (!data.has_more) break;
      const last = data.data.at(-1);
      if (!last || page === 19) {
        throw new MailProviderError("RESEND_WEBHOOK_LIST_AMBIGUOUS", false);
      }
      after = last.id;
    }
    if (matches.length > 1) {
      throw new MailProviderError("RESEND_WEBHOOK_MATCH_AMBIGUOUS", false);
    }
    return matches[0] ? this.getWebhook(matches[0]) : null;
  }

  async configureWebhook(input: {
    providerWebhookId?: string | null;
    providerDomainId: string;
    endpoint: string;
    events?: readonly string[];
    idempotencyKey?: string;
  }): Promise<ProviderWebhookSnapshot> {
    // Received mail and every delivery event, unless a caller narrows it.
    const events = checkedEvents(input.events ?? STEP_ONE_WEBHOOK_EVENTS);
    if (input.providerWebhookId) {
      const { data, error } = await this.resend.webhooks.update(
        input.providerWebhookId,
        {
          endpoint: input.endpoint,
          events,
          status: "enabled",
        },
      );
      if (error || !data) throw providerFailure(error);
      return this.getWebhook(input.providerWebhookId);
    }

    const payload = { endpoint: input.endpoint, events };
    const { data, error } = input.idempotencyKey
      ? await this.resend.webhooks.create(payload, {
          headers: { "Idempotency-Key": input.idempotencyKey },
        })
      : await this.resend.webhooks.create(payload);
    if (error || !data) throw providerFailure(error);
    return {
      provider: MAIL_PROVIDER,
      id: data.id,
      endpoint: input.endpoint,
      status: "ENABLED",
      events,
      signingSecret: data.signing_secret,
    };
  }

  async removeWebhook(providerWebhookId: string): Promise<void> {
    const { error } = await this.resend.webhooks.remove(providerWebhookId);
    if (error && !isNotFound(error)) throw providerFailure(error);
  }
}
