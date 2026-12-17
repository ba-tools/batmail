import { publish } from "@/platform/live-updates";
import { recordHealthy } from "@/platform/health/infrastructure/health-signals";
import crypto from "node:crypto";
import type { RequestContext } from "@/platform/context";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/platform/db/prisma";
import {
  appendAuditEvent,
} from "@/platform/audit/infrastructure/audit-events";
import {
  createVaultItem,
  deleteVaultItem,
  getVaultProvider,
  readVaultItem,
} from "@/platform/vault/infrastructure/vault-items";
import type {
  ProviderAdapter,
  ProviderCapability,
  ProviderName,
} from "@/platform/email-providers/capabilities";
import { MailProviderError } from "@/platform/email-providers/mail-provider";
import { keyHint } from "@/platform/email-providers/key-hint";
import { parseCloudflareCredential } from "@/platform/email-providers/cloudflare/cloudflare-api";
import { parseSesCredential } from "@/platform/email-providers/ses/ses-credential";
export { PROVIDER_CONNECTION_ERROR_CODES } from "@/modules/providers/domain/provider-connection-errors";
import {
  adapterFor,
  credentialPurposeFor,
  isSupportedProvider,
  ProviderUnavailableError,
} from "@/platform/email-providers/registry";

type Database = Pick<
  Prisma.TransactionClient,
  "providerConnection" | "providerConnectionCredential" | "vaultItem"
>;

export class ProviderConnectionError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
  ) {
    super(code);
    this.name = "ProviderConnectionError";
  }
}

const connectionSelect = {
  id: true,
  provider: true,
  name: true,
  isDefault: true,
  status: true,
  capabilities: true,
  checkedAt: true,
  createdAt: true,
  credentials: {
    where: { status: { in: ["ACTIVE", "RETIRING"] } },
    orderBy: { activatedAt: "desc" },
    select: {
      id: true,
      status: true,
      keyHint: true,
      verifiedAt: true,
      activatedAt: true,
      retiringAt: true,
    },
  },
  receivingDomains: { select: { id: true, name: true } },
  sendingDomains: { select: { id: true, name: true } },
  setups: { select: { providerState: true, domain: { select: { id: true, name: true } } } },
} satisfies Prisma.ProviderConnectionSelect;

type ConnectionRecord = Prisma.ProviderConnectionGetPayload<{
  select: typeof connectionSelect;
}>;

export type ProviderConnectionView = ReturnType<typeof toView>;

