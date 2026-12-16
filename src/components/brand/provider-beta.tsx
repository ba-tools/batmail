"use client";

import { useTranslations } from "next-intl";
import { Badge } from "@/components/ui/badge";

/** Mail providers that still need more use with real accounts. */
const BETA_PROVIDERS: readonly string[] = ["ses", "cloudflare"];

/** Marks a mail provider as beta where one is chosen; nothing for the others. */
export function ProviderBeta({ provider }: { provider: string }) {
  const t = useTranslations("admin.providers");
  if (!BETA_PROVIDERS.includes(provider)) return null;
  return <Badge variant="outline">{t("beta")}</Badge>;
}
