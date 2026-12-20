// init's answers: the app's address, how providers reach the install, and
// ClamAV, from flags or INIT_* settings; and the compose.yaml it writes for
// an install without a checkout. The whole command runs in a temp folder.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  DEFAULT_IMAGE,
  imageCompose,
  InitError,
  planInit,
  readCommandLine,
  type InitTools,
} from "../../scripts/init";
import { parseEnvFile } from "../../scripts/lib/env-file";
import { APP_VERSION } from "../../src/platform/config/version";

let counter = 0;
const tools: InitTools = {
  random: (bytes) => Buffer.alloc(bytes, ++counter),
  uuid: () => "00000000-0000-4000-8000-000000000001",
  vapidKeys: () => ({ publicKey: "public-key", privateKey: "private-key" }),
};
const TOKEN = "eyJhIjoiZXhhbXBsZSIsInQiOiJ0dW5uZWwtaWQifQ==";
const example = () => parseEnvFile(readFileSync(resolve(".env.example"), "utf8"));

describe("init answers", () => {
  it("a Cloudflare Tunnel: webhook address, the tunnel profile, one trusted proxy, the token kept apart", () => {
    const plan = planInit(
      example(),
      {
        appUrl: "https://mail.example.com/",
        publicAddress: "tunnel",
        webhookUrl: "https://hooks.example.com",
        tunnelToken: ` ${TOKEN}\n`,
        clamav: true,
      },
      {},
      tools,
    );
    expect(plan.settings.get("APP_URL")).toBe("https://mail.example.com");
    expect(plan.settings.get("WEBHOOK_BASE_URL")).toBe("https://hooks.example.com");
    expect(plan.settings.get("COMPOSE_PROFILES")).toBe("clamav,tunnel");
    expect(plan.settings.get("TRUSTED_PROXIES")).toBe("1");
    expect(plan.settings.get("CLAMAV_HOST")).toBe("127.0.0.1");
    expect(plan.settings.get("CLOUDFLARED_TOKEN_FILE")).toBeUndefined();
    expect(plan.tunnelToken).toBe(TOKEN);
    expect([...plan.settings.values()].join("\n")).not.toContain(TOKEN);
    expect(plan.settings.get("VAPID_SUBJECT")).toBe("https://mail.example.com");
  });

  it("own proxy, then SES only: the webhook address goes, and the tunnel with it", () => {
    const first = planInit(example(), { publicAddress: "proxy", webhookUrl: "https://hooks.example.com" }, {}, tools);
    expect(first.settings.has("COMPOSE_PROFILES")).toBe(false);
    const values = new Map([...example(), ...first.settings, ["COMPOSE_PROFILES", "clamav,tunnel"]]);
    const second = planInit(values, { publicAddress: "none", clamav: false }, {}, tools);
    expect(second.settings.get("WEBHOOK_BASE_URL")).toBe("");
    expect(second.settings.get("COMPOSE_PROFILES")).toBe("");
    expect(new Map([...values, ...second.settings]).get("CLAMAV_HOST")).toBe("");
    // Nothing secret was made again.
    expect(second.settings.has("ACCESS_KEY")).toBe(false);
  });

  it("refuses a webhook address providers can't use, in plain words", () => {
    const refuse = (webhookUrl: string) =>
      expect(() =>
        planInit(example(), { appUrl: "https://mail.example.com", publicAddress: "proxy", webhookUrl }, {}, tools),
      ).toThrow(InitError);
    refuse("http://hooks.example.com");
    refuse("https://mail.example.com");
    refuse("https://hooks.example.com/webhooks");
    expect(() => planInit(example(), { publicAddress: "proxy" }, {}, tools)).toThrow(/Give the webhook address/);
    expect(() => planInit(example(), { appUrl: "mail.example.com" }, {}, tools)).toThrow(/full address/);
    expect(() =>
      planInit(example(), { publicAddress: "tunnel", webhookUrl: "https://hooks.example.com", tunnelToken: "short" }, {}, tools),
    ).toThrow(/tunnel token/);
  });

  it("never changes a secret unless --replace names one it may", () => {
    const first = new Map([...example(), ...planInit(example(), {}, {}, tools).settings]);
    expect(planInit(first, {}, {}, tools).settings.size).toBe(0);
    const replaced = planInit(first, {}, { replace: ["ACCESS_KEY"] }, tools);
    expect([...replaced.settings.keys()]).toEqual(["ACCESS_KEY"]);
    expect(replaced.settings.get("ACCESS_KEY")).not.toBe(first.get("ACCESS_KEY"));
    for (const name of ["POSTGRES_PASSWORD", "VAULT_MASTER_KEY", "INSTALL_ID"]) {
      expect(() => planInit(first, {}, { replace: [name] }, tools)).toThrow(InitError);
    }
    expect(() => planInit(first, {}, { replace: ["VAULT_MASTER_KEY"] }, tools)).toThrow(/vault:key/);
  });

  it("takes ports on the first run only", () => {
    const plan = planInit(example(), { ports: { BATMAIL_WEB_PORT: "58172", BATMAIL_DB_PORT: "58173" } }, {}, tools);
    expect(plan.settings.get("APP_URL")).toBe("http://localhost:58172");
    expect(new URL(plan.settings.get("DATABASE_URL")!).port).toBe("58173");
    const values = new Map([...example(), ...plan.settings]);
    expect(() => planInit(values, { ports: { BATMAIL_DB_PORT: "5432" } }, {}, tools)).toThrow(/by hand/);
    expect(() => planInit(example(), { ports: { BATMAIL_WEB_PORT: "http" } }, {}, tools)).toThrow(/port number/);
  });

  it("puts the app's logins on the owner's own Postgres when MIGRATION_DATABASE_URL is set first", () => {
    const values = new Map([...example(), ["MIGRATION_DATABASE_URL", "postgresql://owner:pw@db.example.net:6543/mail?sslmode=require"]]);
    const plan = planInit(values, {}, {}, tools);
    const web = new URL(plan.settings.get("DATABASE_URL")!);
    expect(`${web.username}@${web.host}${web.pathname}${web.search}`).toBe("batmail_web@db.example.net:6543/mail?sslmode=require");
    expect(new URL(plan.settings.get("WORKER_DATABASE_URL")!).host).toBe("db.example.net:6543");
    expect(plan.settings.has("MIGRATION_DATABASE_URL")).toBe(false);
  });

  it("pins an image install to an exact release", () => {
    const plan = planInit(example(), { version: "1.4.2" }, { imageInstall: true }, tools);
    expect(plan.settings.get("BATMAIL_IMAGE")).toBe(DEFAULT_IMAGE);
    expect(plan.settings.get("BATMAIL_VERSION")).toBe("1.4.2");
  });

  it("pins a checkout to its own release, leaving the image to compose.yaml", () => {
    const plan = planInit(example(), {}, {}, tools);
    expect(plan.settings.get("BATMAIL_VERSION")).toBe(APP_VERSION);
    expect(plan.settings.has("BATMAIL_IMAGE")).toBe(false);
    // A release already chosen is kept; --release changes it.
    const pinned = new Map([...example(), ["BATMAIL_VERSION", "1.4.2"]]);
    expect(planInit(pinned, {}, {}, tools).settings.has("BATMAIL_VERSION")).toBe(false);
    expect(planInit(pinned, { version: "1.5.0" }, {}, tools).settings.get("BATMAIL_VERSION")).toBe("1.5.0");
  });

  it("reads flags and INIT_* settings, refusing anything unknown", () => {
    const line = readCommandLine(
      ["--yes", "--public-address", "proxy", "--webhook-url", "https://hooks.example.com", "--no-clamav", "--web-port", "58172"],
      { INIT_APP_URL: "https://mail.example.com", INIT_CLAMAV: "on" },
    );
    expect(line).toMatchObject({
      yes: true,
      answers: {
        appUrl: "https://mail.example.com",
        publicAddress: "proxy",
        webhookUrl: "https://hooks.example.com",
        clamav: false,
        ports: { BATMAIL_WEB_PORT: "58172" },
      },
    });
    expect(() => readCommandLine(["--public-address", "carrier-pigeon"])).toThrow(InitError);
    expect(() => readCommandLine(["--what"])).toThrow(/Unknown option/);
    expect(() => readCommandLine(["--env-file", "a", "--install-dir", "b"])).toThrow(/not both/);
    expect(() => readCommandLine(["--app-url"])).toThrow(/needs a value/);
  });
});

