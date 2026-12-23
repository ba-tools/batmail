import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route, type TestInfo } from "@playwright/test";
import { mockLiveUpdates } from "./support/live-updates";
import { signIn } from "./support/session";

// Admin → Deliverability (each domain's SPF, DKIM and DMARC with plain
// advice, and the suppression list), through the real page with the JSON
// API mocked in the browser. Desktop, tablet and two phones.

const batId = "01984d40-67d0-7bd1-bb56-34c144234201";
const shopId = "01984d40-67d0-7bd1-bb56-34c144234202";
const goneId = "01984d40-67d0-7bd1-bb56-34c144234301";
const angryId = "01984d40-67d0-7bd1-bb56-34c144234302";

type Mock = {
  suppressions: Array<{ id: string; address: string; reason: "BOUNCE" | "COMPLAINT"; detail: string | null; provider: string; createdAt: string }>;
  bodies: Array<{ method: string; path: string }>;
};

const batChecked = {
  domainId: batId,
  name: "bat.example",
  sends: true,
  check: {
    spf: "GOOD",
    dkim: "PROBLEM",
    dmarc: "ATTENTION",
    checkedAt: "2026-12-07T09:30:00.000Z",
    findings: [
      { check: "SPF", code: "SPF_OK", severity: "ok", name: "send.bat.example" },
      {
        check: "DKIM",
        code: "DKIM_MISSING",
        severity: "problem",
        name: "resend._domainkey.bat.example",
        value: "p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC1",
      },
      { check: "DMARC", code: "DMARC_MONITOR_ONLY", severity: "attention", name: "_dmarc.bat.example" },
      { check: "DMARC", code: "DMARC_NO_REPORTS", severity: "info", name: "_dmarc.bat.example" },
    ],
  },
};

const shopChecked = {
  domainId: shopId,
  name: "shop.example",
  sends: false,
  check: {
    spf: "NOT_USED",
    dkim: "NOT_USED",
    dmarc: "ATTENTION",
    checkedAt: "2026-12-07T10:00:00.000Z",
    findings: [
      { check: "DMARC", code: "DMARC_MISSING", severity: "attention", name: "_dmarc.shop.example", value: "v=DMARC1; p=reject" },
    ],
  },
};

async function mockApi(page: Page): Promise<Mock> {
  const mock: Mock = {
    suppressions: [
      { id: goneId, address: "gone@example.net", reason: "BOUNCE", detail: "NoEmail", provider: "ses", createdAt: "2026-12-03T08:00:00.000Z" },
      { id: angryId, address: "angry@example.net", reason: "COMPLAINT", detail: "abuse", provider: "resend", createdAt: "2026-12-05T08:00:00.000Z" },
    ],
    bodies: [],
  };
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (method !== "GET") mock.bodies.push({ method, path });
    if (path === "/api/accounts") return json(route, { data: [] });
    if (path === "/api/mailbox/summary") {
      return json(route, { data: { folders: {}, unread: 0, starred: 0, drafts: 0, unreadByAccount: {}, labels: [] } });
    }
    if (path === "/api/deliverability") {
      return json(route, {
        data: { domains: [batChecked, { domainId: shopId, name: "shop.example", sends: false, check: null }], suppressions: mock.suppressions },
      });
    }
    if (path === `/api/deliverability/domains/${shopId}/check` && method === "POST") {
      return json(route, { data: shopChecked });
    }
    const removal = path.match(/^\/api\/deliverability\/suppressions\/([0-9a-f-]{36})$/);
    if (removal && method === "DELETE") {
      mock.suppressions = mock.suppressions.filter((entry) => entry.id !== removal[1]);
      return json(route, { data: { removed: true } });
    }
    if (path === "/api/drafts") return json(route, { data: [] });
    return json(route, { data: {} });
  });
  return mock;
}

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

async function expectAccessible(page: Page) {
  await page.waitForTimeout(500);
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.filter((violation) => ["serious", "critical"].includes(violation.impact ?? ""))).toEqual([]);
}

