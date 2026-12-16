import { expect, test } from "@playwright/test";
import { webpush } from "../../src/platform/push/web-push";
import { expectNoAxeViolations } from "./support/axe";

// Push on a production build with the real service worker (playwright.pwa.config).

// Full Chromium (new headless): the lightweight headless shell can't show
// notifications.
test.use({ serviceWorkers: "allow", channel: "chromium" });

test("a push message shows its notification, one per address, and sets the badge", async ({ context, page, baseURL }) => {
  await context.grantPermissions(["notifications"], { origin: baseURL! });
  await page.goto("/offline");
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);

  // Records what the service worker asks for. Whether the operating system
  // then keeps the notice on screen depends on the machine (macOS Focus,
  // system notification settings), so that part is the manual check.
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  await worker.evaluate(() => {
    const scope = self as unknown as {
      registration: ServiceWorkerRegistration;
      navigator: Navigator & { setAppBadge?: (count: number) => Promise<void> };
      __shown: unknown[];
      __badges: number[];
    };
    scope.__shown = [];
    scope.__badges = [];
    const show = scope.registration.showNotification.bind(scope.registration);
    scope.registration.showNotification = (title: string, options?: NotificationOptions) => {
      scope.__shown.push({
        title,
        body: options?.body,
        tag: options?.tag,
        url: (options?.data as { url?: string } | undefined)?.url,
      });
      return show(title, options);
    };
    Object.defineProperty(scope.navigator, "setAppBadge", {
      configurable: true,
      value: async (count: number) => {
        scope.__badges.push(count);
      },
    });
  });

  const client = await context.newCDPSession(page);
  const registrationId = new Promise<string>((resolve) => {
    client.on("ServiceWorker.workerRegistrationUpdated", ({ registrations }) => {
      const found = registrations.find((entry: { scopeURL: string; isDeleted: boolean }) =>
        entry.scopeURL.startsWith(baseURL!) && !entry.isDeleted,
      );
      if (found) resolve(found.registrationId);
    });
  });
  await client.send("ServiceWorker.enable");
  const origin = new URL(baseURL!).origin;
  const deliver = async (payload: unknown) =>
    client.send("ServiceWorker.deliverPushMessage", {
      origin,
      registrationId: await registrationId,
      data: JSON.stringify(payload),
    });
  const recorded = () =>
    worker.evaluate(() => {
      const scope = self as unknown as { __shown: unknown[]; __badges: number[] };
      return { shown: scope.__shown, badges: scope.__badges };
    });

  await deliver({
    title: "Ada Lovelace: Engine notes",
    body: "hello@bat.example",
    tag: "batmail-account-1",
    url: "/?message=m1&messageAccountId=account-1",
    unread: 2,
  });
  await deliver({
    title: "Grace Hopper: Compiler",
    body: "hello@bat.example",
    tag: "batmail-account-1",
    url: "https://evil.example/phish",
    unread: 3,
  });
  // Both use the address's tag, so the second replaces the first; a link
  // off the app is never followed.
  await expect.poll(recorded).toEqual({
    shown: [
      {
        title: "Ada Lovelace: Engine notes",
        body: "hello@bat.example",
        tag: "batmail-account-1",
        url: "/?message=m1&messageAccountId=account-1",
      },
      { title: "Grace Hopper: Compiler", body: "hello@bat.example", tag: "batmail-account-1", url: "/" },
    ],
    badges: [2, 3],
  });

  // A payload that isn't a notice shows nothing.
  await deliver({ nothing: true });
  await page.waitForTimeout(300);
  expect((await recorded()).shown).toHaveLength(2);
  // The page the notices arrived on stays accessible.
  await expectNoAxeViolations(page);
});

test("this browser can subscribe with the server's public key", async ({ context, page, baseURL }) => {
  await context.grantPermissions(["notifications"], { origin: baseURL! });
  await page.goto("/offline");
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  const { publicKey } = webpush.generateVAPIDKeys();
  const result = await page.evaluate(async (key) => {
    const padded = key.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(key.length / 4) * 4, "=");
    const bytes = Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
    try {
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes });
      const json = subscription.toJSON();
      await subscription.unsubscribe();
      return { ok: true, endpoint: json.endpoint ?? "", hasKeys: Boolean(json.keys?.p256dh && json.keys?.auth) };
    } catch (error) {
      return { ok: false, error: String(error) };
    }
  }, publicKey);
  test.skip(
    !result.ok && /push service|not supported|AbortError/i.test(String((result as { error?: string }).error)),
    `This headless browser has no push service: ${(result as { error?: string }).error}`,
  );
  await expectNoAxeViolations(page);
  expect(result).toMatchObject({ ok: true, hasKeys: true });
  expect((result as { endpoint: string }).endpoint).toMatch(/^https:\/\//);
});
