"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useTheme } from "next-themes";
import {
  Activity,
  Archive,
  AtSign,
  FilePenLine,
  Globe,
  Inbox,
  Keyboard,
  Monitor,
  Moon,
  PenLine,
  MailCheck,
  Plug,
  Rows3,
  Send,
  Settings2,
  Split,
  Star,
  Sun,
  Tag,
  Trash2,
  ShieldAlert,
} from "lucide-react";
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import { usePreferences } from "@/components/providers/preferences";
import { useShellState } from "@/components/shell/shell-state";
import { useCompose } from "@/components/compose/compose-context";
import { useMailboxData } from "@/components/mail/mailbox-data";
import {
  folderHref,
  mailboxHref,
  readScope,
} from "@/components/mail/mailbox-scope";

export function CommandMenu() {
  const t = useTranslations("commands");
  const tNav = useTranslations("nav");
  const router = useRouter();
  const searchParams = useSearchParams();
  const { setTheme } = useTheme();
  const { density, setDensity, shortcutsEnabled, setShortcutsEnabled } =
    usePreferences();
  const { commandOpen, setCommandOpen, setHelpOpen } = useShellState();
  const { addresses, summary } = useMailboxData();
  const { openCompose } = useCompose();
  const scope = readScope(searchParams);
  const activeAddresses = addresses.filter((address) => address.isActive);

  function run(action: () => void) {
    setCommandOpen(false);
    action();
  }

  const go = (href: string) => run(() => router.push(href));

  return (
    <CommandDialog
      open={commandOpen}
      onOpenChange={setCommandOpen}
      title={t("title")}
      description={t("description")}
    >
      <Command>
      <CommandInput placeholder={t("placeholder")} />
      <CommandList>
        <CommandEmpty>{t("empty")}</CommandEmpty>
        <CommandGroup heading={t("goTo")}>
          <CommandItem onSelect={() => go(folderHref(scope, "INBOX"))}>
            <Inbox />
            {tNav("folder.INBOX")}
          </CommandItem>
          <CommandItem onSelect={() => go(folderHref(scope, "STARRED"))}>
            <Star />
            {tNav("folder.STARRED")}
          </CommandItem>
          <CommandItem onSelect={() => go(folderHref(scope, "DRAFTS"))}>
            <FilePenLine />
            {tNav("folder.DRAFTS")}
          </CommandItem>
          <CommandItem onSelect={() => go(folderHref(scope, "SENT"))}>
            <Send />
            {tNav("folder.SENT")}
          </CommandItem>
          <CommandItem onSelect={() => go(folderHref(scope, "ARCHIVE"))}>
            <Archive />
            {tNav("folder.ARCHIVE")}
          </CommandItem>
          <CommandItem onSelect={() => go(folderHref(scope, "SPAM"))}>
            <ShieldAlert />
            {tNav("folder.SPAM")}
          </CommandItem>
          <CommandItem onSelect={() => go(folderHref(scope, "TRASH"))}>
            <Trash2 />
            {tNav("folder.TRASH")}
          </CommandItem>
          <CommandItem onSelect={() => go("/admin/addresses")}>
            <AtSign />
            {t("adminAddresses")}
          </CommandItem>
          <CommandItem onSelect={() => go("/admin/domains")}>
            <Globe />
            {t("adminDomains")}
          </CommandItem>
          <CommandItem onSelect={() => go("/admin/routing")}>
            <Split />
            {t("adminRouting")}
          </CommandItem>
          <CommandItem onSelect={() => go("/admin/deliverability")}>
            <MailCheck />
            {t("adminDeliverability")}
          </CommandItem>
          <CommandItem onSelect={() => go("/admin/providers")}>
            <Plug />
            {t("adminProviders")}
          </CommandItem>
          <CommandItem onSelect={() => go("/admin/activity")}>
            <Activity />
            {t("adminActivity")}
          </CommandItem>
          <CommandItem onSelect={() => go("/admin/settings")}>
            <Settings2 />
            {t("adminSettings")}
          </CommandItem>
        </CommandGroup>
        {activeAddresses.length > 0 && (
          <CommandGroup heading={t("addresses")}>
            {activeAddresses.map((address) => (
              <CommandItem
                key={`open-${address.id}`}
                value={`open ${address.emailAddress}`}
                onSelect={() =>
                  go(mailboxHref({ folder: "INBOX", accountId: address.id }))
                }
              >
                <AtSign />
                {t("openAddress", { address: address.emailAddress })}
              </CommandItem>
            ))}
          </CommandGroup>
        )}
        <CommandGroup heading={t("compose")}>
          <CommandItem onSelect={() => run(() => openCompose())}>
            <PenLine />
            {t("composeNew")}
          </CommandItem>
          {activeAddresses.map((address) => (
            <CommandItem
              key={`compose-${address.id}`}
              value={`compose from ${address.emailAddress}`}
              onSelect={() => run(() => openCompose({ accountId: address.id }))}
            >
              <PenLine />
              {t("composeFrom", { address: address.emailAddress })}
            </CommandItem>
          ))}
        </CommandGroup>
        {summary && summary.labels.length > 0 && (
          <CommandGroup heading={t("labels")}>
            {summary.labels.map((label) => (
              <CommandItem
                key={label}
                value={`label ${label}`}
                onSelect={() => go(mailboxHref({ label, folder: null }))}
              >
                <Tag />
                {t("showLabel", { label })}
              </CommandItem>
            ))}
          </CommandGroup>
        )}
        <CommandSeparator />
        <CommandGroup heading={t("settings")}>
          <CommandItem onSelect={() => run(() => setTheme("light"))}>
            <Sun />
            {t("themeLight")}
          </CommandItem>
          <CommandItem onSelect={() => run(() => setTheme("dark"))}>
            <Moon />
            {t("themeDark")}
          </CommandItem>
          <CommandItem onSelect={() => run(() => setTheme("system"))}>
            <Monitor />
            {t("themeSystem")}
          </CommandItem>
          <CommandItem
            onSelect={() =>
              run(() =>
                setDensity(density === "compact" ? "comfortable" : "compact"),
              )
            }
          >
            <Rows3 />
            {density === "compact" ? t("densityComfortable") : t("densityCompact")}
          </CommandItem>
          <CommandItem
            onSelect={() => run(() => setShortcutsEnabled(!shortcutsEnabled))}
          >
            <Keyboard />
            {shortcutsEnabled ? t("shortcutsOff") : t("shortcutsOn")}
          </CommandItem>
          <CommandItem onSelect={() => run(() => setHelpOpen(true))}>
            <Keyboard />
            {t("showShortcuts")}
          </CommandItem>
        </CommandGroup>
      </CommandList>
      </Command>
    </CommandDialog>
  );
}
