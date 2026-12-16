import {
  scrubForPrivateLogging,
  scrubSensitiveString,
} from "@/platform/telemetry/telemetry-privacy";

export function classifyError(error: unknown): Record<string, unknown> {
  if (!error || typeof error !== "object") {
    return { type: typeof error };
  }

  const candidate = error as {
    name?: unknown;
    code?: unknown;
    status?: unknown;
    statusCode?: unknown;
  };
  return scrubForPrivateLogging({
    name: typeof candidate.name === "string" ? candidate.name : "Error",
    code:
      typeof candidate.code === "string" ||
      typeof candidate.code === "number"
        ? candidate.code
        : undefined,
    status:
      typeof candidate.status === "number"
        ? candidate.status
        : typeof candidate.statusCode === "number"
          ? candidate.statusCode
          : undefined,
  });
}

export function logPrivateError(
  event: string,
  context: Record<string, unknown> = {},
) {
  console.error(
    scrubSensitiveString(event),
    scrubForPrivateLogging(context),
  );
}
