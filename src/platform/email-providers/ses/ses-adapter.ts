import { resolveMx as dnsResolveMx } from "node:dns/promises";
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutBucketLifecycleConfigurationCommand,
  PutBucketPolicyCommand,
  PutPublicAccessBlockCommand,
  S3Client,
  type BucketLocationConstraint,
} from "@aws-sdk/client-s3";
import {
  CreateReceiptRuleCommand,
  CreateReceiptRuleSetCommand,
  DescribeActiveReceiptRuleSetCommand,
  DeleteReceiptRuleCommand,
  DescribeReceiptRuleCommand,
  DescribeReceiptRuleSetCommand,
  ListReceiptRuleSetsCommand,
  SESClient,
  SetActiveReceiptRuleSetCommand,
  UpdateReceiptRuleCommand,
  type ReceiptRule,
} from "@aws-sdk/client-ses";
import {
  CreateConfigurationSetCommand,
  CreateConfigurationSetEventDestinationCommand,
  CreateEmailIdentityCommand,
  DeleteConfigurationSetCommand,
  DeleteEmailIdentityCommand,
  GetAccountCommand,
  GetConfigurationSetCommand,
  GetEmailIdentityCommand,
  PutConfigurationSetSendingOptionsCommand,
  SendEmailCommand,
  SESv2Client,
  UpdateConfigurationSetEventDestinationCommand,
  type EventType,
} from "@aws-sdk/client-sesv2";
import {
  CreateTopicCommand,
  DeleteTopicCommand,
  ListTopicsCommand,
  SetTopicAttributesCommand,
  SNSClient,
  SubscribeCommand,
} from "@aws-sdk/client-sns";
import {
  ChangeMessageVisibilityCommand,
  CreateQueueCommand,
  DeleteMessageCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  ListQueuesCommand,
  ReceiveMessageCommand,
  SetQueueAttributesCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import {
  ProviderSendError,
  type FrozenOutboundMessage,
  type InboundNotice,
  type NoticeQueue,
  type ProviderAdapter,
  type ProviderCapability,
  type QueuedNotice,
  type RawInboundEmail,
  type ReceivingProvider,
  type SendingProvider,
} from "@/platform/email-providers/capabilities";
import {
  MailProviderError,
  type MailDomainProvider,
  type ProviderDnsRecord,
  type ProviderDnsRecordStatus,
  type ProviderDomainSnapshot,
  type ProviderWebhookSnapshot,
} from "@/platform/email-providers/mail-provider";
import {
  isSesDropBoxKey,
  parseSesCredential,
  serializeSesCredential,
  SES_DROP_BOX_EXPIRY_DAYS,
  SES_QUEUE_RETENTION_S,
  SES_QUEUE_VISIBILITY_S,
  SES_RULE_SET,
  sesDropBoxBucket,
  sesDropBoxPrefix,
  sesDeliveredMessageId,
  sesInboundHost,
  sesRegionReceives,
  sesResourceName,
  type SesCredential,
} from "@/platform/email-providers/ses/ses-credential";
import { buildRawOutboundEmail } from "@/platform/email-providers/ses/ses-mime";
import {
  readSesNotice,
  SesNoticeError,
  verifySnsEnvelope,
  type CertificateFetcher,
} from "@/platform/email-providers/ses/ses-notices";

/** SES receives up to 40 MB, headers included (S3 action). */
export const SES_MAX_RAW_BYTES = 40 * 1024 * 1024;
/** SES's receiving servers stamp `Authentication-Results: amazonses.com`. */
export const SES_TRUSTED_AUTHSERV_IDS = ["amazonses.com"] as const;
/** SES's limit of recipients per message. */
const SES_MAX_RECIPIENTS = 50;
const REQUEST_TIMEOUT_MS = 15_000;
const SEND_TIMEOUT_MS = 30_000;
const EVENT_DESTINATION = "batmail";
const SENT_EVENTS: EventType[] = [
  "SEND",
  "REJECT",
  "BOUNCE",
  "COMPLAINT",
  "DELIVERY",
  "DELIVERY_DELAY",
  "RENDERING_FAILURE",
];

/** The AWS clients one SES connection uses; tests pass fakes. */
export interface SesClients {
  sesv2: SESv2Client;
  /** Sending only: never retried by the SDK, so a send is made once. */
  sending: SESv2Client;
  ses: SESClient;
  sns: SNSClient;
  sqs: SQSClient;
  s3: S3Client;
  sts: STSClient;
}

export function createSesClients(credential: SesCredential): SesClients {
  const common = {
    region: credential.region,
    credentials: { accessKeyId: credential.accessKeyId, secretAccessKey: credential.secretAccessKey },
    requestHandler: { requestTimeout: REQUEST_TIMEOUT_MS, connectionTimeout: 5_000 },
  };
  return {
    sesv2: new SESv2Client(common),
    // An automatic SDK retry after an unclear answer could send twice.
    sending: new SESv2Client({
      ...common,
      maxAttempts: 1,
      requestHandler: { requestTimeout: SEND_TIMEOUT_MS, connectionTimeout: 5_000 },
    }),
    ses: new SESClient(common),
    sns: new SNSClient(common),
    sqs: new SQSClient(common),
    s3: new S3Client(common),
    sts: new STSClient(common),
  };
}

// ----------------------------------------------------------------- errors

type AwsError = { name?: string; $metadata?: { httpStatusCode?: number }; $fault?: string };

function awsStatus(error: unknown) {
  return (error as AwsError)?.$metadata?.httpStatusCode;
}

function awsName(error: unknown) {
  return (error as AwsError)?.name ?? "";
}

const CREDENTIAL_ERRORS = new Set([
  "InvalidClientTokenId",
  "UnrecognizedClientException",
  "SignatureDoesNotMatch",
  "InvalidSignatureException",
  "ExpiredToken",
  "ExpiredTokenException",
  "InvalidAccessKeyId",
]);
const PERMISSION_ERRORS = new Set([
  "AccessDenied",
  "AccessDeniedException",
  "AuthorizationError",
  "AuthorizationErrorException",
]);
// The SDK's error names, as seen against a real account: SES's
// classic API names its exceptions "…Exception"; the bare code is only on
// the wire.
const MISSING_ERRORS = new Set([
  "NotFoundException",
  "RuleDoesNotExistException",
  "RuleSetDoesNotExistException",
  "NoSuchKey",
  "NotFound",
  "QueueDoesNotExist",
  "AWS.SimpleQueueService.NonExistentQueue",
  "NoSuchBucket",
]);

/** Classifies an AWS failure; AWS's own text is never passed on. */
export function sesFailure(error: unknown, prefix = "SES"): MailProviderError {
  if (error instanceof MailProviderError) return error;
  const name = awsName(error);
  const status = awsStatus(error);
  if (CREDENTIAL_ERRORS.has(name) || status === 401) {
    return new MailProviderError(`${prefix}_INVALID_KEY`, false, "INVALID_CREDENTIAL");
  }
  if (PERMISSION_ERRORS.has(name) || status === 403) {
    return new MailProviderError(`${prefix}_PERMISSION_DENIED`, false, "INSUFFICIENT_PERMISSION");
  }
  if (MISSING_ERRORS.has(name) || status === 404) {
    return new MailProviderError(`${prefix}_NOT_FOUND`, false, "INVALID_INPUT");
  }
  if (status === undefined || status === 429 || status >= 500 || /Throttl|TooManyRequests/.test(name)) {
    return new MailProviderError(`${prefix}_TEMPORARY`, true, "TEMPORARY");
  }
  return new MailProviderError(`${prefix}_REJECTED`, false, "INVALID_INPUT");
}

function isMissing(error: unknown) {
  return MISSING_ERRORS.has(awsName(error)) || awsStatus(error) === 404;
}

function isAlreadyThere(error: unknown) {
  return /AlreadyExists|AlreadyOwnedByYou|QueueNameExists|QueueAlreadyExists/.test(awsName(error));
}

async function call<T>(promise: Promise<T>, prefix?: string): Promise<T> {
  try {
    return await promise;
  } catch (error) {
    throw sesFailure(error, prefix);
  }
}

/** Like `call`, but "not there" is null rather than an error. */
async function find<T>(promise: Promise<T>): Promise<T | null> {
  try {
    return await promise;
  } catch (error) {
    if (isMissing(error)) return null;
    throw sesFailure(error);
  }
}

/** Like `call`, but "already there" is fine. */
async function ensure(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch (error) {
    if (isAlreadyThere(error)) return;
    throw sesFailure(error);
  }
}

// ------------------------------------------------------------------ names

function accountOf(credential: SesCredential) {
  if (!credential.accountId) {
    throw new MailProviderError("SES_ACCOUNT_ID_MISSING", false, "INVALID_CREDENTIAL");
  }
  return credential.accountId;
}

export function sesTopicArn(credential: SesCredential, domainName: string) {
  return `arn:aws:sns:${credential.region}:${accountOf(credential)}:${sesResourceName(domainName)}`;
}

export function sesQueueUrl(credential: SesCredential, domainName: string) {
  return `https://sqs.${credential.region}.amazonaws.com/${accountOf(credential)}/${sesResourceName(domainName)}`;
}

function sesQueueArn(credential: SesCredential, domainName: string) {
  return `arn:aws:sqs:${credential.region}:${accountOf(credential)}:${sesResourceName(domainName)}`;
}

function domainOf(address: string) {
  const match = address.match(/<([^<>]+)>/);
  const bare = (match?.[1] ?? address).trim().toLowerCase();
  return bare.split("@")[1] ?? "";
}

// -------------------------------------------------------------- receiving

/**
 * Receiving through the S3 drop box: SES's receipt rule wrote
 * each email there and announced it on the domain's queue. This reads and,
 * after the commit, deletes them. The queue holds the recipients, so the
 * notices come from it (`SesNoticeQueue`); there is nothing else to list.
 */
export class SesReceiving implements ReceivingProvider {
  readonly provider = "ses" as const;
  readonly maxRawBytes = SES_MAX_RAW_BYTES;
  readonly trustedAuthServIds = SES_TRUSTED_AUTHSERV_IDS;

  constructor(
    private readonly s3: S3Client,
    private readonly bucket: string,
  ) {}

  async fetchRaw(notice: InboundNotice): Promise<RawInboundEmail> {
    if (!isSesDropBoxKey(notice.providerMessageId)) {
      throw new MailProviderError("SES_DROP_BOX_KEY_INVALID", false, "INVALID_INPUT");
    }
    // The recipients come only from SES's notice; never guessed (Bcc).
    if (notice.recipients.length === 0) {
      throw new MailProviderError("SES_NOTICE_RECIPIENTS_MISSING", false, "INVALID_INPUT");
    }
    let object;
    try {
      object = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: notice.providerMessageId }));
    } catch (error) {
      if (isMissing(error)) throw new MailProviderError("SES_DROP_BOX_MISSING", true, "TEMPORARY");
      throw sesFailure(error, "SES_DROP_BOX");
    }
    if ((object.ContentLength ?? 0) > this.maxRawBytes) {
      throw new MailProviderError("RAW_SOURCE_TOO_LARGE", false, "INVALID_INPUT");
    }
    const bytes = await object.Body?.transformToByteArray();
    if (!bytes) throw new MailProviderError("SES_DROP_BOX_EMPTY", true, "TEMPORARY");
    return {
      providerMessageId: notice.providerMessageId,
      bytes,
      receivedAt: notice.occurredAt ?? new Date(),
      envelopeRecipients: notice.recipients,
      verdict: null,
    };
  }

  async acknowledge(notice: InboundNotice): Promise<void> {
    if (!isSesDropBoxKey(notice.providerMessageId)) return;
    await call(this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: notice.providerMessageId })), "SES_DROP_BOX");
  }

  async listRecent() {
    return { notices: [] };
  }
}

