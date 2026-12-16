"use client";

import { Fragment } from "react";
import { useTranslations } from "next-intl";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { Switch } from "@/components/ui/switch";
import { usePreferences } from "@/components/providers/preferences";
import { useShellState } from "@/components/shell/shell-state";
import { SHORTCUTS } from "@/components/shell/keyboard-shortcuts";

export function ShortcutsDialog() {
  const t = useTranslations("shortcuts");
  const { helpOpen, setHelpOpen } = useShellState();
  const { shortcutsEnabled, setShortcutsEnabled } = usePreferences();

  return (
    <Dialog open={helpOpen} onOpenChange={setHelpOpen}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>{t("description")}</DialogDescription>
        </DialogHeader>
        <dl className="grid max-h-[60dvh] grid-cols-[1fr_auto] items-center gap-x-6 overflow-y-auto rounded-2xl bg-muted/60 px-4 py-2 [&>dd]:py-1.5 [&>dt]:py-1.5">
          {SHORTCUTS.map((shortcut) => (
            <Fragment key={shortcut.action}>
              <dt className="text-sm">{t(`action.${shortcut.action}`)}</dt>
              <dd>
                <KbdGroup>
                  {shortcut.keys.map((key) => (
                    <Kbd key={key}>{key === "Shift" ? t("shiftKey") : key}</Kbd>
                  ))}
                </KbdGroup>
              </dd>
            </Fragment>
          ))}
        </dl>
        <label className="flex items-center justify-between gap-4 border-t pt-4 text-sm font-medium">
          {t("enabled")}
          <Switch
            checked={shortcutsEnabled}
            onCheckedChange={setShortcutsEnabled}
          />
        </label>
      </DialogContent>
    </Dialog>
  );
}
