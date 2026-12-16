import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from "node:crypto";
import type {
  EncryptedVaultValue,
  StoredVaultValue,
  VaultItemIdentity,
  VaultProvider,
} from "@/platform/vault/domain/vault-provider";

const ALGORITHM = "aes-256-gcm";
const NONCE_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const DATA_KEY_BYTES = 32;

export class VaultDecryptionError extends Error {
  constructor() {
    super("Vault item could not be decrypted");
    this.name = "VaultDecryptionError";
  }
}

export class EnvelopeVaultProvider implements VaultProvider {
  constructor(
    private readonly currentKeyVersion: number,
    private readonly keys: ReadonlyMap<number, Uint8Array>,
  ) {
    if (!keys.has(currentKeyVersion)) {
      throw new Error("Current vault key version is unavailable");
    }
  }

  encrypt(
    identity: VaultItemIdentity,
    plaintext: string,
  ): EncryptedVaultValue {
    if (!plaintext) {
      throw new Error("Vault plaintext must not be empty");
    }

    const masterKey = this.requireKey(this.currentKeyVersion);
    const dataKey = randomBytes(DATA_KEY_BYTES);
    const plaintextBytes = Buffer.from(plaintext, "utf8");

    try {
      const encryptedSecret = encryptBytes(
        plaintextBytes,
        dataKey,
        secretAssociatedData(identity),
      );
      const encryptedDataKey = encryptBytes(
        dataKey,
        masterKey,
        dataKeyAssociatedData(identity),
      );

      return {
        ciphertext: encryptedSecret.ciphertext,
        nonce: encryptedSecret.nonce,
        authTag: encryptedSecret.authTag,
        wrappedDataKey: encryptedDataKey.ciphertext,
        wrappedDataKeyNonce: encryptedDataKey.nonce,
        wrappedDataKeyAuthTag: encryptedDataKey.authTag,
        keyVersion: this.currentKeyVersion,
      };
    } finally {
      masterKey.fill(0);
      dataKey.fill(0);
      plaintextBytes.fill(0);
    }
  }

  decrypt(value: StoredVaultValue): string {
    let masterKey: Buffer | undefined;
    let dataKey: Buffer | undefined;
    let plaintext: Buffer | undefined;
    try {
      masterKey = this.requireKey(value.keyVersion);
      dataKey = decryptBytes(
        value.wrappedDataKey,
        value.wrappedDataKeyNonce,
        value.wrappedDataKeyAuthTag,
        masterKey,
        dataKeyAssociatedData(value),
      );
      if (dataKey.byteLength !== DATA_KEY_BYTES) throw new VaultDecryptionError();

      plaintext = decryptBytes(
        value.ciphertext,
        value.nonce,
        value.authTag,
        dataKey,
        secretAssociatedData(value),
      );
      return plaintext.toString("utf8");
    } catch {
      throw new VaultDecryptionError();
    } finally {
      masterKey?.fill(0);
      dataKey?.fill(0);
      plaintext?.fill(0);
    }
  }

  rewrap(value: StoredVaultValue): EncryptedVaultValue {
    let oldMasterKey: Buffer | undefined;
    let currentMasterKey: Buffer | undefined;
    let dataKey: Buffer | undefined;
    try {
      oldMasterKey = this.requireKey(value.keyVersion);
      dataKey = decryptBytes(
        value.wrappedDataKey,
        value.wrappedDataKeyNonce,
        value.wrappedDataKeyAuthTag,
        oldMasterKey,
        dataKeyAssociatedData(value),
      );
      if (dataKey.byteLength !== DATA_KEY_BYTES) throw new VaultDecryptionError();

      currentMasterKey = this.requireKey(this.currentKeyVersion);
      const wrapped = encryptBytes(
        dataKey,
        currentMasterKey,
        dataKeyAssociatedData(value),
      );
      return {
        ciphertext: new Uint8Array(value.ciphertext),
        nonce: new Uint8Array(value.nonce),
        authTag: new Uint8Array(value.authTag),
        wrappedDataKey: wrapped.ciphertext,
        wrappedDataKeyNonce: wrapped.nonce,
        wrappedDataKeyAuthTag: wrapped.authTag,
        keyVersion: this.currentKeyVersion,
      };
    } catch {
      throw new VaultDecryptionError();
    } finally {
      oldMasterKey?.fill(0);
      currentMasterKey?.fill(0);
      dataKey?.fill(0);
    }
  }

  private requireKey(version: number): Buffer {
    const key = this.keys.get(version);
    if (!key || key.byteLength !== DATA_KEY_BYTES) {
      throw new VaultDecryptionError();
    }
    return Buffer.from(key);
  }
}

function encryptBytes(
  plaintext: Uint8Array,
  key: Uint8Array,
  associatedData: Buffer,
) {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, nonce, {
    authTagLength: AUTH_TAG_BYTES,
  });
  cipher.setAAD(associatedData);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext),
    cipher.final(),
  ]);
  return { ciphertext, nonce, authTag: cipher.getAuthTag() };
}

function decryptBytes(
  ciphertext: Uint8Array,
  nonce: Uint8Array,
  authTag: Uint8Array,
  key: Uint8Array,
  associatedData: Buffer,
) {
  const decipher = createDecipheriv(ALGORITHM, key, nonce, {
    authTagLength: AUTH_TAG_BYTES,
  });
  decipher.setAAD(associatedData);
  decipher.setAuthTag(Buffer.from(authTag));
  return Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);
}

function secretAssociatedData(identity: VaultItemIdentity) {
  return Buffer.from(
    `batmail:vault:v1:secret:${identity.id}:${identity.purpose}`,
  );
}

function dataKeyAssociatedData(identity: VaultItemIdentity) {
  return Buffer.from(
    `batmail:vault:v1:data-key:${identity.id}:${identity.purpose}`,
  );
}
