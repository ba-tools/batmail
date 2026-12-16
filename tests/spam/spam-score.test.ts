import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { assessAttachmentRisk } from "@/modules/attachments/domain/attachment-risk";
import { recordedAuthentication } from "@/modules/inbound/domain/authentication-results";
import { parseRawEmail } from "@/modules/inbound/domain/raw-email";
import {
  assessMessage,
  baseDomain,
  reputationKeys,
  scoreForMailbox,
  SPAM_THRESHOLD,
  type SpamMailboxSignals,
} from "@/modules/spam/domain/spam-score";

const FIXTURES = path.join(__dirname, "fixtures");
const TRUSTED = ["mx.batmail.example"];
const NOTHING: SpamMailboxSignals = { contact: null, address: null, domain: null };

/** What each address knows about the sender, where it matters to the case. */
const MAILBOX: Record<string, SpamMailboxSignals> = {
  // Someone this address writes to.
  "ham-colleague-reply": { ...NOTHING, contact: { sentCount: 3, receivedCount: 5 } },
  // The owner marked this sender Not spam once.
  "ham-marked-not-spam": { ...NOTHING, address: { spamCount: 0, hamCount: 1 } },
  // The owner marked this sender Spam once.
  "spam-marked-sender": { ...NOTHING, address: { spamCount: 1, hamCount: 0 } },
  // The From is forged as a colleague the address writes to: no credit.
  "spam-spoofed-ceo": { ...NOTHING, contact: { sentCount: 12, receivedCount: 40 } },
};

async function score(file: string, mailbox?: SpamMailboxSignals) {
  const email = await parseRawEmail(new Uint8Array(readFileSync(path.join(FIXTURES, file))));
  const authentication = recordedAuthentication({
    providerVerdict: null,
    authenticationResults: email.authenticationResults,
    trustedAuthServIds: TRUSTED,
  });
  const message = assessMessage({
    from: email.from,
    replyTo: email.replyTo,
    subject: email.subject,
    text: email.text,
    html: email.html,
    headers: email.headers,
    rfcMessageId: email.rfcMessageId,
    date: email.date,
    authentication,
    attachmentRisks: email.attachments.map((attachment) =>
      assessAttachmentRisk({ filename: attachment.filename, bytes: attachment.bytes }),
    ),
  });
  const name = file.replace(/\.eml$/, "");
  return scoreForMailbox(message, mailbox ?? MAILBOX[name] ?? NOTHING);
}

const files = readdirSync(FIXTURES).filter((file) => file.endsWith(".eml")).sort();

