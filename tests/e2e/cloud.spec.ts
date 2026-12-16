import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route, type TestInfo } from "@playwright/test";
import { signIn } from "./support/session";

// People and Workspaces: Cloud features, shown in the admin area and in
// Settings, that open a dialog naming the Cloud plans.

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

async function mockApi(page: Page) {
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/onboarding") return json(route, { data: [] });
    if (path === "/api/mailbox/summary") {
      return json(route, { data: { folders: {}, unread: 0, drafts: 0, starred: 0, unreadByAccount: {}, labels: [] } });
    }
    if (path === "/api/accounts/domains") return json(route, { domains: [] });
    if (path === "/api/push/config") return json(route, { enabled: false, publicKey: null });
    return json(route, { data: [] });
  });
}

const isPhone = (testInfo: TestInfo) => testInfo.project.name.startsWith("phone");

async function expectAccessible(page: Page) {
  await page.waitForTimeout(300);
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.filter((violation) => ["serious", "critical"].includes(violation.impact ?? ""))).toEqual([]);
}

async function expectCloudDialog(page: Page, intro: RegExp) {
  const dialog = page.getByRole("dialog", { name: "Move to Cloud" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(intro)).toBeVisible();
  await expect(dialog.getByText("This install has one owner.", { exact: false })).toBeVisible();
  const plans = dialog.getByRole("list", { name: "Batmail Cloud plans" });
  await expect(plans.getByText("Cloud with your keys")).toBeVisible();
  await expect(plans.getByText(/platform fee/)).toBeVisible();
  await expect(plans.getByText("Managed cloud")).toBeVisible();
  await expect(plans.getByText(/Provider costs are included in one subscription/)).toBeVisible();
  // No Cloud site is set, so there is nothing to link to.
  await expect(dialog.getByRole("link")).toHaveCount(0);
  await expectAccessible(page);
  await dialog.getByRole("button", { name: "Close" }).first().click();
  await expect(dialog).toBeHidden();
}

test.beforeEach(async ({ context, baseURL, page }) => {
  await signIn(context, baseURL!);
  await mockApi(page);
});

test("the admin area lists People and Workspaces with a Cloud badge", async ({ page }, testInfo) => {
  await page.goto("/admin/addresses");
  if (isPhone(testInfo)) await page.getByRole("button", { name: "Show or hide navigation" }).first().click();
  const nav = isPhone(testInfo) ? page.getByRole("dialog") : page.locator('[data-slot="sidebar"]').first();
  // The admin links stay as they were, in order, then the Cloud entries.
  for (const name of ["Addresses", "Domains", "Routing", "Deliverability", "Providers", "Settings"]) {
    await expect(nav.getByRole("link", { name, exact: true })).toBeVisible();
  }
  const people = nav.getByRole("button", { name: /^People/ });
  await expect(people).toBeVisible();
  await expect(people).toContainText("Cloud");
  await expect(people).toHaveAccessibleName(/Part of Batmail Cloud/);
  await expect(nav.getByRole("button", { name: /^Workspaces/ })).toBeVisible();
  await expectAccessible(page);

  await people.click();
  await expectCloudDialog(page, /people share your domains and mailboxes/);
  // On a phone the navigation sheet stays open behind the dialog.
  await nav.getByRole("button", { name: /^Workspaces/ }).click();
  await expectCloudDialog(page, /workspaces keep teams or clients apart/);
});

test("Settings keeps its sections and adds People and workspaces, marked Cloud", async ({ page }) => {
  await page.goto("/admin/settings");
  await expect(page.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
  const section = page.locator("#people-and-workspaces");
  await expect(section.getByRole("heading", { name: /People and workspaces/ })).toBeVisible();
  await expect(section.getByText("Cloud", { exact: true })).toBeVisible();
  await expect(page.locator("#sessions")).toBeVisible();
  await expect(page.locator("#guided-setup")).toBeVisible();
  await expectAccessible(page);
  await section.getByRole("button", { name: "People" }).click();
  await expectCloudDialog(page, /people share your domains and mailboxes/);
  await section.getByRole("button", { name: "Workspaces" }).click();
  await expectCloudDialog(page, /workspaces keep teams or clients apart/);
});
