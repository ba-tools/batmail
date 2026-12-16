import { describe, expect, it } from "vitest";
import { EnvelopeVaultProvider } from "@/platform/vault/domain/envelope-vault-provider";

const identity = {
  id: "01984d40-67d0-7bd1-bb56-34c144230021",
  purpose: "DOMAIN_RESEND_API_KEY" as const,
};

describe("envelope vault provider", () => {
  it("round-trips a secret without placing its bytes in stored fields", () => {
    const provider = new EnvelopeVaultProvider(
      1,
      new Map([[1, Buffer.alloc(32, 7)]]),
    );
    const plaintext = "re_private-provider-secret";
    const encrypted = provider.encrypt(identity, plaintext);
    const serialized = Buffer.concat([
      Buffer.from(encrypted.ciphertext),
      Buffer.from(encrypted.wrappedDataKey),
    ]).toString("utf8");

    expect(serialized).not.toContain(plaintext);
    expect(provider.decrypt({ ...identity, ...encrypted })).toBe(plaintext);
    expect(encrypted.nonce).toHaveLength(12);
    expect(encrypted.authTag).toHaveLength(16);
    expect(encrypted.wrappedDataKey).toHaveLength(32);
  });

  it("rejects empty values", () => {
    const provider = new EnvelopeVaultProvider(
      1,
      new Map([[1, Buffer.alloc(32, 5)]]),
    );

    expect(() => provider.encrypt(identity, "")).toThrow(
      "Vault plaintext must not be empty",
    );
  });

  it("binds ciphertext to its item and purpose", () => {
    const provider = new EnvelopeVaultProvider(
      1,
      new Map([[1, Buffer.alloc(32, 8)]]),
    );
    const encrypted = provider.encrypt(identity, "whsec_private-secret");

    expect(() =>
      provider.decrypt({
        ...identity,
        id: "01984d40-67d0-7bd1-bb56-34c144230099",
        ...encrypted,
      }),
    ).toThrow("Vault item could not be decrypted");
    expect(() =>
      provider.decrypt({
        ...identity,
        purpose: "DOMAIN_RESEND_WEBHOOK_SECRET",
        ...encrypted,
      }),
    ).toThrow("Vault item could not be decrypted");
  });

  it("detects tampering and supports reading prior key versions", () => {
    const firstKey = Buffer.alloc(32, 9);
    const secondKey = Buffer.alloc(32, 10);
    const firstProvider = new EnvelopeVaultProvider(
      1,
      new Map([[1, firstKey]]),
    );
    const encrypted = firstProvider.encrypt(identity, "private-password");
    const rotatedProvider = new EnvelopeVaultProvider(
      2,
      new Map([
        [1, firstKey],
        [2, secondKey],
      ]),
    );

    expect(rotatedProvider.decrypt({ ...identity, ...encrypted })).toBe(
      "private-password",
    );
    const rewrapped = rotatedProvider.rewrap({
      ...identity,
      ...encrypted,
    });
    expect(rewrapped.keyVersion).toBe(2);
    expect(Buffer.from(rewrapped.ciphertext)).toEqual(
      Buffer.from(encrypted.ciphertext),
    );
    expect(rotatedProvider.decrypt({ ...identity, ...rewrapped })).toBe(
      "private-password",
    );

    const tampered = new Uint8Array(encrypted.ciphertext);
    tampered[0] ^= 1;
    expect(() =>
      rotatedProvider.decrypt({
        ...identity,
        ...encrypted,
        ciphertext: tampered,
      }),
    ).toThrow("Vault item could not be decrypted");
  });
});
