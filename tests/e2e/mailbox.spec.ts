import AxeBuilder from "@axe-core/playwright";
import {
  expect,
  test,
  type Page,
  type Request,
  type Route,
  type TestInfo,
} from "@playwright/test";
import { mockLiveUpdates } from "./support/live-updates";
import { signIn } from "./support/session";

// The shell and mailbox, driven through the real pages with the JSON
// API mocked in the browser. Runs at desktop, tablet and two phone sizes.

const hello = "01984d40-67d0-7bd1-bb56-34c144230101";
const sales = "01984d40-67d0-7bd1-bb56-34c144230102";
const batDomain = "01984d40-67d0-7bd1-bb56-34c144230201";
const shopDomain = "01984d40-67d0-7bd1-bb56-34c144230202";
const firstId = "01984d40-67d0-7bd1-bb56-34c144230401";
const secondId = "01984d40-67d0-7bd1-bb56-34c144230402";
const sentId = "01984d40-67d0-7bd1-bb56-34c144230403";
const earlierId = "01984d40-67d0-7bd1-bb56-34c144230404";

type Item = {
  id: string;
  accountId: string;
  direction: string;
  subject: string;
  preview?: string;
  [field: string]: unknown;
};

function listItem(overrides: Record<string, unknown>): Item {
  return {
    id: "",
    subject: "",
    accountId: hello,
    direction: "inbound",
    toAddresses: ["hello@bat.example"],
    ccAddresses: [],
    bccAddresses: [],
    hasAttachments: false,
    isRead: true,
    labels: [],
    folder: "INBOX",
    threadId: "01984d40-67d0-7bd1-bb56-34c144230601",
    account: { emailAddress: "hello@bat.example", displayName: "Bat Labs" },
    delivery: null,
    ...overrides,
  } as Item;
}

const inbox = [
  listItem({
    id: firstId,
    fromAddress: "Ada Lovelace <ada@example.com>",
    subject: "The analytical engine notes",
    preview: "A calm update with enough detail for a useful preview.",
    hasAttachments: true,
    isRead: false,
    labels: ["Research"],
    createdAt: "2026-11-14T09:00:00.000Z",
  }),
  listItem({
    id: secondId,
    accountId: sales,
    fromAddress: "Grace Hopper <grace@example.com>",
    toAddresses: ["sales@shop.example"],
    subject: "Compiler check-in",
    preview: "The latest build is ready for review.",
    createdAt: "2026-11-13T16:00:00.000Z",
    account: { emailAddress: "sales@shop.example", displayName: null },
    threadId: "01984d40-67d0-7bd1-bb56-34c144230602",
  }),
];

const sent = [
  listItem({
    id: sentId,
    direction: "outbound",
    fromAddress: "hello@bat.example",
    toAddresses: ["Ada Lovelace <ada@example.com>"],
    subject: "Re: The analytical engine notes",
    preview: "Thanks, reading now.",
    folder: "SENT",
    createdAt: "2026-11-14T10:00:00.000Z",
    delivery: { id: "d1", status: "BOUNCED", lastErrorCode: "provider_x" },
  }),
];

function detail(id: string) {
  const base =
    [...inbox, ...sent].find((entry) => entry.id === id) ??
    listItem({
      id: earlierId,
      fromAddress: "hello@bat.example",
      direction: "outbound",
      subject: "Notes request",
      createdAt: "2026-11-12T08:00:00.000Z",
    });
  const { preview: _preview, ...rest } = base;
  void _preview;
  return {
    ...rest,
    textBody: `Plain text of ${String(base.subject)}: a calm update.`,
    htmlBody:
      '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'"></head><body><p>Private, sanitized message body.</p><a href="https://example.com/review" target="_blank" rel="noopener noreferrer nofollow">Review notes</a></body></html>',
    remoteContentBlocked: id === firstId,
    senderTrusted: false,
    canTrustSender: base.direction === "inbound",
    rfcMessageId: "<fixture@bat.example>",
    inReplyTo: null,
    references: [],
    headers: { "authentication-results": "fixture pass" },
    thread:
      id === firstId
        ? [
            {
              id: earlierId,
              accountId: hello,
              direction: "outbound",
              fromAddress: "hello@bat.example",
              subject: "Notes request",
              preview: "Could you send the notes?",
              isRead: true,
              createdAt: "2026-11-12T08:00:00.000Z",
              isCurrent: false,
            },
            {
              id: firstId,
              accountId: hello,
              direction: "inbound",
              fromAddress: "Ada Lovelace <ada@example.com>",
              subject: "The analytical engine notes",
              preview: "A calm update",
              isRead: true,
              createdAt: "2026-11-14T09:00:00.000Z",
              isCurrent: true,
            },
          ]
        : [],
    attachments:
      id === firstId
        ? [
            {
              id: "01984d40-67d0-7bd1-bb56-34c144230701",
              filename: "notes.pdf",
              contentType: "application/pdf",
              sizeBytes: 10240,
              scanStatus: "CLEAN",
              downloadable: true,
            },
            {
              id: "01984d40-67d0-7bd1-bb56-34c144230702",
              filename: "invoice.exe",
              contentType: "application/x-msdownload",
              sizeBytes: 2048,
              scanStatus: "INFECTED",
              downloadable: false,
            },
          ]
        : [],
  };
}

type Mock = {
  requests: Request[];
  bulkStatus: number;
  /** Per-call answers for bulk requests, used first: a status, or "drop" for no answer. */
  bulkPlan: Array<number | "drop" | "save-then-drop">;
  /** Delay for list requests of one folder, to keep it loading. */
  listDelay: { folder: string; ms: number } | null;
  /** "Many" messages the server has marked read. */
  readMany: Set<string>;
  bulkDelayMs: number;
  /** The "Many" label: a long paged list; `manyNewer` messages arrive on top. */
  manyNewer: number;
  /** Bumps the open message's server state (delivery state and thread). */
  detailVersion: number;
  /** "Many" messages the server has moved to Trash. */
  trashed: Set<string>;
};

const MANY = 120;
function manyItem(index: number, fresh = false) {
  const number = String(index).padStart(4, "0");
  return listItem({
    id: `01984d40-67d0-7bd1-bb56-${fresh ? "9" : "8"}${number.padStart(11, "0")}`,
    fromAddress: `Sender ${number} <s${number}@example.com>`,
    subject: `${fresh ? "New" : "Bulk"} message ${number}`,
    preview: "Paged fixture.",
    labels: ["Many"],
    createdAt: "2026-11-10T00:00:00.000Z",
  });
}

