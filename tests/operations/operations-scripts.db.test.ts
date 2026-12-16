/**
 * The operator scripts run as an operator runs them: separate processes on
 * the database, saying what they did on stdout, and exiting non-zero when
 * something needs attention. Object storage and the worker are pointed at
 * ports nothing listens on, so the checks that need them report it. Runs
 * on the throwaway loopback Postgres of the guarded migration validation.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { describe, expect, it } from "vitest";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

// Nothing listens here: storage and the worker are down.
const CLOSED_PORT = 58139;

function run(script: string, args: string[] = []) {
  const result = spawnSync(process.execPath, ["--import", "tsx", `scripts/${script}.ts`, ...args], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      S3_ENDPOINT: `http://127.0.0.1:${CLOSED_PORT}`,
      S3_REGION: "us-east-1",
      S3_ACCESS_KEY_ID: "operations-test",
      S3_SECRET_ACCESS_KEY: crypto.randomBytes(16).toString("hex"),
      S3_BUCKET_BODIES: "operations-bodies",
      S3_BUCKET_ATTACHMENTS: "operations-attachments",
      WORKER_PORT: String(CLOSED_PORT),
      AWS_MAX_ATTEMPTS: "1",
    },
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("operator scripts", () => {
  it("catch-up:mail looks without importing on a dry run, and refuses arguments it doesn't know", () => {
    const dry = run("catch-up-mail", ["--dry-run"]);
    expect(dry.status, dry.stderr).toBe(0);
    const unknown = run("catch-up-mail", ["--everything"]);
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toContain("Unknown argument: --everything");
    expect(run("catch-up-mail", ["--domain-id"]).stderr).toContain("--domain-id requires a value");
  });

  it("recover:outbound needs an attempt and a provider id, takes no workspace, and fails on an unknown attempt", () => {
    const bare = run("recover-outbound-delivery");
    expect(bare.status).toBe(1);
    expect(bare.stderr).toContain("Usage: recover-outbound-delivery --attempt-id <uuid> --provider-message-id <id> [--apply]");
    const workspace = run("recover-outbound-delivery", ["--workspace-id", crypto.randomUUID()]);
    expect(workspace.status).toBe(1);
    expect(workspace.stderr).toContain("Unknown argument: --workspace-id");
    const unknown = run("recover-outbound-delivery", [
      "--attempt-id",
      crypto.randomUUID(),
      "--provider-message-id",
      "re_unknown",
    ]);
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toContain("Delivery sending connection was not found");
    expect(unknown.stdout).not.toContain("outbound_delivery_recovery=");
  });

  it("domains:refresh only counts on a dry run", () => {
    const dry = run("refresh-mail-domains");
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain("domains_discovered=");
    expect(dry.stdout).toContain("mode=dry_run");
  });

  it("reconcile:storage exits 1 when it can't reach storage", () => {
    const result = run("reconcile-mail-storage");
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("objects_checked=");
  });

  it("health:ready and health:worker exit non-zero when a dependency is down", () => {
    const ready = run("check-readiness");
    expect(ready.status).toBe(1);
    expect(ready.stdout).toContain("database=ok");
    expect(ready.stdout).toContain("object_storage=error");

    const worker = run("check-worker-readiness");
    expect(worker.status).toBe(1);
    expect(worker.stdout).toContain("worker_liveness=error");
    expect(worker.stdout).toContain("worker_readiness=error");
  });
});
