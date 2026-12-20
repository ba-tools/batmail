// Addresses, domains, providers, routing, deliverability and activity for the
// demo. Changes that stay inside Batmail (addresses, routing) work in memory;
// anything that would reach a provider or DNS says it's a demo.

import type {
  AdminAddress,
  AdminDomain,
  DnsRecord,
  DomainAuthentication,
  DomainSetup,
  ProviderConnection,
  ProviderName,
  RouteResult,
  RoutingDomain,
  RoutingRule,
  Suppression,
  TrustedSender,
} from "@/components/admin/admin-api";
import { created, demoOnly, notFound, ok, type Call, type Handler } from "./reply";
import {
  DAY,
  accounts,
  ago as minutesAgo,
  domainOf,
  domains,
  messages,
  newId,
  now,
  type Account,
  type Domain,
} from "./world";

const ago = (days: number) => minutesAgo(days * DAY);

/** Which provider serves each domain. */
const providerOf = (domain: Domain): ProviderName => (domain.name === "example.org" ? "cloudflare" : "resend");

const connections: ProviderConnection[] = [
  {
    id: "0198a000-de00-7000-8000-c00000000001",
    provider: "resend",
    name: "Resend",
    isDefault: true,
    capabilities: ["receiving", "sending", "domain_setup"],
    createdAt: ago(90),
    key: {
      saved: true,
      hint: "re_…k3Qp",
      checkedAt: ago(0.04),
      versions: [
        {
          id: "0198a000-de00-7000-8000-c10000000001",
          status: "ACTIVE",
          keyHint: "re_…k3Qp",
          verifiedAt: ago(90),
          activatedAt: ago(90),
          retiringAt: null,
        },
      ],
    },
    domains: [],
  },
  {
    id: "0198a000-de00-7000-8000-c00000000002",
    provider: "cloudflare",
    name: "Cloudflare",
    isDefault: true,
    capabilities: ["receiving", "sending", "domain_setup"],
    createdAt: ago(30),
    key: {
      saved: true,
      hint: "…8fWz",
      checkedAt: ago(0.04),
      versions: [
        {
          id: "0198a000-de00-7000-8000-c10000000002",
          status: "ACTIVE",
          keyHint: "…8fWz",
          verifiedAt: ago(30),
          activatedAt: ago(30),
          retiringAt: null,
        },
      ],
    },
    domains: [],
  },
];
const connectionFor = (provider: ProviderName) => connections.find((each) => each.provider === provider)!;
for (const domain of domains) {
  connectionFor(providerOf(domain)).domains.push({ id: domain.id, name: domain.name, receiving: true, sending: true });
}

function dnsRecords(domain: Domain, setupId: string): DnsRecord[] {
  const record = (
    index: number,
    type: string,
    name: string,
    value: string,
    priority: number | null = null,
  ): DnsRecord => ({
    id: `${setupId}-r${index}`,
    setupId,
    providerRecord: type,
    name,
    type,
    value,
    ttl: "Auto",
    priority,
    status: "VERIFIED",
    lookupStatus: "FOUND",
    lookupValue: null,
  });
  if (providerOf(domain) === "cloudflare") {
    return [
      record(1, "MX", domain.name, "route1.mx.cloudflare.net", 10),
      record(2, "MX", domain.name, "route2.mx.cloudflare.net", 20),
      record(3, "TXT", domain.name, "v=spf1 include:_spf.mx.cloudflare.net ~all"),
      record(
        4,
        "TXT",
        `cf2024-1._domainkey.${domain.name}`,
        "v=DKIM1; h=sha256; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA…",
      ),
    ];
  }
  return [
    record(1, "MX", domain.name, "inbound-smtp.us-east-1.amazonaws.com", 10),
    record(2, "TXT", `resend._domainkey.${domain.name}`, "p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC…"),
    record(3, "MX", `send.${domain.name}`, "feedback-smtp.us-east-1.amazonses.com", 10),
    record(4, "TXT", `send.${domain.name}`, "v=spf1 include:amazonses.com ~all"),
  ];
}

