"use client";

import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { Direction } from "radix-ui";
import { SidebarProvider } from "@/components/ui/sidebar";
import { MailboxDataProvider } from "@/components/mail/mailbox-data";
import { ComposeProvider } from "@/components/compose/compose-context";
import { ComposeDock } from "@/components/compose/compose-window";
import { CloudDialogProvider } from "@/components/cloud/cloud-dialog";
import { DeviceSync } from "@/components/pwa-runtime";
import { CommandMenu } from "@/components/shell/command-menu";
import { useKeyboardShortcuts } from "@/components/shell/keyboard-shortcuts";
import { MailSidebar } from "@/components/shell/mail-sidebar";
import { ShellStateProvider } from "@/components/shell/shell-state";
import { ShortcutsDialog } from "@/components/shell/shortcuts-dialog";
import { TopBar } from "@/components/shell/top-bar";
import { HealthWarnings } from "@/components/shell/health-warnings";
import { OnboardingProvider, useOnboarding } from "@/components/onboarding/onboarding-context";
import { OnboardingStepper } from "@/components/onboarding/onboarding-stepper";
import { showsStepper, type OnboardingView } from "@/modules/onboarding/domain/onboarding";

/**
 * The signed-in app: the sidebar on the canvas, and beside it the content
 * panel with the top bar. Below 768 px the sidebar is a sheet; from 768 px
 * it collapses to a rail of icons. The guided setup has a layout of its own,
 * without the sidebar.
 */
export function AppShell({
  version,
  sidebarOpen,
  onboarding = null,
  account,
  children,
}: {
  version: string;
  sidebarOpen: boolean;
  /** The guided setup as the server saw it at page load. */
  onboarding?: OnboardingView | null;
  /** What sits in the top bar's account slot; the account menu by default. */
  account?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <ShellStateProvider>
      <MailboxDataProvider>
        <OnboardingProvider initial={onboarding}>
          <ComposeProvider>
            <CloudDialogProvider>
              <SidebarProvider
                defaultOpen={sidebarOpen}
                className="h-dvh min-h-0 overflow-hidden bg-canvas"
                style={{ "--sidebar-width": "17rem" } as React.CSSProperties}
              >
                <ShellBody version={version} account={account}>
                  {children}
                </ShellBody>
              </SidebarProvider>
            </CloudDialogProvider>
          </ComposeProvider>
        </OnboardingProvider>
      </MailboxDataProvider>
    </ShellStateProvider>
  );
}

/** Mail or admin: moving between them fades the content in. */
function area(pathname: string) {
  if (pathname.startsWith("/admin")) return "admin";
  return "mail";
}

function ShellBody({
  version,
  account,
  children,
}: {
  version: string;
  account?: React.ReactNode;
  children: React.ReactNode;
}) {
  const t = useTranslations("shell");
  const direction = Direction.useDirection();
  const pathname = usePathname();
  const { view } = useOnboarding();
  // While setup is open, the mailbox page shows it instead.
  const setup = pathname === "/setup" || (pathname === "/" && view !== null && showsStepper(view));
  // Folder tabs, search and Compose only where mail is shown.
  const mailbox = !setup && (pathname === "/" || pathname.startsWith("/emails/"));
  useKeyboardShortcuts({ mailbox });

  return (
    <>
      <a
        href="#main-content"
        className="sr-only z-50 rounded-lg bg-primary px-3 py-2 text-primary-foreground focus:not-sr-only focus:fixed focus:start-3 focus:top-3"
      >
        {t("skipToContent")}
      </a>
      {setup ? (
        <OnboardingStepper version={version} account={account} />
      ) : (
        <>
          <MailSidebar version={version} side={direction === "rtl" ? "right" : "left"} />
          <div
            data-slot="content-panel"
            className="relative flex h-dvh min-w-0 flex-1 flex-col overflow-hidden bg-background"
          >
            <TopBar account={account} mailbox={mailbox} />
            <HealthWarnings />
            <main id="main-content" tabIndex={-1} className="relative min-h-0 flex-1 overflow-hidden outline-none">
              <div key={area(pathname)} className="h-full animate-area-in">
                {children}
              </div>
            </main>
          </div>
        </>
      )}
      <CommandMenu />
      <ShortcutsDialog />
      <ComposeDock />
      <DeviceSync />
    </>
  );
}
