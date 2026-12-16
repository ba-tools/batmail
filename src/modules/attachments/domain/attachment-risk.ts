/**
 * Risky-file rules: a file that could harm the device it
 * is opened on is flagged, and downloads only after the person says they
 * understand the risk (enforced by the download route). Pure: the bytes and
 * the name are all it reads. A flag is a reason code, never file content.
 */

export const RISK_REASONS = [
  /** A program: .exe, .msi, .apk…, or a program's bytes under another name. */
  "EXECUTABLE",
  /** A script or shortcut that runs when opened: .js, .vbs, .ps1, .lnk, .hta… */
  "SCRIPT",
  /** An Office file with macros (.docm, .xlsm…, or macros inside another name). */
  "MACROS",
  /** A disk image, which can hide programs past some checks: .iso, .img, .vhd. */
  "DISK_IMAGE",
  /** A name made to look like another type: "invoice.pdf.exe". */
  "DOUBLE_EXTENSION",
  /** Invisible direction characters in the name, which disguise its real ending. */
  "HIDDEN_CHARACTERS",
  /** An archive holding a file flagged for one of the reasons above. */
  "ARCHIVE_CONTAINS_RISKY",
  /** A password-protected archive: its files can't be looked at. */
  "ARCHIVE_ENCRYPTED",
  /** An archive of a kind that can't be looked inside (.rar, .7z, .cab…). */
  "ARCHIVE_UNINSPECTABLE",
] as const;

export type RiskReason = (typeof RISK_REASONS)[number];

const EXECUTABLE_EXTENSIONS = new Set([
  "exe", "scr", "com", "pif", "msi", "msp", "mst", "cpl", "dll", "sys", "ocx", "drv",
  "jar", "apk", "aab", "xapk", "app", "appx", "appxbundle", "msix", "msixbundle", "pkg",
  "deb", "rpm", "gadget", "xll", "wll",
]);
const SCRIPT_EXTENSIONS = new Set([
  "bat", "cmd", "vbs", "vbe", "js", "jse", "wsf", "wsh", "wsc", "ps1", "ps1xml", "psm1",
  "psd1", "hta", "lnk", "reg", "scf", "url", "inf", "sh", "command", "csh", "ksh", "chm",
  "iqy", "slk", "settingcontent-ms", "appref-ms", "application", "library-ms", "msc", "jnlp",
]);
const MACRO_EXTENSIONS = new Set([
  "docm", "dotm", "xlsm", "xltm", "xlam", "xlsb", "pptm", "potm", "ppam", "ppsm", "sldm",
]);
const DISK_IMAGE_EXTENSIONS = new Set(["iso", "img", "vhd", "vhdx"]);
const UNINSPECTABLE_ARCHIVES = new Set(["rar", "7z", "cab", "ace", "arj", "lzh", "lha", "z"]);
/** Endings a disguised file pretends to have. */
const DOCUMENT_LOOKALIKES = new Set([
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "rtf", "odt", "csv", "jpg",
  "jpeg", "png", "gif", "bmp", "mp3", "mp4", "mov", "avi", "wav", "zip", "html", "htm",
]);

const BIDI_CONTROLS = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;
const ALL_BIDI_CONTROLS = new RegExp(BIDI_CONTROLS.source, "g");

/** The name's endings, lower case; Windows ignores trailing dots and spaces. */
function extensions(name: string): string[] {
  const cleaned = name
    .replace(ALL_BIDI_CONTROLS, "")
    .trim()
    .replace(/[.\s]+$/, "")
    .toLowerCase();
  const base = cleaned.split(/[\\/]/).at(-1) ?? "";
  const parts = base.split(".").map((part) => part.trim());
  return parts.length > 1 ? parts.slice(1) : [];
}

/** What a file's name alone says about it. */
export function nameRisks(name: string): RiskReason[] {
  const reasons = new Set<RiskReason>();
  if (BIDI_CONTROLS.test(name)) reasons.add("HIDDEN_CHARACTERS");
  const endings = extensions(name);
  const last = endings.at(-1);
  if (last) {
    if (EXECUTABLE_EXTENSIONS.has(last)) reasons.add("EXECUTABLE");
    if (SCRIPT_EXTENSIONS.has(last)) reasons.add("SCRIPT");
    if (MACRO_EXTENSIONS.has(last)) reasons.add("MACROS");
    if (DISK_IMAGE_EXTENSIONS.has(last)) reasons.add("DISK_IMAGE");
    if (UNINSPECTABLE_ARCHIVES.has(last)) reasons.add("ARCHIVE_UNINSPECTABLE");
    const runs = EXECUTABLE_EXTENSIONS.has(last) || SCRIPT_EXTENSIONS.has(last);
    const pretends = endings.slice(0, -1).some((ending) => DOCUMENT_LOOKALIKES.has(ending));
    // A run of spaces before the real ending hides it in narrow columns.
    const padded = /\s{3,}\.[^.]+$/.test(name.trim());
    if (runs && (pretends || padded)) reasons.add("DOUBLE_EXTENSION");
  }
  return [...reasons];
}

function startsWith(bytes: Uint8Array, ...values: number[]) {
  return values.every((value, index) => bytes[index] === value);
}

