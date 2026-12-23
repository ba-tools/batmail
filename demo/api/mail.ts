// The mailbox, drafts and sending, answered from the demo's world in memory.

import type { ComposeAttachment, DraftData } from "@/components/compose/compose-api";
import type {
  AttachmentInfo,
  BulkAction,
  ConversationInfo,
  DraftListItem,
  MailboxSummary,
  MailFolder,
  MailListItem,
  MessageDetail,
  ThreadEntry,
} from "@/components/mail/types";
import { created, notFound, ok, type Call, type Handler, type Reply } from "./reply";
import { accountById, accounts, drafts, messages, newId, now, type Draft, type Message } from "./world";

type ListFilter = {
  folder: MailFolder | null;
  accountId: string | null;
  domainId: string | null;
  label: string | null;
  search: string | null;
};

const addressOf = (value: string) => value.match(/<([^>]+)>/)?.[1] ?? value;

function author(message: Message) {
  return message.from ?? accountById(message.accountId)!.emailAddress;
}

function inFolder(message: Message, folder: MailFolder | null) {
  if (folder === "STARRED") return message.isStarred && message.folder !== "TRASH" && message.folder !== "SPAM";
  if (folder) return message.folder === folder;
  return message.folder !== "TRASH" && message.folder !== "SPAM";
}

function matches(message: Message, filter: ListFilter) {
  if (!inFolder(message, filter.folder)) return false;
  if (filter.accountId && message.accountId !== filter.accountId) return false;
  if (filter.domainId && accountById(message.accountId)!.domainId !== filter.domainId) return false;
  if (filter.label && !message.labels.includes(filter.label)) return false;
  if (filter.search) {
    const words = filter.search.toLowerCase().split(/\s+/).filter(Boolean);
    const haystack = [message.subject, message.text, author(message), ...message.to].join(" ").toLowerCase();
    if (!words.every((word) => haystack.includes(word))) return false;
  }
  return true;
}

const newestFirst = (a: Message, b: Message) => b.at.localeCompare(a.at);
const oldestFirst = (a: Message, b: Message) => a.at.localeCompare(b.at);

function listed(message: Message): MailListItem {
  const account = accountById(message.accountId)!;
  return {
    id: message.id,
    threadId: message.threadId,
    accountId: message.accountId,
    direction: message.from ? "inbound" : "outbound",
    fromAddress: author(message),
    toAddresses: message.from ? [account.emailAddress] : message.to,
    ccAddresses: message.cc,
    bccAddresses: [],
    subject: message.subject,
    preview: message.text.replace(/\s+/g, " ").slice(0, 200),
    hasAttachments: message.attachments.length > 0,
    isRead: message.isRead,
    isStarred: message.isStarred,
    labels: message.labels,
    createdAt: message.at,
    folder: message.folder,
    account: { emailAddress: account.emailAddress, displayName: account.displayName },
    delivery: message.from ? null : { id: `${message.id}-delivery`, status: "DELIVERED", lastErrorCode: null },
  };
}

function threadOf(message: Message) {
  return messages.filter((each) => each.threadId === message.threadId && each.accountId === message.accountId);
}

function conversationRow(shown: Message[]): MailListItem {
  const newest = [...shown].sort(newestFirst)[0]!;
  const whole = threadOf(newest).sort(oldestFirst);
  const people = new Map<string, { address: string; you: boolean }>();
  for (const each of whole) {
    const address = author(each);
    if (!people.has(address)) people.set(address, { address, you: !each.from });
  }
  const conversation: ConversationInfo = {
    count: whole.length,
    latestId: whole.at(-1)!.id,
    people: [...people.values()],
    messages: [...shown].sort(oldestFirst).map((each) => ({
      id: each.id,
      direction: each.from ? "inbound" : "outbound",
      folder: each.folder,
      isRead: each.isRead,
      isStarred: each.isStarred,
      labels: each.labels,
    })),
  };
  return {
    ...listed(newest),
    isRead: shown.every((each) => each.isRead),
    isStarred: shown.some((each) => each.isStarred),
    labels: [...new Set(shown.flatMap((each) => each.labels))],
    conversation,
  };
}

