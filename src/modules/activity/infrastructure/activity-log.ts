import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/platform/db/prisma";
import type { RequestContext } from "@/platform/context";
import {
  activityMessageKey,
  CATEGORY_PREFIXES,
  categoryOf,
  type ActivityActorFilter,
  type ActivityCategory,
} from "@/modules/activity/domain/activity-catalog";

export type ActivityEntry = {
  id: string;
  at: string;
  /** The catalogue key under `admin.activity.event`. */
  messageKey: string;
  category: ActivityCategory | null;
  actor: "owner" | "worker" | "system";
  result: "succeeded" | "denied" | "failed";
  /** How many things the event changed (1 when it doesn't say). */
  count: number;
  /** The domain or address it concerned, when it was one of yours. */
  name: string | null;
};

function encodeCursor(createdAt: Date, id: string) {
  return Buffer.from(JSON.stringify({ at: createdAt.toISOString(), id })).toString("base64url");
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decodeCursor(value: string | null | undefined) {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as { at?: string; id?: string };
    const at = new Date(parsed.at ?? "");
    if (!parsed.id || !UUID.test(parsed.id) || Number.isNaN(at.getTime())) return null;
    return { at, id: parsed.id };
  } catch {
    return null;
  }
}

function countFrom(metadata: Prisma.JsonValue | null): number {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return 1;
  for (const key of ["affectedCount", "attachmentCount", "messageCount"]) {
    const value = (metadata as Record<string, unknown>)[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  }
  return 1;
}

function metadataId(metadata: Prisma.JsonValue | null, key: "domainId" | "accountId"): string | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const value = (metadata as Record<string, unknown>)[key];
  return typeof value === "string" && UUID.test(value) ? value : null;
}

/**
 * The audit log for the Activity screen, newest first: what happened, who
 * did it, whether it worked, how many things it changed, and the domain or
 * address it concerned. Never mail content: the log holds none.
 */
export async function listActivity(
  _ctx: RequestContext,
  input: {
    category?: ActivityCategory | null;
    who?: ActivityActorFilter | null;
    problemsOnly?: boolean;
    cursor?: string | null;
    limit: number;
  },
) {
  const limit = Math.min(100, Math.max(1, input.limit));
  const cursor = decodeCursor(input.cursor);
  const where: Prisma.AuditEventWhereInput = {
    AND: [
      input.category
        ? { OR: CATEGORY_PREFIXES[input.category].map((prefix) => ({ action: { startsWith: prefix } })) }
        : {},
      input.who === "you"
        ? { actorType: "OWNER" }
        : input.who === "batmail"
          ? { actorType: { in: ["WORKER", "SYSTEM"] } }
          : {},
      input.problemsOnly ? { result: { in: ["DENIED", "FAILED"] } } : {},
      cursor
        ? {
            OR: [
              { createdAt: { lt: cursor.at } },
              { createdAt: cursor.at, id: { lt: cursor.id } },
            ],
          }
        : {},
    ],
  };
  const rows = await prisma.auditEvent.findMany({
    where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit + 1,
    select: {
      id: true,
      createdAt: true,
      action: true,
      actorType: true,
      result: true,
      targetType: true,
      targetId: true,
      safeMetadata: true,
    },
  });
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;

  const domainIds = new Set<string>();
  const accountIds = new Set<string>();
  for (const row of page) {
    if (row.targetType === "domain" && row.targetId && UUID.test(row.targetId)) domainIds.add(row.targetId);
    if (row.targetType === "managed_address" && row.targetId && UUID.test(row.targetId)) {
      accountIds.add(row.targetId);
    }
    const domainId = metadataId(row.safeMetadata, "domainId");
    if (domainId) domainIds.add(domainId);
  }
  const [domains, accounts] = await Promise.all([
    domainIds.size
      ? prisma.domain.findMany({ where: { id: { in: [...domainIds] } }, select: { id: true, name: true } })
      : [],
    accountIds.size
      ? prisma.account.findMany({ where: { id: { in: [...accountIds] } }, select: { id: true, emailAddress: true } })
      : [],
  ]);
  const domainNames = new Map(domains.map((domain) => [domain.id, domain.name]));
  const addressNames = new Map(accounts.map((account) => [account.id, account.emailAddress]));

  const data: ActivityEntry[] = page.map((row) => {
    const name =
      row.targetType === "managed_address" && row.targetId
        ? (addressNames.get(row.targetId) ?? null)
        : row.targetType === "domain" && row.targetId
          ? (domainNames.get(row.targetId) ?? null)
          : (domainNames.get(metadataId(row.safeMetadata, "domainId") ?? "") ?? null);
    return {
      id: row.id,
      at: row.createdAt.toISOString(),
      messageKey: activityMessageKey(row.action),
      category: categoryOf(row.action),
      actor: row.actorType === "OWNER" ? "owner" : row.actorType === "WORKER" ? "worker" : "system",
      result: row.result === "DENIED" ? "denied" : row.result === "FAILED" ? "failed" : "succeeded",
      count: countFrom(row.safeMetadata),
      name,
    };
  });
  const last = page.at(-1);
  return {
    data,
    nextCursor: hasMore && last ? encodeCursor(last.createdAt, last.id) : null,
  };
}
