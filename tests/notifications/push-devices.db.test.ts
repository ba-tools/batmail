/**
 * Push devices in Postgres: the web app links each device to the browser
 * session that turned it on, and ending a session (signing out, "Sign out
 * other devices", a new access key) removes its devices and their secrets.
 * The worker, through its own login, then sends nothing to them, and never
 * announces mail outside an Inbox.
 */
import crypto from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import { SessionService } from "@/platform/session";
import { PrismaSessionStore } from "@/platform/session/infrastructure/prisma-session-store";
import { webpush } from "@/platform/push/web-push";
import {
  endPushForEndedSessions,
  listPushDevices,
  registerPushDevice,
  touchPushDevice,
} from "@/modules/notifications/infrastructure/push-devices";
import { fanOutNewMail, sendNewMailToDevice } from "@/modules/notifications/infrastructure/push-notifier";
import { testContext, testWorkerContext } from "../support/context";

const KEY = "an-example-access-key-of-enough-length";
const NEW_KEY = "a-changed-example-access-key-of-length";
const vapid = webpush.generateVAPIDKeys();
vi.stubEnv("VAPID_PUBLIC_KEY", vapid.publicKey);
vi.stubEnv("VAPID_PRIVATE_KEY", vapid.privateKey);
vi.stubEnv("VAPID_SUBJECT", "https://inbox.example.com");

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient | undefined };
let web: PrismaClient;
let worker: PrismaClient;
let owner: pg.Client;
const ctx = testContext();

beforeAll(async () => {
  web = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.WEB_LOGIN_DATABASE_URL! }) });
  worker = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.WORKER_DATABASE_URL! }) });
  globalForPrisma.prisma = web;
  owner = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await owner.connect();
});

afterAll(async () => {
  globalForPrisma.prisma = undefined;
  await web.$disconnect();
  await worker.$disconnect();
  await owner.end();
});

function sessions(key = KEY) {
  return new SessionService({ store: new PrismaSessionStore(), accessKey: () => key });
}

async function signIn(label: string, key = KEY) {
  const result = await sessions(key).signIn({ accessKey: key, client: "192.0.2.10", deviceLabel: label });
  if (!result.ok) throw new Error("sign-in failed");
  return result;
}

