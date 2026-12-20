import type { Metadata, Viewport } from "next";
import { DemoProviders } from "@demo/components/demo-providers";
import "./demo.css";

export const metadata: Metadata = {
  title: { default: "Batmail demo", template: "%s · Batmail demo" },
  description: "Try Batmail in your browser: self-hosted mail for all your domains, with made-up example mail.",
  robots: { index: true, follow: true },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f6f6f3" },
    { media: "(prefers-color-scheme: dark)", color: "#111113" },
  ],
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" dir="ltr" suppressHydrationWarning>
      <body>
        <DemoProviders>{children}</DemoProviders>
      </body>
    </html>
  );
}
