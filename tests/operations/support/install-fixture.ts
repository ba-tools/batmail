// An install with a little of everything a backup must carry: a provider
// connection and its key in the vault, a domain using it with a webhook,
// an address, a received message whose files are in storage, a draft
// upload, and a signed-in browser (which a backup leaves out).
import crypto from "node:crypto";
import pg from "pg";
import { prisma } from "@/platform/db/prisma";
import { createVaultItem } from "@/platform/vault/infrastructure/vault-items";
import { credentialPurposeFor } from "@/platform/email-providers/registry";
import type { ObjectStore } from "@/modules/operations/infrastructure/object-store";
import type { RequestContext } from "@/platform/context";

export const BUCKETS = { bodies: "email-bodies", attachments: "email-attachments" };

/** Mail buckets in memory, with the calls a backup and a restore make. */
export class MemoryStore implements ObjectStore {
  readonly buckets = { ...BUCKETS };
  readonly objects = new Map<string, Buffer>();

  set(bucket: string, key: string, bytes: Buffer) {
    this.objects.set(`${bucket}/${key}`, bytes);
  }

  async stream(bucket: string, key: string) {
    const bytes = this.objects.get(`${bucket}/${key}`);
    if (!bytes) return null;
    return (async function* () {
      // In two pieces, as a real download may arrive.
      yield bytes.subarray(0, Math.floor(bytes.length / 2));
      yield bytes.subarray(Math.floor(bytes.length / 2));
    })();
  }

  async read(bucket: string, key: string) {
    return this.objects.get(`${bucket}/${key}`) ?? null;
  }

  async put(bucket: string, key: string, bytes: Buffer) {
    this.objects.set(`${bucket}/${key}`, Buffer.from(bytes));
  }

  async remove(bucket: string, key: string) {
    this.objects.delete(`${bucket}/${key}`);
  }
}

export type InstallFixture = {
  domainId: string;
  domainName: string;
  connectionId: string;
  accountId: string;
  messageId: string;
  credentialVaultItemId: string;
  webhookSecretVaultItemId: string;
};

