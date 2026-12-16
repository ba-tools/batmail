import { Resolver } from "node:dns/promises";
import type { DnsLookup, LookupResult } from "@/modules/domains/domain/auth-health";

/** Answers that mean "nothing here", not "no answer". */
const EMPTY_CODES = new Set(["ENODATA", "ENOTFOUND", "NXDOMAIN"]);

/** At most 64 names are looked up per check, each within 2.5 s and two tries. */
const MAX_LOOKUPS = 64;

/**
 * DNS through the system's resolver, bounded so a check can't hang:
 * each answer times out, and one check makes at most `MAX_LOOKUPS` queries.
 */
export function systemDns(): DnsLookup {
  const resolver = new Resolver({ timeout: 2_500, tries: 2 });
  let made = 0;
  async function lookup(run: () => Promise<string[]>): Promise<LookupResult> {
    made += 1;
    if (made > MAX_LOOKUPS) return { ok: false };
    try {
      return { ok: true, values: await run() };
    } catch (error) {
      const code = (error as { code?: string }).code;
      return code && EMPTY_CODES.has(code) ? { ok: true, values: [] } : { ok: false };
    }
  }
  return {
    txt: (name) => lookup(async () => (await resolver.resolveTxt(name)).map((parts) => parts.join(""))),
    cname: (name) => lookup(() => resolver.resolveCname(name)),
  };
}
