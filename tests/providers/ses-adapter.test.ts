import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { ProviderSendError, type FrozenOutboundMessage } from "@/platform/email-providers/capabilities";
import { MailProviderError } from "@/platform/email-providers/mail-provider";
import {
  createSesAdapter,
  createSesClients,
  SesDomainSetup,
  SesSending,
  type SesClients,
} from "@/platform/email-providers/ses/ses-adapter";
import {
  isSesDropBoxKey,
  parseSesCredential,
  sesDropBoxPrefix,
  sesResourceName,
  type SesCredential,
  SES_RECEIVING_REGIONS,
  sesDeliveredMessageId,
} from "@/platform/email-providers/ses/ses-credential";
import { buildRawOutboundEmail } from "@/platform/email-providers/ses/ses-mime";
import { awsError, fakeAws } from "./support/fake-aws";
import { isSnsCertificateUrl, readSesNotice, verifySnsEnvelope, snsStringToSign } from "@/platform/email-providers/ses/ses-notices";

const credential: SesCredential = {
  accessKeyId: "AKIAUNITEXAMPLE00001",
  secretAccessKey: "unit-secret-access-key-not-real",
  region: "eu-west-1",
  accountId: "123456789012",
};
const domain = "example.org";


function message(overrides: Partial<FrozenOutboundMessage> = {}): FrozenOutboundMessage {
  return {
    from: "Me <me@example.org>",
    to: ["ada@example.net"],
    cc: [],
    bcc: ["hidden@example.net"],
    replyTo: [],
    subject: "Héllo",
    text: "Hi there",
    html: "<p>Hi there</p>",
    headers: { "Message-ID": "<abc@example.org>", "X-Not-Passed": "nope" },
    attachments: [{ filename: "a \"b\".txt", contentType: "text/plain", bytes: new TextEncoder().encode("a") }],
    ...overrides,
  };
}

describe("SES credentials and names", () => {
  it("reads only well-formed keys and keeps names hashed", () => {
    expect(() => parseSesCredential("nope")).toThrow(MailProviderError);
    expect(() => parseSesCredential(JSON.stringify({ ...credential, region: "Mars" }))).toThrow(MailProviderError);
    expect(() => parseSesCredential(JSON.stringify({ ...credential, extra: 1 }))).toThrow(MailProviderError);
    expect(parseSesCredential(JSON.stringify(credential))).toEqual(credential);
    expect(sesResourceName(domain)).toMatch(/^batmail-[0-9a-f]{24}$/);
    expect(sesResourceName(domain)).not.toContain("example");
    const key = `${sesDropBoxPrefix(domain)}abcdef0123456789abcdef`;
    expect(isSesDropBoxKey(key, domain)).toBe(true);
    expect(isSesDropBoxKey(key, "other.org")).toBe(false);
    expect(isSesDropBoxKey("domains/../secret")).toBe(false);
  });
});

describe("SES sending", () => {
  it("builds the raw message without Bcc and only the headers it may pass", () => {
    const raw = new TextDecoder().decode(buildRawOutboundEmail(message()));
    const headers = raw.split("\r\n\r\n")[0];
    expect(headers).not.toMatch(/^Bcc:/im);
    expect(raw).not.toContain("hidden@example.net");
    expect(headers).toContain("Message-ID: <abc@example.org>");
    expect(headers).not.toContain("X-Not-Passed");
    expect(headers).toContain("Subject: =?UTF-8?B?");
    expect(raw).toContain('filename="a _b_.txt"');
  });

  it("sends through the domain's configuration set and puts Bcc in the envelope only", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const sending = new SesSending({
      send: async (command: { input: Record<string, unknown> }) => {
        sent.push(command.input);
        return { MessageId: "0102-ses-id" };
      },
    } as never, "us-east-1");
    // SES sends it with its own Message-ID (seen on a real us-east-1 send).
    expect(await sending.send(message())).toEqual({
      providerMessageId: "0102-ses-id",
      deliveredMessageId: "<0102-ses-id@email.amazonses.com>",
    });
    expect(sent[0]).toMatchObject({
      ConfigurationSetName: sesResourceName(domain),
      Destination: { ToAddresses: ["ada@example.net"], BccAddresses: ["hidden@example.net"] },
    });
    expect(sending.idempotencyWindowMs).toBe(0);
    expect(await sending.lookUp()).toBeNull();
  });

  it.each([
    [awsError("MessageRejected", 400), "PERMANENT", true],
    [awsError("MailFromDomainNotVerifiedException", 400), "PERMANENT", true],
    [awsError("AccountSuspendedException", 400), "PERMANENT", true],
    [awsError("TooManyRequestsException", 429), "RATE_LIMITED", true],
    [awsError("LimitExceededException", 400), "RATE_LIMITED", true],
    [awsError("InternalFailure", 500), "AMBIGUOUS", false],
    [awsError("TimeoutError"), "AMBIGUOUS", false],
    [new Error("socket hang up"), "AMBIGUOUS", false],
  ] as const)("classifies %s strictly", async (error, category, notSent) => {
    const sending = new SesSending({ send: async () => Promise.reject(error) } as never, "eu-west-1");
    const failure = await sending.send(message()).catch((caught: unknown) => caught);
    expect(failure).toBeInstanceOf(ProviderSendError);
    expect((failure as ProviderSendError).category).toBe(category);
    expect((failure as ProviderSendError).notSent).toBe(notSent);
  });

  it("refuses too many recipients before sending, and an answer without an id is unclear", async () => {
    let called = false;
    const sending = new SesSending({
      send: async () => {
        called = true;
        return {};
      },
    } as never, "eu-west-1");
    const many = Array.from({ length: 51 }, (_, index) => `r${index}@example.net`);
    expect(await sending.send(message({ to: many, bcc: [] })).catch((error: ProviderSendError) => error.notSent)).toBe(true);
    expect(called).toBe(false);
    expect(await sending.send(message()).catch((error: ProviderSendError) => error.category)).toBe("AMBIGUOUS");
  });

  it("names the Message-ID SES gives the email in each region", () => {
    expect(sesDeliveredMessageId("0102-a", "us-east-1")).toBe("<0102-a@email.amazonses.com>");
    expect(sesDeliveredMessageId("0102-a", "eu-west-1")).toBe("<0102-a@eu-west-1.amazonses.com>");
  });

  it("never lets the SDK retry a send", async () => {
    const clients = createSesClients(credential);
    expect(await clients.sending.config.maxAttempts()).toBe(1);
  });
});

