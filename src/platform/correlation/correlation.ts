import crypto from "node:crypto";
import type { NextRequest, NextResponse } from "next/server";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const requestCorrelationIds = new WeakMap<NextRequest, string>();

export function requestCorrelationId(request: NextRequest): string {
  const existing = requestCorrelationIds.get(request);
  if (existing) return existing;

  const supplied = request.headers.get("x-correlation-id")?.trim();
  const correlationId = supplied && UUID_PATTERN.test(supplied)
    ? supplied.toLowerCase()
    : crypto.randomUUID();
  requestCorrelationIds.set(request, correlationId);
  return correlationId;
}

export function withCorrelationId<T extends NextResponse>(
  response: T,
  correlationId: string,
): T {
  response.headers.set("X-Correlation-ID", correlationId);
  return response;
}
