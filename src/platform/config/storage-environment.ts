import { parseStorageEnvironment } from "@/platform/config/environment";

let cached: ReturnType<typeof parseStorageEnvironment> | undefined;

export function getStorageEnvironment() {
  cached ??= parseStorageEnvironment(process.env);
  return cached;
}
