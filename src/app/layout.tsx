import type { Metadata, Viewport } from "next";
import { connection } from "next/server";
import { getLocale, getMessages, getTranslations } from "next-intl/server";
import { AppProviders } from "@/components/providers/app-providers";
import { PwaRuntime } from "@/components/pwa-runtime";
import { serviceWorkerVersion } from "@/lib/pwa-version";
import { localeDirection, type Locale } from "@/i18n/config";
import { getPublicEnvironment } from "@/platform/config/public-environment";
import { PUBLIC_CONFIG_META } from "@/platform/config/public-config";
import "./globals.css";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("app");
  return {
    title: { default: t("name"), template: `%s · ${t("name")}` },
    description: t("description"),
    applicationName: t("name"),
    formatDetection: { telephone: false },
    robots: { index: false, follow: false },
    appleWebApp: {
      capable: true,
      statusBarStyle: "default",
      title: t("name"),
    },
  };
}

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f6f6f3" },
    { media: "(prefers-color-scheme: dark)", color: "#111113" },
  ],
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // Rendered per request: the page carries this install's public values
  // (never inlined at build time, so one image serves any install).
  await connection();
  const publicEnvironment = getPublicEnvironment();
  const locale = (await getLocale()) as Locale;
  const messages = await getMessages();
  const direction = localeDirection(locale);

  return (
    <html lang={locale} dir={direction} suppressHydrationWarning>
      <head>
        <link
          rel="manifest"
          href="/manifest.webmanifest"
          crossOrigin="use-credentials"
        />
        <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />
        <meta name="mobile-web-app-capable" content="yes" />
        {publicEnvironment.sentryDsn ? (
          <meta
            name={PUBLIC_CONFIG_META.sentryDsn}
            content={publicEnvironment.sentryDsn}
          />
        ) : null}
      </head>
      <body>
        <AppProviders
          locale={locale}
          direction={direction}
          messages={messages}
        >
          {children}
          <PwaRuntime version={serviceWorkerVersion()} />
        </AppProviders>
      </body>
    </html>
  );
}
