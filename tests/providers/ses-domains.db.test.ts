/**
 * SES connections and domains through the real SES adapter, with AWS's
 * side in memory, on the throwaway loopback Postgres: the key check keeps
 * the account id, a domain's notice queue is registered with no public
 * address and no signing secret, and a replacement key keeps the region and
 * must reach the same account.
 */
import crypto from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { fakeAws } from "./support/fake-aws";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

const state = vi.hoisted(() => ({ worlds: new Map<string, unknown>(), domain: "" }));

vi.mock("@/platform/storage/mail-objects", () => ({
  MAX_ATTACHMENT_BYTES: 25 * 1024 * 1024,
  configuredMailBucket: (bucket: string) => `contract-${bucket}`,
  putMailObject: async () => {},
  readMailObject: async () => new Uint8Array(),
  deleteMailObject: async () => {},
  headMailObject: async () => null,
  listMailObjects: async () => [],
}));

// The real SES adapter; each AWS account (named by the key id's last
// digit) is one in-memory world.
vi.mock("@/platform/email-providers/registry", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/platform/email-providers/registry")>();
  const { createSesAdapter } = await import("@/platform/email-providers/ses/ses-adapter");
  return {
    ...original,
    adapterFor(provider: string, secret: string) {
      if (provider !== "ses") return original.adapterFor(provider, secret);
      return createSesAdapter(secret, {
        resolveMx: async () => [],
        clients: (credential) => {
          const account = credential.accessKeyId.endsWith("9") ? "999999999999" : "123456789012";
          if (!state.worlds.has(account)) state.worlds.set(account, fakeAws({ account, domain: state.domain }));
          return (state.worlds.get(account) as ReturnType<typeof fakeAws>).clients;
        },
      });
    },
  };
});

import { prisma } from "@/platform/db/prisma";
import { createDomainControl } from "@/modules/domains/infrastructure/domain-control";
import {
  createProviderConnection,
  readConnectionSecretForOperator,
  rotateProviderConnectionKey,
} from "@/modules/providers/infrastructure/provider-connections";
import { sesResourceName } from "@/platform/email-providers/ses/ses-credential";
import { testContext } from "../support/context";

const ctx = testContext();

describe("SES connections and domains", () => {
  const run = crypto.randomBytes(4).toString("hex");
  const key = (id: string, secret = "secret-access-key-0123456789") =>
    JSON.stringify({ accessKeyId: id, secretAccessKey: secret, region: "eu-west-1" });

  beforeAll(async () => {
    state.domain = `ses-${run}.example.com`;
  });

  it("checks a key, sets a domain up with its queue, and keeps the key's account and region", async () => {
    const connection = await createProviderConnection(testContext(), {
      provider: "ses",
      name: `SES ${run}`,
      secret: key("AKIAEXAMPLEACCOUNT01"),
    });
    expect(connection.capabilities).toEqual(["receiving", "sending", "domain_setup"]);
    const stored = JSON.parse((await readConnectionSecretForOperator(ctx, connection.id))!);
    expect(stored).toMatchObject({ accountId: "123456789012", region: "eu-west-1" });

    // No public address yet: the queue needs none.
    const domain = await createDomainControl(testContext(), {
      name: state.domain,
      receiving: { provider: "ses", connectionId: connection.id },
      sending: { provider: "ses", connectionId: connection.id },
      webhookBaseUrl: null,
    });
    const setup = domain.setups[0];
    expect(setup.webhook).toMatchObject({ configured: true, throughQueue: true, status: "ENABLED", secretStored: false });
    expect(setup.dnsRecords.map((record) => record.type).sort()).toEqual(["CNAME", "CNAME", "CNAME", "MX"]);
    const row = await prisma.domainProviderSetup.findFirstOrThrow({ where: { domainId: domain.id } });
    expect(row.webhookId).toBe(sesResourceName(state.domain));
    expect(row.webhookSecretVaultItemId).toBeNull();
    const audit = await prisma.auditEvent.findFirstOrThrow({
      where: { action: "domain.webhook.configure" },
    });
    expect(audit.safeMetadata).toMatchObject({ webhookSecretStored: false });

    // A new key of the same account keeps the region it doesn't repeat.
    await rotateProviderConnectionKey(
      testContext(),
      connection.id,
      JSON.stringify({ accessKeyId: "AKIAEXAMPLEACCOUNT02", secretAccessKey: "another-secret-access-key-0123" }),
    );
    expect(JSON.parse((await readConnectionSecretForOperator(ctx, connection.id))!)).toMatchObject({
      accessKeyId: "AKIAEXAMPLEACCOUNT02",
      region: "eu-west-1",
      accountId: "123456789012",
    });

    // A key of another account can't reach these domains' resources.
    await expect(
      rotateProviderConnectionKey(
        testContext(),
        connection.id,
        JSON.stringify({ accessKeyId: "AKIAEXAMPLEACCOUNT09", secretAccessKey: "third-secret-access-key-012345" }),
      ),
    ).rejects.toMatchObject({ code: "CONNECTION_KEY_OTHER_ACCOUNT" });
    // Nor one of another region.
    await expect(
      rotateProviderConnectionKey(
        testContext(),
        connection.id,
        JSON.stringify({ accessKeyId: "AKIAEXAMPLEACCOUNT03", secretAccessKey: "fourth-secret-access-key-01234", region: "us-east-1" }),
      ),
    ).rejects.toMatchObject({ code: "CONNECTION_KEY_OTHER_ACCOUNT" });
  });
});
