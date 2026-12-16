import crypto from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import type { VaultSecretPurpose } from "@/generated/prisma/enums";
import { getVaultEnvironment } from "@/platform/config/vault-environment";
import type { VaultProvider } from "@/platform/vault/domain/vault-provider";
import { EnvelopeVaultProvider } from "@/platform/vault/domain/envelope-vault-provider";
import type { RequestContext } from "@/platform/context";

type VaultDatabase = Pick<Prisma.TransactionClient, "vaultItem">;

let cachedProvider: VaultProvider | undefined;

export function getVaultProvider(): VaultProvider {
  if (cachedProvider) return cachedProvider;
  const environment = getVaultEnvironment();
  cachedProvider = new EnvelopeVaultProvider(
    environment.currentKeyVersion,
    environment.keys,
  );
  return cachedProvider;
}

// `ctx` scopes every vault read and write to the caller (one install here).
export async function createVaultItem(
  database: VaultDatabase,
  ctx: RequestContext,
  input: {
    purpose: VaultSecretPurpose;
    plaintext: string;
  },
  provider: VaultProvider = getVaultProvider(),
) {
  const id = crypto.randomUUID();
  const encrypted = provider.encrypt(
    {
      id,
      purpose: input.purpose,
    },
    input.plaintext,
  );

  await database.vaultItem.create({
    data: {
      id,
      purpose: input.purpose,
      ciphertext: new Uint8Array(encrypted.ciphertext),
      nonce: new Uint8Array(encrypted.nonce),
      authTag: new Uint8Array(encrypted.authTag),
      wrappedDataKey: new Uint8Array(encrypted.wrappedDataKey),
      wrappedDataKeyNonce: new Uint8Array(encrypted.wrappedDataKeyNonce),
      wrappedDataKeyAuthTag: new Uint8Array(
        encrypted.wrappedDataKeyAuthTag,
      ),
      keyVersion: encrypted.keyVersion,
    },
  });
  return id;
}

export async function readVaultItem(
  database: VaultDatabase,
  ctx: RequestContext,
  input: {
    id: string;
    purpose: VaultSecretPurpose;
  },
  provider: VaultProvider = getVaultProvider(),
) {
  const item = await database.vaultItem.findFirst({
    where: input,
  });
  if (!item) throw new Error("Vault item not found");
  return provider.decrypt(item);
}

export async function deleteVaultItem(
  database: VaultDatabase,
  ctx: RequestContext,
  input: { id: string },
) {
  const result = await database.vaultItem.deleteMany({ where: input });
  if (result.count !== 1) throw new Error("Vault item not found");
}
