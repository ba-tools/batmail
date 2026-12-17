import { describe, expect, it } from "vitest";
import { listedAt } from "@/modules/inbound/infrastructure/inbound-pipeline";

describe("where received mail is listed", () => {
  const now = new Date("2026-12-17T13:15:00Z");

  it("by when it reached the provider, so mail fetched late takes its place", () => {
    const arrived = new Date("2026-12-17T13:11:00Z");
    expect(listedAt(arrived, now)).toEqual(arrived);
  });

  it("never later than now, nor at a time that isn't one", () => {
    expect(listedAt(new Date("2026-12-18T00:00:00Z"), now)).toEqual(now);
    expect(listedAt(new Date("not a date"), now)).toEqual(now);
  });
});
