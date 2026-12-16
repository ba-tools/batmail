import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  pushEnvironment: vi.fn(),
  deviceFindMany: vi.fn(),
  deviceFindFirst: vi.fn(),
  deviceUpdateMany: vi.fn(),
  mailboxFindFirst: vi.fn(),
  mailboxCount: vi.fn(),
  transaction: vi.fn(),
  tx: {
    deviceFindFirst: vi.fn(),
    deviceCreate: vi.fn(),
    deviceUpdate: vi.fn(),
    vaultCreate: vi.fn(),
    vaultDeleteMany: vi.fn(),
    auditCreateMany: vi.fn(),
  },
  enqueueJob: vi.fn(),
  readVaultItem: vi.fn(),
}));

vi.mock("@/platform/config/push-environment", () => ({ getPushEnvironment: mocks.pushEnvironment }));
vi.mock("@/platform/db/prisma", () => ({
  prisma: {
    pushDevice: {
      findMany: mocks.deviceFindMany,
      findFirst: mocks.deviceFindFirst,
      updateMany: mocks.deviceUpdateMany,
    },
    mailboxItem: { findFirst: mocks.mailboxFindFirst, count: mocks.mailboxCount },
    $transaction: mocks.transaction,
  },
}));
vi.mock("@/platform/jobs/infrastructure/job-queue", () => ({ enqueueJob: mocks.enqueueJob }));
vi.mock("@/platform/vault/infrastructure/vault-items", async (original) => ({
  ...(await original<typeof import("@/platform/vault/infrastructure/vault-items")>()),
  readVaultItem: mocks.readVaultItem,
}));

import { parsePushEnvironment } from "@/platform/config/environment";
import {
  endPushForEndedSessions,
  endpointHash,
  listPushDevices,
  pushSubscriptionSchema,
  registerPushDevice,
  revokePushDevice,
  touchPushDevice,
} from "@/modules/notifications/infrastructure/push-devices";
import {
  buildPushPayload,
  fanOutNewMail,
  sendNewMailToDevice,
} from "@/modules/notifications/infrastructure/push-notifier";
import { fillSettings } from "../../scripts/init";
import { webpush } from "@/platform/push/web-push";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { testContext } from "../support/context";

const ctx = testContext();
// The encryption library web-push itself uses, to open a payload as the device would.
const ece = createRequire(import.meta.url)("http_ece") as {
  decrypt(body: Buffer, options: { version: string; privateKey: crypto.ECDH; authSecret: string }): Buffer;
};

const subscription = {
  endpoint: "https://fcm.googleapis.com/fcm/send/abc123",
  keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) },
};
const vapid = { publicKey: "P".repeat(87), privateKey: "Q".repeat(43), subject: "https://inbox.example.com" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.transaction.mockImplementation(async (work) =>
    work({
      pushDevice: { findFirst: mocks.tx.deviceFindFirst, create: mocks.tx.deviceCreate, update: mocks.tx.deviceUpdate },
      vaultItem: { create: mocks.tx.vaultCreate, deleteMany: mocks.tx.vaultDeleteMany },
      auditEvent: { createMany: mocks.tx.auditCreateMany },
    }),
  );
});

