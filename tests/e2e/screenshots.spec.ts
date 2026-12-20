import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { answer } from "@demo/api/router";
import { messages, resetWorld } from "@demo/api/world";
import { mockLiveUpdates } from "./support/live-updates";
import { signIn } from "./support/session";

// Draws the README's pictures in docs/images/ from example mail:
// npm run screenshots. Not part of the test run.

const NOW = "2026-03-12T10:24:00.000Z";

/** The same made-up install the demo shows, answered by the demo's own API. */
async function mockApi(page: Page) {
  await page.route("**/api/**", (route) => {
    const request = route.request();
    const reply = answer(request.method(), new URL(request.url()), request.postData());
    return route.fulfill({
      status: reply.status,
      contentType: "application/json",
      body: reply.body === undefined ? "" : JSON.stringify(reply.body),
    });
  });
}

const picture = (name: string) => ({ path: `docs/images/${name}.png`, animations: "disabled" as const });
const phone = (testInfo: TestInfo) => testInfo.project.name.startsWith("phone");
/** The newest message of the spring catalogue conversation. */
const conversation = () => messages.filter((each) => each.subject.endsWith("Spring catalogue")).at(-1)!;

test.use({ timezoneId: "UTC", locale: "en-US", deviceScaleFactor: 2 });

test.beforeEach(async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!);
  resetWorld(new Date(NOW));
  await page.clock.setFixedTime(new Date(NOW));
  // The development server's own button is not part of the app.
  await page.addInitScript(() => {
    addEventListener("DOMContentLoaded", () => {
      const style = document.createElement("style");
      style.textContent = "nextjs-portal { display: none }";
      document.head.append(style);
    });
  });
  await mockApi(page);
  await mockLiveUpdates(page);
});

for (const scheme of ["light", "dark"] as const) {
  test(`the inbox, ${scheme}`, async ({ page }, testInfo) => {
    test.skip(phone(testInfo), "Drawn on the desktop");
    await page.setViewportSize({ width: 1360, height: 820 });
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto(`/?message=${conversation().id}&messageAccountId=${conversation().accountId}`);
    await expect(page.getByRole("region", { name: "Message" }).getByText("Maya", { exact: false }).last()).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot(picture(`inbox-${scheme}`));
  });
}

test("the phone's inbox and a conversation", async ({ page }, testInfo) => {
  test.skip(!phone(testInfo), "Drawn on the phone");
  await page.goto("/");
  await expect(page.getByText("Spring catalogue").first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot(picture("phone-inbox"));
  await page.goto(`/?message=${conversation().id}&messageAccountId=${conversation().accountId}`);
  await expect(page.getByRole("region", { name: "Message" }).getByText("Maya", { exact: false }).last()).toBeVisible();
  await page.screenshot(picture("phone-conversation"));
});
