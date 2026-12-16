"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { adminApi, type AdminDomain } from "@/components/admin/admin-api";
import { dnsCheckState } from "@/modules/onboarding/domain/onboarding";

export type DomainWatch = {
  /** Every domain, or null until loaded. */
  domains: AdminDomain[] | null;
  /** The domain this setup run added, once known. */
  domain: AdminDomain | null;
  failed: boolean;
  /** The watched domain became verified while the stepper was open. */
  verifiedName: string | null;
  reload: () => Promise<AdminDomain[] | null>;
};

// The worker looks the records up again by itself; the page reads what it
// stored.
const RELOAD_MS = 10_000;

/**
 * Follows the setup run's domain while its DNS records are being looked for,
 * on every step, and says when it is verified.
 */
export function useDomainWatch(domainId: string | null): DomainWatch {
  const t = useTranslations("onboarding.domain");
  const [domains, setDomains] = useState<AdminDomain[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [verifiedName, setVerifiedName] = useState<string | null>(null);
  const wasPending = useRef<Record<string, boolean>>({});

  const reload = useCallback(async () => {
    try {
      const body = await adminApi.domains();
      const list = (body.data ?? []).filter((domain) => typeof domain?.id === "string");
      setDomains(list);
      setFailed(false);
      return list;
    } catch {
      setFailed(true);
      return null;
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void reload(), 0);
    return () => window.clearTimeout(timer);
  }, [reload]);

  const domain = domains?.find((entry) => entry.id === domainId && entry.lifecycle === "ACTIVE") ?? null;
  const verified = domain?.verification.status === "VERIFIED";
  const checking = domain !== null && dnsCheckState(domain) === "running";

  // Says so once when a domain seen pending turns verified.
  useEffect(() => {
    if (!domain) return;
    if (wasPending.current[domain.id] && verified) {
      toast.success(t("verifiedNow", { domain: domain.name }));
      setVerifiedName(domain.name);
    }
    wasPending.current[domain.id] = !verified;
  }, [domain, verified, t]);

  const domainKey = domain?.id ?? null;
  useEffect(() => {
    if (!domainKey || verified || !checking) return;
    const timer = window.setInterval(() => void reload(), RELOAD_MS);
    return () => window.clearInterval(timer);
  }, [domainKey, verified, checking, reload]);

  return { domains, domain, failed, verifiedName, reload };
}
