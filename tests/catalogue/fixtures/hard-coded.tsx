// Known-bad input for the catalogue scanner test. Not part of the app.
import { toast } from "sonner";

export function HardCoded() {
  toast.success("Saved everything");
  return <button aria-label="Close panel">Close</button>;
}
