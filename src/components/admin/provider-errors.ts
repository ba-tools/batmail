import { PROVIDER_CONNECTION_ERROR_CODES } from "@/modules/providers/domain/provider-connection-errors";

/**
 * Provider connection failures the server names by category.
 * Each maps to a plain-words message under `admin.providers.errors`;
 * anything else gets the general one, never the provider's own text.
 */
export type ProviderErrorKey =
  | (typeof PROVIDER_CONNECTION_ERROR_CODES)[number]
  | "REFUSED"
  | "GENERIC";

const KNOWN = new Set<string>(PROVIDER_CONNECTION_ERROR_CODES);

export function providerErrorKey(input: { code?: unknown; status?: number }): ProviderErrorKey {
  if (typeof input.code === "string" && KNOWN.has(input.code)) {
    return input.code as ProviderErrorKey;
  }
  if (input.status === 403) return "REFUSED";
  return "GENERIC";
}
