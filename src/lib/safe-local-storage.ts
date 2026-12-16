// Per-device conveniences only (theme, density, pane sizes). Private data never
// goes here. Storage can be unavailable (private windows, blocked site data),
// so every access is guarded and callers get a fallback instead of an error.
export const safeLocalStorage = {
  getItem(key: string): string | null {
    try {
      return globalThis.localStorage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  },
  setItem(key: string, value: string): void {
    try {
      globalThis.localStorage?.setItem(key, value);
    } catch {
      // A preference that can't be stored just lasts for this page.
    }
  },
};
