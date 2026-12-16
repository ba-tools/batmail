#!/usr/bin/env node
// Applies pending Prisma migrations with MIGRATION_DATABASE_URL (the owning
// login). DATABASE_URL stays the web app's limited login everywhere else.
//
// Before deploying, it reads the history table and refuses, changing
// nothing, when a migration failed part-way, when one it doesn't know is
// recorded as applied (a database from somewhere else, or a newer version),
// or when the update skips a version that must be installed first.
//
// With migrations waiting on a database that holds data, it first writes an
// encrypted backup of the database alone to BACKUP_DIR/before-migrations
// (named after the version that was installed, the newest three kept), and
// stops, changing nothing, if that backup fails.
//
//   --check   only say what would happen
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { APP_VERSION } from "../src/platform/config/version";
import { backupFileName, BEFORE_MIGRATIONS_KEEP } from "../src/modules/operations/domain/backup-names";
import { parseBackupKey } from "../src/modules/operations/domain/backup-format";
import { folderDestination, pruneBackups } from "../src/modules/operations/infrastructure/backup-destinations";
import { writeBackup } from "../src/modules/operations/infrastructure/backup-runner";
import { scriptArguments } from "./lib/arguments";

export type MigrationRow = {
  migration_name: string;
  checksum: string;
  finished_at: Date | null;
  rolled_back_at: Date | null;
};

/**
 * Versions an install must run before going further: `version` applies
 * `migration`, and later migrations rely on what the app did once it ran.
 * Empty until a release needs one.
 */
export type RequiredStop = { version: string; migration: string };
export const REQUIRED_STOPS: RequiredStop[] = [];

export type DeployPlan =
  | { kind: "fresh" }
  | { kind: "pending"; count: number }
  | { kind: "current" }
  | { kind: "refuse"; reason: string };

/** Decides what to do from the history table alone (null: no table yet). */
export function planDeploy(
  rows: MigrationRow[] | null,
  currentMigrations: string[],
  stops: RequiredStop[] = REQUIRED_STOPS,
): DeployPlan {
  if (rows === null || rows.length === 0) return { kind: "fresh" };

  const failed = rows.filter((row) => !row.finished_at && !row.rolled_back_at);
  if (failed.length > 0) {
    return {
      kind: "refuse",
      reason: `migration ${failed[0].migration_name} failed part-way; resolve it first`,
    };
  }
  const applied = rows.filter((row) => row.finished_at && !row.rolled_back_at);
  const current = new Set(currentMigrations);
  for (const row of applied) {
    if (!current.has(row.migration_name)) {
      return { kind: "refuse", reason: `unknown migration ${row.migration_name} is applied` };
    }
  }
  const names = new Set(applied.map((row) => row.migration_name));
  const pending = currentMigrations.filter((name) => !names.has(name));
  for (const stop of stops) {
    if (names.has(stop.migration) || !current.has(stop.migration)) continue;
    if (pending.some((name) => name > stop.migration)) {
      return {
        kind: "refuse",
        reason: `this update skips version ${stop.version}, which must be installed first. Install ${stop.version}, let it start, then update again`,
      };
    }
  }
  return pending.length === 0 ? { kind: "current" } : { kind: "pending", count: pending.length };
}

