import type { useTranslations } from "next-intl";

/** Any key in the message catalogue, written in full ("nav.adminDomains"). */
export type MessageKey = Parameters<ReturnType<typeof useTranslations<never>>>[0];
