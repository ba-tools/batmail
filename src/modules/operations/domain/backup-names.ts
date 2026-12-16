// Names of the backups Batmail writes by itself, and which of them to keep.
//
//   batmail-scheduled-20261210T030000Z.backup           the daily full backup
//   batmail-before-migrations-1.4.2-20261210T030000Z.backup
//                                                       the database alone,
//                                                       before migrations, made
//                                                       while 1.4.2 was installed
//
// A name ends with its UTC time, so sorting by that time puts the newest
// last. Only names of one kind are ever counted or removed: a folder or
// bucket may hold other files, which are left alone.

export type BackupKind = "scheduled" | "before-migrations";

const STAMP = /(\d{8}T\d{6}Z)\.backup$/;
const PATTERNS: Record<BackupKind, RegExp> = {
  scheduled: /^batmail-scheduled-\d{8}T\d{6}Z\.backup$/,
  "before-migrations": /^batmail-before-migrations-[A-Za-z0-9._-]+-\d{8}T\d{6}Z\.backup$/,
};

/** How many backups made before migrations are kept. */
export const BEFORE_MIGRATIONS_KEEP = 3;

export function backupStamp(at: Date) {
  return at.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

/** A version or migration name made safe for a file name. */
export function safeVersion(value: string) {
  const safe = value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
  return safe || "unknown";
}

export function backupFileName(kind: BackupKind, at: Date, version?: string) {
  const stamp = backupStamp(at);
  return kind === "scheduled"
    ? `batmail-scheduled-${stamp}.backup`
    : `batmail-before-migrations-${safeVersion(version ?? "unknown")}-${stamp}.backup`;
}

export function isBackupName(kind: BackupKind, name: string) {
  return PATTERNS[kind].test(name);
}

/** Of `names`, the backups of `kind` beyond the newest `keep`: the ones to remove. */
export function backupsToRemove(kind: BackupKind, names: string[], keep: number) {
  const ours = names
    .filter((name) => isBackupName(kind, name))
    .sort((a, b) => {
      const left = a.match(STAMP)![1];
      const right = b.match(STAMP)![1];
      return left === right ? (a < b ? -1 : a > b ? 1 : 0) : left < right ? -1 : 1;
    });
  return ours.slice(0, Math.max(0, ours.length - Math.max(1, keep)));
}