async function mockApi(page: Page): Promise<Mock> {
  const mock: Mock = {
    requests: [],
    bulkStatus: 200,
    bulkPlan: [],
    bulkDelayMs: 0,
    manyNewer: 0,
    detailVersion: 0,
    trashed: new Set(),
    listDelay: null,
    readMany: new Set(),
  };
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    mock.requests.push(request);
    const url = new URL(request.url());
    const path = url.pathname;
    if (path === "/api/accounts") {
      return json(route, {
        data: [
          { id: hello, emailAddress: "hello@bat.example", displayName: "Bat Labs", isActive: true, domainId: batDomain },
          { id: sales, emailAddress: "sales@shop.example", displayName: null, isActive: true, domainId: shopDomain },
        ],
      });
    }
    if (path === "/api/mailbox/summary") {
      return json(route, {
        data: {
          folders: { INBOX: 2, SENT: 1, TRASH: 2 },
          unread: 1,
          drafts: 1,
          unreadByAccount: { [hello]: 1 },
          labels: ["Build", "Research"],
        },
      });
    }
    if (path === "/api/emails" && request.method() === "GET" && url.searchParams.get("label") === "Many") {
      const all = [
        ...Array.from({ length: mock.manyNewer }, (_, index) => manyItem(mock.manyNewer - index, true)),
        ...Array.from({ length: MANY }, (_, index) => manyItem(index)),
      ].filter((entry) => !mock.trashed.has(entry.id));
      const offset = Number(url.searchParams.get("cursor") ?? 0);
      const data = all
        .slice(offset, offset + 50)
        .map((entry) => (mock.readMany.has(entry.id) ? { ...entry, isRead: true } : { ...entry, isRead: false }));
      const hasMore = offset + 50 < all.length;
      return json(route, {
        data,
        pagination: { limit: 50, total: all.length, hasMore, nextCursor: hasMore ? String(offset + 50) : null },
      });
    }
    if (path === "/api/emails" && request.method() === "GET") {
      if (mock.listDelay && url.searchParams.get("folder") === mock.listDelay.folder) {
        await new Promise((resolve) => setTimeout(resolve, mock.listDelay!.ms));
      }
      const folder = url.searchParams.get("folder");
      const search = url.searchParams.get("search")?.toLowerCase();
      const accountId = url.searchParams.get("accountId");
      let data: unknown[] =
        folder === "SENT" ? sent : folder === "TRASH" ? inbox.map((entry) => ({ ...entry, folder: "TRASH" })) : inbox;
      if (search) {
        data = (data as typeof inbox).filter((entry) =>
          String(entry.subject).toLowerCase().includes(search),
        );
      }
      if (accountId) {
        data = (data as typeof inbox).filter((entry) => entry.accountId === accountId);
      }
      return json(route, {
        data,
        pagination: { limit: 50, total: data.length, hasMore: false, nextCursor: null },
      });
    }
    const messageMatch = path.match(/^\/api\/emails\/([0-9a-f-]{36})$/);
    if (messageMatch) {
      const data = detail(messageMatch[1]) as ReturnType<typeof detail> & {
        delivery: unknown;
      };
      if (mock.detailVersion > 0 && messageMatch[1] === sentId) {
        data.delivery = { id: "d1", status: "DELIVERED", lastErrorCode: null };
      }
      if (mock.detailVersion > 0 && messageMatch[1] === firstId) {
        data.thread = [
          ...data.thread,
          {
            id: "01984d40-67d0-7bd1-bb56-34c144230405",
            accountId: hello,
            direction: "inbound",
            fromAddress: "Ada Lovelace <ada@example.com>",
            subject: "One more thing",
            preview: "A late follow-up arrived.",
            isRead: false,
            createdAt: "2026-11-14T11:00:00.000Z",
            isCurrent: false,
          },
        ];
      }
      return json(route, { data });
    }
    if (path === "/api/emails/bulk") {
      if (mock.bulkDelayMs) await new Promise((resolve) => setTimeout(resolve, mock.bulkDelayMs));
      const planned = mock.bulkPlan.shift();
      if (planned === "drop") return route.abort("connectionreset");
      const status = planned === "save-then-drop" ? 200 : (planned ?? mock.bulkStatus);
      if (status === 200) {
        const body = request.postDataJSON() as {
          action: string;
          targets: Array<{ messageId: string }>;
        };
        for (const target of body.targets) {
          if (body.action === "delete") mock.trashed.add(target.messageId);
          if (body.action === "restore") mock.trashed.delete(target.messageId);
          if (body.action === "markRead") mock.readMany.add(target.messageId);
          if (body.action === "markUnread") mock.readMany.delete(target.messageId);
        }
      }
      // The server saved it, but the answer never arrives.
      if (planned === "save-then-drop") return route.abort("connectionreset");
      return status === 200
        ? json(route, { success: true, affected: 1 })
        : json(route, { error: "Internal server error" }, status);
    }
    if (path === "/api/emails/bulk/all") {
      // Every "Many" message, loaded or not, changes on the server.
      return json(route, { success: true, matched: MANY, affected: MANY, remaining: false });
    }
    if (path === "/api/mailbox/purge") return json(route, { queued: true, affected: 2 }, 202);
    if (path === "/api/mailbox/reconcile") return json(route, { queued: 2 }, 202);
    if (path === "/api/trusted-senders") return json(route, { success: true, created: true }, 201);
    if (path === "/api/drafts" && request.method() === "POST") {
      const body = request.postDataJSON() as { accountId: string; mode: string };
      return json(
        route,
        {
          data: {
            id: "01984d40-67d0-7bd1-bb56-34c144230599",
            accountId: body.accountId,
            revision: 1,
            status: "ACTIVE",
            subject: body.mode === "forward" ? "Fwd: The analytical engine notes" : "Re: The analytical engine notes",
            textBody: null,
            htmlBody: null,
            recipients: [],
            attachments: [],
          },
        },
        201,
      );
    }
    if (path.startsWith("/api/drafts/")) return json(route, { success: true });
    if (path === "/api/drafts") {
      return json(route, {
        data: [
          {
            id: "01984d40-67d0-7bd1-bb56-34c144230501",
            accountId: hello,
            subject: "Saved thought",
            textBody: "A recoverable draft.",
            revision: 2,
            status: "ACTIVE",
            updatedAt: "2026-11-14T01:00:00.000Z",
            account: { emailAddress: "hello@bat.example", displayName: "Bat Labs" },
            recipients: [{ type: "TO", address: "reader@example.com", ordinal: 0 }],
          },
        ],
      });
    }
    return json(route, { data: {} });
  });
  return mock;
}

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

const isPhone = (testInfo: TestInfo) => testInfo.project.name.startsWith("phone");

async function expectAccessible(page: Page) {
  // Let entering toasts and dialogs finish animating first.
  await page.waitForTimeout(500);
  const results = await new AxeBuilder({ page })
    // The sanitized message frame is mail content, not the app's own UI.
    .exclude('iframe[title="Message content"]')
    .analyze();
  expect(
    results.violations.filter((violation) =>
      ["serious", "critical"].includes(violation.impact ?? ""),
    ),
  ).toEqual([]);
}

