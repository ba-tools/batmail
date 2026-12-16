// What `npm run backup` and `npm run restore` do, apart from reaching Docker
// and storage, which the callers pass in.
//
// Backup: one database snapshot decides everything. The counts, the list of
// stored files the data refers to, and pg_dump's data all come from it, so
// mail arriving or being purged meanwhile can't make the copy disagree with
// itself. Each file the snapshot needs is then copied; if one has gone (a
// message purged for good in the meantime), the backup fails rather than
// keep a copy that would restore with mail missing.
//
// Restore, in three passes over the file:
//   1. check: the whole file is read and authenticated, and checked against
//      its manifest and the target install. Nothing is changed.
//   2. storage: files are added under their own names. An existing file
//      with the same bytes is kept; a different one refuses the restore.
//   3. database: one transaction that clears, loads, and
//      then checks, before it commits, that every stored file the restored
//      data needs is in the backup and that the counts match.
// A failure in pass 2 or 3 removes the files pass 2 added and leaves the
// database as it was.
import { createHash } from "node:crypto";
import { BackupFormatError, readBackup, type BackupWriter } from "./backup-format";

/** What a backup records and a restore checks, as counts only. */
export const COUNTS_SQL = `
SELECT json_build_object(
  'domains', (SELECT count(*) FROM public.domains),
  'accounts', (SELECT count(*) FROM public.accounts),
  'messages', (SELECT count(*) FROM public.messages),
  'mailboxItems', (SELECT count(*) FROM public.mailbox_items),
  'storageObjects', (SELECT count(*) FROM public.storage_objects),
  'vaultItems', (SELECT count(*) FROM public.vault_items),
  'auditEvents', (SELECT count(*) FROM public.audit_events)
)`;

export const MIGRATIONS_SQL = `
SELECT migration_name FROM public._prisma_migrations
WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
ORDER BY migration_name`;

/**
 * Tables whose rows a backup leaves out: the migration history and the
 * version that ran it (the target has its own, and must be at the same
 * migrations) and the signed-in browsers (a restored install signs in
 * afresh).
 */
export const TABLES_WITHOUT_DATA = ["_prisma_migrations", "install_state", "sessions"] as const;

/** Tables a restore leaves as they are: they describe the target's schema. */
const TABLES_KEPT = ["_prisma_migrations", "install_state"];

