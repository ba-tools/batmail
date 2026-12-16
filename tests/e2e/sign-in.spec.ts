import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { E2E_ACCESS_KEY } from "./support/environment";
import { signIn } from "./support/session";

async function expectAccessible(page: import("@playwright/test").Page) {
  await page.waitForTimeout(300);
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.filter((violation) => ["serious", "critical"].includes(violation.impact ?? ""))).toEqual([]);
}

test("signed out, the mailbox sends you to sign in", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/sign-in$/);
  await expect(page.getByRole("heading", { name: "Batmail" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Batmail by BA Tools" })).toHaveAttribute(
    "href",
    "https://github.com/ba-tools/batmail",
  );
});

test("a wrong access key is named plainly and nothing signs in", async ({ page }) => {
  await page.goto("/sign-in");
  await page.getByLabel("Access key").fill("not-the-access-key-but-long-enough");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("That access key isn't right. Try again.")).toBeVisible();
  await expect(page).toHaveURL(/\/sign-in$/);
  await expectAccessible(page);
});

test("the access key signs in to the empty mailbox, and signing out ends it", async ({ page, context }) => {
  // The real API, on a freshly migrated database: an install with no mail yet.
  await page.goto("/sign-in");
  await page.getByLabel("Access key").fill(E2E_ACCESS_KEY);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("heading", { name: "Inbox", level: 1 })).toBeVisible();

  const session = (await context.cookies()).find((cookie) => cookie.name === "batmail_session");
  expect(session?.httpOnly).toBe(true);
  expect(session?.sameSite).toBe("Lax");

  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  // Signing out wipes the device first, which can take a moment.
  await expect(page).toHaveURL(/\/sign-in/, { timeout: 20_000 });
  await page.goto("/");
  await expect(page).toHaveURL(/\/sign-in/);
});

test("after signing in, a next path that would leave the site goes home instead", async ({ page, baseURL }) => {
  await page.goto(`/sign-in?next=${encodeURIComponent("/\\evil.example")}`);
  await page.getByLabel("Access key").fill(E2E_ACCESS_KEY);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(new URL("/", baseURL).toString());
  await expect(page.getByRole("heading", { name: "Inbox", level: 1 })).toBeVisible();
});

test("a signed-in browser follows only next paths on this site", async ({ page, context, baseURL }) => {
  await signIn(context, baseURL!);
  for (const hostile of ["/\\evil.example", "/%5Cevil.example", "//evil.example", "https://evil.example"]) {
    await page.goto(`/sign-in?next=${encodeURIComponent(hostile)}`);
    await expect(page, hostile).toHaveURL(new URL("/", baseURL).toString());
  }
  await page.goto(`/sign-in?next=${encodeURIComponent("/admin/activity")}`);
  await expect(page).toHaveURL(new URL("/admin/activity", baseURL).toString());
});

test("the old /login address moves to /sign-in for good, keeping a safe next path", async ({ page, request, baseURL }) => {
  const kept = await request.get(new URL("/login?next=%2Fadmin%2Fdomains", baseURL).toString(), { maxRedirects: 0 });
  expect(kept.status()).toBe(308);
  expect(new URL(kept.headers().location!, baseURL).toString()).toBe(
    new URL("/sign-in?next=%2Fadmin%2Fdomains", baseURL).toString(),
  );
  const dropped = await request.get(new URL("/login?next=%2F%5Cevil.example", baseURL).toString(), { maxRedirects: 0 });
  expect(dropped.status()).toBe(308);
  expect(new URL(dropped.headers().location!, baseURL).toString()).toBe(new URL("/sign-in", baseURL).toString());

  await page.goto("/login");
  await expect(page).toHaveURL(/\/sign-in$/);
  await expect(page.getByRole("heading", { name: "Batmail" })).toBeVisible();
});

test("a write from another site is refused", async ({ request, baseURL }) => {
  const response = await request.post(new URL("/api/session", baseURL).toString(), {
    headers: { Origin: "https://evil.example.net", "Content-Type": "application/json" },
    data: { accessKey: E2E_ACCESS_KEY },
  });
  expect(response.status()).toBe(403);
});

test("pages are kept out of search engines", async ({ request, baseURL }) => {
  const robots = await request.get(new URL("/robots.txt", baseURL).toString());
  expect(await robots.text()).toMatch(/Disallow: \//);
  const signIn = await request.get(new URL("/sign-in", baseURL).toString());
  expect(signIn.headers()["x-robots-tag"]).toContain("noindex");
});

test("the offline screen is accessible", async ({ page }) => {
  await page.goto("/offline");
  await expect(page.getByRole("heading", { name: "Keep the thought. Send it when you reconnect." })).toBeVisible();
  await expectAccessible(page);
});

test("an unknown page says so", async ({ page }) => {
  await page.goto("/no-such-page");
  await expect(page.getByRole("link", { name: "Batmail by BA Tools" })).toBeVisible();
  await expectAccessible(page);
});
