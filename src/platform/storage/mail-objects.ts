import {
  CopyObjectCommand,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
} from "@aws-sdk/client-s3";
import { getStorageEnvironment } from "@/platform/config/storage-environment";
import { s3 } from "./s3";

export type MailStorageBucket = "bodies" | "attachments";

// Read when first needed, not on import (`next build` has no settings).
function bucketName(bucket: MailStorageBucket) {
  const environment = getStorageEnvironment();
  return bucket === "bodies" ? environment.bodiesBucket : environment.attachmentsBucket;
}

export function configuredMailBucket(bucket: MailStorageBucket): string {
  return bucketName(bucket);
}

export async function putMailObject(input: {
  bucket: MailStorageBucket;
  key: string;
  bytes: Uint8Array | string;
  contentType: string;
}): Promise<void> {
  await s3.send(
    new PutObjectCommand({
      Bucket: bucketName(input.bucket),
      Key: input.key,
      Body: input.bytes,
      ContentType: input.contentType,
    }),
  );
}

/**
 * Copies a stored object inside storage, without the bytes passing through
 * the app: `sourceBucket` is the bucket name as recorded with the object.
 */
export async function copyMailObject(input: {
  sourceBucket: string;
  sourceKey: string;
  bucket: MailStorageBucket;
  key: string;
}): Promise<void> {
  await s3.send(
    new CopyObjectCommand({
      Bucket: bucketName(input.bucket),
      Key: input.key,
      CopySource: `${input.sourceBucket}/${input.sourceKey.split("/").map(encodeURIComponent).join("/")}`,
      ContentType: "application/octet-stream",
      MetadataDirective: "REPLACE",
    }),
  );
}

export async function deleteMailObject(input: {
  bucket: MailStorageBucket;
  key: string;
}): Promise<void> {
  await s3.send(
    new DeleteObjectCommand({
      Bucket: bucketName(input.bucket),
      Key: input.key,
    }),
  );
}

export async function readMailObject(input: {
  bucket: MailStorageBucket;
  key: string;
}): Promise<Uint8Array> {
  const response = await s3.send(
    new GetObjectCommand({
      Bucket: bucketName(input.bucket),
      Key: input.key,
    }),
  );
  if (!response.Body) throw new Error("STORAGE_OBJECT_BODY_MISSING");
  return response.Body.transformToByteArray();
}

/**
 * An object as a stream, for downloads through the app: the
 * web process holds one chunk at a time, and storage is read only as fast as
 * the browser takes it (the response pulls from the stream).
 */
export async function openMailObjectStream(input: {
  bucket: MailStorageBucket;
  key: string;
}): Promise<{ stream: ReadableStream<Uint8Array>; sizeBytes: number | null }> {
  const response = await s3.send(
    new GetObjectCommand({
      Bucket: bucketName(input.bucket),
      Key: input.key,
    }),
  );
  if (!response.Body) throw new Error("STORAGE_OBJECT_BODY_MISSING");
  return {
    stream: response.Body.transformToWebStream() as ReadableStream<Uint8Array>,
    sizeBytes: typeof response.ContentLength === "number" ? response.ContentLength : null,
  };
}

export async function headMailObject(input: {
  bucket: MailStorageBucket;
  key: string;
}): Promise<{ sizeBytes: number; lastModified: Date | null } | null> {
  try {
    const response = await s3.send(
      new HeadObjectCommand({
        Bucket: bucketName(input.bucket),
        Key: input.key,
      }),
    );
    return {
      sizeBytes: response.ContentLength ?? 0,
      lastModified: response.LastModified ?? null,
    };
  } catch (error) {
    const status =
      typeof error === "object" &&
      error !== null &&
      "$metadata" in error &&
      typeof error.$metadata === "object" &&
      error.$metadata !== null &&
      "httpStatusCode" in error.$metadata
        ? error.$metadata.httpStatusCode
        : null;
    if (status === 404) return null;
    throw error;
  }
}

export async function listMailObjects(
  bucket: MailStorageBucket,
  prefix = "messages/",
): Promise<Array<{ key: string; lastModified: Date | null }>> {
  const objects: Array<{ key: string; lastModified: Date | null }> = [];
  let continuationToken: string | undefined;
  do {
    const response = await s3.send(
      new ListObjectsV2Command({
        Bucket: bucketName(bucket),
        Prefix: prefix,
        ContinuationToken: continuationToken,
      }),
    );
    for (const object of response.Contents ?? []) {
      if (object.Key) {
        objects.push({
          key: object.Key,
          lastModified: object.LastModified ?? null,
        });
      }
    }
    continuationToken = response.IsTruncated
      ? response.NextContinuationToken
      : undefined;
  } while (continuationToken);
  return objects;
}

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024; // 25 MB
