import { NextResponse, type NextRequest } from "next/server";
import { recordAuditEvent } from "@/platform/audit";
import { systemContext } from "@/platform/context";
import { requestCorrelationId } from "@/platform/correlation/correlation";
import { classifyError, logPrivateError } from "@/platform/telemetry/safe-logging";
import { RefusalThrottle } from "./domain/refusal-throttle";
import type { RequestGuardResult } from "./domain/request-guard";
import { clientAddress } from "./request-checks";

/** A request Batmail turned away before it changed anything. */
export type RefusedAttempt = "wrong-key" | "rate-limited" | "cross-site" | "csrf";

const AUDIT: Record<RefusedAttempt, { action: string; targetType: string; reasonCode: string }> = {
  "wrong-key": { action: "session.sign_in.wrong_key", targetType: "session", reasonCode: "WRONG_KEY" },
  "rate-limited": { action: "session.sign_in.rate_limited", targetType: "session", reasonCode: "RATE_LIMITED" },
  "cross-site": { action: "security.request_refused", targetType: "request", reasonCode: "CROSS_SITE" },
  csrf: { action: "security.request_refused", targetType: "request", reasonCode: "CSRF" },
};

// One throttle per process, shared by the proxy and the routes.
const globalForRefusals = globalThis as unknown as { batmailRefusalThrottle?: RefusalThrottle };

function throttle() {
  globalForRefusals.batmailRefusalThrottle ??= new RefusalThrottle();
  return globalForRefusals.batmailRefusalThrottle;
}

/**
 * Writes a refused attempt to the audit log as a scrubbed security event:
 * what was refused and why, never the key that was tried, the address it
 * came from, the page it asked for or anything it sent. Throttled (see
 * RefusalThrottle). Never throws: a refusal stands even when it can't be
 * written down. Resolves to whether a row was written.
 */
export async function recordRefusedAttempt(input: {
  kind: RefusedAttempt;
  client: string;
  correlationId?: string;
  now?: Date;
}): Promise<boolean> {
  const now = input.now ?? new Date();
  if (!throttle().shouldRecord(AUDIT[input.kind].reasonCode, input.client, now.getTime())) return false;
  const { action, targetType, reasonCode } = AUDIT[input.kind];
  try {
    await recordAuditEvent(systemContext("browser", input.correlationId), {
      action,
      targetType,
      result: "DENIED",
      reasonCode,
      recovery: { reversible: false },
    });
    return true;
  } catch (error) {
    logPrivateError("refused_attempt_audit_failed", classifyError(error));
    return false;
  }
}

/** The 403 for a state-changing request that failed the cross-site checks, recorded. */
export async function refuseCrossSiteRequest(
  request: NextRequest,
  guard: Extract<RequestGuardResult, { allowed: false }>,
) {
  await recordRefusedAttempt({
    kind: guard.reason,
    client: clientAddress(request),
    correlationId: requestCorrelationId(request),
  });
  return NextResponse.json(
    { error: "Cross-site request refused", code: guard.reason === "csrf" ? "CSRF" : "CROSS_SITE" },
    { status: 403 },
  );
}

/** For tests: forget what has been written this window. */
export function resetRefusalThrottle() {
  globalForRefusals.batmailRefusalThrottle = undefined;
}
