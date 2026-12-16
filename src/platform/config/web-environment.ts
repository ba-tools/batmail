import { parseWebEnvironment } from "@/platform/config/environment";

let cached: ReturnType<typeof parseWebEnvironment> | undefined;

export function getWebEnvironment() {
  cached ??= parseWebEnvironment(process.env);
  return cached;
}
