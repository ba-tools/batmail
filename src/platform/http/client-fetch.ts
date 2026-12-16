import { CSRF_COOKIE, CSRF_HEADER } from "@/platform/session/cookies";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** The CSRF cookie's value, for the header every state-changing request echoes. */
export function csrfToken(): string | null {
  if (typeof document === "undefined") return null;
  for (const part of document.cookie.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === CSRF_COOKIE) return decodeURIComponent(rest.join("="));
  }
  return null;
}

/** Headers to add to a request made outside apiFetch (an upload with progress). */
export function csrfHeaders(): Record<string, string> {
  const token = csrfToken();
  return token ? { [CSRF_HEADER]: token } : {};
}

/**
 * fetch for the app's own API: same origin, and state-changing requests carry
 * the CSRF header.
 */
export function apiFetch(input: string, init?: RequestInit): Promise<Response> {
  const method = (init?.method ?? "GET").toUpperCase();
  if (SAFE_METHODS.has(method)) return fetch(input, { credentials: "same-origin", ...init });
  const headers = new Headers(init?.headers);
  const token = csrfToken();
  if (token && !headers.has(CSRF_HEADER)) headers.set(CSRF_HEADER, token);
  return fetch(input, { credentials: "same-origin", ...init, headers });
}
