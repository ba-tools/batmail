"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import { TriangleAlert } from "lucide-react";
import { apiFetch } from "@/platform/http/client-fetch";
import { subscribe } from "@/platform/live-updates/client";

export type HealthWarning =
  | { kind: "provider_key"; connectionId: string; name: string; provider: string; since: string; code: string | null }
  | {
      kind: "domain_dns" | "domain_receiving" | "domain_sending";
      domainId: string;
      domain: string;
      since: string;
      code: string | null;
    }
  | { kind: "unstored_mail"; domainId: string; domain: string; count: number };

/** Looked at again this often even without a live update (a missed one, a sleeping tab). */
const REFRESH_MS = 5 * 60 * 1000;

/** Where each warning is fixed. */
const FIX_AT: Record<HealthWarning["kind"], string> = {
  provider_key: "/admin/providers",
  domain_dns: "/admin/domains",
  domain_receiving: "/admin/domains",
  domain_sending: "/admin/domains",
  unstored_mail: "/admin/activity",
};

/**
 * What keeps failing and needs the owner, under the top bar on every page.
 * Each line says what is wrong since when, and links to where it is fixed.
 * It goes by itself once the cause is fixed.
 */
export function HealthWarnings() {
  const t = useTranslations("shell.health");
  const format = useFormatter();
  const [warnings, setWarnings] = useState<HealthWarning[]>([]);

  const load = useCallback(async () => {
    try {
      const response = await apiFetch("/api/operations/warnings");
      if (!response.ok) return;
      const body = (await response.json()) as { data?: HealthWarning[] };
      setWarnings(Array.isArray(body.data) ? body.data : []);
    } catch {
      // Offline or signed out: what was shown stays until the next look.
    }
  }, []);

  useEffect(() => {
    const initial = window.setTimeout(() => void load(), 0);
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    const stop = subscribe((change) => {
      if (change.topic === null || change.topic === "health") void load();
    });
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
      stop();
    };
  }, [load]);

  if (warnings.length === 0) return null;

  const text = (warning: HealthWarning) => {
    if (warning.kind === "unstored_mail") {
      return t("unstored_mail", { domain: warning.domain, count: warning.count });
    }
    const since = format.relativeTime(new Date(warning.since), new Date());
    if (warning.kind === "provider_key") {
      const provider = (["resend", "cloudflare", "ses"] as const).find((name) => name === warning.provider);
      return t("provider_key", { name: warning.name, provider: provider ? t(`provider.${provider}`) : warning.provider, since });
    }
    return t(warning.kind, { domain: warning.domain, since });
  };

  return (
    <section
      aria-label={t("label")}
      role="status"
      className="mx-3 mb-2 flex flex-col gap-1.5 rounded-xl border border-amber-300/70 bg-amber-50 px-3.5 py-2.5 text-sm text-amber-950 dark:border-amber-500/40 dark:bg-amber-950/40 dark:text-amber-100"
      data-testid="health-warnings"
    >
      {warnings.map((warning) => (
        <p
          key={`${warning.kind}:${"connectionId" in warning ? warning.connectionId : warning.domainId}`}
          className="flex flex-wrap items-baseline gap-x-2 gap-y-1"
        >
          <TriangleAlert className="size-4 shrink-0 translate-y-0.5 self-start text-amber-600" aria-hidden="true" />
          <span className="min-w-0 flex-1">{text(warning)}</span>
          <Link href={FIX_AT[warning.kind]} className="font-medium underline underline-offset-2 hover:no-underline">
            {t(`fix.${warning.kind}`)}
          </Link>
        </p>
      ))}
    </section>
  );
}