function adminDomain(domain: Domain): AdminDomain {
  const provider = providerOf(domain);
  const connection = connectionFor(provider);
  const setupId = `${domain.id}-setup`;
  const records = dnsRecords(domain, setupId);
  const setup: DomainSetup = {
    id: setupId,
    provider,
    connectionId: connection.id,
    connectionName: connection.name,
    keyHint: connection.key.hint,
    serves: { receiving: true, sending: true },
    switching: false,
    retired: false,
    retiredRecords: [],
    notes: {
      canReceive: true,
      canSend: true,
      sendingNote: null,
      receivingNote: null,
      routingStatus: provider === "cloudflare" ? "enabled" : null,
      region: provider === "resend" ? "us-east-1" : null,
      sandbox: null,
    },
    verification: { status: "VERIFIED", checkedAt: ago(0.1) },
    capabilities: { sending: true, receiving: true },
    webhook: {
      configured: provider === "cloudflare",
      throughQueue: false,
      fetched: provider === "resend",
      status: "ENABLED",
      checkedAt: ago(0.1),
      lastValidAt: ago(0.1),
      secretStored: provider === "cloudflare",
    },
    dnsRecords: records,
  };
  const summary = { id: connection.id, provider, name: connection.name };
  return {
    id: domain.id,
    name: domain.name,
    verification: { status: "VERIFIED", checkedAt: ago(0.1) },
    dnsCheck: { startedAt: domain.createdAt, checkedAt: ago(0.1), nextAt: null },
    capabilities: { sending: true, receiving: true },
    receiving: summary,
    sending: summary,
    setups: [setup],
    dnsRecords: records,
    dnsAutomation: provider === "cloudflare",
    switchId: null,
    lifecycle: "ACTIVE",
    archivedAt: null,
    deletedAt: null,
    restoreStartedAt: null,
    cleanupPending: false,
    openReceipts: 0,
    purgePending: false,
  };
}

// --- Addresses -----------------------------------------------------------------------

const activeAddresses = new Set(accounts.map((account) => account.id));

function adminAddress(account: Account): AdminAddress {
  return {
    id: account.id,
    emailAddress: account.emailAddress,
    displayName: account.displayName,
    signatureHtml: account.signatureHtml,
    isActive: activeAddresses.has(account.id),
    domainId: account.domainId,
    createdAt: account.createdAt,
  };
}

function createAddress(call: Call) {
  const name = String(call.body?.name ?? "")
    .trim()
    .toLowerCase();
  const domain = domains.find((each) => each.name === call.body?.domain);
  if (!name || !domain) return { status: 400, body: { error: "INVALID_ADDRESS" } };
  const emailAddress = `${name}@${domain.name}`;
  if (accounts.some((each) => each.emailAddress === emailAddress))
    return { status: 409, body: { error: "ADDRESS_EXISTS" } };
  const account: Account = {
    id: newId("a"),
    emailAddress,
    displayName: String(call.body?.displayName ?? "") || name,
    domainId: domain.id,
    signatureHtml: (call.body?.signatureHtml as string | null | undefined) ?? null,
    createdAt: now(),
  };
  accounts.push(account);
  activeAddresses.add(account.id);
  return created({ data: adminAddress(account) });
}

// --- Routing ---------------------------------------------------------------------------

const aliases: Array<{ id: string; emailAddress: string; accountId: string }> = [
  { id: newId("l"), emailAddress: "info@example.com", accountId: accounts[0]!.id },
  { id: newId("l"), emailAddress: "returns@shop.example.com", accountId: accounts[2]!.id },
];
const catchAll = new Map<string, string | null>([[domains[1]!.id, accounts[2]!.id]]);
const rules: Array<RoutingRule & { domainId: string }> = [
  {
    id: newId("u"),
    domainId: domains[0]!.id,
    position: 0,
    enabled: true,
    matchRecipient: null,
    matchFrom: "billing@example.net",
    matchSubject: "invoice",
    action: "DELIVER",
    accountId: accounts[0]!.id,
    forwardTo: null,
    label: "Invoices",
    skipInbox: true,
  },
  {
    id: newId("u"),
    domainId: domains[0]!.id,
    position: 1,
    enabled: true,
    matchRecipient: "press",
    matchFrom: null,
    matchSubject: null,
    action: "FORWARD",
    accountId: accounts[1]!.id,
    forwardTo: "agent@example.net",
    label: null,
    skipInbox: false,
  },
];

function routing(): RoutingDomain[] {
  return domains.map((domain) => ({
    id: domain.id,
    name: domain.name,
    receivingEnabled: true,
    catchAllAccountId: catchAll.get(domain.id) ?? null,
    addresses: accounts
      .filter((account) => account.domainId === domain.id)
      .map((account) => ({
        id: account.id,
        emailAddress: account.emailAddress,
        displayName: account.displayName,
        isActive: activeAddresses.has(account.id),
      })),
    aliases: aliases.filter((alias) => alias.emailAddress.endsWith(`@${domain.name}`)),
    rules: rules
      .filter((rule) => rule.domainId === domain.id)
      .sort((a, b) => a.position - b.position)
      .map(({ domainId: _domainId, ...rule }) => rule),
  }));
}

