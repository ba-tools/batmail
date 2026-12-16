import { expect, test, type Page, type Route, type TestInfo } from "@playwright/test";
import { mockLiveUpdates } from "./support/live-updates";
import { signIn } from "./support/session";

// Draws the README's pictures in docs/images/ from example mail:
// npm run screenshots. Not part of the test run.

const NOW = "2026-03-12T10:24:00.000Z";
const uuid = (group: number, number: number) =>
  `01984d40-67d0-7bd1-bb56-${group}${String(number).padStart(11, "0")}`;

const accounts = [
  { address: "hello@example.com", name: "Juniper Studio", domain: 1, unread: 2 },
  { address: "orders@example.com", name: "Juniper Orders", domain: 1, unread: 1 },
  { address: "sam@example.org", name: "Sam Rivera", domain: 2, unread: 0 },
].map((account, index) => ({ ...account, id: uuid(1, index + 1), domainId: uuid(2, account.domain) }));
const [hello, orders, sam] = accounts as [Account, Account, Account];
type Account = (typeof accounts)[number];

type Mail = {
  id: string;
  thread: string;
  account: Account;
  /** null: sent from the account. */
  from: string | null;
  to?: string;
  subject: string;
  body: string;
  at: string;
  unread?: boolean;
  starred?: boolean;
  labels?: string[];
  files?: boolean;
};

let next = 0;
const mail = (thread: number, entry: Omit<Mail, "id" | "thread">): Mail => ({
  id: uuid(3, (next += 1)),
  thread: uuid(4, thread),
  ...entry,
});

const maya = "Maya Okafor <maya@example.net>";
const messages: Mail[] = [
  mail(1, {
    account: hello,
    from: maya,
    subject: "Spring catalogue",
    body: "Hi! We'd love your help with the spring catalogue. Is there room in April?",
    at: "2026-03-10T13:05:00.000Z",
  }),
  mail(1, {
    account: hello,
    from: null,
    to: maya,
    subject: "Re: Spring catalogue",
    body: "April works well. I've kept the second week free for you.\n\nCould you send the product list?",
    at: "2026-03-11T09:40:00.000Z",
  }),
  mail(1, {
    account: hello,
    from: maya,
    subject: "Re: Spring catalogue",
    body: "That's perfect, thank you.\n\nThe product list is ready: 24 pages, with photos for all but three items. We'll have those by Friday.\n\nTwo small things:\n\n  1. Could the cover stay close to last year's?\n  2. We'd like 500 printed copies. Can you suggest a paper?\n\nHappy to talk it through tomorrow if that's easier.\n\nMaya",
    at: "2026-03-12T09:52:00.000Z",
    unread: true,
    starred: true,
    labels: ["Clients"],
  }),
  mail(2, {
    account: orders,
    from: "Leo Brandt <leo@example.net>",
    subject: "Order 1042: a change of address",
    body: "Could you send it to the new studio instead? The address is in the attached note.",
    at: "2026-03-12T08:31:00.000Z",
    unread: true,
    files: true,
  }),
  mail(3, {
    account: hello,
    from: "Priya Nair <priya@example.net>",
    subject: "Photos from the workshop",
    body: "The whole set is up. My favourites are near the end.",
    at: "2026-03-12T07:15:00.000Z",
    unread: true,
  }),
  mail(4, {
    account: sam,
    from: "Tomás Vidal <tomas@example.net>",
    subject: "Lunch on Friday?",
    body: "There's a new place by the river. One o'clock?",
    at: "2026-03-11T16:20:00.000Z",
  }),
  mail(4, {
    account: sam,
    from: null,
    to: "Tomás Vidal <tomas@example.net>",
    subject: "Re: Lunch on Friday?",
    body: "One is great. See you there.",
    at: "2026-03-11T16:48:00.000Z",
  }),
  mail(5, {
    account: hello,
    from: "Paper & Press <print@example.net>",
    subject: "Your quote for 500 copies",
    body: "Uncoated 120 gsm, stitched, delivered within eight working days.",
    at: "2026-03-11T11:02:00.000Z",
    labels: ["Print"],
    files: true,
  }),
  mail(6, {
    account: orders,
    from: "Ines Laurent <ines@example.net>",
    subject: "It arrived, and it's lovely",
    body: "Thank you for wrapping it so carefully.",
    at: "2026-03-10T18:10:00.000Z",
  }),
];

