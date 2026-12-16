import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Request, type Route, type TestInfo } from "@playwright/test";
import { mockLiveUpdates } from "./support/live-updates";
import { signIn } from "./support/session";

// rich-text compose, a signature per address, and contact
// autocomplete, through the real pages with the JSON API mocked in the
// browser. Desktop, tablet and two phones.

const hello = "01984d40-67d0-7bd1-bb56-34c144232101";
const sales = "01984d40-67d0-7bd1-bb56-34c144232102";
const domain = "01984d40-67d0-7bd1-bb56-34c144232201";
const draftId = "01984d40-67d0-7bd1-bb56-34c144232501";

type Mock = { requests: Request[]; revision: number; signatures: Record<string, string | null> };

async function mockApi(page: Page): Promise<Mock> {
  const mock: Mock = {
    requests: [],
    revision: 1,
    signatures: { [hello]: "<p>Ada<br><em>Bat Labs</em></p>", [sales]: null },
  };
  const accounts = () => [
    { id: hello, emailAddress: "hello@bat.example", displayName: "Bat Labs", isActive: true, domainId: domain, signatureHtml: mock.signatures[hello], createdAt: "2026-11-01T00:00:00.000Z" },
    { id: sales, emailAddress: "sales@bat.example", displayName: null, isActive: true, domainId: domain, signatureHtml: mock.signatures[sales], createdAt: "2026-11-01T00:00:00.000Z" },
  ];
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    mock.requests.push(request);
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    if (path === "/api/accounts" && method === "GET") return json(route, { data: accounts() });
    const accountMatch = path.match(/^\/api\/accounts\/([0-9a-f-]{36})$/);
    if (accountMatch && method === "PATCH") {
      const body = request.postDataJSON() as { signatureHtml?: string | null };
      if (body.signatureHtml !== undefined) mock.signatures[accountMatch[1]] = body.signatureHtml;
      return json(route, { data: accounts().find((account) => account.id === accountMatch[1]) });
    }
    if (path === "/api/mailbox/summary") {
      return json(route, { data: { folders: {}, unread: 0, starred: 0, drafts: 0, unreadByAccount: {}, labels: [] } });
    }
    if (path === "/api/emails") {
      return json(route, { data: [], pagination: { limit: 50, total: 0, hasMore: false, nextCursor: null } });
    }
    if (path === "/api/contacts") {
      const query = (url.searchParams.get("q") ?? "").toLowerCase();
      const exclude = url.searchParams.getAll("exclude");
      const people = [
        { address: "anna@lindqvist.example", name: "Anna Lindqvist", sentCount: 4, receivedCount: 9 },
        { address: "annika@news.example", name: "Annika News", sentCount: 0, receivedCount: 20 },
        { address: "omar@example.net", name: null, sentCount: 1, receivedCount: 0 },
      ];
      return json(route, {
        data: people.filter(
          (person) =>
            !exclude.includes(person.address) &&
            `${person.address} ${person.name ?? ""}`.toLowerCase().includes(query),
        ),
      });
    }
    if (path === "/api/drafts" && method === "GET") return json(route, { data: [] });
    if (path === "/api/drafts" && method === "POST") {
      const body = request.postDataJSON() as { accountId: string };
      return json(route, { data: draft(body.accountId, mock.revision) }, 201);
    }
    if (path === `/api/drafts/${draftId}` && method === "PATCH") {
      const body = request.postDataJSON() as { accountId: string };
      mock.revision += 1;
      return json(route, { data: draft(body.accountId, mock.revision) });
    }
    if (path === `/api/drafts/${draftId}/send`) return json(route, { messageId: "m", idempotentReplay: false }, 202);
    if (path === "/api/domains") return json(route, { data: [] });
    return json(route, { data: {} });
  });
  return mock;
}

function draft(accountId: string, revision: number) {
  return {
    id: draftId,
    accountId,
    revision,
    status: "ACTIVE",
    subject: "",
    textBody: null,
    htmlBody: null,
    includeSignature: true,
    recipients: [],
    attachments: [],
  };
}

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

const isPhone = (testInfo: TestInfo) => testInfo.project.name.startsWith("phone");

function patches(mock: Mock) {
  return mock.requests
    .filter((request) => request.method() === "PATCH" && new URL(request.url()).pathname.startsWith("/api/drafts/"))
    .map((request) => request.postDataJSON());
}

async function expectAccessible(page: Page) {
  await page.waitForTimeout(500);
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.filter((violation) => ["serious", "critical"].includes(violation.impact ?? ""))).toEqual([]);
}

