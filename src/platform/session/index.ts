// Server side. Browser code imports only "@/platform/session/cookies".
export { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE, SESSION_COOKIE_MAX_AGE } from "./cookies";
export { SessionService, type SessionRecord, type SessionStore, type SignInResult } from "./application/session-service";
export { accessKeyFingerprint, accessKeyMatches } from "./domain/access-key";
export { SignInRateLimiter } from "./domain/rate-limit";
export { checkSession, deviceLabelFrom, SESSION_LIFETIME_MS, SESSION_TOUCH_INTERVAL_MS } from "./domain/session-policy";
export { guardRequest, isWebhookPath, type RequestGuardInput } from "./domain/request-guard";
export { hashSessionToken, newCsrfToken, newSessionToken } from "./domain/session-token";
export { allowedOrigins, clientAddress, cookiesAreSecure, guardStateChange } from "./request-checks";
export { recordRefusedAttempt, refuseCrossSiteRequest, type RefusedAttempt } from "./refused-attempts";
export {
  clearSessionCookie,
  getPageSession,
  pageContext,
  requireSession,
  sessionService,
  setSessionCookies,
  type SessionAuth,
} from "./server";
