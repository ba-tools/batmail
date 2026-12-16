import { readFileSync } from "node:fs";
import {
  InvalidEnvironmentError,
  type EnvironmentSource,
} from "@/platform/config/environment";

let cached: ReturnType<typeof parseVaultEnvironment> | undefined;

export type VaultKeyring = {
  currentKeyVersion: number;
  keys: Map<number, Uint8Array>;
};

/**
 * Parses a versioned keyring: comma-separated `<version>:<base64 32-byte key>`
 * entries. The highest version encrypts new items; older versions stay only to
 * decrypt and re-wrap what they protected.
 */
export function parseVaultKeyring(value: string): VaultKeyring {
  const keys = new Map<number, Uint8Array>();
  for (const entry of value.trim().split(",")) {
    const separator = entry.indexOf(":");
    const version = Number(entry.slice(0, separator));
    const encodedKey = entry.slice(separator + 1).trim();
    if (
      separator < 1 ||
      !Number.isInteger(version) ||
      version < 1 ||
      keys.has(version) ||
      !/^[A-Za-z0-9+/]{43}=$/.test(encodedKey)
    ) {
      throw new Error("invalid key entry");
    }
    const key = Buffer.from(encodedKey, "base64");
    if (key.byteLength !== 32) throw new Error("invalid key length");
    keys.set(version, key);
  }
  if (keys.size === 0) throw new Error("empty keyring");
  return { currentKeyVersion: Math.max(...keys.keys()), keys };
}

function readKeyringSetting(
  environment: EnvironmentSource,
  readFile: (path: string) => string,
): string {
  const inline = environment.VAULT_MASTER_KEY?.trim();
  const file = environment.VAULT_MASTER_KEY_FILE?.trim();
  if (inline && file) {
    throw new InvalidEnvironmentError("vault", [
      "VAULT_MASTER_KEY",
      "VAULT_MASTER_KEY_FILE",
    ]);
  }
  if (file) {
    try {
      return readFile(file).trim();
    } catch {
      throw new InvalidEnvironmentError("vault", ["VAULT_MASTER_KEY_FILE"]);
    }
  }
  if (inline) return inline;

  throw new InvalidEnvironmentError("vault", ["VAULT_MASTER_KEY"]);
}

export function parseVaultEnvironment(
  environment: EnvironmentSource,
  readFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
): VaultKeyring {
  const keyring = readKeyringSetting(environment, readFile);
  try {
    return parseVaultKeyring(keyring);
  } catch {
    throw new InvalidEnvironmentError("vault", [
      environment.VAULT_MASTER_KEY_FILE?.trim()
        ? "VAULT_MASTER_KEY_FILE"
        : "VAULT_MASTER_KEY",
    ]);
  }
}

export function getVaultEnvironment() {
  cached ??= parseVaultEnvironment(process.env);
  return cached;
}
