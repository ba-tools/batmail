"use client";

import { useTranslations } from "next-intl";
import { Cloud } from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";

/** Marks a feature that lives in Batmail Cloud, not in this install. */
export function CloudBadge({ className }: { className?: string }) {
  const t = useTranslations("cloud");
  return (
    <Badge variant="outline" className={cn("gap-1 border-primary/40 text-primary", className)}>
      <Cloud aria-hidden="true" />
      <span aria-hidden="true">{t("badge")}</span>
      <span className="sr-only">{t("badgeLabel")}</span>
    </Badge>
  );
}
