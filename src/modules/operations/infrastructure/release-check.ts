// The update notice. Once a day the worker asks GitHub for the project's
// release list (the browser never does) and keeps the newest release it
// found. Settings shows it when it is newer than the running version.
// UPDATE_CHECK=off stops the look-ups. Nothing is ever updated by itself.
import type { RequestContext } from "@/platform/context";
import { prisma } from "@/platform/db/prisma";
import { enqueueJob } from "@/platform/jobs/infrastructure/job-queue";
import { publish } from "@/platform/live-updates";
import { APP_VERSION } from "@/platform/config/version";
import {
  isNewer,
  newestRelease,
  RELEASES_API_URL,
  updateCheckEnabled,
} from "@/modules/operations/domain/release-check";

export const UPDATE_CHECK_JOB = "operations.check_for_update";
const DAY_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 10_000;

type Environment = Readonly<Record<string, string | undefined>>;

export async function scheduleUpdateCheck(
  ctx: RequestContext,
  now = new Date(),
  environment: Environment = process.env,
) {
  if (!updateCheckEnabled(environment.UPDATE_CHECK)) return 0;
  await enqueueJob(prisma, ctx, {
    queue: "maintenance",
    type: UPDATE_CHECK_JOB,
    payload: {},
    idempotencyKey: `update-check:${Math.floor(now.getTime() / DAY_MS)}`,
    runAt: now,
    maxAttempts: 1,
  });
  return 1;
}

export type ReleaseFetch = (url: string, init: RequestInit) => Promise<Response>;

/** One look at the release list; the result (or why it failed) is kept. */
export async function checkForUpdate(
  _ctx: RequestContext,
  input: { fetch?: ReleaseFetch; now?: Date; environment?: Environment } = {},
) {
  const environment = input.environment ?? process.env;
  if (!updateCheckEnabled(environment.UPDATE_CHECK)) return { checked: false as const };
  const now = input.now ?? new Date();
  const fetcher = input.fetch ?? fetch;
  let errorCode: string | null = null;
  let release: ReturnType<typeof newestRelease> = null;
  let found = false;
  try {
    const response = await fetcher(RELEASES_API_URL, {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "batmail-update-check",
        "x-github-api-version": "2022-11-28",
      },
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status === 404) {
      // Not published yet: no releases, and nothing wrong.
      found = true;
    } else if (!response.ok) {
      errorCode = `HTTP_${response.status}`;
    } else {
      release = newestRelease(await response.json());
      found = true;
    }
  } catch {
    errorCode = "UNREACHABLE";
  }
  const data = found
    ? {
        checkedAt: now,
        latestVersion: release?.version ?? null,
        latestUrl: release?.url ?? null,
        publishedAt: release?.publishedAt ? new Date(release.publishedAt) : null,
        errorCode: null,
      }
    : { checkedAt: now, errorCode };
  await prisma.releaseCheck.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data });
  await publish("settings");
  return { checked: true as const, release, errorCode };
}

export type UpdateStatus = {
  enabled: boolean;
  currentVersion: string;
  checkedAt: string | null;
  errorCode: string | null;
  latest: { version: string; url: string; publishedAt: string | null } | null;
  /** The latest release is newer than the running version. */
  newer: boolean;
};

export async function getUpdateStatus(
  _ctx: RequestContext,
  environment: Environment = process.env,
  currentVersion = APP_VERSION,
): Promise<UpdateStatus> {
  const row = await prisma.releaseCheck.findUnique({ where: { id: 1 } });
  const latest =
    row?.latestVersion && row.latestUrl
      ? { version: row.latestVersion, url: row.latestUrl, publishedAt: row.publishedAt?.toISOString() ?? null }
      : null;
  return {
    enabled: updateCheckEnabled(environment.UPDATE_CHECK),
    currentVersion,
    checkedAt: row?.checkedAt.toISOString() ?? null,
    errorCode: row?.errorCode ?? null,
    latest,
    newer: latest ? isNewer(latest.version, currentVersion) : false,
  };
}
