"use client";

import { useEffect, useRef } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useCompose } from "@/components/compose/compose-context";
import type { ComposeMode } from "@/components/compose/compose-api";

const MODES = new Set<ComposeMode>(["new", "reply", "replyAll", "forward"]);

/** `/compose?draft=…` or `?mode=…&messageId=…&accountId=…`: open it, then show the mailbox. */
export function OpenComposer() {
  const params = useSearchParams();
  const router = useRouter();
  const { openCompose } = useCompose();
  const done = useRef(false);
  useEffect(() => {
    if (done.current) return;
    done.current = true;
    const mode = params.get("mode") as ComposeMode | null;
    openCompose({
      draftId: params.get("draft"),
      mode: mode && MODES.has(mode) ? mode : "new",
      parentMessageId: params.get("messageId"),
      accountId: params.get("accountId"),
    });
    router.replace("/");
  }, [openCompose, params, router]);
  return null;
}
