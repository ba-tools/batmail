import { describe, expect, it } from "vitest";
import { frameHeight, measurableCopy } from "@/components/mail/frame-height";
import { sanitizeEmailHtml } from "@/modules/mail-content/domain/sanitize-email-html";

describe("sizing the mail frame", () => {
  it("measures a copy that can load nothing, even when remote content is allowed", () => {
    const page = sanitizeEmailHtml('<p>Hi</p><img src="https://tracker.example/pixel.gif">', {
      allowRemoteContent: true,
    });
    const copy = measurableCopy(page);
    expect(copy).not.toBeNull();
    expect(copy).toContain("default-src 'none'; img-src data:;");
    expect(copy).not.toMatch(/img-src[^;"]*https?:/);
    expect(copy).toContain("<p>Hi</p>");
  });

  it("measures nothing when the page isn't the sanitized one", () => {
    expect(measurableCopy("<p>Hi</p>")).toBeNull();
  });

  it("keeps the height between a floor and the space it may take", () => {
    expect(frameHeight(40.2, true)).toBe("max(6rem, min(43px, max(24rem, calc(100dvh - 22rem))))");
    expect(frameHeight(900, false)).toBe("max(6rem, min(902px, 24rem))");
  });
});
