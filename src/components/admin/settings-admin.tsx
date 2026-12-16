"use client";

import { useTranslations } from "next-intl";
import { AdminPage } from "@/components/admin/admin-page";
import { CloudBadge } from "@/components/cloud/cloud-badge";
import { settingsSections } from "@/components/settings/settings-registry";

/** Settings: every section comes from the settings registry, in its order. */
export function SettingsAdmin() {
  const t = useTranslations("admin.settings");
  return (
    <AdminPage title={t("title")} description={t("description")}>
      {settingsSections().map((section) => {
        const Section = section.component;
        return (
          // The id lets other screens link to a section (/admin/settings#backups).
          <div key={section.id} id={section.id} className="scroll-mt-4">
            <Section badge={section.badge === "cloud" ? <CloudBadge /> : undefined} />
          </div>
        );
      })}
    </AdminPage>
  );
}
