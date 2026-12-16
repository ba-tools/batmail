"use client";

import { useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useFormatter, useTranslations } from "next-intl";
import { Archive, ChevronDown, ShieldAlert, Star, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useMailboxData } from "@/components/mail/mailbox-data";
import { folderHref, readScope, type MailboxScope } from "@/components/mail/mailbox-scope";
import { quickFilter } from "@/components/mail/quick-filter";
import type { MailFolder } from "@/components/mail/types";

type Tab = MailFolder | "DRAFTS";

const MAIN_TABS = ["INBOX", "SENT", "DRAFTS"] as const satisfies readonly Tab[];
const MORE_TABS = [
  { id: "STARRED", icon: Star },
  { id: "ARCHIVE", icon: Archive },
  { id: "SPAM", icon: ShieldAlert },
  { id: "TRASH", icon: Trash2 },
] as const satisfies ReadonlyArray<{ id: Tab; icon: typeof Star }>;

/** The folder the mailbox shows, or null (a label, a search, another page). */
export function activeTab(pathname: string, scope: MailboxScope): Tab | null {
  if (pathname !== "/") return null;
  if (scope.drafts) return "DRAFTS";
  const quick = quickFilter(scope);
  if (!quick.plain || quick.label) return null;
  return quick.folder;
}

/**
 * Inbox, Sent and Drafts as tabs, the other folders under More. The line
 * under the current tab slides to the next one. Each tab is a link: the
 * address or domain in view stays.
 */
export function FolderTabs({ className }: { className?: string }) {
  const t = useTranslations("nav");
  const format = useFormatter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const scope = readScope(searchParams);
  const { summary } = useMailboxData();
  const current = activeTab(pathname, scope);
  const moreCurrent = MORE_TABS.find((tab) => tab.id === current);
  const listRef = useRef<HTMLUListElement>(null);
  const [indicator, setIndicator] = useState<{ start: number; width: number; rtl: boolean } | null>(null);

  // The indicator follows the current tab's box, in the reading direction.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const measure = () => {
      const target = list.querySelector<HTMLElement>('[data-current="true"]');
      if (!target) {
        setIndicator(null);
        return;
      }
      const rtl = getComputedStyle(list).direction === "rtl";
      const box = list.getBoundingClientRect();
      const tab = target.getBoundingClientRect();
      setIndicator({ start: rtl ? box.right - tab.right : tab.left - box.left, width: tab.width, rtl });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    for (const child of list.children) observer.observe(child);
    return () => observer.disconnect();
  }, [current, summary]);

  const count = (tab: Tab) => {
    if (!summary) return 0;
    if (tab === "INBOX") return summary.unread;
    if (tab === "DRAFTS") return summary.drafts;
    if (tab === "STARRED") return summary.starred;
    return 0;
  };
  const countLabel = (tab: Tab, value: number) =>
    tab === "DRAFTS"
      ? t("draftCount", { count: value })
      : tab === "STARRED"
        ? t("starredCount", { count: value })
        : t("unreadCount", { count: value });

  return (
    <nav aria-label={t("foldersLandmark")} className={cn("relative min-w-0", className)}>
      <ul ref={listRef} className="flex items-stretch gap-1 sm:gap-2">
        {MAIN_TABS.map((tab) => {
          const value = count(tab);
          const isCurrent = current === tab;
          return (
            <li key={tab} data-current={isCurrent || undefined} className="flex">
              <Link
                href={folderHref(scope, tab)}
                aria-current={isCurrent ? "page" : undefined}
                className={cn(
                  "group/tab inline-flex h-11 items-center gap-1.5 rounded-xl px-2.5 text-tab font-semibold whitespace-nowrap outline-none transition-colors duration-(--motion-fast) ease-(--ease-standard)",
                  "focus-visible:ring-2 focus-visible:ring-ring",
                  isCurrent ? "text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
              >
                <span>{t(`folder.${tab}`)}</span>
                {value > 0 && (
                  <>
                    <span
                      aria-hidden="true"
                      className={cn(
                        "text-sm font-medium tabular-nums",
                        isCurrent ? "text-muted-foreground" : "text-muted-foreground/90",
                      )}
                    >
                      {format.number(value)}
                    </span>
                    <span className="sr-only">{countLabel(tab, value)}</span>
                  </>
                )}
              </Link>
            </li>
          );
        })}
        <li data-current={moreCurrent ? true : undefined} className="flex">
          <DropdownMenu>
            <DropdownMenuTrigger
              aria-label={moreCurrent ? t("moreFoldersWith", { folder: t(`folder.${moreCurrent.id}`) }) : t("moreFolders")}
              className={cn(
                "inline-flex h-11 items-center gap-1 rounded-xl px-2.5 text-tab font-semibold whitespace-nowrap outline-none transition-colors duration-(--motion-fast) ease-(--ease-standard)",
                "focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:text-foreground",
                moreCurrent ? "text-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              <span key={moreCurrent?.id ?? "more"} className="animate-swap-in">
                {moreCurrent ? t(`folder.${moreCurrent.id}`) : t("more")}
              </span>
              {moreCurrent && count(moreCurrent.id) > 0 && (
                <span aria-hidden="true" className="text-sm font-medium text-muted-foreground tabular-nums">
                  {format.number(count(moreCurrent.id))}
                </span>
              )}
              <ChevronDown
                aria-hidden="true"
                className="size-4 text-muted-foreground transition-transform duration-(--motion-base) ease-(--ease-standard) in-data-[state=open]:rotate-180"
              />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-52">
              {MORE_TABS.map(({ id, icon: Icon }) => {
                const value = count(id);
                const isCurrent = current === id;
                return (
                  <DropdownMenuItem key={id} asChild>
                    <Link
                      href={folderHref(scope, id)}
                      aria-current={isCurrent ? "page" : undefined}
                      className={cn(isCurrent && "bg-accent font-semibold")}
                    >
                      <Icon aria-hidden="true" />
                      <span className="flex-1">{t(`folder.${id}`)}</span>
                      {value > 0 && (
                        <>
                          <span aria-hidden="true" className="text-xs text-muted-foreground tabular-nums">
                            {format.number(value)}
                          </span>
                          <span className="sr-only">{countLabel(id, value)}</span>
                        </>
                      )}
                    </Link>
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        </li>
      </ul>
      <span
          aria-hidden="true"
          data-slot="tab-indicator"
          className={cn(
            "pointer-events-none absolute -bottom-0.5 start-0 h-0.5 rounded-full bg-foreground transition-[translate,width,opacity] duration-(--motion-base) ease-(--ease-standard)",
            indicator ? "opacity-100" : "opacity-0",
          )}
          style={
            indicator
              ? {
                  width: `calc(${indicator.width}px - 1.25rem)`,
                  translate: `calc((${indicator.start}px + 0.625rem) * ${indicator.rtl ? -1 : 1}) 0`,
                }
              : undefined
          }
        />
    </nav>
  );
}
