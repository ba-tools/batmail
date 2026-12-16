import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/platform/db/prisma";
import type { RequestContext } from "@/platform/context";
import { readVaultItem } from "@/platform/vault/infrastructure/vault-items";
import { webhookSecretPurposeFor } from "@/platform/email-providers/registry";

type VaultDatabase = Pick<Prisma.TransactionClient, "vaultItem">;

export type SetupWebhookSecretSource = {
  provider: string;
  webhookSecretVaultItemId: string | null;
};

/** The signing secret of a domain's webhook at one provider, or null. */
export async function resolveSetupWebhookSecret(
  ctx: RequestContext,
  setup: SetupWebhookSecretSource,
  database: VaultDatabase = prisma,
) {
  if (!setup.webhookSecretVaultItemId) return null;
  return readVaultItem(database, ctx, {
    id: setup.webhookSecretVaultItemId,
    purpose: webhookSecretPurposeFor(setup.provider),
  });
}
