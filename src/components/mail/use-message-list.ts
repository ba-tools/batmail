"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { mailApi } from "@/components/mail/mail-api";
import { scopeKey, type MailboxScope } from "@/components/mail/mailbox-scope";
import { rowKey } from "@/components/mail/conversation";
import { itemKey, type ItemKey, type MailListItem } from "@/components/mail/types";

export type ListStatus = "loading" | "ready" | "error";

/**
 * A live refresh reads at most this many newer pages (1,000 messages) to reach
 * mail already on screen. Beyond that it leaves the list exactly as it is and
 * offers to show the newest mail; it never replaces the list on its own.
 */
const MAX_CATCH_UP_PAGES = 20;

type ListState = {
  key: string;
  items: MailListItem[];
  status: ListStatus;
  hasMore: boolean;
  nextCursor: string | null;
  total: number;
  loadingMore: boolean;
  loadMoreFailed: boolean;
  /** The latest live merge's count of newly arrived messages. */
  arrival: { count: number; at: number } | null;
  /** More new mail arrived than a live refresh reads; the reader chooses to show it. */
  newerWaiting: boolean;
};

function initialState(key: string): ListState {
  return {
    key,
    items: [],
    status: "loading",
    hasMore: false,
    nextCursor: null,
    total: 0,
    loadingMore: false,
    loadMoreFailed: false,
    arrival: null,
    newerWaiting: false,
  };
}

/**
 * Merges a fresh first page into what is already loaded. The first page is
 * the truth for the newest messages; older pages the reader scrolled to stay
 * as they were, so live updates never throw away their place. A conversation
 * with a new reply moves to the top, leaving no copy where it was.
 */
export function mergeFirstPage(
  previous: MailListItem[],
  page: MailListItem[],
  pageHasMore: boolean,
): { items: MailListItem[]; keptOlder: boolean; arrived: number } {
  // A row's key stays the same when a reply joins its conversation; its
  // message key doesn't, so that tells where the known part of the list is.
  const pageRows = new Set(page.map(rowKey));
  const pageMessages = new Set(page.map(itemKey));
  const previousMessages = new Set(previous.map(itemKey));
  const previousRows = new Map(previous.map((item) => [rowKey(item), item]));
  const firstKnown = page.findIndex((item) => previousMessages.has(itemKey(item)));
  const arrived =
    previous.length === 0
      ? 0
      : page.slice(0, firstKnown === -1 ? page.length : firstKnown).filter((item) => {
          const before = previousRows.get(rowKey(item));
          return !before || item.createdAt > before.createdAt;
        }).length;
  if (!pageHasMore) {
    return { items: page, keptOlder: false, arrived };
  }
  // Everything the reader had loaded after the deepest item of the new first
  // page is older than that page and stays.
  let deepest = -1;
  previous.forEach((item, index) => {
    if (pageMessages.has(itemKey(item))) deepest = index;
  });
  const older =
    deepest === -1
      ? []
      : previous.slice(deepest + 1).filter((item) => !pageRows.has(rowKey(item)));
  return { items: [...page, ...older], keptOlder: older.length > 0, arrived };
}

export type RevertableChange = {
  order: ItemKey[];
  originals: MailListItem[];
  fields: (current: MailListItem, original: MailListItem) => MailListItem;
};

/** Pure part of `revert`: undo one change's fields and put back rows it removed. */
export function revertChange(
  current: MailListItem[],
  change: RevertableChange,
): { items: MailListItem[]; reinserted: number } {
  const byKey = new Map(change.originals.map((item) => [rowKey(item), item]));
  let items = current.map((item) => {
    const original = byKey.get(rowKey(item));
    return original ? change.fields(item, original) : item;
  });
  const present = new Set(items.map(rowKey));
  let reinserted = 0;
  for (const original of change.originals) {
    const key = rowKey(original);
    if (present.has(key)) continue;
    // After the nearest row that was above it and is still here.
    const position = change.order.indexOf(key);
    let anchor = -1;
    for (let index = position - 1; index >= 0 && anchor === -1; index -= 1) {
      anchor = items.findIndex((item) => rowKey(item) === change.order[index]);
    }
    items = [...items.slice(0, anchor + 1), original, ...items.slice(anchor + 1)];
    present.add(key);
    reinserted += 1;
  }
  return { items, reinserted };
}

