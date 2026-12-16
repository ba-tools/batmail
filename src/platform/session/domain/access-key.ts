import crypto from "node:crypto";

function digest(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

/**
 * Compares a pasted key with the install's ACCESS_KEY in constant time: both
 * are hashed first, so neither the length nor the content leaks through
 * timing.
 */
export function accessKeyMatches(candidate: string, expected: string): boolean {
  return crypto.timingSafeEqual(digest(candidate.trim()), digest(expected));
}

/**
 * Stored with each session. When ACCESS_KEY changes, the fingerprint no longer
 * matches and every session made with the old key ends.
 */
export function accessKeyFingerprint(accessKey: string): string {
  return crypto.createHash("sha256").update(`batmail:access-key:v1:${accessKey}`, "utf8").digest("hex");
}
