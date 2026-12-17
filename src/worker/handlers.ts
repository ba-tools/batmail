import type { RequestContext } from "@/platform/context";
import {
  checkDomainAuthentication,
  DomainAuthenticationError,
} from "@/modules/domains/infrastructure/domain-authentication";
import { checkDomainVerification } from "@/modules/domains/infrastructure/verification-check";
import { describeErrorForLog, logPrivateError } from "@/platform/telemetry/safe-logging";
import { assessUncheckedAttachments } from "@/modules/attachments/infrastructure/attachment-risk-sweep";
import { forwardMessage } from "@/modules/routing/infrastructure/forward-message";
import {
  checkDraftAttachment,
  deleteDetachedDraftAttachment,
} from "@/modules/drafts/infrastructure/draft-attachments";
import { completeDraftSend } from "@/modules/drafts/infrastructure/draft-service";
import {
  fanOutNewMail,
  sendNewMailToDevice,
} from "@/modules/notifications/infrastructure/push-notifier";
import { ZodError } from "zod";
import type { ClaimedJob } from "@/platform/jobs/infrastructure/job-queue";
import {
  isWorkerJobType,
  parseJobPayload,
  WorkerJobError,
} from "@/platform/jobs/domain/job-contracts";
import { findReceiptForProcessing, InboundIngestionError } from "@/modules/inbound/infrastructure/inbound-receipts";
import { ingestInboundEmail } from "@/modules/inbound/infrastructure/inbound-pipeline";
import { readNoticeQueues } from "@/modules/inbound/infrastructure/notice-queue";
import { catchUpReceivedMail } from "@/modules/inbound/infrastructure/catch-up";
import { reconcileMailStorage } from "@/modules/mail-storage/infrastructure/storage-reconciliation";
import {
  attemptConnectionId,
  deliverAttempt,
  OutboundDeliveryError,
} from "@/modules/outbound/infrastructure/deliver-attempt";
import {
  ProviderConnectionError,
  resolveConnectionAdapter,
} from "@/modules/providers/infrastructure/provider-connections";
import { isProviderName } from "@/platform/email-providers/capabilities";
import { purgeMessageStorage } from "@/modules/mail-storage/infrastructure/purge-message-storage";
import {
  DeliveredMessageIdError,
  recordDeliveredMessageId,
} from "@/modules/outbound/infrastructure/delivered-message-id";
import { classifyInboundError } from "@/modules/inbound/application/inbound-error-classification";
import { purgeExpiredTrash } from "@/modules/mail-storage/infrastructure/trash-retention";
import { runScheduledBackup } from "@/modules/operations/infrastructure/scheduled-backup";
import { checkForUpdate } from "@/modules/operations/infrastructure/release-check";
import { deleteEndedSessions } from "@/platform/session/infrastructure/ended-sessions";
import { deleteFinishedJobs } from "@/platform/jobs/infrastructure/finished-jobs";
import { checkDeliveryStatuses } from "@/modules/outbound/infrastructure/delivery-status-checks";



async function processInboundReceipt(ctx: RequestContext, job: ClaimedJob) {
  const payload = parseJobPayload("mail.process_inbound_receipt", job.payload);
  const receipt = await findReceiptForProcessing(ctx, payload.receiptId);
  if (!receipt) {
    throw new WorkerJobError("PERMANENT", "INBOUND_RECEIPT_NOT_FOUND");
  }
  // Discarded: its domain stopped, or the mail predates it.
  if (receipt.status === "completed" || receipt.status === "discarded") return;
  if (receipt.source !== "webhook" && receipt.source !== "reconciliation") {
    throw new WorkerJobError("PERMANENT", "INBOUND_RECEIPT_SOURCE_INVALID");
  }

  if (!isProviderName(receipt.provider)) {
    throw new WorkerJobError("PERMANENT", "INBOUND_RECEIPT_PROVIDER_INVALID");
  }

  try {
    // Fetched through the connection that announced it, even if the domain
    // has moved to another one since.
    const { adapter } = await resolveConnectionAdapter(
      ctx,
      receipt.connectionId,
    );
    if (!adapter.receiving || adapter.provider !== receipt.provider) {
      throw new InboundIngestionError("PROVIDER_CANNOT_RECEIVE");
    }
    await ingestInboundEmail(ctx, {
      domainId: receipt.domainId,
      connectionId: receipt.connectionId,
      provider: receipt.provider,
      providerMessageId: receipt.providerEmailId,
      providerEventId: receipt.providerEventId ?? undefined,
      payloadHash: receipt.payloadHash ?? undefined,
      source: receipt.source,
      notice: {
        providerMessageId: receipt.providerEmailId,
        recipients: [],
        providerEventId: receipt.providerEventId ?? undefined,
      },
      receiving: adapter.receiving,
      correlationId: ctx.correlationId,
    });
  } catch (error) {
    throw classifyInboundError(error);
  }
}

