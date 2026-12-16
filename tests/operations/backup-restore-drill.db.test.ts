// The restore drill: a scheduled backup of a live install, restored into a
// fresh install, comes back whole: the same rows, the same stored files
// byte for byte, the provider key still opening with the vault key, and no
// signed-in browser. Then the restore's own refusals, against Postgres.
import crypto from "node:crypto";
import { createReadStream, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/platform/db/prisma";
import { getVaultProvider } from "@/platform/vault";
import { migrateDeploy } from "../../scripts/migrate-deploy";
import { folderDestination } from "@/modules/operations/infrastructure/backup-destinations";
import { restoreBackup, RestoreNotAllowed } from "@/modules/operations/infrastructure/backup-runner";
import { runScheduledBackup, scheduleDailyBackup } from "@/modules/operations/infrastructure/scheduled-backup";
import { getBackupSettings, requestBackupNow, saveBackupSettings } from "@/modules/operations/infrastructure/backup-settings";
import { isBackupName } from "@/modules/operations/domain/backup-names";
import { testContext, testWorkerContext } from "../support/context";
import { dropDatabase, freshDatabase, MemoryStore, rows, seedInstall, type InstallFixture } from "./support/install-fixture";

const ctx = testContext("backup-drill");
const workerCtx = testWorkerContext();
const key = crypto.randomBytes(32).toString("base64");
const DRILL = "batmail_restore_drill";
const folder = mkdtempSync(join(tmpdir(), "batmail-drill-"));
const source = new MemoryStore();
let fixture: InstallFixture;
let drillUrl: string;
let backupPath: string;

const environment = () => ({
  MIGRATION_DATABASE_URL: process.env.DATABASE_URL,
  BACKUP_ENCRYPTION_KEY: key,
  BACKUP_DIR: folder,
});

const COUNT_TABLES = [
  "domains",
  "accounts",
  "provider_connections",
  "provider_connection_credentials",
  "domain_provider_setups",
  "messages",
  "message_recipients",
  "message_attachments",
  "mailbox_items",
  "storage_objects",
  "threads",
  "vault_items",
  "audit_events",
];

async function tableCounts(databaseUrl: string) {
  const counts: Record<string, number> = {};
  for (const table of COUNT_TABLES) {
    counts[table] = Number((await rows<{ count: string }>(databaseUrl, `SELECT count(*) FROM public.${table}`))[0]!.count);
  }
  return counts;
}

beforeAll(async () => {
  fixture = await seedInstall(ctx, source);
  drillUrl = await freshDatabase(DRILL);
  await migrateDeploy(drillUrl, { check: false });
});

afterAll(async () => {
  await dropDatabase(DRILL);
  rmSync(folder, { recursive: true, force: true });
});

describe("scheduled backups", () => {
  it("are on by default, to BACKUP_DIR, keeping seven", async () => {
    const view = await getBackupSettings(ctx);
    expect(view).toMatchObject({ enabled: true, destination: "FOLDER", folderPath: null, keepCount: 7, last: null });
  });

  it("are queued once a day, and not at all when turned off", async () => {
    const day = new Date("2026-12-10T03:00:00Z");
    await scheduleDailyBackup(workerCtx, day);
    await scheduleDailyBackup(workerCtx, new Date("2026-12-10T21:00:00Z"));
    await scheduleDailyBackup(workerCtx, new Date("2026-12-11T03:00:00Z"));
    expect(await prisma.job.count({ where: { type: "operations.backup" } })).toBe(2);

    await saveBackupSettings(ctx, {
      enabled: false,
      destination: "FOLDER",
      folderPath: null,
      bucketName: null,
      bucketPrefix: null,
      bucketEndpoint: null,
      bucketRegion: null,
      bucketAccessKeyId: null,
      keepCount: 7,
    });
    await scheduleDailyBackup(workerCtx, new Date("2026-12-12T03:00:00Z"));
    expect(await prisma.job.count({ where: { type: "operations.backup" } })).toBe(2);
    await prisma.job.deleteMany({ where: { type: "operations.backup" } });
  });

  it("writes an encrypted full backup to the folder and records the result", async () => {
    const result = await runScheduledBackup(workerCtx, "owner", { environment: environment(), store: source });
    expect(result).toMatchObject({ result: "SUCCEEDED" });
    if (result.result !== "SUCCEEDED") throw new Error("backup failed");
    backupPath = result.location;
    expect(backupPath.startsWith(folder)).toBe(true);
    expect(isBackupName("scheduled", backupPath.slice(folder.length + 1))).toBe(true);
    expect(statSync(backupPath).mode & 0o777).toBe(0o600);
    expect(readdirSync(folder).some((name) => name.endsWith(".partial"))).toBe(false);

    const view = await getBackupSettings(ctx);
    expect(view.last).toMatchObject({ result: "SUCCEEDED", fileName: backupPath, errorCode: null });
    expect(view.last?.bytes).toBe(statSync(backupPath).size);
    const audit = await prisma.auditEvent.findFirst({ where: { action: "operations.backup.complete" } });
    expect(audit).toMatchObject({ result: "SUCCEEDED", reasonCode: "owner" });
  });

  it("restores into a fresh install: every row, every needed file, the vault, no browser", async () => {
    const target = new MemoryStore();
    const before = await tableCounts(process.env.DATABASE_URL!);
    const result = await restoreBackup({
      databaseUrl: drillUrl,
      key: Buffer.from(key, "base64"),
      store: target,
      open: () => createReadStream(backupPath),
      replace: false,
    });
    expect(result.objectsAdded).toBe(2);
    const after = await tableCounts(drillUrl);
    // The backup's own audit event was written after its snapshot.
    expect({ ...after, audit_events: before.audit_events }).toEqual(before);

    for (const [name, bytes] of source.objects) expect(target.objects.get(name)?.equals(bytes), name).toBe(true);
    expect(target.objects.size).toBe(source.objects.size);

    const [message] = await rows<{ subject: string }>(drillUrl, "SELECT subject FROM public.messages WHERE id = $1", [
      fixture.messageId,
    ]);
    expect(message?.subject).toBe("Quarterly figures, attached");
    const [item] = await rows(drillUrl, "SELECT * FROM public.vault_items WHERE id = $1", [fixture.credentialVaultItemId]);
    expect(
      getVaultProvider().decrypt({
        id: item!.id,
        purpose: item!.purpose,
        ciphertext: item!.ciphertext,
        nonce: item!.nonce,
        authTag: item!.auth_tag,
        wrappedDataKey: item!.wrapped_data_key,
        wrappedDataKeyNonce: item!.wrapped_data_key_nonce,
        wrappedDataKeyAuthTag: item!.wrapped_data_key_auth_tag,
        keyVersion: item!.key_version,
      }),
    ).toMatch(/^re_test_key_/);
    expect(await rows(drillUrl, "SELECT 1 FROM public.sessions")).toHaveLength(0);
  });

  it("refuses an install that already holds data unless told to replace it", async () => {
    const open = () => createReadStream(backupPath);
    await expect(
      restoreBackup({ databaseUrl: drillUrl, key: Buffer.from(key, "base64"), store: new MemoryStore(), open, replace: false }),
    ).rejects.toBeInstanceOf(RestoreNotAllowed);

    // A change after the backup is undone by --replace.
    await rows(drillUrl, "UPDATE public.mailbox_items SET is_read = true");
    await rows(drillUrl, "INSERT INTO public.threads DEFAULT VALUES");
    const target = new MemoryStore();
    await restoreBackup({ databaseUrl: drillUrl, key: Buffer.from(key, "base64"), store: target, open, replace: true });
    const [item] = await rows<{ is_read: boolean }>(drillUrl, "SELECT is_read FROM public.mailbox_items");
    expect(item?.is_read).toBe(false);
    expect(await rows(drillUrl, "SELECT 1 FROM public.threads")).toHaveLength(1);
  });

  it("refuses another key and a damaged file, changing nothing", async () => {
    const open = () => createReadStream(backupPath);
    const target = new MemoryStore();
    await expect(
      restoreBackup({ databaseUrl: drillUrl, key: crypto.randomBytes(32), store: target, open, replace: true }),
    ).rejects.toThrow(/damaged, cut off, or not one this BACKUP_ENCRYPTION_KEY opens/);
    const damaged = join(folder, "damaged.backup");
    const bytes = await import("node:fs").then((fs) => fs.readFileSync(backupPath));
    bytes[bytes.length - 40] ^= 0xff;
    writeFileSync(damaged, bytes);
    await expect(
      restoreBackup({
        databaseUrl: drillUrl,
        key: Buffer.from(key, "base64"),
        store: target,
        open: () => createReadStream(damaged),
        replace: true,
      }),
    ).rejects.toThrow(/Nothing was changed/);
    expect(target.objects.size).toBe(0);
    rmSync(damaged);
  });

  it("refuses while the web app or worker is connected", async () => {
    // A worker connected to the drill's database.
    const workerUrl = new URL(process.env.WORKER_DATABASE_URL!);
    workerUrl.pathname = `/${DRILL}`;
    const pg = await import("pg");
    const worker = new pg.default.Client({ connectionString: workerUrl.toString() });
    await worker.connect();
    try {
      await expect(
        restoreBackup({
          databaseUrl: drillUrl,
          key: Buffer.from(key, "base64"),
          store: new MemoryStore(),
          open: () => createReadStream(backupPath),
          replace: true,
        }),
      ).rejects.toThrow(/still connected/);
    } finally {
      await worker.end();
    }
  });

  it("keeps the newest few, leaving other files alone", async () => {
    await saveBackupSettings(ctx, {
      enabled: true,
      destination: "FOLDER",
      folderPath: folder,
      bucketName: null,
      bucketPrefix: null,
      bucketEndpoint: null,
      bucketRegion: null,
      bucketAccessKeyId: null,
      keepCount: 2,
    });
    writeFileSync(join(folder, "notes.txt"), "mine");
    let clock = Date.parse("2027-01-01T03:00:00Z");
    for (let run = 0; run < 3; run += 1) {
      clock += 86_400_000;
      const at = clock;
      const result = await runScheduledBackup(workerCtx, "scheduled", {
        environment: environment(),
        store: source,
        now: () => new Date(at),
      });
      expect(result.result).toBe("SUCCEEDED");
    }
    const names = readdirSync(folder).sort();
    expect(names.filter((name) => isBackupName("scheduled", name))).toEqual([
      "batmail-scheduled-20270103T030000Z.backup",
      "batmail-scheduled-20270104T030000Z.backup",
    ]);
    expect(names).toContain("notes.txt");
  });

  it("records a failure in plain terms and keeps nothing", async () => {
    const result = await runScheduledBackup(workerCtx, "owner", {
      environment: environment(),
      store: source,
      destination: folderDestination("/dev/null/batmail"),
    });
    expect(result).toEqual({ result: "FAILED", code: "DESTINATION_NOT_FOUND" });
    expect((await getBackupSettings(ctx)).last).toMatchObject({ result: "FAILED", errorCode: "DESTINATION_NOT_FOUND" });

    // A stored file missing from storage: refused, no backup kept.
    const missing = new MemoryStore();
    const before = readdirSync(folder).length;
    const incomplete = await runScheduledBackup(workerCtx, "owner", {
      environment: environment(),
      store: missing,
      now: () => new Date("2027-02-01T00:00:00Z"),
    });
    expect(incomplete).toEqual({ result: "FAILED", code: "MAIL_FILE_MISSING" });
    expect(readdirSync(folder)).toHaveLength(before);

    const noKey = await runScheduledBackup(workerCtx, "owner", {
      environment: { ...environment(), BACKUP_ENCRYPTION_KEY: "" },
      store: source,
    });
    expect(noKey).toEqual({ result: "FAILED", code: "BACKUP_KEY_INVALID" });
  });

  it("queues Back up now once at a time", async () => {
    await prisma.job.deleteMany({ where: { type: "operations.backup" } });
    expect(await requestBackupNow(ctx)).toEqual({ queued: true });
    expect(await requestBackupNow(ctx)).toEqual({ queued: false });
    expect((await getBackupSettings(ctx)).running).toBe(true);
    await prisma.job.deleteMany({ where: { type: "operations.backup" } });
  });

  it("keeps a bucket's secret key in the vault and never shows it", async () => {
    const view = await saveBackupSettings(ctx, {
      enabled: true,
      destination: "BUCKET",
      folderPath: null,
      bucketName: "batmail-backups",
      bucketPrefix: "nightly/",
      bucketEndpoint: "https://s3.example.com",
      bucketRegion: "auto",
      bucketAccessKeyId: "AKIAEXAMPLE",
      bucketSecretAccessKey: "secret-key-that-stays-private",
      keepCount: 5,
    });
    expect(view).toMatchObject({ destination: "BUCKET", bucketName: "batmail-backups", bucketSecretStored: true });
    expect(JSON.stringify(view)).not.toContain("secret-key-that-stays-private");
    const stored = await prisma.backupSettings.findUniqueOrThrow({ where: { id: 1 } });
    const vaultItem = await prisma.vaultItem.findUniqueOrThrow({ where: { id: stored.bucketSecretVaultItemId! } });
    expect(vaultItem.purpose).toBe("BACKUP_DESTINATION_CREDENTIAL");

    // Saving again without the secret keeps it; dropping the keys removes it.
    const again = {
      enabled: true,
      destination: "BUCKET" as const,
      folderPath: null,
      bucketName: "batmail-backups",
      bucketPrefix: "nightly/",
      bucketEndpoint: "https://s3.example.com",
      bucketRegion: "auto",
      bucketAccessKeyId: "AKIAEXAMPLE",
      bucketSecretAccessKey: "",
      keepCount: 6,
    };
    await saveBackupSettings(ctx, again);
    expect((await prisma.backupSettings.findUniqueOrThrow({ where: { id: 1 } })).bucketSecretVaultItemId).toBe(
      stored.bucketSecretVaultItemId,
    );
    await saveBackupSettings(ctx, { ...again, bucketAccessKeyId: null });
    expect(await prisma.vaultItem.count({ where: { id: stored.bucketSecretVaultItemId! } })).toBe(0);
  });
});
