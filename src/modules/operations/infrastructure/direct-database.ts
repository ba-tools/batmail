// Backup and restore talking to Postgres over an ordinary connection, so they
// work the same from the worker, from `npm run backup` on a machine without
// Docker, and from a one-off container of the image.
//
// The dump is what `pg_dump --data-only --format=plain` writes: a few SET
// lines, one `COPY ... FROM stdin;` block per table in COPY's text format,
// and setval() for each sequence. Every row comes from one REPEATABLE READ
// transaction, so the copy agrees with itself while mail keeps arriving.
//
// The loader reads such a script (from this dump or from pg_dump) and runs
// it in one transaction on one connection: plain SQL as simple queries, each
// COPY block streamed through COPY FROM STDIN. It commits only when the whole
// script has run.
import pg from "pg";
import { from as copyFrom, to as copyTo } from "pg-copy-streams";
import {
  DatabaseLoadFailed,
  TABLES_WITHOUT_DATA,
  type SnapshotView,
} from "@/modules/operations/domain/stack-backup";

const { Client } = pg;

/** Values as Postgres sends them: json stays text, numbers stay digits. */
const rawText = { getTypeParser: () => (value: string) => value };

function quoteIdent(name: string) {
  return `"${name.replace(/"/g, '""')}"`;
}

function quoteLiteral(value: string) {
  return `'${value.replace(/'/g, "''")}'`;
}

async function connect(databaseUrl: string, name: string) {
  const client = new Client({ connectionString: databaseUrl, application_name: name });
  // A dropped connection surfaces through the query that was running.
  client.on("error", () => {});
  await client.connect();
  return client;
}

/** Holds one REPEATABLE READ snapshot open while `run` runs. */
export async function withDirectSnapshot<T>(
  databaseUrl: string,
  run: (view: SnapshotView) => Promise<T>,
): Promise<T> {
  const client = await connect(databaseUrl, "batmail-backup");
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    const view: SnapshotView = {
      async query(sql) {
        const result = await client.query<unknown[]>({ text: sql, rowMode: "array", types: rawText });
        return result.rows.map((row) => String(row[0] ?? ""));
      },
      dump: () => dumpData(client),
    };
    return await run(view);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    await client.end().catch(() => undefined);
  }
}

async function* dumpData(client: pg.Client): AsyncGenerator<Uint8Array> {
  yield Buffer.from(
    [
      "SET statement_timeout = 0;",
      "SET lock_timeout = 0;",
      "SET client_encoding = 'UTF8';",
      "SET standard_conforming_strings = on;",
      "SELECT pg_catalog.set_config('search_path', '', false);",
      "",
      "",
    ].join("\n"),
  );
  const tables = await client.query<{ oid: number; name: string }>(
    `SELECT c.oid::int AS oid, c.relname AS name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT (c.relname = ANY($1))
      ORDER BY c.relname`,
    [TABLES_WITHOUT_DATA],
  );
  for (const table of tables.rows) {
    const columns = await client.query<{ name: string }>(
      `SELECT attname AS name FROM pg_attribute
        WHERE attrelid = $1 AND attnum > 0 AND NOT attisdropped AND attgenerated = ''
        ORDER BY attnum`,
      [table.oid],
    );
    const target = `public.${quoteIdent(table.name)} (${columns.rows.map((column) => quoteIdent(column.name)).join(", ")})`;
    yield Buffer.from(`COPY ${target} FROM stdin;\n`);
    const stream = client.query(copyTo(`COPY ${target} TO STDOUT`));
    for await (const chunk of stream) yield chunk as Uint8Array;
    yield Buffer.from("\\.\n\n");
  }
  const sequences = await client.query<{ name: string }>(
    "SELECT sequencename AS name FROM pg_sequences WHERE schemaname = 'public' ORDER BY sequencename",
  );
  for (const sequence of sequences.rows) {
    const qualified = `public.${quoteIdent(sequence.name)}`;
    const state = await client.query<{ last_value: string; is_called: boolean }>(
      `SELECT last_value::text, is_called FROM ${qualified}`,
    );
    const { last_value: last, is_called: called } = state.rows[0]!;
    yield Buffer.from(`SELECT pg_catalog.setval(${quoteLiteral(qualified)}, ${last}, ${called});\n`);
  }
}

// ------------------------------------------------------------------ loading

const COPY_FROM_STDIN = /^COPY\s+.+\s+FROM\s+stdin;\s*$/i;
/** psql meta-commands a dump may hold that mean nothing here. */
const IGNORED_META = /^\\(restrict|unrestrict|echo)\b/;
const COPY_END = "\\.";

function failure(error: unknown) {
  if (error instanceof DatabaseLoadFailed) return error;
  const message = error instanceof Error ? error.message : "unknown error";
  return new DatabaseLoadFailed(`The database load failed: ${message}`, false);
}

