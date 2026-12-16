// The update notice: the worker looks at the project's release list once a
// day (never the browser), keeps the newest release, and Settings shows it
// when it is newer. A list that isn't there yet (404) or no releases is
// fine; UPDATE_CHECK=off stops it. Nothing updates by itself.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/platform/db/prisma";
import {
  checkForUpdate,
  getUpdateStatus,
  scheduleUpdateCheck,
} from "@/modules/operations/infrastructure/release-check";
import { RELEASES_API_URL } from "@/modules/operations/domain/release-check";
import { testContext, testWorkerContext } from "../support/context";

const ctx = testContext("update-notice");
const workerCtx = testWorkerContext();
const on = { UPDATE_CHECK: "on" };

function release(tag: string, extra: Record<string, unknown> = {}) {
  return {
    tag_name: tag,
    html_url: `https://github.com/ba-tools/batmail/releases/tag/${tag}`,
    published_at: "2027-01-05T12:00:00Z",
    draft: false,
    prerelease: false,
    ...extra,
  };
}

function answering(status: number, body: unknown) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
}

beforeEach(async () => {
  await prisma.releaseCheck.deleteMany();
  await prisma.job.deleteMany({ where: { type: "operations.check_for_update" } });
});

describe("the update notice", () => {
  it("shows a newer release with its notes, from the worker's daily look", async () => {
    const fetch = answering(200, [release("v1.2.0"), release("v1.10.0"), release("v2.0.0-rc.1", { prerelease: true })]);
    await checkForUpdate(workerCtx, { fetch, environment: on, now: new Date("2027-01-06T00:00:00Z") });
    expect(fetch).toHaveBeenCalledWith(RELEASES_API_URL, expect.objectContaining({ redirect: "error" }));
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.stringify(init.headers)).not.toMatch(/@|authorization/i);

    const status = await getUpdateStatus(ctx, on, "1.2.0");
    expect(status).toMatchObject({
      enabled: true,
      currentVersion: "1.2.0",
      newer: true,
      errorCode: null,
      latest: { version: "1.10.0", url: "https://github.com/ba-tools/batmail/releases/tag/v1.10.0" },
    });
    expect((await getUpdateStatus(ctx, on, "1.10.0")).newer).toBe(false);
  });

  it("takes a missing list (404) or no releases as nothing to show", async () => {
    await checkForUpdate(workerCtx, { fetch: answering(404, { message: "Not Found" }), environment: on });
    expect(await getUpdateStatus(ctx, on, "0.1.0")).toMatchObject({ latest: null, newer: false, errorCode: null });
    await checkForUpdate(workerCtx, { fetch: answering(200, []), environment: on });
    expect(await getUpdateStatus(ctx, on, "0.1.0")).toMatchObject({ latest: null, newer: false, errorCode: null });
  });

  it("keeps the last release found when a look fails, and says so", async () => {
    await checkForUpdate(workerCtx, { fetch: answering(200, [release("v1.3.0")]), environment: on });
    await checkForUpdate(workerCtx, { fetch: answering(503, {}), environment: on });
    expect(await getUpdateStatus(ctx, on, "1.0.0")).toMatchObject({ errorCode: "HTTP_503", newer: true });
    await checkForUpdate(workerCtx, {
      fetch: vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
      environment: on,
    });
    expect(await getUpdateStatus(ctx, on, "1.0.0")).toMatchObject({ errorCode: "UNREACHABLE", latest: { version: "1.3.0" } });
  });

  it("ignores links that would leave the project's release pages", async () => {
    await checkForUpdate(workerCtx, {
      fetch: answering(200, [release("v9.9.9", { html_url: "https://example.com/release" })]),
      environment: on,
    });
    expect((await getUpdateStatus(ctx, on, "1.0.0")).latest).toBeNull();
  });

  it("looks once a day, and never with UPDATE_CHECK=off", async () => {
    const day = new Date("2027-01-06T01:00:00Z");
    await scheduleUpdateCheck(workerCtx, day, on);
    await scheduleUpdateCheck(workerCtx, new Date("2027-01-06T20:00:00Z"), on);
    expect(await prisma.job.count({ where: { type: "operations.check_for_update" } })).toBe(1);

    const off = { UPDATE_CHECK: "off" };
    expect(await scheduleUpdateCheck(workerCtx, new Date("2027-01-07T01:00:00Z"), off)).toBe(0);
    expect(await prisma.job.count({ where: { type: "operations.check_for_update" } })).toBe(1);
    const fetch = answering(200, [release("v5.0.0")]);
    expect(await checkForUpdate(workerCtx, { fetch, environment: off })).toEqual({ checked: false });
    expect(fetch).not.toHaveBeenCalled();
    expect(await getUpdateStatus(ctx, off, "1.0.0")).toMatchObject({ enabled: false, latest: null });
  });
});
