import { MailApiError } from "@/components/mail/mail-api";
import { apiFetch } from "@/platform/http/client-fetch";

export type RetiredRecord = { type: string; name: string; value: string; priority: number | null };

export type AdminAddress = {
  id: string;
  emailAddress: string;
  displayName: string | null;
  signatureHtml?: string | null;
  isActive: boolean;
  domainId: string;
  createdAt: string;
};

export type ProviderName = "resend" | "cloudflare" | "ses";

export type CredentialVersion = {
  id: string;
  status: "ACTIVE" | "RETIRING" | "RETIRED";
  /** Enough of the key to recognise it by. */
  keyHint?: string | null;
  verifiedAt: string | null;
  activatedAt: string;
  retiringAt: string | null;
};

export type ProviderConnection = {
  id: string;
  provider: ProviderName;
  name: string;
  isDefault: boolean;
  capabilities: Array<"receiving" | "sending" | "domain_setup">;
  createdAt: string;
  key: { saved: boolean; hint?: string | null; checkedAt: string | null; versions: CredentialVersion[] };
  domains: Array<{ id: string; name: string; receiving: boolean; sending: boolean }>;
};

export type DnsRecord = {
  id: string;
  setupId: string;
  providerRecord: string;
  name: string;
  type: string;
  value: string;
  ttl: string | null;
  priority: number | null;
  status: string;
  /** What Batmail's own lookup found (FOUND, MISSING, WRONG), and the other value when wrong. */
  lookupStatus?: string | null;
  lookupValue?: string | null;
};

type ConnectionSummary = { id: string; provider: ProviderName; name: string } | null;

export type DomainSetup = {
  id: string;
  provider: ProviderName;
  connectionId: string;
  connectionName: string;
  /** Enough of the connection's key to recognise it by. */
  keyHint?: string | null;
  serves: { receiving: boolean; sending: boolean };
  switching: boolean;
  retired: boolean;
  retiredRecords: RetiredRecord[];
  notes: {
    canReceive: boolean | null;
    canSend: boolean | null;
    sendingNote: string | null;
    receivingNote: string | null;
    routingStatus: string | null;
    region: string | null;
    sandbox: boolean | null;
  };
  verification: { status: string; checkedAt: string | null };
  capabilities: { sending: boolean; receiving: boolean };
  webhook: {
    configured: boolean;
    /** Notices wait in a queue the worker reads (SES), not a webhook. */
    throughQueue: boolean;
    /** No webhook: the worker fetches the mail with the key (Resend). */
    fetched?: boolean;
    status: string;
    checkedAt: string | null;
    lastValidAt: string | null;
    secretStored: boolean;
  };
  dnsRecords: DnsRecord[];
};

export type AdminDomain = {
  id: string;
  name: string;
  verification: { status: string; checkedAt: string | null };
  /** Batmail's look at the DNS records; `nextAt` is null once it stopped. */
  dnsCheck?: { startedAt: string | null; checkedAt: string | null; nextAt: string | null };
  capabilities: { sending: boolean; receiving: boolean };
  receiving: ConnectionSummary;
  sending: ConnectionSummary;
  setups: DomainSetup[];
  dnsRecords: DnsRecord[];
  dnsAutomation: boolean;
  /** The unfinished switch, which Finish names. */
  switchId: string | null;
  /** Where the domain is in its life. */
  lifecycle: DomainLifecycle;
  archivedAt: string | null;
  deletedAt: string | null;
  restoreStartedAt: string | null;
  /** Cleanup the owner ticked is still to be done at a provider. */
  cleanupPending: boolean;
  /** Archiving: mail accepted and still to be delivered. */
  openReceipts: number;
  /** Deleted: its content is still being purged. */
  purgePending: boolean;
};

export type DomainLifecycle = "ACTIVE" | "ARCHIVING" | "ARCHIVED" | "RESTORING" | "DELETED";

/** Something outside Batmail the owner may tick to clean up; all start unticked. */
export type CleanupOption = {
  id: string;
  kind: "provider_setup" | "provider_domain" | "dns_record";
  provider: ProviderName;
  connectionName: string;
  resource?: "domain" | "sending_domain";
  /** A DNS record Batmail created (deleted) or changed (put back). */
  dns?: {
    action: "delete" | "revert";
    type: string;
    name: string;
    content: string;
    priority: number | null;
    newContent?: string;
    newPriority?: number | null;
    removes?: string[];
  };
};

/** A DNS record left to the owner, with why. */
export type ManualDnsRecord = RetiredRecord & {
  reason: "adopted" | "changed" | "unknown" | "unchecked";
  restoreTo?: string;
  removes?: string[];
};

