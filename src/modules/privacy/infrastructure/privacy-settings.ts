import { prisma } from "@/platform/db/prisma";
import type { RequestContext } from "@/platform/context";
import { appendAuditEvent } from "@/platform/audit/infrastructure/audit-events";
import { publish } from "@/platform/live-updates";
import {
  DEFAULT_PRIVACY_SETTINGS,
  type PrivacySettings,
  type RemoteContentDefault,
} from "@/modules/privacy/domain/privacy-settings";

function fromRow(row: { remoteContent: string } | null): PrivacySettings {
  if (!row) return DEFAULT_PRIVACY_SETTINGS;
  return { remoteContent: row.remoteContent === "LOAD" ? "load" : "block" };
}

/** The install's privacy choices; the defaults until one is changed. */
export async function getPrivacySettings(_ctx: RequestContext): Promise<PrivacySettings> {
  return fromRow(
    await prisma.privacySettings.findUnique({ where: { id: true }, select: { remoteContent: true } }),
  );
}

/** Changes the remote-content default; audited, and every open browser follows. */
export async function updatePrivacySettings(
  ctx: RequestContext,
  input: { remoteContent: RemoteContentDefault },
): Promise<PrivacySettings> {
  const remoteContent = input.remoteContent === "load" ? "LOAD" : "BLOCK";
  return prisma.$transaction(async (transaction) => {
    const before = fromRow(
      await transaction.privacySettings.findUnique({ where: { id: true }, select: { remoteContent: true } }),
    );
    const row = await transaction.privacySettings.upsert({
      where: { id: true },
      create: { id: true, remoteContent },
      update: { remoteContent },
      select: { remoteContent: true },
    });
    const after = fromRow(row);
    if (before.remoteContent !== after.remoteContent) {
      await appendAuditEvent(transaction, ctx, {
        action: "privacy.remote_content_default.update",
        targetType: "install",
        safeMetadata: { remoteContent: after.remoteContent },
        recovery: { reversible: true },
      });
      await publish("settings", transaction);
    }
    return after;
  });
}
