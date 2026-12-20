#!/usr/bin/env node
// Prepares an install: asks three questions, writes .env with every secret
// generated, then prints the address and the access key, once.
//
//   npm run init                         in a checkout: writes ./.env
//   docker run --rm -it -v "$PWD:/install" <image> init
//                                        in an empty folder: writes compose.yaml,
//                                        .env and what they need
//
// The questions: the app's address; how mail providers reach the install
// (a Cloudflare Tunnel, your own reverse proxy, or not at all for Amazon SES
// only); and whether to scan attachments with ClamAV. Without a terminal, or
// with --yes, nothing is asked: flags (or INIT_* settings) answer, and the
// rest keeps its default. `init --help` lists them.
//
// Only empty secrets are filled. A secret already set is never changed unless
// --replace names it: the database keeps the passwords it first started with,
// and the vault key opens the secrets already stored. Nothing secret is
// printed except the access key, and only when this run made it.
//
// To add a generated setting, add an entry to SETTINGS.
import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { webpush } from "../src/platform/push/web-push";
import { APP_VERSION } from "../src/platform/config/version";
import { webhookAddressProblem } from "../src/modules/operations/domain/webhook-address";
import { parseEnvFile, writeEnvFile } from "./lib/env-file";
import { scriptArguments } from "./lib/arguments";

export type Random = (bytes: number) => Buffer;

export type InitTools = {
  random: Random;
  uuid: () => string;
  vapidKeys: () => { publicKey: string; privateKey: string };
};

const defaultTools: InitTools = {
  random: randomBytes,
  uuid: randomUUID,
  vapidKeys: () => webpush.generateVAPIDKeys(),
};

/** What the port settings default to when .env leaves them empty. */
export const DEFAULT_PORTS = { BATMAIL_WEB_PORT: "3000", BATMAIL_DB_PORT: "5432", BATMAIL_S3_PORT: "8333" };

/** Where published images come from; BATMAIL_IMAGE overrides it. */
export const DEFAULT_IMAGE = "ghcr.io/ba-tools/batmail";

export const DEFAULT_TOKEN_FILE = "./.cloudflared-token";

type Read = (name: string) => string;
type Setting = { name: string; make: (current: Read, tools: InitTools) => string | null };

const hex = (bytes: number) => (_: Read, tools: InitTools) => tools.random(bytes).toString("hex");
/**
 * A runtime login's address: on the server and database MIGRATION_DATABASE_URL
 * names when the owner set it first (an install without Docker, on a
 * Postgres of their own), else on the Compose project's database.
 */
const databaseUrl = (user: string, password: string) => (current: Read) => {
  const url = new URL(
    `postgresql://127.0.0.1:${current("BATMAIL_DB_PORT") || DEFAULT_PORTS.BATMAIL_DB_PORT}/batmail`,
  );
  const owner = current("MIGRATION_DATABASE_URL");
  if (owner && user !== "postgres") {
    const parsed = new URL(owner);
    url.host = parsed.host;
    url.pathname = parsed.pathname;
    url.search = parsed.search;
  }
  url.username = user;
  url.password = encodeURIComponent(current(password));
  return url.toString();
};

