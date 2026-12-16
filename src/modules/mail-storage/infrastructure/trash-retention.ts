import { Prisma } from "@/generated/prisma/client";
import type { RequestContext } from "@/platform/context";
import { prisma } from "@/platform/db/prisma";
import { appendAuditEvent } from "@/platform/audit/infrastructure/audit-events";
import { publish } from "@/platform/live-updates";
import { enqueueJob } from "@/platform/jobs/infrastructure/job-queue";
import { requestPurgeIfUnreferenced } from "@/modules/mailbox";
import {
  isTrashRetentionDays,
  trashPurgeCutoff,
  type TrashRetentionDays,
} from "@/modules/mail-storage/domain/trash-retention";

const POLICY_ID = 1;
/** Copies purged per transaction, so a large Trash never holds locks for long. */
const PURGE_BATCH = 200;

export type TrashRetention = {
  /** Days Trash keeps mail; null when automatic purge is off (the default). */
  trashRetentionDays: TrashRetentionDays | null;
  updatedAt: Date | null;
};

export class TrashRetentionError extends Error {
  constructor(public readonly code: "RETENTION_DAYS_INVALID") {
    super(code);
    this.name = "TrashRetentionError";
  }
}

export async function getTrashRetention(_ctx: RequestContext): Promise<TrashRetention> {
  const row = await prisma.mailRetentionPolicy.findUnique({ where: { id: POLICY_ID } });
  const days = row?.trashRetentionDays ?? null;
  return {
    trashRetentionDays: isTrashRetentionDays(days) ? days : null,
    updatedAt: row?.updatedAt ?? null,
  };
}

/** Sets, changes or turns off the policy (null), audited, and tells open browsers. */
export async function setTrashRetention(
  ctx: RequestContext,
  input: { trashRetentionDays: number | null },
): Promise<TrashRetention> {
  const days = input.trashRetentionDays;
  if (days !== null && !isTrashRetentionDays(days)) {
    throw new TrashRetentionError("RETENTION_DAYS_INVALID");
  }
  return prisma.$transaction(async (transaction) => {
    const before = await transaction.mailRetentionPolicy.findUnique({ where: { id: POLICY_ID } });
    const row = await transaction.mailRetentionPolicy.upsert({
      where: { id: POLICY_ID },
      create: { id: POLICY_ID, trashRetentionDays: days },
      update: { trashRetentionDays: days },
    });
    await appendAuditEvent(transaction, ctx, {
      action: days === null ? "settings.trash_retention.off" : "settings.trash_retention.set",
      targetType: "mail_retention_policy",
      safeMetadata: {
        ...(days === null ? {} : { retentionDays: days }),
        ...(before?.trashRetentionDays ? { previousRetentionDays: before.trashRetentionDays } : {}),
      },
      recovery: { reversible: true },
    });
    await publish("settings", transaction);
    return { trashRetentionDays: days as TrashRetentionDays | null, updatedAt: row.updatedAt };
  });
}

/**
 * Stages the worker's purge of expired Trash, once a day, only while a
 * policy is set and something has outlived it. Returns whether a job was
 * staged.
 */
export async function scheduleTrashRetentionPurge(ctx: RequestContext, now = new Date()) {
  const policy = await getTrashRetention(ctx);
  if (!policy.trashRetentionDays) return false;
  const due = await countExpiredTrash(policy.trashRetentionDays, now, 1);
  if (due === 0) return false;
  await enqueueJob(prisma, ctx, {
    queue: "maintenance",
    type: "mail.purge_expired_trash",
    payload: {},
    idempotencyKey: `trash-retention:${now.toISOString().slice(0, 10)}`,
    maxAttempts: 5,
  });
  return true;
}

async function countExpiredTrash(days: TrashRetentionDays, now: Date, limit: number) {
  const cutoff = trashPurgeCutoff(now, days);
  const rows = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT mi.id
    FROM public.mailbox_items mi
    JOIN public.accounts a ON a.id = mi.account_id
    JOIN public.domains d ON d.id = a.domain_id
    WHERE mi.folder = 'TRASH' AND mi.purged_at IS NULL AND mi.trashed_at <= ${cutoff}
      AND a.archived_at IS NULL AND d.lifecycle = 'ACTIVE'
    LIMIT ${limit}
  `;
  return rows.length;
}

/**
 * The worker's purge of Trash that outlived the policy. Each copy is purged
 * on its own, as if the owner deleted it permanently: a message's content
 * and stored files go only when no mailbox holds it any more, then are
 * scrubbed by the purge job. An archived mailbox's Trash is history and is
 * left alone, as Empty Trash does. Reads the policy again first, so turning
 * it off stops a purge already scheduled.
 */
export async function purgeExpiredTrash(
  ctx: RequestContext,
  input: { now?: Date; batchSize?: number } = {},
) {
  const now = input.now ?? new Date();
  const policy = await getTrashRetention(ctx);
  if (!policy.trashRetentionDays) return { purged: 0, messagesReleased: 0 };
  const cutoff = trashPurgeCutoff(now, policy.trashRetentionDays);
  const batchSize = input.batchSize ?? PURGE_BATCH;
  let purged = 0;
  let messagesReleased = 0;
  for (;;) {
    const batch = await prisma.$transaction(async (transaction) => {
      // A copy restored, or purged by the owner, meanwhile is skipped: the
      // conditions are checked again on the locked row.
      const items = await transaction.$queryRaw<Array<{ id: string; messageId: string }>>(Prisma.sql`
        WITH due AS (
          SELECT mi.id
          FROM public.mailbox_items mi
          JOIN public.accounts a ON a.id = mi.account_id
          JOIN public.domains d ON d.id = a.domain_id
          WHERE mi.folder = 'TRASH' AND mi.purged_at IS NULL AND mi.trashed_at <= ${cutoff}
            AND a.archived_at IS NULL AND d.lifecycle = 'ACTIVE'
          ORDER BY mi.trashed_at
          LIMIT ${batchSize}
          FOR UPDATE OF mi SKIP LOCKED
        )
        UPDATE public.mailbox_items AS item
        SET purged_at = ${now}, updated_at = ${now}
        FROM due
        WHERE item.id = due.id AND item.folder = 'TRASH' AND item.purged_at IS NULL
        RETURNING item.id, item.message_id AS "messageId"
      `);
      if (items.length === 0) return null;
      let released = 0;
      for (const messageId of [...new Set(items.map((item) => item.messageId))]) {
        if (await requestPurgeIfUnreferenced(transaction, ctx, { messageId, now })) released += 1;
      }
      await appendAuditEvent(transaction, ctx, {
        action: "mail.trash.retention_purge",
        targetType: "mailbox",
        safeMetadata: {
          retentionDays: policy.trashRetentionDays!,
          affectedCount: items.length,
          messageCount: released,
        },
        recovery: { reversible: false },
      });
      return { purged: items.length, released };
    });
    if (!batch) break;
    purged += batch.purged;
    messagesReleased += batch.released;
    if (batch.purged < batchSize) break;
  }
  return { purged, messagesReleased };
}
