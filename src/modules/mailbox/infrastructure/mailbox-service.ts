import crypto from "node:crypto";
import type { RequestContext } from "@/platform/context";
import { Prisma, type MailboxFolder } from "@/generated/prisma/client";
import { prisma } from "@/platform/db/prisma";
import { requestPurgeIfUnreferenced } from "@/modules/mailbox/infrastructure/message-references";
import { readMailObject } from "@/platform/storage/mail-objects";
import { appendAuditEvent } from "@/platform/audit/infrastructure/audit-events";
import { sanitizeEmailHtml } from "@/modules/mail-content";
import { normalizedSenderAddress } from "@/modules/mailbox/domain/mailbox-address";
import { textPreview } from "@/modules/mailbox/domain/preview";
import {
  likeContains,
  parseSearchQuery,
  startOfDayIn,
  type ParsedSearch,
  type SearchFolder,
} from "@/modules/search";
import { ACTIVE_MAILBOX_ACCOUNT } from "@/modules/domains";
import { nameRisks, RISK_REASONS } from "@/modules/attachments";
import { reputationKeys } from "@/modules/spam";

const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export class MailboxError extends Error {
  constructor(
    public readonly code:
      | "MAILBOX_ITEM_NOT_FOUND"
      | "MAILBOX_ITEM_NOT_TRASHED"
      | "PURGE_REQUIRES_OWNER"
      /** An archived mailbox: history, changed by nothing. */
      | "MAILBOX_READ_ONLY",
  ) {
    super(code);
    this.name = "MailboxError";
  }
}

function recipientAddresses(
  recipients: Array<{ type: string; address: string; ordinal: number }>,
  type: string,
) {
  return recipients
    .filter((recipient) => recipient.type === type)
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((recipient) => recipient.address);
}

const mailboxInclude = {
  account: {
    select: { emailAddress: true, displayName: true, archivedAt: true, domain: { select: { lifecycle: true } } },
  },
  message: {
    include: {
      recipients: true,
      attachments: true,
      deliveryAttempts: {
        orderBy: { attemptNumber: "desc" as const },
        take: 1,
      },
    },
  },
} satisfies Prisma.MailboxItemInclude;

function serializeMailboxItem(
  item: Prisma.MailboxItemGetPayload<{ include: typeof mailboxInclude }>,
) {
  const message = item.message;
  return {
    ...serializeMailboxListItem(item),
    textBody: message.textBody,
  };
}

// The list carries a short preview only, never a full body.
function serializeMailboxListItem(
  item: Prisma.MailboxItemGetPayload<{ include: typeof mailboxInclude }>,
) {
  const message = item.message;
  return {
    id: message.id,
    accountId: item.accountId,
    direction: message.direction.toLowerCase(),
    fromAddress: message.fromAddress,
    toAddresses: recipientAddresses(message.recipients, "TO"),
    ccAddresses: recipientAddresses(message.recipients, "CC"),
    bccAddresses: recipientAddresses(message.recipients, "BCC"),
    subject: message.subject,
    preview: textPreview(message.textBody),
    hasAttachments: message.attachments.length > 0,
    isRead: item.isRead,
    isStarred: item.isStarred,
    labels: item.labels,
    createdAt: message.providerTimestamp ?? message.createdAt,
    account: { emailAddress: item.account.emailAddress, displayName: item.account.displayName },
    // An archived mailbox's mail can be read, never changed.
    readOnly: !isActiveMailbox(item.account),
    folder: item.folder,
    threadId: message.threadId,
    delivery: message.deliveryAttempts[0]
      ? {
          id: message.deliveryAttempts[0].id,
          status: message.deliveryAttempts[0].status,
          lastErrorCode: message.deliveryAttempts[0].lastErrorCode,
        }
      : null,
  };
}

/** The mailbox is in use: its domain is active and it isn't archived. */
function isActiveMailbox(account: { archivedAt: Date | null; domain: { lifecycle: string } }) {
  return account.archivedAt === null && account.domain.lifecycle === "ACTIVE";
}

/**
 * Throws MAILBOX_READ_ONLY when the copy exists but its mailbox is archived:
 * the API says why nothing changed.
 */
async function assertNotArchived(ctx: RequestContext, messageId: string, accountId: string) {
  const archived = await prisma.mailboxItem.count({
    where: { messageId, accountId, purgedAt: null, account: { NOT: ACTIVE_MAILBOX_ACCOUNT } },
  });
  if (archived > 0) throw new MailboxError("MAILBOX_READ_ONLY");
}

export type MailboxListFolder = MailboxFolder | "STARRED";

/** Counting stops here: past it the list says "many", and stays fast. */
const MAX_COUNTED = 10_000;

