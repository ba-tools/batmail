"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useFormatter, useTranslations } from "next-intl";
import { Archive, ArrowLeft, AtSign, ChevronRight, Globe, Keyboard, Tag } from "lucide-react";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
  useSidebar,
} from "@/components/ui/sidebar";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Kbd } from "@/components/ui/kbd";
import { cn } from "@/lib/utils";
import { BrandLogo } from "@/components/brand/logo";
import { useShellState } from "@/components/shell/shell-state";
import { groupAddressesByDomain, useMailboxData } from "@/components/mail/mailbox-data";
import { mailboxHref, readScope, type MailboxScope } from "@/components/mail/mailbox-scope";
import { SenderAvatar } from "@/components/mail/sender-avatar";
import type { AddressOption } from "@/components/mail/types";
import { RegisteredSidebarEntries } from "@/components/shell/sidebar-entries";
import { DomainSelector, selectedDomainId } from "@/components/shell/domain-selector";
import { MailSidebarFooter } from "@/components/shell/sidebar-footer";

/**
 * The sidebar: the logo and menu button, then in the mail area the domain
 * selector, that domain's addresses, labels and archived domains, with the
 * admin areas in a fixed footer. In the admin area it lists the admin
 * screens instead.
 */
export function MailSidebar({ version, side }: { version: string; side: "left" | "right" }) {
  const t = useTranslations("nav");
  const tShell = useTranslations("shell");
  const pathname = usePathname();
  const { isMobile, setOpenMobile } = useSidebar();
  const closeOnPhone = () => {
    if (isMobile) setOpenMobile(false);
  };
  const admin = pathname.startsWith("/admin");

  return (
    <Sidebar side={side} collapsible="icon" role="navigation" aria-label={t("landmark")}>
      <SidebarHeader className="h-(--header-height) shrink-0 flex-row items-center gap-1.5 px-4 pt-[env(safe-area-inset-top)] group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0">
        {!isMobile && <SidebarTrigger className="size-10 rounded-xl text-muted-foreground hover:bg-sidebar-accent" />}
        <Link
          href="/"
          onClick={closeOnPhone}
          aria-label={tShell("productName")}
          className="rounded-xl px-1.5 py-1 outline-none focus-visible:ring-2 focus-visible:ring-ring group-data-[collapsible=icon]:hidden"
        >
          <BrandLogo name={tShell("productName")} markClassName="size-8" />
        </Link>
      </SidebarHeader>
      {admin ? (
        <AdminNav pathname={pathname} onNavigate={closeOnPhone} />
      ) : (
        <MailNav pathname={pathname} onNavigate={closeOnPhone} />
      )}
      <SidebarFooter className="shrink-0 border-t border-sidebar-border px-3 py-2.5 pb-[calc(0.625rem+env(safe-area-inset-bottom))] group-data-[collapsible=icon]:px-2">
        {admin ? <AdminFooter version={version} /> : <MailSidebarFooter version={version} pathname={pathname} onNavigate={closeOnPhone} />}
      </SidebarFooter>
    </Sidebar>
  );
}

function MailNav({ pathname, onNavigate }: { pathname: string; onNavigate: () => void }) {
  const t = useTranslations("nav");
  const searchParams = useSearchParams();
  const { summary, addresses, archived } = useMailboxData();
  const onMailbox = pathname === "/";
  const scope = readScope(searchParams);
  const active = addresses.filter((address) => address.isActive);
  const domainId = selectedDomainId(scope, active);
  const shown = domainId ? active.filter((address) => address.domainId === domainId) : active;
  const groups = groupAddressesByDomain(shown);
  const unreadByAccount = summary?.unreadByAccount ?? {};

  return (
    <SidebarContent className="gap-1 pt-1">
      <SetupGroup pathname={pathname} onNavigate={onNavigate} />
      <SidebarGroup className="py-1">
        <DomainSelector scope={scope} addresses={active} unreadByAccount={unreadByAccount} onNavigate={onNavigate} />
      </SidebarGroup>

      {shown.length > 0 && (
        // A new domain's addresses settle in place of the last one's.
        <div key={domainId ?? "all"} className="animate-swap-in">
          {groups.map((group) => (
            <SidebarGroup key={group.domainId} className="py-1">
              <SidebarGroupLabel>{groups.length > 1 ? group.domain : t("addresses")}</SidebarGroupLabel>
              <SidebarGroupContent>
                <SidebarMenu className="gap-0.5">
                  {group.addresses.map((address) => (
                    <AddressItem
                      key={address.id}
                      address={address}
                      scope={scope}
                      active={onMailbox && scope.accountId === address.id}
                      unread={unreadByAccount[address.id] ?? 0}
                      onNavigate={onNavigate}
                    />
                  ))}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          ))}
        </div>
      )}

      {summary && summary.labels.length > 0 && (
        <SidebarGroup className="py-1">
          <SidebarGroupLabel>{t("labels")}</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu className="gap-0.5">
              {summary.labels.map((label) => {
                const current = onMailbox && scope.label === label;
                return (
                  <SidebarMenuItem key={label} data-bump={current ? "current" : undefined}>
                    <SidebarMenuButton asChild isActive={current} tooltip={label} className={bumpClasses}>
                      <Link
                        href={mailboxHref({ label, folder: null })}
                        aria-current={current ? "page" : undefined}
                        onClick={onNavigate}
                      >
                        <Tag className="text-muted-foreground" />
                        <span>{label}</span>
                      </Link>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                );
              })}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      )}

      {archived.length > 0 && (
        <ArchivedGroup archived={archived} scope={scope} onMailbox={onMailbox} onNavigate={onNavigate} />
      )}
    </SidebarContent>
  );
}

