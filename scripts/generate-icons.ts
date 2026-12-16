/**
 * Draws the app icons in public/ (and src/app/favicon.ico) from the mark in
 * src/components/brand/mark-art.ts, and the logo files in docs/brand/ from
 * the mark and the wordmark (wordmark-art.ts). Run after changing either:
 *
 *   npm run icons
 *
 * It renders with Playwright's Chromium, which the e2e suite already needs
 * (`npx playwright install chromium`).
 */
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";
import { markSvg } from "../src/components/brand/mark-art";
import { logoSvg } from "../src/components/brand/wordmark-art";

type Icon = { file: string; size: number; inset?: number; rounded?: boolean };

const ICONS: Icon[] = [
  // "any" icons keep their rounded tile.
  { file: "public/icon-192.png", size: 192 },
  { file: "public/icon-512.png", size: 512 },
  // Maskable icons fill the square; the art stays inside the 80% safe zone.
  { file: "public/icon-maskable-192.png", size: 192, inset: 0.72, rounded: false },
  { file: "public/icon-maskable-512.png", size: 512, inset: 0.72, rounded: false },
  // iOS rounds the corners itself.
  { file: "public/apple-touch-icon.png", size: 180, inset: 0.86, rounded: false },
];

const FAVICON_SIZES = [16, 32, 48];

/** The logo files, for the README and anywhere else the brand is shown. */
const BRAND_FILES: Array<{ file: string; svg: string }> = [
  { file: "docs/brand/batmail-mark.svg", svg: markSvg({ size: 512 }) },
  { file: "docs/brand/batmail-logo.svg", svg: logoSvg({ on: "light", height: 64 }) },
  { file: "docs/brand/batmail-logo-dark.svg", svg: logoSvg({ on: "dark", height: 64 }) },
];

/** PNG copies at a size that suits most uses, for places that take no SVG. */
const BRAND_PNGS: Array<{ file: string; svg: string; width: number; height: number }> = [
  { file: "docs/brand/batmail-mark.png", svg: markSvg({ size: 1024 }), width: 1024, height: 1024 },
];

/** An .ico file holding PNG images, which every current browser reads. */
function icoFromPngs(images: Array<{ size: number; png: Buffer }>) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  const entries: Buffer[] = [];
  let offset = 6 + images.length * 16;
  for (const { size, png } of images) {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0);
    entry.writeUInt8(size >= 256 ? 0 : size, 1);
    entry.writeUInt8(0, 2);
    entry.writeUInt8(0, 3);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += png.length;
    entries.push(entry);
  }
  return Buffer.concat([header, ...entries, ...images.map((image) => image.png)]);
}

async function main() {
  const browser = await chromium.launch();
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  async function render(icon: Omit<Icon, "file">) {
    await page.setViewportSize({ width: icon.size, height: icon.size });
    await page.setContent(
      `<!doctype html><html><body style="margin:0;background:transparent">${markSvg(icon)}</body></html>`,
    );
    return page.locator("svg").screenshot({ omitBackground: true, type: "png" });
  }
  try {
    for (const icon of ICONS) {
      await writeFile(resolve(icon.file), await render(icon));
      console.log(`wrote ${icon.file}`);
    }
    const favicons = [];
    for (const size of FAVICON_SIZES) favicons.push({ size, png: await render({ size }) });
    await writeFile(resolve("src/app/favicon.ico"), icoFromPngs(favicons));
    console.log("wrote src/app/favicon.ico");
    await mkdir(resolve("docs/brand"), { recursive: true });
    for (const brand of BRAND_FILES) {
      await writeFile(resolve(brand.file), `${brand.svg}\n`);
      console.log(`wrote ${brand.file}`);
    }
    for (const brand of BRAND_PNGS) {
      await page.setViewportSize({ width: brand.width, height: brand.height });
      await page.setContent(`<!doctype html><html><body style="margin:0;background:transparent">${brand.svg}</body></html>`);
      await writeFile(resolve(brand.file), await page.locator("svg").screenshot({ omitBackground: true, type: "png" }));
      console.log(`wrote ${brand.file}`);
    }
  } finally {
    await browser.close();
  }
}

void main();
