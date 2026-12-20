// Settings → Backups: the owner's choices and the last run's result.
import crypto from "node:crypto";
import { resolve } from "node:path";
import type { BackupSettings } from "@/generated/prisma/client";
import type { RequestContext } from "@/platform/context";
import { prisma } from "@/platform/db/prisma";
import { appendAuditEvent } from "@/platform/audit";
import { enqueueJob } from "@/platform/jobs/infrastructure/job-queue";
import { publish } from "@/platform/live-updates";
import { createVaultItem, deleteVaultItem } from "@/platform/vault";
import {
  backupSettingsInput,
  backupsStayOnThisMachine,
  DEFAULT_KEEP_COUNT,
  type BackupSettingsView,
} from "@/modules/operations/domain/backup-settings";

export const BACKUP_JOB = "operations.backup";

/** The folder backups go to when the owner picks none: BACKUP_DIR, else ./backups. */
export function defaultBackupFolder(environment: Readonly<Record<string, string | undefined>> = process.env) {
  // A runtime folder, never part of the server bundle: keep the build from tracing the project.
  return resolve(/*turbopackIgnore: true*/ environment.BACKUP_DIR?.trim() || "backups");
}

export type StoredBackupSettings = Omit<BackupSettings, "updatedAt" | "lastBytes"> & {
  lastBytes: bigint | null;
};

const DEFAULTS: StoredBackupSettings = {
  id: 1,
  enabled: true,
  destination: "FOLDER",
  folderPath: null,
  bucketName: null,
  bucketPrefix: null,
  bucketEndpoint: null,
  bucketRegion: null,
  bucketAccessKeyId: null,
  bucketSecretVaultItemId: null,
  keepCount: DEFAULT_KEEP_COUNT,
  lastStartedAt: null,
  lastFinishedAt: null,
  lastResult: null,
  lastFileName: null,
  lastBytes: null,
  lastErrorCode: null,
};

export async function readBackupSettings(_ctx: RequestContext): Promise<StoredBackupSettings> {
  const row = await prisma.backupSettings.findUnique({ where: { id: 1 } });
  return row ?? DEFAULTS;
}

async function backupRunning() {
  const job = await prisma.job.findFirst({
    where: { type: BACKUP_JOB, status: { in: ["PENDING", "RUNNING"] } },
    select: { id: true },
  });
  return Boolean(job);
}

export async function getBackupSettings(ctx: RequestContext): Promise<BackupSettingsView> {
  const [settings, running] = await Promise.all([readBackupSettings(ctx), backupRunning()]);
  const last =
    settings.lastStartedAt || settings.lastFinishedAt
      ? {
          startedAt: settings.lastStartedAt?.toISOString() ?? null,
          finishedAt: settings.lastFinishedAt?.toISOString() ?? null,
          result: settings.lastResult,
          fileName: settings.lastFileName,
          bytes: settings.lastBytes === null ? null : Number(settings.lastBytes),
          errorCode: settings.lastErrorCode,
        }
      : null;
  return {
    enabled: settings.enabled,
    destination: settings.destination,
    folderPath: settings.folderPath,
    defaultFolder: defaultBackupFolder(),
    bucketName: settings.bucketName,
    bucketPrefix: settings.bucketPrefix,
    bucketEndpoint: settings.bucketEndpoint,
    bucketRegion: settings.bucketRegion,
    bucketAccessKeyId: settings.bucketAccessKeyId,
    bucketSecretStored: Boolean(settings.bucketSecretVaultItemId),
    keepCount: settings.keepCount,
    last,
    running,
    staysHere: backupsStayOnThisMachine(settings.destination, settings.bucketEndpoint, process.env.S3_ENDPOINT),
  };
}

export class BackupSettingsError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "BackupSettingsError";
  }
}

export async function saveBackupSettings(ctx: RequestContext, body: unknown) {
  const parsed = backupSettingsInput.safeParse(body);
  if (!parsed.success) {
    throw new BackupSettingsError(parsed.error.issues[0]?.message?.match(/^[A-Z_]+$/) ? parsed.error.issues[0].message : "INVALID_SETTINGS");
  }
  const input = parsed.data;
  await prisma.$transaction(async (transaction) => {
    const current = await transaction.backupSettings.findUnique({ where: { id: 1 } });
    let secretId = current?.bucketSecretVaultItemId ?? null;
    const retired: string[] = [];
    if (!input.bucketAccessKeyId) {
      // No own keys: the install's storage keys are used, and any stored secret goes.
      if (secretId) retired.push(secretId);
      secretId = null;
    } else if (input.bucketSecretAccessKey) {
      if (secretId) retired.push(secretId);
      secretId = await createVaultItem(transaction, ctx, {
        purpose: "BACKUP_DESTINATION_CREDENTIAL",
        plaintext: input.bucketSecretAccessKey,
      });
    } else if (!secretId) {
      throw new BackupSettingsError("BUCKET_SECRET_REQUIRED");
    }
    const data = {
      enabled: input.enabled,
      destination: input.destination,
      folderPath: input.folderPath,
      bucketName: input.bucketName,
      bucketPrefix: input.bucketPrefix,
      bucketEndpoint: input.bucketEndpoint,
      bucketRegion: input.bucketRegion,
      bucketAccessKeyId: input.bucketAccessKeyId,
      bucketSecretVaultItemId: secretId,
      keepCount: input.keepCount,
      updatedAt: new Date(),
    };
    await transaction.backupSettings.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data });
    for (const id of retired) await deleteVaultItem(transaction, ctx, { id });
    await appendAuditEvent(transaction, ctx, {
      action: "operations.backup.settings.update",
      targetType: "install",
      targetId: null,
      safeMetadata: { secretStored: Boolean(secretId), requestedCount: input.keepCount },
      recovery: { reversible: true },
    });
    await publish("settings", transaction);
  });
  return getBackupSettings(ctx);
}

/** "Back up now": the worker runs it; one waiting run at a time. */
export async function requestBackupNow(ctx: RequestContext, now = new Date()) {
  if (await backupRunning()) return { queued: false };
  await prisma.$transaction(async (transaction) => {
    await enqueueJob(transaction, ctx, {
      queue: "maintenance",
      type: BACKUP_JOB,
      payload: { trigger: "owner" },
      idempotencyKey: `backup-now:${crypto.randomUUID()}`,
      runAt: now,
      maxAttempts: 1,
    });
    await appendAuditEvent(transaction, ctx, {
      action: "operations.backup.request",
      targetType: "install",
      targetId: null,
      recovery: { reversible: false },
    });
    await publish("settings", transaction);
  });
  return { queued: true };
}
