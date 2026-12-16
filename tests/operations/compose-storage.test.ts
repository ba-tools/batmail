import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Seen on the real install: SeaweedFS's default of 8 volumes was used
// up by the default collection and the attachments bucket, so storing the
// first received email failed with S3 InternalError ("no writable volumes").
describe("bundled storage", () => {
  it("lets every mail bucket have volumes", () => {
    const compose = fs.readFileSync(path.join(process.cwd(), "compose.yaml"), "utf8");
    const command = compose.split("\n").find((line) => line.includes("exec weed server")) ?? "";
    const max = Number(/-volume\.max=(\d+)/.exec(command)?.[1] ?? 8);
    // 7 for the default collection, then at least 7 each for two buckets.
    expect(max).toBeGreaterThanOrEqual(21);
  });
});
