// The e2e app's settings: a throwaway database and a fixed test access key.
export const E2E_ACCESS_KEY = "e2e-access-key-0123456789-abcdefghij";
export const E2E_INSTALL_ID = "0b6f8a0e-2c55-4a77-9a39-7f0a4a3c1e01";

/**
 * E2E_DATABASE_URL points at a loopback Postgres whose `postgres` login may
 * create databases; the setup makes `batmail_e2e` there.
 */
export function e2eAdminUrl() {
  const raw = process.env.E2E_DATABASE_URL ?? "postgresql://postgres:postgres@127.0.0.1:5432/postgres";
  const url = new URL(raw);
  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname)) {
    throw new Error("E2E_DATABASE_URL must point at a loopback Postgres");
  }
  return url;
}

export function e2eDatabaseUrl() {
  const url = e2eAdminUrl();
  url.pathname = "/batmail_e2e";
  return url.toString();
}

/** The e2e app's port (E2E_PORT, default 3196) and address. */
export const E2E_PORT = Number(process.env.E2E_PORT ?? 3196);
export const E2E_BASE_URL = `http://127.0.0.1:${E2E_PORT}`;
