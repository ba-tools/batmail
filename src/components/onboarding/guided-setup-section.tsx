"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { SettingsSection } from "@/components/settings/settings-section";
import { useOnboarding } from "@/components/onboarding/onboarding-context";
import type { SettingsSectionProps } from "@/components/settings/settings-registry";

/** Settings → Guided setup: reopens the stepper, or adds a domain the guided way. */
export function GuidedSetupSection({ badge }: SettingsSectionProps) {
  const t = useTranslations("onboarding");
  const router = useRouter();
  const { view, update } = useOnboarding();
  const [busy, setBusy] = useState(false);

  async function open(change: Parameters<typeof update>[0]) {
    setBusy(true);
    const next = await update(change);
    setBusy(false);
    if (!next) {
      toast.error(t("saveFailed"));
      return;
    }
    router.push("/setup");
  }

  return (
    <SettingsSection title={t("settings.title")} description={t("settings.description")} badge={badge}>
      {view ? <p className="text-sm">{t(`settings.status.${view.status}`)}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" disabled={busy} onClick={() => void open(view?.status === "done" ? { status: "open", step: "domain" } : { status: "open" })}>
          {t("settings.open")}
        </Button>
        <Button variant="outline" disabled={busy} onClick={() => void open({ restartAt: "domain" })}>
          {t("settings.addDomain")}
        </Button>
      </div>
    </SettingsSection>
  );
}
