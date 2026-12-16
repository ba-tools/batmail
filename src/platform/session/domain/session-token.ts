import crypto from "node:crypto";

/** The session cookie's value: 32 random bytes. Only its SHA-256 is stored. */
export function newSessionToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

/** The cross-site request token the browser echoes in a header. */
export function newCsrfToken(): string {
  return crypto.randomBytes(24).toString("base64url");
}

export function hashSessionToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

/** Session tokens are base64url, 43 characters; anything else is not looked up. */
export function isWellFormedSessionToken(value: string | undefined | null): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

/** Constant-time comparison of two short tokens. */
export function tokensMatch(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}