/** Every setting init may fill, in order: later ones may read earlier ones. */
export const SETTINGS: Setting[] = [
  {
    name: "APP_URL",
    make: (current) => `http://localhost:${current("BATMAIL_WEB_PORT") || DEFAULT_PORTS.BATMAIL_WEB_PORT}`,
  },
  // The one sign-in secret. 43 characters; the app refuses fewer than 24.
  { name: "ACCESS_KEY", make: (_, tools) => tools.random(32).toString("base64url") },
  { name: "INSTALL_ID", make: (_, tools) => tools.uuid() },
  // The envelope vault's keyring: version 1, a 32-byte key.
  { name: "VAULT_MASTER_KEY", make: (_, tools) => `1:${tools.random(32).toString("base64")}` },
  { name: "BACKUP_ENCRYPTION_KEY", make: (_, tools) => tools.random(32).toString("base64") },
  { name: "POSTGRES_PASSWORD", make: hex(24) },
  { name: "BATMAIL_WEB_DB_PASSWORD", make: hex(24) },
  { name: "BATMAIL_WORKER_DB_PASSWORD", make: hex(24) },
  { name: "DATABASE_URL", make: databaseUrl("batmail_web", "BATMAIL_WEB_DB_PASSWORD") },
  { name: "WORKER_DATABASE_URL", make: databaseUrl("batmail_worker", "BATMAIL_WORKER_DB_PASSWORD") },
  { name: "MIGRATION_DATABASE_URL", make: databaseUrl("postgres", "POSTGRES_PASSWORD") },
  {
    name: "S3_ENDPOINT",
    make: (current) => `http://127.0.0.1:${current("BATMAIL_S3_PORT") || DEFAULT_PORTS.BATMAIL_S3_PORT}`,
  },
  { name: "S3_ACCESS_KEY_ID", make: () => "batmail" },
  { name: "S3_SECRET_ACCESS_KEY", make: hex(20) },
  // The push subject is the app's address when it is https; otherwise the
  // owner sets it (https://… or mailto:…), and push stays off until then.
  { name: "VAPID_SUBJECT", make: (current) => (current("APP_URL").startsWith("https://") ? current("APP_URL") : null) },
];

/**
 * Secrets --replace may make again, and what that does. The others can't be
 * replaced here: the database keeps its first passwords, VAULT_MASTER_KEY is
 * rotated with `npm run vault:key`, and INSTALL_ID marks forwarded mail.
 */
export const REPLACEABLE: Record<string, string> = {
  ACCESS_KEY: "every browser is signed out; sign in with the new key",
  BACKUP_ENCRYPTION_KEY: "backups made before need the old key: keep it with them",
  VAPID_KEYS: "every device must turn notifications on again",
};

/** Returns only the settings that were empty and are now filled. */
export function fillSettings(values: Map<string, string>, tools: InitTools = defaultTools) {
  const filled = new Map<string, string>();
  const current: Read = (name) => filled.get(name) ?? values.get(name) ?? "";
  for (const setting of SETTINGS) {
    if (current(setting.name)) continue;
    const value = setting.make(current, tools);
    if (value) filled.set(setting.name, value);
  }
  // Web Push keys: a pair, made together.
  if (!current("VAPID_PUBLIC_KEY") && !current("VAPID_PRIVATE_KEY")) {
    const keys = tools.vapidKeys();
    filled.set("VAPID_PUBLIC_KEY", keys.publicKey);
    filled.set("VAPID_PRIVATE_KEY", keys.privateKey);
  }
  return filled;
}

// --- Answers --------------------------------------------------------------------

export type PublicAddress = "tunnel" | "proxy" | "none";

export type InitAnswers = {
  appUrl?: string;
  publicAddress?: PublicAddress;
  webhookUrl?: string;
  tunnelToken?: string;
  clamav?: boolean;
  ports?: Partial<Record<keyof typeof DEFAULT_PORTS, string>>;
  /** Image installs: which image and version compose.yaml runs. */
  image?: string;
  version?: string;
};

export class InitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InitError";
  }
}

export function normalizeAppUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new InitError(`The app's address must be a full address, such as https://mail.example.com (got "${value}").`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new InitError("The app's address must start with http:// or https://.");
  }
  if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    throw new InitError("The app's address is a hostname alone, with no path: https://mail.example.com.");
  }
  return url.origin;
}

const WEBHOOK_PROBLEMS: Record<string, string> = {
  MISSING: "Give the webhook address, such as https://hooks.example.com.",
  INVALID: "The webhook address must be a full address, such as https://hooks.example.com.",
  NOT_HTTPS: "The webhook address must use https://: providers only call https addresses.",
  HAS_PATH: "The webhook address is a hostname alone, with no path: https://hooks.example.com.",
  SAME_AS_APP:
    "The webhook address needs its own hostname, not the app's: it serves only the webhook paths, so the app can stay private.",
};

