import type { ProviderName } from "@/platform/email-providers/capabilities";
import { parseCloudflareCredential } from "@/platform/email-providers/cloudflare/cloudflare-api";
import { parseSesCredential } from "@/platform/email-providers/ses/ses-credential";

/** Shorter secrets would give too much of themselves away. */
const SHORTEST_SHOWN = 20;

function ends(secret: string, start: number) {
  if (secret.length < SHORTEST_SHOWN) return "…";
  return `${secret.slice(0, start)}…${secret.slice(-4)}`;
}

const hints: Record<ProviderName, (secret: string) => string> = {
  // "re_" and four more.
  resend: (secret) => ends(secret, 7),
  // A token has no fixed start to know it by.
  cloudflare: (secret) => ends(parseCloudflareCredential(secret).apiToken, 0),
  // The access key ID is what AWS lists keys by; its secret is never used here.
  ses: (secret) => ends(parseSesCredential(secret).accessKeyId, 4),
};

/** The same for a token kept on its own. */
export function tokenHint(token: string) {
  return ends(token.trim(), 0);
}

/** Enough of a key to match it with the provider's own list, never all of a secret. */
export function keyHint(provider: ProviderName, secret: string) {
  return hints[provider](secret.trim()).slice(0, 64);
}