/** What archiving or deleting a domain does, inside Batmail and outside. */
export type DomainLifecyclePlan = {
  domainId: string;
  name: string;
  lifecycle: DomainLifecycle;
  inside: {
    addresses: string[];
    messageCount: number;
    draftCount: number;
    pendingSends: number;
    openReceipts: number;
  };
  retained: Array<{ provider: ProviderName; connectionName: string; webhook: boolean; providerDomain: boolean }>;
  cleanup: CleanupOption[];
  cleanupBlocked: "DOMAIN_NAME_IN_USE" | null;
  dnsRecords: ManualDnsRecord[];
  planHash: string;
};

export type LifecycleResult = {
  lifecycle: DomainLifecycle;
  openReceipts: number;
  cleanup: { pending: boolean; errorCode: string | null };
};

export type RestoreResult = { lifecycle: DomainLifecycle; errorCode: string | null };

export type DirectionChoice = { provider: ProviderName; connectionId?: string } | null;

export type DnsPlan = {
  provider: "cloudflare";
  zoneName: string;
  records: Array<{
    action: "CREATE" | "UPDATE" | "UNCHANGED" | "CONFLICT";
    type: string;
    name: string;
    content: string;
    priority: number | null;
    /** UPDATE: what the record holds now, when its value changes. */
    before?: string;
  }>;
};

/** A saved Cloudflare token for changing DNS; `keyHint` is how it ends. */
export type DnsToken = { id: string; name: string; keyHint: string; checkedAt: string };

export type RoutingAction = "DELIVER" | "FORWARD" | "REJECT";

export type RoutingRule = {
  id: string;
  position: number;
  enabled: boolean;
  matchRecipient: string | null;
  matchFrom: string | null;
  matchSubject: string | null;
  action: RoutingAction;
  accountId: string | null;
  forwardTo: string | null;
  label: string | null;
  skipInbox: boolean;
};

export type RuleDraft = Omit<RoutingRule, "id" | "position">;

/** One active domain's routing. */
export type RoutingDomain = {
  id: string;
  name: string;
  receivingEnabled: boolean;
  catchAllAccountId: string | null;
  addresses: Array<{ id: string; emailAddress: string; displayName: string | null; isActive: boolean }>;
  aliases: Array<{ id: string; emailAddress: string; accountId: string }>;
  rules: RoutingRule[];
};

/** Where mail would go now, as the worker decides it. */
export type RouteResult =
  | { recipient: string; outcome: "deliver"; accountId: string; via: "address" | "alias" | "catchAll" | "rule"; ruleId: string | null; label: string | null; skipInbox: boolean }
  | { recipient: string; outcome: "forward"; accountId: string; via: string; ruleId: string; forwardTo: string; sendingAccountId: string }
  | { recipient: string; outcome: "reject"; ruleId: string }
  | { recipient: string; outcome: "unmatched" };

export type TrustedSender = { id: string; address: string; createdAt: string };

/** a domain's SPF/DKIM/DMARC check. */
export type CheckState = "GOOD" | "ATTENTION" | "PROBLEM" | "UNKNOWN" | "NOT_USED";
export type AuthFinding = {
  check: "SPF" | "DKIM" | "DMARC";
  code: string;
  severity: "ok" | "info" | "attention" | "problem" | "unknown";
  name?: string;
  value?: string;
};
export type DomainAuthentication = {
  domainId: string;
  name: string;
  sends: boolean;
  check: { spf: CheckState; dkim: CheckState; dmarc: CheckState; findings: AuthFinding[]; checkedAt: string } | null;
};
export type Suppression = {
  id: string;
  address: string;
  reason: "BOUNCE" | "COMPLAINT";
  detail: string | null;
  provider: ProviderName | null;
  createdAt: string;
};

/** An admin request failure, with the server's error code when it gave one. */
export class AdminApiError extends MailApiError {
  constructor(
    status: number,
    code: string | null,
    /** Addresses the server named (a restore refused for them). */
    public readonly addresses: string[] = [],
  ) {
    super(status, code);
  }
}

async function call<T>(input: string, init?: RequestInit): Promise<T> {
  const response = await apiFetch(input, {
    ...init,
    cache: "no-store",
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
  });
  const body = (await response.json().catch(() => null)) as
    | (T & { error?: string; code?: string; addresses?: unknown })
    | null;
  if (!response.ok) {
    throw new AdminApiError(
      response.status,
      typeof body?.code === "string"
        ? body.code
        : typeof body?.error === "string"
          ? body.error
          : null,
      Array.isArray(body?.addresses)
        ? body.addresses.filter((address): address is string => typeof address === "string")
        : [],
    );
  }
  return body as T;
}

