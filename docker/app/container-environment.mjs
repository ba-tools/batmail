// Points loopback endpoints from .env at the Compose services (see entrypoint).
// Pure: takes an environment, returns a new one and the names it changed.

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

const DATABASE_URLS = ["DATABASE_URL", "WORKER_DATABASE_URL", "MIGRATION_DATABASE_URL", "BACKUP_DATABASE_URL"];
const SERVICE_URLS = {
  S3_ENDPOINT: "s3:8333",
};

function isLoopback(hostname) {
  return LOOPBACK.has(hostname);
}

export function containerEnvironment(source) {
  const environment = { ...source };
  const rewritten = [];

  for (const name of DATABASE_URLS) {
    const value = environment[name];
    if (!value) continue;
    const url = new URL(value);
    if (!isLoopback(url.hostname)) continue;
    url.host = "postgres:5432";
    environment[name] = url.toString();
    rewritten.push(name);
  }

  for (const [name, host] of Object.entries(SERVICE_URLS)) {
    const value = environment[name];
    if (!value) continue;
    const url = new URL(value);
    if (!isLoopback(url.hostname)) continue;
    url.host = host;
    environment[name] = url.toString().replace(/\/$/, "");
    rewritten.push(name);
  }

  if (environment.CLAMAV_HOST && isLoopback(environment.CLAMAV_HOST)) {
    environment.CLAMAV_HOST = "clamav";
    environment.CLAMAV_PORT = "3310";
    rewritten.push("CLAMAV_HOST");
  }

  return { environment, rewritten };
}
