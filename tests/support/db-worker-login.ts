// Database suites: everything the worker does runs as the worker's own login.
//
// These are the functions the worker process calls (src/worker/handlers.ts,
// src/worker/main.ts and the job runtime). Wrapped here, every query made
// under them, however deep, uses batmail_worker; the rest of the app's code
// uses batmail_web and the tests' own setup the owner (see db-logins.ts).
// tests/config/worker-entry-points.test.ts keeps the list in step with the
// worker's imports.
import { vi } from "vitest";

async function workerSide<T extends Record<string, unknown>>(original: T, names: readonly string[]) {
  const { asWorker } = await import("./db-logins");
  const wrapped: Record<string, unknown> = { ...original };
  for (const name of names) {
    const run = original[name];
    if (typeof run !== "function") throw new Error(`${name} is not a function of its module`);
    wrapped[name] = (...args: unknown[]) => asWorker(() => (run as (...a: unknown[]) => unknown)(...args));
  }
  return wrapped as T;
}

vi.mock("@/worker/handlers", async (original) => workerSide(await original(), ["handleWorkerJob"]));
vi.mock("@/platform/jobs/infrastructure/job-queue", async (original) =>
  workerSide(await original(), [
    "claimJob",
    "completeJob",
    "deadLetterExhaustedJobs",
    "failJob",
    "renewJobLease",
  ]),
);
vi.mock("@/platform/jobs/infrastructure/outbox-relay", async (original) =>
  workerSide(await original(), [
    "claimOutboxEvent",
    "deadLetterExhaustedOutboxEvents",
    "failOutboxEvent",
    "publishOutboxEvent",
  ]),
);
vi.mock("@/modules/attachments/infrastructure/attachment-risk-sweep", async (original) =>
  workerSide(await original(), [
    "assessUncheckedAttachments",
  ]),
);
vi.mock("@/modules/domains/infrastructure/domain-authentication", async (original) =>
  workerSide(await original(), [
    "checkDomainAuthentication",
  ]),
);
vi.mock("@/modules/domains/infrastructure/verification-check", async (original) =>
  workerSide(await original(), [
    "checkDomainVerification",
  ]),
);
vi.mock("@/modules/drafts/infrastructure/draft-attachments", async (original) =>
  workerSide(await original(), [
    "checkDraftAttachment",
    "deleteDetachedDraftAttachment",
  ]),
);
vi.mock("@/modules/drafts/infrastructure/draft-service", async (original) =>
  workerSide(await original(), [
    "completeDraftSend",
  ]),
);
vi.mock("@/platform/jobs/infrastructure/finished-jobs", async (original) =>
  workerSide(await original(), [
    "deleteFinishedJobs",
    "scheduleJobCleanup",
  ]),
);
vi.mock("@/modules/outbound/infrastructure/delivery-status-checks", async (original) =>
  workerSide(await original(), [
    "checkDeliveryStatuses",
    "scheduleDeliveryStatusChecks",
  ]),
);
vi.mock("@/platform/health/infrastructure/health-signals", async (original) =>
  workerSide(await original(), [
    "recordHealthy",
    "recordUnhealthy",
  ]),
);
vi.mock("@/modules/providers/infrastructure/key-checks", async (original) =>
  workerSide(await original(), [
    "checkProviderKeys",
    "scheduleKeyChecks",
  ]),
);
vi.mock("@/modules/domains/infrastructure/live-dns-check", async (original) =>
  workerSide(await original(), [
    "checkLiveDns",
    "scheduleLiveDnsChecks",
  ]),
);
vi.mock("@/modules/inbound/infrastructure/catch-up", async (original) =>
  workerSide(await original(), [
    "catchUpReceivedMail",
  ]),
);
vi.mock("@/modules/inbound/infrastructure/inbound-pipeline", async (original) =>
  workerSide(await original(), [
    "ingestInboundEmail",
  ]),
);
vi.mock("@/modules/inbound/infrastructure/inbound-receipts", async (original) =>
  workerSide(await original(), [
    "findReceiptForProcessing",
  ]),
);
vi.mock("@/modules/inbound/infrastructure/notice-queue", async (original) =>
  workerSide(await original(), [
    "readNoticeQueues",
  ]),
);
vi.mock("@/modules/mail-storage/infrastructure/purge-message-storage", async (original) =>
  workerSide(await original(), [
    "purgeMessageStorage",
  ]),
);
vi.mock("@/modules/mail-storage/infrastructure/storage-reconciliation", async (original) =>
  workerSide(await original(), [
    "reconcileMailStorage",
  ]),
);
vi.mock("@/modules/mail-storage/infrastructure/trash-retention", async (original) =>
  workerSide(await original(), [
    "purgeExpiredTrash",
    "scheduleTrashRetentionPurge",
  ]),
);
vi.mock("@/modules/maintenance/infrastructure/reconciliation-scheduler", async (original) =>
  workerSide(await original(), [
    "enqueueCatchUpJobs",
    "scheduleAttachmentRiskChecks",
    "scheduleDomainAuthenticationChecks",
    "scheduleDropBoxPolls",
    "scheduleMailFetches",
    "scheduleNoticeQueueReads",
    "scheduleStorageVerificationJobs",
    "scheduleVerificationChecks",
  ]),
);
vi.mock("@/modules/notifications/infrastructure/push-notifier", async (original) =>
  workerSide(await original(), [
    "fanOutNewMail",
    "sendNewMailToDevice",
  ]),
);
vi.mock("@/modules/operations/infrastructure/release-check", async (original) =>
  workerSide(await original(), [
    "checkForUpdate",
    "scheduleUpdateCheck",
  ]),
);
vi.mock("@/modules/operations/infrastructure/scheduled-backup", async (original) =>
  workerSide(await original(), [
    "runScheduledBackup",
    "scheduleDailyBackup",
  ]),
);
vi.mock("@/modules/outbound/infrastructure/deliver-attempt", async (original) =>
  workerSide(await original(), [
    "attemptConnectionId",
    "deliverAttempt",
  ]),
);
vi.mock("@/modules/outbound/infrastructure/delivered-message-id", async (original) =>
  workerSide(await original(), [
    "recordDeliveredMessageId",
    "scheduleDeliveredMessageIdLookUps",
  ]),
);
vi.mock("@/modules/providers/infrastructure/provider-connections", async (original) =>
  workerSide(await original(), [
    "resolveConnectionAdapter",
  ]),
);
vi.mock("@/modules/routing/infrastructure/forward-message", async (original) =>
  workerSide(await original(), [
    "forwardMessage",
  ]),
);
vi.mock("@/platform/session/infrastructure/ended-sessions", async (original) =>
  workerSide(await original(), [
    "deleteEndedSessions",
    "scheduleSessionCleanup",
  ]),
);

