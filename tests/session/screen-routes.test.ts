import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

// The routes behind Activity, Settings → Sessions and Privacy, and "all
// results": each needs a session, checks its input before doing anything,
// and refuses what it must.

const mocks = vi.hoisted(() => ({
  requireSession: vi.fn(),
  signOutSession: vi.fn(),
  recordAuditEvent: vi.fn(),
  listActivity: vi.fn(),
  getPrivacySettings: vi.fn(),
  updatePrivacySettings: vi.fn(),
  bulkMailboxActionForList: vi.fn(),
}));

vi.mock("@/platform/session", () => ({
  requireSession: mocks.requireSession,
  sessionService: () => ({ signOutSession: mocks.signOutSession }),
}));
vi.mock("@/platform/audit", () => ({ recordAuditEvent: mocks.recordAuditEvent }));
vi.mock("@/modules/activity/infrastructure/activity-log", () => ({ listActivity: mocks.listActivity }));
vi.mock("@/modules/privacy/infrastructure/privacy-settings", () => ({
  getPrivacySettings: mocks.getPrivacySettings,
  updatePrivacySettings: mocks.updatePrivacySettings,
}));
vi.mock("@/modules/mailbox/infrastructure/mailbox-service", () => ({
  bulkMailboxActionForList: mocks.bulkMailboxActionForList,
  MailboxError: class MailboxError extends Error {
    constructor(readonly code: string) {
      super(code);
    }
  },
}));

import { DELETE as deleteSession } from "@/app/api/session/[id]/route";
import { GET as getActivity } from "@/app/api/activity/route";
import { GET as getPrivacy, PATCH as patchPrivacy } from "@/app/api/privacy/route";
import { POST as bulkAll } from "@/app/api/emails/bulk/all/route";

const current = "01984d40-67d0-7bd1-bb56-34c144239001";
const other = "01984d40-67d0-7bd1-bb56-34c144239002";
const ctx = { actorType: "OWNER" };

function request(path: string, init: { method?: string; body?: unknown } = {}) {
  return new NextRequest(`http://localhost${path}`, {
    method: init.method ?? "GET",
    headers: { "Content-Type": "application/json" },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireSession.mockResolvedValue({ session: { id: current }, ctx });
});

describe("without a session", () => {
  it("answers 401 and does nothing", async () => {
    mocks.requireSession.mockResolvedValue({ response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) });
    const answers = await Promise.all([
      deleteSession(request(`/api/session/${other}`, { method: "DELETE" }), { params: Promise.resolve({ id: other }) }),
      getActivity(request("/api/activity")),
      getPrivacy(request("/api/privacy")),
      patchPrivacy(request("/api/privacy", { method: "PATCH", body: { remoteContent: "load" } })),
      bulkAll(request("/api/emails/bulk/all", { method: "POST", body: {} })),
    ]);
    expect(answers.map((answer) => answer.status)).toEqual([401, 401, 401, 401, 401]);
    for (const fn of [mocks.signOutSession, mocks.listActivity, mocks.getPrivacySettings, mocks.updatePrivacySettings, mocks.bulkMailboxActionForList]) {
      expect(fn).not.toHaveBeenCalled();
    }
  });
});

describe("signing out one device", () => {
  const remove = (id: string) =>
    deleteSession(request(`/api/session/${id}`, { method: "DELETE" }), { params: Promise.resolve({ id }) });

  it("signs out another device and records it", async () => {
    mocks.signOutSession.mockResolvedValue(true);
    expect((await remove(other)).status).toBe(204);
    expect(mocks.signOutSession).toHaveBeenCalledWith(other);
    expect(mocks.recordAuditEvent).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: "session.revoke", targetId: other }));
  });

  it("refuses this device, and answers 404 for an unknown or malformed id", async () => {
    expect((await remove(current)).status).toBe(409);
    expect((await remove("not-a-session")).status).toBe(404);
    mocks.signOutSession.mockResolvedValue(false);
    expect((await remove(other)).status).toBe(404);
    expect(mocks.recordAuditEvent).not.toHaveBeenCalled();
  });
});

describe("the activity route", () => {
  it("passes the filters on, and refuses unknown ones", async () => {
    mocks.listActivity.mockResolvedValue({ data: [], nextCursor: null });
    expect((await getActivity(request("/api/activity?category=domains&who=batmail&problems=1&limit=10"))).status).toBe(200);
    expect(mocks.listActivity).toHaveBeenCalledWith(ctx, expect.objectContaining({ category: "domains", who: "batmail", problemsOnly: true, limit: 10 }));
    expect((await getActivity(request("/api/activity?category=everything"))).status).toBe(400);
  });
});

describe("the privacy route", () => {
  it("takes only block or load", async () => {
    mocks.updatePrivacySettings.mockResolvedValue({ remoteContent: "load" });
    expect((await patchPrivacy(request("/api/privacy", { method: "PATCH", body: { remoteContent: "load" } }))).status).toBe(200);
    expect((await patchPrivacy(request("/api/privacy", { method: "PATCH", body: { remoteContent: "sometimes" } }))).status).toBe(400);
    expect(mocks.updatePrivacySettings).toHaveBeenCalledTimes(1);
  });
});

describe("all results", () => {
  const list = { folder: "INBOX", search: "invoice" };

  it("needs the second confirmation", async () => {
    const answer = await bulkAll(request("/api/emails/bulk/all", { method: "POST", body: { list, action: "archive" } }));
    expect(answer.status).toBe(400);
    expect(mocks.bulkMailboxActionForList).not.toHaveBeenCalled();
  });

  it("acts on the list as shown, in the active mailboxes, and Trash is never permanent", async () => {
    mocks.bulkMailboxActionForList.mockResolvedValue({ matched: 3, affected: 3, remaining: false });
    const answer = await bulkAll(
      request("/api/emails/bulk/all", { method: "POST", body: { list, action: "delete", confirmation: "ALL RESULTS" } }),
    );
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ success: true, matched: 3, affected: 3, remaining: false });
    expect(mocks.bulkMailboxActionForList).toHaveBeenCalledWith(ctx, {
      list: { ...list, scope: "active" },
      action: "trash",
      label: undefined,
    });
  });

  it("needs a label for label changes", async () => {
    const answer = await bulkAll(
      request("/api/emails/bulk/all", { method: "POST", body: { list, action: "addLabel", confirmation: "ALL RESULTS" } }),
    );
    expect(answer.status).toBe(400);
  });
});
