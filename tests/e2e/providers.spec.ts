import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Request, type Route } from "@playwright/test";
import { signIn } from "./support/session";

// Admin → Providers, and adding a domain that picks how it receives and
// sends, with the API mocked.

const myResend = "01984d40-67d0-7bd1-bb56-34c144238001";
const workResend = "01984d40-67d0-7bd1-bb56-34c144238002";
const retiringKey = "01984d40-67d0-7bd1-bb56-34c144238003";
const domainId = "01984d40-67d0-7bd1-bb56-34c144238004";

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

function connection(id: string, name: string, isDefault: boolean, inUse: boolean) {
  return {
    id,
    provider: "resend",
    name,
    isDefault,
    capabilities: ["receiving", "sending", "domain_setup"],
    createdAt: "2026-11-01T00:00:00.000Z",
    key: {
      saved: true,
      hint: isDefault ? "re_AbC1…x9Zk" : "re_Qw7T…m2Lp",
      checkedAt: "2026-11-15T09:00:00.000Z",
      versions: [
        { id: `${id.slice(0, -1)}9`, status: "ACTIVE", verifiedAt: "2026-11-15T09:00:00.000Z", activatedAt: "2026-11-15T09:00:00.000Z", retiringAt: null },
        ...(isDefault
          ? [{ id: retiringKey, status: "RETIRING", keyHint: "re_Old1…k3Ya", verifiedAt: null, activatedAt: "2026-11-01T00:00:00.000Z", retiringAt: "2026-11-10T00:00:00.000Z" }]
          : []),
      ],
    },
    domains: inUse ? [{ id: domainId, name: "bat.example", receiving: true, sending: true }] : [],
  };
}

async function mockApi(page: Page) {
  const requests: Request[] = [];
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
        data: [
          connection(myResend, "My Resend", true, true),
          connection(workResend, "Work Resend", false, false),
        ],
        available: ["resend"],
      });
    }
    if (path === "/api/domains/dns-tokens") {
      return json(route, { data: [{ id: workResend, name: "Cloudflare DNS", keyHint: "…w4Qp", checkedAt: "2026-12-10T09:00:00.000Z" }] });
    }
    if (path.startsWith("/api/domains/dns-tokens/")) return json(route, { data: {} });
    if (path === "/api/providers" && method === "POST") {
      const body = request.postDataJSON() as { secret: string };
      if (body.secret === "re_wrong_key") {
        return json(route, { error: "x", code: "PROVIDER_KEY_INVALID" }, 422);
      }
      return json(route, { data: connection("01984d40-67d0-7bd1-bb56-34c144238005", "Side Resend", false, false) }, 201);
    }
    if (path.startsWith("/api/providers/") && method === "DELETE" && path.includes("/key/")) {
      return json(route, { data: connection(myResend, "My Resend", true, true) });
    }
    if (path.startsWith("/api/providers/") && method === "DELETE") return route.fulfill({ status: 204 });
    if (path.startsWith("/api/providers/")) return json(route, { data: connection(myResend, "My Resend", true, true) });
    if (path === "/api/domains" && method === "GET") return json(route, { data: [], integrations: {} });
    if (path === "/api/domains" && method === "POST") {
      return json(
        route,
        {
          data: {
            id: domainId,
            name: "shop.example",
            verification: { status: "PENDING", checkedAt: null },
            capabilities: { sending: false, receiving: true },
            receiving: { id: workResend, provider: "resend", name: "Work Resend" },
            sending: null,
            setups: [],
            dnsRecords: [],
          },
        },
        201,
      );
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

test("providers: connections with their default, capabilities, domains and only the ends of a key", async ({ page }) => {
  await page.goto("/admin/providers");
  await expect(page.getByRole("heading", { name: "Providers", level: 1 })).toBeVisible();
  const mine = page.getByRole("article", { name: "My Resend" });
  await expect(mine.getByText("Default")).toBeVisible();
  await expect(mine.getByText("Domain setup")).toBeVisible();
  await expect(mine.getByText("bat.example: receives and sends")).toBeVisible();
  await expect(mine.getByText(/^Key saved · last checked/)).toBeVisible();
  await expect(mine.getByText("re_AbC1…x9Zk")).toBeVisible();
  // Which key to revoke at the provider.
  await expect(mine.getByText("re_Old1…k3Ya")).toBeVisible();
  await expect(mine.getByLabel("Replace with a new key")).toHaveAttribute("type", "password");
  await expect(page.getByRole("article", { name: "Work Resend" }).getByText("No domains use it yet.")).toBeVisible();
  await expectAccessible(page);

  // A connection in use can't be removed.
  await mine.getByRole("button", { name: "Actions for My Resend" }).click();
  await expect(page.getByRole("menuitem", { name: "Remove" })).toBeDisabled();
  await page.keyboard.press("Escape");

  // Staged rotation: the old key goes only once the owner says it's revoked.
  await mine.getByRole("button", { name: "I've revoked it" }).click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm.getByText("Remove the previous key?")).toBeVisible();
  await expectAccessible(page);
  const retire = page.waitForRequest((request) => request.method() === "DELETE");
  await confirm.getByRole("button", { name: "Remove key" }).click();
  const retired = await retire;
  expect(new URL(retired.url()).pathname).toBe(`/api/providers/${myResend}/key/${retiringKey}`);
  expect(retired.postDataJSON()).toEqual({ confirmRevoked: true });

  const rotate = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/key"));
  await mine.getByLabel("Replace with a new key").fill("re_new_key_value");
  await mine.getByRole("button", { name: "Check and replace" }).click();
  expect((await rotate).postDataJSON()).toEqual({ secret: "re_new_key_value" });
});

