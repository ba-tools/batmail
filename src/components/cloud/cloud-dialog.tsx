"use client";

import { createContext, useCallback, useContext, useMemo, useState } from "react";
import { MoveToCloudDialog, type CloudFeature } from "@/components/cloud/move-to-cloud-dialog";

const CloudDialogContext = createContext<((feature: CloudFeature) => void) | null>(null);

/**
 * One "Move to Cloud" dialog for the whole shell, so an entry in a menu that
 * closes as it is chosen can still open it.
 */
export function CloudDialogProvider({ children }: { children: React.ReactNode }) {
  const [feature, setFeature] = useState<CloudFeature | null>(null);
  const [lastFeature, setLastFeature] = useState<CloudFeature>("people");
  const open = useCallback((next: CloudFeature) => {
    setLastFeature(next);
    setFeature(next);
  }, []);
  const value = useMemo(() => open, [open]);
  return (
    <CloudDialogContext.Provider value={value}>
      {children}
      <MoveToCloudDialog
        feature={feature ?? lastFeature}
        open={feature !== null}
        onOpenChange={(next) => !next && setFeature(null)}
      />
    </CloudDialogContext.Provider>
  );
}

/** Opens "Move to Cloud" for a feature. */
export function useMoveToCloud() {
  const open = useContext(CloudDialogContext);
  if (!open) throw new Error("useMoveToCloud needs a CloudDialogProvider");
  return open;
}
