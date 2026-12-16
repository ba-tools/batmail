import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Request, type Route } from "@playwright/test";
import { mockLiveUpdates } from "./support/live-updates";
import { signIn } from "./support/session";

// Offline on this device: drafts written on the offline screen are encrypted
// here and saved (and sent) once back online, with the CSRF header the
// server requires; devices that opted in keep the messages they open, and
// nothing private is kept without that opt-in. The mail API is mocked.

const account = "01984d40-67d0-7bd1-bb56-34c144231101";
const messageId = "01984d40-67d0-7bd1-bb56-34c144231201";
const serverDraftId = "01984d40-67d0-7bd1-bb56-34c144231301";

const message = {
  id: messageId,
  accountId: account,
  direction: "inbound",
  fromAddress: "Ada Lovelace <ada@example.com>",
  toAddresses: ["hello@bat.example"],
  ccAddresses: [],
  bccAddresses: [],
  subject: "Engine notes for the trip",
  preview: "Notes to read on the train.",
  hasAttachments: false,
  isRead: true,
  labels: [],
  folder: "INBOX",
  threadId: "01984d40-67d0-7bd1-bb56-34c144231401",
  account: { emailAddress: "hello@bat.example", displayName: "Bat Labs" },
  delivery: null,
  createdAt: "2026-11-14T09:00:00.000Z",
};

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

/** Set to make every mail API call fail, as when the network is gone. */
const network = { down: false };

async function mockApi(page: Page) {
  const requests: Request[] = [];
  network.down = false;
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    requests.push(request);
    if (network.down && new URL(request.url()).pathname.startsWith("/api/emails")) {
      return route.abort("internetdisconnected");
    }
    const path = new URL(request.url()).pathname;
    const method = request.method();
    // Like the server: a state-changing request without the CSRF header is refused.
    if (!["GET", "HEAD"].includes(method) && !request.headers()["x-csrf-token"]) {
      return json(route, { error: "Cross-site request refused", code: "CSRF" }, 403);
    }
    if (path === "/api/accounts") {
      return json(route, {
        data: [{ id: account, emailAddress: "hello@bat.example", displayName: "Bat Labs", isActive: true, domainId: "d" }],
      });
    }
    if (path === "/api/mailbox/summary") {
      return json(route, { data: { folders: { INBOX: 1 }, unread: 0, drafts: 0, unreadByAccount: {}, labels: [] } });
    }
    if (path === "/api/emails" && method === "GET") {
      return json(route, { data: [message], pagination: { limit: 50, total: 1, hasMore: false, nextCursor: null } });
    }
    if (path === `/api/emails/${messageId}`) {
      const { preview: _preview, ...rest } = message;
      void _preview;
      return json(route, {
        data: {
          ...rest,
          textBody: "Plain text of the engine notes, kept for the train.",
          htmlBody: "<!doctype html><html><body><p>Engine notes, kept for the train.</p></body></html>",
          remoteContentBlocked: false,
          senderTrusted: false,
          canTrustSender: true,
          rfcMessageId: "<fixture@example.com>",
          inReplyTo: null,
          references: [],
          headers: {},
          thread: [],
          attachments: [],
        },
      });
    }
    if (path === "/api/drafts" && method === "POST") {
      return json(route, { data: { id: serverDraftId, revision: 1 } }, 201);
    }
    if (path === `/api/drafts/${serverDraftId}/send`) {
      return json(route, { data: { messageId: "01984d40-67d0-7bd1-bb56-34c144231501" } }, 202);
    }
    if (path === "/api/push/config") return json(route, { enabled: false, publicKey: null });
    if (path === "/api/devices") return json(route, { data: [] });
    return json(route, { data: [] });
  });
  return requests;
}

async function expectAccessible(page: Page) {
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.filter((violation) => ["serious", "critical"].includes(violation.impact ?? ""))).toEqual([]);
}

// Several pages per test, each compiled on first use by the development server.
test.describe.configure({ timeout: 90_000 });

let requests: Request[];
test.beforeEach(async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!);
  await mockLiveUpdates(page);
  requests = await mockApi(page);
  // The settings page lists sessions from the real server.
  await page.route("**/api/session", (route) => route.continue());
});

