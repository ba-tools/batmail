/** Names shared by the proxy, the route helpers and the browser. */
export const SESSION_COOKIE = "batmail_session";
export const CSRF_COOKIE = "batmail_csrf";
export const CSRF_HEADER = "x-csrf-token";

/** Cookie lifetime in seconds; the server slides the session itself. */
export const SESSION_COOKIE_MAX_AGE = 30 * 24 * 60 * 60;
