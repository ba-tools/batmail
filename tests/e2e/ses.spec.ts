import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "@playwright/test";
import { signIn } from "./support/session";

// adding and re-keying an Amazon SES connection, and an SES domain's
// notes (sandbox, a region that can't receive, its queue), with the API mocked.

const sesId = "01984d40-67d0-7bd1-bb56-34c144239101";
const domainId = "01984d40-67d0-7bd1-bb56-34c144239103";

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

const connection = {
  id: sesId,
  provider: "ses",
  name: "My SES",
  isDefault: true,
  capabilities: ["sending", "domain_setup"],
  createdAt: "2026-11-01T00:00:00.000Z",
  key: { saved: true, checkedAt: "2026-11-15T09:00:00.000Z", versions: [] },
  domains: [],
};

const domain = {
  id: domainId,
  name: "shop.example",
  verification: { status: "PENDING", checkedAt: null },
  capabilities: { sending: true, receiving: false },
  receiving: null,
  sending: { id: sesId, provider: "ses", name: "My SES" },
  setups: [
    {
      id: "01984d40-67d0-7bd1-bb56-34c144239110",
      provider: "ses",
      connectionId: sesId,
      connectionName: "My SES",
      serves: { receiving: false, sending: true },
      switching: false,
      retired: false,
      retiredRecords: [],
      notes: {
        canReceive: false,
        canSend: true,
        sendingNote: "SES_SANDBOX",
        receivingNote: "SES_REGION_CANNOT_RECEIVE",
        routingStatus: null,
        region: "ap-south-2",
        sandbox: true,
      },
      verification: { status: "PENDING", checkedAt: null },
      capabilities: { sending: true, receiving: false },
      webhook: {
        configured: true,
        throughQueue: true,
        status: "ENABLED",
        checkedAt: null,
        lastValidAt: "2026-11-15T09:30:00.000Z",
        secretStored: false,
      },
      dnsRecords: [
        { id: "dkim-1", setupId: "s", providerRecord: "DKIM", name: "tok1._domainkey.shop.example", type: "CNAME", value: "tok1.dkim.amazonses.com", ttl: null, priority: null, status: "PENDING" },
      ],
    },
  ],
  dnsRecords: [],
  dnsAutomation: false,
  lifecycle: "ACTIVE",
  archivedAt: null,
  deletedAt: null,
  restoreStartedAt: null,
  cleanupPending: false,
  openReceipts: 0,
  purgePending: false,
};

async function mockApi(page: Page) {
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (path === "/api/mailbox/summary") {
      return json(route, { data: { folders: {}, unread: 0, drafts: 0, unreadByAccount: {}, labels: [] } });
    }
    if (path === "/api/accounts") return json(route, { data: [] });
    if (path === "/api/providers" && method === "GET") {
      return json(route, { data: [connection], available: ["resend", "cloudflare", "ses"] });
    }
    if (path === "/api/providers" && method === "POST") return json(route, { data: { ...connection, name: "Work SES" } }, 201);
    if (path.endsWith("/key") && method === "POST") return json(route, { data: connection });
    if (path === "/api/domains" && method === "GET") return json(route, { data: [domain], integrations: {} });
    return json(route, { data: [] });
  });
}

async function expectAccessible(page: Page) {
  await page.waitForTimeout(500);
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.filter((violation) => ["serious", "critical"].includes(violation.impact ?? ""))).toEqual([]);
}

test.beforeEach(async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!);
  await mockApi(page);
});

test("an SES connection takes the access key ID, secret and region as one key", async ({ page }) => {
  await page.goto("/admin/providers");
  await page.getByRole("button", { name: "Add connection" }).click();
  const dialog = page.getByRole("dialog", { name: "Add a provider connection" });
  await dialog.getByLabel("Provider", { exact: true }).click();
  await page.getByRole("option", { name: "Amazon SES" }).click();
  await dialog.getByLabel("Name").fill("Work SES");
  await dialog.getByLabel("AWS access key ID").fill("AKIAEXAMPLEEXAMPLE12");
  await dialog.getByLabel("AWS region").fill(" EU-WEST-1 ");
  await dialog.getByLabel("AWS secret access key").fill("secret-value-1234567890");
  await expect(dialog.getByText(/Not every region can receive mail/)).toBeVisible();
  await expectAccessible(page);
  const create = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/api/providers"));
  await dialog.getByRole("button", { name: "Check and save" }).click();
  const body = (await create).postDataJSON();
  expect(body).toMatchObject({ provider: "ses", name: "Work SES" });
  expect(JSON.parse(body.secret)).toEqual({
    accessKeyId: "AKIAEXAMPLEEXAMPLE12",
    secretAccessKey: "secret-value-1234567890",
    region: "eu-west-1",
  });
});

test("a new SES key is its access key ID and secret; the region stays", async ({ page }) => {
  await page.goto("/admin/providers");
  const card = page.getByRole("article").filter({ hasText: "My SES" });
  const replace = card.getByRole("button", { name: "Check and replace" });
  await card.getByLabel("New secret access key").fill("new-secret-value-123456");
  await expect(replace).toBeDisabled();
  await card.getByLabel("AWS access key ID").fill("AKIANEWEXAMPLEKEY123");
  const rotate = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/key"));
  await replace.click();
  expect(JSON.parse((await rotate).postDataJSON().secret)).toEqual({
    accessKeyId: "AKIANEWEXAMPLEKEY123",
    secretAccessKey: "new-secret-value-123456",
  });
});

test("an SES domain shows the sandbox, a region that can't receive, and its queue", async ({ page }) => {
  await page.goto("/admin/domains");
  const card = page.getByRole("listitem").filter({ hasText: "shop.example" });
  await card.getByRole("button", { name: "Details" }).click();
  await expect(card.getByText(/in the SES sandbox/)).toBeVisible();
  await expect(card.getByText(/can't receive mail in ap-south-2/)).toBeVisible();
  await expect(card.getByText(/never sends it again on its own/)).toBeVisible();
  await expect(card.getByText(/Last notice read/)).toBeVisible();
  await expectAccessible(page);
});
