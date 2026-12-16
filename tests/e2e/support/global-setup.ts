import { spawnSync } from "node:child_process";
import pg from "pg";
import { e2eAdminUrl, e2eDatabaseUrl } from "./environment";

// A fresh, migrated database for each e2e run.
export default async function globalSetup() {
  const admin = new pg.Client({ connectionString: e2eAdminUrl().toString() });
  await admin.connect();
  try {
    await admin.query("DROP DATABASE IF EXISTS batmail_e2e WITH (FORCE)");
    await admin.query("CREATE DATABASE batmail_e2e");
  } finally {
    await admin.end();
  }
  // The same guarded deploy an install runs.
  const migrate = spawnSync(process.execPath, ["--import", "tsx", "scripts/migrate-deploy.ts"], {
    env: { ...process.env, MIGRATION_DATABASE_URL: e2eDatabaseUrl() },
    encoding: "utf8",
  });
  if (migrate.status !== 0) {
    throw new Error(`Migrating the e2e database failed:\n${migrate.stdout}\n${migrate.stderr}`);
  }
  // The specs start past the guided setup, as an install in use would; the
  // onboarding specs mock its state in the browser.
  const database = new pg.Client({ connectionString: e2eDatabaseUrl() });
  await database.connect();
  try {
    await database.query(
      "INSERT INTO public.onboarding_progress (id, status, current_step) VALUES (1, 'done', 'address') ON CONFLICT (id) DO UPDATE SET status = 'done'",
    );
  } finally {
    await database.end();
  }
}
