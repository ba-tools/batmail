import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireSession: vi.fn(),
  getMailboxMessage: vi.fn(),
  getPrivacySettings: vi.fn(),
}));

vi.mock("@/platform/session", () => ({
  requireSession: mocks.requireSession,
}));
vi.mock("@/modules/mailbox/infrastructure/mailbox-service", () => ({
  getMailboxMessage: mocks.getMailboxMessage,
  MailboxError: class MailboxError extends Error {},
  restoreMailboxItem: vi.fn(),
  trashMailboxItem: vi.fn(),
}));

vi.mock("@/modules/privacy/infrastructure/privacy-settings", () => ({
  getPrivacySettings: mocks.getPrivacySettings,
}));

import { GET } from "@/app/api/emails/[id]/route";

const params = { params: Promise.resolve({ id: "message-1" }) };

describe("GET /api/emails/:id read state", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireSession.mockResolvedValue({ ctx: { actor: "owner" as const, source: "browser", correlationId: "corr-test", now: () => new Date() } });
    mocks.getMailboxMessage.mockResolvedValue({ id: "message-1" });
    mocks.getPrivacySettings.mockResolvedValue({ remoteContent: "block" });
  });

  it("opening a message marks it read", async () => {
    await GET(new NextRequest("http://localhost/api/emails/message-1?accountId=a1"), params);
    expect(mocks.getMailboxMessage).toHaveBeenCalledWith(
      expect.objectContaining({ actor: "owner" }),
      expect.objectContaining({ markRead: true }),
    );
  });

  it("a background refresh leaves the read state alone", async () => {
    await GET(
      new NextRequest("http://localhost/api/emails/message-1?accountId=a1&passive=1"),
      params,
    );
    expect(mocks.getMailboxMessage).toHaveBeenCalledWith(
      expect.objectContaining({ actor: "owner" }),
      expect.objectContaining({ markRead: false }),
    );
  });

  it("passes the install's remote-content default on", async () => {
    mocks.getPrivacySettings.mockResolvedValue({ remoteContent: "load" });
    await GET(new NextRequest("http://localhost/api/emails/message-1?accountId=a1"), params);
    expect(mocks.getMailboxMessage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ remoteContentDefault: "load", allowRemoteContent: false }),
    );
  });
});
