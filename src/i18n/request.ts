import { getRequestConfig } from "next-intl/server";
import { defaultLocale } from "@/i18n/config";

export default getRequestConfig(async () => {
  const locale = defaultLocale;
  return {
    locale,
    // Mail times are shown in the reader's own time zone on the client
    // (src/components/providers/app-providers.tsx); the server only renders
    // times in UTC.
    timeZone: "UTC",
    messages: (await import(`../messages/${locale}.json`)).default,
  };
});
