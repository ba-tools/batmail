import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page, type Request, type Route, type TestInfo } from "@playwright/test";
import { mockLiveUpdates } from "./support/live-updates";
import { signIn } from "./support/session";
import {
  applyUpdate,
  effectiveProgress,
  initialProgress,
  setupStage,
  type OnboardingProgress,
  type OnboardingUpdate,
} from "../../src/modules/onboarding/domain/onboarding";

// The guided setup in its own layout, every step, with the API mocked: the
// progress lives in this mock, and is shown by the server's own rules.

const cloudflareId = "01984d40-67d0-7bd1-bb56-34c144239001";
const resendId = "01984d40-67d0-7bd1-bb56-34c144239002";
const domainId = "01984d40-67d0-7bd1-bb56-34c144239003";
const addressId = "01984d40-67d0-7bd1-bb56-34c144239004";

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

type Options = {
  publicAddress?: boolean;
  progress?: Partial<OnboardingProgress>;
  /** Start with the providers connected, a domain and an address. */
  setUp?: { receiving: boolean; sending: boolean };
  /** Start with example.com added and nothing else. */
  bareDomain?: boolean;
  /** Providers connected before (with or without a domain). */
  connected?: Array<"cloudflare" | "resend">;
  /** Where backups go: this machine's folder unless said otherwise. */
  backups?: Record<string, unknown>;
};

/** Backup settings as a new install has them: a folder on this machine. */
const folderBackups = {
  enabled: true,
  destination: "FOLDER",
  folderPath: null,
  defaultFolder: "/backups",
  bucketName: null,
  bucketPrefix: null,
  bucketEndpoint: null,
  bucketRegion: null,
  bucketAccessKeyId: null,
  bucketSecretStored: false,
  keepCount: 7,
  last: null,
  running: false,
  staysHere: true,
};

type Ways = { receiving: boolean; sending: boolean };

function connection(id: string, provider: "cloudflare" | "resend", name: string) {
  return {
    id,
    provider,
    name,
    isDefault: true,
    capabilities: ["receiving", "sending", "domain_setup"],
    createdAt: "2026-12-01T00:00:00.000Z",
    key: { saved: true, hint: provider === "resend" ? "re_AbC1…x9Zk" : "…w4Qp", checkedAt: "2026-12-01T00:00:00.000Z", versions: [] },
    domains: [],
  };
}

/** How the domain's records stand: as Batmail's lookup has them, then confirmed by the provider. */
type DnsStatus = "NOT_STARTED" | "WRONG" | "MISSING" | "FOUND" | "STOPPED" | "VERIFIED";

function domain(dns: DnsStatus, ways: Ways = { receiving: true, sending: true }, receiver: "cloudflare" | "resend" = "resend") {
  const served = ways.receiving || ways.sending;
  const verified = dns === "VERIFIED";
  const status = verified ? "VERIFIED" : dns === "FOUND" ? "PENDING" : "NOT_STARTED";
  const started = dns !== "NOT_STARTED";
  const lookup = !started ? null : dns === "STOPPED" ? "MISSING" : verified ? "FOUND" : dns;
  const now = new Date().toISOString();
  const dnsRecords = [
    { id: `${domainId}-1`, setupId: `${domainId}-s`, providerRecord: "DKIM", name: "resend._domainkey", type: "TXT", value: "p=public-key", ttl: "Auto", priority: null, status, lookupStatus: dns === "WRONG" ? "FOUND" : lookup, lookupValue: null },
    { id: `${domainId}-2`, setupId: `${domainId}-s`, providerRecord: "Receiving", name: "example.com", type: "MX", value: "inbound.example.net", ttl: "Auto", priority: 10, status, lookupStatus: lookup, lookupValue: dns === "WRONG" ? "mail.example.org" : null },
  ];
  const summary = { id: resendId, provider: "resend", name: "My Resend" };
  return {
    id: domainId,
    name: "example.com",
    verification: { status: served ? status : "UNKNOWN", checkedAt: "2026-12-10T09:00:00.000Z" },
    dnsCheck: { startedAt: started ? now : null, checkedAt: started ? now : null, nextAt: started && !verified && dns !== "STOPPED" ? now : null },
    capabilities: { sending: verified && ways.sending, receiving: verified && ways.receiving },
    receiving: ways.receiving ? (receiver === "resend" ? summary : { id: cloudflareId, provider: "cloudflare", name: "My Cloudflare" }) : null,
    sending: ways.sending ? summary : null,
    dnsAutomation: false,
    switchId: null,
    lifecycle: "ACTIVE",
    archivedAt: null,
    deletedAt: null,
    restoreStartedAt: null,
    cleanupPending: false,
    openReceipts: 0,
    purgePending: false,
    setups: served ? [
      {
        id: `${domainId}-s`,
        provider: "resend",
        connectionId: resendId,
        connectionName: "My Resend",
        serves: ways,
        switching: false,
        retired: false,
        retiredRecords: [],
        notes: { canReceive: null, canSend: null, sendingNote: null, receivingNote: null, routingStatus: null, region: null, sandbox: null },
        verification: { status, checkedAt: "2026-12-10T09:00:00.000Z" },
        capabilities: { sending: verified, receiving: verified },
        webhook: { configured: false, throughQueue: false, fetched: true, status: "MISSING", checkedAt: null, lastValidAt: null, secretStored: false },
        dnsRecords,
      },
    ] : [],
    dnsRecords: served ? dnsRecords : [],
  };
}

const address = {
  id: addressId,
  emailAddress: "hello@example.com",
  displayName: "Example Team",
  signatureHtml: null,
  isActive: true,
  domainId,
  createdAt: "2026-12-10T09:05:00.000Z",
};

