import { cn } from "@/lib/utils";

/** Enough of a saved key to recognise it by: its first and last characters. */
export function KeyHint({ hint, className }: { hint?: string | null; className?: string }) {
  if (!hint) return null;
  return (
    <span dir="ltr" className={cn("font-mono text-xs font-normal text-muted-foreground", className)}>
      {hint}
    </span>
  );
}
