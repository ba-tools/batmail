import { ListBucketsCommand } from "@aws-sdk/client-s3";
import { prisma } from "../src/platform/db/prisma";
import { s3 } from "../src/platform/storage/s3";

async function main() {
  const [database, objectStorage] = await Promise.allSettled([
    prisma.$queryRaw`SELECT 1`,
    s3.send(new ListBucketsCommand({})),
  ]);

  const databaseReady = database.status === "fulfilled";
  const objectStorageReady = objectStorage.status === "fulfilled";

  console.log(`database=${databaseReady ? "ok" : "error"}`);
  console.log(`object_storage=${objectStorageReady ? "ok" : "error"}`);

  await prisma.$disconnect();

  if (!databaseReady || !objectStorageReady) {
    process.exitCode = 1;
  }
}

void main();