async function mockApi(page: Page, options: Options = {}) {
  const requests: Request[] = [];
  const connected = options.connected ?? (options.setUp ? ["resend"] : []);
  const state = {
    // As the server does: what an install with nothing stored starts with.
    progress: {
      ...initialProgress(options.setUp ? "ready" : options.bareDomain ? "providers" : "domain"),
      ...options.progress,
    } as OnboardingProgress,
    connections: connected.map((provider) =>
      connection(provider === "cloudflare" ? cloudflareId : resendId, provider, provider === "cloudflare" ? "My Cloudflare" : "My Resend"),
    ),
    /** example.com's directions, once added. */
    domain: options.setUp ?? (options.bareDomain ? { receiving: false, sending: false } : null) as Ways | null,
    receiver: "resend" as "cloudflare" | "resend",
    dns: (options.setUp ? "VERIFIED" : "NOT_STARTED") as DnsStatus,
    /** What the next check finds. */
    dnsAnswer: "MISSING" as DnsStatus,
    /** Where the domain's DNS is, the tokens saved for it, and what refuses one or stands in a record's way. */
    dnsHost: null as "cloudflare" | null,
    dnsTokens: [] as Array<{ id: string; name: string; keyHint: string; checkedAt: string }>,
    previewError: "DNS_PROVIDER_NOT_CONFIGURED" as string | null,
    tokenError: null as string | null,
    applyError: null as string | null,
    dnsConflict: false,
    /** What the providers say to a new key, and to setting the domain up. */
    keyError: null as string | null,
    setUpError: null as string | null,
    addresses: options.setUp ? [address] : ([] as (typeof address)[]),
    domainBodies: [] as unknown[],
    providerBodies: [] as unknown[],
    /** What was asked for mailboxes, and the status that refuses a new one. */
    addressBodies: [] as unknown[],
    addressError: null as number | null,
    /** Whether the install has a public address (changes after init and a restart). */
    publicAddress: options.publicAddress ?? true,
    backups: { ...folderBackups, ...options.backups } as Record<string, unknown>,
    backupBodies: [] as Record<string, unknown>[],
  };
  const setup = () =>
    setupStage(
      state.domain
        ? [{ id: domainId, hasProvider: state.domain.receiving || state.domain.sending, hasAddress: state.addresses.length > 0 }]
        : [],
      state.progress.domainId,
    );
  const view = () => {
    const where = setup();
    return {
      ...effectiveProgress(state.progress, where),
      facts: { activeDomains: state.domain ? 1 : 0, publicAddress: state.publicAddress, stage: where.stage },
    };
  };
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    requests.push(request);
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (path === "/api/onboarding" && method === "GET") return json(route, { data: view() });
    if (path === "/api/onboarding" && method === "PATCH") {
      state.progress = applyUpdate(effectiveProgress(state.progress, setup()), request.postDataJSON() as OnboardingUpdate);
      return json(route, { data: view() });
    }
    if (path === "/api/mailbox/summary") {
      return json(route, { data: { folders: {}, unread: 0, drafts: 0, starred: 0, unreadByAccount: {}, labels: [] } });
    }
    if (path === "/api/providers" && method === "GET") {
      return json(route, { data: state.connections, available: ["resend", "cloudflare", "ses"] });
    }
    if (path === "/api/providers" && method === "POST") {
      if (state.keyError) return json(route, { error: "Refused", code: state.keyError }, 422);
      const body = request.postDataJSON() as { provider: "cloudflare" | "resend"; name: string };
      const added = connection(body.provider === "cloudflare" ? cloudflareId : resendId, body.provider, body.name);
      state.connections.push(added);
      return json(route, { data: added }, 201);
    }
    if (path === "/api/domains" && method === "GET") {
      return json(route, {
        data: state.domain ? [domain(state.dns, state.domain, state.receiver)] : [],
        integrations: { cloudflareDns: { configured: false } },
      });
    }
    if (path === "/api/domains" && method === "POST") {
      state.domainBodies.push(request.postDataJSON());
      state.domain = { receiving: false, sending: false };
      return json(route, { data: domain("NOT_STARTED", state.domain) }, 201);
    }
    if (path === `/api/domains/${domainId}/providers` && method === "PUT") {
      if (state.setUpError) return json(route, { error: "Refused", code: state.setUpError }, 422);
      const body = request.postDataJSON() as { receiving: { provider: "cloudflare" | "resend" } | null; sending: unknown };
      state.providerBodies.push(body);
      state.receiver = body.receiving?.provider ?? "resend";
      state.domain = { receiving: body.receiving !== null, sending: body.sending !== null };
      return json(route, { data: domain("NOT_STARTED", state.domain) });
    }
    if (path === `/api/domains/${domainId}/verify`) {
      state.dns = state.dnsAnswer;
      return json(route, { data: {}, restore: null });
    }
    if (path === `/api/domains/${domainId}/dns/host`) return json(route, { data: { host: state.dnsHost } });
    if (path === "/api/domains/dns-tokens") return json(route, { data: state.dnsTokens });
    if (path === `/api/domains/${domainId}/dns/cloudflare/token`) {
      if (state.tokenError) return json(route, { error: "Refused", code: state.tokenError }, 422);
      const { name } = request.postDataJSON() as { name: string };
      const saved = { id: resendId, name, keyHint: "…w4Qp", checkedAt: "2026-12-10T09:00:00.000Z" };
      state.dnsTokens.push(saved);
      state.previewError = null;
      return json(route, { data: saved });
    }
    if (path === `/api/domains/${domainId}/dns/cloudflare` && method === "GET") {
      if (state.previewError) return json(route, { error: "Refused", code: state.previewError }, 409);
      return json(route, {
        data: {
          provider: "cloudflare",
          zoneName: "example.com",
          records: [
            { action: "CREATE", type: "TXT", name: "resend._domainkey.example.com", content: "p=public-key", priority: null },
            { action: state.dnsConflict ? "CONFLICT" : "CREATE", type: "MX", name: "example.com", content: "inbound.example.net", priority: 10 },
          ],
        },
      });
    }
    if (path === `/api/domains/${domainId}/dns/cloudflare`) {
      if (state.applyError) return json(route, { error: "Refused", code: state.applyError }, 503);
      state.dns = "FOUND";
      return json(route, { data: {} });
    }
    if (path.startsWith("/api/domains/")) return json(route, { data: {} });
    if (path === "/api/accounts/domains") {
      return json(route, { domains: state.domain ? [{ id: domainId, name: "example.com" }] : [] });
    }
    if (path === "/api/accounts" && method === "GET") {
      return json(route, { data: new URL(request.url()).searchParams.get("scope") ? [] : state.addresses });
    }
    if (path === "/api/accounts" && method === "POST") {
      state.addressBodies.push(request.postDataJSON());
      if (state.addressError) return json(route, { error: "Refused" }, state.addressError);
      state.addresses.push(address);
      return json(route, { data: address }, 201);
    }
    if (path.startsWith("/api/accounts/")) {
      if (method === "PATCH") state.addressBodies.push(request.postDataJSON());
      return json(route, { success: true });
    }
    if (path === "/api/emails") {
      return json(route, { data: [], pagination: { limit: 50, total: 0, hasMore: false, nextCursor: null } });
    }
    if (path === "/api/push/config") return json(route, { enabled: false, publicKey: null });
    if (path === "/api/operations/backups") {
      if (method === "PUT") {
        const { bucketSecretAccessKey: _secret, ...body } = request.postDataJSON() as Record<string, unknown>;
        void _secret;
        state.backupBodies.push(body);
        // As the server decides it: another service's address is away from this machine.
        const staysHere = body.destination === "FOLDER" || !body.bucketEndpoint;
        state.backups = { ...state.backups, ...body, bucketSecretStored: true, staysHere };
      }
      return json(route, { data: state.backups });
    }
    return json(route, { data: [] });
  });
  return { requests, state };
}

