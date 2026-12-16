#!/usr/bin/env node
// Encrypted backup of a batmail install: its database and the stored mail
// files that data needs, in one file.
//
//   npm run backup -- --out <file> [--env-file <path>] [--compose [--project <name>]]
//   docker compose run --rm migrate backup --out /backups/<file>
//
// It connects with BACKUP_DATABASE_URL or MIGRATION_DATABASE_URL and reads
// the mail files with the S3 settings, from the environment (.env) or the
// file given with --env-file. --compose reads the database inside this
// checkout's Compose project through `docker compose exec` instead.
//
// The file is encrypted with BACKUP_ENCRYPTION_KEY and written with mode
// 0600; nothing is ever on disk in the clear. Keep that key, and
// VAULT_MASTER_KEY, somewhere safe outside this machine: a restore needs both
// (the stored provider keys stay encrypted with the vault key).
//
// It can run while the install is in use: everything comes from one database
// snapshot. If mail is deleted for good while it runs, it fails and keeps
// nothing; run it again.
import { basename, dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { BackupWriter, parseBackupKey } from "../src/modules/operations/domain/backup-format";
import {
  writeStackBackup,
  type BackupSource,
  type SnapshotView,
} from "../src/modules/operations/domain/stack-backup";
import { folderDestination } from "../src/modules/operations/infrastructure/backup-destinations";
import { writeBackup } from "../src/modules/operations/infrastructure/backup-runner";
import { s3ObjectStore, storageSettingsFrom } from "../src/modules/operations/infrastructure/object-store";
import {
  DUMP_ARGS,
  collect,
  dbCommand,
  DB_ADMIN,
  DB_NAME,
  dbQuery,
  operationsDatabaseUrl,
  readStackOptions,
  settingsSource,
  type StackOptions,
} from "./lib/compose-stack";
import { scriptArguments } from "./lib/arguments";

const USAGE = "Usage: backup --out <file> [--env-file <path>] [--compose [--project <name>]]";

/** A psql session in the Compose project that exports a snapshot and holds it until `run` ends. */
async function withComposeSnapshot<T>(options: StackOptions, run: (view: SnapshotView) => Promise<T>): Promise<T> {
  const session = dbCommand(options, [
    "psql", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-U", DB_ADMIN, "-d", DB_NAME,
  ]);
  session.stdin.on("error", () => {});
  const stderr = collect(session.stderr);
  const closed = new Promise<number>((done) => session.on("close", (status) => done(status ?? 1)));
  const snapshot = await new Promise<string>((done, fail) => {
    let output = "";
    session.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      const line = output.split("\n")[0];
      if (output.includes("\n")) {
        if (/^[0-9A-F]+-[0-9A-F]+-[0-9]+$/i.test(line)) done(line);
        else fail(new Error("The database did not give a snapshot"));
      }
    });
    closed.then(async () => fail(new Error(`The database snapshot failed: ${(await stderr).toString("utf8").trim().split("\n").pop() ?? ""}`)));
    session.stdin.write("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY;\nSELECT pg_export_snapshot();\n");
  });

  const view: SnapshotView = {
    query: (sql) =>
      dbQuery(
        options,
        `BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY;\nSET TRANSACTION SNAPSHOT '${snapshot}';\n${sql};\nCOMMIT;\n`,
      ),
    dump: async function* () {
      const dump = dbCommand(options, [...DUMP_ARGS, `--snapshot=${snapshot}`]);
      dump.stdin.end();
      const dumpErrors = collect(dump.stderr);
      const exited = new Promise<number>((done) => dump.on("close", (status) => done(status ?? 1)));
      for await (const chunk of dump.stdout) yield chunk as Uint8Array;
      if ((await exited) !== 0) {
        throw new Error(`pg_dump failed: ${(await dumpErrors).toString("utf8").trim().split("\n").pop() ?? ""}`);
      }
    },
  };
  try {
    return await run(view);
  } finally {
    session.stdin.end("ROLLBACK;\n");
    await closed;
  }
}

async function main() {
  const args = scriptArguments();
  const outIndex = args.indexOf("--out");
  const out = outIndex >= 0 ? args[outIndex + 1] : undefined;
  if (!out) throw new Error(USAGE);
  const rest = args.filter((_, index) => index !== outIndex && index !== outIndex + 1);
  const { options, rest: extra, flags } = readStackOptions(rest, ["--compose"]);
  if (extra.length > 0) throw new Error(USAGE);
  const read = settingsSource(rest, options);
  const key = parseBackupKey(read("BACKUP_ENCRYPTION_KEY"));
  const store = s3ObjectStore(storageSettingsFrom(read));
  const path = resolve(out);
  const sink = await folderDestination(dirname(path)).open(basename(path));

  let result;
  if (flags.has("--compose")) {
    let committed = false;
    try {
      const writer = new BackupWriter(key, (bytes) => sink.write(bytes));
      const source: BackupSource = {
        snapshot: (run) => withComposeSnapshot(options, run),
        buckets: store.buckets,
        readObject: (bucket, objectKey) => store.stream(bucket, objectKey),
      };
      const { info, manifest } = await writeStackBackup(source, writer);
      const written = await sink.commit();
      committed = true;
      result = { info, manifest, ...written };
    } finally {
      if (!committed) await sink.abort();
    }
  } else {
    result = await writeBackup({ databaseUrl: operationsDatabaseUrl(read), key, scope: "full", sink, store });
  }
  const storedBytes = result.manifest.objects.reduce((sum, object) => sum + object.bytes, 0);
  console.log(`backup=${result.location}`);
  console.log(`database_bytes=${result.manifest.database.bytes}`);
  console.log(`objects=${result.manifest.objects.length} object_bytes=${storedBytes} absent=${result.manifest.absent.length}`);
  console.log(`messages=${result.info.counts.messages} domains=${result.info.counts.domains}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Backup failed");
    process.exitCode = 1;
  });
}
