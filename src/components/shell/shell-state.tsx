"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

/** Actions the mailbox offers to keyboard shortcuts and the command menu. */
export type MailboxCommands = {
  next: () => void;
  previous: () => void;
  open: () => void;
  back: () => void;
  reply: () => void;
  replyAll: () => void;
  forward: () => void;
  trash: () => void;
  /** Archive, or back to the Inbox from Archive. */
  archive: () => void;
  star: () => void;
  toggleSelect: () => void;
  markRead: () => void;
  markUnread: () => void;
};

type ShellState = {
  commandOpen: boolean;
  setCommandOpen: (open: boolean) => void;
  helpOpen: boolean;
  setHelpOpen: (open: boolean) => void;
  searchRef: React.RefObject<HTMLInputElement | null>;
  focusSearch: () => void;
  mailboxCommandsRef: React.RefObject<MailboxCommands | null>;
};

const ShellContext = createContext<ShellState | null>(null);

export function ShellStateProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [commandOpen, setCommandOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const mailboxCommandsRef = useRef<MailboxCommands | null>(null);

  const focusSearch = useCallback(() => {
    const input = searchRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, []);

  const value = useMemo(
    () => ({
      commandOpen,
      setCommandOpen,
      helpOpen,
      setHelpOpen,
      searchRef,
      focusSearch,
      mailboxCommandsRef,
    }),
    [commandOpen, helpOpen, focusSearch],
  );

  return (
    <ShellContext.Provider value={value}>{children}</ShellContext.Provider>
  );
}

export function useShellState(): ShellState {
  const context = useContext(ShellContext);
  if (!context) {
    throw new Error("useShellState must be used inside ShellStateProvider");
  }
  return context;
}

/** The mailbox page registers its commands while it is on screen. */
export function useRegisterMailboxCommands(commands: MailboxCommands) {
  const { mailboxCommandsRef } = useShellState();
  const latest = useRef(commands);
  useEffect(() => {
    latest.current = commands;
  });
  useEffect(() => {
    const proxy: MailboxCommands = {
      next: () => latest.current.next(),
      previous: () => latest.current.previous(),
      open: () => latest.current.open(),
      back: () => latest.current.back(),
      reply: () => latest.current.reply(),
      replyAll: () => latest.current.replyAll(),
      forward: () => latest.current.forward(),
      trash: () => latest.current.trash(),
      archive: () => latest.current.archive(),
      star: () => latest.current.star(),
      toggleSelect: () => latest.current.toggleSelect(),
      markRead: () => latest.current.markRead(),
      markUnread: () => latest.current.markUnread(),
    };
    mailboxCommandsRef.current = proxy;
    return () => {
      if (mailboxCommandsRef.current === proxy) mailboxCommandsRef.current = null;
    };
  }, [mailboxCommandsRef]);
}
