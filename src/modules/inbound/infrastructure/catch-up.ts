import { prisma } from "@/platform/db/prisma";
import type { RequestContext } from "@/platform/context";
import { describeErrorForLog, logPrivateError } from "@/platform/telemetry/safe-logging";
import { ingestInboundEmail } from "@/modules/inbound/infrastructure/inbound-pipeline";
import { InboundIngestionError } from "@/modules/inbound/infrastructure/inbound-receipts";
import { loadRoutingConfig, mayDeliver } from "@/modules/routing";
import { resolveConnectionAdapter } from "@/modules/providers";
import type { ReceivingProvider } from "@/platform/email-providers/capabilities";
import { MailProviderError } from "@/platform/email-providers/mail-provider";

const MAX_PAGES = 1_000;

export interface CatchUpResult {
  domainId: string;
  domainName: string;
  scanned: number;
  eligible: number;
  imported: number;
  duplicates: number;
  unmatched: number;
  failed: number;
  /** Being stored by another run right now (the two looks overlap): not a failure. */
  inProgress: number;
  wouldImport: number;
}

interface CatchUpOptions {
  domainId?: string;
  dryRun?: boolean;
  /** Stop at the first page that holds nothing new (the default). */
  incremental?: boolean;
  /** Only providers that hold mail in a drop box (for the scheduled look). */
  pollingOnly?: boolean;
  /**
   * The look every minute at the accounts mail is fetched from (Resend):
   * only those, only the last hours, and an email that failed waits before
   * it is tried again. A full catch-up each hour covers anything older.
   */
  recentOnly?: boolean;
  /** Test seam: the receiving side to use instead of the connection's. */
  receivingFor?: (domain: { connectionId: string }) => Promise<ReceivingProvider>;
}

function errorCode(error: unknown) {
  if (error instanceof InboundIngestionError || error instanceof MailProviderError) {
    return error.code;
  }
  return "INBOUND_PROCESSING_FAILED";
}

function isBusy(error: unknown) {
  return (
    error instanceof InboundIngestionError &&
    (error.code === "INGESTION_ALREADY_PROCESSING" || error.code === "IDENTICAL_COPY_IN_PROGRESS")
  );
}

/** How far back the look every minute reads. */
export const RECENT_MAIL_MS = 2 * 60 * 60 * 1000;
const MAX_RETRY_WAIT_MS = 60 * 60 * 1000;

/** An email that failed (or that nobody here has) waits longer after each try. */
function stillWaits(receipt: { attemptCount: number; lastAttemptAt: Date }, now: number) {
  const wait = Math.min(2 ** Math.min(receipt.attemptCount, 10) * 60_000, MAX_RETRY_WAIT_MS);
  return receipt.lastAttemptAt.getTime() + wait > now;
}

async function waitingIds(provider: string, ids: string[], now: number) {
  if (ids.length === 0) return [];
  const receipts = await prisma.inboundReceipt.findMany({
    where: { provider, providerEmailId: { in: ids }, status: { in: ["failed", "unmatched"] } },
    select: { providerEmailId: true, attemptCount: true, lastAttemptAt: true },
  });
  return receipts.filter((receipt) => stillWaits(receipt, now)).map((receipt) => receipt.providerEmailId);
}

function drainsUntil(state: unknown) {
  const value = (state && typeof state === "object" ? state : {}) as { drainUntil?: unknown };
  const time = typeof value.drainUntil === "string" ? Date.parse(value.drainUntil) : NaN;
  return Number.isNaN(time) ? 0 : time;
}

async function receivingFor(ctx: RequestContext, connectionId: string) {
  const { adapter } = await resolveConnectionAdapter(ctx, connectionId);
  if (!adapter.receiving) throw new InboundIngestionError("PROVIDER_CANNOT_RECEIVE");
  return adapter.receiving;
}

/**
 * Reads each receiving provider's recent mail, newest first, and brings in
 * whatever never arrived through its webhook. Every email goes through the
 * same pipeline as a webhook one.
 */