test("a message written offline is encrypted here, then saved and sent once back online", async ({ page }) => {
  // One online visit teaches this device which addresses it can write from.
  await page.goto("/");
  await expect(page.getByText("Engine notes for the trip").first()).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(async () => {
        // Only look once the app made its database: opening a missing one
        // here would create it empty.
        const names = (await indexedDB.databases()).map((database) => database.name);
        if (!names.includes("batmail-offline")) return false;
        return new Promise<boolean>((resolve) => {
          const open = indexedDB.open("batmail-offline");
          open.onsuccess = () => {
            const database = open.result;
            if (!database.objectStoreNames.contains("meta")) {
              database.close();
              resolve(false);
              return;
            }
            const request = database.transaction("meta").objectStore("meta").get("accounts");
            request.onsuccess = () => {
              database.close();
              resolve(Boolean(request.result));
            };
          };
          open.onerror = () => resolve(false);
        });
      }),
    )
    .toBe(true);

  await page.goto("/offline");
  await expect(page.getByRole("heading", { name: "Keep the thought. Send it when you reconnect." })).toBeVisible();
  await page.getByLabel("To").fill("reader@example.com");
  await page.getByLabel("Subject").fill("Written on the train");
  await page.getByLabel("Message").fill("A private thought, written offline.");
  await page.getByRole("button", { name: "Send when back online" }).click();
  await expect(page.getByRole("heading", { name: "Queued on this device" })).toBeVisible();
  await expectAccessible(page);

  // Only ciphertext is on the device.
  const stored = await page.evaluate(
    () =>
      new Promise<string[]>((resolve) => {
        const open = indexedDB.open("batmail-offline");
        open.onsuccess = () => {
          const database = open.result;
          const request = database.transaction("drafts").objectStore("drafts").getAll();
          request.onsuccess = () => {
            database.close();
            resolve(
              (request.result as Array<{ ciphertext: ArrayBuffer }>).map((row) =>
                new TextDecoder("latin1").decode(row.ciphertext),
              ),
            );
          };
        };
      }),
  );
  expect(stored).toHaveLength(1);
  expect(stored[0]).not.toContain("private thought");
  expect(stored[0]).not.toContain("reader@example.com");

  // Back in the app: the draft is saved and sent, once.
  await page.goto("/");
  await expect(page.getByText("1 message written offline is queued to send")).toBeVisible();
  const cookies = await page.context().cookies();
  const csrf = cookies.find((cookie) => cookie.name === "batmail_csrf")!.value;
  const saved = requests.filter((request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/drafts");
  expect(saved).toHaveLength(1);
  expect(saved[0].headers()["x-csrf-token"]).toBe(csrf);
  expect(saved[0].postDataJSON()).toMatchObject({
    accountId: account,
    subject: "Written on the train",
    text: "A private thought, written offline.",
    recipients: [{ type: "TO", address: "reader@example.com" }],
    clientIdempotencyKey: expect.stringMatching(/^offline:/),
  });
  const sent = requests.filter((request) => new URL(request.url()).pathname === `/api/drafts/${serverDraftId}/send`);
  expect(sent).toHaveLength(1);
  expect(sent[0].headers()["x-csrf-token"]).toBe(csrf);

  // Nothing is left to send twice.
  await page.reload();
  await expect(page.getByText("Engine notes for the trip").first()).toBeVisible();
  await page.waitForTimeout(500);
  expect(requests.filter((request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/drafts")).toHaveLength(1);
});

test("only a device that opted in keeps the messages it opens, to read offline", async ({ page }) => {
  const open = async () => {
    const loaded = page.waitForResponse((response) => response.url().includes(`/api/emails/${messageId}`));
    await page.goto(`/?message=${messageId}&messageAccountId=${account}`);
    await loaded;
    // Kept (or not) right after the message arrives.
    await page.waitForTimeout(300);
  };

  await open();
  await page.goto("/offline");
  await expect(page.getByRole("heading", { name: "Keep the thought. Send it when you reconnect." })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Mail on this device" })).toHaveCount(0);

  await page.goto("/admin/settings#devices");
  const section = page.getByRole("region", { name: "Devices and notifications" });
  const keep = section.getByRole("switch", { name: "Read mail offline" });
  await expect(keep).not.toBeChecked();
  await keep.click();
  await expect(keep).toBeChecked();

  await open();
  await page.goto("/offline");
  await expect(page.getByRole("heading", { name: "Mail on this device" })).toBeVisible();
  await page.getByRole("button", { name: /Ada Lovelace/ }).click();
  await expect(page.getByText("Plain text of the engine notes, kept for the train.")).toBeVisible();
  await expectAccessible(page);

  // Turning it off deletes what was kept.
  await page.goto("/admin/settings#devices");
  // The switch answers once it knows its state, and shows off once the mail is gone.
  await expect(keep).toBeChecked();
  await keep.click();
  await expect(keep).not.toBeChecked();
  await page.goto("/offline");
  await expect(page.getByRole("heading", { name: "Keep the thought. Send it when you reconnect." })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Mail on this device" })).toHaveCount(0);
});

test("offline, the mailbox offers to write, and an opted-in device shows its kept copy", async ({ page }) => {
  // The section asks for its devices once it runs in the browser; from then on the switch responds.
  const running = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/devices");
  await page.goto("/admin/settings#devices");
  await running;
  const devices = page.getByRole("region", { name: "Devices and notifications" });
  await devices.getByRole("switch", { name: "Read mail offline" }).click();
  await expect(devices.getByRole("switch", { name: "Read mail offline" })).toBeChecked();
  const loaded = page.waitForResponse((response) => response.url().includes(`/api/emails/${messageId}`));
  await page.goto(`/?message=${messageId}&messageAccountId=${account}`);
  await loaded;
  await page.waitForTimeout(300);

  // The network goes; the page loads from what this device has.
  network.down = true;
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => false });
  });
  await page.reload();
  await expect(page.getByText("Shown from this device's offline copy.")).toBeVisible();
  await expect(page.getByText("Plain text of the engine notes, kept for the train.").or(page.locator("iframe"))).toBeVisible();
  await expectAccessible(page);

  // The list can't load: it says so and offers the offline screen.
  await page.goto("/");
  await expect(page.getByText("You're offline").first()).toBeVisible();
  await expect(page.getByRole("link", { name: "Write offline" })).toHaveAttribute("href", "/offline");
  await expectAccessible(page);
});
