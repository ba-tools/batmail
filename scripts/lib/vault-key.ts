// Rotating the vault key (VAULT_MASTER_KEY): the keyring gains a new
// version, every stored secret's data key is wrapped again with it, and the
// old version can then be removed. The secrets themselves are not decrypted
// or changed, only the key that opens them.
import { randomBytes } from "node:crypto";
import pg from "pg";
import type { VaultSecretPurpose } from "../../src/generated/prisma/enums";
import { EnvelopeVaultProvider } from "../../src/platform/vault/domain/envelope-vault-provider";
import { parseVaultKeyring } from "../../src/platform/config/vault-environment";

export class VaultKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VaultKeyError";
  }
}

function keyring(value: string) {
  try {
    return parseVaultKeyring(value);
  } catch {
    throw new VaultKeyError("VAULT_MASTER_KEY is not a keyring of <version>:<base64 32-byte key> entries.");
  }
}

function entries(value: string) {
  return value
    .trim()
    .split(",")
    .map((entry) => entry.trim());
}

/** The keyring with one more version, which becomes the one new secrets use. */
export function addKeyVersion(value: string, random: (bytes: number) => Buffer = randomBytes) {
  const { currentKeyVersion } = keyring(value);
  const version = currentKeyVersion + 1;
  return { keyring: [...entries(value), `${version}:${random(32).toString("base64")}`].join(","), version };
}

/** The keyring without `version`; never the current one. */
export function removeKeyVersion(value: string, version: number) {
  const parsed = keyring(value);
  if (!parsed.keys.has(version)) throw new VaultKeyError(`The keyring has no version ${version}.`);
  if (version === parsed.currentKeyVersion) {
    throw new VaultKeyError(`Version ${version} is the current key; add a newer one first.`);
  }
  return entries(value)
    .filter((entry) => Number(entry.slice(0, entry.indexOf(":"))) !== version)
    .join(",");
}

/** How many stored secrets each key version still opens. */
export async function keyVersionCounts(databaseUrl: string) {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const { rows } = await client.query<{ key_version: number; count: string }>(
      "SELECT key_version, count(*) FROM public.vault_items GROUP BY key_version ORDER BY key_version",
    );
    return new Map(rows.map((row) => [row.key_version, Number(row.count)]));
  } finally {
    await client.end();
  }
}

type VaultRow = {
  id: string;
  purpose: VaultSecretPurpose;
  ciphertext: Buffer;
  nonce: Buffer;
  auth_tag: Buffer;
  wrapped_data_key: Buffer;
  wrapped_data_key_nonce: Buffer;
  wrapped_data_key_auth_tag: Buffer;
  key_version: number;
};

/**
 * Wraps every secret not yet on the current version again, with the owning
 * login (the vault table has row-level security for the app's logins). Safe
 * to run while the app runs, and to run again: a row changed meanwhile is
 * left for the next run.
 */
export async function rewrapVaultItems(databaseUrl: string, keyringValue: string) {
  const parsed = keyring(keyringValue);
  const vault = new EnvelopeVaultProvider(parsed.currentKeyVersion, parsed.keys);
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  let rewrapped = 0;
  let skipped = 0;
  try {
    const { rows } = await client.query<VaultRow>(
      "SELECT * FROM public.vault_items WHERE key_version <> $1 ORDER BY id",
      [parsed.currentKeyVersion],
    );
    const missing = [...new Set(rows.map((row) => row.key_version))].filter((version) => !parsed.keys.has(version));
    if (missing.length > 0) {
      throw new VaultKeyError(
        `Some secrets use key version ${missing.join(", ")}, which VAULT_MASTER_KEY no longer has. Put it back, then run this again.`,
      );
    }
    for (const row of rows) {
      let next;
      try {
        next = vault.rewrap({
          id: row.id,
          purpose: row.purpose,
          ciphertext: row.ciphertext,
          nonce: row.nonce,
          authTag: row.auth_tag,
          wrappedDataKey: row.wrapped_data_key,
          wrappedDataKeyNonce: row.wrapped_data_key_nonce,
          wrappedDataKeyAuthTag: row.wrapped_data_key_auth_tag,
          keyVersion: row.key_version,
        });
      } catch {
        throw new VaultKeyError(
          `A secret with key version ${row.key_version} doesn't open with that version's key: is VAULT_MASTER_KEY the one this install uses? Nothing more was changed.`,
        );
      }
      const result = await client.query(
        `UPDATE public.vault_items
            SET wrapped_data_key = $2, wrapped_data_key_nonce = $3, wrapped_data_key_auth_tag = $4,
                key_version = $5, updated_at = now()
          WHERE id = $1 AND key_version = $6 AND wrapped_data_key = $7`,
        [
          row.id,
          Buffer.from(next.wrappedDataKey),
          Buffer.from(next.wrappedDataKeyNonce),
          Buffer.from(next.wrappedDataKeyAuthTag),
          next.keyVersion,
          row.key_version,
          row.wrapped_data_key,
        ],
      );
      if (result.rowCount === 1) rewrapped += 1;
      else skipped += 1;
    }
  } finally {
    await client.end();
  }
  return { currentVersion: parsed.currentKeyVersion, rewrapped, skipped };
}
