import { z } from "zod";
import type { JobErrorCategory } from "@/generated/prisma/client";

export const WORKER_JOB_QUEUES = [
  "inbound",
  "outbound",
  "maintenance",
] as const;

export const jobPayloadSchemas = {
  "mail.process_inbound_receipt": z
    .object({
      receiptId: z.string().uuid(),
    })
    .strict(),
  "mail.catch_up_domain": z
    .object({
      domainId: z.string().uuid(),
      // The scheduled look at drop boxes (Cloudflare): skips the others.
      pollingOnly: z.boolean().optional(),
      // The look every minute at accounts mail is fetched from (Resend).
      recentOnly: z.boolean().optional(),
    })
    .strict(),
  // SES: read the domain's notice queue (received mail, delivery events).
  "mail.read_notice_queue": z
    .object({
      domainId: z.string().uuid(),
    })
    .strict(),
  "mail.reconcile_storage": z
    .object({
      repairOrphans: z.boolean().default(false),
      mode: z.enum(["BATCH", "FULL"]).default("BATCH"),
      limit: z.number().int().min(1).max(1_000).default(25),
    })
    .strict(),
  "mail.send_message": z
    .object({
      deliveryAttemptId: z.string().uuid(),
    })
    .strict(),
  // Records the Message-ID a provider gave a sent email after accepting
  // it (Resend), so replies thread.
  "mail.record_delivered_message_id": z
    .object({
      deliveryAttemptId: z.string().uuid(),
    })
    .strict(),
  "mail.purge_message_storage": z
    .object({
      messageId: z.string().uuid(),
    })
    .strict(),
  "push.notify_new_mail": z
    .object({
      messageId: z.string().uuid(),
    })
    .strict(),
  "push.send_to_device": z
    .object({
      deviceId: z.string().uuid(),
      messageId: z.string().uuid(),
    })
    .strict(),
  "mail.complete_draft_send": z
    .object({
      draftId: z.string().uuid(),
    })
    .strict(),
  "mail.check_draft_attachment": z
    .object({
      attachmentId: z.string().uuid(),
    })
    .strict(),
  // The risky-file rules over files they haven't looked at yet.
  "mail.assess_attachment_risks": z
    .object({ limit: z.number().int().min(1).max(500).default(100) })
    .strict(),
  // A domain's SPF/DKIM/DMARC check: daily, and after "Update DNS", when
  // `zone` names the zone whose own nameservers are asked.
  "domains.check_authentication": z
    .object({ domainId: z.string().uuid(), zone: z.string().min(1).max(253).optional() })
    .strict(),
  // Asks the domain's providers whether its DNS records are verified yet.
  "domains.check_verification": z.object({ domainId: z.string().uuid() }).strict(),
  // Forwards one received message as a routing rule asked.
  "mail.forward_message": z
    .object({
      messageId: z.string().uuid(),
      ruleId: z.string().uuid(),
    })
    .strict(),
  "mail.delete_draft_attachment_object": z
    .object({
      attachmentId: z.string().uuid(),
    })
    .strict(),
  // Purges Trash that outlived the owner's retention policy (it reads the
  // policy itself).
  "mail.purge_expired_trash": z.object({}).strict(),
  // A full encrypted backup to the destination chosen in Settings.
  "operations.backup": z
    .object({ trigger: z.enum(["scheduled", "owner"]) })
    .strict(),
  // The daily look at the project's release list (the update notice).
  "operations.check_for_update": z.object({}).strict(),
  // The daily removal of sessions that ended over 30 days ago.
  "sessions.cleanup": z.object({}).strict(),
  "jobs.cleanup": z.object({}).strict(),
  "mail.check_delivery_statuses": z.object({}).strict(),
  // Each connection's key, tried at its provider (hourly).
  "providers.check_keys": z.object({}).strict(),
  // A verified domain's DNS records, looked up again (hourly).
  "domains.check_dns": z.object({ domainId: z.string().uuid() }).strict(),
} as const;

export type WorkerJobType = keyof typeof jobPayloadSchemas;
export type WorkerJobPayload<Type extends WorkerJobType> = z.infer<
  (typeof jobPayloadSchemas)[Type]
>;

export const outboxPayloadSchemas = {
  "mail.inbound_receipt.queued": z
    .object({
      receiptId: z.string().uuid(),
    })
    .strict(),
} as const;

export type WorkerOutboxEventType = keyof typeof outboxPayloadSchemas;

export class WorkerJobError extends Error {
  constructor(
    public readonly category: JobErrorCategory,
    public readonly code: string,
    public readonly retryAfterMs?: number,
  ) {
    super(code);
    this.name = "WorkerJobError";
  }
}

export function parseJobPayload<Type extends WorkerJobType>(
  type: Type,
  payload: unknown,
): WorkerJobPayload<Type> {
  return jobPayloadSchemas[type].parse(payload) as WorkerJobPayload<Type>;
}

export function isWorkerJobType(value: string): value is WorkerJobType {
  return Object.hasOwn(jobPayloadSchemas, value);
}

export function isWorkerOutboxEventType(
  value: string,
): value is WorkerOutboxEventType {
  return Object.hasOwn(outboxPayloadSchemas, value);
}
