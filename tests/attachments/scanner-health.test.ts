import { readFileSync } from "node:fs";
import { createServer, type AddressInfo, type Server } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { pingClamd } from "@/modules/attachments/infrastructure/attachment-security";

// a clamd that died, hangs or answers wrongly must fail the worker's
// readiness instead of leaving attachments waiting unnoticed.

const servers: Server[] = [];

async function listen(server: Server) {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

function fakeClamd(reply: string | null) {
  return createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on("data", (data) => {
      buffer = Buffer.concat([buffer, data]);
      const end = buffer.indexOf(0);
      if (end < 0) return;
      const command = buffer.subarray(0, end).toString();
      if (reply === null) return; // never answer
      socket.end(command === "zPING" ? `${reply}\0` : "UNKNOWN COMMAND\0");
    });
  });
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) => new Promise<void>((resolve) => server.close(() => resolve())),
    ),
  );
});

describe("scanner readiness", () => {
  it("resolves when clamd answers PONG", async () => {
    const port = await listen(fakeClamd("PONG"));
    await expect(pingClamd({ host: "127.0.0.1", port })).resolves.toBeUndefined();
  });

  it("fails when nothing listens", async () => {
    const port = await listen(fakeClamd("PONG"));
    const closed = servers.pop()!;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    await expect(pingClamd({ host: "127.0.0.1", port })).rejects.toThrow(
      "SCANNER_UNAVAILABLE",
    );
  });

  it("fails on any other answer", async () => {
    const port = await listen(fakeClamd("ERROR"));
    await expect(pingClamd({ host: "127.0.0.1", port })).rejects.toThrow(
      "SCANNER_UNAVAILABLE",
    );
  });

  it("fails when clamd accepts but never answers", async () => {
    const port = await listen(fakeClamd(null));
    await expect(
      pingClamd({ host: "127.0.0.1", port, timeoutMs: 100 }),
    ).rejects.toThrow("SCANNER_UNAVAILABLE");
  });

  it("is part of the worker's readiness check", () => {
    const main = readFileSync("src/worker/main.ts", "utf8");
    const readiness = main.slice(main.indexOf("readinessCheck:"));
    expect(readiness.slice(0, readiness.indexOf("readinessMaxStalenessMs"))).toContain(
      "checkConfiguredScanner()",
    );
  });
});
