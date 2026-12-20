"use client";

import { useEffect } from "react";
import { ExternalLink } from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/shell/app-shell";
import { AccountMenu } from "@/components/shell/account-menu";
import { APP_VERSION, SOURCE_URL } from "@/platform/config/version";
import { demoOnboarding } from "@demo/api/settings";

/** Batmail's own shell, set up and signed in, with a label saying it's a demo. */
export function DemoShell({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    const timer = setTimeout(
      () =>
        toast.info("This is a demo with made-up mail. Try anything: it stays in your browser, and a reload starts again.", {
          id: "demo-welcome",
          duration: 8000,
        }),
      800,
    );
    return () => clearTimeout(timer);
  }, []);
  return (
    <AppShell
      version={APP_VERSION}
      sidebarOpen
      onboarding={demoOnboarding()}
      account={
        <div className="flex items-center gap-2">
          <a
            href={SOURCE_URL}
            target="_blank"
            rel="noreferrer"
            title="A demo with made-up mail: nothing you do leaves your browser. Get Batmail on GitHub."
            className="inline-flex h-7 items-center gap-1 rounded-full border border-dashed px-2.5 text-xs font-medium text-muted-foreground hover:text-foreground"
          >
            Demo<span className="hidden sm:inline"> · Get Batmail</span>
            <ExternalLink className="size-3" aria-hidden="true" />
          </a>
          <AccountMenu />
        </div>
      }
    >
      {children}
    </AppShell>
  );
}
