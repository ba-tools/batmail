// The daily backup the worker writes: the database and every stored mail
// file it needs, encrypted with BACKUP_ENCRYPTION_KEY, to the folder or
// bucket chosen in Settings → Backups, keeping the newest few.
//
// The backup reads every table, so it connects with BACKUP_DATABASE_URL, or
// the migration login (MIGRATION_DATABASE_URL) when that isn't set; the
// worker's own login can't see the whole database, by design.
import pg from "pg";
import { Prisma } from "@/generated/prisma/client";
import type { RequestContext } from "@/platform/context";
import { prisma } from "@/platform/db/prisma";
import { appendAuditEvent } from "@/platform/audit";
import { enqueueJob } from "@/platform/jobs/infrastructure/job-queue";
import { publish } from "@/platform/live-updates";
import { getVaultProvider } from "@/platform/vault";
import { logPrivateError } from "@/platform/telemetry/safe-logging";
import { backupFileName } from "@/modules/operations/domain/backup-names";
import { BackupFormatError, parseBackupKey } from "@/modules/operations/domain/backup-format";
import { BackupIncomplete } from "@/modules/operations/domain/stack-backup";
import {
  bucketDestination,
  folderDestination,
  pruneBackups,
  type BackupDestination,
} from "@/modules/operations/infrastructure/backup-destinations";
import {
  BACKUP_JOB,
  defaultBackupFolder,
  readBackupSettings,
  type StoredBackupSettings,
} from "@/modules/operations/infrastructure/backup-settings";
import { writeBackup } from "@/modules/operations/infrastructure/backup-runner";
import {
  s3ClientFor,
  s3ObjectStore,
  storageSettingsFrom,
  type ObjectStore,
} from "@/modules/operations/infrastructure/object-store";

const DAY_MS = 24 * 60 * 60 * 1000;

type Environment = Readonly<Record<string, string | undefined>>;

/** Once a day, when scheduled backups are on. */
export async function scheduleDailyBackup(ctx: RequestContext, now = new Date()) {
  const settings = await readBackupSettings(ctx);
  if (!settings.enabled) return 0;
  await enqueueJob(prisma, ctx, {
    queue: "maintenance",
    type: BACKUP_JOB,
    payload: { trigger: "scheduled" },
    idempotencyKey: `scheduled-backup:${Math.floor(now.getTime() / DAY_MS)}`,
    runAt: now,
    maxAttempts: 1,
  });
  return 1;
}

export class BackupRunFailed extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
    this.name = "BackupRunFailed";
  }
}

export function backupDatabaseUrl(environment: Environment) {
  const url = environment.BACKUP_DATABASE_URL?.trim() || environment.MIGRATION_DATABASE_URL?.trim();
  if (!url) throw new BackupRunFailed("BACKUP_DATABASE_MISSING");
  return url;
}

/** A vault secret read with the backup's own login (the worker's can't). */
async function readSecretDirect(databaseUrl: string, id: string) {
  const client = new pg.Client({ connectionString: databaseUrl, application_name: "batmail-backup" });
  client.on("error", () => {});
  await client.connect();
  try {
    const result = await client.query(
      `SELECT id, purpose, ciphertext, nonce, auth_tag, wrapped_data_key, wrapped_data_key_nonce,
              wrapped_data_key_auth_tag, key_version
         FROM public.vault_items WHERE id = $1 AND purpose = 'BACKUP_DESTINATION_CREDENTIAL'`,
      [id],
    );
    const row = result.rows[0];
    if (!row) throw new BackupRunFailed("BUCKET_SECRET_MISSING");
    return getVaultProvider().decrypt({
      id: row.id,
      purpose: row.purpose,
      ciphertext: row.ciphertext,
      nonce: row.nonce,
      authTag: row.auth_tag,
      wrappedDataKey: row.wrapped_data_key,
      wrappedDataKeyNonce: row.wrapped_data_key_nonce,
      wrappedDataKeyAuthTag: row.wrapped_data_key_auth_tag,
      keyVersion: row.key_version,
    });
  } finally {
    await client.end().catch(() => undefined);
  }
}

export async function destinationFor(
  settings: StoredBackupSettings,
  environment: Environment,
  databaseUrl: string,
): Promise<BackupDestination> {
  if (settings.destination === "FOLDER") {
    return folderDestination(settings.folderPath ?? defaultBackupFolder(environment));
  }
  if (!settings.bucketName) throw new BackupRunFailed("BUCKET_NAME_MISSING");
  const own = storageSettingsFrom((name) => environment[name]);
  const credentials =
    settings.bucketAccessKeyId && settings.bucketSecretVaultItemId
      ? {
          accessKeyId: settings.bucketAccessKeyId,
          secretAccessKey: await readSecretDirect(databaseUrl, settings.bucketSecretVaultItemId),
        }
      : { accessKeyId: own.accessKeyId, secretAccessKey: own.secretAccessKey };
  const client = s3ClientFor({
    endpoint: settings.bucketEndpoint ?? own.endpoint,
    region: settings.bucketRegion ?? own.region,
    ...credentials,
  });
  return bucketDestination({ client, bucket: settings.bucketName, prefix: settings.bucketPrefix ?? "" });
}

