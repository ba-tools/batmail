import type {
  AddressOption,
  ArchivedAddress,
  BulkAction,
  DraftListItem,
  ListPage,
  MailboxSummary,
  MessageDetail,
} from "@/components/mail/types";
import type { MailboxScope } from "@/components/mail/mailbox-scope";
import { showsConversations } from "@/components/mail/quick-filter";
import { apiFetch } from "@/platform/http/client-fetch";

export class MailApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string | null,
    /** Recipients a send was refused for (on the suppression list). */
    public readonly suppressed: string[] = [],
  ) {
    super(code ?? `HTTP ${status}`);
    this.name = "MailApiError";
  }
}

/** The recipients a refused send names (`RECIPIENT_SUPPRESSED`). */
export function suppressedAddresses(body: unknown): string[] {
  const list = (body as { suppressed?: unknown } | null)?.suppressed;
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry: unknown) =>
    entry && typeof entry === "object" && typeof (entry as { address?: unknown }).address === "string"
      ? [(entry as { address: string }).address]
      : [],
  );
}

async function request<T>(input: string, init?: RequestInit): Promise<T> {
  const response = await apiFetch(input, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
    cache: "no-store",
  });
  const body = (await response.json().catch(() => null)) as
    | (T & { error?: string; suppressed?: unknown })
    | null;
  if (!response.ok) {
    throw new MailApiError(
      response.status,
      typeof body?.error === "string" ? body.error : null,
      suppressedAddresses(body),
    );
  }
  return body as T;
}

export const PAGE_SIZE = 50;

export function listQuery(scope: MailboxScope, cursor?: string | null) {
  const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (scope.folder) params.set("folder", scope.folder);
  if (scope.accountId) params.set("accountId", scope.accountId);
  if (scope.domainId) params.set("domainId", scope.domainId);
  if (scope.label) params.set("label", scope.label);
  if (scope.search) {
    params.set("search", scope.search);
    // `after:` and `before:` mean the reader's own days.
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (timeZone) params.set("timeZone", timeZone);
  }
  if (showsConversations(scope)) params.set("conversations", "1");
  if (cursor) params.set("cursor", cursor);
  return params;
}

export const mailApi = {
  list(scope: MailboxScope, cursor?: string | null, signal?: AbortSignal) {
    return request<ListPage>(`/api/emails?${listQuery(scope, cursor)}`, {
      signal,
    });
  },
  drafts(signal?: AbortSignal) {
    return request<{ data: DraftListItem[] }>("/api/drafts", { signal });
  },
  message(
    messageId: string,
    accountId: string,
    options: {
      remoteContent?: boolean;
      passive?: boolean;
      /** Opened as a conversation: all of it is read. */
      conversation?: boolean;
      signal?: AbortSignal;
    } = {},
  ) {
    const params = new URLSearchParams({ accountId });
    if (options.remoteContent) params.set("remoteContent", "allow");
    if (options.passive) params.set("passive", "1");
    if (options.conversation) params.set("conversation", "1");
    return request<{ data: MessageDetail }>(
      `/api/emails/${encodeURIComponent(messageId)}?${params}`,
      { signal: options.signal },
    );
  },
  summary(signal?: AbortSignal) {
    return request<{ data: MailboxSummary }>("/api/mailbox/summary", {
      signal,
    });
  },
  addresses(signal?: AbortSignal) {
    return request<{ data: AddressOption[] }>("/api/accounts", { signal });
  },
  /** Archived addresses, for browsing their mail. */
  archivedAddresses(signal?: AbortSignal) {
    return request<{ data: ArchivedAddress[] }>("/api/accounts?scope=archived", { signal });
  },
  bulk(
    targets: Array<{ messageId: string; accountId: string }>,
    action: BulkAction,
    label?: string,
  ) {
    return request<{ success: true; affected: number }>("/api/emails/bulk", {
      method: "POST",
      body: JSON.stringify({ targets, action, label }),
    });
  },
  /** One change to every message the list shows, after a second confirmation. */
  bulkAll(scope: MailboxScope, action: BulkAction, label?: string) {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || null;
    return request<{ success: true; matched: number; affected: number; remaining: boolean }>(
      "/api/emails/bulk/all",
      {
        method: "POST",
        body: JSON.stringify({
          list: {
            accountId: scope.accountId,
            domainId: scope.domainId,
            folder: scope.folder,
            label: scope.label,
            search: scope.search,
            timeZone,
            ...(showsConversations(scope) ? { conversations: true } : {}),
          },
          action,
          label,
          confirmation: "ALL RESULTS",
        }),
      },
    );
  },
  emptyTrash() {
    return request<{ affected: number }>("/api/mailbox/purge", {
      method: "POST",
      body: JSON.stringify({ scope: "all", confirmation: "EMPTY TRASH" }),
    });
  },
  purgeOne(messageId: string, accountId: string) {
    return request<{ affected?: number }>("/api/mailbox/purge", {
      method: "POST",
      body: JSON.stringify({
        messageId,
        accountId,
        confirmation: "PERMANENTLY PURGE",
      }),
    });
  },
  checkMissedMail() {
    return request<{ queued?: number }>("/api/mailbox/reconcile", {
      method: "POST",
    });
  },
  trustSender(messageId: string, accountId: string) {
    return request<{ success: true; created: boolean }>(
      "/api/trusted-senders",
      {
        method: "POST",
        body: JSON.stringify({ messageId, accountId }),
      },
    );
  },
};
