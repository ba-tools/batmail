import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { ArrowLeft } from "lucide-react";
import { BrandMark } from "@/components/brand/logo";
import { SiteFooter } from "@/components/site-footer";
import { Button } from "@/components/ui/button";

export default async function NotFound() {
  const t = await getTranslations("errors");
  return (
    <div className="flex min-h-dvh flex-col bg-canvas">
    <main className="flex flex-1 flex-col items-center justify-center gap-4 p-8 text-center animate-area-in">
      <span className="relative mb-2 flex size-20 items-center justify-center rounded-[1.75rem] bg-card shadow-raised ring-1 ring-border">
        <BrandMark className="size-10 opacity-90" />
        <span className="absolute -end-2 -top-2 flex h-7 items-center rounded-full bg-primary px-2.5 text-xs font-bold text-primary-foreground tabular-nums" aria-hidden="true">
          {t("notFoundCode")}
        </span>
      </span>
      <h1 className="text-title font-semibold">{t("notFoundTitle")}</h1>
      <p className="max-w-sm text-sm text-muted-foreground">{t("notFoundBody")}</p>
      <Button asChild variant="outline" size="lg" className="rounded-full">
        <Link href="/">
          <ArrowLeft className="rtl:rotate-180" />
          {t("backToInbox")}
        </Link>
      </Button>
    </main>
    <SiteFooter />
    </div>
  );
}
