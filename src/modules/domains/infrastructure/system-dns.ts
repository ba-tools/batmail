import { Resolver } from "node:dns/promises";
import type { DnsLookup, LookupResult } from "@/modules/domains/domain/auth-health";

/** Answers that mean "nothing here", not "no answer". */
const EMPTY_CODES = new Set(["ENODATA", "ENOTFOUND", "NXDOMAIN"]);

/** At most 64 names are looked up per check, each within 2.5 s and two tries. */
const MAX_LOOKUPS = 64;
const RESOLVER_OPTIONS = { timeout: 2_500, tries: 2 };

/** The calls a check makes, on whichever resolver answers them. */
export type Queries = {
  resolveTxt(name: string): Promise<string[][]>;
  resolveCname(name: string): Promise<string[]>;
};

function bounded(budget: { made: number }) {
  return async (run: () => Promise<string[]>): Promise<LookupResult> => {
    budget.made += 1;
    if (budget.made > MAX_LOOKUPS) return { ok: false };
    try {
      return { ok: true, values: await run() };
    } catch (error) {
      const code = (error as { code?: string }).code;
      return code && EMPTY_CODES.has(code) ? { ok: true, values: [] } : { ok: false };
    }
  };
}

function lookupsOn(resolver: Queries, lookup: ReturnType<typeof bounded>): DnsLookup {
  return {
    txt: (name) => lookup(async () => (await resolver.resolveTxt(name)).map((parts) => parts.join(""))),
    cname: (name) => lookup(() => resolver.resolveCname(name)),
  };
}

/**
 * DNS through the system's resolver, bounded so a check can't hang:
 * each answer times out, and one check makes at most `MAX_LOOKUPS` queries.
 */
export function systemDns(): DnsLookup {
  return lookupsOn(new Resolver(RESOLVER_OPTIONS), bounded({ made: 0 }));
}

function plainName(name: string) {
  return name.trim().toLowerCase().replace(/\.$/, "");
}

/** A resolver that asks the zone's own nameservers; null when they can't be found. */
async function zoneResolver(zone: string): Promise<Queries | null> {
  try {
    const system = new Resolver(RESOLVER_OPTIONS);
    const hosts = (await system.resolveNs(zone)).slice(0, 4);
    const addresses = (await Promise.all(hosts.map((host) => system.resolve4(host).catch(() => [])))).flat();
    if (addresses.length === 0) return null;
    const resolver = new Resolver(RESOLVER_OPTIONS);
    resolver.setServers(addresses.slice(0, 4));
    return resolver;
  } catch {
    return null;
  }
}

/**
 * DNS that asks a zone's own nameservers about names inside it, so a
 * check made right after Batmail wrote records sees them: the system's
 * resolver can keep the old answer for minutes. Everything else, and any
 * name the nameservers don't answer or hold nothing for (a CNAME they
 * hand on, for one), goes to the system's resolver. Bounded as `systemDns`.
 */
export function zoneDns(
  zone: string,
  resolvers: { system?: Queries; nameservers?: (zone: string) => Promise<Queries | null> } = {},
): DnsLookup {
  const apex = plainName(zone);
  const lookup = bounded({ made: 0 });
  const system = lookupsOn(resolvers.system ?? new Resolver(RESOLVER_OPTIONS), lookup);
  const findNameservers = resolvers.nameservers ?? zoneResolver;
  let nameservers: Promise<Queries | null> | null = null;
  const inside = (name: string) => {
    const plain = plainName(name);
    return plain === apex || plain.endsWith(`.${apex}`);
  };
  async function ask(name: string, kind: keyof DnsLookup) {
    if (inside(name)) {
      nameservers ??= findNameservers(apex);
      const resolver = await nameservers;
      if (resolver) {
        const answer = await lookupsOn(resolver, lookup)[kind](name);
        if (answer.ok && answer.values.length > 0) return answer;
      }
    }
    return system[kind](name);
  }
  return {
    txt: (name) => ask(name, "txt"),
    cname: (name) => ask(name, "cname"),
  };
}
