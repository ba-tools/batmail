// The webhook address (WEBHOOK_BASE_URL): a separate public hostname that
// serves only the signed provider webhook paths.

export type WebhookAddressProblem = "MISSING" | "NOT_HTTPS" | "SAME_AS_APP" | "HAS_PATH" | "INVALID";

/** Why this address can't be given to providers, or null if it can. */
export function webhookAddressProblem(webhookBaseUrl: string | undefined, appUrl: string | undefined) {
  if (!webhookBaseUrl?.trim()) return "MISSING" satisfies WebhookAddressProblem;
  let parsed: URL;
  try {
    parsed = new URL(webhookBaseUrl);
  } catch {
    return "INVALID" satisfies WebhookAddressProblem;
  }
  if (parsed.protocol !== "https:") return "NOT_HTTPS" satisfies WebhookAddressProblem;
  if (parsed.pathname !== "/" || parsed.search || parsed.hash || parsed.username || parsed.password) {
    return "HAS_PATH" satisfies WebhookAddressProblem;
  }
  if (appUrl) {
    try {
      if (new URL(appUrl).hostname === parsed.hostname) return "SAME_AS_APP" satisfies WebhookAddressProblem;
    } catch {
      // A malformed APP_URL is refused at startup.
    }
  }
  return null;
}