describe("SES domain setup", () => {
  it("sets up receiving and sending in the account, with DKIM and MX", async () => {
    const aws = fakeAws();
    const setup = new SesDomainSetup(aws.clients, credential, async () => [
      { exchange: "inbound-smtp.eu-west-1.amazonaws.com.", priority: 10 },
    ]);
    const snapshot = await setup.createDomain(domain, { receivingEnabled: true, sendingEnabled: true });
    expect(snapshot).toMatchObject({ id: domain, region: "eu-west-1", receivingEnabled: true, sendingEnabled: true });
    expect(snapshot.records.map((record) => `${record.type} ${record.name}`)).toEqual([
      `CNAME tok1._domainkey.${domain}`,
      `CNAME tok2._domainkey.${domain}`,
      `CNAME tok3._domainkey.${domain}`,
      `MX ${domain}`,
    ]);
    expect(snapshot.records.at(-1)).toMatchObject({ value: "inbound-smtp.eu-west-1.amazonaws.com", status: "VERIFIED" });
    const rule = aws.world.rules[0];
    expect(rule).toMatchObject({ Name: sesResourceName(domain), Enabled: true, Recipients: [domain], ScanEnabled: true });
    expect(JSON.stringify(rule.Actions)).toContain(sesDropBoxPrefix(domain));
    expect(aws.world.ruleSet).toBe("batmail");
    expect([...aws.world.queues]).toEqual([sesResourceName(domain)]);
    // The drop box is private and expires leftovers in 14 days.
    const names = aws.calls.map((call) => call.name);
    expect(names).toEqual(expect.arrayContaining(["PutPublicAccessBlock", "PutBucketPolicy", "PutBucketLifecycleConfiguration"]));
    const lifecycle = aws.calls.find((call) => call.name === "PutBucketLifecycleConfiguration")!.input;
    expect(JSON.stringify(lifecycle)).toContain('"Days":14');
    const queue = aws.calls.find((call) => call.name === "CreateQueue")!.input as { Attributes: Record<string, string> };
    expect(queue.Attributes.MessageRetentionPeriod).toBe(String(14 * 24 * 60 * 60));
    expect(queue.Attributes.Policy).toContain("aws:SourceArn");
    expect(snapshot.state).toMatchObject({ canReceive: true, sandbox: false, sendingNote: null });
  });

  it("turns only its own directions off, keeping the queue and drop box", async () => {
    const aws = fakeAws();
    const setup = new SesDomainSetup(aws.clients, credential, async () => []);
    await setup.createDomain(domain, { receivingEnabled: true, sendingEnabled: true });
    const after = await setup.configureDomainCapabilities(domain, { receivingEnabled: false, sendingEnabled: false });
    expect(after).toMatchObject({ receivingEnabled: false, sendingEnabled: false });
    expect(aws.world.rules[0].Enabled).toBe(false);
    expect(aws.world.configurationSets.get(sesResourceName(domain))!.enabled).toBe(false);
    expect(aws.calls.some((call) => /^Delete/.test(call.name))).toBe(false);
  });

  it("never takes over a receipt rule someone else made for the domain", async () => {
    const aws = fakeAws({ foreignRule: true });
    const setup = new SesDomainSetup(aws.clients, credential, async () => []);
    await expect(setup.createDomain(domain, { receivingEnabled: true, sendingEnabled: false })).rejects.toMatchObject({
      code: "SES_RECEIPT_RULE_IN_USE",
    });
    expect(aws.world.rules).toHaveLength(1);
  });

  it("says when the region can't receive, without asking, and still sends; the sandbox shows", async () => {
    const aws = fakeAws({ sandbox: true });
    const sendingOnly = { ...credential, region: "eu-central-2" };
    const setup = new SesDomainSetup(aws.clients, sendingOnly, async () => []);
    await expect(setup.createDomain(domain, { receivingEnabled: true, sendingEnabled: false })).rejects.toMatchObject({
      code: "SES_REGION_CANNOT_RECEIVE",
    });
    expect(aws.calls.some((call) => call.name === "DescribeActiveReceiptRuleSet")).toBe(false);
    const sending = await setup.configureDomainCapabilities(domain, { receivingEnabled: false, sendingEnabled: true });
    expect(sending.state).toMatchObject({
      canReceive: false,
      receivingNote: "SES_REGION_CANNOT_RECEIVE",
      sandbox: true,
      sendingNote: "SES_SANDBOX",
    });
    expect(sending.records.every((record) => record.type === "CNAME")).toBe(true);
  });

  it("reads a receipt-rule refusal in a receiving region as a permission problem", async () => {
    const aws = fakeAws({ receives: false });
    const setup = new SesDomainSetup(aws.clients, credential, async () => []);
    await expect(setup.createDomain(domain, { receivingEnabled: true, sendingEnabled: false })).rejects.toMatchObject({
      code: "SES_RECEIVING_PERMISSION_DENIED",
      reason: "INSUFFICIENT_PERMISSION",
    });
    const sending = await setup.configureDomainCapabilities(domain, { receivingEnabled: false, sendingEnabled: true });
    expect(sending.state).toMatchObject({ canReceive: false, receivingNote: "SES_RECEIVING_PERMISSION_DENIED" });
  });

  it("knows AWS's 22 receiving regions", () => {
    expect(SES_RECEIVING_REGIONS.size).toBe(22);
    for (const region of ["us-east-1", "eu-west-1", "ap-south-1", "il-central-1"]) {
      expect(SES_RECEIVING_REGIONS.has(region), region).toBe(true);
    }
    for (const region of ["eu-central-2", "ap-south-2", "me-central-1", "ca-west-1", "us-gov-west-1"]) {
      expect(SES_RECEIVING_REGIONS.has(region), region).toBe(false);
    }
  });

  it("sets up its notices without a public address", async () => {
    const aws = fakeAws();
    const setup = new SesDomainSetup(aws.clients, credential, async () => []);
    const notices = await setup.configureWebhook({ providerDomainId: domain });
    expect(notices).toMatchObject({ id: sesResourceName(domain), endpoint: "", status: "ENABLED" });
    expect(notices.signingSecret).toBeUndefined();
    expect((await setup.getWebhook(sesResourceName(domain))).status).toBe("ENABLED");
  });
});

