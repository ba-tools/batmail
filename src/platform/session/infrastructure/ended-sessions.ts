import type { RequestContext } from "@/platform/context";
import { prisma } from "@/platform/db/prisma";
import { enqueueJob } from "@/platform/jobs/infrastructure/job-queue";

export const SESSION_CLEANUP_JOB = "sessions.cleanup";
const DAY_MS = 24 * 60 * 60 * 1000;

/** Once a day: the cleanup of sessions that ended long ago. */
export async function scheduleSessionCleanup(ctx: RequestContext, now = new Date()) {
  await enqueueJob(prisma, ctx, {
    queue: "maintenance",
    type: SESSION_CLEANUP_JOB,
    payload: {},
    idempotencyKey: `sessions-cleanup:${Math.floor(now.getTime() / DAY_MS)}`,
    runAt: now,
    maxAttempts: 3,
  });
  return 1;
}

/**
 * Deletes sessions that expired or were signed out more than 30 days ago.
 * The database decides the cutoff (`private.delete_ended_sessions`), the one
 * thing the worker may do to sessions, so a live or recently ended session
 * is never removed. Returns how many went.
 */
export async function deleteEndedSessions(_ctx: RequestContext): Promise<number> {
  const [{ removed }] = await prisma.$queryRaw<Array<{ removed: number }>>`
    SELECT private.delete_ended_sessions() AS removed
  `;
  return Number(removed);
}
