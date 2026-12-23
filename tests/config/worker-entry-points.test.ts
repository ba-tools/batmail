// The database suites run everything the worker process calls as the worker's
// own login (tests/support/db-worker-login.ts). This keeps that list complete:
// a new import in the worker that isn't wrapped, and isn't known to leave the
// tables alone, fails here.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const WORKER_FILES = ["src/worker/handlers.ts", "src/worker/main.ts", "src/platform/worker/runtime.ts"];

// Imports that touch no table: errors and their checks, configuration,
// telemetry, the request context, DNS lookups, the health server, the runtime loop itself
// (its own calls are listed separately) and the database's start and stop.
const NO_TABLES = new Set([
  "captureWorkerException",
  "checkConfiguredScanner",
  "checkDatabase",
  "classifyError",
  "classifyInboundError",
  "connectWithLogin",
  "DeliveredMessageIdError",
  "describeErrorForLog",
  "disconnectDatabase",
  "DomainAuthenticationError",
  "flushWorkerTelemetry",
  "getScannerEnvironment",
  "getVaultEnvironment",
  "getWorkerEnvironment",
  "InboundIngestionError",
  "initializeWorkerTelemetry",
  "isProviderName",
  "isWorkerJobType",
  "logPrivateError",
  "OutboundDeliveryError",
  "parseJobPayload",
  "ProviderConnectionError",
  "runWorkerRuntime",
  "s3",
  "startWorkerHealthServer",
  "workerContext",
  "WorkerJobError",
  "zoneDns",
]);

function valueImports(file: string) {
  const imports = new Map<string, Set<string>>();
  const source = readFileSync(file, "utf8");
  for (const match of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*"(@\/[^"]+)"/g)) {
    for (const part of match[1]!.split(",")) {
      const name = part.trim();
      if (!name || name.startsWith("type ")) continue;
      if (!imports.has(match[2]!)) imports.set(match[2]!, new Set());
      imports.get(match[2]!)!.add(name);
    }
  }
  return imports;
}

function wrapped() {
  const source = readFileSync("tests/support/db-worker-login.ts", "utf8");
  const modules = new Map<string, Set<string>>();
  for (const match of source.matchAll(/vi\.mock\("([^"]+)",[\s\S]*?\[([^\]]*)\]/g)) {
    modules.set(match[1]!, new Set([...match[2]!.matchAll(/"([^"]+)"/g)].map((name) => name[1]!)));
  }
  return modules;
}

describe("the worker's calls in the database suites", () => {
  it("wraps every import of the worker that reaches the tables", () => {
    const list = wrapped();
    const missing: string[] = [];
    for (const file of WORKER_FILES) {
      for (const [module, names] of valueImports(file)) {
        for (const name of names) {
          if (NO_TABLES.has(name) || list.get(module)?.has(name)) continue;
          missing.push(`${module} ${name}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("wraps only what the worker imports", () => {
    const imported = new Map<string, Set<string>>();
    for (const file of WORKER_FILES) {
      for (const [module, names] of valueImports(file)) {
        imported.set(module, new Set([...(imported.get(module) ?? []), ...names]));
      }
    }
    const extra: string[] = [];
    for (const [module, names] of wrapped()) {
      for (const name of names) if (!imported.get(module)?.has(name)) extra.push(`${module} ${name}`);
    }
    expect(extra).toEqual([]);
  });
});
