import { describe, expect, it } from "vitest";
import {
  bareAddress,
  readOutcomes,
  safeDetail,
  suppressionsFor,
  type RecipientOutcome,
} from "@/platform/email-providers/recipient-outcomes";
import { resendWebhookCodec } from "@/platform/email-providers/resend/resend-adapter";
import { readSesNotice, type SnsEnvelope } from "@/platform/email-providers/ses/ses-notices";
import { CloudflareSending } from "@/platform/email-providers/cloudflare/cloudflare-adapter";
import { CloudflareApi } from "@/platform/email-providers/cloudflare/cloudflare-api";

const hard = (address: string, exact = true): RecipientOutcome => ({ address, kind: "HARD_BOUNCE", exact });

describe("which outcomes suppress an address", () => {
  it("suppresses hard bounces and complaints only", () => {
    expect(
      suppressionsFor(
        [
          hard("gone@example.net"),
          { address: "full@example.net", kind: "SOFT_BOUNCE", exact: true },
          { address: "odd@example.net", kind: "UNDETERMINED_BOUNCE", exact: true },
          { address: "angry@example.net", kind: "COMPLAINT", exact: true, detail: "abuse" },
        ],
        ["gone@example.net", "full@example.net", "odd@example.net", "angry@example.net"],
      ),
    ).toEqual([
      { address: "gone@example.net", reason: "BOUNCE" },
      { address: "angry@example.net", reason: "COMPLAINT", detail: "abuse" },
    ]);
  });

  it("never suppresses an address the email wasn't sent to", () => {
    expect(suppressionsFor([hard("someone-else@example.net")], ["ada@example.net"])).toEqual([]);
    // Reply-To isn't a recipient: the caller passes To, Cc and Bcc only.
    expect(suppressionsFor([hard("Ada@Example.net")], ["Ada Lovelace <ada@example.net>"])).toEqual([
      { address: "ada@example.net", reason: "BOUNCE" },
    ]);
  });

  it("acts on an outcome that doesn't say which recipient only when there was one", () => {
    expect(suppressionsFor([hard("ada@example.net", false)], ["ada@example.net"])).toHaveLength(1);
    expect(
      suppressionsFor([hard("ada@example.net", false), hard("bob@example.net", false)], ["ada@example.net", "bob@example.net"]),
    ).toEqual([]);
  });

  it("lets a complaint win over a bounce, and lists each address once", () => {
    expect(
      suppressionsFor(
        [hard("ada@example.net"), { address: "ada@example.net", kind: "COMPLAINT", exact: true }, hard("ada@example.net")],
        ["ada@example.net"],
      ),
    ).toEqual([{ address: "ada@example.net", reason: "COMPLAINT" }]);
  });

  it("keeps only plain codes from the provider, and drops malformed stored outcomes", () => {
    expect(safeDetail("General")).toBe("General");
    expect(safeDetail("550 5.1.1 <ada@example.net> user unknown")).toBeUndefined();
    expect(bareAddress("not an address")).toBeNull();
    expect(readOutcomes([hard("ada@example.net"), { address: "x", kind: "LOST" }, "junk"])).toEqual([hard("ada@example.net")]);
    expect(readOutcomes({})).toEqual([]);
  });
});

