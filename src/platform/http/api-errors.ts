import { NextResponse } from "next/server";
import { classifyError, logPrivateError } from "@/platform/telemetry/safe-logging";

export function internalErrorResponse(
  event: string,
  error: unknown,
  context: Record<string, unknown> = {},
) {
  logPrivateError(event, {
    ...context,
    error: classifyError(error),
  });
  return NextResponse.json(
    { error: "Internal server error" },
    { status: 500 },
  );
}

export function providerErrorResponse(
  event: string,
  error: unknown,
  context: Record<string, unknown> = {},
) {
  logPrivateError(event, {
    ...context,
    error: classifyError(error),
  });
  return NextResponse.json(
    { error: "Provider request failed" },
    { status: 502 },
  );
}
