import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  BackupWriter,
  MAGIC,
  parseBackupKey,
  readBackup,
} from "@/modules/operations/domain/backup-format";

const key = crypto.randomBytes(32);

async function backupOf(entries: Array<[string, Uint8Array[]]>, withKey = key) {
  const parts: Buffer[] = [];
  const writer = new BackupWriter(withKey, async (bytes) => {
    parts.push(Buffer.from(bytes));
  });
  await writer.start();
  for (const [name, chunks] of entries) await writer.entry(name, chunks);
  await writer.end();
  return Buffer.concat(parts);
}

async function* inPieces(bytes: Buffer, size = 7777) {
  for (let offset = 0; offset < bytes.length; offset += size) yield bytes.subarray(offset, offset + size);
}

async function restoreAll(bytes: Buffer, withKey = key) {
  const out: Record<string, Buffer> = {};
  for await (const entry of readBackup(withKey, inPieces(bytes))) {
    const chunks: Buffer[] = [];
    for await (const chunk of entry.data) chunks.push(chunk);
    out[entry.name] = Buffer.concat(chunks);
  }
  return out;
}

describe("backup file format", () => {
  const big = crypto.randomBytes(3 * 1024 * 1024 + 123);
  const entries: Array<[string, Uint8Array[]]> = [
    ["info.json", [Buffer.from('{"a":1}')]],
    ["database.dump", [big.subarray(0, 1000), big.subarray(1000)]],
    ["objects/bodies/messages/é.eml", [Buffer.from("raw mail")]],
    ["empty", []],
  ];

  it("round-trips entries of any size, read in any pieces", async () => {
    const bytes = await backupOf(entries);
    expect(bytes.subarray(0, MAGIC.length).equals(MAGIC)).toBe(true);
    const restored = await restoreAll(bytes);
    expect(Object.keys(restored)).toEqual(entries.map(([name]) => name));
    expect(restored["database.dump"].equals(big)).toBe(true);
    expect(restored["objects/bodies/messages/é.eml"].toString()).toBe("raw mail");
    expect(restored.empty.length).toBe(0);
  });

  it("holds nothing in the clear", async () => {
    const bytes = await backupOf([["secret.txt", [Buffer.from("the quick brown fox mail body")]]]);
    expect(bytes.includes(Buffer.from("quick brown fox"))).toBe(false);
    expect(bytes.includes(Buffer.from("secret.txt"))).toBe(false);
  });

  it("refuses another key, an altered byte, a cut-off file and moved records", async () => {
    const bytes = await backupOf(entries);
    await expect(restoreAll(bytes, crypto.randomBytes(32))).rejects.toThrow("BACKUP_WRONG_KEY");

    const altered = Buffer.from(bytes);
    altered[altered.length - 100] ^= 1;
    await expect(restoreAll(altered)).rejects.toThrow("BACKUP_TAMPERED_OR_TRUNCATED");

    // Cut at a record boundary: every record is valid, but the last is missing.
    const headerEnd = MAGIC.length + 4 + bytes.readUInt32BE(MAGIC.length);
    const firstRecordEnd = headerEnd + 4 + bytes.readUInt32BE(headerEnd);
    await expect(restoreAll(bytes.subarray(0, firstRecordEnd))).rejects.toThrow("BACKUP_TAMPERED_OR_TRUNCATED");
    await expect(restoreAll(bytes.subarray(0, bytes.length - 5))).rejects.toThrow(/BACKUP_(TRUNCATED|TAMPERED)/);

    // Swap the first two records.
    const secondLength = bytes.readUInt32BE(firstRecordEnd);
    const secondEnd = firstRecordEnd + 4 + secondLength;
    const swapped = Buffer.concat([
      bytes.subarray(0, headerEnd),
      bytes.subarray(firstRecordEnd, secondEnd),
      bytes.subarray(headerEnd, firstRecordEnd),
      bytes.subarray(secondEnd),
    ]);
    await expect(restoreAll(swapped)).rejects.toThrow("BACKUP_TAMPERED_OR_TRUNCATED");

    await expect(restoreAll(Buffer.from("not a backup at all"))).rejects.toThrow("BACKUP_NOT_A_BACKUP");
  });

  it("takes only a 32-byte base64 key", () => {
    expect(parseBackupKey(crypto.randomBytes(32).toString("base64"))).toHaveLength(32);
    expect(() => parseBackupKey("short")).toThrow("32 bytes");
    expect(() => parseBackupKey(undefined)).toThrow("32 bytes");
  });
});
