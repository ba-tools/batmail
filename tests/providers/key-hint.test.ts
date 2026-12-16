import { describe, expect, it } from "vitest";
import { keyHint } from "@/platform/email-providers/key-hint";

describe("what is shown of a saved key", () => {
  it("shows a Resend key's first and last characters", () => {
    expect(keyHint("resend", " re_AbC1example_key_for_tests_x9Zk ")).toBe("re_AbC1…x9Zk");
  });

  it("shows nothing of a secret too short to spare any", () => {
    expect(keyHint("resend", "re_short_key")).toBe("…");
  });

  it("shows only the end of a Cloudflare token, not the account's id", () => {
    const secret = JSON.stringify({ accountId: "a".repeat(32), apiToken: `${"t".repeat(36)}w4Qp` });
    expect(keyHint("cloudflare", secret)).toBe("…w4Qp");
  });

  it("shows the ends of an SES access key ID, and nothing of its secret", () => {
    const secret = JSON.stringify({
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      region: "us-east-1",
    });
    expect(keyHint("ses", secret)).toBe("AKIA…MPLE");
  });
});
