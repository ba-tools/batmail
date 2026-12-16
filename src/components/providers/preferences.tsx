"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { safeLocalStorage } from "@/lib/safe-local-storage";

export type Density = "comfortable" | "compact";

type Preferences = {
  density: Density;
  setDensity: (density: Density) => void;
  shortcutsEnabled: boolean;
  setShortcutsEnabled: (enabled: boolean) => void;
};

const DENSITY_KEY = "batmail:density";
const SHORTCUTS_KEY = "batmail:shortcuts";

const PreferencesContext = createContext<Preferences | null>(null);

export function PreferencesProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  // Defaults render on the server and on the first client pass; the saved
  // values apply right after hydration.
  const [state, setState] = useState<{
    density: Density;
    shortcutsEnabled: boolean;
  }>({ density: "comfortable", shortcutsEnabled: true });
  const { density, shortcutsEnabled } = state;

  useEffect(() => {
    const saved = {
      density: (safeLocalStorage.getItem(DENSITY_KEY) === "compact"
        ? "compact"
        : "comfortable") as Density,
      shortcutsEnabled: safeLocalStorage.getItem(SHORTCUTS_KEY) !== "off",
    };
    // Device storage can only be read once the page runs in the browser.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setState(saved);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.density = density;
  }, [density]);

  const setDensity = useCallback((next: Density) => {
    setState((current) => ({ ...current, density: next }));
    safeLocalStorage.setItem(DENSITY_KEY, next);
  }, []);

  const setShortcutsEnabled = useCallback((enabled: boolean) => {
    setState((current) => ({ ...current, shortcutsEnabled: enabled }));
    safeLocalStorage.setItem(SHORTCUTS_KEY, enabled ? "on" : "off");
  }, []);

  const value = useMemo(
    () => ({ density, setDensity, shortcutsEnabled, setShortcutsEnabled }),
    [density, setDensity, shortcutsEnabled, setShortcutsEnabled],
  );

  return (
    <PreferencesContext.Provider value={value}>
      {children}
    </PreferencesContext.Provider>
  );
}

export function usePreferences(): Preferences {
  const context = useContext(PreferencesContext);
  if (!context) {
    throw new Error("usePreferences must be used inside PreferencesProvider");
  }
  return context;
}
