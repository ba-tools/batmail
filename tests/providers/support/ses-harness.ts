import crypto from "node:crypto";
import { DeleteObjectCommand, GetObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  type SQSClient,
} from "@aws-sdk/client-sqs";
import { SesNoticeQueue, SesReceiving, sesQueueUrl, sesTopicArn } from "@/platform/email-providers/ses/ses-adapter";
import {
  sesDropBoxBucket,
  sesDropBoxPrefix,
  type SesCredential,
} from "@/platform/email-providers/ses/ses-credential";
import { snsStringToSign } from "@/platform/email-providers/ses/ses-notices";

const CERT_URL = "https://sns.eu-west-1.amazonaws.com/SimpleNotificationService-0000000000000000000000.pem";

/**
 * Amazon SES as the contract suite sees it: the real drop-box adapter and
 * notice queue, with AWS's side in memory. SES's receipt rule stores each
 * email in an S3 object and SNS publishes a signed notice into the domain's
 * SQS queue; SQS hides a read notice until its lease ends or it is deleted.
 */
export function createSesHarness(domainName: string) {
  const credential: SesCredential = {
    accessKeyId: "AKIACONTRACTEXAMPLE1",
    secretAccessKey: "contract-secret-access-key-not-real",
    region: "eu-west-1",
    accountId: "123456789012",
  };
  const signing = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const publicPem = signing.publicKey.export({ type: "spki", format: "pem" }).toString();
  const objects = new Map<string, Uint8Array>();
  type Queued = { body: string; visibleAt: number; handle: string | null };
  const queue: Queued[] = [];
  let nextFetchFails: "timeout" | "error" | null = null;
  let deletesFail = false;
  let fetchDenied = false;
  let clock = 0;
  const bucket = sesDropBoxBucket(credential);
  const queueUrl = sesQueueUrl(credential, domainName);
  const topicArn = sesTopicArn(credential, domainName);

  const s3 = {
    async send(command: unknown) {
      if (command instanceof GetObjectCommand) {
        if (command.input.Bucket !== bucket) throw Object.assign(new Error("NoSuchBucket"), { name: "NoSuchBucket", $metadata: { httpStatusCode: 404 } });
        if (fetchDenied) throw Object.assign(new Error("AccessDenied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } });
        const failure = nextFetchFails;
        nextFetchFails = null;
        if (failure === "timeout") throw Object.assign(new Error("socket timeout"), { name: "TimeoutError" });
        if (failure === "error") throw Object.assign(new Error("unavailable"), { $metadata: { httpStatusCode: 503 } });
        const bytes = objects.get(command.input.Key ?? "");
        if (!bytes) throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey", $metadata: { httpStatusCode: 404 } });
        return { ContentLength: bytes.byteLength, Body: { transformToByteArray: async () => bytes } };
      }
      if (command instanceof DeleteObjectCommand) {
        if (deletesFail) throw Object.assign(new Error("unavailable"), { $metadata: { httpStatusCode: 503 } });
        objects.delete(command.input.Key ?? "");
        return {};
      }
      throw new Error("Unexpected S3 command");
    },
  } as unknown as S3Client;

  const sqs = {
    async send(command: unknown) {
      const input = (command as { input: { QueueUrl?: string } }).input;
      if (input.QueueUrl !== queueUrl) {
        throw Object.assign(new Error("missing"), { name: "QueueDoesNotExist", $metadata: { httpStatusCode: 400 } });
      }
      if (command instanceof ReceiveMessageCommand) {
        const max = command.input.MaxNumberOfMessages ?? 1;
        const lease = (command.input.VisibilityTimeout ?? 30) * 1000;
        const ready = queue.filter((item) => item.visibleAt <= clock).slice(0, max);
        return {
          Messages: ready.map((item) => {
            item.visibleAt = clock + lease;
            item.handle = crypto.randomUUID();
            return { Body: item.body, ReceiptHandle: item.handle };
          }),
        };
      }
      if (command instanceof DeleteMessageCommand) {
        const index = queue.findIndex((item) => item.handle === command.input.ReceiptHandle);
        if (index >= 0) queue.splice(index, 1);
        return {};
      }
      if (command instanceof ChangeMessageVisibilityCommand) {
        const item = queue.find((entry) => entry.handle === command.input.ReceiptHandle);
        if (item) item.visibleAt = clock + (command.input.VisibilityTimeout ?? 0) * 1000;
        return {};
      }
      throw new Error("Unexpected SQS command");
    },
  } as unknown as SQSClient;

  function envelope(
    message: unknown,
    options: { topic?: string; key?: crypto.KeyObject; version?: "1" | "2"; certUrl?: string; tamper?: boolean } = {},
  ) {
    const fields = {
      Type: "Notification" as const,
      MessageId: crypto.randomUUID(),
      TopicArn: options.topic ?? topicArn,
      Subject: "Amazon SES Email Receipt Notification",
      Message: JSON.stringify(message),
      Timestamp: new Date().toISOString(),
    };
    const version = options.version ?? "1";
    const signature = crypto
      .sign(version === "1" ? "RSA-SHA1" : "RSA-SHA256", Buffer.from(snsStringToSign(fields)), options.key ?? signing.privateKey)
      .toString("base64");
    return JSON.stringify({
      ...fields,
      ...(options.tamper ? { Message: fields.Message.replace("Received", "Received ") } : {}),
      SignatureVersion: version,
      Signature: signature,
      SigningCertURL: options.certUrl ?? CERT_URL,
      UnsubscribeURL: "https://sns.eu-west-1.amazonaws.com/?Action=Unsubscribe",
    });
  }

  function enqueue(body: string) {
    queue.push({ body, visibleAt: clock, handle: null });
  }

  function received(objectKey: string, recipients: string[]) {
    return {
      notificationType: "Received",
      mail: { timestamp: new Date().toISOString(), messageId: objectKey.split("/").pop() },
      receipt: {
        recipients,
        spamVerdict: { status: "PASS" },
        virusVerdict: { status: "PASS" },
        action: { type: "S3", topicArn, bucketName: bucket, objectKeyPrefix: sesDropBoxPrefix(domainName), objectKey },
      },
    };
  }

  return {
    credential,
    topicArn,
    receiving: new SesReceiving(s3, bucket),
    queue: new SesNoticeQueue(sqs, credential, async (url) => {
      if (url !== CERT_URL) throw new Error("unexpected certificate url");
      return publicPem;
    }),
    /** SES stores the email and SNS announces it once; returns its key. */
    deliver(raw: Uint8Array, recipients: string[], options: { announce?: boolean } = {}) {
      const sesId = crypto.randomBytes(20).toString("hex");
      const key = `${sesDropBoxPrefix(domainName)}${sesId}`;
      objects.set(key, raw);
      if (options.announce !== false) enqueue(envelope(received(key, recipients)));
      return key;
    },
    /** SNS delivers a notice again (at least once). */
    announceAgain(key: string, recipients: string[]) {
      enqueue(envelope(received(key, recipients)));
    },
    /** A delivery event of a sent message. */
    event(type: string, messageId: string, at: Date, extra: Record<string, unknown> = {}) {
      const body = envelope({
        eventType: type,
        mail: { messageId, timestamp: at.toISOString() },
        ...(type === "Delivery" ? { delivery: { timestamp: at.toISOString() } } : {}),
        ...(type === "Bounce" ? { bounce: { timestamp: at.toISOString(), bounceType: "Permanent" } } : {}),
        ...extra,
      });
      enqueue(body);
      return body;
    },
    /** Notices SES never sent: other signer, other topic, altered, bad certificate. */
    forge(key: string, recipients: string[]) {
      const other = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
      enqueue(envelope(received(key, recipients), { key: other }));
      enqueue(envelope(received(key, recipients), { topic: `${topicArn}-other` }));
      enqueue(envelope(received(key, recipients), { tamper: true }));
      enqueue(envelope(received(key, recipients), { certUrl: "https://evil.example/SimpleNotificationService-1.pem" }));
    },
    signed(message: unknown, version: "1" | "2" = "1") {
      return envelope(message, { version });
    },
    enqueue,
    holds(key: string) {
      return objects.has(key);
    },
    replace(key: string, raw: Uint8Array) {
      objects.set(key, raw);
    },
    waiting() {
      return queue.length;
    },
    /** Forget every waiting notice (between cases). */
    drain() {
      queue.length = 0;
    },
    /** Time passes: every lease ends. */
    passTime(ms: number) {
      clock += ms;
    },
    failNextFetch(kind: "timeout" | "error") {
      nextFetchFails = kind;
    },
    failDeletes(on: boolean) {
      deletesFail = on;
    },
    /** The key or bucket policy refuses reading the drop box until fixed. */
    denyFetch(on: boolean) {
      fetchDenied = on;
    },
  };
}

export type SesHarness = ReturnType<typeof createSesHarness>;