/** Screenshots for a visual check: E2E_CAPTURE_DIR=<dir> npm run test:e2e. */
async function capture(page: Page, testInfo: TestInfo, name: string) {
  const directory = process.env.E2E_CAPTURE_DIR;
  if (!directory) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${directory}/${testInfo.project.name}-${name}.png` });
}

function bulkBodies(mock: Mock) {
  return mock.requests
    .filter((request) => new URL(request.url()).pathname === "/api/emails/bulk")
    .map((request) => request.postDataJSON());
}

async function openSidebarOnPhone(page: Page, testInfo: TestInfo) {
  if (!isPhone(testInfo)) return;
  await page.getByRole("button", { name: "Show or hide navigation" }).click();
}

let mock: Mock;
let livePing: () => Promise<void>;

test.beforeEach(async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!);
  mock = await mockApi(page);
  // Signing out goes to the real server, so the session really ends.
  await page.route("**/api/session", (route) => route.continue());
  livePing = await mockLiveUpdates(page);
});

test("reads a message safely in the reading pane", async ({ page }, testInfo) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Inbox", level: 1 })).toBeVisible();
  await expect(page.getByText("All addresses")).toBeVisible();

  // Unread is bold sender and subject, not colour alone.
  const unread = page.locator("li[data-unread]");
  const read = page.locator("li:not([data-unread])").filter({ hasText: "Compiler check-in" });
  const weight = (row: typeof unread, part: string) =>
    row.locator(`[data-part=${part}]`).evaluate((element) => Number(getComputedStyle(element).fontWeight));
  expect(await weight(unread, "person")).toBeGreaterThanOrEqual(700);
  expect(await weight(unread, "subject")).toBeGreaterThanOrEqual(700);
  expect(await weight(read, "person")).toBeLessThan(500);
  await expectAccessible(page);
  await capture(page, testInfo, "list");

  await page.getByRole("link", { name: /The analytical engine notes/ }).click();
  await expect(page).toHaveURL(new RegExp(`message=${firstId}&messageAccountId=${hello}`));
  const pane = page.getByRole("region", { name: "Message" });
  await expect(pane.getByRole("heading", { name: "The analytical engine notes" })).toBeVisible();
  if (isPhone(testInfo)) {
    // One pane at a time on a phone.
    await expect(page.getByRole("heading", { name: "Inbox", level: 1 })).toBeHidden();
  }
  await expect(pane.getByText("Delivered to hello@bat.example")).toBeVisible();
  await expect(pane.getByText("Pictures and remote content are blocked.")).toBeVisible();

  const frame = pane.locator('iframe[title="Message content"]');
  await expect(frame).toHaveAttribute("sandbox", "allow-popups allow-popups-to-escape-sandbox");
  await expect(frame).toHaveAttribute("referrerpolicy", "no-referrer");
  await expect(
    page.frameLocator('iframe[title="Message content"]').getByRole("link", { name: "Review notes" }),
  ).toHaveAttribute("rel", /noopener noreferrer/);

  // Attachments show their safety state; an infected file can't be downloaded.
  await expect(pane.getByText("notes.pdf")).toBeVisible();
  await expect(pane.getByRole("link", { name: "Download notes.pdf" })).toHaveAttribute(
    "href",
    "/api/attachments/01984d40-67d0-7bd1-bb56-34c144230701",
  );
  await expect(pane.getByText("Blocked: a virus was found")).toBeVisible();
  await expect(pane.getByRole("link", { name: "Download invoice.exe" })).toHaveCount(0);

  await capture(page, testInfo, "message");
  await pane.getByRole("radio", { name: "Plain text" }).click();
  await expect(pane.getByText(/Plain text of The analytical engine notes/)).toBeVisible();
  await expectAccessible(page);

  await pane.getByRole("button", { name: "Back to the list" }).first().click();
  await expect(page).not.toHaveURL(/message=/);
  await expect(page.getByRole("heading", { name: "Inbox", level: 1 })).toBeVisible();
});

test("shows a thread with earlier messages collapsed", async ({ page }) => {
  await page.goto(`/?message=${firstId}&messageAccountId=${hello}`);
  const pane = page.getByRole("region", { name: "Message" });
  await expect(pane.getByText("2 messages in this conversation")).toBeVisible();
  const earlier = pane.getByRole("list", { name: "Earlier messages" });
  await expect(earlier.getByText("Could you send the notes?")).toBeVisible();
  const loadEarlier = page.waitForRequest((request) => request.url().includes(`/api/emails/${earlierId}`));
  await earlier.getByRole("button", { name: /^You/ }).click();
  await loadEarlier;
  await expect(earlier.getByText("Plain text of Notes request: a calm update.").or(
    earlier.locator('iframe[title="Message content"]'),
  )).toBeVisible();
});

test("remote content loads once, or always for a trusted sender", async ({ page }) => {
  await page.goto(`/?message=${firstId}&messageAccountId=${hello}`);
  const pane = page.getByRole("region", { name: "Message" });
  const once = page.waitForRequest((request) => request.url().includes("remoteContent=allow"));
  await pane.getByRole("button", { name: "Load", exact: true }).click();
  await once;

  await page.goto(`/?message=${firstId}&messageAccountId=${hello}`);
  const trust = page.waitForRequest((request) => request.url().endsWith("/api/trusted-senders"));
  await pane.getByRole("button", { name: "Always load from this sender" }).click();
  // The browser sends only references; the server reads the sender itself.
  expect((await trust).postDataJSON()).toEqual({ messageId: firstId, accountId: hello });
  await expect(page.getByText("Pictures from this sender will load from now on")).toBeVisible();
});

test("Trash and restore from the list, with undo and rollback", async ({ page }) => {
  await page.goto("/");
  const row = page.locator("li").filter({ hasText: "Compiler check-in" });
  await row.getByRole("checkbox").click();
  await expect(page.getByText("1 selected")).toBeVisible();
  await page.getByRole("toolbar", { name: "Actions for selected messages" })
    .getByRole("button", { name: "Move to Trash" })
    .click();
  await expect(row).toHaveCount(0);
  await expect(page.getByText("Moved to Trash")).toBeVisible();
  expect(bulkBodies(mock).at(-1)).toEqual({
    targets: [{ messageId: secondId, accountId: sales }],
    action: "delete",
  });

  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByText("Message restored")).toBeVisible();
  expect(bulkBodies(mock).at(-1)).toMatchObject({ action: "restore" });

  // A refused change rolls back and says so.
  mock.bulkStatus = 500;
  const first = page.locator("li").filter({ hasText: "The analytical engine notes" });
  await first.getByRole("checkbox").click();
  await page.getByRole("toolbar", { name: "Actions for selected messages" })
    .getByRole("button", { name: "Move to Trash" })
    .click();
  await expect(page.getByText("That change didn't go through, so nothing changed. Try again.")).toBeVisible();
  await expect(first).toBeVisible();
});

test("Trash folder restores, and Empty Trash needs a separate confirmation", async ({ page }) => {
  await page.goto("/?folder=TRASH");
  await expect(page.getByRole("heading", { name: "Trash", level: 1 })).toBeVisible();
  const row = page.locator("li").filter({ hasText: "Compiler check-in" });
  await row.getByRole("checkbox").click();
  await page.getByRole("toolbar", { name: "Actions for selected messages" })
    .getByRole("button", { name: "Restore" })
    .click();
  await expect(row).toHaveCount(0);
  expect(bulkBodies(mock).at(-1)).toMatchObject({ action: "restore" });

  await page.getByRole("button", { name: "Empty Trash" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog.getByText(/All 2 messages in Trash will be deleted permanently/)).toBeVisible();
  await expectAccessible(page);
  const purge = page.waitForRequest((request) => request.url().endsWith("/api/mailbox/purge"));
  await dialog.getByRole("button", { name: "Delete permanently" }).click();
  expect((await purge).postDataJSON()).toEqual({ scope: "all", confirmation: "EMPTY TRASH" });
  await expect(page.getByText("2 messages deleted permanently")).toBeVisible();
});

test("search keeps the scope visible and searches the server", async ({ page }, testInfo) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Inbox", level: 1 })).toBeVisible();
  if (isPhone(testInfo)) {
    await page.getByRole("searchbox", { name: "Search mail" }).click();
  } else {
    await page.locator("body").press("/");
    await expect(page.getByRole("searchbox", { name: "Search mail" })).toBeFocused();
  }
  const listRequest = page.waitForRequest(
    (request) => new URL(request.url()).pathname === "/api/emails" && request.url().includes("search=engine"),
  );
  await page.getByRole("searchbox", { name: "Search mail" }).fill("engine");
  await page.getByRole("searchbox", { name: "Search mail" }).press("Enter");
  await listRequest;
  await expect(page).toHaveURL(/search=engine/);
  await expect(page.getByText("Results for “engine”")).toBeVisible();
  await expect(page.getByRole("link", { name: /The analytical engine notes/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /Compiler check-in/ })).toHaveCount(0);

  await page.getByRole("button", { name: "Clear search" }).last().click();
  await expect(page).not.toHaveURL(/search=/);
});

test("the installed app's Search shortcut opens with the search field ready", async ({ page, baseURL }) => {
  await page.goto("/?focus=search");
  await expect(page.getByRole("heading", { name: "Inbox", level: 1 })).toBeVisible();
  await expect(page.getByRole("searchbox", { name: "Search mail" })).toBeFocused();
  await expect(page).toHaveURL(new URL("/", baseURL).toString());
  // Other parts of the address stay.
  await page.goto("/?folder=SENT&focus=search");
  await expect(page.getByRole("searchbox", { name: "Search mail" })).toBeFocused();
  await expect(page).toHaveURL(new URL("/?folder=SENT", baseURL).toString());
});

test("sidebar scopes to one address and shows unread counts", async ({ page }, testInfo) => {
  await page.goto("/");
  // The folders are tabs over the list; the sidebar holds addresses and labels.
  await expect(
    page.getByRole("navigation", { name: "Folders" }).getByRole("link", { name: /Inbox.*1 unread/ }),
  ).toBeVisible();
  await openSidebarOnPhone(page, testInfo);
  const nav = isPhone(testInfo) ? page.getByRole("dialog") : page.locator('[data-slot="sidebar"]').first();
  await capture(page, testInfo, "sidebar");
  await expect(nav.getByRole("link", { name: "Research" })).toBeVisible();
  await expect(nav.getByRole("link", { name: /bat\.example/ }).first()).toBeVisible();
  const scoped = page.waitForRequest(
    (request) => new URL(request.url()).pathname === "/api/emails" && request.url().includes(`accountId=${sales}`),
  );
  await nav.getByRole("link", { name: /sales@shop\.example/ }).click();
  await scoped;
  await expect(page.locator("header").getByText("sales@shop.example")).toBeVisible();
  await expect(page.getByRole("link", { name: /The analytical engine notes/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Show all addresses" }).click();
  await expect(page).not.toHaveURL(/accountId=/);
});

test("sent mail shows its delivery state in plain words", async ({ page }, testInfo) => {
  await page.goto(`/?folder=SENT&message=${sentId}&messageAccountId=${hello}`);
  const pane = page.getByRole("region", { name: "Message" });
  await expect(pane.getByText("Bounced", { exact: true })).toBeVisible();
  await expect(pane.getByText("The recipient's address doesn't accept mail.")).toBeVisible();
  // No technical identifiers from the provider.
  await expect(pane.getByText("provider_x")).toHaveCount(0);
  if (isPhone(testInfo)) {
    await pane.getByRole("button", { name: "Back to the list" }).first().click();
  }
  // In the list, sent mail names its recipient and flags the failure.
  const row = page.getByRole("link", { name: /To Ada Lovelace/ });
  await expect(row).toBeVisible();
  await expect(row.getByLabel("Not delivered")).toBeVisible();
});

test("drafts list opens a draft", async ({ page }) => {
  await page.goto("/?view=drafts");
  await expect(page.getByRole("heading", { name: "Drafts", level: 1 })).toBeVisible();
  await expect(page.getByRole("link", { name: /Saved thought/ })).toHaveAttribute(
    "href",
    "/compose?draft=01984d40-67d0-7bd1-bb56-34c144230501",
  );
});

test("keyboard: j/k, open, select, mark read, commands and help", async ({ page }, testInfo) => {
  test.skip(isPhone(testInfo), "Keyboard shortcuts are for physical keyboards");
  await page.goto("/");
  await expect(page.getByRole("link", { name: /The analytical engine notes/ })).toBeVisible();
  const body = page.locator("body");
  await body.press("j");
  await body.press("j");
  await body.press("k");
  await body.press("x");
  await expect(page.getByText("1 selected")).toBeVisible();
  await body.press("Shift+I");
  await expect.poll(() => bulkBodies(mock).at(-1)).toEqual({
    targets: [{ messageId: firstId, accountId: hello }],
    action: "markRead",
  });
  await body.press("o");
  await expect(page).toHaveURL(new RegExp(`message=${firstId}`));
  await body.press("u");
  await expect(page).not.toHaveURL(/message=/);

  await body.press("?");
  const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(help.getByText("Mark as unread")).toBeVisible();
  await expectAccessible(page);
  await help.press("Escape");

  await body.press("ControlOrMeta+k");
  const commands = page.getByRole("dialog", { name: "Commands" });
  await commands.getByRole("combobox").fill("sent");
  await commands.getByRole("option", { name: "Sent" }).click();
  await expect(page).toHaveURL(/folder=SENT/);
  await expect(page.getByRole("heading", { name: "Sent", level: 1 })).toBeVisible();

  // Shortcuts stay off while typing.
  await page.getByRole("searchbox", { name: "Search mail" }).fill("c");
  await expect(page).toHaveURL(/folder=SENT/);
});

test("theme and density switch from the account menu", async ({ page }, testInfo) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name: "Theme" }).click();
  await page.getByRole("menuitemradio", { name: "Dark" }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await expect(page.getByRole("link", { name: /The analytical engine notes/ })).toBeVisible();
  await expectAccessible(page);
  await capture(page, testInfo, "dark");

  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name: "Message list" }).click();
  await page.getByRole("menuitemradio", { name: "Compact" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-density", "compact");
});

test("signing out leaves no cache, offline data or badge behind", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(async () => {
    await caches.open("batmail-static-test").then((cache) => cache.put("/probe", new Response("x")));
    await new Promise<void>((resolve) => {
      const open = indexedDB.open("batmail-offline");
      open.onsuccess = () => {
        open.result.close();
        resolve();
      };
    });
  });
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  // Signing out wipes the device first, which can take a moment.
  await expect(page).toHaveURL(/\/sign-in/, { timeout: 20_000 });
  const leftovers = await page.evaluate(async () => ({
    caches: await caches.keys(),
    databases: (await indexedDB.databases()).map((database) => database.name),
  }));
  expect(leftovers.caches).toEqual([]);
  expect(leftovers.databases).not.toContain("batmail-offline");
});

// Regressions.

test("a late refusal never rewrites another folder", async ({ page }) => {
  mock.bulkPlan = [500];
  mock.bulkDelayMs = 1500;
  await page.goto("/");
  const row = page.locator("li").filter({ hasText: "Compiler check-in" });
  await row.getByRole("checkbox").click();
  await page.getByRole("toolbar", { name: "Actions for selected messages" })
    .getByRole("button", { name: "Move to Trash" })
    .click();
  // Move to Sent inside the app while the change is still pending.
  await page.getByRole("navigation", { name: "Folders" }).getByRole("link", { name: "Sent", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Sent", level: 1 })).toBeVisible();
  await expect(page.getByText("That change didn't go through, so nothing changed. Try again.")).toBeVisible();
  await expect(page.getByRole("link", { name: /To Ada Lovelace/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /Compiler check-in/ })).toHaveCount(0);
});

test("a partly saved batch says so and offers Undo for what was saved", async ({ page }, testInfo) => {
  test.skip(isPhone(testInfo), "One viewport is enough for the batch logic");
  mock.bulkPlan = [200, 500];
  await page.goto("/?label=Many");
  await expect(page.getByRole("link", { name: /Bulk message 0000/ })).toBeVisible();
  // Load a second and third page so more than 100 messages are on screen.
  const list = page.locator("section[aria-labelledby=mailbox-title] div.overflow-y-auto");
  for (const id of ["0060", "0110"]) {
    await list.evaluate((element) => element.scrollTo(0, element.scrollHeight));
    await expect(page.getByRole("link", { name: new RegExp(`Bulk message ${id}`) })).toBeAttached();
  }
  await page.getByRole("checkbox", { name: "Select all loaded messages" }).click();
  await expect(page.getByText("120 selected")).toBeVisible();
  await page.getByRole("toolbar", { name: "Actions for selected messages" })
    .getByRole("button", { name: "Move to Trash" })
    .click();
  await expect(page.getByText("100 of 120 changed. The rest didn't go through, so try them again.")).toBeVisible();
  // The 20 that failed are back; the 100 that saved stay gone.
  await expect(page.getByRole("link", { name: /Bulk message 0119/ })).toBeAttached();
  await expect(page.getByRole("link", { name: /Bulk message 0000/ })).toHaveCount(0);
  const bodies = bulkBodies(mock);
  expect(bodies).toHaveLength(2);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(() => bulkBodies(mock).at(-1)?.targets.length).toBe(100);
  expect(bulkBodies(mock).at(-1)).toMatchObject({ action: "restore" });
});

test("a lost answer is not reported as nothing changed", async ({ page }) => {
  mock.bulkPlan = ["drop"];
  await page.goto("/");
  const row = page.locator("li").filter({ hasText: "The analytical engine notes" });
  await row.getByRole("checkbox").click();
  await page.getByRole("toolbar", { name: "Actions for selected messages" })
    .getByRole("button", { name: "Mark as read" })
    .click();
  await expect(page.getByText("We couldn't confirm that change. The list now shows what's saved.")).toBeVisible();
});

test("a refused label change is undone in the reading pane too", async ({ page }) => {
  mock.bulkPlan = [500];
  await page.goto(`/?message=${firstId}&messageAccountId=${hello}`);
  const pane = page.getByRole("region", { name: "Message" });
  await expect(pane.getByRole("heading", { name: "The analytical engine notes" })).toBeVisible();
  await pane.getByRole("button", { name: "Labels" }).click();
  await page.getByRole("menuitemcheckbox", { name: "Build" }).click();
  await expect(page.getByText("That change didn't go through, so nothing changed. Try again.")).toBeVisible();
  await expect(pane.locator("[data-slot=badge]").filter({ hasText: "Build" })).toHaveCount(0);
  await pane.getByRole("button", { name: "Labels" }).click();
  await expect(page.getByRole("menuitemcheckbox", { name: "Build" })).toHaveAttribute("aria-checked", "false");
});

test("live updates keep the place, older pages and the selection", async ({ page }, testInfo) => {
  test.skip(isPhone(testInfo), "One viewport is enough for the merge logic");
  await page.goto("/?label=Many");
  const list = page.locator("section[aria-labelledby=mailbox-title] div.overflow-y-auto");
  await expect(page.getByRole("link", { name: /Bulk message 0000/ })).toBeVisible();
  await list.evaluate((element) => element.scrollTo(0, element.scrollHeight));
  await expect(page.getByRole("link", { name: /Bulk message 0060/ })).toBeAttached();

  const target = page.locator("li").filter({ hasText: "Bulk message 0040" });
  await target.scrollIntoViewIfNeeded();
  await list.evaluate((element) => element.scrollBy(0, 37));
  await target.getByRole("checkbox").click();
  const offset = () =>
    target.evaluate((row) => row.getBoundingClientRect().top - row.parentElement!.parentElement!.getBoundingClientRect().top);
  const before = await offset();

  // 60 newer messages: more than a page, none of them on screen yet.
  mock.manyNewer = 60;
  await livePing();
  await expect(page.getByRole("link", { name: /New message 0060/ })).toBeAttached();
  await expect(page.getByText("1 selected")).toBeVisible();
  await expect(target.getByRole("checkbox")).toBeChecked();
  expect(Math.abs((await offset()) - before)).toBeLessThanOrEqual(1);
  // Older loaded mail is still there, and the newest arrival is at the top.
  await expect(page.getByRole("link", { name: /Bulk message 0060/ })).toBeAttached();
  await expect(page.locator("li[data-key]").first()).toContainText("New message 0060");
});

test("the open message follows changes on the server", async ({ page }) => {
  await page.goto(`/?message=${firstId}&messageAccountId=${hello}`);
  const pane = page.getByRole("region", { name: "Message" });
  await expect(pane.getByText("2 messages in this conversation")).toBeVisible();
  const remote = page.waitForRequest((request) => request.url().includes("remoteContent=allow"));
  await pane.getByRole("button", { name: "Load", exact: true }).click();
  await remote;

  mock.detailVersion = 1;
  const refetch = page.waitForRequest(
    (request) => request.url().includes(`/api/emails/${firstId}`) && request.url().includes("remoteContent=allow"),
  );
  await livePing();
  // Same remote-content choice, and the new reply shows up in the thread.
  await refetch;
  await expect(pane.getByText("3 messages in this conversation")).toBeVisible();
  await expect(pane.getByText("A late follow-up arrived.")).toBeVisible();

  await page.goto(`/?folder=SENT&message=${sentId}&messageAccountId=${hello}`);
  await expect(pane.getByText("Delivered", { exact: true })).toBeVisible();
});

// More regressions.

async function loadAllMany(page: Page) {
  await page.goto("/?label=Many");
  const list = page.locator("section[aria-labelledby=mailbox-title] div.overflow-y-auto");
  await expect(page.getByRole("link", { name: /Bulk message 0000/ })).toBeVisible();
  for (const id of ["0060", "0110"]) {
    await list.evaluate((element) => element.scrollTo(0, element.scrollHeight));
    await expect(page.getByRole("link", { name: new RegExp(`Bulk message ${id}`) })).toBeAttached();
  }
  return list;
}

test("a late failure never cancels the next folder's load", async ({ page }) => {
  mock.bulkPlan = [500];
  mock.bulkDelayMs = 800;
  mock.listDelay = { folder: "SENT", ms: 2000 };
  await page.goto("/");
  const row = page.locator("li").filter({ hasText: "Compiler check-in" });
  await row.getByRole("checkbox").click();
  await page.getByRole("toolbar", { name: "Actions for selected messages" })
    .getByRole("button", { name: "Move to Trash" })
    .click();
  await page.getByRole("navigation", { name: "Folders" }).getByRole("link", { name: "Sent", exact: true }).click();
  // The change fails while Sent is still loading; Sent still finishes.
  await expect(page.getByText("That change didn't go through, so nothing changed. Try again.")).toBeVisible();
  await expect(page.getByRole("link", { name: /To Ada Lovelace/ })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole("link", { name: /Compiler check-in/ })).toHaveCount(0);
});

test("an answer lost after saving is reconciled on every loaded page", async ({ page }, testInfo) => {
  test.skip(isPhone(testInfo), "One viewport is enough for the batch logic");
  mock.bulkPlan = [200, "save-then-drop"];
  await loadAllMany(page);
  await page.getByRole("checkbox", { name: "Select all loaded messages" }).click();
  await page.getByRole("toolbar", { name: "Actions for selected messages" })
    .getByRole("button", { name: "Mark as read" })
    .click();
  await expect(page.getByText("We couldn't confirm that change. The list now shows what's saved.")).toBeVisible();
  // All 120 were saved on the server, so all 120 show as read, beyond page one too.
  await expect(page.locator("li[data-key]")).toHaveCount(120);
  await expect(page.locator("li[data-unread]")).toHaveCount(0);
});

test("Undo stays for the part of a Trash batch known to be saved", async ({ page }, testInfo) => {
  test.skip(isPhone(testInfo), "One viewport is enough for the batch logic");
  mock.bulkPlan = [200, "drop"];
  await loadAllMany(page);
  await page.getByRole("checkbox", { name: "Select all loaded messages" }).click();
  await page.getByRole("toolbar", { name: "Actions for selected messages" })
    .getByRole("button", { name: "Move to Trash" })
    .click();
  await expect(page.getByText("We couldn't confirm that change. The list now shows what's saved.")).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(() => bulkBodies(mock).at(-1)).toMatchObject({ action: "restore" });
  expect(bulkBodies(mock).at(-1).targets).toHaveLength(100);
});

test("hundreds of arrivals keep the loaded list, its place and the selection", async ({ page }, testInfo) => {
  test.skip(isPhone(testInfo), "One viewport is enough for the merge logic");
  const list = await loadAllMany(page);
  const target = page.locator("li").filter({ hasText: "Bulk message 0040" });
  await target.scrollIntoViewIfNeeded();
  await target.getByRole("checkbox").click();
  const offset = () =>
    target.evaluate((row) => row.getBoundingClientRect().top - row.parentElement!.parentElement!.getBoundingClientRect().top);
  const before = await offset();

  // 260 arrivals: more than five pages, still caught up and merged.
  mock.manyNewer = 260;
  await livePing();
  await expect(page.getByRole("link", { name: /New message 0260/ })).toBeAttached();
  await expect(target.getByRole("checkbox")).toBeChecked();
  expect(Math.abs((await offset()) - before)).toBeLessThanOrEqual(1);

  // Over a thousand: the list stays exactly as it is and offers the newest.
  mock.manyNewer = 1_400;
  await livePing();
  await expect(page.getByText("A lot of new mail has arrived.")).toBeVisible();
  await expect(target.getByRole("checkbox")).toBeChecked();
  expect(Math.abs((await offset()) - before)).toBeLessThanOrEqual(1);
  await expect(page.getByRole("link", { name: /New message 1400/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Show the newest" }).click();
  await expect(page.getByRole("link", { name: /New message 1400/ })).toBeVisible();
  void list;
});

test("a live refresh never re-reads mail marked unread", async ({ page }, testInfo) => {
  test.skip(isPhone(testInfo), "Uses the keyboard shortcut");
  await page.goto(`/?message=${firstId}&messageAccountId=${hello}`);
  const pane = page.getByRole("region", { name: "Message" });
  await expect(pane.getByRole("heading", { name: "The analytical engine notes" })).toBeVisible();
  await page.locator("body").press("Shift+U");
  await expect.poll(() => bulkBodies(mock).at(-1)).toMatchObject({ action: "markUnread" });
  const opens = () =>
    mock.requests.filter((request) => request.url().includes(`/api/emails/${firstId}?`));
  const before = opens().length;
  await livePing();
  await expect.poll(() => opens().length).toBeGreaterThan(before);
  // Every refetch after the ping is passive: it does not mark the message read.
  expect(opens().slice(before).every((request) => request.url().includes("passive=1"))).toBe(true);
});

test("an open sent message shows its new delivery state live", async ({ page }) => {
  await page.goto(`/?folder=SENT&message=${sentId}&messageAccountId=${hello}`);
  const pane = page.getByRole("region", { name: "Message" });
  await expect(pane.getByText("Bounced", { exact: true })).toBeVisible();
  mock.detailVersion = 1;
  await livePing();
  await expect(pane.getByText("Delivered", { exact: true })).toBeVisible();
});

test("all results: select beyond what's loaded, confirm a second time, and the server does the rest", async ({ page }, testInfo) => {
  test.skip(isPhone(testInfo), "One viewport is enough for the selection logic");
  await page.goto("/?label=Many");
  await expect(page.getByRole("link", { name: /Bulk message 0000/ })).toBeVisible();
  await page.getByRole("checkbox", { name: "Select all loaded messages" }).click();
  await expect(page.getByText("All 50 loaded messages are selected.")).toBeVisible();
  await page.getByRole("button", { name: "Select all 120 results" }).click();
  await expect(page.getByText("All 120 results are selected.")).toBeVisible();
  await expectAccessible(page);

  await page.getByRole("button", { name: "Archive" }).first().click();
  const confirm = page.getByRole("alertdialog", { name: "Change every result?" });
  await expect(confirm).toContainText("all 120 messages in this view");
  await expectAccessible(page);
  // Nothing changes before the second confirmation.
  expect(mock.requests.filter((request) => request.url().includes("/api/emails/bulk"))).toHaveLength(0);
  const sent = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/emails/bulk/all");
  await confirm.getByRole("button", { name: "Archive" }).click();
  expect((await sent).postDataJSON()).toMatchObject({
    list: { label: "Many", folder: null },
    action: "archive",
    confirmation: "ALL RESULTS",
  });
  await expect(page.getByText("120 messages changed")).toBeVisible();
  await expect(page.getByText(/selected/)).toHaveCount(0);
});

test("all results: Cancel keeps everything, and unticking one row drops back to the loaded selection", async ({ page }, testInfo) => {
  test.skip(isPhone(testInfo), "One viewport is enough for the selection logic");
  await page.goto("/?label=Many");
  await expect(page.getByRole("link", { name: /Bulk message 0000/ })).toBeVisible();
  await page.getByRole("checkbox", { name: "Select all loaded messages" }).click();
  await page.getByRole("button", { name: "Select all 120 results" }).click();
  await page.getByRole("button", { name: "Move to Trash" }).first().click();
  const confirm = page.getByRole("alertdialog", { name: "Change every result?" });
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toBeHidden();
  expect(mock.requests.filter((request) => request.url().includes("/api/emails/bulk"))).toHaveLength(0);

  await page.locator("li").filter({ hasText: "Bulk message 0003" }).getByRole("checkbox").click();
  await expect(page.getByText("49 selected")).toBeVisible();
  await expect(page.getByText("All 120 results are selected.")).toHaveCount(0);
});

/** A finger dragged sideways across a row, as touch pointer events. */
async function swipeRow(page: Page, subject: string, distance: number) {
  const row = page.locator("li[data-key]").filter({ hasText: subject }).locator("> div").last();
  const box = (await row.boundingBox())!;
  const y = box.y + box.height / 2;
  const startX = box.x + box.width / 2;
  const init = { pointerId: 7, pointerType: "touch", isPrimary: true, bubbles: true, clientY: y };
  await row.dispatchEvent("pointerdown", { ...init, clientX: startX });
  for (let step = 1; step <= 6; step += 1) {
    await row.dispatchEvent("pointermove", { ...init, clientX: startX + (distance * step) / 6 });
  }
  await row.dispatchEvent("pointerup", { ...init, clientX: startX + distance });
}

test("swipe a row to Archive or to Trash on a phone, never deleting for good", async ({ page }, testInfo) => {
  test.skip(!isPhone(testInfo), "Swiping is for touch screens");
  await page.goto("/");
  await expect(page.getByRole("link", { name: /The analytical engine notes/ })).toBeVisible();

  // A short drag does nothing.
  await swipeRow(page, "The analytical engine notes", 30);
  expect(bulkBodies(mock)).toHaveLength(0);
  await expect(page).not.toHaveURL(/message=/);

  // Toward the end of the line: Archive.
  await swipeRow(page, "The analytical engine notes", 220);
  await expect.poll(() => bulkBodies(mock).at(-1)).toEqual({
    targets: [{ messageId: firstId, accountId: hello }],
    action: "archive",
  });
  await expect(page.getByText("Archived")).toBeVisible();
  // The end of a swipe didn't open the message.
  await expect(page).not.toHaveURL(/message=/);

  // Toward the start: Trash, with Undo.
  await swipeRow(page, "Compiler check-in", -220);
  await expect.poll(() => bulkBodies(mock).at(-1)).toEqual({
    targets: [{ messageId: secondId, accountId: sales }],
    action: "delete",
  });
  const trashed = page.locator("[data-sonner-toast]").filter({ hasText: "Moved to Trash" });
  await expect(trashed.getByRole("button", { name: "Undo" })).toBeVisible();
  await expectAccessible(page);
});

test("in Trash a swipe can't delete anything", async ({ page }, testInfo) => {
  test.skip(!isPhone(testInfo), "Swiping is for touch screens");
  await page.goto("/?folder=TRASH");
  await expect(page.getByRole("link", { name: /The analytical engine notes/ })).toBeVisible();
  await swipeRow(page, "The analytical engine notes", -220);
  await swipeRow(page, "The analytical engine notes", 220);
  await page.waitForTimeout(300);
  expect(bulkBodies(mock)).toHaveLength(0);
});

test("labels: add one from the list, make a new one, and open a label's mail", async ({ page }, testInfo) => {
  await page.goto("/");
  const row = page.locator("li[data-key]").filter({ hasText: "Compiler check-in" });
  await expect(row).toBeVisible();
  await row.getByRole("checkbox").click();
  await page.getByRole("button", { name: "Labels" }).click();
  await page.getByRole("menuitemcheckbox", { name: "Build" }).click();
  await expect.poll(() => bulkBodies(mock).at(-1)).toEqual({
    targets: [{ messageId: secondId, accountId: sales }],
    action: "addLabel",
    label: "Build",
  });
  await expect(page.getByText("Label “Build” added")).toBeVisible();

  await page.getByRole("button", { name: "Labels" }).click();
  await page.getByRole("menuitem", { name: "New label…" }).click();
  const dialog = page.getByRole("dialog", { name: "New label" });
  await dialog.getByRole("textbox", { name: "Label name" }).fill("Receipts");
  await expectAccessible(page);
  await dialog.getByRole("button", { name: "Add label" }).click();
  await expect.poll(() => bulkBodies(mock).at(-1)?.label).toBe("Receipts");

  await openSidebarOnPhone(page, testInfo);
  await page.getByRole("link", { name: /Research/ }).first().click();
  await expect(page).toHaveURL(/label=Research/);
  await expect(page.getByRole("heading", { name: "Research", level: 1 })).toBeVisible();
});

test("keyboard: Enter opens, r, a and f write back, # moves to Trash, and the command menu opens from search", async ({ page }, testInfo) => {
  test.skip(isPhone(testInfo), "Keyboard shortcuts are for physical keyboards");
  await page.goto("/");
  await expect(page.getByRole("link", { name: /The analytical engine notes/ })).toBeVisible();
  const body = page.locator("body");
  await body.press("j");
  await body.press("Enter");
  await expect(page).toHaveURL(new RegExp(`message=${firstId}`));
  await expect(page.getByRole("region", { name: "Message" }).getByRole("heading", { name: "The analytical engine notes" })).toBeVisible();

  const drafts = () =>
    mock.requests
      .filter((request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/drafts")
      .map((request) => (request.postDataJSON() as { mode: string }).mode);
  for (const [key, mode] of [["r", "reply"], ["a", "replyAll"], ["f", "forward"]] as const) {
    await body.press(key);
    await expect.poll(drafts).toContain(mode);
    const composer = page.getByRole("dialog").last();
    await expect(composer).toBeVisible();
    await composer.getByRole("button", { name: "Close" }).first().click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  }

  await body.press("#");
  await expect.poll(() => bulkBodies(mock).at(-1)).toEqual({
    targets: [{ messageId: firstId, accountId: hello }],
    action: "delete",
  });

  const search = page.getByRole("searchbox", { name: "Search mail" });
  await search.focus();
  await search.press("ControlOrMeta+k");
  await expect(page.getByRole("dialog", { name: "Commands" })).toBeVisible();
});

test("on a phone, Escape closes the navigation sheet", async ({ page }, testInfo) => {
  test.skip(!isPhone(testInfo), "The navigation is a sheet only on phones");
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Inbox", level: 1 })).toBeVisible();
  await openSidebarOnPhone(page, testInfo);
  const sheet = page.getByRole("dialog");
  await expect(sheet).toBeVisible();
  // Focus starts on the first entry, which has a tooltip on the desktop rail only.
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
});

test("the sidebar stays collapsed after a reload", async ({ page, context }, testInfo) => {
  test.skip(isPhone(testInfo), "Phones open the navigation as a sheet");
  await page.goto("/");
  const sidebar = page.locator('[data-slot="sidebar"][data-state]');
  await expect(sidebar).toHaveAttribute("data-state", "expanded");
  const toggle = page.locator('[data-slot="sidebar"]').first().getByRole("button", { name: "Show or hide navigation" });
  await toggle.click();
  await expect(sidebar).toHaveAttribute("data-state", "collapsed");
  await expect
    .poll(async () => (await context.cookies()).find((cookie) => cookie.name === "sidebar_state")?.value)
    .toBe("false");
  await page.reload();
  await expect(page.getByRole("heading", { name: "Inbox", level: 1 })).toBeVisible();
  await expect(sidebar).toHaveAttribute("data-state", "collapsed");
  await toggle.click();
  await expect(sidebar).toHaveAttribute("data-state", "expanded");
});

test("the split between the list and the reading pane is remembered", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-macos", "The panes are resizable from 1280 px wide");
  await page.goto("/");
  const handle = page.getByRole("separator", { name: "Resize the message list" });
  await expect(handle).toBeVisible();
  const start = Number(await handle.getAttribute("aria-valuenow"));
  expect(start).toBeGreaterThanOrEqual(37);
  expect(start).toBeLessThanOrEqual(39);
  await handle.focus();
  for (let step = 0; step < 5; step += 1) await handle.press("ArrowRight");
  await expect.poll(async () => Number(await handle.getAttribute("aria-valuenow"))).toBeGreaterThan(start + 2);
  const resized = Number(await handle.getAttribute("aria-valuenow"));
  // Never wider than the limit.
  for (let step = 0; step < 40; step += 1) await handle.press("ArrowRight");
  await expect.poll(async () => Number(await handle.getAttribute("aria-valuenow"))).toBeLessThanOrEqual(60);
  for (let step = 0; step < 40; step += 1) await handle.press("ArrowLeft");
  await expect.poll(async () => Number(await handle.getAttribute("aria-valuenow"))).toBeGreaterThanOrEqual(25);
  for (let step = 0; step < 100 && Number(await handle.getAttribute("aria-valuenow")) < resized; step += 1) {
    await handle.press("ArrowRight");
  }
  const kept = Number(await handle.getAttribute("aria-valuenow"));
  await page.waitForTimeout(300);
  await page.reload();
  await expect(page.getByRole("separator", { name: "Resize the message list" })).toHaveAttribute(
    "aria-valuenow",
    String(kept),
  );
});

test("a long press on a row starts selecting, and a tap still opens", async ({ page }, testInfo) => {
  test.skip(!isPhone(testInfo), "Long press is for touch screens");
  await page.goto("/");
  const row = page.getByRole("link", { name: /The analytical engine notes/ });
  await expect(row).toBeVisible();
  const touch = { pointerType: "touch", isPrimary: true, button: 0, pointerId: 1 };
  // Shorter than the long press: nothing is selected.
  await row.dispatchEvent("pointerdown", touch);
  await page.waitForTimeout(200);
  await row.dispatchEvent("pointerup", touch);
  await expect(page.getByText("1 selected")).toHaveCount(0);
  // Held for the long press (500 ms): the row is selected, nothing opens.
  await row.dispatchEvent("pointerdown", touch);
  await page.waitForTimeout(700);
  await row.dispatchEvent("pointerup", touch);
  await row.dispatchEvent("click", { button: 0 });
  await expect(page.getByText("1 selected")).toBeVisible();
  await expect(page).not.toHaveURL(/message=/);
  // A tap now toggles the selection instead of opening.
  await row.click();
  await expect(page.getByText("1 selected")).toHaveCount(0);
});

test("a burst of live pings settles into one refetch", async ({ page }, testInfo) => {
  test.skip(isPhone(testInfo), "One viewport is enough for the timing");
  await page.goto("/");
  await expect(page.getByRole("link", { name: /The analytical engine notes/ })).toBeVisible();
  const lists = () =>
    mock.requests.filter((request) => request.method() === "GET" && new URL(request.url()).pathname === "/api/emails").length;
  await page.waitForTimeout(500);
  const before = lists();
  await livePing();
  // Nine more pings, a few milliseconds apart: still within the 250 ms settle.
  await page.evaluate(async () => {
    const send = (window as unknown as { __liveSend: (topic: string) => void }).__liveSend;
    for (let index = 0; index < 9; index += 1) {
      send("mailbox");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  });
  await expect.poll(lists).toBe(before + 1);
  await page.waitForTimeout(800);
  expect(lists()).toBe(before + 1);
});

test("a sign-out the server didn't take says you're still signed in", async ({ page }) => {
  await page.route("**/api/session", (route) =>
    route.request().method() === "DELETE"
      ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Unavailable" }) })
      : route.continue(),
  );
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Inbox", level: 1 })).toBeVisible();
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page.getByText("You're still signed in. Try again.")).toBeVisible({ timeout: 20_000 });
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("heading", { name: "Inbox", level: 1 })).toBeVisible();
});

test("the domain selector narrows the sidebar to one domain's addresses", async ({ page }, testInfo) => {
  await page.goto("/");
  await openSidebarOnPhone(page, testInfo);
  const nav = isPhone(testInfo) ? page.getByRole("dialog") : page.locator('[data-slot="sidebar"]').first();
  await expect(nav.getByRole("link", { name: /hello@bat\.example/ })).toBeVisible();
  await expect(nav.getByRole("link", { name: /sales@shop\.example/ })).toBeVisible();

  await nav.getByRole("button", { name: /^Domain: All mailboxes/ }).click();
  await page.getByRole("menuitemradio", { name: /shop\.example/ }).click();
  await expect(page).toHaveURL(new RegExp(`domainId=${shopDomain}`));
  if (isPhone(testInfo)) await openSidebarOnPhone(page, testInfo);
  const scoped = isPhone(testInfo) ? page.getByRole("dialog") : page.locator('[data-slot="sidebar"]').first();
  await expect(scoped.getByRole("button", { name: /^Domain: shop\.example/ })).toBeVisible();
  await expect(scoped.getByRole("link", { name: /sales@shop\.example/ })).toBeVisible();
  await expect(scoped.getByRole("link", { name: /hello@bat\.example/ })).toHaveCount(0);
  await expectAccessible(page);

  await scoped.getByRole("button", { name: /^Domain: shop\.example/ }).click();
  await page.getByRole("menuitemradio", { name: "All mailboxes" }).click();
  await expect(page).not.toHaveURL(/domainId=/);
});

test("folder tabs mark the current folder, and the rest are under More", async ({ page }) => {
  await page.goto("/");
  const tabs = page.getByRole("navigation", { name: "Folders" });
  await expect(tabs.getByRole("link", { name: /^Inbox/ })).toHaveAttribute("aria-current", "page");
  await expect(tabs.getByRole("link", { name: "Sent", exact: true })).toBeVisible();
  await expect(tabs.getByRole("link", { name: /^Drafts.*1 draft/ })).toBeVisible();

  // The indicator sits under the current tab, and moves with it.
  const indicator = tabs.locator('[data-slot="tab-indicator"]');
  const under = async (target: ReturnType<typeof tabs.getByRole>) => {
    const [line, tab] = await Promise.all([indicator.boundingBox(), target.boundingBox()]);
    return line !== null && tab !== null && line.x >= tab.x - 1 && line.x + line.width <= tab.x + tab.width + 1;
  };
  await expect.poll(() => under(tabs.getByRole("link", { name: /^Inbox/ }))).toBe(true);
  await tabs.getByRole("link", { name: "Sent", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Sent", level: 1 })).toBeVisible();
  await expect(tabs.getByRole("link", { name: "Sent", exact: true })).toHaveAttribute("aria-current", "page");
  await expect.poll(() => under(tabs.getByRole("link", { name: "Sent", exact: true }))).toBe(true);

  await tabs.getByRole("button", { name: "More folders" }).click();
  for (const name of ["Starred", "Archive", "Spam", "Trash"]) {
    await expect(page.getByRole("menuitem", { name: new RegExp(`^${name}`) })).toBeVisible();
  }
  await page.getByRole("menuitem", { name: /^Trash/ }).click();
  await expect(page.getByRole("heading", { name: "Trash", level: 1 })).toBeVisible();
  // The overflow tab names the folder it holds.
  const more = tabs.getByRole("button", { name: "Trash, more folders" });
  await expect(more).toBeVisible();
  await expect.poll(() => under(more)).toBe(true);
  await expectAccessible(page);
});

test("the sidebar footer opens the admin areas, with the rest under More", async ({ page }, testInfo) => {
  await page.goto("/");
  await openSidebarOnPhone(page, testInfo);
  const nav = isPhone(testInfo) ? page.getByRole("dialog") : page.locator('[data-slot="sidebar"]').first();
  const footer = nav.getByRole("group", { name: "Admin areas" });
  for (const name of ["Addresses", "Domains", "Providers", "Activity", "Settings"]) {
    await expect(footer.getByRole("link", { name, exact: true })).toBeVisible();
  }
  if (!isPhone(testInfo)) {
    await footer.getByRole("link", { name: "Domains", exact: true }).hover();
    await expect(page.getByRole("tooltip", { name: "Domains" })).toBeVisible();
  }

  await footer.getByRole("button", { name: "More admin areas" }).click();
  await expect(page.getByRole("menuitem", { name: "Routing" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Deliverability" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /^Workspaces/ })).toBeVisible();
  await page.getByRole("menuitem", { name: /^People/ }).click();
  const cloud = page.getByRole("dialog", { name: "Move to Cloud" });
  await expect(cloud).toBeVisible();
  await expectAccessible(page);
  await cloud.getByRole("button", { name: "Close" }).first().click();
  await expect(cloud).toBeHidden();

  // On a phone the navigation sheet is still open behind the dialog.
  await footer.getByRole("link", { name: "Domains", exact: true }).click();
  await expect(page).toHaveURL(/\/admin\/domains$/);
});
