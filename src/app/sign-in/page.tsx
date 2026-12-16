import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { getPageSession } from "@/platform/session";
import { safeNextPath } from "@/platform/session/domain/next-path";
import { SignInForm } from "@/components/sign-in-form";
import { SiteFooter } from "@/components/site-footer";
import { BrandLogo } from "@/components/brand/logo";

type SignInPageProps = {
  searchParams: Promise<{ next?: string }>;
};

export async function generateMetadata() {
  const t = await getTranslations("login");
  return { title: t("pageTitle") };
}

export default async function SignInPage({ searchParams }: SignInPageProps) {
  const { next } = await searchParams;
  if (await getPageSession()) {
    redirect(safeNextPath(next));
  }
  const t = await getTranslations("login");

  return (
    <div className="flex min-h-dvh flex-col bg-canvas">
      <main className="flex flex-1 items-center justify-center px-4 py-10">
        <div className="w-full max-w-[25rem] animate-area-in rounded-[calc(var(--radius)*2.8)] bg-card p-7 shadow-floating ring-1 ring-foreground/6 sm:p-9">
          <div className="mb-7 flex flex-col items-start gap-4">
            <h1>
              <BrandLogo name={t("title")} size="lg" />
            </h1>
            <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
          </div>
          <SignInForm next={safeNextPath(next)} />
        </div>
      </main>
      <SiteFooter />
    </div>
  );
}