function includesAscii(bytes: Uint8Array, text: string, limit = bytes.length) {
  const needle = new TextEncoder().encode(text);
  const end = Math.min(bytes.length, limit) - needle.length;
  outer: for (let index = 0; index <= end; index += 1) {
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (bytes[index + offset] !== needle[offset]) continue outer;
    }
    return true;
  }
  return false;
}

function utf16le(text: string) {
  return text
    .split("")
    .map((character) => `${character}\u0000`)
    .join("");
}

/** What a file's first bytes say, whatever it is called. */
function contentRisks(bytes: Uint8Array): RiskReason[] {
  if (startsWith(bytes, 0x4d, 0x5a)) return ["EXECUTABLE"]; // MZ: Windows programs
  if (startsWith(bytes, 0x7f, 0x45, 0x4c, 0x46)) return ["EXECUTABLE"]; // ELF
  if (
    startsWith(bytes, 0xfe, 0xed, 0xfa, 0xce) ||
    startsWith(bytes, 0xfe, 0xed, 0xfa, 0xcf) ||
    startsWith(bytes, 0xce, 0xfa, 0xed, 0xfe) ||
    startsWith(bytes, 0xcf, 0xfa, 0xed, 0xfe)
  ) {
    return ["EXECUTABLE"]; // Mach-O
  }
  if (startsWith(bytes, 0x23, 0x21)) return ["SCRIPT"]; // #!
  // An old Office file (OLE) carrying a VBA project.
  if (startsWith(bytes, 0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1)) {
    if (includesAscii(bytes, utf16le("_VBA_PROJECT")) || includesAscii(bytes, utf16le("VBA"))) {
      return ["MACROS"];
    }
  }
  if (startsWith(bytes, 0x52, 0x61, 0x72, 0x21, 0x1a, 0x07)) return ["ARCHIVE_UNINSPECTABLE"]; // Rar!
  if (startsWith(bytes, 0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c)) return ["ARCHIVE_UNINSPECTABLE"]; // 7z
  if (startsWith(bytes, 0x4d, 0x53, 0x43, 0x46)) return ["ARCHIVE_UNINSPECTABLE"]; // MSCF (cab)
  return [];
}

const MAX_ZIP_ENTRIES = 10_000;

export interface ZipEntry {
  name: string;
  encrypted: boolean;
}

/**
 * A zip's table of contents, read from its central directory (names and
 * flags only; nothing is unpacked). Null when the bytes aren't a readable zip.
 */
export function zipEntries(bytes: Uint8Array): ZipEntry[] | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The end-of-directory record sits in the last 22 bytes plus a comment of
  // at most 65,535.
  const lowest = Math.max(0, bytes.length - 22 - 0xffff);
  let end = -1;
  for (let index = bytes.length - 22; index >= lowest; index -= 1) {
    if (view.getUint32(index, true) === 0x06054b50) {
      end = index;
      break;
    }
  }
  if (end < 0) return null;
  const count = view.getUint16(end + 10, true);
  let offset = view.getUint32(end + 16, true);
  if (offset === 0xffffffff || count === 0xffff) return null; // zip64: not read here
  const entries: ZipEntry[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: false });
  for (let entry = 0; entry < Math.min(count, MAX_ZIP_ENTRIES); entry += 1) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== 0x02014b50) return null;
    const flags = view.getUint16(offset + 8, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    if (offset + 46 + nameLength > bytes.length) return null;
    entries.push({
      name: decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength)),
      encrypted: (flags & 0x1) === 0x1,
    });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function archiveRisks(entries: ZipEntry[]): RiskReason[] {
  const reasons = new Set<RiskReason>();
  // An Office document is a zip too: macros live in a vbaProject part.
  if (entries.some((entry) => /(^|\/)vbaProject\.bin$/i.test(entry.name))) reasons.add("MACROS");
  if (entries.some((entry) => entry.encrypted)) reasons.add("ARCHIVE_ENCRYPTED");
  for (const entry of entries) {
    if (entry.name.endsWith("/")) continue;
    const inner = nameRisks(entry.name).filter((reason) => reason !== "ARCHIVE_UNINSPECTABLE");
    if (inner.length > 0) {
      reasons.add("ARCHIVE_CONTAINS_RISKY");
      break;
    }
  }
  return [...reasons];
}

/**
 * Every reason a file is risky, in a fixed order; none for an ordinary file.
 * The name and the bytes are both read: a program renamed "photo.jpg" is
 * still a program.
 */
export function assessAttachmentRisk(input: { filename: string; bytes: Uint8Array }): RiskReason[] {
  const reasons = new Set<RiskReason>([...nameRisks(input.filename), ...contentRisks(input.bytes)]);
  if (startsWith(input.bytes, 0x50, 0x4b, 0x03, 0x04) || startsWith(input.bytes, 0x50, 0x4b, 0x05, 0x06)) {
    const entries = zipEntries(input.bytes);
    if (entries) for (const reason of archiveRisks(entries)) reasons.add(reason);
  }
  return RISK_REASONS.filter((reason) => reasons.has(reason));
}

/** Reasons that make a file dangerous to open, not just unusual. */
export const SEVERE_RISKS: ReadonlySet<RiskReason> = new Set([
  "EXECUTABLE",
  "SCRIPT",
  "DOUBLE_EXTENSION",
  "HIDDEN_CHARACTERS",
  "ARCHIVE_CONTAINS_RISKY",
]);
