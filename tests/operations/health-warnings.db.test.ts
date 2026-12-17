/**
 * The warnings the app shows when something keeps failing: a provider key
 * that stopped working, a domain's DNS records gone, mail that can't be
 * fetched or sent, and mail that couldn't be stored. The checks run as the
 * worker's own login on the throwaway loopback Postgres of the guarded
 * migration validation; providers and DNS answer from memory.
 */
import crypto from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

import { prisma } from "@/platform/db/prisma";
import { recordHealthy, recordUnhealthy } from "@/platform/health/infrastructure/health-signals";
import { MailProviderError } from "@/platform/email-providers/mail-provider";
import { checkProviderKeys } from "@/modules/providers/infrastructure/key-checks";
import { checkLiveDns } from "@/modules/domains/infrastructure/live-dns-check";
import { listHealthWarnings } from "@/modules/operations";
import { testContext } from "../support/context";

const ctx = testContext();

describe("warnings when something keeps failing", () => {
  const run = crypto.randomBytes(4).toString("hex");
  let connectionId = "";
  let otherConnectionId = "";
  let domainId = "";
  let otherDomainId = "";
  let setupId = "";

  beforeAll(async () => {
    connectionId = (
      await prisma.providerConnection.create({
        data: { provider: "resend", name: `Main ${run}`, isDefault: true, capabilities: ["receiving", "sending"] },
      })
    ).id;
    otherConnectionId = (
      await prisma.providerConnection.create({
        data: { provider: "resend", name: `Other ${run}`, capabilities: ["receiving", "sending"] },
      })
    ).id;
    const domain = (name: string, connection: string) =>
      prisma.domain.create({
        data: {
          name,
          receivingConnectionId: connection,
          sendingConnectionId: connection,
          receivingEnabled: true,
          sendingEnabled: true,
          verified: true,
          verificationStatus: "VERIFIED",
        },
      });
    domainId = (await domain(`${run}.health.example`, connectionId)).id;
    otherDomainId = (await domain(`${run}.other-health.example`, otherConnectionId)).id;
    setupId = (
      await prisma.domainProviderSetup.create({
        data: {
          domainId,
          connectionId,
          provider: "resend",
          providerDomainId: `rd-${run}`,
          receivingEnabled: true,
          sendingEnabled: true,
          verificationStatus: "VERIFIED",
        },
      })
    ).id;
    for (const [providerRecord, type, name, value] of [
      ["dkim", "TXT", "resend._domainkey", "p=key"],
      ["mx", "MX", "@", "inbound-smtp.example.net"],
    ]) {
      await prisma.domainDnsRecord.create({
        data: { domainId, setupId, providerRecord, type, name, value, checkedAt: new Date(), status: "VERIFIED" },
      });
    }
  });

  const kinds = async () => (await listHealthWarnings(ctx)).map((warning) => warning.kind);

  it("shows a domain's failures only once they keep happening, and clears them on a success", async () => {
    for (let index = 0; index < 4; index += 1) {
      await recordUnhealthy({ kind: "domain_receiving", subjectId: domainId, code: "RESEND_APPLICATION_ERROR" });
    }
    expect(await kinds()).toEqual([]);
    await recordUnhealthy({ kind: "domain_receiving", subjectId: domainId, code: "RESEND_APPLICATION_ERROR" });
    const [warning] = await listHealthWarnings(ctx);
    expect(warning).toMatchObject({
      kind: "domain_receiving",
      domainId,
      domain: `${run}.health.example`,
      code: "RESEND_APPLICATION_ERROR",
    });

    await recordHealthy({ kind: "domain_receiving", subjectId: domainId });
    expect(await kinds()).toEqual([]);
    expect(await prisma.healthSignal.findUniqueOrThrow({ where: { kind_subjectId: { kind: "domain_receiving", subjectId: domainId } } })).toMatchObject({
      failures: 0,
      failingSince: null,
      lastOkAt: expect.any(Date),
    });
  });

  it("warns at once about a key the provider refuses, and only then, and lets the domain's own failures rest on it", async () => {
    const refusing = async () => ({
      async checkCredential(): Promise<never> {
        throw new MailProviderError("RESEND_INVALID_API_KEY", false, "INVALID_CREDENTIAL");
      },
    });
    const unreachable = async () => ({
      async checkCredential(): Promise<never> {
        throw new MailProviderError("RESEND_REQUEST_FAILED", true);
      },
    });
    const working = async () => ({ checkCredential: async () => ["sending" as const] });

    // Unreachable says nothing about the key.
    expect(await checkProviderKeys(ctx, { adapterFor: unreachable })).toEqual({ works: 0, refused: 0, unknown: 2 });
    expect(await kinds()).toEqual([]);

    expect(await checkProviderKeys(ctx, { adapterFor: async (id) => (id === connectionId ? refusing() : working()) })).toEqual({
      works: 1,
      refused: 1,
      unknown: 0,
    });
    for (let index = 0; index < 3; index += 1) {
      await recordUnhealthy({ kind: "domain_sending", subjectId: domainId, code: "RESEND_INVALID_API_KEY" });
      await recordUnhealthy({ kind: "domain_sending", subjectId: otherDomainId, code: "RESEND_APPLICATION_ERROR" });
    }
    const warnings = await listHealthWarnings(ctx);
    // The key, then the other domain's sending; this domain's sending is the key's fault.
    expect(warnings.map((warning) => [warning.kind, "domainId" in warning ? warning.domainId : warning.connectionId])).toEqual([
      ["provider_key", connectionId],
      ["domain_sending", otherDomainId],
    ]);
    expect(warnings[0]).toMatchObject({ name: `Main ${run}`, provider: "resend", code: "RESEND_INVALID_API_KEY" });

    await checkProviderKeys(ctx, { adapterFor: working });
    await recordHealthy({ kind: "domain_sending", subjectId: domainId });
    await recordHealthy({ kind: "domain_sending", subjectId: otherDomainId });
    expect(await kinds()).toEqual([]);
  });

  it("looks a verified domain's records up again, keeps what it found, and warns while one is gone", async () => {
    const answers = (status: "FOUND" | "MISSING" | null) => async (_domain: string, records: readonly unknown[]) =>
      records.map((_, index) => (index === 1 && status !== "FOUND" ? (status ? { status, value: null } : null) : { status: "FOUND" as const, value: null }));

    expect(await checkLiveDns(ctx, domainId, answers("MISSING"))).toEqual({ records: 2, missing: 1, answered: 2 });
    expect(await kinds()).toEqual(["domain_dns"]);
    const mx = await prisma.domainDnsRecord.findFirstOrThrow({ where: { setupId, type: "MX" } });
    expect(mx.lookupStatus).toBe("MISSING");

    // Nobody answered for the MX: nothing changes.
    await checkLiveDns(ctx, domainId, answers(null));
    expect(await kinds()).toEqual(["domain_dns"]);

    expect(await checkLiveDns(ctx, domainId, answers("FOUND"))).toEqual({ records: 2, missing: 0, answered: 2 });
    expect(await kinds()).toEqual([]);
    expect((await prisma.domainDnsRecord.findFirstOrThrow({ where: { setupId, type: "MX" } })).lookupStatus).toBe("FOUND");
  });

  it("counts recent mail that couldn't be stored after several tries, per domain", async () => {
    const receipt = (attemptCount: number, firstSeenAt = new Date()) =>
      prisma.inboundReceipt.create({
        data: {
          domainId,
          connectionId,
          provider: "resend",
          providerEmailId: crypto.randomUUID(),
          source: "reconciliation",
          status: "failed",
          attemptCount,
          firstSeenAt,
        },
      });
    await receipt(3);
    await receipt(5);
    await receipt(2);
    await receipt(9, new Date(Date.now() - 8 * 24 * 60 * 60 * 1000));
    expect(await listHealthWarnings(ctx)).toEqual([
      { kind: "unstored_mail", domainId, domain: `${run}.health.example`, count: 2 },
    ]);
  });

  it("says nothing about an archived domain or a removed connection", async () => {
    await prisma.inboundReceipt.deleteMany({ where: { domainId } });
    for (let index = 0; index < 5; index += 1) {
      await recordUnhealthy({ kind: "domain_receiving", subjectId: otherDomainId, code: "X" });
    }
    const unused = (
      await prisma.providerConnection.create({ data: { provider: "resend", name: `Unused ${run}`, capabilities: [] } })
    ).id;
    await recordUnhealthy({ kind: "provider_key", subjectId: unused, code: "RESEND_INVALID_API_KEY" });
    expect((await kinds()).sort()).toEqual(["domain_receiving", "provider_key"]);
    await prisma.providerConnection.update({ where: { id: unused }, data: { status: "REMOVED", removedAt: new Date() } });
    await prisma.domain.update({ where: { id: otherDomainId }, data: { lifecycle: "ARCHIVED", archivedAt: new Date() } });
    expect(await kinds()).toEqual([]);
  });
});
