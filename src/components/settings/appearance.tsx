"use client";

import { useId } from "react";
import { useTranslations } from "next-intl";
import { useTheme } from "next-themes";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { usePreferences, type Density } from "@/components/providers/preferences";
import { SettingsSection } from "@/components/settings/settings-section";

/** Settings → Appearance: theme, list density and shortcuts, saved on this device. */
export function AppearanceSection() {
  const t = useTranslations("admin.settings.appearance");
  const { theme, setTheme } = useTheme();
  const { density, setDensity, shortcutsEnabled, setShortcutsEnabled } = usePreferences();
  const shortcutsId = useId();
  const themeLabel = useId();
  const densityLabel = useId();
  return (
    <SettingsSection title={t("title")} description={t("description")}>
      <div className="flex flex-wrap items-center gap-3">
        <span className="w-28 text-sm font-medium" id={themeLabel}>
          {t("theme")}
        </span>
        <ToggleGroup
          type="single"
          variant="outline"
          value={theme ?? "system"}
          onValueChange={(value) => value && setTheme(value)}
          aria-labelledby={themeLabel}
        >
          <ToggleGroupItem value="system">{t("system")}</ToggleGroupItem>
          <ToggleGroupItem value="light">{t("light")}</ToggleGroupItem>
          <ToggleGroupItem value="dark">{t("dark")}</ToggleGroupItem>
        </ToggleGroup>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <span className="w-28 text-sm font-medium" id={densityLabel}>
          {t("density")}
        </span>
        <ToggleGroup
          type="single"
          variant="outline"
          value={density}
          onValueChange={(value) => value && setDensity(value as Density)}
          aria-labelledby={densityLabel}
        >
          <ToggleGroupItem value="comfortable">{t("comfortable")}</ToggleGroupItem>
          <ToggleGroupItem value="compact">{t("compact")}</ToggleGroupItem>
        </ToggleGroup>
      </div>
      <div className="flex items-center gap-3">
        <Label htmlFor={shortcutsId} className="w-28">
          {t("shortcuts")}
        </Label>
        <Switch id={shortcutsId} checked={shortcutsEnabled} onCheckedChange={setShortcutsEnabled} />
      </div>
    </SettingsSection>
  );
}