function tryRoute(call: Call): RouteResult {
  const recipient = String(call.body?.recipient ?? "").toLowerCase();
  const from = String(call.body?.from ?? "").toLowerCase();
  const subject = String(call.body?.subject ?? "").toLowerCase();
  const domainId = String(call.body?.domainId ?? "");
  for (const rule of rules
    .filter((each) => each.domainId === domainId && each.enabled)
    .sort((a, b) => a.position - b.position)) {
    if (rule.matchRecipient && rule.matchRecipient.toLowerCase() !== recipient.split("@")[0]) continue;
    if (rule.matchFrom && !from.includes(rule.matchFrom.toLowerCase())) continue;
    if (rule.matchSubject && !subject.includes(rule.matchSubject.toLowerCase())) continue;
    if (rule.action === "REJECT") return { recipient, outcome: "reject", ruleId: rule.id };
    if (rule.action === "FORWARD") {
      return {
        recipient,
        outcome: "forward",
        accountId: rule.accountId!,
        via: "rule",
        ruleId: rule.id,
        forwardTo: rule.forwardTo!,
        sendingAccountId: rule.accountId!,
      };
    }
    return {
      recipient,
      outcome: "deliver",
      accountId: rule.accountId!,
      via: "rule",
      ruleId: rule.id,
      label: rule.label,
      skipInbox: rule.skipInbox,
    };
  }
  const account = accounts.find((each) => each.emailAddress === recipient && activeAddresses.has(each.id));
  if (account)
    return {
      recipient,
      outcome: "deliver",
      accountId: account.id,
      via: "address",
      ruleId: null,
      label: null,
      skipInbox: false,
    };
  const alias = aliases.find((each) => each.emailAddress === recipient);
  if (alias)
    return {
      recipient,
      outcome: "deliver",
      accountId: alias.accountId,
      via: "alias",
      ruleId: null,
      label: null,
      skipInbox: false,
    };
  const fallback = catchAll.get(domainId);
  if (fallback)
    return {
      recipient,
      outcome: "deliver",
      accountId: fallback,
      via: "catchAll",
      ruleId: null,
      label: null,
      skipInbox: false,
    };
  return { recipient, outcome: "unmatched" };
}

function routingRoutes(call: Call) {
  const [, second, third] = call.parts;
  const body = call.body ?? {};
  if (!second) return ok({ data: routing() });
  if (second === "try") return ok({ data: tryRoute(call) });
  if (second === "catch-all") {
    catchAll.set(String(body.domainId), (body.accountId as string | null) ?? null);
    return ok();
  }
  if (second === "aliases" && !third) {
    const account = accounts.find((each) => each.id === body.accountId);
    if (!account) return notFound();
    const emailAddress = `${String(body.name).toLowerCase()}@${domainOf(account).name}`;
    aliases.push({ id: newId("l"), emailAddress, accountId: account.id });
    return created({ success: true });
  }
  if (second === "aliases" && third && call.method === "DELETE") {
    aliases.splice(
      aliases.findIndex((each) => each.id === third),
      1,
    );
    return ok();
  }
  if (second === "rules" && third === "order") {
    (body.ruleIds as string[]).forEach((id, position) => {
      const rule = rules.find((each) => each.id === id);
      if (rule) rule.position = position;
    });
    return ok();
  }
  if (second === "rules" && !third) {
    const domainId = String(body.domainId);
    const position = rules.filter((each) => each.domainId === domainId).length;
    rules.push({ ...(body.rule as RoutingRule), id: newId("u"), domainId, position });
    return created({ success: true });
  }
  if (second === "rules" && third) {
    const rule = rules.find((each) => each.id === third);
    if (!rule) return notFound();
    if (call.method === "DELETE") rules.splice(rules.indexOf(rule), 1);
    else Object.assign(rule, body);
    return ok();
  }
  return null;
}

// --- Deliverability, trusted senders and activity -----------------------------------------

function authentication(domain: Domain): DomainAuthentication {
  return {
    domainId: domain.id,
    name: domain.name,
    sends: true,
    check: {
      spf: "GOOD",
      dkim: "GOOD",
      dmarc: domain.name === "example.org" ? "ATTENTION" : "GOOD",
      findings:
        domain.name === "example.org"
          ? [
              {
                check: "DMARC",
                code: "DMARC_MISSING",
                severity: "attention",
                name: `_dmarc.${domain.name}`,
                value: "v=DMARC1; p=none",
              },
            ]
          : [],
      checkedAt: ago(0.2),
    },
  };
}

const suppressions: Suppression[] = [
  {
    id: newId("s"),
    address: "old-address@example.net",
    reason: "BOUNCE",
    detail: "Mailbox does not exist",
    provider: "resend",
    createdAt: ago(12),
  },
];

const trustedSenders: TrustedSender[] = [{ id: newId("ts"), address: "maya@example.net", createdAt: ago(40) }];

