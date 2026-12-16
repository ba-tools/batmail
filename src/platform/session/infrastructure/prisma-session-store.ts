import { prisma } from "@/platform/db/prisma";
import type { SessionRecord, SessionStore } from "../application/session-service";

const columns = {
  id: true,
  accessKeyFingerprint: true,
  deviceLabel: true,
  createdAt: true,
  lastSeenAt: true,
  expiresAt: true,
  revokedAt: true,
} as const;

export class PrismaSessionStore implements SessionStore {
  async create(input: {
    tokenHash: string;
    accessKeyFingerprint: string;
    deviceLabel: string;
    now: Date;
    expiresAt: Date;
  }): Promise<SessionRecord> {
    return prisma.session.create({
      data: {
        tokenHash: input.tokenHash,
        accessKeyFingerprint: input.accessKeyFingerprint,
        deviceLabel: input.deviceLabel,
        createdAt: input.now,
        lastSeenAt: input.now,
        expiresAt: input.expiresAt,
      },
      select: columns,
    });
  }

  async findByTokenHash(tokenHash: string) {
    return prisma.session.findUnique({ where: { tokenHash }, select: columns });
  }

  async touch(id: string, lastSeenAt: Date, expiresAt: Date) {
    await prisma.session.updateMany({
      where: { id, revokedAt: null },
      data: { lastSeenAt, expiresAt },
    });
  }

  async revoke(id: string, now: Date) {
    await prisma.session.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: now } });
  }

  async revokeAllExcept(id: string, now: Date) {
    const result = await prisma.session.updateMany({
      where: { id: { not: id }, revokedAt: null },
      data: { revokedAt: now },
    });
    return result.count;
  }

  async revokeOtherKeys(accessKeyFingerprint: string, now: Date) {
    const result = await prisma.session.updateMany({
      where: { accessKeyFingerprint: { not: accessKeyFingerprint }, revokedAt: null },
      data: { revokedAt: now },
    });
    return result.count;
  }

  async listActive(now: Date) {
    return prisma.session.findMany({
      where: { revokedAt: null, expiresAt: { gt: now } },
      orderBy: { lastSeenAt: "desc" },
      select: columns,
    });
  }
}