describe("SES key check", () => {
  it("reads the account id, keeps it, and says what the key allows", async () => {
    const aws = fakeAws();
    const typed = JSON.stringify({ ...credential, accountId: undefined });
    const adapter = createSesAdapter(typed, { clients: () => aws.clients });
    expect(adapter.domainSetup).toBeUndefined();
    expect(await adapter.checkCredential()).toEqual(["receiving", "sending", "domain_setup"]);
    expect(JSON.parse(await adapter.storedSecret!())).toMatchObject({ accountId: credential.accountId });
    expect(adapter.domainSetup).toBeDefined();
    expect(adapter.sameAccount!(JSON.stringify(credential))).toBe(true);
    expect(adapter.sameAccount!(JSON.stringify({ ...credential, accountId: "999999999999" }))).toBe(false);
    expect(adapter.sameAccount!(JSON.stringify({ ...credential, region: "us-east-1" }))).toBe(false);
  });

  it("checks without receiving where the region can't receive or the key can't use it, and refuses a bad key", async () => {
    const elsewhere = fakeAws();
    const sendingRegion = createSesAdapter(JSON.stringify({ ...credential, region: "ap-south-2" }), {
      clients: () => elsewhere.clients,
    });
    expect(await sendingRegion.checkCredential()).toEqual(["sending", "domain_setup"]);
    expect(elsewhere.calls.some((call) => call.name === "DescribeActiveReceiptRuleSet")).toBe(false);
    const adapter = createSesAdapter(JSON.stringify(credential), { clients: () => fakeAws({ receives: false }).clients });
    expect(await adapter.checkCredential()).toEqual(["sending", "domain_setup"]);
    const failing = { send: async () => Promise.reject(awsError("InvalidClientTokenId", 403)) };
    const clients = Object.fromEntries(
      ["sesv2", "sending", "ses", "sns", "sqs", "s3", "sts"].map((key) => [key, failing]),
    ) as unknown as SesClients;
    await expect(createSesAdapter(JSON.stringify(credential), { clients: () => clients }).checkCredential()).rejects.toMatchObject({
      reason: "INVALID_CREDENTIAL",
    });
  });
});