/**
 * The look every minute. The next one is the retry, so a failure is logged
 * and the job ends; the hourly catch-up is the one that reports it.
 */
async function fetchRecentMail(ctx: RequestContext, domainId: string) {
  try {
    await catchUpReceivedMail(ctx, { domainId, recentOnly: true });
  } catch (error) {
    logPrivateError("mail_fetch_failed", { domainId, errorCode: classifyInboundError(error).code });
  }
}

async function catchUpDomain(ctx: RequestContext, job: ClaimedJob) {
  const payload = parseJobPayload("mail.catch_up_domain", job.payload);
  try {
    const { pollingOnly, recentOnly } = payload;
    if (recentOnly) {
      await fetchRecentMail(ctx, payload.domainId);
      return;
    }
    const results = await catchUpReceivedMail(ctx, { domainId: payload.domainId, pollingOnly });
    // A catch-up also reads the domain's notice queues (SES).
    if (!pollingOnly) await readNoticeQueues(ctx, { domainId: payload.domainId, correlationId: ctx.correlationId });
    if (results.some((result) => result.failed > 0)) {
      throw new WorkerJobError("TRANSIENT", "RECONCILIATION_ITEMS_FAILED");
    }
  } catch (error) {
    if (error instanceof WorkerJobError) throw error;
    throw classifyInboundError(error);
  }
}

