import type { VaultSecretPurpose } from "@/generated/prisma/enums";

export type VaultItemIdentity = {
  id: string;
  purpose: VaultSecretPurpose;
};

export type EncryptedVaultValue = {
  ciphertext: Uint8Array;
  nonce: Uint8Array;
  authTag: Uint8Array;
  wrappedDataKey: Uint8Array;
  wrappedDataKeyNonce: Uint8Array;
  wrappedDataKeyAuthTag: Uint8Array;
  keyVersion: number;
};

export type StoredVaultValue = VaultItemIdentity & EncryptedVaultValue;

export interface VaultProvider {
  encrypt(identity: VaultItemIdentity, plaintext: string): EncryptedVaultValue;
  decrypt(value: StoredVaultValue): string;
  rewrap(value: StoredVaultValue): EncryptedVaultValue;
}
