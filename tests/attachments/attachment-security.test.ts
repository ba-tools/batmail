import { describe, expect, it } from "vitest";
import { detectContentType } from "@/modules/attachments/infrastructure/attachment-security";
import {
  normalizeMailboxAddress,
  parseReferenceHeader,
} from "@/modules/inbound/domain/inbound-normalization";

describe("canonical inbound normalization", () => {
  it("extracts exact RFC reference IDs without subject heuristics", () => {
    expect(
      parseReferenceHeader(
        "<root@example.net> <reply-1@example.net> <reply-1@example.net>",
      ),
    ).toEqual(["<root@example.net>", "<reply-1@example.net>"]);
    expect(parseReferenceHeader("Re: a subject only")).toEqual([]);
  });

  it("normalizes display-name mailbox addresses", () => {
    expect(normalizeMailboxAddress("Ada <Owner@Example.com>")).toBe(
      "owner@example.com",
    );
  });
});

describe("attachment type detection", () => {
  it("uses file signatures rather than the provider declaration", () => {
    expect(
      detectContentType(
        new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]),
      ),
    ).toBe("application/pdf");
    expect(
      detectContentType(
        new Uint8Array([
          0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        ]),
      ),
    ).toBe("image/png");
  });
});
