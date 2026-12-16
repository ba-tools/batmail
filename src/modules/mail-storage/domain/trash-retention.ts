/** How long Trash may keep mail, in days, when the owner sets a policy. */
export const TRASH_RETENTION_DAYS = [30, 60, 90, 180, 365] as const;

export type TrashRetentionDays = (typeof TRASH_RETENTION_DAYS)[number];

const DAY_MS = 24 * 60 * 60 * 1000;

export function isTrashRetentionDays(value: unknown): value is TrashRetentionDays {
  return TRASH_RETENTION_DAYS.includes(value as TrashRetentionDays);
}

/** Mail moved to Trash at or before this moment has outlived the policy. */
export function trashPurgeCutoff(now: Date, days: TrashRetentionDays): Date {
  return new Date(now.getTime() - days * DAY_MS);
}
