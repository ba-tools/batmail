import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Every provider, domain, address, routing and deliverability route refuses
// a signed-out request before it reads or changes anything: the database,
// the vault and every provider are booby-trapped here.

const touched = vi.hoisted(() => ({ calls: [] as string[] }));

vi.mock("@/platform/session", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/platform/session")>();
  return {
    ...original,
    requireSession: async () => ({ response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) }),
  };
});

vi.mock("@/platform/db/prisma", () => {
  const trap: unknown = new Proxy(() => {}, {
    get(_target, property) {
      if (property === "then") return undefined;
      touched.calls.push(`prisma.${String(property)}`);
      return trap;
    },
    apply() {
      touched.calls.push("prisma()");
      throw new Error("the database was reached");
    },
  });
  return { prisma: trap };
});

vi.mock("@/platform/email-providers/registry", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/platform/email-providers/registry")>();
  return {
    ...original,
    adapterFor: () => {
      touched.calls.push("adapterFor");
      throw new Error("a provider was reached");
    },
  };
});

const API = path.resolve(__dirname, "../../src/app/api");
const AREAS = ["accounts", "deliverability", "domains", "providers", "routing"];
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
const ID = "01984d40-67d0-7bd1-bb56-34c144239999";

function routeFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) return routeFiles(full);
    return entry === "route.ts" ? [full] : [];
  });
}

const routes = AREAS.flatMap((area) => routeFiles(path.join(API, area))).map((file) => ({
  file,
  url: `/api/${path.relative(API, path.dirname(file)).replace(/\[[^\]]+\]/g, ID)}`,
}));

describe("admin routes signed out", () => {
  beforeEach(() => {
    touched.calls = [];
  });

  it("finds every route in these areas", () => {
    expect(routes.length).toBeGreaterThanOrEqual(34);
  });

  it.each(routes.map((route) => [path.relative(API, route.file), route] as const))(
    "%s refuses a signed-out request and touches nothing",
    async (_name, route) => {
      const handlers = (await import(/* @vite-ignore */ route.file)) as Record<string, unknown>;
      const methods = METHODS.filter((method) => typeof handlers[method] === "function");
      expect(methods.length).toBeGreaterThan(0);
      for (const method of methods) {
        const handler = handlers[method] as (request: NextRequest, context: unknown) => Promise<Response>;
        const request = new NextRequest(`http://localhost${route.url}?domainId=${ID}`, {
          method,
          headers: { "content-type": "application/json" },
          ...(method === "GET" ? {} : { body: JSON.stringify({}) }),
        });
        const response = await handler(request, {
          params: Promise.resolve({ id: ID, credentialId: ID, domainId: ID }),
        });
        // Refused for the session, or for a body it never got to act on.
        expect([400, 401], `${method} ${route.url}`).toContain(response.status);
        const body = await response.text();
        expect(body, `${method} ${route.url}`).not.toContain('"data"');
      }
      expect(touched.calls).toEqual([]);
    },
  );
});
