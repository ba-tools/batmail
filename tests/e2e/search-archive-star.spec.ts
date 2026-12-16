import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Request, type Route, type TestInfo } from "@playwright/test";
import { mockLiveUpdates } from "./support/live-updates";
import { signIn } from "./support/session";

// search with filter chips, Archive and Starred, through the real pages
// with the JSON API mocked in the browser. Desktop, tablet and two phones.

const hello = "01984d40-67d0-7bd1-bb56-34c144231101";
const billing = "01984d40-67d0-7bd1-bb56-34c144231102";
const domain = "01984d40-67d0-7bd1-bb56-34c144231201";
const invoiceId = "01984d40-67d0-7bd1-bb56-34c144231401";
const lunchId = "01984d40-67d0-7bd1-bb56-34c144231402";

type Item = Record<string, unknown> & { id: string; folder: string; isStarred: boolean };

function item(overrides: Partial<Item> & { id: string }): Item {
  return {
    accountId: hello,
    direction: "inbound",
    fromAddress: "Anna Lindqvist <anna@lindqvist.example>",
    toAddresses: ["hello@bat.example"],
    ccAddresses: [],
    bccAddresses: [],
    subject: "",
    preview: "",
    hasAttachments: false,
    isRead: true,
    isStarred: false,
    labels: [],
    folder: "INBOX",
    threadId: "01984d40-67d0-7bd1-bb56-34c144231601",
    createdAt: "2026-12-01T09:00:00.000Z",
    account: { emailAddress: "hello@bat.example", displayName: "Bat Labs" },
    delivery: null,
    ...overrides,
  };
}

type Mock = { requests: Request[]; items: Map<string, Item> };

async function mockApi(page: Page): Promise<Mock> {
  const mock: Mock = {
    requests: [],
    items: new Map([
      [
        invoiceId,
        item({
          id: invoiceId,
          subject: "November statement",
          preview: "Please find the reconciliation attached.",
          hasAttachments: true,
          isRead: false,
        }),
      ],
      [
        lunchId,
        item({
          id: lunchId,
          fromAddress: "Omar <omar@example.net>",
          subject: "Lunch on Friday?",
          preview: "There's a new ramen place.",
          createdAt: "2026-11-30T09:00:00.000Z",
          threadId: "01984d40-67d0-7bd1-bb56-34c144231602",
        }),
      ],
    ]),
  };
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    mock.requests.push(request);
    const url = new URL(request.url());
    const path = url.pathname;
    if (path === "/api/accounts") {
      return json(route, {
        data: [
          { id: hello, emailAddress: "hello@bat.example", displayName: "Bat Labs", isActive: true, domainId: domain },
          { id: billing, emailAddress: "billing@bat.example", displayName: null, isActive: true, domainId: domain },
        ],
      });
    }
    if (path === "/api/mailbox/summary") {
      const all = [...mock.items.values()];
      return json(route, {
        data: {
          folders: { INBOX: all.filter((entry) => entry.folder === "INBOX").length },
          unread: 1,
          starred: all.filter((entry) => entry.isStarred && entry.folder !== "TRASH").length,
          drafts: 0,
          unreadByAccount: { [hello]: 1 },
          labels: ["Finance"],
        },
      });
    }
    if (path === "/api/emails" && request.method() === "GET") {
      const search = url.searchParams.get("search") ?? "";
      // `in:` in a search wins over the folder, as on the server.
      const folder = search.match(/\bin:(\w+)/)?.[1]?.toUpperCase() ?? url.searchParams.get("folder");
      let data = [...mock.items.values()];
      if (folder === "STARRED") data = data.filter((entry) => entry.isStarred && entry.folder !== "TRASH");
      else if (folder) data = data.filter((entry) => entry.folder === folder);
      else data = data.filter((entry) => entry.folder !== "TRASH");
      const words = search
        .split(/\s+/)
        .filter((word) => word && !word.includes(":"))
        .map((word) => word.toLowerCase());
      if (words.length) {
        data = data.filter((entry) =>
          words.every((word) => `${entry.subject} ${entry.preview}`.toLowerCase().includes(word)),
        );
      }
      if (search.includes("has:attachment")) data = data.filter((entry) => entry.hasAttachments);
      return json(route, { data, pagination: { limit: 50, total: data.length, hasMore: false, nextCursor: null } });
    }
    const messageMatch = path.match(/^\/api\/emails\/([0-9a-f-]{36})$/);
    if (messageMatch) {
      const entry = mock.items.get(messageMatch[1])!;
      const { preview: _preview, ...rest } = entry;
      void _preview;
      return json(route, {
        data: {
          ...rest,
          textBody: String(entry.preview),
          htmlBody: null,
          remoteContentBlocked: false,
          senderTrusted: false,
          canTrustSender: true,
          rfcMessageId: "<fixture@bat.example>",
          inReplyTo: null,
          references: [],
          headers: null,
          thread: [],
          attachments: [],
        },
      });
    }
    if (path === "/api/emails/bulk") {
      const body = request.postDataJSON() as { action: string; targets: Array<{ messageId: string }> };
      for (const target of body.targets) {
        const entry = mock.items.get(target.messageId);
        if (!entry) continue;
        if (body.action === "archive" && entry.folder === "INBOX") entry.folder = "ARCHIVE";
        if (body.action === "moveToInbox" && entry.folder === "ARCHIVE") entry.folder = "INBOX";
        if (body.action === "star") entry.isStarred = true;
        if (body.action === "unstar") entry.isStarred = false;
      }
      return json(route, { success: true, affected: body.targets.length });
    }
    if (path === "/api/drafts") return json(route, { data: [] });
    return json(route, { data: {} });
  });
  return mock;
}

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

