"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { MailApiError, mailApi } from "@/components/mail/mail-api";
import type { OpenMessage } from "@/components/mail/mailbox-scope";
import type { MessageDetail } from "@/components/mail/types";
import { cacheOfflineMessage, getOfflineMessage } from "@/lib/offline-vault";

export type DetailStatus = "idle" | "loading" | "ready" | "missing" | "error";

type DetailState = {
  key: string | null;
  status: DetailStatus;
  data: MessageDetail | null;
  remoteContent: boolean;
  fromOfflineCopy: boolean;
};

function keyOf(open: OpenMessage | null) {
  return open ? `${open.accountId}:${open.messageId}` : null;
}

/**
 * Loads one message for the reading pane. Opening it marks it read on the
 * server. Remote content loads only when the reader asks, or for a trusted
 * sender (the server decides that).
 */
export function useMessageDetail(
  open: OpenMessage | null,
  /** Goes up when the server says the mailbox changed; the message refetches quietly. */
  revision = 0,
  /** Opened from a list of conversations: opening it reads all of it. */
  wholeConversation = false,
) {
  const key = keyOf(open);
  const [state, setState] = useState<DetailState>({
    key,
    status: key ? "loading" : "idle",
    data: null,
    remoteContent: false,
    fromOfflineCopy: false,
  });
  const requestRef = useRef<AbortController | null>(null);

  if (state.key !== key) {
    setState({
      key,
      status: key ? "loading" : "idle",
      data: null,
      remoteContent: false,
      fromOfflineCopy: false,
    });
  }

  const wholeRef = useRef(wholeConversation);
  useEffect(() => {
    wholeRef.current = wholeConversation;
  });

  const load = useCallback(
    async (
      target: OpenMessage,
      remoteContent: boolean,
      options: { quiet?: boolean } = {},
    ) => {
      requestRef.current?.abort();
      const controller = new AbortController();
      requestRef.current = controller;
      const requestKey = keyOf(target);
      try {
        const body = await mailApi.message(target.messageId, target.accountId, {
          remoteContent,
          passive: options.quiet,
          // Only as it opens: a reply that comes in later is still new.
          conversation: wholeRef.current && !options.quiet && !remoteContent,
          signal: controller.signal,
        });
        setState((current) =>
          current.key !== requestKey
            ? current
            : {
                ...current,
                status: "ready",
                data: body.data,
                remoteContent,
                fromOfflineCopy: false,
              },
        );
        if (!remoteContent) {
          // Kept only on devices that opted in to encrypted offline mail.
          await cacheOfflineMessage(body.data).catch(() => undefined);
        }
      } catch (error) {
        if ((error as Error).name === "AbortError") return;
        if (error instanceof MailApiError && error.status === 404) {
          // Deleted or moved for good elsewhere: say so, even on a quiet refresh.
          setState((current) =>
            current.key !== requestKey
              ? current
              : { ...current, status: "missing", data: null },
          );
          return;
        }
        // A quiet refresh that fails keeps what is on screen.
        if (options.quiet) return;
        const offline = await getOfflineMessage<MessageDetail>(
          target.messageId,
        ).catch(() => null);
        setState((current) =>
          current.key !== requestKey
            ? current
            : offline && offline.accountId === target.accountId
              ? {
                  ...current,
                  status: "ready",
                  data: offline,
                  fromOfflineCopy: true,
                }
              : { ...current, status: "error" },
        );
      }
    },
    [],
  );

  useEffect(() => {
    if (!open) return;
    void load(open, false);
    return () => requestRef.current?.abort();
    // `open` is a fresh object each render; its key is what matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, load]);

  // Live updates and Refresh: same message, same remote-content choice, no
  // loading flash. Reading it again doesn't change its read state.
  const remoteRef = useRef(state.remoteContent);
  const openRef = useRef(open);
  useEffect(() => {
    remoteRef.current = state.remoteContent;
    openRef.current = open;
  });
  const refresh = useCallback(() => {
    if (openRef.current) {
      void load(openRef.current, remoteRef.current, { quiet: true });
    }
  }, [load]);

  const seenRevision = useRef(revision);
  useEffect(() => {
    if (seenRevision.current === revision) return;
    seenRevision.current = revision;
    refresh();
  }, [refresh, revision]);

  const loadRemoteContent = useCallback(() => {
    if (open) void load(open, true);
  }, [load, open]);

  const reload = useCallback(() => {
    if (!open) return;
    setState((current) => ({ ...current, status: "loading" }));
    void load(open, state.remoteContent);
  }, [load, open, state.remoteContent]);

  const patch = useCallback(
    (update: (data: MessageDetail) => MessageDetail) => {
      setState((current) =>
        current.data ? { ...current, data: update(current.data) } : current,
      );
    },
    [],
  );

  return { ...state, loadRemoteContent, reload, refresh, patch };
}
