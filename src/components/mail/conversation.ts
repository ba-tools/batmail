import type { OpenMessage } from "@/components/mail/mailbox-scope";
import {
  itemKey,
  type BulkAction,
  type ConversationMessage,
  type ItemKey,
  type MailListItem,
  type MessageDetail,
  type ThreadEntry,
} from "@/components/mail/types";

/**
 * What a list row stands for: one message, or a conversation as one mailbox
 * holds it. Rows, the open message and changes all meet here.
 */
export type MailRow = Pick<
  MailListItem,
  | "id"
  | "accountId"
  | "threadId"
  | "direction"
  | "folder"
  | "isRead"
  | "isStarred"
  | "labels"
  | "readOnly"
  | "conversation"
>;

/** One row's part of a change: exactly these messages. */
export type ChangeTarget = { key: ItemKey; accountId: string; ids: string[] };

/** A row's identity. A conversation keeps its own as replies arrive. */
export function rowKey(item: Pick<MailRow, "id" | "accountId" | "threadId" | "conversation">): ItemKey {
  return item.conversation ? `${item.accountId}:thread:${item.threadId}` : itemKey(item);
}

/** What opening a row shows: a conversation's newest message, in whichever folder. */
export function rowOpens(item: Pick<MailRow, "id" | "accountId" | "conversation">): OpenMessage {
  return { messageId: item.conversation?.latestId ?? item.id, accountId: item.accountId };
}

/** The open message is this row, or belongs to its conversation. */
export function rowShows(
  item: Pick<MailRow, "id" | "accountId" | "threadId" | "conversation">,
  open: OpenMessage,
  openThreadId: string | null,
): boolean {
  if (item.accountId !== open.accountId) return false;
  if (!item.conversation) return item.id === open.messageId;
  return (
    item.threadId === openThreadId ||
    item.conversation.latestId === open.messageId ||
    item.conversation.messages.some((message) => message.id === open.messageId)
  );
}

/** The messages of a row that the view holds, oldest first. */
export function rowMessages(item: MailRow): ConversationMessage[] {
  return (
    item.conversation?.messages ?? [
      {
        id: item.id,
        direction: item.direction,
        folder: item.folder,
        isRead: item.isRead,
        isStarred: item.isStarred,
        labels: item.labels,
      },
    ]
  );
}

function applies(action: BulkAction, message: ConversationMessage): boolean {
  switch (action) {
    case "archive":
      return message.folder === "INBOX";
    case "moveToInbox":
      return message.folder === "ARCHIVE";
    case "spam":
      // Spam marks are about senders: received mail only.
      return message.direction === "inbound" && (message.folder === "INBOX" || message.folder === "ARCHIVE");
    case "notSpam":
      return message.folder === "SPAM";
    default:
      return true;
  }
}

/**
 * The messages a change to this row covers: all of them that it can apply
 * to. Starring a conversation stars its newest message; unstarring clears
 * every star in it.
 */
export function changeTarget(action: BulkAction, item: MailRow): ChangeTarget | null {
  let messages = rowMessages(item).filter((message) => applies(action, message));
  if (item.conversation && action === "star") messages = messages.slice(-1);
  if (item.conversation && action === "unstar") messages = messages.filter((message) => message.isStarred);
  if (messages.length === 0) return null;
  return { key: rowKey(item), accountId: item.accountId, ids: messages.map((message) => message.id) };
}

export function canChange(action: BulkAction, item: MailRow): boolean {
  return changeTarget(action, item) !== null;
}

type Changeable = Pick<ConversationMessage, "folder" | "isRead" | "isStarred" | "labels">;

/** One message after a change, in views that still show it. */
export function changed<T extends Changeable>(message: T, action: BulkAction, label?: string): T {
  switch (action) {
    case "markRead":
      return { ...message, isRead: true };
    case "markUnread":
      return { ...message, isRead: false };
    case "star":
      return { ...message, isStarred: true };
    case "unstar":
      return { ...message, isStarred: false };
    case "addLabel":
      return label ? { ...message, labels: [...new Set([...message.labels, label])] } : message;
    case "removeLabel":
      return label ? { ...message, labels: message.labels.filter((entry) => entry !== label) } : message;
    case "archive":
      return { ...message, folder: "ARCHIVE" };
    case "moveToInbox":
    case "notSpam":
      return { ...message, folder: "INBOX" };
    case "spam":
      return { ...message, folder: "SPAM" };
    default:
      return message;
  }
}

