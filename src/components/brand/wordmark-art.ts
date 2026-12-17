import { MARK_BODY_PATH, MARK_COLORS, MARK_FLAP_PATH, MARK_STEM } from "@/components/brand/mark-art";

/**
 * The full logo: the word "batmail", its "b" the mark's own (the stem and the
 * envelope bowl, without the tile), the other letters drawn as rounded
 * strokes of the same weight. One source for the in-app logo
 * (`BrandLogo`) and the logo files in docs/brand/.
 */

/** The logo's frame: the letters sit from y 10.5 (the stem's top) to 53. */
export const LOGO_VIEWBOX = { x: 0, y: 4, width: 227, height: 56 } as const;

/** Where the mark's "b" sits, moved left so its stem starts near the edge. */
export const LOGO_B_OFFSET = -11.75;

/** The stroke the letters after the "b" are drawn with. */
export const LOGO_STROKE = 8;

const A = "M26 38 A11 11 0 1 1 4 38 A11 11 0 1 1 26 38 M26 27 V49";

/** "atmail": each letter's stroke path and its place along the line. */
export const LOGO_LETTERS: ReadonlyArray<{ x: number; d: string; dot?: { cx: number; cy: number; r: number } }> = [
  { x: 45, d: A },
  { x: 81, d: "M11 16 V40 Q11 49 20 49 H23 M3 27 H24" },
  { x: 112, d: "M4 49 V27 M4 36 C4 24 23 24 23 36 V49 M23 36 C23 24 42 24 42 36 V49" },
  { x: 164, d: A },
  { x: 200, d: "M4 30 V49", dot: { cx: 4, cy: 19, r: 4.5 } },
  { x: 215, d: "M4 15 V49" },
];

/** The ink, and the envelope's body a shade towards the background. */
export const LOGO_COLORS = {
  /** On light backgrounds. */
  light: { ink: "#1b1b1f", shade: "#2a2a2e" },
  /** On dark backgrounds: the mark's own white. */
  dark: { ink: MARK_COLORS.ink, shade: MARK_COLORS.inkShade },
} as const;

/** In the app the logo takes the text colour; the body is this much of it. */
export const LOGO_SHADE_OPACITY = 0.94;

/**
 * The full logo as a standalone SVG document. `on` is the background it sits
 * on, which sets the colour. `height` is the height in pixels; the width
 * follows.
 */
export function logoSvg({ on, height = 56 }: { on: keyof typeof LOGO_COLORS; height?: number }) {
  const { ink, shade } = LOGO_COLORS[on];
  const { x, y, width: w, height: h } = LOGO_VIEWBOX;
  const stroke = `fill="none" stroke="${ink}" stroke-width="${LOGO_STROKE}" stroke-linecap="round" stroke-linejoin="round"`;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${x} ${y} ${w} ${h}" width="${Math.round((w / h) * height)}" height="${height}" role="img" aria-label="Batmail">`,
    `<title>batmail</title>`,
    `<g transform="translate(${LOGO_B_OFFSET} 0)">`,
    `<path fill="${shade}" d="${MARK_BODY_PATH}"/>`,
    `<path fill="${ink}" d="${MARK_FLAP_PATH}"/>`,
    `<rect x="${MARK_STEM.x}" y="${MARK_STEM.y}" width="${MARK_STEM.width}" height="${MARK_STEM.height}" rx="${MARK_STEM.radius}" fill="${ink}"/>`,
    `</g>`,
    ...LOGO_LETTERS.map(
      (letter) =>
        `<g transform="translate(${letter.x} 0)"><path d="${letter.d}" ${stroke}/>` +
        (letter.dot ? `<circle cx="${letter.dot.cx}" cy="${letter.dot.cy}" r="${letter.dot.r}" fill="${ink}"/>` : "") +
        `</g>`,
    ),
    `</svg>`,
  ].join("");
}