function activity(call: Call) {
  const entries = [
    { key: "mail_receive", minutes: 32, actor: "worker", count: 1, name: null },
    { key: "mail_bulk_archive", minutes: 3 * 60, actor: "owner", count: 4, name: null },
    { key: "routing_rule_create", minutes: 26 * 60, actor: "owner", count: 1, name: "example.com" },
    { key: "managed_address_create", minutes: 30 * 24 * 60, actor: "owner", count: 1, name: "sam@example.org" },
    { key: "domain_verify", minutes: 30 * 24 * 60 + 20, actor: "worker", count: 1, name: "example.org" },
    { key: "domain_create", minutes: 30 * 24 * 60 + 40, actor: "owner", count: 1, name: "example.org" },
    { key: "provider_connection_create", minutes: 30 * 24 * 60 + 50, actor: "owner", count: 1, name: "Cloudflare" },
    { key: "mail_reject", minutes: 2 * 24 * 60, actor: "worker", count: 1, name: null, result: "denied" },
  ];
  const problemsOnly = call.url.searchParams.get("problems") === "1";
  const data = entries
    .map((entry, index) => ({
      id: `activity-${index}`,
      at: minutesAgo(entry.minutes),
      messageKey: entry.key,
      category: null,
      actor: entry.actor,
      result: entry.result ?? "succeeded",
      count: entry.count,
      name: entry.name,
    }))
    .filter((entry) => !problemsOnly || entry.result !== "succeeded");
  return ok({ data, nextCursor: null });
}

// --- Routes ------------------------------------------------------------------------------

export const adminRoutes: Handler = (call) => {
  const [first, second, third] = call.parts;
  const { method } = call;
  if (first === "accounts") {
    if (second === "domains") return ok({ domains: domains.map(({ id, name }) => ({ id, name })) });
    if (!second && method === "GET") {
      if (call.url.searchParams.get("scope") === "archived") return ok({ data: [] });
      return ok({ data: accounts.map(adminAddress) });
    }
    if (!second && method === "POST") return createAddress(call);
    const account = accounts.find((each) => each.id === second);
    if (!account) return notFound();
    if (method === "PATCH") {
      if (typeof call.body?.displayName === "string") account.displayName = call.body.displayName;
      if (call.body?.signatureHtml !== undefined) account.signatureHtml = call.body.signatureHtml as string | null;
      if (call.body?.isActive === true) activeAddresses.add(account.id);
      if (call.body?.isActive === false) activeAddresses.delete(account.id);
      return ok({ data: adminAddress(account) });
    }
    if (method === "DELETE") {
      if (messages.some((each) => each.accountId === account.id)) {
        activeAddresses.delete(account.id);
      } else {
        accounts.splice(accounts.indexOf(account), 1);
      }
      return ok();
    }
  }
  if (first === "domains") {
    if (!second && method === "GET")
      return ok({ data: domains.map(adminDomain), integrations: { cloudflareDns: { configured: true } } });
    if (second === "dns-tokens" && method === "GET") {
      return ok({ data: [{ id: newId("k"), name: "Cloudflare DNS", keyHint: "…Vb2c", checkedAt: ago(1) }] });
    }
    if (second === "webhooks" && method === "GET") {
      return ok({
        data: {
          webhookBaseUrl: "https://hooks.example.com",
          domains: domains.map((domain) => ({
            id: domain.id,
            name: domain.name,
            setups: [{ provider: providerOf(domain), current: true }],
          })),
          outdated: 0,
        },
      });
    }
    if (third === "dns" && method === "GET" && call.parts[3] === "host") return ok({ data: { host: null } });
    if (third === "refresh" || third === "verify") return ok({ restore: null });
    return method === "GET" ? notFound() : demoOnly();
  }
  if (first === "providers") {
    if (!second && method === "GET") return ok({ data: connections, available: ["resend", "cloudflare", "ses"] });
    return demoOnly();
  }
  if (first === "routing") return routingRoutes(call);
  if (first === "deliverability") {
    if (!second) return ok({ data: { domains: domains.map(authentication), suppressions } });
    if (second === "domains" && third) {
      const domain = domains.find((each) => each.id === third);
      return domain ? ok({ data: authentication(domain) }) : notFound();
    }
    if (second === "suppressions" && third) {
      suppressions.splice(
        suppressions.findIndex((each) => each.id === third),
        1,
      );
      return ok();
    }
  }
  if (first === "trusted-senders") {
    if (!second && method === "GET") return ok({ data: trustedSenders });
    if (second && method === "DELETE") {
      trustedSenders.splice(
        trustedSenders.findIndex((each) => each.id === second),
        1,
      );
      return ok();
    }
  }
  if (first === "activity") return activity(call);
  return null;
};