describe("compose.yaml for an install without a checkout", () => {
  const compose = imageCompose(readFileSync(resolve("compose.yaml"), "utf8"));

  it("runs the published image at the pinned release and builds nothing", () => {
    expect(compose).toContain("image: ${BATMAIL_IMAGE:-ghcr.io/ba-tools/batmail}:${BATMAIL_VERSION:?");
    expect(compose).not.toMatch(/\n\s+build:/);
    expect(compose).not.toContain("batmail-app:local");
    expect(compose).not.toContain("npm run init");
    expect(compose).not.toContain("compose.build.yaml");
    // The rest is the checkout's own file.
    expect(compose.slice(compose.indexOf("\nservices:"))).toEqual(
      readFileSync(resolve("compose.yaml"), "utf8")
        .slice(readFileSync(resolve("compose.yaml"), "utf8").indexOf("\nservices:"))
        .replace("# init writes .env (run it with npm run init, or see the README); migrate", "# init wrote .env; migrate")
        .replaceAll(":?run npm run init}", ":?run init first}"),
    );
  });
});

describe("the init command", { timeout: 120_000 }, () => {
  const folder = mkdtempSync(join(tmpdir(), "batmail-init-"));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  const run = (args: string[], environment: Record<string, string> = {}) =>
    execFileSync(process.execPath, ["--import", "tsx", resolve("scripts/init.ts"), ...args], {
      env: { ...process.env, ...environment },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });

  it("sets up an empty folder without a question, and prints the key once", () => {
    const output = run(
      ["--install-dir", folder, "--public-address", "tunnel", "--webhook-url", "https://hooks.example.com", "--clamav"],
      { INIT_APP_URL: "https://mail.example.com", INIT_TUNNEL_TOKEN: TOKEN },
    );
    const env = parseEnvFile(readFileSync(join(folder, ".env"), "utf8"));
    expect(output).toContain(`  ${env.get("ACCESS_KEY")}\n`);
    expect(output).not.toContain(TOKEN);
    expect(output).not.toContain(env.get("VAULT_MASTER_KEY")!);
    for (const file of [".env", ".cloudflared-token"]) expect(statSync(join(folder, file)).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(folder, ".cloudflared-token"), "utf8")).toBe(`${TOKEN}\n`);
    expect(statSync(join(folder, "backups")).isDirectory()).toBe(true);
    for (const file of ["compose.yaml", "docker/postgres/init-logins.sh", "docker/clamav/run.sh"]) {
      expect(existsSync(join(folder, file)), file).toBe(true);
    }

    // Again: nothing changes, and the key is not shown.
    const again = run(["--install-dir", folder]);
    expect(again).toContain("settings_written=none");
    expect(again).not.toContain(env.get("ACCESS_KEY")!);

    // Another token is refused unless asked for.
    expect(() =>
      run(["--install-dir", folder, "--public-address", "tunnel", "--tunnel-token", `${TOKEN}AAAA`]),
    ).toThrow(/replace-tunnel-token/);
    expect(readFileSync(join(folder, ".cloudflared-token"), "utf8")).toBe(`${TOKEN}\n`);
  });

  it("keeps a compose.yaml the owner changed", () => {
    writeFileSync(join(folder, "compose.yaml"), "# mine\n");
    run(["--install-dir", folder]);
    expect(readFileSync(join(folder, "compose.yaml"), "utf8")).toBe("# mine\n");
  });
});
