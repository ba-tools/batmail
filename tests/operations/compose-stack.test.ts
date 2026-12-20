import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { fillSettings, type InitTools } from "../../scripts/init";
import { parseEnvFile, UnsupportedSettingSyntaxError, writeEnvFile } from "../../scripts/lib/env-file";

const root = process.cwd();
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

let counter = 0;
const tools: InitTools = {
  random: (bytes) => Buffer.alloc(bytes, ++counter),
  uuid: () => "00000000-0000-4000-8000-000000000001",
  vapidKeys: () => ({ publicKey: "public-key", privateKey: "private-key" }),
};

describe("init", () => {
  it("fills every empty secret in .env.example, consistently", () => {
    const values = parseEnvFile(read(".env.example"));
    const filled = fillSettings(values, tools);

    for (const name of [
      "APP_URL",
      "ACCESS_KEY",
      "INSTALL_ID",
      "VAULT_MASTER_KEY",
      "BACKUP_ENCRYPTION_KEY",
      "POSTGRES_PASSWORD",
      "BATMAIL_WEB_DB_PASSWORD",
      "BATMAIL_WORKER_DB_PASSWORD",
      "DATABASE_URL",
      "WORKER_DATABASE_URL",
      "MIGRATION_DATABASE_URL",
      "S3_ENDPOINT",
      "S3_ACCESS_KEY_ID",
      "S3_SECRET_ACCESS_KEY",
      "VAPID_PUBLIC_KEY",
      "VAPID_PRIVATE_KEY",
    ]) {
      expect(filled.get(name), name).toBeTruthy();
    }
    expect(filled.get("ACCESS_KEY")!.length).toBeGreaterThanOrEqual(24);
    expect(filled.get("VAULT_MASTER_KEY")).toMatch(/^1:[A-Za-z0-9+/]{43}=$/);
    expect(filled.get("APP_URL")).toBe(`http://localhost:${values.get("BATMAIL_WEB_PORT")}`);

    const web = new URL(filled.get("DATABASE_URL")!);
    expect(web.username).toBe("batmail_web");
    expect(decodeURIComponent(web.password)).toBe(filled.get("BATMAIL_WEB_DB_PASSWORD"));
    expect(web.host).toBe(`127.0.0.1:${values.get("BATMAIL_DB_PORT")}`);
    expect(web.pathname).toBe("/batmail");
    expect(new URL(filled.get("WORKER_DATABASE_URL")!).username).toBe("batmail_worker");
    expect(new URL(filled.get("MIGRATION_DATABASE_URL")!).username).toBe("postgres");
    expect(filled.get("S3_ENDPOINT")).toBe(`http://127.0.0.1:${values.get("BATMAIL_S3_PORT")}`);
    // http APP_URL: the push subject is left for the owner.
    expect(filled.has("VAPID_SUBJECT")).toBe(false);
  });

  it("never changes a value that is already set", () => {
    const values = new Map([
      ["POSTGRES_PASSWORD", "kept-password"],
      ["ACCESS_KEY", "kept-access-key-of-enough-length"],
      ["DATABASE_URL", "postgresql://batmail_web:x@db.example.com:5432/batmail"],
      ["BATMAIL_DB_PORT", "58122"],
      ["APP_URL", "https://mail.example.com"],
    ]);
    const filled = fillSettings(values, tools);
    expect(filled.has("POSTGRES_PASSWORD")).toBe(false);
    expect(filled.has("ACCESS_KEY")).toBe(false);
    expect(filled.has("DATABASE_URL")).toBe(false);
    expect(filled.has("APP_URL")).toBe(false);
    const migration = new URL(filled.get("MIGRATION_DATABASE_URL")!);
    expect(migration.password).toBe("kept-password");
    expect(migration.port).toBe("58122");
    expect(filled.get("VAPID_SUBJECT")).toBe("https://mail.example.com");
    expect(fillSettings(new Map([...values, ...filled]), tools).size).toBe(0);
  });

  it("writes settings in place and appends new ones", () => {
    const output = writeEnvFile(
      "# comment\nPOSTGRES_PASSWORD=\nOTHER=1\n",
      new Map([
        ["POSTGRES_PASSWORD", "p"],
        ["ACCESS_KEY", "s"],
      ]),
    );
    expect(output).toBe("# comment\nPOSTGRES_PASSWORD=p\nOTHER=1\nACCESS_KEY=s\n");
  });

  it("reads values as Compose and Node both do", () => {
    const values = parseEnvFile(
      [
        "POSTGRES_PASSWORD=kept-password # set by hand",
        'BATMAIL_WEB_DB_PASSWORD="p#ss word"',
        "BATMAIL_WORKER_DB_PASSWORD='w#rk$er'",
        "EMPTY= # nothing yet",
      ].join("\n"),
    );
    expect(values.get("POSTGRES_PASSWORD")).toBe("kept-password");
    expect(values.get("BATMAIL_WEB_DB_PASSWORD")).toBe("p#ss word");
    expect(values.get("BATMAIL_WORKER_DB_PASSWORD")).toBe("w#rk$er");
    expect(values.get("EMPTY")).toBe("");

    const filled = fillSettings(values, tools);
    const password = (name: string) => decodeURIComponent(new URL(filled.get(name)!).password);
    expect(password("MIGRATION_DATABASE_URL")).toBe("kept-password");
    expect(password("DATABASE_URL")).toBe("p#ss word");
    expect(password("WORKER_DATABASE_URL")).toBe("w#rk$er");
  });

  it("refuses a line the two readers would read differently, without echoing it", () => {
    for (const line of [
      "POSTGRES_PASSWORD=ab#cd",
      "POSTGRES_PASSWORD=ab$cd",
      'POSTGRES_PASSWORD="ab$cd"',
      'POSTGRES_PASSWORD="ab\\ncd"',
      'POSTGRES_PASSWORD="abcd',
      'POSTGRES_PASSWORD="ab" cd',
      "POSTGRES_PASSWORD=ab'cd",
    ]) {
      let error: unknown;
      try {
        parseEnvFile(line);
      } catch (caught) {
        error = caught;
      }
      expect(error, line).toBeInstanceOf(UnsupportedSettingSyntaxError);
      expect(String(error)).toContain("POSTGRES_PASSWORD");
      expect(String(error)).not.toContain("cd");
    }
  });
});