describe("devices", () => {
  it("accepts only an https subscription with well-formed keys", () => {
    expect(pushSubscriptionSchema.safeParse(subscription).success).toBe(true);
    expect(pushSubscriptionSchema.safeParse({ ...subscription, endpoint: "http://fcm.googleapis.com/x" }).success).toBe(false);
    expect(pushSubscriptionSchema.safeParse({ ...subscription, keys: { p256dh: "x", auth: "y" } }).success).toBe(false);
  });

  it("keeps the subscription in the vault, never on the row or in the audit", async () => {
    vi.stubEnv("VAULT_MASTER_KEY", `1:${Buffer.alloc(32, 7).toString("base64")}`);
    mocks.tx.deviceFindFirst.mockResolvedValue(null);
    mocks.tx.deviceCreate.mockResolvedValue({ id: "device-1" });
    const result = await registerPushDevice(ctx, {
      name: "Safari on iPhone",
      subscription,
    });
    expect(result).toEqual({ id: "device-1", created: true });
    expect(mocks.tx.vaultCreate.mock.calls[0][0].data.purpose).toBe("PUSH_SUBSCRIPTION");
    const row = mocks.tx.deviceCreate.mock.calls[0][0].data;
    expect(row.endpointHash).toBe(endpointHash(subscription.endpoint));
    expect(JSON.stringify(row)).not.toContain("fcm.googleapis.com");
    expect(JSON.stringify(mocks.tx.auditCreateMany.mock.calls)).not.toContain("fcm.googleapis.com");
    vi.unstubAllEnvs();
  });

  it("the same browser again only refreshes last seen", async () => {
    mocks.tx.deviceFindFirst.mockResolvedValue({ id: "device-1" });
    const result = await registerPushDevice(ctx, {
      name: "x", subscription,
    });
    expect(result).toEqual({ id: "device-1", created: false });
    expect(mocks.tx.vaultCreate).not.toHaveBeenCalled();
  });

  it("lists devices without endpoints, hashes or vault references", async () => {
    mocks.deviceFindMany.mockResolvedValue([]);
    await listPushDevices(ctx);
    const select = mocks.deviceFindMany.mock.calls[0][0].select;
    expect(Object.keys(select).sort()).toEqual(["contentMode", "createdAt", "enabled", "id", "lastSeenAt", "name"]);
    expect(mocks.deviceFindMany.mock.calls[0][0].where).toEqual({ revokedAt: null });
  });

  it("removing a device deletes its secret and keeps the row as history", async () => {
    mocks.tx.deviceFindFirst.mockResolvedValue({ subscriptionVaultItemId: "vault-1" });
    mocks.tx.vaultDeleteMany.mockResolvedValue({ count: 1 });
    await revokePushDevice(ctx, { deviceId: "d", reason: "removed" });
    expect(mocks.tx.deviceUpdate.mock.calls[0][0].data).toMatchObject({ subscriptionVaultItemId: null, enabled: false });
    expect(mocks.tx.vaultDeleteMany).toHaveBeenCalledWith({ where: { id: "vault-1" } });
  });

  it("a removed device can't come back by saying it's still here", async () => {
    mocks.deviceUpdateMany.mockResolvedValue({ count: 0 });
    expect(await touchPushDevice(ctx, { deviceId: "d" })).toBe(false);
    expect(mocks.deviceUpdateMany.mock.calls[0][0].where).toMatchObject({ revokedAt: null });
  });
});

describe("devices and the browser session that turned them on", () => {
  it("a new device remembers its session; the same browser again moves to its current one", async () => {
    vi.stubEnv("VAULT_MASTER_KEY", `1:${Buffer.alloc(32, 7).toString("base64")}`);
    mocks.tx.deviceFindFirst.mockResolvedValue(null);
    mocks.tx.deviceCreate.mockResolvedValue({ id: "device-1" });
    await registerPushDevice(ctx, { name: "Chrome on macOS", subscription, sessionId: "session-1" });
    expect(mocks.tx.deviceCreate.mock.calls[0][0].data.sessionId).toBe("session-1");

    mocks.tx.deviceFindFirst.mockResolvedValue({ id: "device-1" });
    await registerPushDevice(ctx, { name: "Chrome on macOS", subscription, sessionId: "session-2" });
    expect(mocks.tx.deviceUpdate.mock.calls[0][0].data).toMatchObject({ sessionId: "session-2" });
    vi.unstubAllEnvs();
  });

  it("saying it's still here follows the browser to its current session", async () => {
    mocks.deviceUpdateMany.mockResolvedValue({ count: 1 });
    expect(await touchPushDevice(ctx, { deviceId: "d", sessionId: "session-2" })).toBe(true);
    expect(mocks.deviceUpdateMany.mock.calls[0][0].data).toMatchObject({ sessionId: "session-2" });
  });

  it("every device whose session ended is removed, its secret deleted", async () => {
    mocks.deviceFindMany.mockResolvedValue([{ id: "d1" }, { id: "d2" }]);
    mocks.tx.deviceFindFirst.mockResolvedValue({ subscriptionVaultItemId: "vault-1" });
    mocks.tx.vaultDeleteMany.mockResolvedValue({ count: 1 });
    expect(await endPushForEndedSessions(ctx)).toEqual({ removed: 2 });
    expect(mocks.deviceFindMany.mock.calls[0][0].where).toEqual({
      revokedAt: null,
      session: { revokedAt: { not: null } },
    });
    expect(mocks.tx.vaultDeleteMany).toHaveBeenCalledTimes(2);
    const reasons = mocks.tx.auditCreateMany.mock.calls.map((call) => JSON.stringify(call));
    expect(reasons.every((entry) => entry.includes("signed_out"))).toBe(true);
  });

  it("a device removed meanwhile is skipped, not an error", async () => {
    mocks.deviceFindMany.mockResolvedValue([{ id: "d1" }]);
    mocks.tx.deviceFindFirst.mockResolvedValue(null);
    expect(await endPushForEndedSessions(ctx)).toEqual({ removed: 0 });
  });
});

