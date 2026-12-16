import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireSession: vi.fn(),
  getPushEnvironment: vi.fn(),
  registerPushDevice: vi.fn(),
}));

vi.mock("@/platform/session", () => ({ requireSession: mocks.requireSession }));
vi.mock("@/platform/config/push-environment", () => ({ getPushEnvironment: mocks.getPushEnvironment }));
vi.mock("@/modules/notifications/infrastructure/push-devices", async (original) => ({
  ...(await original<typeof import("@/modules/notifications/infrastructure/push-devices")>()),
  registerPushDevice: mocks.registerPushDevice,
  endPushForEndedSessions: vi.fn(async () => ({ removed: 0 })),
  listPushDevices: vi.fn(async () => []),
}));

import { GET as getConfig } from "@/app/api/push/config/route";
import { POST as register } from "@/app/api/devices/route";

const ctx = { actor: "owner" as const, source: "browser", correlationId: "corr-test", now: () => new Date() };
const subscription = {
  endpoint: "https://fcm.googleapis.com/fcm/send/device-1",
  expirationTime: null,
  keys: { p256dh: `B${"A".repeat(86)}`, auth: "A".repeat(22) },
};

function post(body: unknown) {
  return new NextRequest("http://localhost/api/devices", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}

describe("push routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireSession.mockResolvedValue({ ctx, session: { id: "01984d40-67d0-7bd1-bb56-34c144239901" } });
    mocks.registerPushDevice.mockResolvedValue({ id: "device-1", created: true });
  });

  it("the config names only whether push is on and the public key", async () => {
    mocks.getPushEnvironment.mockReturnValue({ publicKey: "public-key", privateKey: "private-key", subject: "mailto:owner@example.com" });
    const on = await (await getConfig(new NextRequest("http://localhost/api/push/config"))).json();
    expect(on).toEqual({ enabled: true, publicKey: "public-key" });

    mocks.getPushEnvironment.mockReturnValue(null);
    const off = await (await getConfig(new NextRequest("http://localhost/api/push/config"))).json();
    expect(off).toEqual({ enabled: false, publicKey: null });
  });

  it("the config needs a session", async () => {
    mocks.requireSession.mockResolvedValue({ response: new Response(null, { status: 401 }) });
    expect((await getConfig(new NextRequest("http://localhost/api/push/config"))).status).toBe(401);
    expect(mocks.getPushEnvironment).not.toHaveBeenCalled();
  });

  it("a device name is 1 to 80 characters, and the device belongs to this session", async () => {
    expect((await register(post({ name: "x".repeat(81), subscription }))).status).toBe(400);
    expect((await register(post({ name: "   ", subscription }))).status).toBe(400);
    expect(mocks.registerPushDevice).not.toHaveBeenCalled();

    const response = await register(post({ name: ` ${"x".repeat(80)} `, subscription }));
    expect(response.status).toBe(201);
    expect(mocks.registerPushDevice).toHaveBeenCalledWith(ctx, {
      name: "x".repeat(80),
      subscription: expect.objectContaining({ endpoint: subscription.endpoint }),
      sessionId: "01984d40-67d0-7bd1-bb56-34c144239901",
    });
  });
});
