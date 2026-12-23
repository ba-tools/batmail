import { z } from "zod";
import type { ProviderDnsRecord } from "@/platform/email-providers/mail-provider";
import {
  DnsProviderError,
  dmarcPolicy,
  dmarcWith,
  isDmarcValue,
  isSpfValue,
  spfAdded,
  spfMechanisms,
  spfWith,
  type DnsProvider,
  type DnsReconciliationPlan,
  type DnsRecordChange,
  type DnsRecordPlan,
  type DnsUndoPlan,
  type DnsUndoStep,
  type ProtectedDnsRecord,
  type UndoableDnsChange,
} from "@/platform/email-providers/dns-provider";

const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";
const REQUEST_TIMEOUT_MS = 10_000;

const zoneListSchema = z.object({
  success: z.literal(true),
  result: z.array(
    z.object({
      id: z.string().regex(/^[0-9a-f]{32}$/i),
      name: z.string().min(1),
      status: z.string(),
      account: z.object({ id: z.string() }),
    }),
  ),
  result_info: z
    .object({ page: z.number(), total_pages: z.number() })
    .optional(),
});

const dnsRecordSchema = z.object({
  id: z.string().regex(/^[0-9a-f]{32}$/i),
  type: z.string().min(1),
  name: z.string().min(1),
  content: z.string(),
  ttl: z.number(),
  proxied: z.boolean().nullable().optional(),
  priority: z.number().nullable().optional(),
});

const dnsRecordListSchema = z.object({
  success: z.literal(true),
  result: z.array(dnsRecordSchema),
});

const dnsMutationSchema = z.object({
  success: z.literal(true),
  result: dnsRecordSchema,
});

const dnsDeleteSchema = z.object({ success: z.literal(true) });

type CloudflareRecord = z.infer<typeof dnsRecordSchema>;
type PlannedRecord = Omit<DnsRecordPlan, "before"> & {
  existingId?: string;
  /** UPDATE: the live record before it. */
  before?: { content: string; priority: number | null };
};

function publicRecordPlan(record: PlannedRecord): DnsRecordPlan {
  return {
    action: record.action,
    type: record.type,
    name: record.name,
    content: record.content,
    priority: record.priority,
    ...(record.before && record.before.content !== record.content ? { before: record.before.content } : {}),
  };
}

function normalizeName(value: string) {
  return value.trim().replace(/\.$/, "").toLowerCase();
}

