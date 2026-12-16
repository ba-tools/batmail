import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Request, type Route } from "@playwright/test";
import { signIn } from "./support/session";

// Settings → Trash: off by default; turning it on, or shortening it, asks
// first; lengthening it or turning it off saves at once. The API is mocked.

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

async function mockApi(page: Page, options: { failLoad?: boolean; failSave?: boolean } = {}) {
  const saves: Request[] = [];
  let days: number | null = null;
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/api/mailbox/summary") {
      return json(route, { data: { folders: {}, unread: 0, drafts: 0, unreadByAccount: {}, labels: [] } });
    }
    if (path === "/api/emails") {
      return json(route, { data: [], pagination: { limit: 50, total: 0, hasMore: false, nextCursor: null } });
    }
    if (path === "/api/settings/trash-retention") {
      if (request.method() === "PUT") {
        saves.push(request);
        if (options.failSave) return json(route, { error: "Internal server error" }, 500);
        days = (request.postDataJSON() as { trashRetentionDays: number | null }).trashRetentionDays;
        return json(route, { data: { trashRetentionDays: days } });
      }
      if (options.failLoad) return json(route, { error: "Internal server error" }, 500);
      return json(route, {
        data: { trashRetentionDays: days, choices: [30, 60, 90, 180, 365], updatedAt: null },
      });
    }
    return json(route, { data: [] });
  });
  return { saves };
}

async function expectAccessible(page: Page) {
  await page.waitForTimeout(500);
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.filter((violation) => ["serious", "critical"].includes(violation.impact ?? ""))).toEqual([]);
}

function trashSection(page: Page) {
  return page.getByRole("region", { name: "Trash" });
}

async function choose(page: Page, option: string) {
  await trashSection(page).getByRole("combobox", { name: "Delete mail in Trash after" }).click();
  await page.getByRole("option", { name: option }).click();
}

test.beforeEach(async ({ context, baseURL }) => {
  await signIn(context, baseURL!);
});

test("settings: Trash keeps mail until the owner sets a period, and asks before deleting sooner", async ({ page }) => {
  const api = await mockApi(page);
  await page.goto("/admin/settings");
  const section = trashSection(page);
  await expect(section.getByRole("combobox", { name: "Delete mail in Trash after" })).toHaveText(
    "Never: keep it until I empty Trash",
  );
  await expect(section.getByText("Mail stays in Trash until you empty Trash or delete it yourself.")).toBeVisible();
  await expectAccessible(page);

  // Turning it on asks first; Cancel changes nothing.
  await choose(page, "90 days");
  const confirm = page.getByRole("alertdialog", { name: "Delete old mail from Trash automatically?" });
  await expect(confirm).toContainText("more than 90 days will be deleted permanently");
  await expectAccessible(page);
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toBeHidden();
  expect(api.saves).toHaveLength(0);

  await choose(page, "90 days");
  const saved = page.waitForRequest((request) => request.method() === "PUT");
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete after 90 days" }).click();
  expect((await saved).postDataJSON()).toEqual({ trashRetentionDays: 90 });
  await expect(page.getByText("Trash now keeps mail for 90 days.")).toBeVisible();
  await expect(section.getByText(/permanently deletes mail that has been in Trash for more than 90 days/)).toBeVisible();

  // Keeping mail longer saves at once.
  const longer = page.waitForRequest((request) => request.method() === "PUT");
  await choose(page, "1 year");
  expect((await longer).postDataJSON()).toEqual({ trashRetentionDays: 365 });
  await expect(page.getByRole("alertdialog")).toHaveCount(0);

  // Shorter asks again.
  await choose(page, "30 days");
  await expect(page.getByRole("alertdialog")).toContainText("more than 30 days");
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();

  // Off saves at once.
  const off = page.waitForRequest((request) => request.method() === "PUT");
  await choose(page, "Never: keep it until I empty Trash");
  expect((await off).postDataJSON()).toEqual({ trashRetentionDays: null });
  await expect(page.getByText("Trash now keeps mail until you empty it.")).toBeVisible();
  expect(api.saves).toHaveLength(3);
  await expectAccessible(page);
});

test("settings: Trash says so when its setting can't be loaded or saved", async ({ page }) => {
  await mockApi(page, { failLoad: true });
  await page.goto("/admin/settings");
  await expect(trashSection(page).getByRole("alert")).toHaveText(
    "The Trash setting couldn't be loaded. Reload the page to try again.",
  );
  await expectAccessible(page);

  await page.unrouteAll({ behavior: "ignoreErrors" });
  await mockApi(page, { failSave: true });
  await page.reload();
  await choose(page, "1 year");
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete after 1 year" }).click();
  await expect(page.getByText("That change didn't save. Try again.")).toBeVisible();
  await expect(trashSection(page).getByRole("combobox", { name: "Delete mail in Trash after" })).toHaveText(
    "Never: keep it until I empty Trash",
  );
});
