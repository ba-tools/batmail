/**
 * The Activity screen's reading of the audit log: which events it groups
 * together, and the catalogue key that says each one in plain words. Pure;
 * safe in the browser.
 */
export const ACTIVITY_CATEGORIES = [
  "mail",
  "sending",
  "domains",
  "providers",
  "routing",
  "privacy",
  "sessions",
  "setup",
  "backups",
] as const;
export type ActivityCategory = (typeof ACTIVITY_CATEGORIES)[number];

export const ACTIVITY_ACTORS = ["you", "batmail"] as const;
export type ActivityActorFilter = (typeof ACTIVITY_ACTORS)[number];

/** Action name prefixes per category; a prefix ending in "." covers a family. */
export const CATEGORY_PREFIXES: Record<ActivityCategory, readonly string[]> = {
  mail: [
    "mail.receive",
    "mail.reject",
    "mail.forward.",
    "mail.mark_read",
    "mail.trash",
    "mail.restore",
    "mail.bulk.",
    "mail.purge.",
    "mail.thread.",
    "mail.attachment.",
    "mail.reconciliation.",
    "mail.storage.",
    "inbound_receipt.",
    "settings.trash_retention.",
  ],
  sending: ["mail.draft.", "mail.send.", "mail.delivery.", "mail.suppression."],
  domains: ["domain.", "managed_address."],
  providers: ["provider_connection.", "dns_token."],
  routing: ["routing."],
  privacy: ["privacy.", "notifications."],
  sessions: ["session.", "security."],
  setup: ["onboarding."],
  backups: ["operations.backup."],
};

export function categoryOf(action: string): ActivityCategory | null {
  for (const category of ACTIVITY_CATEGORIES) {
    if (CATEGORY_PREFIXES[category].some((prefix) => action.startsWith(prefix))) return category;
  }
  return null;
}

/** Every action the screen can say in plain words, by catalogue key. */
export const KNOWN_ACTIONS = new Set([
  "domain.create",
  "domain.refresh",
  "domain.verify",
  "domain.webhook.configure",
  "domain.dns.cloudflare.configure_requested",
  "domain.dns.cloudflare.configure",
  "domain.dns.cloudflare.undo",
  "domain.dns.retired_records.clear",
  "domain.providers.change",
  "domain.providers.finish_switch",
  "domain.archive",
  "domain.archive.settle",
  "domain.archive.discard_receipts",
  "domain.delete",
  "domain.provider_setup.cleanup",
  "domain.restore",
  "domain.restore.providers",
  "domain.restore.start",
  "domain.restore.cancel",
  "domain.restore.expire",
  "managed_address.create",
  "managed_address.update",
  "managed_address.retire",
  "managed_address.delete",
  "provider_connection.create",
  "provider_connection.remove",
  "provider_connection.key.rotate",
  "provider_connection.key.retire",
  "dns_token.create",
  "dns_token.rename",
  "dns_token.replace",
  "dns_token.remove",
  "routing.catch_all.set",
  "routing.catch_all.clear",
  "routing.alias.create",
  "routing.alias.delete",
  "routing.rule.create",
  "routing.rule.update",
  "routing.rule.delete",
  "routing.rule.reorder",
  "inbound_receipt.queue",
  "mail.receive",
  "mail.reject",
  "mail.forward.skip",
  "mail.mark_read",
  "mail.trash",
  "mail.restore",
  "mail.bulk.trash",
  "mail.bulk.restore",
  "mail.bulk.markRead",
  "mail.bulk.markUnread",
  "mail.bulk.addLabel",
  "mail.bulk.removeLabel",
  "mail.bulk.archive",
  "mail.bulk.moveToInbox",
  "mail.bulk.star",
  "mail.bulk.unstar",
  "mail.bulk.spam",
  "mail.bulk.notSpam",
  "mail.bulk.undoSpam",
  "mail.trash.empty",
  "mail.purge.request",
  "mail.purge.complete",
  "mail.draft.create",
  "mail.draft.discard",
  "mail.draft.queue",
  "mail.draft.attachment.add",
  "mail.draft.attachment.remove",
  "mail.send.queue",
  "mail.send.accepted",
  "mail.send.delivered_id_recorded",
  "mail.delivery.update",
  "mail.delivery.recovered",
  "mail.reconciliation.request",
  "mail.storage.reconcile",
  "mail.suppression.add",
  "mail.suppression.remove",
  "mail.attachment.download_risky",
  "mail.thread.merge_sent_copy",
  "notifications.device.add",
  "notifications.device.update",
  "notifications.device.remove",
  "privacy.trusted_sender.add",
  "privacy.trusted_sender.remove",
  "privacy.remote_content_default.update",
  "session.sign_in",
  "session.sign_out",
  "session.sign_out_others",
  "session.revoke",
  "session.sign_in.wrong_key",
  "session.sign_in.rate_limited",
  "security.request_refused",
  "onboarding.update",
  "operations.backup.settings.update",
  "operations.backup.request",
  "operations.backup.complete",
  "mail.trash.retention_purge",
  "settings.trash_retention.set",
  "settings.trash_retention.off",
]);

/**
 * The catalogue key (under `admin.activity.event`) for an action: its name
 * with dots as underscores, or `other` for one this screen doesn't know.
 */
export function activityMessageKey(action: string): string {
  return KNOWN_ACTIONS.has(action) ? action.replace(/\./g, "_") : "other";
}
