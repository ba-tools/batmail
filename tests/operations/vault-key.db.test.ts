// Rotating the vault key: a new version, every secret wrapped again with it,
// the old version removed, and every secret still opening with the new
// keyring alone.
import { describe, expect, it } from "vitest";
import { prisma } from "@/platform/db/prisma";
import { EnvelopeVaultProvider } from "@/platform/vault/domain/envelope-vault-provider";
import { parseVaultKeyring } from "@/platform/config/vault-environment";
import { createVaultItem } from "@/platform/vault/infrastructure/vault-items";
import {
  addKeyVersion,
  keyVersionCounts,
  removeKeyVersion,
  rewrapVaultItems,
  VaultKeyError,
} from "../../scripts/lib/vault-key";
import { testContext } from "../support/context";

const ctx = testContext("vault-key");

describe("vault key rotation", () => {
  it("moves every secret to a new key, after which the old one can go", async () => {
    const original = process.env.VAULT_MASTER_KEY!;
    const plaintexts = ["re_first_key", "whsec_c2Vjb25k", "third secret"];
    const ids: string[] = [];
    for (const [index, plaintext] of plaintexts.entries()) {
      ids.push(
        await createVaultItem(prisma, ctx, {
          purpose: index === 1 ? "DOMAIN_RESEND_WEBHOOK_SECRET" : "DOMAIN_RESEND_API_KEY",
          plaintext,
        }),
      );
    }
    const databaseUrl = process.env.MIGRATION_DATABASE_URL!;
    const before = await keyVersionCounts(databaseUrl);
    expect([...before.keys()]).toEqual([1]);

    const added = addKeyVersion(original);
    expect(added.version).toBe(2);
    expect(added.keyring.startsWith(`${original},2:`)).toBe(true);
    // The old key can't go while secrets use it.
    expect(() => removeKeyVersion(added.keyring, 2)).toThrow(VaultKeyError);

    const result = await rewrapVaultItems(databaseUrl, added.keyring);
    expect(result).toEqual({ currentVersion: 2, rewrapped: before.get(1), skipped: 0 });
    expect([...(await keyVersionCounts(databaseUrl)).entries()]).toEqual([[2, before.get(1)]]);
    // Again: nothing left to do.
    expect((await rewrapVaultItems(databaseUrl, added.keyring)).rewrapped).toBe(0);

    const remaining = removeKeyVersion(added.keyring, 1);
    expect(remaining).toMatch(/^2:[A-Za-z0-9+/]{43}=$/);
    const { currentKeyVersion, keys } = parseVaultKeyring(remaining);
    const vault = new EnvelopeVaultProvider(currentKeyVersion, keys);
    const rows = await prisma.vaultItem.findMany({ where: { id: { in: ids } } });
    const opened = rows.map((row) => vault.decrypt(row)).sort();
    expect(opened).toEqual([...plaintexts].sort());
  });

  it("stops, changing nothing, when a version in use is missing from the keyring", async () => {
    const only = `3:${Buffer.alloc(32, 7).toString("base64")}`;
    await expect(rewrapVaultItems(process.env.MIGRATION_DATABASE_URL!, only)).rejects.toThrow(/no longer has/);
  });

  it("refuses a keyring that isn't one", () => {
    expect(() => addKeyVersion("not a keyring")).toThrow(VaultKeyError);
    expect(() => removeKeyVersion(`1:${Buffer.alloc(32).toString("base64")}`, 4)).toThrow(/no version 4/);
  });
});
