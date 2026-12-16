import { parsePushEnvironment } from "@/platform/config/environment";

let cached: ReturnType<typeof parsePushEnvironment> | undefined;

/** VAPID settings, or null when push isn't set up on this server. */
export function getPushEnvironment() {
  if (cached === undefined) cached = parsePushEnvironment(process.env);
  return cached;
}
