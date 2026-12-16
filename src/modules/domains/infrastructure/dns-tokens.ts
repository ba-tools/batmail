import { Prisma } from "@/generated/prisma/client";
import type { RequestContext } from "@/platform/context";
import { prisma } from "@/platform/db/prisma";
import { appendAuditEvent } from "@/platform/audit/infrastructure/audit-events";
import { CloudflareDnsProvider } from "@/platform/email-providers/cloudflare/cloudflare-dns-provider";
import { tokenHint } from "@/platform/email-providers/key-hint";
import { createVaultItem, deleteVaultItem } from "@/platform/vault/infrastructure/vault-items";
import { dnsProviderError, DomainControlError } from "./domain-control";

const tokenSelect = {
  id: true,
  name: true,
  keyHint: true,
  checkedAt: true,
} satisfies Prisma.DnsTokenSelect;

function saveError(error: unknown) {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === "P2002") return new DomainControlError("DNS_TOKEN_NAME_TAKEN", 409);
    if (error.code === "P2025") return new DomainControlError("DNS_TOKEN_NOT_FOUND", 404);
  }
  return error;
}

/** The saved Cloudflare DNS tokens: their names and how each ends, never a token. */
export async function listDnsTokens() {
  return prisma.dnsToken.findMany({ orderBy: { name: "asc" }, select: tokenSelect });
}

/** Saves a token for changing DNS, once it is known to cover the domain. */
export async function addDnsToken(
  ctx: RequestContext,
  domainId: string,
  input: { name: string; token: string },
) {
  const domain = await prisma.domain.findFirst({
    where: { id: domainId, lifecycle: "ACTIVE" },
    select: { name: true },
  });
  if (!domain) throw new DomainControlError("DOMAIN_NOT_FOUND", 404);
  const token = input.token.trim();
  try {
    await new CloudflareDnsProvider(token, null).checkAccess(domain.name);
  } catch (error) {
    throw dnsProviderError(error);
  }
  try {
    return await prisma.$transaction(async (transaction) => {
      const vaultItemId = await createVaultItem(transaction, ctx, { purpose: "DNS_HOST_CREDENTIAL", plaintext: token });
      const saved = await transaction.dnsToken.create({
        data: { name: input.name.trim(), vaultItemId, keyHint: tokenHint(token) },
        select: tokenSelect,
      });
      await appendAuditEvent(transaction, ctx, {
        action: "dns_token.create",
        targetType: "dns_token",
        targetId: saved.id,
        safeMetadata: { domainId, dnsProvider: "cloudflare", secretStored: true },
      });
      return saved;
    });
  } catch (error) {
    throw saveError(error);
  }
}

/** Renames a token, or puts a new one in its place and forgets the old. */
export async function updateDnsToken(
  ctx: RequestContext,
  id: string,
  input: { name?: string; token?: string },
) {
  const token = input.token?.trim();
  if (token) {
    try {
      await new CloudflareDnsProvider(token, null).checkToken();
    } catch (error) {
      throw dnsProviderError(error);
    }
  }
  try {
    return await prisma.$transaction(async (transaction) => {
      const current = await transaction.dnsToken.findUnique({ where: { id }, select: { vaultItemId: true } });
      if (!current) throw new DomainControlError("DNS_TOKEN_NOT_FOUND", 404);
      const vaultItemId = token
        ? await createVaultItem(transaction, ctx, { purpose: "DNS_HOST_CREDENTIAL", plaintext: token })
        : null;
      const saved = await transaction.dnsToken.update({
        // Replaced meanwhile: that one counts.
        where: { id, vaultItemId: current.vaultItemId },
        data: {
          ...(input.name === undefined ? {} : { name: input.name.trim() }),
          ...(token && vaultItemId ? { vaultItemId, keyHint: tokenHint(token), checkedAt: new Date() } : {}),
        },
        select: tokenSelect,
      });
      if (vaultItemId) await deleteVaultItem(transaction, ctx, { id: current.vaultItemId });
      await appendAuditEvent(transaction, ctx, {
        action: token ? "dns_token.replace" : "dns_token.rename",
        targetType: "dns_token",
        targetId: id,
        safeMetadata: { dnsProvider: "cloudflare", ...(token ? { credentialRotated: true } : {}) },
      });
      return saved;
    });
  } catch (error) {
    throw saveError(error);
  }
}

/** Forgets a token for good. Records made with it stay as they are. */
export async function removeDnsToken(ctx: RequestContext, id: string) {
  try {
    await prisma.$transaction(async (transaction) => {
      const removed = await transaction.dnsToken.delete({ where: { id }, select: { vaultItemId: true } });
      await deleteVaultItem(transaction, ctx, { id: removed.vaultItemId });
      await appendAuditEvent(transaction, ctx, {
        action: "dns_token.remove",
        targetType: "dns_token",
        targetId: id,
        safeMetadata: { dnsProvider: "cloudflare", credentialRetired: true },
        recovery: { reversible: false },
      });
    });
  } catch (error) {
    throw saveError(error);
  }
}

/** The name of a domain in use, to look its nameservers up. */
export async function activeDomainName(domainId: string) {
  const domain = await prisma.domain.findFirst({
    where: { id: domainId, lifecycle: "ACTIVE" },
    select: { name: true },
  });
  if (!domain) throw new DomainControlError("DOMAIN_NOT_FOUND", 404);
  return domain.name;
}
