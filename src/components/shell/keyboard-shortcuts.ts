"use client";

import { useEffect } from "react";
import { usePreferences } from "@/components/providers/preferences";
import { useCompose } from "@/components/compose/compose-context";
import {
  useShellState,
  type MailboxCommands,
} from "@/components/shell/shell-state";

/** The shortcut sheet and the handler share this one list. */
export const SHORTCUTS = [
  { keys: ["c"], action: "compose" },
  { keys: ["/"], action: "search" },
  { keys: ["⌘", "K"], action: "commands" },
  { keys: ["j"], action: "next" },
  { keys: ["k"], action: "previous" },
  { keys: ["o"], action: "open" },
  { keys: ["u"], action: "back" },
  { keys: ["r"], action: "reply" },
  { keys: ["a"], action: "replyAll" },
  { keys: ["f"], action: "forward" },
  { keys: ["#"], action: "trash" },
  { keys: ["e"], action: "archive" },
  { keys: ["s"], action: "star" },
  { keys: ["x"], action: "select" },
  { keys: ["Shift", "I"], action: "markRead" },
  { keys: ["Shift", "U"], action: "markUnread" },
  { keys: ["?"], action: "help" },
] as const;

export type ShortcutAction = (typeof SHORTCUTS)[number]["action"];

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return Boolean(target.closest("input, textarea, select, [contenteditable]"));
}

function dialogOpen(): boolean {
  return Boolean(
    document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]'),
  );
}

const MAILBOX_KEYS: Record<string, keyof MailboxCommands> = {
  j: "next",
  k: "previous",
  o: "open",
  Enter: "open",
  u: "back",
  r: "reply",
  a: "replyAll",
  f: "forward",
  "#": "trash",
  e: "archive",
  s: "star",
  x: "toggleSelect",
  I: "markRead",
  U: "markUnread",
};

/**
 * Global keyboard shortcuts. Off inside text fields, while a dialog is open,
 * and when the reader turned them off. Compose and search work only where
 * the mailbox is shown, like their buttons.
 */
export function useKeyboardShortcuts({ mailbox }: { mailbox: boolean }) {
  const { shortcutsEnabled } = usePreferences();
  const { setCommandOpen, setHelpOpen, focusSearch, mailboxCommandsRef } =
    useShellState();
  const { openCompose } = useCompose();

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing) return;
      const commandKey =
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        event.key.toLowerCase() === "k";
      if (commandKey) {
        // ⌘K works even from the search field, like most apps.
        if (!shortcutsEnabled && isEditable(event.target)) return;
        event.preventDefault();
        setCommandOpen(true);
        return;
      }
      if (!shortcutsEnabled) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditable(event.target) || dialogOpen()) return;

      const key = event.key;
      if (key === "/" && mailbox) {
        event.preventDefault();
        focusSearch();
        return;
      }
      if (key === "?") {
        event.preventDefault();
        setHelpOpen(true);
        return;
      }
      if (key === "c" && !event.shiftKey && mailbox) {
        event.preventDefault();
        openCompose();
        return;
      }
      // Shift+I / Shift+U arrive as capitals; plain letters must not have Shift.
      const mapped =
        key === "I" || key === "U" || key === "#"
          ? MAILBOX_KEYS[key]
          : event.shiftKey
            ? undefined
            : MAILBOX_KEYS[key];
      if (!mapped) return;
      // Enter on a focused control keeps its own meaning.
      if (
        key === "Enter" &&
        event.target instanceof HTMLElement &&
        event.target.closest("button, a, [role=option], [role=menuitem]")
      ) {
        return;
      }
      const commands = mailboxCommandsRef.current;
      if (!commands) return;
      event.preventDefault();
      commands[mapped]();
    }

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    focusSearch,
    mailbox,
    mailboxCommandsRef,
    openCompose,
    setCommandOpen,
    setHelpOpen,
    shortcutsEnabled,
  ]);
}
