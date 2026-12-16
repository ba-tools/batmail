import { describe, expect, it } from "vitest";
import { addressName } from "@/modules/addresses/domain/address-name";

describe("the name typed for an address", () => {
  it("takes a plain name, in lower case, or the whole address on the domain", () => {
    expect(addressName(" Hello ", "example.com")).toBe("hello");
    expect(addressName("jane.doe+news", "example.com")).toBe("jane.doe+news");
    expect(addressName("Hello@Example.com", "example.com")).toBe("hello");
  });

  it("refuses anything else", () => {
    for (const typed of ["", "@example.com", "hello@example.net", "two words", ".hello", "hello-", "a".repeat(65)]) {
      expect(addressName(typed, "example.com")).toBeNull();
    }
  });
});
