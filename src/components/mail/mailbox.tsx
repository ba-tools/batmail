"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { PenLine } from "lucide-react";
import { useDefaultLayout } from "react-resizable-panels";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import { cn } from "@/lib/utils";
import { safeLocalStorage } from "@/lib/safe-local-storage";
import { useRegisterMailboxCommands } from "@/components/shell/shell-state";
import { useCompose } from "@/components/compose/compose-context";
import { ConfirmPermanentDialog } from "@/components/mail/confirm-dialog";
import { MailApiError, mailApi } from "@/components/mail/mail-api";
import { useMailboxData } from "@/components/mail/mailbox-data";
import {
  DraftListPane,
  MessageListPane,
} from "@/components/mail/message-list-pane";
import {
  mailboxHref,
  readOpenMessage,
  readScope,
  scopeKey,
  type OpenMessage,
} from "@/components/mail/mailbox-scope";
import { ReadingPane, type PaneActions } from "@/components/mail/reading-pane";
import { quickFilter, showsConversations } from "@/components/mail/quick-filter";
import {
  canChange,
  changed,
  changeRow,
  changeTarget,
  coversRow,
  dropFromRow,
  openConversation,
  readRow,
  replyParent,
  rowKey,
  rowMessages,
  rowOpens,
  rowShows,
  undoRowChange,
  type ChangeTarget,
  type MailRow,
} from "@/components/mail/conversation";
import type {
  BulkAction,
  DraftListItem,
  ItemKey,
  MailListItem,
} from "@/components/mail/types";
import { useMessageDetail } from "@/components/mail/use-message-detail";
import {
  useMessageList,
  type ListStatus,
} from "@/components/mail/use-message-list";

const BULK_LIMIT = 100;

function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const media = window.matchMedia(query);
      media.addEventListener("change", onChange);
      return () => media.removeEventListener("change", onChange);
    },
    () => window.matchMedia(query).matches,
    () => false,
  );
}

function useOnline(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      window.addEventListener("online", onChange);
      window.addEventListener("offline", onChange);
      return () => {
        window.removeEventListener("online", onChange);
        window.removeEventListener("offline", onChange);
      };
    },
    () => navigator.onLine,
    () => true,
  );
}

function useDrafts(enabled: boolean, revision: number) {
  const [state, setState] = useState<{
    status: ListStatus;
    drafts: DraftListItem[];
  }>({ status: "loading", drafts: [] });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    mailApi
      .drafts(controller.signal)
      .then((body) => setState({ status: "ready", drafts: body.data ?? [] }))
      .catch((error: Error) => {
        if (error.name !== "AbortError") {
          setState((current) => ({ ...current, status: "error" }));
        }
      });
    return () => controller.abort();
  }, [enabled, revision, attempt]);

  return {
    ...state,
    retry: () => {
      setState((current) => ({ ...current, status: "loading" }));
      setAttempt((value) => value + 1);
    },
  };
}

