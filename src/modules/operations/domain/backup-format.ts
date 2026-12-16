// The batmail backup file: an archive of named entries, encrypted as a
// stream so nothing is ever written to disk in the clear and no entry has to
// fit in memory.
//
// File  = MAGIC, header length (u32), header JSON (plaintext, nothing secret),
//         then records: ciphertext length (u32), AES-256-GCM ciphertext + tag.
// Each record seals up to CHUNK_BYTES of the archive. Its nonce is the
// header's random 8-byte prefix plus the record number, and its additional
// data binds the header, the record number and whether it is the last
// record. So a record that is altered, moved, dropped or cut off, a file
// that stops early, or one opened with another key, is refused.
//
// Archive = entries: type (u8: 1 entry, 0 end), name length (u16), name
//           (UTF-8), then the data as chunks: length (u32) + bytes, ended by
//           a zero length. Sizes need not be known before writing.
import crypto from "node:crypto";

export const MAGIC = Buffer.from("batmail-BACKUP\n", "utf8");
export const FORMAT_VERSION = 1;
const CHUNK_BYTES = 1024 * 1024;
const TAG_BYTES = 16;
const MAX_RECORD = CHUNK_BYTES + TAG_BYTES;

export type BackupHeader = {
  format: number;
  createdAt: string;
  /** First 16 hex characters of SHA-256 of the key: which key, not the key. */
  keyId: string;
  noncePrefix: string;
};

export class BackupFormatError extends Error {
  constructor(code: string) {
    super(code);
    this.name = "BackupFormatError";
  }
}

export function parseBackupKey(value: string | undefined): Buffer {
  const key = value ? Buffer.from(value, "base64") : Buffer.alloc(0);
  if (key.length !== 32) throw new BackupFormatError("BACKUP_ENCRYPTION_KEY must be 32 bytes, base64");
  return key;
}

export function backupKeyId(key: Buffer) {
  return crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function u32(value: number) {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value);
  return buffer;
}

function nonceFor(prefix: Buffer, index: number) {
  return Buffer.concat([prefix, u32(index)]);
}

function aadFor(headerBytes: Buffer, index: number, last: boolean) {
  return Buffer.concat([headerBytes, u32(index), Buffer.from([last ? 1 : 0])]);
}

// ----------------------------------------------------------------- writing

/** Encrypts an archive into a byte sink; call entry()/end() in order. */
export class BackupWriter {
  private readonly headerBytes: Buffer;
  private readonly prefix = crypto.randomBytes(8);
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private index = 0;
  private ended = false;

  constructor(
    private readonly key: Buffer,
    private readonly sink: (bytes: Buffer) => Promise<void>,
    createdAt = new Date(),
  ) {
    const header: BackupHeader = {
      format: FORMAT_VERSION,
      createdAt: createdAt.toISOString(),
      keyId: backupKeyId(key),
      noncePrefix: this.prefix.toString("base64"),
    };
    this.headerBytes = Buffer.from(JSON.stringify(header), "utf8");
  }

  async start() {
    await this.sink(Buffer.concat([MAGIC, u32(this.headerBytes.length), this.headerBytes]));
  }

  private async seal(last: boolean) {
    const plain = Buffer.concat(this.pending);
    this.pending = [];
    this.pendingBytes = 0;
    const cipher = crypto.createCipheriv("aes-256-gcm", this.key, nonceFor(this.prefix, this.index));
    cipher.setAAD(aadFor(this.headerBytes, this.index, last));
    const sealed = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
    this.index += 1;
    await this.sink(Buffer.concat([u32(sealed.length), sealed]));
  }

  private async write(bytes: Buffer) {
    let offset = 0;
    while (offset < bytes.length) {
      const take = Math.min(CHUNK_BYTES - this.pendingBytes, bytes.length - offset);
      this.pending.push(bytes.subarray(offset, offset + take));
      this.pendingBytes += take;
      offset += take;
      if (this.pendingBytes === CHUNK_BYTES) await this.seal(false);
    }
  }

  /** One named entry, its data from any async source of chunks. */
  async entry(name: string, data: AsyncIterable<Uint8Array> | Iterable<Uint8Array>) {
    const nameBytes = Buffer.from(name, "utf8");
    if (nameBytes.length === 0 || nameBytes.length > 0xffff) throw new BackupFormatError("BACKUP_ENTRY_NAME_INVALID");
    const head = Buffer.alloc(3);
    head.writeUInt8(1, 0);
    head.writeUInt16BE(nameBytes.length, 1);
    await this.write(Buffer.concat([head, nameBytes]));
    for await (const chunk of data) {
      if (chunk.byteLength === 0) continue;
      await this.write(Buffer.concat([u32(chunk.byteLength), Buffer.from(chunk)]));
    }
    await this.write(u32(0));
  }

  async end() {
    if (this.ended) return;
    this.ended = true;
    await this.write(Buffer.from([0]));
    await this.seal(true);
  }
}

// ----------------------------------------------------------------- reading

/** Reads exact byte counts from an async source of chunks. */
class ByteReader {
  private buffered: Buffer[] = [];
  private bufferedBytes = 0;
  private readonly iterator: AsyncIterator<Uint8Array>;
  private done = false;

  constructor(source: AsyncIterable<Uint8Array>) {
    this.iterator = source[Symbol.asyncIterator]();
  }