/** The domain's queue: SES's received-mail notices and its delivery events. */
export class SesNoticeQueue implements NoticeQueue {
  readonly provider = "ses" as const;

  constructor(
    private readonly sqs: SQSClient,
    private readonly credential: SesCredential,
    private readonly fetchCertificate?: CertificateFetcher,
  ) {}

  async read(scope: { domainName: string }, max: number): Promise<QueuedNotice[]> {
    const result = await call(
      this.sqs.send(
        new ReceiveMessageCommand({
          QueueUrl: sesQueueUrl(this.credential, scope.domainName),
          MaxNumberOfMessages: Math.max(1, Math.min(10, max)),
          WaitTimeSeconds: 0,
          VisibilityTimeout: SES_QUEUE_VISIBILITY_S,
        }),
      ),
      "SES_QUEUE",
    );
    const topicArn = sesTopicArn(this.credential, scope.domainName);
    const bucket = sesDropBoxBucket(this.credential);
    const notices: QueuedNotice[] = [];
    for (const message of result.Messages ?? []) {
      if (!message.ReceiptHandle) continue;
      const handle = message.ReceiptHandle;
      try {
        const envelope = await verifySnsEnvelope(message.Body ?? "", topicArn, this.fetchCertificate);
        notices.push({ handle, ...readSesNotice(envelope, { bucket, domainName: scope.domainName }) });
      } catch (error) {
        if (error instanceof SesNoticeError) {
          // Not SES's, or not for this domain: dropped, never used.
          notices.push({ handle, kind: "ignored", reason: error.code });
          continue;
        }
        // SNS's certificate can't be fetched now: the notice comes back.
        throw new MailProviderError("SES_NOTICE_CERTIFICATE_UNAVAILABLE", true, "TEMPORARY");
      }
    }
    return notices;
  }

