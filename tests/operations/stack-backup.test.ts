// backup takes everything from one snapshot and refuses to keep a
// copy missing needed files; restore changes nothing until the whole file is
// checked, and a later failure leaves the database and the existing files
// as they were. Docker and storage are in-memory stand-ins here; the SQL
// checks run against Postgres in the restore drill.
import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { BackupWriter } from "@/modules/operations/domain/backup-format";
import {
  BackupIncomplete,
  CLEAR_SQL,
  REQUIRED_STORAGE_STATE_NAMES,
  DatabaseLoadFailed,
  restoreChecksSql,
  restoreStackBackup,
  writeStackBackup,
  type BackupSource,
  type Buckets,
  type RestoreTarget,
} from "@/modules/operations/domain/stack-backup";

const key = crypto.randomBytes(32);
const MIGRATIONS = ["20261210000000_initial"];
const BUCKETS: Buckets = { bodies: "email-bodies", attachments: "email-attachments" };
const COUNTS = { domains: 1, accounts: 1, messages: 2 };

type Reference = { bucket: string; key: string; required: boolean };

class FakeStore {
  objects = new Map<string, Buffer>();
  failPutAfter = Infinity;
  puts = 0;
  get(bucket: string, name: string) {
    return this.objects.get(`${bucket}/${name}`) ?? null;
  }
  set(bucket: string, name: string, bytes: Buffer) {
    this.objects.set(`${bucket}/${name}`, bytes);
  }
}

function sourceOf(input: {
  store: FakeStore;
  references: Reference[];
  dump?: string;
  buckets?: Buckets;
  /** Runs after the snapshot is taken and before any file is read. */
  afterSnapshot?: () => void;
}) {
  const calls: string[] = [];
  let open = false;
  const source: BackupSource = {
    buckets: input.buckets ?? BUCKETS,
    async snapshot(run) {
      open = true;
      calls.push("snapshot");
      try {
        return await run({
          async query(sql) {
            calls.push(open ? "query-in-snapshot" : "query-outside");
            if (sql.includes("_prisma_migrations")) return MIGRATIONS;
            if (sql.includes("json_build_object(\n  'domains'")) return [JSON.stringify(COUNTS)];
            return input.references.map((reference) => JSON.stringify(reference));
          },
          dump: async function* () {
            calls.push(open ? "dump-in-snapshot" : "dump-outside");
            yield Buffer.from(input.dump ?? "COPY public.domains FROM stdin;\n1\n\\.\n");
          },
        });
      } finally {
        open = false;
        input.afterSnapshot?.();
      }
    },
    async readObject(bucket, name) {
      const bytes = input.store.get(bucket, name);
      if (!bytes) return null;
      return (async function* () {
        yield bytes;
      })();
    },
  };
  return { source, calls };
}

async function backupOf(source: BackupSource) {
  const parts: Buffer[] = [];
  const writer = new BackupWriter(key, async (bytes) => {
    parts.push(Buffer.from(bytes));
  });
  const result = await writeStackBackup(source, writer);
  return { file: Buffer.concat(parts), ...result };
}

async function* inPieces(bytes: Buffer, size = 65536) {
  for (let offset = 0; offset < bytes.length; offset += size) yield bytes.subarray(offset, offset + size);
}

/** A database that keeps its rows unless a load runs to its commit. */
class FakeDatabase {
  committed = "original rows";
  loads = 0;
  lastScript = "";
  refuseChecks = false;
  async load(feed: Parameters<RestoreTarget["loadDatabase"]>[0]) {
    this.loads += 1;
    const script: string[] = [];
    await feed(async (chunk) => {
      script.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    });
    // The SQL checks run inside the transaction; a refusal rolls back.
    if (this.refuseChecks) {
      throw new DatabaseLoadFailed("The database load failed: batmail restore: the restored counts differ from the backup", false);
    }
    this.lastScript = script.join("");
    this.committed = this.lastScript;
  }
}

