"use client";

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
} from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import type { ComposeInit } from "@/components/compose/use-composer";

export type ComposeWindowState = {
  key: string;
  init: ComposeInit;
  draftId: string | null;
  minimized: boolean;
  expanded: boolean;
};

type ComposeContextValue = {
  windows: ComposeWindowState[];
  openCompose: (init?: ComposeInit) => void;
  closeWindow: (key: string) => void;
  setMinimized: (key: string, minimized: boolean) => void;
  setExpanded: (key: string, expanded: boolean) => void;
  setDraftId: (key: string, draftId: string) => void;
};

/** At most this many composers are open at once, as in Mailflare and Gmail. */
export const MAX_COMPOSE_WINDOWS = 3;

const ComposeContext = createContext<ComposeContextValue | null>(null);

let nextKey = 0;

export function ComposeProvider({ children }: { children: React.ReactNode }) {
  const t = useTranslations("compose");
  const [windows, setWindows] = useState<ComposeWindowState[]>([]);

  const openCompose = useCallback(
    (init: ComposeInit = {}) => {
      setWindows((current) => {
        // A draft that is already open comes to the front instead.
        const existing = init.draftId
          ? current.find((window) => window.draftId === init.draftId)
          : undefined;
        if (existing) {
          return [
            ...current.filter((window) => window.key !== existing.key),
            { ...existing, minimized: false },
          ];
        }
        if (current.length >= MAX_COMPOSE_WINDOWS) {
          queueMicrotask(() => toast.error(t("tooManyWindows")));
          return current;
        }
        nextKey += 1;
        return [
          // Opening a new one tucks the others away.
          ...current.map((window) => ({ ...window, minimized: true, expanded: false })),
          {
            key: `compose-${nextKey}`,
            init,
            draftId: init.draftId ?? null,
            minimized: false,
            expanded: false,
          },
        ];
      });
    },
    [t],
  );

  const patch = useCallback((key: string, change: Partial<ComposeWindowState>) => {
    setWindows((current) =>
      current.map((window) => (window.key === key ? { ...window, ...change } : window)),
    );
  }, []);

  const value = useMemo<ComposeContextValue>(
    () => ({
      windows,
      openCompose,
      closeWindow: (key) =>
        setWindows((current) => current.filter((window) => window.key !== key)),
      setMinimized: (key, minimized) =>
        patch(key, minimized ? { minimized, expanded: false } : { minimized }),
      setExpanded: (key, expanded) => patch(key, { expanded, minimized: false }),
      setDraftId: (key, draftId) => patch(key, { draftId }),
    }),
    [openCompose, patch, windows],
  );

  return <ComposeContext.Provider value={value}>{children}</ComposeContext.Provider>;
}

export function useCompose(): ComposeContextValue {
  const context = useContext(ComposeContext);
  if (!context) throw new Error("useCompose must be used inside ComposeProvider");
  return context;
}