  async postpone(scope: { domainName: string }, handle: string, seconds: number) {
    await call(
      this.sqs.send(
        new ChangeMessageVisibilityCommand({
          QueueUrl: sesQueueUrl(this.credential, scope.domainName),
          ReceiptHandle: handle,
          // SQS allows at most 12 hours.
          VisibilityTimeout: Math.max(0, Math.min(12 * 60 * 60, Math.floor(seconds))),
        }),
      ),
      "SES_QUEUE",
    );
  }

  async remove(scope: { domainName: string }, handle: string) {
    await call(
      this.sqs.send(
        new DeleteMessageCommand({ QueueUrl: sesQueueUrl(this.credential, scope.domainName), ReceiptHandle: handle }),
      ),
      "SES_QUEUE",
    );
  }
}

// ---------------------------------------------------------------- sending

const NOT_SENT_PERMANENT = new Set([
  "MessageRejected",
  "MailFromDomainNotVerifiedException",
  "AccountSuspendedException",
  "SendingPausedException",
  "NotFoundException",
  "BadRequestException",
  "ConfigurationSetDoesNotExistException",
]);
const NOT_SENT_LIMITED = new Set(["TooManyRequestsException", "LimitExceededException", "ThrottlingException", "Throttling"]);

/**
 * SES's SESv2 sending, strictly: it has no idempotency key and
 * no look-up, so a send that may have reached SES is never retried. Only a
 * definite refusal is. Delivery, bounce and complaint events arrive through
 * the domain's queue.
 */
export class SesSending implements SendingProvider {
  readonly provider = "ses" as const;
  readonly idempotencyWindowMs = 0;

  constructor(
    private readonly client: SESv2Client,
    private readonly region: string,
  ) {}

