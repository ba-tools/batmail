// Where backups are written: a folder on the machine that runs the worker,
// or a bucket on any S3-compatible service. A backup is written under a
// temporary name (a folder) or as a multipart upload (a bucket) and appears
// under its final name only once it is complete; a failed one leaves nothing.
import { once } from "node:events";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { DeleteObjectCommand, ListObjectsV2Command, type S3Client } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { backupsToRemove, type BackupKind } from "@/modules/operations/domain/backup-names";

/** Receives a backup's bytes; commit() makes it appear, abort() leaves nothing. */
export type BackupSink = {
  write(bytes: Buffer): Promise<void>;
  commit(): Promise<{ location: string; bytes: number }>;
  abort(): Promise<void>;
};

export type BackupDestination = {
  /** Where the destination is, for the owner to read (never a secret). */
  describe(): string;
  open(name: string): Promise<BackupSink>;
  list(): Promise<string[]>;
  remove(name: string): Promise<void>;
};

export function folderDestination(folder: string): BackupDestination {
  return {
    describe: () => folder,
    async open(name) {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const final = join(folder, name);
      if (existsSync(final)) throw new Error("A backup with this name already exists");
      const partial = `${final}.partial`;
      // wx: never overwrite; 0600 from the first byte.
      const descriptor = openSync(partial, "wx", 0o600);
      let bytes = 0;
      let open = true;
      const close = () => {
        if (!open) return;
        open = false;
        closeSync(descriptor);
      };
      return {
        async write(chunk) {
          writeSync(descriptor, chunk);
          bytes += chunk.length;
        },
        async commit() {
          fsyncSync(descriptor);
          close();
          renameSync(partial, final);
          return { location: final, bytes };
        },
        async abort() {
          close();
          rmSync(partial, { force: true });
        },
      };
    },
    async list() {
      if (!existsSync(folder)) return [];
      return readdirSync(folder).filter((name) => {
        try {
          return statSync(join(folder, name)).isFile();
        } catch {
          return false;
        }
      });
    },
    async remove(name) {
      rmSync(join(folder, name), { force: true });
    },
  };
}

export function bucketDestination(input: { client: S3Client; bucket: string; prefix: string }): BackupDestination {
  const { client, bucket } = input;
  const prefix = input.prefix.replace(/^\/+/, "");
  return {
    describe: () => `s3://${bucket}/${prefix}`,
    async open(name) {
      const body = new PassThrough();
      const upload = new Upload({
        client,
        params: { Bucket: bucket, Key: `${prefix}${name}`, Body: body, ContentType: "application/octet-stream" },
        queueSize: 2,
        partSize: 8 * 1024 * 1024,
        leavePartsOnError: false,
      });
      let failed: unknown = null;
      const done = upload.done().catch((error: unknown) => {
        failed = error;
        body.destroy();
      });
      let bytes = 0;
      return {
        async write(chunk) {
          if (failed) throw failed;
          bytes += chunk.length;
          if (!body.write(chunk)) await Promise.race([once(body, "drain"), done]);
          if (failed) throw failed;
        },
        async commit() {
          body.end();
          await done;
          if (failed) throw failed;
          return { location: `s3://${bucket}/${prefix}${name}`, bytes };
        },
        async abort() {
          await upload.abort().catch(() => undefined);
          body.destroy();
          await done;
        },
      };
    },
    async list() {
      const names: string[] = [];
      let token: string | undefined;
      do {
        const page = await client.send(
          new ListObjectsV2Command({ Bucket: bucket, Prefix: `${prefix}batmail-`, ContinuationToken: token }),
        );
        for (const object of page.Contents ?? []) {
          const name = object.Key?.slice(prefix.length);
          if (name && !name.includes("/")) names.push(name);
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
      return names;
    },
    async remove(name) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: `${prefix}${name}` }));
    },
  };
}

/** Removes this kind's backups beyond the newest `keep`; returns what went. */
export async function pruneBackups(destination: BackupDestination, kind: BackupKind, keep: number) {
  const remove = backupsToRemove(kind, await destination.list(), keep);
  for (const name of remove) await destination.remove(name);
  return remove;
}
