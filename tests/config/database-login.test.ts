import { afterEach, describe, expect, it, vi } from "vitest";

const web = "postgresql://batmail_web:web@127.0.0.1:5432/batmail";
const worker = "postgresql://batmail_worker:worker@127.0.0.1:5432/batmail";

async function freshModule() {
  vi.resetModules();
  return import("@/platform/config/database-environment");
}

describe("which login a process connects with", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is DATABASE_URL's by default", async () => {
    vi.stubEnv("DATABASE_URL", web);
    const { getDatabaseEnvironment } = await freshModule();
    expect(getDatabaseEnvironment().databaseUrl).toBe(web);
  });

  it("is the worker's own once the worker chooses it, even with DATABASE_URL set", async () => {
    vi.stubEnv("DATABASE_URL", web);
    const { getDatabaseEnvironment, connectWithLogin } = await freshModule();
    connectWithLogin(worker);
    expect(getDatabaseEnvironment().databaseUrl).toBe(worker);
  });

  it("needs no DATABASE_URL in a process that uses only the worker login", async () => {
    vi.stubEnv("DATABASE_URL", "");
    const { getDatabaseEnvironment, connectWithLogin } = await freshModule();
    connectWithLogin(worker);
    expect(getDatabaseEnvironment().databaseUrl).toBe(worker);
  });

  it("can't change once a connection was made with another login", async () => {
    vi.stubEnv("DATABASE_URL", web);
    const { getDatabaseEnvironment, connectWithLogin } = await freshModule();
    getDatabaseEnvironment();
    expect(() => connectWithLogin(worker)).toThrow("already chosen");
    expect(() => connectWithLogin(web)).not.toThrow();
  });
});

describe("the worker process", () => {
  it("switches to its own login before anything else connects", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync("src/worker/main.ts", "utf8");
    const main = source.slice(source.indexOf("async function main()"));
    const firstLines = main.split("\n").slice(0, 6).join("\n");
    expect(firstLines).toContain("connectWithLogin(environment.databaseUrl)");
  });
});