  async send(message: FrozenOutboundMessage) {
    const recipients = [...message.to, ...message.cc, ...message.bcc];
    if (recipients.length === 0 || recipients.length > SES_MAX_RECIPIENTS) {
      throw new ProviderSendError("PERMANENT", "SES_RECIPIENT_COUNT_INVALID", true);
    }
    const domain = domainOf(message.from);
    if (!domain) throw new ProviderSendError("PERMANENT", "SES_FROM_INVALID", true);
    let result;
    try {
      result = await this.client.send(
        new SendEmailCommand({
          FromEmailAddress: message.from,
          Destination: {
            ToAddresses: message.to,
            ...(message.cc.length ? { CcAddresses: message.cc } : {}),
            ...(message.bcc.length ? { BccAddresses: message.bcc } : {}),
          },
          ...(message.replyTo.length ? { ReplyToAddresses: message.replyTo } : {}),
          Content: { Raw: { Data: buildRawOutboundEmail(message) } },
          // The domain's configuration set publishes its delivery events.
          ConfigurationSetName: sesResourceName(domain),
        }),
      );
    } catch (error) {
      const name = awsName(error);
      const status = awsStatus(error);
      if (NOT_SENT_LIMITED.has(name) || status === 429) {
        throw new ProviderSendError("RATE_LIMITED", "SES_THROTTLED", true);
      }
      if (NOT_SENT_PERMANENT.has(name) || (status !== undefined && status >= 400 && status < 500)) {
        throw new ProviderSendError("PERMANENT", `SES_SEND_REFUSED_${name.replace(/[^A-Za-z]/g, "").slice(0, 40) || status}`, true);
      }
      // No answer, or a server failure: it may have been sent.
      throw new ProviderSendError("AMBIGUOUS", "PROVIDER_OUTCOME_AMBIGUOUS");
    }
    if (!result.MessageId) throw new ProviderSendError("AMBIGUOUS", "PROVIDER_OUTCOME_AMBIGUOUS");
    // SES sends it with its own Message-ID, not ours.
    return {
      providerMessageId: result.MessageId,
      deliveredMessageId: sesDeliveredMessageId(result.MessageId, this.region),
    };
  }

  // SES has no look-up of a sent message.
  async lookUp(): Promise<null> {
    return null;
  }
}

// ----------------------------------------------------------- domain setup

type MxResolver = (name: string) => Promise<Array<{ exchange: string; priority: number }>>;

function normalize(value: string) {
  return value.trim().replace(/\.$/, "").toLowerCase();
}

const DKIM_STATUS: Record<string, ProviderDnsRecordStatus> = {
  SUCCESS: "VERIFIED",
  PENDING: "PENDING",
  FAILED: "FAILED",
  TEMPORARY_FAILURE: "TEMPORARY_FAILURE",
  NOT_STARTED: "NOT_STARTED",
};

/**
 * Sets a domain up in the connection's AWS account and region:
 * the SES identity with Easy DKIM, a configuration set whose events go to
 * the domain's SNS topic (sending), and a receipt rule that stores mail in
 * the drop box and announces it on that topic (receiving). The topic feeds
 * the domain's private SQS queue. Nothing unrelated is changed: a receipt
 * rule someone else made for the domain stops setup.
 */
export class SesDomainSetup implements MailDomainProvider {
  /** SES names an identity by the domain itself. */
  readonly domainIdIsName = true;

  readonly name = "ses" as const;

  constructor(
    private readonly clients: SesClients,
    private readonly credential: SesCredential,
    private readonly resolveMx: MxResolver = dnsResolveMx,
  ) {}

  async validateCredential() {
    await call(this.clients.sts.send(new GetCallerIdentityCommand({})));
  }

  /**
   * The active receipt rule set. Outside SES's receiving regions there is
   * none and nothing is asked; inside one, a refusal means this key lacks the
   * receipt-rule permissions.
   */
  private async activeRuleSet(): Promise<{
    supported: boolean;
    unsupported: "region" | "permission" | null;
    name: string | null;
    rules: ReceiptRule[];
  }> {
    if (!sesRegionReceives(this.credential.region)) {
      return { supported: false, unsupported: "region", name: null, rules: [] };
    }
    try {
      const active = await this.clients.ses.send(new DescribeActiveReceiptRuleSetCommand({}));
      return { supported: true, unsupported: null, name: active.Metadata?.Name ?? null, rules: active.Rules ?? [] };
    } catch (error) {
      const failure = sesFailure(error);
      if (failure.retryable || failure.reason === "INVALID_CREDENTIAL") throw failure;
      return { supported: false, unsupported: "permission", name: null, rules: [] };
    }
  }

  private async mxFound(domainName: string) {
    try {
      const records = await this.resolveMx(domainName);
      return records.some((record) => normalize(record.exchange) === sesInboundHost(this.credential.region));
    } catch {
      return false;
    }
  }

  private async snapshot(domainName: string): Promise<ProviderDomainSnapshot> {
    const name = sesResourceName(domainName);
    const [identity, configurationSet, account, ruleSet] = await Promise.all([
      find(this.clients.sesv2.send(new GetEmailIdentityCommand({ EmailIdentity: domainName }))),
      find(this.clients.sesv2.send(new GetConfigurationSetCommand({ ConfigurationSetName: name }))),
      call(this.clients.sesv2.send(new GetAccountCommand({}))),
      this.activeRuleSet(),
    ]);
    const rule = ruleSet.rules.find((item) => item.Name === name) ?? null;
    const receivingEnabled = Boolean(identity && rule?.Enabled);
    const sendingEnabled = Boolean(identity && configurationSet && configurationSet.SendingOptions?.SendingEnabled !== false);
    const dkimStatus = DKIM_STATUS[identity?.DkimAttributes?.Status ?? "NOT_STARTED"] ?? "UNKNOWN";
    const records: ProviderDnsRecord[] = identity
      ? (identity.DkimAttributes?.Tokens ?? []).map((token) => ({
          record: "DKIM",
          name: `${token}._domainkey.${domainName}`,
          type: "CNAME",
          value: `${token}.dkim.amazonses.com`,
          ttl: null,
          priority: null,
          status: dkimStatus,
        }))
      : [];
    if (receivingEnabled) {
      records.push({
        record: "Receiving",
        name: domainName,
        type: "MX",
        value: sesInboundHost(this.credential.region),
        ttl: null,
        priority: 10,
        status: (await this.mxFound(domainName)) ? "VERIFIED" : "PENDING",
      });
    }
    const verified = Boolean(identity?.VerifiedForSendingStatus);
    const sandbox = account.ProductionAccessEnabled === false;
    return {
      provider: "ses",
      id: domainName,
      name: domainName,
      region: this.credential.region,
      verificationStatus: !identity
        ? "NOT_STARTED"
        : dkimStatus === "FAILED"
          ? "FAILED"
          : verified && records.every((record) => record.status === "VERIFIED")
            ? "VERIFIED"
            : verified
              ? "PARTIALLY_VERIFIED"
              : "PENDING",
      sendingEnabled,
      receivingEnabled,
      records,
      state: {
        region: this.credential.region,
        ruleSet: ruleSet.name,
        rule: rule ? name : null,
        queue: name,
        dropBox: sesDropBoxBucket(this.credential),
        sandbox,
        // What this account and region can serve, for the domain screen.
        canReceive: ruleSet.supported,
        canSend: account.SendingEnabled !== false,
        receivingNote:
          ruleSet.unsupported === "region"
            ? "SES_REGION_CANNOT_RECEIVE"
            : ruleSet.unsupported === "permission"
              ? "SES_RECEIVING_PERMISSION_DENIED"
              : null,
        sendingNote: account.SendingEnabled === false ? "SES_SENDING_PAUSED" : sandbox ? "SES_SANDBOX" : null,
      },
    };
  }

