import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route, type TestInfo } from "@playwright/test";
import { mockLiveUpdates } from "./support/live-updates";
import { signIn } from "./support/session";

// Admin → Routing (catch-all, aliases, rules, "try an address"),
// through the real page with the JSON API mocked in the browser. Desktop,
// tablet and two phones.

const domainId = "01984d40-67d0-7bd1-bb56-34c144233201";
const hello = "01984d40-67d0-7bd1-bb56-34c144233101";
const sales = "01984d40-67d0-7bd1-bb56-34c144233102";

type Rule = {
  id: string;
  position: number;
  enabled: boolean;
  matchRecipient: string | null;
  matchFrom: string | null;
  matchSubject: string | null;
  action: "DELIVER" | "FORWARD" | "REJECT";
  accountId: string | null;
  forwardTo: string | null;
  label: string | null;
  skipInbox: boolean;
};

type Mock = {
  catchAll: string | null;
  aliases: Array<{ id: string; emailAddress: string; accountId: string }>;
  rules: Rule[];
  bodies: Array<{ method: string; path: string; body: unknown }>;
};

async function mockApi(page: Page): Promise<Mock> {
  const mock: Mock = {
    catchAll: null,
    aliases: [{ id: "01984d40-67d0-7bd1-bb56-34c144233301", emailAddress: "hi@bat.example", accountId: hello }],
    rules: [
      {
        id: "01984d40-67d0-7bd1-bb56-34c144233401",
        position: 0,
        enabled: true,
        matchRecipient: null,
        matchFrom: null,
        matchSubject: "casino",
        action: "REJECT",
        accountId: null,
        forwardTo: null,
        label: null,
        skipInbox: false,
      },
    ],
    bodies: [],
  };
  const addresses = [
    { id: hello, emailAddress: "hello@bat.example", displayName: "Bat Labs", isActive: true },
    { id: sales, emailAddress: "sales@bat.example", displayName: null, isActive: true },
  ];
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    const body = request.postData() ? request.postDataJSON() : null;
    if (method !== "GET") mock.bodies.push({ method, path, body });
    if (path === "/api/accounts") {
      return json(route, { data: addresses.map((address) => ({ ...address, domainId, createdAt: "2026-11-01T00:00:00.000Z" })) });
    }
    if (path === "/api/mailbox/summary") {
      return json(route, { data: { folders: {}, unread: 0, starred: 0, drafts: 0, unreadByAccount: {}, labels: [] } });
    }
    if (path === "/api/routing") {
      return json(route, {
        data: [
          {
            id: domainId,
            name: "bat.example",
            receivingEnabled: true,
            catchAllAccountId: mock.catchAll,
            addresses,
            aliases: mock.aliases,
            rules: mock.rules,
          },
        ],
      });
    }
    if (path === "/api/routing/catch-all") {
      mock.catchAll = (body as { accountId: string | null }).accountId;
      return json(route, { data: {} });
    }
    if (path === "/api/routing/aliases" && method === "POST") {
      const { name, accountId } = body as { name: string; accountId: string };
      if (name.toLowerCase() === "sales") {
        return json(route, { error: "Routing change refused", code: "NAME_TAKEN" }, 409);
      }
      mock.aliases.push({ id: crypto.randomUUID(), emailAddress: `${name.toLowerCase()}@bat.example`, accountId });
      return json(route, { data: {} }, 201);
    }
    const alias = path.match(/^\/api\/routing\/aliases\/(.+)$/);
    if (alias && method === "DELETE") {
      mock.aliases = mock.aliases.filter((entry) => entry.id !== alias[1]);
      return json(route, { data: {} });
    }
    if (path === "/api/routing/rules" && method === "POST") {
      const { rule } = body as { rule: Omit<Rule, "id" | "position"> };
      if (rule.forwardTo?.endsWith("@bat.example")) {
        return json(route, { error: "Routing change refused", code: "FORWARD_TO_OWN_DOMAIN" }, 422);
      }
      mock.rules.push({ ...rule, id: crypto.randomUUID(), position: mock.rules.length });
      return json(route, { data: {} }, 201);
    }
    if (path === "/api/routing/rules/order") {
      const { ruleIds } = body as { ruleIds: string[] };
      mock.rules = ruleIds.map((id, position) => ({ ...mock.rules.find((rule) => rule.id === id)!, position }));
      return json(route, { data: {} });
    }
    const ruleMatch = path.match(/^\/api\/routing\/rules\/([0-9a-f-]{36})$/);
    if (ruleMatch && method === "PUT") {
      mock.rules = mock.rules.map((rule) => (rule.id === ruleMatch[1] ? { ...rule, ...(body as object) } : rule));
      return json(route, { data: {} });
    }
    if (ruleMatch && method === "DELETE") {
      mock.rules = mock.rules.filter((rule) => rule.id !== ruleMatch[1]);
      return json(route, { data: {} });
    }
    if (path === "/api/routing/try") {
      const { recipient } = body as { recipient: string };
      if (recipient.startsWith("news")) {
        return json(route, {
          data: {
            recipient: "news-weekly@bat.example",
            outcome: "deliver",
            accountId: hello,
            via: "rule",
            ruleId: mock.rules.find((rule) => rule.label === "News")?.id ?? null,
            label: "News",
            skipInbox: true,
          },
        });
      }
      return json(route, { data: { recipient: `${recipient}@bat.example`, outcome: "unmatched" } });
    }
    return json(route, { data: [] });
  });
  return mock;
}

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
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
  await page.screenshot({ path: `${directory}/${testInfo.project.name}-${name}.png`, fullPage: true });
}

