import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  connectionFindFirst: vi.fn(),
  credentialFindFirst: vi.fn(),
  transaction: vi.fn(),
  createAdapter: vi.fn(),
  checkCredential: vi.fn(),
  getDomain: vi.fn(),
  createVaultItem: vi.fn(),
  deleteVaultItem: vi.fn(),
  readVaultItem: vi.fn(),
  tx: {
    connectionFindFirst: vi.fn(),
    connectionCreate: vi.fn(),
    connectionUpdate: vi.fn(),
    connectionUpdateMany: vi.fn(),
    credentialFindFirst: vi.fn(),
    credentialFindMany: vi.fn(),
    credentialCreate: vi.fn(),
    credentialUpdate: vi.fn(),
    credentialUpdateMany: vi.fn(),
    receiptCount: vi.fn(),
    setupFindMany: vi.fn(),
    executeRaw: vi.fn(),
    attemptCount: vi.fn(),
    auditCreateMany: vi.fn(),
  },
}));

vi.mock("@/platform/db/prisma", () => ({
  prisma: {
    providerConnection: { findFirst: mocks.connectionFindFirst },
    providerConnectionCredential: { findFirst: mocks.credentialFindFirst },
    $transaction: mocks.transaction,
  },
}));

vi.mock("@/platform/email-providers/resend/resend-adapter", () => ({
  createResendAdapter: mocks.createAdapter,
  resendWebhookCodec: { provider: "resend" },
}));

vi.mock("@/platform/vault/infrastructure/vault-items", () => ({
  createVaultItem: mocks.createVaultItem,
  deleteVaultItem: mocks.deleteVaultItem,
  readVaultItem: mocks.readVaultItem,
  getVaultProvider: () => ({ kind: "test" }),
}));

import {
  createProviderConnection,
  removeProviderConnection,
  resolveConnectionAdapter,
  retireProviderConnectionKey,
  rotateProviderConnectionKey,
} from "@/modules/providers/infrastructure/provider-connections";
import { MailProviderError } from "@/platform/email-providers/mail-provider";
import { testContext } from "../support/context";

const ctx = testContext();

const connectionId = "01984d40-67d0-7bd1-bb56-34c144230120";
const allCapabilities = ["receiving", "sending", "domain_setup"];

const connectionView = {
  id: connectionId,
  provider: "resend",
  name: "Resend",
  isDefault: true,
  status: "ACTIVE",
  capabilities: allCapabilities,
  checkedAt: new Date("2026-11-15T00:00:00Z"),
  createdAt: new Date("2026-11-01T00:00:00Z"),
  credentials: [
    {
      id: "credential-new",
      status: "ACTIVE",
      verifiedAt: new Date("2026-11-15T00:00:00Z"),
      activatedAt: new Date("2026-11-15T00:00:00Z"),
      retiringAt: null,
    },
    {
      id: "credential-old",
      status: "RETIRING",
      verifiedAt: new Date("2026-11-01T00:00:00Z"),
      activatedAt: new Date("2026-11-01T00:00:00Z"),
      retiringAt: new Date("2026-11-15T00:00:00Z"),
    },
  ],
  receivingDomains: [{ id: "domain-a", name: "example.com" }],
  sendingDomains: [{ id: "domain-a", name: "example.com" }],
  setups: [],
};

function txClient() {
  return {
    $executeRaw: mocks.tx.executeRaw,
    domainProviderSetup: { findMany: mocks.tx.setupFindMany },
    providerConnection: {
      findFirst: mocks.tx.connectionFindFirst,
      create: mocks.tx.connectionCreate,
      update: mocks.tx.connectionUpdate,
      updateMany: mocks.tx.connectionUpdateMany,
    },
    providerConnectionCredential: {
      findFirst: mocks.tx.credentialFindFirst,
      findMany: mocks.tx.credentialFindMany,
      create: mocks.tx.credentialCreate,
      update: mocks.tx.credentialUpdate,
      updateMany: mocks.tx.credentialUpdateMany,
    },
    inboundReceipt: { count: mocks.tx.receiptCount },
    deliveryAttempt: { count: mocks.tx.attemptCount },
    vaultItem: { create: vi.fn(), deleteMany: vi.fn() },
    auditEvent: { createMany: mocks.tx.auditCreateMany },
  };
}