function filterFrom(url: URL): ListFilter {
  const params = url.searchParams;
  const folder = params.get("folder")?.toUpperCase() as MailFolder | undefined;
  return {
    folder: folder ?? null,
    accountId: params.get("accountId"),
    domainId: params.get("domainId"),
    label: params.get("label"),
    search: params.get("search"),
  };
}

function list(call: Call): Reply {
  const filter = filterFrom(call.url);
  const found = messages.filter((message) => matches(message, filter)).sort(newestFirst);
  let rows: MailListItem[];
  if (call.url.searchParams.get("conversations") === "1") {
    const groups = new Map<string, Message[]>();
    for (const message of found) {
      const key = `${message.accountId}:${message.threadId}`;
      groups.set(key, [...(groups.get(key) ?? []), message]);
    }
    rows = [...groups.values()].map(conversationRow);
  } else {
    rows = found.map(listed);
  }
  const limit = Number(call.url.searchParams.get("limit") ?? 50);
  return ok({ data: rows, pagination: { limit, total: rows.length, hasMore: false, nextCursor: null } });
}

function attachmentInfo(message: Message): AttachmentInfo[] {
  return message.attachments.map((file) => ({
    ...file,
    scanStatus: "CLEAN",
    // Files of the example mail are served from demo/public; files "sent"
    // in the demo never left the browser.
    downloadable: !file.id.startsWith(UPLOAD_PREFIX),
    riskReasons: [],
  }));
}

function detail(call: Call, messageId: string): Reply {
  const message = messages.find((each) => each.id === messageId);
  if (!message) return notFound();
  const passive = call.url.searchParams.get("passive") === "1";
  const whole = threadOf(message).sort(oldestFirst);
  if (!passive) {
    const opened = call.url.searchParams.get("conversation") === "1" ? whole : [message];
    for (const each of opened) if (each.folder === message.folder || each.id === message.id) each.isRead = true;
  }
  const thread: ThreadEntry[] = whole
    .filter((each) => each.id === message.id || (each.folder !== "TRASH" && each.folder !== "SPAM"))
    .map((each) => ({
      id: each.id,
      accountId: each.accountId,
      direction: each.from ? "inbound" : "outbound",
      fromAddress: author(each),
      subject: each.subject,
      preview: each.text.replace(/\s+/g, " ").slice(0, 200),
      isRead: each.isRead,
      createdAt: each.at,
      isCurrent: each.id === message.id,
      folder: each.folder,
      isStarred: each.isStarred,
      labels: each.labels,
    }));
  const { preview: _preview, ...item } = listed(message);
  const body: MessageDetail = {
    ...item,
    textBody: message.text,
    htmlBody: null,
    remoteContentBlocked: false,
    spam: message.spam,
    senderTrusted: false,
    canTrustSender: Boolean(message.from),
    rfcMessageId: `<${message.id}@example.com>`,
    inReplyTo: null,
    references: [],
    headers: null,
    hasOriginal: false,
    thread,
    attachments: attachmentInfo(message),
  };
  return ok({ data: body });
}

function apply(message: Message, action: BulkAction, label?: string) {
  switch (action) {
    case "delete":
      if (message.folder !== "TRASH") [message.previousFolder, message.folder] = [message.folder, "TRASH"];
      break;
    case "restore":
    case "undoSpam":
      message.folder = message.previousFolder ?? (message.from ? "INBOX" : "SENT");
      message.previousFolder = null;
      break;
    case "markRead":
      message.isRead = true;
      break;
    case "markUnread":
      message.isRead = false;
      break;
    case "addLabel":
      if (label && !message.labels.includes(label)) message.labels = [...message.labels, label];
      break;
    case "removeLabel":
      message.labels = message.labels.filter((each) => each !== label);
      break;
    case "archive":
      message.folder = "ARCHIVE";
      break;
    case "moveToInbox":
    case "notSpam":
      message.folder = message.from ? "INBOX" : "SENT";
      message.previousFolder = null;
      break;
    case "star":
      message.isStarred = true;
      break;
    case "unstar":
      message.isStarred = false;
      break;
    case "spam":
      [message.previousFolder, message.folder] = [message.folder, "SPAM"];
      break;
  }
}

