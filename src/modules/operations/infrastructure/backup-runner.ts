// Writes and restores backups over a direct database connection and the S3
// API: what `npm run backup`, `npm run restore`, the scheduled backup and the
// backup before migrations all run.
import { BackupWriter } from "@/modules/operations/domain/backup-format";
import {
  MIGRATIONS_SQL,
  restoreStackBackup,
  writeStackBackup,
  type BackupScope,
  type BackupSource,
  type Buckets,
  type RestoreTarget,
} from "@/modules/operations/domain/stack-backup";
import type { BackupSink } from "@/modules/operations/infrastructure/backup-destinations";
import {
  loadDatabaseDirect,
  queryValues,
  withDirectSnapshot,
} from "@/modules/operations/infrastructure/direct-database";
import type { ObjectStore } from "@/modules/operations/infrastructure/object-store";

export async function writeBackup(input: {
  /** A login that reads every table (the migration login). */
  databaseUrl: string;
  key: Buffer;
  scope: BackupScope;
  sink: BackupSink;
  /** The mail buckets; only a full backup reads them. */
  store: Pick<ObjectStore, "buckets" | "stream">;
  now?: Date;
}) {
  const source: BackupSource = {
    snapshot: (run) => withDirectSnapshot(input.databaseUrl, run),
    buckets: input.store.buckets,
    readObject: (bucket, key) => input.store.stream(bucket, key),
  };
  let committed = false;
  try {
    const writer = new BackupWriter(input.key, (bytes) => input.sink.write(bytes), input.now);
    const { info, manifest } = await writeStackBackup(source, writer, input.now, input.scope);
    const written = await input.sink.commit();
    committed = true;
    return { info, manifest, ...written };
  } finally {
    if (!committed) await input.sink.abort().catch(() => undefined);
  }
}

const RUNNING_APP_SQL = `
SELECT count(*) FROM pg_stat_activity
WHERE usename IN ('batmail_web', 'batmail_worker') AND datname = current_database()`;

const OCCUPIED_SQL = `
SELECT (SELECT count(*) FROM public.domains) + (SELECT count(*) FROM public.accounts)
  + (SELECT count(*) FROM public.messages)`;

export class RestoreNotAllowed extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RestoreNotAllowed";
  }
}

export async function restoreBackup(input: {
  /** The owning login: the load runs with triggers off (session_replication_role). */
  databaseUrl: string;
  key: Buffer;
  store: Pick<ObjectStore, "buckets" | "read" | "put" | "remove">;
  /** A fresh read of the backup file; called once per pass. */
  open: () => AsyncIterable<Uint8Array>;
  replace: boolean;
  log?: (line: string) => void;
}) {
  if (Number((await queryValues(input.databaseUrl, RUNNING_APP_SQL))[0]) > 0) {
    throw new RestoreNotAllowed(
      "Refused: the web app or the worker is still connected. Stop them first. Nothing was changed.",
    );
  }
  const occupied = Number((await queryValues(input.databaseUrl, OCCUPIED_SQL))[0]) > 0;
  if (occupied && !input.replace) {
    throw new RestoreNotAllowed(
      "Refused: this install already holds data. Use --replace to overwrite it (back it up first). Nothing was changed.",
    );
  }
  const migrations = await queryValues(input.databaseUrl, MIGRATIONS_SQL);
  const target: RestoreTarget = {
    buckets: input.store.buckets as Buckets,
    migrations,
    readObject: (bucket, key) => input.store.read(bucket, key),
    putObject: (bucket, key, bytes) => input.store.put(bucket, key, bytes),
    deleteObject: (bucket, key) => input.store.remove(bucket, key),
    loadDatabase: (feed) => loadDatabaseDirect(input.databaseUrl, feed),
  };
  return restoreStackBackup({ key: input.key, open: input.open, target, replace: input.replace, log: input.log });
}
