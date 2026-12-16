import { Prisma } from "@/generated/prisma/client";
import { prisma } from "./prisma";

/** Throws unless the database answers. */
export async function checkDatabase() {
  await prisma.$queryRaw`SELECT 1`;
}

/** Closes this process's database connections (at shutdown). */
export async function disconnectDatabase() {
  await prisma.$disconnect();
}

/** A unique constraint refused the write. */
export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}
