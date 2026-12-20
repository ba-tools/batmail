"use client";

// The demo's answers go in before any component asks the API anything.
import "@demo/api/install";
import { AppProviders } from "@/components/providers/app-providers";
import messages from "@/messages/en.json";

export function DemoProviders({ children }: { children: React.ReactNode }) {
  return (
    <AppProviders locale="en" direction="ltr" messages={messages}>
      {children}
    </AppProviders>
  );
}
