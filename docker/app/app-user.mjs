// The image starts as root only to give its own user (node, id 1000) the
// backups folder, then runs every command as that user.
//
// On Linux an install folder often belongs to someone else (root on many new
// servers), and so does the backups folder in it: id 1000 couldn't write
// there, and backups failed. A container started with --user runs as that
// user and changes nothing.
import fs from "node:fs";
import path from "node:path";

/**
 * The parts of node:fs the handover uses.
 * @typedef {{
 *   statSync(target: string): { uid: number, gid: number, mode: number, isDirectory(): boolean },
 *   lstatSync(target: string): { uid: number, gid: number, mode: number, isFile(): boolean },
 *   readdirSync(folder: string): string[],
 *   chownSync(target: string, uid: number, gid: number): void,
 *   chmodSync(target: string, mode: number): void,
 * }} FolderFiles
 */

export const APP_USER = Object.freeze({ name: "node", uid: 1000, gid: 1000, home: "/home/node" });

/** Whether `user` may create files in a folder with these stats. */
export function canWriteFolder(stats, user) {
  const mode = stats.mode;
  if (stats.uid === user.uid) return (mode & 0o300) === 0o300;
  if (stats.gid === user.gid) return (mode & 0o030) === 0o030;
  return (mode & 0o003) === 0o003;
}

/**
 * Gives `user` the backups folder when it can't write there, and every file in
 * it that it doesn't own (a backup copied in for a restore). Returns what it
 * changed and what it couldn't change; a folder that isn't there is left alone.
 * @param {string | undefined} folder
 * @param {{ uid: number, gid: number }} [user]
 * @param {FolderFiles} [files]
 */
export function handOverBackupFolder(folder, user = APP_USER, files = fs) {
  const result = { changed: [], failed: [] };
  if (!folder || !path.isAbsolute(folder)) return result;
  let stats;
  try {
    stats = files.statSync(folder);
  } catch {
    return result;
  }
  if (!stats.isDirectory()) return result;

  const give = (target, current, ownerBits) => {
    try {
      files.chownSync(target, user.uid, user.gid);
      if ((current.mode & ownerBits) !== ownerBits) files.chmodSync(target, (current.mode & 0o7777) | ownerBits);
      result.changed.push(target);
    } catch (error) {
      result.failed.push({ path: target, code: error?.code ?? "UNKNOWN" });
    }
  };

  if (!canWriteFolder(stats, user)) give(folder, stats, 0o700);
  if (result.failed.length > 0) return result;

  for (const name of files.readdirSync(folder)) {
    const file = path.join(folder, name);
    const entry = files.lstatSync(file);
    if (entry.isFile() && entry.uid !== user.uid) give(file, entry, 0o600);
  }
  return result;
}

/**
 * Who `init` runs as when started as root: the owner of the folder it writes
 * into, as if started with --user, so the files are that person's. Root's own
 * folder keeps root.
 * @param {string} target
 * @param {Pick<FolderFiles, "statSync">} [files]
 */
export function initUser(target, files = fs) {
  try {
    const stats = files.statSync(target);
    if (stats.uid === 0) return null;
    return { uid: stats.uid, gid: stats.gid };
  } catch {
    return null;
  }
}

/** Where `init` writes, from its arguments. */
export function initTarget(args) {
  const valueOf = (flag) => {
    const at = args.indexOf(flag);
    if (at >= 0 && at + 1 < args.length) return args[at + 1];
    const joined = args.find((arg) => arg.startsWith(`${flag}=`));
    return joined?.slice(flag.length + 1);
  };
  const installDir = valueOf("--install-dir");
  if (installDir) return path.resolve(installDir);
  const envFile = valueOf("--env-file");
  if (envFile) return path.dirname(path.resolve(envFile));
  return process.cwd();
}

/** Drops this process, and so everything it starts, to `user` for good. */
export function becomeUser(user, environment) {
  process.setgroups([user.gid]);
  process.setgid(user.gid);
  process.setuid(user.uid);
  if (user.home) {
    environment.HOME = user.home;
    environment.USER = user.name;
  }
}
