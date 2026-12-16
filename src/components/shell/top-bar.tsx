"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { PenLine } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { BrandMark } from "@/components/brand/logo";
import { AccountMenu } from "@/components/shell/account-menu";
import { FolderTabs } from "@/components/shell/folder-tabs";
import { SearchField } from "@/components/shell/search-field";
import { useCompose } from "@/components/compose/compose-context";
import { readScope } from "@/components/mail/mailbox-scope";

/**
 * The bar over the content: folder tabs, search, Compose and the account
 * slot. On a phone the tabs take a row of their own below it, and Compose
 * floats over the list instead. Tabs, search and Compose belong to the
 * mailbox: elsewhere (the admin areas) the bar keeps only the account slot.
 */
export function TopBar({ account, mailbox }: { account?: React.ReactNode; mailbox: boolean }) {
  const t = useTranslations("nav");
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { openCompose } = useCompose();
  const scope = readScope(searchParams);
  // On a phone an open message has the screen to itself.
  const tabsRow = mailbox && pathname === "/" && !searchParams.get("message");

  return (
    <header className="relative z-20 flex shrink-0 flex-col bg-background pt-[env(safe-area-inset-top)]">
      <div className="flex h-[calc(var(--header-height)-env(safe-area-inset-top,0px))] items-center gap-2 ps-2 pe-3 md:gap-3 md:ps-6 md:pe-5">
        <SidebarTrigger className="size-11 rounded-xl md:hidden" />
        <BrandMark className="size-7 md:hidden" />
        {mailbox ? (
          <>
            <FolderTabs className="hidden min-w-0 flex-1 md:block" />
            <div className="flex-1 md:hidden" />
            <SearchField />
            <Button
              size="lg"
              onClick={() => openCompose({ accountId: scope.accountId })}
              className="hidden size-11 rounded-full p-0 text-sm font-semibold shadow-raised md:inline-flex lg:w-auto lg:ps-4 lg:pe-5"
            >
              <PenLine />
              {/* A round icon on a narrow screen; still named Compose. */}
              <span className="sr-only lg:not-sr-only">{t("compose")}</span>
            </Button>
          </>
        ) : (
          <div className="flex-1" />
        )}
        <div className="flex shrink-0 items-center" data-slot="account-slot">
          {account ?? <AccountMenu />}
        </div>
      </div>
      {tabsRow && (
        <div className="-mt-1 overflow-x-auto px-2 pb-1 [scrollbar-width:none] md:hidden">
          <FolderTabs />
        </div>
      )}
    </header>
  );
}
