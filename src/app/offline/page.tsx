import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { OfflineComposer } from "@/components/offline-composer";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("offline");
  return { title: t("pageTitle"), robots: { index: false, follow: false } };
}

export default function OfflinePage() {
  return <OfflineComposer />;
}