export function normalizeWebhookUrl(value: string | undefined, appUrl: string) {
  const problem = webhookAddressProblem(value?.trim(), appUrl);
  if (problem) throw new InitError(WEBHOOK_PROBLEMS[problem] ?? WEBHOOK_PROBLEMS.INVALID!);
  return new URL(value!.trim()).origin;
}

export function checkTunnelToken(value: string) {
  const token = value.trim();
  if (!/^[A-Za-z0-9+/=_-]{20,4096}$/.test(token)) {
    throw new InitError(
      "That doesn't look like a tunnel token. Copy it from the tunnel's install command in Cloudflare (the long value after --token).",
    );
  }
  return token;
}

function checkPort(name: string, value: string) {
  const port = Number(value);
  if (!/^\d+$/.test(value) || port < 1 || port > 65535) throw new InitError(`${name} must be a port number (got "${value}").`);
  return String(port);
}

function profilesWith(current: string, wanted: Record<string, boolean | undefined>) {
  const profiles = new Set(
    current
      .split(",")
      .map((profile) => profile.trim())
      .filter(Boolean),
  );
  for (const [profile, on] of Object.entries(wanted)) {
    if (on === true) profiles.add(profile);
    if (on === false) profiles.delete(profile);
  }
  return [...profiles].sort().join(",");
}

export type InitPlan = {
  /** Settings to write: the secrets filled, then the answers. */
  settings: Map<string, string>;
  /** The tunnel token to write to its file, when one was given. */
  tunnelToken: string | null;
  /** What --replace changed, with what it means. */
  replaced: string[];
};

/**
 * What one run writes, from the current settings and the answers. Pure: the
 * caller reads and writes the files.
 */
export function planInit(
  values: Map<string, string>,
  answers: InitAnswers,
  options: { replace?: string[]; imageInstall?: boolean } = {},
  tools: InitTools = defaultTools,
): InitPlan {
  const settings = new Map<string, string>();
  const current = (name: string) => settings.get(name) ?? values.get(name) ?? "";
  const set = (name: string, value: string) => {
    if ((values.get(name) ?? "") !== value) settings.set(name, value);
  };

  // Ports first: the database and storage addresses are made from them. Once
  // the addresses exist, a port is changed by hand in .env.
  for (const [name, value] of Object.entries(answers.ports ?? {})) {
    if (value === undefined) continue;
    const port = checkPort(name, value);
    if (values.get("DATABASE_URL") && (values.get(name) || DEFAULT_PORTS[name as keyof typeof DEFAULT_PORTS]) !== port) {
      throw new InitError(
        `${name} is already in use by the addresses in .env. Change it there by hand, with the addresses that use it.`,
      );
    }
    set(name, port);
  }

  if (answers.appUrl !== undefined) set("APP_URL", normalizeAppUrl(answers.appUrl));

  // Secrets: only empty ones, unless --replace names one.
  const replaced: string[] = [];
  const cleared = new Map(values);
  for (const name of options.replace ?? []) {
    if (!(name in REPLACEABLE)) {
      throw new InitError(
        `init can't replace ${name}. ${
          name === "VAULT_MASTER_KEY"
            ? "Rotate it with npm run vault:key."
            : "It is set once; changing it would break the install."
        } It can replace: ${Object.keys(REPLACEABLE).join(", ")}.`,
      );
    }
    if (name === "VAPID_KEYS") {
      cleared.delete("VAPID_PUBLIC_KEY");
      cleared.delete("VAPID_PRIVATE_KEY");
    } else {
      cleared.delete(name);
    }
    replaced.push(name);
  }
  const withAnswers = new Map([...cleared, ...settings]);
  for (const [name, value] of fillSettings(withAnswers, tools)) settings.set(name, value);

  // How providers reach the install.
  let tunnelToken: string | null = null;
  const appUrl = current("APP_URL");
  if (answers.publicAddress === "none") {
    set("WEBHOOK_BASE_URL", "");
    set("COMPOSE_PROFILES", profilesWith(current("COMPOSE_PROFILES"), { tunnel: false }));
  } else if (answers.publicAddress === "proxy" || answers.publicAddress === "tunnel") {
    set("WEBHOOK_BASE_URL", normalizeWebhookUrl(answers.webhookUrl ?? current("WEBHOOK_BASE_URL"), appUrl));
    // One proxy in front of the app: the tunnel connector, or yours.
    if (!current("TRUSTED_PROXIES")) set("TRUSTED_PROXIES", "1");
    const tunnel = answers.publicAddress === "tunnel";
    set("COMPOSE_PROFILES", profilesWith(current("COMPOSE_PROFILES"), { tunnel }));
    if (tunnel) {
      if (!current("CLOUDFLARED_TOKEN_FILE")) set("CLOUDFLARED_TOKEN_FILE", DEFAULT_TOKEN_FILE);
      if (answers.tunnelToken !== undefined) tunnelToken = checkTunnelToken(answers.tunnelToken);
    }
  } else if (answers.webhookUrl !== undefined) {
    set("WEBHOOK_BASE_URL", normalizeWebhookUrl(answers.webhookUrl, appUrl));
  }

  if (answers.clamav !== undefined) {
    set("COMPOSE_PROFILES", profilesWith(current("COMPOSE_PROFILES"), { clamav: answers.clamav }));
    // Inside Compose a loopback address means the clamav service; without
    // Docker, your own clamd on this machine.
    set("CLAMAV_HOST", answers.clamav ? current("CLAMAV_HOST") || "127.0.0.1" : "");
  }

  // The image and release compose.yaml runs. A checkout leaves the image to
  // compose.yaml's default unless --image names one.
  if (answers.image !== undefined) set("BATMAIL_IMAGE", answers.image);
  else if (options.imageInstall && !current("BATMAIL_IMAGE")) set("BATMAIL_IMAGE", DEFAULT_IMAGE);
  if (answers.version !== undefined || !current("BATMAIL_VERSION")) set("BATMAIL_VERSION", answers.version ?? APP_VERSION);

  return { settings, tunnelToken, replaced };
}

