/**
 * The guided setup's progress in Postgres, through the web login: kept across
 * page loads and devices, one row per install, opened at what the install
 * lacks, checked against live domains and addresses, audited, and announced
 * to the owner's other devices.
 */
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import {
  finishWithFirstMailbox,
  OnboardingError,
  readOnboardingView,
  updateOnboardingProgress,
} from "@/modules/onboarding/infrastructure/onboarding-repository";
import { OnboardingRuleError } from "@/modules/onboarding/domain/onboarding";
import { testContext } from "../support/context";

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient | undefined };
let web: PrismaClient;
let owner: pg.Client;

beforeAll(async () => {
  // The web app's own login, so the test proves its grants are enough.
  web = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.WEB_LOGIN_DATABASE_URL! }) });
  globalForPrisma.prisma = web;
  owner = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await owner.connect();
});

afterAll(async () => {
  globalForPrisma.prisma = undefined;
  await web.$disconnect();
  await owner.end();
});

beforeEach(async () => {
  await owner.query(
    "TRUNCATE public.onboarding_progress, public.accounts, public.domains, public.provider_connections, public.audit_events CASCADE",
  );
});

const read = (publicAddress = false) => readOnboardingView(testContext(), { publicAddress });
const update = (change: Parameters<typeof updateOnboardingProgress>[1]["update"], publicAddress = false) =>
  updateOnboardingProgress(testContext(), { update: change, publicAddress });

async function addDomain(name: string, lifecycle = "ACTIVE", provider = false) {
  const connection = provider
    ? (await owner.query<{ id: string }>("INSERT INTO public.provider_connections (provider, name) VALUES ('ses', $1) RETURNING id", [name]))
        .rows[0].id
    : null;
  const { rows } = await owner.query<{ id: string }>(
    `INSERT INTO public.domains (name, lifecycle, archived_at, receiving_connection_id, sending_connection_id)
     VALUES ($1, $2::"DomainLifecycle", CASE WHEN $2 = 'ARCHIVED' THEN now() END, $3, $3) RETURNING id`,
    [name, lifecycle, connection],
  );
  return rows[0].id;
}

async function addAddress(domainId: string, emailAddress: string) {
  const { rows } = await owner.query<{ id: string }>(
    "INSERT INTO public.accounts (email_address, domain_id) VALUES ($1, $2) RETURNING id",
    [emailAddress, domainId],
  );
  return rows[0].id;
}