function targetOf(store: FakeStore, database: FakeDatabase, buckets = BUCKETS): RestoreTarget {
  return {
    buckets,
    migrations: MIGRATIONS,
    async readObject(bucket, name) {
      return store.get(bucket, name);
    },
    async putObject(bucket, name, bytes) {
      store.puts += 1;
      if (store.puts > store.failPutAfter) throw new Error("storage unavailable");
      store.set(bucket, name, bytes);
    },
    async deleteObject(bucket, name) {
      store.objects.delete(`${bucket}/${name}`);
    },
    loadDatabase: (feed) => database.load(feed),
  };
}

function restore(file: Buffer | (() => Buffer), target: RestoreTarget, replace = true) {
  return restoreStackBackup({
    key,
    open: () => inPieces(typeof file === "function" ? file() : file),
    target,
    replace,
  });
}

const raw = crypto.randomBytes(3 * 1024 * 1024 + 17);
const html = Buffer.from("<p>hello</p>");
const upload = Buffer.from("draft upload");
const REFERENCES: Reference[] = [
  { bucket: "email-bodies", key: "ws/m1/raw.eml", required: true },
  { bucket: "email-bodies", key: "ws/m1/body.html", required: true },
  { bucket: "email-attachments", key: "quarantine/d1/file", required: true },
  { bucket: "email-bodies", key: "ws/m2/raw.eml", required: false },
];

function sourceStore() {
  const store = new FakeStore();
  store.set("email-bodies", "ws/m1/raw.eml", raw);
  store.set("email-bodies", "ws/m1/body.html", html);
  store.set("email-attachments", "quarantine/d1/file", upload);
  return store;
}

/** A target holding its own data: one file of its own, and one shared with the backup. */
function occupiedTarget() {
  const store = new FakeStore();
  store.set("email-bodies", "ws/old/raw.eml", Buffer.from("the target's own mail"));
  store.set("email-bodies", "ws/m1/body.html", html);
  const before = new Map(store.objects);
  const database = new FakeDatabase();
  return { store, before, database, target: targetOf(store, database) };
}

describe("backup", () => {
  it("reads counts, file references and the dump in one snapshot, then copies the files", async () => {
    const { source, calls } = sourceOf({ store: sourceStore(), references: REFERENCES });
    const { info, manifest } = await backupOf(source);
    expect(calls).toEqual(["snapshot", "query-in-snapshot", "query-in-snapshot", "query-in-snapshot", "dump-in-snapshot"]);
    expect(info.format).toBe(2);
    expect(info.buckets).toEqual(BUCKETS);
    expect(manifest.objects.map((object) => `${object.bucket}/${object.key}`).sort()).toEqual([
      "attachments/quarantine/d1/file",
      "bodies/ws/m1/body.html",
      "bodies/ws/m1/raw.eml",
    ]);
    expect(manifest.absent).toEqual([{ bucket: "email-bodies", key: "ws/m2/raw.eml" }]);
  });

  it("fails, keeping nothing, when a needed file is deleted after the snapshot", async () => {
    const store = sourceStore();
    const { source } = sourceOf({
      store,
      references: REFERENCES,
      // The owner purges message m1 and the worker deletes its original.
      afterSnapshot: () => store.objects.delete("email-bodies/ws/m1/raw.eml"),
    });
    await expect(backupOf(source)).rejects.toBeInstanceOf(BackupIncomplete);
  });

  // a read that failed during verification leaves the bytes in
  // place; purging that message during the backup must not drop them.
  it.each(["AVAILABLE", "AVAILABLE_UNVERIFIED", "ERROR"])(
    "fails when a %s file is purged after the snapshot",
    async (state) => {
      const store = sourceStore();
      const required = (REQUIRED_STORAGE_STATE_NAMES as readonly string[]).includes(state);
      const { source } = sourceOf({
        store,
        references: [{ bucket: "email-bodies", key: "ws/m1/raw.eml", required }],
        afterSnapshot: () => store.objects.delete("email-bodies/ws/m1/raw.eml"),
      });
      await expect(backupOf(source)).rejects.toThrow(/stored mail file the data needs is missing/);
    },
  );

  it.each(["STAGED", "MISSING", "DELETE_PENDING"])("records a missing %s file as absent", async (state) => {
    const required = (REQUIRED_STORAGE_STATE_NAMES as readonly string[]).includes(state);
    const { source } = sourceOf({
      store: new FakeStore(),
      references: [{ bucket: "email-bodies", key: "ws/m3/raw.eml", required }],
    });
    const { manifest } = await backupOf(source);
    expect(manifest.absent).toEqual([{ bucket: "email-bodies", key: "ws/m3/raw.eml" }]);
  });

  it("fails when the data needs a file in a bucket the settings don't name", async () => {
    const { source } = sourceOf({
      store: sourceStore(),
      references: [{ bucket: "old-bodies", key: "ws/m1/raw.eml", required: true }],
    });
    await expect(backupOf(source)).rejects.toThrow(/bucket this install's settings don't name/);
  });
});