// --- Compose file for an install without a checkout -------------------------------

/**
 * The checkout's compose.yaml, for an install without the checkout: its own
 * header, and no mention of npm. The files it mounts are copied beside it
 * (SUPPORT_FILES).
 */
export function imageCompose(source: string) {
  const header = [
    "# Batmail: one Docker Compose project for the whole install, written by init.",
    "#",
    "#   docker compose up -d --wait",
    "#",
    "# To update, set BATMAIL_VERSION in .env to the new release, then",
    "#   docker compose pull && docker compose up -d --wait",
    "#",
    "# Optional services are turned on by COMPOSE_PROFILES in .env:",
    "#   clamav    attachment scanning",
    "#   tunnel    a Cloudflare tunnel (token in CLOUDFLARED_TOKEN_FILE)",
    "#",
    "# Settings come only from .env. Every published port is bound to",
    "# 127.0.0.1. Only the app's own port may be opened to other machines with",
    "# BATMAIL_WEB_BIND=0.0.0.0.",
  ].join("\n");
  const body = source.slice(source.indexOf("\nname: "));
  const result = `${header}\n${body}`
    .replace("# init writes .env (run it with npm run init, or see the README); migrate", "# init wrote .env; migrate")
    .replaceAll(":?run npm run init}", ":?run init first}");
  const image = "image: ${BATMAIL_IMAGE:-" + DEFAULT_IMAGE + "}:${BATMAIL_VERSION:?";
  if (!result.includes(image) || result.includes("batmail-app:local") || /\n\s+build:/.test(result)) {
    throw new InitError("compose.yaml in this image is not one init can adapt.");
  }
  return result;
}

/** Files the Compose project mounts from beside compose.yaml. */
export const SUPPORT_FILES = ["docker/postgres/init-logins.sh", "docker/clamav/run.sh"];

// --- Command line -------------------------------------------------------------------