const json = (body: unknown) => JSON.stringify(body);

export const adminApi = {
  routing: () => call<{ data: RoutingDomain[] }>("/api/routing"),
  deliverability: () =>
    call<{ data: { domains: DomainAuthentication[]; suppressions: Suppression[] } }>("/api/deliverability"),
  checkAuthentication: (domainId: string) =>
    call<{ data: DomainAuthentication }>(
      `/api/deliverability/domains/${encodeURIComponent(domainId)}/check`,
      { method: "POST" },
    ),
  removeSuppression: (id: string) =>
    call(`/api/deliverability/suppressions/${encodeURIComponent(id)}`, { method: "DELETE" }),
  setCatchAll: (domainId: string, accountId: string | null) =>
    call("/api/routing/catch-all", { method: "PUT", body: json({ domainId, accountId }) }),
  addAlias: (accountId: string, name: string) =>
    call("/api/routing/aliases", { method: "POST", body: json({ accountId, name }) }),
  removeAlias: (id: string) =>
    call(`/api/routing/aliases/${encodeURIComponent(id)}`, { method: "DELETE" }),
  createRule: (domainId: string, rule: RuleDraft) =>
    call("/api/routing/rules", { method: "POST", body: json({ domainId, rule }) }),
  updateRule: (id: string, rule: RuleDraft) =>
    call(`/api/routing/rules/${encodeURIComponent(id)}`, { method: "PUT", body: json(rule) }),
  deleteRule: (id: string) =>
    call(`/api/routing/rules/${encodeURIComponent(id)}`, { method: "DELETE" }),
  orderRules: (domainId: string, ruleIds: string[]) =>
    call("/api/routing/rules/order", { method: "PUT", body: json({ domainId, ruleIds }) }),
  tryRoute: (input: { domainId: string; recipient: string; from: string; subject: string }) =>
    call<{ data: RouteResult }>("/api/routing/try", { method: "POST", body: json(input) }),
  addresses: () => call<{ data: AdminAddress[] }>("/api/accounts"),
  sendableDomains: () =>
    call<{ domains: Array<{ id: string; name: string }> }>("/api/accounts/domains"),
  createAddress: (input: { name: string; domain: string; displayName?: string; signatureHtml?: string | null }) =>
    call<{ data: AdminAddress }>("/api/accounts", { method: "POST", body: json(input) }),
  updateAddress: (
    id: string,
    input: { displayName?: string; isActive?: boolean; signatureHtml?: string | null },
  ) =>
    call(`/api/accounts/${encodeURIComponent(id)}`, { method: "PATCH", body: json(input) }),
  retireAddress: (id: string) =>
    call(`/api/accounts/${encodeURIComponent(id)}`, { method: "DELETE" }),
  domains: () =>
    call<{ data: AdminDomain[]; integrations?: { cloudflareDns?: { configured?: boolean } } }>(
      "/api/domains",
    ),
  addDomain: (input: {
    domain: string;
    receiving: DirectionChoice;
    sending: DirectionChoice;
    fresh?: boolean;
    providersLater?: true;
  }) =>
    call<{ data: AdminDomain }>("/api/domains", { method: "POST", body: json(input) }),
  changeProviders: (id: string, input: { receiving: DirectionChoice; sending: DirectionChoice }) =>
    call<{ data: AdminDomain }>(`/api/domains/${encodeURIComponent(id)}/providers`, {
      method: "PUT",
      body: json(input),
    }),
  finishSwitch: (id: string, switchId: string) =>
    call<{ data: AdminDomain }>(`/api/domains/${encodeURIComponent(id)}/providers/finish`, {
      method: "POST",
      body: json({ dnsMoved: true, switchId }),
    }),
  clearRetiredRecords: (id: string, records: RetiredRecord[]) =>
    call(`/api/domains/${encodeURIComponent(id)}/dns/retired`, {
      method: "DELETE",
      body: json({ removed: true, records }),
    }),
  lifecyclePlan: (id: string) =>
    call<{ data: DomainLifecyclePlan }>(`/api/domains/${encodeURIComponent(id)}/lifecycle`),
  archiveDomain: (id: string, cleanup: string[], planHash: string) =>
    call<{ data: LifecycleResult }>(`/api/domains/${encodeURIComponent(id)}/archive`, {
      method: "POST",
      body: json({ cleanup, planHash }),
    }),
  finishArchive: (id: string, discardReceipts = false) =>
    call<{ data: LifecycleResult }>(`/api/domains/${encodeURIComponent(id)}/archive/finish`, {
      method: "POST",
      body: json({ discardReceipts }),
    }),
  deleteDomain: (id: string, confirmName: string, cleanup: string[], planHash: string) =>
    call<{ data: LifecycleResult }>(`/api/domains/${encodeURIComponent(id)}/delete`, {
      method: "POST",
      body: json({ confirmName, cleanup, planHash }),
    }),
  finishCleanup: (id: string) =>
    call<{ data: LifecycleResult["cleanup"] }>(`/api/domains/${encodeURIComponent(id)}/cleanup`, {
      method: "POST",
      body: json({}),
    }),
  restoreDomain: (id: string, input: { receiving: DirectionChoice; sending: DirectionChoice }) =>
    call<{ data: RestoreResult }>(`/api/domains/${encodeURIComponent(id)}/restore`, {
      method: "POST",
      body: json(input),
    }),
  cancelRestore: (id: string) =>
    call(`/api/domains/${encodeURIComponent(id)}/restore/cancel`, { method: "POST" }),
  refreshDomain: (id: string) =>
    call(`/api/domains/${encodeURIComponent(id)}/refresh`, { method: "POST" }),
  verifyDomain: (id: string) =>
    call<{ restore: RestoreResult | null }>(`/api/domains/${encodeURIComponent(id)}/verify`, { method: "POST" }),
  repairWebhook: (id: string) =>
    call(`/api/domains/${encodeURIComponent(id)}/webhook`, { method: "POST" }),
  previewDns: (id: string) =>
    call<{ data: DnsPlan }>(`/api/domains/${encodeURIComponent(id)}/dns/cloudflare`),
  applyDns: (id: string) =>
    call(`/api/domains/${encodeURIComponent(id)}/dns/cloudflare`, {
      method: "POST",
      body: json({ confirmed: true }),
    }),
  /** "cloudflare" when the domain's nameservers are Cloudflare's. */
  dnsHost: (id: string) =>
    call<{ data: { host?: "cloudflare" | null } }>(`/api/domains/${encodeURIComponent(id)}/dns/host`),
  addDnsToken: (domainId: string, input: { name: string; token: string }) =>
    call<{ data: DnsToken }>(`/api/domains/${encodeURIComponent(domainId)}/dns/cloudflare/token`, {
      method: "POST",
      body: json(input),
    }),
  dnsTokens: () => call<{ data: DnsToken[] }>("/api/domains/dns-tokens"),
  updateDnsToken: (id: string, input: { name: string } | { token: string }) =>
    call<{ data: DnsToken }>(`/api/domains/dns-tokens/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: json(input),
    }),
  removeDnsToken: (id: string) =>
    call(`/api/domains/dns-tokens/${encodeURIComponent(id)}`, { method: "DELETE" }),
  providers: () =>
    call<{ data: ProviderConnection[]; available: ProviderName[] }>("/api/providers"),
  addProvider: (input: {
    provider: ProviderName;
    name: string;
    secret: string;
    makeDefault?: boolean;
  }) => call<{ data: ProviderConnection }>("/api/providers", { method: "POST", body: json(input) }),
  updateProvider: (id: string, input: { name?: string; makeDefault?: true }) =>
    call<{ data: ProviderConnection }>(`/api/providers/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: json(input),
    }),
  removeProvider: (id: string) =>
    call(`/api/providers/${encodeURIComponent(id)}`, {
      method: "DELETE",
      body: json({ confirmRevoked: true }),
    }),
  rotateProviderKey: (id: string, secret: string) =>
    call(`/api/providers/${encodeURIComponent(id)}/key`, {
      method: "POST",
      body: json({ secret }),
    }),
  retireProviderKey: (id: string, credentialId: string) =>
    call(
      `/api/providers/${encodeURIComponent(id)}/key/${encodeURIComponent(credentialId)}`,
      { method: "DELETE", body: json({ confirmRevoked: true }) },
    ),
  trustedSenders: () => call<{ data: TrustedSender[] }>("/api/trusted-senders"),
  removeTrustedSender: (id: string) =>
    call(`/api/trusted-senders/${encodeURIComponent(id)}`, { method: "DELETE" }),
  webhookAddress: () => call<{ data: WebhookAddressStatus }>("/api/domains/webhooks"),
  reregisterWebhooks: () =>
    call<{ data: WebhookReregistration }>("/api/domains/webhooks", { method: "POST" }),
};

/** Whether each domain's provider webhooks point at the current webhook address. */
export type WebhookAddressStatus = {
  webhookBaseUrl: string | null;
  domains: Array<{ id: string; name: string; setups: Array<{ provider: string; current: boolean }> }>;
  outdated: number;
};

export type WebhookReregistration = {
  webhookBaseUrl: string;
  domains: Array<{ id: string; name: string; ok: boolean; errorCode: string | null }>;
};
