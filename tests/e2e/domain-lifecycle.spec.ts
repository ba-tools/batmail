import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "@playwright/test";
import { signIn } from "./support/session";

// archiving, restoring and deleting a domain from the
// domain screen, with the API mocked. Archiving says what stops inside Bat
// Inbox and what stays outside (and may still receive mail and cost);
// cleanup outside starts unticked. Archives live in their own tab; deleting
// needs the name typed and warns about backups.

const resendId = "01984d40-67d0-7bd1-bb56-34c144239301";
const domainId = "01984d40-67d0-7bd1-bb56-34c144239303";
const setupId = "01984d40-67d0-7bd1-bb56-34c144239310";

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

type Stage = "ACTIVE" | "ARCHIVED" | "RESTORING" | "GONE";

function domain(stage: Exclude<Stage, "GONE">) {
  const live = stage === "ACTIVE";
  return {
    id: domainId,
    name: "shop.example",
    verification: { status: "VERIFIED", checkedAt: null },
    capabilities: { sending: live, receiving: live },
    receiving: live ? { id: resendId, provider: "resend", name: "My Resend" } : null,
    sending: live ? { id: resendId, provider: "resend", name: "My Resend" } : null,
    setups: [
      {
        id: setupId,
        provider: "resend",
        connectionId: resendId,
        connectionName: "My Resend",
        serves: { receiving: live, sending: live },
        switching: false,
        retired: false,
        retiredRecords: [],
        notes: { canReceive: true, canSend: true, sendingNote: null, routingStatus: null },
        verification: { status: "VERIFIED", checkedAt: null },
        capabilities: { sending: true, receiving: true },
        webhook: { configured: true, status: "ENABLED", checkedAt: null, lastValidAt: null, secretStored: true },
        dnsRecords: [],
      },
    ],
    dnsRecords: [],
    dnsAutomation: false,
    switchId: null,
    lifecycle: stage,
    archivedAt: stage === "ACTIVE" ? null : "2026-12-07T10:00:00.000Z",
    deletedAt: null,
    restoreStartedAt: stage === "RESTORING" ? "2026-12-07T11:00:00.000Z" : null,
    cleanupPending: false,
    openReceipts: 0,
    purgePending: false,
  };
}

const hash = "a".repeat(64);

function plan(stage: Exclude<Stage, "GONE">) {
  return {
    domainId,
    name: "shop.example",
    lifecycle: stage,
    inside: {
      addresses: ["hello@shop.example", "team@shop.example"],
      messageCount: 12,
      draftCount: 1,
      pendingSends: 2,
      openReceipts: 0,
    },
    retained: [{ provider: "resend", connectionName: "My Resend", webhook: true, providerDomain: true }],
    cleanup: [
      { id: `provider:${setupId}`, kind: "provider_setup", provider: "resend", connectionName: "My Resend" },
      {
        id: `provider-domain:${setupId}`,
        kind: "provider_domain",
        provider: "resend",
        connectionName: "My Resend",
        resource: "domain",
      },
      // a record Batmail changed, still as it left it.
      {
        id: "dns:01984d40-67d0-7bd1-bb56-34c144239320",
        kind: "dns_record",
        provider: "cloudflare",
        connectionName: "Cloudflare DNS",
        dns: {
          action: "revert",
          type: "TXT",
          name: "send.shop.example",
          content: "v=spf1 include:_spf.google.com include:amazonses.com ~all",
          priority: null,
          newContent: "v=spf1 include:_spf.google.com ~all",
          newPriority: null,
          removes: ["include:amazonses.com"],
        },
      },
    ],
    cleanupBlocked: null,
    dnsRecords: [
      { type: "MX", name: "send.shop.example", value: "feedback-smtp.us-east-1.amazonses.com", priority: 10, reason: "adopted" },
    ],
    planHash: hash,
  };
}

async function mockApi(page: Page) {
  let stage: Stage = "ACTIVE";
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (path === "/api/mailbox/summary") {
      return json(route, { data: { folders: {}, unread: 0, drafts: 0, unreadByAccount: {}, labels: [] } });
    }
    if (path === "/api/accounts") return json(route, { data: [] });
    if (path === "/api/providers" && method === "GET") {
      return json(route, {
        data: [
          {
            id: resendId,
            provider: "resend",
            name: "My Resend",
            isDefault: true,
            status: "ACTIVE",
            capabilities: ["receiving", "sending", "domain_setup"],
            domains: [],
          },
        ],
        available: ["resend"],
      });
    }
    if (path === "/api/domains" && method === "GET") {
      return json(route, { data: stage === "GONE" ? [] : [domain(stage)], integrations: {} });
    }
    if (path.endsWith("/lifecycle") && stage !== "GONE") return json(route, { data: plan(stage) });
    if (path.endsWith("/archive") && method === "POST") {
      stage = "ARCHIVED";
      return json(route, { data: { lifecycle: "ARCHIVED", openReceipts: 0, cleanup: { pending: false, errorCode: null } } });
    }
    if (path.endsWith("/restore") && method === "POST") {
      // Its providers are set up; verification is still to come.
      stage = "RESTORING";
      return json(route, { data: { lifecycle: "RESTORING", errorCode: "DOMAIN_NOT_VERIFIED" } });
    }
    if (path.endsWith("/restore/cancel") && method === "POST") {
      stage = "ARCHIVED";
      return json(route, { data: null });
    }
    if (path.endsWith("/delete") && method === "POST") {
      stage = "GONE";
      return json(route, { data: { lifecycle: "DELETED", openReceipts: 0, cleanup: { pending: false, errorCode: null } } });
    }
    return json(route, { data: [] });
  });
}

