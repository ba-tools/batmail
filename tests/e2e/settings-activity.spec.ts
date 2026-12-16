import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Request, type Route } from "@playwright/test";
import { signIn } from "./support/session";

// Settings (Sessions, Appearance, Privacy) and the Activity screen, with
// the API mocked in the browser. Runs at desktop, tablet and two phone sizes.

const thisDevice = "01984d40-67d0-7bd1-bb56-34c144238001";
const laptop = "01984d40-67d0-7bd1-bb56-34c144238002";
const tablet = "01984d40-67d0-7bd1-bb56-34c144238003";

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

function activityEntry(index: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `01984d40-67d0-7bd1-bb56-${String(index).padStart(12, "0")}`,
    at: new Date(Date.UTC(2026, 10, 14, 9, 60 - index)).toISOString(),
    category: "mail",
    messageKey: "mail_bulk_archive",
    actor: "owner",
    result: "succeeded",
    count: 3,
    name: null,
    ...overrides,
  };
}

type Mock = {
  requests: Request[];
  devices: Array<{ id: string; deviceLabel: string; createdAt: string; lastSeenAt: string; current: boolean }>;
  remoteContent: "block" | "load";
  privacyStatus: number;
};

async function mockApi(page: Page): Promise<Mock> {
  const mock: Mock = {
    requests: [],
    devices: [
      { id: thisDevice, deviceLabel: "Chrome on macOS", createdAt: "2026-11-14T08:00:00.000Z", lastSeenAt: "2026-11-14T09:00:00.000Z", current: true },
      { id: laptop, deviceLabel: "Firefox on Windows", createdAt: "2026-11-01T08:00:00.000Z", lastSeenAt: "2026-11-10T12:00:00.000Z", current: false },
      { id: tablet, deviceLabel: "Safari on iPadOS", createdAt: "2026-11-02T08:00:00.000Z", lastSeenAt: "2026-11-12T12:00:00.000Z", current: false },
    ],
    remoteContent: "block",
    privacyStatus: 200,
  };
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    mock.requests.push(request);
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    if (path === "/api/mailbox/summary") {
      return json(route, { data: { folders: {}, unread: 0, drafts: 0, unreadByAccount: {}, labels: [] } });
    }
    if (path === "/api/session" && method === "GET") return json(route, { data: mock.devices });
    if (path === "/api/session/others" && method === "DELETE") {
      mock.devices = mock.devices.filter((device) => device.current);
      return route.fulfill({ status: 204 });
    }
    const one = path.match(/^\/api\/session\/([0-9a-f-]{36})$/);
    if (one && method === "DELETE") {
      mock.devices = mock.devices.filter((device) => device.id !== one[1]);
      return route.fulfill({ status: 204 });
    }
    if (path === "/api/privacy") {
      if (method === "PATCH") {
        if (mock.privacyStatus !== 200) return json(route, { error: "Internal server error" }, mock.privacyStatus);
        mock.remoteContent = (request.postDataJSON() as { remoteContent: "block" | "load" }).remoteContent;
      }
      return json(route, { data: { remoteContent: mock.remoteContent } });
    }
    if (path === "/api/trusted-senders") {
      return json(route, { data: [{ id: "t1", address: "news@example.com", createdAt: "2026-11-14T00:00:00.000Z" }] });
    }
    if (path === "/api/activity") {
      const category = url.searchParams.get("category");
      const who = url.searchParams.get("who");
      const problems = url.searchParams.get("problems") === "1";
      const all = [
        activityEntry(1, { category: "sessions", messageKey: "session_sign_out_others", count: 2 }),
        activityEntry(2, { category: "domains", messageKey: "domain_refresh", result: "failed", name: "example.com" }),
        activityEntry(3),
        activityEntry(4, { messageKey: "mail_receive", actor: "worker", count: 1 }),
        activityEntry(5, { category: "domains", messageKey: "managed_address_create", name: "hello@example.com", count: 1 }),
        ...Array.from({ length: 30 }, (_, index) => activityEntry(6 + index, { messageKey: "mail_bulk_star", count: 1 })),
      ].filter(
        (entry) =>
          (!category || entry.category === category) &&
          (!who || (who === "batmail") === (entry.actor === "worker")) &&
          (!problems || entry.result !== "succeeded"),
      );
      const offset = Number(url.searchParams.get("cursor") ?? 0);
      const next = offset + 25 < all.length ? String(offset + 25) : null;
      return json(route, { data: all.slice(offset, offset + 25), nextCursor: next });
    }
    return json(route, { data: [] });
  });
  return mock;
}

async function expectAccessible(page: Page) {
  await page.waitForTimeout(500);
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.filter((violation) => ["serious", "critical"].includes(violation.impact ?? ""))).toEqual([]);
}

let mock: Mock;
test.beforeEach(async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!);
  mock = await mockApi(page);
});

