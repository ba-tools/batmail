"use client";

import { useTranslations } from "next-intl";
import { Cloud } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { SidebarMenuButton, SidebarMenuItem } from "@/components/ui/sidebar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { CloudBadge } from "@/components/cloud/cloud-badge";
import { useMoveToCloud } from "@/components/cloud/cloud-dialog";
import type { CloudFeature } from "@/components/cloud/move-to-cloud-dialog";
import type { SidebarEntryProps } from "@/components/shell/sidebar-registry";

/** People or Workspaces: Cloud features, which open "Move to Cloud". */
export function CloudSidebarEntry({ entry, variant }: SidebarEntryProps) {
  const t = useTranslations();
  const openCloud = useMoveToCloud();
  const Icon = entry.icon;
  const feature: CloudFeature = entry.id === "workspaces" ? "workspaces" : "people";
  const label = t(entry.labelKey);

  if (variant === "icon") {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className="rounded-xl text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
            aria-label={`${label}, ${t("cloud.badgeLabel")}`}
            aria-haspopup="dialog"
            onClick={() => openCloud(feature)}
          >
            <Icon className="size-icon-md" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="top">{label}</TooltipContent>
      </Tooltip>
    );
  }

  if (variant === "menu") {
    return (
      <DropdownMenuItem aria-haspopup="dialog" onSelect={() => openCloud(feature)}>
        <Icon />
        <span className="flex-1">{label}</span>
        <span className="inline-flex items-center gap-1 text-xs text-brand-soft-foreground" aria-hidden="true">
          <Cloud className="size-3.5" />
          {t("cloud.badge")}
        </span>
        <span className="sr-only">{t("cloud.badgeLabel")}</span>
      </DropdownMenuItem>
    );
  }

  return (
    <SidebarMenuItem>
      <SidebarMenuButton tooltip={label} onClick={() => openCloud(feature)} aria-haspopup="dialog">
        <Icon />
        <span>{label}</span>
        <CloudBadge className="ms-auto group-data-[collapsible=icon]:hidden" />
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
