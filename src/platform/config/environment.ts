import { z } from "zod";

export type EnvironmentSource = Readonly<
  Record<string, string | undefined>
>;

export class InvalidEnvironmentError extends Error {
  readonly variables: string[];

  constructor(context: string, variables: string[]) {
    const uniqueVariables = [...new Set(variables)].sort();
    super(
      `Invalid ${context} environment: ${uniqueVariables.join(", ") || "unknown variable"}`,
    );
    this.name = "InvalidEnvironmentError";
    this.variables = uniqueVariables;
  }
}

const optionalValue = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === "" ? undefined : value), schema.optional());

const httpUrl = z
  .string()
  .url()
  .refine(
    (value) => value.startsWith("http://") || value.startsWith("https://"),
  );

const postgresUrl = z
  .string()
  .url()
  .refine(
    (value) =>
      value.startsWith("postgres://") || value.startsWith("postgresql://"),
  );

const nodeEnvironment = z
  .enum(["development", "test", "production"])
  .default("development");

// The browser DSN reaches the page at request time (see public-environment.ts),
// so one image serves any install.
const publicSchema = z.object({
  NODE_ENV: nodeEnvironment,
  SENTRY_DSN: optionalValue(httpUrl),
});

/** The shortest access key the app accepts. `npm run init` writes a longer one. */
export const MIN_ACCESS_KEY_LENGTH = 24;

const storageFields = {
  S3_ENDPOINT: httpUrl,
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
  S3_BUCKET_BODIES: z.string().min(1).default("email-bodies"),
  S3_BUCKET_ATTACHMENTS: z.string().min(1).default("email-attachments"),
  S3_REGION: z.string().min(1).default("us-east-1"),
};

const storageSchema = z.object(storageFields);

const webSchema = publicSchema
  .extend(storageFields)
  .extend({
    DATABASE_URL: postgresUrl,
    ACCESS_KEY: z.string().trim().min(MIN_ACCESS_KEY_LENGTH).max(512),
    APP_URL: optionalValue(httpUrl),
    WEBHOOK_BASE_URL: optionalValue(httpUrl),
    CF_TOKEN: optionalValue(z.string().min(20).max(256)),
    CF_ACCOUNT_ID: optionalValue(z.string().regex(/^[0-9a-f]{32}$/i)),
  })
  .superRefine((value, context) => {
    if (Boolean(value.CF_TOKEN) === Boolean(value.CF_ACCOUNT_ID)) return;
    context.addIssue({
      code: "custom",
      message: "Cloudflare token and account ID must be configured together",
      path: [value.CF_TOKEN ? "CF_ACCOUNT_ID" : "CF_TOKEN"],
    });
  });

const workerSchema = z.object(storageFields).extend({
  NODE_ENV: nodeEnvironment,
  WORKER_DATABASE_URL: postgresUrl,
  SENTRY_DSN: optionalValue(httpUrl),
  WORKER_HOST: z
    .enum(["127.0.0.1", "::1", "localhost"])
    .default("127.0.0.1"),
  WORKER_PORT: z.coerce.number().int().min(1).max(65_535).default(3098),
  WORKER_ID: optionalValue(z.string().min(1).max(96)),
  WORKER_POLL_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(100)
    .max(60_000)
    .default(1_000),
  WORKER_LEASE_MS: z.coerce
    .number()
    .int()
    .min(5_000)
    .max(30 * 60_000)
    .default(60_000),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
  WORKER_RECONCILIATION_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(60_000)
    .max(24 * 60 * 60_000)
    .default(15 * 60_000),
  // SES's notice queue holds new mail: read every minute by default.
  WORKER_NOTICE_QUEUE_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(15_000)
    .max(15 * 60_000)
    .default(60_000),
});

const scannerSchema = z
  .object({
    CLAMAV_HOST: optionalValue(z.string().min(1).max(255)),
    CLAMAV_PORT: optionalValue(z.coerce.number().int().min(1).max(65_535)),
  })
  .superRefine((value, context) => {
    if (value.CLAMAV_PORT && !value.CLAMAV_HOST) {
      context.addIssue({
        code: "custom",
        message: "CLAMAV_PORT needs CLAMAV_HOST",
        path: ["CLAMAV_HOST"],
      });
    }
  });

