#!/usr/bin/env node
import { prisma } from "../src/platform/db/prisma";
import { systemContext } from "../src/platform/context";
import { catchUpReceivedMail } from "../src/modules/inbound/infrastructure/catch-up";
import { readNoticeQueues } from "../src/modules/inbound/infrastructure/notice-queue";

function readArguments(argv: string[]) {
  let domainId: string | undefined;
  let dryRun = false;
  let incremental = true;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (argument === "--full") {
      incremental = false;
      continue;
    }
    if (argument === "--domain-id") {
      domainId = argv[index + 1];
      if (!domainId) throw new Error("--domain-id requires a value");
      index += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${argument}`);
  }

  return { domainId, dryRun, incremental };
}

// No top-level await: tsx runs scripts as CommonJS here.
async function main() {
  const ctx = systemContext("catch-up-mail");
  let exitCode = 0;

  try {
    const options = readArguments(process.argv.slice(2));
    const results = await catchUpReceivedMail(ctx, options);
    console.table(results);
    if (results.some((result) => result.failed > 0)) exitCode = 1;
    // SES keeps its notices in each domain's queue: read them too. A dry run
    // leaves them alone (reading one hides it for a while).
    if (!options.dryRun) {
      const domains = [...new Set(results.map((result) => result.domainId))];
      const queues = (await Promise.all(domains.map((domainId) => readNoticeQueues(ctx, { domainId })))).flat();
      if (queues.length > 0) console.table(queues);
      if (queues.some((result) => result.failed > 0)) exitCode = 1;
    }
  } catch (error) {
    console.error(
      error instanceof Error ? error.message : "Catch-up failed",
    );
    exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
  process.exitCode = exitCode;
}

void main();