const isPhone = (testInfo: TestInfo) => testInfo.project.name.startsWith("phone");

function bulkBodies(mock: Mock) {
  return mock.requests
    .filter((request) => new URL(request.url()).pathname === "/api/emails/bulk")
    .map((request) => request.postDataJSON());
}

function listRequests(mock: Mock) {
  return mock.requests
    .filter((request) => new URL(request.url()).pathname === "/api/emails" && request.method() === "GET")
    .map((request) => new URL(request.url()).searchParams);
}

async function expectAccessible(page: Page) {
  await page.waitForTimeout(500);
  const results = await new AxeBuilder({ page }).exclude('iframe[title="Message content"]').analyze();
  expect(results.violations.filter((violation) => ["serious", "critical"].includes(violation.impact ?? ""))).toEqual([]);
}

/** Screenshots for a visual check: E2E_CAPTURE_DIR=<dir> npm run test:e2e. */
async function capture(page: Page, testInfo: TestInfo, name: string) {
  const directory = process.env.E2E_CAPTURE_DIR;
  if (!directory) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${directory}/${testInfo.project.name}-${name}.png` });
}

let mock: Mock;

test.beforeEach(async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!);
  mock = await mockApi(page);
  // Realtime is not part of these flows.
  await mockLiveUpdates(page);
});

test("search covers all mail, and filter chips edit the search", async ({ page }, testInfo) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Inbox", level: 1 })).toBeVisible();
  const box = page.getByRole("searchbox", { name: "Search mail" });
  await box.fill("reconciliation");
  await box.press("Enter");
  await expect(page.getByRole("heading", { name: "Search results", level: 1 })).toBeVisible();
  // No folder: every folder but Trash; the reader's time zone goes along.
  await expect.poll(() => listRequests(mock).at(-1)?.get("search")).toBe("reconciliation");
  expect(listRequests(mock).at(-1)?.get("folder")).toBeNull();
  expect(listRequests(mock).at(-1)?.get("timeZone")).toBeTruthy();
  await expect(page.getByRole("link", { name: /November statement/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /Lunch on Friday/ })).toHaveCount(0);

  const filters = page.getByRole("group", { name: "Search filters" });
  await filters.getByRole("button", { name: "Filters" }).click();
  await page.getByRole("menuitemcheckbox", { name: "Has attachment" }).click();
  await expect(page).toHaveURL(/search=has%3Aattachment\+reconciliation/);
  await expect(filters.getByText("Has attachment")).toBeVisible();
  await expectAccessible(page);
  await capture(page, testInfo, "search-chips");

  await filters.getByRole("button", { name: "Filters" }).click();
  await page.getByRole("menuitem", { name: "From…" }).click();
  const dialog = page.getByRole("dialog", { name: "From" });
  await dialog.getByRole("textbox").fill("anna");
  await dialog.getByRole("button", { name: "Apply" }).click();
  await expect(filters.getByText("From: anna")).toBeVisible();
  await expect(page.getByRole("searchbox", { name: "Search mail" })).toHaveValue(
    "from:anna has:attachment reconciliation",
  );

  await filters.getByRole("button", { name: "Remove “From: anna”" }).click();
  await expect(page.getByRole("searchbox", { name: "Search mail" })).toHaveValue("has:attachment reconciliation");
  await filters.getByRole("button", { name: "Filters" }).click();
  await page.getByRole("menuitem", { name: "Folder" }).click();
  await page.getByRole("menuitem", { name: "Archive" }).click();
  await expect(filters.getByText("In Archive")).toBeVisible();
  await expect(page.getByText("Nothing matches your search")).toBeVisible();
});

test("archive from the reading pane, undo, and find it in Archive", async ({ page }, testInfo) => {
  await page.goto(`/?message=${invoiceId}&messageAccountId=${hello}`);
  const pane = page.getByRole("region", { name: "Message" });
  await expect(pane.getByRole("heading", { name: "November statement" })).toBeVisible();
  await pane.getByRole("button", { name: "Archive" }).click();
  await expect.poll(() => bulkBodies(mock).at(-1)).toEqual({
    targets: [{ messageId: invoiceId, accountId: hello }],
    action: "archive",
  });
  // Out of the Inbox, not deleted, and Undo moves it back.
  await expect(page.getByText("Archived", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(() => bulkBodies(mock).at(-1)?.action).toBe("moveToInbox");

  await page.goto("/?folder=ARCHIVE");
  await expect(page.getByRole("heading", { name: "Archive", level: 1 })).toBeVisible();
  await expect(page.getByText("Nothing archived")).toBeVisible();
  mock.items.get(invoiceId)!.folder = "ARCHIVE";
  await page.reload();
  await page.getByRole("link", { name: /November statement/ }).click();
  await expect(pane.getByRole("button", { name: "Move to Inbox" })).toBeVisible();
  await expect(pane.getByRole("button", { name: "Archive" })).toHaveCount(0);
  await expectAccessible(page);
  await capture(page, testInfo, "archive-pane");
  if (!isPhone(testInfo)) {
    await pane.getByRole("button", { name: "Move to Inbox" }).click();
    await expect.poll(() => bulkBodies(mock).at(-1)?.action).toBe("moveToInbox");
  }
});

test("star from the list and find it in Starred", async ({ page }, testInfo) => {
  await page.goto("/");
  const star = page.getByRole("button", { name: "Star “Lunch on Friday?”" });
  await star.click();
  await expect.poll(() => bulkBodies(mock).at(-1)).toEqual({
    targets: [{ messageId: lunchId, accountId: hello }],
    action: "star",
  });
  await expect(page.getByRole("button", { name: "Unstar “Lunch on Friday?”" })).toHaveAttribute("aria-pressed", "true");
  await capture(page, testInfo, "starred-row");

  // Starred is one of the folders behind the tabs' More menu.
  await page.getByRole("button", { name: "More folders" }).click();
  await page.getByRole("menuitem", { name: /Starred/ }).click();
  await expect(page.getByRole("heading", { name: "Starred", level: 1 })).toBeVisible();
  await expect(page.getByRole("link", { name: /Lunch on Friday/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /November statement/ })).toHaveCount(0);
  await expectAccessible(page);

  // Unstarring in Starred takes it off the list at once.
  await page.getByRole("button", { name: "Unstar “Lunch on Friday?”" }).click();
  await expect(page.getByRole("link", { name: /Lunch on Friday/ })).toHaveCount(0);
  await expect(page.getByText("No starred mail")).toBeVisible();
});

test("keyboard: e archives and s stars", async ({ page }, testInfo) => {
  test.skip(isPhone(testInfo), "Keyboard shortcuts are for physical keyboards");
  await page.goto("/");
  await expect(page.getByRole("link", { name: /November statement/ })).toBeVisible();
  const body = page.locator("body");
  await body.press("j");
  await body.press("s");
  await expect.poll(() => bulkBodies(mock).at(-1)).toEqual({
    targets: [{ messageId: invoiceId, accountId: hello }],
    action: "star",
  });
  await body.press("e");
  await expect.poll(() => bulkBodies(mock).at(-1)?.action).toBe("archive");
  await expect(page.getByRole("link", { name: /November statement/ })).toHaveCount(0);

  await body.press("?");
  const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(help.getByText("Archive (or move back to the Inbox)")).toBeVisible();
  await expect(help.getByText("Star or unstar")).toBeVisible();
});
