// The update notice: which published release is newest, and whether it is
// newer than the running version. Batmail never updates itself.

/** The project's releases on GitHub (read by the worker, never the browser). */
export const RELEASES_API_URL = "https://api.github.com/repos/ba-tools/batmail/releases?per_page=20";
export const RELEASES_PAGE_PREFIX = "https://github.com/ba-tools/batmail/releases/";

export type Release = { version: string; url: string; publishedAt: string | null };

type Version = [number, number, number];

/** "1.4.2" or "v1.4.2"; anything else (pre-releases included) is not a release. */
export function parseVersion(value: string): Version | null {
  const match = value.trim().match(/^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function compareVersions(left: string, right: string) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return 0;
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index]! < b[index]! ? -1 : 1;
  }
  return 0;
}

export function isNewer(candidate: string, current: string) {
  return Boolean(parseVersion(candidate) && parseVersion(current)) && compareVersions(candidate, current) > 0;
}

/**
 * The newest published release in GitHub's list: drafts and pre-releases are
 * skipped, and so is anything whose link would leave the project's release
 * pages. Null when there is none.
 */
export function newestRelease(body: unknown): Release | null {
  if (!Array.isArray(body)) return null;
  let newest: Release | null = null;
  for (const item of body as Array<Record<string, unknown>>) {
    if (!item || typeof item !== "object" || item.draft === true || item.prerelease === true) continue;
    const tag = typeof item.tag_name === "string" ? item.tag_name : "";
    const url = typeof item.html_url === "string" ? item.html_url : "";
    if (!parseVersion(tag) || !url.startsWith(RELEASES_PAGE_PREFIX) || url.length > 2048) continue;
    const version = tag.replace(/^v/, "");
    if (newest && compareVersions(version, newest.version) <= 0) continue;
    const publishedAt =
      typeof item.published_at === "string" && !Number.isNaN(Date.parse(item.published_at)) ? item.published_at : null;
    newest = { version, url, publishedAt };
  }
  return newest;
}

/** UPDATE_CHECK: on unless set to off (or false, no, 0). */
export function updateCheckEnabled(value: string | undefined) {
  return !["off", "false", "no", "0"].includes((value ?? "").trim().toLowerCase());
}