describe("restore", () => {
  async function goodBackup() {
    return (await backupOf(sourceOf({ store: sourceStore(), references: REFERENCES }).source)).file;
  }

  it("replaces an occupied install: files added, matching ones kept, checks run before COMMIT", async () => {
    const file = await goodBackup();
    const { store, database, target } = occupiedTarget();
    const result = await restore(file, target);
    expect(result.objectsAdded).toBe(2);
    expect(result.objectsKept).toBe(1);
    expect(store.get("email-bodies", "ws/m1/raw.eml")?.equals(raw)).toBe(true);
    expect(store.get("email-attachments", "quarantine/d1/file")?.equals(upload)).toBe(true);
    const script = database.committed;
    expect(script.startsWith("BEGIN;\nSET session_replication_role = replica;\n")).toBe(true);
    expect(script).toContain(CLEAR_SQL);
    expect(script).toContain("COPY public.domains FROM stdin;");
    expect(script.indexOf("COPY public.domains")).toBeLessThan(script.indexOf("restore_archived"));
    expect(script).toContain("email-bodies\tws/m1/raw.eml\n");
    expect(script).toContain("email-attachments\tquarantine/d1/file\n");
    expect(script).toContain("'{\"domains\":1,\"accounts\":1,\"messages\":2}'::jsonb");
  });

  it("changes nothing when a record after the database is damaged", async () => {
    const file = Buffer.from(await goodBackup());
    file[file.length - 40] ^= 0xff;
    const { store, before, database, target } = occupiedTarget();
    await expect(restore(file, target)).rejects.toThrow(/BACKUP_TAMPERED_OR_TRUNCATED/);
    expect(database.loads).toBe(0);
    expect(database.committed).toBe("original rows");
    expect(store.objects).toEqual(before);
  });

  it("changes nothing when the file is cut off", async () => {
    const file = await goodBackup();
    const { store, before, database, target } = occupiedTarget();
    await expect(restore(file.subarray(0, file.length - 100), target)).rejects.toThrow(/BACKUP_/);
    expect(database.loads).toBe(0);
    expect(store.objects).toEqual(before);
  });

  it("keeps the database and removes added files when storage fails part way", async () => {
    const file = await goodBackup();
    const { store, before, database, target } = occupiedTarget();
    store.failPutAfter = 1;
    await expect(restore(file, target)).rejects.toThrow(/storage unavailable.*1 stored files it added were removed/);
    expect(database.loads).toBe(0);
    expect(database.committed).toBe("original rows");
    expect(store.objects).toEqual(before);
  });

  it("keeps the database and removes added files when the in-transaction checks refuse", async () => {
    const file = await goodBackup();
    const { store, before, database, target } = occupiedTarget();
    database.refuseChecks = true;
    await expect(restore(file, target)).rejects.toThrow(/counts differ.*rolled back.*2 stored files it added were removed/);
    expect(database.committed).toBe("original rows");
    expect(store.objects).toEqual(before);
  });

  it("refuses a different file under a backed-up name, leaving it and the database alone", async () => {
    const file = await goodBackup();
    const { store, database, target } = occupiedTarget();
    store.set("email-bodies", "ws/m1/body.html", Buffer.from("something else"));
    const before = new Map(store.objects);
    await expect(restore(file, target)).rejects.toThrow(/A different file already exists/);
    expect(database.loads).toBe(0);
    expect(store.objects).toEqual(before);
  });

  it("refuses other bucket names before changing anything", async () => {
    const file = await goodBackup();
    const store = new FakeStore();
    const database = new FakeDatabase();
    const target = targetOf(store, database, { bodies: "other-bodies", attachments: "other-attachments" });
    await expect(restore(file, target)).rejects.toThrow(/Set S3_BUCKET_BODIES and S3_BUCKET_ATTACHMENTS.*Nothing was changed/);
    expect(database.loads).toBe(0);
    expect(store.puts).toBe(0);
  });

  it("refuses a backup whose manifest doesn't match its files", async () => {
    // Built by hand: a manifest that lists a file the archive doesn't hold.
    const parts: Buffer[] = [];
    const writer = new BackupWriter(key, async (bytes) => {
      parts.push(Buffer.from(bytes));
    });
    await writer.start();
    const info = { format: 2, createdAt: "", migrations: MIGRATIONS, counts: COUNTS, buckets: BUCKETS };
    const dump = Buffer.from("-- data\n");
    await writer.entry("info.json", [Buffer.from(JSON.stringify(info))]);
    await writer.entry("database.sql", [dump]);
    await writer.entry("manifest.json", [
      Buffer.from(
        JSON.stringify({
          database: { bytes: dump.length, sha256: crypto.createHash("sha256").update(dump).digest("hex") },
          objects: [{ bucket: "bodies", key: "ws/m1/raw.eml", bytes: 1, sha256: "0".repeat(64) }],
          absent: [],
        }),
      ),
    ]);
    await writer.end();
    const { store, before, database, target } = occupiedTarget();
    await expect(restore(Buffer.concat(parts), target)).rejects.toThrow(/differ from its manifest.*Nothing was changed/);
    expect(database.loads).toBe(0);
    expect(store.objects).toEqual(before);
  });

  it("refuses a backup in an older content format (1)", async () => {
    const parts: Buffer[] = [];
    const writer = new BackupWriter(key, async (bytes) => {
      parts.push(Buffer.from(bytes));
    });
    await writer.start();
    await writer.entry("info.json", [Buffer.from(JSON.stringify({ format: 1, migrations: MIGRATIONS, counts: COUNTS }))]);
    await writer.end();
    const { database, target } = occupiedTarget();
    await expect(restore(Buffer.concat(parts), target)).rejects.toThrow(/older batmail \(content format 1\)/);
    expect(database.loads).toBe(0);
  });

  it("rolls back if the file is swapped for another backup between passes", async () => {
    const first = await goodBackup();
    const store2 = sourceStore();
    store2.set("email-bodies", "ws/m1/body.html", Buffer.from("<p>other</p>"));
    const second = (await backupOf(sourceOf({ store: store2, references: REFERENCES }).source)).file;
    let opened = 0;
    const { store, before, database, target } = occupiedTarget();
    await expect(restore(() => (++opened === 1 ? first : second), target)).rejects.toThrow(/changed while it was being restored/);
    expect(database.committed).toBe("original rows");
    expect(store.objects).toEqual(before);
  });
});

describe("restore checks SQL", () => {
  it("escapes file names for COPY and quotes the counts", () => {
    const sql = restoreChecksSql(
      { format: 2, createdAt: "", migrations: [], counts: { a: 1 }, buckets: BUCKETS },
      { database: { bytes: 0, sha256: "" }, objects: [{ bucket: "bodies", key: "a\tb\\c\nd", bytes: 0, sha256: "" }], absent: [] },
    );
    expect(sql).toContain("email-bodies\ta\\tb\\\\c\\nd\n\\.\n");
    expect(sql).toContain(`'{"a":1}'::jsonb`);
    expect(sql).toContain("state IN ('AVAILABLE', 'AVAILABLE_UNVERIFIED', 'ERROR')");
    expect(sql).toContain("state IN ('CHECKING', 'READY')");
  });
});