export function currentMigrationNames(directory = resolve("prisma/migrations")) {
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

async function withClient<T>(databaseUrl: string, run: (client: pg.Client) => Promise<T>) {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

async function readHistory(databaseUrl: string): Promise<MigrationRow[] | null> {
  return withClient(databaseUrl, async (client) => {
    const table = await client.query<{ exists: boolean }>(
      "SELECT to_regclass('public._prisma_migrations') IS NOT NULL AS exists",
    );
    if (!table.rows[0].exists) return null;
    const result = await client.query<MigrationRow>(
      `SELECT migration_name, checksum, finished_at, rolled_back_at
       FROM public._prisma_migrations ORDER BY migration_name`,
    );
    return result.rows;
  });
}

/** The version that last migrated this database, else its newest migration. */
async function installedVersion(databaseUrl: string, rows: MigrationRow[]) {
  const recorded = await withClient(databaseUrl, async (client) => {
    const table = await client.query<{ exists: boolean }>(
      "SELECT to_regclass('public.install_state') IS NOT NULL AS exists",
    );
    if (!table.rows[0].exists) return null;
    const result = await client.query<{ app_version: string }>("SELECT app_version FROM public.install_state WHERE id = 1");
    return result.rows[0]?.app_version ?? null;
  });
  if (recorded) return recorded;
  const applied = rows.filter((row) => row.finished_at && !row.rolled_back_at).map((row) => row.migration_name);
  return applied.sort().at(-1) ?? "unknown";
}

async function recordInstalledVersion(databaseUrl: string, version: string) {
  await withClient(databaseUrl, async (client) => {
    const table = await client.query<{ exists: boolean }>(
      "SELECT to_regclass('public.install_state') IS NOT NULL AS exists",
    );
    if (!table.rows[0].exists) return;
    await client.query(
      `INSERT INTO public.install_state (id, app_version, migrated_at) VALUES (1, $1, now())
       ON CONFLICT (id) DO UPDATE SET app_version = EXCLUDED.app_version, migrated_at = EXCLUDED.migrated_at`,
      [version],
    );
  });
}

type Environment = Readonly<Record<string, string | undefined>>;

/** Where backups made before migrations go. */
export function beforeMigrationsFolder(environment: Environment) {
  return join(resolve(environment.BACKUP_DIR?.trim() || "backups"), "before-migrations");
}

/** The database-only backup written before migrations; throws if it can't be made. */
export async function backupBeforeMigrations(input: {
  databaseUrl: string;
  environment: Environment;
  oldVersion: string;
  now?: Date;
}) {
  const key = parseBackupKey(input.environment.BACKUP_ENCRYPTION_KEY);
  const destination = folderDestination(beforeMigrationsFolder(input.environment));
  const now = input.now ?? new Date();
  const sink = await destination.open(backupFileName("before-migrations", now, input.oldVersion));
  const written = await writeBackup({
    databaseUrl: input.databaseUrl,
    key,
    scope: "database",
    sink,
    // Only the bucket names are recorded; a database-only backup reads no file.
    store: {
      buckets: {
        bodies: input.environment.S3_BUCKET_BODIES?.trim() || "email-bodies",
        attachments: input.environment.S3_BUCKET_ATTACHMENTS?.trim() || "email-attachments",
      },
      stream: async () => null,
    },
    now,
  });
  const removed = await pruneBackups(destination, "before-migrations", BEFORE_MIGRATIONS_KEEP);
  return { ...written, removed };
}

const prismaCli = createRequire(import.meta.url).resolve("prisma/build/index.js");

function prismaDeploy(databaseUrl: string) {
  const result = spawnSync(process.execPath, [prismaCli, "migrate", "deploy"], {
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: "inherit",
  });
  if (result.status !== 0) throw new Error("prisma migrate deploy failed");
}

export async function migrateDeploy(
  databaseUrl: string,
  options: {
    check: boolean;
    migrationsDirectory?: string;
    environment?: Environment;
    deploy?: (databaseUrl: string) => void | Promise<void>;
    version?: string;
    now?: Date;
  },
) {
  const rows = await readHistory(databaseUrl);
  const plan = planDeploy(rows, currentMigrationNames(options.migrationsDirectory));
  console.log(`migration_plan=${plan.kind}`);
  if (plan.kind === "refuse") throw new Error(`Refused: ${plan.reason}. Nothing was changed.`);
  if (options.check) return plan;
  const version = options.version ?? APP_VERSION;
  if (plan.kind === "pending") {
    const oldVersion = await installedVersion(databaseUrl, rows ?? []);
    try {
      const backup = await backupBeforeMigrations({
        databaseUrl,
        environment: options.environment ?? process.env,
        oldVersion,
        now: options.now,
      });
      console.log(`backup_before_migrations=${backup.location}`);
      if (backup.removed.length > 0) console.log(`backups_removed=${backup.removed.length}`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "unknown error";
      throw new Error(
        `Refused: the backup before migrations failed (${reason}). No migration was applied. ` +
          "Check BACKUP_DIR and BACKUP_ENCRYPTION_KEY, then start again.",
      );
    }
  }
  if (plan.kind !== "current") await (options.deploy ?? prismaDeploy)(databaseUrl);
  await recordInstalledVersion(databaseUrl, version);
  return plan;
}

async function main() {
  const migrationUrl = process.env.MIGRATION_DATABASE_URL;
  if (!migrationUrl) throw new Error("MIGRATION_DATABASE_URL is required (see .env.example)");
  const args = scriptArguments();
  if (args.some((arg) => arg !== "--check")) {
    throw new Error("Usage: migrate-deploy [--check]");
  }
  await migrateDeploy(migrationUrl, { check: args.includes("--check") });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    // Prisma's own output already went to the terminal; never print the URL.
    console.error(error instanceof Error ? error.message : "Migration failed");
    process.exitCode = 1;
  });
}