/**
 * The current entry joins the content beside it: it takes the page's colour
 * and runs to the sidebar's edge (with curved corners drawn in globals.css).
 */
const bumpClasses =
  "data-active:bg-background data-active:shadow-none data-active:font-semibold md:in-data-[state=expanded]:data-active:-me-2 md:in-data-[state=expanded]:data-active:w-[calc(100%+0.5rem)] md:in-data-[state=expanded]:data-active:rounded-e-none";

function AddressItem({
  address,
  scope,
  active,
  unread,
  onNavigate,
}: {
  address: AddressOption;
  scope: MailboxScope;
  active: boolean;
  unread: number;
  onNavigate: () => void;
}) {
  const t = useTranslations("nav");
  const format = useFormatter();
  const folder = scope.drafts ? "INBOX" : (scope.folder ?? "INBOX");
  const name = address.displayName?.trim();
  const mailbox = name ? `${name} <${address.emailAddress}>` : address.emailAddress;
  return (
    <SidebarMenuItem data-bump={active ? "current" : undefined}>
      <SidebarMenuButton
        asChild
        size="lg"
        isActive={active}
        tooltip={address.emailAddress}
        className={cn("gap-3 py-2 pe-10 group-data-[collapsible=icon]:justify-center", bumpClasses)}
      >
        <Link
          href={mailboxHref({ folder, accountId: address.id })}
          aria-current={active ? "page" : undefined}
          onClick={onNavigate}
          title={address.emailAddress}
        >
          <SenderAvatar mailbox={mailbox} className="size-8 text-xs group-data-[collapsible=icon]:size-7" />
          <span className="flex min-w-0 flex-1 flex-col group-data-[collapsible=icon]:hidden">
            {name ? (
              <>
                <span className="truncate font-semibold text-foreground">{name}</span>
                <span className="truncate text-xs text-muted-foreground">{address.emailAddress}</span>
              </>
            ) : (
              <span className="truncate font-medium text-foreground">{address.emailAddress}</span>
            )}
          </span>
          {unread > 0 && <span className="sr-only">{t("unreadCount", { count: unread })}</span>}
        </Link>
      </SidebarMenuButton>
      {unread > 0 && (
        <SidebarMenuBadge aria-hidden="true" className="bg-brand-soft text-brand-soft-foreground">
          {format.number(unread)}
        </SidebarMenuBadge>
      )}
    </SidebarMenuItem>
  );
}

/**
 * Archived domains and their addresses, collapsed: their mail can be
 * browsed, read-only. Each shows everything it holds; nothing is counted.
 */
