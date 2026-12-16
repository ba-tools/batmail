import type {
  AuditActorType,
  AuditResult,
  DomainVerificationStatus,
  DomainWebhookStatus,
  Prisma,
} from "@/generated/prisma/client";
import { prisma } from "@/platform/db/prisma";
import type { ActorKind, RequestContext } from "@/platform/context";
import type { ProviderName } from "@/platform/email-providers/capabilities";

type AuditDatabase = Pick<Prisma.TransactionClient, "auditEvent">;

const ACTOR_TYPES: Record<ActorKind, AuditActorType> = {
  owner: "OWNER",
  worker: "WORKER",
  system: "SYSTEM",
};

export type AuditSafeMetadata = {
  accountId?: string;
  domainId?: string;
  provider?: ProviderName;
  connectionId?: string;
  isDefault?: boolean;
  capabilityCount?: number;
  receivingProvider?: ProviderName | "none";
  sendingProvider?: ProviderName | "none";
  secretStored?: boolean;
  webhookSecretStored?: boolean;
  webhookRegistered?: boolean;
  webhookStatus?: DomainWebhookStatus;
  verificationStatus?: DomainVerificationStatus;
  dnsRecordCount?: number;
  sendingEnabled?: boolean;
  receivingEnabled?: boolean;
  dnsProvider?: "cloudflare";
  dnsZone?: string;
  dnsCreateCount?: number;
  dnsUpdateCount?: number;
  dnsUnchangedCount?: number;
  dnsConflictCount?: number;
  dnsDeleteCount?: number;
  dnsEditCount?: number;
  messageCount?: number;
  draftCount?: number;
  providerDomainDeleted?: boolean;
  credentialRotated?: boolean;
  credentialRetired?: boolean;
  providerMessageStored?: boolean;
  idempotencyKeyPresent?: boolean;
  attachmentCount?: number;
  mailboxCount?: number;
  requestedCount?: number;
  affectedCount?: number;
  /** Mail accepted and still to be delivered when a domain was archived. */
  pendingCount?: number;
  /** Routing: the rule that decided, or how many did. */
  ruleId?: string;
  ruleCount?: number;
  routingAction?: "DELIVER" | "FORWARD" | "REJECT";
  /** Privacy: the remote-content default chosen. */
  remoteContent?: "block" | "load";
  /** Trash retention: the days the policy keeps mail, and before a change. */
  retentionDays?: number;
  previousRetentionDays?: number;
};

export type AuditRecovery = {
  reversible: boolean;
};

export type AuditEventInput = {
  action: string;
  targetType: string;
  targetId?: string | null;
  result?: AuditResult;
  reasonCode?: string | null;
  policyReference?: string | null;
  safeMetadata?: AuditSafeMetadata;
  recovery?: AuditRecovery;
};

/** Appends one event in the caller's transaction, as `ctx`'s actor. */
export async function appendAuditEvent(
  database: AuditDatabase,
  ctx: RequestContext,
  input: AuditEventInput,
) {
  await database.auditEvent.createMany({
    data: [
      {
        correlationId: ctx.correlationId,
        actorType: ACTOR_TYPES[ctx.actor],
        actorId: null,
        source: ctx.source,
        action: input.action,
        targetType: input.targetType,
        targetId: input.targetId,
        result: input.result ?? "SUCCEEDED",
        reasonCode: input.reasonCode,
        policyReference: input.policyReference,
        safeMetadata: input.safeMetadata,
        recovery: input.recovery,
      },
    ],
  });
}

/**
 * Appends one event on its own, for a change that isn't a database
 * transaction of ours (a sign-in, a session ended).
 */
export async function recordAuditEvent(ctx: RequestContext, input: AuditEventInput) {
  await appendAuditEvent(prisma, ctx, input);
}

type MutationAudit<Result> = Omit<
  AuditEventInput,
  "targetId" | "safeMetadata" | "recovery"
> & {
  targetId?: string | null | ((result: Result) => string | null | undefined);
  safeMetadata?:
    AuditSafeMetadata | ((result: Result) => AuditSafeMetadata | undefined);
  recovery?: AuditRecovery | ((result: Result) => AuditRecovery | undefined);
};

function resolveValue<Result, Value>(
  value: Value | ((result: Result) => Value) | undefined,
  result: Result,
): Value | undefined {
  return typeof value === "function"
    ? (value as (result: Result) => Value)(result)
    : value;
}

export async function runAuditedMutation<Result>(
  ctx: RequestContext,
  mutate: (transaction: Prisma.TransactionClient) => Promise<Result>,
  audit: MutationAudit<Result>,
): Promise<Result> {
  return prisma.$transaction(async (transaction) => {
    const result = await mutate(transaction);
    await appendAuditEvent(transaction, ctx, {
      ...audit,
      targetId: resolveValue(audit.targetId, result),
      safeMetadata: resolveValue(audit.safeMetadata, result),
      recovery: resolveValue(audit.recovery, result),
    });
    return result;
  });
}
