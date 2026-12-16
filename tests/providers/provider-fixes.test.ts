import { afterEach, describe, expect, it, vi } from "vitest";
import { Resend } from "resend";
import { ResendReceiving, ResendSending } from "@/platform/email-providers/resend/resend-adapter";
import { ProviderSendError } from "@/platform/email-providers/capabilities";
import { MailProviderError } from "@/platform/email-providers/mail-provider";
import { displayHtml, parseRawEmail } from "@/modules/inbound/domain/raw-email";
import { buildRawEmail } from "./support/mime";

// Provider fixes that need no database: the real Resend SDK when the
// network fails and broken inline-image links.

afterEach(() => {
  vi.unstubAllGlobals();
});

function offline() {
  vi.stubGlobal("fetch", vi.fn(async () => {
    throw new TypeError("fetch failed");
  }));
  return new Resend("re_test_key_offline");
}

describe("the Resend adapter when the network fails", () => {
  it("treats a receiving look-up or listing with no answer as temporary", async () => {
    const receiving = new ResendReceiving(offline());
    for (const call of [
      () => receiving.fetchRaw({ providerMessageId: "email-1", recipients: [] }),
      () => receiving.listRecent(),
    ]) {
      const error = await call().catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(MailProviderError);
      expect((error as MailProviderError).retryable).toBe(true);
    }
  });

  it("treats a send with no answer as ambiguous, never as a plain retry", async () => {
    const sending = new ResendSending(offline());
    const error = await sending
      .send(
        {
          from: "me@example.com",
          to: ["ada@example.net"],
          cc: [],
          bcc: [],
          replyTo: [],
          subject: "Hello",
          text: "Hi",
          html: null,
          headers: {},
          attachments: [],
        },
        "batmail-attempt-1",
      )
      .catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(ProviderSendError);
    expect((error as ProviderSendError).category).toBe("AMBIGUOUS");
  });

  it("still treats a refused key as permanent", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ name: "invalid_api_key", message: "no", statusCode: 401 }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    ));
    const receiving = new ResendReceiving(new Resend("re_test_key_bad"));
    const error = await receiving.listRecent().catch((failure: unknown) => failure);
    expect((error as MailProviderError).retryable).toBe(false);
    expect((error as MailProviderError).reason).toBe("INVALID_CREDENTIAL");
  });
});

describe("inline images in the display HTML", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  function withHtml(html: string, contentId: string) {
    return buildRawEmail({
      from: "ada@example.net",
      to: ["me@example.com"],
      subject: "Inline",
      messageId: "<inline@example.net>",
      text: "See the image",
      html,
      attachments: [{ filename: "logo.png", contentType: "image/png", bytes: png, contentId, inline: true }],
    });
  }

  it("keeps a malformed cid link as it is instead of failing the email", async () => {
    const email = await parseRawEmail(withHtml('<p><img src="cid:image%oops"></p>', "image%oops"));
    expect(() => displayHtml(email)).not.toThrow();
    expect(displayHtml(email)).toContain("data:image/png;base64,");
  });

  it("still resolves a percent-encoded cid link", async () => {
    const email = await parseRawEmail(withHtml('<p><img src="cid:logo%40example"></p>', "logo@example"));
    expect(displayHtml(email)).toContain("data:image/png;base64,");
  });
});
