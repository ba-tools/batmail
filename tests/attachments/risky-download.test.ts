import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireSession: vi.fn(),
  attachmentFindFirst: vi.fn(),
  openMailObjectStream: vi.fn(),
  appendAuditEvent: vi.fn(),
}));
vi.mock("@/platform/session", () => ({ requireSession: mocks.requireSession }));
vi.mock("@/platform/db/prisma", () => ({ prisma: { messageAttachment: { findFirst: mocks.attachmentFindFirst } } }));
vi.mock("@/platform/storage/mail-objects", () => ({ openMailObjectStream: mocks.openMailObjectStream, readMailObject: vi.fn() }));
vi.mock("@/platform/audit/infrastructure/audit-events", () => ({ appendAuditEvent: mocks.appendAuditEvent }));

import { GET as download } from "@/app/api/attachments/[id]/route";

function stored(filename: string, riskReasons: string[] = []) {
  mocks.attachmentFindFirst.mockResolvedValue({
    id: "a",
    messageId: "m",
    filename,
    riskReasons,
    storageObject: { objectKey: "messages/m/a" },
  });
}

async function get(query = "", headers: Record<string, string> = {}) {
  return download(new NextRequest(`http://localhost/api/attachments/a${query}`, { headers }), {
    params: Promise.resolve({ id: "a" }),
  });
}

describe("risky downloads need an explicit 'I understand the risk'", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireSession.mockResolvedValue({ ctx: { actor: "owner" as const, source: "browser", correlationId: "corr-test", now: () => new Date() } });
    mocks.openMailObjectStream.mockResolvedValue({ sizeBytes: 2, stream: new Blob(["MZ"]).stream() });
  });

  it("downloads an ordinary file straight away, and audits nothing", async () => {
    stored("report.pdf");
    expect((await get()).status).toBe(200);
    expect(mocks.appendAuditEvent).not.toHaveBeenCalled();
  });

  it("refuses a risky file without the acknowledgement, saying why in codes", async () => {
    stored("invoice.pdf.exe", ["EXECUTABLE", "DOUBLE_EXTENSION"]);
    const response = await get();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "RISK_NOT_ACCEPTED", reasons: ["EXECUTABLE", "DOUBLE_EXTENSION"] });
    expect(mocks.openMailObjectStream).not.toHaveBeenCalled();
  });

  it("judges a file the worker hasn't looked at yet by its name", async () => {
    stored("setup.msi");
    expect((await get()).status).toBe(409);
    expect(mocks.openMailObjectStream).not.toHaveBeenCalled();
  });

  it("downloads it once accepted from this app, and audits who and which", async () => {
    stored("invoice.pdf.exe", ["EXECUTABLE", "DOUBLE_EXTENSION"]);
    const response = await get("?risk=accepted", { "sec-fetch-site": "same-origin" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(mocks.appendAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ actor: "owner", source: "browser" }),
      expect.objectContaining({
        action: "mail.attachment.download_risky",
        targetType: "message_attachment",
        targetId: "a",
      }),
    );
  });

  it("doesn't take the acknowledgement from a link on another site", async () => {
    stored("invoice.pdf.exe", ["EXECUTABLE"]);
    for (const site of ["cross-site", "same-site", "none"]) {
      const response = await get("?risk=accepted", { "sec-fetch-site": site });
      expect(response.status, site).toBe(403);
    }
    expect(mocks.openMailObjectStream).not.toHaveBeenCalled();
    expect(mocks.appendAuditEvent).not.toHaveBeenCalled();
  });
});
