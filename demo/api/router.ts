// Answers one call to Batmail's API from the demo's data. Used in the browser
// by install.ts, and by the screenshot test through Playwright.

import { adminRoutes } from "./admin";
import { mailRoutes } from "./mail";
import { type Call, type Reply } from "./reply";
import { settingsRoutes } from "./settings";

export type { Reply } from "./reply";

const routes = [mailRoutes, adminRoutes, settingsRoutes];

export function answer(method: string, url: URL, bodyText: string | null): Reply {
  let body: Record<string, unknown> | null = null;
  if (bodyText) {
    try {
      body = JSON.parse(bodyText) as Record<string, unknown>;
    } catch {
      body = null;
    }
  }
  const parts = url.pathname
    .replace(/^\/api\//, "")
    .split("/")
    .filter(Boolean)
    .map(decodeURIComponent);
  const call: Call = { method: method.toUpperCase(), url, body, parts };
  for (const route of routes) {
    const reply = route(call);
    if (reply) return reply;
  }
  return { status: 404, body: { error: "Not in the demo" } };
}
