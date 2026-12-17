/**
 * A message's HTML sits in a sandboxed frame that runs no scripts, so the
 * page can't read how tall it is. A hidden copy is measured instead: the
 * same HTML with a policy that loads nothing at all, which is why that copy
 * alone may share the page's origin.
 */
const CONTENT_POLICY = /<meta http-equiv="Content-Security-Policy" content="[^"]*">/;
const INERT_POLICY =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src 'none'; form-action 'none'; base-uri 'none'";

/** The copy to measure, or null when the HTML isn't the sanitized page (then nothing is measured). */
export function measurableCopy(html: string): string | null {
  if (!CONTENT_POLICY.test(html)) return null;
  return html.replace(CONTENT_POLICY, `<meta http-equiv="Content-Security-Policy" content="${INERT_POLICY}">`);
}

/** The frame's CSS height: the content's, within a floor and the space it may take. */
export function frameHeight(contentPx: number, fill: boolean): string {
  const ceiling = fill ? "max(24rem, calc(100dvh - 22rem))" : "24rem";
  return `max(6rem, min(${Math.ceil(contentPx) + 2}px, ${ceiling}))`;
}
