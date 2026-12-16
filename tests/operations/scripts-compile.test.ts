import fs from "node:fs";
import path from "node:path";
import { transformSync } from "esbuild";
import { describe, expect, it } from "vitest";

// `node --import tsx scripts/x.ts` compiles each script as CommonJS here (no
// "type": "module"), where top-level await fails before anything runs. The
// mail catch-up script did, unnoticed until a real-account check.
describe("operator scripts", () => {
  const dir = path.join(process.cwd(), "scripts");
  const files = fs.readdirSync(dir).filter((file) => file.endsWith(".ts"));

  it.each(files)("%s compiles the way tsx runs it", (file) => {
    const source = fs.readFileSync(path.join(dir, file), "utf8");
    expect(() => transformSync(source, { loader: "ts", format: "cjs" })).not.toThrow();
  });
});