describe("what each provider says about recipients", () => {
  it("Resend: the email's recipients, not which one", () => {
    const event = (type: string, data: Record<string, unknown>) =>
      resendWebhookCodec.parseDeliveryEvent({
        eventId: "evt-1",
        eventType: type,
        payloadHash: "0".repeat(64),
        payload: { type, created_at: "2026-12-07T10:00:00Z", data: { email_id: "re-1", ...data } },
      });
    expect(event("email.bounced", { to: ["Ada <ada@example.net>"], bounce: { type: "Permanent", subType: "General" } })).toMatchObject({
      status: "BOUNCED",
      recipients: [{ address: "ada@example.net", kind: "HARD_BOUNCE", exact: false, detail: "General" }],
    });
    expect(event("email.bounced", { to: ["ada@example.net"], bounce: { type: "Transient" } })?.recipients).toEqual([
      { address: "ada@example.net", kind: "SOFT_BOUNCE", exact: false },
    ]);
    expect(event("email.complained", { to: ["ada@example.net"] })?.recipients?.[0]).toMatchObject({ kind: "COMPLAINT" });
    expect(event("email.suppressed", { to: ["ada@example.net"] })?.recipients?.[0]).toMatchObject({
      kind: "HARD_BOUNCE",
      detail: "Suppressed",
    });
    expect(event("email.delivered", { to: ["ada@example.net"] })?.recipients).toBeUndefined();
  });

  it("Amazon SES: each recipient by name, and a 'not spam' report isn't a complaint", () => {
    const notice = (message: Record<string, unknown>) =>
      readSesNotice(
        {
          Type: "Notification",
          MessageId: "sns-1",
          TopicArn: "arn:aws:sns:eu-west-1:1:t",
          Message: JSON.stringify({ mail: { messageId: "ses-1", timestamp: "2026-12-07T10:00:00Z" }, ...message }),
          Timestamp: "2026-12-07T10:00:01Z",
          SignatureVersion: "1",
          Signature: "x",
          SigningCertURL: "https://sns.eu-west-1.amazonaws.com/SimpleNotificationService-a.pem",
        } as SnsEnvelope,
        { bucket: "b", domainName: "bat.example" },
      );
    const bounce = notice({
      eventType: "Bounce",
      bounce: {
        bounceType: "Permanent",
        bounceSubType: "NoEmail",
        bouncedRecipients: [{ emailAddress: "gone@example.net" }, { emailAddress: "also-gone@example.net" }],
        timestamp: "2026-12-07T10:01:00Z",
      },
    });
    expect(bounce.kind === "delivery" && bounce.event.recipients).toEqual([
      { address: "gone@example.net", kind: "HARD_BOUNCE", exact: true, detail: "NoEmail" },
      { address: "also-gone@example.net", kind: "HARD_BOUNCE", exact: true, detail: "NoEmail" },
    ]);
    const complaint = notice({
      eventType: "Complaint",
      complaint: { complaintFeedbackType: "abuse", complainedRecipients: [{ emailAddress: "angry@example.net" }] },
    });
    expect(complaint.kind === "delivery" && complaint.event.recipients).toEqual([
      { address: "angry@example.net", kind: "COMPLAINT", exact: true, detail: "abuse" },
    ]);
    const notSpam = notice({
      eventType: "Complaint",
      complaint: { complaintFeedbackType: "not-spam", complainedRecipients: [{ emailAddress: "fine@example.net" }] },
    });
    expect(notSpam.kind === "delivery" && notSpam.event.recipients).toBeUndefined();
  });

  it("Cloudflare: the send's answer names bounced and blocked recipients", async () => {
    const accountId = "a".repeat(32);
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          success: true,
          errors: [],
          result: {
            message_id: "cf-1",
            delivered: ["ok@example.net"],
            permanent_bounces: ["Gone <gone@example.net>"],
            suppressed_recipients: ["blocked@example.net", "stranger@example.net"],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;
    const sending = new CloudflareSending(
      new CloudflareApi({ accountId, apiToken: "cf-token-value-0123456789", tokenId: "c".repeat(32) }, fetchImpl),
    );
    const result = await sending.send({
      from: "me@bat.example",
      to: ["ok@example.net", "gone@example.net"],
      cc: ["blocked@example.net"],
      bcc: [],
      replyTo: [],
      subject: "Hello",
      text: "Hi",
      html: null,
      headers: {},
      attachments: [],
    });
    // Only addresses this send went to; a stranger in the answer is ignored.
    expect(result.recipientOutcomes).toEqual([
      { address: "gone@example.net", kind: "HARD_BOUNCE", exact: true, detail: "PermanentBounce" },
      { address: "blocked@example.net", kind: "HARD_BOUNCE", exact: true, detail: "Suppressed" },
    ]);
  });
});
