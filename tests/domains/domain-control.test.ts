import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  domainFindFirst: vi.fn(),
  domainFindMany: vi.fn(),
  transaction: vi.fn(),
  pickConnection: vi.fn(),
  resolveConnectionAdapter: vi.fn(),
  providerFindDomainByName: vi.fn(),
  providerCreateDomain: vi.fn(),
  providerRemoveDomain: vi.fn(),
  providerGetDomain: vi.fn(),
  providerConfigureDomainCapabilities: vi.fn(),
  providerGetWebhook: vi.fn(),
  providerVerifyDomain: vi.fn(),
  providerFindWebhookByEndpoint: vi.fn(),
  providerConfigureWebhook: vi.fn(),
  providerRemoveWebhook: vi.fn(),
  cloudflarePreview: vi.fn(),
  cloudflareReconcile: vi.fn(),
  createVaultItem: vi.fn(),
  deleteVaultItem: vi.fn(),
  domainCreate: vi.fn(),
  domainUpdate: vi.fn(),
  domainFindFirstOrThrow: vi.fn(),
  setupCreate: vi.fn(),
  setupUpdate: vi.fn(),
  setupUpdateMany: vi.fn(),
  setupFindFirstOrThrow: vi.fn(),
  dnsDeleteMany: vi.fn(),
  dnsCreateMany: vi.fn(),
  auditCreateMany: vi.fn(),
  logPrivateError: vi.fn(),
  resolveSetupWebhookSecret: vi.fn(),
  readConnectionSecretForOperator: vi.fn(),
  cloudflareDnsTokens: [] as string[],
  checkDomainAuthentication: vi.fn(),
  enqueueJob: vi.fn(),
}));

vi.mock("@/modules/domains/infrastructure/domain-authentication", () => ({
  checkDomainAuthentication: mocks.checkDomainAuthentication,
  DomainAuthenticationError: class DomainAuthenticationError extends Error {},
}));

vi.mock("@/platform/jobs/infrastructure/job-queue", () => ({
  enqueueJob: mocks.enqueueJob,
}));

