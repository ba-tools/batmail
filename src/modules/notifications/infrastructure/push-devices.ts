import crypto from "node:crypto";
import type { RequestContext } from "@/platform/context";
import { z } from "zod";
import type { PushContentMode } from "@/generated/prisma/client";
import { prisma } from "@/platform/db/prisma";
import {
  appendAuditEvent,
} from "@/platform/audit/infrastructure/audit-events";
import { createVaultItem, deleteVaultItem } from "@/platform/vault/infrastructure/vault-items";
import { isAllowedPushEndpoint } from "@/modules/notifications/domain/push-endpoint";

export class PushDeviceError extends Error {
  constructor(public readonly code: "DEVICE_NOT_FOUND" | "INVALID_SUBSCRIPTION") {
    super(code);
    this.name = "PushDeviceError";
  }
}

/** A browser's PushSubscription as it arrives from PushSubscription.toJSON(). */
export const pushSubscriptionSchema = z
  .object({
    // Only a real push service.
    endpoint: z.string().max(2048).refine(isAllowedPushEndpoint, "Not a push service"),
    expirationTime: z.number().nullable().optional(),
    keys: z
      .object({
        p256dh: z.string().regex(/^[A-Za-z0-9_-]{80,100}$/),
        auth: z.string().regex(/^[A-Za-z0-9_-]{16,32}$/),
      })
      .strict(),
  })
  .strict();

export type PushSubscriptionInput = z.infer<typeof pushSubscriptionSchema>;

export function endpointHash(endpoint: string): string {
  return crypto.createHash("sha256").update(endpoint).digest("hex");
}

const deviceSelect = {
  id: true,
  name: true,
  enabled: true,
  contentMode: true,
  lastSeenAt: true,
  createdAt: true,
} as const;

/** What the browser may see of a device: never its endpoint or keys. */
export async function listPushDevices(ctx: RequestContext) {
  return prisma.pushDevice.findMany({
    where: { revokedAt: null },
    orderBy: { createdAt: "asc" },
    select: deviceSelect,
  });
}

/**
 * Registers this browser's subscription, or, for the same endpoint, just
 * notes that the device was seen. The subscription goes into the vault.
 */
export async function registerPushDevice(ctx: RequestContext, input: {
  name: string;
  subscription: PushSubscriptionInput;
  /** The browser session turning notifications on; ending it ends them. */
  sessionId?: string | null;
}) {
  const hash = endpointHash(input.subscription.endpoint);
  return prisma.$transaction(async (transaction) => {
    const existing = await transaction.pushDevice.findFirst({
      where: { endpointHash: hash, revokedAt: null },
      select: { id: true },
    });
    if (existing) {
      await transaction.pushDevice.update({
        where: { id: existing.id },
        data: { lastSeenAt: new Date(), ...(input.sessionId ? { sessionId: input.sessionId } : {}) },
      });
      return { id: existing.id, created: false };
    }
    const vaultItemId = await createVaultItem(transaction, ctx, {
      purpose: "PUSH_SUBSCRIPTION",
      plaintext: JSON.stringify({
        endpoint: input.subscription.endpoint,
        keys: input.subscription.keys,
      }),
    });
    const device = await transaction.pushDevice.create({
      data: {
        name: input.name.trim().slice(0, 80) || "Device",
        endpointHash: hash,
        subscriptionVaultItemId: vaultItemId,
        sessionId: input.sessionId ?? null,
      },
      select: { id: true },
    });
    await appendAuditEvent(transaction, ctx, {
      action: "notifications.device.add",
      targetType: "push_device",
      targetId: device.id,
      safeMetadata: { secretStored: true },
      recovery: { reversible: true },
    });
    return { id: device.id, created: true };
  });
}

/**
 * "Still here": refreshes last seen for a live device, and follows the
 * browser to its current session after it signed in again; false if the
 * device was removed.
 */
export async function touchPushDevice(ctx: RequestContext, input: {
  deviceId: string;
  sessionId?: string | null;
}) {
  const touched = await prisma.pushDevice.updateMany({
    where: { id: input.deviceId, revokedAt: null },
    data: { lastSeenAt: new Date(), ...(input.sessionId ? { sessionId: input.sessionId } : {}) },
  });
  return touched.count === 1;
}

export async function updatePushDevice(ctx: RequestContext, input: {
  deviceId: string;
  changes: { name?: string; enabled?: boolean; contentMode?: PushContentMode };
}) {
  await prisma.$transaction(async (transaction) => {
    const updated = await transaction.pushDevice.updateMany({
      where: { id: input.deviceId, revokedAt: null },
      data: {
        ...(input.changes.name !== undefined ? { name: input.changes.name.trim().slice(0, 80) } : {}),
        ...(input.changes.enabled !== undefined ? { enabled: input.changes.enabled } : {}),
        ...(input.changes.contentMode !== undefined ? { contentMode: input.changes.contentMode } : {}),
      },
    });
    if (updated.count !== 1) throw new PushDeviceError("DEVICE_NOT_FOUND");
    await appendAuditEvent(transaction, ctx, {
      action: "notifications.device.update",
      targetType: "push_device",
      targetId: input.deviceId,
      recovery: { reversible: true },
    });
  });
}

/**
 * Removes a device: no more notifications, and its subscription secret is
 * deleted. The row stays as history. Used for "Remove device", sign-out, and
 * by the worker when a push service says the subscription is gone.
 */
export async function revokePushDevice(ctx: RequestContext, input: {
  deviceId: string;
  reason: "removed" | "signed_out" | "expired";
}) {
  await prisma.$transaction(async (transaction) => {
    const device = await transaction.pushDevice.findFirst({
      where: { id: input.deviceId, revokedAt: null },
      select: { subscriptionVaultItemId: true },
    });
    if (!device) throw new PushDeviceError("DEVICE_NOT_FOUND");
    await transaction.pushDevice.update({
      where: { id: input.deviceId },
      data: { revokedAt: new Date(), subscriptionVaultItemId: null, enabled: false },
    });
    if (device.subscriptionVaultItemId) {
      await deleteVaultItem(transaction, ctx, {
        id: device.subscriptionVaultItemId,
      });
    }
    await appendAuditEvent(transaction, ctx, {
      action: "notifications.device.remove",
      targetType: "push_device",
      targetId: input.deviceId,
      reasonCode: input.reason,
      recovery: { reversible: false },
    });
  });
}

/**
 * Removes every device whose browser session has ended: signed out, signed
 * out from another device, or ended by a new access key. Run after a session
 * ends and whenever the device list is read, so a signed-out browser never
 * keeps getting notifications even if its own sign-out step failed.
 */
export async function endPushForEndedSessions(ctx: RequestContext) {
  const ended = await prisma.pushDevice.findMany({
    where: { revokedAt: null, session: { revokedAt: { not: null } } },
    select: { id: true },
  });
  let removed = 0;
  for (const device of ended) {
    try {
      await revokePushDevice(ctx, { deviceId: device.id, reason: "signed_out" });
      removed += 1;
    } catch (error) {
      // Removed meanwhile by another request: nothing left to do.
      if (!(error instanceof PushDeviceError)) throw error;
    }
  }
  return { removed };
}
