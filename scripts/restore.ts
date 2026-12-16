#!/usr/bin/env node
// Restores a backup made by `npm run backup` (or a scheduled backup, or the
// one written before migrations) into a batmail install.
//
//   npm run restore -- <file> [--env-file <path>] [--compose [--project <name>]] [--replace]
//   docker compose run --rm migrate restore /backups/<file>
//
// The target must be migrated to exactly the backup's migrations, use the
// same storage bucket names, and have its web and worker stopped. It must be
// empty (no domain, no address, no mail), unless --replace is given: then its
// mail data is replaced, which cannot be undone once it succeeds, so
// back it up first.
//
// The whole file is checked before anything changes; stored files are added
// next, and the database loads last in one transaction that checks itself
// before it commits. A failure leaves the database as it was and removes the
// files the restore added. BACKUP_ENCRYPTION_KEY opens the file;
// VAULT_MASTER_KEY must be the one the backup's install used. It connects
// with MIGRATION_DATABASE_URL (a login allowed to turn triggers off for the
// load), or with --compose inside this checkout's Compose project.
import { createReadStream, type ReadStream } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseBackupKey } from "../src/modules/operations/domain/backup-format";
import {
  DatabaseLoadFailed,
  restoreStackBackup,
  type RestoreTarget,
} from "../src/modules/operations/domain/stack-backup";
import { restoreBackup } from "../src/modules/operations/infrastructure/backup-runner";
import { queryValues } from "../src/modules/operations/infrastructure/direct-database";
import {
  s3ObjectStore,
  storageSettingsFrom,
  type ObjectStore,
} from "../src/modules/operations/infrastructure/object-store";
import {
  COUNTS_SQL,
  DB_ADMIN,
  DB_NAME,
  MIGRATIONS_SQL,
  collect,
  dbCommand,
  dbQuery,
  operationsDatabaseUrl,
  readStackOptions,
  settingsSource,
  type StackOptions,
} from "./lib/compose-stack";
import { scriptArguments } from "./lib/arguments";

const USAGE = "Usage: restore <file> [--env-file <path>] [--compose [--project <name>]] [--replace]";

const RUNNING_APP_SQL = `
SELECT count(*) FROM pg_stat_activity
WHERE usename IN ('batmail_web', 'batmail_worker')`;

const OCCUPIED_SQL = `
SELECT (SELECT count(*) FROM public.domains) + (SELECT count(*) FROM public.accounts)
  + (SELECT count(*) FROM public.messages)`;

const READY_MARKER = "batmail-restore-ready-to-commit";

/** psql reading a script from stdin; COMMIT is sent only after `feed` ends. */
async function loadDatabase(
  options: StackOptions,
  feed: (write: (chunk: string | Uint8Array) => Promise<void>) => Promise<void>,
) {
  const load = dbCommand(options, [
    "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-U", DB_ADMIN, "-d", DB_NAME, "-f", "-",
  ]);
  let pipeBroken = false;
  load.stdin.on("error", () => {
    pipeBroken = true;
  });
  const stderr = collect(load.stderr);
  let stdout = "";
  load.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  const exited = new Promise<number>((done) => load.on("close", (status) => done(status ?? 1)));
  // psql's ERROR line (its CONTEXT lines follow it), without the input position.
  const psqlError = async () => {
    const lines = (await stderr).toString("utf8").trim().split("\n");
    const error = lines.filter((line) => line.includes("ERROR:")).pop() ?? lines.pop() ?? "";
    return error.replace(/^psql:[^:]*:\d+: /, "");
  };
  const write = async (chunk: string | Uint8Array) => {
    if (pipeBroken || load.exitCode !== null) throw new DatabaseLoadFailed(`The database load failed: ${await exited.then(psqlError)}`, false);
    if (!load.stdin.write(chunk)) {
      await new Promise<void>((done) => {
        const finish = () => {
          load.stdin.off("drain", finish);
          load.off("close", finish);
          done();
        };
        load.stdin.once("drain", finish);
        load.once("close", finish);
      });
    }
  };
  try {
    await feed(write);
  } catch (error) {
    // Abandon the transaction: psql dies without COMMIT, Postgres rolls back.
    load.kill("SIGKILL");
    const code = await exited;
    if (error instanceof DatabaseLoadFailed) throw error;
    if (pipeBroken || code !== 0) {
      const reason = await psqlError();
      if (reason) throw new DatabaseLoadFailed(`The database load failed: ${reason}`, false);
    }
    throw error;
  }
  // Everything before COMMIT, checks included, must have run: psql answers
  // the marker only once it has. Otherwise the failure is before COMMIT.
  await write(`\\echo ${READY_MARKER}\n`);
  const ready = await new Promise<boolean>((done) => {
    const look = () => {
      if (stdout.includes(READY_MARKER)) done(true);
    };
    load.stdout.on("data", look);
    look();
    void exited.then(() => done(stdout.includes(READY_MARKER)));
  });
  if (!ready) throw new DatabaseLoadFailed(`The database load failed: ${await psqlError()}`, false);
  load.stdin.end("COMMIT;\n");
  if ((await exited) !== 0) {
    throw new DatabaseLoadFailed(`The database load failed at its commit: ${await psqlError()}`, true);
  }
}

