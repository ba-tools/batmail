import { Suspense } from "react";
import { OpenComposer } from "@/components/compose/open-composer";

export default function ComposePage() {
  return (
    <Suspense>
      <OpenComposer />
    </Suspense>
  );
}
