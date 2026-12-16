import { describe, expect, it } from "vitest";
import { scriptArguments } from "../../scripts/lib/arguments";

describe("script arguments", () => {
  it("drop the -- that keeps Node from reading --env-file itself", () => {
    expect(scriptArguments(["node", "init.ts", "--", "--env-file", "/install/.env"])).toEqual(["--env-file", "/install/.env"]);
    expect(scriptArguments(["node", "init.ts", "--yes"])).toEqual(["--yes"]);
    expect(scriptArguments(["node", "init.ts", "--yes", "--"])).toEqual(["--yes", "--"]);
  });
});
