#!/usr/bin/env node
// Rotates the vault key, in three steps with a restart between:
//
//   npm run vault:key -- add       a new key version in .env; restart web and worker
//   npm run vault:key -- rewrap    every stored secret moves to the new version
//   npm run vault:key -- remove 1  version 1 leaves the keyring; restart again
//   npm run vault:key -- status    which versions the keyring has and still uses
//
// add and remove edit the env file (--env-file, default ./.env), or with
// --key-file the file VAULT_MASTER_KEY_FILE names. rewrap and status connect
// with MIGRATION_DATABASE_URL. remove refuses a version still in use. In a
// Docker install, from the folder with compose.yaml:
//   docker compose run --rm -v "$PWD:/install" migrate vault-key add --env-file /install/.env
//   docker compose up -d
//   docker compose run --rm migrate vault-key rewrap
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseEnvFile, writeEnvFile } from "./lib/env-file";
import {
  addKeyVersion,
  keyVersionCounts,
  removeKeyVersion,
  rewrapVaultItems,
  VaultKeyError,
} from "./lib/vault-key";
import { scriptArguments } from "./lib/arguments";

const USAGE = `Usage: vault-key add|rewrap|remove <version>|status [--env-file <path>] [--key-file <path>]`;

function options(args: string[]) {
  const [command, ...rest] = args;
  let envFile = resolve(".env");
  let keyFile: string | null = null;
  let version: number | null = null;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (arg === "--env-file" && rest[index + 1]) envFile = resolve(rest[++index]!);
    else if (arg === "--key-file" && rest[index + 1]) keyFile = resolve(rest[++index]!);
    else if (command === "remove" && version === null && /^\d+$/.test(arg)) version = Number(arg);
    else throw new VaultKeyError(USAGE);
  }
  if (!command || !["add", "rewrap", "remove", "status"].includes(command)) throw new VaultKeyError(USAGE);
  if (command === "remove" && version === null) throw new VaultKeyError(USAGE);
  return { command, envFile, keyFile, version };
}

function writePrivate(path: string, content: string) {
  const next = `${path}.vault-key-next`;
  writeFileSync(next, content, { mode: 0o600 });
  chmodSync(next, 0o600);
  renameSync(next, path);
}

/** The keyring as stored, and how to store a new one. */
function storedKeyring(envFile: string, keyFile: string | null) {
  if (keyFile) {
    return {
      value: readFileSync(keyFile, "utf8").trim(),
      save: (keyring: string) => writePrivate(keyFile, `${keyring}\n`),
      where: keyFile,
    };
  }
  if (!existsSync(envFile)) throw new VaultKeyError(`No env file at ${envFile}; give --env-file.`);
  const original = readFileSync(envFile, "utf8");
  const values = parseEnvFile(original);
  if (values.get("VAULT_MASTER_KEY_FILE") && !values.get("VAULT_MASTER_KEY")) {
    throw new VaultKeyError("This install keeps its keyring in VAULT_MASTER_KEY_FILE: give that file with --key-file.");
  }
  return {
    value: values.get("VAULT_MASTER_KEY") ?? "",
    save: (keyring: string) => writePrivate(envFile, writeEnvFile(original, new Map([["VAULT_MASTER_KEY", keyring]]))),
    where: envFile,
  };
}

function runningKeyring() {
  const file = process.env.VAULT_MASTER_KEY_FILE?.trim();
  return file ? readFileSync(file, "utf8").trim() : (process.env.VAULT_MASTER_KEY ?? "");
}

function databaseUrl() {
  const url = process.env.MIGRATION_DATABASE_URL?.trim();
  if (!url) throw new VaultKeyError("MIGRATION_DATABASE_URL is not set.");
  return url;
}

async function main() {
  const { command, envFile, keyFile, version } = options(scriptArguments());
  if (command === "add") {
    const stored = storedKeyring(envFile, keyFile);
    const next = addKeyVersion(stored.value);
    stored.save(next.keyring);
    console.log(`key_version_added=${next.version}`);
    console.log(`keyring_file=${stored.where}`);
    console.log("Restart web and worker so new secrets use it, then run: vault-key rewrap");
    return;
  }
  if (command === "rewrap") {
    const result = await rewrapVaultItems(databaseUrl(), runningKeyring());
    console.log(`current_key_version=${result.currentVersion}`);
    console.log(`secrets_rewrapped=${result.rewrapped}`);
    if (result.skipped > 0) console.log(`secrets_changed_meanwhile=${result.skipped} (run rewrap again)`);
    return;
  }
  if (command === "remove") {
    const counts = await keyVersionCounts(databaseUrl());
    const inUse = counts.get(version!) ?? 0;
    if (inUse > 0) {
      throw new VaultKeyError(`${inUse} stored secret(s) still use key version ${version}. Run vault-key rewrap first.`);
    }
    const stored = storedKeyring(envFile, keyFile);
    stored.save(removeKeyVersion(stored.value, version!));
    console.log(`key_version_removed=${version}`);
    console.log("Restart web and worker. Keep the old key with backups made before the rotation: they hold secrets it wraps.");
    return;
  }
  const counts = await keyVersionCounts(databaseUrl());
  const versions = runningKeyring()
    .split(",")
    .map((entry) => Number(entry.slice(0, entry.indexOf(":"))))
    .filter((entry) => entry > 0);
  console.log(`keyring_versions=${versions.join(",")}`);
  console.log(`current_key_version=${Math.max(...versions)}`);
  for (const [keyVersion, count] of counts) console.log(`secrets_on_version_${keyVersion}=${count}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof VaultKeyError || error instanceof Error ? error.message : "vault-key failed");
    process.exitCode = 1;
  });
}