/** A short code for the Settings page; never a message with a path or a key. */
export function backupErrorCode(error: unknown) {
  if (error instanceof BackupRunFailed) return error.code;
  if (error instanceof BackupIncomplete) return "MAIL_FILE_MISSING";
  if (error instanceof BackupFormatError) return "BACKUP_KEY_INVALID";
  const code = (error as { code?: unknown })?.code;
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") return "DESTINATION_NOT_WRITABLE";
  if (code === "ENOSPC") return "DESTINATION_FULL";
  if (code === "ENOENT" || code === "ENOTDIR") return "DESTINATION_NOT_FOUND";
  if (code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "ETIMEDOUT") return "UNREACHABLE";
  const name = error instanceof Error ? error.name : "";
  if (name === "NoSuchBucket") return "BUCKET_NOT_FOUND";
  if (name === "AccessDenied" || name === "InvalidAccessKeyId" || name === "SignatureDoesNotMatch") return "BUCKET_ACCESS_DENIED";
  return "BACKUP_FAILED";
}

type RunRecord = {
  lastStartedAt?: Date;
  lastFinishedAt?: Date | null;
  lastResult?: "SUCCEEDED" | "FAILED" | null;
  lastFileName?: string | null;
  lastBytes?: bigint | null;
  lastErrorCode?: string | null;
};

const RUN_COLUMNS: Record<keyof RunRecord, string> = {
  lastStartedAt: "last_started_at",
  lastFinishedAt: "last_finished_at",
  lastResult: "last_result",
  lastFileName: "last_file_name",
  lastBytes: "last_bytes",
  lastErrorCode: "last_error_code",
};

/**
 * Records a run in the settings row, making the row with its defaults when
 * the owner never saved settings. Only the last-run columns are named: the
 * worker's login may write nothing else there, and an upsert through the
 * client would also send the defaults of the owner's own choices.
 */
async function recordRun(database: Pick<Prisma.TransactionClient, "$executeRaw">, data: RunRecord) {
  const entries = (Object.keys(RUN_COLUMNS) as Array<keyof RunRecord>).filter((key) => data[key] !== undefined);
  const columns = entries.map((key) => Prisma.raw(`"${RUN_COLUMNS[key]}"`));
  const values = entries.map((key) =>
    key === "lastResult" ? Prisma.sql`${data[key]}::"BackupRunResult"` : Prisma.sql`${data[key]}`,
  );
  await database.$executeRaw`
    INSERT INTO public.backup_settings (id, ${Prisma.join(columns)})
    VALUES (1, ${Prisma.join(values)})
    ON CONFLICT (id) DO UPDATE
      SET ${Prisma.join(columns.map((column) => Prisma.sql`${column} = EXCLUDED.${column}`))}
  `;
}

export type BackupRunDependencies = {
  environment?: Environment;
  /** The mail buckets; the install's own storage by default. */
  store?: ObjectStore;
  destination?: BackupDestination;
  now?: () => Date;
};

/** Runs one backup and records how it went; never throws for a failed backup. */
export async function runScheduledBackup(
  ctx: RequestContext,
  trigger: "scheduled" | "owner",
  dependencies: BackupRunDependencies = {},
) {
  const environment = dependencies.environment ?? process.env;
  const now = dependencies.now ?? (() => new Date());
  const settings = await readBackupSettings(ctx);
  const startedAt = now();
  await recordRun(prisma, { lastStartedAt: startedAt, lastFinishedAt: null, lastResult: null, lastErrorCode: null });
  await publish("settings");
  try {
    const databaseUrl = backupDatabaseUrl(environment);
    const key = parseBackupKey(environment.BACKUP_ENCRYPTION_KEY);
    const destination = dependencies.destination ?? (await destinationFor(settings, environment, databaseUrl));
    const store = dependencies.store ?? s3ObjectStore(storageSettingsFrom((name) => environment[name]));
    const sink = await destination.open(backupFileName("scheduled", startedAt));
    const written = await writeBackup({ databaseUrl, key, scope: "full", sink, store, now: startedAt });
    const removed = await pruneBackups(destination, "scheduled", settings.keepCount);
    await prisma.$transaction(async (transaction) => {
      const data = {
        lastFinishedAt: now(),
        lastResult: "SUCCEEDED" as const,
        lastFileName: written.location,
        lastBytes: BigInt(written.bytes),
        lastErrorCode: null,
      };
      await recordRun(transaction, data);
      await appendAuditEvent(transaction, ctx, {
        action: "operations.backup.complete",
        targetType: "install",
        targetId: null,
        reasonCode: trigger,
        safeMetadata: { messageCount: written.info.counts.messages ?? 0, affectedCount: removed.length },
        recovery: { reversible: false },
      });
    });
    await publish("settings");
    return { result: "SUCCEEDED" as const, location: written.location, bytes: written.bytes, removed };
  } catch (error) {
    const code = backupErrorCode(error);
    logPrivateError("operations_backup_failed", { code });
    await prisma.$transaction(async (transaction) => {
      const data = { lastFinishedAt: now(), lastResult: "FAILED" as const, lastErrorCode: code };
      await recordRun(transaction, data);
      await appendAuditEvent(transaction, ctx, {
        action: "operations.backup.complete",
        targetType: "install",
        targetId: null,
        result: "FAILED",
        reasonCode: code,
        recovery: { reversible: false },
      });
    });
    await publish("settings");
    return { result: "FAILED" as const, code };
  }
}
