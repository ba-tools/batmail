import { dueForDnsCheck, FIRST_HOUR_CHECK_MS } from "@/modules/domains";
import type { Prisma } from "@/generated/prisma/client";
import type { RequestContext } from "@/platform/context";
import { prisma } from "@/platform/db/prisma";
import { enqueueJob } from "@/platform/jobs/infrastructure/job-queue";
import {
  appendAuditEvent,
} from "@/platform/audit/infrastructure/audit-events";

const STORAGE_BATCH_LIMIT = 25;
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

/** Domains with an old receiver still being drained after a switch. */
async function drainingDomainIds(
  database: Pick<Prisma.TransactionClient, "domainProviderSetup">,
  ctx: RequestContext,
) {
  const setups = await database.domainProviderSetup.findMany({
    where: { connection: { status: "ACTIVE" } },
    select: { domainId: true, providerState: true, provider: true },
  });
  const now = Date.now();
  return setups
    .filter((setup) => {
      const drain = (setup.providerState as { drainUntil?: unknown } | null)?.drainUntil;
      return typeof drain === "string" && Date.parse(drain) > now;
    })
    .map((setup) => ({ domainId: setup.domainId, provider: setup.provider }));
}

export async function enqueueCatchUpJobs(ctx: RequestContext, input: {
  idempotencyScope: string;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  return prisma.$transaction(async (transaction) => {
    const draining = await drainingDomainIds(transaction, ctx);
    const domains = await transaction.domain.findMany({
      where: {
        lifecycle: "ACTIVE",
        accounts: { some: { isActive: true } },
        OR: [
          { receivingEnabled: true, receivingConnectionId: { not: null } },
          // An old provider still receiving during a switch.
          { providerSetups: { some: { receivingEnabled: true } } },
          // Or drained after one.
          { id: { in: draining.map((item) => item.domainId) } },
        ],
      },
      select: {
        id: true,
      },
      orderBy: { id: "asc" },
    });

    for (const domain of domains) {
      await enqueueJob(transaction, ctx, {
        queue: "maintenance",
        type: "mail.catch_up_domain",
        payload: { domainId: domain.id },
        idempotencyKey: `catch-up:${domain.id}:${input.idempotencyScope}`,
        runAt: now,
      });
    }
    await appendAuditEvent(transaction, ctx, {
      action: "mail.reconciliation.request",
      targetType: "install",
      targetId: null,
      safeMetadata: { requestedCount: domains.length },
      recovery: { reversible: false },
    });
    return domains.length;
  });
}

const DROP_BOX_POLL_MS = 10 * 60 * 1000;

/**
 * Drop-box providers (Cloudflare) notify best effort, so every ten minutes
 * each receiving domain gets a look; providers that push are skipped.
 */
export async function scheduleDropBoxPolls(ctx: RequestContext, now = new Date()) {
  const bucket = Math.floor(now.getTime() / DROP_BOX_POLL_MS);
  const draining = (await drainingDomainIds(prisma, ctx)).filter((item) => item.provider === "cloudflare");
  const domains = await prisma.domain.findMany({
    where: {
      lifecycle: "ACTIVE",
      accounts: { some: { isActive: true } },
      OR: [
        { providerSetups: { some: { provider: { in: ["cloudflare"] }, receivingEnabled: true } } },
        // A drop box left after a switch is still read until its drain ends.
        { id: { in: draining.map((item) => item.domainId) } },
      ],
    },
    select: { id: true },
  });
  for (const domain of domains) {
    await enqueueJob(prisma, ctx, {
      queue: "maintenance",
      type: "mail.catch_up_domain",
      payload: { domainId: domain.id, pollingOnly: true },
      idempotencyKey: `drop-box-poll:${domain.id}:${bucket}`,
      runAt: now,
    });
  }
  return domains.length;
}

const FULL_CATCH_UP_MS = 60 * 60 * 1000;

/**
 * Providers whose mail is fetched (Resend): the newest mail once per
 * interval, and everything the account still holds once an hour, so an
 * outage longer than the short look is made up for.
 */
export async function scheduleMailFetches(ctx: RequestContext, intervalMs: number, now = new Date()) {
  const bucket = Math.floor(now.getTime() / intervalMs);
  const hour = Math.floor(now.getTime() / FULL_CATCH_UP_MS);
  const draining = (await drainingDomainIds(prisma, ctx)).filter((item) => item.provider === "resend");
  const domains = await prisma.domain.findMany({
    where: {
      lifecycle: "ACTIVE",
      accounts: { some: { isActive: true } },
      OR: [
        { providerSetups: { some: { provider: { in: ["resend"] }, receivingEnabled: true, connection: { status: "ACTIVE" } } } },
        { id: { in: draining.map((item) => item.domainId) } },
      ],
    },
    select: { id: true },
  });
  for (const domain of domains) {
    await enqueueJob(prisma, ctx, {
      queue: "maintenance",
      type: "mail.catch_up_domain",
      payload: { domainId: domain.id, recentOnly: true },
      idempotencyKey: `mail-fetch:${domain.id}:${bucket}`,
      runAt: now,
    });
    await enqueueJob(prisma, ctx, {
      queue: "maintenance",
      type: "mail.catch_up_domain",
      payload: { domainId: domain.id },
      idempotencyKey: `catch-up:${domain.id}:hour:${hour}`,
      runAt: now,
    });
  }
  return domains.length;
}

/**
 * Domains whose DNS records are due another look. Each check says when the
 * next one is, so one that fails is tried again five minutes later.
 */
export async function scheduleVerificationChecks(ctx: RequestContext, now = new Date()) {
  const domains = await prisma.domain.findMany({ where: dueForDnsCheck(now), select: { id: true } });
  const bucket = Math.floor(now.getTime() / FIRST_HOUR_CHECK_MS);
  for (const domain of domains) {
    await enqueueJob(prisma, ctx, {
      queue: "maintenance",
      type: "domains.check_verification",
      payload: { domainId: domain.id },
      idempotencyKey: `domain-verification:${domain.id}:${bucket}`,
      runAt: now,
    });
  }
  return domains.length;
}

/**
 * Queue providers (SES) hold every notice in the domain's queue, so it is
 * read often: once per interval, for each domain with such a setup.
 */
export async function scheduleNoticeQueueReads(ctx: RequestContext, intervalMs: number, now = new Date()) {
  const bucket = Math.floor(now.getTime() / intervalMs);
  const domains = await prisma.domain.findMany({
    where: {
      // An archived or deleted domain's queue isn't read.
      lifecycle: "ACTIVE",
      providerSetups: {
        some: { provider: { in: ["ses"] }, connection: { status: "ACTIVE" } },
      },
    },
    select: { id: true },
  });
  for (const domain of domains) {
    await enqueueJob(prisma, ctx, {
      queue: "maintenance",
      type: "mail.read_notice_queue",
      payload: { domainId: domain.id },
      idempotencyKey: `notice-queue:${domain.id}:${bucket}`,
      runAt: now,
    });
  }
  return domains.length;
}

const HOUR_MS = 60 * 60 * 1000;

/**
 * A batch of the risky-file rules, each hour, while files wait that the
 * rules haven't looked at (sent from the composer, or not yet checked).
 */
export async function scheduleAttachmentRiskChecks(ctx: RequestContext, now = new Date()) {
  const pending = await prisma.messageAttachment.count({
    where: { riskCheckedAt: null, storageObject: { state: "AVAILABLE" } },
  });
  if (pending === 0) return 0;
  const hourBucket = Math.floor(now.getTime() / HOUR_MS);
  await enqueueJob(prisma, ctx, {
    queue: "maintenance",
    type: "mail.assess_attachment_risks",
    payload: { limit: 100 },
    idempotencyKey: `attachment-risks:${hourBucket}`,
    runAt: now,
  });
  return 1;
}

/** Each active domain's SPF/DKIM/DMARC check, once a day. */
export async function scheduleDomainAuthenticationChecks(ctx: RequestContext, now = new Date()) {
  const domains = await prisma.domain.findMany({
    where: { lifecycle: "ACTIVE" },
    select: { id: true },
    orderBy: { id: "asc" },
  });
  const dayBucket = Math.floor(now.getTime() / DAY_MS);
  for (const domain of domains) {
    await enqueueJob(prisma, ctx, {
      queue: "maintenance",
      type: "domains.check_authentication",
      payload: { domainId: domain.id },
      idempotencyKey: `domain-auth:${domain.id}:${dayBucket}`,
      runAt: now,
    });
  }
  return domains.length;
}

/** The storage checks, once per install: a batch daily and a full pass weekly. */
export async function scheduleStorageVerificationJobs(ctx: RequestContext, now = new Date()) {
  const dayBucket = Math.floor(now.getTime() / DAY_MS);
  const weekBucket = Math.floor(now.getTime() / WEEK_MS);
  await enqueueJob(prisma, ctx, {
    queue: "maintenance",
    type: "mail.reconcile_storage",
    payload: {
      mode: "BATCH",
      limit: STORAGE_BATCH_LIMIT,
      repairOrphans: false,
    },
    idempotencyKey: `storage-reconcile-batch:${dayBucket}`,
    runAt: now,
  });
  await enqueueJob(prisma, ctx, {
    queue: "maintenance",
    type: "mail.reconcile_storage",
    payload: { mode: "FULL", repairOrphans: false },
    idempotencyKey: `storage-reconcile-full:${weekBucket}`,
    runAt: now,
  });
  return 1;
}
