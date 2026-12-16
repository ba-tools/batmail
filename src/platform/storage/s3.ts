import { S3Client } from "@aws-sdk/client-s3";
import { getStorageEnvironment } from "@/platform/config/storage-environment";

let client: S3Client | undefined;

function getClient(): S3Client {
  if (client) return client;
  const environment = getStorageEnvironment();
  client = new S3Client({
    endpoint: environment.endpoint,
    region: environment.region,
    credentials: {
      accessKeyId: environment.accessKeyId,
      secretAccessKey: environment.secretAccessKey,
    },
    forcePathStyle: true,
  });
  return client;
}

// Made on first use, not on import: `next build` loads route modules without
// the install's settings (one image for any install).
export const s3 = new Proxy({} as S3Client, {
  get(_target, property) {
    const target = getClient();
    const value = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  },
});