describe("guided setup progress", () => {
  it("opens a new install on the first step, storing nothing until a change", async () => {
    expect(await read()).toEqual({
      status: "open",
      step: "domain",
      completed: [],
      choices: { receiving: null, sending: null },
      domainId: null,
      addressId: null,
      facts: { activeDomains: 0, publicAddress: false, stage: "domain" },
    });
    expect((await owner.query("SELECT 1 FROM public.onboarding_progress")).rowCount).toBe(0);
    expect((await read(true)).facts.publicAddress).toBe(true);
  });

  it("keeps each step and choice across reads, and Finish later once the install is ready", async () => {
    const domainId = await addDomain("example.com");
    await update({ domainId, complete: "domain", step: "connect", choices: { receiving: "ses", sending: "resend" } });
    expect(await read()).toMatchObject({
      status: "open",
      step: "connect",
      completed: ["domain"],
      choices: { receiving: "ses", sending: "resend" },
      domainId,
      facts: { stage: "providers" },
    });
    const { rows } = await owner.query("SELECT count(*)::int AS count FROM public.onboarding_progress");
    expect(rows[0].count).toBe(1);

    const ready = await addDomain("example.net", "ACTIVE", true);
    await addAddress(ready, "hello@example.net");
    await update({ status: "later" });
    expect(await read()).toMatchObject({ status: "later", step: "connect", facts: { stage: "ready" } });
    await update({ status: "open" });
    expect(await read()).toMatchObject({ status: "open", step: "connect" });
  });

  it("opens at the step the install lacks, whatever was stored", async () => {
    await update({ status: "later" });
    expect(await read()).toMatchObject({ status: "open", step: "domain", domainId: null, facts: { stage: "domain" } });

    const domainId = await addDomain("example.com");
    expect(await read()).toMatchObject({ status: "open", step: "domain", domainId, facts: { stage: "providers" } });

    // Providers had a step of their own once: a setup left there opens on the first.
    await owner.query(
      "UPDATE public.onboarding_progress SET status = 'open', current_step = 'providers', completed_steps = ARRAY['domain', 'providers'], domain_id = $1",
      [domainId],
    );
    expect(await read()).toMatchObject({ status: "open", step: "domain", completed: ["domain"], domainId });
    await owner.query("UPDATE public.onboarding_progress SET status = 'later', current_step = 'domain', domain_id = NULL");

    const connection = await owner.query<{ id: string }>(
      "INSERT INTO public.provider_connections (provider, name) VALUES ('ses', 'SES') RETURNING id",
    );
    await owner.query("UPDATE public.domains SET receiving_connection_id = $1 WHERE id = $2", [
      connection.rows[0].id,
      domainId,
    ]);
    expect(await read()).toMatchObject({ status: "open", step: "address", domainId, facts: { stage: "address" } });

    await addAddress(domainId, "hello@example.com");
    // Ready: what was stored shows again.
    expect(await read()).toMatchObject({ status: "later", facts: { stage: "ready" } });
  });

  it("is done on a ready install that never ran the setup", async () => {
    const domainId = await addDomain("example.com", "ACTIVE", true);
    await addAddress(domainId, "hello@example.com");
    expect(await read()).toMatchObject({ status: "done", facts: { activeDomains: 1, stage: "ready" } });
    // The first change keeps that, rather than opening the stepper.
    await update({ step: "domain" });
    expect((await read()).status).toBe("done");
  });

  it("finishes with the first mailbox, wherever it was made", async () => {
    const domainId = await addDomain("example.com", "ACTIVE", true);
    await update({ domainId, complete: "connect", step: "address" });
    await finishWithFirstMailbox(testContext());
    expect(await read()).toMatchObject({ status: "open", step: "address" });

    const addressId = await addAddress(domainId, "hello@example.com");
    await finishWithFirstMailbox(testContext());
    expect(await read()).toMatchObject({ status: "done", step: "address", completed: ["connect", "address"], domainId, addressId });

    // Opened again to add a domain: another mailbox elsewhere doesn't end it.
    await update({ restartAt: "domain" });
    await addAddress(domainId, "team@example.com");
    await finishWithFirstMailbox(testContext());
    expect(await read()).toMatchObject({ status: "open", step: "domain", domainId: null });
  });

  it("leaves a finished setup finished", async () => {
    await update({ status: "done", step: "address" });
    expect(await read()).toMatchObject({ status: "done", step: "address", facts: { stage: "domain" } });
  });

  it("counts only active domains", async () => {
    await addDomain("example.com", "ARCHIVED");
    expect((await read()).facts).toMatchObject({ activeDomains: 0, stage: "domain" });
    await addDomain("example.net");
    expect((await read()).facts.activeDomains).toBe(1);
  });

  it("remembers the domain and address only while they are live", async () => {
    const domainId = await addDomain("example.com", "ACTIVE", true);
    const addressId = await addAddress(domainId, "hello@example.com");
    await update({ domainId, complete: "domain", step: "address" });
    await update({ addressId, complete: "address" });
    expect(await read()).toMatchObject({ domainId, addressId, step: "address" });

    const archived = await addDomain("example.org", "ARCHIVED");
    await expect(update({ domainId: archived })).rejects.toEqual(new OnboardingError("DOMAIN_NOT_FOUND"));
    await expect(update({ domainId: "01984d40-67d0-7bd1-bb56-34c144237999" })).rejects.toBeInstanceOf(OnboardingError);
    await owner.query("UPDATE public.accounts SET retired_at = now() WHERE id = $1", [addressId]);
    await expect(update({ addressId })).rejects.toEqual(new OnboardingError("ADDRESS_NOT_FOUND"));
    // A refused change changes nothing stored.
    const { rows } = await owner.query("SELECT domain_id, address_id, current_step FROM public.onboarding_progress");
    expect(rows).toEqual([{ domain_id: domainId, address_id: addressId, current_step: "address" }]);
    // With its only address gone, the install needs one again.
    expect(await read()).toMatchObject({ domainId, step: "address", facts: { stage: "address" } });
  });

  it("restarts at a step for another domain", async () => {
    const domainId = await addDomain("example.com", "ACTIVE", true);
    await addAddress(domainId, "hello@example.com");
    await update({ domainId, complete: "domain", status: "done", step: "address" });
    const view = await update({ restartAt: "domain" });
    expect(view).toMatchObject({ status: "open", step: "domain", domainId: null, addressId: null });
  });

  it("refuses choosing nothing both ways, and keeps the earlier choice", async () => {
    await update({ choices: { receiving: "cloudflare", sending: "resend" } });
    await expect(update({ choices: { receiving: "none", sending: "none" } })).rejects.toBeInstanceOf(OnboardingRuleError);
    expect((await read()).choices).toEqual({ receiving: "cloudflare", sending: "resend" });
  });

  it("applies changes made at the same time one after another", async () => {
    const domainId = await addDomain("example.com", "ACTIVE", true);
    await addAddress(domainId, "hello@example.com");
    await Promise.all([update({ complete: "domain" }), update({ complete: "connect" }), update({ complete: "address" })]);
    expect((await read()).completed).toEqual(["domain", "connect", "address"]);
  });

  it("audits every change as the owner, naming providers but no address", async () => {
    const domainId = await addDomain("example.com");
    await update({ domainId, choices: { receiving: "ses", sending: "none" } });
    const { rows } = await owner.query(
      "SELECT action, actor_type, target_type, reason_code, safe_metadata FROM public.audit_events ORDER BY created_at",
    );
    expect(rows).toEqual([
      {
        action: "onboarding.update",
        actor_type: "OWNER",
        target_type: "onboarding",
        // Saved as shown: a domain with no provider opens the first step, to choose one.
        reason_code: "open:domain",
        safe_metadata: { receivingProvider: "ses", sendingProvider: "none", domainId },
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain("example.com");
  });

  it("tells the owner's other devices once the change is saved", async () => {
    const listener = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await listener.connect();
    try {
      const notices: string[] = [];
      listener.on("notification", (message) => notices.push(String(message.payload)));
      await listener.query("LISTEN batmail_live");
      await update({ step: "domain" });
      await expect.poll(() => notices).toContain("settings");
    } finally {
      await listener.end();
    }
  });
});