export function useMessageList(
  scope: MailboxScope,
  options: { enabled: boolean; revision: number; onArrived?: (count: number) => void },
) {
  const key = scopeKey(scope);
  const [state, setState] = useState<ListState>(() => initialState(key));
  const itemsRef = useRef(state.items);
  useEffect(() => {
    itemsRef.current = state.items;
  });
  const scopeRef = useRef(scope);
  const requestRef = useRef<AbortController | null>(null);
  const onArrived = useRef(options.onArrived);
  useEffect(() => {
    scopeRef.current = scope;
    onArrived.current = options.onArrived;
  });

  // A new scope starts from an empty, loading list.
  if (state.key !== key) {
    setState(initialState(key));
  }

  const loadFirstPage = useCallback(
    async (mode: "replace" | "merge" | "reconcile") => {
      requestRef.current?.abort();
      const controller = new AbortController();
      requestRef.current = controller;
      const requestKey = key;
      try {
        let page = await mailApi.list(scopeRef.current, null, controller.signal);
        if (mode === "reconcile") {
          // Re-read everything on screen from the server, older pages too.
          const loaded = itemsRef.current.length;
          const pages = [page];
          let read = page.data.length;
          while (read < loaded && page.pagination.hasMore && page.pagination.nextCursor) {
            page = await mailApi.list(scopeRef.current, page.pagination.nextCursor, controller.signal);
            pages.push(page);
            read += page.data.length;
          }
          const seen = new Set<string>();
          const data = pages
            .flatMap((entry) => entry.data)
            .filter((item) => !seen.has(rowKey(item)) && Boolean(seen.add(rowKey(item))));
          setState((current) =>
            current.key !== requestKey
              ? current
              : {
                  ...current,
                  items: data,
                  status: "ready",
                  hasMore: page.pagination.hasMore,
                  nextCursor: page.pagination.nextCursor,
                  total: pages[0].pagination.total,
                },
          );
          return;
        }
        let caughtUp = true;
        if (mode === "merge") {
          // More mail may have arrived than fits on one page. Keep reading
          // newer pages until one reaches mail already on screen, so the
          // loaded list never loses its older part or leaves a gap.
          const known = new Set(itemsRef.current.map(itemKey));
          const pages = [page];
          while (
            known.size > 0 &&
            page.pagination.hasMore &&
            page.pagination.nextCursor &&
            pages.length < MAX_CATCH_UP_PAGES &&
            !page.data.some((item) => known.has(itemKey(item)))
          ) {
            page = await mailApi.list(
              scopeRef.current,
              page.pagination.nextCursor,
              controller.signal,
            );
            pages.push(page);
          }
          caughtUp =
            known.size === 0 ||
            !page.pagination.hasMore ||
            pages.some((entry) => entry.data.some((item) => known.has(itemKey(item))));
          page = {
            data: pages.flatMap((entry) => entry.data),
            pagination: { ...page.pagination, total: pages[0].pagination.total },
          };
        }
        setState((current) => {
          if (current.key !== requestKey) return current;
          if (mode === "replace" || current.status !== "ready") {
            return {
              ...current,
              items: page.data,
              status: "ready",
              hasMore: page.pagination.hasMore,
              nextCursor: page.pagination.nextCursor,
              total: page.pagination.total,
              loadMoreFailed: false,
              newerWaiting: false,
            };
          }
          if (!caughtUp) {
            // Too much new mail to reach the loaded list: keep it as it is.
            return { ...current, newerWaiting: true };
          }
          const merged = mergeFirstPage(
            current.items,
            page.data,
            page.pagination.hasMore,
          );
          return {
            ...current,
            items: merged.items,
            status: "ready",
            hasMore: merged.keptOlder ? current.hasMore : page.pagination.hasMore,
            nextCursor: merged.keptOlder
              ? current.nextCursor
              : page.pagination.nextCursor,
            total: page.pagination.total,
            arrival:
              merged.arrived > 0
                ? { count: merged.arrived, at: Date.now() }
                : current.arrival,
          };
        });
      } catch (error) {
        if ((error as Error).name === "AbortError") return;
        setState((current) =>
          current.key !== requestKey
            ? current
            : current.status === "ready"
              ? current
              : { ...current, status: "error" },
        );
      }
    },
    [key],
  );

  useEffect(() => {
    if (!options.enabled) return;
    void loadFirstPage("replace");
    return () => requestRef.current?.abort();
  }, [loadFirstPage, options.enabled]);

  useEffect(() => {
    if (state.arrival) onArrived.current?.(state.arrival.count);
  }, [state.arrival]);

  // Live updates refetch the first page and merge it in.
  const revision = options.revision;
  const seenRevision = useRef(revision);
  useEffect(() => {
    if (!options.enabled || seenRevision.current === revision) return;
    seenRevision.current = revision;
    void loadFirstPage("merge");
  }, [loadFirstPage, options.enabled, revision]);

  const loadMore = useCallback(async () => {
    const snapshot = state;
    if (
      snapshot.status !== "ready" ||
      !snapshot.hasMore ||
      !snapshot.nextCursor ||
      snapshot.loadingMore
    ) {
      return;
    }
    const requestKey = snapshot.key;
    setState((current) => ({ ...current, loadingMore: true, loadMoreFailed: false }));
    try {
      const page = await mailApi.list(scopeRef.current, snapshot.nextCursor);
      setState((current) => {
        if (current.key !== requestKey) return current;
        const known = new Set(current.items.map(rowKey));
        return {
          ...current,
          items: [
            ...current.items,
            ...page.data.filter((item) => !known.has(rowKey(item))),
          ],
          hasMore: page.pagination.hasMore,
          nextCursor: page.pagination.nextCursor,
          total: page.pagination.total,
          loadingMore: false,
        };
      });
    } catch {
      setState((current) =>
        current.key !== requestKey
          ? current
          : { ...current, loadingMore: false, loadMoreFailed: true },
      );
    }
  }, [state]);

  const removeItems = useCallback((keys: Set<ItemKey>) => {
    setState((current) => ({
      ...current,
      items: current.items.filter((item) => !keys.has(rowKey(item))),
      total: Math.max(
        0,
        current.total -
          current.items.filter((item) => keys.has(rowKey(item))).length,
      ),
    }));
  }, []);

  const patchItems = useCallback(
    (keys: Set<ItemKey>, patch: (item: MailListItem) => MailListItem) => {
      setState((current) => ({
        ...current,
        items: current.items.map((item) =>
          keys.has(rowKey(item)) ? patch(item) : item,
        ),
      }));
    },
    [],
  );

  /**
   * Undoes one failed change, and only that change: only in the view it was
   * made in, only for the messages it didn't save, and only the fields it
   * touched, so later live updates and other changes survive.
   */
  const revert = useCallback(
    (change: RevertableChange & { scopeKey: string }) => {
      setState((current) => {
        if (current.key !== change.scopeKey) return current;
        const { items, reinserted } = revertChange(current.items, change);
        return { ...current, items, total: current.total + reinserted };
      });
    },
    [],
  );

  // Callers that finish late (a failed change) act through the latest render,
  // and only if the reader is still on the list they started in, so they can
  // never cancel or overwrite another list's load.
  const latest = useRef({ key, loadFirstPage });
  useEffect(() => {
    latest.current = { key, loadFirstPage };
  });
  const whenStillOn = useCallback(
    (expectedKey: string | undefined, mode: "merge" | "reconcile") => {
      if (expectedKey !== undefined && expectedKey !== latest.current.key) return;
      void latest.current.loadFirstPage(mode);
    },
    [],
  );

  return {
    ...state,
    retry: () => {
      setState((current) => ({ ...current, status: "loading" }));
      void loadFirstPage("replace");
    },
    /** Merge newer mail in (live updates, Refresh). */
    refresh: useCallback((expectedKey?: string) => whenStillOn(expectedKey, "merge"), [whenStillOn]),
    /** Re-read every loaded message from the server (after an unconfirmed change). */
    reconcile: useCallback((expectedKey?: string) => whenStillOn(expectedKey, "reconcile"), [whenStillOn]),
    loadMore,
    removeItems,
    patchItems,
    revert,
  };
}
