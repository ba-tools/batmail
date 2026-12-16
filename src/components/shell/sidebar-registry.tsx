"use client";

import type { ComponentType } from "react";
import { Activity, AtSign, Building2, Globe, MailCheck, Plug, Settings, Split, Users, type LucideIcon } from "lucide-react";
import type { MessageKey } from "@/components/registry/message-key";
import { CloudSidebarEntry } from "@/components/cloud/cloud-sidebar-entry";
import { FinishSetupEntry } from "@/components/onboarding/finish-setup-entry";

/**
 * How an entry is drawn:
 * - "list": a row with its icon and name (the admin area's list, the setup group);
 * - "icon": an icon button with a tooltip (the mail sidebar's footer bar);
 * - "menu": an item in the footer's More menu.
 */
export type SidebarEntryVariant = "list" | "icon" | "menu";

export type SidebarEntryProps = {
  entry: SidebarEntry;
  pathname: string;
  /** Closes the sidebar sheet on a phone. */
  onNavigate: () => void;
  variant: SidebarEntryVariant;
};

export type SidebarEntry = {
  id: string;
  labelKey: MessageKey;
  icon: LucideIcon;
  /** Lower comes first within its area. */
  order: number;
  /**
   * "admin": the admin area's list, and the mail sidebar's footer. "setup":
   * the top of the sidebar in both areas, for entries that need attention
   * (such as "Finish setup").
   */
  area: "admin" | "setup";
  /**
   * Admin entries only: "bar" puts an icon button in the mail sidebar's
   * footer; "more" puts it in the footer's More menu. The admin area lists
   * every admin entry either way.
   */
  footer?: "bar" | "more";
  /** A feature of Batmail Cloud, marked as such. */
  badge?: "cloud";
  /** A plain link entry. */
  href?: string;
  /** Or an entry that draws itself (a dialog, or shown only sometimes), in each variant. */
  component?: ComponentType<SidebarEntryProps>;
};

/**
 * Every sidebar entry outside the mail folders and addresses. To add one,
 * add an entry here: a link (`href`) or a component that draws itself in
 * the "list", "icon" and "menu" variants. The sidebar sorts each area by
 * `order`; an admin entry also says where the footer shows it.
 */
export const SIDEBAR_ENTRIES: readonly SidebarEntry[] = [
  { id: "finish-setup", labelKey: "onboarding.finishSetup", icon: Plug, order: 0, area: "setup", component: FinishSetupEntry },
  { id: "addresses", labelKey: "nav.adminAddresses", icon: AtSign, order: 10, area: "admin", footer: "bar", href: "/admin/addresses" },
  { id: "domains", labelKey: "nav.adminDomains", icon: Globe, order: 20, area: "admin", footer: "bar", href: "/admin/domains" },
  { id: "routing", labelKey: "nav.adminRouting", icon: Split, order: 30, area: "admin", footer: "more", href: "/admin/routing" },
  { id: "deliverability", labelKey: "nav.adminDeliverability", icon: MailCheck, order: 40, area: "admin", footer: "more", href: "/admin/deliverability" },
  { id: "providers", labelKey: "nav.adminProviders", icon: Plug, order: 50, area: "admin", footer: "bar", href: "/admin/providers" },
  { id: "activity", labelKey: "nav.adminActivity", icon: Activity, order: 55, area: "admin", footer: "bar", href: "/admin/activity" },
  { id: "settings", labelKey: "nav.adminSettings", icon: Settings, order: 60, area: "admin", footer: "bar", href: "/admin/settings" },
  { id: "people", labelKey: "cloud.people", icon: Users, order: 70, area: "admin", footer: "more", badge: "cloud", component: CloudSidebarEntry },
  { id: "workspaces", labelKey: "cloud.workspaces", icon: Building2, order: 80, area: "admin", footer: "more", badge: "cloud", component: CloudSidebarEntry },
];

/** One area's entries, in order. */
export function sidebarEntries(area: SidebarEntry["area"], entries: readonly SidebarEntry[] = SIDEBAR_ENTRIES) {
  return entries.filter((entry) => entry.area === area).sort((a, b) => a.order - b.order);
}

/** The admin entries the mail sidebar's footer shows in one place, in order. */
export function footerEntries(placement: NonNullable<SidebarEntry["footer"]>, entries: readonly SidebarEntry[] = SIDEBAR_ENTRIES) {
  return sidebarEntries("admin", entries).filter((entry) => (entry.footer ?? "more") === placement);
}