  async findDomainByName(name: string) {
    const domainName = normalize(name);
    const identity = await find(this.clients.sesv2.send(new GetEmailIdentityCommand({ EmailIdentity: domainName })));
    return identity ? this.snapshot(domainName) : null;
  }

  async createDomain(name: string, input: { sendingEnabled: boolean; receivingEnabled: boolean }) {
    return this.configureDomainCapabilities(normalize(name), input);
  }

  async getDomain(providerDomainId: string) {
    return this.snapshot(normalize(providerDomainId));
  }

  async verifyDomain(providerDomainId: string) {
    // SES checks DKIM on its own schedule; this reads where it stands.
    return this.getDomain(providerDomainId);
  }

  /** The domain's SNS topic and the private SQS queue it feeds. */
  private async ensureNotices(domainName: string) {
    const accountId = accountOf(this.credential);
    const name = sesResourceName(domainName);
    const topic = await call(this.clients.sns.send(new CreateTopicCommand({ Name: name })));
    const topicArn = topic.TopicArn ?? sesTopicArn(this.credential, domainName);
    await call(
      this.clients.sns.send(
        new SetTopicAttributesCommand({
          TopicArn: topicArn,
          AttributeName: "Policy",
          AttributeValue: JSON.stringify({
            Version: "2012-10-17",
            Statement: [
              {
                Sid: "BatmailSesPublishes",
                Effect: "Allow",
                Principal: { Service: "ses.amazonaws.com" },
                Action: "sns:Publish",
                Resource: topicArn,
                Condition: { StringEquals: { "aws:SourceAccount": accountId } },
              },
            ],
          }),
        }),
      ),
    );
    const queueArn = sesQueueArn(this.credential, domainName);
    const attributes = {
      MessageRetentionPeriod: String(SES_QUEUE_RETENTION_S),
      VisibilityTimeout: String(SES_QUEUE_VISIBILITY_S),
      SqsManagedSseEnabled: "true",
      // Only the domain's topic may write to it.
      Policy: JSON.stringify({
        Version: "2012-10-17",
        Statement: [
          {
            Sid: "BatmailTopicDelivers",
            Effect: "Allow",
            Principal: { Service: "sns.amazonaws.com" },
            Action: "sqs:SendMessage",
            Resource: queueArn,
            Condition: { ArnEquals: { "aws:SourceArn": topicArn } },
          },
        ],
      }),
    };
    try {
      await this.clients.sqs.send(new CreateQueueCommand({ QueueName: name, Attributes: attributes }));
    } catch (error) {
      if (!isAlreadyThere(error)) throw sesFailure(error, "SES_QUEUE");
      await call(
        this.clients.sqs.send(
          new SetQueueAttributesCommand({ QueueUrl: sesQueueUrl(this.credential, domainName), Attributes: attributes }),
        ),
        "SES_QUEUE",
      );
    }
    // Same account: confirmed at once. Subscribing again is a no-op.
    await call(
      this.clients.sns.send(
        new SubscribeCommand({ TopicArn: topicArn, Protocol: "sqs", Endpoint: queueArn, ReturnSubscriptionArn: true }),
      ),
    );
    return topicArn;
  }

