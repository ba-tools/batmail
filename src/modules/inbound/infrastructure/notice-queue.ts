import crypto from "node:crypto";
import type { RequestContext } from "@/platform/context";
import { prisma } from "@/platform/db/prisma";
import { classifyInboundError } from "@/modules/inbound/application/inbound-error-classification";
import { logPrivateError } from "@/platform/telemetry/safe-logging";
import { ingestInboundEmail } from "@/modules/inbound/infrastructure/inbound-pipeline";
import { InboundIngestionError } from "@/modules/inbound/infrastructure/inbound-receipts";
import { normalizeMailboxAddress } from "@/modules/inbound/domain/inbound-normalization";
import { DeliveryEventError, recordDeliveryEvent } from "@/modules/outbound";
import { resolveConnectionAdapter } from "@/modules/providers";
import { usesNoticeQueue } from "@/platform/email-providers/registry";
import type { NoticeQueue, ReceivingProvider } from "@/platform/email-providers/capabilities";
import { MailProviderError } from "@/platform/email-providers/mail-provider";

const BATCH = 10;
const MAX_ROUNDS = 50;
/** Mail nobody can take yet is looked at again after an hour. */
const WAITING_S = 60 * 60;

export interface NoticeQueueResult {
  domainId: string;
  read: number;
  imported: number;
  duplicates: number;
  unmatched: number;
  /**
   * Mail for addresses with no mailbox yet: its notice waits an hour at a
   * time, so it is still brought in if the address comes back before the
   * queue and drop box let it go (14 days).
   */
  skipped: number;
  events: number;
  ignored: number;
  failed: number;
}

function errorCode(error: unknown) {
  if (
    error instanceof InboundIngestionError ||
    error instanceof MailProviderError ||
    error instanceof DeliveryEventError
  ) {
    return error.code;
  }
  return "NOTICE_PROCESSING_FAILED";
}

/**
 * Reads one domain's notice queue at one provider (SES) and
 * handles every notice: received mail goes through the same pipeline as a
 * webhook's, delivery events are recorded. A notice is removed only once it
 * is handled; a failed one comes back after its lease and is tried again.
 */
export async function drainNoticeQueue(ctx: RequestContext, input: {
  domain: { id: string; name: string };
  connectionId: string;
  setupId: string | null;
  managed: Set<string>;
  queue: NoticeQueue;
  receiving: ReceivingProvider | undefined;
}): Promise<NoticeQueueResult> {
  const result: NoticeQueueResult = {
    domainId: input.domain.id,
    read: 0,
    imported: 0,
    duplicates: 0,
    unmatched: 0,
    skipped: 0,
    events: 0,
    ignored: 0,
    failed: 0,
  };
  const scope = { domainName: input.domain.name };
  const correlationId = ctx.correlationId ?? crypto.randomUUID();
  const provider = input.queue.provider;
  let genuine = false;

  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const notices = await input.queue.read(scope, BATCH);
    for (const item of notices) {
      result.read += 1;
      let done = false;
      let waiting = false;
      try {
        if (item.kind === "ignored") {
          result.ignored += 1;
          if (item.reason) {
            logPrivateError("provider_notice_dropped", { domainId: input.domain.id, provider, errorCode: item.reason });
          } else {
            genuine = true;
          }
          done = true;
        } else if (item.kind === "delivery") {
          genuine = true;
          try {
            await recordDeliveryEvent(ctx, {
              domainId: input.domain.id,
              provider,
              event: item.event,
              payloadHash: item.payloadHash,
            });
          } catch (error) {
            // A replay with other content is never used, nor kept waiting.
            if (!(error instanceof DeliveryEventError)) throw error;
            logPrivateError("provider_notice_dropped", { domainId: input.domain.id, provider, errorCode: error.code });
          }
          result.events += 1;
          done = true;
        } else {
          genuine = true;
          const notice = item.notice;
          const eligible = notice.recipients.some((address) => {
            const normalized = normalizeMailboxAddress(address);
            return normalized ? input.managed.has(normalized) : false;
          });
          if (!eligible || !input.receiving) {
            result.skipped += 1;
            waiting = true;
          } else {
            const imported = await ingestInboundEmail(ctx, {
              domainId: input.domain.id,
              connectionId: input.connectionId,
              provider,
              providerMessageId: notice.providerMessageId,
              source: "webhook",
              notice,
              receiving: input.receiving,
              correlationId,
            });
            if (imported.status === "imported") result.imported += 1;
            if (imported.status === "duplicate") result.duplicates += 1;
            if (imported.status === "unmatched") {
              // Never acknowledged: the drop box keeps the only original.
              result.unmatched += 1;
              waiting = true;
            } else {
              done = true;
            }
          }
        }
      } catch (error) {
        result.failed += 1;
        logPrivateError("provider_notice_failed", { domainId: input.domain.id, provider, errorCode: errorCode(error) });
        // Never dropped for a failure: a "permanent" one may be a key or
        // bucket policy the owner can still fix, and the notice is the only
        // record of the envelope. It waits an hour at a time until
        // the queue lets it go, with the original, after 14 days.
        if (item.kind === "inbound" && classifyInboundError(error).category === "PERMANENT") waiting = true;
      }
      if (waiting) {
        await input.queue.postpone(scope, item.handle, WAITING_S).catch((error: unknown) => {
          logPrivateError("provider_notice_postpone_failed", { domainId: input.domain.id, provider, errorCode: errorCode(error) });
        });
      }
      if (done) {
        await input.queue.remove(scope, item.handle).catch((error: unknown) => {
          // Handled already: if it comes back, it is a duplicate.
          logPrivateError("provider_notice_remove_failed", { domainId: input.domain.id, provider, errorCode: errorCode(error) });
        });
      }
    }
    if (notices.length < BATCH) break;
  }

  if (genuine && input.setupId) {
    await prisma.domainProviderSetup.updateMany({
      where: { id: input.setupId },
      data: { webhookStatus: "ENABLED", webhookLastValidAt: new Date() },
    });
  }
  return result;
}

