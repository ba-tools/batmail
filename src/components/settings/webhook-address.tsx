"use client";

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  adminApi,
  AdminApiError,
  type WebhookAddressStatus,
  type WebhookReregistration,
} from "@/components/admin/admin-api";
import { domainErrorKey } from "@/components/admin/domain-errors";
import { SettingsSection } from "@/components/settings/settings-section";

/**
 * Settings → Webhook address: where providers send new mail, whether each
 * domain's webhooks point there, and one action to point them all there
 * again after the address changes.
 */
export function WebhookAddressSection() {
  const t = useTranslations("admin.domains.webhookAddress");
  const errors = useTranslations("admin.domains.errors");
  const [status, setStatus] = useState<WebhookAddressStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<WebhookReregistration["domains"]>([]);

  const load = useCallback(async () => {
    try {
      const body = await adminApi.webhookAddress();
      setStatus(body.data);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    const initial = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(initial);
  }, [load]);

  async function update() {
    setBusy(true);
    try {
      const body = await adminApi.reregisterWebhooks();
      const notDone = body.data.domains.filter((domain) => !domain.ok);
      setProblems(notDone);
      const done = body.data.domains.length - notDone.length;
      if (notDone.length === 0) toast.success(t("updated", { count: done }));
      await load();
    } catch (error) {
      const key = domainErrorKey(
        error instanceof AdminApiError ? { code: error.code, status: error.status } : {},
      );
      toast.error(errors(key));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsSection title={t("title")} description={t("description")}>
      {failed ? (
        <p role="alert" className="text-sm text-destructive">
          {t("loadFailed")}
        </p>
      ) : !status ? (
        <p className="text-sm text-muted-foreground">{t("loading")}</p>
      ) : !status.webhookBaseUrl ? (
        <p className="text-sm">{t("none")}</p>
      ) : (
        <div className="flex flex-col gap-3">
          <p className="text-sm">
            {t("current", { address: status.webhookBaseUrl })}
          </p>
          <p className="text-sm text-muted-foreground" role="status">
            {status.outdated > 0
              ? t("outdated", { count: status.outdated })
              : t("allCurrent", { count: status.domains.length })}
          </p>
          {problems.length > 0 ? (
            <div role="alert" className="flex flex-col gap-1 text-sm text-destructive">
              <p>{t("someFailed", { count: problems.length })}</p>
              <ul className="list-disc ps-5">
                {problems.map((problem) => (
                  <li key={problem.id}>
                    {t("failedDomain", {
                      domain: problem.name,
                      reason: errors(domainErrorKey({ code: problem.errorCode ?? undefined })),
                    })}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <div>
            <Button
              type="button"
              variant="outline"
              disabled={busy || status.domains.length === 0}
              onClick={() => void update()}
            >
              {busy ? t("updating") : t("update")}
            </Button>
          </div>
        </div>
      )}
    </SettingsSection>
  );
}