export function Mailbox() {
  const t = useTranslations("mail");
  const tNav = useTranslations("nav");
  const router = useRouter();
  const searchParams = useSearchParams();
  const scope = readScope(searchParams);
  const key = scopeKey(scope);
  const open = readOpenMessage(searchParams);
  const openKey = open ? `${open.accountId}:${open.messageId}` : null;
  const { addresses, archived, summary, role, revision, refreshSummary } =
    useMailboxData();
  const { openCompose } = useCompose();
  const [announcement, setAnnouncement] = useState("");
  const list = useMessageList(scope, {
    enabled: !scope.drafts,
    revision,
    onArrived: (count) => setAnnouncement(t("list.arrived", { count })),
  });
  const drafts = useDrafts(scope.drafts, revision);
  const detail = useMessageDetail(open, revision, showsConversations(scope));
  const [selected, setSelected] = useState<Set<ItemKey>>(() => new Set());
  const [activeKey, setActiveKey] = useState<ItemKey | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<"emptyTrash" | "purge" | null>(
    null,
  );
  // "All results": the next action applies to every match, after a confirmation.
  const [allResults, setAllResults] = useState(false);
  const [confirmAll, setConfirmAll] = useState<{ action: BulkAction; label?: string } | null>(null);
  const isWide = useMediaQuery("(min-width: 1280px)");
  const online = useOnline();
  const isOwner = role === "OWNER";

  // A new scope starts with nothing selected.
  const [selectionScope, setSelectionScope] = useState(key);
  if (selectionScope !== key) {
    setSelectionScope(key);
    setSelected(new Set());
    setActiveKey(null);
    setAllResults(false);
  }

  const items = list.items;
  const loadedKeys = useMemo(() => new Set(items.map(rowKey)), [items]);
  const quick = quickFilter(scope);
  const openData = detail.data;
  // The row the open message belongs to: itself, or its conversation.
  const openThreadId = openData?.threadId ?? null;
  const openRow = open
    ? (items.find((item) => rowShows(item, open, openThreadId)) ?? null)
    : null;
  // The open message as a row. In a list of conversations that is all of its
  // conversation here; in search results, the message alone.
  const openAsRow: MailRow | null = !openData
    ? null
    : openRow
      ? openRow.conversation
        ? openRow
        : openData
      : showsConversations(scope)
        ? openConversation(openData, scope.folder ?? quick.folder)
        : openData;
  const openRowKey = openRow
    ? rowKey(openRow)
    : openAsRow?.conversation
      ? rowKey(openAsRow)
      : openKey;
  // The row open right now, for requests that finish after it changed.
  const openRowKeyRef = useRef(openRowKey);
  useEffect(() => {
    openRowKeyRef.current = openRowKey;
  });
  // Selection only ever covers messages that are on screen.
  const visibleSelection = useMemo(
    () => new Set([...selected].filter((value) => loadedKeys.has(value))),
    [loadedKeys, selected],
  );
  const cursorKey = activeKey && loadedKeys.has(activeKey) ? activeKey : openRowKey;
  // "All results" holds only while everything loaded is still selected.
  const allResultsActive =
    allResults && items.length > 0 && visibleSelection.size === items.length;

  // Opening a message marks it read on the server; show that at once.
  const { patchItems } = list;
  const openReadOnly = Boolean(detail.data?.readOnly);
  useEffect(() => {
    if (detail.status !== "ready" || !openRowKey) return;
    // An archived message stays as it is.
    if (openReadOnly) return;
    patchItems(new Set([openRowKey]), readRow);
    refreshSummary();
  }, [detail.status, openRowKey, openReadOnly, patchItems, refreshSummary]);

  const scopeLabel = useMemo(() => {
    if (scope.accountId) {
      return (
        (addresses.find((address) => address.id === scope.accountId) ??
          archived.find((address) => address.id === scope.accountId))
          ?.emailAddress ?? t("list.oneAddress")
      );
    }
    if (scope.domainId) {
      const address = addresses.find((entry) => entry.domainId === scope.domainId);
      // An archived domain is named as such.
      const archive = archived.find((entry) => entry.domain.id === scope.domainId);
      if (!address && archive) return t("list.archivedDomain", { domain: archive.domain.name });
      return address?.emailAddress.split("@")[1] ?? t("list.oneDomain");
    }
    return t("list.allAddresses");
  }, [addresses, archived, scope.accountId, scope.domainId, t]);

  const title = scope.drafts
    ? tNav("folder.DRAFTS")
    : scope.search && quick.plain
      ? quick.label ?? tNav(`folder.${quick.folder ?? "INBOX"}`)
    : scope.search && !scope.folder
      ? t("list.searchTitle")
      : scope.label && !scope.folder
      ? scope.label
      : tNav(`folder.${scope.folder ?? "INBOX"}`);

  const showMessage = useCallback(
    (target: OpenMessage, replaceHistory: boolean) => {
      const href = mailboxHref(scope, target);
      if (replaceHistory) router.replace(href, { scroll: false });
      else router.push(href, { scroll: false });
    },
    [router, scope],
  );

  const openItem = useCallback(
    (item: MailListItem, replaceHistory = Boolean(open)) => {
      showMessage(rowOpens(item), replaceHistory);
      setActiveKey(rowKey(item));
    },
    [open, showMessage],
  );

  const closeMessage = useCallback(() => {
    router.replace(mailboxHref(scope), { scroll: false });
  }, [router, scope]);

  /** After the open message leaves this view, show its neighbour or the list. */
  const leaveOpenMessage = useCallback(
    (removed: Set<ItemKey>) => {
      if (!openRowKey || !removed.has(openRowKey)) return;
      const index = items.findIndex((item) => rowKey(item) === openRowKey);
      const remaining = items.filter((item) => !removed.has(rowKey(item)));
      const next =
        index >= 0
          ? (items.slice(index + 1).find((item) => !removed.has(rowKey(item))) ??
            remaining.at(-1))
          : undefined;
      const desktop = window.matchMedia("(min-width: 768px)").matches;
      if (next && desktop) {
        openItem(next, true);
      } else {
        closeMessage();
      }
    },
    [closeMessage, items, openItem, openRowKey],
  );

  // Undo calls the latest `perform` without the callback naming itself.
  const performRef = useRef<
    ((action: BulkAction, targets: ChangeTarget[], label?: string) => Promise<void>) | null
  >(null);
  // The Unread filter is a search within a folder or label; changes there
  // take rows away just as they do in the folder or label itself.
  const viewFolder = scope.folder ?? quick.folder;
  const viewLabel = viewFolder ? null : (scope.label ?? quick.label);
  const perform = useCallback(
    async (action: BulkAction, requested: ChangeTarget[], label?: string) => {
      // Nothing in an archived mailbox changes: such messages are left out.
      const readOnly = new Set(list.items.filter((item) => item.readOnly).map(rowKey));
      const targets = requested.filter((target) => !readOnly.has(target.key));
      if (requested.length > 0 && targets.length === 0) {
        toast.info(t("toast.readOnly"));
        return;
      }
      if (targets.length === 0) return;
      const keys = new Set(targets.map((target) => target.key));
      const idsOf = new Map(targets.map((target) => [target.key, new Set(target.ids)]));
      const startedIn = list.key;
      const order = list.items.map(rowKey);
      // The rows as they were, for undoing only what doesn't save.
      const loaded = new Map(list.items.map((item) => [rowKey(item), item]));
      const removesFromView =
        (action === "delete" && viewFolder !== "TRASH") ||
        (action === "restore" && viewFolder === "TRASH") ||
        (action === "removeLabel" && viewLabel !== null && viewLabel === label) ||
        (action === "archive" && viewFolder === "INBOX") ||
        (action === "moveToInbox" && viewFolder === "ARCHIVE") ||
        (action === "spam" && viewFolder !== "SPAM") ||
        ((action === "notSpam" || action === "undoSpam") && viewFolder === "SPAM") ||
        (action === "unstar" && viewFolder === "STARRED");
      // Trash and Spam hold their own part of a conversation.
      const leavesConversation =
        action === "delete" ||
        action === "restore" ||
        action === "spam" ||
        action === "notSpam" ||
        action === "undoSpam";

      // A row leaves once nothing in it stays here; otherwise it goes on
      // with the rest, which the server then describes.
      const removed = new Set<ItemKey>();
      const kept = new Set<ItemKey>();
      for (const target of targets) {
        const row = loaded.get(target.key) ?? (target.key === openRowKey ? openAsRow : null);
        const whole = !row || coversRow(row, idsOf.get(target.key)!);
        (removesFromView && whole ? removed : kept).add(target.key);
      }
      if (removed.size > 0) {
        list.removeItems(removed);
        setSelected((current) => new Set([...current].filter((value) => !removed.has(value))));
      }
      if (kept.size > 0) {
        list.patchItems(kept, (item) => {
          const ids = idsOf.get(rowKey(item))!;
          return removesFromView ? dropFromRow(item, ids) : changeRow(item, ids, action, label);
        });
      }

      // The open message follows at once.
      const openIds = openRowKey ? idsOf.get(openRowKey) : undefined;
      if (openRowKey && removed.has(openRowKey)) {
        leaveOpenMessage(removed);
      } else if (openIds && openData) {
        const rest = leavesConversation
          ? openData.thread.filter((entry) => !openIds.has(entry.id))
          : openData.thread;
        if (leavesConversation && openIds.has(openData.id) && rest.length > 0) {
          const last = rest[rest.length - 1];
          showMessage({ messageId: last.id, accountId: last.accountId }, true);
        } else {
          detail.patch((data) => ({
            ...(openIds.has(data.id) ? changed(data, action, label) : data),
            thread: data.thread
              .filter((entry) => !leavesConversation || !openIds.has(entry.id))
              .map((entry) =>
                openIds.has(entry.id)
                  ? {
                      ...entry,
                      ...changed(
                        {
                          folder: entry.folder ?? data.folder,
                          isRead: entry.isRead,
                          isStarred: entry.isStarred ?? false,
                          labels: entry.labels ?? [],
                        },
                        action,
                        label,
                      ),
                    }
                  : entry,
              ),
          }));
        }
      }

      setBusy(true);
      const messages = targets.flatMap((target) =>
        target.ids.map((id) => ({ key: target.key, messageId: id, accountId: target.accountId })),
      );
      const savedIds = new Map<ItemKey, string[]>();
      let failure: "refused" | "unconfirmed" | null = null;
      for (let start = 0; start < messages.length; start += BULK_LIMIT) {
        const chunk = messages.slice(start, start + BULK_LIMIT);
        try {
          await mailApi.bulk(
            chunk.map(({ messageId, accountId }) => ({ messageId, accountId })),
            action,
            label,
          );
          for (const { key: row, messageId } of chunk) {
            savedIds.set(row, [...(savedIds.get(row) ?? []), messageId]);
          }
        } catch (error) {
          // A refusal changed nothing; a lost answer may or may not have.
          failure = error instanceof MailApiError ? "refused" : "unconfirmed";
          break;
        }
      }
      setBusy(false);
      refreshSummary();
      // What was saved, for undoing: those messages and no others.
      const saved: ChangeTarget[] = targets.flatMap((target) => {
        const ids = savedIds.get(target.key);
        return ids ? [{ ...target, ids }] : [];
      });
      const done = saved.filter((target) => target.ids.length === idsOf.get(target.key)!.size);

      if (failure) {
        const doneKeys = new Set(done.map((target) => target.key));
        list.revert({
          scopeKey: startedIn,
          order,
          originals: targets.flatMap((target) => {
            const original = loaded.get(target.key);
            return original && !doneKeys.has(target.key) ? [original] : [];
          }),
          fields: (current, original) => {
            const key = rowKey(original);
            const unsaved = new Set(idsOf.get(key));
            for (const id of savedIds.get(key) ?? []) unsaved.delete(id);
            return undoRowChange(current, original, unsaved, action, label);
          },
        });
        // Then take the server's word for what was saved, but only on the
        // list this change started in. An unconfirmed answer may have saved
        // anything, so every loaded message is read again, not just page one.
        if (failure === "unconfirmed") list.reconcile(startedIn);
        else list.refresh(startedIn);
        if (openRowKeyRef.current && keys.has(openRowKeyRef.current)) detail.refresh();
      } else if (removesFromView && kept.size > 0) {
        // Part of a conversation left: its row now shows another message.
        list.refresh(startedIn);
      }

      const unit = targets.some((target) => loaded.get(target.key)?.conversation)
        ? "conversation"
        : "message";
      const undo = (inverse: BulkAction, changes: ChangeTarget[]) => ({
        label: t("toast.undo"),
        onClick: () => void performRef.current?.(inverse, changes),
      });
      if (failure === "unconfirmed") {
        toast.error(t("toast.unconfirmed"), {
          // What was confirmed saved can still be undone.
          action: action === "delete" && saved.length > 0 ? undo("restore", saved) : undefined,
        });
      } else if (failure && saved.length === 0) {
        toast.error(t("toast.failed"));
      } else if (failure) {
        toast.error(t("toast.partial", { done: done.length, total: targets.length }), {
          action: action === "delete" ? undo("restore", saved) : undefined,
        });
      } else if (action === "delete") {
        toast.success(t("toast.trashed", { count: targets.length, unit }), {
          action: undo("restore", targets),
        });
      } else if (action === "restore") {
        toast.success(t("toast.restored", { count: targets.length, unit }));
        if (viewFolder !== "TRASH") list.refresh(startedIn);
      } else if (action === "addLabel" && label) {
        toast.success(t("toast.labelled", { count: targets.length, label, unit }));
      } else if (action === "archive") {
        toast.success(t("toast.archived", { count: targets.length, unit }), {
          action: undo("moveToInbox", targets),
        });
      } else if (action === "moveToInbox") {
        toast.success(t("toast.movedToInbox", { count: targets.length, unit }));
        if (viewFolder === "INBOX") list.refresh(startedIn);
      } else if (action === "spam") {
        toast.success(t("toast.spammed", { count: targets.length, unit }), {
          action: undo("undoSpam", targets),
        });
      } else if (action === "notSpam") {
        toast.success(t("toast.notSpam", { count: targets.length, unit }));
        if (viewFolder !== "SPAM") list.refresh(startedIn);
      } else if (action === "undoSpam") {
        // Back where each one was: a view that shows them reads them again.
        if (viewFolder !== "SPAM") list.refresh(startedIn);
      }
      // A message put back joins the conversation on screen again.
      if (
        !failure &&
        (action === "restore" || action === "undoSpam") &&
        openRowKeyRef.current &&
        keys.has(openRowKeyRef.current)
      ) {
        detail.refresh();
      }
    },
    [detail, leaveOpenMessage, list, openAsRow, openData, openRowKey, refreshSummary, showMessage, t, viewFolder, viewLabel],
  );

  /** One change to these rows: each with every message of it here. */
  const changeRows = useCallback(
    (action: BulkAction, rows: MailRow[], label?: string) => {
      const targets = rows.flatMap((row) => changeTarget(action, row) ?? []);
      void perform(action, targets, label);
    },
    [perform],
  );

  useEffect(() => {
    performRef.current = perform;
  }, [perform]);

  const selectedRows = useCallback(
    () => items.filter((item) => visibleSelection.has(rowKey(item))),
    [items, visibleSelection],
  );

  /** What a shortcut acts on: the selection, else what is open, else the cursor. */
  const actionRows = (): MailRow[] => {
    const chosen = selectedRows();
    if (chosen.length > 0) return chosen;
    if (open && openAsRow) return [openAsRow];
    const cursor = items.find((item) => rowKey(item) === cursorKey);
    return cursor ? [cursor] : [];
  };

  const replyTo = (mode: "reply" | "replyAll" | "forward") => {
    if (open && openData) {
      const parent = mode === "forward" ? openData : replyParent(openData);
      if (!parent) return;
      // A reply goes out from the address that received the message.
      openCompose({ mode, parentMessageId: parent.id, accountId: openData.accountId });
      return;
    }
    const cursor = items.find((item) => rowKey(item) === cursorKey);
    if (!cursor) return;
    const parent =
      mode === "forward"
        ? cursor
        : rowMessages(cursor).findLast((message) => message.direction === "inbound");
    if (parent) openCompose({ mode, parentMessageId: parent.id, accountId: cursor.accountId });
  };

  const moveCursor = useCallback(
    (step: 1 | -1) => {
      if (items.length === 0) return;
      const index = items.findIndex((item) => rowKey(item) === cursorKey);
      const nextIndex =
        index === -1 ? 0 : Math.min(items.length - 1, Math.max(0, index + step));
      const next = items[nextIndex];
      setActiveKey(rowKey(next));
      if (open) openItem(next, true);
      if (step === 1 && nextIndex >= items.length - 5) void list.loadMore();
    },
    [cursorKey, items, list, open, openItem],
  );

  useRegisterMailboxCommands({
    next: () => moveCursor(1),
    previous: () => moveCursor(-1),
    open: () => {
      const cursor = items.find((item) => rowKey(item) === cursorKey) ?? items[0];
      if (cursor) openItem(cursor);
    },
    back: () => {
      if (open) closeMessage();
    },
    reply: () => replyTo("reply"),
    replyAll: () => replyTo("replyAll"),
    forward: () => replyTo("forward"),
    trash: () => changeRows(viewFolder === "TRASH" ? "restore" : "delete", actionRows()),
    archive: () => {
      const rows = actionRows();
      // In the Archive, `e` moves back to the Inbox; elsewhere it archives
      // what is in the Inbox.
      const archive = rows.some((row) => canChange("archive", row));
      changeRows(archive ? "archive" : "moveToInbox", rows);
    },
    star: () => {
      const rows = actionRows();
      changeRows(rows.every((row) => row.isStarred) ? "unstar" : "star", rows);
    },
    toggleSelect: () => {
      const cursor = items.find((item) => rowKey(item) === cursorKey);
      if (!cursor) return;
      const value = rowKey(cursor);
      setSelected((current) => {
        const next = new Set(current);
        if (next.has(value)) next.delete(value);
        else next.add(value);
        return next;
      });
    },
    markRead: () => changeRows("markRead", actionRows()),
    markUnread: () => changeRows("markUnread", actionRows()),
  });

  const changeOpen = (action: BulkAction, label?: string) => {
    if (openAsRow) changeRows(action, [openAsRow], label);
  };
  const paneActions: PaneActions = {
    back: closeMessage,
    reply: () => replyTo("reply"),
    replyAll: () => replyTo("replyAll"),
    forward: () => replyTo("forward"),
    trash: () => changeOpen("delete"),
    restore: () => changeOpen("restore"),
    purge: () => setConfirming("purge"),
    markUnread: () => {
      if (!openAsRow) return;
      changeOpen("markUnread");
      closeMessage();
    },
    label: (label, add) => changeOpen(add ? "addLabel" : "removeLabel", label),
    archive: () => changeOpen("archive"),
    moveToInbox: () => changeOpen("moveToInbox"),
    reportSpam: () => changeOpen("spam"),
    notSpam: () => changeOpen("notSpam"),
    star: () => changeOpen(openAsRow?.isStarred ? "unstar" : "star"),
    // One message of the open conversation, and only that one.
    respond: (mode, message) =>
      openCompose({ mode, parentMessageId: message.id, accountId: message.accountId }),
    changeOne: (action, message) => {
      if (!openRowKey) return;
      void perform(action, [{ key: openRowKey, accountId: message.accountId, ids: [message.id] }]);
      if (action === "markUnread") closeMessage();
    },
  };

  async function checkMissedMail() {
    setBusy(true);
    try {
      const body = await mailApi.checkMissedMail();
      toast.success(
        body.queued === 0
          ? t("toast.nothingToCheck")
          : t("toast.checking", { count: body.queued ?? 1 }),
      );
    } catch {
      toast.error(t("toast.checkFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function confirmPermanent() {
    const kind = confirming;
    setConfirming(null);
    setBusy(true);
    try {
      if (kind === "emptyTrash") {
        const body = await mailApi.emptyTrash();
        toast.success(t("toast.emptied", { count: body.affected }));
        setSelected(new Set());
        if (open) closeMessage();
        list.retry();
      } else if (kind === "purge" && openAsRow && openRowKey) {
        for (const message of rowMessages(openAsRow)) {
          await mailApi.purgeOne(message.id, openAsRow.accountId);
        }
        toast.success(t("toast.purged", { count: rowMessages(openAsRow).length }));
        const keys = new Set([openRowKey]);
        list.removeItems(keys);
        leaveOpenMessage(keys);
      }
      refreshSummary();
    } catch {
      toast.error(t("toast.permanentFailed"));
      // Some of a conversation may be gone: show what's left.
      list.refresh();
      detail.refresh();
    } finally {
      setBusy(false);
    }
  }

  /** The confirmed "all results" change: done on the server, then the list is read again. */
  async function performAll(action: BulkAction, label?: string) {
    setConfirmAll(null);
    setBusy(true);
    try {
      const body = await mailApi.bulkAll(scope, action, label);
      if (body.remaining) toast.info(t("toast.allRemaining", { count: body.affected }));
      else toast.success(t("toast.allDone", { count: body.affected }));
    } catch (error) {
      toast.error(
        error instanceof MailApiError && error.code === "MAILBOX_READ_ONLY"
          ? t("toast.readOnly")
          : t("toast.allFailed"),
      );
    } finally {
      setBusy(false);
      setSelected(new Set());
      setAllResults(false);
      list.retry();
      refreshSummary();
      detail.refresh();
    }
  }

  const allActionName = (pending: { action: BulkAction; label?: string }) => {
    switch (pending.action) {
      case "addLabel":
        return t("confirm.allAddLabel", { label: pending.label ?? "" });
      case "removeLabel":
        return t("confirm.allRemoveLabel", { label: pending.label ?? "" });
      case "delete":
        return t("list.trash");
      case "spam":
        return t("list.reportSpam");
      case "markRead":
      case "markUnread":
      case "archive":
      case "moveToInbox":
      case "star":
      case "unstar":
      case "notSpam":
      case "restore":
        return t(`list.${pending.action}`);
      default:
        return pending.action;
    }
  };

  const draftItems = useMemo(() => {
    const domainAccounts = scope.domainId
      ? new Set(
          addresses
            .filter((address) => address.domainId === scope.domainId)
            .map((address) => address.id),
        )
      : null;
    return drafts.drafts.filter(
      (draft) =>
        (!scope.accountId || draft.accountId === scope.accountId) &&
        (!domainAccounts || domainAccounts.has(draft.accountId)),
    );
  }, [addresses, drafts.drafts, scope.accountId, scope.domainId]);

  const trashCount = summary?.folders.TRASH ?? 0;
  const listPane = scope.drafts ? (
    <DraftListPane
      title={title}
      scopeLabel={scopeLabel}
      drafts={draftItems}
      status={drafts.status}
      onRetry={drafts.retry}
      onOpenDraft={(draftId) => openCompose({ draftId })}
    />
  ) : (
    <MessageListPane
      scope={scope}
      title={title}
      scopeLabel={scopeLabel}
      items={items}
      status={list.status}
      hasMore={list.hasMore}
      total={list.total}
      allResults={allResultsActive}
      onSelectAllResults={setAllResults}
      loadingMore={list.loadingMore}
      loadMoreFailed={list.loadMoreFailed}
      selected={visibleSelection}
      activeKey={cursorKey}
      openKey={openRowKey}
      labels={summary?.labels ?? []}
      canEmptyTrash={isOwner && scope.folder === "TRASH" && trashCount > 0}
      busy={busy}
      announcement={announcement}
      online={online}
      newerWaiting={list.newerWaiting}
      onShowNewer={list.retry}
      onOpen={(item) => openItem(item)}
      onToggle={(item, value) => {
        setAllResults(false);
        setSelected((current) => {
          const next = new Set(current);
          if (value) next.add(rowKey(item));
          else next.delete(rowKey(item));
          return next;
        });
      }}
      onSelectAll={(value) => {
        setAllResults(false);
        setSelected(value ? new Set(items.map(rowKey)) : new Set());
      }}
      onFocusRow={(item) => setActiveKey(rowKey(item))}
      onLoadMore={() => void list.loadMore()}
      onRetry={list.retry}
      onRefresh={() => {
        list.refresh();
        detail.refresh();
        refreshSummary();
      }}
      onClearScope={() =>
        router.push(mailboxHref({ ...scope, accountId: null, domainId: null }))
      }
      onClearSearch={() =>
        router.push(mailboxHref({ ...scope, folder: scope.folder ?? "INBOX", search: null }))
      }
      onSearch={(search) =>
        router.push(
          mailboxHref({
            ...scope,
            drafts: false,
            folder: search ? null : (scope.folder ?? "INBOX"),
            label: search ? null : scope.label,
            search,
          }),
        )
      }
      addresses={addresses.filter((address) => address.isActive)}
      onCheckMissedMail={() => void checkMissedMail()}
      onEmptyTrash={() => setConfirming("emptyTrash")}
      onBulk={(kind) => {
        const action: BulkAction =
          kind === "trash"
            ? "delete"
            : kind === "read"
              ? "markRead"
              : kind === "unread"
                ? "markUnread"
                : kind;
        if (allResultsActive) setConfirmAll({ action });
        else changeRows(action, selectedRows());
      }}
      onToggleStar={(item) => changeRows(item.isStarred ? "unstar" : "star", [item])}
      onSwipe={(item, kind) => {
        // Archive or Trash only: a swipe never deletes for good.
        if (kind === "trash") changeRows("delete", [item]);
        else if (item.folder === "ARCHIVE") changeRows("moveToInbox", [item]);
        else if (item.folder === "INBOX") changeRows("archive", [item]);
      }}
      onLabel={(label, add) => {
        if (allResultsActive) {
          setConfirmAll({ action: add ? "addLabel" : "removeLabel", label });
          return;
        }
        changeRows(add ? "addLabel" : "removeLabel", selectedRows(), label);
      }}
    />
  );

  // "n of N" in the reading pane, with the neighbours either side.
  const openIndex = openRow ? items.indexOf(openRow) : -1;
  const stepOpen = (step: 1 | -1) => {
    const next = items[openIndex + step];
    if (next) openItem(next, true);
    if (step === 1 && openIndex + step >= items.length - 5) void list.loadMore();
  };
  const position =
    openIndex >= 0 && !scope.drafts
      ? {
          index: openIndex + 1,
          total: Math.max(list.total, items.length),
          capped: list.total >= 10_000,
          hasPrevious: openIndex > 0,
          hasNext: openIndex < items.length - 1,
          previous: () => stepOpen(-1),
          next: () => stepOpen(1),
        }
      : null;

  const readingPane = (
    <ReadingPane
      open={open}
      detail={detail}
      row={openAsRow}
      labels={summary?.labels ?? []}
      isOwner={isOwner}
      actions={paneActions}
      position={position}
    />
  );

  return (
    <div className="relative h-full min-h-0">
      {isWide ? (
        <WideLayout list={listPane} pane={readingPane} />
      ) : (
        <div className="grid h-full min-h-0 grid-cols-1 md:grid-cols-[minmax(17rem,2fr)_minmax(0,3fr)]">
          <div className={cn("min-h-0 min-w-0", open && "max-md:hidden")}>
            {listPane}
          </div>
          <div className={cn("min-h-0 min-w-0 md:ps-1 md:pt-1", !open && "max-md:hidden")}>
            <PaneCard>{readingPane}</PaneCard>
          </div>
        </div>
      )}
      {!open && (
        <Button
          size="lg"
          onClick={() => openCompose({ accountId: scope.accountId })}
          className="fixed end-4 bottom-[calc(1rem+env(safe-area-inset-bottom))] z-20 h-14 rounded-full ps-5 pe-6 text-[0.9375rem] font-semibold shadow-floating animate-in fade-in-0 zoom-in-[0.9] duration-(--motion-slow) ease-(--ease-enter) md:hidden"
        >
          <PenLine />
          {tNav("compose")}
        </Button>
      )}
      <ConfirmPermanentDialog
        open={confirming === "emptyTrash"}
        onOpenChange={(value) => !value && setConfirming(null)}
        title={t("confirm.emptyTrashTitle")}
        description={t("confirm.emptyTrashBody", { count: trashCount })}
        confirmLabel={t("confirm.emptyTrashAction")}
        onConfirm={() => void confirmPermanent()}
      />
      <ConfirmPermanentDialog
        open={confirmAll !== null}
        onOpenChange={(value) => !value && setConfirmAll(null)}
        destructive={confirmAll?.action === "delete" || confirmAll?.action === "spam"}
        title={t("confirm.allTitle")}
        description={
          confirmAll
            ? t("confirm.allBody", {
                action: allActionName(confirmAll),
                count: list.total,
                capped: String(list.total >= 10_000),
                unit: items.some((item) => item.conversation) ? "conversation" : "message",
              })
            : ""
        }
        confirmLabel={confirmAll ? allActionName(confirmAll) : ""}
        onConfirm={() => confirmAll && void performAll(confirmAll.action, confirmAll.label)}
      />
      <ConfirmPermanentDialog
        open={confirming === "purge"}
        onOpenChange={(value) => !value && setConfirming(null)}
        title={t("confirm.purgeTitle", { count: openAsRow ? rowMessages(openAsRow).length : 1 })}
        description={t("confirm.purgeBody", {
          subject: detail.data?.subject?.trim() || t("confirm.noSubject"),
          count: openAsRow ? rowMessages(openAsRow).length : 1,
        })}
        confirmLabel={t("confirm.purgeAction")}
        onConfirm={() => void confirmPermanent()}
      />
    </div>
  );
}

/** ≥ 1280 px: list and reading pane can be resized, and the split is remembered. */
function WideLayout({ list, pane }: { list: React.ReactNode; pane: React.ReactNode }) {
  const t = useTranslations("mail.list");
  const { defaultLayout, onLayoutChanged } = useDefaultLayout({
    id: "batmail:mailbox-panes",
    storage: safeLocalStorage,
  });
  return (
    <ResizablePanelGroup
      orientation="horizontal"
      defaultLayout={defaultLayout}
      onLayoutChanged={onLayoutChanged}
      className="h-full"
    >
      <ResizablePanel id="list" defaultSize="38" minSize="25" maxSize="60">
        {list}
      </ResizablePanel>
      <ResizableHandle
        withHandle
        aria-label={t("resize")}
        className="w-1.5 bg-transparent after:w-3 [&>div]:h-10 [&>div]:bg-border-strong [&>div]:opacity-0 [&>div]:transition-opacity [&>div]:duration-(--motion-fast) hover:[&>div]:opacity-100 focus-visible:[&>div]:opacity-100"
      />
      <ResizablePanel id="pane" minSize="35" className="ps-1 pt-1">
        <PaneCard>{pane}</PaneCard>
      </ResizablePanel>
    </ResizablePanelGroup>
  );
}

/** The reading pane sits on its own card, its top corner rounded towards the list. */
function PaneCard({ children }: { children: React.ReactNode }) {
  return (
    <div className="h-full min-h-0 overflow-hidden bg-card max-md:bg-background md:rounded-ss-panel md:border-s md:border-t">
      {children}
    </div>
  );
}
