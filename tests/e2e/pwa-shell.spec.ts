import { expect, test } from "@playwright/test";
import { expectNoAxeViolations } from "./support/axe";
import { E2E_BASE_URL } from "./support/environment";

test.use({ serviceWorkers: "allow" });

test("installed shell is complete without caching private requests", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop-macos",
    "One real service-worker install covers the shared PWA shell",
  );

  await page.goto("/offline");
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.waitForFunction(
    () => navigator.serviceWorker.controller !== null,
  );

  const cacheState = await page.evaluate(async () => {
    const names = await caches.keys();
    const urls: string[] = [];
    for (const name of names) {
      const cache = await caches.open(name);
      urls.push(
        ...(await cache.keys()).map((request) => request.url),
      );
    }
    const shell = await caches.match("/offline");
    return {
      urls,
      shell: shell ? await shell.text() : null,
    };
  });
  expect(cacheState.urls).toContain(
    `${E2E_BASE_URL}/offline`,
  );
  expect(
    cacheState.urls.some((url) => url.includes("/_next/static/")),
  ).toBe(
    true,
  );
  expect(
    cacheState.urls.every((value) => {
      const path = new URL(value).pathname;
      return (
        path === "/offline" ||
        path === "/manifest.webmanifest" ||
        /^\/(icon-[a-z0-9-]+|apple-touch-icon)\.png$/.test(path) ||
        path.startsWith("/_next/static/")
      );
    }),
  ).toBe(true);
  expect(cacheState.shell).toContain(
    "Keep the thought. Send it when you reconnect.",
  );
  // The installed shell's own screen.
  await expect(
    page.getByRole("heading", { name: "Keep the thought. Send it when you reconnect." }),
  ).toBeVisible();
  await expectNoAxeViolations(page);

  // The real offline fallback needs the production build (npm run test:pwa).
  if (process.env.BATMAIL_PRODUCTION_PWA === "1") {
    // Playwright's offline mode leaves navigator.onLine true on a page the
    // service worker controls, and lets through the requests it passes on;
    // a real browser reports offline, which the screen trusts.
    await page.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, "onLine", {
        configurable: true,
        get: () => sessionStorage.getItem("e2e-offline") !== "1",
      });
    });
    await page.evaluate(() => sessionStorage.setItem("e2e-offline", "1"));
    await page.context().setOffline(true);
    await page.goto("/mailbox-while-offline", {
      waitUntil: "domcontentloaded",
    });
    await expect(page).toHaveURL(/\/offline\?next=%2Fmailbox-while-offline$/);
    await expect(
      page.getByRole("heading", {
        name: "Keep the thought. Send it when you reconnect.",
      }),
    ).toBeVisible();
    await expectNoAxeViolations(page);
    // Back online, the untouched screen returns to the page that failed.
    await page.context().setOffline(false);
    await page.evaluate(() => {
      sessionStorage.removeItem("e2e-offline");
      window.dispatchEvent(new Event("online"));
    });
    await expect(page).not.toHaveURL(/\/offline/, { timeout: 15_000 });
  }
});
