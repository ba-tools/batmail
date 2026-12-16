import { Resolver } from "node:dns/promises";
import type { LookupResult } from "@/modules/domains/domain/auth-health";
import { judgeAnswers, recordNames, type RecordResult, type WantedRecord } from "@/modules/domains/domain/dns-check";

/** Answers that mean "nothing here", not "no answer". */
const EMPTY_CODES = new Set(["ENODATA", "ENOTFOUND", "NXDOMAIN"]);
const MAX_RECORDS = 32;
const MAX_NAMESERVERS = 4;

function newResolver() {
  return new Resolver({ timeout: 2_500, tries: 2 });
}

async function ask(resolver: Resolver | null, type: string, name: string): Promise<LookupResult> {
  if (!resolver) return { ok: false };
  try {
    if (type === "TXT") return { ok: true, values: (await resolver.resolveTxt(name)).map((parts) => parts.join("")) };
    if (type === "CNAME") return { ok: true, values: await resolver.resolveCname(name) };
    if (type === "MX") return { ok: true, values: (await resolver.resolveMx(name)).map((entry) => entry.exchange) };
    return { ok: false };
  } catch (error) {
    const code = (error as { code?: string }).code;
    return code && EMPTY_CODES.has(code) ? { ok: true, values: [] } : { ok: false };
  }
}

/** The zone a domain is in and the names of that zone's nameservers. */
async function findNameservers(domain: string, system: Resolver) {
  const labels = domain.split(".");
  for (let index = 0; index < labels.length - 1; index += 1) {
    const zone = labels.slice(index).join(".");
    const hosts = await system.resolveNs(zone).catch(() => []);
    if (hosts.length > 0) return { zone, hosts };
  }
  return { zone: domain, hosts: [] as string[] };
}

/** Cloudflare when the domain's own nameservers are Cloudflare's. Never throws. */
export async function findDnsHost(domainName: string): Promise<"cloudflare" | null> {
  const domain = domainName.trim().toLowerCase().replace(/\.$/, "");
  const { hosts } = await findNameservers(domain, newResolver());
  return hosts.some((host) => /\.ns\.cloudflare\.com\.?$/i.test(host)) ? "cloudflare" : null;
}

/**
 * The zone a domain is in and a resolver that asks that zone's own
 * nameservers: public resolvers can repeat an old "not there" for a while
 * after a record is added.
 */
async function openZone(domain: string, system: Resolver) {
  const { zone, hosts } = await findNameservers(domain, system);
  const addresses = (
    await Promise.all(hosts.slice(0, MAX_NAMESERVERS).map((host) => system.resolve4(host).catch(() => [])))
  ).flatMap((found) => found.slice(0, 1));
  if (addresses.length === 0) return { zone, direct: null };
  const direct = newResolver();
  direct.setServers(addresses);
  return { zone, direct };
}

/** Looks each record up; null for one nothing answered about. Never throws. */
export async function lookUpRecords(
  domainName: string,
  records: readonly WantedRecord[],
): Promise<Array<RecordResult | null>> {
  const domain = domainName.trim().toLowerCase().replace(/\.$/, "");
  const system = newResolver();
  const { zone, direct } = await openZone(domain, system);
  return Promise.all(
    records.map(async (record, index) => {
      if (index >= MAX_RECORDS) return null;
      const type = record.type.toUpperCase();
      const answers = await Promise.all(
        recordNames(record.name, domain, zone).map(async (name) => {
          const [fromZone, fromSystem] = await Promise.all([ask(direct, type, name), ask(system, type, name)]);
          return { direct: fromZone, system: fromSystem };
        }),
      );
      return judgeAnswers(record, answers);
    }),
  );
}
