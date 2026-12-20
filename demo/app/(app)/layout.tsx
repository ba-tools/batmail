import { Suspense } from "react";
import { DemoShell } from "@demo/components/demo-shell";

// The shell reads the address's query (the open folder and message), which a
// static page only knows in the browser.
export default function DemoAppLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <Suspense>
      <DemoShell>{children}</DemoShell>
    </Suspense>
  );
}
