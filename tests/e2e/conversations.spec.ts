import { expect, test, type Page, type Request, type Route, type TestInfo } from "@playwright/test";
import { expectNoAxeViolations } from "./support/axe";
import { mockLiveUpdates } from "./support/live-updates";
import { signIn } from "./support/session";

// Replies belong together: one entry per conversation in every folder, its
// messages in the reading pane, and changes that cover all of it or just one
// message. The JSON API is mocked over a small mailbox that really changes.

const hello = "01984d40-67d0-7bd1-bb56-34c144241101";
const domain = "01984d40-67d0-7bd1-bb56-34c144241201";
const notes = "01984d40-67d0-7bd1-bb56-34c144241601";
const lunch = "01984d40-67d0-7bd1-bb56-34c144241602";
const id = (number: number) => `01984d40-67d0-7bd1-bb56-34c1442414${String(number).padStart(2, "0")}`;
const [sentId, firstReplyId, secondReplyId, lunchId, lateId] = [1, 2, 3, 4, 5].map(id);

type Stored = {
  id: string;
  threadId: string;
  direction: "inbound" | "outbound";
  fromAddress: string;
  toAddresses: string[];
  subject: string;
  preview: string;
  folder: string;
  isRead: boolean;
  isStarred: boolean;
  labels: string[];
  createdAt: string;
};

function stored(overrides: Partial<Stored> & Pick<Stored, "id" | "createdAt">): Stored {
  return {
    threadId: notes,
    direction: "inbound",
    fromAddress: "Ada Lovelace <ada@example.com>",
    toAddresses: ["hello@bat.example"],
    subject: "Re: Engine notes",
    preview: "",
    folder: "INBOX",
    isRead: true,
    isStarred: false,
    labels: [],
    ...overrides,
  };
}

const lateReply = stored({
  id: lateId,
  preview: "One more thing.",
  isRead: false,
  createdAt: "2026-11-15T09:00:00.000Z",
});

type Mock = { requests: Request[]; mail: Stored[] };

const part = (folder: string) => (folder === "TRASH" || folder === "SPAM" ? folder : "MAIL");
const byTime = (a: Stored, b: Stored) => a.createdAt.localeCompare(b.createdAt);

function conversationOf(mail: Stored[], message: Stored) {
  return mail
    .filter((entry) => entry.threadId === message.threadId && part(entry.folder) === part(message.folder))
    .sort(byTime);
}

function listItem(message: Stored) {
  return {
    ...message,
    accountId: hello,
    ccAddresses: [],
    bccAddresses: [],
    hasAttachments: false,
    account: { emailAddress: "hello@bat.example", displayName: "Bat Labs" },
    delivery: null,
  };
}

function listed(mail: Stored[], folder: string | null, grouped: boolean) {
  const found = mail
    .filter((entry) => (folder ? entry.folder === folder : part(entry.folder) === "MAIL"))
    .sort(byTime)
    .reverse();
  if (!grouped) return found.map(listItem);
  const seen = new Set<string>();
  return found
    .filter((entry) => !seen.has(entry.threadId) && Boolean(seen.add(entry.threadId)))
    .map((head) => {
      const all = conversationOf(mail, head);
      const held = all.filter((entry) => !folder || entry.folder === folder);
      const people = new Map(
        all.map((entry) => [entry.fromAddress, { address: entry.fromAddress, you: entry.direction === "outbound" }]),
      );
      return {
        ...listItem(head),
        isRead: held.every((entry) => entry.isRead),
        isStarred: held.some((entry) => entry.isStarred),
        conversation: {
          count: all.length,
          latestId: all.at(-1)!.id,
          people: [...people.values()],
          messages: held.map(({ id: messageId, direction, folder: where, isRead, isStarred, labels }) => ({
            id: messageId,
            direction,
            folder: where,
            isRead,
            isStarred,
            labels,
          })),
        },
      };
    });
}

