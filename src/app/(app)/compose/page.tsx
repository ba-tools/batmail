import { Suspense } from "react";
import { OpenComposer } from "@/components/compose/open-composer";

// Old and bookmarked /compose links open the pop-out composer over the mailbox.
export default function ComposePage() {
  return (
    <Suspense>
      <OpenComposer />
    </Suspense>
  );
}