describe("spam scoring on real-world-shaped mail", () => {
  it("has a fixture set of both kinds", () => {
    expect(files.filter((file) => file.startsWith("ham-")).length).toBeGreaterThanOrEqual(8);
    expect(files.filter((file) => file.startsWith("spam-")).length).toBeGreaterThanOrEqual(9);
  });

  it.each(files)("%s lands where it should", async (file) => {
    const result = await score(file);
    const expected = file.startsWith("spam-");
    // The reasons are part of the failure message, so a miss says why.
    expect({ isSpam: result.isSpam, score: result.score, reasons: result.reasons }).toMatchObject({
      isSpam: expected,
    });
  });

  it("explains a phishing mail with the signals a person would recognise", async () => {
    const result = await score("spam-paypal-phish.eml");
    expect(result.reasons).toEqual(
      expect.arrayContaining(["BRAND_IMPERSONATION", "DECEPTIVE_LINK", "CREDENTIAL_LURE", "URGENCY"]),
    );
    expect(result.score).toBeGreaterThanOrEqual(SPAM_THRESHOLD + 3);
  });

  it("weighs trusted authentication only", async () => {
    // The same forged mail with the results header from an untrusted server.
    const email = await parseRawEmail(new Uint8Array(readFileSync(path.join(FIXTURES, "spam-spoofed-ceo.eml"))));
    const authentication = recordedAuthentication({
      providerVerdict: null,
      authenticationResults: email.authenticationResults,
      trustedAuthServIds: ["someone-else.example"],
    });
    expect(authentication.source).toBeNull();
    const result = assessMessage({
      from: email.from,
      replyTo: email.replyTo,
      subject: email.subject,
      text: email.text,
      html: email.html,
      headers: email.headers,
      rfcMessageId: email.rfcMessageId,
      date: email.date,
      authentication,
      attachmentRisks: [],
    });
    expect(result.reasons).not.toContain("DMARC_FAIL");
    expect(result.forged).toBe(false);
  });

  it("doesn't let a forged From borrow a contact's trust", async () => {
    const result = await score("spam-spoofed-ceo.eml");
    expect(result.reasons).toContain("DMARC_FAIL");
    expect(result.reasons).not.toContain("KNOWN_CONTACT");
  });

  it("learns from the owner's marks, both ways", async () => {
    expect((await score("ham-marked-not-spam.eml", NOTHING)).isSpam).toBe(true);
    expect((await score("ham-marked-not-spam.eml")).reasons).toContain("SENDER_MARKED_NOT_SPAM");
    expect((await score("spam-marked-sender.eml", NOTHING)).isSpam).toBe(false);
    expect((await score("spam-marked-sender.eml")).reasons).toContain("SENDER_MARKED_SPAM");
  });

  it("needs two marks before it judges a whole domain", async () => {
    const once = await score("spam-marked-sender.eml", { ...NOTHING, domain: { spamCount: 1, hamCount: 0 } });
    expect(once.reasons).not.toContain("DOMAIN_MARKED_SPAM");
    const twice = await score("spam-marked-sender.eml", { ...NOTHING, domain: { spamCount: 2, hamCount: 0 } });
    expect(twice.reasons).toContain("DOMAIN_MARKED_SPAM");
    // The address's own marks win over its domain's.
    const both = await score("spam-marked-sender.eml", {
      ...NOTHING,
      address: { spamCount: 0, hamCount: 1 },
      domain: { spamCount: 3, hamCount: 0 },
    });
    expect(both.reasons).toEqual(expect.arrayContaining(["SENDER_MARKED_NOT_SPAM"]));
    expect(both.reasons).not.toContain("DOMAIN_MARKED_SPAM");
  });

  it("believes a provider only when it says spam", async () => {
    expect((await score("spam-ses-verdict.eml")).reasons).toContain("PROVIDER_SPAM");
    const passing = assessMessage({
      from: "x@example.com",
      replyTo: [],
      subject: "Hi",
      text: "Hello",
      html: null,
      headers: { "x-ses-spam-verdict": "PASS", "x-spam-status": "No, score=0.1" },
      rfcMessageId: "<a@b>",
      date: new Date(),
      authentication: { spf: null, dkim: null, dmarc: null, source: null },
      attachmentRisks: [],
    });
    expect(passing.reasons).toEqual([]);
    // Only the topmost (receiving side's) verdict counts.
    const buried = assessMessage({
      from: "x@example.com",
      replyTo: [],
      subject: "Hi",
      text: "Hello",
      html: null,
      headers: { "x-ses-spam-verdict": "PASS\nFAIL" },
      rfcMessageId: "<a@b>",
      date: new Date(),
      authentication: { spf: null, dkim: null, dmarc: null, source: null },
      attachmentRisks: [],
    });
    expect(buried.reasons).not.toContain("PROVIDER_SPAM");
  });

  it("compares sites by their owner", () => {
    expect(baseDomain("click.mail.example.com")).toBe("example.com");
    expect(baseDomain("shop.example.co.uk")).toBe("example.co.uk");
    expect(reputationKeys("Sam <Sam@Example.COM>")).toEqual({ address: "sam@example.com", domain: "example.com" });
    expect(reputationKeys("not an address")).toBeNull();
  });

  it("scores every fixture in well under a second", async () => {
    const started = performance.now();
    for (const file of files) await score(file);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