async function mockApi(page: Page): Promise<Mock> {
  const mock: Mock = {
    requests: [],
    mail: [
      stored({
        id: sentId,
        direction: "outbound",
        fromAddress: "hello@bat.example",
        toAddresses: ["Ada Lovelace <ada@example.com>"],
        subject: "Engine notes",
        preview: "Could you send the notes?",
        folder: "SENT",
        createdAt: "2026-11-12T09:00:00.000Z",
      }),
      stored({ id: firstReplyId, preview: "Here they are.", isRead: false, createdAt: "2026-11-13T09:00:00.000Z" }),
      stored({
        id: lunchId,
        threadId: lunch,
        fromAddress: "Omar <omar@example.net>",
        subject: "Lunch on Friday?",
        preview: "There's a new ramen place.",
        createdAt: "2026-11-13T12:00:00.000Z",
      }),
      stored({ id: secondReplyId, preview: "And a corrected page.", isRead: false, createdAt: "2026-11-14T09:00:00.000Z" }),
    ],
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
      return json(route, {
        data: { folders: {}, unread: 1, starred: 0, drafts: 0, unreadByAccount: { [hello]: 1 }, labels: [] },
      });
    }
    if (path === "/api/emails" && request.method() === "GET") {
      const search = url.searchParams.get("search");
      let data: Array<Record<string, unknown>> = listed(
        mock.mail,
        url.searchParams.get("folder"),
        url.searchParams.get("conversations") === "1",
      );
      if (search) data = data.filter((entry) => String(entry.subject).toLowerCase().includes(search.toLowerCase()));
      return json(route, { data, pagination: { limit: 50, total: data.length, hasMore: false, nextCursor: null } });
    }
    const opened = mock.mail.find((entry) => path === `/api/emails/${entry.id}`);
    if (opened) {
      const thread = conversationOf(mock.mail, opened).map((entry) => ({
        ...entry,
        accountId: hello,
        isCurrent: entry.id === opened.id,
      }));
      const { preview, ...rest } = listItem(opened);
      const data = {
        ...rest,
        textBody: `${preview} (in full)`,
        htmlBody: null,
        remoteContentBlocked: false,
        senderTrusted: false,
        canTrustSender: true,
        rfcMessageId: `<${opened.id}@bat.example>`,
        inReplyTo: null,
        references: [],
        headers: null,
        thread,
        attachments: [],
      };
      if (url.searchParams.get("passive") !== "1") {
        const whole = url.searchParams.get("conversation") === "1";
        for (const entry of whole ? conversationOf(mock.mail, opened) : [opened]) entry.isRead = true;
      }
      return json(route, { data });
    }
    if (path === "/api/emails/bulk") {
      const body = request.postDataJSON() as { action: string; targets: Array<{ messageId: string }> };
      for (const target of body.targets) {
        const entry = mock.mail.find((candidate) => candidate.id === target.messageId);
        if (!entry) continue;
        if (body.action === "archive") entry.folder = "ARCHIVE";
        if (body.action === "moveToInbox" || body.action === "restore") entry.folder = "INBOX";
        if (body.action === "delete") entry.folder = "TRASH";
        if (body.action === "markRead") entry.isRead = true;
        if (body.action === "markUnread") entry.isRead = false;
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

const changes = (mock: Mock) =>
  mock.requests
    .filter((request) => new URL(request.url()).pathname === "/api/emails/bulk")
    .map((request) => {
      const body = request.postDataJSON() as { action: string; targets: Array<{ messageId: string }> };
      return [body.action, ...body.targets.map((target) => target.messageId)];
    });

let mock: Mock;
let livePing: () => Promise<void>;

test.beforeEach(async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!);
  mock = await mockApi(page);
  livePing = await mockLiveUpdates(page);
});

const rows = (page: Page) => page.locator("li[data-key]");
const talk = (page: Page) => rows(page).filter({ hasText: "Engine notes" });
const pane = (page: Page) => page.getByRole("region", { name: "Message" });

test("shows replies as one entry, with who is in it and how many messages", async ({ page }) => {
  await page.goto("/");
  await expect(rows(page)).toHaveCount(2);
  await expect(talk(page).locator('[data-part="person"]')).toHaveText("Unread. You, Ada Lovelace");
  await expect(talk(page).getByText("3 messages")).toBeAttached();
  await expect(talk(page).getByText("And a corrected page.")).toBeVisible();
  await expect(talk(page)).toHaveAttribute("data-unread", "true");
  await expectNoAxeViolations(page);
});

test("groups Sent the same way, and lists search results one by one", async ({ page }) => {
  await page.goto("/?folder=SENT");
  await expect(rows(page)).toHaveCount(1);
  await expect(talk(page).getByText("3 messages")).toBeAttached();

  await page.goto("/?search=engine");
  await expect(rows(page)).toHaveCount(3);
  await expect(page.getByText("3 messages")).toHaveCount(0);
});

test("opens the whole conversation with the newest message open, and reads all of it", async ({ page }, testInfo) => {
  await page.goto("/");
  await talk(page).getByRole("link").click();
  await expect(pane(page).getByText("3 messages in this conversation")).toBeVisible();
  await expect(pane(page).getByText("And a corrected page. (in full)")).toBeVisible();
  const earlier = pane(page).getByRole("list", { name: "Earlier messages" });
  await expect(earlier.getByRole("listitem")).toHaveCount(2);
  await expect(earlier.getByRole("button", { name: /^You/ })).toBeVisible();
  // What was new as it opened still says so.
  await expect(earlier.getByRole("button", { name: /^Unread\. Ada Lovelace/ })).toBeVisible();
  await earlier.getByRole("button", { name: /Ada Lovelace/ }).click();
  await expect(pane(page).getByText("Here they are. (in full)")).toBeVisible();
  expect(mock.mail.every((entry) => entry.isRead)).toBe(true);
  if (!isPhone(testInfo)) await expect(talk(page)).not.toHaveAttribute("data-unread", "true");
  await expectNoAxeViolations(page);
});

test("archives a conversation as one, undoes it, and brings it back on a reply", async ({ page }) => {
  await page.goto("/");
  await talk(page).getByRole("checkbox").click();
  await page.getByRole("toolbar", { name: "Actions for selected messages" }).getByRole("button", { name: "Archive" }).click();
  await expect(rows(page)).toHaveCount(1);
  // The Inbox's messages only: the sent one stays in Sent.
  expect(changes(mock)).toEqual([["archive", firstReplyId, secondReplyId]]);

  await page.getByRole("button", { name: "Undo" }).click();
  await expect(rows(page)).toHaveCount(2);
  expect(changes(mock).at(-1)).toEqual(["moveToInbox", firstReplyId, secondReplyId]);

  await talk(page).getByRole("checkbox").click();
  await page.getByRole("toolbar", { name: "Actions for selected messages" }).getByRole("button", { name: "Archive" }).click();
  await expect(rows(page)).toHaveCount(1);
  mock.mail.push({ ...lateReply });
  await livePing();
  await expect(rows(page).first()).toContainText("One more thing.");
  await expect(talk(page).getByText("4 messages")).toBeAttached();
});

test("marks a whole conversation unread and read again", async ({ page }) => {
  for (const entry of mock.mail) entry.isRead = true;
  await page.goto("/");
  await expect(talk(page)).not.toHaveAttribute("data-unread", "true");
  await talk(page).getByRole("checkbox").click();
  const toolbar = page.getByRole("toolbar", { name: "Actions for selected messages" });
  await toolbar.getByRole("button", { name: "Mark as unread" }).click();
  await expect(talk(page)).toHaveAttribute("data-unread", "true");
  await toolbar.getByRole("button", { name: "Mark as read" }).click();
  await expect(talk(page)).not.toHaveAttribute("data-unread", "true");
  expect(changes(mock)).toEqual([
    ["markUnread", firstReplyId, secondReplyId],
    ["markRead", firstReplyId, secondReplyId],
  ]);
});

test("a reply moves its conversation to the top while it stays open", async ({ page }, testInfo) => {
  mock.mail.find((entry) => entry.id === lunchId)!.createdAt = "2026-11-14T12:00:00.000Z";
  await page.goto("/");
  await expect(rows(page).first()).toContainText("Lunch on Friday?");
  await talk(page).getByRole("link").click();
  await expect(pane(page).getByText("And a corrected page. (in full)")).toBeVisible();
  mock.mail.push({ ...lateReply });
  await livePing();
  // The message being read stays; the new one waits below it.
  const later = pane(page).getByRole("list", { name: "Later messages" });
  await expect(later.getByRole("button", { name: /One more thing/ })).toBeVisible();
  await expect(pane(page).getByText("And a corrected page. (in full)")).toBeVisible();
  if (!isPhone(testInfo)) {
    await expect(rows(page)).toHaveCount(2);
    await expect(rows(page).first()).toContainText("One more thing.");
    await expect(talk(page).getByRole("link")).toHaveAttribute("aria-current", "true");
  }
});

test("deletes one message of a conversation and leaves the rest", async ({ page }, testInfo) => {
  await page.goto("/");
  await talk(page).getByRole("link").click();
  await expect(pane(page).getByText("And a corrected page. (in full)")).toBeVisible();
  await pane(page).getByRole("button", { name: "Actions for the message from Ada Lovelace" }).click();
  await page.getByRole("menuitem", { name: "Move to Trash" }).click();
  // The newest one left takes its place.
  await expect(pane(page).getByText("Here they are. (in full)")).toBeVisible();
  await expect(pane(page).getByText("2 messages in this conversation")).toBeVisible();
  expect(changes(mock)).toEqual([["delete", secondReplyId]]);
  if (!isPhone(testInfo)) {
    await expect(talk(page).getByText("Here they are.")).toBeVisible();
    await expect(talk(page).getByText("2 messages")).toBeAttached();
  }
});

test("the open conversation's toolbar moves all of it to Trash", async ({ page }) => {
  await page.goto("/");
  await talk(page).getByRole("link").click();
  await expect(pane(page).getByText("3 messages in this conversation")).toBeVisible();
  await pane(page).getByRole("toolbar").getByRole("button", { name: "Move to Trash" }).click();
  await expect(talk(page)).toHaveCount(0);
  expect(changes(mock)).toEqual([["delete", firstReplyId, secondReplyId]]);
});

test("after one's own reply, opens on it and still answers the other person", async ({ page }) => {
  mock.mail.push(
    stored({
      id: lateId,
      direction: "outbound",
      fromAddress: "hello@bat.example",
      toAddresses: ["Ada Lovelace <ada@example.com>"],
      preview: "Thank you!",
      folder: "SENT",
      createdAt: "2026-11-15T09:00:00.000Z",
    }),
  );
  await page.goto("/");
  await talk(page).getByRole("link").click();
  await expect(pane(page).getByText("Thank you! (in full)")).toBeVisible();
  await expect(pane(page).getByRole("button", { name: "Reply to Ada Lovelace…" })).toBeVisible();
  // The toolbar still acts on what the Inbox holds.
  await pane(page).getByRole("toolbar").getByRole("button", { name: "Archive" }).click();
  await expect.poll(() => changes(mock)).toEqual([["archive", firstReplyId, secondReplyId]]);
});

test("folds a long history, never over something new", async ({ page }) => {
  for (let index = 0; index < 8; index += 1) {
    mock.mail.push(
      stored({ id: id(20 + index), preview: `Older note ${index}`, createdAt: `2026-11-0${index + 1}T09:00:00.000Z` }),
    );
  }
  mock.mail.find((entry) => entry.id === id(26))!.isRead = false;
  await page.goto("/");
  await talk(page).getByRole("link").click();
  const earlier = pane(page).getByRole("list", { name: "Earlier messages" });
  await expect(earlier.getByRole("button", { name: /Older note 6/ })).toBeVisible();
  await expect(earlier.getByRole("button", { name: /Older note 5/ })).toHaveCount(0);
  await pane(page).getByRole("button", { name: "Show 6 earlier messages" }).click();
  await expect(earlier.getByRole("listitem")).toHaveCount(10);
});
