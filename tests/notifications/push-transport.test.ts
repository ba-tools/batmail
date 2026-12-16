import crypto from "node:crypto";
import dns from "node:dns";
import https from "node:https";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// where a push send may connect, and how long it may take,
// checked on the real transport (web-push over node:https).

const mocks = vi.hoisted(() => ({
  pushEnvironment: vi.fn(),
  deviceFindFirst: vi.fn(),
  mailboxFindFirst: vi.fn(),
  mailboxCount: vi.fn(),
  readVaultItem: vi.fn(),
}));
vi.mock("@/platform/config/push-environment", () => ({ getPushEnvironment: mocks.pushEnvironment }));
vi.mock("@/platform/db/prisma", () => ({
  prisma: {
    pushDevice: { findFirst: mocks.deviceFindFirst },
    mailboxItem: { findFirst: mocks.mailboxFindFirst, count: mocks.mailboxCount },
  },
}));
vi.mock("@/platform/vault/infrastructure/vault-items", async (original) => ({
  ...(await original<typeof import("@/platform/vault/infrastructure/vault-items")>()),
  readVaultItem: mocks.readVaultItem,
}));

import { webpush } from "@/platform/push/web-push";
import {
  createPushAgent,
  isAllowedPushEndpoint,
  isPublicAddress,
  publicOnlyLookup,
} from "@/modules/notifications/domain/push-endpoint";
import { pushSubscriptionSchema } from "@/modules/notifications/infrastructure/push-devices";
import { sendNewMailToDevice } from "@/modules/notifications/infrastructure/push-notifier";
import { testContext } from "../support/context";

const ctx = testContext();

const keys = (() => {
  // A real browser-shaped key pair, so web-push gets as far as connecting.
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    p256dh: Buffer.from(ecdh.getPublicKey()).toString("base64url"),
    auth: Buffer.alloc(16, 3).toString("base64url"),
  };
})();
const vapidKeys = webpush.generateVAPIDKeys();

// A throwaway self-signed certificate for the trickling TLS server.
const tlsPair = (() => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "batmail-push-tls-"));
  try {
    execFileSync(
      "openssl",
      ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost", "-days", "1",
        "-keyout", path.join(directory, "key.pem"), "-out", path.join(directory, "cert.pem")],
      { stdio: "ignore" },
    );
    return {
      key: fs.readFileSync(path.join(directory, "key.pem")),
      cert: fs.readFileSync(path.join(directory, "cert.pem")),
    };
  } catch {
    return null;
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
})();
const vapid = { ...vapidKeys, subject: "https://inbox.example.com" };

describe("which endpoints a subscription may name", () => {
  it.each([
    "https://fcm.googleapis.com/fcm/send/abc",
    "https://updates.push.services.mozilla.com/wpush/v2/abc",
    "https://web.push.apple.com/QGr-abc",
    "https://wns2-par02p.notify.windows.com/w/?token=abc",
  ])("accepts the real push service %s", (endpoint) => {
    expect(isAllowedPushEndpoint(endpoint)).toBe(true);
    expect(pushSubscriptionSchema.safeParse({ endpoint, keys }).success).toBe(true);
  });

  it.each([
    "https://127.0.0.1:9443/internal",
    "https://127.0.0.1/internal",
    "https://2130706433/internal", // 127.0.0.1 as one number
    "https://0x7f.1/internal",
    "https://[::1]/internal",
    "https://[::ffff:127.0.0.1]/internal",
    "https://10.0.0.5/x",
    "https://169.254.169.254/latest/meta-data",
    "https://localhost/x",
    "https://device.example.net/x",
    "https://fcm.googleapis.com.evil.example/x",
    "https://evilfcm.googleapis.com.example/x",
    "https://fcm.googleapis.com:8443/x",
    "https://user:pass@fcm.googleapis.com/x",
    "http://fcm.googleapis.com/x",
    "not a url",
  ])("refuses %s", (endpoint) => {
    expect(isAllowedPushEndpoint(endpoint)).toBe(false);
    expect(pushSubscriptionSchema.safeParse({ endpoint, keys }).success).toBe(false);
  });

  it.each([
    ["127.0.0.1", false],
    ["10.1.2.3", false],
    ["172.20.0.1", false],
    ["192.168.0.10", false],
    ["100.101.102.103", false], // Tailscale
    ["169.254.169.254", false],
    ["0.0.0.0", false],
    ["::1", false],
    ["fe80::1", false],
    ["fd7a:115c:a1e0::1", false],
    ["::ffff:10.0.0.1", false],
    ["::ffff:7f00:1", false],
    ["::ffff:8.8.8.8", false],
    ["142.250.183.10", true],
    ["2607:f8b0:4005:80c::200a", true],
  ])("%s is public: %s", (address, expected) => {
    expect(isPublicAddress(address)).toBe(expected);
  });
});