  private async ensureDropBox() {
    const bucket = sesDropBoxBucket(this.credential);
    const accountId = accountOf(this.credential);
    await ensure(
      this.clients.s3.send(
        new CreateBucketCommand({
          Bucket: bucket,
          ...(this.credential.region === "us-east-1"
            ? {}
            : { CreateBucketConfiguration: { LocationConstraint: this.credential.region as BucketLocationConstraint } }),
        }),
      ),
    );
    await call(
      this.clients.s3.send(
        new PutPublicAccessBlockCommand({
          Bucket: bucket,
          PublicAccessBlockConfiguration: {
            BlockPublicAcls: true,
            IgnorePublicAcls: true,
            BlockPublicPolicy: true,
            RestrictPublicBuckets: true,
          },
        }),
      ),
      "SES_DROP_BOX",
    );
    await call(
      this.clients.s3.send(
        new PutBucketPolicyCommand({
          Bucket: bucket,
          Policy: JSON.stringify({
            Version: "2012-10-17",
            Statement: [
              {
                Sid: "BatmailSesStoresMail",
                Effect: "Allow",
                Principal: { Service: "ses.amazonaws.com" },
                Action: "s3:PutObject",
                Resource: `arn:aws:s3:::${bucket}/domains/*`,
                Condition: {
                  StringEquals: { "aws:SourceAccount": accountId },
                  ArnLike: { "aws:SourceArn": `arn:aws:ses:${this.credential.region}:${accountId}:receipt-rule-set/*` },
                },
              },
            ],
          }),
        }),
      ),
      "SES_DROP_BOX",
    );
    await call(
      this.clients.s3.send(
        new PutBucketLifecycleConfigurationCommand({
          Bucket: bucket,
          LifecycleConfiguration: {
            Rules: [
              {
                ID: "batmail-expire-leftovers",
                Status: "Enabled",
                Filter: { Prefix: "domains/" },
                Expiration: { Days: SES_DROP_BOX_EXPIRY_DAYS },
              },
            ],
          },
        }),
      ),
      "SES_DROP_BOX",
    );
    return bucket;
  }

  private ourRule(domainName: string, topicArn: string, bucket: string, enabled: boolean): ReceiptRule {
    return {
      Name: sesResourceName(domainName),
      Enabled: enabled,
      Recipients: [domainName],
      ScanEnabled: true,
      TlsPolicy: "Optional",
      Actions: [{ S3Action: { BucketName: bucket, ObjectKeyPrefix: sesDropBoxPrefix(domainName), TopicArn: topicArn } }],
    };
  }

  async configureDomainCapabilities(
    providerDomainId: string,
    input: { sendingEnabled: boolean; receivingEnabled: boolean },
  ) {
    const domainName = normalize(providerDomainId);
    const name = sesResourceName(domainName);
    let topicArn: string | null = null;
    if (input.receivingEnabled || input.sendingEnabled) {
      // Receiving needs a verified domain too; Easy DKIM verifies it.
      await ensure(this.clients.sesv2.send(new CreateEmailIdentityCommand({ EmailIdentity: domainName })));
      topicArn = await this.ensureNotices(domainName);
    }

    const ruleSet = await this.activeRuleSet();
    const ours = ruleSet.rules.find((rule) => rule.Name === name) ?? null;
    if (input.receivingEnabled) {
      if (ruleSet.unsupported === "region") {
        throw new MailProviderError("SES_REGION_CANNOT_RECEIVE", false, "INVALID_INPUT");
      }
      if (ruleSet.unsupported === "permission") {
        throw new MailProviderError("SES_RECEIVING_PERMISSION_DENIED", false, "INSUFFICIENT_PERMISSION");
      }
      // Never take over receiving someone else set up for the domain.
      const foreign = ruleSet.rules.some(
        (rule) =>
          rule.Name !== name &&
          rule.Enabled &&
          (rule.Recipients ?? []).some((recipient) => {
            const value = normalize(recipient);
            return value === domainName || value.endsWith(`@${domainName}`);
          }),
      );
      if (foreign) throw new MailProviderError("SES_RECEIPT_RULE_IN_USE", false, "INVALID_INPUT");
      const bucket = await this.ensureDropBox();
      let ruleSetName = ruleSet.name;
      if (!ruleSetName) {
        await ensure(this.clients.ses.send(new CreateReceiptRuleSetCommand({ RuleSetName: SES_RULE_SET })));
        await call(this.clients.ses.send(new SetActiveReceiptRuleSetCommand({ RuleSetName: SES_RULE_SET })));
        ruleSetName = SES_RULE_SET;
      }
      const rule = this.ourRule(domainName, topicArn!, bucket, true);
      const existing = ours
        ? ours
        : await find(this.clients.ses.send(new DescribeReceiptRuleCommand({ RuleSetName: ruleSetName, RuleName: name })));
      await call(
        this.clients.ses.send(
          existing
            ? new UpdateReceiptRuleCommand({ RuleSetName: ruleSetName, Rule: rule })
            : new CreateReceiptRuleCommand({ RuleSetName: ruleSetName, Rule: rule }),
        ),
      );
    } else if (ours?.Enabled && ruleSet.name) {
      // Stop receiving here; mail now goes elsewhere. The queue and drop
      // box stay, so what already arrived is still collected.
      await call(this.clients.ses.send(new UpdateReceiptRuleCommand({ RuleSetName: ruleSet.name, Rule: { ...ours, Enabled: false } })));
    }

    const configurationSet = await find(
      this.clients.sesv2.send(new GetConfigurationSetCommand({ ConfigurationSetName: name })),
    );
    if (input.sendingEnabled) {
      if (!configurationSet) {
        await ensure(
          this.clients.sesv2.send(
            new CreateConfigurationSetCommand({ ConfigurationSetName: name, SendingOptions: { SendingEnabled: true } }),
          ),
        );
      }
      const destination = {
        ConfigurationSetName: name,
        EventDestinationName: EVENT_DESTINATION,
        EventDestination: { Enabled: true, MatchingEventTypes: SENT_EVENTS, SnsDestination: { TopicArn: topicArn! } },
      };
      try {
        await this.clients.sesv2.send(new CreateConfigurationSetEventDestinationCommand(destination));
      } catch (error) {
        if (!isAlreadyThere(error)) throw sesFailure(error);
        await call(this.clients.sesv2.send(new UpdateConfigurationSetEventDestinationCommand(destination)));
      }
      await call(
        this.clients.sesv2.send(new PutConfigurationSetSendingOptionsCommand({ ConfigurationSetName: name, SendingEnabled: true })),
      );
    } else if (configurationSet && configurationSet.SendingOptions?.SendingEnabled !== false) {
      // Sends through this domain's set now fail fast; events of earlier
      // sends still arrive.
      await call(
        this.clients.sesv2.send(new PutConfigurationSetSendingOptionsCommand({ ConfigurationSetName: name, SendingEnabled: false })),
      );
    }
    return this.snapshot(domainName);
  }

