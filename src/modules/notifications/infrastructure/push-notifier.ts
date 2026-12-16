import crypto from "node:crypto";
import type { RequestContext } from "@/platform/context";
import { ACTIVE_MAILBOX_ACCOUNT } from "@/modules/domains";
import type { PushSubscription } from "web-push";
import { webpush } from "@/platform/push/web-push";
import { createTranslator } from "use-intl/core";
import { getPushEnvironment } from "@/platform/config/push-environment";
import { prisma } from "@/platform/db/prisma";
import messages from "@/messages/en.json";
import { enqueueJob } from "@/platform/jobs/infrastructure/job-queue";
import { WorkerJobError } from "@/platform/jobs/domain/job-contracts";
import { mailboxDisplayName } from "@/modules/mailbox";
import { revokePushDevice } from "@/modules/notifications/infrastructure/push-devices";
import { readVaultItem } from "@/platform/vault/infrastructure/vault-items";
import {
  createPushAgent,
  isAllowedPushEndpoint,
} from "@/modules/notifications/domain/push-endpoint";

/** Inactivity limit per push request, and the most one send may take. */
export const PUSH_SOCKET_TIMEOUT_MS = 10_000;
export const PUSH_DEADLINE_MS = 20_000;

const t = createTranslator({ locale: "en", messages, namespace: "push" });

/** What the service worker shows. Built here, encrypted for the device. */
export type PushPayload = {
  title: string;
  body: string;
  /** Notifications for one address replace each other. */
  tag: string;
  url: string;
  unread: number;
};

export function buildPushPayload(input: {
  contentMode: "SENDER_AND_SUBJECT" | "NO_CONTENT";
  fromAddress: string;
  subject: string | null;
  address: string;
  accountId: string;
  messageId: string;
  unread: number;
}): PushPayload {
  const url = `/?message=${encodeURIComponent(input.messageId)}&messageAccountId=${encodeURIComponent(input.accountId)}`;
  const tag = `batmail-${input.accountId}`;
  if (input.contentMode === "NO_CONTENT") {
    return { title: t("privateTitle", { address: input.address }), body: "", tag, url, unread: input.unread };
  }
  return {
    title: t("title", {
      sender: mailboxDisplayName(input.fromAddress),
      subject: input.subject?.trim() || t("noSubject"),
    }),
    body: input.address,
    tag,
    url,
    unread: input.unread,
  };
}

/**
 * After a received message becomes visible: one job per device that wants
 * notifications, so a slow or failing device never delays or repeats another.
 */
export async function fanOutNewMail(ctx: RequestContext, input: {
  messageId: string;
}) {
  if (!getPushEnvironment()) return { devices: 0 };
  const devices = await prisma.pushDevice.findMany({
    where: { revokedAt: null, enabled: true },
    select: { id: true },
  });
  if (devices.length === 0) return { devices: 0 };
  await prisma.$transaction(async (transaction) => {
    for (const device of devices) {
      await enqueueJob(transaction, ctx, {
        queue: "outbound",
        type: "push.send_to_device",
        payload: { deviceId: device.id, messageId: input.messageId },
        idempotencyKey: `push:${device.id}:${input.messageId}`,
        maxAttempts: 8,
      });
    }
  });
  return { devices: devices.length };
}

type Sender = Pick<typeof webpush, "sendNotification">;

/** Sends one new-mail notification to one device. */
export async function sendNewMailToDevice(ctx: RequestContext, input: {
  deviceId: string;
  messageId: string;
  sender?: Sender;
  deadlineMs?: number;
}) {
  const vapid = getPushEnvironment();
  if (!vapid) return { sent: false as const, reason: "push_off" };
  const device = await prisma.pushDevice.findFirst({
    where: { id: input.deviceId, revokedAt: null, enabled: true },
    select: { contentMode: true, subscriptionVaultItemId: true },
  });
  if (!device?.subscriptionVaultItemId) return { sent: false as const, reason: "device_off" };

  // Only mail still in an Inbox is announced; one already trashed isn't.
  const item = await prisma.mailboxItem.findFirst({
    where: {
      messageId: input.messageId,
      folder: "INBOX",
      purgedAt: null,
      // An archived mailbox is history: nothing in it is announced.
      account: ACTIVE_MAILBOX_ACCOUNT,
      message: { status: "READY", direction: "INBOUND" },
    },
    orderBy: { createdAt: "asc" },
    select: {
      accountId: true,
      account: { select: { emailAddress: true } },
      message: { select: { fromAddress: true, subject: true } },
    },
  });
  if (!item) return { sent: false as const, reason: "not_in_inbox" };
  const unread = await prisma.mailboxItem.count({
    where: {
      folder: "INBOX",
      isRead: false,
      purgedAt: null,
      account: ACTIVE_MAILBOX_ACCOUNT,
    },
  });

  const subscription = JSON.parse(
    await readVaultItem(prisma, ctx, {
      id: device.subscriptionVaultItemId,
      purpose: "PUSH_SUBSCRIPTION",
    }),
  ) as PushSubscription;
  const payload = buildPushPayload({
    contentMode: device.contentMode,
    fromAddress: item.message.fromAddress,
    subject: item.message.subject,
    address: item.account.emailAddress,
    accountId: item.accountId,
    messageId: input.messageId,
    unread,
  });

  // Checked again here: a subscription stored before this check existed, or
  // changed in the vault, still can't reach anything but a push service.
  if (!isAllowedPushEndpoint(subscription.endpoint)) {
    throw new WorkerJobError("PERMANENT", "PUSH_ENDPOINT_NOT_ALLOWED");
  }

  // Its own connection pool, public addresses only, torn down when the send
  // ends or runs out of time, so a stalled push service can't hold a worker
  // slot.
  const agent = createPushAgent();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      (input.sender ?? webpush).sendNotification(subscription, JSON.stringify(payload), {
        vapidDetails: vapid,
        TTL: 24 * 60 * 60,
        urgency: "high",
        // Lets the push service replace an undelivered notice for the same address.
        topic: crypto.createHash("sha256").update(payload.tag).digest("base64url").slice(0, 32),
        timeout: PUSH_SOCKET_TIMEOUT_MS,
        agent,
      }),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(
          () => reject(Object.assign(new Error("Push send deadline"), { deadline: true })),
          input.deadlineMs ?? PUSH_DEADLINE_MS,
        );
      }),
    ]);
    return { sent: true as const };
  } catch (error) {
    if ((error as { deadline?: boolean }).deadline) {
      throw new WorkerJobError("TRANSIENT", "PUSH_SERVICE_TIMEOUT");
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status === 404 || status === 410) {
      // The browser dropped this subscription: remove the device and its secret.
      await revokePushDevice(ctx, {
        deviceId: input.deviceId,
        reason: "expired",
      }).catch(() => undefined);
      return { sent: false as const, reason: "expired" };
    }
    if (status === 429 || (status !== undefined && status >= 500) || status === undefined) {
      throw new WorkerJobError("TRANSIENT", "PUSH_SERVICE_UNAVAILABLE");
    }
    throw new WorkerJobError("PERMANENT", "PUSH_REJECTED");
  } finally {
    clearTimeout(deadline);
    // Ends any request still open, including one trickling forever.
    agent.destroy();
  }
}