export async function collect(stream: AsyncIterable<unknown>) {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

/** The content format inside the archive. 1 (an earlier, unchecked format) is refused. */
export const CONTENT_FORMAT = 2;

export const BUCKET_ROLES = ["bodies", "attachments"] as const;
export type BucketRole = (typeof BUCKET_ROLES)[number];
export type Buckets = Record<BucketRole, string>;

/**
 * full: the database and every stored file it needs. database: the database
 * alone, written before migrations run (stored files are never edited, only
 * added or purged, so the install's own storage still holds them).
 */
export type BackupScope = "full" | "database";

export type BackupInfo = {
  format: number;
  /** Missing in a full backup made before database-only backups existed. */
  scope?: BackupScope;
  createdAt: string;
  migrations: string[];
  counts: Record<string, number>;
  /** The storage bucket names the backed-up data refers to, by role. */
  buckets: Buckets;
};
export type ArchivedObject = { bucket: BucketRole; key: string; bytes: number; sha256: string };
export type BackupManifest = {
  database: { bytes: number; sha256: string };
  objects: ArchivedObject[];
  /** Files the data mentions but doesn't need (not yet stored, already missing). */
  absent: Array<{ bucket: string; key: string }>;
};

/**
 * The stored-file states whose bytes the data needs. A file is
 * optional only when it is known not to be there or about to go: STAGED (not
 * stored yet; the inbound job stores it again from the provider's copy),
 * MISSING (verification found it gone), DELETE_PENDING (being purged).
 * ERROR is required: a failed read or a checksum mismatch says nothing about
 * whether the bytes exist, and they may be the only copy of the mail.
 */
export const REQUIRED_STORAGE_STATE_NAMES = ["AVAILABLE", "AVAILABLE_UNVERIFIED", "ERROR"] as const;
/** Composer uploads still in a draft. */
export const REQUIRED_UPLOAD_STATE_NAMES = ["CHECKING", "READY"] as const;
const sqlList = (names: readonly string[]) => `(${names.map((name) => `'${name}'`).join(", ")})`;
const REQUIRED_STORAGE_STATES = sqlList(REQUIRED_STORAGE_STATE_NAMES);
const REQUIRED_UPLOAD_STATES = sqlList(REQUIRED_UPLOAD_STATE_NAMES);

/**
 * Every stored file the data mentions, and whether the data needs it: a
 * message's files once stored, and composer uploads still in a draft.
 */
export const REFERENCES_SQL = `
SELECT json_build_object('bucket', bucket, 'key', object_key,
  'required', state IN ${REQUIRED_STORAGE_STATES})
FROM public.storage_objects WHERE state <> 'DELETED'
UNION ALL
SELECT json_build_object('bucket', bucket, 'key', object_key,
  'required', state IN ${REQUIRED_UPLOAD_STATES})
FROM public.draft_attachments WHERE state <> 'DETACHED'`;

const REQUIRED_SQL = `
SELECT bucket::text AS bucket, object_key FROM public.storage_objects
WHERE state IN ${REQUIRED_STORAGE_STATES}
UNION ALL
SELECT bucket::text, object_key FROM public.draft_attachments
WHERE state IN ${REQUIRED_UPLOAD_STATES}`;

// Empties what the backup refills: every app table but the migration history
// and the installed version. Whether an install that holds mail may be
// replaced is decided before (--replace); what is left on one that doesn't
// (settings, jobs, the audit trail of a fresh install) gives way to the backup.
export const CLEAR_SQL = `
DO $$
DECLARE
  tables TEXT;
BEGIN
  SELECT string_agg(format('%I.%I', schemaname, tablename), ', ')
  INTO tables
  FROM pg_tables
  WHERE schemaname = 'public' AND tablename NOT IN (${TABLES_KEPT.map((table) => `'${table}'`).join(", ")});
  IF tables IS NOT NULL THEN
    EXECUTE 'TRUNCATE ' || tables || ' CASCADE';
  END IF;
END
$$;`;

export class RestoreRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RestoreRefused";
  }
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function* hashed(
  source: AsyncIterable<Uint8Array>,
  totals: { bytes: number; hash: ReturnType<typeof createHash> },
) {
  for await (const chunk of source) {
    totals.bytes += chunk.byteLength;
    totals.hash.update(chunk);
    yield chunk;
  }
}

// ------------------------------------------------------------------ backup

export type SnapshotView = {
  /** A query run in the snapshot; one string per output row. */
  query(sql: string): Promise<string[]>;
  /** pg_dump's data in the snapshot; throws at the end if pg_dump failed. */
  dump(): AsyncIterable<Uint8Array>;
};

export type BackupSource = {
  /** Holds one database snapshot open while `run` runs. */
  snapshot<T>(run: (view: SnapshotView) => Promise<T>): Promise<T>;
  buckets: Buckets;
  /** The object's bytes, or null if it doesn't exist. */
  readObject(bucket: string, key: string): Promise<AsyncIterable<Uint8Array> | null>;
};

export class BackupIncomplete extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupIncomplete";
  }
}

type Reference = { bucket: string; key: string; required: boolean };

