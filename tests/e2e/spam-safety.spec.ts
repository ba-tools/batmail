import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Request, type Route, type TestInfo } from "@playwright/test";
import { mockLiveUpdates } from "./support/live-updates";
import { signIn } from "./support/session";

// the Spam folder (report, undo, Not spam, why it is there) and risky
// attachments (flagged, and downloaded only after "I understand the risk"),
// through the real pages with the JSON API mocked in the browser. Desktop,
// tablet and two phones.

const hello = "01984d40-67d0-7bd1-bb56-34c144231101";
const domain = "01984d40-67d0-7bd1-bb56-34c144231201";
const lunchId = "01984d40-67d0-7bd1-bb56-34c144231402";
const phishId = "01984d40-67d0-7bd1-bb56-34c144231403";
const filesId = "01984d40-67d0-7bd1-bb56-34c144231404";
const reportFile = "01984d40-67d0-7bd1-bb56-34c144231501";
const programFile = "01984d40-67d0-7bd1-bb56-34c144231502";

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

const SPAM_DETAIL = {
  score: 10,
  reasons: ["BRAND_IMPERSONATION", "DECEPTIVE_LINK", "CREDENTIAL_LURE", "URGENCY"],
  verdict: null,
};

async function mockApi(page: Page): Promise<Mock> {
  const mock: Mock = {
    requests: [],
    items: new Map([
      [
        lunchId,
        item({
          id: lunchId,
          fromAddress: "Omar <omar@example.net>",
          subject: "Lunch on Friday?",
          preview: "There's a new ramen place.",
          threadId: "01984d40-67d0-7bd1-bb56-34c144231602",
        }),
      ],
      [
        phishId,
        item({
          id: phishId,
          fromAddress: "PayPal <service@paypa1-secure-center.example>",
          subject: "Your account has been limited",
          preview: "Confirm your identity within 24 hours.",
          folder: "SPAM",
          isRead: false,
          threadId: "01984d40-67d0-7bd1-bb56-34c144231603",
        }),
      ],
      [
        filesId,
        item({
          id: filesId,
          fromAddress: "Kapoor & Co <accounts@kapoorco.example>",
          subject: "Invoice for November",
          preview: "Please find our invoice attached.",
          hasAttachments: true,
          createdAt: "2026-11-30T09:00:00.000Z",
          threadId: "01984d40-67d0-7bd1-bb56-34c144231604",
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
        data: [{ id: hello, emailAddress: "hello@bat.example", displayName: "Bat Labs", isActive: true, domainId: domain }],
      });
    }
    if (path === "/api/mailbox/summary") {
      const all = [...mock.items.values()];
      return json(route, {
        data: {
          folders: { INBOX: all.filter((entry) => entry.folder === "INBOX").length },
          unread: 0,
          starred: 0,
          drafts: 0,
          unreadByAccount: {},
          labels: [],
        },
      });
    }
    if (path === "/api/emails" && request.method() === "GET") {
      const folder = url.searchParams.get("folder");
      let data = [...mock.items.values()];
      // As on the server: no folder means every folder but Trash and Spam.
      data = folder ? data.filter((entry) => entry.folder === folder) : data.filter((entry) => !["TRASH", "SPAM"].includes(entry.folder));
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
          spam: entry.id === phishId ? SPAM_DETAIL : { score: 0, reasons: [], verdict: null },
          attachments:
            entry.id === filesId
              ? [
                  {
                    id: reportFile,
                    filename: "Invoice-November.pdf",
                    contentType: "application/pdf",
                    sizeBytes: 48_213,
                    scanStatus: "UNSCANNED",
                    downloadable: true,
                    riskReasons: [],
                  },
                  {
                    id: programFile,
                    filename: "invoice.pdf.exe",
                    contentType: "application/octet-stream",
                    sizeBytes: 184_320,
                    scanStatus: "UNSCANNED",
                    downloadable: true,
                    riskReasons: ["EXECUTABLE", "DOUBLE_EXTENSION"],
                  },
                ]
              : [],
        },
      });
    }
    if (path.startsWith("/api/attachments/")) {
      return route.fulfill({
        status: 200,
        contentType: "application/octet-stream",
        headers: { "Content-Disposition": 'attachment; filename="file.bin"' },
        body: "MZ",
      });
    }
    if (path === "/api/emails/bulk") {
      const body = request.postDataJSON() as { action: string; targets: Array<{ messageId: string }> };
      for (const target of body.targets) {
        const entry = mock.items.get(target.messageId);
        if (!entry) continue;
        if (body.action === "spam") entry.folder = "SPAM";
        if (body.action === "notSpam" || body.action === "undoSpam") entry.folder = "INBOX";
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

function bulkBodies(mock: Mock) {
  return mock.requests
    .filter((request) => new URL(request.url()).pathname === "/api/emails/bulk")
    .map((request) => request.postDataJSON());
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

test("a phishing mail waits in Spam, says why, and Not spam moves it back", async ({ page }, testInfo) => {
  await page.goto("/");
  // Spam stays out of the Inbox.
  await expect(page.getByRole("link", { name: /Lunch on Friday/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /account has been limited/ })).toHaveCount(0);

  await page.getByRole("button", { name: "More folders" }).click();
  await page.getByRole("menuitem", { name: /Spam/ }).click();
  await expect(page.getByRole("heading", { name: "Spam", level: 1 })).toBeVisible();
  await page.getByRole("link", { name: /account has been limited/ }).click();

  const pane = page.getByRole("region", { name: "Message" });
  const note = pane.getByRole("note").filter({ hasText: "This message is in Spam" });
  await expect(note).toBeVisible();
  await expect(note.getByText("A link shows one site but goes to another")).toBeVisible();
  await expect(note.getByText("The sender's name is a well-known company, but the address isn't theirs")).toBeVisible();
  await expect(pane.getByRole("button", { name: "Report spam" })).toHaveCount(0);
  await expectAccessible(page);
  await capture(page, testInfo, "spam-note");

  await pane.getByRole("button", { name: "Not spam" }).click();
  await expect.poll(() => bulkBodies(mock).at(-1)).toEqual({
    targets: [{ messageId: phishId, accountId: hello }],
    action: "notSpam",
  });
  await expect(page.getByText("Moved to the Inbox. Mail like it will arrive there.")).toBeVisible();
  await expect(page.getByText("No spam")).toBeVisible();
});

test("report spam from the reading pane and the list, with undo", async ({ page }, testInfo) => {
  await page.goto(`/?message=${lunchId}&messageAccountId=${hello}`);
  const pane = page.getByRole("region", { name: "Message" });
  await expect(pane.getByRole("heading", { name: "Lunch on Friday?" })).toBeVisible();
  await pane.getByRole("button", { name: "Report spam" }).click();
  await expect.poll(() => bulkBodies(mock).at(-1)).toEqual({
    targets: [{ messageId: lunchId, accountId: hello }],
    action: "spam",
  });
  await expect(page.getByText("Moved to Spam", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(() => bulkBodies(mock).at(-1)?.action).toBe("undoSpam");
  await expect(page.getByRole("link", { name: /Lunch on Friday/ })).toBeVisible();

  // The list's bulk toolbar.
  await page.goto("/");
  await page.getByRole("checkbox", { name: /Lunch on Friday/ }).click();
  const toolbar = page.getByRole("toolbar", { name: "Actions for selected messages" });
  await toolbar.getByRole("button", { name: "Report spam" }).click();
  await expect.poll(() => bulkBodies(mock).at(-1)?.action).toBe("spam");
  await expect(page.getByRole("link", { name: /Lunch on Friday/ })).toHaveCount(0);
  await capture(page, testInfo, "reported");
});

test("a risky file asks before it downloads; an ordinary one doesn't", async ({ page }, testInfo) => {
  await page.goto(`/?message=${filesId}&messageAccountId=${hello}`);
  const files = page.getByRole("region", { name: "Attachments" });
  await expect(files.getByText("Not scanned: no virus scanner is set up")).toBeVisible();
  await expect(files.getByText("Could harm your device")).toBeVisible();
  // The ordinary file is a plain download link.
  await expect(files.getByRole("link", { name: "Download Invoice-November.pdf" })).toHaveAttribute(
    "href",
    `/api/attachments/${reportFile}`,
  );
  await expectAccessible(page);
  await capture(page, testInfo, "attachments");

  await files.getByRole("button", { name: "Download invoice.pdf.exe" }).click();
  const dialog = page.getByRole("alertdialog", { name: "Download a risky file?" });
  await expect(dialog.getByText("It is a program, which runs when opened.")).toBeVisible();
  await expect(dialog.getByText("Its name pretends to be another kind of file.")).toBeVisible();
  await expectAccessible(page);
  await capture(page, testInfo, "risky-dialog");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  expect(mock.requests.some((request) => request.url().includes(programFile))).toBe(false);

  await files.getByRole("button", { name: "Download invoice.pdf.exe" }).click();
  const accept = page.getByRole("link", { name: "I understand the risk, download" });
  await expect(accept).toHaveAttribute("href", `/api/attachments/${programFile}?risk=accepted`);
  const download = page.waitForEvent("download");
  await accept.click();
  await download;
  await expect.poll(() => mock.requests.some((request) => request.url().endsWith(`${programFile}?risk=accepted`))).toBe(true);
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
});