function stillUsed(state: unknown) {
  const value = (state && typeof state === "object" ? state : {}) as Record<string, unknown>;
  const drain = typeof value.drainUntil === "string" ? Date.parse(value.drainUntil) : NaN;
  return Boolean(value.keepReceiving || value.keepSending || (!Number.isNaN(drain) && drain > Date.now()));
}

/**
 * Reads every notice queue a domain has: each provider setup that uses one
 * and still serves it, or still drains after a switch (late mail, and
 * delivery events of sends made before it).
 */
export async function readNoticeQueues(ctx: RequestContext, options: {
  domainId: string;
  correlationId?: string;
  /** Test seam: the adapter parts to use instead of the connection's. */
  partsFor?: (connectionId: string) => Promise<{ queue: NoticeQueue; receiving?: ReceivingProvider }>;
}): Promise<NoticeQueueResult[]> {
  const domain = await prisma.domain.findFirst({
    where: { id: options.domainId, lifecycle: "ACTIVE" },
    select: {
      id: true,
      name: true,
      providerSetups: {
        where: { connection: { status: "ACTIVE" } },
        select: {
          id: true,
          connectionId: true,
          provider: true,
          receivingEnabled: true,
          sendingEnabled: true,
          providerState: true,
        },
      },
      accounts: { where: { isActive: true }, select: { emailAddress: true } },
    },
  });
  if (!domain) throw new InboundIngestionError("DOMAIN_NOT_FOUND");
  const managed = new Set(domain.accounts.map((account) => account.emailAddress.toLowerCase()));
  const results: NoticeQueueResult[] = [];
  for (const setup of domain.providerSetups) {
    if (!usesNoticeQueue(setup.provider)) continue;
    if (!setup.receivingEnabled && !setup.sendingEnabled && !stillUsed(setup.providerState)) continue;
    let parts: { queue: NoticeQueue; receiving?: ReceivingProvider };
    if (options.partsFor) {
      parts = await options.partsFor(setup.connectionId);
    } else {
      const { adapter } = await resolveConnectionAdapter(ctx, setup.connectionId);
      if (!adapter.noticeQueue) continue;
      parts = { queue: adapter.noticeQueue, receiving: adapter.receiving };
    }
    results.push(
      await drainNoticeQueue(ctx, {
        domain,
        connectionId: setup.connectionId,
        setupId: setup.id,
        managed,
        queue: parts.queue,
        receiving: parts.receiving,
      }),
    );
  }
  return results;
}
