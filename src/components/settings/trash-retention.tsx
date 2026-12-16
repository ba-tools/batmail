"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { apiFetch } from "@/platform/http/client-fetch";
import { TRASH_RETENTION_DAYS, isTrashRetentionDays } from "@/modules/mail-storage/domain/trash-retention";
import { SettingsSection } from "@/components/settings/settings-section";

const OFF = "off";

type Policy = { trashRetentionDays: number | null };

/**
 * Settings → Trash: how long Trash keeps mail before the worker deletes it
 * for good. Off by default. Turning it on, or shortening it, asks first,
 * because what it deletes can't be brought back.
 */
export function TrashRetentionSection() {
  const t = useTranslations("admin.settings.trash");
  const selectId = useId();
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const response = await apiFetch("/api/settings/trash-retention", { cache: "no-store" });
      if (!response.ok) throw new Error(String(response.status));
      const body = (await response.json()) as { data?: { trashRetentionDays?: unknown } };
      const days = body.data?.trashRetentionDays;
      setPolicy({ trashRetentionDays: isTrashRetentionDays(days) ? days : null });
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    const initial = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(initial);
  }, [load]);

  const label = (days: number) => (days === 365 ? t("oneYear") : t("days", { days }));

  async function save(days: number | null) {
    setSaving(true);
    try {
      const response = await apiFetch("/api/settings/trash-retention", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ trashRetentionDays: days }),
      });
      if (!response.ok) throw new Error(String(response.status));
      setPolicy({ trashRetentionDays: days });
      toast.success(days === null ? t("savedOff") : t("saved", { period: label(days) }));
    } catch {
      toast.error(t("saveFailed"));
    } finally {
      setSaving(false);
      setPending(null);
    }
  }

  function choose(value: string) {
    const days = value === OFF ? null : Number(value);
    const current = policy?.trashRetentionDays ?? null;
    if (days === current) return;
    // Deleting sooner than before (or at all) is confirmed first.
    if (days !== null && (current === null || days < current)) {
      setPending(days);
      return;
    }
    void save(days);
  }

  const current = policy?.trashRetentionDays ?? null;

  return (
    <SettingsSection title={t("title")} description={t("description")}>
      {failed ? (
        <p role="alert" className="text-sm text-destructive">
          {t("loadFailed")}
        </p>
      ) : policy ? (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <Label htmlFor={selectId} className="min-w-[12rem]">
              {t("label")}
            </Label>
            <Select value={current === null ? OFF : String(current)} onValueChange={choose} disabled={saving}>
              <SelectTrigger id={selectId} className="w-[16rem] max-w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={OFF}>{t("off")}</SelectItem>
                {TRASH_RETENTION_DAYS.map((days) => (
                  <SelectItem key={days} value={String(days)}>
                    {label(days)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <p className="text-sm text-muted-foreground">
            {current === null ? t("offNote") : t("onNote", { period: label(current) })}
          </p>
        </>
      ) : null}
      <AlertDialog open={pending !== null} onOpenChange={(open) => (open ? null : setPending(null))}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("confirmTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {pending === null ? null : t("confirmBody", { period: label(pending) })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => (pending === null ? undefined : void save(pending))}
            >
              {pending === null ? null : t("confirm", { period: label(pending) })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsSection>
  );
}