export async function catchUpReceivedMail(
  ctx: RequestContext, options: CatchUpOptions = {},
): Promise<CatchUpResult[]> {
  const domains = await prisma.domain.findMany({
    where: { id: options.domainId, lifecycle: "ACTIVE" },
    select: {
      id: true,
      name: true,
      receivingConnectionId: true,
      // Every provider that may hold mail for the domain: its receiving
      // connection, and during a switch the old one until it is finished.
      providerSetups: {
        where: { connection: { status: "ACTIVE" } },
        select: { connectionId: true, receivingEnabled: true, providerState: true },
      },
    },
    orderBy: { name: "asc" },
  });
  if (options.domainId && domains.length === 0) {
    throw new InboundIngestionError("DOMAIN_NOT_FOUND");
  }

  const sources = domains.flatMap((domain) =>
    [
      ...new Set(
        domain.providerSetups
          .filter(
            (setup) =>
              setup.connectionId === domain.receivingConnectionId ||
              setup.receivingEnabled ||
              // After a switch, mail left with the old provider still comes in.
              drainsUntil(setup.providerState) > Date.now(),
          )
          .map((setup) => setup.connectionId),
      ),
    ].map((connectionId) => ({ domain, connectionId })),
  );

  const results: CatchUpResult[] = [];
  for (const { domain, connectionId } of sources) {
    const result: CatchUpResult = {
      domainId: domain.id,
      domainName: domain.name,
      scanned: 0,
      eligible: 0,
      imported: 0,
      duplicates: 0,
      unmatched: 0,
      failed: 0,
      inProgress: 0,
      wouldImport: 0,
    };
    results.push(result);
    // Mail for an address, an alias, the catch-all or a rule; the rest is
    // never fetched.
    const routing = await loadRoutingConfig(ctx, domain.id);
    if (!routing || routing.addresses.length === 0) continue;

    const receiving = options.receivingFor
      ? await options.receivingFor({ connectionId })
      : await receivingFor(ctx, connectionId);
    // A scheduled look covers only drop boxes the provider doesn't push from.
    if (options.pollingOnly && !receiving.pollsForMail) continue;
    if (options.recentOnly && !receiving.accountInbox) continue;
    const now = Date.now();
    const provider = receiving.provider;
    const seen = new Set<string>();
    // A drop box holds only what isn't collected yet, so it is read whole:
    // known leftovers (a failed delete) must not hide older mail.
    const incremental = (options.incremental ?? true) && !receiving.pollsForMail;
    let cursor: string | undefined;

    for (let page = 0; page < MAX_PAGES; page += 1) {
      const listed = await receiving.listRecent(cursor, { domainName: domain.name });
      const eligible = listed.notices.filter((notice) => {
        if (seen.has(notice.providerMessageId)) return false;
        seen.add(notice.providerMessageId);
        result.scanned += 1;
        return notice.recipients.some((address) => mayDeliver(routing, address));
      });
      result.eligible += eligible.length;

      const ids = eligible.map((notice) => notice.providerMessageId);
      const [completed, ready] =
        ids.length === 0
          ? [[], []]
          : await Promise.all([
              prisma.inboundReceipt.findMany({
                where: {
                  provider,
                  providerEmailId: { in: ids },
                  // A discarded one (archived-period mail, a deleted
                  // domain's) is settled too: never fetched again.
                  status: { in: ["completed", "discarded"] },
                },
                select: { providerEmailId: true },
              }),
              prisma.message.findMany({
                where: {
                  provider,
                  providerMessageId: { in: ids },
                  status: "READY",
                },
                select: { providerMessageId: true },
              }),
            ]);
      const known = new Set([
        ...completed.map((receipt) => receipt.providerEmailId),
        ...ready.flatMap((message) =>
          message.providerMessageId ? [message.providerMessageId] : [],
        ),
      ]);
      const waiting = new Set(options.recentOnly ? await waitingIds(provider, ids, now) : []);
      let pageHasUnknown = false;

      for (const notice of eligible) {
        if (known.has(notice.providerMessageId)) {
          result.duplicates += 1;
          // Already ours: tidy a drop box whose delete failed earlier.
          if (receiving.pollsForMail && !options.dryRun) {
            await receiving.acknowledge(notice).catch(() => {});
          }
          continue;
        }
        if (waiting.has(notice.providerMessageId)) continue;
        pageHasUnknown = true;
        if (options.dryRun) {
          result.wouldImport += 1;
          continue;
        }
        try {
          const imported = await ingestInboundEmail(ctx, {
            domainId: domain.id,
            connectionId,
            provider,
            providerMessageId: notice.providerMessageId,
            source: "reconciliation",
            notice,
            receiving,
          });
          if (imported.status === "imported") result.imported += 1;
          if (imported.status === "duplicate") result.duplicates += 1;
          if (imported.status === "unmatched") result.unmatched += 1;
        } catch (error) {
          // Another run holds it and finishes it; if that run dies, its
          // lease runs out and the next look takes it.
          if (isBusy(error)) {
            result.inProgress += 1;
            continue;
          }
          result.failed += 1;
          const code = errorCode(error);
          logPrivateError("inbound_catch_up_item_failed", {
            domainId: domain.id,
            provider,
            errorCode: code,
            // An unexpected failure says where it happened (never the mail itself).
            ...(code === "INBOUND_PROCESSING_FAILED" ? { error: describeErrorForLog(error) } : {}),
          });
        }
      }

      if (incremental && eligible.length > 0 && !pageHasUnknown) break;
      const oldest = listed.notices.at(-1)?.occurredAt?.getTime();
      if (options.recentOnly && oldest !== undefined && oldest < now - RECENT_MAIL_MS) break;
      if (!listed.next) break;
      if (listed.next === cursor) {
        throw new InboundIngestionError("PROVIDER_CURSOR_INVALID");
      }
      cursor = listed.next;
    }
  }
  return results;
}
