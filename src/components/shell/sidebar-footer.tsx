"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Keyboard, MoreHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useSidebar } from "@/components/ui/sidebar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useShellState } from "@/components/shell/shell-state";
import { FooterSidebarEntries } from "@/components/shell/sidebar-entries";

/**
 * The mail sidebar's fixed footer: an icon button for each admin area the
 * registry puts in the bar, and a More menu with the rest. On the collapsed
 * rail, More holds every admin area.
 */
export function MailSidebarFooter({
  version,
  pathname,
  onNavigate,
}: {
  version: string;
  pathname: string;
  onNavigate: () => void;
}) {
  const t = useTranslations("nav");
  const { state, isMobile } = useSidebar();
  const { setHelpOpen } = useShellState();
  const rail = state === "collapsed" && !isMobile;
  // The tooltip names the button; once its menu is open it gets in the way.
  const [menuOpen, setMenuOpen] = useState(false);
  const [tipOpen, setTipOpen] = useState(false);

  return (
    <div
      role="group"
      aria-label={t("adminAreas")}
      className="flex items-center justify-between gap-0.5 group-data-[collapsible=icon]:justify-center"
    >
      {!rail && <FooterSidebarEntries placement="bar" variant="icon" pathname={pathname} onNavigate={onNavigate} />}
      <DropdownMenu
        open={menuOpen}
        onOpenChange={(open) => {
          setMenuOpen(open);
          setTipOpen(false);
        }}
      >
        <Tooltip open={menuOpen ? false : tipOpen} onOpenChange={setTipOpen}>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="rounded-xl text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
                aria-label={t("moreAdmin")}
              >
                <MoreHorizontal className="size-icon-md" />
              </Button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side="top">{t("moreAdmin")}</TooltipContent>
        </Tooltip>
        <DropdownMenuContent side="top" align="end" className="w-60">
          <DropdownMenuLabel className="text-overline font-semibold tracking-[0.06em] text-muted-foreground uppercase">
            {t("admin")}
          </DropdownMenuLabel>
          <FooterSidebarEntries placement={rail ? "all" : "more"} variant="menu" pathname={pathname} onNavigate={onNavigate} />
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setHelpOpen(true)}>
            <Keyboard />
            {t("shortcuts")}
          </DropdownMenuItem>
          <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">{t("version", { version })}</DropdownMenuLabel>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