const isPhone = (testInfo: TestInfo) => testInfo.project.name.startsWith("phone");

async function expectAccessible(page: Page) {
  await page.waitForTimeout(300);
  // A notice fading out is faint for a moment.
  await expect(page.locator('[data-sonner-toast][data-removed="true"]')).toHaveCount(0);
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.filter((violation) => ["serious", "critical"].includes(violation.impact ?? ""))).toEqual([]);
}

/** The sidebar: always there from 768 px, in a sheet on a phone. */
async function sidebar(page: Page, testInfo: TestInfo) {
  if (!isPhone(testInfo)) return page.locator('[data-slot="sidebar"]').first();
  await page.getByRole("button", { name: "Show or hide navigation" }).first().click();
  return page.getByRole("dialog");
}

const heading = (page: Page, name: string) => page.getByRole("heading", { name, level: 1 });

function patches(requests: Request[]) {
  return requests
    .filter((request) => request.method() === "PATCH" && new URL(request.url()).pathname === "/api/onboarding")
    .map((request) => request.postDataJSON() as OnboardingUpdate);
}

test.beforeEach(async ({ context, baseURL, page }) => {
  await signIn(context, baseURL!);
  await mockLiveUpdates(page);
});

const inbound = (page: Page) => page.getByRole("group", { name: "Receiving Mails Inbound" });
const outbound = (page: Page) => page.getByRole("group", { name: "Sending Mails Outbound" });
/** Chooses a provider the way an owner does: by clicking its card. */
const choose = (group: Locator, title: string) => group.locator("label").filter({ hasText: title }).click();

test("a new install opens on the setup in its own layout, and can't set it aside", async ({ page }, testInfo) => {
  await mockApi(page);
  await page.goto("/");
  await expect(heading(page, "Set up your domain")).toBeVisible();
  await expect(page.getByText("Use any domain you own.", { exact: false })).toBeVisible();
  await expect(page.getByRole("link", { name: /Restore a backup instead/ })).toHaveAttribute(
    "href",
    "https://github.com/ba-tools/batmail/blob/main/docs/backups.md",
  );

  // The steps are across the top.
  await expect(page.getByRole("progressbar", { name: "Step 1 of 3" })).toBeVisible();
  const steps = page.getByRole("navigation", { name: "Setup steps" });
  if (isPhone(testInfo)) {
    await expect(page.getByRole("banner").getByText("Step 1 of 3")).toBeVisible();
    await expect(steps).toBeHidden();
  } else {
    await expect(steps.getByRole("button")).toHaveCount(3);
    await expect(steps.getByRole("button", { name: "Your domain" })).toHaveAttribute("aria-current", "step");
    await expect(steps.getByRole("button", { name: "Provider details" })).toBeDisabled();
  }

  // No sidebar and nothing of the mailbox; the account button stays.
  await expect(page.locator('[data-slot="sidebar"]')).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Show or hide navigation" })).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "Folders", exact: true })).toHaveCount(0);
  await expect(page.getByRole("searchbox")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Compose" })).toHaveCount(0);
  await expect(page.locator('[data-slot="account-slot"]').getByRole("button")).toBeVisible();

  // The footer stays in view while the page scrolls.
  const footer = page.getByRole("contentinfo");
  await expect(footer.getByText("Your data, keys & configurations never leave your server")).toBeInViewport();
  await expect(footer.getByText(/^© \d{4} BA Tools$/)).toBeInViewport();
  await expect(footer.getByRole("link", { name: "Documentation" })).toBeVisible();
  await outbound(page).getByText("No outbound").scrollIntoViewIfNeeded();
  await expect(footer.getByText(/^© \d{4} BA Tools$/)).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // The first step only goes forward, and nothing works until it is done.
  await expect(page.getByRole("button", { name: "Continue" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Back" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Finish later" })).toHaveCount(0);
  await expectAccessible(page);
});

test("the domain name is checked before anything is added", async ({ page }) => {
  const api = await mockApi(page);
  await page.goto("/setup");
  const field = page.getByRole("textbox", { name: "Domain name" });
  await expect(inbound(page)).toBeVisible();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("Enter your domain name.")).toBeVisible();
  await expect(field).toBeFocused();
  for (const wrong of ["example", "https://example.com", "you@example.com", "192.0.2.1"]) {
    await field.fill(wrong);
    await expect(field).toHaveAttribute("aria-invalid", "true");
    await expect(page.getByText("Enter a domain or a subdomain", { exact: false })).toBeVisible();
  }
  await expectAccessible(page);
  await field.press("Enter");
  expect(api.state.domainBodies).toEqual([]);
  await field.fill("mail.example.com");
  await expect(field).not.toHaveAttribute("aria-invalid", "true");
  await field.press("Enter");
  await expect(heading(page, "Set up your providers for example.com")).toBeVisible();
  expect(api.state.domainBodies).toMatchObject([{ domain: "mail.example.com" }]);
});