/** Takes back exactly what a change touched; anything that changed since stays. */
function unchanged<T extends Changeable>(message: T, original: Changeable, action: BulkAction, label?: string): T {
  switch (action) {
    case "markRead":
    case "markUnread":
      return { ...message, isRead: original.isRead };
    case "star":
    case "unstar":
      return { ...message, isStarred: original.isStarred };
    case "addLabel":
    case "removeLabel": {
      if (!label) return message;
      const others = message.labels.filter((entry) => entry !== label);
      return { ...message, labels: original.labels.includes(label) ? [...others, label] : others };
    }
    case "archive":
    case "moveToInbox":
    case "notSpam":
    case "spam":
      return { ...message, folder: original.folder };
    default:
      return message;
  }
}

/** The row with these messages, and what it says about them all. */
function withMessages(item: MailListItem, messages: ConversationMessage[]): MailListItem {
  if (!item.conversation || messages.length === 0) return item;
  return {
    ...item,
    folder: messages.find((message) => message.id === item.id)?.folder ?? item.folder,
    isRead: messages.every((message) => message.isRead),
    isStarred: messages.some((message) => message.isStarred),
    labels: [...new Set(messages.flatMap((message) => message.labels))],
    conversation: { ...item.conversation, messages },
  };
}

export function changeRow(item: MailListItem, ids: ReadonlySet<string>, action: BulkAction, label?: string): MailListItem {
  if (!item.conversation) return ids.has(item.id) ? changed(item, action, label) : item;
  return withMessages(
    item,
    item.conversation.messages.map((message) => (ids.has(message.id) ? changed(message, action, label) : message)),
  );
}

/** The row without messages that left the view. */
export function dropFromRow(item: MailListItem, ids: ReadonlySet<string>): MailListItem {
  if (!item.conversation) return item;
  return withMessages(item, item.conversation.messages.filter((message) => !ids.has(message.id)));
}

/** A change leaves nothing of this row in the view. */
export function coversRow(item: MailRow, ids: ReadonlySet<string>): boolean {
  return rowMessages(item).every((message) => ids.has(message.id));
}

export function undoRowChange(
  current: MailListItem,
  original: MailListItem,
  ids: ReadonlySet<string>,
  action: BulkAction,
  label?: string,
): MailListItem {
  if (!current.conversation || !original.conversation) {
    return ids.has(current.id) ? unchanged(current, original, action, label) : current;
  }
  const now = new Map(current.conversation.messages.map((message) => [message.id, message]));
  const restored = original.conversation.messages.flatMap((message) => {
    const still = now.get(message.id);
    now.delete(message.id);
    if (!ids.has(message.id)) return still ? [still] : [];
    return [still ? unchanged(still, message, action, label) : message];
  });
  // Replies that arrived since come after.
  return withMessages(current, [...restored, ...now.values()]);
}

/** Everything in the row read, as opening it does on the server. */
export function readRow(item: MailListItem): MailListItem {
  if (item.isRead) return item;
  if (!item.conversation) return { ...item, isRead: true };
  return changeRow(item, new Set(item.conversation.messages.map((message) => message.id)), "markRead");
}

/**
 * The open conversation as a row, for when the list doesn't hold it (a link
 * from a notification, or a list still loading): its messages in the folder
 * on screen, else those beside the open one.
 */
export function openConversation(data: MessageDetail, folder: MailListItem["folder"] | null): MailRow {
  const inFolder = (wanted: string | null) => data.thread.filter((entry) => entry.folder === wanted);
  const entries = folder && inFolder(folder).length > 0 ? inFolder(folder) : inFolder(data.folder);
  if (entries.length === 0) return data;
  const messages = entries.map((entry) => ({
    id: entry.id,
    direction: entry.direction,
    folder: entry.folder ?? data.folder,
    isRead: entry.isRead,
    isStarred: entry.isStarred ?? false,
    labels: entry.labels ?? [],
  }));
  return {
    id: messages[messages.length - 1].id,
    accountId: data.accountId,
    threadId: data.threadId,
    direction: messages[messages.length - 1].direction,
    folder: messages[messages.length - 1].folder,
    isRead: messages.every((message) => message.isRead),
    isStarred: messages.some((message) => message.isStarred),
    labels: [...new Set(messages.flatMap((message) => message.labels))],
    readOnly: data.readOnly,
    conversation: { count: data.thread.length, latestId: data.thread.at(-1)?.id ?? data.id, people: [], messages },
  };
}

/** Who a reply answers: the open message when it was received, else the last received one. */
export function replyParent(data: Pick<MessageDetail, "id" | "direction" | "fromAddress" | "thread">):
  | Pick<ThreadEntry, "id" | "fromAddress">
  | null {
  if (data.direction === "inbound") return data;
  return data.thread.findLast((entry) => entry.direction === "inbound") ?? null;
}
