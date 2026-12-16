import { cn } from "@/lib/utils";
import {
  MARK_BODY_PATH,
  MARK_COLORS,
  MARK_FLAP_PATH,
  MARK_STEM,
  MARK_TILE_RADIUS,
  MARK_VIEWBOX,
} from "@/components/brand/mark-art";

// The tile is drawn with CSS, so the mark needs no gradient id and any
// number of them can share a page.
const TILE_STYLE = {
  borderRadius: `${(MARK_TILE_RADIUS / MARK_VIEWBOX) * 100}%`,
  backgroundImage: `linear-gradient(to top right, ${MARK_COLORS.tileFrom}, ${MARK_COLORS.tileTo})`,
} as const;

/** The Batmail mark on its tile. Decorative: the wordmark or a label names it. */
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

// The wordmark is two thirds of the mark's height, as in the logo files.
const LOGO_SIZES = {
  md: { gap: "gap-2.5", mark: "size-8", text: "text-[1.3125rem]" },
  lg: { gap: "gap-3.5", mark: "size-12", text: "text-[2rem]" },
} as const;

/**
 * Mark and wordmark together. `name` is the product name from the catalogue;
 * the wordmark sets it in lowercase, as the logo does.
 */
export function BrandLogo({
  name,
  size = "md",
  className,
  markClassName,
}: {
  name: string;
  size?: keyof typeof LOGO_SIZES;
  className?: string;
  markClassName?: string;
}) {
  const sizes = LOGO_SIZES[size];
  return (
    <span className={cn("inline-flex items-center", sizes.gap, className)} data-slot="brand-logo">
      <BrandMark className={cn(sizes.mark, markClassName)} />
      <span className={cn("leading-none font-bold tracking-[-0.03em] text-foreground lowercase", sizes.text)}>
        {name}
      </span>
    </span>
  );
}
