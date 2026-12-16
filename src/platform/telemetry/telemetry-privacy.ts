import type {
  Breadcrumb,
  Event,
  Log,
} from "@sentry/nextjs";

const REDACTED = "[REDACTED]";
const REDACTED_EMAIL = "[REDACTED_EMAIL]";

const SENSITIVE_KEYS = new Set([
  "authorization",
  "cookie",
  "cookies",
  "setcookie",
  "password",
  "passwd",
  "secret",
  "webhooksecret",
  "apikey",
  "accesskey",
  "secretkey",
  "token",
  "accesstoken",
  "refreshtoken",
  "credential",
  "credentials",
  "body",
  "html",
  "text",
  "subject",
  "raw",
  "header",
  "headers",
  "attachment",
  "attachments",
  "from",
  "fromaddress",
  "to",
  "toaddresses",
  "cc",
  "ccaddresses",
  "bcc",
  "bccaddresses",
  "email",
  "emailaddress",
  "useremail",
  "message",
]);

function normalizedKey(key: string): string {
  return key.replace(/[^a-z0-9]/gi, "").toLowerCase();
}

function stripUrlQuery(value: string): string {
  return value
    .replace(
      /https?:\/\/[^\s)"']+/gi,
      (url) => {
        try {
          const parsed = new URL(url);
          parsed.search = "";
          parsed.hash = "";
          return parsed.toString();
        } catch {
          return url.split(/[?#]/, 1)[0];
        }
      },
    )
    .replace(/(\/[^\s?"']+)\?[^\s)"']+/g, "$1");
}

export function scrubSensitiveString(value: string): string {
  const withoutQueries = stripUrlQuery(value);
  return withoutQueries
    .replace(
      /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi,
      REDACTED_EMAIL,
    )
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, REDACTED)
    .replace(/\b(?:re|whsec|bat)_[A-Za-z0-9_-]{6,}\b/g, REDACTED)
    .replace(
      /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
      REDACTED,
    );
}

function scrubUnknown(
  value: unknown,
  key?: string,
  seen = new WeakSet<object>(),
  depth = 0,
): unknown {
  if (key && SENSITIVE_KEYS.has(normalizedKey(key))) return REDACTED;
  if (typeof value === "string") return scrubSensitiveString(value);
  if (
    value === null ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "undefined"
  ) {
    return value;
  }
  if (depth >= 8) return "[TRUNCATED]";
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return {
      name: scrubSensitiveString(value.name),
      message: scrubSensitiveString(value.message),
    };
  }
  if (typeof value !== "object") return String(value);
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) =>
      scrubUnknown(item, undefined, seen, depth + 1),
    );
  }

  const scrubbed: Record<string, unknown> = {};
  for (const [childKey, childValue] of Object.entries(value)) {
    scrubbed[childKey] = scrubUnknown(
      childValue,
      childKey,
      seen,
      depth + 1,
    );
  }
  return scrubbed;
}

export function scrubForPrivateLogging(
  value: Record<string, unknown>,
): Record<string, unknown> {
  return scrubUnknown(value) as Record<string, unknown>;
}

function sanitizedRequest(request: Event["request"]): Event["request"] {
  if (!request) return undefined;
  return {
    method: request.method,
    url: request.url ? scrubSensitiveString(request.url) : undefined,
  };
}

export function scrubSentryEvent<T extends Event>(event: T): T {
  const eventWithSpans = event as Event & {
    spans?: Array<Record<string, unknown>>;
  };
  const safeEvent = {
    ...event,
    user: undefined,
    server_name: undefined,
    request: sanitizedRequest(event.request),
    extra: undefined,
    logentry: undefined,
    contexts: event.contexts?.trace
      ? { trace: event.contexts.trace }
      : undefined,
    exception: event.exception
      ? {
          ...event.exception,
          values: event.exception.values?.map((exception) => ({
            ...exception,
            value: REDACTED,
            mechanism: exception.mechanism
              ? {
                  type: exception.mechanism.type,
                  handled: exception.mechanism.handled,
                  synthetic: exception.mechanism.synthetic,
                }
              : undefined,
            stacktrace: exception.stacktrace
              ? {
                  ...exception.stacktrace,
                  frames: exception.stacktrace.frames?.map((frame) => ({
                    ...frame,
                    vars: undefined,
                  })),
                }
              : undefined,
          })),
        }
      : undefined,
    spans: eventWithSpans.spans?.map((span) => ({
      ...span,
      data: undefined,
      description: undefined,
    })),
  };
  return scrubUnknown(safeEvent) as T;
}

export function scrubSentryBreadcrumb(
  breadcrumb: Breadcrumb,
): Breadcrumb {
  return scrubUnknown(breadcrumb) as Breadcrumb;
}

export function scrubSentryLog(log: Log): Log {
  return {
    ...log,
    message: REDACTED as Log["message"],
    attributes: log.attributes
      ? scrubForPrivateLogging(log.attributes)
      : undefined,
  };
}

export const sentryPrivacyOptions = {
  sendDefaultPii: false,
  beforeSend: scrubSentryEvent,
  beforeSendTransaction: scrubSentryEvent,
  beforeBreadcrumb: scrubSentryBreadcrumb,
  beforeSendLog: scrubSentryLog,
} as const;
