/**
 * The mailbox search box: free words and "quoted phrases" search the
 * full text (subject, sender, recipients, attachment names, body), and
 * operators narrow it. The same string lives in the URL, so a search can be
 * reloaded, shared between tabs and edited by the filter chips.
 *
 *   from:anna            sender address or name contains "anna"
 *   to:billing@          a To, Cc or Bcc recipient contains it
 *   address:hello@x.com  which of your addresses holds it
 *   has:attachment
 *   in:inbox | sent | archive | trash | starred | anywhere
 *   is:unread | is:starred
 *   label:"Team work"
 *   after:2026-11-01     on or after that day
 *   before:2026-12-01    before that day
 *
 * Anything else, including an unknown `word:value`, is searched as text.
 * Words match as prefixes ("invo" finds "invoice"); a phrase matches its
 * words in order.
 */

export const SEARCH_FOLDERS = ["INBOX", "SENT", "ARCHIVE", "TRASH", "SPAM", "STARRED", "ANYWHERE"] as const;
export type SearchFolder = (typeof SEARCH_FOLDERS)[number];

export type ParsedSearch = {
  /** Free words, matched as prefixes. */
  words: string[];
  /** Quoted phrases, matched word for word in order. */
  phrases: string[];
  from: string[];
  to: string[];
  addresses: string[];
  labels: string[];
  hasAttachment: boolean;
  unread: boolean;
  starred: boolean;
  folder: SearchFolder | null;
  /** YYYY-MM-DD, on or after. */
  after: string | null;
  /** YYYY-MM-DD, before. */
  before: string | null;
};

const MAX_QUERY_LENGTH = 512;
const MAX_TERMS = 32;
const MAX_VALUE_LENGTH = 254;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const FOLDER_WORDS: Record<string, SearchFolder> = {
  inbox: "INBOX",
  sent: "SENT",
  archive: "ARCHIVE",
  archived: "ARCHIVE",
  trash: "TRASH",
  spam: "SPAM",
  junk: "SPAM",
  starred: "STARRED",
  anywhere: "ANYWHERE",
  all: "ANYWHERE",
};

export function emptySearch(): ParsedSearch {
  return {
    words: [],
    phrases: [],
    from: [],
    to: [],
    addresses: [],
    labels: [],
    hasAttachment: false,
    unread: false,
    starred: false,
    folder: null,
    after: null,
    before: null,
  };
}

/** Splits the query into tokens: `word`, `"a phrase"`, `op:value`, `op:"a value"`. */
function tokens(query: string) {
  const result: Array<{ operator: string | null; value: string; quoted: boolean }> = [];
  const pattern = /(?:([a-z]+):)?(?:"([^"]*)"?|(\S+))/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(query)) && result.length < MAX_TERMS) {
    const [, operator, quoted, bare] = match;
    const value = (quoted ?? bare ?? "").trim();
    if (!value && !operator) continue;
    result.push({ operator: operator?.toLowerCase() ?? null, value, quoted: quoted !== undefined });
  }
  return result;
}

function validDate(value: string) {
  if (!DATE.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

export function parseSearchQuery(input: string | null | undefined): ParsedSearch {
  const parsed = emptySearch();
  const query = (input ?? "").slice(0, MAX_QUERY_LENGTH);
  for (const token of tokens(query)) {
    const value = token.value.slice(0, MAX_VALUE_LENGTH);
    const asText = () => {
      const text = token.operator ? `${token.operator}:${value}` : value;
      if (!text) return;
      if (token.quoted && !token.operator) parsed.phrases.push(text);
      else parsed.words.push(text);
    };
    if (!value) continue;
    switch (token.operator) {
      case "from":
        parsed.from.push(value);
        break;
      case "to":
        parsed.to.push(value);
        break;
      case "address":
        parsed.addresses.push(value);
        break;
      case "label":
        parsed.labels.push(value);
        break;
      case "has":
        if (/^attachments?$/i.test(value)) parsed.hasAttachment = true;
        else asText();
        break;
      case "is":
        if (/^unread$/i.test(value)) parsed.unread = true;
        else if (/^starred$/i.test(value)) parsed.starred = true;
        else asText();
        break;
      case "in": {
        const folder = FOLDER_WORDS[value.toLowerCase()];
        if (folder) parsed.folder = folder;
        else asText();
        break;
      }
      case "after":
        if (validDate(value)) parsed.after = value;
        else asText();
        break;
      case "before":
        if (validDate(value)) parsed.before = value;
        else asText();
        break;
      default:
        asText();
    }
  }
  return parsed;
}

/** True when the search narrows anything at all. */
export function hasSearchCriteria(search: ParsedSearch) {
  return (
    search.words.length > 0 ||
    search.phrases.length > 0 ||
    search.from.length > 0 ||
    search.to.length > 0 ||
    search.addresses.length > 0 ||
    search.labels.length > 0 ||
    search.hasAttachment ||
    search.unread ||
    search.starred ||
    search.folder !== null ||
    search.after !== null ||
    search.before !== null
  );
}

function quoteValue(value: string) {
  return /[\s"]/.test(value) ? `"${value.replace(/"/g, "")}"` : value;
}

/** Writes a parsed search back as a query string (for the filter chips). */
export function formatSearchQuery(search: ParsedSearch): string {
  const parts: string[] = [];
  for (const value of search.from) parts.push(`from:${quoteValue(value)}`);
  for (const value of search.to) parts.push(`to:${quoteValue(value)}`);
  for (const value of search.addresses) parts.push(`address:${quoteValue(value)}`);
  for (const value of search.labels) parts.push(`label:${quoteValue(value)}`);
  if (search.hasAttachment) parts.push("has:attachment");
  if (search.unread) parts.push("is:unread");
  if (search.starred) parts.push("is:starred");
  if (search.folder) parts.push(`in:${search.folder.toLowerCase()}`);
  if (search.after) parts.push(`after:${search.after}`);
  if (search.before) parts.push(`before:${search.before}`);
  for (const phrase of search.phrases) parts.push(`"${phrase.replace(/"/g, "")}"`);
  parts.push(...search.words);
  return parts.join(" ");
}

/** `%` and `_` match themselves in a LIKE pattern. */
export function likeContains(value: string) {
  return `%${value.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}

/**
 * The instant a day starts in a time zone (the reader's own, so "after
 * 1 Dec" means their 1 Dec). An unknown zone counts as UTC.
 */
export function startOfDayIn(day: string, timeZone: string | null | undefined): Date {
  const utcMidnight = new Date(`${day}T00:00:00Z`);
  const zone = validTimeZone(timeZone) ? timeZone! : "UTC";
  // The zone's offset at that moment, applied twice to settle across a
  // daylight-saving change on that day.
  let guess = utcMidnight.getTime();
  for (let index = 0; index < 2; index += 1) {
    guess = utcMidnight.getTime() - zoneOffsetMs(new Date(guess), zone);
  }
  return new Date(guess);
}

function validTimeZone(timeZone: string | null | undefined) {
  if (!timeZone || timeZone.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

function zoneOffsetMs(instant: Date, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(instant)
      .map((part) => [part.type, part.value]),
  );
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}
