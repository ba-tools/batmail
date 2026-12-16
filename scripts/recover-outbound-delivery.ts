#!/usr/bin/env node
import { prisma } from "../src/platform/db/prisma";
import { systemContext } from "../src/platform/context";
import { resolveConnectionAdapter } from "../src/modules/providers/infrastructure/provider-connections";
import {
  inspectOutboundDeliveryRecovery,
  recoverOutboundDelivery,
} from "../src/modules/outbound/infrastructure/delivery-recovery";

function readArguments(argv: string[]) {
  const values = new Map<string, string>();
  let apply = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--apply") {
      apply = true;
      continue;
    }
    if (["--attempt-id", "--provider-message-id"].includes(argument)) {
      const value = argv[index + 1];
      if (!value) throw new Error(`${argument} requires a value`);
      values.set(argument, value);
      index += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${argument}`);
  }
  const deliveryAttemptId = values.get("--attempt-id");
  const providerMessageId = values.get("--provider-message-id");
  if (!deliveryAttemptId || !providerMessageId) {
    throw new Error(
      "Usage: recover-outbound-delivery --attempt-id <uuid> --provider-message-id <id> [--apply]",
    );
  }
  return { deliveryAttemptId, providerMessageId, apply };
}

async function main() {
  let exitCode = 0;
  const ctx = systemContext("recover-outbound-delivery");
  try {
    const options = readArguments(process.argv.slice(2));
    const attempt = await prisma.deliveryAttempt.findFirst({
      where: {
        id: options.deliveryAttemptId,
      },
      select: { connectionId: true },
    });
    if (!attempt?.connectionId) {
      throw new Error("Delivery sending connection was not found");
    }
    // Recovery looks the send up through the connection it was frozen with.
    const { adapter } = await resolveConnectionAdapter(
      ctx,
      attempt.connectionId,
    );
    const sending = adapter.sending;
    if (!sending) throw new Error("Delivery connection cannot send");
    if (!options.apply) {
      const evidence = await inspectOutboundDeliveryRecovery(ctx, {
        ...options,
        sending,
      });
      console.log("outbound_delivery_recovery=verified");
      console.log(`stored_event_count=${evidence.storedEventCount}`);
      console.log(
        `latest_stored_event=${evidence.latestStoredEvent ?? "none"}`,
      );
      console.log(`provider_last_event=${evidence.providerLastEvent}`);
      console.log("mode=dry-run");
    } else {
      const result = await recoverOutboundDelivery(ctx, {
        ...options,
        sending,
      });
      console.log("outbound_delivery_recovery=applied");
      console.log(`status=${result.status}`);
      console.log(`attached_event_count=${result.attachedEventCount}`);
      console.log(`job_count=${result.jobCount}`);
    }
  } catch (error) {
    console.error(
      error instanceof Error ? error.message : "Delivery recovery failed",
    );
    exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
  process.exitCode = exitCode;
}

void main();
