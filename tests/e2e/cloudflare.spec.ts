import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Request, type Route } from "@playwright/test";
import { signIn } from "./support/session";

// adding a Cloudflare connection, changing a domain's providers and
// finishing the switch, with the API mocked.

const resendId = "01984d40-67d0-7bd1-bb56-34c144239001";
const cloudflareId = "01984d40-67d0-7bd1-bb56-34c144239002";
const domainId = "01984d40-67d0-7bd1-bb56-34c144239003";

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

const connection = (id: string, provider: string, name: string) => ({
  id,
  provider,
  name,
  isDefault: true,
  capabilities: ["receiving", "sending", "domain_setup"],
  createdAt: "2026-11-01T00:00:00.000Z",
  key: { saved: true, checkedAt: "2026-11-15T09:00:00.000Z", versions: [] },
  domains: [],
});

function setup(id: string, provider: string, name: string, extra: Record<string, unknown>) {
  return {
    id,
    provider,
    connectionId: provider === "resend" ? resendId : cloudflareId,
    connectionName: name,
    serves: { receiving: true, sending: provider === "resend" },
    switching: false,
    retired: false,
    notes: { canReceive: true, canSend: false, sendingNote: null, routingStatus: "ready" },
    verification: { status: "VERIFIED", checkedAt: null },
    capabilities: { sending: provider === "resend", receiving: true },
    webhook: { configured: true, status: "ENABLED", checkedAt: null, lastValidAt: null, secretStored: true },
    dnsRecords: [
      { id: `${id}-mx`, setupId: id, providerRecord: "Receiving", name: "shop.example", type: "MX", value: `inbound.${provider}.test`, ttl: null, priority: 10, status: "VERIFIED" },
    ],
    ...extra,
  };
}

function domain(switching: boolean) {
  return {
    id: domainId,
    name: "shop.example",
    verification: { status: "VERIFIED", checkedAt: null },
    capabilities: { sending: true, receiving: true },
    receiving: switching
      ? { id: cloudflareId, provider: "cloudflare", name: "My Cloudflare" }
      : { id: resendId, provider: "resend", name: "My Resend" },
    sending: { id: resendId, provider: "resend", name: "My Resend" },
    setups: switching
      ? [
          setup("01984d40-67d0-7bd1-bb56-34c144239010", "resend", "My Resend", { switching: true }),
          setup("01984d40-67d0-7bd1-bb56-34c144239011", "cloudflare", "My Cloudflare", {
            notes: { canReceive: true, canSend: false, sendingNote: "SENDING_NEEDS_WORKERS_PAID", routingStatus: "ready" },
          }),
        ]
      : [setup("01984d40-67d0-7bd1-bb56-34c144239010", "resend", "My Resend", {})],
    dnsRecords: [],
    dnsAutomation: switching,
    lifecycle: "ACTIVE",
    archivedAt: null,
    deletedAt: null,
    restoreStartedAt: null,
    cleanupPending: false,
    openReceipts: 0,
    purgePending: false,
    switchId: switching ? "01984d40-67d0-7bd1-bb56-34c144239099" : null,
  };
}

async function mockApi(page: Page) {
  const requests: Request[] = [];
  let switching = false;
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    requests.push(request);
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (path === "/api/mailbox/summary") {
      return json(route, { data: { folders: {}, unread: 0, drafts: 0, unreadByAccount: {}, labels: [] } });
    }
    if (path === "/api/accounts") return json(route, { data: [] });
    if (path === "/api/providers" && method === "GET") {
      return json(route, {
        data: [connection(resendId, "resend", "My Resend"), connection(cloudflareId, "cloudflare", "My Cloudflare")],
        available: ["resend", "cloudflare"],
      });
    }
    if (path === "/api/providers" && method === "POST") {
      return json(route, { data: connection("01984d40-67d0-7bd1-bb56-34c144239004", "cloudflare", "Zone account") }, 201);
    }
    if (path === "/api/domains" && method === "GET") return json(route, { data: [domain(switching)], integrations: {} });
    if (path.endsWith("/providers") && method === "PUT") {
      switching = true;
      return json(route, { data: domain(true) });
    }
    if (path.endsWith("/providers/finish")) {
      switching = false;
      return json(route, { data: domain(false) });
    }
    return json(route, { data: [] });
  });
  return requests;
}

