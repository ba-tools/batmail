import crypto from "node:crypto";
import { z } from "zod";
import { MailProviderError } from "@/platform/email-providers/mail-provider";

/**
 * What an Amazon SES connection stores in the vault, as one JSON secret:
 * an IAM access key and the region it works in. The account id is read
 * when the key is checked; it names the drop box.
 */
export const sesCredentialSchema = z
  .object({
    accessKeyId: z.string().regex(/^(AKIA|ASIA)[A-Z0-9]{12,124}$/),
    secretAccessKey: z.string().min(16).max(256),
    region: z.string().regex(/^[a-z]{2}(-[a-z]+)+-\d$/),
    accountId: z.string().regex(/^\d{12}$/).optional(),
  })
  .strict();

export type SesCredential = z.infer<typeof sesCredentialSchema>;

/**
 * The regions where SES receives mail (AWS General Reference, "Amazon SES
 * endpoints", email receiving; 22 regions, read 21 Nov 2026).
 * Elsewhere SES only sends. A refusal from the receipt-rule API inside one of
 * these is a permission problem, never "this region can't receive".
 */
export const SES_RECEIVING_REGIONS: ReadonlySet<string> = new Set([
  "us-east-1",
  "us-east-2",
  "us-west-1",
  "us-west-2",
  "af-south-1",
  "ap-southeast-3",
  "ap-south-1",
  "ap-northeast-3",
  "ap-northeast-2",
  "ap-southeast-1",
  "ap-southeast-2",
  "ap-northeast-1",
  "ca-central-1",
  "eu-central-1",
  "eu-west-1",
  "eu-west-2",
  "eu-south-1",
  "eu-west-3",
  "eu-north-1",
  "il-central-1",
  "me-south-1",
  "sa-east-1",
]);

/**
 * The Message-ID SES gives an email it sends, in place of the one we wrote:
 * `<SES message id@email.amazonses.com>` in us-east-1 (seen on a real send,
 * 15 Nov 2026), `<…@<region>.amazonses.com>` elsewhere (AWS's documented
 * form, not yet seen on a real send).
 */
export function sesDeliveredMessageId(sesMessageId: string, region: string) {
  const host = region === "us-east-1" ? "email.amazonses.com" : `${region}.amazonses.com`;
  return `<${sesMessageId}@${host}>`;
}

export function sesRegionReceives(region: string) {
  return SES_RECEIVING_REGIONS.has(region);
}

export function parseSesCredential(secret: string): SesCredential {
  let value: unknown;
  try {
    value = JSON.parse(secret);
  } catch {
    throw new MailProviderError("SES_CREDENTIAL_MALFORMED", false, "INVALID_INPUT");
  }
  const parsed = sesCredentialSchema.safeParse(value);
  if (!parsed.success) {
    throw new MailProviderError("SES_CREDENTIAL_MALFORMED", false, "INVALID_INPUT");
  }
  return parsed.data;
}

/** Stable JSON, so the same key always stores (and compares) the same way. */
export function serializeSesCredential(credential: SesCredential) {
  return JSON.stringify({
    accessKeyId: credential.accessKeyId,
    secretAccessKey: credential.secretAccessKey,
    region: credential.region,
    ...(credential.accountId ? { accountId: credential.accountId } : {}),
  });
}

// ------------------------------------------------------------------ names

/** The per-domain part of every name: a hash, so no domain name shows. */
export function sesDomainKey(domainName: string) {
  return crypto.createHash("sha256").update(domainName.toLowerCase()).digest("hex").slice(0, 24);
}

/** The domain's SNS topic, SQS queue, receipt rule and configuration set. */
export function sesResourceName(domainName: string) {
  return `batmail-${sesDomainKey(domainName)}`;
}

/** The drop box: one per account and region (S3 names are global). */
export function sesDropBoxBucket(credential: Pick<SesCredential, "accountId" | "region">) {
  if (!credential.accountId) {
    throw new MailProviderError("SES_ACCOUNT_ID_MISSING", false, "INVALID_CREDENTIAL");
  }
  return `batmail-drop-box-${credential.accountId}-${credential.region}`;
}

export function sesDropBoxPrefix(domainName: string) {
  return `domains/${sesDomainKey(domainName)}/`;
}

/** The receipt rule set batmail makes when the account has none active. */
export const SES_RULE_SET = "batmail";
/** Leftovers expire: two weeks, like the queue. */
export const SES_DROP_BOX_EXPIRY_DAYS = 14;
export const SES_QUEUE_RETENTION_S = 14 * 24 * 60 * 60;
/** A read notice stays hidden this long before it is offered again. */
export const SES_QUEUE_VISIBILITY_S = 5 * 60;

// SES appends its message id to the object key prefix.
const KEY_RE = /^domains\/[0-9a-f]{24}\/[a-z0-9]{20,80}$/;

/** Only keys SES writes under batmail's prefix can be fetched or deleted. */
export function isSesDropBoxKey(key: string, domainName?: string) {
  if (!KEY_RE.test(key)) return false;
  return domainName ? key.startsWith(sesDropBoxPrefix(domainName)) : true;
}

/** SES's inbound mail servers for a region (the domain's MX). */
export function sesInboundHost(region: string) {
  return `inbound-smtp.${region}.amazonaws.com`;
}
