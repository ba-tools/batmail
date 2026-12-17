import type { RequestContext } from "@/platform/context";
import { prisma } from "@/platform/db/prisma";
import { enqueueJob } from "@/platform/jobs/infrastructure/job-queue";
import { logPrivateError } from "@/platform/telemetry/safe-logging";
import type { ProviderAdapter } from "@/platform/email-providers/capabilities";
import { MailProviderError } from "@/platform/email-providers/mail-provider";
import { recordHealthy, recordUnhealthy } from "@/platform/health/infrastructure/health-signals";
import { resolveConnectionAdapter } from "./provider-connections";

export const KEY_CHECK_JOB = "providers.check_keys";
const HOUR_MS = 60 * 60 * 1000;

/** Once an hour: each connection's key is tried at its provider. */
export async function scheduleKeyChecks(ctx: RequestContext, now = new Date()) {
  const connections = await prisma.providerConnection.count({ where: { status: "ACTIVE" } });
  if (connections === 0) return 0;
  await enqueueJob(prisma, ctx, {
    queue: "maintenance",
    type: KEY_CHECK_JOB,
    payload: {},
    idempotencyKey: `key-check:${Math.floor(now.getTime() / HOUR_MS)}`,
    runAt: now,
    maxAttempts: 2,
  });
  return 1;
}

/** True when the provider refused the key itself, not when it was only unreachable. */
export function refusesKey(error: unknown) {
  return (
    error instanceof MailProviderError &&
    (error.reason === "INVALID_CREDENTIAL" || error.reason === "INSUFFICIENT_PERMISSION")
  );
}

type KeyAdapterFor = (connectionId: string) => Promise<Pick<ProviderAdapter, "checkCredential">>;

/**
 * Tries one connection's key the way adding it did. A refusal is recorded
 * (the warning shows at once); an answer clears it. A provider that can't be
 * reached says nothing about the key: "unknown", and nothing changes.
 */
export async function checkProviderKey(
  ctx: RequestContext,
  connection: { id: string; provider: string },
  adapterFor: KeyAdapterFor = async (id) => (await resolveConnectionAdapter(ctx, id)).adapter,
): Promise<"works" | "refused" | "unknown"> {
  try {
    const adapter = await adapterFor(connection.id);
    await adapter.checkCredential();
    await recordHealthy({ kind: "provider_key", subjectId: connection.id });
    return "works";
  } catch (error) {
    if (refusesKey(error)) {
      await recordUnhealthy({ kind: "provider_key", subjectId: connection.id, code: (error as MailProviderError).code });
      return "refused";
    }
    logPrivateError("provider_key_check_failed", {
      provider: connection.provider,
      errorCode: error instanceof MailProviderError ? error.code : "PROVIDER_KEY_CHECK_FAILED",
    });
    return "unknown";
  }
}

/** The hourly run: every connection in use. */
export async function checkProviderKeys(ctx: RequestContext, options: { adapterFor?: KeyAdapterFor } = {}) {
  const connections = await prisma.providerConnection.findMany({
    where: { status: "ACTIVE" },
    select: { id: true, provider: true },
    orderBy: { createdAt: "asc" },
  });
  const result = { works: 0, refused: 0, unknown: 0 };
  for (const connection of connections) {
    result[await checkProviderKey(ctx, connection, options.adapterFor)] += 1;
  }
  return result;
}
