import type { Prisma } from "@/generated/prisma/client";
import type { RequestContext } from "@/platform/context";
import {
  isBlankHtml,
  MAX_SIGNATURE_HTML,
  sanitizeComposedHtml,
} from "@/modules/mail-content";
import { lockDomainShared } from "@/modules/domains";
import {
  runAuditedMutation,
} from "@/platform/audit/infrastructure/audit-events";

export class ManagedAddressDomainNotFoundError extends Error {
  constructor() {
    super("Managed-address domain not found");
    this.name = "ManagedAddressDomainNotFoundError";
  }
}

export class ManagedAddressNotFoundError extends Error {
  constructor() {
    super("Managed address not found");
    this.name = "ManagedAddressNotFoundError";
  }
}

/** The name is one of the domain's aliases: an alias or an address, not both. */
export class ManagedAddressNameIsAliasError extends Error {
  constructor() {
    super("NAME_IS_ALIAS");
    this.name = "ManagedAddressNameIsAliasError";
  }
}

export class SignatureTooLongError extends Error {
  constructor() {
    super("SIGNATURE_TOO_LONG");
    this.name = "SignatureTooLongError";
  }
}

/**
 * A signature as stored: only the composer's formatting, at most
 * 20,000 characters; blank or null removes it.
 */
export function storedSignature(html: string | null): string | null {
  if (html === null) return null;
  const signature = sanitizeComposedHtml(html);
  if (signature.length > MAX_SIGNATURE_HTML) throw new SignatureTooLongError();
  return isBlankHtml(signature) ? null : signature;
}

const safeSelection = {
  id: true,
  emailAddress: true,
  displayName: true,
  signatureHtml: true,
  isActive: true,
  domainId: true,
  retiredAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.AccountSelect;

export async function createManagedAddress(
  ctx: RequestContext,
  input: {
    localpart: string;
    domain: string;
    displayName?: string;
    /** As `storedSignature` returns it. */
    signatureHtml?: string | null;
  },
) {
  return runAuditedMutation(
    ctx, async (transaction) => {
      const domainName = input.domain.toLowerCase();
      const domain = await transaction.domain.findFirst({
        where: {
          name: domainName,
          lifecycle: "ACTIVE",
          // A domain may receive or send with no provider in the other
          // direction; its addresses still exist. Sending from a
          // domain without a sender is refused when the mail is queued.
          // While its DNS records are still being checked, a domain set up
          // with a provider gets its addresses too: they work once it is
          // verified.
          OR: [
            { verified: true, receivingEnabled: true },
            { verified: true, sendingEnabled: true },
            { verified: false, receivingConnectionId: { not: null } },
            { verified: false, sendingConnectionId: { not: null } },
          ],
        },
        select: { id: true, name: true },
      });
      if (!domain) throw new ManagedAddressDomainNotFoundError();
      // Never across an archive or delete of the domain: it either waits for
      // this address (and archives or deletes it) or is seen here.
      await lockDomainShared(transaction, ctx, domain.id);
      const live = await transaction.domain.count({
        where: { id: domain.id, lifecycle: "ACTIVE" },
      });
      if (live === 0) throw new ManagedAddressDomainNotFoundError();
      const emailAddress = `${input.localpart.toLowerCase()}@${domain.name}`;
      const alias = await transaction.addressAlias.count({
        where: { domainId: domain.id, emailAddress: emailAddress.toLowerCase() },
      });
      if (alias > 0) throw new ManagedAddressNameIsAliasError();

      return transaction.account.create({
        data: {
          emailAddress,
          displayName: input.displayName ?? input.localpart,
          signatureHtml: input.signatureHtml ?? null,
          domainId: domain.id,
        },
        select: safeSelection,
      });
    },
    {
      action: "managed_address.create",
      targetType: "managed_address",
      targetId: (account) => account.id,
      safeMetadata: (account) => ({
        domainId: account.domainId,
      }),
    },
  );
}

export async function updateManagedAddress(
  ctx: RequestContext,
  id: string,
  data: Prisma.AccountUpdateManyMutationInput,
) {
  return runAuditedMutation(
    ctx, async (transaction) => {
      const current = await transaction.account.findFirst({
        where: { id },
        select: { domainId: true },
      });
      if (!current) throw new ManagedAddressNotFoundError();
      // An archived or deleted domain's addresses stay as they are, and an
      // archive or delete can't slip in between this check and the update.
      await lockDomainShared(transaction, ctx, current.domainId);
      const result = await transaction.account.updateMany({
        where: { id, domain: { lifecycle: "ACTIVE" } },
        data,
      });
      if (result.count !== 1) throw new ManagedAddressNotFoundError();
      return transaction.account.findFirstOrThrow({
        where: { id },
        select: safeSelection,
      });
    },
    {
      action: "managed_address.update",
      targetType: "managed_address",
      targetId: id,
      recovery: { reversible: true },
    },
  );
}

export async function deleteManagedAddress(ctx: RequestContext, id: string) {
  return runAuditedMutation(
    ctx, async (transaction) => {
      const result = await transaction.account.updateMany({
        where: {
          id,
          retiredAt: null,
        },
        data: {
          isActive: false,
          retiredAt: new Date(),
        },
      });
      if (result.count !== 1) throw new ManagedAddressNotFoundError();
      return { id };
    },
    {
      action: "managed_address.retire",
      targetType: "managed_address",
      targetId: id,
      recovery: { reversible: true },
    },
  );
}