test("signing in opens the setup at what the install lacks, even after Finish later", async ({ page }) => {
  const api = await mockApi(page, { bareDomain: true, progress: { status: "later", step: "address" } });
  await page.goto("/");
  // A domain with no provider: the first step, with the domain filled in.
  await expect(heading(page, "Set up your domain")).toBeVisible();
  const field = page.getByRole("textbox", { name: "Domain name" });
  await expect(field).toHaveValue("example.com");
  await expect(field).toHaveAttribute("readonly", "");
  await expect(page.getByRole("button", { name: "Finish later" })).toHaveCount(0);
  await page.getByRole("button", { name: "Use a different domain" }).click();
  await expect(field).toHaveValue("");
  await expect(field).toBeEditable();
  await page.getByRole("button", { name: "Use example.com" }).click();
  await expect(field).toHaveValue("example.com");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(heading(page, "Set up your providers for example.com")).toBeVisible();
  // It was added before, so it isn't added again.
  expect(api.state.domainBodies).toEqual([]);

  // Providers but no address: the address.
  api.state.domain = { receiving: true, sending: true };
  api.state.progress = { ...api.state.progress, status: "later" };
  await page.reload();
  await expect(heading(page, "Create a mailbox")).toBeVisible();
  await expect(page.getByText("One step left before you can use Batmail", { exact: false })).toBeVisible();

  // Set up meanwhile: the inbox.
  api.state.addresses.push(address);
  api.state.progress = { ...api.state.progress, status: "done" };
  await page.goto("/");
  await expect(page.getByRole("navigation", { name: "Folders" }).getByRole("link", { name: /^Inbox/ })).toBeVisible();
  await expect(heading(page, "Create a mailbox")).toHaveCount(0);
});

