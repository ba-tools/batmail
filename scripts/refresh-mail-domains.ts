import { prisma } from "../src/platform/db/prisma";
import crypto from "node:crypto";
import { systemContext, withCorrelationId } from "../src/platform/context";
import {
  listDomainControl,
  refreshDomainControl,
} from "../src/modules/domains/infrastructure/domain-control";

const apply = process.argv.includes("--apply");

async function main() {
  const ctx = systemContext("refresh-mail-domains");
  const domainCount = await prisma.domain.count({ where: { lifecycle: "ACTIVE" } });

  console.log(`domains_discovered=${domainCount}`);
  if (!apply) {
    console.log("mode=dry_run");
    return;
  }

  let refreshed = 0;
  let sendingEnabled = 0;
  let receivingEnabled = 0;
  const domains = await listDomainControl(ctx);
  for (const domain of domains) {
    // Only a domain in use is refreshed: archives and deletions are
    // listed, but there is nothing to refresh.
    if (domain.lifecycle !== "ACTIVE") continue;
    const current = await refreshDomainControl(withCorrelationId(ctx, crypto.randomUUID()), domain.id);
    refreshed += 1;
    if (current.capabilities.sending) sendingEnabled += 1;
    if (current.capabilities.receiving) receivingEnabled += 1;
  }

  console.log(`domains_refreshed=${refreshed}`);
  console.log(`domains_sending_enabled=${sendingEnabled}`);
  console.log(`domains_receiving_enabled=${receivingEnabled}`);
}

main()
  .catch((error) => {
    console.error(
      error instanceof Error ? error.message : "Domain refresh failed",
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
