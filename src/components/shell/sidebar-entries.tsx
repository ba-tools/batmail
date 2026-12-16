"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { SidebarMenuButton, SidebarMenuItem } from "@/components/ui/sidebar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import {
  footerEntries,
  sidebarEntries,
  type SidebarEntry,
  type SidebarEntryProps,
  type SidebarEntryVariant,
} from "@/components/shell/sidebar-registry";

/** Whether a link entry's own pages are showing. */
export function entryActive(href: string, pathname: string) {
  return pathname === href || pathname.startsWith(`${href}/`);
}

/** A registered link entry, marked current on its own pages. */
export function SidebarLinkEntry({ entry, pathname, onNavigate, variant }: SidebarEntryProps) {
  const t = useTranslations();
  const Icon = entry.icon;
  const href = entry.href ?? "/";
  const active = entryActive(href, pathname);
  const label = t(entry.labelKey);

  if (variant === "icon") {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            asChild
            variant="ghost"
            size="icon"
            className={cn(
              "rounded-xl text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
              active && "bg-background text-foreground shadow-raised hover:bg-background",
            )}
          >
            <Link href={href} aria-label={label} aria-current={active ? "page" : undefined} onClick={onNavigate}>
              <Icon className="size-icon-md" />
            </Link>
          </Button>
        </TooltipTrigger>
        <TooltipContent side="top">{label}</TooltipContent>
      </Tooltip>
    );
  }

  if (variant === "menu") {
    return (
      <DropdownMenuItem asChild>
        <Link href={href} aria-current={active ? "page" : undefined} onClick={onNavigate}>
          <Icon />
          {label}
        </Link>
      </DropdownMenuItem>
    );
  }

  return (
    <SidebarMenuItem>
      <SidebarMenuButton asChild isActive={active} tooltip={label}>
        <Link href={href} aria-current={active ? "page" : undefined} onClick={onNavigate}>
          <Icon />
          <span>{label}</span>
        </Link>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

function drawEntries(entries: SidebarEntry[], props: Omit<SidebarEntryProps, "entry">) {
  return entries.map((entry) => {
    const Entry = entry.component ?? SidebarLinkEntry;
    return <Entry key={entry.id} entry={entry} {...props} />;
  });
}

/** Draws one area's registered entries. */
export function RegisteredSidebarEntries({
  area,
  pathname,
  onNavigate,
  variant = "list",
}: {
  area: SidebarEntry["area"];
  pathname: string;
  onNavigate: () => void;
  variant?: SidebarEntryVariant;
}) {
  return <>{drawEntries(sidebarEntries(area), { pathname, onNavigate, variant })}</>;
}

/** Draws the admin entries the footer shows in one place. */
export function FooterSidebarEntries({
  placement,
  pathname,
  onNavigate,
  variant,
}: {
  placement: NonNullable<SidebarEntry["footer"]> | "all";
  pathname: string;
  onNavigate: () => void;
  variant: SidebarEntryVariant;
}) {
  const entries = placement === "all" ? sidebarEntries("admin") : footerEntries(placement);
  return <>{drawEntries(entries, { pathname, onNavigate, variant })}</>;
}
