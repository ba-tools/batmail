/**
 * Against a real clamd: the anti-malware test file is flagged, an ordinary
 * file is clean, and the readiness ping answers. Skipped unless a scanner's
 * address is given, for example with the Compose `clamav` profile running:
 *
 *   BATMAIL_TEST_CLAMD=127.0.0.1:3310 npx vitest run tests/attachments/clamd-live.test.ts
 */
import { describe, expect, it } from "vitest";
import {
  ClamdAttachmentScanner,
  pingClamd,
} from "@/modules/attachments/infrastructure/attachment-security";

const address = process.env.BATMAIL_TEST_CLAMD?.trim() ?? "";
const [host, port] = address.includes(":") ? [address.slice(0, address.lastIndexOf(":")), Number(address.slice(address.lastIndexOf(":") + 1))] : ["", 0];

/**
 * The industry-standard anti-malware test file, put together at run time so
 * this source file itself never looks like it to a scanner.
 */
function testVirusFile() {
  const parts = ["X5O!P%@AP[4\\PZX54(P^)7CC)7}$", "EICAR", "-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*"];
  return new TextEncoder().encode(parts.join(""));
}

describe.skipIf(!host || !port)("a real clamd", () => {
  const scanner = new ClamdAttachmentScanner({ host, port, timeoutMs: 30_000 });

  it("answers the readiness ping", async () => {
    await expect(pingClamd({ host, port, timeoutMs: 5_000 })).resolves.toBeUndefined();
  });

  it("flags the anti-malware test file as infected", async () => {
    await expect(scanner.scan(testVirusFile())).resolves.toEqual({
      status: "INFECTED",
      detailCode: "MALWARE_DETECTED",
    });
  });

  it("passes an ordinary file", async () => {
    await expect(scanner.scan(new TextEncoder().encode("Quarterly numbers attached.\n"))).resolves.toEqual({
      status: "CLEAN",
      detailCode: null,
    });
  });

  it("streams a file larger than one chunk", async () => {
    const big = new Uint8Array(300 * 1024).fill(0x41);
    await expect(scanner.scan(big)).resolves.toEqual({ status: "CLEAN", detailCode: null });
  });
});