test("the whole setup: domain and providers, keys and DNS records, the mailbox, then the inbox", async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  const api = await mockApi(page);
  // Opened by the mailbox page, it goes on at its own address.
  await page.goto("/");
  await expect(page).toHaveURL(/\/setup$/);

  // The domain and who carries its mail, on one page.
  await expect(heading(page, "Set up your domain")).toBeVisible();
  for (const group of [inbound(page), outbound(page)]) await expect(group.getByRole("radio", { name: "Resend" })).toBeChecked();
  for (const group of [inbound(page), outbound(page)]) {
    await expect(group.getByRole("radio")).toHaveCount(4);
    for (const logo of ["resend", "ses", "cloudflare"]) await expect(group.locator(`[data-logo="${logo}"]`)).toBeVisible();
    await expect(group.getByText("Supports both sending & receiving. No public address needed.")).toBeVisible();
    await expect(group.getByText("Uses queues. No public address needed.")).toBeVisible();
  }
  await expect(inbound(page).getByText("Free receiving. Needs a public address.")).toBeVisible();
  await choose(inbound(page), "AWS SES");
  await expect(inbound(page).getByRole("radio", { name: "AWS SES" })).toBeChecked();
  await expect(inbound(page).getByRole("radio", { name: "Resend" })).not.toBeChecked();
  await choose(inbound(page), "Cloudflare");
  await page.getByRole("textbox", { name: "Domain name" }).fill("Example.com");
  await page.getByRole("button", { name: "Continue" }).click();

  await expect(heading(page, "Set up your providers for example.com")).toBeFocused();
  expect(api.state.domainBodies).toEqual([{ domain: "example.com", receiving: null, sending: null, providersLater: true }]);
  expect(patches(api.requests)).toEqual([
    { domainId, choices: { receiving: "cloudflare", sending: "resend" }, complete: "domain", step: "connect" },
  ]);

  // Back keeps the domain and the choices.
  await page.getByRole("button", { name: "Back" }).click();
  await expect(page.getByRole("textbox", { name: "Domain name" })).toHaveValue("example.com");
  await expect(inbound(page).getByRole("radio", { name: "Cloudflare" })).toBeChecked();
  await page.getByRole("button", { name: "Continue" }).click();
  expect(api.state.domainBodies).toHaveLength(1);

  // Provider details: each key checked before saving, with a link to make one.
  await expect(heading(page, "Set up your providers for example.com")).toBeVisible();
  await expect(page.getByText("Receives mail for example.com")).toBeVisible();
  await expect(page.getByText("Sends mail for example.com")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Add a public address" })).toHaveCount(0);
  const cloudflareKey = page.getByRole("link", { name: /Create a Cloudflare key/ });
  const href = new URL((await cloudflareKey.getAttribute("href"))!);
  expect(href.origin + href.pathname).toBe("https://dash.cloudflare.com/profile/api-tokens");
  expect(JSON.parse(href.searchParams.get("permissionGroupKeys")!)).toContainEqual({ key: "dns", type: "edit" });
  await expect(cloudflareKey).toHaveAttribute("target", "_blank");
  await expect(page.getByRole("button", { name: "Continue" })).toBeDisabled();
  await expectAccessible(page);

  await page.getByRole("button", { name: "Connect Cloudflare" }).click();
  const dialog = page.getByRole("dialog", { name: "Add a provider connection" });
  await dialog.getByLabel("Name").fill("My Cloudflare");
  await dialog.getByLabel("Cloudflare account ID").fill("0123456789abcdef0123456789abcdef");
  await dialog.getByLabel("Cloudflare API token").fill("example-cloudflare-token");
  await expectAccessible(page);
  await dialog.getByRole("button", { name: "Check and save" }).click();
  await expect(page.getByText("Connected as My Cloudflare")).toBeVisible();

  // Resend's key is pasted on the page itself. With another provider
  // chosen too, the domain is set up when the owner says so.
  await page.getByLabel("Resend API key").fill("re_example_key_123");
  await page.getByRole("button", { name: "Check key" }).click();
  await expect(page.getByText("Connected", { exact: true })).toBeVisible();
  const added = api.requests.filter((request) => request.method() === "POST" && request.url().endsWith("/api/providers"));
  expect(added.map((request) => (request.postDataJSON() as { provider: string }).provider)).toEqual(["cloudflare", "resend"]);
  expect(api.state.providerBodies).toEqual([]);
  await page.getByRole("button", { name: "Set up example.com" }).click();

  // Its records show on the same page.
  await expect(page.getByRole("heading", { name: "Add these DNS records" })).toBeVisible();
  expect(api.state.providerBodies).toEqual([
    {
      receiving: { provider: "cloudflare", connectionId: cloudflareId },
      sending: { provider: "resend", connectionId: resendId },
    },
  ]);
  await expect(page.getByText("resend._domainkey")).toBeVisible();
  // Going on before the records are verified is fine.
  await page.getByRole("button", { name: "Continue" }).click();
  expect(patches(api.requests).at(-1)).toEqual({ complete: "connect", step: "address" });

  // The mailbox, on this domain, with its fields on the page.
  await expect(heading(page, "Create a mailbox")).toBeVisible();
  await expect(page.getByRole("button", { name: "Finish later" })).toHaveCount(0);
  await expect(page.getByText("example.com is still being verified", { exact: false })).toBeVisible();
  const email = page.getByRole("textbox", { name: "Email address" });
  const create = page.getByRole("button", { name: "Create mailbox" });
  await expect(page.getByText("@example.com", { exact: true })).toBeVisible();
  await create.click();
  await expect(page.getByText("Enter the part before the @.")).toBeVisible();
  await email.fill("two words");
  await create.click();
  await expect(page.getByText("Use only letters, numbers", { exact: false })).toBeVisible();
  await expect(email).toBeFocused();
  expect(api.state.addressBodies).toEqual([]);
  await email.fill("hello");
  api.state.addressError = 409;
  await create.click();
  await expect(page.getByText("hello@example.com is already in use. Choose another.")).toBeVisible();
  await expectAccessible(page);
  api.state.addressError = null;
  await page.getByLabel("Display name").fill("Example Team");
  const signature = page.getByRole("textbox", { name: "Signature" });
  await expect(page.getByRole("toolbar", { name: "Formatting" }).getByRole("button", { name: "Bold" })).toBeVisible();
  await signature.fill("Jane");
  // A link added to the signature doesn't send the form around it.
  await page.getByRole("button", { name: "Add a link", exact: true }).click();
  const link = page.getByRole("dialog");
  await link.getByLabel("Text to show").fill("Our site");
  await link.getByLabel("Link address").fill("example.com");
  await link.getByLabel("Link address").press("Enter");
  await expect(signature.getByRole("link", { name: "Our site" })).toBeVisible();
  expect(api.state.addressBodies).toHaveLength(1);
  await create.click();
  // That finishes the setup; what follows is no step of it.
  await expect(heading(page, "Make it yours")).toBeFocused();
  expect(api.state.addressBodies.at(-1)).toMatchObject({
    name: "hello",
    domain: "example.com",
    displayName: "Example Team",
    signatureHtml: expect.stringContaining("Jane"),
  });
  expect(patches(api.requests).at(-1)).toEqual({ addressId, complete: "address", status: "done" });
  expect(api.state.progress.completed).toEqual(["domain", "connect", "address"]);
  await expect(page.getByRole("navigation", { name: "Setup steps" })).toHaveCount(0);
  await expect(page.getByRole("progressbar")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Back" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Finish later" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Open backup settings" })).toHaveAttribute("href", "/admin/settings#backups");
  await expect(page.getByRole("heading", { name: "Notifications on this device" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Install the app" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await expectAccessible(page);

  await page.getByRole("link", { name: "Go to your inbox" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("navigation", { name: "Folders" }).getByRole("link", { name: /^Inbox/ })).toBeVisible();
  const nav = await sidebar(page, testInfo);
  await expect(nav.getByRole("link", { name: "Finish setup" })).toHaveCount(0);
});

test("Resend: the key is checked on the page, then each DNS record goes from pending to found to verified", async ({ page }) => {
  // It waits for the page's own checks, ten seconds apart, twice.
  test.setTimeout(60_000);
  const api = await mockApi(page, {
    publicAddress: false,
    bareDomain: true,
    progress: { status: "open", step: "connect", domainId, choices: { receiving: "resend", sending: "resend" } },
  });
  await page.goto("/setup");
  await expect(page.getByText("Receives and sends mail for example.com")).toBeVisible();
  // Its mail is fetched: nothing about a public address.
  await expect(page.getByRole("heading", { name: "Add a public address" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: /Create a key/ })).toHaveAttribute("href", "https://resend.com/api-keys");
  await expect(page.getByText("Give it Full access", { exact: false })).toBeVisible();

  const key = page.getByLabel("Resend API key");
  const check = page.getByRole("button", { name: "Check key" });
  await check.click();
  await expect(page.getByText("Paste your Resend API key.")).toBeVisible();
  await expect(key).toBeFocused();
  api.state.keyError = "PROVIDER_KEY_INVALID";
  await key.fill("re_wrong_key_123");
  await check.click();
  await expect(page.getByText("Resend didn't accept this key.", { exact: false })).toBeVisible();
  await expect(key).toHaveAttribute("aria-invalid", "true");
  api.state.keyError = "PROVIDER_KEY_PERMISSION_DENIED";
  await key.fill("re_sending_key_123");
  await key.press("Enter");
  await expect(page.getByText("This key can only send mail.", { exact: false })).toBeVisible();
  await expectAccessible(page);

  // The right key, and Resend refuses the domain: said on the page, with a way on.
  api.state.keyError = null;
  api.state.setUpError = "DOMAIN_PROVIDER_LIMIT_REACHED";
  await page.getByLabel("Name", { exact: true }).fill("Work account");
  await key.fill(" re_example_key_123 ");
  await page.getByRole("button", { name: "Check key" }).click();
  await expect(page.getByText("Connected as Work account")).toBeVisible();
  await expect(page.getByText("re_AbC1…x9Zk")).toBeVisible();
  await expect(page.getByText("already has as many domains as its plan allows", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: "Use a different key" })).toBeVisible();
  const saved = api.requests.filter((request) => request.method() === "POST" && request.url().endsWith("/api/providers"));
  expect(saved.at(-1)!.postDataJSON()).toEqual({ provider: "resend", name: "Work account", secret: "re_example_key_123" });

  api.state.setUpError = null;
  await page.getByRole("button", { name: "Set up example.com" }).click();
  await expect(page.getByRole("heading", { name: "Add these DNS records" })).toBeVisible();
  const choice = { provider: "resend", connectionId: resendId };
  expect(api.state.providerBodies).toEqual([{ receiving: choice, sending: choice }]);

  const sending = page.getByRole("list", { name: "For sending" });
  const receiving = page.getByRole("list", { name: "For receiving" });
  await expect(sending.getByText("resend._domainkey")).toBeVisible();
  await expect(receiving.getByText("inbound.example.net")).toBeVisible();
  await expect(receiving.getByText("Priority")).toBeVisible();
  await expect(page.getByText("0 of 2 found")).toBeVisible();
  await expect(sending.getByText("Pending")).toBeVisible();
  // DNS elsewhere: the records are added by hand.
  await expect(page.getByRole("button", { name: "Update DNS on Cloudflare" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Fix DNS" })).toHaveCount(0);
  const asked = () => api.requests.filter((request) => request.url().endsWith(`/api/domains/${domainId}/verify`)).length;
  expect(asked()).toBe(0);
  await expectAccessible(page);

  // One record has another value: said which, and what is there instead.
  api.state.dnsAnswer = "WRONG";
  await page.getByRole("button", { name: "I've added these records" }).click();
  await expect(sending.getByText("Found", { exact: true })).toBeVisible();
  await expect(receiving.getByText("Wrong value")).toBeVisible();
  await expect(receiving.getByText("mail.example.org")).toBeVisible();
  await expect(page.getByText("1 of 2 found")).toBeVisible();
  await expect(page.getByText("Some records have another value.", { exact: false })).toBeVisible();
  await expect(page.getByText(/^Last checked /)).toBeVisible();
  await expect(page.getByRole("button", { name: "Continue" })).toBeEnabled();
  await expectAccessible(page);

  // After three days without success the look is over, until asked again.
  api.state.dnsAnswer = "STOPPED";
  await page.getByRole("button", { name: "Check again" }).click();
  await expect(page.getByText("Batmail stopped checking after 3 days.", { exact: false })).toBeVisible();
  api.state.dnsAnswer = "MISSING";
  await page.getByRole("button", { name: "Check again" }).click();
  await expect(page.getByText("Batmail keeps checking", { exact: false }).last()).toBeVisible();
  await expect(sending.getByText("Not found yet")).toBeVisible();
  expect(asked()).toBe(3);

  // The page follows by itself: found, then confirmed by Resend.
  api.state.dns = "FOUND";
  await expect(page.getByText("2 of 2 found")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("Waiting for Resend to confirm", { exact: false })).toBeVisible();
  await expectAccessible(page);
  api.state.dns = "VERIFIED";
  await expect(page.getByText("2 of 2 verified")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("button", { name: "Check again" })).toHaveCount(0);
  expect(asked()).toBe(3);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("Cloudflare DNS: a token is asked for once, then every change is shown before Batmail makes it", async ({ page }) => {
  const api = await mockApi(page, {
    connected: ["resend"],
    setUp: { receiving: true, sending: true },
    progress: { status: "open", step: "connect", domainId, choices: { receiving: "resend", sending: "resend" } },
  });
  api.state.dns = "NOT_STARTED";
  api.state.dnsHost = "cloudflare";
  await page.goto("/setup");
  const update = page.getByRole("button", { name: "Update DNS on Cloudflare" });
  await expect(update).toBeVisible();
  // Adding them by hand stays possible.
  await expect(page.getByRole("button", { name: "I've added these records" })).toBeVisible();
  await expectAccessible(page);

  await update.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Connect Cloudflare" })).toBeVisible();
  const link = new URL((await dialog.getByRole("link", { name: /Create a token at Cloudflare/ }).getAttribute("href"))!);
  expect(link.origin + link.pathname).toBe("https://dash.cloudflare.com/profile/api-tokens");
  // Only what changing DNS takes.
  expect(JSON.parse(link.searchParams.get("permissionGroupKeys")!)).toEqual([
    { key: "zone", type: "read" },
    { key: "dns", type: "edit" },
  ]);
  await expectAccessible(page);

  const token = dialog.getByLabel("Cloudflare API token");
  const check = dialog.getByRole("button", { name: "Check token" });
  await check.click();
  await expect(dialog.getByText("Paste your Cloudflare API token.")).toBeVisible();
  await expect(token).toBeFocused();
  api.state.tokenError = "DNS_PROVIDER_ZONE_NOT_FOUND";
  await token.fill("example-token-for-another-domain");
  await check.click();
  await expect(dialog.getByText("doesn't cover this domain", { exact: false })).toBeVisible();

  api.state.tokenError = null;
  await token.fill(" example-cloudflare-token ");
  await token.press("Enter");
  await expect(dialog.getByRole("heading", { name: "DNS changes for example.com" })).toBeVisible();
  const posts = (end: string) => api.requests.filter((request) => request.method() === "POST" && request.url().endsWith(end));
  expect(posts("/dns/cloudflare/token").at(-1)!.postDataJSON()).toEqual({ name: "Cloudflare DNS", token: "example-cloudflare-token" });
  await expect(dialog.getByText("resend._domainkey.example.com")).toBeVisible();
  // Nothing is written until it is confirmed.
  expect(posts("/dns/cloudflare")).toHaveLength(0);
  await expectAccessible(page);

  api.state.applyError = "DNS_PROVIDER_TEMPORARILY_UNAVAILABLE";
  await dialog.getByRole("button", { name: "Make 2 changes" }).click();
  await expect(dialog.getByText("Cloudflare isn't answering right now.", { exact: false })).toBeVisible();
  api.state.applyError = null;
  await dialog.getByRole("button", { name: "Make 2 changes" }).click();
  await expect(dialog).toHaveCount(0);
  expect(posts("/dns/cloudflare").at(-1)!.postDataJSON()).toEqual({ confirmed: true });
  // The look at the records has started, and there is nothing left to add.
  await expect(page.getByText("2 of 2 found")).toBeVisible();
  await expect(update).toHaveCount(0);
});

test("Cloudflare DNS: a saved token goes straight to the changes, and a clash is never written over", async ({ page }) => {
  const api = await mockApi(page, {
    connected: ["resend"],
    setUp: { receiving: true, sending: true },
    progress: { status: "open", step: "connect", domainId, choices: { receiving: "resend", sending: "resend" } },
  });
  api.state.dns = "NOT_STARTED";
  api.state.dnsHost = "cloudflare";
  api.state.dnsTokens = [{ id: resendId, name: "Cloudflare DNS", keyHint: "…w4Qp", checkedAt: "2026-12-10T09:00:00.000Z" }];
  api.state.previewError = null;
  api.state.dnsConflict = true;
  await page.goto("/setup");
  await page.getByRole("button", { name: "Update DNS on Cloudflare" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Another record uses one of these names", { exact: false })).toBeVisible();
  await expect(dialog.getByRole("button", { name: /Make/ })).toHaveCount(0);
  api.state.dnsConflict = false;
  await dialog.getByRole("button", { name: "Try again" }).click();
  await expect(dialog.getByRole("button", { name: "Make 2 changes" })).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();

  // The saved one doesn't reach this domain: another is asked for, with a name.
  api.state.previewError = "DNS_PROVIDER_ZONE_NOT_FOUND";
  await page.getByRole("button", { name: "Update DNS on Cloudflare" }).click();
  await expect(dialog.getByText("Your saved token doesn't cover example.com.", { exact: false })).toBeVisible();
  await dialog.getByLabel("Cloudflare API token").fill("another-example-token");
  await dialog.getByRole("button", { name: "Check token" }).click();
  await expect(dialog.getByText("Give this token a name", { exact: false })).toBeVisible();
  await dialog.getByLabel("Name", { exact: true }).fill("Work");
  await dialog.getByRole("button", { name: "Check token" }).click();
  await expect(dialog.getByRole("button", { name: "Make 2 changes" })).toBeVisible();
});

test("without a public address, every provider can be chosen and the next step shows how to add one", async ({ page }) => {
  const api = await mockApi(page, {
    publicAddress: false,
    bareDomain: true,
    progress: { status: "open", step: "domain", domainId },
  });
  await page.goto("/setup");
  // Resend needs none, so it is chosen here too.
  for (const group of [inbound(page), outbound(page)]) {
    await expect(group.getByRole("radio", { name: "Resend" })).toBeChecked();
    for (const name of ["Resend", "AWS SES", "Cloudflare"]) await expect(group.getByRole("radio", { name })).toBeEnabled();
  }

  // Nothing both ways can't go on.
  await choose(inbound(page), "No inbound");
  await choose(outbound(page), "No outbound");
  await expect(inbound(page).getByText("Send only. No emails will be received.")).toBeVisible();
  await expect(outbound(page).getByText("Receive only. No emails will be sent.")).toBeVisible();
  await expect(page.getByText("Choose a provider for at least one of the two.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Continue" })).toBeDisabled();
  await expectAccessible(page);

  await choose(inbound(page), "Cloudflare");
  await choose(outbound(page), "Resend");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(heading(page, "Set up your providers for example.com")).toBeVisible();
  expect(patches(api.requests).at(-1)).toEqual({
    choices: { receiving: "cloudflare", sending: "resend" },
    complete: "domain",
    step: "connect",
  });

  // The details say what is missing and how to add it.
  await expect(heading(page, "Set up your providers for example.com")).toBeVisible();
  const card = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "Add a public address" }) });
  await expect(card.getByText("Cloudflare tells Batmail about new mail", { exact: false })).toBeVisible();
  await expect(card.getByRole("link", { name: /Open Cloudflare Tunnels/ })).toHaveAttribute("target", "_blank");
  await expect(card.getByText("init --public-address tunnel --webhook-url https://hooks.example.com")).toBeVisible();
  await expect(card.getByText("hooks.example.com", { exact: false }).first()).toBeVisible();
  await expect(page.getByText("Through a webhook, which needs the public address below.")).toHaveCount(1);
  await expectAccessible(page);

  // After init and a restart, Check again finds the address.
  api.state.publicAddress = true;
  await card.getByRole("button", { name: "Check again" }).click();
  await expect(page.getByRole("heading", { name: "Add a public address" })).toHaveCount(0);
  await expect(page.getByText("Batmail registers its webhook at Cloudflare when it sets up example.com.")).toBeVisible();
});

test("with several keys saved, one is picked by name and by how the key starts and ends", async ({ page }) => {
  const api = await mockApi(page, {
    connected: ["resend"],
    bareDomain: true,
    progress: { status: "open", step: "connect", domainId, choices: { receiving: "resend", sending: "resend" } },
  });
  const other = connection("01984d40-67d0-7bd1-bb56-34c144238099", "resend", "Work account");
  api.state.connections.push({ ...other, isDefault: false, key: { ...other.key, hint: "re_Qw7T…m2Lp" } });
  await page.goto("/setup");
  const picker = page.getByRole("combobox", { name: "Resend key to use" });
  await expect(picker).toContainText("My Resend");
  await expect(picker).toContainText("re_AbC1…x9Zk");
  await expectAccessible(page);

  // Another key needs a name of its own.
  await page.getByRole("button", { name: "Add another key" }).click();
  await page.getByLabel("Resend API key").fill("re_example_key_123");
  await page.getByRole("button", { name: "Check key" }).click();
  await expect(page.getByText("Give this key a name, to tell it from your others.")).toBeVisible();
  await page.getByLabel("Name", { exact: true }).fill("work account");
  await page.getByRole("button", { name: "Check key" }).click();
  await expect(page.getByText("Another key already has this name.")).toBeVisible();
  await expect(page.getByLabel("Name", { exact: true })).toBeFocused();
  await expectAccessible(page);
  await page.getByRole("button", { name: "Keep the current key" }).click();

  await picker.click();
  await page.getByRole("option", { name: "Work account re_Qw7T…m2Lp" }).click();
  await expect(picker).toContainText("Work account");
  await page.getByRole("button", { name: "Set up example.com" }).click();
  await expect(page.getByRole("heading", { name: "Add these DNS records" })).toBeVisible();
  const choice = { provider: "resend", connectionId: other.id };
  expect(api.state.providerBodies).toEqual([{ receiving: choice, sending: choice }]);
});

test("a new domain starts on the providers already connected", async ({ page }) => {
  await mockApi(page, { connected: ["resend"], bareDomain: true });
  await page.goto("/");
  await expect(heading(page, "Set up your domain")).toBeVisible();
  await expect(page.getByText("Picked from the providers you've already connected.", { exact: false })).toBeVisible();
  await expect(inbound(page).getByRole("radio", { name: "Resend" })).toBeChecked();
  await expect(outbound(page).getByRole("radio", { name: "Resend" })).toBeChecked();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(heading(page, "Set up your providers for example.com")).toBeVisible();
  await expect(page.getByText("Connected as My Resend")).toBeVisible();
  await expect(page.getByRole("button", { name: "Set up example.com" })).toBeEnabled();
  // Another account's key can take its place, or not.
  await page.getByRole("button", { name: "Use a different key" }).click();
  await expect(page.getByLabel("Resend API key")).toBeVisible();
  await page.getByRole("button", { name: "Keep the current key" }).click();
  await page.getByRole("button", { name: "Set up example.com" }).click();
  await expect(page.getByRole("heading", { name: "Add these DNS records" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Use a different key" })).toHaveCount(0);
});

test("a mailbox made before can still change its name and signature, but not its address", async ({ page }) => {
  const api = await mockApi(page, {
    setUp: { receiving: true, sending: true },
    progress: { status: "open", step: "address", completed: ["domain", "connect", "address"], domainId, addressId },
  });
  await page.goto("/setup");
  const email = page.getByRole("textbox", { name: "Email address" });
  await expect(email).toHaveValue("hello@example.com");
  await expect(email).not.toBeEditable();
  // The install works already: the rest may wait.
  await expect(page.getByRole("button", { name: "Finish later" })).toBeVisible();
  await page.getByLabel("Display name").fill("Example");
  await expectAccessible(page);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(heading(page, "Make it yours")).toBeVisible();
  expect(api.state.addressBodies.at(-1)).toEqual({ displayName: "Example", signatureHtml: null });
});

async function reachMakeItYours(page: Page, backups?: Record<string, unknown>) {
  const api = await mockApi(page, {
    setUp: { receiving: true, sending: true },
    progress: { status: "open", step: "address", completed: ["domain", "connect", "address"], domainId, addressId },
    backups,
  });
  await page.goto("/setup");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(heading(page, "Make it yours")).toBeVisible();
  return api;
}

test("the last step says backups stay on this machine, and adds a bucket there", async ({ page }) => {
  const api = await reachMakeItYours(page);
  const card = page.getByTestId("personalize-backups");
  const where = card.getByTestId("backups-where");
  await expect(where).toHaveText(/^Kept only on this machine, in \/backups\./);
  await expect(where).toHaveAttribute("data-stays-here", "true");

  await card.getByRole("button", { name: "Add a bucket" }).click();
  const dialog = page.getByRole("dialog", { name: "Keep backups in a bucket" });
  await expect(dialog.getByRole("radio", { name: "A bucket" })).toBeChecked();
  await dialog.getByLabel("Bucket name").fill("batmail-backups");
  await dialog.getByLabel("Storage address").fill("https://s3.example.com");
  await dialog.getByLabel("Access key ID").fill("AKIAEXAMPLE");
  await dialog.getByLabel("Secret access key").fill("secret-key-that-stays-private");
  await expectAccessible(page);
  await dialog.getByRole("button", { name: "Save" }).click();

  await expect(dialog).toHaveCount(0);
  await expect(where).toHaveText("Kept in the bucket batmail-backups, away from this machine.");
  await expect(where).toHaveAttribute("data-stays-here", "false");
  await expect(card.getByRole("button", { name: "Add a bucket" })).toHaveCount(0);
  expect(api.state.backupBodies.at(-1)).toMatchObject({
    destination: "BUCKET",
    bucketName: "batmail-backups",
    bucketEndpoint: "https://s3.example.com",
  });
});

test("the last step says when backups already go to a bucket elsewhere", async ({ page }) => {
  await reachMakeItYours(page, {
    destination: "BUCKET",
    bucketName: "nightly",
    bucketEndpoint: "https://s3.example.com",
    staysHere: false,
  });
  const card = page.getByTestId("personalize-backups");
  await expect(card.getByTestId("backups-where")).toHaveText("Kept in the bucket nightly, away from this machine.");
  await expect(card.getByRole("button", { name: "Add a bucket" })).toHaveCount(0);
  await expect(card.getByRole("link", { name: "Open backup settings" })).toBeVisible();
});

test("Settings reopens the guided setup to add another domain", async ({ page }) => {
  const api = await mockApi(page, {
    setUp: { receiving: true, sending: true },
    progress: { status: "done", step: "address", completed: ["domain", "connect", "address"], domainId, addressId },
  });
  await page.goto("/admin/settings");
  const section = page.getByRole("region", { name: "Guided setup" });
  // Settings isn't the mailbox: the top bar keeps only the account.
  await expect(section).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Folders", exact: true })).toHaveCount(0);
  await expect(page.getByRole("searchbox")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Compose" })).toHaveCount(0);
  await expect(section.getByText("Setup is done.")).toBeVisible();
  await section.getByRole("button", { name: "Add a domain the guided way" }).click();
  await expect(page).toHaveURL(/\/setup$/);
  await expect(heading(page, "Set up your domain")).toBeVisible();
  expect(patches(api.requests).at(-1)).toEqual({ restartAt: "domain" });
  // A new one can be added, or the one added before picked again: it has
  // providers, so it goes straight to its records.
  await expect(page.getByRole("textbox", { name: "Domain name" })).toBeEditable();
  await expectAccessible(page);
  await page.getByRole("button", { name: "Use example.com" }).click();
  await expect(page.getByRole("heading", { name: "Add these DNS records" })).toBeVisible();
  expect(patches(api.requests).at(-1)).toEqual({
    domainId,
    choices: { receiving: "resend", sending: "resend" },
    complete: "domain",
    step: "connect",
  });
});
