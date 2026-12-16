import { describe, expect, it } from "vitest";
import {
  InvalidEnvironmentError,
  parseMigrationEnvironment,
  parsePublicEnvironment,
  parseWebEnvironment,
  parseWorkerEnvironment,
} from "@/platform/config/environment";
import { parseVaultEnvironment } from "@/platform/config/vault-environment";

const ACCESS_KEY = "an-example-access-key-of-enough-length";

const storageEnvironment = {
  S3_ENDPOINT: "http://minio.internal:9000",
  S3_ACCESS_KEY_ID: "batmail",
  S3_SECRET_ACCESS_KEY: "private-storage-key",
};

describe("typed runtime environments", () => {
  it("parses web configuration with explicit defaults", () => {
    const environment = parseWebEnvironment({
      NODE_ENV: "production",
      DATABASE_URL: "postgresql://batmail:private@database:5432/postgres",
      ACCESS_KEY,
      APP_URL: "https://inbox.example.com",
      WEBHOOK_BASE_URL: "https://hooks.example.com",
      ...storageEnvironment,
    });

    expect(environment.accessKey).toBe(ACCESS_KEY);
    expect(environment.storage).toMatchObject({
      bodiesBucket: "email-bodies",
      attachmentsBucket: "email-attachments",
      region: "us-east-1",
    });
    expect(environment.cloudflareDns).toBeNull();
    expect(environment.appUrl).toBe("https://inbox.example.com");
    expect(environment.webhookBaseUrl).toBe("https://hooks.example.com");
  });

  it("refuses an access key shorter than 24 characters, without printing it", () => {
    let error: unknown;
    try {
      parseWebEnvironment({
        DATABASE_URL: "postgresql://batmail:private@database:5432/postgres",
        ACCESS_KEY: "short-key-kept-private",
        ...storageEnvironment,
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(InvalidEnvironmentError);
    expect((error as InvalidEnvironmentError).variables).toEqual(["ACCESS_KEY"]);
    expect(String(error)).not.toContain("short-key-kept-private");
  });

  it("requires the Cloudflare DNS credential pair without exposing the token", () => {
    const base = {
      NODE_ENV: "production",
      DATABASE_URL: "postgresql://batmail:private@database:5432/postgres",
      ACCESS_KEY,
      ...storageEnvironment,
    } as const;
    const token = "cloudflare-token-that-must-remain-private";

    expect(
      parseWebEnvironment({
        ...base,
        CF_TOKEN: token,
        CF_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
      }).cloudflareDns,
    ).toEqual({
      token,
      accountId: "0123456789abcdef0123456789abcdef",
    });

    let error: unknown;
    try {
      parseWebEnvironment({ ...base, CF_TOKEN: token });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(InvalidEnvironmentError);
    expect(String(error)).toContain("CF_ACCOUNT_ID");
    expect(String(error)).not.toContain(token);
  });

  it("keeps browser configuration limited to public values", () => {
    const environment = parsePublicEnvironment({
      NODE_ENV: "development",
      ACCESS_KEY,
      DATABASE_URL: "postgresql://must:not@appear:5432/private",
    });

    expect(environment).toEqual({
      nodeEnv: "development",
      sentryDsn: undefined,
    });
    expect(environment).not.toHaveProperty("databaseUrl");
  });

  it("parses worker and migration configuration independently", () => {
    expect(
      parseWorkerEnvironment({
        NODE_ENV: "production",
        WORKER_DATABASE_URL:
          "postgresql://worker:private@database:5432/postgres",
        WORKER_PORT: "4010",
        ...storageEnvironment,
      }),
    ).toMatchObject({
      host: "127.0.0.1",
      port: 4010,
      databaseUrl: "postgresql://worker:private@database:5432/postgres",
    });

    expect(
      parseMigrationEnvironment({
        MIGRATION_DATABASE_URL:
          "postgresql://migrator:private@database:5432/postgres",
      }),
    ).toEqual({
      databaseUrl: "postgresql://migrator:private@database:5432/postgres",
    });
  });

  it("reports variable names without echoing secret values", () => {
    let error: unknown;
    try {
      parseWorkerEnvironment({
        WORKER_DATABASE_URL:
          "not-a-database-url-with-private-password",
        S3_ENDPOINT: "not-an-endpoint",
        S3_ACCESS_KEY_ID: "batmail",
        S3_SECRET_ACCESS_KEY: "do-not-print-this-secret",
      });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(InvalidEnvironmentError);
    expect(String(error)).toContain("WORKER_DATABASE_URL");
    expect(String(error)).toContain("S3_ENDPOINT");
    expect(String(error)).not.toContain("private-password");
    expect(String(error)).not.toContain("do-not-print-this-secret");
  });

  it("parses a versioned vault keyring whose highest version is current", () => {
    const firstKey = Buffer.alloc(32, 1).toString("base64");
    const secondKey = Buffer.alloc(32, 2).toString("base64");
    const environment = parseVaultEnvironment({
      VAULT_MASTER_KEY: `2:${secondKey},1:${firstKey}`,
    });

    expect(environment.currentKeyVersion).toBe(2);
    expect(environment.keys.get(1)).toHaveLength(32);
    expect(environment.keys.get(2)).toHaveLength(32);
  });

  it("reads the vault keyring from a Docker secret file", () => {
    const key = Buffer.alloc(32, 3).toString("base64");
    const environment = parseVaultEnvironment(
      { VAULT_MASTER_KEY_FILE: "/run/secrets/vault_master_key" },
      (path) => {
        expect(path).toBe("/run/secrets/vault_master_key");
        return `1:${key}\n`;
      },
    );

    expect(environment.currentKeyVersion).toBe(1);
  });

  it("refuses ambiguous, malformed, or missing vault keys without printing them", () => {
    const key = Buffer.alloc(32, 4).toString("base64");
    const attempts = [
      { VAULT_MASTER_KEY: `1:${key}`, VAULT_MASTER_KEY_FILE: "/run/secrets/a" },
      { VAULT_MASTER_KEY: `1:${key},1:${key}` },
      { VAULT_MASTER_KEY: key },
      {},
    ];
    for (const attempt of attempts) {
      let error: unknown;
      try {
        parseVaultEnvironment(attempt, () => "unused");
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(InvalidEnvironmentError);
      expect(String(error)).not.toContain(key);
    }
  });
});