const USAGE = `Usage: init [options]

Where:
  --env-file <path>          the settings file (default ./.env)
  --install-dir <dir>        an install without a checkout: writes compose.yaml,
                             .env and the files they need into <dir>

Answers (asked when run in a terminal, unless --yes):
  --app-url <url>            the app's address (default http://localhost:<web port>)
  --public-address <how>     how mail providers reach this install:
                               tunnel  a Cloudflare Tunnel (with --tunnel-token or
                                       --tunnel-token-file, and --webhook-url)
                               proxy   your own reverse proxy (with --webhook-url)
                               none    not needed: nothing received through Cloudflare
  --webhook-url <url>        the public https hostname for provider webhooks
  --tunnel-token <token>     the tunnel's token (or INIT_TUNNEL_TOKEN)
  --tunnel-token-file <path> read the token from a file
  --clamav | --no-clamav     scan attachments with ClamAV (needs about 3 GB of memory)
  --web-port, --db-port, --s3-port <port>
                             published ports (first run only)
  --image <name>, --release <version>
                             the image and release compose.yaml runs (default
                             ghcr.io/ba-tools/batmail at this version)
  --yes                      ask nothing; what isn't given keeps its default

Changing a secret (never done otherwise):
  --replace <name>           make a new ${Object.keys(REPLACEABLE).join(", ")}
  --replace-tunnel-token     write a new tunnel token over the old one
  --replace-compose          with --install-dir: rewrite compose.yaml

The same answers can come from INIT_APP_URL, INIT_PUBLIC_ADDRESS,
INIT_WEBHOOK_URL, INIT_TUNNEL_TOKEN and INIT_CLAMAV (on or off).`;

export type CommandLine = {
  envFile: string;
  installDir: string | null;
  answers: InitAnswers;
  tunnelTokenFile: string | null;
  yes: boolean;
  replace: string[];
  replaceTunnelToken: boolean;
  replaceCompose: boolean;
  help: boolean;
};

function onOff(name: string, value: string) {
  const normalized = value.trim().toLowerCase();
  if (["on", "yes", "true", "1"].includes(normalized)) return true;
  if (["off", "no", "false", "0"].includes(normalized)) return false;
  throw new InitError(`${name} is on or off (got "${value}").`);
}

function publicAddress(value: string): PublicAddress {
  const normalized = value.trim().toLowerCase();
  if (normalized === "tunnel" || normalized === "proxy" || normalized === "none") return normalized;
  throw new InitError(`--public-address is tunnel, proxy or none (got "${value}").`);
}

