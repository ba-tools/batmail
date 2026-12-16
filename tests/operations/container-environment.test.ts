import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { containerEnvironment } from "../../docker/app/container-environment.mjs";

describe("container endpoints", () => {
  it("points loopback endpoints from .env at the Compose services, keeping credentials", () => {
    const { environment, rewritten } = containerEnvironment({
      DATABASE_URL: "postgresql://batmail_web:p%23ss@127.0.0.1:57422/postgres",
      WORKER_DATABASE_URL: "postgresql://batmail_worker:w@localhost:57422/postgres",
      MIGRATION_DATABASE_URL: "postgresql://postgres:m@127.0.0.1:57422/postgres",
      BACKUP_DATABASE_URL: "postgresql://backup:b@127.0.0.1:57422/postgres",
      S3_ENDPOINT: "http://127.0.0.1:57490",
      CLAMAV_HOST: "127.0.0.1",
      CLAMAV_PORT: "57410",
    });
    expect(environment.DATABASE_URL).toBe("postgresql://batmail_web:p%23ss@postgres:5432/postgres");
    expect(environment.WORKER_DATABASE_URL).toBe("postgresql://batmail_worker:w@postgres:5432/postgres");
    expect(environment.MIGRATION_DATABASE_URL).toBe("postgresql://postgres:m@postgres:5432/postgres");
    expect(environment.BACKUP_DATABASE_URL).toBe("postgresql://backup:b@postgres:5432/postgres");
    expect(environment.S3_ENDPOINT).toBe("http://s3:8333");
    expect(environment.CLAMAV_HOST).toBe("clamav");
    expect(environment.CLAMAV_PORT).toBe("3310");
    expect(rewritten).toHaveLength(6);
  });

  it("uses any other endpoint as written", () => {
    const source = {
      DATABASE_URL: "postgresql://app:x@db.example.net:5432/postgres",
      S3_ENDPOINT: "https://account.r2.cloudflarestorage.com",
      CLAMAV_HOST: "",
    };
    const { environment, rewritten } = containerEnvironment(source);
    expect(environment).toEqual(source);
    expect(rewritten).toEqual([]);
  });
});

describe("the image's entrypoint", () => {
  it("ends with -- so Node never reads a command's --env-file as its own", () => {
    expect(readFileSync("Dockerfile", "utf8")).toContain('ENTRYPOINT ["node", "docker/app/entrypoint.mjs", "--"]');
    expect(readFileSync("docker/app/entrypoint.mjs", "utf8")).toContain('[...args, "--", ...extra]');
  });
});
