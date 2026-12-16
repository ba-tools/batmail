import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Request, type Route, type TestInfo } from "@playwright/test";
import { signIn } from "./support/session";

// an archived domain's mail is history. It is
// listed apart in the sidebar, opens read-only (opening it never marks it
// read), and offers no action that would change it.

const hello = "01984d40-67d0-7bd1-bb56-34c144239401";
const oldAddress = "01984d40-67d0-7bd1-bb56-34c144239402";
const liveDomain = "01984d40-67d0-7bd1-bb56-34c144239411";
const oldDomain = "01984d40-67d0-7bd1-bb56-34c144239412";
const oldMessage = "01984d40-67d0-7bd1-bb56-34c144239421";

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

const item = {
  id: oldMessage,
  accountId: oldAddress,
  direction: "inbound",
  fromAddress: "Ada Lovelace <ada@example.com>",
  toAddresses: ["hello@old.example"],
  ccAddresses: [],
  bccAddresses: [],
  subject: "Notes from before",
  preview: "Kept as history.",
  hasAttachments: false,
  isRead: false,
  labels: [],
  folder: "INBOX",
  threadId: "01984d40-67d0-7bd1-bb56-34c144239431",
  account: { emailAddress: "hello@old.example", displayName: null },
  delivery: null,
  readOnly: true,
  createdAt: "2026-11-20T09:00:00.000Z",
};

async function mockApi(page: Page) {
  const requests: Request[] = [];
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    requests.push(request);
    const url = new URL(request.url());
    const path = url.pathname;
    if (path === "/api/accounts" && url.searchParams.get("scope") === "archived") {
      return json(route, {
        data: [
          {
            id: oldAddress,
            emailAddress: "hello@old.example",
            displayName: null,
            domain: { id: oldDomain, name: "old.example", lifecycle: "ARCHIVED", archivedAt: "2026-12-01T10:00:00.000Z" },
          },
        ],
      });
    }
    if (path === "/api/accounts") {
      return json(route, {
        data: [{ id: hello, emailAddress: "hello@bat.example", displayName: null, isActive: true, domainId: liveDomain }],
      });
    }
    if (path === "/api/mailbox/summary") {
      return json(route, { data: { folders: {}, unread: 0, drafts: 0, unreadByAccount: {}, labels: [] } });
    }
    if (path === "/api/emails" && request.method() === "GET") {
      const archived = url.searchParams.get("domainId") === oldDomain || url.searchParams.get("accountId") === oldAddress;
      const data = archived ? [item] : [];
      return json(route, { data, pagination: { limit: 50, total: data.length, hasMore: false, nextCursor: null } });
    }
    if (path === `/api/emails/${oldMessage}`) {
      const { preview: _preview, ...rest } = item;
      void _preview;
      return json(route, {
        data: {
          ...rest,
          textBody: "Kept as history.",
          htmlBody: null,
          remoteContentBlocked: false,
          senderTrusted: false,
          canTrustSender: false,
          rfcMessageId: "<old@example.com>",
          inReplyTo: null,
          references: [],
          headers: {},
          thread: [],
          attachments: [],
        },
      });
    }
    return json(route, { data: [] });
  });
  return requests;
}

const isPhone = (testInfo: TestInfo) => testInfo.project.name.startsWith("phone");

async function expectAccessible(page: Page) {
  await page.waitForTimeout(500);
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.filter((violation) => ["serious", "critical"].includes(violation.impact ?? ""))).toEqual([]);
}

test.beforeEach(async ({ context, baseURL }) => {
  await signIn(context, baseURL!);
});

test("archived mail: listed apart, opened read-only, never marked read", async ({ page }, testInfo) => {
  const requests = await mockApi(page);
  await page.goto("/");
  if (isPhone(testInfo)) await page.getByRole("button", { name: "Show or hide navigation" }).click();
  const nav = isPhone(testInfo) ? page.getByRole("dialog") : page.locator('[data-slot="sidebar"]').first();

  // Collapsed under Archived, apart from the addresses in use.
  await nav.getByRole("button", { name: "Archived" }).click();
  const scoped = page.waitForRequest(
    (request) => new URL(request.url()).pathname === "/api/emails" && request.url().includes(`domainId=${oldDomain}`),
  );
  await nav.getByRole("link", { name: "old.example", exact: true }).click();
  await scoped;
  await expect(page.locator("header").getByText("old.example (archived)")).toBeVisible();

  // Its rows can't be selected for changes.
  const row = page.getByRole("link", { name: /Notes from before/ });
  await expect(row).toBeVisible();
  await row.click();
  const pane = page.getByRole("region", { name: "Message" });
  await expect(pane.getByText("Archived mailbox: read-only")).toBeVisible();
  for (const action of ["Reply", "Forward", "Move to Trash", "Mark as unread"]) {
    await expect(pane.getByRole("button", { name: action })).toHaveCount(0);
  }
  await expectAccessible(page);
  // Opening it changed nothing: no write request was made.
  expect(requests.filter((request) => request.method() !== "GET")).toEqual([]);
});
