import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Request, type Route, type TestInfo } from "@playwright/test";
import { signIn } from "./support/session";

// the admin area (Addresses, Domains, Settings) with the API mocked.

const hello = "01984d40-67d0-7bd1-bb56-34c144237001";
const batDomain = "01984d40-67d0-7bd1-bb56-34c144237002";
const newDomain = "01984d40-67d0-7bd1-bb56-34c144237003";
const trustedId = "01984d40-67d0-7bd1-bb56-34c144237004";

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

const resendConnection = { id: "01984d40-67d0-7bd1-bb56-34c144237010", provider: "resend", name: "My Resend" };

// a domain picks a receiving and a sending connection; each provider
// it uses has a setup with its own DNS records and webhook.
function domain(id: string, name: string, verified: boolean) {
  const setupId = `${id.slice(0, -4)}9${id.slice(-3)}`;
  const dnsRecords = [
    { id: `${id}-1`, setupId, providerRecord: "DKIM", name: `resend._domainkey.${name}`, type: "TXT", value: "p=public-key", ttl: "Auto", priority: null, status: verified ? "VERIFIED" : "PENDING" },
    { id: `${id}-2`, setupId, providerRecord: "Receiving", name, type: "MX", value: "inbound-smtp.example.com", ttl: "Auto", priority: 10, status: verified ? "VERIFIED" : "FAILED" },
  ];
  return {
    id,
    name,
    verification: { status: verified ? "VERIFIED" : "PENDING", checkedAt: "2026-11-14T09:00:00.000Z" },
    capabilities: { sending: verified, receiving: verified },
    receiving: resendConnection,
    sending: resendConnection,
    dnsAutomation: false,
    lifecycle: "ACTIVE",
    archivedAt: null,
    deletedAt: null,
    restoreStartedAt: null,
    cleanupPending: false,
    openReceipts: 0,
    purgePending: false,
    setups: [
      {
        id: setupId,
        provider: "resend",
        connectionId: resendConnection.id,
        connectionName: resendConnection.name,
        serves: { receiving: true, sending: true },
        switching: false,
        retired: false,
        notes: { canReceive: null, canSend: null, sendingNote: null, routingStatus: null },
        verification: { status: verified ? "VERIFIED" : "PENDING", checkedAt: "2026-11-14T09:00:00.000Z" },
        capabilities: { sending: verified, receiving: verified },
        webhook: {
          configured: true,
          status: verified ? "ENABLED" : "MISSING",
          checkedAt: "2026-11-14T09:00:00.000Z",
          lastValidAt: verified ? "2026-11-14T08:55:00.000Z" : null,
          secretStored: true,
        },
        dnsRecords,
      },
    ],
    dnsRecords,
  };
}

