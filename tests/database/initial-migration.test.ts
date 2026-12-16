import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const directory = resolve("prisma/migrations");
const migrations = readdirSync(directory, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .sort((a, b) => a.name.localeCompare(b.name));
const initial = readFileSync(resolve(directory, migrations[0].name, "migration.sql"), "utf8");
const later = migrations.slice(1).map((entry) => ({
  name: entry.name,
  sql: readFileSync(resolve(directory, entry.name, "migration.sql"), "utf8"),
}));

describe("the initial migration", () => {
  it("is the migration a fresh install starts from, with every later one after it", () => {
    const names = migrations.map((entry) => entry.name);
    expect(names[0]).toBe("20261210000000_initial");
    expect([...names].sort()).toEqual(names);
    for (const name of names) expect(name).toMatch(/^\d{14}_[a-z0-9_]+$/);
  });

  it("refuses runtime logins that could administer the database or skip row security", () => {
    expect(initial).toContain("rolsuper OR rolbypassrls OR rolreplication OR rolcreatedb OR rolcreaterole");
    expect(initial).toContain("CREATE ROLE batmail_web LOGIN");
    expect(initial).toContain("CREATE ROLE batmail_worker LOGIN");
    // Logins get no password here: the database container's init script sets it.
    expect(initial).not.toMatch(/PASSWORD\s+'/i);
  });

  it("grants explicitly and never by default", () => {
    expect(initial).not.toContain("ALTER DEFAULT PRIVILEGES");
    for (const migration of later) {
      expect(migration.sql).not.toContain("ALTER DEFAULT PRIVILEGES");
      expect(migration.sql).not.toMatch(/\bTO\s+PUBLIC\b/i);
    }
    expect(initial).toContain("REVOKE ALL PRIVILEGES ON TABLE public._prisma_migrations FROM PUBLIC");
    expect(initial).toMatch(/GRANT SELECT, INSERT, UPDATE ON TABLE[\s\S]*public\.sessions[\s\S]*TO batmail_web;/);
  });

  it("narrows the worker with row security on secrets, provider events and domain setups", () => {
    for (const table of ["vault_items", "provider_mail_events", "domain_provider_setups"]) {
      expect(initial).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
    }
    expect(initial).toContain("CREATE POLICY batmail_worker_delete_push_subscription ON public.vault_items FOR DELETE");
  });

  it("announces mailbox changes on the live-updates channel, content-free", () => {
    expect(initial).toContain("pg_catalog.pg_notify('batmail_live', 'mailbox')");
    expect(initial).toContain("CREATE TRIGGER mailbox_items_notify_change");
  });

  it("has no tenant column and nothing from a hosted auth service", () => {
    expect(initial).not.toMatch(/workspace/i);
    expect(initial).not.toMatch(/\bauth\.|\brealtime\.|\banon\b|\bauthenticated\b/);
  });
});