  async removeDomain(providerDomainId: string) {
    // Undo only what is ours: turn our rule and our sending off. A failure
    // is reported: removing a domain tries again. A key that can't
    // read the rule set can't show the rule is off, so that is a failure
    // too, checked before and after.
    const name = sesResourceName(normalize(providerDomainId));
    const permissionDenied = () =>
      new MailProviderError("SES_RECEIVING_PERMISSION_DENIED", false, "INSUFFICIENT_PERMISSION");
    if ((await this.activeRuleSet()).unsupported === "permission") throw permissionDenied();
    await this.configureDomainCapabilities(providerDomainId, { receivingEnabled: false, sendingEnabled: false });
    const after = await this.activeRuleSet();
    if (after.unsupported === "permission") throw permissionDenied();
    if (after.rules.some((rule) => rule.Name === name && rule.Enabled)) {
      throw new MailProviderError("SES_RECEIPT_RULE_STILL_ENABLED", true, "TEMPORARY");
    }
  }

  /**
   * Removing a domain: deletes everything named for it in this
   * account and region (receipt rule, configuration set, SNS topic, SQS
   * queue) and its files still in the drop box. The drop box bucket is the
   * account's, shared with its other domains: it stays. The rule goes first
   * and is confirmed gone, so no more mail lands; a key that can't read the
   * rule set can't show that, so the removal stays unfinished.
   */
  async removeOwnResources(providerDomainId: string) {
    const domainName = normalize(providerDomainId);
    const name = sesResourceName(domainName);
    if (sesRegionReceives(this.credential.region)) {
      // Our rule may sit in a set that isn't active any more (the account
      // switched sets since): look in every set, so reactivating one never
      // routes mail into what is deleted below.
      const holding = await this.ruleSetsHolding(domainName);
      for (const ruleSet of holding) {
        await find(this.clients.ses.send(new DeleteReceiptRuleCommand({ RuleSetName: ruleSet, RuleName: name })));
      }
      if ((await this.ruleSetsHolding(domainName)).length > 0) {
        throw new MailProviderError("SES_RECEIPT_RULE_STILL_PRESENT", true, "TEMPORARY");
      }
    }
    await find(this.clients.sesv2.send(new DeleteConfigurationSetCommand({ ConfigurationSetName: name })));
    // Deleting a topic that isn't there succeeds.
    await call(this.clients.sns.send(new DeleteTopicCommand({ TopicArn: sesTopicArn(this.credential, domainName) })));
    await find(this.clients.sqs.send(new DeleteQueueCommand({ QueueUrl: sesQueueUrl(this.credential, domainName) })));
    await this.deleteDropBoxFiles(domainName);
  }

  /**
   * The receipt rule sets that hold batmail's rule for this domain: its
   * name, the domain as its only recipient, and only a store into our drop
   * box under the domain's prefix. A rule of the
   * same name that is anyone else's stays. A key that can't look is refused.
   */
  private async ruleSetsHolding(domainName: string) {
    const ruleName = sesResourceName(domainName);
    const bucket = sesDropBoxBucket(this.credential);
    const prefix = sesDropBoxPrefix(domainName);
    const ours = (rule: ReceiptRule) =>
      rule.Name === ruleName &&
      (rule.Recipients ?? []).length > 0 &&
      (rule.Recipients ?? []).every((recipient) => normalize(recipient) === domainName) &&
      (rule.Actions ?? []).length > 0 &&
      (rule.Actions ?? []).every(
        (action) => action.S3Action?.BucketName === bucket && action.S3Action.ObjectKeyPrefix === prefix,
      );
    const permissionDenied = () =>
      new MailProviderError("SES_RECEIVING_PERMISSION_DENIED", false, "INSUFFICIENT_PERMISSION");
    const sets: string[] = [];
    let token: string | undefined;
    for (let page = 0; page < 100; page += 1) {
      let listed;
      try {
        listed = await this.clients.ses.send(new ListReceiptRuleSetsCommand({ NextToken: token }));
      } catch (error) {
        const failure = sesFailure(error);
        if (failure.retryable || failure.reason === "INVALID_CREDENTIAL") throw failure;
        throw permissionDenied();
      }
      sets.push(...(listed.RuleSets ?? []).flatMap((set) => (set.Name ? [set.Name] : [])));
      if (!listed.NextToken) break;
      token = listed.NextToken;
    }
    const holding: string[] = [];
    for (const ruleSet of sets) {
      const described = await find(this.clients.ses.send(new DescribeReceiptRuleSetCommand({ RuleSetName: ruleSet })));
      if (described?.Rules?.some(ours)) holding.push(ruleSet);
    }
    return holding;
  }

