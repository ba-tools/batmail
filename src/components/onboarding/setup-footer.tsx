"use client";

import { useTranslations } from "next-intl";
import { ShieldCheck } from "lucide-react";
import { SOURCE_URL } from "@/platform/config/version";

const LINK = "inline-flex py-1 underline-offset-4 hover:text-foreground hover:underline";

/** The setup's footer, always in view: the copyright, the privacy line and the links. */
export function SetupFooter({ version }: { version: string }) {
  const t = useTranslations("onboarding.footer");
  const tFooter = useTranslations("footer");
  return (
    <footer className="shrink-0 border-t bg-background px-4 pt-2.5 pb-[calc(0.625rem+env(safe-area-inset-bottom))] text-xs text-muted-foreground md:px-6">
      <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-0.5 lg:grid lg:grid-cols-[1fr_auto_1fr]">
        <p className="order-first flex w-full items-center justify-center gap-1.5 text-center font-medium text-foreground lg:order-2 lg:w-auto">
          <ShieldCheck className="size-icon-xs shrink-0 text-success" aria-hidden="true" />
          {t("privacy")}
        </p>
        <p className="lg:order-1" suppressHydrationWarning>
          {t("copyright", { year: String(new Date().getFullYear()) })}
        </p>
        <ul aria-label={t("label")} className="flex items-center gap-4 lg:order-3 lg:justify-self-end">
          <li>
            <a href={`${SOURCE_URL}/tree/main/docs`} target="_blank" rel="noopener noreferrer" className={LINK}>
              {t("docs")}
            </a>
          </li>
          <li>
            <a href={SOURCE_URL} target="_blank" rel="noopener noreferrer" className={LINK}>
              {t("source")}
            </a>
          </li>
          <li className="hidden sm:block">{tFooter("version", { version })}</li>
        </ul>
      </div>
    </footer>
  );
}
