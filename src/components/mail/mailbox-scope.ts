import type { MailFolder } from "@/components/mail/types";

/**
 * What the mailbox shows, read from the URL so it survives reloads and the
 * back button. Only ids and the reader's own search words go in the URL,
 * never mail content.
 */
export type MailboxScope = {
  /** null with a label or a search: every folder except Trash. */
  folder: MailFolder | null;
  drafts: boolean;
  accountId: string | null;
  domainId: string | null;
  label: string | null;
  search: string | null;
};

export type OpenMessage = { messageId: string; accountId: string };

const FOLDERS = new Set<MailFolder>(["INBOX", "SENT", "ARCHIVE", "TRASH", "SPAM", "STARRED"]);

type ParamSource = Pick<URLSearchParams, "get">;

export function readScope(params: ParamSource): MailboxScope {
  const drafts = params.get("view") === "drafts";
  const label = params.get("label")?.trim() || null;
  const rawFolder = params.get("folder")?.toUpperCase() as MailFolder | undefined;
  const search = params.get("search")?.trim() || null;
  // A search covers every folder but Trash unless it names one (`in:`).
  const folder =
    rawFolder && FOLDERS.has(rawFolder)
      ? rawFolder
      : drafts || label || search
        ? null
        : "INBOX";
  return {
    folder: drafts ? null : folder,
    drafts,
    accountId: params.get("accountId") || null,
    domainId: params.get("accountId") ? null : params.get("domainId") || null,
    label,
    search,
  };
}

export function readOpenMessage(params: ParamSource): OpenMessage | null {
  const messageId = params.get("message");
  const accountId = params.get("messageAccountId");
  return messageId && accountId ? { messageId, accountId } : null;
}

export function scopeKey(scope: MailboxScope): string {
  return JSON.stringify([
    scope.folder,
    scope.drafts,
    scope.accountId,
    scope.domainId,
    scope.label,
    scope.search,
  ]);
}

/** The mailbox URL for a scope, optionally with a message open. */
export function mailboxHref(
  scope: Partial<MailboxScope>,
  open?: OpenMessage | null,
): string {
  const params = new URLSearchParams();
  if (scope.drafts) params.set("view", "drafts");
  else if (scope.folder && !(scope.folder === "INBOX" && !scope.label && !scope.search)) {
    params.set("folder", scope.folder);
  }
  if (scope.accountId) params.set("accountId", scope.accountId);
  else if (scope.domainId) params.set("domainId", scope.domainId);
  if (scope.label) params.set("label", scope.label);
  if (scope.search) params.set("search", scope.search);
  if (open) {
    params.set("message", open.messageId);
    params.set("messageAccountId", open.accountId);
  }
  const query = params.toString();
  return query ? `/?${query}` : "/";
}

/** Folder navigation keeps the address or domain scope, and drops the rest. */
export function folderHref(
  current: MailboxScope,
  target: MailFolder | "DRAFTS",
): string {
  return mailboxHref({
    folder: target === "DRAFTS" ? null : target,
    drafts: target === "DRAFTS",
    accountId: current.accountId,
    domainId: current.domainId,
  });
}