export async function writeStackBackup(
  source: BackupSource,
  writer: BackupWriter,
  now = new Date(),
  scope: BackupScope = "full",
) {
  const database = { bytes: 0, hash: createHash("sha256") };
  const { info, references } = await source.snapshot(async (view) => {
    const migrations = await view.query(MIGRATIONS_SQL);
    if (migrations.length === 0) throw new BackupIncomplete("This database has no migrations applied");
    const counts = JSON.parse((await view.query(COUNTS_SQL))[0]) as Record<string, number>;
    const references =
      scope === "full" ? (await view.query(REFERENCES_SQL)).map((line) => JSON.parse(line) as Reference) : [];
    const info: BackupInfo = {
      format: CONTENT_FORMAT,
      scope,
      createdAt: now.toISOString(),
      migrations,
      counts,
      buckets: { ...source.buckets },
    };
    await writer.start();
    await writer.entry("info.json", [Buffer.from(JSON.stringify(info))]);
    await writer.entry("database.sql", hashed(view.dump(), database));
    return { info, references };
  });

  const roleOf = new Map<string, BucketRole>(BUCKET_ROLES.map((role) => [source.buckets[role], role]));
  const seen = new Set<string>();
  const objects: ArchivedObject[] = [];
  const absent: BackupManifest["absent"] = [];
  const ordered = [...references].sort((a, b) =>
    a.bucket === b.bucket ? (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) : a.bucket < b.bucket ? -1 : 1,
  );
  for (const reference of ordered) {
    const identity = `${reference.bucket}\n${reference.key}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    const role = roleOf.get(reference.bucket);
    const body = role ? await source.readObject(reference.bucket, reference.key) : null;
    if (!role || !body) {
      if (reference.required) {
        throw new BackupIncomplete(
          role
            ? "A stored mail file the data needs is missing. If mail was deleted for good during the backup, run it again; " +
                "otherwise the file is lost: run the full storage verification, which marks it missing, then back up. No backup was kept."
            : "The data refers to stored mail in a bucket this install's settings don't name (S3_BUCKET_BODIES, S3_BUCKET_ATTACHMENTS). No backup was kept.",
        );
      }
      absent.push({ bucket: reference.bucket, key: reference.key });
      continue;
    }
    const totals = { bytes: 0, hash: createHash("sha256") };
    await writer.entry(`objects/${role}/${reference.key}`, hashed(body, totals));
    objects.push({ bucket: role, key: reference.key, bytes: totals.bytes, sha256: totals.hash.digest("hex") });
  }

  const manifest: BackupManifest = {
    database: { bytes: database.bytes, sha256: database.hash.digest("hex") },
    objects,
    absent,
  };
  await writer.entry("manifest.json", [Buffer.from(JSON.stringify(manifest))]);
  await writer.end();
  return { info, manifest };
}

// ----------------------------------------------------------------- restore

export type RestoreTarget = {
  buckets: Buckets;
  /** The target's applied migrations. */
  migrations: string[];
  readObject(bucket: string, key: string): Promise<Buffer | null>;
  putObject(bucket: string, key: string, bytes: Buffer): Promise<void>;
  deleteObject(bucket: string, key: string): Promise<void>;
  /**
   * Runs `feed`'s SQL in one psql session and commits only if `feed`
   * finishes: if it throws, the session is abandoned (rolled back). Throws
   * DatabaseLoadFailed when psql reports an error.
   */
  loadDatabase(feed: (write: (chunk: string | Uint8Array) => Promise<void>) => Promise<void>): Promise<void>;
};

export class DatabaseLoadFailed extends Error {
  /** True if the failure came after COMMIT was sent: the outcome is unknown. */
  constructor(message: string, readonly afterCommit: boolean) {
    super(message);
    this.name = "DatabaseLoadFailed";
  }
}

const NOTHING_CHANGED = "Nothing was changed.";

function bucketsMatch(a: Buckets | undefined, b: Buckets) {
  return Boolean(a) && BUCKET_ROLES.every((role) => a?.[role] === b[role]);
}

function isCounts(value: unknown): value is Record<string, number> {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.values(value).every((count) => Number.isSafeInteger(count) && (count as number) >= 0)
  );
}

/** Pass 1: read the whole file and check it; change nothing. */
async function checkBackup(
  key: Buffer,
  open: () => AsyncIterable<Uint8Array>,
  target: RestoreTarget,
) {
  let info: BackupInfo | null = null;
  let manifest: BackupManifest | null = null;
  let databaseHash: string | null = null;
  const found = new Map<string, { bytes: number; sha256: string }>();

  for await (const entry of readBackup(key, open())) {
    if (manifest) throw new RestoreRefused(`This backup has entries after its manifest. ${NOTHING_CHANGED}`);
    if (!info) {
      if (entry.name !== "info.json") throw new RestoreRefused(`This backup starts without its info. ${NOTHING_CHANGED}`);
      info = JSON.parse((await collect(entry.data)).toString("utf8")) as BackupInfo;
      if (info.format !== CONTENT_FORMAT) {
        throw new RestoreRefused(
          `This backup was made by an older batmail (content format ${info.format ?? "unknown"}), which this version doesn't restore. ${NOTHING_CHANGED}`,
        );
      }
      if (info.scope !== undefined && info.scope !== "full" && info.scope !== "database") {
        throw new RestoreRefused(`This backup's kind is not readable. ${NOTHING_CHANGED}`);
      }
      if (!isCounts(info.counts)) throw new RestoreRefused(`This backup's counts are not readable. ${NOTHING_CHANGED}`);
      if (
        JSON.stringify(info.migrations) !== JSON.stringify(target.migrations)
      ) {
        throw new RestoreRefused(
          `The backup is at ${info.migrations.at(-1)}, this install at ${target.migrations.at(-1) ?? "none"}. ` +
            `Restore with the batmail version that made it. ${NOTHING_CHANGED}`,
        );
      }
      if (!bucketsMatch(info.buckets, target.buckets)) {
        throw new RestoreRefused(
          `The backup's mail is stored in buckets ${info.buckets?.bodies} and ${info.buckets?.attachments}; ` +
            `this install uses ${target.buckets.bodies} and ${target.buckets.attachments}. ` +
            `Set S3_BUCKET_BODIES and S3_BUCKET_ATTACHMENTS to the backup's names, then restore. ${NOTHING_CHANGED}`,
        );
      }
      continue;
    }
    if (entry.name === "database.sql") {
      if (databaseHash !== null) throw new RestoreRefused(`This backup has two databases. ${NOTHING_CHANGED}`);
      const hash = createHash("sha256");
      for await (const chunk of entry.data) hash.update(chunk);
      databaseHash = hash.digest("hex");
      continue;
    }
    if (entry.name.startsWith("objects/")) {
      if (databaseHash === null) throw new RestoreRefused(`Stored files come before the database in this backup. ${NOTHING_CHANGED}`);
      const [, role, ...parts] = entry.name.split("/");
      if (!BUCKET_ROLES.includes(role as BucketRole)) {
        throw new RestoreRefused(`Unknown storage bucket in this backup. ${NOTHING_CHANGED}`);
      }
      const totals = { bytes: 0, hash: createHash("sha256") };
      for await (const chunk of hashed(entry.data, totals)) void chunk;
      found.set(`${role}/${parts.join("/")}`, { bytes: totals.bytes, sha256: totals.hash.digest("hex") });
      continue;
    }
    if (entry.name === "manifest.json") {
      manifest = JSON.parse((await collect(entry.data)).toString("utf8")) as BackupManifest;
      continue;
    }
    throw new RestoreRefused(`Unknown entry in this backup. ${NOTHING_CHANGED}`);
  }

  // The whole file has been read and authenticated.
  if (!info || !manifest || databaseHash === null) throw new RestoreRefused(`This backup is incomplete. ${NOTHING_CHANGED}`);
  if (manifest.database?.sha256 !== databaseHash) {
    throw new RestoreRefused(`This backup's database differs from its manifest. ${NOTHING_CHANGED}`);
  }
  const listed = new Set<string>();
  for (const object of manifest.objects ?? []) {
    const name = `${object.bucket}/${object.key}`;
    const got = found.get(name);
    if (!got || got.sha256 !== object.sha256 || got.bytes !== object.bytes || listed.has(name)) {
      throw new RestoreRefused(`This backup's stored files differ from its manifest. ${NOTHING_CHANGED}`);
    }
    listed.add(name);
  }
  if (listed.size !== found.size) throw new RestoreRefused(`This backup's stored files differ from its manifest. ${NOTHING_CHANGED}`);
  return { info, manifest };
}