  async read(bytes: number): Promise<Buffer | null> {
    while (this.bufferedBytes < bytes && !this.done) {
      const next = await this.iterator.next();
      if (next.done) {
        this.done = true;
        break;
      }
      const chunk = Buffer.from(next.value);
      this.buffered.push(chunk);
      this.bufferedBytes += chunk.length;
    }
    if (this.bufferedBytes === 0 && bytes > 0) return null;
    if (this.bufferedBytes < bytes) throw new BackupFormatError("BACKUP_TRUNCATED");
    const all = Buffer.concat(this.buffered);
    this.buffered = [all.subarray(bytes)];
    this.bufferedBytes = all.length - bytes;
    return all.subarray(0, bytes);
  }

  /** Exactly `bytes` bytes, or BACKUP_TRUNCATED. */
  async need(bytes: number): Promise<Buffer> {
    const value = await this.read(bytes);
    if (!value) throw new BackupFormatError("BACKUP_TRUNCATED");
    return value;
  }

  /** True at the end of the source; otherwise keeps the byte it looked at. */
  async atEnd() {
    while (this.bufferedBytes === 0 && !this.done) {
      const next = await this.iterator.next();
      if (next.done) {
        this.done = true;
        break;
      }
      const chunk = Buffer.from(next.value);
      if (chunk.length === 0) continue;
      this.buffered.push(chunk);
      this.bufferedBytes += chunk.length;
    }
    return this.bufferedBytes === 0;
  }
}

/** Decrypted archive bytes, record by record; refuses any tampering. */
async function* decryptRecords(
  key: Buffer,
  source: AsyncIterable<Uint8Array>,
  onHeader: (header: BackupHeader) => void,
): AsyncGenerator<Buffer> {
  const reader = new ByteReader(source);
  const magic = await reader.read(MAGIC.length);
  if (!magic || !magic.equals(MAGIC)) throw new BackupFormatError("BACKUP_NOT_A_BACKUP");
  const headerLength = (await reader.need(4)).readUInt32BE();
  if (headerLength === 0 || headerLength > 4096) throw new BackupFormatError("BACKUP_HEADER_INVALID");
  const headerBytes = await reader.need(headerLength);
  let header: BackupHeader;
  try {
    header = JSON.parse(headerBytes.toString("utf8")) as BackupHeader;
  } catch {
    throw new BackupFormatError("BACKUP_HEADER_INVALID");
  }
  if (header.format !== FORMAT_VERSION) throw new BackupFormatError("BACKUP_FORMAT_UNSUPPORTED");
  if (header.keyId !== backupKeyId(key)) throw new BackupFormatError("BACKUP_WRONG_KEY");
  onHeader(header);
  const prefix = Buffer.from(header.noncePrefix, "base64");
  if (prefix.length !== 8) throw new BackupFormatError("BACKUP_HEADER_INVALID");

  for (let index = 0; ; index += 1) {
    const lengthBytes = await reader.read(4);
    if (!lengthBytes) throw new BackupFormatError("BACKUP_TRUNCATED");
    const length = lengthBytes.readUInt32BE();
    if (length < TAG_BYTES || length > MAX_RECORD) throw new BackupFormatError("BACKUP_RECORD_INVALID");
    const sealed = await reader.need(length);
    const last = await reader.atEnd();
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonceFor(prefix, index));
    decipher.setAAD(aadFor(headerBytes, index, last));
    decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
    let plain: Buffer;
    try {
      plain = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - TAG_BYTES)), decipher.final()]);
    } catch {
      // Altered, moved, or not the last record although the file ends here.
      throw new BackupFormatError("BACKUP_TAMPERED_OR_TRUNCATED");
    }
    yield plain;
    if (last) return;
  }
}

export type BackupEntry = {
  name: string;
  /** The entry's data; must be read to the end before the next entry. */
  data: AsyncIterable<Buffer>;
};

/**
 * The entries of a backup, in order. Data is authenticated record by record
 * as it is read; the archive is only complete when the generator ends
 * without throwing, so a consumer must treat everything as provisional until
 * then (restore runs the database load in one transaction for this reason).
 */
export async function* readBackup(
  key: Buffer,
  source: AsyncIterable<Uint8Array>,
  onHeader: (header: BackupHeader) => void = () => {},
): AsyncGenerator<BackupEntry> {
  const reader = new ByteReader(decryptRecords(key, source, onHeader));
  for (;;) {
    const type = await reader.read(1);
    if (!type) throw new BackupFormatError("BACKUP_TRUNCATED");
    if (type[0] === 0) {
      if (!(await reader.atEnd())) throw new BackupFormatError("BACKUP_TRAILING_DATA");
      return;
    }
    if (type[0] !== 1) throw new BackupFormatError("BACKUP_ENTRY_INVALID");
    const nameLength = (await reader.need(2)).readUInt16BE();
    const name = (await reader.need(nameLength)).toString("utf8");
    let finished = false;
    const data = (async function* () {
      for (;;) {
        const length = (await reader.need(4)).readUInt32BE();
        if (length === 0) break;
        yield await reader.need(length);
      }
      finished = true;
    })();
    yield { name, data };
    if (!finished) {
      // The consumer skipped the data: read past it.
      for await (const chunk of data) void chunk;
    }
  }
}
