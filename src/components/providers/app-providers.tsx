"use client";

import { useState } from "react";
import { NextIntlClientProvider, type AbstractIntlMessages } from "next-intl";
import { ThemeProvider } from "next-themes";
import { Direction } from "radix-ui";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Toaster } from "@/components/ui/sonner";
import { PreferencesProvider } from "@/components/providers/preferences";
import type { Locale } from "@/i18n/config";

function browserTimeZone(): string {
  if (typeof window === "undefined") return "UTC";
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function AppProviders({
  locale,
  direction,
  messages,
  children,
}: {
  locale: Locale;
  direction: "ltr" | "rtl";
  messages: AbstractIntlMessages;
  children: React.ReactNode;
}) {
  // Mail times use the reader's own time zone. They render only after the
  // mailbox loads in the browser, so the server's UTC pass never shows them.
  const [timeZone] = useState(browserTimeZone);

  return (
    <NextIntlClientProvider
      locale={locale}
      messages={messages}
      timeZone={timeZone}
    >
      <ThemeProvider
        attribute="class"
        defaultTheme="system"
        enableSystem
        disableTransitionOnChange
      >
        <Direction.Provider dir={direction}>
          <PreferencesProvider>
            <TooltipProvider delayDuration={300}>
              {children}
              <Toaster
                position={direction === "rtl" ? "bottom-left" : "bottom-right"}
                dir={direction}
              />
            </TooltipProvider>
          </PreferencesProvider>
        </Direction.Provider>
      </ThemeProvider>
    </NextIntlClientProvider>
  );
}
