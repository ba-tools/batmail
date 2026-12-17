import { cn } from "@/lib/utils";
import {
  MARK_BODY_PATH,
  MARK_COLORS,
  MARK_FLAP_PATH,
  MARK_STEM,
  MARK_TILE_RADIUS,
  MARK_VIEWBOX,
} from "@/components/brand/mark-art";
import {
  LOGO_B_OFFSET,
  LOGO_LETTERS,
  LOGO_SHADE_OPACITY,
  LOGO_STROKE,
  LOGO_VIEWBOX,
} from "@/components/brand/wordmark-art";

// The tile is drawn with CSS, so the mark needs no gradient id and any
// number of them can share a page.
const TILE_STYLE = {
  borderRadius: `${(MARK_TILE_RADIUS / MARK_VIEWBOX) * 100}%`,
  backgroundImage: `linear-gradient(to top right, ${MARK_COLORS.tileFrom}, ${MARK_COLORS.tileTo})`,
} as const;

/** The Batmail mark on its tile. Decorative: the logo or a label names it. */
export function BrandMark({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn("inline-block size-8 shrink-0 overflow-hidden", className)}
      style={TILE_STYLE}
      data-slot="brand-mark"
    >
      <svg viewBox={`0 0 ${MARK_VIEWBOX} ${MARK_VIEWBOX}`} focusable="false" className="block size-full">
        <path fill={MARK_COLORS.inkShade} d={MARK_BODY_PATH} />
        <path fill={MARK_COLORS.ink} d={MARK_FLAP_PATH} />
        <rect
          x={MARK_STEM.x}
          y={MARK_STEM.y}
          width={MARK_STEM.width}
          height={MARK_STEM.height}
          rx={MARK_STEM.radius}
          fill={MARK_COLORS.ink}
        />
      </svg>
    </span>
  );
}

const LOGO_SIZES = {
  md: "h-7",
  lg: "h-11",
} as const;

/**
 * The full logo: the word "batmail" with the mark's "b", in the text colour.
 * `name` is the product name from the catalogue, read out in its place.
 */
export function BrandLogo({
  name,
  size = "md",
  className,
}: {
  name: string;
  size?: keyof typeof LOGO_SIZES;
  className?: string;
}) {
  const { x, y, width, height } = LOGO_VIEWBOX;
  return (
    <svg
      viewBox={`${x} ${y} ${width} ${height}`}
      role="img"
      aria-label={name}
      focusable="false"
      className={cn("block w-auto shrink-0 text-foreground", LOGO_SIZES[size], className)}
      data-slot="brand-logo"
    >
      <g transform={`translate(${LOGO_B_OFFSET} 0)`} fill="currentColor">
        <path d={MARK_BODY_PATH} opacity={LOGO_SHADE_OPACITY} />
        <path d={MARK_FLAP_PATH} />
        <rect
          x={MARK_STEM.x}
          y={MARK_STEM.y}
          width={MARK_STEM.width}
          height={MARK_STEM.height}
          rx={MARK_STEM.radius}
        />
      </g>
      {LOGO_LETTERS.map((letter) => (
        <g key={letter.x} transform={`translate(${letter.x} 0)`}>
          <path
            d={letter.d}
            fill="none"
            stroke="currentColor"
            strokeWidth={LOGO_STROKE}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          {letter.dot && <circle cx={letter.dot.cx} cy={letter.dot.cy} r={letter.dot.r} fill="currentColor" />}
        </g>
      ))}
    </svg>
  );
}
