import { describe, expect, it } from "vitest";
import {
  backupFileName,
  backupsToRemove,
  isBackupName,
  safeVersion,
} from "@/modules/operations/domain/backup-names";
import {
  compareVersions,
  isNewer,
  newestRelease,
  parseVersion,
  updateCheckEnabled,
} from "@/modules/operations/domain/release-check";
import { webhookAddressProblem } from "@/modules/operations/domain/webhook-address";
import { backupSettingsInput } from "@/modules/operations/domain/backup-settings";

const at = new Date("2026-12-10T03:04:05.678Z");

describe("backup names", () => {
  it("name scheduled backups and those made before migrations by time and version", () => {
    expect(backupFileName("scheduled", at)).toBe("batmail-scheduled-20261210T030405Z.backup");
    expect(backupFileName("before-migrations", at, "1.4.2")).toBe(
      "batmail-before-migrations-1.4.2-20261210T030405Z.backup",
    );
    expect(backupFileName("before-migrations", at, "20261210000000_initial")).toBe(
      "batmail-before-migrations-20261210000000_initial-20261210T030405Z.backup",
    );
    expect(safeVersion("../../etc/passwd")).toBe("..-..-etc-passwd");
    expect(safeVersion("///")).toBe("unknown");
  });

  it("count only their own kind, and remove the oldest beyond the number kept", () => {
    const names = [
      "batmail-scheduled-20261203T030000Z.backup",
      "batmail-scheduled-20261201T030000Z.backup",
      "batmail-scheduled-20261202T030000Z.backup",
      "batmail-before-migrations-1.0.0-20261130T030000Z.backup",
      "batmail-scheduled-20261201T030000Z.backup.partial",
      "notes.txt",
    ];
    expect(backupsToRemove("scheduled", names, 2)).toEqual(["batmail-scheduled-20261201T030000Z.backup"]);
    expect(backupsToRemove("scheduled", names, 7)).toEqual([]);
    // Never every backup: at least one is kept.
    expect(backupsToRemove("scheduled", names, 0)).toHaveLength(2);
    expect(backupsToRemove("before-migrations", names, 3)).toEqual([]);
    expect(isBackupName("scheduled", "batmail-scheduled-20261201T030000Z.backup.partial")).toBe(false);
  });
});

describe("the release check", () => {
  it("reads plain versions and compares them as numbers", () => {
    expect(parseVersion("v1.10.0")).toEqual([1, 10, 0]);
    expect(parseVersion("1.2.3-rc.1")).toBeNull();
    expect(compareVersions("1.10.0", "1.9.9")).toBe(1);
    expect(isNewer("1.0.1", "1.0.0")).toBe(true);
    expect(isNewer("1.0.0", "1.0.0")).toBe(false);
    expect(isNewer("1.0.0", "development")).toBe(false);
  });

  it("picks the newest published release from GitHub's list", () => {
    const url = (tag: string) => `https://github.com/ba-tools/batmail/releases/tag/${tag}`;
    expect(
      newestRelease([
        { tag_name: "v1.2.0", html_url: url("v1.2.0"), published_at: "2027-01-01T00:00:00Z" },
        { tag_name: "v1.3.0", html_url: url("v1.3.0"), draft: true },
        { tag_name: "v1.4.0-beta.1", html_url: url("v1.4.0-beta.1"), prerelease: true },
        { tag_name: "v9.0.0", html_url: "https://example.com/v9" },
        { tag_name: "v1.2.1", html_url: url("v1.2.1"), published_at: "not a date" },
        null,
      ]),
    ).toEqual({ version: "1.2.1", url: url("v1.2.1"), publishedAt: null });
    expect(newestRelease([])).toBeNull();
    expect(newestRelease({ message: "Not Found" })).toBeNull();
  });

  it("is on unless UPDATE_CHECK says off", () => {
    expect(updateCheckEnabled(undefined)).toBe(true);
    expect(updateCheckEnabled("on")).toBe(true);
    for (const value of ["off", "OFF", "false", "no", "0", " off "]) expect(updateCheckEnabled(value)).toBe(false);
  });
});

describe("the webhook address", () => {
  const app = "https://mail.example.com";
  it("must be its own https hostname with no path", () => {
    expect(webhookAddressProblem("https://hooks.example.com", app)).toBeNull();
    expect(webhookAddressProblem("https://hooks.example.com/", app)).toBeNull();
    expect(webhookAddressProblem("", app)).toBe("MISSING");
    expect(webhookAddressProblem(undefined, app)).toBe("MISSING");
    expect(webhookAddressProblem("hooks", app)).toBe("INVALID");
    expect(webhookAddressProblem("http://hooks.example.com", app)).toBe("NOT_HTTPS");
    expect(webhookAddressProblem("https://hooks.example.com/in", app)).toBe("HAS_PATH");
    expect(webhookAddressProblem("https://user:pass@hooks.example.com", app)).toBe("HAS_PATH");
    expect(webhookAddressProblem("https://mail.example.com:8443", app)).toBe("SAME_AS_APP");
  });
});

describe("backup settings from the browser", () => {
  const valid = {
    enabled: true,
    destination: "FOLDER",
    folderPath: " /srv/batmail/backups ",
    bucketName: "",
    bucketPrefix: "",
    bucketEndpoint: "",
    bucketRegion: "",
    bucketAccessKeyId: "",
    keepCount: 7,
  };

  it("trims values and turns empty ones into none", () => {
    expect(backupSettingsInput.parse(valid)).toMatchObject({ folderPath: "/srv/batmail/backups", bucketName: null });
  });

  it("refuses what can't work, by code", () => {
    const issue = (input: Record<string, unknown>) =>
      backupSettingsInput.safeParse({ ...valid, ...input }).error?.issues.map((entry) => entry.message);
    expect(issue({ folderPath: "backups" })).toEqual(["FOLDER_NOT_ABSOLUTE"]);
    expect(issue({ destination: "BUCKET" })).toEqual(["BUCKET_NAME_REQUIRED"]);
    expect(issue({ destination: "BUCKET", bucketName: "Has_Capitals" })).toEqual(["BUCKET_NAME_INVALID"]);
    expect(issue({ bucketEndpoint: "s3.example.com" })).toEqual(["BUCKET_ENDPOINT_INVALID"]);
    expect(issue({ keepCount: 0 })).toHaveLength(1);
    expect(issue({ keepCount: 366 })).toHaveLength(1);
    expect(issue({ extra: true })).toHaveLength(1);
  });
});