// Web Push. The key pair comes together; push is on once VAPID_SUBJECT is
// set too (`npm run init` leaves it empty unless APP_URL is https, for the
// owner to fill).
const pushSchema = z
  .object({
    VAPID_PUBLIC_KEY: optionalValue(z.string().regex(/^[A-Za-z0-9_-]{80,100}$/)),
    VAPID_PRIVATE_KEY: optionalValue(z.string().regex(/^[A-Za-z0-9_-]{40,50}$/)),
    VAPID_SUBJECT: optionalValue(z.string().regex(/^(mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/)),
  })
  .superRefine((value, context) => {
    if (Boolean(value.VAPID_PUBLIC_KEY) !== Boolean(value.VAPID_PRIVATE_KEY)) {
      context.addIssue({
        code: "custom",
        message: "VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY go together",
        path: [value.VAPID_PUBLIC_KEY ? "VAPID_PRIVATE_KEY" : "VAPID_PUBLIC_KEY"],
      });
    }
  });

const migrationSchema = z.object({
  MIGRATION_DATABASE_URL: postgresUrl,
});

const databaseSchema = z.object({
  DATABASE_URL: postgresUrl,
});

function parseEnvironment<T extends z.ZodType>(
  context: string,
  schema: T,
  environment: EnvironmentSource,
): z.output<T> {
  const result = schema.safeParse(environment);
  if (result.success) return result.data;

  throw new InvalidEnvironmentError(
    context,
    result.error.issues.map((issue) => String(issue.path[0] ?? "environment")),
  );
}

export type PublicEnvironment = ReturnType<typeof parsePublicEnvironment>;
export type WebEnvironment = ReturnType<typeof parseWebEnvironment>;
export type WorkerEnvironment = ReturnType<typeof parseWorkerEnvironment>;
export type MigrationEnvironment = ReturnType<typeof parseMigrationEnvironment>;
export type ScannerEnvironment = ReturnType<typeof parseScannerEnvironment>;
export type DatabaseEnvironment = ReturnType<typeof parseDatabaseEnvironment>;

export function parsePublicEnvironment(environment: EnvironmentSource) {
  const value = parseEnvironment("public", publicSchema, environment);
  return {
    nodeEnv: value.NODE_ENV,
    sentryDsn: value.SENTRY_DSN,
  };
}

export function parseWebEnvironment(environment: EnvironmentSource) {
  const value = parseEnvironment("web", webSchema, environment);
  return {
    nodeEnv: value.NODE_ENV,
    databaseUrl: value.DATABASE_URL,
    accessKey: value.ACCESS_KEY,
    appUrl: value.APP_URL,
    webhookBaseUrl: value.WEBHOOK_BASE_URL,
    sentryDsn: value.SENTRY_DSN,
    cloudflareDns:
      value.CF_TOKEN && value.CF_ACCOUNT_ID
        ? { token: value.CF_TOKEN, accountId: value.CF_ACCOUNT_ID }
        : null,
    storage: {
      endpoint: value.S3_ENDPOINT,
      accessKeyId: value.S3_ACCESS_KEY_ID,
      secretAccessKey: value.S3_SECRET_ACCESS_KEY,
      bodiesBucket: value.S3_BUCKET_BODIES,
      attachmentsBucket: value.S3_BUCKET_ATTACHMENTS,
      region: value.S3_REGION,
    },
  };
}

export function parseWorkerEnvironment(environment: EnvironmentSource) {
  const value = parseEnvironment("worker", workerSchema, environment);
  return {
    nodeEnv: value.NODE_ENV,
    databaseUrl: value.WORKER_DATABASE_URL,
    sentryDsn: value.SENTRY_DSN,
    host: value.WORKER_HOST,
    port: value.WORKER_PORT,
    workerId: value.WORKER_ID,
    pollIntervalMs: value.WORKER_POLL_INTERVAL_MS,
    leaseMs: value.WORKER_LEASE_MS,
    concurrency: value.WORKER_CONCURRENCY,
    reconciliationIntervalMs: value.WORKER_RECONCILIATION_INTERVAL_MS,
    noticeQueueIntervalMs: value.WORKER_NOTICE_QUEUE_INTERVAL_MS,
    storage: {
      endpoint: value.S3_ENDPOINT,
      accessKeyId: value.S3_ACCESS_KEY_ID,
      secretAccessKey: value.S3_SECRET_ACCESS_KEY,
      bodiesBucket: value.S3_BUCKET_BODIES,
      attachmentsBucket: value.S3_BUCKET_ATTACHMENTS,
      region: value.S3_REGION,
    },
  };
}

export function parseScannerEnvironment(environment: EnvironmentSource) {
  const value = parseEnvironment("scanner", scannerSchema, environment);
  return {
    clamav: value.CLAMAV_HOST
      ? { host: value.CLAMAV_HOST, port: value.CLAMAV_PORT ?? 3310 }
      : null,
  };
}

export function parsePushEnvironment(environment: EnvironmentSource) {
  const value = parseEnvironment("push", pushSchema, environment);
  return value.VAPID_PUBLIC_KEY && value.VAPID_PRIVATE_KEY && value.VAPID_SUBJECT
    ? {
        publicKey: value.VAPID_PUBLIC_KEY,
        privateKey: value.VAPID_PRIVATE_KEY,
        subject: value.VAPID_SUBJECT,
      }
    : null;
}

export function parseMigrationEnvironment(environment: EnvironmentSource) {
  const value = parseEnvironment("migration", migrationSchema, environment);
  return { databaseUrl: value.MIGRATION_DATABASE_URL };
}

export function parseDatabaseEnvironment(environment: EnvironmentSource) {
  const value = parseEnvironment("database", databaseSchema, environment);
  return { databaseUrl: value.DATABASE_URL };
}

export function parseStorageEnvironment(environment: EnvironmentSource) {
  const value = parseEnvironment("storage", storageSchema, environment);
  return {
    endpoint: value.S3_ENDPOINT,
    accessKeyId: value.S3_ACCESS_KEY_ID,
    secretAccessKey: value.S3_SECRET_ACCESS_KEY,
    bodiesBucket: value.S3_BUCKET_BODIES,
    attachmentsBucket: value.S3_BUCKET_ATTACHMENTS,
    region: value.S3_REGION,
  };
}
