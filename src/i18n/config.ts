// The UI ships in English only for now. Every user-facing string
// lives in src/messages/<locale>.json; adding a locale means adding its file
// and listing it here.
export const locales = ["en"] as const;
export type Locale = (typeof locales)[number];
export const defaultLocale: Locale = "en";

const rtlLocales = new Set<string>(["ar", "fa", "he", "ur"]);

export function localeDirection(locale: string): "ltr" | "rtl" {
  return rtlLocales.has(locale.split("-")[0]) ? "rtl" : "ltr";
}
