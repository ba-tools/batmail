// Shapes of the mailbox JSON API as the browser sees it.

/** STARRED is a view, not a folder: starred mail in every folder but Trash. */
export type MailFolder = "INBOX" | "SENT" | "ARCHIVE" | "TRASH" | "SPAM" | "STARRED";

export type DeliveryState = {
  id: string;
  status: string;
  lastErrorCode: string | null;
};

/** One message of a conversation, as the view holds it. */
export type ConversationMessage = {
  id: string;
  direction: "inbound" | "outbound";
  folder: MailFolder;
  isRead: boolean;
  isStarred: boolean;
  labels: string[];
};

export type ConversationInfo = {
  /** Every message in it, sent ones too. */
  count: number;
  /** The newest message, in whichever folder. */
  latestId: string;
  /** Who wrote in it, in order of appearance. */
  people: Array<{ address: string; you: boolean }>;
  /** The messages this view holds, oldest first: what a change covers. */
  messages: ConversationMessage[];
};

export type MailListItem = {
  id: string;
  accountId: string;
  direction: "inbound" | "outbound";
  fromAddress: string;
  toAddresses: string[];
  ccAddresses: string[];
  bccAddresses: string[];
  subject: string | null;
  preview: string | null;
  hasAttachments: boolean;
  isRead: boolean;
  isStarred: boolean;
  labels: string[];
  createdAt: string;
  folder: MailFolder;
  threadId: string;
  account: { emailAddress: string; displayName: string | null } | null;
  delivery: DeliveryState | null;
  /** Its mailbox is archived: it can be read, never changed. */
  readOnly?: boolean;
  /**
   * The row stands for a conversation, and this message is its newest here.
   * Read state, star and labels then speak for all of it. Missing where
   * messages are listed one by one, as in search results.
   */
  conversation?: ConversationInfo;
};

export type ThreadEntry = {
  id: string;
  accountId: string;
  direction: "inbound" | "outbound";
  fromAddress: string;
  subject: string | null;
  preview: string | null;
  isRead: boolean;
  createdAt: string;
  isCurrent: boolean;
  // Missing from messages saved for offline reading by an older version.
  folder?: MailFolder;
  isStarred?: boolean;
  labels?: string[];
};

export type AttachmentInfo = {
  id: string;
  filename: string;
  contentType: string | null;
  sizeBytes: number | null;
  scanStatus: "PENDING" | "CLEAN" | "INFECTED" | "ERROR" | "UNSCANNED" | string;
  downloadable: boolean;
  /**
   * Why the file could harm a device; a download needs confirming.
   * Missing from messages saved for offline reading by an older version.
   */
  riskReasons?: string[];
};

export type MessageDetail = Omit<MailListItem, "preview"> & {
  textBody: string | null;
  htmlBody: string | null;
  remoteContentBlocked: boolean;
  /** Why a received copy is, or isn't, in Spam: reason codes. Missing from older saved copies. */
  spam?: { score: number; reasons: string[]; verdict: string | null } | null;
  senderTrusted: boolean;
  canTrustSender: boolean;
  rfcMessageId: string | null;
  inReplyTo: string | null;
  references: string[];
  headers: Record<string, unknown> | null;
  hasOriginal?: boolean;
  thread: ThreadEntry[];
  attachments: AttachmentInfo[];
};

export type DraftListItem = {
  id: string;
  accountId: string;
  subject: string | null;
  textBody: string | null;
  revision: number;
  status: string;
  updatedAt: string;
  account: { emailAddress: string; displayName: string | null };
  recipients: Array<{ type: string; address: string; ordinal: number }>;
};

/** An archived address, for browsing its mail. */
export type ArchivedAddress = {
  id: string;
  emailAddress: string;
  displayName: string | null;
  domain: { id: string; name: string; lifecycle: string; archivedAt: string | null };
};

export type AddressOption = {
  id: string;
  emailAddress: string;
  displayName: string | null;
  isActive: boolean;
  domainId: string;
  /** Sanitized composer HTML. */
  signatureHtml?: string | null;
};

export type MailboxSummary = {
  folders: Partial<Record<MailFolder, number>>;
  unread: number;
  starred: number;
  drafts: number;
  unreadByAccount: Record<string, number>;
  labels: string[];
};

export type ListPage = {
  data: MailListItem[];
  pagination: {
    limit: number;
    total: number;
    /** More than `total` matched; counting stopped there. */
    totalCapped?: boolean;
    hasMore: boolean;
    nextCursor: string | null;
  };
};

export type BulkAction =
  | "delete"
  | "restore"
  | "markRead"
  | "markUnread"
  | "addLabel"
  | "removeLabel"
  | "archive"
  | "moveToInbox"
  | "star"
  | "unstar"
  | "spam"
  | "notSpam"
  | "undoSpam";

/** A mailbox item is one message as seen by one address. */
export type ItemKey = string;

export function itemKey(item: { id: string; accountId: string }): ItemKey {
  return `${item.accountId}:${item.id}`;
}
