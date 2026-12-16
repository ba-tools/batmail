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
import { subscribe } from "@/platform/live-updates/client";
import { mailApi } from "@/components/mail/mail-api";
import type { AddressOption, ArchivedAddress, MailboxSummary } from "@/components/mail/types";

type MailboxData = {
  addresses: AddressOption[];
  /** Archived addresses: history to browse, read-only. */
  archived: ArchivedAddress[];
  summary: MailboxSummary | null;
  /** Always the owner: an install has one. */
  role: "OWNER";
  /** Goes up by one each time the server says the mailbox changed. */
  revision: number;
  refreshSummary: () => void;
  refreshAddresses: () => void;
  /** Local changes the server doesn't ping about (drafts): refetch what's shown. */
  bumpRevision: () => void;
};

const MailboxDataContext = createContext<MailboxData | null>(null);

/** Fills fields a partial or older response leaves out, so the shell never breaks on them. */
function normalizeSummary(data: Partial<MailboxSummary> | undefined): MailboxSummary {
  return {
    folders: data?.folders ?? {},
    unread: data?.unread ?? 0,
    starred: data?.starred ?? 0,
    drafts: data?.drafts ?? 0,
    unreadByAccount: data?.unreadByAccount ?? {},
    labels: Array.isArray(data?.labels) ? data.labels : [],
  };
}

// Bursts of pings (one per changed message) collapse into one refetch.
const PING_SETTLE_MS = 250;

export function MailboxDataProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [addresses, setAddresses] = useState<AddressOption[]>([]);
  const [archived, setArchived] = useState<ArchivedAddress[]>([]);
  const [summary, setSummary] = useState<MailboxSummary | null>(null);
  const role = "OWNER" as const;
  const [revision, setRevision] = useState(0);
  const summaryRequest = useRef<AbortController | null>(null);

  const refreshSummary = useCallback(() => {
    summaryRequest.current?.abort();
    const controller = new AbortController();
    summaryRequest.current = controller;
    mailApi
      .summary(controller.signal)
      .then((body) => setSummary(normalizeSummary(body.data)))
      .catch(() => undefined);
  }, []);

  const refreshAddresses = useCallback(() => {
    mailApi
      .addresses()
      .then((body) =>
        setAddresses(
          (body.data ?? []).filter(
            (address) => typeof address.id === "string" && typeof address.emailAddress === "string",
          ),
        ),
      )
      .catch(() => undefined);
    mailApi
      .archivedAddresses()
      .then((body) =>
        setArchived(
          (body.data ?? []).filter(
            (address) => typeof address.id === "string" && typeof address.domain?.id === "string",
          ),
        ),
      )
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    const initial = window.setTimeout(() => {
      refreshSummary();
      refreshAddresses();
    }, 0);
    return () => window.clearTimeout(initial);
  }, [refreshAddresses, refreshSummary]);

  // Live updates: content-free pings from the server; the
  // browser then refetches what it shows.
  useEffect(() => {
    let cancelled = false;
    let settle: number | undefined;
    const stop = subscribe(() => {
      window.clearTimeout(settle);
      settle = window.setTimeout(() => {
        if (cancelled) return;
        setRevision((value) => value + 1);
        refreshSummary();
        window.dispatchEvent(new Event("batmail:mailbox-changed"));
      }, PING_SETTLE_MS);
    });
    return () => {
      cancelled = true;
      window.clearTimeout(settle);
      stop();
    };
  }, [refreshSummary]);

  const bumpRevision = useCallback(() => {
    setRevision((value) => value + 1);
    refreshSummary();
  }, [refreshSummary]);

  const value = useMemo(
    () => ({
      addresses,
      archived,
      summary,
      role,
      revision,
      refreshSummary,
      refreshAddresses,
      bumpRevision,
    }),
    [addresses, archived, summary, role, revision, refreshSummary, refreshAddresses, bumpRevision],
  );

  return (
    <MailboxDataContext.Provider value={value}>
      {children}
    </MailboxDataContext.Provider>
  );
}

export function useMailboxData(): MailboxData {
  const context = useContext(MailboxDataContext);
  if (!context) {
    throw new Error("useMailboxData must be used inside MailboxDataProvider");
  }
  return context;
}

/** Addresses grouped by their domain, in a stable order. */
export function groupAddressesByDomain(addresses: AddressOption[]) {
  const groups = new Map<
    string,
    { domainId: string; domain: string; addresses: AddressOption[] }
  >();
  for (const address of addresses) {
    const domain = address.emailAddress.split("@")[1] ?? "";
    const group = groups.get(address.domainId) ?? {
      domainId: address.domainId,
      domain,
      addresses: [],
    };
    group.addresses.push(address);
    groups.set(address.domainId, group);
  }
  return [...groups.values()].sort((a, b) => a.domain.localeCompare(b.domain));
}
