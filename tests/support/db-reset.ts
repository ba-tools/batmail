// Runs before each database-backed test file: empties every table in public
// (the migration history aside), so a file never sees another file's rows.
// The suites run one file at a time against a throwaway database made by the
// guarded migration validation; anything else is refused.
import { appendFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, expect } from "vitest";
import { disconnectLogins, loginsUsed, routedClient } from "./db-logins";

const globalForPrisma = globalThis as unknown as { prisma: unknown };

beforeAll(async () => {
  if (process.env.BATMAIL_DB_TESTS !== "1") {
    throw new Error("Database tests run only through npm run db:validate:migrations");
  }
  const url = new URL(process.env.DATABASE_URL ?? "");
  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname) || !url.pathname.endsWith("_validation")) {
    throw new Error("Database tests run only against the throwaway validation database");
  }
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    const { rows } = await client.query<{ name: string }>(
      `SELECT format('%I.%I', schemaname, tablename) AS name
         FROM pg_tables
        WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`,
    );
    if (rows.length > 0) {
      await client.query(`TRUNCATE ${rows.map((row) => row.name).join(", ")} RESTART IDENTITY CASCADE`);
    }
  } finally {
    await client.end();
  }
});

// The app's code reaches the database through the login its suite chose (see
// db-logins.ts); a suite that installs its own client keeps it.
beforeAll(() => {
  globalForPrisma.prisma = routedClient;
});

afterAll(async () => {
  const report = process.env.BATMAIL_DB_LOGIN_REPORT;
  if (report) appendFileSync(report, `${expect.getState().testPath ?? "?"}\t${loginsUsed().join(",") || "-"}\n`);
  if (globalForPrisma.prisma === routedClient) globalForPrisma.prisma = undefined;
  await disconnectLogins();
});
