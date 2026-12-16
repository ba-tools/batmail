import { MARK_VIEWBOX, markSvgBody } from "@/components/brand/mark-art";

/**
 * The wordmark: "batmail" in Figtree Bold, tracked -0.03em, outlined so the
 * logo files show the same letters without the font. Units are the font's
 * (1000 to the em); the top of the tallest letter is at 0, the left edge of
 * the "b" at 0.
 */
export const WORDMARK = {
  path: "M283 745Q232 745 194 723.5Q156 702 130 662L125 733H0V33H132V301Q157 262 195 241.5Q233 221 283 221Q352 221 402.5 253Q453 285 481 343.5Q509 402 509 483Q509 563 481 622Q453 681 402.5 713Q352 745 283 745ZM249 624Q285 624 312.5 606Q340 588 356 556Q372 524 372 483Q372 442 356.5 410Q341 378 313.5 360.5Q286 343 250 343Q216 343 189 361Q162 379 147 410.5Q132 442 132 483Q132 524 147 556Q162 588 188.5 606Q215 624 249 624ZM728 745Q638 745 588.5 705Q539 665 539 592Q539 512 592.5 471.5Q646 431 743 431H861Q854 385 832 360.5Q810 336 769 336Q737 336 711 350Q685 364 667 393L551 353Q565 321 592 290.5Q619 260 662.5 240.5Q706 221 769 221Q845 221 895.5 250Q946 279 970.5 331.5Q995 384 994 456L991 733H868L866 675Q847 709 812.5 727Q778 745 728 745ZM750 635Q782 635 808 620Q834 605 849 581Q864 557 864 531V529H789Q724 529 699 544.5Q674 560 674 588Q674 610 694 622.5Q714 635 750 635ZM1275 745Q1192 745 1149.5 704Q1107 663 1107 587V345H1026V233H1107V77H1239V233H1364V345H1239V558Q1239 590 1253 606.5Q1267 623 1294 623Q1304 623 1316 618.5Q1328 614 1341 605L1387 704Q1363 722 1333.5 733.5Q1304 745 1275 745ZM1441 733V233H1565L1571 298Q1594 260 1630 240.5Q1666 221 1710 221Q1771 221 1812.5 247Q1854 273 1873 327Q1895 276 1935 248.5Q1975 221 2028 221Q2116 221 2162 276.5Q2208 332 2208 447V733H2076V477Q2076 426 2065 398Q2054 370 2035 357.5Q2016 345 1990 345Q1942 344 1916 376Q1890 408 1890 471V733H1758V477Q1758 426 1747.5 398Q1737 370 1717.5 357.5Q1698 345 1672 345Q1624 344 1598.5 376Q1573 408 1573 471V733ZM2445 745Q2355 745 2305.5 705Q2256 665 2256 592Q2256 512 2309.5 471.5Q2363 431 2460 431H2578Q2571 385 2549 360.5Q2527 336 2486 336Q2454 336 2428 350Q2402 364 2384 393L2268 353Q2282 321 2309 290.5Q2336 260 2379.5 240.5Q2423 221 2486 221Q2562 221 2612.5 250Q2663 279 2687.5 331.5Q2712 384 2711 456L2708 733H2585L2583 675Q2564 709 2529.5 727Q2495 745 2445 745ZM2467 635Q2499 635 2525 620Q2551 605 2566 581Q2581 557 2581 531V529H2506Q2441 529 2416 544.5Q2391 560 2391 588Q2391 610 2411 622.5Q2431 635 2467 635ZM2794 733V233H2926V733ZM2860 152Q2830 152 2807 129.5Q2784 107 2784 76Q2784 45 2807 22.5Q2830 0 2860 0Q2891 0 2913.5 22.5Q2936 45 2936 76Q2936 107 2913.5 129.5Q2891 152 2860 152ZM3018 733V33H3150V733Z",
  width: 3150,
  height: 745,
  /** Font units to the em, the size the path is drawn at. */
  em: 1000,
} as const;

export const WORDMARK_COLORS = {
  /** On light backgrounds. */
  light: "#1b1b1f",
  /** On dark backgrounds. */
  dark: "#ffffff",
} as const;

/** The wordmark's size beside the mark, as a share of the mark's height (the sidebar's 21 to 32). */
const TEXT_EM = 0.66;
/** The space between mark and wordmark, as a share of the mark's height. */
const GAP = 0.3;

/**
 * The full logo, mark and wordmark side by side, as a standalone SVG
 * document. `on` is the background it sits on, which sets the text colour.
 * `height` is the height in pixels; the width follows.
 */
export function logoSvg({ on, height = 64 }: { on: keyof typeof WORDMARK_COLORS; height?: number }) {
  const mark = MARK_VIEWBOX;
  const scale = (mark * TEXT_EM) / WORDMARK.em;
  const textWidth = WORDMARK.width * scale;
  const textHeight = WORDMARK.height * scale;
  const left = mark + mark * GAP;
  const top = (mark - textHeight) / 2;
  const width = Math.round((left + textWidth) * 100) / 100;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${mark}" width="${Math.round((width / mark) * height)}" height="${height}" role="img" aria-label="Batmail">`,
    markSvgBody({ id: "batmail-logo-tile" }),
    `<path fill="${WORDMARK_COLORS[on]}" transform="translate(${left} ${Math.round(top * 100) / 100}) scale(${scale})" d="${WORDMARK.path}"/>`,
    `</svg>`,
  ].join("");
}