vi.mock("@/platform/db/prisma", () => ({
  prisma: {
    domain: {
      findFirst: mocks.domainFindFirst,
      findMany: mocks.domainFindMany,
      // The one-domain-per-Resend-connection check: free.
      count: vi.fn(async () => 0),
      // The DNS check a verification starts.
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    domainProviderSetup: {
      count: vi.fn(async () => 0),
      updateMany: vi.fn(async () => ({ count: 1 })),
      // No cleanup is running for the name.
      findMany: vi.fn(async () => []),
    },
    // Nor DNS cleanup; Fix DNS keeps each write.
    dnsRecordChange: {
      count: vi.fn(async () => 0),
      create: vi.fn(async () => ({})),
    },
    $transaction: mocks.transaction,
    dnsToken: { count: async () => 0, findMany: async () => [] },
  },
}));

vi.mock("@/modules/providers/infrastructure/provider-connections", () => ({
  lockConnection: async () => {},
  activeCredentialId: async () => undefined,
  ProviderConnectionError: class ProviderConnectionError extends Error {
    constructor(
      public readonly code: string,
      public readonly status: number,
    ) {
      super(code);
    }
  },
  pickConnection: mocks.pickConnection,
  readConnectionSecretForOperator: mocks.readConnectionSecretForOperator,
  resolveConnectionAdapter: mocks.resolveConnectionAdapter,
}));

vi.mock("@/platform/vault/infrastructure/domain-secrets", () => ({
  resolveSetupWebhookSecret: mocks.resolveSetupWebhookSecret,
}));

vi.mock("@/platform/email-providers/cloudflare/cloudflare-dns-provider", () => ({
  CloudflareDnsProvider: class {
    readonly name = "cloudflare";
    preview = mocks.cloudflarePreview;
    reconcile = mocks.cloudflareReconcile;
    constructor(token: string) {
      mocks.cloudflareDnsTokens.push(token);
    }
  },
}));

vi.mock("@/platform/vault/infrastructure/vault-items", () => ({
  createVaultItem: mocks.createVaultItem,
  deleteVaultItem: mocks.deleteVaultItem,
  getVaultProvider: () => ({ kind: "test" }),
}));

vi.mock("@/platform/config/web-environment", () => ({
  getWebEnvironment: () => ({
    webhookBaseUrl: null,
    cloudflareDns: {
      token: "cloudflare-token-that-must-remain-private",
      accountId: "0123456789abcdef0123456789abcdef",
    },
  }),
}));

vi.mock("@/platform/telemetry/safe-logging", () => ({
  logPrivateError: mocks.logPrivateError,
}));

import {
  configureCloudflareDnsControl,
  configureDomainWebhookControl,
  createDomainControl,
  listDomainControl,
  previewCloudflareDnsControl,
} from "@/modules/domains/infrastructure/domain-control";
import { MailProviderError } from "@/platform/email-providers/mail-provider";
import { testContext, testWorkerContext } from "../support/context";

const ctx = testContext();

const domainId = "01984d40-67d0-7bd1-bb56-34c144230101";
const connectionId = "01984d40-67d0-7bd1-bb56-34c144230120";
const setupId = "01984d40-67d0-7bd1-bb56-34c144230121";

const connection = {
  id: connectionId,
  provider: "resend",
  capabilities: ["receiving", "sending", "domain_setup"],
};

const setupRecord = {
  id: setupId,
  provider: "resend",
  connectionId,
  providerDomainId: "provider-domain-a",
  region: "us-east-1",
  verificationStatus: "VERIFIED",
  verificationCheckedAt: new Date("2026-07-27T00:00:00Z"),
  sendingEnabled: true,
  receivingEnabled: true,
  webhookId: "provider-webhook-a",
  webhookSecretVaultItemId: "01984d40-67d0-7bd1-bb56-34c144230103",
  webhookStatus: "ENABLED",
  webhookEndpoint: `https://hooks.example.com/api/webhooks/resend/${domainId}`,
  webhookEvents: ["email.received"],
  webhookCheckedAt: new Date("2026-07-27T00:00:00Z"),
  webhookLastValidAt: null,
  providerState: {},
  connection: { name: "Resend", credentials: [] },
};

const domainViewRecord = {
  id: domainId,
  name: "example.com",
  verified: true,
  verificationStatus: "VERIFIED",
  verificationCheckedAt: new Date("2026-07-27T00:00:00Z"),
  sendingEnabled: true,
  receivingEnabled: true,
  receivingConnectionId: connectionId,
  sendingConnectionId: connectionId,
  receivingConnection: { id: connectionId, provider: "resend", name: "Resend" },
  sendingConnection: { id: connectionId, provider: "resend", name: "Resend" },
  createdAt: new Date("2026-07-27T00:00:00Z"),
  updatedAt: new Date("2026-07-27T00:00:00Z"),
  providerSetups: [setupRecord],
  dnsRecords: [],
  _count: { dnsRecordChanges: 0 },
};

const operationRecord = {
  id: domainId,
  name: "example.com",
  receivingConnectionId: connectionId,
  sendingConnectionId: connectionId,
  providerSetups: [setupRecord],
};

function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    provider: "resend",
    id: "provider-domain-a",
    name: "example.com",
    region: "us-east-1",
    verificationStatus: "PENDING",
    sendingEnabled: true,
    receivingEnabled: true,
    records: [],
    ...overrides,
  };
}

const both = {
  receiving: { provider: "resend" },
  sending: { provider: "resend" },
};

