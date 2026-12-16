import { connect, type Socket } from "node:net";
import { getScannerEnvironment } from "@/platform/config/scanner-environment";

export type AttachmentScanResult =
  | { status: "CLEAN"; detailCode: null }
  | { status: "INFECTED"; detailCode: "MALWARE_DETECTED" }
  | { status: "ERROR"; detailCode: "SCANNER_UNAVAILABLE" | "SCAN_FAILED" }
  /** No scanner is configured: nothing to wait for. */
  | { status: "UNSCANNED"; detailCode: "NO_SCANNER" };

export interface AttachmentScanner {
  scan(bytes: Uint8Array): Promise<AttachmentScanResult>;
}

export function detectContentType(bytes: Uint8Array): string {
  const starts = (...values: number[]) =>
    values.every((value, index) => bytes[index] === value);

  if (starts(0x25, 0x50, 0x44, 0x46, 0x2d)) return "application/pdf";
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))
    return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (starts(0x50, 0x4b, 0x03, 0x04)) return "application/zip";

  const sample = bytes.subarray(0, Math.min(bytes.length, 4096));
  if (
    sample.length > 0 &&
    sample.every(
      (value) =>
        value === 9 ||
        value === 10 ||
        value === 13 ||
        (value >= 32 && value !== 127),
    )
  ) {
    return "text/plain";
  }
  return "application/octet-stream";
}

const CLAMD_CHUNK_BYTES = 64 * 1024;
const CLAMD_TIMEOUT_MS = 120_000;

/**
 * Scans bytes with clamd over TCP using the INSTREAM command. Every failure to
 * get a clear verdict is an ERROR, so attachments wait instead of downloading
 * (fail closed).
 */
export class ClamdAttachmentScanner implements AttachmentScanner {
  constructor(
    private readonly options: {
      host: string;
      port: number;
      timeoutMs?: number;
      connect?: (port: number, host: string) => Socket;
    },
  ) {}

  scan(bytes: Uint8Array): Promise<AttachmentScanResult> {
    return new Promise((resolve) => {
      const socket = (this.options.connect ?? connect)(
        this.options.port,
        this.options.host,
      );
      const chunks: Buffer[] = [];
      let connected = false;
      let settled = false;
      const finish = (result: AttachmentScanResult) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(result);
      };

      socket.setTimeout(this.options.timeoutMs ?? CLAMD_TIMEOUT_MS, () =>
        finish({
          status: "ERROR",
          detailCode: connected ? "SCAN_FAILED" : "SCANNER_UNAVAILABLE",
        }),
      );
      socket.on("error", () =>
        finish({
          status: "ERROR",
          detailCode: connected ? "SCAN_FAILED" : "SCANNER_UNAVAILABLE",
        }),
      );
      socket.on("connect", () => {
        connected = true;
        socket.write("zINSTREAM\0");
        for (let offset = 0; offset < bytes.byteLength; offset += CLAMD_CHUNK_BYTES) {
          const chunk = bytes.subarray(offset, offset + CLAMD_CHUNK_BYTES);
          const length = Buffer.alloc(4);
          length.writeUInt32BE(chunk.byteLength);
          socket.write(length);
          socket.write(chunk);
        }
        socket.write(Buffer.alloc(4));
      });
      socket.on("data", (data: Buffer) => chunks.push(data));
      socket.on("end", () => finish(parseClamdReply(Buffer.concat(chunks))));
    });
  }
}

const CLAMD_PING_TIMEOUT_MS = 1_500;

/**
 * Asks clamd for `PONG`: resolves only when the scanner answers, so a
 * clamd that died, hangs or isn't listening makes the caller's check fail.
 */
export function pingClamd(options: {
  host: string;
  port: number;
  timeoutMs?: number;
  connect?: (port: number, host: string) => Socket;
}): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = (options.connect ?? connect)(options.port, options.host);
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (error: Error | null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error);
      else resolve();
    };
    socket.setTimeout(options.timeoutMs ?? CLAMD_PING_TIMEOUT_MS, () =>
      finish(new Error("SCANNER_UNAVAILABLE")),
    );
    socket.on("error", () => finish(new Error("SCANNER_UNAVAILABLE")));
    socket.on("connect", () => socket.write("zPING\0"));
    socket.on("data", (data: Buffer) => chunks.push(data));
    socket.on("end", () => {
      const reply = Buffer.concat(chunks).toString("utf8").replace(/\0/g, "").trim();
      finish(reply === "PONG" ? null : new Error("SCANNER_UNAVAILABLE"));
    });
  });
}

/**
 * The worker's readiness check for the scanner: a configured clamd must
 * answer. With no scanner configured there is nothing to wait for (files
 * are recorded as not scanned).
 */
export async function checkConfiguredScanner(): Promise<void> {
  const scanner = getScannerEnvironment();
  if (scanner.clamav) await pingClamd(scanner.clamav);
}

export function parseClamdReply(reply: Buffer | string): AttachmentScanResult {
  const text = reply.toString("utf8").replace(/\0/g, "").trim();
  if (/^stream: OK$/.test(text)) return { status: "CLEAN", detailCode: null };
  if (/^stream: .+ FOUND$/.test(text)) {
    return { status: "INFECTED", detailCode: "MALWARE_DETECTED" };
  }
  return { status: "ERROR", detailCode: "SCAN_FAILED" };
}

/**
 * Used when no scanner is configured: files are recorded as not
 * scanned and download normally; the risky-file rules still apply to them.
 * A scanner that is configured but can't answer is an ERROR, never this.
 */
export class UnconfiguredAttachmentScanner implements AttachmentScanner {
  async scan(): Promise<AttachmentScanResult> {
    return { status: "UNSCANNED", detailCode: "NO_SCANNER" };
  }
}

export function createConfiguredAttachmentScanner(): AttachmentScanner {
  const scanner = getScannerEnvironment();
  return scanner.clamav
    ? new ClamdAttachmentScanner(scanner.clamav)
    : new UnconfiguredAttachmentScanner();
}