test("providers: adding a connection checks the key, and a wrong key is named plainly", async ({ page }) => {
  await page.goto("/admin/providers");
  await page.getByRole("button", { name: "Add connection" }).click();
  const dialog = page.getByRole("dialog", { name: "Add a provider connection" });
  await dialog.getByLabel("Name").fill("Side Resend");
  await dialog.getByLabel("Resend API key (full access)").fill("re_wrong_key");
  await dialog.getByRole("button", { name: "Check and save" }).click();
  await expect(page.getByText("The provider didn't accept the key. Check it's active and copied completely.")).toBeVisible();
  await expectAccessible(page);

  const create = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/api/providers"));
  await dialog.getByLabel("Resend API key (full access)").fill("re_right_key");
  await dialog.getByRole("checkbox").check();
  await dialog.getByRole("button", { name: "Check and save" }).click();
  expect((await create).postDataJSON()).toEqual({
    provider: "resend",
    name: "Side Resend",
    secret: "re_right_key",
    makeDefault: true,
  });
  await expect(page.getByText("Side Resend saved")).toBeVisible();
});

test("domains: add one that receives through a chosen connection and sends with none", async ({ page }) => {
  await page.goto("/admin/domains");
  await page.getByRole("button", { name: "Add domain" }).click();
  const dialog = page.getByRole("dialog", { name: "Add a domain" });
  await dialog.getByLabel("Domain").fill("Shop.example");
  // Both directions start on the default connection.
  await expect(dialog.getByLabel("Receive with")).toContainText("Resend");
  await expect(dialog.getByLabel("Send with")).toContainText("Resend");
  await expectAccessible(page);

  await dialog.getByLabel("Send with").click();
  await page.getByRole("option", { name: "None" }).click();
  await dialog.locator("#new-domain-receiving-connection").click();
  await page.getByRole("option", { name: "Work Resend" }).click();

  const add = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/api/domains"));
  await dialog.getByRole("button", { name: "Add domain" }).click();
  expect((await add).postDataJSON()).toEqual({
    domain: "shop.example",
    receiving: { provider: "resend", connectionId: workResend },
    sending: null,
  });
  await expect(page.getByText("shop.example added")).toBeVisible();
  expect(requests.some((request) => request.url().includes("providerApiKey"))).toBe(false);
});

test("a saved Cloudflare DNS token can be renamed, replaced and removed", async ({ page }) => {
  const requests = await mockApi(page);
  await page.goto("/admin/providers");
  const tokens = page.getByRole("region", { name: "Cloudflare DNS tokens" });
  await expect(tokens.getByText("…w4Qp")).toBeVisible();
  const menu = tokens.getByRole("button", { name: "Actions for Cloudflare DNS" });
  const changed = (method: string) =>
    requests.filter((request) => request.method() === method && request.url().includes("/api/domains/dns-tokens/"));

  await menu.click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  await page.getByRole("dialog").getByLabel("Name").fill("Work domains");
  await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Token renamed")).toBeVisible();
  expect(changed("PATCH").at(-1)!.postDataJSON()).toEqual({ name: "Work domains" });

  await menu.click();
  await page.getByRole("menuitem", { name: "Replace" }).click();
  await page.getByRole("dialog").getByLabel("New Cloudflare API token").fill("new-example-token");
  await page.getByRole("dialog").getByRole("button", { name: "Check and replace" }).click();
  await expect(page.getByText("New token checked and in use")).toBeVisible();
  expect(changed("PATCH").at(-1)!.postDataJSON()).toEqual({ token: "new-example-token" });

  await menu.click();
  await page.getByRole("menuitem", { name: "Remove" }).click();
  await expect(page.getByText("Your DNS records stay as they are.", { exact: false })).toBeVisible();
  await page.getByRole("alertdialog").or(page.getByRole("dialog")).getByRole("button", { name: "Remove" }).click();
  await expect(page.getByText("Cloudflare DNS removed")).toBeVisible();
  expect(changed("DELETE")).toHaveLength(1);
});
