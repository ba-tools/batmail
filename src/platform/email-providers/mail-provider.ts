import type { ProviderName } from "@/platform/email-providers/capabilities";

export type MailProviderName = ProviderName;

export type ProviderDomainVerificationStatus =
  | "UNKNOWN"
  | "NOT_STARTED"
  | "PENDING"
  | "VERIFIED"
  | "PARTIALLY_VERIFIED"
  | "FAILED"
  | "PARTIALLY_FAILED";

export type ProviderDnsRecordStatus =
  | "UNKNOWN"
  | "NOT_STARTED"
  | "PENDING"
  | "VERIFIED"
  | "FAILED"
  | "TEMPORARY_FAILURE";

export type ProviderWebhookStatus =
  "UNKNOWN" | "ENABLED" | "DISABLED" | "MISSING" | "ERROR";

export interface ProviderDnsRecord {
  record: string;
  name: string;
  type: string;
  value: string;
  ttl: string | null;
  priority: number | null;
  status: ProviderDnsRecordStatus;
}

export interface ProviderDomainSnapshot {
  provider: MailProviderName;
  id: string;
  name: string;
  region: string | null;
  verificationStatus: ProviderDomainVerificationStatus;
  sendingEnabled: boolean;
  receivingEnabled: boolean;
  records: ProviderDnsRecord[];
  /** Ids of what the provider set up and what it can serve; no secrets. */
  state?: Record<string, unknown>;
}

export interface ProviderWebhookSnapshot {
  provider: MailProviderName;
  id: string;
  endpoint: string;
  status: ProviderWebhookStatus;
  events: string[];
  signingSecret?: string;
}

export interface MailDomainProvider {
  readonly name: MailProviderName;
  /**
   * removeDomain deletes the provider's domain itself (Resend), rather than
   * only switching off what batmail set up (SES, Cloudflare). Removing a
   * domain batmail adopted then puts back what it had (releaseDomain), and
   * one whose history is unknown is left as it is.
   */
  readonly removeDeletesDomain?: boolean;
  /** The provider's domain id is the domain name itself (SES). */
  readonly domainIdIsName?: boolean;
  validateCredential(): Promise<void>;
  createDomain(
    name: string,
    input: {
      idempotencyKey?: string;
      sendingEnabled: boolean;
      receivingEnabled: boolean;
    },
  ): Promise<ProviderDomainSnapshot>;
  findDomainByName(name: string): Promise<ProviderDomainSnapshot | null>;
  getDomain(providerDomainId: string): Promise<ProviderDomainSnapshot>;
  configureDomainCapabilities(
    providerDomainId: string,
    input: { sendingEnabled: boolean; receivingEnabled: boolean },
  ): Promise<ProviderDomainSnapshot>;
  verifyDomain(providerDomainId: string): Promise<ProviderDomainSnapshot>;
  removeDomain(providerDomainId: string): Promise<void>;
  /**
   * Removing a domain: deletes what batmail made at
   * the provider only for this domain, and the domain's mail still waiting
   * there (SES: receipt rule, configuration set, topic, queue and drop-box
   * files; Cloudflare: its catch-all route, relay Worker and drop-box
   * files). Shared things (a drop-box bucket) stay. Already gone counts as
   * done.
   */
  removeOwnResources?(providerDomainId: string): Promise<void>;
  /**
   * Deletes the provider's own domain (Resend's domain, the SES identity),
   * only when the owner ticked it when archiving or deleting the domain.
   * Already gone counts as done.
   */
  deleteProviderDomain?(providerDomainId: string): Promise<void>;
  /**
   * Gives an adopted domain back with the directions it had before
   * batmail took it; already gone counts as done.
   */
  releaseDomain?(
    providerDomainId: string,
    capabilities: { sendingEnabled: boolean; receivingEnabled: boolean },
  ): Promise<void>;
  getWebhook(providerWebhookId: string): Promise<ProviderWebhookSnapshot>;
  findWebhookByEndpoint(
    endpoint: string,
  ): Promise<ProviderWebhookSnapshot | null>;
  /**
   * Registers or repairs the domain's signed notifications. The adapter
   * chooses which events it needs; a returned signing secret replaces the
   * stored one.
   */
  configureWebhook(input: {
    providerWebhookId?: string | null;
    providerDomainId: string;
    endpoint: string;
    idempotencyKey?: string;
  }): Promise<ProviderWebhookSnapshot>;
  removeWebhook(providerWebhookId: string): Promise<void>;
}

export type MailProviderFailureReason =
  | "INVALID_CREDENTIAL"
  | "INSUFFICIENT_PERMISSION"
  | "INVALID_INPUT"
  | "TEMPORARY"
  | "UNKNOWN";

export class MailProviderError extends Error {
  constructor(
    public readonly code: string,
    public readonly retryable: boolean,
    public readonly reason: MailProviderFailureReason = retryable
      ? "TEMPORARY"
      : "UNKNOWN",
  ) {
    super(code);
    this.name = "MailProviderError";
  }
}
