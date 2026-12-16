import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/platform/db/prisma";
import { LIVE_CHANNEL, type LiveTopic } from "../topics";

type NotifyClient = Pick<Prisma.TransactionClient, "$executeRaw">;

/**
 * Tells every signed-in browser that `topic` changed. Inside a transaction
 * the notice goes out when it commits, and not at all if it rolls back.
 */
export async function publish(topic: LiveTopic, database: NotifyClient = prisma) {
  await database.$executeRaw`SELECT pg_notify(${LIVE_CHANNEL}, ${topic})`;
}