function normalizeContent(type: string, value: string) {
  const trimmed = value.trim();
  if (type === "MX" || type === "CNAME" || type === "NS") {
    return normalizeName(trimmed);
  }
  if (type === "TXT" && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function completeRecordName(recordName: string, zoneName: string) {
  const name = normalizeName(recordName);
  const zone = normalizeName(zoneName);
  if (!name || name === "@") return zone;
  if (name === zone || name.endsWith(`.${zone}`)) return name;
  return `${name}.${zone}`;
}

/**
 * A provider's record name as a full name: `@` (or empty) is the mail
 * domain itself, never the zone apex above a subdomain;
 * other relative names are read against the zone, as providers give them.
 */
function recordFqdn(recordName: string, domainName: string, zoneName: string) {
  const name = normalizeName(recordName);
  if (!name || name === "@") return normalizeName(domainName);
  return completeRecordName(name, zoneName);
}

function inZone(domainName: string, zoneName: string) {
  const domain = normalizeName(domainName);
  const zone = normalizeName(zoneName);
  return domain === zone || domain.endsWith(`.${zone}`);
}

/** An MX matches only at the priority asked for, when one was. */
function samePriority(type: string, asked: number | null, live: number | null | undefined) {
  return type !== "MX" || asked === null || asked === (live ?? null);
}

/** Cloudflare answers a token it can't read with 400, and one it doesn't know with 403. */
const refusalSchema = z.object({ errors: z.array(z.object({ code: z.number(), message: z.string() })) });

async function isUnknownToken(response: Response) {
  if (response.status !== 400 && response.status !== 403) return false;
  const body = refusalSchema.safeParse(await response.json().catch(() => null));
  return (
    body.success &&
    body.data.errors.some(({ code, message }) => code === 6003 || (code === 9109 && /invalid access token/i.test(message)))
  );
}

function providerError(status: number): DnsProviderError {
  if (status === 401) return new DnsProviderError("INVALID_CREDENTIAL", false);
  if (status === 403) {
    return new DnsProviderError("INSUFFICIENT_PERMISSION", false);
  }
  if (status === 429 || status >= 500) {
    return new DnsProviderError("TEMPORARY", true);
  }
  return new DnsProviderError("REJECTED", false);
}

// The record types providers ask for. Resend's newer domains include CNAMEs
// (for example `rsend` to Resend's sending hosts) beside MX and TXT.
const MANAGED_RECORD_TYPES = new Set(["MX", "TXT", "CNAME"]);

function desiredRecords(records: readonly ProviderDnsRecord[]) {
  return records.filter(
    (record) =>
      MANAGED_RECORD_TYPES.has(record.type) &&
      record.name.trim() &&
      record.value.trim(),
  );
}

export class CloudflareDnsProvider implements DnsProvider {
  readonly name = "cloudflare" as const;

  constructor(
    private readonly token: string,
    /** null: whichever account the token reaches. */
    private readonly accountId: string | null,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async request(path: string, init?: RequestInit) {
    let response: Response;
    try {
      response = await this.fetchImpl(`${CLOUDFLARE_API}${path}`, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          authorization: `Bearer ${this.token}`,
          "content-type": "application/json",
          ...init?.headers,
        },
      });
    } catch {
      throw new DnsProviderError("TEMPORARY", true);
    }
    if (!response.ok) {
      if (await isUnknownToken(response)) throw new DnsProviderError("INVALID_CREDENTIAL", false);
      throw providerError(response.status);
    }
    return response.json().catch(() => {
      throw new DnsProviderError("REJECTED", false);
    });
  }

  /** The zone holding a domain, asked for by name: the longest match wins. */
  private async findZoneByName(domain: string) {
    const labels = domain.split(".");
    for (let index = 0; index < labels.length - 1; index += 1) {
      const name = labels.slice(index).join(".");
      const query = new URLSearchParams({ name, status: "active" });
      const body = zoneListSchema.safeParse(await this.request(`/zones?${query}`));
      if (!body.success) throw new DnsProviderError("REJECTED", false);
      const zone = body.data.result.find((candidate) => normalizeName(candidate.name) === name);
      if (zone) return zone;
    }
    throw new DnsProviderError("ZONE_NOT_FOUND", false);
  }

  /** Throws unless the token reaches the domain's zone and its DNS records; changes nothing. */
  async checkAccess(domainName: string) {
    const zone = await this.resolveZone(domainName);
    await this.listRecords(zone.id, normalizeName(domainName));
  }

  /** Throws unless the token reaches some zone; changes nothing. */
  async checkToken() {
    const body = zoneListSchema.safeParse(await this.request("/zones?per_page=5&status=active"));
    if (!body.success) throw new DnsProviderError("REJECTED", false);
    const zone = body.data.result[0];
    if (!zone) throw new DnsProviderError("ZONE_NOT_FOUND", false);
    await this.listRecords(zone.id, zone.name);
  }

  private async resolveZone(domainName: string) {
    const domain = normalizeName(domainName);
    if (this.accountId === null) return this.findZoneByName(domain);
    const zones: Array<z.infer<typeof zoneListSchema>["result"][number]> = [];
    for (let page = 1; page <= 20; page += 1) {
      const query = new URLSearchParams({
        "account.id": this.accountId,
        page: String(page),
        per_page: "50",
        status: "active",
      });
      const body = zoneListSchema.safeParse(
        await this.request(`/zones?${query}`),
      );
      if (!body.success) throw new DnsProviderError("REJECTED", false);
      zones.push(
        ...body.data.result.filter(
          (zone) => zone.account.id === this.accountId,
        ),
      );
      if (!body.data.result_info || page >= body.data.result_info.total_pages) {
        break;
      }
      if (page === 20) throw new DnsProviderError("REJECTED", false);
    }
    const candidates = zones
      .filter(
        (zone) => domain === zone.name || domain.endsWith(`.${zone.name}`),
      )
      .sort((left, right) => right.name.length - left.name.length);
    if (!candidates[0]) throw new DnsProviderError("ZONE_NOT_FOUND", false);
    return candidates[0];
  }

  private async listRecords(zoneId: string, name: string) {
    const query = new URLSearchParams({ name, match: "all", per_page: "100" });
    const body = dnsRecordListSchema.safeParse(
      await this.request(`/zones/${zoneId}/dns_records?${query}`),
    );
    if (!body.success) throw new DnsProviderError("REJECTED", false);
    return body.data.result;
  }

  /**
   * The domain's DMARC record: added when there is none, and raised from
   * `p=none` to the asked policy with its other tags kept. A stricter
   * record is already right. A record Batmail can't safely read or write
   * (two of them, no valid policy, a CNAME handing DMARC to a service, a
   * delegated name) is left out of the plan: Deliverability reports it.
   */
  private planDmarc(desired: ProviderDnsRecord, completeName: string, existing: CloudflareRecord[]): PlannedRecord | null {
    if (existing.some((record) => record.type === "CNAME" || record.type === "NS")) return null;
    const dmarc = existing.filter((record) => record.type === "TXT" && isDmarcValue(normalizeContent("TXT", record.content)));
    if (dmarc.length > 1) return null;
    const live = dmarc[0];
    if (!live) {
      return { action: "CREATE", type: "TXT", name: completeName, content: desired.value, priority: null };
    }
    if (normalizeContent("TXT", live.content) === normalizeContent("TXT", desired.value)) {
      return { action: "UNCHANGED", type: "TXT", name: completeName, content: live.content, priority: null, existingId: live.id };
    }
    const policy = dmarcPolicy(normalizeContent("TXT", live.content));
    if (policy === "quarantine" || policy === "reject") {
      return { action: "UNCHANGED", type: "TXT", name: completeName, content: live.content, priority: null, existingId: live.id };
    }
    const raised = policy === "none" ? dmarcWith(normalizeContent("TXT", live.content), desired.value) : null;
    if (!raised) return null;
    const quoted = live.content.trim().startsWith('"');
    return {
      action: "UPDATE",
      type: "TXT",
      name: completeName,
      content: quoted ? `"${raised}"` : raised,
      priority: null,
      existingId: live.id,
      before: { content: live.content, priority: null },
    };
  }

  private planRecord(
    desired: ProviderDnsRecord,
    completeName: string,
    zoneName: string,
    existing: CloudflareRecord[],
  ): PlannedRecord | null {
    if (desired.type === "TXT" && isDmarcValue(desired.value)) {
      return this.planDmarc(desired, completeName, existing);
    }
    const sameType = existing.filter((record) => record.type === desired.type);
    // An SPF record is one per name: the provider's part is merged into the
    // one there, never added as a second record. Two already there
    // is the owner's to fix first.
    if (desired.type === "TXT" && isSpfValue(desired.value)) {
      const spf = sameType.filter((record) => isSpfValue(normalizeContent("TXT", record.content)));
      if (spf.length > 1) {
        return { action: "CONFLICT", type: desired.type, name: completeName, content: desired.value, priority: null };
      }
      if (spf.length === 1) {
        const live = spf[0]!;
        const merged = spfWith(normalizeContent("TXT", live.content), desired.value);
        if (!merged) {
          return { action: "UNCHANGED", type: "TXT", name: completeName, content: live.content, priority: null, existingId: live.id };
        }
        const quoted = live.content.trim().startsWith('"');
        return {
          action: "UPDATE",
          type: "TXT",
          name: completeName,
          content: quoted ? `"${merged.content}"` : merged.content,
          priority: null,
          existingId: live.id,
          before: { content: live.content, priority: null },
        };
      }
    }
    const matching = sameType.find(
      (record) =>
        normalizeContent(record.type, record.content) ===
        normalizeContent(desired.type, desired.value),
    );
    if (matching) {
      const priorityChanged =
        desired.type === "MX" &&
        (matching.priority ?? null) !== (desired.priority ?? null);
      // A provider's CNAME must resolve to its target, so Cloudflare's proxy
      // has to be off. A proxied one is never changed for the owner: it is a
      // conflict to turn off in Cloudflare, so a stale preview can't lead to
      // a write the owner didn't see.
      if (desired.type === "CNAME" && matching.proxied === true) {
        return {
          action: "CONFLICT",
          type: desired.type,
          name: completeName,
          content: desired.value,
          priority: desired.priority,
        };
      }
      return {
        action: priorityChanged ? "UPDATE" : "UNCHANGED",
        type: desired.type,
        name: completeName,
        // What the record holds, as Cloudflare has it.
        content: matching.content,
        priority: priorityChanged ? desired.priority : (matching.priority ?? null),
        existingId: matching.id,
        ...(priorityChanged ? { before: { content: matching.content, priority: matching.priority ?? null } } : {}),
      };
    }
    // A CNAME owns its name: one is added only where nothing else exists,
    // and an existing CNAME is never replaced. Likewise a CNAME or NS blocks
    // an MX or TXT beside it, except at the zone apex: Cloudflare flattens an
    // apex CNAME (a site on Vercel or Netlify) and serves the apex NS itself,
    // and MX and TXT records sit beside them there.
    const atApex = completeName === normalizeName(zoneName);
    const blocked =
      desired.type === "CNAME"
        ? existing.length > 0
        : !atApex &&
          existing.some((record) => record.type === "CNAME" || record.type === "NS");
    return {
      action: blocked ? "CONFLICT" : "CREATE",
      type: desired.type,
      name: completeName,
      content: desired.value,
      priority: desired.priority,
    };
  }

  private async buildPlan(
    domainName: string,
    records: readonly ProviderDnsRecord[],
  ) {
    const zone = await this.resolveZone(domainName);
    const planned = await Promise.all(
      desiredRecords(records).map(async (record) => {
        const name = recordFqdn(record.name, domainName, zone.name);
        const existing = await this.listRecords(zone.id, name);
        return this.planRecord(record, name, zone.name, existing);
      }),
    );
    return { zone, planned: planned.filter((record): record is PlannedRecord => record !== null) };
  }

  async preview(
    domainName: string,
    records: readonly ProviderDnsRecord[],
  ): Promise<DnsReconciliationPlan> {
    const { zone, planned } = await this.buildPlan(domainName, records);
    return {
      provider: this.name,
      zoneName: zone.name,
      records: planned.map(publicRecordPlan),
    };
  }

  async reconcile(
    domainName: string,
    records: readonly ProviderDnsRecord[],
    remember: (change: DnsRecordChange) => Promise<void> = async () => {},
  ): Promise<DnsReconciliationPlan> {
    const { zone, planned } = await this.buildPlan(domainName, records);
    if (planned.some((record) => record.action === "CONFLICT")) {
      throw new DnsProviderError("CONFLICT", false);
    }
    for (const record of planned) {
      const change = {
        zoneId: zone.id,
        type: record.type,
        name: record.name,
        contentSet: record.content,
        prioritySet: record.type === "MX" ? (record.priority ?? 0) : null,
      };
      if (record.action === "UNCHANGED") {
        // Already right: the owner's, or an earlier write's. Never undone.
        await remember({ ...change, action: "ADOPTED", recordId: record.existingId!, contentBefore: null, priorityBefore: null });
        continue;
      }
      if (record.existingId) {
        // Only what needs to change, so the owner's TTL, proxy and comment stay.
        const body = dnsMutationSchema.safeParse(
          await this.request(`/zones/${zone.id}/dns_records/${record.existingId}`, {
            method: "PATCH",
            body: JSON.stringify({
              content: record.content,
              ...(record.type === "MX" ? { priority: record.priority ?? 0 } : {}),
            }),
          }),
        );
        if (!body.success) throw new DnsProviderError("REJECTED", false);
        await remember({
          ...change,
          action: "MODIFIED",
          recordId: record.existingId,
          contentBefore: record.before?.content ?? body.data.result.content,
          priorityBefore: record.type === "MX" ? (record.before?.priority ?? null) : null,
        });
        continue;
      }
      const payload = {
        type: record.type,
        name: record.name,
        content: record.content,
        ttl: 1,
        proxied: false,
        ...(record.type === "MX" ? { priority: record.priority ?? 0 } : {}),
        comment: `Managed by Batmail for ${normalizeName(domainName)}`,
      };
      const body = dnsMutationSchema.safeParse(
        await this.request(`/zones/${zone.id}/dns_records`, { method: "POST", body: JSON.stringify(payload) }),
      );
      if (!body.success) throw new DnsProviderError("REJECTED", false);
      await remember({ ...change, action: "CREATED", recordId: body.data.result.id, contentBefore: null, priorityBefore: null });
    }
    return {
      provider: this.name,
      zoneName: zone.name,
      records: planned.map(publicRecordPlan),
    };
  }

  /**
   * Plans undoing what batmail did to these records, newest change
   * first, so changes stacked on one record come off in turn. A record is
   * read by its id: deleted only if batmail created it, put back only if
   * it changed it, and each only while it is exactly as batmail left it
   * and no domain in use (`protect`) needs it. Nothing else is touched.
   */
  private async buildUndo(
    domainName: string,
    changes: readonly UndoableDnsChange[],
    protect: readonly ProtectedDnsRecord[],
  ) {
    let zone: Awaited<ReturnType<CloudflareDnsProvider["resolveZone"]>> | null = null;
    try {
      zone = await this.resolveZone(domainName);
    } catch (error) {
      if (!(error instanceof DnsProviderError && error.code === "ZONE_NOT_FOUND")) throw error;
    }
    const guarded = zone
      ? protect
          .filter((record) => inZone(record.domainName, zone!.name))
          .map((record) => ({
            type: record.type,
            name: recordFqdn(record.name, record.domainName, zone!.name),
            content: normalizeContent(record.type, record.value),
            priority: record.priority ?? null,
          }))
      : [];
    const needs = (type: string, name: string, content: string, priority: number | null) =>
      guarded.some(
        (record) =>
          record.type === type &&
          record.name === name &&
          record.content === normalizeContent(type, content) &&
          samePriority(type, record.priority, priority),
      );
    const neededSpfTerms = (name: string) =>
      new Set(
        guarded
          .filter((record) => record.type === "TXT" && record.name === name && isSpfValue(record.content))
          .flatMap((record) => spfMechanisms(record.content).map((term) => term.toLowerCase())),
      );

    const live = new Map<string, CloudflareRecord[]>();
    const steps: DnsUndoStep[] = [];
    for (const change of changes) {
      const name = normalizeName(change.name);
      const base = { id: change.id, type: change.type, name, content: change.contentSet, priority: change.prioritySet };
      if (!zone || zone.id !== change.zoneId) {
        steps.push({ ...base, action: "UNREACHABLE" });
        continue;
      }
      if (!live.has(name)) live.set(name, await this.listRecords(zone.id, name));
      const here = live.get(name)!;
      const record = here.find((candidate) => candidate.id === change.recordId);
      if (!record) {
        steps.push({ ...base, action: "GONE" });
        continue;
      }
      const now = { ...base, content: record.content, priority: record.priority ?? null };
      const asLeft =
        record.type === change.type &&
        normalizeContent(record.type, record.content) === normalizeContent(change.type, change.contentSet) &&
        (change.type !== "MX" || (record.priority ?? null) === change.prioritySet);
      if (!asLeft) {
        steps.push({ ...now, action: "CHANGED" });
        continue;
      }
      const spf = change.type === "TXT" && isSpfValue(normalizeContent("TXT", change.contentSet));
      if (change.action === "CREATED") {
        const needed = spf
          ? spfMechanisms(normalizeContent("TXT", change.contentSet)).some((term) =>
              neededSpfTerms(name).has(term.toLowerCase()),
            ) || needs(change.type, name, change.contentSet, change.prioritySet)
          : needs(change.type, name, change.contentSet, change.prioritySet);
        if (needed) {
          steps.push({ ...now, action: "NEEDED" });
          continue;
        }
        steps.push({ ...now, action: "DELETE" });
        here.splice(here.indexOf(record), 1);
        continue;
      }
      const before = change.contentBefore!;
      const removes = spf ? spfAdded(normalizeContent("TXT", before), normalizeContent("TXT", change.contentSet)) : undefined;
      const needed = spf
        ? removes!.some((term) => neededSpfTerms(name).has(term.toLowerCase()))
        : needs(change.type, name, change.contentSet, change.prioritySet);
      if (needed) {
        steps.push({ ...now, action: "NEEDED" });
        continue;
      }
      steps.push({
        ...now,
        action: "REVERT",
        newContent: before,
        newPriority: change.type === "MX" ? change.priorityBefore : null,
        ...(removes ? { removes } : {}),
      });
      // An older change to the same record sees it as put back.
      record.content = before;
      if (change.type === "MX") record.priority = change.priorityBefore;
    }
    return { zone, steps };
  }

  async planUndo(
    domainName: string,
    changes: readonly UndoableDnsChange[],
    protect: readonly ProtectedDnsRecord[] = [],
  ): Promise<DnsUndoPlan> {
    const { zone, steps } = await this.buildUndo(domainName, changes, protect);
    return { provider: this.name, zoneName: zone?.name ?? null, steps };
  }

  async applyUndo(
    domainName: string,
    changes: readonly UndoableDnsChange[],
    protect: readonly ProtectedDnsRecord[] = [],
  ): Promise<DnsUndoPlan> {
    const { zone, steps } = await this.buildUndo(domainName, changes, protect);
    const byId = new Map(changes.map((change) => [change.id, change]));
    for (const step of steps) {
      if (step.action === "GONE") {
        step.done = true;
        continue;
      }
      if (!zone || (step.action !== "DELETE" && step.action !== "REVERT")) continue;
      const change = byId.get(step.id)!;
      const path = `/zones/${zone.id}/dns_records/${change.recordId}`;
      if (step.action === "DELETE") {
        try {
          const body = dnsDeleteSchema.safeParse(await this.request(path, { method: "DELETE" }));
          if (!body.success) throw new DnsProviderError("REJECTED", false);
        } catch (error) {
          // Already gone counts as done.
          if (!(error instanceof DnsProviderError && error.code === "REJECTED" && (await this.gone(zone.id, change.recordId)))) {
            throw error;
          }
        }
        step.done = true;
        continue;
      }
      const body = dnsMutationSchema.safeParse(
        await this.request(path, {
          method: "PATCH",
          body: JSON.stringify({
            content: step.newContent,
            ...(change.type === "MX" ? { priority: step.newPriority ?? 0 } : {}),
          }),
        }),
      );
      if (!body.success) throw new DnsProviderError("REJECTED", false);
      step.done = true;
    }
    return { provider: this.name, zoneName: zone?.name ?? null, steps };
  }

  private async gone(zoneId: string, id: string) {
    try {
      await this.request(`/zones/${zoneId}/dns_records/${id}`);
      return false;
    } catch (error) {
      if (error instanceof DnsProviderError && error.code === "REJECTED") return true;
      throw error;
    }
  }
}
