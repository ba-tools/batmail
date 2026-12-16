import { parseWorkerEnvironment } from "@/platform/config/environment";

let cached: ReturnType<typeof parseWorkerEnvironment> | undefined;

export function getWorkerEnvironment() {
  cached ??= parseWorkerEnvironment(process.env);
  return cached;
}
