"use client";

import { useRouter } from "next/navigation";
import { useFormatter, useTranslations } from "next-intl";
import { ChevronsUpDown, Globe, Layers } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SidebarMenuButton } from "@/components/ui/sidebar";
import { groupAddressesByDomain } from "@/components/mail/mailbox-data";
import { mailboxHref, type MailboxScope } from "@/components/mail/mailbox-scope";
import type { AddressOption } from "@/components/mail/types";

const ALL = "all";

/** The domain the sidebar shows: the scope's, or the scoped address's; null is all. */
export function selectedDomainId(scope: MailboxScope, addresses: AddressOption[]): string | null {
  if (scope.domainId) return addresses.some((address) => address.domainId === scope.domainId) ? scope.domainId : null;
  if (scope.accountId) return addresses.find((address) => address.id === scope.accountId)?.domainId ?? null;
  return null;
}

/**
 * "All mailboxes" or one domain: choosing one shows its mail and lists its
 * addresses below. The folder on screen stays.
 */
export function DomainSelector({
  scope,
  addresses,
  unreadByAccount,
  onNavigate,
}: {
  scope: MailboxScope;
  addresses: AddressOption[];
  unreadByAccount: Record<string, number>;
  onNavigate: () => void;
}) {
  const t = useTranslations("nav");
  const format = useFormatter();
  const router = useRouter();
  const groups = groupAddressesByDomain(addresses);
  const current = selectedDomainId(scope, addresses);
  const currentName = groups.find((group) => group.domainId === current)?.domain;
  const folder = scope.drafts ? "INBOX" : (scope.folder ?? "INBOX");
  const unreadIn = (group: (typeof groups)[number]) =>
    group.addresses.reduce((total, address) => total + (unreadByAccount[address.id] ?? 0), 0);
  const Icon = current ? Globe : Layers;
  const label = currentName ?? t("allDomains");

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <SidebarMenuButton
          size="lg"
          tooltip={label}
          className="h-12 gap-3 rounded-2xl bg-sidebar px-2.5 font-semibold text-foreground hover:bg-sidebar-accent data-[state=open]:bg-sidebar-accent group-data-[collapsible=icon]:justify-center"
        >
          <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-background text-foreground shadow-raised ring-1 ring-sidebar-border">
            <Icon className="size-4!" aria-hidden="true" />
          </span>
          <span className="sr-only">{t("domainSelector")}: </span>
          <span key={label} className="min-w-0 flex-1 truncate text-[0.9375rem] animate-swap-in group-data-[collapsible=icon]:hidden">
            {label}
          </span>
          <ChevronsUpDown className="size-4! text-muted-foreground group-data-[collapsible=icon]:hidden" aria-hidden="true" />
        </SidebarMenuButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-(--radix-dropdown-menu-trigger-width) min-w-60">
        <DropdownMenuLabel className="text-overline font-semibold tracking-[0.06em] text-muted-foreground uppercase">
          {t("chooseDomain")}
        </DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={current ?? ALL}
          onValueChange={(value) => {
            onNavigate();
            router.push(mailboxHref({ folder, domainId: value === ALL ? null : value }));
          }}
        >
          <DropdownMenuRadioItem value={ALL}>
            <Layers aria-hidden="true" />
            <span className="flex-1">{t("allDomains")}</span>
          </DropdownMenuRadioItem>
          {groups.length > 0 && <DropdownMenuSeparator />}
          {groups.map((group) => {
            const unread = unreadIn(group);
            return (
              <DropdownMenuRadioItem key={group.domainId} value={group.domainId}>
                <Globe aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{group.domain}</span>
                {unread > 0 && (
                  <span className="ms-2 text-xs font-semibold text-muted-foreground tabular-nums">
                    {format.number(unread)}
                    <span className="sr-only"> {t("unreadCount", { count: unread })}</span>
                  </span>
                )}
              </DropdownMenuRadioItem>
            );
          })}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
