"use client";

import { useTranslations } from "next-intl";
import { ExternalLink, KeyRound, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { CLOUD_URL } from "@/components/cloud/cloud-link";

export type CloudFeature = "people" | "workspaces";

/**
 * "Move to Cloud": teams are not part of this install. Names both paid plans;
 * links out only once the Cloud site's address is set.
 */
export function MoveToCloudDialog({
  feature,
  open,
  onOpenChange,
}: {
  feature: CloudFeature;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations("cloud");
  const plans = [
    { id: "keys", icon: KeyRound },
    { id: "managed", icon: Sparkles },
  ] as const;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>{t(`intro.${feature}`)}</DialogDescription>
        </DialogHeader>
        <p className="text-sm">{t("single")}</p>
        <ul className="grid gap-3 sm:grid-cols-2" aria-label={t("plansLabel")}>
          {plans.map(({ id, icon: Icon }) => (
            <li key={id} className="flex flex-col gap-2 rounded-2xl border bg-card p-5">
              <span className="flex size-9 items-center justify-center rounded-xl bg-brand-soft text-brand-soft-foreground" aria-hidden="true">
                <Icon className="size-icon-md" />
              </span>
              <h3 className="text-sm font-semibold">
                {t(`plans.${id}.title`)}
              </h3>
              <p className="text-sm text-muted-foreground">{t(`plans.${id}.body`)}</p>
            </li>
          ))}
        </ul>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t("close")}
          </Button>
          {CLOUD_URL ? (
            <Button asChild>
              <a href={CLOUD_URL} target="_blank" rel="noopener noreferrer">
                {t("learnMore")}
                <ExternalLink aria-hidden="true" />
              </a>
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