async function mockAdmin(page: Page) {
  const requests: Request[] = [];
  let conflict = false;
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    requests.push(request);
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (path === "/api/mailbox/summary") {
      return json(route, { data: { folders: {}, unread: 0, drafts: 0, unreadByAccount: {}, labels: [] } });
    }
    if (path === "/api/emails") {
      return json(route, { data: [], pagination: { limit: 50, total: 0, hasMore: false, nextCursor: null } });
    }
    if (path === "/api/accounts" && method === "GET") {
      return json(route, {
        data: [{ id: hello, emailAddress: "hello@bat.example", displayName: "Bat Labs", isActive: true, domainId: batDomain, createdAt: "2026-11-01T00:00:00.000Z" }],
      });
    }
    if (path === "/api/accounts" && method === "POST") return json(route, { data: { id: "new" } }, 201);
    if (path === "/api/accounts/domains") return json(route, { domains: [{ id: batDomain, name: "bat.example" }] });
    if (path.startsWith("/api/accounts/")) return json(route, { success: true });
    if (path === "/api/domains" && method === "GET") {
      return json(route, {
        data: [domain(batDomain, "bat.example", true), domain(newDomain, "shop.example", false)],
        integrations: { cloudflareDns: { configured: true } },
      });
    }
    if (path.endsWith("/dns/cloudflare") && method === "GET") {
      return json(route, {
        data: {
          provider: "cloudflare",
          zoneName: "shop.example",
          records: [
            { action: "CREATE", type: "MX", name: "shop.example", content: "inbound-smtp.example.com", priority: 10 },
            { action: conflict ? "CONFLICT" : "UNCHANGED", type: "TXT", name: "resend._domainkey.shop.example", content: "p=public-key", priority: null },
            {
              action: "UPDATE",
              type: "TXT",
              name: "_dmarc.shop.example",
              content: "v=DMARC1; p=quarantine; rua=mailto:reports@shop.example",
              priority: null,
              before: "v=DMARC1; p=none; rua=mailto:reports@shop.example",
            },
          ],
        },
      });
    }
    if (path.endsWith("/dns/cloudflare") && method === "POST") return json(route, { data: {} });
    if (path.startsWith("/api/domains/")) return json(route, { data: {} });
    if (path === "/api/trusted-senders") {
      return json(route, { data: [{ id: trustedId, address: "news@example.com", createdAt: "2026-11-14T00:00:00.000Z" }] });
    }
    if (path.startsWith("/api/trusted-senders/")) return json(route, { success: true });
    return json(route, { data: [] });
  });
  return {
    requests,
    setConflict: (value: boolean) => {
      conflict = value;
    },
  };
}

const isPhone = (testInfo: TestInfo) => testInfo.project.name.startsWith("phone");

async function expectAccessible(page: Page) {
  await page.waitForTimeout(500);
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.filter((violation) => ["serious", "critical"].includes(violation.impact ?? ""))).toEqual([]);
}

let admin: Awaited<ReturnType<typeof mockAdmin>>;
test.beforeEach(async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!);
  admin = await mockAdmin(page);
});

test("the account menu leads to the admin area, and /accounts still works", async ({ page }, testInfo) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name: "Addresses and domains" }).click();
  await expect(page).toHaveURL(/\/admin\/addresses$/);
  await expect(page.getByRole("heading", { name: "Addresses", level: 1 })).toBeVisible();
  if (!isPhone(testInfo)) {
    const nav = page.getByRole("navigation", { name: "Mail folders and addresses" });
    await expect(nav.getByRole("link", { name: "Domains" })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Back to mail" })).toBeVisible();
  }
  await page.goto("/accounts");
  await expect(page).toHaveURL(/\/admin\/addresses$/);
});

test("addresses: create one, and retiring names what changes", async ({ page }) => {
  await page.goto("/admin/addresses");
  await expect(page.getByText("hello@bat.example")).toBeVisible();
  await expectAccessible(page);

  await page.getByRole("button", { name: "New address" }).click();
  const dialog = page.getByRole("dialog", { name: "New address" });
  await dialog.getByLabel("Address").fill("sales");
  await dialog.getByLabel("Display name").fill("Sales team");
  await expectAccessible(page);
  const create = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/api/accounts"));
  await dialog.getByRole("button", { name: "Create address" }).click();
  expect((await create).postDataJSON()).toEqual({ name: "sales", domain: "bat.example", displayName: "Sales team" });
  await expect(page.getByText("sales@bat.example created")).toBeVisible();

  // Turning an address off is one step, and says what it means.
  await page.getByRole("button", { name: "Actions for hello@bat.example" }).click();
  const turnOff = page.waitForRequest((request) => request.method() === "PATCH");
  await page.getByRole("menuitem", { name: "Turn off" }).click();
  const off = await turnOff;
  expect(new URL(off.url()).pathname).toBe(`/api/accounts/${hello}`);
  expect(off.postDataJSON()).toEqual({ isActive: false });
  await expect(page.getByText("It won't send or receive until you turn it on.")).toBeVisible();

  await page.getByRole("button", { name: "Actions for hello@bat.example" }).click();
  await page.getByRole("menuitem", { name: "Retire" }).click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm.getByText("Retire hello@bat.example?")).toBeVisible();
  await expect(confirm.getByText(/All mail it already has stays in your mailbox/)).toBeVisible();
  await expectAccessible(page);
  const retire = page.waitForRequest((request) => request.method() === "DELETE");
  await confirm.getByRole("button", { name: "Retire" }).click();
  expect(new URL((await retire).url()).pathname).toBe(`/api/accounts/${hello}`);
});

