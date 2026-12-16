import { Prisma } from "@/generated/prisma/client";
import type { RequestContext } from "@/platform/context";
import { prisma } from "@/platform/db/prisma";
import {
  appendAuditEvent,
} from "@/platform/audit/infrastructure/audit-events";
import type { ProviderName } from "@/platform/email-providers/capabilities";
import {
  bareAddress,
  suppressionsFor,
  type RecipientOutcome,
} from "@/platform/email-providers/recipient-outcomes";

/**
 * The suppression list: addresses this install no longer sends to.
 * Added only from signed provider outcomes (hard bounces and complaints),
 * in the transaction that records them; taken off only by the owner.
 */

type SuppressionDatabase = Pick<Prisma.TransactionClient, "$queryRaw" | "deliveryAttempt" | "auditEvent">;

export class SuppressionError extends Error {
  constructor(
    public readonly code: "SUPPRESSION_NOT_FOUND",
    public readonly status = 404,
  ) {
    super(code);
    this.name = "SuppressionError";
  }
}

/**
 * Adds the addresses a send's outcomes say to stop sending to. Idempotent:
 * an address already listed stays as it was. Each new entry is audited
 * (`mail.suppression.add`, reason BOUNCE or COMPLAINT; never the address).
 */
export async function suppressFromOutcomes(
  database: SuppressionDatabase,
  ctx: RequestContext, input: {
    deliveryAttemptId: string;
    provider: ProviderName;
    outcomes: readonly RecipientOutcome[];
  },
) {
  if (input.outcomes.length === 0) return 0;
  const attempt = await database.deliveryAttempt.findFirst({
    where: { id: input.deliveryAttemptId },
    select: {
      message: {
        select: {
          id: true,
          recipients: {
            where: { type: { in: ["TO", "CC", "BCC"] } },
            select: { address: true },
          },
        },
      },
    },
  });
  if (!attempt) return 0;
  const suppressions = suppressionsFor(
    input.outcomes,
    attempt.message.recipients.map((recipient) => recipient.address),
  );
  let added = 0;
  for (const suppression of suppressions) {
    const rows = await database.$queryRaw<Array<{ id: string }>>`
      INSERT INTO public.suppressed_addresses (address, reason, detail_code, provider)
      VALUES (
        ${suppression.address},
        ${suppression.reason},
        ${suppression.detail ?? null},
        ${input.provider}
      )
      ON CONFLICT (address) DO NOTHING
      RETURNING id
    `;
    const id = rows[0]?.id;
    if (!id) continue;
    added += 1;
    await appendAuditEvent(database, ctx, {
      action: "mail.suppression.add",
      targetType: "suppressed_address",
      targetId: id,
      reasonCode: suppression.reason,
      safeMetadata: { provider: input.provider },
    });
  }
  return added;
}

export type SuppressedRecipient = {
  address: string;
  reason: "BOUNCE" | "COMPLAINT";
  since: string;
};

/** Which of these recipients are on the list, for a clear refusal. */
export async function findSuppressed(
  database: Pick<Prisma.TransactionClient, "suppressedAddress">,
  ctx: RequestContext,
  recipients: readonly string[],
): Promise<SuppressedRecipient[]> {
  const addresses = [
    ...new Set(recipients.map((recipient) => bareAddress(recipient)).filter((address) => address !== null)),
  ];
  if (addresses.length === 0) return [];
  const rows = await database.suppressedAddress.findMany({
    where: { address: { in: addresses } },
    select: { address: true, reason: true, createdAt: true },
    orderBy: { address: "asc" },
  });
  return rows.map((row) => ({
    address: row.address,
    reason: row.reason === "COMPLAINT" ? "COMPLAINT" : "BOUNCE",
    since: row.createdAt.toISOString(),
  }));
}

export async function listSuppressions(ctx: RequestContext) {
  const rows = await prisma.suppressedAddress.findMany({
    where: {  },
    select: { id: true, address: true, reason: true, detailCode: true, provider: true, createdAt: true },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    take: 1000,
  });
  return rows.map((row) => ({
    id: row.id,
    address: row.address,
    reason: row.reason,
    detail: row.detailCode,
    provider: row.provider,
    createdAt: row.createdAt.toISOString(),
  }));
}

/** The owner takes an address off the list; mail to it is sent again. */
export async function removeSuppression(ctx: RequestContext, id: string) {
  return prisma.$transaction(async (transaction) => {
    const removed = await transaction.suppressedAddress.deleteMany({
      where: { id },
    });
    if (removed.count !== 1) throw new SuppressionError("SUPPRESSION_NOT_FOUND");
    await appendAuditEvent(transaction, ctx, {
      action: "mail.suppression.remove",
      targetType: "suppressed_address",
      targetId: id,
    });
    return { removed: true };
  });
}
