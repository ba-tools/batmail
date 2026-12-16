"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { apiFetch } from "@/platform/http/client-fetch";
import { useMailboxData } from "@/components/mail/mailbox-data";
import {
  parseOnboardingView,
  type OnboardingUpdate,
  type OnboardingView,
} from "@/modules/onboarding/domain/onboarding";

type OnboardingState = {
  /** Null until known, or when the server can't say: nothing is shown then. */
  view: OnboardingView | null;
  refresh: () => Promise<void>;
  /** Saves a change; resolves to the new view, or null when it failed. */
  update: (change: OnboardingUpdate) => Promise<OnboardingView | null>;
};

const OnboardingContext = createContext<OnboardingState | null>(null);

async function readView(response: Response) {
  if (!response.ok) return null;
  const body = (await response.json().catch(() => null)) as { data?: unknown } | null;
  return parseOnboardingView(body?.data);
}

/**
 * Where the guided setup is. The server's answer at page load comes in as
 * `initial`; it is read again whenever the server says something changed
 * (another device moved it on, a domain was added).
 */
export function OnboardingProvider({
  initial,
  children,
}: {
  initial: OnboardingView | null;
  children: React.ReactNode;
}) {
  const [view, setView] = useState<OnboardingView | null>(initial);
  const { revision } = useMailboxData();
  const request = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    try {
      const response = await apiFetch("/api/onboarding", { cache: "no-store", signal: controller.signal });
      const next = await readView(response);
      // A malformed or refused answer keeps what is shown.
      if (next && !controller.signal.aborted) setView(next);
    } catch {
      // Offline or aborted: keep what is shown.
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void refresh(), 0);
    return () => window.clearTimeout(timer);
  }, [refresh, revision]);

  const update = useCallback(async (change: OnboardingUpdate) => {
    request.current?.abort();
    try {
      const response = await apiFetch("/api/onboarding", {
        method: "PATCH",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(change),
      });
      const next = await readView(response);
      if (next) setView(next);
      return next;
    } catch {
      return null;
    }
  }, []);

  const value = useMemo(() => ({ view, refresh, update }), [view, refresh, update]);
  return <OnboardingContext.Provider value={value}>{children}</OnboardingContext.Provider>;
}

export function useOnboarding(): OnboardingState {
  const context = useContext(OnboardingContext);
  if (!context) throw new Error("useOnboarding must be used inside OnboardingProvider");
  return context;
}
