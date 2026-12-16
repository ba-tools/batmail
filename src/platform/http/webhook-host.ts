// The public webhook address (WEBHOOK_BASE_URL) is its own hostname. It
// serves the signed provider notification paths and nothing else: no pages,
// no other API, no assets. The app itself stays on APP_URL, which may be
// reachable only on a private network.

const SIGNED_WEBHOOK_PATH =
  /^\/api\/webhooks\/(?:resend|cloudflare)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True only for the exact path a provider posts a signed notice to. */
export function isSignedWebhookPath(pathname: string): boolean {
  return SIGNED_WEBHOOK_PATH.test(pathname);
}

function hostnameOf(value: string | undefined | null): string | null {
  if (!value) return null;
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * The hostname that serves only webhooks, or null when there is none: no
 * WEBHOOK_BASE_URL, or one on APP_URL's own hostname (then the app's own
 * rules apply).
 */
export function webhookOnlyHostname(environment: {
  APP_URL?: string;
  WEBHOOK_BASE_URL?: string;
}): string | null {
  const webhook = hostnameOf(environment.WEBHOOK_BASE_URL);
  if (!webhook) return null;
  if (webhook === hostnameOf(environment.APP_URL)) return null;
  return webhook;
}

/** A Host or X-Forwarded-Host value without its port, lower-cased. */
function headerHostnames(value: string | null): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
    .map((host) => {
      if (host.startsWith("[")) return host.slice(0, host.indexOf("]") + 1);
      const colon = host.lastIndexOf(":");
      return colon === -1 ? host : host.slice(0, colon);
    });
}

export type WebhookHostDecision = "not-webhook-host" | "allow" | "refuse";

/**
 * Decides a request against the webhook-only hostname. A request is on that
 * hostname when its Host or any X-Forwarded-Host names it (a proxy in front
 * may keep either). There it passes only as a POST to a signed webhook path.
 */
export function decideWebhookHost(input: {
  webhookHostname: string | null;
  method: string;
  pathname: string;
  host: string | null;
  forwardedHost: string | null;
}): WebhookHostDecision {
  if (!input.webhookHostname) return "not-webhook-host";
  const names = [...headerHostnames(input.host), ...headerHostnames(input.forwardedHost)];
  if (!names.includes(input.webhookHostname)) return "not-webhook-host";
  if (input.method.toUpperCase() !== "POST") return "refuse";
  return isSignedWebhookPath(input.pathname) ? "allow" : "refuse";
}