export function readCommandLine(args: string[], environment: Readonly<Record<string, string | undefined>> = {}) {
  const line: CommandLine = {
    envFile: "",
    installDir: null,
    answers: {},
    tunnelTokenFile: null,
    yes: false,
    replace: [],
    replaceTunnelToken: false,
    replaceCompose: false,
    help: false,
  };
  const fromEnvironment = (name: string) => {
    const value = environment[name];
    return value === undefined || value === "" ? undefined : value;
  };
  if (fromEnvironment("INIT_APP_URL")) line.answers.appUrl = fromEnvironment("INIT_APP_URL");
  if (fromEnvironment("INIT_PUBLIC_ADDRESS")) line.answers.publicAddress = publicAddress(fromEnvironment("INIT_PUBLIC_ADDRESS")!);
  if (fromEnvironment("INIT_WEBHOOK_URL")) line.answers.webhookUrl = fromEnvironment("INIT_WEBHOOK_URL");
  if (fromEnvironment("INIT_TUNNEL_TOKEN")) line.answers.tunnelToken = fromEnvironment("INIT_TUNNEL_TOKEN");
  if (fromEnvironment("INIT_CLAMAV")) line.answers.clamav = onOff("INIT_CLAMAV", fromEnvironment("INIT_CLAMAV")!);

  const ports: NonNullable<InitAnswers["ports"]> = {};
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]!;
    const value = () => {
      const next = args[index + 1];
      if (next === undefined || next.startsWith("--")) throw new InitError(`${flag} needs a value.\n\n${USAGE}`);
      index += 1;
      return next;
    };
    switch (flag) {
      case "--env-file":
        line.envFile = value();
        break;
      case "--install-dir":
        line.installDir = value();
        break;
      case "--app-url":
        line.answers.appUrl = value();
        break;
      case "--public-address":
        line.answers.publicAddress = publicAddress(value());
        break;
      case "--webhook-url":
        line.answers.webhookUrl = value();
        break;
      case "--tunnel-token":
        line.answers.tunnelToken = value();
        break;
      case "--tunnel-token-file":
        line.tunnelTokenFile = value();
        break;
      case "--clamav":
        line.answers.clamav = true;
        break;
      case "--no-clamav":
        line.answers.clamav = false;
        break;
      case "--web-port":
        ports.BATMAIL_WEB_PORT = value();
        break;
      case "--db-port":
        ports.BATMAIL_DB_PORT = value();
        break;
      case "--s3-port":
        ports.BATMAIL_S3_PORT = value();
        break;
      case "--image":
        line.answers.image = value();
        break;
      case "--release":
        line.answers.version = value();
        break;
      case "--yes":
      case "--non-interactive":
        line.yes = true;
        break;
      case "--replace":
        line.replace.push(value().toUpperCase());
        break;
      case "--replace-tunnel-token":
        line.replaceTunnelToken = true;
        break;
      case "--replace-compose":
        line.replaceCompose = true;
        break;
      case "--help":
      case "-h":
        line.help = true;
        break;
      default:
        throw new InitError(`Unknown option ${flag}.\n\n${USAGE}`);
    }
  }
  if (Object.keys(ports).length > 0) line.answers.ports = ports;
  if (line.installDir && line.envFile) throw new InitError("Give --env-file or --install-dir, not both.");
  if (line.answers.tunnelToken !== undefined && line.tunnelTokenFile) {
    throw new InitError("Give --tunnel-token or --tunnel-token-file, not both.");
  }
  return line;
}

// --- Questions ----------------------------------------------------------------------

/** Output that can be silenced while a secret is typed. */
class Terminal extends Writable {
  muted = false;
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void) {
    if (!this.muted) process.stdout.write(chunk);
    done();
  }
}

async function askQuestions(answers: InitAnswers, values: Map<string, string>) {
  const terminal = new Terminal();
  const prompt = createInterface({ input: process.stdin, output: terminal, terminal: true });
  const ask = async (question: string, fallback = "") => {
    const answer = (await prompt.question(fallback ? `${question} [${fallback}]: ` : `${question}: `)).trim();
    return answer || fallback;
  };
  const askSecret = async (question: string) => {
    process.stdout.write(`${question}: `);
    terminal.muted = true;
    try {
      return (await prompt.question("")).trim();
    } finally {
      terminal.muted = false;
      process.stdout.write("\n");
    }
  };
  // A wrong answer is asked again, with what was wrong.
  const until = async <T>(read: () => Promise<T>): Promise<T> => {
    for (;;) {
      try {
        return await read();
      } catch (error) {
        if (!(error instanceof InitError)) throw error;
        console.log(`  ${error.message}`);
      }
    }
  };
  try {
    console.log("Batmail setup. Press Enter to keep the value in brackets.\n");
    const webPort = answers.ports?.BATMAIL_WEB_PORT ?? values.get("BATMAIL_WEB_PORT") ?? DEFAULT_PORTS.BATMAIL_WEB_PORT;
    if (answers.appUrl === undefined) {
      console.log("Where will you open Batmail? A private address works (on your network or a tailnet);");
      console.log("installing it as an app on a phone needs https.");
      answers.appUrl = await until(async () =>
        normalizeAppUrl(await ask("App address", values.get("APP_URL") || `http://localhost:${webPort}`)),
      );
      console.log("");
    }
    if (answers.publicAddress === undefined) {
      console.log("How do mail providers reach this install? The Cloudflare relay calls a public https");
      console.log("address for incoming mail; Resend and Amazon SES need none.");
      console.log("  1  a Cloudflare Tunnel (no open ports; you paste the tunnel's token)");
      console.log("  2  your own reverse proxy (you give the webhook hostname)");
      console.log("  3  not needed: no domain receives through Cloudflare");
      const fallback = values.get("COMPOSE_PROFILES")?.includes("tunnel")
        ? "1"
        : values.get("WEBHOOK_BASE_URL")
          ? "2"
          : "3";
      answers.publicAddress = await until(async () => {
        const choice = await ask("Choose 1, 2 or 3", fallback);
        const chosen = ({ "1": "tunnel", "2": "proxy", "3": "none" } as const)[choice];
        if (!chosen) throw new InitError("Type 1, 2 or 3.");
        return chosen;
      });
      console.log("");
    }
    if (answers.publicAddress !== "none" && answers.webhookUrl === undefined) {
      const appUrl = answers.appUrl ?? values.get("APP_URL") ?? "";
      answers.webhookUrl = await until(async () =>
        normalizeWebhookUrl(await ask("Webhook hostname (https://hooks.example.com)", values.get("WEBHOOK_BASE_URL") ?? ""), appUrl),
      );
      console.log("");
    }
    if (answers.publicAddress === "tunnel" && answers.tunnelToken === undefined) {
      answers.tunnelToken = await until(async () => {
        const token = await askSecret("Paste the tunnel token (not shown; Enter keeps the one saved)");
        return token ? checkTunnelToken(token) : undefined;
      });
      console.log("");
    }
    if (answers.clamav === undefined) {
      const on = (values.get("COMPOSE_PROFILES") ?? "").includes("clamav");
      answers.clamav = await until(async () =>
        onOff("The answer", await ask("Scan attachments with ClamAV? It needs about 3 GB of memory (yes/no)", on ? "yes" : "no")),
      );
      console.log("");
    }
  } finally {
    prompt.close();
  }
}