export async function listMailbox(ctx: RequestContext, input: {
  accountId?: string | null;
  domainId?: string | null;
  /**
   * Without an address or domain, which mailboxes: those in use (default)
   * or the archived ones. Naming an address or domain browses it
   * whatever its state.
   */
  scope?: "active" | "archived" | null;
  direction?: "INBOUND" | "OUTBOUND" | null;
  /** STARRED: starred mail in every folder but Trash. */
  folder?: MailboxListFolder | null;
  /** The search box, words and operators (`search-query.ts`). */
  search?: string | null;
  /** The reader's time zone, for `after:` and `before:` days. */
  timeZone?: string | null;
  limit: number;
  cursor?: string | null;
  unread?: boolean | null;
  hasAttachments?: boolean | null;
  label?: string | null;
  /**
   * One entry per conversation: its newest message that the list matches,
   * with the rest of the conversation summed up beside it.
   */
  conversations?: boolean;
}) {
  const cursor = decodeMailboxCursor(input.cursor);
  const where = Prisma.join(await listConditions(input), " AND ");
  const from = input.conversations ? CONVERSATION_FROM : LIST_FROM;
  const entries = input.conversations
    ? Prisma.sql`${where} AND ${newestOfConversation(where)}`
    : where;
  const pageWhere = cursor
    ? Prisma.sql`${entries} AND (mi.created_at, mi.id) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`
    : entries;
  const counting = input.conversations
    ? Prisma.sql`SELECT DISTINCT mi.account_id, m.thread_id ${LIST_FROM} WHERE ${where}`
    : Prisma.sql`SELECT 1 ${LIST_FROM} WHERE ${where}`;
  const [rows, counted] = await Promise.all([
    prisma.$queryRaw<Array<{ id: string; created_at: Date }>>`
      SELECT mi.id, mi.created_at ${from}
      WHERE ${pageWhere}
      ORDER BY mi.created_at DESC, mi.id DESC
      LIMIT ${input.limit + 1}`,
    prisma.$queryRaw<Array<{ total: bigint }>>`
      SELECT count(*) AS total FROM (
        ${counting} LIMIT ${MAX_COUNTED + 1}
      ) counted`,
  ]);
  const hasMore = rows.length > input.limit;
  const pageRows = hasMore ? rows.slice(0, input.limit) : rows;
  const items = pageRows.length
    ? await prisma.mailboxItem.findMany({
        where: { id: { in: pageRows.map((row) => row.id) } },
        include: mailboxInclude,
      })
    : [];
  const byId = new Map(items.map((item) => [item.id, item]));
  const ordered = pageRows.flatMap((row) => {
    const item = byId.get(row.id);
    return item ? [item] : [];
  });
  const lastRow = pageRows.at(-1);
  const total = Number(counted[0]?.total ?? 0);
  const conversations =
    input.conversations && ordered.length > 0
      ? await loadConversations(
          ordered.map((item) => ({ accountId: item.accountId, threadId: item.message.threadId })),
          await viewConditions(input),
        )
      : null;
  return {
    data: ordered.map((item) => ({
      ...serializeMailboxListItem(item),
      ...(conversations
        ? serializeConversation(item, conversations.get(conversationKey(item.accountId, item.message.threadId)) ?? [])
        : {}),
    })),
    pagination: {
      limit: input.limit,
      total: Math.min(total, MAX_COUNTED),
      totalCapped: total > MAX_COUNTED,
      hasMore,
      nextCursor: hasMore && lastRow ? encodeMailboxCursor(lastRow.created_at, lastRow.id) : null,
    },
  };
}

const LIST_FROM = Prisma.sql`
    FROM public.mailbox_items mi
    JOIN public.messages m ON m.id = mi.message_id
    JOIN public.accounts a ON a.id = mi.account_id
    JOIN public.domains d ON d.id = a.domain_id`;

/** The list's rows, each with its own conversation to compare others against. */
const CONVERSATION_FROM = Prisma.sql`${LIST_FROM}
    CROSS JOIN LATERAL (
      SELECT mi.id AS item_id, mi.created_at AS at, mi.account_id, m.thread_id
    ) entry`;

/**
 * True for a conversation's newest message among those the list matches. The
 * inner query reads the same tables under the same names, so the list's own
 * conditions apply to it unchanged.
 */
function newestOfConversation(where: Prisma.Sql) {
  return Prisma.sql`NOT EXISTS (
    SELECT 1 ${LIST_FROM}
    WHERE ${where}
      AND mi.account_id = entry.account_id
      AND m.thread_id = entry.thread_id
      AND (mi.created_at, mi.id) > (entry.at, entry.item_id)
  )`;
}

type ListScope = Omit<Parameters<typeof listMailbox>[1], "limit" | "cursor">;

type ConversationRow = {
  message_id: string;
  account_id: string;
  thread_id: string;
  folder: MailboxFolder;
  is_read: boolean;
  is_starred: boolean;
  labels: string[];
  direction: "INBOUND" | "OUTBOUND";
  from_address: string;
  in_view: boolean;
};

function conversationKey(accountId: string, threadId: string) {
  return `${accountId}:${threadId}`;
}

/**
 * Trash and Spam keep their own part of a conversation: what was deleted or
 * marked as spam doesn't show among the rest, nor the rest there.
 */
function conversationFolders(folder: MailboxFolder): Prisma.MailboxItemWhereInput["folder"] {
  return folder === "TRASH" || folder === "SPAM" ? folder : { notIn: ["TRASH", "SPAM"] };
}

function sameConversationPart(a: MailboxFolder, b: MailboxFolder) {
  const part = (folder: MailboxFolder) => (folder === "TRASH" || folder === "SPAM" ? folder : "MAIL");
  return part(a) === part(b);
}

/**
 * What the view holds, read or not: the Unread filter picks conversations,
 * and a change to one still covers all of it in the folder.
 */
async function viewConditions(input: ListScope) {
  return Prisma.join(await listConditions({ ...input, unread: null }, { anyReadState: true }), " AND ");
}

