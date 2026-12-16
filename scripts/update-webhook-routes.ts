// Points every domain's provider webhooks at WEBHOOK_BASE_URL, registering
// the ones that are missing: the same action as Settings → Webhook address.
// Dry run unless --apply.
//
//   npm run webhooks:route             which webhooks point elsewhere
//   npm run webhooks:route -- --apply  point them at WEBHOOK_BASE_URL
import crypto from "node:crypto";
import { systemContext } from "../src/platform/context";
import { prisma } from "../src/platform/db/prisma";
import { DomainControlError, describeWebhookAddress, reregisterWebhooks } from "../src/modules/domains";
import { webhookAddressProblem } from "../src/modules/operations";

const apply = process.argv.includes("--apply");

async function main() {
  const problem = webhookAddressProblem(process.env.WEBHOOK_BASE_URL, process.env.APP_URL);
  if (problem) {
    console.error(`WEBHOOK_BASE_URL can't be given to providers: ${problem}`);
    process.exitCode = 1;
    return;
  }
  const ctx = systemContext("update-webhook-routes", crypto.randomUUID());
  const status = await describeWebhookAddress(ctx);
  console.log(`webhook_base_url=${status.webhookBaseUrl}`);
  console.log(`webhooks_discovered=${status.domains.reduce((sum, domain) => sum + domain.setups.length, 0)}`);
  console.log(`webhooks_elsewhere=${status.outdated}`);
  if (!apply) {
    console.log("mode=dry_run");
    return;
  }
  const result = await reregisterWebhooks(ctx);
  for (const domain of result.domains) {
    console.log(`domain=${domain.name} result=${domain.ok ? "updated" : `failed:${domain.errorCode}`}`);
  }
  console.log(`domains_updated=${result.domains.filter((domain) => domain.ok).length}`);
  if (result.domains.some((domain) => !domain.ok)) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error(
      error instanceof DomainControlError
        ? `Webhook route update failed: ${error.code}`
        : error instanceof Error
          ? error.message
          : "Webhook route update failed",
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