test("sessions: this device, other devices with when they were last seen, and signing them out", async ({ page }) => {
  await page.goto("/admin/settings");
  const sessions = page.getByRole("region", { name: "Sessions" });
  await expect(sessions.getByText("Chrome on macOS", { exact: true })).toBeVisible();
  await expect(sessions.getByText("You're here")).toBeVisible();
  await expect(sessions.getByText("Firefox on Windows", { exact: true })).toBeVisible();
  await expect(sessions.getByText(/Last seen/).first()).toBeVisible();
  await expectAccessible(page);

  const signOutOne = page.waitForRequest((request) => request.method() === "DELETE");
  await sessions.getByRole("button", { name: "Sign out Firefox on Windows" }).click();
  expect(new URL((await signOutOne).url()).pathname).toBe(`/api/session/${laptop}`);
  await expect(page.getByText("Firefox on Windows signed out")).toBeVisible();
  await expect(sessions.getByText("Firefox on Windows", { exact: true })).toHaveCount(0);

  await sessions.getByRole("button", { name: "Sign out other devices" }).click();
  await expect(page.getByText("Signed out on every other device")).toBeVisible();
  await expect(sessions.getByText("No other device is signed in.")).toBeVisible();
  await expect(sessions.getByRole("button", { name: "Sign out other devices" })).toBeDisabled();
  // The current device is never offered for signing out on its own.
  await expect(sessions.getByRole("button", { name: "Sign out Chrome on macOS" })).toHaveCount(0);
});

test("privacy: remote content is blocked by default, and the choice is saved or rolled back", async ({ page }) => {
  await page.goto("/admin/settings");
  const privacy = page.getByRole("region", { name: "Privacy" });
  const block = privacy.getByRole("radio", { name: "Block until I load it" });
  const load = privacy.getByRole("radio", { name: "Load it at once" });
  await expect(block).toBeChecked();
  await expect(privacy.getByText("news@example.com").first()).toBeVisible();

  await load.click();
  await expect(page.getByText("Remote content will load at once, except in Spam")).toBeVisible();
  await expect(load).toBeChecked();
  expect(mock.remoteContent).toBe("load");
  await expectAccessible(page);

  mock.privacyStatus = 500;
  await block.click();
  await expect(page.getByText("That change didn't go through. Try again.")).toBeVisible();
  await expect(load).toBeChecked();
  expect(mock.remoteContent).toBe("load");
});

test("appearance applies at once from Settings", async ({ page }) => {
  // Settings asks for its sessions once it runs in the browser; from then on the choices respond.
  const running = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/session");
  await page.goto("/admin/settings");
  await running;
  const appearance = page.getByRole("region", { name: "Appearance" });
  await appearance.getByRole("radio", { name: "Dark" }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await appearance.getByRole("radio", { name: "Light" }).click();
  await expect(page.locator("html")).not.toHaveClass(/dark/);
  await expectAccessible(page);
});

test("activity: plain words, filters, and older pages", async ({ page }) => {
  await page.goto("/admin/activity");
  await expect(page.getByRole("heading", { name: "Activity", level: 1 })).toBeVisible();
  const list = page.getByRole("list", { name: "Activity, newest first" });
  await expect(list.getByText("You signed out 2 other devices")).toBeVisible();
  await expect(list.getByText("You archived 3 messages")).toBeVisible();
  await expect(list.getByText("A message arrived")).toBeVisible();
  await expect(list.getByText("Didn't work")).toBeVisible();
  await expect(list.getByRole("listitem")).toHaveCount(25);
  await expectAccessible(page);

  await page.getByRole("button", { name: "Show older activity" }).click();
  await expect(list.getByRole("listitem")).toHaveCount(35);
  await expect(page.getByText("That's everything.")).toBeVisible();

  await page.getByRole("radio", { name: "Batmail" }).click();
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await page.getByRole("radio", { name: "Anyone" }).click();
  await page.getByRole("switch", { name: "Only what didn't work" }).click();
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await expect(list.getByText(/example\.com/)).toBeVisible();
  await page.getByRole("switch", { name: "Only what didn't work" }).click();

  await page.getByRole("combobox", { name: "Show" }).click();
  await page.getByRole("option", { name: "Domains and addresses" }).click();
  await expect(list.getByRole("listitem")).toHaveCount(2);
  const lastQuery = new URL(mock.requests.filter((request) => request.url().includes("/api/activity")).at(-1)!.url());
  expect(lastQuery.searchParams.get("category")).toBe("domains");
  await expectAccessible(page);
});

test("activity opens from the command menu", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.startsWith("phone"), "The command menu is for physical keyboards");
  await page.goto("/admin/settings");
  await expect(page.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
  await page.locator("body").press("ControlOrMeta+k");
  const commands = page.getByRole("dialog", { name: "Commands" });
  await commands.getByRole("combobox").fill("activity");
  await commands.getByRole("option", { name: "Open activity" }).click();
  await expect(page).toHaveURL(/\/admin\/activity/);
});
