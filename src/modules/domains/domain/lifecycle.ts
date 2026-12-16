import type { Prisma } from "@/generated/prisma/client";
import type { DomainLifecycle } from "@/generated/prisma/enums";

/**
 * A domain's life:
 *
 *   ACTIVE ──archive──▶ ARCHIVING ──drained──▶ ARCHIVED ──restore──▶ RESTORING ──verified──▶ ACTIVE
 *     │                     │                    │  ▲                     │
 *     └──────delete─────────┴──────delete────────┤  └──────cancel─────────┘
 *                                                ▼
 *                                             DELETED (final)
 *
 * Only an ACTIVE domain takes mail in or sends. ARCHIVING still finishes
 * mail accepted before the archive. ACTIVE, ARCHIVING and RESTORING hold the
 * name and the addresses' names; ARCHIVED and DELETED leave them free.
 */

/** Hold the domain's name and its addresses' names. */
export const NAME_HOLDING: DomainLifecycle[] = ["ACTIVE", "ARCHIVING", "RESTORING"];

/** May still finish mail accepted while the domain was active. */
export const DELIVERING: DomainLifecycle[] = ["ACTIVE", "ARCHIVING"];

/** Domain setup (DNS, webhooks, providers) works on these. */
export const CONFIGURABLE: DomainLifecycle[] = ["ACTIVE", "RESTORING"];

/** Kept history the owner can browse (read-only unless ACTIVE). */
export const BROWSABLE: DomainLifecycle[] = ["ACTIVE", "ARCHIVING", "ARCHIVED", "RESTORING"];

/** A restore not finished within this stops holding the name. */
export const RESTORE_RESERVATION_MS = 24 * 60 * 60 * 1000;

export function isMailActive(lifecycle: DomainLifecycle) {
  return lifecycle === "ACTIVE";
}

/**
 * Mail the provider received before the domain's boundary is never
 * collected: mail sent while the domain was archived, or to an
 * earlier domain of the same name. Judged on the provider's own receive
 * time; an unknown time is left to the next check (the raw email's).
 */
export function receivedBeforeBoundary(receivedAt: Date | null | undefined, since: Date | null | undefined) {
  if (!since || !receivedAt || Number.isNaN(receivedAt.getTime())) return false;
  return receivedAt.getTime() < since.getTime();
}

/**
 * An address whose mailbox is in use: on an active domain. Archived (and
 * archiving, restoring) mailboxes are history: left out of the combined
 * Inbox, unread counts, notifications, the composer's From list and address
 * management, and read-only everywhere.
 */
export const ACTIVE_MAILBOX_ACCOUNT = {
  archivedAt: null,
  domain: { lifecycle: "ACTIVE" },
} satisfies Prisma.AccountWhereInput;

/** A mailbox kept as history the owner can still browse. */
export const ARCHIVED_MAILBOX_ACCOUNT = {
  deletedAt: null,
  domain: { lifecycle: { in: ["ARCHIVING", "ARCHIVED", "RESTORING"] } },
} satisfies Prisma.AccountWhereInput;
