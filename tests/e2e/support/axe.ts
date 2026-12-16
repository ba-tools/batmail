import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";

/** No serious or critical accessibility issue on the page as it is now. */
export async function expectNoAxeViolations(page: Page) {
  // Let entering toasts and dialogs finish animating first.
  await page.waitForTimeout(400);
  const results = await new AxeBuilder({ page })
    // The sanitized message frame is mail content, not the app's own UI.
    .exclude('iframe[title="Message content"]')
    .analyze();
  expect(
    results.violations
      .filter((violation) => ["serious", "critical"].includes(violation.impact ?? ""))
      .map((violation) => ({ id: violation.id, targets: violation.nodes.map((node) => node.target.join(" ")) })),
  ).toEqual([]);
}
