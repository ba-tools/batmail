// The mail buckets as a backup reads them and a restore fills them.
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { Buckets } from "@/modules/operations/domain/stack-backup";

export type StorageSettings = {
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  bodiesBucket: string;
  attachmentsBucket: string;
};

export type ObjectStore = {
  buckets: Buckets;
  /** The object's bytes as a stream, or null if it doesn't exist. */
  stream(bucket: string, key: string): Promise<AsyncIterable<Uint8Array> | null>;
  read(bucket: string, key: string): Promise<Buffer | null>;
  put(bucket: string, key: string, bytes: Buffer): Promise<void>;
  remove(bucket: string, key: string): Promise<void>;
};

export function s3ClientFor(settings: Pick<StorageSettings, "endpoint" | "region" | "accessKeyId" | "secretAccessKey">) {
  return new S3Client({
    endpoint: settings.endpoint,
    region: settings.region || "us-east-1",
    credentials: { accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey },
    forcePathStyle: true,
  });
}

function isMissing(error: unknown) {
  return error instanceof Error && (error.name === "NoSuchKey" || error.name === "NotFound");
}

export function s3ObjectStore(settings: StorageSettings, client = s3ClientFor(settings)): ObjectStore {
  return {
    buckets: { bodies: settings.bodiesBucket, attachments: settings.attachmentsBucket },
    async stream(bucket, key) {
      try {
        const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        if (!response.Body) return null;
        return response.Body.transformToWebStream() as unknown as AsyncIterable<Uint8Array>;
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },
    async read(bucket, key) {
      try {
        const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        return response.Body ? Buffer.from(await response.Body.transformToByteArray()) : null;
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },
    async put(bucket, key, bytes) {
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: bytes }));
    },
    async remove(bucket, key) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },
  };
}

/** Storage settings from an environment (process.env or a parsed env file). */
export function storageSettingsFrom(read: (name: string) => string | undefined): StorageSettings {
  const required = (name: string) => {
    const value = read(name)?.trim();
    if (!value) throw new Error(`${name} is not set`);
    return value;
  };
  return {
    endpoint: required("S3_ENDPOINT"),
    region: read("S3_REGION")?.trim() || "us-east-1",
    accessKeyId: required("S3_ACCESS_KEY_ID"),
    secretAccessKey: required("S3_SECRET_ACCESS_KEY"),
    bodiesBucket: read("S3_BUCKET_BODIES")?.trim() || "email-bodies",
    attachmentsBucket: read("S3_BUCKET_ATTACHMENTS")?.trim() || "email-attachments",
  };
}