/** Screenshots for a visual check: E2E_CAPTURE_DIR=<dir> npm run test:e2e. */
async function capture(page: Page, testInfo: TestInfo, name: string) {
  const directory = process.env.E2E_CAPTURE_DIR;
  if (!directory) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${directory}/${testInfo.project.name}-${name}.png` });
}

async function startCompose(page: Page, testInfo: TestInfo) {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Inbox", level: 1 })).toBeVisible();
  if (isPhone(testInfo)) await page.getByRole("button", { name: "Compose" }).last().click();
  else await page.getByRole("banner").getByRole("button", { name: "Compose" }).click();
  const composer = page.getByRole("dialog").filter({ has: page.getByRole("combobox", { name: "From" }) });
  await composer.getByRole("combobox", { name: "From" }).click();
  await page.getByRole("option", { name: "Bat Labs <hello@bat.example>" }).click();
  await expect(composer.getByRole("textbox", { name: "Message" })).toBeVisible();
  return composer;
}

let mock: Mock;

test.beforeEach(async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!);
  mock = await mockApi(page);
  await mockLiveUpdates(page);
});

test("formatted writing is saved as HTML, with the address's signature shown and optional", async ({ page }, testInfo) => {
  const composer = await startCompose(page, testInfo);
  const body = composer.getByRole("textbox", { name: "Message" });
  await body.click();
  await composer.getByRole("button", { name: "Bold" }).click();
  await body.pressSequentially("Hello");
  await composer.getByRole("button", { name: "Bold" }).click();
  await body.pressSequentially(" Anna");
  await body.press("Enter");
  await composer.getByRole("button", { name: "Bulleted list" }).click();
  await body.pressSequentially("first");
  await body.press("Enter");
  await body.pressSequentially("second");
  await expect(composer.getByRole("button", { name: "Bulleted list" })).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => patches(mock).at(-1)?.html).toBe(
    "<p><strong>Hello</strong> Anna</p><ul><li><p>first</p></li><li><p>second</p></li></ul>",
  );
  expect(patches(mock).at(-1)).not.toHaveProperty("text");

  // The signature of the From address, shown under the message.
  const signature = composer.getByLabel("Signature for hello@bat.example");
  await expect(signature).toContainText("Ada");
  await expect(signature.locator("em")).toHaveText("Bat Labs");
  await capture(page, testInfo, "compose");
  await expectAccessible(page);

  await composer.getByRole("button", { name: "Leave out the signature" }).click();
  await expect(composer.getByText("No signature on this message.")).toBeVisible();
  await expect.poll(() => patches(mock).at(-1)?.includeSignature).toBe(false);
  await composer.getByRole("button", { name: "Add the signature" }).click();
  await expect.poll(() => patches(mock).at(-1)?.includeSignature).toBe(true);

  // Another From address: its signature (here, none) follows.
  await composer.getByRole("combobox", { name: "From" }).click();
  await page.getByRole("option", { name: "sales@bat.example" }).click();
  await expect(composer.getByText("sales@bat.example has no signature.")).toBeVisible();
});

test("a link is added from the toolbar, and only web or mail addresses are accepted", async ({ page }, testInfo) => {
  const composer = await startCompose(page, testInfo);
  const body = composer.getByRole("textbox", { name: "Message" });
  await body.click();
  await body.pressSequentially("See ");
  await composer.getByRole("button", { name: "Add a link" }).click();
  const dialog = page.getByRole("dialog", { name: "Add a link" });
  await dialog.getByRole("textbox", { name: "Text to show" }).fill("the plan");
  await dialog.getByRole("textbox", { name: "Link address" }).fill("javascript:alert(1)");
  await dialog.getByRole("button", { name: "Add link" }).click();
  await expect(dialog.getByText("That isn’t a web or email address.")).toBeVisible();
  await dialog.getByRole("textbox", { name: "Link address" }).fill("bat.example/plan");
  await dialog.getByRole("button", { name: "Add link" }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => patches(mock).at(-1)?.html).toContain('<a target="_blank" rel="noopener noreferrer" href="https://bat.example/plan">the plan</a>');
});

test("recipients autocomplete from people you've mailed, by keyboard and by tap", async ({ page }, testInfo) => {
  const composer = await startCompose(page, testInfo);
  const to = composer.getByRole("combobox", { name: "To", exact: true });
  await to.fill("ann");
  const list = composer.getByRole("listbox", { name: "Suggested addresses" });
  await expect(list.getByRole("option")).toHaveCount(2);
  await expect(to).toHaveAttribute("aria-expanded", "true");
  await capture(page, testInfo, "autocomplete");
  await expectAccessible(page);
  await to.press("ArrowDown");
  await expect(list.getByRole("option", { name: /Annika News/ })).toHaveAttribute("aria-selected", "true");
  await to.press("ArrowUp");
  await to.press("Enter");
  await expect(composer.getByText("Anna Lindqvist", { exact: true })).toBeVisible();
  await expect(to).toHaveValue("");
  // A name can be typed with spaces to find someone.
  await to.pressSequentially("omar ");
  await expect(to).toHaveValue("omar ");
  await list.getByRole("option", { name: "omar@example.net" }).click();
  await expect(composer.getByText("omar@example.net", { exact: true })).toBeVisible();
  // Chosen people aren't suggested again.
  await to.fill("ann");
  await expect(list.getByRole("option")).toHaveCount(1);
  await to.press("Escape");
  await expect(list).toHaveCount(0);
  await expect.poll(() => patches(mock).at(-1)?.recipients).toEqual([
    { type: "TO", address: "anna@lindqvist.example" },
    { type: "TO", address: "omar@example.net" },
  ]);
});

test("each address's signature is edited in Addresses", async ({ page }, testInfo) => {
  await page.goto("/admin/addresses");
  await page.getByRole("button", { name: "Actions for sales@bat.example" }).click();
  await page.getByRole("menuitem", { name: "Name and signature" }).click();
  const dialog = page.getByRole("dialog", { name: "Name and signature" });
  const editor = dialog.getByRole("textbox", { name: "Signature" });
  await editor.click();
  await editor.pressSequentially("Sales team");
  await dialog.getByRole("button", { name: "Italic" }).click();
  await editor.pressSequentially(" · Bat Labs");
  await capture(page, testInfo, "signature-admin");
  await expectAccessible(page);
  const saved = page.waitForRequest(
    (request) => request.method() === "PATCH" && request.url().endsWith(`/api/accounts/${sales}`),
  );
  await dialog.getByRole("button", { name: "Save" }).click();
  expect((await saved).postDataJSON()).toEqual({
    displayName: "",
    signatureHtml: "<p>Sales team<em> · Bat Labs</em></p>",
  });
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
});