  /** The domain's mail still in the drop box; a missing bucket has none. */
  private async deleteDropBoxFiles(domainName: string) {
    const bucket = sesDropBoxBucket(this.credential);
    let token: string | undefined;
    for (let page = 0; page < 1000; page += 1) {
      const listed = await find(
        this.clients.s3.send(
          new ListObjectsV2Command({ Bucket: bucket, Prefix: sesDropBoxPrefix(domainName), ContinuationToken: token }),
        ),
      );
      if (!listed) return;
      for (const item of listed.Contents ?? []) {
        if (!item.Key) continue;
        await find(this.clients.s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: item.Key })));
      }
      if (!listed.IsTruncated || !listed.NextContinuationToken) return;
      token = listed.NextContinuationToken;
    }
    throw new MailProviderError("SES_DROP_BOX_TOO_LARGE", true, "TEMPORARY");
  }

  /** The SES identity itself, when the owner leaves it ticked. */
  async deleteProviderDomain(providerDomainId: string) {
    await find(this.clients.sesv2.send(new DeleteEmailIdentityCommand({ EmailIdentity: normalize(providerDomainId) })));
  }

  async getWebhook(providerWebhookId: string): Promise<ProviderWebhookSnapshot> {
    const domainQueue = providerWebhookId;
    const found = await find(
      this.clients.sqs.send(
        new GetQueueAttributesCommand({
          QueueUrl: `https://sqs.${this.credential.region}.amazonaws.com/${accountOf(this.credential)}/${domainQueue}`,
          AttributeNames: ["QueueArn"],
        }),
      ),
    );
    return {
      provider: "ses",
      id: providerWebhookId,
      endpoint: "",
      status: found ? "ENABLED" : "MISSING",
      events: ["email.received", "email.delivery"],
    };
  }

  async findWebhookByEndpoint(): Promise<ProviderWebhookSnapshot | null> {
    // Notices go to the domain's queue, found by name.
    return null;
  }

  /** Sets up (or repairs) the domain's topic and queue; no public address. */
  async configureWebhook(input: { providerDomainId: string }): Promise<ProviderWebhookSnapshot> {
    const domainName = normalize(input.providerDomainId);
    await this.ensureNotices(domainName);
    return {
      provider: "ses",
      id: sesResourceName(domainName),
      endpoint: "",
      status: "ENABLED",
      events: ["email.received", "email.delivery"],
    };
  }

  /** The queue also holds received-mail notices: never taken away. */
  async removeWebhook(): Promise<void> {}
}

// ----------------------------------------------------------- credentials

/**
 * Checks an SES key: it is live (STS), then what it can reach in its
 * region. Domain setup and sending need SES itself, SNS and SQS; receiving
 * also needs receipt rules, which some regions don't offer.
 */
async function checkSesCredential(clients: SesClients, region: string): Promise<{
  capabilities: ProviderCapability[];
  accountId: string;
}> {
  const identity = await call(clients.sts.send(new GetCallerIdentityCommand({})));
  if (!identity.Account) throw new MailProviderError("SES_ACCOUNT_ID_MISSING", false, "INVALID_CREDENTIAL");
  const allowed = (promise: Promise<unknown>) =>
    promise.then(
      () => true,
      (error: unknown) => {
        const failure = sesFailure(error);
        if (failure.retryable || failure.reason === "INVALID_CREDENTIAL") throw failure;
        return false;
      },
    );
  const [account, rules, topics, queues] = await Promise.all([
    allowed(clients.sesv2.send(new GetAccountCommand({}))),
    // Outside the receiving regions there is nothing to ask.
    sesRegionReceives(region)
      ? allowed(clients.ses.send(new DescribeActiveReceiptRuleSetCommand({})))
      : Promise.resolve(false),
    allowed(clients.sns.send(new ListTopicsCommand({}))),
    allowed(clients.sqs.send(new ListQueuesCommand({ QueueNamePrefix: "batmail-", MaxResults: 1 }))),
  ]);
  if (!account || !topics || !queues) {
    throw new MailProviderError("SES_PERMISSION_DENIED", false, "INSUFFICIENT_PERMISSION");
  }
  const capabilities: ProviderCapability[] = ["sending", "domain_setup"];
  if (rules) capabilities.unshift("receiving");
  return { capabilities, accountId: identity.Account };
}

export function createSesAdapter(
  secret: string,
  options: { clients?: (credential: SesCredential) => SesClients; resolveMx?: MxResolver; fetchCertificate?: CertificateFetcher } = {},
): ProviderAdapter {
  let credential = parseSesCredential(secret);
  const make = options.clients ?? createSesClients;
  let clients = make(credential);
  return {
    provider: "ses",
    async checkCredential() {
      const { capabilities, accountId } = await checkSesCredential(clients, credential.region);
      credential = { ...credential, accountId };
      clients = make(credential);
      return capabilities;
    },
    async storedSecret() {
      return serializeSesCredential(credential);
    },
    sameAccount(storedSecret: string) {
      const other = parseSesCredential(storedSecret);
      return other.accountId === credential.accountId && other.region === credential.region;
    },
    get receiving() {
      return credential.accountId ? new SesReceiving(clients.s3, sesDropBoxBucket(credential)) : undefined;
    },
    get sending() {
      return new SesSending(clients.sending, credential.region);
    },
    get domainSetup() {
      return credential.accountId ? new SesDomainSetup(clients, credential, options.resolveMx) : undefined;
    },
    get noticeQueue() {
      return credential.accountId ? new SesNoticeQueue(clients.sqs, credential, options.fetchCertificate) : undefined;
    },
  };
}