/** Every message of these conversations, oldest first, and whether the view holds it. */
async function loadConversations(
  wanted: Array<{ accountId: string; threadId: string }>,
  view: Prisma.Sql,
) {
  const keys = new Set(wanted.map((entry) => conversationKey(entry.accountId, entry.threadId)));
  const accountIds = [...new Set(wanted.map((entry) => entry.accountId))];
  const threadIds = [...new Set(wanted.map((entry) => entry.threadId))];
  const rows = await prisma.$queryRaw<ConversationRow[]>`
    SELECT mi.message_id, mi.account_id, m.thread_id, mi.folder, mi.is_read, mi.is_starred,
           mi.labels, m.direction, m.from_address, (${view}) AS in_view
    ${LIST_FROM}
    WHERE m.thread_id = ANY(${threadIds}::uuid[])
      AND mi.account_id = ANY(${accountIds}::uuid[])
      AND mi.purged_at IS NULL AND m.status = 'READY'
    ORDER BY mi.created_at, mi.id`;
  const conversations = new Map<string, ConversationRow[]>();
  for (const row of rows) {
    const key = conversationKey(row.account_id, row.thread_id);
    if (!keys.has(key)) continue;
    const entries = conversations.get(key);
    if (entries) entries.push(row);
    else conversations.set(key, [row]);
  }
  return conversations;
}

/** The fields a conversation's entry adds to, or changes on, its newest message. */
function serializeConversation(
  item: Prisma.MailboxItemGetPayload<{ include: typeof mailboxInclude }>,
  rows: ConversationRow[],
) {
  const shown = rows.filter((row) => sameConversationPart(row.folder, item.folder));
  // Changed since the page was read: the entry's own message still stands.
  const held = shown.filter((row) => row.in_view || row.message_id === item.messageId);
  const people = new Map<string, { address: string; you: boolean }>();
  for (const row of shown) {
    const you = row.direction === "OUTBOUND";
    const key = you ? "you" : (normalizedSenderAddress(row.from_address) ?? row.from_address);
    if (!people.has(key)) people.set(key, { address: row.from_address, you });
  }
  return {
    isRead: held.length > 0 ? held.every((row) => row.is_read) : item.isRead,
    isStarred: held.length > 0 ? held.some((row) => row.is_starred) : item.isStarred,
    labels: held.length > 0 ? [...new Set(held.flatMap((row) => row.labels))] : item.labels,
    conversation: {
      count: Math.max(1, shown.length),
      /** The newest message, in whichever folder: what opening it shows. */
      latestId: shown.at(-1)?.message_id ?? item.messageId,
      people: [...people.values()],
      /** The messages this view holds, oldest first: what a change covers. */
      messages: held.map((row) => ({
        id: row.message_id,
        direction: row.direction.toLowerCase(),
        folder: row.folder,
        isRead: row.is_read,
        isStarred: row.is_starred,
        labels: row.labels,
      })),
    },
  };
}

/** The list's conditions for a scope, folder and search. */
async function listConditions(input: ListScope, options: { anyReadState?: boolean } = {}) {
  const search = parseSearchQuery(input.search);
  if (options.anyReadState) search.unread = false;
  // Words that make no lexeme at all (only punctuation) match nothing.
  const prefixQuery = search.words.length
    ? (prefixTsQuery(await searchLexemes(search.words.join(" "))) ?? false)
    : null;
  return mailboxListConditions({ ...input, limit: 0 }, search, prefixQuery);
}

/** The words as the search documents store them (`simple`: lower case, split). */
async function searchLexemes(words: string) {
  const rows = await prisma.$queryRaw<Array<{ lexemes: string[] | null }>>`
    SELECT tsvector_to_array(to_tsvector('simple'::regconfig, ${words})) AS lexemes`;
  return rows[0]?.lexemes ?? [];
}

/**
 * Every lexeme as a prefix, all required: `'invo':* & 'anna':*`. Quotes
 * and backslashes are escaped the way tsquery input reads them.
 */
export function prefixTsQuery(lexemes: string[]): string | null {
  if (lexemes.length === 0) return null;
  return lexemes
    .map((lexeme) => `'${lexeme.replace(/\\/g, "\\\\").replace(/'/g, "''")}':*`)
    .join(" & ");
}

/**
 * The list's WHERE clause: live READY mail, the scope, the
 * folder and every filter. Every value is a bound parameter.
 */