async function expectAccessible(page: Page) {
  await page.waitForTimeout(500);
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.filter((violation) => ["serious", "critical"].includes(violation.impact ?? ""))).toEqual([]);
}

let keyWarnings: string[] = [];

test.beforeEach(async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!);
  await mockApi(page);
  // Regression: the closed archive and restore dialogs once shared a key.
  keyWarnings = [];
  page.on("console", (message) => {
    if (/two children with the same key/.test(message.text())) keyWarnings.push(message.text());
  });
});

test.afterEach(() => {
  expect(keyWarnings).toEqual([]);
});

test("domains: archive, restore, cancel and delete a domain; nothing outside is ticked", async ({ page }) => {
  await page.goto("/admin/domains");
  const card = page.getByRole("listitem").filter({ hasText: "shop.example" });
  await card.getByRole("button", { name: "Details" }).click();
  await card.getByRole("button", { name: "Archive" }).click();

  // What stops inside, what stays outside, and nothing ticked.
  const dialog = page.getByRole("dialog", { name: "Archive shop.example?" });
  await expect(dialog.getByText("It stops receiving and sending now.")).toBeVisible();
  await expect(dialog.getByText(/2 addresses become read-only history, and the names are free to use again/)).toBeVisible();
  await expect(dialog.getByText("12 emails are kept, read-only.")).toBeVisible();
  await expect(dialog.getByText(/2 emails not yet accepted by a provider are cancelled and never sent/)).toBeVisible();
  await expect(dialog.getByText(/Nothing changes unless you tick it below/)).toBeVisible();
  await expect(dialog.getByText(/may keep accepting mail for the domain/)).toBeVisible();
  const boxes = dialog.getByRole("checkbox");
  await expect(boxes).toHaveCount(3);
  await expect(
    dialog.getByText("Edit the TXT send.shop.example record: take out include:amazonses.com, which Batmail added"),
  ).toBeVisible();
  for (const box of await boxes.all()) await expect(box).not.toBeChecked();
  await dialog.getByRole("button", { name: "1 DNS record stays" }).click();
  await expect(dialog.getByText(/MX send.shop.example 10 feedback-smtp/)).toBeVisible();
  await expect(dialog.getByText(/It was already there when Batmail set the domain up/)).toBeVisible();
  await expectAccessible(page);
  const archive = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/archive"));
  await dialog.getByRole("button", { name: "Archive" }).click();
  expect((await archive).postDataJSON()).toEqual({ cleanup: [], planHash: hash });
  await expect(page.getByText("shop.example archived")).toBeVisible();

  // It moves to Archived.
  await expect(page.getByRole("tab", { name: "Active (0)" })).toBeVisible();
  await page.getByRole("tab", { name: "Archived (1)" }).click();
  const archived = page.getByRole("list", { name: "Archived domains" }).getByRole("listitem");
  await expect(archived.getByText("Archived", { exact: true })).toBeVisible();
  await expect(archived.getByText(/Its mail is read-only; its addresses are free to use again/)).toBeVisible();
  await expectAccessible(page);

  // Restore, with the providers it had.
  await archived.getByRole("button", { name: "Restore" }).click();
  const restoring = page.getByRole("dialog", { name: "Restore shop.example" });
  await expect(restoring.getByText(/Mail sent to it while it was archived isn't collected/)).toBeVisible();
  await expectAccessible(page);
  const restore = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/restore"));
  await restoring.getByRole("button", { name: "Restore" }).click();
  expect((await restore).postDataJSON()).toEqual({
    receiving: { provider: "resend", connectionId: resendId },
    sending: { provider: "resend", connectionId: resendId },
  });
  await expect(page.getByText(/shop.example isn't restored yet/)).toBeVisible();
  await expect(archived.getByText("Being restored", { exact: true })).toBeVisible();
  await expect(archived.getByText(/Its addresses are reserved for a day/)).toBeVisible();

  // Cancelled: archived again.
  await archived.getByRole("button", { name: "Cancel restore" }).click();
  await expect(page.getByText("Restore cancelled. The domain is archived again.")).toBeVisible();
  await expect(archived.getByRole("button", { name: "Restore" })).toBeVisible();

  // Delete for good: the name typed, the backup caveat shown.
  await archived.getByRole("button", { name: "Delete" }).click();
  const deleting = page.getByRole("dialog", { name: "Delete shop.example for good?" });
  await expect(deleting.getByText("2 addresses are deleted: hello@shop.example, team@shop.example")).toBeVisible();
  await expect(deleting.getByText(/12 emails are deleted, with their attachments/)).toBeVisible();
  await expect(deleting.getByText("1 draft is deleted.")).toBeVisible();
  await expect(deleting.getByText(/Backups made before now may still contain this mail/)).toBeVisible();
  for (const box of await deleting.getByRole("checkbox").all()) await expect(box).not.toBeChecked();
  const confirm = deleting.getByRole("button", { name: "Delete for good" });
  await expect(confirm).toBeDisabled();
  await deleting.getByLabel("Type shop.example to delete it").fill("shop.tes");
  await expect(confirm).toBeDisabled();
  await deleting.getByLabel("Type shop.example to delete it").fill("shop.example");
  await deleting.getByLabel("Remove what Batmail set up at Resend (My Resend): its webhook and receiving rules").check();
  await deleting.getByRole("checkbox").nth(2).check();
  await expectAccessible(page);
  const remove = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/delete"));
  await confirm.click();
  expect((await remove).postDataJSON()).toEqual({
    confirmName: "shop.example",
    cleanup: [`provider:${setupId}`, "dns:01984d40-67d0-7bd1-bb56-34c144239320"],
    planHash: hash,
  });
  await expect(page.getByText("shop.example deleted")).toBeVisible();
  await expect(page.getByText("No archived domains")).toBeVisible();
});
