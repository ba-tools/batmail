#!/usr/bin/env node
// For an install without Docker: makes what the Compose project makes by
// itself, if missing. Run after `npm run init`, before `npm run migrate`.
//
//   npm run setup
//
// - the database named in MIGRATION_DATABASE_URL, on that server;
// - the app's two logins, batmail_web and batmail_worker, with the passwords
//   in DATABASE_URL and WORKER_DATABASE_URL (set again on every run, so .env
//   stays the truth); neither may own objects, make roles or skip row
//   security, and migrations grant them their verbs;
// - the two mail buckets (S3_BUCKET_BODIES, S3_BUCKET_ATTACHMENTS).
//
// MIGRATION_DATABASE_URL must be a login that may create databases and
// roles (on a fresh server, the postgres login).
import { CreateBucketCommand, HeadBucketCommand, S3Client } from "@aws-sdk/client-s3";
import pg from "pg";
import { pathToFileURL } from "node:url";

type Environment = Readonly<Record<string, string | undefined>>;

const LOGINS = [
  { name: "batmail_web", setting: "DATABASE_URL" },
  { name: "batmail_worker", setting: "WORKER_DATABASE_URL" },
] as const;

const ATTRIBUTES = "LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS";

function required(environment: Environment, name: string) {
  const value = environment[name]?.trim();
  if (!value) throw new Error(`${name} is not set: run npm run init first.`);
  return value;
}

export async function setupDatabase(environment: Environment, log: (line: string) => void = console.log) {
  const owner = new URL(required(environment, "MIGRATION_DATABASE_URL"));
  const database = decodeURIComponent(owner.pathname.slice(1));
  if (!database) throw new Error("MIGRATION_DATABASE_URL names no database.");

  const server = new URL(owner);
  server.pathname = "/postgres";
  const admin = new pg.Client({ connectionString: server.toString() });
  await admin.connect();
  try {
    const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [database]);
    if (exists.rowCount === 0) {
      await admin.query(`CREATE DATABASE ${pg.escapeIdentifier(database)}`);
      log(`database_created=${database}`);
    } else {
      log(`database_exists=${database}`);
    }
  } finally {
    await admin.end();
  }

  const client = new pg.Client({ connectionString: owner.toString() });
  await client.connect();
  try {
    for (const login of LOGINS) {
      const url = new URL(required(environment, login.setting));
      if (decodeURIComponent(url.username) !== login.name) {
        throw new Error(`${login.setting} must connect as ${login.name}.`);
      }
      const password = decodeURIComponent(url.password);
      if (!password) throw new Error(`${login.setting} has no password.`);
      const found = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [login.name]);
      const verb = found.rowCount === 0 ? "CREATE" : "ALTER";
      await client.query(`${verb} ROLE ${login.name} WITH ${ATTRIBUTES} PASSWORD ${pg.escapeLiteral(password)}`);
      log(`login_${verb === "CREATE" ? "created" : "updated"}=${login.name}`);
    }
    await client.query("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
  } finally {
    await client.end();
  }
}

export async function setupBuckets(environment: Environment, log: (line: string) => void = console.log) {
  const client = new S3Client({
    endpoint: required(environment, "S3_ENDPOINT"),
    region: environment.S3_REGION?.trim() || "us-east-1",
    forcePathStyle: true,
    credentials: {
      accessKeyId: required(environment, "S3_ACCESS_KEY_ID"),
      secretAccessKey: required(environment, "S3_SECRET_ACCESS_KEY"),
    },
  });
  try {
    for (const bucket of [
      environment.S3_BUCKET_BODIES?.trim() || "email-bodies",
      environment.S3_BUCKET_ATTACHMENTS?.trim() || "email-attachments",
    ]) {
      try {
        await client.send(new HeadBucketCommand({ Bucket: bucket }));
        log(`bucket_exists=${bucket}`);
      } catch {
        await client.send(new CreateBucketCommand({ Bucket: bucket }));
        log(`bucket_created=${bucket}`);
      }
    }
  } finally {
    client.destroy();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  (async () => {
    await setupDatabase(process.env);
    await setupBuckets(process.env);
  })().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Setup failed");
    process.exitCode = 1;
  });
}