function mailboxListConditions(
  input: Parameters<typeof listMailbox>[1],
  search: ParsedSearch,
  /** null: no words; false: words that can match nothing. */
  prefixQuery: string | null | false,
): Prisma.Sql[] {
  const conditions: Prisma.Sql[] = [
    Prisma.sql`mi.purged_at IS NULL`,
    Prisma.sql`m.status = 'READY'`,
  ];
  if (input.accountId) {
    conditions.push(Prisma.sql`mi.account_id = ${input.accountId}::uuid`);
  } else if (input.domainId) {
    conditions.push(Prisma.sql`a.domain_id = ${input.domainId}::uuid`);
  } else if (input.scope === "archived") {
    // ARCHIVED_MAILBOX_ACCOUNT in domains/domain/lifecycle.ts.
    conditions.push(
      Prisma.sql`a.deleted_at IS NULL AND d.lifecycle IN ('ARCHIVING', 'ARCHIVED', 'RESTORING')`,
    );
  } else {
    // ACTIVE_MAILBOX_ACCOUNT in domains/domain/lifecycle.ts.
    conditions.push(Prisma.sql`a.archived_at IS NULL AND d.lifecycle = 'ACTIVE'`);
  }

  // A search's `in:` wins over the folder the list was showing.
  const folder: SearchFolder | null = search.folder ?? input.folder ?? null;
  if (folder === "ANYWHERE") {
    // Every folder, Trash and Spam included.
  } else if (folder === "STARRED") {
    conditions.push(Prisma.sql`mi.is_starred AND mi.folder <> 'TRASH' AND mi.folder <> 'SPAM'`);
  } else if (folder) {
    conditions.push(Prisma.sql`mi.folder = ${folder}::"MailboxFolder"`);
  } else {
    conditions.push(Prisma.sql`mi.folder <> 'TRASH' AND mi.folder <> 'SPAM'`);
  }

  if (input.unread === true || search.unread) conditions.push(Prisma.sql`NOT mi.is_read`);
  if (search.starred) conditions.push(Prisma.sql`mi.is_starred`);
  for (const label of [...(input.label ? [input.label] : []), ...search.labels]) {
    conditions.push(Prisma.sql`${label} = ANY (mi.labels)`);
  }
  if (input.direction) {
    conditions.push(Prisma.sql`m.direction = ${input.direction}::"MessageDirection"`);
  }
  if (input.hasAttachments === true || search.hasAttachment) {
    conditions.push(Prisma.sql`EXISTS (
      SELECT 1 FROM public.message_attachments ma
      WHERE ma.message_id = m.id
    )`);
  }
  for (const value of search.from) {
    const pattern = likeContains(value);
    conditions.push(
      Prisma.sql`(m.from_address ILIKE ${pattern} OR coalesce(m.from_name, '') ILIKE ${pattern})`,
    );
  }
  for (const value of search.to) {
    const pattern = likeContains(value);
    conditions.push(Prisma.sql`EXISTS (
      SELECT 1 FROM public.message_recipients r
      WHERE r.message_id = m.id
        AND r.type IN ('TO', 'CC', 'BCC')
        AND (r.address ILIKE ${pattern} OR coalesce(r.display_name, '') ILIKE ${pattern})
    )`);
  }
  for (const value of search.addresses) {
    conditions.push(Prisma.sql`a.email_address ILIKE ${likeContains(value)}`);
  }
  if (search.after) {
    conditions.push(
      Prisma.sql`coalesce(m.provider_timestamp, m.created_at) >= ${startOfDayIn(search.after, input.timeZone)}`,
    );
  }
  if (search.before) {
    conditions.push(
      Prisma.sql`coalesce(m.provider_timestamp, m.created_at) < ${startOfDayIn(search.before, input.timeZone)}`,
    );
  }
  if (prefixQuery === false) {
    conditions.push(Prisma.sql`FALSE`);
  } else if (prefixQuery) {
    conditions.push(Prisma.sql`m.search_document @@ ${prefixQuery}::tsquery`);
  }
  for (const phrase of search.phrases) {
    conditions.push(
      Prisma.sql`m.search_document @@ phraseto_tsquery('simple'::regconfig, ${phrase})`,
    );
  }
  return conditions;
}

function encodeMailboxCursor(createdAt: Date, id: string) {
  return Buffer.from(
    JSON.stringify({ createdAt: createdAt.toISOString(), id }),
  ).toString("base64url");
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decodeMailboxCursor(value?: string | null) {
  if (!value) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(value, "base64url").toString("utf8"),
    ) as { createdAt?: string; id?: string };
    if (!parsed.createdAt || !parsed.id || !UUID.test(parsed.id)) return null;
    const createdAt = new Date(parsed.createdAt);
    if (Number.isNaN(createdAt.getTime())) return null;
    return { createdAt, id: parsed.id };
  } catch {
    return null;
  }
}

export async function getMailboxSummary(ctx: RequestContext) {
  const [folderGroups, labelRows, activeDrafts, unreadRows, starredRows] =
    await Promise.all([
    // Counts cover mailboxes in use only: archived ones are history.
    prisma.mailboxItem.groupBy({
      by: ["folder"],
      where: { purgedAt: null, account: ACTIVE_MAILBOX_ACCOUNT },
      _count: { _all: true },
    }),
    prisma.mailboxItem.findMany({
      where: {
        purgedAt: null,
        labels: { isEmpty: false },
        account: ACTIVE_MAILBOX_ACCOUNT,
      },
      select: { labels: true },
    }),
    prisma.draft.count({
      where: { status: "ACTIVE", account: ACTIVE_MAILBOX_ACCOUNT },
    }),
    // Unread and Starred count conversations, as their lists show them.
    prisma.$queryRaw<Array<{ account_id: string; conversations: bigint }>>`
      SELECT mi.account_id, count(DISTINCT m.thread_id) AS conversations ${LIST_FROM}
      WHERE ${Prisma.join(await listConditions({ folder: "INBOX", unread: true }), " AND ")}
      GROUP BY mi.account_id`,
    prisma.$queryRaw<Array<{ conversations: bigint }>>`
      SELECT count(DISTINCT (mi.account_id, m.thread_id)) AS conversations ${LIST_FROM}
      WHERE ${Prisma.join(await listConditions({ folder: "STARRED" }), " AND ")}`,
  ]);
  const folders = Object.fromEntries(
    folderGroups.map((group) => [group.folder, group._count._all]),
  );
  return {
    folders,
    unread: unreadRows.reduce((total, row) => total + Number(row.conversations), 0),
    starred: Number(starredRows[0]?.conversations ?? 0),
    drafts: activeDrafts,
    unreadByAccount: Object.fromEntries(
      unreadRows.map((row) => [row.account_id, Number(row.conversations)]),
    ),
    labels: [...new Set(labelRows.flatMap((row) => row.labels))].sort((a, b) =>
      a.localeCompare(b),
    ),
  };
}

/** A conversation opens with its newest messages, this many at most. */
const MAX_THREAD_SHOWN = 200;

const threadSelect = {
  messageId: true,
  accountId: true,
  folder: true,
  isRead: true,
  isStarred: true,
  labels: true,
  message: {
    select: {
      direction: true,
      fromAddress: true,
      subject: true,
      textBody: true,
      providerTimestamp: true,
      createdAt: true,
    },
  },
} satisfies Prisma.MailboxItemSelect;

