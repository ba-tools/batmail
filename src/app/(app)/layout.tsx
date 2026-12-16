import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { AppShell } from "@/components/shell/app-shell";
import { loadOnboarding } from "@/modules/onboarding";
import { APP_VERSION } from "@/platform/config/version";
import { ownerContext } from "@/platform/context";
import { getPageSession } from "@/platform/session";

export default async function AppLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  if (!(await getPageSession())) {
    redirect("/sign-in");
  }

  // The sidebar remembers whether it was collapsed (shadcn's cookie).
  const sidebarCookie = (await cookies()).get("sidebar_state")?.value;
  // The guided setup opens on the mailbox page while the install has no
  // domain. If it can't be read, nothing is shown (the browser asks again).
  const onboarding = await loadOnboarding(ownerContext(crypto.randomUUID())).catch(() => null);

  return (
    <AppShell version={APP_VERSION} sidebarOpen={sidebarCookie !== "false"} onboarding={onboarding}>
      {children}
    </AppShell>
  );
}
