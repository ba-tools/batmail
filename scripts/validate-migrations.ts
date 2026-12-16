#!/usr/bin/env node
// Proves the migrations on a throwaway loopback Postgres: a fresh database is
// migrated, its schema and privileges are checked, every SQL validation runs
// (each in a transaction it rolls back), the deploy guards are exercised,
// and then the database-backed test suites run against their own fresh copy.
//
//   BATMAIL_MIGRATION_VALIDATION=1 \
//   MIGRATION_DATABASE_URL=postgresql://postgres:<password>@127.0.0.1:<port>/postgres \
//   npm run db:validate:migrations
//
// BATMAIL_DB_SUITES="tests/search" runs only the suites under that path.
// BATMAIL_SKIP_DB_SUITES=1 stops after the SQL validations.
// BATMAIL_SQL_VALIDATIONS="tests/routing" runs only the SQL validations under
// that path.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import pg from "pg";
import { currentMigrationNames, migrateDeploy } from "./migrate-deploy";

const { Client } = pg;
const validationEnabled = process.env.BATMAIL_MIGRATION_VALIDATION === "1";
const adminUrl = process.env.MIGRATION_DATABASE_URL;

if (!validationEnabled || !adminUrl) {
  throw new Error(
    "Migration validation requires BATMAIL_MIGRATION_VALIDATION=1 and MIGRATION_DATABASE_URL",
  );
}

const parsedUrl = new URL(adminUrl);
const loopbackHosts = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
if (
  !loopbackHosts.has(parsedUrl.hostname) ||
  decodeURIComponent(parsedUrl.username) !== "postgres" ||
  parsedUrl.pathname !== "/postgres"
) {
  throw new Error("Migration validation is restricted to a loopback throwaway postgres database");
}

/** SQL validations: each returns its marker when every assertion holds. */
export const validations = [
  { file: "tests/jobs/durable-foundation-validation.sql", marker: "durable_foundation_validation=passed" },
  { file: "tests/database/worker-role-validation.sql", marker: "worker_role_validation=passed" },
  { file: "tests/domains/domain-control-validation.sql", marker: "domain_control_validation=passed" },
  { file: "tests/mailbox/canonical-mail-validation.sql", marker: "canonical_mail_validation=passed" },
  { file: "tests/outbound/outbound-state-validation.sql", marker: "outbound_state_validation=passed" },
  { file: "tests/drafts/draft-recovery-validation.sql", marker: "draft_recovery_validation=passed" },
  { file: "tests/mailbox/trash-purge-validation.sql", marker: "trash_purge_validation=passed" },
  { file: "tests/mailbox/mailbox-state-validation.sql", marker: "mailbox_state_validation=passed" },
  { file: "tests/privacy/trusted-senders-validation.sql", marker: "trusted_senders_validation=passed" },
  { file: "tests/drafts/draft-attachments-validation.sql", marker: "draft_attachments_validation=passed" },
  { file: "tests/notifications/push-devices-validation.sql", marker: "push_devices_validation=passed" },
  { file: "tests/providers/provider-connections-validation.sql", marker: "provider_connections_validation=passed" },
  { file: "tests/providers/cloudflare-validation.sql", marker: "cloudflare_validation=passed" },
  { file: "tests/providers/ses-validation.sql", marker: "ses_validation=passed" },
  { file: "tests/domains/domain-removal-validation.sql", marker: "domain_removal_validation=passed" },
  { file: "tests/domains/domain-lifecycle-validation.sql", marker: "domain_lifecycle_validation=passed" },
  { file: "tests/domains/dns-tokens-validation.sql", marker: "dns_tokens_validation=passed" },
  { file: "tests/domains/dns-record-changes-validation.sql", marker: "dns_record_changes_validation=passed" },
  { file: "tests/search/search-archive-starred-validation.sql", marker: "search_archive_starred_validation=passed" },
  { file: "tests/writing/writing-validation.sql", marker: "writing_validation=passed" },
  { file: "tests/routing/routing-validation.sql", marker: "routing_validation=passed" },
  { file: "tests/spam/spam-validation.sql", marker: "spam_validation=passed" },
  { file: "tests/deliverability/deliverability-validation.sql", marker: "deliverability_validation=passed" },
  { file: "tests/session/sessions-validation.sql", marker: "sessions_validation=passed" },
  { file: "tests/onboarding/onboarding-progress-validation.sql", marker: "onboarding_progress_validation=passed" },
  { file: "tests/privacy/privacy-settings-validation.sql", marker: "privacy_settings_validation=passed" },
  { file: "tests/notifications/push-device-sessions-validation.sql", marker: "push_device_sessions_validation=passed" },
  { file: "tests/mail-storage/trash-retention-validation.sql", marker: "trash_retention_validation=passed" },
  { file: "tests/operations/operations-validation.sql", marker: "operations_validation=passed" },
  { file: "tests/database/worker-column-grants-validation.sql", marker: "worker_column_grants_validation=passed" },
];

const VALIDATION_DATABASE = "batmail_migration_validation";
const SUITES_DATABASE = "batmail_suites_validation";
const RUNTIME_LOGINS = ["batmail_web", "batmail_worker"] as const;

