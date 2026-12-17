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

/** A database rule's name (`…_check`, `…_fkey`, `…_key`, `…_pkey`): schema, never data. */
const RULE_NAME = /\b[a-z][a-z0-9_]*_(?:check|fkey|pkey|key)\b/;
const MAX_FRAMES = 3;

function codeFrames(stack: string | undefined): string[] {
  if (!stack) return [];
  return stack
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("at "))
    .flatMap((line) => {
      const match = /^at (?:(.+?) \()?(?:file:\/\/)?[^\s()]*?\/(src\/[^\s()]+?)\)?$/.exec(line);
      if (!match) return [];
      return [match[1] ? `${match[1]} (${match[2]})` : match[2]];
    })
    .slice(0, MAX_FRAMES);
}

/**
 * Enough to find where an unexpected error came from without its text,
 * which can hold mail data: its kind and code, the database rule it broke,
 * and the first places in our own code it passed through.
 */
export function describeErrorForLog(error: unknown): Record<string, unknown> {
  const described: Record<string, unknown> = { ...classifyError(error) };
  if (!(error instanceof Error)) return described;
  let meta = "";
  try {
    meta = JSON.stringify((error as { meta?: unknown }).meta ?? {});
  } catch {
    // Unreadable meta: the rest still says enough.
  }
  const rule = RULE_NAME.exec(scrubSensitiveString(`${error.message} ${meta}`))?.[0];
  if (rule) described.rule = rule;
  const at = codeFrames(error.stack);
  if (at.length > 0) described.at = at;
  return scrubForPrivateLogging(described) as Record<string, unknown>;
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
