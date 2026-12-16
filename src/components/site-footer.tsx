import { getTranslations } from "next-intl/server";
import { APP_VERSION, SOURCE_URL } from "@/platform/config/version";

/** "Batmail by BA Tools" and the version, on every signed-out page. */
export async function SiteFooter() {
  const t = await getTranslations("footer");
  return (
    <footer className="px-4 py-6 text-center text-xs text-muted-foreground">
      <a href={SOURCE_URL} className="underline-offset-4 hover:underline" rel="noopener noreferrer">
        {t("credit")}
      </a>
      <span aria-hidden="true"> · </span>
      <span>{t("version", { version: APP_VERSION })}</span>
    </footer>
  );
}
