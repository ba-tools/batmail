// The domains module's public surface: other modules import only from here.
export { ACTIVE_MAILBOX_ACCOUNT, ARCHIVED_MAILBOX_ACCOUNT, DELIVERING, receivedBeforeBoundary } from "./domain/lifecycle";
export { recordValidDomainWebhook } from "./infrastructure/domain-control";
export { lockDomainShared } from "./infrastructure/domain-lock";
export { dueForDnsCheck } from "./infrastructure/verification-check";
export { FIRST_HOUR_CHECK_MS } from "./domain/dns-check";
export { configureDomainWebhookControl, DomainControlError } from "./infrastructure/domain-control";
export { describeWebhookAddress, reregisterWebhooks, type WebhookAddressStatus, type WebhookReregistration } from "./infrastructure/webhook-address";
export { checkLiveDns, LIVE_DNS_CHECK_JOB, scheduleLiveDnsChecks } from "./infrastructure/live-dns-check";