describe("notification content", () => {
  const base = {
    fromAddress: "Ada Lovelace <ada@example.com>",
    subject: "Engine notes",
    address: "hello@bat.example",
    accountId: "account-1",
    messageId: "message-1",
    unread: 3,
  };

  it("shows sender, subject and the receiving address by default", () => {
    expect(buildPushPayload({ ...base, contentMode: "SENDER_AND_SUBJECT" })).toEqual({
      title: "Ada Lovelace: Engine notes",
      body: "hello@bat.example",
      tag: "batmail-account-1",
      url: "/?message=message-1&messageAccountId=account-1",
      unread: 3,
    });
  });

  it("with no content, shows only the address", () => {
    const payload = buildPushPayload({ ...base, contentMode: "NO_CONTENT" });
    expect(payload.title).toBe("New email for hello@bat.example");
    expect(JSON.stringify(payload)).not.toMatch(/Ada|Engine/);
  });
});

describe("sending", () => {
  beforeEach(() => {
    mocks.pushEnvironment.mockReturnValue(vapid);
    mocks.deviceFindFirst.mockResolvedValue({ contentMode: "SENDER_AND_SUBJECT", subscriptionVaultItemId: "vault-1" });
    mocks.mailboxFindFirst.mockResolvedValue({
      accountId: "account-1",
      account: { emailAddress: "hello@bat.example" },
      message: { fromAddress: "Ada <ada@example.com>", subject: "Hi" },
    });
    mocks.mailboxCount.mockResolvedValue(2);
    mocks.readVaultItem.mockResolvedValue(JSON.stringify(subscription));
  });
  const send = (sender: { sendNotification: ReturnType<typeof vi.fn> }) =>
    sendNewMailToDevice(ctx, { deviceId: "d", messageId: "m", sender: sender as never });

  it("fans out one job per enabled device, and none when push is off", async () => {
    mocks.deviceFindMany.mockResolvedValue([{ id: "d1" }, { id: "d2" }]);
    await fanOutNewMail(ctx, { messageId: "m" });
    expect(mocks.enqueueJob.mock.calls.map((call) => call[2].idempotencyKey)).toEqual(["push:d1:m", "push:d2:m"]);
    expect(mocks.deviceFindMany.mock.calls[0][0].where).toEqual({ revokedAt: null, enabled: true });
    mocks.enqueueJob.mockClear();
    mocks.pushEnvironment.mockReturnValue(null);
    expect(await fanOutNewMail(ctx, { messageId: "m" })).toEqual({ devices: 0 });
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
  });

  it("encrypts the payload for the device's subscription with the server's keys", async () => {
    const sender = { sendNotification: vi.fn(async () => ({ statusCode: 201 })) };
    expect(await send(sender)).toEqual({ sent: true });
    const [target, body, options] = sender.sendNotification.mock.calls[0] as unknown as [unknown, string, { vapidDetails: unknown; topic: string }];
    expect(target).toEqual(subscription);
    expect(JSON.parse(body)).toMatchObject({ title: "Ada: Hi", unread: 2 });
    expect(options.vapidDetails).toEqual(vapid);
    expect(options.topic).toMatch(/^[A-Za-z0-9_-]{32}$/);
  });

  it("removes a device whose subscription is gone, retries a busy push service, gives up on a refusal", async () => {
    mocks.tx.deviceFindFirst.mockResolvedValue({ subscriptionVaultItemId: "vault-1" });
    mocks.tx.vaultDeleteMany.mockResolvedValue({ count: 1 });
    expect(await send({ sendNotification: vi.fn(async () => Promise.reject({ statusCode: 410 })) })).toMatchObject({ reason: "expired" });
    expect(mocks.tx.deviceUpdate).toHaveBeenCalled();
    await expect(send({ sendNotification: vi.fn(async () => Promise.reject({ statusCode: 503 })) })).rejects.toMatchObject({ category: "TRANSIENT" });
    await expect(send({ sendNotification: vi.fn(async () => Promise.reject({ statusCode: 400 })) })).rejects.toMatchObject({ category: "PERMANENT" });
  });

  it("announces only mail still in an Inbox", async () => {
    mocks.mailboxFindFirst.mockResolvedValue(null);
    const sender = { sendNotification: vi.fn() };
    expect(await send(sender)).toMatchObject({ reason: "not_in_inbox" });
    expect(sender.sendNotification).not.toHaveBeenCalled();
  });

  it("never looks outside the Inbox, so Spam and archived mailboxes are never announced", async () => {
    const sender = { sendNotification: vi.fn(async () => ({ statusCode: 201 })) };
    await send(sender);
    const where = mocks.mailboxFindFirst.mock.calls[0][0].where;
    expect(where.folder).toBe("INBOX");
    expect(where.message).toEqual({ status: "READY", direction: "INBOUND" });
    expect(where.account).toMatchObject({ archivedAt: null, domain: { lifecycle: "ACTIVE" } });
    // The badge counts unread Inbox mail the same way.
    expect(mocks.mailboxCount.mock.calls[0][0].where).toMatchObject({ folder: "INBOX", isRead: false });
  });

  it("the payload is encrypted so that only that device can read it", async () => {
    // A real browser-side key pair, as PushManager.subscribe makes one.
    const device = crypto.createECDH("prime256v1");
    device.generateKeys();
    const authSecret = crypto.randomBytes(16);
    const realSubscription = {
      endpoint: "https://fcm.googleapis.com/fcm/send/real-device",
      keys: { p256dh: device.getPublicKey().toString("base64url"), auth: authSecret.toString("base64url") },
    };
    const realVapid = { ...webpush.generateVAPIDKeys(), subject: "https://inbox.example.com" };
    mocks.pushEnvironment.mockReturnValue(realVapid);
    mocks.readVaultItem.mockResolvedValue(JSON.stringify(realSubscription));
    let request: ReturnType<typeof webpush.generateRequestDetails> | null = null;
    const sender = {
      // The library's own request builder, with the options the worker passes.
      sendNotification: vi.fn(async (target: never, payload: string, options: never) => {
        request = webpush.generateRequestDetails(target, payload, options);
        return { statusCode: 201 };
      }),
    };
    expect(await send(sender)).toEqual({ sent: true });
    const built = request as unknown as { body: Buffer; endpoint: string; headers: Record<string, string> };
    expect(built.endpoint).toBe(realSubscription.endpoint);
    expect(built.headers["Content-Encoding"]).toBe("aes128gcm");
    expect(built.headers.Authorization).toMatch(/^vapid t=/);
    // Nothing readable travels to the push service.
    expect(built.body.toString("latin1")).not.toContain("hello@bat.example");
    const plain = ece.decrypt(built.body, { version: "aes128gcm", privateKey: device, authSecret: authSecret.toString("base64url") });
    expect(JSON.parse(plain.toString("utf8"))).toMatchObject({ title: "Ada: Hi", body: "hello@bat.example", unread: 2 });
    // Another device's keys can't open it.
    const other = crypto.createECDH("prime256v1");
    other.generateKeys();
    expect(() =>
      ece.decrypt(built.body, { version: "aes128gcm", privateKey: other, authSecret: authSecret.toString("base64url") }),
    ).toThrow();
  });
});

