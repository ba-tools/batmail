// Pure helpers for RFC 5322 mailbox strings as stored on messages
// ("Ada Lovelace <ada@example.com>" or a bare address). Shared by the server
// and the browser; no I/O.

export type ParsedMailbox = {
  /** Display name without quotes, or null when there is none. */
  name: string | null;
  /** The bare address as written (case kept), or the raw text if unparseable. */
  address: string;
};

const ANGLE_ADDRESS = /^([^<>]*?)<\s*([^<>\s]+@[^<>\s]+)\s*>\s*$/;
const BARE_ADDRESS = /^[^@\s<>]+@[^@\s<>]+$/;

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(.)/g, "$1").trim();
  }
  return trimmed;
}

export function parseMailbox(value: string): ParsedMailbox {
  const raw = value.trim();
  const angle = raw.match(ANGLE_ADDRESS);
  if (angle) {
    const name = unquote(angle[1]);
    return { name: name.length > 0 ? name : null, address: angle[2] };
  }
  return { name: null, address: raw };
}

/**
 * The normalised bare address (lower case) used to compare senders, or null
 * when the value doesn't hold exactly one plausible address.
 */
export function normalizedSenderAddress(value: string): string | null {
  const { address } = parseMailbox(value);
  const lower = address.toLowerCase();
  return BARE_ADDRESS.test(lower) && lower.length <= 320 ? lower : null;
}

/** What to show for a person: their name, else their address. */
export function mailboxDisplayName(value: string): string {
  const parsed = parseMailbox(value);
  return parsed.name ?? parsed.address;
}

/** One or two letters for an avatar. */
export function mailboxInitials(value: string): string {
  const label = mailboxDisplayName(value).replace(/["'()]/g, "").trim();
  const words = label.split(/[\s._@-]+/u).filter(Boolean);
  const first = words[0]?.[0] ?? "?";
  const second = words.length > 1 ? (words[1]?.[0] ?? "") : "";
  return (first + second).toUpperCase();
}