describe("provider connection keys", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) {
      if (typeof mock === "function") mock.mockReset();
    }
    for (const mock of Object.values(mocks.tx)) mock.mockReset();
    mocks.transaction.mockImplementation(async (callback) =>
      callback(txClient()),
    );
    mocks.createAdapter.mockReturnValue({
      provider: "resend",
      checkCredential: mocks.checkCredential,
      domainSetup: { name: "resend", getDomain: mocks.getDomain },
    });
    mocks.checkCredential.mockResolvedValue(allCapabilities);
    mocks.getDomain.mockResolvedValue({ id: "provider-domain" });
    mocks.connectionFindFirst
      .mockResolvedValueOnce({
        id: connectionId,
        provider: "resend",
        capabilities: allCapabilities,
        setups: [
          { providerDomainId: "provider-domain-a" },
          { providerDomainId: "provider-domain-b" },
          { providerDomainId: null },
        ],
      })
      .mockResolvedValue(connectionView);
    mocks.credentialFindFirst.mockResolvedValue({
      id: "credential-old",
      vaultItemId: "vault-old",
    });
    mocks.readVaultItem.mockResolvedValue("current-provider-key");
    mocks.createVaultItem.mockResolvedValue("vault-new");
    mocks.tx.credentialUpdateMany.mockResolvedValue({ count: 1 });
    // Under the connection lock: still the same key and the same setups.
    mocks.tx.credentialFindFirst.mockResolvedValue({ id: "credential-old" });
    mocks.tx.setupFindMany.mockResolvedValue([
      { providerDomainId: "provider-domain-a" },
      { providerDomainId: "provider-domain-b" },
      { providerDomainId: null },
    ]);
  });

  it("verifies a replacement against every setup before staging the previous key for retirement", async () => {
    const view = await rotateProviderConnectionKey(
      ctx,
      connectionId,
      "replacement-provider-key",
    );

    expect(mocks.readVaultItem).toHaveBeenCalledWith(expect.anything(), ctx, {
      id: "vault-old",
      purpose: "DOMAIN_RESEND_API_KEY",
    });
    expect(mocks.createAdapter).toHaveBeenCalledWith("replacement-provider-key");
    expect(mocks.checkCredential).toHaveBeenCalledTimes(1);
    expect(mocks.getDomain.mock.calls).toEqual([
      ["provider-domain-a"],
      ["provider-domain-b"],
    ]);
    expect(mocks.tx.credentialUpdateMany).toHaveBeenCalledWith({
      where: { id: "credential-old", status: "ACTIVE" },
      data: { status: "RETIRING", retiringAt: expect.any(Date) },
    });
    expect(mocks.createVaultItem).toHaveBeenCalledWith(
      expect.anything(),
      ctx,
      {
        purpose: "DOMAIN_RESEND_API_KEY",
        plaintext: "replacement-provider-key",
      },
      expect.anything(),
    );
    expect(mocks.tx.credentialCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        connectionId,
        vaultItemId: "vault-new",
        status: "ACTIVE",
      }),
    });
    // The old key stays until the owner says it is revoked.
    expect(mocks.deleteVaultItem).not.toHaveBeenCalled();
    expect(mocks.tx.auditCreateMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          action: "provider_connection.key.rotate",
          targetId: connectionId,
        }),
      ],
    });
    expect(JSON.stringify(mocks.tx.auditCreateMany.mock.calls)).not.toContain(
      "replacement-provider-key",
    );
    const serialized = JSON.stringify(view);
    expect(view.key.saved).toBe(true);
    expect(serialized).not.toContain("replacement-provider-key");
    expect(serialized).not.toContain("vault");
  });

  it("does not misrepresent the currently active key as a rotation", async () => {
    await expect(
      rotateProviderConnectionKey(ctx, connectionId, "current-provider-key"),
    ).rejects.toMatchObject({ code: "CONNECTION_KEY_UNCHANGED", status: 409 });
    expect(mocks.createAdapter).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("refuses a key for another provider account", async () => {
    mocks.getDomain
      .mockResolvedValueOnce({ id: "provider-domain-a" })
      .mockRejectedValueOnce(
        new MailProviderError("RESEND_NOT_FOUND", false, "UNKNOWN"),
      );

    await expect(
      rotateProviderConnectionKey(ctx, connectionId, "other-account-key"),
    ).rejects.toMatchObject({ code: "CONNECTION_KEY_OTHER_ACCOUNT", status: 409 });
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.createVaultItem).not.toHaveBeenCalled();
  });

  it("refuses a key that allows less than the connection does", async () => {
    mocks.checkCredential.mockResolvedValue(["sending"]);

    await expect(
      rotateProviderConnectionKey(ctx, connectionId, "sending-only-key"),
    ).rejects.toMatchObject({ code: "PROVIDER_KEY_PERMISSION_DENIED" });
    expect(mocks.getDomain).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("names an invalid key by category, never by provider text", async () => {
    mocks.checkCredential.mockRejectedValue(
      new MailProviderError("RESEND_INVALID_API_KEY", false, "INVALID_CREDENTIAL"),
    );

    const rejection = await rotateProviderConnectionKey(
      ctx,
      connectionId,
      "invalid-key",
    ).catch((error: unknown) => error);

    expect(rejection).toMatchObject({ code: "PROVIDER_KEY_INVALID", status: 422 });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("refuses a rotation when a domain was set up with the old key during the check", async () => {
    mocks.tx.setupFindMany.mockResolvedValue([
      { providerDomainId: "provider-domain-a" },
      { providerDomainId: "provider-domain-b" },
      { providerDomainId: "provider-domain-new" },
    ]);
    await expect(
      rotateProviderConnectionKey(ctx, connectionId, "replacement-provider-key"),
    ).rejects.toMatchObject({ code: "CONNECTION_BUSY" });
    expect(mocks.tx.executeRaw).toHaveBeenCalled();
    expect(mocks.tx.credentialUpdateMany).not.toHaveBeenCalled();
    expect(mocks.tx.credentialCreate).not.toHaveBeenCalled();
  });

  it("refuses a rotation when the active key changed during the check", async () => {
    mocks.tx.credentialFindFirst.mockResolvedValue({ id: "credential-other" });
    await expect(
      rotateProviderConnectionKey(ctx, connectionId, "replacement-provider-key"),
    ).rejects.toMatchObject({ code: "CONNECTION_BUSY" });
    expect(mocks.tx.credentialCreate).not.toHaveBeenCalled();
  });

  it("refuses a rotation that lost a race with another one", async () => {
    mocks.tx.credentialUpdateMany.mockResolvedValue({ count: 0 });

    await expect(
      rotateProviderConnectionKey(ctx, connectionId, "replacement-provider-key"),
    ).rejects.toMatchObject({ code: "CONNECTION_BUSY" });
    expect(mocks.tx.credentialCreate).not.toHaveBeenCalled();
  });

  it("retires only a RETIRING key and deletes its vault item", async () => {
    mocks.connectionFindFirst.mockReset();
    mocks.connectionFindFirst.mockResolvedValue(connectionView);
    mocks.tx.credentialFindFirst.mockResolvedValue({
      id: "credential-old",
      vaultItemId: "vault-old",
      connection: { provider: "resend" },
    });

    await retireProviderConnectionKey(ctx, connectionId, "credential-old");

    expect(mocks.tx.credentialFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "credential-old",
          connectionId,
          status: "RETIRING",
        }),
      }),
    );
    expect(mocks.tx.credentialUpdate).toHaveBeenCalledWith({
      where: { id: "credential-old" },
      data: { status: "RETIRED", vaultItemId: null, retiredAt: expect.any(Date) },
    });
    expect(mocks.deleteVaultItem).toHaveBeenCalledWith(expect.anything(), ctx, {
      id: "vault-old",
    });
    expect(mocks.tx.auditCreateMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ action: "provider_connection.key.retire" }),
      ],
    });
  });

  it("refuses to retire a key that is not RETIRING", async () => {
    mocks.tx.credentialFindFirst.mockResolvedValue(null);

    await expect(
      retireProviderConnectionKey(ctx, connectionId, "credential-new"),
    ).rejects.toMatchObject({ code: "RETIRING_KEY_NOT_FOUND", status: 404 });
    expect(mocks.deleteVaultItem).not.toHaveBeenCalled();
  });
});