describe("Compose project", () => {
  const compose = read("compose.yaml");
  const section = (from: string, to: string) =>
    compose.slice(compose.indexOf(`\n  ${from}:`), compose.indexOf(`\n  ${to}:`));

  it("binds every published port to this machine only", () => {
    const published = [...compose.matchAll(/^\s+ports:\n((?:\s+- .+\n)+)/gm)].flatMap((block) =>
      [...block[1].matchAll(/^\s+- (\S+):\d+$/gm)].map((match) => match[1]),
    );
    expect(published).toHaveLength(3);
    // Only the app's own port may be opened to other machines, on request.
    const open = published.filter((binding) => !binding.startsWith("127.0.0.1:"));
    expect(open).toEqual(["${BATMAIL_WEB_BIND:-127.0.0.1}:${BATMAIL_WEB_PORT:-3000}"]);
    expect(published).toContain("127.0.0.1:${BATMAIL_DB_PORT:-5432}");
    expect(published).toContain("127.0.0.1:${BATMAIL_S3_PORT:-8333}");
  });

  it("runs the published app image at the release .env pins, and builds only with the override", () => {
    expect(compose).toContain(
      "  image: ${BATMAIL_IMAGE:-ghcr.io/ba-tools/batmail}:${BATMAIL_VERSION:?set BATMAIL_VERSION in .env to the release to run}\n",
    );
    expect(compose).not.toMatch(/\n\s+build:/);
    const override = readFileSync(resolve("compose.build.yaml"), "utf8");
    expect(override).toMatch(/\n  migrate:\n    <<: \*local\n    build: \.\n/);
    for (const service of ["web", "worker"]) expect(override).toContain(`\n  ${service}:\n    <<: *local\n`);
  });

  it("pins every image and holds no secret", () => {
    const images = [...compose.matchAll(/^\s+image: (\S+)$/gm)].map((match) => match[1]);
    expect(images.length).toBeGreaterThanOrEqual(5);
    for (const image of images) expect(image).toMatch(/:[\w.-]+$/);
    for (const image of images) expect(image).not.toMatch(/:(latest|stable)$/);
    expect(compose).not.toMatch(/(PASSWORD|SECRET|KEY)[A-Z_]*: (?!\$\{)[^\s]+/);
  });

  it("starts web and worker only after migrations succeeded", () => {
    expect(section("migrate", "web")).toMatch(/postgres:\n        condition: service_healthy/);
    for (const service of [section("web", "worker"), section("worker", "cloudflared")]) {
      expect(service).toMatch(/migrate:\n        condition: service_completed_successfully/);
      expect(service).toMatch(/restart: unless-stopped|\*restart/);
    }
  });

  it("keeps the scanner and the tunnel optional", () => {
    expect(section("clamav", "migrate")).toContain("profiles: [clamav]");
    expect(compose.slice(compose.indexOf("\n  cloudflared:"))).toContain("profiles: [tunnel]");
    expect(section("worker", "cloudflared")).toMatch(/clamav:\n        condition: service_started\n        required: false/);
  });

  it("gives migrate and the worker the backups folder, and the web app only its name", () => {
    expect(compose).toContain("- ${BATMAIL_BACKUP_DIR:-./backups}:/backups");
    expect(section("migrate", "web")).toContain("<<: [*app, *backups]");
    expect(section("worker", "cloudflared")).toContain("<<: [*restart, *app, *backups]");
    expect(section("web", "worker")).toContain("BACKUP_DIR: /backups");
    expect(section("web", "worker")).not.toContain("*backups");
  });

  it("documents every setting Compose reads in .env.example", () => {
    const documented = parseEnvFile(read(".env.example"));
    const used = new Set([...compose.matchAll(/\$\{([A-Z0-9_]+)/g)].map((match) => match[1]));
    for (const name of used) expect(documented.has(name), name).toBe(true);
  });
});
