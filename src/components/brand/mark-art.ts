/**
 * The Batmail mark: a lowercase "b" whose bowl is a sealed envelope, its flap
 * cut into the bowl as a "V", white on a rounded indigo tile. As in a written
 * "b", the bowl is a circle with its left segment cut away by the stem, so the
 * two join along a long edge rather than touching at a point. One source for
 * the in-app logo and the generated app icons (scripts/generate-icons.ts).
 * Drawn on a 64 × 64 grid.
 */
export const MARK_VIEWBOX = 64;

export const MARK_COLORS = {
  /** The tile's gradient, from its bottom-left corner to its top-right. */
  tileFrom: "#3436c4",
  tileTo: "#6577f4",
  /** The stem and the envelope's flap. */
  ink: "#ffffff",
  /** The envelope's body, a shade under the flap. */
  inkShade: "#f0f1ff",
} as const;

/** The tile's corner radius on the 64 grid (rounded icons only). */
export const MARK_TILE_RADIUS = 14;

/** The stem, drawn over the bowl's cut-away segment. */
export const MARK_STEM = { x: 15.75, y: 10.5, width: 10, height: 42.5, radius: 5 } as const;

/**
 * The bowl: a circle whose foot lines up with the stem's, its centre 7 units
 * right of the stem, so the stem hides a segment of it.
 */
const BOWL = { cx: 32.75, cy: 37.5, r: 15.5 } as const;

/** The flap's crease, a "V" across the bowl, and the gap it leaves. */
const CREASE = {
  left: { x: 21, y: 31.5 },
  apex: { x: 36, y: 42 },
  right: { x: 57, y: 28.5 },
  gap: 2.6,
} as const;

type Point = { x: number; y: number };

const round = (value: number) => Math.round(value * 100) / 100;
const xy = (point: Point) => `${round(point.x)} ${round(point.y)}`;

/** A line through `point` along `direction`, moved sideways by `offset`. */
function shifted(from: Point, to: Point, offset: number) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy);
  // The normal that points up the screen (towards smaller y).
  const nx = dy / length;
  const ny = -dx / length;
  return {
    point: { x: from.x + nx * offset, y: from.y + ny * offset },
    direction: { x: dx / length, y: dy / length },
  };
}

/** Where two lines cross. */
function cross(a: ReturnType<typeof shifted>, b: ReturnType<typeof shifted>): Point {
  const det = a.direction.x * b.direction.y - a.direction.y * b.direction.x;
  const t = ((b.point.x - a.point.x) * b.direction.y - (b.point.y - a.point.y) * b.direction.x) / det;
  return { x: a.point.x + a.direction.x * t, y: a.point.y + a.direction.y * t };
}

/** Where a line meets the bowl, on its left (`side` -1) or right (1). */
function meetBowl(line: ReturnType<typeof shifted>, side: -1 | 1): Point {
  const ox = line.point.x - BOWL.cx;
  const oy = line.point.y - BOWL.cy;
  const b = ox * line.direction.x + oy * line.direction.y;
  const c = ox * ox + oy * oy - BOWL.r * BOWL.r;
  const root = Math.sqrt(b * b - c);
  const hits = [-b - root, -b + root].map((t) => ({
    x: line.point.x + line.direction.x * t,
    y: line.point.y + line.direction.y * t,
  }));
  hits.sort((p, q) => p.x - q.x);
  return side < 0 ? hits[0] : hits[1];
}

/** An arc of the bowl from `from` to `to`, over the top or under the bottom. */
function bowlArc(from: Point, to: Point, over: "top" | "bottom") {
  const angle = (point: Point) => Math.atan2(point.y - BOWL.cy, point.x - BOWL.cx);
  // Right to left over the top runs anticlockwise on screen (sweep 0);
  // under the bottom, clockwise (sweep 1).
  const sweep = over === "top" ? 0 : 1;
  let span = sweep === 1 ? angle(to) - angle(from) : angle(from) - angle(to);
  if (span < 0) span += Math.PI * 2;
  const large = span > Math.PI ? 1 : 0;
  return `A${BOWL.r} ${BOWL.r} 0 ${large} ${sweep} ${xy(to)}`;
}

function bowlPaths() {
  const half = CREASE.gap / 2;
  const upperLeft = shifted(CREASE.left, CREASE.apex, half);
  const upperRight = shifted(CREASE.apex, CREASE.right, half);
  const lowerLeft = shifted(CREASE.left, CREASE.apex, -half);
  const lowerRight = shifted(CREASE.apex, CREASE.right, -half);

  // The flap: the bowl above the crease.
  const flapStart = meetBowl(upperLeft, -1);
  const flapEnd = meetBowl(upperRight, 1);
  const flap = `M${xy(flapStart)}L${xy(cross(upperLeft, upperRight))}L${xy(flapEnd)}${bowlArc(flapEnd, flapStart, "top")}Z`;

  // The body: the bowl below the crease.
  const bodyStart = meetBowl(lowerLeft, -1);
  const bodyEnd = meetBowl(lowerRight, 1);
  const body = `M${xy(bodyStart)}L${xy(cross(lowerLeft, lowerRight))}L${xy(bodyEnd)}${bowlArc(bodyEnd, bodyStart, "bottom")}Z`;

  return { flap, body };
}

const BOWL_PATHS = bowlPaths();

/** The envelope's flap: the bowl above the crease. */
export const MARK_FLAP_PATH = BOWL_PATHS.flap;
/** The envelope's body: the bowl below the crease. */
export const MARK_BODY_PATH = BOWL_PATHS.body;

/**
 * The mark as a standalone SVG document. `inset` shrinks the art inside the
 * tile (maskable icons keep it within the safe zone); `rounded` keeps the
 * tile's corners (false fills the square for platforms that cut their own).
 */
export function markSvg({ size, inset = 1, rounded = true }: { size: number; inset?: number; rounded?: boolean }) {
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${MARK_VIEWBOX} ${MARK_VIEWBOX}" width="${size}" height="${size}">`,
    markSvgBody({ inset, rounded, id: "batmail-tile" }),
    `</svg>`,
  ].join("");
}

/**
 * The mark's shapes on the 64 grid, for placing inside a larger SVG. `id`
 * names the tile's gradient, unique within the document.
 */
export function markSvgBody({ inset = 1, rounded = true, id }: { inset?: number; rounded?: boolean; id: string }) {
  const offset = (MARK_VIEWBOX * (1 - inset)) / 2;
  const radius = rounded ? MARK_TILE_RADIUS : 0;
  return [
    `<defs><linearGradient id="${id}" x1="0" y1="${MARK_VIEWBOX}" x2="${MARK_VIEWBOX}" y2="0" gradientUnits="userSpaceOnUse">`,
    `<stop offset="0" stop-color="${MARK_COLORS.tileFrom}"/><stop offset="1" stop-color="${MARK_COLORS.tileTo}"/>`,
    `</linearGradient></defs>`,
    `<rect width="${MARK_VIEWBOX}" height="${MARK_VIEWBOX}" rx="${radius}" fill="url(#${id})"/>`,
    `<g transform="translate(${offset} ${offset}) scale(${inset})">`,
    `<path fill="${MARK_COLORS.inkShade}" d="${MARK_BODY_PATH}"/>`,
    `<path fill="${MARK_COLORS.ink}" d="${MARK_FLAP_PATH}"/>`,
    `<rect x="${MARK_STEM.x}" y="${MARK_STEM.y}" width="${MARK_STEM.width}" height="${MARK_STEM.height}" rx="${MARK_STEM.radius}" fill="${MARK_COLORS.ink}"/>`,
    `</g>`,
  ].join("");
}
