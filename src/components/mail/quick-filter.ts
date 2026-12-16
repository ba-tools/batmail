import type { MailFolder } from "@/components/mail/types";
import { mailboxHref, type MailboxScope } from "@/components/mail/mailbox-scope";
import {
  SEARCH_FOLDERS,
  emptySearch,
  formatSearchQuery,
  parseSearchQuery,
  type ParsedSearch,
} from "@/modules/search/domain/search-query";

/**
 * The list's All / Unread switch. "Unread" is the search `is:unread` kept in
 * the folder (or label) on screen, so it pages and counts on the server like
 * any search. A search that holds nothing but that is shown as the folder
 * with the switch on, not as search results.
 */
export type QuickFilter = {
  /** The folder the view stays in. */
  folder: MailFolder | null;
  /** The label the view stays in. */
  label: string | null;
  unread: boolean;
  /** The search is only the folder or label and `is:unread`. */
  plain: boolean;
};

function onlyFolderAndUnread(parsed: ParsedSearch) {
  const rest: ParsedSearch = { ...parsed, folder: null, unread: false, labels: parsed.labels.length === 1 ? [] : parsed.labels };
  return formatSearchQuery(rest) === "";
}

export function quickFilter(scope: MailboxScope): QuickFilter {
  if (!scope.search) {
    return { folder: scope.folder, label: scope.label, unread: false, plain: true };
  }
  const parsed = parseSearchQuery(scope.search);
  const plain = parsed.unread && onlyFolderAndUnread(parsed) && !(parsed.folder === null && parsed.labels.length === 0);
  const folder = parsed.folder && parsed.folder !== "ANYWHERE" ? (parsed.folder as MailFolder) : null;
  return { folder: plain ? folder : null, label: plain ? (parsed.labels[0] ?? null) : null, unread: parsed.unread, plain };
}

/**
 * Folders and labels list conversations, read or only unread ones. Search
 * results list messages one by one, so it's clear which one matched.
 */
export function showsConversations(scope: MailboxScope): boolean {
  return !scope.drafts && quickFilter(scope).plain;
}

/** Where the switch goes: this view with or without `is:unread`. */
export function quickFilterHref(scope: MailboxScope, unread: boolean): string {
  const keep = { accountId: scope.accountId, domainId: scope.domainId };
  const parsed = scope.search ? parseSearchQuery(scope.search) : emptySearch();
  if (!scope.search) {
    if (scope.folder && (SEARCH_FOLDERS as readonly string[]).includes(scope.folder)) {
      parsed.folder = scope.folder as ParsedSearch["folder"];
    }
    if (scope.label) parsed.labels = [scope.label];
  }
  parsed.unread = unread;
  if (!unread && onlyFolderAndUnread(parsed)) {
    // Nothing else is searched: back to the plain folder or label view.
    const label = parsed.labels[0] ?? null;
    const folder = parsed.folder && parsed.folder !== "ANYWHERE" ? (parsed.folder as MailFolder) : null;
    if (label && !folder) return mailboxHref({ ...keep, label, folder: null });
    return mailboxHref({ ...keep, folder: folder ?? "INBOX" });
  }
  return mailboxHref({ ...keep, folder: null, search: formatSearchQuery(parsed) || null });
}