let mock: Mock;

test.beforeEach(async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!);
  mock = await mockApi(page);
  await mockLiveUpdates(page);
  await page.goto("/admin/routing");
  await expect(page.getByRole("heading", { name: "Routing", level: 1 })).toBeVisible();
});

test("the catch-all and aliases are set from Routing", async ({ page }, testInfo) => {
  await capture(page, testInfo, "routing");
  await expectAccessible(page);

  await page.getByRole("combobox", { name: "Mail to names nobody has" }).click();
  await page.getByRole("option", { name: "Deliver to sales@bat.example" }).click();
  await expect(page.getByText("Mail to names nobody has now goes to sales@bat.example.")).toBeVisible();
  expect(mock.bodies.at(-1)).toEqual({
    method: "PUT",
    path: "/api/routing/catch-all",
    body: { domainId, accountId: sales },
  });

  await page.getByRole("button", { name: "Add an alias" }).click();
  const dialog = page.getByRole("dialog", { name: "Add an alias" });
  await dialog.getByRole("textbox", { name: "Alias" }).fill("sales");
  await dialog.getByRole("button", { name: "Add alias" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("That name is already an address or an alias on this domain.");
  await dialog.getByRole("textbox", { name: "Alias" }).fill("Team");
  await dialog.getByRole("combobox", { name: "Delivers to" }).click();
  await page.getByRole("option", { name: "sales@bat.example" }).click();
  await dialog.getByRole("button", { name: "Add alias" }).click();
  await expect(dialog).toHaveCount(0);
  const list = page.getByRole("list", { name: "Aliases" });
  await expect(list.getByText("team@bat.example")).toBeVisible();
  expect(mock.bodies.at(-1)?.body).toEqual({ accountId: sales, name: "Team" });

  await page.getByRole("button", { name: "Remove hi@bat.example" }).click();
  await expect(list.getByText("hi@bat.example")).toHaveCount(0);
});

test("rules are added, explained, reordered, turned off and deleted", async ({ page }, testInfo) => {
  await page.getByRole("button", { name: "Add a rule" }).click();
  const dialog = page.getByRole("dialog", { name: "New rule" });
  await dialog.getByRole("textbox", { name: "Sent to" }).fill("news-*");
  await dialog.getByRole("textbox", { name: "From (contains these words)" }).fill("newsletter");
  await dialog.getByRole("textbox", { name: "Add a label" }).fill("News");
  await dialog.getByRole("checkbox", { name: "Skip the Inbox (file it in Archive)" }).check();
  await capture(page, testInfo, "rule-dialog");
  await expectAccessible(page);
  await dialog.getByRole("button", { name: "Save rule" }).click();
  await expect(dialog).toHaveCount(0);
  expect(mock.bodies.at(-1)?.body).toEqual({
    domainId,
    rule: {
      enabled: true,
      matchRecipient: "news-*",
      matchFrom: "newsletter",
      matchSubject: null,
      action: "DELIVER",
      accountId: null,
      forwardTo: null,
      label: "News",
      skipInbox: true,
    },
  });
  const rules = page.getByRole("list", { name: "Rules, in the order they're checked" });
  await expect(rules.getByRole("listitem")).toHaveCount(2);
  await expect(rules.getByRole("listitem").nth(1)).toContainText(
    "to news-*@bat.example, from “newsletter” → then deliver, label “News”, skip the Inbox",
  );

  // Second goes first.
  await page.getByRole("button", { name: "Move rule 2 up" }).click();
  await expect(rules.getByRole("listitem").first()).toContainText("label “News”");
  expect(mock.bodies.at(-1)?.path).toBe("/api/routing/rules/order");

  await page.getByRole("switch", { name: "Rule 2 on" }).click();
  await expect(rules.getByRole("listitem").nth(1)).toContainText("Turned off");
  expect(mock.bodies.at(-1)?.body).toMatchObject({ enabled: false, action: "REJECT", matchSubject: "casino" });

  await page.getByRole("button", { name: "Actions for rule 2" }).click();
  await page.getByRole("menuitem", { name: "Delete rule" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete rule" }).click();
  await expect(rules.getByRole("listitem")).toHaveCount(1);
});

test("a forward to your own domain is refused with the reason, and a refusal needs a condition", async ({ page }) => {
  await page.getByRole("button", { name: "Add a rule" }).click();
  const dialog = page.getByRole("dialog", { name: "New rule" });
  await dialog.getByRole("combobox", { name: "What to do" }).click();
  await page.getByRole("option", { name: "Refuse it" }).click();
  await dialog.getByRole("button", { name: "Save rule" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("A rule that refuses mail needs at least one condition.");
  await expectAccessible(page);

  await dialog.getByRole("combobox", { name: "What to do" }).click();
  await page.getByRole("option", { name: "Forward a copy" }).click();
  await dialog.getByRole("textbox", { name: "Forward to" }).fill("me@bat.example");
  await dialog.getByRole("combobox", { name: "Send the forward from" }).click();
  await page.getByRole("option", { name: "hello@bat.example" }).click();
  await expect(dialog.getByText("The mail is kept here too.", { exact: false })).toBeVisible();
  await dialog.getByRole("button", { name: "Save rule" }).click();
  await expect(dialog.getByRole("alert")).toContainText("is on one of your domains");
  await expectAccessible(page);
});

test("try an address says where mail would go", async ({ page }, testInfo) => {
  await page.getByRole("button", { name: "Add a rule" }).click();
  const dialog = page.getByRole("dialog", { name: "New rule" });
  await dialog.getByRole("textbox", { name: "Sent to" }).fill("news-*");
  await dialog.getByRole("textbox", { name: "Add a label" }).fill("News");
  await dialog.getByRole("button", { name: "Save rule" }).click();
  await expect(dialog).toHaveCount(0);

  const section = page.getByRole("region", { name: "Try an address" });
  await section.getByRole("textbox", { name: "Sent to" }).fill("news-weekly");
  await section.getByRole("button", { name: "Check" }).click();
  await expect(section.getByRole("status")).toHaveText(
    "Filed in Archive for hello@bat.example (a rule), labelled “News” by rule 2.",
  );
  await capture(page, testInfo, "try");
  await expectAccessible(page);
  await section.getByRole("textbox", { name: "Sent to" }).fill("nobody");
  await section.getByRole("button", { name: "Check" }).click();
  await expect(section.getByRole("status")).toHaveText(
    "Not delivered: nobody has this name, and no rule or catch-all takes it.",
  );
  expect(mock.bodies.at(-1)?.body).toEqual({ domainId, recipient: "nobody", from: "", subject: "" });
});