describe("the push connection itself", () => {
  let server: net.Server;
  let port = 0;
  let connections = 0;
  const sockets = new Set<net.Socket>();

  beforeEach(async () => {
    connections = 0;
    server = net.createServer((socket) => {
      connections += 1;
      sockets.add(socket);
      socket.on("error", () => undefined);
      // Reads (and ignores) what arrives, so it sees the client hang up.
      socket.resume();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as net.AddressInfo).port;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("never connects when a push service's name resolves into the private network", async () => {
    // A name that passes the allowlist but resolves (or is rebound) to loopback.
    vi.spyOn(dns, "lookup").mockImplementation(((
      _host: string,
      _options: unknown,
      callback: (error: null, addresses: dns.LookupAddress[]) => void,
    ) => callback(null, [{ address: "127.0.0.1", family: 4 }])) as never);
    const agent = createPushAgent();
    await expect(
      webpush.sendNotification(
        { endpoint: `https://fcm.googleapis.com:${port}/fcm/send/x`, keys },
        "{}",
        { vapidDetails: vapid, agent, timeout: 1_000 },
      ),
    ).rejects.toMatchObject({ code: "ENOTPUBLIC" });
    agent.destroy();
    expect(connections).toBe(0);
  });

  it("the lookup keeps only public addresses when a name has both", async () => {
    vi.spyOn(dns, "lookup").mockImplementation(((
      _host: string,
      _options: unknown,
      callback: (error: null, addresses: dns.LookupAddress[]) => void,
    ) =>
      callback(null, [
        { address: "10.0.0.1", family: 4 },
        { address: "142.250.183.10", family: 4 },
      ])) as never);
    const result = await new Promise<string>((resolve, reject) =>
      publicOnlyLookup("fcm.googleapis.com", {}, (error, address) => (error ? reject(error) : resolve(address as string))),
    );
    expect(result).toBe("142.250.183.10");
  });

  describe("a push service that stops answering", () => {
    beforeEach(() => {
      mocks.pushEnvironment.mockReturnValue(vapid);
      mocks.deviceFindFirst.mockResolvedValue({ contentMode: "SENDER_AND_SUBJECT", subscriptionVaultItemId: "v" });
      mocks.mailboxFindFirst.mockResolvedValue({
        accountId: "a",
        account: { emailAddress: "hello@bat.example" },
        message: { fromAddress: "Ada <ada@example.com>", subject: "Hi" },
      });
      mocks.mailboxCount.mockResolvedValue(1);
      mocks.readVaultItem.mockResolvedValue(JSON.stringify({ endpoint: "https://fcm.googleapis.com/fcm/send/x", keys }));
    });

    it.skipIf(!tlsPair)("gives up at the deadline even while the service trickles bytes, and closes the connection", async () => {
      // A real TLS server that answers one header byte every 20 ms, forever:
      // that keeps any inactivity timeout from firing, so only the overall
      // deadline can end the send.
      const trickle = tls.createServer({ key: tlsPair!.key, cert: tlsPair!.cert }, (socket) => {
        connections += 1;
        sockets.add(socket);
        socket.on("error", () => undefined);
        socket.once("data", () => {
          socket.write("HTTP/1.1 201 Created\r\nX-Slow: ");
          const drip = setInterval(() => socket.write("a"), 20);
          socket.on("close", () => clearInterval(drip));
        });
      });
      await new Promise<void>((resolve) => trickle.listen(0, "127.0.0.1", resolve));
      const tricklePort = (trickle.address() as net.AddressInfo).port;
      const destroyed = vi.fn();
      const sender = {
        sendNotification: (subscription: { endpoint: string; keys: typeof keys }, body: string, options: Record<string, unknown>) => {
          // The notifier's own agent is what gets torn down; the request goes
          // through a loopback-capable agent tied to it, since the
          // public-address rule (tested above) would refuse 127.0.0.1.
          const notifierAgent = options.agent as https.Agent;
          const local = new https.Agent({ keepAlive: false, rejectUnauthorized: false });
          const original = notifierAgent.destroy.bind(notifierAgent);
          notifierAgent.destroy = () => {
            destroyed();
            original();
            local.destroy();
          };
          return webpush.sendNotification(
            { ...subscription, endpoint: `https://127.0.0.1:${tricklePort}/fcm/send/x` },
            body,
            { ...options, agent: local },
          );
        },
      };
      const started = Date.now();
      try {
        await expect(
          sendNewMailToDevice(ctx, { deviceId: "d", messageId: "m", sender: sender as never, deadlineMs: 400 }),
        ).rejects.toMatchObject({ category: "TRANSIENT", code: "PUSH_SERVICE_TIMEOUT" });
        expect(Date.now() - started).toBeLessThan(2_000);
        expect(connections).toBe(1);
        expect(destroyed).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => expect([...sockets].every((socket) => socket.destroyed)).toBe(true));
      } finally {
        await new Promise<void>((resolve) => trickle.close(() => resolve()));
      }
    });

    it("gives up at the deadline when the service never answers at all", async () => {
      const sender = {
        sendNotification: (subscription: { endpoint: string; keys: typeof keys }, body: string, options: Record<string, unknown>) => {
          const notifierAgent = options.agent as https.Agent;
          const local = new https.Agent({ keepAlive: false });
          const original = notifierAgent.destroy.bind(notifierAgent);
          notifierAgent.destroy = () => {
            original();
            local.destroy();
          };
          return webpush.sendNotification(
            { ...subscription, endpoint: `https://127.0.0.1:${port}/fcm/send/x` },
            body,
            { ...options, agent: local },
          );
        },
      };
      await expect(
        sendNewMailToDevice(ctx, { deviceId: "d", messageId: "m", sender: sender as never, deadlineMs: 300 }),
      ).rejects.toMatchObject({ category: "TRANSIENT", code: "PUSH_SERVICE_TIMEOUT" });
      expect(connections).toBe(1);
      await vi.waitFor(() => expect([...sockets].every((socket) => socket.destroyed)).toBe(true));
    });

    it("the real send passes an inactivity timeout and its own agent", async () => {
      let options: Record<string, unknown> = {};
      const sender = {
        sendNotification: vi.fn(async (_s: unknown, _b: string, given: Record<string, unknown>) => {
          options = given;
          return { statusCode: 201 };
        }),
      };
      await sendNewMailToDevice(ctx, { deviceId: "d", messageId: "m", sender: sender as never });
      expect(options.timeout).toBe(10_000);
      expect(options.agent).toBeInstanceOf(https.Agent);
    });

    it("a stored subscription that no longer passes the rule is never sent", async () => {
      mocks.readVaultItem.mockResolvedValue(JSON.stringify({ endpoint: "https://127.0.0.1/x", keys }));
      const sender = { sendNotification: vi.fn() };
      await expect(
        sendNewMailToDevice(ctx, { deviceId: "d", messageId: "m", sender: sender as never }),
      ).rejects.toMatchObject({ category: "PERMANENT", code: "PUSH_ENDPOINT_NOT_ALLOWED" });
      expect(sender.sendNotification).not.toHaveBeenCalled();
    });
  });
});
