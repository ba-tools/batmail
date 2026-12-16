import { WorkerJobError } from "@/platform/jobs/domain/job-contracts";
import { InboundIngestionError } from "@/modules/inbound/infrastructure/inbound-receipts";
import { RawEmailError } from "@/modules/inbound/domain/raw-email";
import { ProviderConnectionError } from "@/modules/providers";
import { MailProviderError } from "@/platform/email-providers/mail-provider";

const RECEIPT_BUSY_RETRY_MS = 5 * 60_000;

/** Whether an inbound failure can succeed on a retry, and when. */
export function classifyInboundError(error: unknown): WorkerJobError {
  if (error instanceof WorkerJobError) return error;
  if (error instanceof RawEmailError) {
    return new WorkerJobError("PERMANENT", error.code);
  }
  if (error instanceof ProviderConnectionError) {
    return new WorkerJobError("PERMANENT", "PROVIDER_CONNECTION_UNAVAILABLE");
  }
  if (error instanceof MailProviderError) {
    return new WorkerJobError(
      error.retryable ? "TRANSIENT" : "PERMANENT",
      error.code,
    );
  }
  if (!(error instanceof InboundIngestionError)) {
    return new WorkerJobError("TRANSIENT", "INBOUND_PROCESSING_FAILED");
  }

  if (
    [
      "PROVIDER_EVENT_CONFLICT",
      "REPLAY_PAYLOAD_MISMATCH",
      "PROVIDER_EMAIL_ID_MISMATCH",
      "DOMAIN_NOT_FOUND",
      "RAW_SOURCE_TOO_LARGE",
      "RAW_SOURCE_CHANGED",
      "PROVIDER_CANNOT_RECEIVE",
      // Its domain was archived or deleted while it was being stored.
      "MESSAGE_PURGED",
    ].includes(error.code)
  ) {
    return new WorkerJobError("PERMANENT", error.code);
  }
  if (error.code === "IDENTICAL_COPY_IN_PROGRESS") {
    // Join the copy once it is committed: soon.
    return new WorkerJobError("TRANSIENT", error.code, 15_000);
  }
  if (error.code === "INGESTION_ALREADY_PROCESSING") {
    return new WorkerJobError("TRANSIENT", error.code, RECEIPT_BUSY_RETRY_MS);
  }
  return new WorkerJobError("TRANSIENT", error.code);
}