async function expectAccessible(page: Page) {
  await page.waitForTimeout(500);
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.filter((violation) => ["serious", "critical"].includes(violation.impact ?? ""))).toEqual([]);
}

let requests: Request[];
test.beforeEach(async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!);
  requests = await mockApi(page);
});

test("a Cloudflare connection takes the account ID and the token as one key", async ({ page }) => {
  await page.goto("/admin/providers");
  await page.getByRole("button", { name: "Add connection" }).click();
  const dialog = page.getByRole("dialog", { name: "Add a provider connection" });
  await dialog.getByLabel("Provider", { exact: true }).click();
  await page.getByRole("option", { name: "Cloudflare" }).click();
  await dialog.getByLabel("Name").fill("Zone account");
  await dialog.getByLabel("Cloudflare account ID").fill("a".repeat(32));
  await dialog.getByLabel("Cloudflare API token").fill("cf_token_value_1234");
  await expect(dialog.getByText(/Zone Read, DNS Edit, Email Routing/)).toBeVisible();
  await expectAccessible(page);
  const create = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/api/providers"));
  await dialog.getByRole("button", { name: "Check and save" }).click();
  const body = (await create).postDataJSON();
  expect(body).toMatchObject({ provider: "cloudflare", name: "Zone account" });
  expect(JSON.parse(body.secret)).toEqual({ accountId: "a".repeat(32), apiToken: "cf_token_value_1234" });
});

test("domains: move receiving to Cloudflare, see the switch, then finish it", async ({ page }) => {
  await page.goto("/admin/domains");
  const card = page.getByRole("listitem").filter({ hasText: "shop.example" });
  await card.getByRole("button", { name: "Details" }).click();
  await card.getByRole("button", { name: "Change providers" }).click();
  const dialog = page.getByRole("dialog", { name: "Change how shop.example receives and sends" });
  await expect(dialog.getByText(/keeps taking mail until you finish the switch/)).toBeVisible();
  await dialog.getByLabel("Receive with").click();
  await page.getByRole("option", { name: "Cloudflare" }).click();
  await expectAccessible(page);
  const change = page.waitForRequest((request) => request.method() === "PUT" && request.url().endsWith("/providers"));
  await dialog.getByRole("button", { name: "Set up and switch" }).click();
  expect((await change).postDataJSON()).toEqual({
    receiving: { provider: "cloudflare", connectionId: cloudflareId },
    sending: { provider: "resend", connectionId: resendId },
  });

  await expect(card.getByText(/Switching: Resend keeps doing its part until you finish/)).toBeVisible();
  await expect(card.getByText("Received mail waits in a private R2 drop box", { exact: false })).toBeVisible();
  await expect(card.getByText("it needs the Workers Paid plan", { exact: false })).toBeVisible();
  // DNS changes now go through the domain's own Cloudflare connection.
  await expect(card.getByRole("button", { name: "Fix DNS" })).toBeVisible();
  await expect(card.getByRole("button", { name: "Change providers" })).toBeDisabled();
  await expectAccessible(page);

  await card.getByRole("button", { name: "Finish switch" }).click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm.getByText(/Resend stops what this domain no longer asks of it/)).toBeVisible();
  const finish = page.waitForRequest((request) => request.url().endsWith("/providers/finish"));
  await confirm.getByRole("button", { name: "Finish switch" }).click();
  expect((await finish).postDataJSON()).toEqual({ dnsMoved: true, switchId: "01984d40-67d0-7bd1-bb56-34c144239099" });
  await expect(page.getByText("Switch finished")).toBeVisible();
  expect(requests.length).toBeGreaterThan(0);
});
