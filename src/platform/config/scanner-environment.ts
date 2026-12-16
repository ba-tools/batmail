import { parseScannerEnvironment } from "@/platform/config/environment";

let cached: ReturnType<typeof parseScannerEnvironment> | undefined;

export function getScannerEnvironment() {
  cached ??= parseScannerEnvironment(process.env);
  return cached;
}
