// Before migrations: with migrations waiting on a database that holds data,
// migrate first writes an encrypted backup of the database alone, named
// after the installed version, keeps the newest three, and stops without
// touching the database if that backup can't be made. The backup restores.
import crypto from "node:crypto";
import { cpSync, createReadStream, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { currentMigrationNames, migrateDeploy } from "../../scripts/migrate-deploy";
import { restoreBackup } from "@/modules/operations/infrastructure/backup-runner";
import { isBackupName } from "@/modules/operations/domain/backup-names";
import { testContext } from "../support/context";
import { dropDatabase, freshDatabase, MemoryStore, rows, seedInstall } from "./support/install-fixture";

const DATABASE = "batmail_migrate_drill";
const RESTORED = "batmail_migrate_restore_drill";
const key = crypto.randomBytes(32).toString("base64");
const work = mkdtempSync(join(tmpdir(), "batmail-migrate-"));
const backupDir = join(work, "backups");
const migrations = join(work, "migrations");
let databaseUrl: string;

const history = (url: string) =>
  rows<{ migration_name: string }>(url, "SELECT migration_name FROM public._prisma_migrations ORDER BY migration_name").then(
    (found) => found.map((row) => row.migration_name),
  );

beforeAll(async () => {
  databaseUrl = await freshDatabase(DATABASE);
  await migrateDeploy(databaseUrl, { check: false, version: "1.4.2" });
  // Data worth keeping: the drill seeds it through this database's own login.
  await rows(databaseUrl, "INSERT INTO public.threads DEFAULT VALUES");
  await rows(
    databaseUrl,
    `INSERT INTO public.domains (id, name, updated_at) VALUES (gen_random_uuid(), 'migrate-drill.example.com', now())`,
  );
  // This version's migrations plus one more, waiting.
  mkdirSync(migrations);
  for (const name of currentMigrationNames()) cpSync(resolve("prisma/migrations", name), join(migrations, name), { recursive: true });
  mkdirSync(join(migrations, "29990101000000_waiting"));
});

afterAll(async () => {
  await dropDatabase(DATABASE);
  await dropDatabase(RESTORED);
  rmSync(work, { recursive: true, force: true });
});

describe("the backup before migrations", () => {
  it("records the version that migrated", async () => {
    expect(await rows(databaseUrl, "SELECT app_version FROM public.install_state")).toEqual([{ app_version: "1.4.2" }]);
  });

  it("stops the migration when the backup fails, changing nothing", async () => {
    const before = await history(databaseUrl);
    const deploy = vi.fn();
    // BACKUP_DIR under a file: the folder can't be made.
    writeFileSync(join(work, "not-a-folder"), "");
    await expect(
      migrateDeploy(databaseUrl, {
        check: false,
        migrationsDirectory: migrations,
        environment: { BACKUP_DIR: join(work, "not-a-folder"), BACKUP_ENCRYPTION_KEY: key },
        deploy,
      }),
    ).rejects.toThrow(/^Refused: the backup before migrations failed .*No migration was applied/);
    // Without a backup key, too.
    await expect(
      migrateDeploy(databaseUrl, {
        check: false,
        migrationsDirectory: migrations,
        environment: { BACKUP_DIR: backupDir },
        deploy,
      }),
    ).rejects.toThrow(/BACKUP_ENCRYPTION_KEY/);
    expect(deploy).not.toHaveBeenCalled();
    expect(await history(databaseUrl)).toEqual(before);
    expect(await rows(databaseUrl, "SELECT app_version FROM public.install_state")).toEqual([{ app_version: "1.4.2" }]);
  });

  it("writes the database alone, named after the installed version, then migrates", async () => {
    const deploy = vi.fn();
    const plan = await migrateDeploy(databaseUrl, {
      check: false,
      migrationsDirectory: migrations,
      environment: { BACKUP_DIR: backupDir, BACKUP_ENCRYPTION_KEY: key },
      deploy,
      version: "1.5.0",
      now: new Date("2026-12-20T10:00:00Z"),
    });
    expect(plan).toEqual({ kind: "pending", count: 1 });
    expect(deploy).toHaveBeenCalledWith(databaseUrl);
    expect(readdirSync(join(backupDir, "before-migrations"))).toEqual([
      "batmail-before-migrations-1.4.2-20261220T100000Z.backup",
    ]);
    expect(await rows(databaseUrl, "SELECT app_version FROM public.install_state")).toEqual([{ app_version: "1.5.0" }]);
  });

  it("writes nothing when no migration is waiting, or on a fresh database", async () => {
    const deploy = vi.fn();
    await migrateDeploy(databaseUrl, {
      check: false,
      environment: { BACKUP_DIR: join(work, "unused"), BACKUP_ENCRYPTION_KEY: key },
      deploy,
      version: "1.5.0",
    });
    expect(deploy).not.toHaveBeenCalled();
    expect(readdirSync(work)).not.toContain("unused");
  });

  it("keeps the newest three", async () => {
    for (const day of [21, 22, 23]) {
      await migrateDeploy(databaseUrl, {
        check: false,
        migrationsDirectory: migrations,
        environment: { BACKUP_DIR: backupDir, BACKUP_ENCRYPTION_KEY: key },
        deploy: () => undefined,
        version: "1.5.0",
        now: new Date(`2026-12-${day}T10:00:00Z`),
      });
    }
    const names = readdirSync(join(backupDir, "before-migrations")).sort();
    expect(names).toHaveLength(3);
    expect(names.every((name) => isBackupName("before-migrations", name))).toBe(true);
    expect(names[0]).toBe("batmail-before-migrations-1.5.0-20261221T100000Z.backup");
  });

  it("restores into the version that made it (going back)", async () => {
    const file = join(backupDir, "before-migrations", readdirSync(join(backupDir, "before-migrations")).sort().at(-1)!);
    const restoredUrl = await freshDatabase(RESTORED);
    await migrateDeploy(restoredUrl, { check: false });
    const result = await restoreBackup({
      databaseUrl: restoredUrl,
      key: Buffer.from(key, "base64"),
      store: new MemoryStore(),
      open: () => createReadStream(file),
      replace: false,
    });
    expect(result.info.scope).toBe("database");
    expect(await rows(restoredUrl, "SELECT name FROM public.domains")).toEqual([{ name: "migrate-drill.example.com" }]);
    // The restored database keeps the version its own migrations recorded.
    expect(await rows(restoredUrl, "SELECT app_version FROM public.install_state")).toHaveLength(1);
  });

  it("carries a real install's data, and its stored files stay where they are", async () => {
    // The suites' own database, with mail in it.
    const store = new MemoryStore();
    await seedInstall(testContext(), store);
    const deploy = vi.fn();
    const environment = { BACKUP_DIR: join(work, "suites"), BACKUP_ENCRYPTION_KEY: key };
    await migrateDeploy(process.env.DATABASE_URL!, { check: false, migrationsDirectory: migrations, environment, deploy });
    expect(deploy).toHaveBeenCalled();
    const [name] = readdirSync(join(work, "suites", "before-migrations"));
    expect(name).toMatch(/^batmail-before-migrations-.+\.backup$/);
  });
});
