// Which database login the code under test uses in the database suites.
//
// Every query the app's own code makes (anything under src/) goes through the
// login it uses on a real install: the worker's for everything the worker
// process calls (wrapped in db-worker-login.ts), the web app's for the rest.
// Setup and assertions written in the test files keep the owner login, so
// they can arrange and inspect anything. A permission the app lacks then fails
// the suite, the way it would fail a real install.
//
//   await asWeb(() => removeDomain(d));  the owner acting in the app meanwhile
//   await asWorker(() => run(job));      one more call as the worker
import { AsyncLocalStorage } from "node:async_hooks";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";

export type Login = "owner" | "web" | "worker";

const urls: Record<Login, () => string | undefined> = {
  owner: () => process.env.DATABASE_URL,
  web: () => process.env.WEB_LOGIN_DATABASE_URL,
  worker: () => process.env.WORKER_DATABASE_URL,
};

const clients = new Map<Login, PrismaClient>();
const chosen = new AsyncLocalStorage<Login>();
const used = new Set<Login>();

function clientFor(login: Login) {
  let client = clients.get(login);
  if (!client) {
    const url = urls[login]();
    if (!url) throw new Error(`No database address for the ${login} login`);
    client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    clients.set(login, client);
  }
  return client;
}

// Frames that only pass the call along: this file, the app's lazy client,
// Node and the libraries.
const passThrough = [/tests\/support\/db-logins\.ts/, /src\/platform\/db\/prisma\.ts/, /node_modules/, /node:/];

/** True when the code reaching for the database is the app's, not the test's. */
function calledFromApp() {
  const frames = (new Error().stack ?? "").split("\n").slice(1);
  for (const frame of frames) {
    if (!/\(?\/|file:\/\//.test(frame)) continue;
    if (passThrough.some((pattern) => pattern.test(frame))) continue;
    return /\/src\//.test(frame) && !/\/tests\//.test(frame);
  }
  return false;
}

function currentLogin(): Login {
  if (!calledFromApp()) return "owner";
  const login = chosen.getStore() ?? "web";
  used.add(login);
  return login;
}

/** One login's own client, to spy on what the app's code does through it. */
export function clientOf(login: Login) {
  return clientFor(login);
}

/** The client the app's code sees: it picks the login on every use. */
export const routedClient = new Proxy({} as PrismaClient, {
  get(_target, property) {
    const client = clientFor(currentLogin());
    const value = Reflect.get(client, property, client);
    return typeof value === "function" ? value.bind(client) : value;
  },
});

export function asWeb<T>(run: () => Promise<T> | T): Promise<T> {
  return Promise.resolve(chosen.run("web", run));
}

export function asWorker<T>(run: () => Promise<T> | T): Promise<T> {
  return Promise.resolve(chosen.run("worker", run));
}

/** Which logins the app's code actually used in this file (for the summary line). */
export function loginsUsed() {
  return [...used].sort();
}

export async function disconnectLogins() {
  await Promise.all([...clients.values()].map((client) => client.$disconnect()));
  clients.clear();
  used.clear();
}
