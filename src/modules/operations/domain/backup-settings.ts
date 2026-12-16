// What the owner chooses for scheduled backups, as the browser sends it.
// Shared by the route and the Settings section (no server imports here).
import { z } from "zod";

export const KEEP_COUNT_MIN = 1;
export const KEEP_COUNT_MAX = 365;
export const DEFAULT_KEEP_COUNT = 7;

const trimmed = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => (value === "" ? null : value))
    .nullable();

/** S3 bucket names: 3 to 63 lower-case letters, digits, dots and dashes. */
const BUCKET_NAME = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

export const backupSettingsInput = z
  .object({
    enabled: z.boolean(),
    destination: z.enum(["FOLDER", "BUCKET"]),
    folderPath: trimmed(1024).refine((value) => value === null || value.startsWith("/"), "FOLDER_NOT_ABSOLUTE"),
    bucketName: trimmed(63).refine((value) => value === null || BUCKET_NAME.test(value), "BUCKET_NAME_INVALID"),
    bucketPrefix: trimmed(256).refine((value) => value === null || !value.startsWith("/"), "BUCKET_PREFIX_INVALID"),
    bucketEndpoint: trimmed(2048).refine(
      (value) => value === null || /^https?:\/\/[^\s/]+(\/.*)?$/.test(value),
      "BUCKET_ENDPOINT_INVALID",
    ),
    bucketRegion: trimmed(64),
    bucketAccessKeyId: trimmed(256),
    /** Empty keeps the stored secret; a value replaces it. */
    bucketSecretAccessKey: trimmed(512).optional(),
    keepCount: z.number().int().min(KEEP_COUNT_MIN).max(KEEP_COUNT_MAX),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.destination === "BUCKET" && !value.bucketName) {
      context.addIssue({ code: "custom", path: ["bucketName"], message: "BUCKET_NAME_REQUIRED" });
    }
  });

export type BackupSettingsInput = z.input<typeof backupSettingsInput>;

export type BackupRunView = {
  startedAt: string | null;
  finishedAt: string | null;
  result: "SUCCEEDED" | "FAILED" | null;
  fileName: string | null;
  bytes: number | null;
  errorCode: string | null;
};

export type BackupSettingsView = {
  enabled: boolean;
  destination: "FOLDER" | "BUCKET";
  folderPath: string | null;
  /** Where backups go when no folder is chosen (BACKUP_DIR). */
  defaultFolder: string;
  bucketName: string | null;
  bucketPrefix: string | null;
  bucketEndpoint: string | null;
  bucketRegion: string | null;
  bucketAccessKeyId: string | null;
  bucketSecretStored: boolean;
  keepCount: number;
  last: BackupRunView | null;
  /** A backup is waiting or running now. */
  running: boolean;
};
