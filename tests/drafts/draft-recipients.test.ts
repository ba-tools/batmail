import { describe, expect, it } from "vitest";
import { nestedDraftRecipientRows } from "@/modules/drafts/domain/draft-recipients";

describe("nested draft recipient persistence", () => {
  it("lets the parent relation supply draft ownership", () => {
    expect(
      nestedDraftRecipientRows([
        { type: "TO", address: " Owner@Example.com " },
      ]),
    ).toEqual([
      {
        type: "TO",
        address: " Owner@Example.com ",
        normalizedAddress: "owner@example.com",
        ordinal: 0,
      },
    ]);
  });
});