function bulk(call: Call): Reply {
  const targets = (call.body?.targets ?? []) as Array<{ messageId: string; accountId: string }>;
  const action = call.body?.action as BulkAction;
  const label = call.body?.label as string | undefined;
  let affected = 0;
  for (const target of targets) {
    const message = messages.find((each) => each.id === target.messageId && each.accountId === target.accountId);
    if (message) {
      apply(message, action, label);
      affected += 1;
    }
  }
  return ok({ success: true, affected });
}

function bulkAll(call: Call): Reply {
  const scope = (call.body?.list ?? {}) as Partial<ListFilter>;
  const filter: ListFilter = {
    folder: scope.folder ?? null,
    accountId: scope.accountId ?? null,
    domainId: scope.domainId ?? null,
    label: scope.label ?? null,
    search: scope.search ?? null,
  };
  const found = messages.filter((message) => matches(message, filter));
  for (const message of found) apply(message, call.body?.action as BulkAction, call.body?.label as string | undefined);
  return ok({ success: true, matched: found.length, affected: found.length, remaining: false });
}

function purge(call: Call): Reply {
  const remove = (keep: (message: Message) => boolean) => {
    const before = messages.length;
    const kept = messages.filter(keep);
    messages.splice(0, messages.length, ...kept);
    return before - kept.length;
  };
  if (call.body?.scope === "all") return ok({ affected: remove((message) => message.folder !== "TRASH") });
  return ok({ affected: remove((message) => message.id !== call.body?.messageId) });
}

export function summary(): MailboxSummary {
  const folders: Partial<Record<MailFolder, number>> = {};
  for (const message of messages) folders[message.folder] = (folders[message.folder] ?? 0) + 1;
  const unreadByAccount: Record<string, number> = {};
  for (const account of accounts) {
    const threads = new Set(
      messages
        .filter((each) => each.accountId === account.id && each.folder === "INBOX" && !each.isRead)
        .map((each) => each.threadId),
    );
    if (threads.size > 0) unreadByAccount[account.id] = threads.size;
  }
  const starred = new Set(
    messages.filter((each) => inFolder(each, "STARRED")).map((each) => `${each.accountId}:${each.threadId}`),
  );
  return {
    folders,
    unread: Object.values(unreadByAccount).reduce((total, count) => total + count, 0),
    starred: starred.size,
    drafts: drafts.length,
    unreadByAccount,
    labels: [...new Set(messages.flatMap((each) => each.labels))].sort((a, b) => a.localeCompare(b)),
  };
}

// --- Drafts and sending ----------------------------------------------------------

const UPLOAD_PREFIX = "demo-upload-";
const uploads = new Map<string, ComposeAttachment[]>();
const filesOf = (draft: Draft) => uploads.get(draft.id) ?? [];

/** A file attached in the composer: kept by name and size only. */
export function attachToDraft(
  draftId: string,
  file: { name: string; type: string; size: number },
  key: string | null,
): Reply {
  const draft = drafts.find((each) => each.id === draftId);
  if (!draft) return notFound();
  const attachment: ComposeAttachment = {
    id: `${UPLOAD_PREFIX}${newId("f")}`,
    filename: file.name,
    contentType: file.type || "application/octet-stream",
    sizeBytes: file.size,
    state: "READY",
    rejectReason: null,
    clientUploadKey: key,
  };
  uploads.set(draft.id, [...filesOf(draft), attachment]);
  draft.revision += 1;
  return ok({ data: { revision: draft.revision, attachments: filesOf(draft), replayed: false } });
}

