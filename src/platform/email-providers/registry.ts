import type { VaultSecretPurpose } from "@/generated/prisma/enums";
import type {
  ProviderAdapter,
  ProviderName,
  ProviderWebhookCodec,
} from "@/platform/email-providers/capabilities";
import {
  createResendAdapter,
  resendWebhookCodec,
} from "@/platform/email-providers/resend/resend-adapter";
import {
  cloudflareWebhookCodec,
  createCloudflareAdapter,
} from "@/platform/email-providers/cloudflare/cloudflare-adapter";
import { createSesAdapter } from "@/platform/email-providers/ses/ses-adapter";

/**
 * The providers this build can talk to. Each adds its adapter, codec (or
 * notice queue) and key purpose here and nowhere in the mail core.
 */
const adapterFactories: Partial<
  Record<ProviderName, (secret: string) => ProviderAdapter>
> = {
  resend: createResendAdapter,
  cloudflare: createCloudflareAdapter,
  ses: (secret) => createSesAdapter(secret),
};

const webhookCodecs: Partial<Record<ProviderName, ProviderWebhookCodec>> = {
  resend: resendWebhookCodec,
  cloudflare: cloudflareWebhookCodec,
};

// SES has no webhook: its notices wait in a queue (`usesNoticeQueue`).

// The purpose is part of each vault item's encryption binding, so these
// names stay as they were when the items were first written.
const credentialPurposes: Partial<Record<ProviderName, VaultSecretPurpose>> = {
  resend: "DOMAIN_RESEND_API_KEY",
  cloudflare: "PROVIDER_CLOUDFLARE_CREDENTIAL",
  ses: "PROVIDER_SES_CREDENTIAL",
};

const webhookSecretPurposes: Partial<
  Record<ProviderName, VaultSecretPurpose>
> = {
  resend: "DOMAIN_RESEND_WEBHOOK_SECRET",
  cloudflare: "DOMAIN_RELAY_SIGNING_SECRET",
};

export class ProviderUnavailableError extends Error {
  constructor(public readonly provider: string) {
    super("PROVIDER_UNSUPPORTED");
    this.name = "ProviderUnavailableError";
  }
}

/**
 * Providers whose notices wait in a queue the worker reads (SES), instead
 * of a signed webhook the web receives.
 */
const noticeQueueProviders = new Set<ProviderName>(["ses"]);

export function usesNoticeQueue(provider: string) {
  return isSupportedProvider(provider) && noticeQueueProviders.has(provider);
}

/**
 * Providers whose received mail the worker fetches on a timer with the
 * connection's key (Resend). Setting a domain up makes no webhook there, so
 * it needs no public address.
 */
const fetchedProviders = new Set<ProviderName>(["resend"]);

export function fetchesMail(provider: string) {
  return isSupportedProvider(provider) && fetchedProviders.has(provider);
}

export function supportedProviders(): ProviderName[] {
  return Object.keys(adapterFactories) as ProviderName[];
}

export function isSupportedProvider(value: string): value is ProviderName {
  return Object.hasOwn(adapterFactories, value);
}

export function adapterFor(provider: string, secret: string): ProviderAdapter {
  const factory = isSupportedProvider(provider)
    ? adapterFactories[provider]
    : undefined;
  if (!factory) throw new ProviderUnavailableError(provider);
  return factory(secret);
}

export function webhookCodecFor(provider: string): ProviderWebhookCodec {
  const codec = isSupportedProvider(provider)
    ? webhookCodecs[provider]
    : undefined;
  if (!codec) throw new ProviderUnavailableError(provider);
  return codec;
}

export function credentialPurposeFor(provider: string): VaultSecretPurpose {
  const purpose = isSupportedProvider(provider)
    ? credentialPurposes[provider]
    : undefined;
  if (!purpose) throw new ProviderUnavailableError(provider);
  return purpose;
}

export function webhookSecretPurposeFor(provider: string): VaultSecretPurpose {
  const purpose = isSupportedProvider(provider)
    ? webhookSecretPurposes[provider]
    : undefined;
  if (!purpose) throw new ProviderUnavailableError(provider);
  return purpose;
}
