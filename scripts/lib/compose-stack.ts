// Shared by the backup and restore commands. By default they connect to the
// database and storage named in the settings; with --compose they reach the
// database inside one Compose project (this checkout's by default) through
// `docker compose exec` instead. A secret never goes on a command line or in
// the output.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { collect, TABLES_WITHOUT_DATA } from "../../src/modules/operations/domain/stack-backup";
import { parseEnvFile } from "./env-file";

export { collect, COUNTS_SQL, MIGRATIONS_SQL } from "../../src/modules/operations/domain/stack-backup";

export type StackOptions = { envFile: string; project: string | null };

export function readStackOptions(args: string[], extra: string[] = []) {
  const options: StackOptions = { envFile: resolve(".env"), project: null };
  const rest: string[] = [];
  const flags = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--env-file" || arg === "--project") {
      const value = args[index + 1];
      if (!value) throw new Error(`${arg} needs a value`);
      if (arg === "--env-file") options.envFile = resolve(value);
      else options.project = value;
      index += 1;
    } else if (extra.includes(arg)) {
      flags.add(arg);
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown option ${arg}`);
    } else {
      rest.push(arg);
    }
  }
  return { options, rest, flags };
}

export function readSettings(options: StackOptions) {
  return parseEnvFile(readFileSync(options.envFile, "utf8"));
}

function composeArgs(options: StackOptions, args: string[]) {
  return [
    "compose",
    "--env-file",
    options.envFile,
    ...(options.project ? ["-p", options.project] : []),
    ...args,
  ];
}

/** The database container's service, its owning login and the app's database. */
export const DB_SERVICE = "postgres";
export const DB_ADMIN = "postgres";
export const DB_NAME = "batmail";

/** A command in the database container, run as the owning login over its socket. */
export function dbCommand(options: StackOptions, command: string[]) {
  return spawn("docker", composeArgs(options, ["exec", "-T", DB_SERVICE, ...command]), {
    stdio: ["pipe", "pipe", "pipe"],
  });
}

export async function dbQuery(options: StackOptions, sql: string): Promise<string[]> {
  const child = dbCommand(options, [
    "psql", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1",
    "-U", DB_ADMIN, "-d", DB_NAME, "-f", "-",
  ]);
  child.stdin.end(sql);
  const [stdout, stderr, code] = await Promise.all([
    collect(child.stdout),
    collect(child.stderr),
    new Promise<number>((done) => child.on("close", (status) => done(status ?? 1))),
  ]);
  if (code !== 0) {
    throw new Error(`Database query failed: ${stderr.toString("utf8").trim().split("\n").pop() ?? ""}`);
  }
  return stdout.toString("utf8").split("\n").filter((line) => line.length > 0);
}


/**
 * The settings a command uses: the file given with --env-file, else the
 * environment (the npm scripts load .env into it).
 */
export function settingsSource(args: string[], options: StackOptions): (name: string) => string | undefined {
  if (args.includes("--env-file")) {
    const settings = readSettings(options);
    return (name) => settings.get(name);
  }
  return (name) => process.env[name];
}

/** The login a backup or restore uses: it must read and write every table. */
export function operationsDatabaseUrl(read: (name: string) => string | undefined) {
  const url = read("BACKUP_DATABASE_URL")?.trim() || read("MIGRATION_DATABASE_URL")?.trim();
  if (!url) throw new Error("MIGRATION_DATABASE_URL is not set (see .env.example)");
  return url;
}

/**
 * The data a backup holds: every row of the app, except the migration
 * history (the target has its own, and must be at the same migrations) and
 * the signed-in browsers (a restored install signs in afresh).
 */
export const DUMP_ARGS = [
  "pg_dump", "-U", DB_ADMIN, "-d", DB_NAME,
  "--format=plain", "--data-only", "--no-owner", "--no-privileges",
  "--schema=public",
  ...TABLES_WITHOUT_DATA.map((table) => `--exclude-table-data=public.${table}`),
];
