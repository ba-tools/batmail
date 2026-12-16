import { createServer, type AddressInfo, type Server } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { parseScannerEnvironment } from "@/platform/config/environment";
import {
  ClamdAttachmentScanner,
  parseClamdReply,
  UnconfiguredAttachmentScanner,
} from "@/modules/attachments/infrastructure/attachment-security";

// A minimal clamd: reads `zINSTREAM\0`, then length-prefixed chunks until a
// zero-length chunk, and answers with the verdict for the received bytes.
function fakeClamd(verdict: (bytes: Buffer) => string | null) {
  const received: Buffer[] = [];
  const server = createServer((socket) => {
    let buffer = Buffer.alloc(0);
    let commandRead = false;
    const body: Buffer[] = [];
    socket.on("data", (data) => {
      buffer = Buffer.concat([buffer, data]);
      if (!commandRead) {
        const end = buffer.indexOf(0);
        if (end < 0) return;
        if (buffer.subarray(0, end).toString() !== "zINSTREAM") {
          socket.end("UNKNOWN COMMAND\0");
          return;
        }
        buffer = buffer.subarray(end + 1);
        commandRead = true;
      }
      while (buffer.length >= 4) {
        const length = buffer.readUInt32BE(0);
        if (buffer.length < 4 + length) return;
        if (length === 0) {
          const bytes = Buffer.concat(body);
          received.push(bytes);
          const reply = verdict(bytes);
          if (reply === null) return; // never answer: exercises the timeout
          socket.end(`${reply}\0`);
          return;
        }
        body.push(buffer.subarray(4, 4 + length));
        buffer = buffer.subarray(4 + length);
      }
    });
  });
  return { server, received };
}

const servers: Server[] = [];

async function listen(server: Server) {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) => new Promise<void>((resolve) => server.close(() => resolve())),
    ),
  );
});

describe("clamd attachment scanner", () => {
  it("streams every byte over TCP and reports a clean file", async () => {
    const { server, received } = fakeClamd(() => "stream: OK");
    const port = await listen(server);
    const bytes = Buffer.alloc(150 * 1024, 7); // spans several 64 KiB chunks

    const result = await new ClamdAttachmentScanner({
      host: "127.0.0.1",
      port,
    }).scan(bytes);

    expect(result).toEqual({ status: "CLEAN", detailCode: null });
    expect(received).toHaveLength(1);
    expect(received[0].equals(bytes)).toBe(true);
  });

  it("reports malware as infected", async () => {
    const { server } = fakeClamd(() => "stream: Eicar-Signature FOUND");
    const port = await listen(server);

    await expect(
      new ClamdAttachmentScanner({ host: "127.0.0.1", port }).scan(
        Buffer.from("X5O!P%@AP"),
      ),
    ).resolves.toEqual({ status: "INFECTED", detailCode: "MALWARE_DETECTED" });
  });

  it("fails closed on scanner errors, silence, and an unreachable daemon", async () => {
    const { server: limit } = fakeClamd(
      () => "INSTREAM size limit exceeded. ERROR",
    );
    const limitPort = await listen(limit);
    await expect(
      new ClamdAttachmentScanner({ host: "127.0.0.1", port: limitPort }).scan(
        Buffer.from("a"),
      ),
    ).resolves.toEqual({ status: "ERROR", detailCode: "SCAN_FAILED" });

    const { server: silent } = fakeClamd(() => null);
    const silentPort = await listen(silent);
    await expect(
      new ClamdAttachmentScanner({
        host: "127.0.0.1",
        port: silentPort,
        timeoutMs: 200,
      }).scan(Buffer.from("a")),
    ).resolves.toEqual({ status: "ERROR", detailCode: "SCAN_FAILED" });

    const { server: closed } = fakeClamd(() => "stream: OK");
    const closedPort = await listen(closed);
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    servers.splice(servers.indexOf(closed), 1);
    await expect(
      new ClamdAttachmentScanner({ host: "127.0.0.1", port: closedPort }).scan(
        Buffer.from("a"),
      ),
    ).resolves.toEqual({ status: "ERROR", detailCode: "SCANNER_UNAVAILABLE" });
  });

  it("parses only exact clamd verdicts", () => {
    expect(parseClamdReply("stream: OK\0")).toEqual({
      status: "CLEAN",
      detailCode: null,
    });
    expect(parseClamdReply("stream: OK FOUND")).toEqual({
      status: "INFECTED",
      detailCode: "MALWARE_DETECTED",
    });
    expect(parseClamdReply("")).toEqual({
      status: "ERROR",
      detailCode: "SCAN_FAILED",
    });
  });

  // with no scanner configured, files are recorded as not
  // scanned and download normally; the risky-file rules still apply. A
  // configured scanner that can't answer is still an ERROR (above).
  it("records files as not scanned when no scanner is configured", async () => {
    await expect(
      new UnconfiguredAttachmentScanner().scan(),
    ).resolves.toEqual({ status: "UNSCANNED", detailCode: "NO_SCANNER" });
  });

  it("reads the scanner location only from the environment", () => {
    expect(parseScannerEnvironment({})).toEqual({ clamav: null });
    expect(
      parseScannerEnvironment({ CLAMAV_HOST: "clamav", CLAMAV_PORT: "3311" }),
    ).toEqual({ clamav: { host: "clamav", port: 3311 } });
    expect(parseScannerEnvironment({ CLAMAV_HOST: "clamav" })).toEqual({
      clamav: { host: "clamav", port: 3310 },
    });
    expect(() => parseScannerEnvironment({ CLAMAV_PORT: "3310" })).toThrow(
      "CLAMAV_HOST",
    );
  });
});