function draftData(draft: Draft): DraftData {
  return {
    id: draft.id,
    accountId: draft.accountId,
    revision: draft.revision,
    status: "ACTIVE",
    subject: draft.subject,
    textBody: draft.text,
    htmlBody: draft.html,
    includeSignature: draft.includeSignature,
    recipients: draft.recipients,
    attachments: filesOf(draft),
  };
}

function draftListItem(draft: Draft): DraftListItem {
  const account = accountById(draft.accountId)!;
  return {
    id: draft.id,
    accountId: draft.accountId,
    subject: draft.subject,
    textBody: draft.text,
    revision: draft.revision,
    status: "ACTIVE",
    updatedAt: draft.updatedAt,
    account: { emailAddress: account.emailAddress, displayName: account.displayName },
    recipients: draft.recipients.map((recipient, ordinal) => ({ ...recipient, ordinal })),
  };
}

const escapeHtml = (value: string) =>
  value.replace(/[&<>"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[character]!);

/** Tags removed until none is left, so a nested one can't put a tag back together. */
function withoutTags(html: string) {
  let text = html;
  let before: string;
  do {
    before = text;
    text = text.replace(/<[^>]*>/g, "");
  } while (text !== before);
  return text;
}

/** The draft's plain text. `&amp;` is decoded last, so `&amp;lt;` stays `&lt;`. */
const textFromHtml = (html: string) =>
  withoutTags(html.replace(/<\/(p|div|li|h\d)>|<br\s*\/?>/gi, "\n"))
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

function createDraft(call: Call): Reply {
  const input = call.body ?? {};
  const mode = (input.mode as string) ?? "new";
  const parent = messages.find((each) => each.id === input.parentMessageId) ?? null;
  const accountId = (input.accountId as string) ?? parent?.accountId ?? accounts[0]!.id;
  const draft: Draft = {
    id: newId("r"),
    accountId,
    threadId: mode === "forward" ? null : (parent?.threadId ?? null),
    parentMessageId: parent?.id ?? null,
    subject: (input.subject as string | undefined) ?? null,
    html: (input.html as string | undefined) ?? null,
    text: (input.text as string | undefined) ?? null,
    recipients: ((input.recipients as Draft["recipients"] | undefined) ?? []).map(({ type, address }) => ({
      type,
      address,
    })),
    revision: 1,
    includeSignature: true,
    updatedAt: now(),
  };
  if (parent && mode !== "new") {
    const bare = parent.subject.replace(/^((re|fwd?):\s*)+/i, "");
    draft.subject ??= `${mode === "forward" ? "Fwd" : "Re"}: ${bare}`;
    if (mode !== "forward" && draft.recipients.length === 0) {
      const to = parent.from ? [addressOf(parent.from)] : parent.to.map(addressOf);
      const cc = mode === "replyAll" ? parent.cc.map(addressOf) : [];
      draft.recipients = [
        ...to.map((address) => ({ type: "TO" as const, address })),
        ...cc.map((address) => ({ type: "CC" as const, address })),
      ];
    }
    if (draft.html === null) {
      const quoted = escapeHtml(parent.text).replace(/\n/g, "<br>");
      draft.html = `<p></p><blockquote><p>${escapeHtml(author(parent))} wrote:</p><p>${quoted}</p></blockquote>`;
    }
  }
  drafts.unshift(draft);
  return created({ data: { ...draftData(draft), attachments: [] } });
}

function saveDraft(call: Call, draft: Draft): Reply {
  const input = call.body ?? {};
  if (typeof input.expectedRevision === "number" && input.expectedRevision !== draft.revision) {
    return { status: 409, body: { error: "REVISION_CONFLICT" } };
  }
  if (typeof input.accountId === "string") draft.accountId = input.accountId;
  if (typeof input.subject === "string") draft.subject = input.subject;
  if (typeof input.html === "string") {
    draft.html = input.html;
    draft.text = textFromHtml(input.html);
  }
  if (typeof input.includeSignature === "boolean") draft.includeSignature = input.includeSignature;
  if (Array.isArray(input.recipients)) {
    draft.recipients = (input.recipients as Draft["recipients"]).map(({ type, address }) => ({ type, address }));
  }
  draft.revision += 1;
  draft.updatedAt = now();
  return ok({ data: draftData(draft) });
}

function sendDraft(draft: Draft): Reply {
  const account = accountById(draft.accountId)!;
  const sent: Message = {
    id: newId("m"),
    threadId: draft.threadId ?? newId("t"),
    accountId: draft.accountId,
    from: null,
    to: draft.recipients.filter((each) => each.type === "TO").map((each) => each.address),
    cc: draft.recipients.filter((each) => each.type === "CC").map((each) => each.address),
    subject: draft.subject ?? "",
    text: draft.text ?? textFromHtml(draft.html ?? ""),
    at: now(),
    folder: "SENT",
    previousFolder: null,
    isRead: true,
    isStarred: false,
    labels: [],
    attachments: filesOf(draft).map(({ id, filename, contentType, sizeBytes }) => ({
      id,
      filename,
      contentType,
      sizeBytes,
    })),
    spam: null,
  };
  if (sent.to.length === 0) sent.to = [account.emailAddress];
  uploads.delete(draft.id);
  messages.push(sent);
  drafts.splice(drafts.indexOf(draft), 1);
  return {
    status: 200,
    body: { data: { messageId: sent.id } },
    notice: "This is a demo: the message is in Sent, but nothing left your browser.",
  };
}

// --- Routes ------------------------------------------------------------------------

export const mailRoutes: Handler = (call) => {
  const [first, second, third] = call.parts;
  const { method } = call;

  if (first === "emails") {
    if (!second && method === "GET") return list(call);
    if (second === "bulk" && third === "all") return bulkAll(call);
    if (second === "bulk") return bulk(call);
    if (second && !third && method === "GET") return detail(call, second);
    if (second && !third && (method === "PATCH" || method === "DELETE")) {
      const message = messages.find((each) => each.id === second);
      if (!message) return notFound();
      apply(message, call.body?.action === "restore" ? "restore" : "delete");
      return ok();
    }
  }
  if (first === "mailbox") {
    if (second === "summary") return ok({ data: summary() });
    if (second === "purge") return purge(call);
    if (second === "reconcile") return ok({ queued: 0 });
  }
  if (first === "drafts") {
    if (!second && method === "GET") return ok({ data: drafts.map(draftListItem) });
    if (!second && method === "POST") return createDraft(call);
    const draft = drafts.find((each) => each.id === second);
    if (!draft) return notFound();
    if (third === "send") return sendDraft(draft);
    if (third === "attachments" && method === "DELETE") {
      uploads.set(
        draft.id,
        filesOf(draft).filter((each) => each.id !== call.parts[3]),
      );
      draft.revision += 1;
      return ok({ data: { revision: draft.revision } });
    }
    if (method === "GET") return ok({ data: draftData(draft) });
    if (method === "PATCH") return saveDraft(call, draft);
    if (method === "DELETE") {
      drafts.splice(drafts.indexOf(draft), 1);
      return ok({ success: true });
    }
  }
  if (first === "contacts") {
    const query = (call.url.searchParams.get("q") ?? call.url.searchParams.get("query") ?? "").toLowerCase();
    const people = new Map<string, string | null>();
    for (const message of messages) {
      for (const value of message.from ? [message.from] : message.to) {
        const address = addressOf(value);
        const name = value.includes("<") ? value.replace(/\s*<.*$/, "") : null;
        if (!people.has(address)) people.set(address, name);
      }
    }
    const data = [...people]
      .filter(([address, name]) => !query || address.includes(query) || name?.toLowerCase().includes(query))
      .slice(0, 8)
      .map(([address, name]) => ({ address, name }));
    return ok({ data });
  }
  if (first === "trusted-senders" && method === "POST") return ok({ success: true, created: true });
  return null;
};
