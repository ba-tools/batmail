import { describe, expect, it } from "vitest";
import { currentMigrationNames, planDeploy, type MigrationRow } from "../../scripts/migrate-deploy";

const INITIAL = "20261210000000_initial";
const NEXT = "20261211000000_next";

function row(name: string, finished = true): MigrationRow {
  return {
    migration_name: name,
    checksum: "0".repeat(64),
    finished_at: finished ? new Date("2026-12-10T00:00:00Z") : null,
    rolled_back_at: null,
  };
}

describe("migrate-deploy plan", () => {
  it("deploys an empty database from the first migration", () => {
    expect(planDeploy(null, [INITIAL])).toEqual({ kind: "fresh" });
    expect(planDeploy([], [INITIAL])).toEqual({ kind: "fresh" });
  });

  it("deploys only what is still to apply, and nothing when up to date", () => {
    expect(planDeploy([row(INITIAL)], [INITIAL, NEXT])).toEqual({ kind: "pending", count: 1 });
    expect(planDeploy([row(INITIAL), row(NEXT)], [INITIAL, NEXT])).toEqual({ kind: "current" });
  });

  it("refuses a migration that failed part-way", () => {
    expect(planDeploy([row(INITIAL), row(NEXT, false)], [INITIAL, NEXT])).toMatchObject({
      kind: "refuse",
      reason: expect.stringContaining(`${NEXT} failed part-way`),
    });
  });

  it("refuses a database whose history holds a migration this version doesn't know", () => {
    expect(planDeploy([row(INITIAL), row("29990101000000_newer")], [INITIAL])).toMatchObject({
      kind: "refuse",
      reason: expect.stringContaining("unknown migration 29990101000000_newer"),
    });
  });

  it("reads this checkout's migrations in order", () => {
    const names = currentMigrationNames();
    expect(names[0]).toBe(INITIAL);
    expect(names).toEqual([...names].sort());
    for (const name of names) expect(name).toMatch(/^\d{14}_[a-z0-9_]+$/);
    expect(new Set(names).size).toBe(names.length);
  });

  it("refuses an update that skips a version that must be installed first, naming it", () => {
    const stops = [{ version: "1.4.0", migration: NEXT }];
    const LATER = "20261212000000_later";
    // Jumping from before 1.4.0 past it: refused, naming the version.
    expect(planDeploy([row(INITIAL)], [INITIAL, NEXT, LATER], stops)).toMatchObject({
      kind: "refuse",
      reason: expect.stringContaining("skips version 1.4.0"),
    });
    // Installing 1.4.0 itself, or updating after it ran, goes ahead.
    expect(planDeploy([row(INITIAL)], [INITIAL, NEXT], stops)).toEqual({ kind: "pending", count: 1 });
    expect(planDeploy([row(INITIAL), row(NEXT)], [INITIAL, NEXT, LATER], stops)).toEqual({ kind: "pending", count: 1 });
    // A fresh install starts at the newest version.
    expect(planDeploy(null, [INITIAL, NEXT, LATER], stops)).toEqual({ kind: "fresh" });
  });
});