test("domains: status, DNS records with their state, and Fix DNS shows the plan first", async ({ page }) => {
  await page.goto("/admin/domains");
  const shop = page.getByRole("listitem").filter({ hasText: "shop.example" });
  await expect(shop.getByText("Waiting for verification")).toBeVisible();
  await expect(shop.getByText("Setup needed")).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: "bat.example" }).getByText("Receiving: Resend")).toBeVisible();

  await shop.getByRole("button", { name: "Details" }).click();
  await expect(shop.getByText("Signs your mail so receivers can trust it")).toBeVisible();
  await expect(shop.getByText("Missing", { exact: true })).toBeVisible();
  await expect(shop.getByText("Wrong", { exact: true })).toBeVisible();
  await expect(shop.getByText("Not working, so new mail may not arrive.")).toBeVisible();
  // Keys live in Providers.
  await expect(shop.getByText("Keys and their rotation are in Providers.")).toBeVisible();
  await expect(shop.getByText("Resend · My Resend")).toBeVisible();
  await expectAccessible(page);

  await shop.getByRole("button", { name: "Fix DNS" }).click();
  const plan = page.getByRole("dialog", { name: "DNS changes for shop.example" });
  await expect(plan.getByText("Add", { exact: true })).toBeVisible();
  await expect(plan.getByText("Already right")).toBeVisible();
  // the exact values and priorities that will be written.
  await expect(plan.getByText("inbound-smtp.example.com")).toBeVisible();
  await expect(plan.getByText("10", { exact: true })).toBeVisible();
  await expect(plan.getByText("p=public-key")).toBeVisible();
  // DMARC raised from watching, before and after shown, with what it means for other senders.
  await expect(plan.getByText("Now", { exact: true })).toBeVisible();
  await expect(plan.getByText("v=DMARC1; p=none; rua=mailto:reports@shop.example")).toBeVisible();
  await expect(plan.getByText("Becomes", { exact: true })).toBeVisible();
  await expect(plan.getByText("v=DMARC1; p=quarantine; rua=mailto:reports@shop.example")).toBeVisible();
  await expect(plan.getByText(/If another service also sends mail as this domain/)).toBeVisible();
  await expectAccessible(page);
  // Nothing changes until the reader approves the exact plan.
  expect(admin.requests.filter((request) => request.method() === "POST" && request.url().includes("/dns/"))).toHaveLength(0);
  const apply = page.waitForRequest((request) => request.method() === "POST" && request.url().includes("/dns/cloudflare"));
  await plan.getByRole("button", { name: "Make 2 changes" }).click();
  expect((await apply).postDataJSON()).toEqual({ confirmed: true });

  admin.setConflict(true);
  await shop.getByRole("button", { name: "Fix DNS" }).click();
  const conflicted = page.getByRole("dialog", { name: "DNS changes for shop.example" });
  await expect(conflicted.getByRole("alert")).toContainText("nothing was changed");
  await expect(conflicted.getByRole("button", { name: "Make 2 changes" })).toBeDisabled();
  await expectAccessible(page);
});

test("settings: trusted senders can be removed, and appearance applies at once", async ({ page }) => {
  await page.goto("/admin/settings");
  await expect(page.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
  await expect(page.getByRole("list", { name: "Senders you trust" }).getByText("news@example.com").first()).toBeVisible();
  await expectAccessible(page);
  const remove = page.waitForRequest((request) => request.method() === "DELETE");
  await page.getByRole("button", { name: "Stop trusting news@example.com" }).click();
  expect(new URL((await remove).url()).pathname).toBe(`/api/trusted-senders/${trustedId}`);
  await page.getByRole("radio", { name: "Dark" }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await expectAccessible(page);
});
