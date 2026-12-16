/**
 * Where to send a browser after it signs in: the `next` path it asked for,
 * only when that path stays on this site. Anything else goes home.
 *
 * Browsers treat `\` as `/` in a URL, so `/\evil.example` and `/%5Cevil.example`
 * after decoding mean `//evil.example`, another site. Control characters and
 * whitespace are stripped by URL parsers too, so `/\t/evil.example` is the
 * same trick. A safe path starts with one `/`, its next character is neither
 * `/` nor `\`, and it holds no backslash or control character anywhere, raw or
 * percent-encoded. Pure; safe in the browser.
 */
export const SIGNED_IN_HOME = "/";

const MAX_NEXT_LENGTH = 2048;

function decodedOnce(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function isUnsafeText(value: string) {
  // Backslashes and control characters, including DEL and the C1 range.
  return /[\\\u0000-\u001f\u007f-\u009f]/.test(value);
}

export function isSafeNextPath(next: string | null | undefined): next is string {
  if (typeof next !== "string" || next.length === 0 || next.length > MAX_NEXT_LENGTH) return false;
  if (next[0] !== "/") return false;
  if (next[1] === "/" || next[1] === "\\") return false;
  if (isUnsafeText(next)) return false;
  // Encoded forms of the same characters, which some servers and browsers
  // decode before resolving, are refused as well.
  const decoded = decodedOnce(next);
  if (decoded === null) return false;
  if (decoded[1] === "/" || isUnsafeText(decoded)) return false;
  // Belt and braces: resolved against a placeholder origin, it must stay there.
  try {
    const base = "https://batmail.invalid";
    return new URL(next, base).origin === base;
  } catch {
    return false;
  }
}

/** The `next` path when it is safe; otherwise the signed-in home. */
export function safeNextPath(next: string | null | undefined): string {
  return isSafeNextPath(next) ? next : SIGNED_IN_HOME;
}