describe("domain control commands", () => {
  beforeEach(() => {
    const { cloudflareDnsTokens, ...fns } = mocks;
    for (const mock of Object.values(fns)) mock.mockReset();
    cloudflareDnsTokens.length = 0;
    mocks.pickConnection.mockResolvedValue(connection);
    mocks.resolveConnectionAdapter.mockResolvedValue({
      connection: { id: connectionId, provider: "resend" },
      adapter: {
        provider: "resend",
        domainSetup: {
          name: "resend",
          findDomainByName: mocks.providerFindDomainByName,
          createDomain: mocks.providerCreateDomain,
          removeDomain: mocks.providerRemoveDomain,
          getDomain: mocks.providerGetDomain,
          configureDomainCapabilities: mocks.providerConfigureDomainCapabilities,
          getWebhook: mocks.providerGetWebhook,
          verifyDomain: mocks.providerVerifyDomain,
          findWebhookByEndpoint: mocks.providerFindWebhookByEndpoint,
          configureWebhook: mocks.providerConfigureWebhook,
          removeWebhook: mocks.providerRemoveWebhook,
        },
      },
    });
    mocks.providerGetDomain.mockResolvedValue(
      snapshot({ verificationStatus: "VERIFIED" }),
    );
    mocks.providerConfigureDomainCapabilities.mockResolvedValue(snapshot());
    mocks.providerGetWebhook.mockResolvedValue({
      provider: "resend",
      id: "provider-webhook-a",
      endpoint: setupRecord.webhookEndpoint,
      status: "ENABLED",
      events: ["email.received"],
    });
    mocks.providerVerifyDomain.mockResolvedValue(snapshot());
    mocks.providerRemoveDomain.mockResolvedValue(undefined);
    mocks.providerRemoveWebhook.mockResolvedValue(undefined);
    mocks.createVaultItem.mockResolvedValue(
      "01984d40-67d0-7bd1-bb56-34c144230105",
    );
    mocks.domainCreate.mockResolvedValue({ id: domainId });
    mocks.setupCreate.mockResolvedValue({ id: setupId });
    mocks.domainFindFirstOrThrow.mockResolvedValue({
      receivingConnectionId: connectionId,
      sendingConnectionId: connectionId,
      providerSetups: [
        {
          connectionId,
          verificationStatus: "PENDING",
          sendingEnabled: true,
          receivingEnabled: true,
        },
      ],
    });
    mocks.transaction.mockImplementation(async (callback) =>
      callback({
        domain: {
          create: mocks.domainCreate,
          update: mocks.domainUpdate,
          findFirstOrThrow: mocks.domainFindFirstOrThrow,
          // The domain itself is live; no other domain
          // uses the connection.
          count: vi.fn(async (args: { where: { id?: unknown } }) =>
            typeof args.where.id === "string" ? 1 : 0,
          ),
        },
        // Key-level state writes and locks.
        $executeRaw: vi.fn(async () => 0),
        // The install-wide name lock is free.
        $queryRaw: vi.fn(async () => [{ locked: true }]),
        domainProviderSetup: {
          create: mocks.setupCreate,
          update: mocks.setupUpdate,
          updateMany: mocks.setupUpdateMany,
          findFirstOrThrow: mocks.setupFindFirstOrThrow,
          findMany: vi.fn(async () => []),
          count: vi.fn(async () => 0),
        },
        domainDnsRecord: {
          deleteMany: mocks.dnsDeleteMany,
          createMany: mocks.dnsCreateMany,
          findMany: vi.fn(async () => []),
        },
        // No DNS cleanup is pending for the name.
        dnsRecordChange: {
          count: vi.fn(async () => 0),
        },
        vaultItem: {
          create: vi.fn(),
          deleteMany: vi.fn(),
        },
        auditEvent: {
          createMany: mocks.auditCreateMany,
        },
      }),
    );
  });

  it.each([
    ["RESEND_DOMAIN_LIMIT_REACHED", "DOMAIN_PROVIDER_LIMIT_REACHED", 422],
    ["RESEND_DOMAIN_REGISTERED_ELSEWHERE", "DOMAIN_PROVIDER_REGISTERED_ELSEWHERE", 409],
  ])("names the refusal %s so the owner can act on it", async (provider, code, status) => {
    mocks.domainFindFirst.mockResolvedValue(null);
    mocks.providerCreateDomain.mockRejectedValue(new MailProviderError(provider, false, "INVALID_INPUT"));
    await expect(createDomainControl(ctx, { name: "example.com", ...both })).rejects.toMatchObject({ code, status });
  });

  it.each([
    ["INVALID_CREDENTIAL", "DOMAIN_PROVIDER_INVALID_CREDENTIAL", 422],
    ["INSUFFICIENT_PERMISSION", "DOMAIN_PROVIDER_PERMISSION_DENIED", 422],
    ["INVALID_INPUT", "DOMAIN_PROVIDER_INVALID_DOMAIN", 422],
    ["TEMPORARY", "DOMAIN_PROVIDER_TEMPORARILY_UNAVAILABLE", 503],
  ] as const)(
    "maps provider reason %s to a safe domain-control error",
    async (reason, code, status) => {
      mocks.domainFindFirst.mockResolvedValue(null);
      mocks.providerCreateDomain.mockRejectedValue(
        new MailProviderError(
          "RESEND_PROVIDER_DETAIL",
          reason === "TEMPORARY",
          reason,
        ),
      );

      const rejection = await createDomainControl(ctx, {
        name: "example.com",
        ...both,
      }).catch((error: unknown) => error);

      expect(rejection).toMatchObject({ code, status });
      expect(rejection).not.toHaveProperty(
        "message",
        expect.stringContaining("RESEND_PROVIDER_DETAIL"),
      );
      // Nothing is recorded: the transaction holding the name rolls back.
      expect(mocks.domainCreate).not.toHaveBeenCalled();
      expect(mocks.createVaultItem).not.toHaveBeenCalled();
    },
  );

  it("returns operational state without credential references or secrets", async () => {
    mocks.domainFindMany.mockResolvedValue([domainViewRecord]);

    const result = await listDomainControl(ctx);
    const serialized = JSON.stringify(result);

    expect(result[0].receiving).toEqual({
      id: connectionId,
      provider: "resend",
      name: "Resend",
    });
    expect(result[0].setups).toEqual([
      expect.objectContaining({
        provider: "resend",
        connectionName: "Resend",
        serves: { receiving: true, sending: true },
        switching: false,
        retired: false,
        webhook: expect.objectContaining({
          configured: true,
          secretStored: true,
        }),
      }),
    ]);
    expect(result[0].dnsAutomation).toBe(true);
    expect(serialized).not.toContain("resendApiKeyVaultItemId");
    expect(serialized).not.toContain("vaultItemId");
    expect(serialized).not.toContain("VaultItemId");
    expect(serialized).not.toContain(setupRecord.webhookSecretVaultItemId);
    expect(serialized).not.toContain("ciphertext");
  });

  it("sets each provider up once, only for the directions it serves", async () => {
    mocks.domainFindFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(domainViewRecord);
    mocks.providerFindDomainByName.mockResolvedValue(null);
    mocks.providerCreateDomain.mockResolvedValue(
      snapshot({ sendingEnabled: false, receivingEnabled: true }),
    );

    await createDomainControl(ctx, {
      name: "Example.com",
      receiving: { provider: "resend" },
      sending: null,
    });

    expect(mocks.pickConnection).toHaveBeenCalledTimes(1);
    expect(mocks.pickConnection).toHaveBeenCalledWith(
      expect.anything(),
      ctx,
      { provider: "resend" },
    );
    expect(mocks.resolveConnectionAdapter).toHaveBeenCalledWith(
      ctx,
      connectionId,
    );
    expect(mocks.providerCreateDomain).toHaveBeenCalledWith("example.com", {
      idempotencyKey: expect.stringMatching(/^batmail-domain-[a-f0-9]{64}$/),
      receivingEnabled: true,
      sendingEnabled: false,
    });
    expect(mocks.providerConfigureDomainCapabilities).not.toHaveBeenCalled();
    expect(mocks.domainCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        name: "example.com",
        receivingConnectionId: connectionId,
        sendingConnectionId: null,
        receivingEnabled: true,
        sendingEnabled: false,
      }),
      select: { id: true },
    });
    expect(mocks.setupCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        domainId,
        connectionId,
        provider: "resend",
        providerDomainId: "provider-domain-a",
      }),
      select: { id: true },
    });
    expect(mocks.auditCreateMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          action: "domain.create",
          safeMetadata: expect.objectContaining({
            receivingProvider: "resend",
            sendingProvider: "none",
          }),
        }),
      ],
    });
  });

  it("refuses two connections of one provider for one domain", async () => {
    mocks.domainFindFirst.mockResolvedValue(null);
    mocks.pickConnection
      .mockResolvedValueOnce(connection)
      .mockResolvedValueOnce({ ...connection, id: "connection-other" });

    await expect(
      createDomainControl(ctx, { name: "example.com", ...both }),
    ).rejects.toMatchObject({ code: "DOMAIN_CONNECTIONS_CONFLICT", status: 409 });
    expect(mocks.resolveConnectionAdapter).not.toHaveBeenCalled();
    expect(mocks.providerCreateDomain).not.toHaveBeenCalled();
  });

  it("refuses a receiving connection whose key cannot receive", async () => {
    mocks.domainFindFirst.mockResolvedValue(null);
    mocks.pickConnection.mockResolvedValue({
      ...connection,
      capabilities: ["sending"],
    });

    await expect(
      createDomainControl(ctx, {
        name: "example.com",
        receiving: { provider: "resend" },
        sending: null,
      }),
    ).rejects.toMatchObject({ code: "DOMAIN_CONNECTION_CANNOT_RECEIVE" });
    expect(mocks.providerCreateDomain).not.toHaveBeenCalled();
  });

  it("needs a receiving or sending direction", async () => {
    await expect(
      createDomainControl(ctx, {
        name: "example.com",
        receiving: null,
        sending: null,
      }),
    ).rejects.toMatchObject({ code: "DOMAIN_DIRECTION_REQUIRED", status: 422 });
    expect(mocks.domainFindFirst).not.toHaveBeenCalled();
  });

  it("adds a domain with no provider when its providers are chosen later", async () => {
    mocks.domainFindFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(domainViewRecord);

    await createDomainControl(ctx, {
      name: "Example.com",
      receiving: null,
      sending: null,
      providersLater: true,
      webhookBaseUrl: "https://hooks.example.com",
    });

    expect(mocks.pickConnection).not.toHaveBeenCalled();
    expect(mocks.providerCreateDomain).not.toHaveBeenCalled();
    expect(mocks.setupCreate).not.toHaveBeenCalled();
    expect(mocks.domainCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        name: "example.com",
        receivingConnectionId: null,
        sendingConnectionId: null,
        verified: false,
        receivingEnabled: false,
        sendingEnabled: false,
      }),
      select: { id: true },
    });
    expect(mocks.auditCreateMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          action: "domain.create",
          safeMetadata: expect.objectContaining({ receivingProvider: "none", sendingProvider: "none" }),
        }),
      ],
    });
  });

  it("refuses a provider together with choosing providers later", async () => {
    await expect(
      createDomainControl(ctx, {
        name: "example.com",
        receiving: { provider: "resend" },
        sending: null,
        providersLater: true,
      }),
    ).rejects.toMatchObject({ code: "DOMAIN_PROVIDERS_LATER_CONFLICT", status: 422 });
    expect(mocks.domainFindFirst).not.toHaveBeenCalled();
  });

  it("reconciles an existing provider domain without deleting it after a local failure", async () => {
    mocks.domainFindFirst.mockResolvedValueOnce(null);
    mocks.providerFindDomainByName.mockResolvedValue(
      snapshot({
        id: "provider-domain-recovered",
        sendingEnabled: false,
        receivingEnabled: false,
      }),
    );
    // Saving fails after the provider was asked (the provider work runs
    // inside the name-locked transaction).
    mocks.domainCreate.mockRejectedValueOnce(new Error("database unavailable"));

    await expect(
      createDomainControl(
        testWorkerContext(),
        { name: "example.com", ...both },
      ),
    ).rejects.toThrow("database unavailable");

    expect(mocks.providerCreateDomain).not.toHaveBeenCalled();
    expect(mocks.providerConfigureDomainCapabilities).toHaveBeenCalledWith(
      "provider-domain-recovered",
      { sendingEnabled: true, receivingEnabled: true },
    );
    expect(mocks.providerRemoveDomain).not.toHaveBeenCalled();
  });

  it("removes a provider domain it created when saving fails", async () => {
    mocks.domainFindFirst.mockResolvedValueOnce(null);
    mocks.providerFindDomainByName.mockResolvedValue(null);
    mocks.providerCreateDomain.mockResolvedValue(
      snapshot({ id: "provider-domain-new" }),
    );
    // Saving fails after the provider was asked (the provider work runs
    // inside the name-locked transaction).
    mocks.domainCreate.mockRejectedValueOnce(new Error("database unavailable"));

    await expect(
      createDomainControl(ctx, { name: "example.com", ...both }),
    ).rejects.toThrow("database unavailable");

    expect(mocks.providerRemoveDomain).toHaveBeenCalledWith(
      "provider-domain-new",
    );
  });

  it("removes a created provider domain whose capabilities cannot be set", async () => {
    mocks.domainFindFirst.mockResolvedValueOnce(null);
    mocks.providerFindDomainByName.mockResolvedValue(null);
    mocks.providerCreateDomain.mockResolvedValue(
      snapshot({ id: "provider-domain-new", receivingEnabled: false }),
    );
    mocks.providerConfigureDomainCapabilities.mockRejectedValue(
      new MailProviderError("RESEND_VALIDATION_ERROR", false, "INVALID_INPUT"),
    );

    await expect(
      createDomainControl(ctx, { name: "example.com", ...both }),
    ).rejects.toMatchObject({ code: "DOMAIN_PROVIDER_INVALID_DOMAIN" });

    expect(mocks.providerRemoveDomain).toHaveBeenCalledWith(
      "provider-domain-new",
    );
    expect(mocks.domainCreate).not.toHaveBeenCalled();
  });

  it("stores a new webhook's signing secret only in the vault", async () => {
    mocks.domainFindFirst
      .mockResolvedValueOnce({
        ...operationRecord,
        providerSetups: [
          { ...setupRecord, webhookId: null, webhookSecretVaultItemId: null },
        ],
      })
      .mockResolvedValueOnce(domainViewRecord);
    mocks.providerFindWebhookByEndpoint.mockResolvedValue(null);
    mocks.providerConfigureWebhook.mockResolvedValue({
      provider: "resend",
      id: "provider-webhook-new",
      endpoint: `https://hooks.example.com/api/webhooks/resend/${domainId}`,
      status: "ENABLED",
      events: ["email.received"],
      signingSecret: "whsec_signing-secret-that-must-remain-private",
    });
    mocks.setupFindFirstOrThrow.mockResolvedValue({
      webhookId: null,
      webhookSecretVaultItemId: null,
    });

    const view = await configureDomainWebhookControl(
      ctx,
      domainId,
      "https://hooks.example.com/",
    );

    expect(mocks.providerConfigureWebhook).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: `https://hooks.example.com/api/webhooks/resend/${domainId}`,
        idempotencyKey: `batmail-webhook-${domainId}`,
      }),
    );
    expect(mocks.createVaultItem).toHaveBeenCalledWith(
      expect.anything(),
      ctx,
      expect.objectContaining({
        purpose: "DOMAIN_RESEND_WEBHOOK_SECRET",
        plaintext: "whsec_signing-secret-that-must-remain-private",
      }),
      expect.anything(),
    );
    expect(mocks.setupUpdate).toHaveBeenCalledWith({
      where: { id: setupId },
      data: expect.objectContaining({
        webhookId: "provider-webhook-new",
        webhookSecretVaultItemId: "01984d40-67d0-7bd1-bb56-34c144230105",
      }),
    });
    expect(JSON.stringify(mocks.setupUpdate.mock.calls)).not.toContain(
      "signing-secret-that-must-remain-private",
    );
    expect(JSON.stringify(mocks.auditCreateMany.mock.calls)).not.toContain(
      "signing-secret-that-must-remain-private",
    );
    expect(JSON.stringify(view)).not.toContain(
      "signing-secret-that-must-remain-private",
    );
  });

  describe("when the provider returns a secret for a stored webhook", () => {
    const oldVaultItemId = setupRecord.webhookSecretVaultItemId;
    const newVaultItemId = "01984d40-67d0-7bd1-bb56-34c144230105";

    function repairReturning(signingSecret: string) {
      mocks.domainFindFirst
        .mockResolvedValueOnce(operationRecord)
        .mockResolvedValueOnce(domainViewRecord);
      mocks.providerConfigureWebhook.mockResolvedValue({
        provider: "resend",
        id: "provider-webhook-a",
        endpoint: `https://hooks.example.com/api/webhooks/resend/${domainId}`,
        status: "ENABLED",
        events: ["email.received"],
        signingSecret,
      });
      mocks.setupFindFirstOrThrow.mockResolvedValue({
        webhookId: "provider-webhook-a",
        webhookSecretVaultItemId: oldVaultItemId,
      });
      mocks.resolveSetupWebhookSecret.mockResolvedValue("whsec_stored-secret");
    }

    it("keeps the stored secret when the provider returns the same one", async () => {
      repairReturning("whsec_stored-secret");

      await configureDomainWebhookControl(ctx, domainId, "https://hooks.example.com");

      expect(mocks.providerConfigureWebhook).toHaveBeenCalledWith({
        providerWebhookId: "provider-webhook-a",
        providerDomainId: "provider-domain-a",
        endpoint: `https://hooks.example.com/api/webhooks/resend/${domainId}`,
        idempotencyKey: `batmail-webhook-${domainId}`,
      });
      expect(mocks.resolveSetupWebhookSecret).toHaveBeenCalledWith(
        ctx,
        { provider: "resend", webhookSecretVaultItemId: oldVaultItemId },
        expect.anything(),
      );
      expect(mocks.createVaultItem).not.toHaveBeenCalled();
      expect(mocks.deleteVaultItem).not.toHaveBeenCalled();
      expect(mocks.setupUpdate).toHaveBeenCalledWith({
        where: { id: setupId },
        data: expect.not.objectContaining({
          webhookSecretVaultItemId: expect.anything(),
        }),
      });
    });

    it("replaces the stored secret with a different one and deletes the old vault item", async () => {
      repairReturning("whsec_fresh-secret-that-must-remain-private");

      await configureDomainWebhookControl(ctx, domainId, "https://hooks.example.com");

      expect(mocks.createVaultItem).toHaveBeenCalledOnce();
      expect(mocks.createVaultItem).toHaveBeenCalledWith(
        expect.anything(),
        ctx,
        expect.objectContaining({
          purpose: "DOMAIN_RESEND_WEBHOOK_SECRET",
          plaintext: "whsec_fresh-secret-that-must-remain-private",
        }),
        expect.anything(),
      );
      expect(mocks.setupUpdate).toHaveBeenCalledWith({
        where: { id: setupId },
        data: expect.objectContaining({ webhookSecretVaultItemId: newVaultItemId }),
      });
      expect(mocks.deleteVaultItem).toHaveBeenCalledWith(expect.anything(), ctx, {
        id: oldVaultItemId,
      });
      for (const calls of [mocks.setupUpdate.mock.calls, mocks.auditCreateMany.mock.calls]) {
        expect(JSON.stringify(calls)).not.toContain("fresh-secret-that-must-remain-private");
      }
    });
  });

  it("removes a webhook it created when saving it fails", async () => {
    mocks.domainFindFirst.mockResolvedValueOnce({
      ...operationRecord,
      providerSetups: [
        { ...setupRecord, webhookId: null, webhookSecretVaultItemId: null },
      ],
    });
    mocks.providerFindWebhookByEndpoint.mockResolvedValue(null);
    mocks.providerConfigureWebhook.mockResolvedValue({
      provider: "resend",
      id: "provider-webhook-new",
      endpoint: `https://hooks.example.com/api/webhooks/resend/${domainId}`,
      status: "ENABLED",
      events: ["email.received"],
      signingSecret: "whsec_signing-secret",
    });
    mocks.transaction.mockRejectedValueOnce(new Error("database unavailable"));

    await expect(
      configureDomainWebhookControl(ctx, domainId, "https://hooks.example.com"),
    ).rejects.toMatchObject({ code: "DOMAIN_CONTROL_FAILED" });

    expect(mocks.providerRemoveWebhook).toHaveBeenCalledWith(
      "provider-webhook-new",
    );
    expect(mocks.setupUpdateMany).toHaveBeenCalledWith({
      where: { id: setupId },
      data: expect.objectContaining({ webhookStatus: "ERROR" }),
    });
  });

  it("audits confirmed Cloudflare DNS by counts and asks the provider to verify", async () => {
    const providerSnapshot = snapshot({
      records: [
        {
          record: "Receiving",
          name: "example.com",
          type: "MX",
          value: "inbound-smtp.us-east-1.amazonaws.com",
          ttl: "Auto",
          priority: 10,
          status: "PENDING",
        },
      ],
    });
    const plan = {
      provider: "cloudflare",
      zoneName: "example.com",
      records: [
        {
          action: "CREATE",
          type: "MX",
          name: "example.com",
          content: "inbound-smtp.us-east-1.amazonaws.com",
          priority: 10,
        },
      ],
    };
    mocks.domainFindFirst
      .mockResolvedValueOnce(operationRecord)
      .mockResolvedValueOnce(domainViewRecord);
    mocks.providerGetDomain.mockResolvedValueOnce(providerSnapshot);
    mocks.providerVerifyDomain.mockResolvedValueOnce(providerSnapshot);
    mocks.cloudflarePreview.mockResolvedValue(plan);
    mocks.cloudflareReconcile.mockResolvedValue(plan);
    mocks.checkDomainAuthentication.mockResolvedValue({});
    mocks.enqueueJob.mockResolvedValue({});

    const result = await configureCloudflareDnsControl(ctx, domainId);

    expect(result.verificationRequested).toBe(true);
    // DMARC comes with the provider's records: p=quarantine, as the domain sends.
    const asked = [
      ...providerSnapshot.records,
      expect.objectContaining({ type: "TXT", name: "_dmarc.example.com", value: "v=DMARC1; p=quarantine" }),
    ];
    expect(mocks.cloudflarePreview).toHaveBeenCalledWith("example.com", asked);
    expect(mocks.cloudflareReconcile).toHaveBeenCalledWith("example.com", asked, expect.any(Function));
    // Deliverability is checked at once, asking the zone, and again a minute later.
    expect(mocks.checkDomainAuthentication).toHaveBeenCalledWith(ctx, domainId, expect.objectContaining({ txt: expect.any(Function) }));
    expect(mocks.enqueueJob).toHaveBeenCalledWith(
      expect.anything(),
      ctx,
      expect.objectContaining({
        type: "domains.check_authentication",
        payload: { domainId, zone: "example.com" },
        runAt: expect.any(Date),
      }),
    );
    expect(mocks.providerConfigureDomainCapabilities).toHaveBeenCalledWith(
      "provider-domain-a",
      { receivingEnabled: true, sendingEnabled: true },
    );
    expect(mocks.providerVerifyDomain).toHaveBeenCalledWith(
      "provider-domain-a",
    );
    expect(mocks.dnsCreateMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          domainId,
          setupId,
          providerRecord: "Receiving",
        }),
      ],
    });
    const auditPayload = JSON.stringify(mocks.auditCreateMany.mock.calls);
    expect(auditPayload).toContain('"dnsCreateCount":1');
    expect(auditPayload).not.toContain(
      "cloudflare-token-that-must-remain-private",
    );
    expect(auditPayload).not.toContain("inbound-smtp.us-east-1.amazonaws.com");
  });

  it("plans DNS with the domain's own Cloudflare connection, not the install token", async () => {
    const cloudflareConnectionId = "01984d40-67d0-7bd1-bb56-34c144230130";
    mocks.domainFindFirst.mockResolvedValueOnce({
      ...operationRecord,
      receivingConnectionId: cloudflareConnectionId,
      sendingConnectionId: cloudflareConnectionId,
      providerSetups: [
        {
          ...setupRecord,
          provider: "cloudflare",
          connectionId: cloudflareConnectionId,
          connection: { name: "Cloudflare", credentials: [] },
        },
      ],
    });
    mocks.readConnectionSecretForOperator.mockResolvedValue(
      JSON.stringify({
        accountId: "fedcba9876543210fedcba9876543210",
        apiToken: "connection-token-that-must-remain-private",
      }),
    );
    const plan = { provider: "cloudflare", zoneName: "example.com", records: [] };
    mocks.cloudflarePreview.mockResolvedValue(plan);

    await expect(previewCloudflareDnsControl(ctx, domainId)).resolves.toEqual(plan);

    expect(mocks.readConnectionSecretForOperator).toHaveBeenCalledWith(
      ctx,
      cloudflareConnectionId,
    );
    expect(mocks.cloudflareDnsTokens).toEqual(["connection-token-that-must-remain-private"]);
  });

  it("asks for DMARC p=reject for a domain that only receives", async () => {
    mocks.domainFindFirst.mockResolvedValueOnce({ ...operationRecord, sendingConnectionId: null });
    mocks.cloudflarePreview.mockResolvedValue({ provider: "cloudflare", zoneName: "example.com", records: [] });

    await previewCloudflareDnsControl(ctx, domainId);

    expect(mocks.cloudflarePreview).toHaveBeenCalledWith("example.com", [
      expect.objectContaining({ type: "TXT", name: "_dmarc.example.com", value: "v=DMARC1; p=reject" }),
    ]);
  });

  it("writes a provider's own DMARC record instead of adding one", async () => {
    const own = {
      record: "DMARC",
      name: "_dmarc.example.com",
      type: "TXT",
      value: "v=DMARC1; p=none",
      ttl: null,
      priority: null,
      status: "PENDING",
    };
    mocks.domainFindFirst.mockResolvedValueOnce(operationRecord);
    mocks.providerGetDomain.mockResolvedValueOnce(snapshot({ records: [own] }));
    mocks.cloudflarePreview.mockResolvedValue({ provider: "cloudflare", zoneName: "example.com", records: [] });

    await previewCloudflareDnsControl(ctx, domainId);

    expect(mocks.cloudflarePreview).toHaveBeenCalledWith("example.com", [own]);
  });

  it("adds no DMARC record to a domain with no provider yet", async () => {
    mocks.domainFindFirst.mockResolvedValueOnce({
      ...operationRecord,
      receivingConnectionId: null,
      sendingConnectionId: null,
      providerSetups: [],
    });
    mocks.cloudflarePreview.mockResolvedValue({ provider: "cloudflare", zoneName: "example.com", records: [] });

    await previewCloudflareDnsControl(ctx, domainId);

    expect(mocks.cloudflarePreview).toHaveBeenCalledWith("example.com", []);
  });
});
