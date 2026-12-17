import type { RequestContext } from "@/platform/context";
import { prisma } from "@/platform/db/prisma";
import { enqueueJob } from "@/platform/jobs/infrastructure/job-queue";

export const JOB_CLEANUP_JOB = "jobs.cleanup";
const DAY_MS = 24 * 60 * 60 * 1000;

/** Once a day: the cleanup of jobs that finished long ago. */
export async function scheduleJobCleanup(ctx: RequestContext, now = new Date()) {
  await enqueueJob(prisma, ctx, {
    queue: "maintenance",
    type: JOB_CLEANUP_JOB,
    payload: {},
    idempotencyKey: `jobs-cleanup:${Math.floor(now.getTime() / DAY_MS)}`,
    runAt: now,
    maxAttempts: 3,
  });
  return 1;
}

/**
 * Deletes jobs that succeeded or were cancelled more than 14 days ago, and
 * those that gave up more than 90 days ago. The database decides the
 * cutoffs (`private.delete_finished_jobs`), the one way the worker may delete
 * jobs, so a waiting or running job is never removed. Returns how many went.
 */
export async function deleteFinishedJobs(_ctx: RequestContext): Promise<number> {
  const [{ removed }] = await prisma.$queryRaw<Array<{ removed: number }>>`
    SELECT private.delete_finished_jobs() AS removed
  `;
  return Number(removed);
}