/** One line of COPY's text format. */
function copyField(value: string) {
  return value.replace(/\\/g, "\\\\").replace(/\t/g, "\\t").replace(/\n/g, "\\n").replace(/\r/g, "\\r");
}

/** Runs inside the restore's transaction, after the data: refuses before COMMIT. */
export function restoreChecksSql(info: BackupInfo, manifest: BackupManifest) {
  const counts = JSON.stringify(info.counts).replace(/'/g, "''");
  if (info.scope === "database") {
    // The stored files stayed in the install's own storage.
    return `
DO $restore_check$
BEGIN
  IF (${COUNTS_SQL})::jsonb <> '${counts}'::jsonb THEN
    RAISE EXCEPTION 'batmail restore: the restored counts differ from the backup';
  END IF;
END
$restore_check$;
`;
  }
  const rows = manifest.objects
    .map((object) => `${copyField(info.buckets[object.bucket])}\t${copyField(object.key)}\n`)
    .join("");
  return `
CREATE TEMP TABLE restore_archived (bucket TEXT NOT NULL, object_key TEXT NOT NULL) ON COMMIT DROP;
COPY pg_temp.restore_archived (bucket, object_key) FROM stdin;
${rows}\\.
DO $restore_check$
BEGIN
  IF EXISTS (
    SELECT 1 FROM (${REQUIRED_SQL}) required
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_temp.restore_archived archived
      WHERE archived.bucket = required.bucket AND archived.object_key = required.object_key
    )
  ) THEN
    RAISE EXCEPTION 'batmail restore: the backup lacks stored mail files its data needs';
  END IF;
  IF (${COUNTS_SQL})::jsonb <> '${counts}'::jsonb THEN
    RAISE EXCEPTION 'batmail restore: the restored counts differ from the backup';
  END IF;
END
$restore_check$;
`;
}

export type RestoreResult = {
  info: BackupInfo;
  objectsAdded: number;
  objectsKept: number;
  databaseBytes: number;
};

export async function restoreStackBackup(input: {
  key: Buffer;
  /** A fresh read of the backup file; called once per pass. */
  open: () => AsyncIterable<Uint8Array>;
  target: RestoreTarget;
  replace: boolean;
  log?: (line: string) => void;
}): Promise<RestoreResult> {
  const { key, open, target } = input;
  const log = input.log ?? (() => {});
  const { info, manifest } = await checkBackup(key, open, target).catch((error: unknown) => {
    if (error instanceof BackupFormatError) {
      throw new RestoreRefused(
        `The backup file is damaged, cut off, or not one this BACKUP_ENCRYPTION_KEY opens (${error.message}). ${NOTHING_CHANGED}`,
      );
    }
    throw error;
  });
  log(`backup=checked objects=${manifest.objects.length}`);

  const expected = new Map(manifest.objects.map((object) => [`${object.bucket}/${object.key}`, object]));
  const added: Array<{ bucket: string; key: string }> = [];
  let kept = 0;
  let databaseBytes = 0;
  const changedSinceCheck = () =>
    new RestoreRefused("The backup file changed while it was being restored. The database was left as it was.");

  try {
    // Pass 2: add the stored files.
    for await (const entry of readBackup(key, open())) {
      if (!entry.name.startsWith("objects/")) continue;
      const [, role, ...parts] = entry.name.split("/");
      const objectKey = parts.join("/");
      const object = expected.get(`${role}/${objectKey}`);
      const bytes = await collect(entry.data);
      if (!object || sha256(bytes) !== object.sha256) throw changedSinceCheck();
      const bucket = target.buckets[object.bucket];
      const existing = await target.readObject(bucket, objectKey);
      if (existing) {
        if (sha256(existing) !== object.sha256) {
          throw new RestoreRefused(
            "A different file already exists under the name of one in the backup. The database was left as it was.",
          );
        }
        kept += 1;
        continue;
      }
      await target.putObject(bucket, objectKey, bytes);
      added.push({ bucket, key: objectKey });
    }
    log(`objects=stored added=${added.length} kept=${kept}`);

    // Pass 3: the database, committed only after its checks pass.
    await target.loadDatabase(async (write) => {
      await write("BEGIN;\nSET session_replication_role = replica;\n");
      await write(`${CLEAR_SQL}\n`);
      for await (const entry of readBackup(key, open())) {
        if (entry.name !== "database.sql") continue;
        const hash = createHash("sha256");
        for await (const chunk of entry.data) {
          databaseBytes += chunk.length;
          hash.update(chunk);
          await write(chunk);
        }
        if (hash.digest("hex") !== manifest.database.sha256) throw changedSinceCheck();
        // Checked before COMMIT; a refusal rolls everything back.
        await write(`\n${restoreChecksSql(info, manifest)}`);
        return;
      }
      throw changedSinceCheck();
    });
  } catch (error) {
    if (error instanceof DatabaseLoadFailed && error.afterCommit) {
      throw new Error(
        `${error.message} The commit's outcome is unknown: the stored files were kept. Check the install before using it.`,
      );
    }
    let failedRemovals = 0;
    for (const object of added) {
      await target.deleteObject(object.bucket, object.key).catch(() => {
        failedRemovals += 1;
      });
    }
    const cleanup =
      failedRemovals > 0
        ? ` ${failedRemovals} of the ${added.length} stored files it added could not be removed; they are unreferenced.`
        : added.length > 0
          ? ` The ${added.length} stored files it added were removed.`
          : "";
    const message = error instanceof Error ? error.message : "Restore failed.";
    const rolledBack =
      error instanceof DatabaseLoadFailed
        ? " The database load was rolled back."
        : message.includes("left as it was")
          ? ""
          : " The database was left as it was.";
    throw new Error(`${message}${rolledBack}${cleanup}`);
  }
  return { info, objectsAdded: added.length, objectsKept: kept, databaseBytes };
}
