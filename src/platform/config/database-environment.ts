import { parseDatabaseEnvironment } from "@/platform/config/environment";

let cached: ReturnType<typeof parseDatabaseEnvironment> | undefined;

export function getDatabaseEnvironment() {
  cached ??= parseDatabaseEnvironment(process.env);
  return cached;
}

/**
 * Makes this process connect with another login than DATABASE_URL's: the
 * worker uses its own (WORKER_DATABASE_URL), whose grants are narrower than
 * the web login's. Call it before the first query.
 */
export function connectWithLogin(databaseUrl: string) {
  if (cached && cached.databaseUrl !== databaseUrl) {
    throw new Error("The database login was already chosen");
  }
  cached = { databaseUrl };
}