describe("provider connection lifecycle", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) {
      if (typeof mock === "function") mock.mockReset();
    }
    for (const mock of Object.values(mocks.tx)) mock.mockReset();
    mocks.transaction.mockImplementation(async (callback) =>
      callback(txClient()),
    );
    mocks.createAdapter.mockReturnValue({
      provider: "resend",
      checkCredential: mocks.checkCredential,
    });
    mocks.checkCredential.mockResolvedValue(allCapabilities);
    // No domain is switching away from or draining the connection.
    mocks.tx.setupFindMany.mockResolvedValue([]);
    mocks.connectionFindFirst.mockResolvedValue(connectionView);
    mocks.createVaultItem.mockResolvedValue("vault-new");
    mocks.tx.connectionCreate.mockResolvedValue({ id: connectionId });
    mocks.tx.receiptCount.mockResolvedValue(0);
    mocks.tx.attemptCount.mockResolvedValue(0);
  });

  it("checks a new key and keeps it only in the vault", async () => {
    mocks.tx.connectionFindFirst.mockResolvedValue(null);

    const view = await createProviderConnection(ctx, {
      provider: "resend",
      name: " Resend ",
      secret: "new-provider-key",
    });

    expect(mocks.createAdapter).toHaveBeenCalledWith("new-provider-key");
    expect(mocks.tx.connectionCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        provider: "resend",
        name: "Resend",
        // The first connection of a provider is its default.
        isDefault: true,
        capabilities: allCapabilities,
      }),
      select: { id: true },
    });
    expect(mocks.createVaultItem).toHaveBeenCalledWith(
      expect.anything(),
      ctx,
      {
        purpose: "DOMAIN_RESEND_API_KEY",
        plaintext: "new-provider-key",
      },
      expect.anything(),
    );
    expect(JSON.stringify(mocks.tx.connectionCreate.mock.calls)).not.toContain(
      "new-provider-key",
    );
    expect(JSON.stringify(mocks.tx.auditCreateMany.mock.calls)).not.toContain(
      "new-provider-key",
    );
    expect(JSON.stringify(view)).not.toContain("new-provider-key");
  });

  it("refuses an unsupported provider before any work", async () => {
    await expect(
      createProviderConnection(ctx, {
        provider: "mailgun",
        name: "Mailgun",
        secret: "key",
      }),
    ).rejects.toMatchObject({ code: "PROVIDER_UNSUPPORTED", status: 422 });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("refuses to remove a connection a domain still uses", async () => {
    mocks.tx.connectionFindFirst.mockResolvedValue({
      id: connectionId,
      provider: "resend",
      _count: { receivingDomains: 1, sendingDomains: 0 },
    });

    await expect(
      removeProviderConnection(ctx, connectionId),
    ).rejects.toMatchObject({ code: "CONNECTION_IN_USE", status: 409 });
    expect(mocks.deleteVaultItem).not.toHaveBeenCalled();
  });

  it("refuses to remove a connection with mail still in flight", async () => {
    mocks.tx.connectionFindFirst.mockResolvedValue({
      id: connectionId,
      provider: "resend",
      _count: { receivingDomains: 0, sendingDomains: 0 },
    });
    mocks.tx.attemptCount.mockResolvedValue(1);

    await expect(
      removeProviderConnection(ctx, connectionId),
    ).rejects.toMatchObject({ code: "CONNECTION_BUSY" });
    expect(mocks.tx.connectionUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ["still receiving during a switch", { keepReceiving: true }],
    ["still sending during a switch", { keepSending: true }],
    ["draining after a switch", { drainUntil: new Date(Date.now() + 86_400_000).toISOString() }],
  ])("refuses to remove a connection %s", async (_label, providerState) => {
    mocks.tx.connectionFindFirst.mockResolvedValue({
      id: connectionId,
      provider: "resend",
      isDefault: false,
      _count: { receivingDomains: 0, sendingDomains: 0 },
    });
    mocks.tx.setupFindMany.mockResolvedValue([{ providerState }]);
    await expect(removeProviderConnection(ctx, connectionId)).rejects.toMatchObject({
      code: "CONNECTION_IN_USE",
    });
    expect(mocks.tx.credentialUpdate).not.toHaveBeenCalled();
    expect(mocks.tx.executeRaw).toHaveBeenCalled();
  });

  it("removes an unused connection, retiring each key through RETIRING", async () => {
    mocks.tx.connectionFindFirst.mockResolvedValue({
      id: connectionId,
      provider: "resend",
      _count: { receivingDomains: 0, sendingDomains: 0 },
    });
    mocks.tx.credentialFindMany.mockResolvedValue([
      { id: "credential-new", status: "ACTIVE", vaultItemId: "vault-new" },
      { id: "credential-old", status: "RETIRING", vaultItemId: "vault-old" },
    ]);

    await removeProviderConnection(ctx, connectionId);

    expect(mocks.tx.credentialUpdate.mock.calls.map(([call]) => [
      call.where.id,
      call.data.status,
    ])).toEqual([
      ["credential-new", "RETIRING"],
      ["credential-new", "RETIRED"],
      ["credential-old", "RETIRED"],
    ]);
    expect(mocks.deleteVaultItem.mock.calls.map(([, , item]) => item.id)).toEqual([
      "vault-new",
      "vault-old",
    ]);
    expect(mocks.tx.connectionUpdate).toHaveBeenCalledWith({
      where: { id: connectionId },
      data: expect.objectContaining({ status: "REMOVED", isDefault: false }),
    });
    expect(mocks.tx.auditCreateMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ action: "provider_connection.remove" })],
    });
  });

  it("builds a connection's adapter only from its active key", async () => {
    mocks.connectionFindFirst.mockResolvedValue({
      id: connectionId,
      provider: "resend",
      status: "ACTIVE",
    });
    mocks.credentialFindFirst.mockResolvedValue({
      id: "credential-new",
      vaultItemId: "vault-new",
    });
    mocks.readVaultItem.mockResolvedValue("stored-provider-key");

    const resolved = await resolveConnectionAdapter(ctx, connectionId);

    expect(resolved.connection).toEqual({ id: connectionId, provider: "resend" });
    expect(mocks.credentialFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { connectionId, status: "ACTIVE" },
      }),
    );
    expect(mocks.readVaultItem).toHaveBeenCalledWith(expect.anything(), ctx, {
      id: "vault-new",
      purpose: "DOMAIN_RESEND_API_KEY",
    });
    expect(mocks.createAdapter).toHaveBeenCalledWith("stored-provider-key");
  });

  it("does not resolve a removed connection", async () => {
    mocks.connectionFindFirst.mockResolvedValue({
      id: connectionId,
      provider: "resend",
      status: "REMOVED",
    });

    await expect(
      resolveConnectionAdapter(ctx, connectionId),
    ).rejects.toMatchObject({ code: "CONNECTION_NOT_FOUND", status: 404 });
    expect(mocks.readVaultItem).not.toHaveBeenCalled();
  });
});
