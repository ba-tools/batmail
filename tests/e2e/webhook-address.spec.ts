import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "@playwright/test";
import { mockLiveUpdates } from "./support/live-updates";
import { signIn } from "./support/session";

// Settings → Webhook address: which domains' provider webhooks point at the
// current public address, and one action to point them all there again.
// The JSON API is mocked in the browser. Desktop, tablet and two phones.

const shopId = "01984d40-67d0-7bd1-bb56-34c144235201";
const newsId = "01984d40-67d0-7bd1-bb56-34c144235202";

type Mock = { outdated: boolean; fail: boolean; base: string | null; posts: number };

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

async function mockApi(page: Page, mock: Mock) {
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (path === "/api/domains/webhooks" && method === "GET") {
      return json(route, {
        data: {
          webhookBaseUrl: mock.base,
          domains: mock.base
            ? [
                { id: shopId, name: "shop.example", setups: [{ provider: "resend", current: !mock.outdated }] },
                { id: newsId, name: "news.example", setups: [{ provider: "cloudflare", current: !mock.outdated }] },
              ]
            : [],
          outdated: mock.base && mock.outdated ? 2 : 0,
        },
      });
    }
    if (path === "/api/domains/webhooks" && method === "POST") {
      mock.posts += 1;
      if (!mock.base) return json(route, { error: "Webhook update failed", code: "WEBHOOK_BASE_URL_MISSING" }, 409);
      mock.outdated = mock.fail;
      return json(route, {
        data: {
          webhookBaseUrl: mock.base,
          domains: [
            { id: shopId, name: "shop.example", ok: !mock.fail, errorCode: mock.fail ? "DOMAIN_PROVIDER_TEMPORARILY_UNAVAILABLE" : null },
            { id: newsId, name: "news.example", ok: true, errorCode: null },
          ],
        },
      });
    }
    if (path === "/api/session") return json(route, { data: [] });
    if (path === "/api/accounts") return json(route, { data: [] });
    if (path === "/api/mailbox/summary") {
      return json(route, { data: { folders: {}, unread: 0, starred: 0, drafts: 0, unreadByAccount: {}, labels: [] } });
    }
    if (path === "/api/trusted-senders" || path === "/api/devices" || path === "/api/drafts") {
      return json(route, { data: [] });
    }
    return json(route, { data: {} });
  });
}

async function expectAccessible(page: Page) {
  await page.waitForTimeout(500);
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.filter((violation) => ["serious", "critical"].includes(violation.impact ?? ""))).toEqual([]);
}

let mock: Mock;

test.beforeEach(async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!);
  mock = { outdated: true, fail: false, base: "https://hooks.example.net", posts: 0 };
  await mockApi(page, mock);
  await mockLiveUpdates(page);
});

test("after the address changes, every webhook is pointed at it from Settings", async ({ page }) => {
  await page.goto("/admin/settings");
  const section = page.getByRole("region", { name: "Webhook address" });
  await expect(section.getByText("Providers send to https://hooks.example.net")).toBeVisible();
  await expect(section.getByRole("status")).toHaveText(
    "2 provider webhooks point somewhere else. Update them after changing the address.",
  );
  await expectAccessible(page);

  await section.getByRole("button", { name: "Update every webhook" }).click();
  await expect(page.getByText("Webhooks updated for 2 domains")).toBeVisible();
  await expect(section.getByRole("status")).toHaveText("All 2 domains using a webhook point here.");
  expect(mock.posts).toBe(1);
});

test("a domain that couldn't be updated is named, with the reason in plain words", async ({ page }) => {
  mock.fail = true;
  await page.goto("/admin/settings");
  const section = page.getByRole("region", { name: "Webhook address" });
  await section.getByRole("button", { name: "Update every webhook" }).click();
  const alert = section.getByRole("alert");
  await expect(alert).toContainText("1 domain couldn't be updated:");
  await expect(alert).toContainText("shop.example:");
  await expect(alert.getByText(/^shop\.example: /)).not.toHaveText(/DOMAIN_/);
  await expectAccessible(page);
});

test("without a public address, Settings says which providers still receive", async ({ page }) => {
  mock.base = null;
  await page.goto("/admin/settings");
  const section = page.getByRole("region", { name: "Webhook address" });
  await expect(section.getByText(/Resend and Amazon SES don't need one; Cloudflare can't receive mail until one is set up/)).toBeVisible();
  await expect(section.getByRole("button", { name: "Update every webhook" })).toHaveCount(0);
});