function composeTarget(options: StackOptions, store: ObjectStore, migrations: string[]): RestoreTarget {
  return {
    buckets: store.buckets,
    migrations,
    readObject: (bucket, key) => store.read(bucket, key),
    putObject: (bucket, key, bytes) => store.put(bucket, key, bytes),
    deleteObject: (bucket, key) => store.remove(bucket, key),
    loadDatabase: (feed) => loadDatabase(options, feed),
  };
}

async function restoreThroughCompose(input: {
  options: StackOptions;
  store: ObjectStore;
  key: Buffer;
  open: () => AsyncIterable<Uint8Array>;
  replace: boolean;
}) {
  const { options } = input;
  if (Number((await dbQuery(options, RUNNING_APP_SQL))[0]) > 0) {
    throw new Error("Refused: the web or worker is still connected. Stop them first (docker compose stop web worker). Nothing was changed.");
  }
  const occupied = Number((await dbQuery(options, OCCUPIED_SQL))[0]) > 0;
  if (occupied && !input.replace) {
    throw new Error("Refused: this install already holds data. Use --replace to overwrite it (back it up first). Nothing was changed.");
  }
  const migrations = await dbQuery(options, MIGRATIONS_SQL);
  return restoreStackBackup({
    key: input.key,
    open: input.open,
    target: composeTarget(options, input.store, migrations),
    replace: input.replace,
    log: (line) => console.log(line),
  });
}

async function main() {
  const args = scriptArguments();
  const { options, rest, flags } = readStackOptions(args, ["--replace", "--compose"]);
  if (rest.length !== 1) throw new Error(USAGE);
  const file = resolve(rest[0]);
  const replace = flags.has("--replace");
  const read = settingsSource(args, options);
  const key = parseBackupKey(read("BACKUP_ENCRYPTION_KEY"));
  const store = s3ObjectStore(storageSettingsFrom(read));

  const streams: ReadStream[] = [];
  const open = () => {
    const stream = createReadStream(file);
    streams.push(stream);
    return stream;
  };
  try {
    let counts: Record<string, number>;
    let result;
    if (flags.has("--compose")) {
      result = await restoreThroughCompose({ options, store, key, open, replace });
      counts = JSON.parse((await dbQuery(options, COUNTS_SQL))[0]) as Record<string, number>;
    } else {
      const databaseUrl = operationsDatabaseUrl(read);
      result = await restoreBackup({ databaseUrl, key, store, open, replace, log: (line) => console.log(line) });
      counts = JSON.parse((await queryValues(databaseUrl, COUNTS_SQL))[0]) as Record<string, number>;
    }
    console.log(`database=restored bytes=${result.databaseBytes}`);
    console.log(`messages=${counts.messages} domains=${counts.domains}`);
    if (result.info.scope === "database") {
      console.log("note=this backup holds the database alone; the mail files stayed in this install's storage");
    }
    // A backup is a moment in time.
    console.log(
      "note=mail deleted for good, and domains deleted or archived, after this backup was made are back as they were then",
    );
    console.log("restore=complete (start web and worker again)");
  } finally {
    for (const stream of streams) stream.destroy();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Restore failed");
    process.exitCode = 1;
  });
}
