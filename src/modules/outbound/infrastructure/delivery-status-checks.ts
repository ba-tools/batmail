import crypto from "node:crypto";
import type { RequestContext } from "@/platform/context";
import type { DeliveryStatus } from "@/generated/prisma/enums";
import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/platform/db/prisma";
import { enqueueJob } from "@/platform/jobs/infrastructure/job-queue";
import { logPrivateError } from "@/platform/telemetry/safe-logging";
import type { SendingProvider } from "@/platform/email-providers/capabilities";
import { MailProviderError } from "@/platform/email-providers/mail-provider";
import { resolveConnectionAdapter } from "@/modules/providers";
import { recordDeliveryEvent } from "@/modules/outbound/infrastructure/delivery-events";

export const DELIVERY_STATUS_JOB = "mail.check_delivery_statuses";

/** Providers whose record of a send says how it went (`deliveryEventFromRecord`). */
export const PROVIDERS_REPORTING_STATUS_ON_LOOK_UP = ["resend"] as const;

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * Still open: accepted, delayed, or delivered (a spam report comes after
 * delivery). Bounced, reported, failed and cancelled are final.
 */
const OPEN_STATUSES = ["ACCEPTED", "DELAYED", "DELIVERED"] as const satisfies readonly DeliveryStatus[];
/** How long after acceptance a send is still asked about. */
const WINDOW_MS = 4 * DAY_MS;
/** A delivered send is watched for a spam report for two days. */
const DELIVERED_WINDOW_MS = 2 * DAY_MS;
/** Looks per run, and the pause between them: the provider's rate limit is shared. */
const BATCH = 20;
const PAUSE_MS = 500;

/**
 * How long after the last look a send is asked again: often while it is
 * new, less as it ages. Most sends are delivered within seconds, so the
 * first look a minute in usually settles it.
 */
export function nextLookAfterMs(status: DeliveryStatus, ageMs: number) {
  if (status === "DELIVERED") return 6 * HOUR_MS;
  if (ageMs < 10 * MINUTE_MS) return MINUTE_MS;
  if (ageMs < HOUR_MS) return 5 * MINUTE_MS;
  if (ageMs < DAY_MS) return HOUR_MS;
  return 6 * HOUR_MS;
}

type Candidate = {
  status: DeliveryStatus;
  acceptedAt: Date | null;
  statusCheckedAt: Date | null;
};

/** True when this send is due another look now. */
export function isDueForLook(attempt: Candidate, now: Date) {
  if (!attempt.acceptedAt) return false;
  const age = now.getTime() - attempt.acceptedAt.getTime();
  const window = attempt.status === "DELIVERED" ? DELIVERED_WINDOW_MS : WINDOW_MS;
  if (age > window) return false;
  if (!attempt.statusCheckedAt) return true;
  return now.getTime() - attempt.statusCheckedAt.getTime() >= nextLookAfterMs(attempt.status, age);
}

function openSends(now: Date): Prisma.DeliveryAttemptWhereInput {
  return {
    provider: { in: [...PROVIDERS_REPORTING_STATUS_ON_LOOK_UP] },
    providerMessageId: { not: null },
    connectionId: { not: null },
    status: { in: [...OPEN_STATUSES] },
    acceptedAt: { gte: new Date(now.getTime() - WINDOW_MS) },
  };
}

/** Once per interval, while any sent email may still change: a run of looks. */
export async function scheduleDeliveryStatusChecks(ctx: RequestContext, intervalMs: number, now = new Date()) {
  const open = await prisma.deliveryAttempt.count({ where: openSends(now) });
  if (open === 0) return 0;
  await enqueueJob(prisma, ctx, {
    queue: "maintenance",
    type: DELIVERY_STATUS_JOB,
    payload: {},
    idempotencyKey: `delivery-status:${Math.floor(now.getTime() / intervalMs)}`,
    runAt: now,
    maxAttempts: 2,
  });
  return 1;
}

export type DeliveryStatusRun = { looked: number; changed: number; failed: number };

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Asks the provider how each due send went and records what changed, as
 * the event it amounts to: the same path a webhook's event takes, so the
 * status, the suppressed addresses and the history agree whichever way it
 * came. A look that fails is logged and ends the run (the provider may be
 * limiting us); the next run tries again.
 */
export async function checkDeliveryStatuses(ctx: RequestContext, options: {
  now?: Date;
  pauseMs?: number;
  /** Test seam: the sending side to use instead of the connection's. */
  sendingFor?: (connectionId: string) => Promise<SendingProvider | null>;
} = {}): Promise<DeliveryStatusRun> {
  const now = options.now ?? new Date();
  const pauseMs = options.pauseMs ?? PAUSE_MS;
  const candidates = await prisma.deliveryAttempt.findMany({
    where: openSends(now),
    select: {
      id: true,
      status: true,
      provider: true,
      providerMessageId: true,
      connectionId: true,
      acceptedAt: true,
      statusCheckedAt: true,
      message: { select: { sendingAccount: { select: { domainId: true } } } },
    },
    orderBy: { acceptedAt: "desc" },
  });
  // Never asked first, then the longest waiting.
  const due = candidates
    .filter((attempt) => isDueForLook(attempt, now))
    .sort((a, b) => (a.statusCheckedAt?.getTime() ?? 0) - (b.statusCheckedAt?.getTime() ?? 0))
    .slice(0, BATCH);

  const run: DeliveryStatusRun = { looked: 0, changed: 0, failed: 0 };
  const sendingByConnection = new Map<string, SendingProvider | null>();
  const sendingFor = options.sendingFor ?? (async (connectionId: string) => {
    try {
      return (await resolveConnectionAdapter(ctx, connectionId)).adapter.sending ?? null;
    } catch {
      return null;
    }
  });

  for (const [index, attempt] of due.entries()) {
    const connectionId = attempt.connectionId!;
    const providerMessageId = attempt.providerMessageId!;
    if (!sendingByConnection.has(connectionId)) {
      sendingByConnection.set(connectionId, await sendingFor(connectionId));
    }
    const sending = sendingByConnection.get(connectionId);
    if (!sending?.deliveryEventFromRecord) continue;
    if (index > 0 && pauseMs > 0) await wait(pauseMs);

    let record;
    try {
      record = await sending.lookUp(providerMessageId);
    } catch (error) {
      run.failed += 1;
      logPrivateError("delivery_status_look_failed", {
        provider: attempt.provider,
        errorCode: error instanceof MailProviderError ? error.code : "PROVIDER_LOOKUP_FAILED",
      });
      break;
    }
    run.looked += 1;
    await prisma.deliveryAttempt.updateMany({
      where: { id: attempt.id },
      data: { statusCheckedAt: now },
    });
    if (!record || record.providerMessageId !== providerMessageId) continue;
    const event = sending.deliveryEventFromRecord(record, now);
    const domainId = attempt.message.sendingAccount?.domainId;
    if (!event || event.status === attempt.status || !domainId) continue;
    await recordDeliveryEvent(ctx, {
      domainId,
      provider: sending.provider,
      event,
      payloadHash: crypto.createHash("sha256").update(event.providerEventId).digest("hex"),
    });
    run.changed += 1;
  }
  return run;
}