function ArchivedGroup({
  archived,
  scope,
  onMailbox,
  onNavigate,
}: {
  archived: ReturnType<typeof useMailboxData>["archived"];
  scope: MailboxScope;
  onMailbox: boolean;
  onNavigate: () => void;
}) {
  const t = useTranslations("nav");
  const domains = new Map<string, { id: string; name: string; addresses: typeof archived }>();
  for (const address of archived) {
    const group = domains.get(address.domain.id) ?? { id: address.domain.id, name: address.domain.name, addresses: [] };
    group.addresses.push(address);
    domains.set(address.domain.id, group);
  }
  const inScope = archived.some(
    (address) => scope.accountId === address.id || scope.domainId === address.domain.id,
  );
  return (
    <Collapsible defaultOpen={onMailbox && inScope} className="group/archived">
      <SidebarGroup className="py-1">
        <SidebarGroupLabel asChild>
          <CollapsibleTrigger className="w-full hover:text-foreground">
            <Archive className="me-2" aria-hidden="true" />
            {t("archived")}
            <ChevronRight
              className="ms-auto transition-transform duration-(--motion-base) ease-(--ease-standard) group-data-[state=open]/archived:rotate-90 rtl:rotate-180 rtl:group-data-[state=open]/archived:rotate-90"
              aria-hidden="true"
            />
          </CollapsibleTrigger>
        </SidebarGroupLabel>
        <CollapsibleContent className="data-open:animate-swap-in">
          <SidebarGroupContent>
            <SidebarMenu className="gap-0.5">
              {[...domains.values()].map((domain) => {
                const domainActive = onMailbox && !scope.accountId && scope.domainId === domain.id;
                return (
                  <SidebarMenuItem key={domain.id}>
                    <SidebarMenuButton asChild isActive={domainActive} tooltip={domain.name}>
                      <Link
                        href={mailboxHref({ folder: null, domainId: domain.id })}
                        aria-current={domainActive ? "page" : undefined}
                        onClick={onNavigate}
                      >
                        <Globe className="text-muted-foreground" />
                        <span className="font-medium">{domain.name}</span>
                      </Link>
                    </SidebarMenuButton>
                    {domain.addresses.map((address) => {
                      const current = onMailbox && scope.accountId === address.id;
                      return (
                        <SidebarMenuButton
                          key={address.id}
                          asChild
                          isActive={current}
                          tooltip={address.emailAddress}
                          className="ps-8 group-data-[collapsible=icon]:ps-3"
                        >
                          <Link
                            href={mailboxHref({ folder: null, accountId: address.id })}
                            aria-current={current ? "page" : undefined}
                            onClick={onNavigate}
                            title={address.emailAddress}
                          >
                            <AtSign className="text-muted-foreground" />
                            <span className="truncate">{address.emailAddress}</span>
                          </Link>
                        </SidebarMenuButton>
                      );
                    })}
                  </SidebarMenuItem>
                );
              })}
            </SidebarMenu>
          </SidebarGroupContent>
        </CollapsibleContent>
      </SidebarGroup>
    </Collapsible>
  );
}

/** Registered entries that need attention, at the top of both areas. */
function SetupGroup({ pathname, onNavigate }: { pathname: string; onNavigate: () => void }) {
  return (
    <SidebarGroup className="py-1 has-[ul:empty]:hidden">
      <SidebarGroupContent>
        <SidebarMenu>
          <RegisteredSidebarEntries area="setup" pathname={pathname} onNavigate={onNavigate} />
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  );
}

/** The admin area's navigation: its entries come from the sidebar registry. */
function AdminNav({ pathname, onNavigate }: { pathname: string; onNavigate: () => void }) {
  const t = useTranslations("nav");
  return (
    <SidebarContent className="gap-1 pt-1">
      <SetupGroup pathname={pathname} onNavigate={onNavigate} />
      <SidebarGroup className="py-1">
        <SidebarGroupContent>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton asChild tooltip={t("backToMail")} className="text-muted-foreground hover:text-foreground">
                <Link href="/" onClick={onNavigate}>
                  <ArrowLeft className="rtl:rotate-180" />
                  <span>{t("backToMail")}</span>
                </Link>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>
      <SidebarGroup className="py-1">
        <SidebarGroupLabel>{t("admin")}</SidebarGroupLabel>
        <SidebarGroupContent>
          <SidebarMenu className="gap-0.5 [&_[data-active=true]]:bg-background [&_[data-active=true]]:font-semibold">
            <RegisteredSidebarEntries area="admin" pathname={pathname} onNavigate={onNavigate} />
          </SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>
    </SidebarContent>
  );
}

/** In the admin area the footer keeps the shortcuts and the version. */
function AdminFooter({ version }: { version: string }) {
  const t = useTranslations("nav");
  const { setHelpOpen } = useShellState();
  return (
    <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground group-data-[collapsible=icon]:justify-center">
      <Button variant="ghost" size="sm" className="rounded-lg text-muted-foreground group-data-[collapsible=icon]:hidden" onClick={() => setHelpOpen(true)}>
        <Keyboard />
        {t("shortcuts")}
        <Kbd aria-hidden="true">?</Kbd>
      </Button>
      <span className="group-data-[collapsible=icon]:hidden">{t("version", { version })}</span>
    </div>
  );
}
