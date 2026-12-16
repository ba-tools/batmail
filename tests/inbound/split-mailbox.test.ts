import { describe, expect, it } from "vitest";
import { splitMailbox } from "@/modules/inbound/domain/inbound-normalization";
import { formatMailbox } from "@/modules/inbound/domain/raw-email";

describe("a recipient's name and address", () => {
  it("come apart the way they were put together", () => {
    for (const name of ["BA Tools", "Hopper, Grace", 'Ada "Countess" Lovelace', "back\\slash, here", "odd <x@example.org> name"]) {
      expect(splitMailbox(formatMailbox({ name, address: "Hello@example.com" })), name).toEqual({
        address: "Hello@example.com",
        normalizedAddress: "hello@example.com",
        displayName: name,
      });
    }
  });

  it("need no name, and need an address", () => {
    expect(splitMailbox(" hello@example.com ")).toEqual({
      address: "hello@example.com",
      normalizedAddress: "hello@example.com",
      displayName: null,
    });
    expect(splitMailbox("<hello@example.com>")?.displayName).toBeNull();
    expect(splitMailbox("undisclosed recipients")).toBeNull();
  });
});