describe("push settings", () => {
  it("the key pair comes together; push is on only with a subject", () => {
    expect(parsePushEnvironment({})).toBeNull();
    expect(parsePushEnvironment({ VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey })).toBeNull();
    expect(
      parsePushEnvironment({ VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey, VAPID_SUBJECT: vapid.subject }),
    ).toEqual(vapid);
    expect(() => parsePushEnvironment({ VAPID_PUBLIC_KEY: vapid.publicKey })).toThrow();
  });

  it("init makes the pair once, and the subject from an https APP_URL", () => {
    const tools = {
      random: (bytes: number) => Buffer.alloc(bytes, 1),
      uuid: () => "00000000-0000-4000-8000-000000000000",
      vapidKeys: () => ({ publicKey: "pub", privateKey: "priv" }),
    };
    const filled = fillSettings(new Map([["APP_URL", "https://inbox.example.com"]]), tools);
    expect(filled.get("VAPID_PUBLIC_KEY")).toBe("pub");
    expect(filled.get("VAPID_SUBJECT")).toBe("https://inbox.example.com");
    const kept = fillSettings(
      new Map([["VAPID_PUBLIC_KEY", "a"], ["VAPID_PRIVATE_KEY", "b"], ["APP_URL", "http://localhost:3000"]]),
      tools,
    );
    expect(kept.has("VAPID_PUBLIC_KEY")).toBe(false);
    expect(kept.has("VAPID_SUBJECT")).toBe(false);
  });
});