describe("SES notices", () => {
  const signer = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = signer.publicKey.export({ type: "spki", format: "pem" }).toString();
  const topic = `arn:aws:sns:eu-west-1:${credential.accountId}:${sesResourceName(domain)}`;
  const certUrl = "https://sns.eu-west-1.amazonaws.com/SimpleNotificationService-abc123.pem";

  function signed(payload: unknown, version: "1" | "2") {
    const fields = {
      Type: "Notification" as const,
      MessageId: crypto.randomUUID(),
      TopicArn: topic,
      Message: JSON.stringify(payload),
      Timestamp: new Date().toISOString(),
    };
    return JSON.stringify({
      ...fields,
      SignatureVersion: version,
      Signature: crypto
        .sign(version === "1" ? "RSA-SHA1" : "RSA-SHA256", Buffer.from(snsStringToSign(fields)), signer.privateKey)
        .toString("base64"),
      SigningCertURL: certUrl,
    });
  }

  it("trusts only SNS's own certificate addresses", () => {
    expect(isSnsCertificateUrl(certUrl)).toBe(true);
    expect(isSnsCertificateUrl("http://sns.eu-west-1.amazonaws.com/SimpleNotificationService-a.pem")).toBe(false);
    expect(isSnsCertificateUrl("https://sns.eu-west-1.amazonaws.com.evil.example/SimpleNotificationService-a.pem")).toBe(false);
    expect(isSnsCertificateUrl("https://sns.eu-west-1.amazonaws.com:8443/SimpleNotificationService-a.pem")).toBe(false);
    expect(isSnsCertificateUrl("https://sns.eu-west-1.amazonaws.com/other.pem")).toBe(false);
  });

  it.each(["1", "2"] as const)("verifies signature version %s and reads delivery events", async (version) => {
    const body = signed({ eventType: "Complaint", mail: { messageId: "m-1", timestamp: "2026-11-15T10:00:00Z" }, complaint: { timestamp: "2026-11-15T11:00:00Z" } }, version);
    const envelope = await verifySnsEnvelope(body, topic, async () => pem);
    const notice = readSesNotice(envelope, { bucket: "b", domainName: domain });
    expect(notice).toMatchObject({
      kind: "delivery",
      event: { providerMessageId: "m-1", status: "COMPLAINED", occurredAt: new Date("2026-11-15T11:00:00Z") },
    });
    await expect(verifySnsEnvelope(body, `${topic}-x`, async () => pem)).rejects.toMatchObject({ code: "WRONG_TOPIC" });
    const tampered = body.replace("Complaint", "Delivery");
    await expect(verifySnsEnvelope(tampered, topic, async () => pem)).rejects.toMatchObject({ code: "INVALID_SIGNATURE" });
  });

  it("reads received mail only from its own drop box, and ignores the rest", async () => {
    const key = `${sesDropBoxPrefix(domain)}abcdef0123456789abcdef`;
    const received = (bucket: string, objectKey: string) =>
      signed(
        {
          notificationType: "Received",
          mail: { timestamp: "2026-11-15T10:00:00Z", messageId: "x" },
          receipt: { recipients: [`a@${domain}`], action: { type: "S3", bucketName: bucket, objectKey } },
        },
        "2",
      );
    const ok = readSesNotice(await verifySnsEnvelope(received("drop", key), topic, async () => pem), { bucket: "drop", domainName: domain });
    expect(ok).toMatchObject({ kind: "inbound", notice: { providerMessageId: key, recipients: [`a@${domain}`] } });
    for (const [bucket, objectKey] of [["other", key], ["drop", `${sesDropBoxPrefix("other.org")}abcdef0123456789abcdef`]]) {
      const envelope = await verifySnsEnvelope(received(bucket, objectKey), topic, async () => pem);
      expect(() => readSesNotice(envelope, { bucket: "drop", domainName: domain })).toThrow();
    }
    const unknown = await verifySnsEnvelope(signed({ eventType: "Open", mail: { messageId: "m", timestamp: "t" } }, "1"), topic, async () => pem);
    expect(readSesNotice(unknown, { bucket: "drop", domainName: domain })).toEqual({ kind: "ignored" });
  });
});