function subscription() {
  const browser = crypto.createECDH("prime256v1");
  browser.generateKeys();
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`,
    keys: { p256dh: browser.getPublicKey().toString("base64url"), auth: crypto.randomBytes(16).toString("base64url") },
  };
}

async function deviceRow(id: string) {
  const { rows } = await owner.query(
    "SELECT revoked_at, session_id, subscription_vault_item_id, enabled FROM public.push_devices WHERE id = $1",
    [id],
  );
  return rows[0] as { revoked_at: Date | null; session_id: string | null; subscription_vault_item_id: string | null };
}

async function vaultItemExists(id: string) {
  const { rowCount } = await owner.query("SELECT 1 FROM public.vault_items WHERE id = $1", [id]);
  return rowCount === 1;
}

describe("devices end with the session that turned them on", () => {
  it("signing out removes this browser's devices and their secrets, and no other", async () => {
    const laptop = await signIn("Chrome on macOS");
    const phone = await signIn("Chrome on Android");
    const onLaptop = await registerPushDevice(ctx, { name: "Laptop", subscription: subscription(), sessionId: laptop.session.id });
    const onPhone = await registerPushDevice(ctx, { name: "Phone", subscription: subscription(), sessionId: phone.session.id });
    const laptopSecret = (await deviceRow(onLaptop.id)).subscription_vault_item_id!;
    expect((await deviceRow(onLaptop.id)).session_id).toBe(laptop.session.id);

    await sessions().signOut(laptop.token);
    expect(await endPushForEndedSessions(ctx)).toEqual({ removed: 1 });

    expect((await deviceRow(onLaptop.id)).revoked_at).not.toBeNull();
    expect(await vaultItemExists(laptopSecret)).toBe(false);
    expect((await deviceRow(onPhone.id)).revoked_at).toBeNull();
    expect((await listPushDevices(ctx)).map((device) => device.name)).toEqual(["Phone"]);
    const { rows } = await owner.query(
      "SELECT reason_code FROM public.audit_events WHERE action = 'notifications.device.remove' AND target_id = $1",
      [onLaptop.id],
    );
    expect(rows.map((row) => row.reason_code)).toEqual(["signed_out"]);
    // Nothing left to do the second time.
    expect(await endPushForEndedSessions(ctx)).toEqual({ removed: 0 });
  });

  it("\"Sign out other devices\" ends their notifications too", async () => {
    const here = await signIn("Firefox on Windows");
    const there = await signIn("Safari on iPhone");
    const onHere = await registerPushDevice(ctx, { name: "Here", subscription: subscription(), sessionId: here.session.id });
    const onThere = await registerPushDevice(ctx, { name: "There", subscription: subscription(), sessionId: there.session.id });

    await sessions().signOutOthers(here.session.id);
    await endPushForEndedSessions(ctx);
    expect((await deviceRow(onThere.id)).revoked_at).not.toBeNull();
    expect((await deviceRow(onHere.id)).revoked_at).toBeNull();
  });

  it("a new access key ends every device of the old key's sessions", async () => {
    const before = await signIn("Edge on Windows");
    const device = await registerPushDevice(ctx, { name: "Old key", subscription: subscription(), sessionId: before.session.id });
    await sessions(NEW_KEY).endSessionsOfOldKeys();
    await endPushForEndedSessions(ctx);
    expect((await deviceRow(device.id)).revoked_at).not.toBeNull();
  });

  it("a browser that signed in again moves its device to the new session", async () => {
    const first = await signIn("Chrome on Linux", NEW_KEY);
    const device = await registerPushDevice(ctx, { name: "Desk", subscription: subscription(), sessionId: first.session.id });
    const second = await signIn("Chrome on Linux", NEW_KEY);
    expect(await touchPushDevice(ctx, { deviceId: device.id, sessionId: second.session.id })).toBe(true);
    // The old session ending no longer takes the device along.
    await sessions(NEW_KEY).signOut(first.token);
    await endPushForEndedSessions(ctx);
    expect(await deviceRow(device.id)).toMatchObject({ revoked_at: null, session_id: second.session.id });
  });
});

describe("what the worker sends", () => {
  async function seedMessage(folder: "INBOX" | "SPAM") {
    const domain = await web.domain.create({ data: { name: `${crypto.randomUUID().slice(0, 8)}.example.com` } });
    const account = await web.account.create({ data: { domainId: domain.id, emailAddress: `hello@${domain.name}` } });
    const thread = await web.thread.create({ data: {} });
    const message = await web.message.create({
      data: {
        threadId: thread.id,
        direction: "INBOUND",
        status: "READY",
        readyAt: new Date(),
        provider: "resend",
        fromAddress: "Ada Lovelace <ada@example.net>",
        subject: "Engine notes",
        rfcMessageId: `<${crypto.randomUUID()}@example.net>`,
      },
    });
    await web.mailboxItem.create({ data: { messageId: message.id, accountId: account.id, folder } });
    return message.id;
  }

  it("sends only to live devices, never for Spam, and the payload names sender, subject and address", async () => {
    await owner.query("UPDATE public.push_devices SET enabled = false WHERE revoked_at IS NULL");
    const browser = await signIn("Chrome on macOS", NEW_KEY);
    const live = await registerPushDevice(ctx, { name: "Live", subscription: subscription(), sessionId: browser.session.id });
    const inbox = await seedMessage("INBOX");
    const spam = await seedMessage("SPAM");

    // The worker, through its own login.
    globalForPrisma.prisma = worker;
    try {
      const workerCtx = testWorkerContext();
      expect(await fanOutNewMail(workerCtx, { messageId: inbox })).toEqual({ devices: 1 });
      const sent: string[] = [];
      const sender = {
        sendNotification: vi.fn(async (_target: unknown, payload: unknown) => {
          sent.push(String(payload));
          return { statusCode: 201 } as never;
        }),
      };
      expect(await sendNewMailToDevice(workerCtx, { deviceId: live.id, messageId: inbox, sender })).toEqual({ sent: true });
      expect(JSON.parse(sent[0])).toMatchObject({
        title: "Ada Lovelace: Engine notes",
        body: expect.stringMatching(/^hello@/),
        url: expect.stringContaining(`message=${inbox}`),
      });
      expect(await sendNewMailToDevice(workerCtx, { deviceId: live.id, messageId: spam, sender })).toEqual({
        sent: false,
        reason: "not_in_inbox",
      });
      expect(sender.sendNotification).toHaveBeenCalledOnce();
    } finally {
      globalForPrisma.prisma = web;
    }

    // Signed out: the device is gone before the next message.
    await sessions(NEW_KEY).signOut(browser.token);
    await endPushForEndedSessions(ctx);
    globalForPrisma.prisma = worker;
    try {
      expect(await fanOutNewMail(testWorkerContext(), { messageId: inbox })).toEqual({ devices: 0 });
      expect(
        await sendNewMailToDevice(testWorkerContext(), { deviceId: live.id, messageId: inbox, sender: { sendNotification: vi.fn() } }),
      ).toEqual({ sent: false, reason: "device_off" });
    } finally {
      globalForPrisma.prisma = web;
    }
  });
});