function urlFor(database: string, login?: { user: string; password: string }) {
  const url = new URL(adminUrl!);
  url.pathname = `/${database}`;
  if (login) {
    url.username = login.user;
    url.password = login.password;
  }
  return url.toString();
}

async function withClient<T>(url: string, run: (client: pg.Client) => Promise<T>) {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

/**
 * Makes the runtime logins with fresh passwords, as the database container's
 * init script does on a real install. Returns the passwords.
 */
async function prepareLogins() {
  const passwords = Object.fromEntries(
    RUNTIME_LOGINS.map((login) => [login, crypto.randomBytes(24).toString("base64url")]),
  ) as Record<(typeof RUNTIME_LOGINS)[number], string>;
  await withClient(adminUrl!, async (client) => {
    for (const login of RUNTIME_LOGINS) {
      const exists = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [login]);
      const verb = exists.rowCount ? "ALTER" : "CREATE";
      await client.query(
        `${verb} ROLE ${login} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${passwords[login]}'`,
      );
    }
  });
  return passwords;
}

async function recreateDatabase(name: string) {
  await withClient(adminUrl!, async (client) => {
    await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await client.query(`CREATE DATABASE ${name}`);
  });
}

async function dropDatabase(name: string) {
  await withClient(adminUrl!, (client) => client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
}

async function runSqlValidation(client: pg.Client, file: string, marker: string) {
  const sql = readFileSync(resolve(file), "utf8");
  await client.query("BEGIN");
  try {
    const results = await client.query(sql).catch((error: unknown) => {
      throw new Error(`${file}: ${error instanceof Error ? error.message : "failed"}`);
    });
    const batches = Array.isArray(results) ? results : [results];
    const values = batches.flatMap((result) =>
      (result.rows ?? []).flatMap((row: Record<string, unknown>) => Object.values(row)),
    );
    if (!values.includes(marker)) throw new Error(`${file} did not return its pass marker`);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
  }
  console.log(marker);
}

async function assertFinalSchema(client: pg.Client) {
  const expected = currentMigrationNames().length;
  const history = await client.query<{ applied: number; failed: number }>(
    `SELECT count(*) FILTER (WHERE finished_at IS NOT NULL)::int AS applied,
            count(*) FILTER (WHERE finished_at IS NULL)::int AS failed
     FROM public._prisma_migrations`,
  );
  if (history.rows[0].applied !== expected || history.rows[0].failed !== 0) {
    throw new Error("Fresh migration history is incomplete");
  }

  const unsafeLogins = await client.query<{ rolname: string }>(
    `SELECT rolname FROM pg_roles
     WHERE rolname = ANY($1) AND (rolsuper OR rolbypassrls OR rolreplication OR rolcreatedb OR rolcreaterole)`,
    [RUNTIME_LOGINS],
  );
  if (unsafeLogins.rowCount) throw new Error("A runtime login holds an administrative attribute");

  const ungranted = await client.query<{ relname: string }>(
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname <> '_prisma_migrations'
       AND NOT has_table_privilege('batmail_web', c.oid, 'SELECT')`,
  );
  if (ungranted.rowCount) {
    throw new Error(`The web login cannot read: ${ungranted.rows.map((row) => row.relname).join(", ")}`);
  }

  const history_access = await client.query<{ login: string }>(
    `SELECT login FROM unnest($1::text[]) AS login
     WHERE has_table_privilege(login, 'public._prisma_migrations', 'SELECT')
        OR has_table_privilege(login, 'public._prisma_migrations', 'INSERT')`,
    [RUNTIME_LOGINS],
  );
  if (history_access.rowCount) throw new Error("A runtime login can reach the migration history");

  const publicGrants = await client.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM information_schema.role_table_grants
     WHERE grantee = 'PUBLIC' AND table_schema IN ('public', 'private')`,
  );
  if (publicGrants.rows[0].count !== 0) throw new Error("A table is granted to PUBLIC");

  const rls = await client.query<{ relname: string }>(
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relrowsecurity ORDER BY c.relname`,
  );
  const rlsTables = rls.rows.map((row) => row.relname).join(",");
  if (rlsTables !== "domain_provider_setups,provider_mail_events,vault_items") {
    throw new Error(`Row-level security is on an unexpected set of tables: ${rlsTables}`);
  }

  const plaintextColumns = await client.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name IN ('domains', 'provider_connections', 'domain_provider_setups', 'sessions')
       AND column_name IN ('resend_api_key', 'resend_webhook_secret', 'api_key', 'webhook_secret', 'secret', 'token', 'access_key')`,
  );
  if (plaintextColumns.rows[0].count !== 0) throw new Error("A plaintext secret column exists");

  console.log(`migration_count=${expected}`);
  console.log("fresh_schema_validation=passed");
}

/** A second deploy changes nothing; an unknown or failed history is refused untouched. */
async function validateDeployGuards(target: string) {
  await migrateDeploy(target, { check: false });
  const snapshot = (client: pg.Client) =>
    client
      .query<{ rows: string }>(
        `SELECT string_agg(migration_name || ':' || coalesce(finished_at::text, '-'), ',' ORDER BY migration_name) AS rows
         FROM public._prisma_migrations`,
      )
      .then((result) => result.rows[0].rows);

  for (const [label, row] of [
    ["unknown", "'29991231000000_unknown', now()"],
    ["failed", "'29991231000001_failed', NULL"],
  ] as const) {
    await withClient(target, async (client) => {
      await client.query(
        `INSERT INTO public._prisma_migrations (id, checksum, migration_name, finished_at, applied_steps_count)
         VALUES (gen_random_uuid()::text, repeat('0', 64), ${row}, 0)`,
      );
      const before = await snapshot(client);
      let refused = false;
      try {
        await migrateDeploy(target, { check: false });
      } catch (error) {
        refused = error instanceof Error && error.message.startsWith("Refused:");
        if (!refused) throw error;
      }
      if (!refused) throw new Error(`A database with ${label} migration history was migrated`);
      if ((await snapshot(client)) !== before) {
        throw new Error(`A refused deploy changed the ${label} migration history`);
      }
      await client.query(`DELETE FROM public._prisma_migrations WHERE migration_name LIKE '2999%'`);
    });
    console.log(`${label}_history_refusal_validation=passed`);
  }
}

/**
 * The search timing suite measures, so it runs on its own after every other
 * suite has finished: nothing else is using the database or the machine's
 * cores while it times searches against its stated budget.
 */
const TIMING_SUITES = ["tests/search/search-performance.db.test.ts"];

function runVitest(target: string, passwords: Record<string, string>, args: string[], timing: boolean) {
  const result = spawnSync(
    process.execPath,
    ["node_modules/vitest/vitest.mjs", "run", "--config", "vitest.db.config.ts", ...args],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        DATABASE_URL: target,
        MIGRATION_DATABASE_URL: target,
        WEB_LOGIN_DATABASE_URL: urlFor(SUITES_DATABASE, { user: "batmail_web", password: passwords.batmail_web }),
        WORKER_DATABASE_URL: urlFor(SUITES_DATABASE, { user: "batmail_worker", password: passwords.batmail_worker }),
        BATMAIL_DB_TESTS: "1",
        BATMAIL_DB_TIMING_SUITES: timing ? "1" : "0",
        // Throwaway keys for the throwaway database.
        VAULT_MASTER_KEY: `1:${crypto.randomBytes(32).toString("base64")}`,
        INSTALL_ID: crypto.randomUUID(),
        ACCESS_KEY: crypto.randomBytes(24).toString("base64url"),
        CLAMAV_HOST: "",
      },
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  const clean = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
  if (result.status !== 0) {
    process.stderr.write(result.stdout);
    process.stderr.write(result.stderr);
    throw new Error(timing ? "The search timing suite failed" : "Database-backed suites failed");
  }
  for (const line of clean(result.stdout).split("\n")) {
    if (/^\s*(Test Files|Tests)\s/.test(line)) console.log(`${timing ? "timing " : ""}${line.trim()}`);
  }
}

async function runDatabaseSuites(passwords: Record<string, string>) {
  await recreateDatabase(SUITES_DATABASE);
  const target = urlFor(SUITES_DATABASE);
  try {
    await migrateDeploy(target, { check: false });
    const filters = (process.env.BATMAIL_DB_SUITES ?? "").split(/\s+/).filter(Boolean);
    // Vitest's filters match part of a file's path.
    const timing = TIMING_SUITES.filter(
      (file) => filters.length === 0 || filters.some((filter) => file.includes(filter)),
    );
    // Only a filter that names a timing suite itself skips the other suites.
    const namesTimingSuite = (filter: string) =>
      TIMING_SUITES.some((file) => filter.includes(basename(file).replace(/\.db\.test\.ts$/, "")));
    const onlyTiming = filters.length > 0 && filters.every(namesTimingSuite);
    if (!onlyTiming) runVitest(target, passwords, filters, false);
    console.log("database_suites=passed");
    if (timing.length > 0) {
      runVitest(target, passwords, timing, true);
      console.log("search_timing_suite=passed");
    }
  } finally {
    await dropDatabase(SUITES_DATABASE);
  }
}

async function main() {
  const passwords = await prepareLogins();
  await recreateDatabase(VALIDATION_DATABASE);
  const target = urlFor(VALIDATION_DATABASE);
  try {
    await migrateDeploy(target, { check: false });
    await withClient(target, async (client) => {
      await assertFinalSchema(client);
      const only = (process.env.BATMAIL_SQL_VALIDATIONS ?? "").split(/\s+/).filter(Boolean);
      for (const validation of validations) {
        if (only.length > 0 && !only.some((path) => validation.file.startsWith(path))) continue;
        await runSqlValidation(client, validation.file, validation.marker);
      }
    });
    await validateDeployGuards(target);
  } finally {
    await dropDatabase(VALIDATION_DATABASE);
  }
  if (process.env.BATMAIL_SKIP_DB_SUITES !== "1") await runDatabaseSuites(passwords);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Migration validation failed");
  process.exitCode = 1;
});