function toView(connection: ConnectionRecord) {
  const domains = new Map<
    string,
    { id: string; name: string; receiving: boolean; sending: boolean }
  >();
  for (const domain of connection.receivingDomains) {
    domains.set(domain.id, { ...domain, receiving: true, sending: false });
  }
  for (const domain of connection.sendingDomains) {
    const existing = domains.get(domain.id);
    domains.set(domain.id, {
      ...domain,
      receiving: existing?.receiving ?? false,
      sending: true,
    });
  }
  // A domain moving away still uses it until its switch (and drain) ends.
  for (const setup of connection.setups) {
    if (!stillNeeded(setup.providerState) || domains.has(setup.domain.id)) continue;
    const state = setup.providerState as Record<string, unknown>;
    domains.set(setup.domain.id, {
      ...setup.domain,
      receiving: state.keepReceiving === true || typeof state.drainUntil === "string",
      sending: state.keepSending === true,
    });
  }
  return {
    id: connection.id,
    provider: connection.provider,
    name: connection.name,
    isDefault: connection.isDefault,
    capabilities: connection.capabilities,
    createdAt: connection.createdAt,
    // Never the key itself: only that one is saved, enough of it to
    // recognise it by, and when it was checked.
    key: {
      saved: connection.credentials.some((key) => key.status === "ACTIVE"),
      hint: connection.credentials.find((key) => key.status === "ACTIVE")?.keyHint ?? null,
      checkedAt: connection.checkedAt,
      versions: connection.credentials,
    },
    domains: [...domains.values()].sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/** A setup whose connection is still needed after domains moved away. */
export function stillNeeded(state: unknown) {
  const value = (state && typeof state === "object" ? state : {}) as Record<string, unknown>;
  const drainUntil = typeof value.drainUntil === "string" ? Date.parse(value.drainUntil) : NaN;
  return (
    value.keepReceiving === true ||
    value.keepSending === true ||
    // A setup the owner ticked for cleanup, not yet undone at the provider.
    value.removing === true ||
    (!Number.isNaN(drainUntil) && drainUntil > Date.now())
  );
}

function mapProviderError(error: unknown): ProviderConnectionError {
  if (error instanceof ProviderConnectionError) return error;
  if (error instanceof ProviderUnavailableError) {
    return new ProviderConnectionError("PROVIDER_UNSUPPORTED", 422);
  }
  if (error instanceof MailProviderError) {
    if (error.reason === "INVALID_CREDENTIAL") {
      return new ProviderConnectionError("PROVIDER_KEY_INVALID", 422);
    }
    if (error.reason === "INSUFFICIENT_PERMISSION") {
      return new ProviderConnectionError("PROVIDER_KEY_PERMISSION_DENIED", 422);
    }
    if (error.code === "CLOUDFLARE_CREDENTIAL_MALFORMED") {
      return new ProviderConnectionError("PROVIDER_KEY_INVALID", 422);
    }
    return error.retryable
      ? new ProviderConnectionError("PROVIDER_TEMPORARILY_UNAVAILABLE", 503)
      : new ProviderConnectionError("PROVIDER_REJECTED", 502);
  }
  return new ProviderConnectionError("PROVIDER_REJECTED", 502);
}

function isUniqueConstraintError(error: unknown) {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

/**
 * Serializes default changes for one provider, so it never ends with two
 * defaults or none while it has a live connection.
 */
async function lockProviderDefaults(
  transaction: Prisma.TransactionClient,
  ctx: RequestContext,
  provider: string,
) {
  await transaction.$executeRaw`
    SELECT pg_advisory_xact_lock(
      hashtextextended(${`provider-default:${provider}`}, 0)
    )
  `;
}

/** Takes the defaults lock of the provider a connection belongs to. */
async function lockDefaultsOf(
  transaction: Prisma.TransactionClient,
  ctx: RequestContext,
  connectionId: string,
) {
  // The provider never changes (a trigger keeps it), so reading it before
  // the lock is safe; everything else is read after.
  const owner = await transaction.providerConnection.findFirst({
    where: { id: connectionId },
    select: { provider: true },
  });
  if (owner) await lockProviderDefaults(transaction, ctx, owner.provider);
}

/**
 * Serializes key rotation with domain setup on one connection: a rotation
 * sees every domain set up with the old key, and a domain is never saved
 * against a key that was replaced while it was being set up.
 */
export async function lockConnection(
  transaction: Pick<Prisma.TransactionClient, "$executeRaw">,
  connectionId: string,
) {
  await transaction.$executeRaw`
    SELECT pg_advisory_xact_lock(
      hashtextextended(${`provider-connection:${connectionId}`}, 0)
    )
  `;
}

/** The connection's active key row, to check it is still the one in use. */
export async function activeCredentialId(
  transaction: Pick<Prisma.TransactionClient, "providerConnectionCredential">,
  ctx: RequestContext,
  connectionId: string,
) {
  const credential = await transaction.providerConnectionCredential.findFirst({
    where: { connectionId, status: "ACTIVE" },
    select: { id: true },
  });
  return credential?.id ?? null;
}

function withSesRegion(secret: string, currentSecret: string) {
  let given: unknown;
  try {
    given = JSON.parse(secret);
  } catch {
    return secret;
  }
  if (!given || typeof given !== "object" || Array.isArray(given) || "region" in given) return secret;
  return JSON.stringify({ ...given, region: parseSesCredential(currentSecret).region });
}

async function checkKey(provider: string, secret: string) {
  if (!isSupportedProvider(provider)) {
    throw new ProviderConnectionError("PROVIDER_UNSUPPORTED", 422);
  }
  try {
    const adapter = adapterFor(provider, secret);
    const capabilities = await adapter.checkCredential();
    // What is kept may carry ids the check read (e.g. Cloudflare's token id).
    const stored = adapter.storedSecret ? await adapter.storedSecret() : secret;
    return { adapter, capabilities, stored };
  } catch (error) {
    throw mapProviderError(error);
  }
}

function sameSecret(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.byteLength === b.byteLength && crypto.timingSafeEqual(a, b);
}

async function findView(ctx: RequestContext, id: string) {
  const connection = await prisma.providerConnection.findFirst({
    where: { id, status: "ACTIVE" },
    select: connectionSelect,
  });
  if (!connection) throw new ProviderConnectionError("CONNECTION_NOT_FOUND", 404);
  return toView(connection);
}

/** Gives keys saved before hints were kept theirs, once. */
async function fillMissingHints(ctx: RequestContext) {
  const missing = await prisma.providerConnectionCredential.findMany({
    where: { keyHint: null, vaultItemId: { not: null }, status: { in: ["ACTIVE", "RETIRING"] } },
    select: { id: true, vaultItemId: true, connection: { select: { provider: true } } },
  });
  for (const { id, vaultItemId, connection } of missing) {
    if (!vaultItemId || !isSupportedProvider(connection.provider)) continue;
    try {
      const secret = await readVaultItem(prisma, ctx, {
        id: vaultItemId,
        purpose: credentialPurposeFor(connection.provider),
      });
      await prisma.providerConnectionCredential.updateMany({
        where: { id, keyHint: null },
        data: { keyHint: keyHint(connection.provider, secret) },
      });
    } catch {
      // A key that can't be read is listed without one.
    }
  }
}

export async function listProviderConnections(ctx: RequestContext) {
  await fillMissingHints(ctx);
  const connections = await prisma.providerConnection.findMany({
    where: { status: "ACTIVE" },
    orderBy: [{ provider: "asc" }, { isDefault: "desc" }, { name: "asc" }],
    select: connectionSelect,
  });
  return connections.map(toView);
}

export async function createProviderConnection(
  ctx: RequestContext,
  input: {
    provider: string;
    name: string;
    secret: string;
    makeDefault?: boolean;
  },
) {
  const name = input.name.trim();
  const { capabilities, stored } = await checkKey(input.provider, input.secret);
  const provider = input.provider as ProviderName;
  const vaultProvider = getVaultProvider();
  const now = new Date();
  let id: string;
  try {
    id = await prisma.$transaction(async (transaction) => {
      await lockProviderDefaults(transaction, ctx, provider);
      const currentDefault = await transaction.providerConnection.findFirst({
        where: { provider, isDefault: true },
        select: { id: true },
      });
      // The first connection of a provider is its default.
      const isDefault = Boolean(input.makeDefault) || !currentDefault;
      if (isDefault && currentDefault) {
        await transaction.providerConnection.update({
          where: { id: currentDefault.id },
          data: { isDefault: false },
        });
      }
      const connection = await transaction.providerConnection.create({
        data: {
          provider,
          name,
          isDefault,
          capabilities,
          checkedAt: now,
        },
        select: { id: true },
      });
      const vaultItemId = await createVaultItem(
        transaction,
        ctx, {
          purpose: credentialPurposeFor(provider),
          plaintext: stored,
        },
        vaultProvider,
      );
      await transaction.providerConnectionCredential.create({
        data: {
          connectionId: connection.id,
          vaultItemId,
          keyHint: keyHint(provider, stored),
          status: "ACTIVE",
          verifiedAt: now,
        },
      });
      await appendAuditEvent(transaction, ctx, {
        action: "provider_connection.create",
        targetType: "provider_connection",
        targetId: connection.id,
        safeMetadata: {
          provider,
          isDefault,
          capabilityCount: capabilities.length,
          secretStored: true,
        },
      });
      return connection.id;
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new ProviderConnectionError("CONNECTION_NAME_TAKEN", 409);
    }
    throw error;
  }
  return findView(ctx, id);
}

export async function updateProviderConnection(
  ctx: RequestContext,
  id: string,
  input: { name?: string; makeDefault?: boolean },
) {
  try {
    await prisma.$transaction(async (transaction) => {
      if (input.makeDefault) {
        // Lock first, then decide on what the lock protects.
        await lockDefaultsOf(transaction, ctx, id);
      }
      const connection = await transaction.providerConnection.findFirst({
        where: { id, status: "ACTIVE" },
        select: { id: true, provider: true, isDefault: true },
      });
      if (!connection) {
        throw new ProviderConnectionError("CONNECTION_NOT_FOUND", 404);
      }
      if (input.makeDefault && !connection.isDefault) {
        await transaction.providerConnection.updateMany({
          where: {
            provider: connection.provider,
            isDefault: true,
          },
          data: { isDefault: false },
        });
      }
      await transaction.providerConnection.update({
        where: { id },
        data: {
          ...(input.name !== undefined ? { name: input.name.trim() } : {}),
          ...(input.makeDefault ? { isDefault: true } : {}),
        },
      });
      await appendAuditEvent(transaction, ctx, {
        action: input.makeDefault
          ? "provider_connection.make_default"
          : "provider_connection.rename",
        targetType: "provider_connection",
        targetId: id,
        safeMetadata: {
          provider: connection.provider as ProviderName,
          isDefault: Boolean(input.makeDefault) || connection.isDefault,
        },
      });
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new ProviderConnectionError("CONNECTION_NAME_TAKEN", 409);
    }
    throw error;
  }
  return findView(ctx, id);
}

async function activeCredential(
  database: Database,
  ctx: RequestContext,
  connectionId: string,
) {
  return database.providerConnectionCredential.findFirst({
    where: { connectionId, status: "ACTIVE" },
    select: { id: true, vaultItemId: true },
  });
}

/**
 * Rotation is staged: the new key is checked, including that
 * it reaches every domain already set up through this connection, then it
 * becomes active and the old one is kept as RETIRING until the owner says
 * it is revoked at the provider.
 */
export async function rotateProviderConnectionKey(
  ctx: RequestContext,
  id: string,
  secret: string,
) {
  const connection = await prisma.providerConnection.findFirst({
    where: { id, status: "ACTIVE" },
    select: {
      id: true,
      provider: true,
      capabilities: true,
      setups: { select: { providerDomainId: true } },
    },
  });
  if (!connection) throw new ProviderConnectionError("CONNECTION_NOT_FOUND", 404);
  const current = await activeCredential(prisma, ctx, id);
  const currentSecret = current?.vaultItemId
    ? await readVaultItem(prisma, ctx, {
        id: current.vaultItemId,
        purpose: credentialPurposeFor(connection.provider),
      })
    : null;
  // A replacement Cloudflare token keeps the connection's account.
  if (connection.provider === "cloudflare" && !secret.trim().startsWith("{") && currentSecret) {
    secret = JSON.stringify({ accountId: parseCloudflareCredential(currentSecret).accountId, apiToken: secret.trim() });
  }
  // A replacement SES key keeps the connection's region.
  if (connection.provider === "ses" && currentSecret) {
    secret = withSesRegion(secret, currentSecret);
  }
  if (currentSecret && sameSecret(currentSecret, secret)) {
    throw new ProviderConnectionError("CONNECTION_KEY_UNCHANGED", 409);
  }
  const { adapter, capabilities, stored } = await checkKey(connection.provider, secret);
  if (currentSecret && sameSecret(currentSecret, stored)) {
    throw new ProviderConnectionError("CONNECTION_KEY_UNCHANGED", 409);
  }
  // Every domain's resources live in the connection's account and region.
  if (currentSecret && adapter.sameAccount && !adapter.sameAccount(currentSecret)) {
    throw new ProviderConnectionError("CONNECTION_KEY_OTHER_ACCOUNT", 409);
  }
  const missing = connection.capabilities.filter(
    (capability) => !capabilities.includes(capability as ProviderCapability),
  );
  if (missing.length > 0) {
    throw new ProviderConnectionError("PROVIDER_KEY_PERMISSION_DENIED", 422);
  }
  // A key for another account would leave every domain set up here
  // unreachable.
  for (const setup of connection.setups) {
    if (!setup.providerDomainId || !adapter.domainSetup) continue;
    try {
      await adapter.domainSetup.getDomain(setup.providerDomainId);
    } catch (error) {
      const mapped = mapProviderError(error);
      if (mapped.code === "PROVIDER_REJECTED") {
        throw new ProviderConnectionError("CONNECTION_KEY_OTHER_ACCOUNT", 409);
      }
      throw mapped;
    }
  }

  const checked = new Set(
    connection.setups.flatMap((setup) => (setup.providerDomainId ? [setup.providerDomainId] : [])),
  );
  const vaultProvider = getVaultProvider();
  const now = new Date();
  await prisma.$transaction(async (transaction) => {
    await lockConnection(transaction, id);
    // A domain set up with the old key while the new one was being checked
    // was not checked: start again rather than strand it.
    const setups = await transaction.domainProviderSetup.findMany({
      where: { connectionId: id },
      select: { providerDomainId: true },
    });
    if (setups.some((setup) => setup.providerDomainId && !checked.has(setup.providerDomainId))) {
      throw new ProviderConnectionError("CONNECTION_BUSY", 409);
    }
    if ((await activeCredentialId(transaction, ctx, id)) !== (current?.id ?? null)) {
      throw new ProviderConnectionError("CONNECTION_BUSY", 409);
    }
    if (current) {
      const retiring = await transaction.providerConnectionCredential.updateMany({
        where: { id: current.id, status: "ACTIVE" },
        data: { status: "RETIRING", retiringAt: now },
      });
      if (retiring.count !== 1) {
        throw new ProviderConnectionError("CONNECTION_BUSY", 409);
      }
    }
    const vaultItemId = await createVaultItem(
      transaction,
      ctx, {
        purpose: credentialPurposeFor(connection.provider),
        plaintext: stored,
      },
      vaultProvider,
    );
    await transaction.providerConnectionCredential.create({
      data: {
        connectionId: id,
        vaultItemId,
        keyHint: keyHint(connection.provider as ProviderName, stored),
        status: "ACTIVE",
        verifiedAt: now,
      },
    });
    await transaction.providerConnection.update({
      where: { id },
      data: { capabilities, checkedAt: now },
    });
    // The new key was just checked: a warning about the old one goes.
    await recordHealthy({ kind: "provider_key", subjectId: id }, transaction, now);
    await appendAuditEvent(transaction, ctx, {
      action: "provider_connection.key.rotate",
      targetType: "provider_connection",
      targetId: id,
      safeMetadata: {
        provider: connection.provider as ProviderName,
        credentialRotated: true,
        capabilityCount: capabilities.length,
      },
      recovery: { reversible: true },
    });
  });
  return findView(ctx, id);
}

async function retireCredential(
  transaction: Prisma.TransactionClient,
  ctx: RequestContext,
  credential: { id: string; vaultItemId: string },
  now: Date,
) {
  await transaction.providerConnectionCredential.update({
    where: { id: credential.id },
    data: { status: "RETIRED", vaultItemId: null, retiredAt: now },
  });
  await deleteVaultItem(transaction, ctx, { id: credential.vaultItemId });
}

/** Only after the owner confirmed the old key is revoked at the provider. */
export async function retireProviderConnectionKey(
  ctx: RequestContext,
  id: string,
  credentialId: string,
) {
  await prisma.$transaction(async (transaction) => {
    const credential = await transaction.providerConnectionCredential.findFirst({
      where: {
        id: credentialId,
        connectionId: id,
        status: "RETIRING",
        connection: { status: "ACTIVE" },
      },
      select: { id: true, vaultItemId: true, connection: { select: { provider: true } } },
    });
    if (!credential?.vaultItemId) {
      throw new ProviderConnectionError("RETIRING_KEY_NOT_FOUND", 404);
    }
    await retireCredential(
      transaction,
      ctx,
      { id: credential.id, vaultItemId: credential.vaultItemId },
      new Date(),
    );
    await appendAuditEvent(transaction, ctx, {
      action: "provider_connection.key.retire",
      targetType: "provider_connection",
      targetId: id,
      safeMetadata: {
        provider: credential.connection.provider as ProviderName,
        credentialRetired: true,
      },
      recovery: { reversible: false },
    });
  });
  return findView(ctx, id);
}

/**
 * Removes a connection nobody uses, after the owner confirmed its keys are
 * revoked at the provider. The row stays as history; its keys are deleted.
 * Mail still being fetched or sent through it keeps it in place.
 */
export async function removeProviderConnection(ctx: RequestContext, id: string) {
  await prisma.$transaction(async (transaction) => {
    await removeConnectionWith(transaction, ctx, id);
    // A warning about its key goes with it.
    await publish("health", transaction);
  });
}

async function removeConnectionWith(
  transaction: Prisma.TransactionClient,
  ctx: RequestContext,
  id: string,
) {
  {
    // Serialized with a switch moving domains to or from it, before anything
    // is counted.
    await lockConnection(transaction, id);
    // Every removal is serialized with default changes before it reads
    // whether this connection is the default.
    await lockDefaultsOf(transaction, ctx, id);
    const connection = await transaction.providerConnection.findFirst({
      where: { id, status: "ACTIVE" },
      select: {
        id: true,
        provider: true,
        isDefault: true,
        _count: { select: { receivingDomains: true, sendingDomains: true } },
      },
    });
    if (!connection) throw new ProviderConnectionError("CONNECTION_NOT_FOUND", 404);
    if (connection._count.receivingDomains + connection._count.sendingDomains > 0) {
      throw new ProviderConnectionError("CONNECTION_IN_USE", 409);
    }
    // Still receiving or sending during a switch, or draining after one:
    // its key is needed to collect that mail.
    const setups = await transaction.domainProviderSetup.findMany({
      where: { connectionId: id },
      select: { providerState: true },
    });
    if (setups.some((setup) => stillNeeded(setup.providerState))) {
      throw new ProviderConnectionError("CONNECTION_IN_USE", 409);
    }
    const [openReceipts, openAttempts] = await Promise.all([
      transaction.inboundReceipt.count({
        where: {
          connectionId: id,
          status: { in: ["pending", "processing", "failed"] },
        },
      }),
      transaction.deliveryAttempt.count({
        where: {
          connectionId: id,
          status: { in: ["QUEUED", "SENDING", "UNKNOWN_REQUIRES_REVIEW"] },
        },
      }),
    ]);
    if (openReceipts + openAttempts > 0) {
      throw new ProviderConnectionError("CONNECTION_BUSY", 409);
    }
    const now = new Date();
    const keys = await transaction.providerConnectionCredential.findMany({
      where: {
        connectionId: id,
        status: { in: ["ACTIVE", "RETIRING"] },
      },
      select: { id: true, status: true, vaultItemId: true },
    });
    for (const key of keys) {
      if (!key.vaultItemId) continue;
      if (key.status === "ACTIVE") {
        await transaction.providerConnectionCredential.update({
          where: { id: key.id },
          data: { status: "RETIRING", retiringAt: now },
        });
      }
      await retireCredential(
        transaction,
        ctx,
        { id: key.id, vaultItemId: key.vaultItemId },
        now,
      );
    }
    await transaction.providerConnection.update({
      where: { id },
      data: { status: "REMOVED", removedAt: now, isDefault: false },
    });
    // The provider keeps a default while it has a live connection: the
    // oldest remaining one takes over.
    let promotedId: string | null = null;
    if (connection.isDefault) {
      const next = await transaction.providerConnection.findFirst({
        where: {
          provider: connection.provider,
          status: "ACTIVE",
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true },
      });
      if (next) {
        await transaction.providerConnection.update({
          where: { id: next.id },
          data: { isDefault: true },
        });
        promotedId = next.id;
      }
    }
    await appendAuditEvent(transaction, ctx, {
      action: "provider_connection.remove",
      targetType: "provider_connection",
      targetId: id,
      safeMetadata: {
        provider: connection.provider as ProviderName,
        credentialRetired: keys.length > 0,
        ...(promotedId ? { connectionId: promotedId, isDefault: true } : {}),
      },
      recovery: { reversible: false },
    });
  }
}

/** A live connection, the one a domain would use by default if none is named. */
export async function pickConnection(
  database: Pick<Prisma.TransactionClient, "providerConnection">,
  ctx: RequestContext,
  input: { provider: string; connectionId?: string | null },
) {
  const connection = await database.providerConnection.findFirst({
    where: {
      status: "ACTIVE",
      provider: input.provider,
      ...(input.connectionId ? { id: input.connectionId } : { isDefault: true }),
    },
    select: { id: true, provider: true, capabilities: true },
  });
  if (!connection) throw new ProviderConnectionError("CONNECTION_NOT_FOUND", 404);
  return connection;
}

/**
 * The adapter for one connection, built with its active key. Used by the
 * worker (fetching, sending, catch-up) and the web (domain setup).
 */
export async function resolveConnectionAdapter(
  ctx: RequestContext,
  connectionId: string,
  database: Database = prisma,
): Promise<{
  connection: { id: string; provider: ProviderName };
  credentialId: string | null;
  adapter: ProviderAdapter;
}> {
  const connection = await database.providerConnection.findFirst({
    where: { id: connectionId },
    select: { id: true, provider: true, status: true },
  });
  if (!connection || connection.status !== "ACTIVE") {
    throw new ProviderConnectionError("CONNECTION_NOT_FOUND", 404);
  }
  const credential = await activeCredential(database, ctx, connectionId);
  if (!credential?.vaultItemId) {
    throw new ProviderConnectionError("CONNECTION_NOT_FOUND", 404);
  }
  const secret = await readVaultItem(database, ctx, {
    id: credential.vaultItemId,
    purpose: credentialPurposeFor(connection.provider),
  });
  return {
    connection: { id: connection.id, provider: connection.provider as ProviderName },
    credentialId: credential.id,
    adapter: adapterFor(connection.provider, secret),
  };
}

/**
 * The active key of a connection, in plain text. Only for operator scripts
 * that drive a provider directly (live drills); never returned to a browser.
 */
export async function readConnectionSecretForOperator(
  ctx: RequestContext,
  connectionId: string,
) {
  const connection = await prisma.providerConnection.findFirst({
    where: { id: connectionId, status: "ACTIVE" },
    select: { provider: true },
  });
  const credential = connection
    ? await activeCredential(prisma, ctx, connectionId)
    : null;
  if (!connection || !credential?.vaultItemId) {
    throw new ProviderConnectionError("CONNECTION_NOT_FOUND", 404);
  }
  return readVaultItem(prisma, ctx, {
    id: credential.vaultItemId,
    purpose: credentialPurposeFor(connection.provider),
  });
}
