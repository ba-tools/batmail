"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { ChevronRight } from "lucide-react";
import { SidebarMenuButton, SidebarMenuItem } from "@/components/ui/sidebar";
import { useOnboarding } from "@/components/onboarding/onboarding-context";
import type { SidebarEntryProps } from "@/components/shell/sidebar-registry";
import { showsFinishSetup } from "@/modules/onboarding/domain/onboarding";

/** "Finish setup": stays in the sidebar until the guided setup is done. */
export function FinishSetupEntry({ entry, onNavigate }: SidebarEntryProps) {
  const t = useTranslations();
  const { view } = useOnboarding();
  if (!view || !showsFinishSetup(view)) return null;
  const Icon = entry.icon;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        asChild
        tooltip={t(entry.labelKey)}
        className="h-10 bg-brand-soft font-semibold text-brand-soft-foreground hover:bg-brand-soft hover:text-brand-soft-foreground hover:brightness-[0.98]"
      >
        <Link href="/setup" onClick={onNavigate}>
          <Icon />
          <span className="flex-1">{t(entry.labelKey)}</span>
          <ChevronRight className="ms-auto rtl:rotate-180 group-data-[collapsible=icon]:hidden" aria-hidden="true" />
        </Link>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
