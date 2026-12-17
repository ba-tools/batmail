import os from "node:os";
import { ListBucketsCommand } from "@aws-sdk/client-s3";
import { getWorkerEnvironment } from "@/platform/config/worker-environment";
import { connectWithLogin } from "@/platform/config/database-environment";
import { getScannerEnvironment } from "@/platform/config/scanner-environment";
import { getVaultEnvironment } from "@/platform/config/vault-environment";
import { checkDatabase, disconnectDatabase } from "@/platform/db";
import { s3 } from "@/platform/storage/s3";
import { logPrivateError } from "@/platform/telemetry/safe-logging";
import { startWorkerHealthServer, type WorkerHealthState } from "@/platform/worker/health";
import { runWorkerRuntime } from "@/platform/worker/runtime";
import crypto from "node:crypto";
import { workerContext } from "@/platform/context";
import {
  enqueueCatchUpJobs,
  scheduleAttachmentRiskChecks,
  scheduleDomainAuthenticationChecks,
  scheduleDropBoxPolls,
  scheduleMailFetches,
  scheduleNoticeQueueReads,
  scheduleStorageVerificationJobs,
  scheduleVerificationChecks,
} from "@/modules/maintenance/infrastructure/reconciliation-scheduler";
import { scheduleDeliveredMessageIdLookUps } from "@/modules/outbound/infrastructure/delivered-message-id";
import { scheduleTrashRetentionPurge } from "@/modules/mail-storage/infrastructure/trash-retention";
import { handleWorkerJob } from "@/worker/handlers";
import { scheduleDailyBackup } from "@/modules/operations/infrastructure/scheduled-backup";
import { scheduleUpdateCheck } from "@/modules/operations/infrastructure/release-check";
import { scheduleSessionCleanup } from "@/platform/session/infrastructure/ended-sessions";
import { scheduleJobCleanup } from "@/platform/jobs/infrastructure/finished-jobs";
import { scheduleKeyChecks } from "@/modules/providers/infrastructure/key-checks";
import { scheduleLiveDnsChecks } from "@/modules/domains/infrastructure/live-dns-check";
import { scheduleDeliveryStatusChecks } from "@/modules/outbound/infrastructure/delivery-status-checks";
import { checkConfiguredScanner } from "@/modules/attachments/infrastructure/attachment-security";
import {
  captureWorkerException,
  flushWorkerTelemetry,
  initializeWorkerTelemetry,
} from "@/platform/telemetry/worker-telemetry";

async function main() {
  const environment = getWorkerEnvironment();
  // Every query from here on runs as the worker's own login, never the web's.
  connectWithLogin(environment.databaseUrl);
  initializeWorkerTelemetry({
    dsn: environment.sentryDsn,
    production: environment.nodeEnv === "production",
  });
  getVaultEnvironment();
  getScannerEnvironment();
  const state: WorkerHealthState = {
    startedAt: new Date(),
    lastPollAt: null,
    stopping: false,
  };
  const controller = new AbortController();
  const workerId =
    environment.workerId ??
    `${os.hostname()}:${process.pid}`;
  let server: Awaited<ReturnType<typeof startWorkerHealthServer>> | undefined;
  try {
    server = await startWorkerHealthServer({
      host: environment.host,
      port: environment.port,
      state,
      // A dead scanner makes the worker not ready: attachments
      // would wait unnoticed otherwise.
      readinessCheck: async () => {
        await Promise.all([
          checkDatabase(),
          s3.send(new ListBucketsCommand({})),
          checkConfiguredScanner(),
        ]);
      },
      readinessMaxStalenessMs: Math.max(
        10_000,
        environment.pollIntervalMs * 5,
      ),
    });

    const stop = () => {
      if (state.stopping) return;
      state.stopping = true;
      controller.abort();
      server?.close();
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);

    console.log("worker_started", {
      workerId,
      host: environment.host,
      port: environment.port,
      concurrency: environment.concurrency,
    });

    const ctx = workerContext(crypto.randomUUID(), "startup");
    const startupReconciliationJobs =
      await enqueueCatchUpJobs(ctx, {
        idempotencyScope: `startup:${state.startedAt.toISOString()}`,
        now: state.startedAt,
      });
    console.log("worker_startup_reconciliation_queued", {
      domainCount: startupReconciliationJobs,
    });

    await runWorkerRuntime({
      workerId,
      handleJob: handleWorkerJob,
      maintenanceTasks: [
        scheduleStorageVerificationJobs,
        scheduleAttachmentRiskChecks,
        scheduleDomainAuthenticationChecks,
        scheduleDropBoxPolls,
        scheduleDeliveredMessageIdLookUps,
        (taskCtx) => scheduleTrashRetentionPurge(taskCtx),
        scheduleDailyBackup,
        (taskCtx) => scheduleUpdateCheck(taskCtx),
        (taskCtx) => scheduleSessionCleanup(taskCtx),
        (taskCtx) => scheduleJobCleanup(taskCtx),
        (taskCtx) => scheduleKeyChecks(taskCtx),
        (taskCtx) => scheduleLiveDnsChecks(taskCtx),
      ],
      noticeQueueTasks: [
        (taskCtx) => scheduleNoticeQueueReads(taskCtx, environment.noticeQueueIntervalMs),
        (taskCtx) => scheduleMailFetches(taskCtx, environment.noticeQueueIntervalMs),
        (taskCtx) => scheduleVerificationChecks(taskCtx),
        (taskCtx) => scheduleDeliveryStatusChecks(taskCtx, environment.noticeQueueIntervalMs),
      ],
      pollIntervalMs: environment.pollIntervalMs,
      leaseMs: environment.leaseMs,
      concurrency: environment.concurrency,
      reconciliationIntervalMs:
        environment.reconciliationIntervalMs,
      noticeQueueIntervalMs: environment.noticeQueueIntervalMs,
      state,
      signal: controller.signal,
    });
  } catch (error) {
    logPrivateError("worker_runtime_failed", {
      errorType: error instanceof Error ? error.name : typeof error,
    });
    captureWorkerException(error);
    process.exitCode = 1;
  } finally {
    state.stopping = true;
    server?.close();
    await disconnectDatabase();
    await flushWorkerTelemetry();
  }
}

void main();
