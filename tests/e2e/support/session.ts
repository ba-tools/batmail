import type { BrowserContext } from "@playwright/test";
import { E2E_ACCESS_KEY } from "./environment";

/**
 * Signs the browser in the way a person does: the access key goes to
 * POST /api/session from the app's own origin, with the CSRF cookie echoed.
 */
export async function signIn(context: BrowserContext, baseURL: string) {
  const csrf = "e2e-csrf-token-0123456789";
  await context.addCookies([{ name: "batmail_csrf", value: csrf, url: baseURL, sameSite: "Lax" }]);
  const response = await context.request.post(new URL("/api/session", baseURL).toString(), {
    headers: { Origin: new URL(baseURL).origin, "X-CSRF-Token": csrf, "Content-Type": "application/json" },
    data: { accessKey: E2E_ACCESS_KEY },
    // The server may close an idle connection just as it is used again.
    maxRetries: 2,
  });
  if (response.status() !== 204) {
    throw new Error(`Sign-in failed with ${response.status()}`);
  }
}