export async function getMailboxMessage(ctx: RequestContext, input: {
  messageId: string;
  accountId?: string | null;
  markRead?: boolean;
  /** Opened as a conversation: reading it reads all of it. */
  wholeConversation?: boolean;
  allowRemoteContent?: boolean;
  /** The install's privacy setting: received mail's remote content loads at once with "load". */
  remoteContentDefault?: "block" | "load";
}) {
  const item = await prisma.mailboxItem.findFirst({
    where: {
      messageId: input.messageId,
      purgedAt: null,
      ...(input.accountId ? { accountId: input.accountId } : {}),
    },
    include: {
      ...mailboxInclude,
      message: {
        include: {
          ...mailboxInclude.message.include,
          storageObjects: true,
        },
      },
    },
  });
  if (!item) throw new MailboxError("MAILBOX_ITEM_NOT_FOUND");
  // "Always load from this sender": remote content loads for trusted senders
  // of received mail without asking each time.
  const senderAddress =
    item.message.direction === "INBOUND"
      ? normalizedSenderAddress(item.message.fromAddress)
      : null;
  const senderTrusted = senderAddress
    ? (await prisma.trustedSender.count({
        where: { address: senderAddress },
      })) > 0
    : false;
  // In Spam, "always load" and the "load" default don't apply: a forged From
  // could borrow a trusted name. Sent mail loads only on request.
  const allowRemoteContent =
    Boolean(input.allowRemoteContent) ||
    (item.message.direction === "INBOUND" &&
      item.folder !== "SPAM" &&
      (senderTrusted || input.remoteContentDefault === "load"));
  const htmlObject = item.message.storageObjects.find(
    (object) => object.kind === "HTML_BODY" && object.state === "AVAILABLE",
  );
  const rawHtml = htmlObject
    ? new TextDecoder().decode(
        await readMailObject({
          bucket: "bodies",
          key: htmlObject.objectKey,
        }),
      )
    : null;
  const htmlBody = rawHtml
    ? sanitizeEmailHtml(rawHtml, { allowRemoteContent })
    : null;
  const hasRemoteContent = Boolean(
    rawHtml && /<img\b[^>]*\bsrc\s*=\s*["']?https?:/i.test(rawHtml),
  );
  // Read before anything is marked read, so it says what was new.
  const conversation: Prisma.MailboxItemWhereInput = {
    accountId: item.accountId,
    purgedAt: null,
    folder: conversationFolders(item.folder),
    message: { threadId: item.message.threadId, status: "READY" },
  };
  const newest = await prisma.mailboxItem.findMany({
    where: conversation,
    select: threadSelect,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: MAX_THREAD_SHOWN,
  });
  const threadItems = newest.reverse();
  // An old message of a very long conversation still shows among its newest.
  if (threadItems.length > 0 && !threadItems.some((entry) => entry.messageId === item.messageId)) {
    threadItems.unshift(item);
  }
  // Opening an archived message never changes it.
  if (input.markRead && (input.wholeConversation || !item.isRead) && isActiveMailbox(item.account)) {
    await prisma.$transaction(async (transaction) => {
      const marked = await transaction.mailboxItem.updateMany({
        where: {
          ...(input.wholeConversation ? conversation : { id: item.id }),
          isRead: false,
          account: ACTIVE_MAILBOX_ACCOUNT,
        },
        data: { isRead: true },
      });
      if (marked.count === 0) return;
      await appendAuditEvent(transaction, ctx, {
        action: "mail.mark_read",
        targetType: "mailbox_item",
        targetId: item.id,
        ...(input.wholeConversation ? { safeMetadata: { affectedCount: marked.count } } : {}),
        recovery: { reversible: true },
      });
    });
  }
  return {
    ...serializeMailboxItem(item),
    htmlBody,
    remoteContentBlocked: !allowRemoteContent && hasRemoteContent,
    senderTrusted,
    canTrustSender: senderAddress !== null,
    rfcMessageId: item.message.rfcMessageId,
    inReplyTo: item.message.inReplyTo,
    references: item.message.references,
    headers: item.message.headers,
    // The raw original as received, kept for every received email.
    hasOriginal: item.message.storageObjects.some(
      (object) => object.kind === "RAW_SOURCE" && object.state === "AVAILABLE",
    ),
    thread: threadItems.map((threadItem) => ({
      id: threadItem.messageId,
      accountId: threadItem.accountId,
      direction: threadItem.message.direction.toLowerCase(),
      fromAddress: threadItem.message.fromAddress,
      subject: threadItem.message.subject,
      preview: textPreview(threadItem.message.textBody),
      folder: threadItem.folder,
      isRead: threadItem.isRead,
      isStarred: threadItem.isStarred,
      labels: threadItem.labels,
      createdAt:
        threadItem.message.providerTimestamp ?? threadItem.message.createdAt,
      isCurrent: threadItem.messageId === item.messageId,
    })),
    attachments: item.message.attachments.map((attachment) => ({
      id: attachment.id,
      filename: attachment.filename,
      contentType:
        attachment.detectedContentType ?? attachment.declaredContentType,
      sizeBytes:
        attachment.sizeBytes === null ? null : Number(attachment.sizeBytes),
      scanStatus: attachment.scanStatus,
      downloadable: attachmentDownloadable(attachment.scanStatus),
      riskReasons: attachmentRisks(attachment),
    })),
    // Why a received copy is, or isn't, in Spam: reason codes only.
    spam:
      item.message.direction === "INBOUND" && item.spamScore !== null
        ? { score: item.spamScore, reasons: item.spamReasons, verdict: item.spamVerdict }
        : null,
  };
}

export async function findLatestMailboxMessageFrom(ctx: RequestContext, input: {
  accountId: string;
  sender: string;
  since?: Date;
}) {
  const item = await prisma.mailboxItem.findFirst({
    where: {
      accountId: input.accountId,
      folder: "INBOX",
      purgedAt: null,
      message: {
        status: "READY",
        direction: "INBOUND",
        fromAddress: {
          contains: input.sender,
          mode: "insensitive",
        },
        ...(input.since ? { providerTimestamp: { gte: input.since } } : {}),
      },
    },
    orderBy: { message: { providerTimestamp: "desc" } },
    select: { messageId: true },
  });
  return item?.messageId ?? null;
}

export async function trashMailboxItem(ctx: RequestContext, input: {
  messageId: string;
  accountId: string;
}) {
  await assertNotArchived(ctx, input.messageId, input.accountId);
  const item = await prisma.mailboxItem.findFirst({
    where: {
      messageId: input.messageId,
      accountId: input.accountId,
      purgedAt: null,
      account: ACTIVE_MAILBOX_ACCOUNT,
    },
  });
  if (!item) throw new MailboxError("MAILBOX_ITEM_NOT_FOUND");
  const now = new Date();
  await prisma.$transaction(async (transaction) => {
    const changed = await transaction.mailboxItem.updateMany({
      where: { id: item.id, account: ACTIVE_MAILBOX_ACCOUNT },
      data: {
        folder: "TRASH",
        previousFolder:
          item.folder === "TRASH" ? item.previousFolder : item.folder,
        trashedAt: now,
        purgeEligibleAt: new Date(now.getTime() + TRASH_RETENTION_MS),
      },
    });
    if (changed.count === 0) throw new MailboxError("MAILBOX_READ_ONLY");
    await appendAuditEvent(transaction, ctx, {
      action: "mail.trash",
      targetType: "mailbox_item",
      targetId: item.id,
      recovery: { reversible: true },
    });
  });
}

export async function restoreMailboxItem(ctx: RequestContext, input: {
  messageId: string;
  accountId: string;
}) {
  await assertNotArchived(ctx, input.messageId, input.accountId);
  const item = await prisma.mailboxItem.findFirst({
    where: {
      messageId: input.messageId,
      accountId: input.accountId,
      folder: "TRASH",
      purgedAt: null,
      account: ACTIVE_MAILBOX_ACCOUNT,
    },
  });
  if (!item) throw new MailboxError("MAILBOX_ITEM_NOT_TRASHED");
  await prisma.$transaction(async (transaction) => {
    const changed = await transaction.mailboxItem.updateMany({
      where: { id: item.id, account: ACTIVE_MAILBOX_ACCOUNT },
      data: {
        folder: item.previousFolder ?? "INBOX",
        previousFolder: null,
        trashedAt: null,
        purgeEligibleAt: null,
      },
    });
    if (changed.count === 0) throw new MailboxError("MAILBOX_READ_ONLY");
    await appendAuditEvent(transaction, ctx, {
      action: "mail.restore",
      targetType: "mailbox_item",
      targetId: item.id,
      recovery: { reversible: true },
    });
  });
}

export async function requestPermanentPurge(ctx: RequestContext, input: {
  messageId: string;
  accountId: string;
}) {
  await assertNotArchived(ctx, input.messageId, input.accountId);
  const item = await prisma.mailboxItem.findFirst({
    where: {
      messageId: input.messageId,
      accountId: input.accountId,
      folder: "TRASH",
      purgedAt: null,
      account: ACTIVE_MAILBOX_ACCOUNT,
    },
  });
  if (!item) throw new MailboxError("MAILBOX_ITEM_NOT_TRASHED");
  const now = new Date();
  await prisma.$transaction(async (transaction) => {
    const changed = await transaction.mailboxItem.updateMany({
      where: { id: item.id, purgedAt: null, account: ACTIVE_MAILBOX_ACCOUNT },
      data: { purgedAt: now },
    });
    if (changed.count === 0) throw new MailboxError("MAILBOX_READ_ONLY");
    const purged = await requestPurgeIfUnreferenced(transaction, ctx, {
      messageId: input.messageId,
      now,
    });
    await appendAuditEvent(transaction, ctx, {
      action: "mail.purge.request",
      targetType: "mailbox_item",
      targetId: item.id,
      safeMetadata: { affectedCount: purged ? 1 : 0 },
      recovery: { reversible: false },
    });
  });
}

export async function requestEmptyTrash(ctx: RequestContext) {
  const now = new Date();
  return prisma.$transaction(async (transaction) => {
    const items = await transaction.mailboxItem.findMany({
      where: {
        folder: "TRASH",
        purgedAt: null,
        // An archived mailbox's Trash is history too.
        account: ACTIVE_MAILBOX_ACCOUNT,
      },
      select: { id: true, messageId: true },
    });
    if (items.length === 0) return 0;

    await transaction.mailboxItem.updateMany({
      where: {
        id: { in: items.map((item) => item.id) },
        folder: "TRASH",
        purgedAt: null,
        account: ACTIVE_MAILBOX_ACCOUNT,
      },
      data: { purgedAt: now },
    });

    const messageIds = [...new Set(items.map((item) => item.messageId))];
    for (const messageId of messageIds) {
      await requestPurgeIfUnreferenced(transaction, ctx, {
        messageId,
        now,
      });
    }

    await appendAuditEvent(transaction, ctx, {
      action: "mail.trash.empty",
      targetType: "mailbox",
      safeMetadata: {
        requestedCount: items.length,
        affectedCount: items.length,
      },
      recovery: { reversible: false },
    });
    return items.length;
  });
}

/** A file downloads once a scanner passed it, or when no scanner is configured. */
export function attachmentDownloadable(scanStatus: string) {
  return scanStatus === "CLEAN" || scanStatus === "UNSCANNED";
}

/**
 * Why a file is risky: what the worker found in it, and what its name says
 * (for files received before the rules ran, until the worker has looked at them).
 */
export function attachmentRisks(attachment: { filename: string; riskReasons: string[] }) {
  const reasons = new Set<string>([...attachment.riskReasons, ...nameRisks(attachment.filename)]);
  return RISK_REASONS.filter((reason) => reasons.has(reason));
}

export type BulkMailboxAction =
  | "trash"
  | "restore"
  | "markRead"
  | "markUnread"
  | "addLabel"
  | "removeLabel"
  /** Inbox → Archive: out of the Inbox, not deleted. */
  | "archive"
  /** Archive → Inbox. */
  | "moveToInbox"
  | "star"
  | "unstar"
  /** Inbox or Archive → Spam, marked by the owner. */
  | "spam"
  /** Spam → Inbox, marked by the owner. */
  | "notSpam"
  /** Takes back a Spam mark just made: back where it was, unmarked. */
  | "undoSpam";

/** The folder an action applies in, where it is limited to one. */
const ACTION_SOURCE: Partial<Record<BulkMailboxAction, Prisma.MailboxItemWhereInput["folder"]>> = {
  // Trash and restore only apply where they make sense: trashing
  // something already in Trash must not overwrite where it came from, and
  // restore only moves things out of Trash.
  trash: { not: "TRASH" },
  restore: "TRASH",
  archive: "INBOX",
  moveToInbox: "ARCHIVE",
  spam: { in: ["INBOX", "ARCHIVE"] },
  notSpam: "SPAM",
  undoSpam: "SPAM",
};

/** Spam marks are about senders: received mail only. */
const RECEIVED_ONLY: ReadonlySet<BulkMailboxAction> = new Set(["spam", "notSpam", "undoSpam"]);

export async function bulkMailboxAction(ctx: RequestContext, input: {
  targets: Array<{ messageId: string; accountId: string }>;
  action: BulkMailboxAction;
  label?: string | null;
}) {
  const targets = input.targets.map((target) => ({
    messageId: target.messageId,
    accountId: target.accountId,
  }));
  // Nothing in an archived mailbox changes: a request naming one is refused
  // whole.
  const archived = await prisma.mailboxItem.count({
    where: { OR: targets, purgedAt: null, account: { NOT: ACTIVE_MAILBOX_ACCOUNT } },
  });
  if (archived > 0) throw new MailboxError("MAILBOX_READ_ONLY");
  const items = await prisma.mailboxItem.findMany({
    where: {
      OR: targets,
      purgedAt: null,
      account: ACTIVE_MAILBOX_ACCOUNT,
      ...(ACTION_SOURCE[input.action] ? { folder: ACTION_SOURCE[input.action] } : {}),
      ...(RECEIVED_ONLY.has(input.action) ? { message: { direction: "INBOUND" } } : {}),
      ...(input.action === "undoSpam" ? { spamVerdict: "SPAM" } : {}),
    },
    select: {
      id: true,
      accountId: true,
      folder: true,
      previousFolder: true,
      labels: true,
      spamVerdict: true,
      message: { select: { fromAddress: true } },
    },
  });
  const now = new Date();
  await prisma.$transaction(async (transaction) => {
    for (const item of items) {
      // Guarded by the folder it was read in, so a change racing this one
      // can't be overwritten with stale state.
      const changed = await transaction.mailboxItem.updateMany({
        where: { id: item.id, folder: item.folder, account: ACTIVE_MAILBOX_ACCOUNT },
        data: bulkChange(input.action, item, input.label ?? null, now),
      });
      if (RECEIVED_ONLY.has(input.action) && changed.count === 1) {
        await learnFromMark(transaction, ctx, item, SPAM_VERDICT_AFTER[input.action as SpamAction]);
      }
    }
    await appendAuditEvent(transaction, ctx, {
      action: `mail.bulk.${input.action}`,
      targetType: "mailbox_item",
      safeMetadata: {
        requestedCount: input.targets.length,
        affectedCount: items.length,
      },
      recovery: { reversible: true },
    });
  });
  return items.length;
}

/** At most this many messages change in one "all results" request. */
export const MAX_BULK_ALL = 10_000;
const BULK_ALL_BATCH = 500;

/**
 * "All results": one change to every message a list shows, loaded or not.
 * The list's own conditions pick them, only mail that was there when the
 * request began, newest first, in batches of 500; each batch is one
 * transaction with its own audit event, through the same rules as a change
 * to selected messages (archived mailboxes refused, folder guards). At most
 * 10,000 change per request; `remaining` says more still match.
 */
export async function bulkMailboxActionForList(ctx: RequestContext, input: {
  list: Omit<Parameters<typeof listMailbox>[1], "limit" | "cursor">;
  action: BulkMailboxAction;
  label?: string | null;
}) {
  const [{ started }] = await prisma.$queryRaw<Array<{ started: Date }>>`SELECT clock_timestamp() AS started`;
  const conditions = await listConditions(input.list);
  conditions.push(Prisma.sql`mi.created_at <= ${started}`);
  const where = Prisma.join(conditions, " AND ");
  // A list of conversations changes whole conversations, also where it shows
  // only those with something unread.
  const view = input.list.conversations
    ? Prisma.sql`${await viewConditions(input.list)} AND mi.created_at <= ${started}`
    : null;
  let cursor: { createdAt: Date; id: string } | null = null;
  let matched = 0;
  let affected = 0;
  while (matched < MAX_BULK_ALL) {
    const pageWhere: Prisma.Sql = cursor
      ? Prisma.sql`${where} AND (mi.created_at, mi.id) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`
      : where;
    const rows: Array<{ id: string; created_at: Date; message_id: string; account_id: string; thread_id: string }> =
      await prisma.$queryRaw`
        SELECT mi.id, mi.created_at, mi.message_id, mi.account_id, m.thread_id ${LIST_FROM}
        WHERE ${pageWhere}
        ORDER BY mi.created_at DESC, mi.id DESC
        LIMIT ${Math.min(BULK_ALL_BATCH, MAX_BULK_ALL - matched)}`;
    if (rows.length === 0) break;
    affected += await bulkMailboxAction(ctx, {
      targets: view
        ? await conversationTargets(rows, view)
        : rows.map((row) => ({ messageId: row.message_id, accountId: row.account_id })),
      action: input.action,
      label: input.label,
    });
    matched += rows.length;
    const last = rows[rows.length - 1];
    cursor = { createdAt: last.created_at, id: last.id };
  }
  let remaining = false;
  if (matched >= MAX_BULK_ALL && cursor) {
    const more = await prisma.$queryRaw<Array<{ one: number }>>`
      SELECT 1 AS one ${LIST_FROM}
      WHERE ${where} AND (mi.created_at, mi.id) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)
      LIMIT 1`;
    remaining = more.length > 0;
  }
  return { matched, affected, remaining };
}

/** The matched messages and the rest of their conversations that the view holds. */
async function conversationTargets(
  rows: Array<{ message_id: string; account_id: string; thread_id: string }>,
  view: Prisma.Sql,
) {
  const conversations = await loadConversations(
    rows.map((row) => ({ accountId: row.account_id, threadId: row.thread_id })),
    view,
  );
  const targets = new Map(
    [
      ...rows,
      ...[...conversations.values()].flat().filter((row) => row.in_view),
    ].map((row) => [
      `${row.account_id}:${row.message_id}`,
      { messageId: row.message_id, accountId: row.account_id },
    ]),
  );
  return [...targets.values()];
}

type SpamAction = "spam" | "notSpam" | "undoSpam";
const SPAM_VERDICT_AFTER: Record<SpamAction, "SPAM" | "HAM" | null> = {
  spam: "SPAM",
  notSpam: "HAM",
  undoSpam: null,
};

/**
 * The owner's mark teaches this address's reputation for the sender and the
 * sender's domain. A changed mark moves its count rather than adding
 * one, so Spam then Not spam, or Spam then undo, never piles up.
 */
async function learnFromMark(
  transaction: Prisma.TransactionClient,
  ctx: RequestContext,
  item: { accountId: string; spamVerdict: string | null; message: { fromAddress: string } },
  after: "SPAM" | "HAM" | null,
) {
  const keys = reputationKeys(item.message.fromAddress);
  const before = item.spamVerdict;
  if (!keys || before === after) return;
  const spamDelta = (after === "SPAM" ? 1 : 0) - (before === "SPAM" ? 1 : 0);
  const hamDelta = (after === "HAM" ? 1 : 0) - (before === "HAM" ? 1 : 0);
  for (const [kind, value] of [["ADDRESS", keys.address], ["DOMAIN", keys.domain]] as const) {
    await transaction.$executeRaw`
      INSERT INTO public.sender_reputations AS r
        (account_id, kind, value, spam_count, ham_count)
      VALUES (${item.accountId}::uuid, ${kind}, ${value},
              GREATEST(0, ${spamDelta}::int), GREATEST(0, ${hamDelta}::int))
      ON CONFLICT (account_id, kind, value) DO UPDATE SET
        spam_count = GREATEST(0, r.spam_count + ${spamDelta}::int),
        ham_count = GREATEST(0, r.ham_count + ${hamDelta}::int),
        updated_at = now()`;
  }
}

function bulkChange(
  action: BulkMailboxAction,
  item: { folder: MailboxFolder; previousFolder: MailboxFolder | null; labels: string[] },
  label: string | null,
  now: Date,
): Prisma.MailboxItemUpdateManyMutationInput {
  switch (action) {
    case "trash":
      return {
        folder: "TRASH",
        previousFolder: item.folder,
        trashedAt: now,
        purgeEligibleAt: new Date(now.getTime() + TRASH_RETENTION_MS),
      };
    case "restore":
      return {
        folder: item.previousFolder ?? "INBOX",
        previousFolder: null,
        trashedAt: null,
        purgeEligibleAt: null,
      };
    case "archive":
      return { folder: "ARCHIVE" };
    case "moveToInbox":
      return { folder: "INBOX" };
    case "star":
      return { isStarred: true };
    case "unstar":
      return { isStarred: false };
    case "addLabel":
      return label ? { labels: [...new Set([...item.labels, label])].slice(0, 24) } : {};
    case "removeLabel":
      return label ? { labels: item.labels.filter((existing) => existing !== label) } : {};
    case "markRead":
      return { isRead: true };
    case "markUnread":
      return { isRead: false };
    case "spam":
      return { folder: "SPAM", previousFolder: item.folder, spamVerdict: "SPAM" };
    case "notSpam":
      return { folder: "INBOX", previousFolder: null, spamVerdict: "HAM" };
    case "undoSpam":
      return { folder: item.previousFolder ?? "INBOX", previousFolder: null, spamVerdict: null };
  }
}

export function mailboxCorrelationId() {
  return crypto.randomUUID();
}
