"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { useTheme } from "next-themes";
import {
  AtSign,
  Keyboard,
  LogOut,
  Mail,
  MonitorSmartphone,
  Palette,
  Rows3,
  Settings,
  UserRound,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { usePreferences, type Density } from "@/components/providers/preferences";
import { apiFetch } from "@/platform/http/client-fetch";
import { purgePrivateBrowserStorage } from "@/lib/browser-storage";
import { forgetThisDevice } from "@/lib/push-client";
import { useShellState } from "@/components/shell/shell-state";

/**
 * The account button, top right. This install has one owner and no profile,
 * so it shows a neutral figure; `avatar` puts another picture in its place,
 * with the same menu.
 */
export function AccountMenu({ avatar }: { avatar?: React.ReactNode } = {}) {
  const t = useTranslations("account");
  const { setHelpOpen } = useShellState();
  const { theme, setTheme } = useTheme();
  const { density, setDensity, shortcutsEnabled, setShortcutsEnabled } =
    usePreferences();
  const owner = t("owner");

  async function signOut() {
    // Logout wipes the device: its push subscription (the server forgets it
    // while the session still works), caches, offline data, notifications
    // and badge.
    await forgetThisDevice();
    const response = await apiFetch("/api/session", { method: "DELETE" }).catch(() => null);
    // 401: already signed out.
    if (!response || (!response.ok && response.status !== 401)) {
      toast.error(t("signOutFailed"));
      return;
    }
    await purgePrivateBrowserStorage();
    // A full page load, so no mailbox state stays in memory either.
    window.location.replace("/sign-in");
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className="size-11 rounded-full p-0 hover:bg-transparent data-[state=open]:bg-transparent"
            aria-label={t("open")}
          >
            {avatar ?? (
              <span
                className="flex size-10 items-center justify-center rounded-full bg-secondary text-secondary-foreground ring-1 ring-border transition-[box-shadow,background-color] duration-(--motion-fast) ease-(--ease-standard) group-hover/button:bg-muted group-hover/button:ring-border-strong group-data-[state=open]/button:ring-2 group-data-[state=open]/button:ring-ring"
                aria-hidden="true"
              >
                <UserRound className="size-icon-lg" />
              </span>
            )}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-72">
          <DropdownMenuLabel className="flex flex-col gap-0.5">
            <span className="text-xs font-normal text-muted-foreground">
              {t("signedInAs")}
            </span>
            <span className="truncate text-sm font-medium">{owner}</span>
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuItem asChild>
              <Link href="/">
                <Mail />
                {t("mailArea")}
              </Link>
            </DropdownMenuItem>
            <DropdownMenuItem asChild>
              <Link href="/admin/addresses">
                <AtSign />
                {t("adminArea")}
              </Link>
            </DropdownMenuItem>
            <DropdownMenuItem asChild>
              <Link href="/admin/settings">
                <Settings />
                {t("settings")}
              </Link>
            </DropdownMenuItem>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <Palette />
              {t("theme")}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuRadioGroup
                value={theme ?? "system"}
                onValueChange={setTheme}
              >
                <DropdownMenuRadioItem value="system">
                  {t("themeSystem")}
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="light">
                  {t("themeLight")}
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="dark">
                  {t("themeDark")}
                </DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <Rows3 />
              {t("density")}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuRadioGroup
                value={density}
                onValueChange={(value) => setDensity(value as Density)}
              >
                <DropdownMenuRadioItem value="comfortable">
                  {t("densityComfortable")}
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="compact">
                  {t("densityCompact")}
                </DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuItem onSelect={() => setHelpOpen(true)}>
            <Keyboard />
            {t("showShortcuts")}
          </DropdownMenuItem>
          <DropdownMenuCheckboxItem
            checked={shortcutsEnabled}
            onCheckedChange={(checked) => setShortcutsEnabled(checked === true)}
          >
            <Keyboard />
            {t("shortcuts")}
          </DropdownMenuCheckboxItem>
          <DropdownMenuItem asChild>
            <Link href="/admin/settings#devices">
              <MonitorSmartphone />
              {t("thisDevice")}
            </Link>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            onSelect={() => void signOut()}
          >
            <LogOut />
            {t("signOut")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}
