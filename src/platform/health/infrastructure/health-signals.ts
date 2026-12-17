import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/platform/db/prisma";
import { publish } from "@/platform/live-updates";

/**
 * The signals behind the app's warnings. Each counts failures in a row for
 * one subject; a success resets it. The warning shows once the count
 * reaches the kind's threshold, so a single blip stays quiet.
 */
export const HEALTH_KINDS = ["provider_key", "domain_dns", "domain_receiving", "domain_sending"] as const;
export type HealthKind = (typeof HEALTH_KINDS)[number];

/** Failures in a row before a warning shows. */
export const HEALTH_THRESHOLDS: Record<HealthKind, number> = {
  // A provider refusing the key, or DNS answering that a record is gone,
  // is definite on the first look (both are checked hourly).
  provider_key: 1,
  domain_dns: 1,
  // Mail is fetched every minute: five minutes of failures.
  domain_receiving: 5,
  // Each try of each send counts.
  domain_sending: 3,
};

type Database = Pick<Prisma.TransactionClient, "$executeRaw">;

const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

/** A failure for this subject: one more in a row. */
export async function recordUnhealthy(
  input: { kind: HealthKind; subjectId: string; code: string },
  database: Database = prisma,
  now = new Date(),
) {
  const code = CODE.test(input.code) ? input.code : "FAILED";
  await database.$executeRaw`
    INSERT INTO public.health_signals (kind, subject_id, failures, failing_since, last_failure_code, updated_at)
    VALUES (${input.kind}, ${input.subjectId}::uuid, 1, ${now}, ${code}, ${now})
    ON CONFLICT (kind, subject_id) DO UPDATE SET
      failures = public.health_signals.failures + 1,
      failing_since = coalesce(public.health_signals.failing_since, EXCLUDED.failing_since),
      last_failure_code = EXCLUDED.last_failure_code,
      updated_at = EXCLUDED.updated_at`;
  await publish("health", database);
}

/**
 * A success for this subject: the count starts again. Written only when
 * something was failing, so the frequent successes cost nothing.
 */
export async function recordHealthy(
  input: { kind: HealthKind; subjectId: string },
  database: Database = prisma,
  now = new Date(),
) {
  const cleared = await database.$executeRaw`
    UPDATE public.health_signals
    SET failures = 0, failing_since = NULL, last_ok_at = ${now}, updated_at = ${now}
    WHERE kind = ${input.kind} AND subject_id = ${input.subjectId}::uuid AND failures > 0`;
  if (cleared > 0) await publish("health", database);
}