// --- Files --------------------------------------------------------------------------

function writePrivate(path: string, content: string) {
  const next = `${path}.init-next`;
  writeFileSync(next, content, { mode: 0o600 });
  chmodSync(next, 0o600);
  renameSync(next, path);
}

function sourceFile(path: string) {
  return fileURLToPath(new URL(`../${path}`, import.meta.url));
}

async function main() {
  const line = readCommandLine(scriptArguments(), process.env);
  if (line.help) {
    console.log(USAGE);
    return;
  }
  const installDir = line.installDir ? resolve(line.installDir) : null;
  const envFile = installDir ? join(installDir, ".env") : resolve(line.envFile || ".env");
  const folder = dirname(envFile);
  if (installDir) mkdirSync(installDir, { recursive: true });

  // The template beside the env file, else the one this checkout or image has.
  const beside = resolve(folder, ".env.example");
  const example = existsSync(beside) && !installDir ? beside : sourceFile(".env.example");
  const original = existsSync(envFile)
    ? readFileSync(envFile, "utf8")
    : existsSync(example)
      ? readFileSync(example, "utf8")
      : "";
  // Everything is read, and refused if unsupported, before anything is written.
  const values = parseEnvFile(original);

  if (line.tunnelTokenFile) line.answers.tunnelToken = readFileSync(resolve(line.tunnelTokenFile), "utf8");
  if (!line.yes && process.stdin.isTTY && process.stdout.isTTY) await askQuestions(line.answers, values);

  const plan = planInit(values, line.answers, { replace: line.replace, imageInstall: Boolean(installDir) });
  const settings = new Map([...values, ...plan.settings]);

  // The tunnel token: its own 0600 file, mounted as a Compose secret.
  let tokenFile: string | null = null;
  if (plan.tunnelToken) {
    const configured = settings.get("CLOUDFLARED_TOKEN_FILE") || DEFAULT_TOKEN_FILE;
    tokenFile = isAbsolute(configured) ? configured : resolve(folder, configured);
    const existing = existsSync(tokenFile) ? readFileSync(tokenFile, "utf8").trim() : "";
    if (existing && existing !== plan.tunnelToken && !line.replaceTunnelToken) {
      throw new InitError(
        `${tokenFile} already holds a different tunnel token. To use the new one, run init again with --replace-tunnel-token.`,
      );
    }
  } else if (settings.get("COMPOSE_PROFILES")?.split(",").includes("tunnel")) {
    const configured = settings.get("CLOUDFLARED_TOKEN_FILE") || DEFAULT_TOKEN_FILE;
    const path = isAbsolute(configured) ? configured : resolve(folder, configured);
    if (!existsSync(path)) {
      throw new InitError("The tunnel needs its token: give --tunnel-token or --tunnel-token-file.");
    }
  }

  // Everything checked: now write.
  if (installDir) {
    const compose = join(installDir, "compose.yaml");
    if (!existsSync(compose) || line.replaceCompose) {
      writeFileSync(compose, imageCompose(readFileSync(sourceFile("compose.yaml"), "utf8")));
      for (const support of SUPPORT_FILES) {
        mkdirSync(dirname(join(installDir, support)), { recursive: true });
        copyFileSync(sourceFile(support), join(installDir, support));
        chmodSync(join(installDir, support), 0o755);
      }
      console.log(`compose_file=${compose}`);
    }
  }
  if (plan.settings.size > 0 || !existsSync(envFile)) writePrivate(envFile, writeEnvFile(original, plan.settings));
  chmodSync(envFile, 0o600);
  if (tokenFile && plan.tunnelToken) writePrivate(tokenFile, `${plan.tunnelToken}\n`);
  // Where backups are written: beside .env unless BACKUP_DIR says otherwise.
  const backups = settings.get("BACKUP_DIR") ? resolve(folder, settings.get("BACKUP_DIR")!) : join(folder, "backups");
  if (!existsSync(backups)) mkdirSync(backups, { recursive: true, mode: 0o700 });

  console.log(`env_file=${envFile}`);
  console.log(`settings_written=${[...plan.settings.keys()].join(",") || "none"}`);
  if (tokenFile && plan.tunnelToken) console.log(`tunnel_token_file=${tokenFile}`);
  for (const name of plan.replaced) console.log(`replaced=${name}: ${REPLACEABLE[name]}`);
  console.log("");
  console.log(`Batmail will be at ${settings.get("APP_URL")}`);
  if (plan.settings.has("ACCESS_KEY")) {
    console.log("Sign in with this access key. It is shown once; it stays in the env file as ACCESS_KEY.");
    console.log("");
    console.log(`  ${plan.settings.get("ACCESS_KEY")}`);
    console.log("");
  } else {
    console.log("The access key was already set; it is in the env file as ACCESS_KEY.");
  }
  if (plan.settings.has("VAULT_MASTER_KEY") || plan.settings.has("BACKUP_ENCRYPTION_KEY")) {
    console.log("Keep a copy of VAULT_MASTER_KEY and BACKUP_ENCRYPTION_KEY somewhere safe, off this machine.");
  }
  const webhook = settings.get("WEBHOOK_BASE_URL");
  const profiles = (settings.get("COMPOSE_PROFILES") ?? "").split(",");
  if (webhook && profiles.includes("tunnel")) {
    console.log(`In Cloudflare, give the tunnel two public hostnames, both to http://web:3000:`);
    console.log(`  ${new URL(settings.get("APP_URL")!).host} (or keep the app private)`);
    console.log(`  ${new URL(webhook).host}, path ^/api/webhooks/(resend|cloudflare)/ only`);
  } else if (webhook) {
    console.log(`Send ${webhook}/api/webhooks/resend/* and /api/webhooks/cloudflare/* to the app; refuse the rest.`);
  } else {
    console.log("No webhook address: Resend and Amazon SES work without one; receiving through Cloudflare needs one.");
  }
  if (installDir) {
    console.log("Next: docker compose up -d --wait");
  } else {
    console.log("Next: docker compose up -d --wait");
    console.log("  to build the image from this checkout instead, see docs/updates.md");
    console.log("  or, without Docker: npm run setup, npm run build, npm run migrate, then npm start and npm run worker");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Init failed");
    process.exitCode = 1;
  });
}