export async function seedInstall(
  ctx: RequestContext,
  store: MemoryStore,
  options: { webhookEndpoint?: string | null; webhookSecret?: string } = {},
): Promise<InstallFixture> {
  const run = crypto.randomBytes(4).toString("hex");
  const domainName = `backup-${run}.example.com`;
  const { connectionId, credentialVaultItemId } = await prisma.$transaction(async (transaction) => {
    const connection = await transaction.providerConnection.create({
      data: {
        provider: "resend",
        name: `Resend ${run}`,
        capabilities: ["receiving", "sending", "domain_setup"],
        checkedAt: new Date(),
      },
    });
    const vaultItemId = await createVaultItem(transaction, ctx, {
      purpose: credentialPurposeFor("resend"),
      plaintext: `re_test_key_${run}`,
    });
    await transaction.providerConnectionCredential.create({
      data: { connectionId: connection.id, vaultItemId, verifiedAt: new Date() },
    });
    return { connectionId: connection.id, credentialVaultItemId: vaultItemId };
  });
  const domain = await prisma.domain.create({
    data: {
      name: domainName,
      receivingConnectionId: connectionId,
      sendingConnectionId: connectionId,
      receivingEnabled: true,
      sendingEnabled: true,
      verified: true,
      verificationStatus: "VERIFIED",
    },
  });
  const webhookSecretVaultItemId = await createVaultItem(prisma, ctx, {
    purpose: "DOMAIN_RESEND_WEBHOOK_SECRET",
    plaintext: options.webhookSecret ?? "whsec_c3RvcmVkLXNlY3JldA==",
  });
  await prisma.domainProviderSetup.create({
    data: {
      domainId: domain.id,
      connectionId,
      provider: "resend",
      providerDomainId: `rd-${run}`,
      receivingEnabled: true,
      sendingEnabled: true,
      verificationStatus: "VERIFIED",
      webhookId: `wh-${run}`,
      webhookSecretVaultItemId,
      webhookStatus: "ENABLED",
      webhookEndpoint:
        options.webhookEndpoint === undefined
          ? `https://old-hooks.example.net/api/webhooks/resend/${domain.id}`
          : options.webhookEndpoint,
    },
  });
  const account = await prisma.account.create({ data: { domainId: domain.id, emailAddress: `hello@${domainName}` } });

  const thread = await prisma.thread.create({ data: {} });
  const message = await prisma.message.create({
    data: {
      threadId: thread.id,
      direction: "INBOUND",
      status: "STAGING",
      provider: "resend",
      providerMessageId: `re-${run}`,
      providerTimestamp: new Date(),
      rfcMessageId: `<${run}@example.net>`,
      fromAddress: "anna@example.net",
      subject: "Quarterly figures, attached",
      textBody: "Here they are.",
    },
  });
  await prisma.messageRecipient.create({
    data: { messageId: message.id, type: "TO", address: account.emailAddress, normalizedAddress: account.emailAddress, ordinal: 0 },
  });
  const attachment = await prisma.messageAttachment.create({
    data: { messageId: message.id, filename: "figures.pdf" },
  });
  const raw = Buffer.from(`From: anna@example.net\r\nSubject: Quarterly figures\r\n\r\n${"x".repeat(5000)}`);
  const pdf = crypto.randomBytes(3000);
  for (const object of [
    { kind: "RAW_SOURCE" as const, bucket: BUCKETS.bodies, key: `raw/${message.id}.eml`, bytes: raw, attachmentId: null },
    { kind: "ATTACHMENT" as const, bucket: BUCKETS.attachments, key: `att/${attachment.id}`, bytes: pdf, attachmentId: attachment.id },
  ]) {
    store.set(object.bucket, object.key, object.bytes);
    await prisma.storageObject.create({
      data: {
        messageId: message.id,
        attachmentId: object.attachmentId,
        kind: object.kind,
        bucket: object.bucket,
        objectKey: object.key,
        state: "AVAILABLE",
        sha256: crypto.createHash("sha256").update(object.bytes).digest("hex"),
        sizeBytes: BigInt(object.bytes.length),
        availableAt: new Date(),
      },
    });
  }
  // A file that was never stored: recorded as absent, not needed.
  await prisma.storageObject.create({
    data: {
      messageId: message.id,
      kind: "HTML_BODY",
      bucket: BUCKETS.bodies,
      objectKey: `html/${message.id}.html`,
      state: "STAGED",
    },
  });
  await prisma.$transaction(async (transaction) => {
    await transaction.message.update({ where: { id: message.id }, data: { status: "READY", readyAt: new Date() } });
    await transaction.mailboxItem.create({ data: { messageId: message.id, accountId: account.id, folder: "INBOX" } });
  });
  await prisma.session.create({
    data: {
      tokenHash: crypto.randomBytes(32).toString("hex"),
      accessKeyFingerprint: "a".repeat(64),
      deviceLabel: "Chrome on macOS",
      expiresAt: new Date(Date.now() + 86_400_000),
    },
  });
  return {
    domainId: domain.id,
    domainName,
    connectionId,
    accountId: account.id,
    messageId: message.id,
    credentialVaultItemId,
    webhookSecretVaultItemId,
  };
}

/** A second database on the same server, migrated fresh: where a restore drill lands. */
export async function freshDatabase(name: string) {
  const admin = new URL(process.env.MIGRATION_DATABASE_URL!);
  const client = new pg.Client({ connectionString: admin.toString() });
  await client.connect();
  try {
    await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await client.query(`CREATE DATABASE ${name}`);
  } finally {
    await client.end();
  }
  const url = new URL(admin);
  url.pathname = `/${name}`;
  return url.toString();
}

export async function dropDatabase(name: string) {
  const client = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL! });
  await client.connect();
  try {
    await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  } finally {
    await client.end();
  }
}

export async function rows<T extends pg.QueryResultRow>(databaseUrl: string, sql: string, values: unknown[] = []) {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    return (await client.query<T>(sql, values)).rows;
  } finally {
    await client.end();
  }
}
