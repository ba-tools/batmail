import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  APP_USER,
  canWriteFolder,
  handOverBackupFolder,
  initTarget,
  initUser,
} from "../../docker/app/app-user.mjs";

type Entry = { uid: number; gid: number; mode: number; kind: "dir" | "file" | "link" };

// A small in-memory file system with only what the handover uses.
function fakeFiles(entries: Record<string, Entry>, refuse?: string) {
  const calls: string[] = [];
  const stats = (target: string) => {
    const entry = entries[target];
    if (!entry) throw Object.assign(new Error("missing"), { code: "ENOENT" });
    return {
      ...entry,
      isDirectory: () => entry.kind === "dir",
      isFile: () => entry.kind === "file",
    };
  };
  return {
    calls,
    files: {
      statSync: stats,
      lstatSync: stats,
      readdirSync: (folder: string) =>
        Object.keys(entries)
          .filter((key) => key.startsWith(`${folder}/`))
          .map((key) => key.slice(folder.length + 1)),
      chownSync: (target: string, uid: number, gid: number) => {
        if (refuse) throw Object.assign(new Error("refused"), { code: refuse });
        calls.push(`chown ${target} ${uid}:${gid}`);
        entries[target] = { ...entries[target], uid, gid };
      },
      chmodSync: (target: string, mode: number) => {
        calls.push(`chmod ${target} ${mode.toString(8)}`);
        entries[target] = { ...entries[target], mode };
      },
    },
  };
}

describe("the app user can write a folder", () => {
  const user = { uid: 1000, gid: 1000 };
  it("as its owner, through its group, or because anyone may", () => {
    expect(canWriteFolder({ uid: 1000, gid: 0, mode: 0o700 }, user)).toBe(true);
    expect(canWriteFolder({ uid: 1000, gid: 0, mode: 0o500 }, user)).toBe(false);
    expect(canWriteFolder({ uid: 0, gid: 1000, mode: 0o770 }, user)).toBe(true);
    expect(canWriteFolder({ uid: 0, gid: 1000, mode: 0o750 }, user)).toBe(false);
    expect(canWriteFolder({ uid: 0, gid: 0, mode: 0o777 }, user)).toBe(true);
    expect(canWriteFolder({ uid: 0, gid: 0, mode: 0o755 }, user)).toBe(false);
    expect(canWriteFolder({ uid: 1001, gid: 1001, mode: 0o700 }, user)).toBe(false);
  });
});

describe("handing the backups folder to the app user", () => {
  it("gives a folder owned by root, as on a new Linux server, to id 1000", () => {
    const { files, calls } = fakeFiles({ "/backups": { uid: 0, gid: 0, mode: 0o40700, kind: "dir" } });
    const result = handOverBackupFolder("/backups", APP_USER, files);
    expect(calls).toEqual(["chown /backups 1000:1000"]);
    expect(result).toEqual({ changed: ["/backups"], failed: [] });
  });

  it("gives it the files someone else copied in for a restore, readable by their new owner", () => {
    const { files, calls } = fakeFiles({
      "/backups": { uid: 1000, gid: 1000, mode: 0o40700, kind: "dir" },
      "/backups/batmail-scheduled-20261210T030000Z.backup": { uid: 1000, gid: 1000, mode: 0o100600, kind: "file" },
      "/backups/copied.backup": { uid: 1001, gid: 1001, mode: 0o100400, kind: "file" },
      "/backups/elsewhere": { uid: 0, gid: 0, mode: 0o120777, kind: "link" },
    });
    const result = handOverBackupFolder("/backups", APP_USER, files);
    expect(calls).toEqual(["chown /backups/copied.backup 1000:1000", "chmod /backups/copied.backup 600"]);
    expect(result.changed).toEqual(["/backups/copied.backup"]);
  });

  it("changes nothing when id 1000 can already write there, as on Docker Desktop", () => {
    const { files, calls } = fakeFiles({
      "/backups": { uid: 1000, gid: 1000, mode: 0o40700, kind: "dir" },
      "/backups/a.backup": { uid: 1000, gid: 1000, mode: 0o100600, kind: "file" },
    });
    expect(handOverBackupFolder("/backups", APP_USER, files)).toEqual({ changed: [], failed: [] });
    expect(calls).toEqual([]);
  });

  it("leaves a folder alone that isn't there or isn't a folder, and any relative path", () => {
    const { files, calls } = fakeFiles({ "/not-a-folder": { uid: 0, gid: 0, mode: 0o100600, kind: "file" } });
    expect(handOverBackupFolder("/backups", APP_USER, files).changed).toEqual([]);
    expect(handOverBackupFolder("/not-a-folder", APP_USER, files).changed).toEqual([]);
    expect(handOverBackupFolder("backups", APP_USER, files).changed).toEqual([]);
    expect(handOverBackupFolder(undefined, APP_USER, files).changed).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("reports a folder it isn't allowed to change, such as a network share", () => {
    const { files } = fakeFiles({ "/backups": { uid: 0, gid: 0, mode: 0o40700, kind: "dir" } }, "EPERM");
    expect(handOverBackupFolder("/backups", APP_USER, files)).toEqual({
      changed: [],
      failed: [{ path: "/backups", code: "EPERM" }],
    });
  });
});

describe("who init runs as when the image starts as root", () => {
  it("is the owner of the folder it writes into, or root for root's own folder", () => {
    const { files } = fakeFiles({
      "/install": { uid: 1001, gid: 1002, mode: 0o40755, kind: "dir" },
      "/root-owned": { uid: 0, gid: 0, mode: 0o40755, kind: "dir" },
    });
    expect(initUser("/install", files)).toEqual({ uid: 1001, gid: 1002 });
    expect(initUser("/root-owned", files)).toBeNull();
    expect(initUser("/missing", files)).toBeNull();
  });

  it("finds that folder from init's arguments", () => {
    expect(initTarget(["--install-dir", "/install", "--yes"])).toBe("/install");
    expect(initTarget(["--env-file", "/work/.env"])).toBe("/work");
    expect(initTarget(["--env-file=/work/.env"])).toBe("/work");
  });
});

describe("the image's user", () => {
  it("starts as root and drops to node in the entrypoint", () => {
    const dockerfile = readFileSync("Dockerfile", "utf8");
    expect(dockerfile).not.toMatch(/^USER /m);
    expect(dockerfile).toContain("--chown=node:node /app /app");
    const entrypoint = readFileSync("docker/app/entrypoint.mjs", "utf8");
    expect(entrypoint).toContain("becomeUser(APP_USER, environment)");
  });
});
