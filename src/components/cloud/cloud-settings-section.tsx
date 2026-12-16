"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Building2, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SettingsSection } from "@/components/settings/settings-section";
import { MoveToCloudDialog, type CloudFeature } from "@/components/cloud/move-to-cloud-dialog";
import type { SettingsSectionProps } from "@/components/settings/settings-registry";

/** People and Workspaces in Settings: Cloud features, which open "Move to Cloud". */
export function CloudSettingsSection({ badge }: SettingsSectionProps) {
  const t = useTranslations("cloud");
  const [open, setOpen] = useState<CloudFeature | null>(null);
  const features = [
    { id: "people", icon: Users },
    { id: "workspaces", icon: Building2 },
  ] as const;
  return (
    <SettingsSection title={t("settings.title")} description={t("settings.description")} badge={badge}>
      <div className="flex flex-wrap gap-2">
        {features.map(({ id, icon: Icon }) => (
          <Button key={id} variant="outline" aria-haspopup="dialog" onClick={() => setOpen(id)}>
            <Icon />
            {t(id)}
          </Button>
        ))}
      </div>
      <MoveToCloudDialog
        feature={open ?? "people"}
        open={open !== null}
        onOpenChange={(value) => !value && setOpen(null)}
      />
    </SettingsSection>
  );
}
