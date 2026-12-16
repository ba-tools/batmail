import { prisma } from "../src/platform/db/prisma";
import { systemContext } from "../src/platform/context";
import { reconcileMailStorage } from "../src/modules/mail-storage/infrastructure/storage-reconciliation";

const repair = process.argv.includes("--repair");

async function main() {
  const ctx = systemContext("reconcile-mail-storage");
  const totals = {
    checked: 0,
    verified: 0,
    missing: 0,
    checksumMismatch: 0,
    unexplainedOrphans: 0,
    removedOrphans: 0,
  };
  const result = await reconcileMailStorage(ctx, {
    repairOrphans: repair,
    mode: "FULL",
  });
  for (const key of Object.keys(totals) as Array<keyof typeof totals>) {
    totals[key] += result[key];
  }

  console.log(`mode=${repair ? "repair" : "report"}`);
  console.log(`objects_checked=${totals.checked}`);
  console.log(`objects_verified=${totals.verified}`);
  console.log(`objects_missing=${totals.missing}`);
  console.log(`checksum_mismatches=${totals.checksumMismatch}`);
  console.log(`unexplained_orphans=${totals.unexplainedOrphans}`);
  console.log(`removed_orphans=${totals.removedOrphans}`);

  if (
    totals.missing > 0 ||
    totals.checksumMismatch > 0 ||
    totals.unexplainedOrphans > 0
  ) {
    process.exitCode = 2;
  }
}

main()
  .catch((error) => {
    console.error(
      error instanceof Error ? error.message : "Storage reconciliation failed",
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
