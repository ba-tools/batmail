import type messages from "@/messages/en.json";
import type { Locale } from "@/i18n/config";

// Type-checked catalogue keys: a missing or misspelt message fails
// `npm run typecheck`.
declare module "next-intl" {
  interface AppConfig {
    Locale: Locale;
    Messages: typeof messages;
  }
}
