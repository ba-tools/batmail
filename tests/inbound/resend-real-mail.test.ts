import { afterEach, describe, expect, it, vi } from "vitest";
import { Resend } from "resend";
import { recordedAuthentication } from "@/modules/inbound/domain/authentication-results";
import { deliveredMessageIdFrom } from "@/modules/outbound/infrastructure/delivered-message-id";
import {
  RESEND_TRUSTED_AUTHSERV_IDS,
  ResendSending,
} from "@/platform/email-providers/resend/resend-adapter";

// What the first real mail through Resend showed (2 Dec 2026): who
// stamps Authentication-Results on received mail, and that
// Resend replaces our Message-ID and reports its own only after acceptance.

afterEach(() => {
  vi.unstubAllGlobals();
});

// The topmost header of a real email Resend received (addresses replaced).
const RECEIVED_BY_RESEND =
  "receive.forge.rmta.net; spf=pass smtp.mailfrom=0100-a@send.example.com; " +
  "dkim=pass header.d=example.com header.i=@example.com; " +
  "dkim=pass header.d=amazonses.com header.i=@amazonses.com; dmarc=pass header.from=example.com";

describe("authentication results on mail Resend receives", () => {
  it("trusts the header Resend's receiving servers write on top", () => {
    expect(
      recordedAuthentication({
        providerVerdict: null,
        authenticationResults: [RECEIVED_BY_RESEND],
        trustedAuthServIds: RESEND_TRUSTED_AUTHSERV_IDS,
      }),
    ).toEqual({ spf: "pass", dkim: "pass", dmarc: "pass", source: "header" });
  });

  it("still trusts only the topmost header, never one lower down", () => {
    expect(
      recordedAuthentication({
        providerVerdict: null,
        authenticationResults: [
          "mx.example.net; spf=fail",
          RECEIVED_BY_RESEND,
        ],
        trustedAuthServIds: RESEND_TRUSTED_AUTHSERV_IDS,
      }).source,
    ).toBeNull();
  });
});

describe("the Message-ID Resend sends with", () => {
  it("is looked up after acceptance, not taken from the send's answer", () => {
    expect(new ResendSending(new Resend("re_test_key")).reportsDeliveredMessageIdLater).toBe(true);
  });

  it("comes back from a look-up once Resend knows it, and as null before", async () => {
    let messageId: string | null = null;
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(
        JSON.stringify({
          object: "email",
          id: "re-email-1",
          from: "Me <me@example.com>",
          to: ["ada@example.net"],
          cc: null,
          bcc: null,
          reply_to: null,
          subject: "Hello",
          html: null,
          text: "Hi",
          created_at: "2026-12-02T12:33:57.000Z",
          scheduled_at: null,
          last_event: messageId ? "delivered" : "queued",
          message_id: messageId,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    ));
    const sending = new ResendSending(new Resend("re_test_key"));
    expect((await sending.lookUp("re-email-1"))?.deliveredMessageId).toBeNull();
    messageId = "<0100-abc@email.amazonses.com>";
    expect((await sending.lookUp("re-email-1"))?.deliveredMessageId).toBe(
      "<0100-abc@email.amazonses.com>",
    );
  });

  it("is kept only when it is a Message-ID", () => {
    expect(deliveredMessageIdFrom("<0100-abc@email.amazonses.com>")).toBe("<0100-abc@email.amazonses.com>");
    expect(deliveredMessageIdFrom(" 0100-abc@email.amazonses.com ")).toBe("<0100-abc@email.amazonses.com>");
    for (const value of [null, undefined, "", "no-at-sign", "<a@b> <c@d>", "<a b@c>", `<${"a".repeat(1000)}@b>`]) {
      expect(deliveredMessageIdFrom(value)).toBeNull();
    }
  });
});
