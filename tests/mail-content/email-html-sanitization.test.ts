import { describe, expect, it } from "vitest";
import { sanitizeEmailHtml } from "@/modules/mail-content/domain/sanitize-email-html";

describe("email HTML privacy boundary", () => {
  it("removes active content, blocks remote images, and isolates user-opened links", () => {
    const sanitized = sanitizeEmailHtml(
      '<script>alert(1)</script><img src="https://tracker.example/pixel"><a href="https://phish.example">link</a><img src="data:image/png;base64,AA==">',
    );
    expect(sanitized).not.toContain("<script");
    expect(sanitized).not.toContain("tracker.example");
    expect(sanitized).toContain('href="https://phish.example"');
    expect(sanitized).toContain('target="_blank"');
    expect(sanitized).toContain('rel="noopener noreferrer nofollow"');
    expect(sanitized).toContain("data:image/png");
    expect(sanitized).toContain("default-src 'none'");
    expect(sanitized).toContain('content="no-referrer"');
  });

  it("allows remote images only after an explicit one-time request", () => {
    const sanitized = sanitizeEmailHtml(
      '<script>alert(1)</script><img src="https://images.example/message.png"><a href="https://phish.example">link</a>',
      { allowRemoteContent: true },
    );
    expect(sanitized).toContain(
      'src="https://images.example/message.png"',
    );
    expect(sanitized).not.toContain("<script");
    expect(sanitized).toContain('href="https://phish.example"');
    expect(sanitized).toContain('content="no-referrer"');
    expect(sanitized).toContain("img-src data: cid: https: http:");
  });

  it("removes unsafe link protocols while preserving safe email actions", () => {
    const sanitized = sanitizeEmailHtml(
      '<a href="javascript:alert(1)">unsafe</a><a href="mailto:hello@example.com">reply</a>',
    );
    expect(sanitized).not.toContain("javascript:");
    expect(sanitized).toContain('href="mailto:hello@example.com"');
  });
});
