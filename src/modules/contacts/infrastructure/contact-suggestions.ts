import { Prisma } from "@/generated/prisma/client";
import type { RequestContext } from "@/platform/context";
import { prisma } from "@/platform/db/prisma";
import { likeContains } from "@/modules/search";

export type ContactSuggestion = {
  address: string;
  name: string | null;
  /** Mail you sent them and they sent you, across your addresses in use. */
  sentCount: number;
  receivedCount: number;
};

export const MAX_SUGGESTIONS = 8;

function likePrefix(value: string) {
  return `${value.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}

/**
 * Autocomplete for the To, Cc and Bcc fields: people your addresses in
 * use have mailed and been mailed by. The address's own start or any word of
 * the name ranks first; then people you have written to, then how often and
 * how lately. An archived or deleted domain's people aren't suggested.
 */
export async function suggestContacts(ctx: RequestContext, input: {
  query: string;
  exclude?: string[];
  limit?: number;
}): Promise<ContactSuggestion[]> {
  const query = input.query.trim().toLowerCase().slice(0, 100);
  if (!query) return [];
  const limit = Math.min(Math.max(input.limit ?? MAX_SUGGESTIONS, 1), 20);
  const exclude = (input.exclude ?? []).map((value) => value.trim().toLowerCase()).filter(Boolean).slice(0, 300);
  const prefix = likePrefix(query);
  const wordPrefix = `% ${prefix}`;
  const anywhere = likeContains(query);
  const rows = await prisma.$queryRaw<
    Array<{ address: string; name: string | null; sent: bigint; received: bigint }>
  >(Prisma.sql`
    SELECT
      (array_agg(c.address ORDER BY c.updated_at DESC))[1] AS address,
      (array_agg(c.display_name ORDER BY c.updated_at DESC) FILTER (WHERE c.display_name IS NOT NULL))[1] AS name,
      sum(c.sent_count) AS sent,
      sum(c.received_count) AS received
    FROM public.contacts c
    JOIN public.accounts a ON a.id = c.account_id
    JOIN public.domains d ON d.id = a.domain_id
    WHERE a.archived_at IS NULL AND a.deleted_at IS NULL AND d.lifecycle = 'ACTIVE'
      AND (c.normalized_address LIKE ${anywhere} ESCAPE '\\'
        OR lower(coalesce(c.display_name, '')) LIKE ${anywhere} ESCAPE '\\')
      ${exclude.length > 0 ? Prisma.sql`AND c.normalized_address NOT IN (${Prisma.join(exclude)})` : Prisma.empty}
    GROUP BY c.normalized_address
    ORDER BY
      bool_or(c.normalized_address LIKE ${prefix} ESCAPE '\\'
        OR lower(coalesce(c.display_name, '')) LIKE ${prefix} ESCAPE '\\'
        OR lower(coalesce(c.display_name, '')) LIKE ${wordPrefix} ESCAPE '\\') DESC,
      (sum(c.sent_count) > 0) DESC,
      sum(c.sent_count) * 3 + sum(c.received_count) DESC,
      greatest(max(c.last_sent_at), max(c.last_received_at)) DESC NULLS LAST,
      c.normalized_address
    LIMIT ${limit}
  `);
  return rows.map((row) => ({
    address: row.address,
    name: row.name,
    sentCount: Number(row.sent),
    receivedCount: Number(row.received),
  }));
}