export async function handleWorkerJob(ctx: RequestContext, job: ClaimedJob) {
  if (!isWorkerJobType(job.type)) {
    throw new WorkerJobError("PERMANENT", "UNKNOWN_JOB_TYPE");
  }

  try {
    if (job.type === "mail.process_inbound_receipt") {
      await processInboundReceipt(ctx, job);
      return;
    }
    if (job.type === "mail.send_message") {
      const payload = parseJobPayload("mail.send_message", job.payload);
      const connectionId = await attemptConnectionId(ctx, payload.deliveryAttemptId);
      if (!connectionId) {
        throw new WorkerJobError("PERMANENT", "SENDING_CONNECTION_NOT_FOUND");
      }
      let sending;
      try {
        ({ adapter: { sending } } = await resolveConnectionAdapter(
          ctx,
          connectionId,
        ));
      } catch (error) {
        if (error instanceof ProviderConnectionError) {
          throw new WorkerJobError("PERMANENT", "SENDING_CONNECTION_NOT_FOUND");
        }
        throw error;
      }
      if (!sending) {
        throw new WorkerJobError("PERMANENT", "PROVIDER_CANNOT_SEND");
      }
      try {
        await deliverAttempt(ctx, {
          deliveryAttemptId: payload.deliveryAttemptId,
          sending,
        });
      } catch (error) {
        if (error instanceof OutboundDeliveryError) {
          throw new WorkerJobError(error.category, error.code);
        }
        throw error;
      }
      return;
    }
    if (job.type === "mail.record_delivered_message_id") {
      const payload = parseJobPayload("mail.record_delivered_message_id", job.payload);
      const connectionId = await attemptConnectionId(ctx, payload.deliveryAttemptId);
      if (!connectionId) {
        throw new WorkerJobError("PERMANENT", "SENDING_CONNECTION_NOT_FOUND");
      }
      let sending;
      try {
        ({ adapter: { sending } } = await resolveConnectionAdapter(
          ctx,
          connectionId,
        ));
      } catch (error) {
        if (error instanceof ProviderConnectionError) {
          throw new WorkerJobError("PERMANENT", "SENDING_CONNECTION_NOT_FOUND");
        }
        throw error;
      }
      if (!sending) throw new WorkerJobError("PERMANENT", "PROVIDER_CANNOT_SEND");
      try {
        await recordDeliveredMessageId(ctx, {
          deliveryAttemptId: payload.deliveryAttemptId,
          sending,
        });
      } catch (error) {
        if (error instanceof DeliveredMessageIdError) {
          throw new WorkerJobError(error.retryable ? "TRANSIENT" : "PERMANENT", error.code);
        }
        throw error;
      }
      return;
    }
    if (job.type === "mail.purge_message_storage") {
      const payload = parseJobPayload(
        "mail.purge_message_storage",
        job.payload,
      );
      await purgeMessageStorage(ctx, {
        messageId: payload.messageId,
      });
      return;
    }
    if (job.type === "mail.read_notice_queue") {
      const payload = parseJobPayload("mail.read_notice_queue", job.payload);
      try {
        // A notice that failed comes back by itself: nothing to retry here.
        await readNoticeQueues(ctx, { domainId: payload.domainId, correlationId: ctx.correlationId });
      } catch (error) {
        throw classifyInboundError(error);
      }
      return;
    }
    if (job.type === "mail.catch_up_domain") {
      await catchUpDomain(ctx, job);
      return;
    }
    if (job.type === "push.notify_new_mail") {
      const payload = parseJobPayload("push.notify_new_mail", job.payload);
      await fanOutNewMail(ctx, {
        messageId: payload.messageId,
      });
      return;
    }
    if (job.type === "push.send_to_device") {
      const payload = parseJobPayload("push.send_to_device", job.payload);
      await sendNewMailToDevice(ctx, {
        deviceId: payload.deviceId,
        messageId: payload.messageId,
      });
      return;
    }
    if (job.type === "mail.complete_draft_send") {
      const payload = parseJobPayload("mail.complete_draft_send", job.payload);
      await completeDraftSend(ctx, {
        draftId: payload.draftId,
      });
      return;
    }
    if (job.type === "mail.check_draft_attachment") {
      const payload = parseJobPayload("mail.check_draft_attachment", job.payload);
      await checkDraftAttachment(ctx, {
        attachmentId: payload.attachmentId,
      });
      return;
    }
    if (job.type === "domains.check_authentication") {
      const payload = parseJobPayload("domains.check_authentication", job.payload);
      try {
        await checkDomainAuthentication(ctx, payload.domainId);
      } catch (error) {
        // Archived or deleted since it was scheduled: nothing to check.
        if (!(error instanceof DomainAuthenticationError)) throw error;
      }
      return;
    }
    if (job.type === "domains.check_verification") {
      const payload = parseJobPayload("domains.check_verification", job.payload);
      await checkDomainVerification(ctx, payload.domainId);
      return;
    }
    if (job.type === "mail.assess_attachment_risks") {
      const payload = parseJobPayload("mail.assess_attachment_risks", job.payload);
      await assessUncheckedAttachments(ctx, { limit: payload.limit });
      return;
    }
    if (job.type === "mail.forward_message") {
      const payload = parseJobPayload("mail.forward_message", job.payload);
      await forwardMessage(ctx, {
        messageId: payload.messageId,
        ruleId: payload.ruleId,
      });
      return;
    }
    if (job.type === "mail.delete_draft_attachment_object") {
      const payload = parseJobPayload("mail.delete_draft_attachment_object", job.payload);
      await deleteDetachedDraftAttachment(ctx, {
        attachmentId: payload.attachmentId,
      });
      return;
    }
    if (job.type === "mail.purge_expired_trash") {
      parseJobPayload("mail.purge_expired_trash", job.payload);
      await purgeExpiredTrash(ctx);
      return;
    }
    if (job.type === "operations.backup") {
      const payload = parseJobPayload("operations.backup", job.payload);
      await runScheduledBackup(ctx, payload.trigger);
      return;
    }
    if (job.type === "operations.check_for_update") {
      parseJobPayload("operations.check_for_update", job.payload);
      await checkForUpdate(ctx);
      return;
    }
    if (job.type === "sessions.cleanup") {
      parseJobPayload("sessions.cleanup", job.payload);
      await deleteEndedSessions(ctx);
      return;
    }
    if (job.type === "jobs.cleanup") {
      parseJobPayload("jobs.cleanup", job.payload);
      await deleteFinishedJobs(ctx);
      return;
    }
    if (job.type === "mail.check_delivery_statuses") {
      parseJobPayload("mail.check_delivery_statuses", job.payload);
      await checkDeliveryStatuses(ctx);
      return;
    }
    const payload = parseJobPayload("mail.reconcile_storage", job.payload);
    const result = await reconcileMailStorage(ctx, {
      repairOrphans: payload.repairOrphans,
      mode: payload.mode,
      limit: payload.limit,
    });
    if (
      result.missing > 0 ||
      result.checksumMismatch > 0 ||
      result.unexplainedOrphans > 0
    ) {
      throw new WorkerJobError("TRANSIENT", "STORAGE_RECONCILIATION_DRIFT");
    }
  } catch (error) {
    if (error instanceof WorkerJobError) throw error;
    if (error instanceof ZodError) {
      throw new WorkerJobError("PERMANENT", "INVALID_JOB_PAYLOAD");
    }
    // The job records only a generic code; the log says what really failed.
    logPrivateError("worker_job_handler_error", {
      jobId: job.id,
      jobType: job.type,
      correlationId: ctx.correlationId,
      error: describeErrorForLog(error),
    });
    throw new WorkerJobError("TRANSIENT", "JOB_HANDLER_FAILED");
  }
}