const isRead = (entry: Mail) => !entry.unread;
const folder = (entry: Mail) => (entry.from ? "INBOX" : "SENT");
const ofThread = (entry: Mail) => messages.filter((each) => each.thread === entry.thread);

function listed(entry: Mail) {
  return {
    id: entry.id,
    threadId: entry.thread,
    accountId: entry.account.id,
    direction: entry.from ? "inbound" : "outbound",
    fromAddress: entry.from ?? entry.account.address,
    toAddresses: [entry.from ? entry.account.address : entry.to!],
    ccAddresses: [],
    bccAddresses: [],
    subject: entry.subject,
    preview: entry.body.replace(/\s+/g, " "),
    hasAttachments: Boolean(entry.files),
    isRead: isRead(entry),
    isStarred: Boolean(entry.starred),
    labels: entry.labels ?? [],
    createdAt: entry.at,
    folder: folder(entry),
    account: { emailAddress: entry.account.address, displayName: entry.account.name },
    delivery: null,
  };
}

function inbox() {
  const newest = messages
    .filter((entry) => entry.from)
    .sort((a, b) => b.at.localeCompare(a.at))
    .filter((entry, index, all) => all.findIndex((each) => each.thread === entry.thread) === index);
  return newest.map((entry) => {
    const thread = ofThread(entry);
    const people = new Map(
      thread.map((each) => [each.from, { address: each.from ?? each.account.address, you: !each.from }]),
    );
    return {
      ...listed(entry),
      conversation: {
        count: thread.length,
        latestId: thread.at(-1)!.id,
        people: [...people.values()],
        messages: thread
          .filter((each) => each.from)
          .map((each) => ({
            id: each.id,
            direction: "inbound",
            folder: "INBOX",
            isRead: isRead(each),
            isStarred: Boolean(each.starred),
            labels: each.labels ?? [],
          })),
      },
    };
  });
}

const json = (route: Route, body: unknown) =>
  route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });

async function mockApi(page: Page) {
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/accounts") {
      return json(route, {
        data: accounts.map(({ id, address, name, domainId }) => ({
          id,
          emailAddress: address,
          displayName: name,
          isActive: true,
          domainId,
        })),
      });
    }
    if (path === "/api/mailbox/summary") {
      return json(route, {
        data: {
          folders: {},
          unread: 3,
          starred: 1,
          drafts: 1,
          unreadByAccount: Object.fromEntries(accounts.map(({ id, unread }) => [id, unread])),
          labels: ["Clients", "Print"],
        },
      });
    }
    if (path === "/api/emails") {
      const data = inbox();
      return json(route, { data, pagination: { limit: 50, total: data.length, hasMore: false, nextCursor: null } });
    }
    const opened = messages.find((entry) => path === `/api/emails/${entry.id}`);
    if (opened) {
      return json(route, {
        data: {
          ...listed(opened),
          textBody: opened.body,
          htmlBody: null,
          remoteContentBlocked: false,
          senderTrusted: true,
          canTrustSender: true,
          rfcMessageId: `<${opened.id}@example.com>`,
          inReplyTo: null,
          references: [],
          headers: null,
          thread: ofThread(opened).map((entry) => ({ ...listed(entry), isCurrent: entry.id === opened.id })),
          attachments: [],
        },
      });
    }
    return json(route, { data: path === "/api/drafts" ? [] : {} });
  });
}

const picture = (name: string) => ({ path: `docs/images/${name}.png`, animations: "disabled" as const });
const phone = (testInfo: TestInfo) => testInfo.project.name.startsWith("phone");
const opened = messages[2]!;

test.use({ timezoneId: "UTC", locale: "en-US", deviceScaleFactor: 2 });

test.beforeEach(async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!);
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
    await page.goto(`/?message=${opened.id}&messageAccountId=${hello.id}`);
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
  await page.goto(`/?message=${opened.id}&messageAccountId=${hello.id}`);
  await expect(page.getByRole("region", { name: "Message" }).getByText("Maya", { exact: false }).last()).toBeVisible();
  await page.screenshot(picture("phone-conversation"));
});