/** Screenshots for a visual check: E2E_CAPTURE_DIR=<dir> npm run test:e2e. */
async function capture(page: Page, testInfo: TestInfo, name: string) {
  const directory = process.env.E2E_CAPTURE_DIR;
  if (!directory) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${directory}/${testInfo.project.name}-${name}.png`, fullPage: true });
}

let mock: Mock;

test.beforeEach(async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!);
  mock = await mockApi(page);
  await mockLiveUpdates(page);
  await page.goto("/admin/deliverability");
  await expect(page.getByRole("heading", { name: "Deliverability", level: 1 })).toBeVisible();
});

test("each domain's SPF, DKIM and DMARC, with what to fix in plain words", async ({ page }, testInfo) => {
  const bat = page.getByRole("article", { name: "bat.example" });
  await expect(bat.getByText("Good", { exact: true })).toBeVisible();
  await expect(bat.getByText("Problem", { exact: true })).toBeVisible();
  await expect(bat.getByText("Needs attention", { exact: true })).toBeVisible();
  await expect(bat.getByText("The DKIM record resend._domainkey.bat.example is missing. Add it at your DNS host:")).toBeVisible();
  await expect(bat.getByRole("button", { name: "Copy Value" })).toBeVisible();
  await expect(bat.getByText(/DMARC is set to watch only \(p=none\)/)).toBeVisible();
  await expect(bat.getByText(/Optional: add rua=mailto:/)).toBeVisible();
  await expectAccessible(page);
  await capture(page, testInfo, "health");

  // A domain not checked yet; checking it shows the result in place.
  const shop = page.getByRole("article", { name: "shop.example" });
  await expect(shop.getByText("Not checked yet")).toBeVisible();
  await shop.getByRole("button", { name: "Check shop.example now" }).click();
  await expect(page.getByText("Checked shop.example")).toBeVisible();
  expect(mock.bodies.at(-1)).toEqual({ method: "POST", path: `/api/deliverability/domains/${shopId}/check` });
  await expect(shop.getByText("Not used: this domain doesn't send mail.")).toHaveCount(2);
  await expect(shop.getByText("There is no DMARC record. Add this TXT record at your DNS host, or, if it's Cloudflare, use Fix DNS on the Domains page:")).toBeVisible();
  await expect(shop.getByText("v=DMARC1; p=reject")).toBeVisible();
});

test("the suppression list says why, and an address can be sent to again", async ({ page }, testInfo) => {
  const list = page.getByRole("list", { name: "Suppression list" });
  await expect(list.getByText("gone@example.net")).toBeVisible();
  await expect(list.getByText(/^Bounced for good · since /)).toBeVisible();
  await expect(list.getByText(/^Reported your mail as spam · since /)).toBeVisible();
  await capture(page, testInfo, "suppressions");

  await page.getByRole("button", { name: "Send to angry@example.net again" }).click();
  const dialog = page.getByRole("alertdialog", { name: "Send to angry@example.net again?" });
  await expect(dialog.getByText(/This person reported your mail as spam/)).toBeVisible();
  await expectAccessible(page);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect(mock.bodies.filter((body) => body.method === "DELETE")).toEqual([]);

  await page.getByRole("button", { name: "Send to gone@example.net again" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Send again" }).click();
  await expect(page.getByText("gone@example.net can receive your mail again")).toBeVisible();
  expect(mock.bodies.at(-1)).toEqual({ method: "DELETE", path: `/api/deliverability/suppressions/${goneId}` });
  await expect(list.getByText("gone@example.net")).toHaveCount(0);
  await expect(list.getByText("angry@example.net")).toBeVisible();
});

test("Deliverability is in the admin navigation", async ({ page }, testInfo) => {
  const phone = testInfo.project.name.startsWith("phone");
  // On phones the admin menu is a sheet behind the navigation button.
  if (phone) await page.getByRole("button", { name: "Show or hide navigation" }).click();
  const nav = phone ? page.getByRole("dialog") : page.locator('[data-slot="sidebar"]').first();
  const link = nav.getByRole("link", { name: "Deliverability" });
  await expect(link).toHaveAttribute("href", "/admin/deliverability");
  // Following it closes the sheet on phones.
  if (phone) await link.click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Email authentication", level: 2 })).toBeVisible();
});
