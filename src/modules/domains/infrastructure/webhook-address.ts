import { prisma } from "@/platform/db/prisma";
import type { RequestContext } from "@/platform/context";
import { getWebEnvironment } from "@/platform/config/web-environment";
import { fetchesMail, usesNoticeQueue } from "@/platform/email-providers/registry";
import { logPrivateError } from "@/platform/telemetry/safe-logging";
import { CONFIGURABLE } from "@/modules/domains/domain/lifecycle";
import {
  configureNeededNotices,
  DomainControlError,
  webhookEndpointFor,
} from "@/modules/domains/infrastructure/domain-control";

export type WebhookAddressSetup = {
  provider: string;
  /** Registered at the provider against the current webhook address. */
  current: boolean;
};

export type WebhookAddressDomain = {
  id: string;
  name: string;
  setups: WebhookAddressSetup[];
};

export type WebhookAddressStatus = {
  /** Where providers send notices now; null when the install has none. */
  webhookBaseUrl: string | null;
  domains: WebhookAddressDomain[];
  /** Setups that need a webhook but point somewhere else, or nowhere. */
  outdated: number;
};

function currentBaseUrl() {
  const value = getWebEnvironment().webhookBaseUrl;
  if (!value) return null;
  return new URL(value).origin;
}

async function domainsWithWebhooks() {
  return prisma.domain.findMany({
    where: { lifecycle: { in: CONFIGURABLE } },
    orderBy: { name: "asc" },
    select: {
      id: true,
      name: true,
      receivingConnectionId: true,
      sendingConnectionId: true,
      providerSetups: {
        where: { archivedAt: null, providerDomainId: { not: null } },
        select: { provider: true, connectionId: true, webhookEndpoint: true, webhookId: true },
      },
    },
  });
}

/** A setup whose webhook must follow the address: not queues, nor mail that is fetched. */
function followsAddress(setup: { provider: string; webhookId: string | null }) {
  return !usesNoticeQueue(setup.provider) && (setup.webhookId !== null || !fetchesMail(setup.provider));
}

/**
 * Whether each domain's provider webhooks point at the current webhook
 * address. Queue-read providers (SES) and fetched ones (Resend, unless it
 * has a webhook from before) need none and aren't listed.
 */
export async function describeWebhookAddress(ctx: RequestContext): Promise<WebhookAddressStatus> {
  void ctx;
  const baseUrl = currentBaseUrl();
  const domains = (await domainsWithWebhooks()).map((domain) => ({
    id: domain.id,
    name: domain.name,
    setups: domain.providerSetups
      .filter(followsAddress)
      .filter(
        (setup) =>
          setup.connectionId === domain.receivingConnectionId || setup.connectionId === domain.sendingConnectionId,
      )
      .map((setup) => ({
        provider: setup.provider,
        current: Boolean(
          baseUrl && setup.webhookId && setup.webhookEndpoint === webhookEndpointFor(baseUrl, setup.provider, domain.id),
        ),
      })),
  }));
  const listed = domains.filter((domain) => domain.setups.length > 0);
  return {
    webhookBaseUrl: baseUrl,
    domains: listed,
    outdated: listed.reduce((sum, domain) => sum + domain.setups.filter((setup) => !setup.current).length, 0),
  };
}

export type WebhookReregistration = {
  webhookBaseUrl: string;
  domains: Array<{ id: string; name: string; ok: boolean; errorCode: string | null }>;
};

/**
 * Points every domain's provider webhooks at the current webhook address,
 * registering any that are missing. One domain failing doesn't stop the
 * rest; each says how it went, by code.
 */
export async function reregisterWebhooks(ctx: RequestContext): Promise<WebhookReregistration> {
  const baseUrl = currentBaseUrl();
  if (!baseUrl) throw new DomainControlError("WEBHOOK_BASE_URL_MISSING", 409);
  const results: WebhookReregistration["domains"] = [];
  for (const domain of await domainsWithWebhooks()) {
    const needsWebhook = domain.providerSetups.some(followsAddress);
    if (!needsWebhook) continue;
    try {
      await configureNeededNotices(ctx, domain.id, baseUrl);
      results.push({ id: domain.id, name: domain.name, ok: true, errorCode: null });
    } catch (error) {
      results.push({
        id: domain.id,
        name: domain.name,
        ok: false,
        errorCode: error instanceof DomainControlError ? error.code : "DOMAIN_CONTROL_FAILED",
      });
      if (!(error instanceof DomainControlError)) {
        logPrivateError("domain_webhook_reregister_failed", { domainId: domain.id, correlationId: ctx.correlationId });
      }
    }
  }
  return { webhookBaseUrl: baseUrl, domains: results };
}