/** Runs a psql-style script (SQL and COPY FROM stdin blocks) on one connection. */
class ScriptRunner {
  private buffered = Buffer.alloc(0);
  private sql: string[] = [];
  private copy: ReturnType<typeof copyFrom> | null = null;
  private copyError: unknown = null;
  private copyPending: Buffer[] = [];

  constructor(private readonly client: pg.Client) {}

  async write(chunk: string | Uint8Array) {
    this.buffered = Buffer.concat([this.buffered, typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk)]);
    let start = 0;
    for (;;) {
      const end = this.buffered.indexOf(0x0a, start);
      if (end === -1) break;
      await this.line(this.buffered.subarray(start, end + 1));
      start = end + 1;
    }
    await this.flushCopy();
    this.buffered = this.buffered.subarray(start);
  }

  async finish() {
    if (this.buffered.length > 0) await this.write("\n");
    if (this.copy) throw new DatabaseLoadFailed("The database load failed: a COPY block is not ended", false);
    await this.runSql();
  }

  private async line(bytes: Buffer) {
    if (this.copy) {
      const text = bytes.toString("utf8").replace(/\r?\n$/, "");
      if (text === COPY_END) {
        await this.endCopy();
        return;
      }
      this.copyPending.push(bytes);
      return;
    }
    const text = bytes.toString("utf8");
    const trimmed = text.trim();
    if (trimmed.startsWith("\\")) {
      if (IGNORED_META.test(trimmed)) return;
      throw new DatabaseLoadFailed("The database load failed: the script holds an unsupported command", false);
    }
    if (COPY_FROM_STDIN.test(trimmed)) {
      await this.runSql();
      await this.startCopy(trimmed.replace(/;\s*$/, ""));
      return;
    }
    this.sql.push(text);
  }

  private async runSql() {
    const text = this.sql.join("");
    this.sql = [];
    const meaningful = text
      .split("\n")
      .some((line) => line.trim() !== "" && !line.trim().startsWith("--"));
    if (!meaningful) return;
    try {
      await this.client.query(text);
    } catch (error) {
      throw failure(error);
    }
  }

  private async startCopy(statement: string) {
    this.copyError = null;
    const stream = this.client.query(copyFrom(statement));
    stream.on("error", (error: unknown) => {
      this.copyError = error;
    });
    this.copy = stream;
  }

  private async flushCopy() {
    const stream = this.copy;
    if (!stream || this.copyPending.length === 0) return;
    const bytes = Buffer.concat(this.copyPending);
    this.copyPending = [];
    if (this.copyError) throw failure(this.copyError);
    if (!stream.write(bytes)) {
      await new Promise<void>((done) => {
        const settle = () => {
          stream.off("drain", settle);
          stream.off("error", settle);
          stream.off("close", settle);
          done();
        };
        stream.once("drain", settle);
        stream.once("error", settle);
        stream.once("close", settle);
      });
    }
    if (this.copyError) throw failure(this.copyError);
  }

  private async endCopy() {
    await this.flushCopy();
    const stream = this.copy!;
    this.copy = null;
    await new Promise<void>((done, fail) => {
      if (this.copyError) {
        fail(this.copyError);
        return;
      }
      stream.once("finish", () => done());
      stream.once("error", fail);
      stream.end();
    }).catch((error: unknown) => {
      throw failure(error);
    });
  }
}

/**
 * Runs `feed`'s script in one session and commits only if `feed` finishes;
 * if it throws, the transaction is rolled back. The script opens its own
 * transaction (BEGIN), as the restore's does.
 */
export async function loadDatabaseDirect(
  databaseUrl: string,
  feed: (write: (chunk: string | Uint8Array) => Promise<void>) => Promise<void>,
) {
  const client = await connect(databaseUrl, "batmail-restore");
  try {
    const runner = new ScriptRunner(client);
    try {
      await feed((chunk) => runner.write(chunk));
      await runner.finish();
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
    try {
      await client.query("COMMIT");
    } catch (error) {
      // An answer from the server means it rolled back; no answer leaves
      // the outcome unknown.
      const answered = typeof (error as { code?: unknown }).code === "string";
      const message = error instanceof Error ? error.message : "unknown error";
      throw new DatabaseLoadFailed(`The database load failed at its commit: ${message}`, !answered);
    }
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** One row of one column, read with the owning login. */
export async function queryValues(databaseUrl: string, sql: string): Promise<string[]> {
  const client = await connect(databaseUrl, "batmail-operations");
  try {
    const result = await client.query<unknown[]>({ text: sql, rowMode: "array", types: rawText });
    return result.rows.map((row) => String(row[0] ?? ""));
  } finally {
    await client.end().catch(() => undefined);
  }
}
