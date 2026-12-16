import type { Prisma } from "@/generated/prisma/client";
import type { RequestContext } from "@/platform/context";

type LockClient = Pick<Prisma.TransactionClient, "$executeRaw">;

function key(ctx: RequestContext, domainId: string) {
  return `domain-switch:${domainId}`;
}

/**
 * Switching, finishing, clearing and removing on one domain go one at a
 * time: each holds this lock for its transaction.
 */
export async function lockDomainSwitch(transaction: LockClient, ctx: RequestContext, domainId: string) {
  await transaction.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtextextended(${key(ctx, domainId)}, 0))
  `;
}

/**
 * Work that only needs the domain to stay live while it commits (accepting
 * a received email's notice, adding or switching on an address) holds the
 * same lock shared: many at once, but never across an archive or delete.
 */
export async function lockDomainShared(transaction: LockClient, ctx: RequestContext, domainId: string) {
  await transaction.$executeRaw`
    SELECT pg_advisory_xact_lock_shared(hashtextextended(${key(ctx, domainId)}, 0))
  `;
}

/**
 * One domain name, install-wide: adding, restoring and cleaning up
 * the provider side of any domain with this name go one at a time, so a
 * cleanup for an old archive can't race a newer domain adopting the same
 * provider resources (they are named after the domain name).
 */
export async function lockDomainName(transaction: LockClient, name: string) {
  await transaction.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtextextended(${`domain-name:${name.trim().toLowerCase()}`}, 0))
  `;
}

/**
 * The name lock without waiting: false when cleanup for the name is running
 * (it holds the lock across its provider calls), so adding or restoring
 * says so instead of waiting minutes.
 */
export async function tryLockDomainName(
  transaction: Pick<Prisma.TransactionClient, "$queryRaw">,
  name: string,
) {
  const [{ locked }] = await transaction.$queryRaw<Array<{ locked: boolean }>>`
    SELECT pg_try_advisory_xact_lock(hashtextextended(${`domain-name:${name.trim().toLowerCase()}`}, 0)) AS locked
  `;
  return locked;
}
