import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

// The real public/sw.js, run in a sandbox with fake browser parts: what it
// keeps in Cache Storage, what it never touches, and what a push notice does.

const source = readFileSync(resolve("public/sw.js"), "utf8");
const ORIGIN = "https://mail.example.com";

type Listener = (event: Record<string, unknown>) => void;

class FakeCache {
  entries = new Map<string, Response>();
  async put(request: Request | string, response: Response) {
    this.entries.set(new URL(typeof request === "string" ? request : request.url, ORIGIN).href, response);
  }
  async addAll(requests: Array<Request | string>) {
    for (const request of requests) {
      const response = await sandboxFetch(request);
      await this.put(request, response);
    }
  }
  async match(request: Request | string) {
    return this.entries.get(new URL(typeof request === "string" ? request : request.url, ORIGIN).href);
  }
}

const fetched: Array<{ url: string; credentials: string | undefined }> = [];
const network = { online: true };
const offlineHtml =
  '<html><script src="/_next/static/chunks/app.js"></script><link href="/_next/static/css/app.css"></html>';
async function sandboxFetch(input: Request | string, init?: RequestInit) {
  const url = new URL(typeof input === "string" ? input : input.url, ORIGIN);
  if (!network.online) throw new TypeError("Failed to fetch");
  fetched.push({ url: url.pathname, credentials: init?.credentials ?? (typeof input === "string" ? undefined : input.credentials) });
  if (url.pathname === "/offline") return new Response(offlineHtml, { status: 200 });
  return new Response(`body of ${url.pathname}`, { status: 200 });
}

function loadWorker(scriptUrl = `${ORIGIN}/sw.js?v=build-1`) {
  const listeners = new Map<string, Listener>();
  const stores = new Map<string, FakeCache>();
  const caches = {
    open: async (name: string) => {
      if (!stores.has(name)) stores.set(name, new FakeCache());
      return stores.get(name)!;
    },
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
    match: async (request: Request | string) => {
      for (const store of stores.values()) {
        const found = await store.match(request);
        if (found) return found;
      }
      return undefined;
    },
  };
  const shown: Array<{ title: string; options: Record<string, unknown> }> = [];
  const badges: Array<number | "cleared"> = [];
  const windows: Array<Record<string, unknown>> = [];
  const opened: string[] = [];
  const self = {
    location: new URL(scriptUrl),
    addEventListener: (type: string, listener: Listener) => listeners.set(type, listener),
    registration: {
      showNotification: async (title: string, options: Record<string, unknown>) => void shown.push({ title, options }),
    },
    navigator: {
      setAppBadge: async (count: number) => void badges.push(count),
      clearAppBadge: async () => void badges.push("cleared"),
    },
    clients: {
      claim: async () => undefined,
      matchAll: async () => windows,
      openWindow: async (url: string) => void opened.push(url),
    },
    skipWaiting: vi.fn(async () => undefined),
  };
  // A browser resolves a relative request against the worker's origin.
  class SandboxRequest extends Request {
    constructor(input: string | Request, init?: RequestInit) {
      super(typeof input === "string" ? new URL(input, ORIGIN) : input, init);
    }
  }
  vm.runInNewContext(source, { self, caches, fetch: sandboxFetch, URL, Request: SandboxRequest, Response, Promise, Set, Error });

  async function dispatch(type: string, event: Record<string, unknown>) {
    const pending: Array<Promise<unknown>> = [];
    let responded: Promise<Response> | null = null;
    listeners.get(type)!({
      ...event,
      waitUntil: (promise: Promise<unknown>) => pending.push(promise),
      respondWith: (promise: Promise<Response>) => {
        responded = promise;
      },
    });
    await Promise.all(pending);
    return { responded: responded as Promise<Response> | null };
  }

  async function cachedUrls() {
    const urls: string[] = [];
    for (const [name, store] of stores) urls.push(...[...store.entries.keys()].map((url) => `${name} ${new URL(url).pathname}`));
    return urls.sort();
  }

  return { dispatch, stores, cachedUrls, shown, badges, windows, opened, self };
}

function get(path: string, mode: RequestMode = "cors") {
  return { request: { url: `${ORIGIN}${path}`, method: "GET", mode } };
}

describe("the service worker's cache", () => {
  it("installs the signed-out offline screen and its static files, fetched without credentials, under this build's name", async () => {
    fetched.length = 0;
    const worker = loadWorker();
    await worker.dispatch("install", {});
    expect(await worker.cachedUrls()).toEqual(
      [
        "/_next/static/chunks/app.js",
        "/_next/static/css/app.css",
        "/apple-touch-icon.png",
        "/icon-192.png",
        "/icon-512.png",
        "/icon-maskable-192.png",
        "/icon-maskable-512.png",
        "/manifest.webmanifest",
        "/offline",
      ].map((path) => `batmail-static-build-1 ${path}`),
    );
    expect(fetched.every((request) => request.credentials === "omit")).toBe(true);
  });

  it("never answers or keeps an API call, the live-updates stream or a signed-in page", async () => {
    const worker = loadWorker();
    await worker.dispatch("install", {});
    const before = await worker.cachedUrls();
    for (const path of ["/api/events", "/api/emails", "/api/mailbox/summary", "/api/devices", "/api/session"]) {
      const { responded } = await worker.dispatch("fetch", get(path));
      expect(responded, path).toBeNull();
    }
    // A non-GET is never touched either.
    expect((await worker.dispatch("fetch", { request: { url: `${ORIGIN}/api/drafts`, method: "POST", mode: "cors" } })).responded).toBeNull();
    // Pages always come from the network; nothing is kept.
    for (const path of ["/", "/admin/settings", "/?message=m1&messageAccountId=a1"]) {
      const { responded } = await worker.dispatch("fetch", get(path, "navigate"));
      expect(await (await responded!).text()).toBe(`body of ${new URL(path, ORIGIN).pathname}`);
    }
    // Another origin's request is left alone.
    expect((await worker.dispatch("fetch", { request: { url: "https://cdn.example.net/x.js", method: "GET", mode: "cors" } })).responded).toBeNull();
    // A new build file is cached; that's the only addition.
    const { responded } = await worker.dispatch("fetch", get("/_next/static/chunks/next.js"));
    await responded;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await worker.cachedUrls()).toEqual([...before, "batmail-static-build-1 /_next/static/chunks/next.js"].sort());
    expect((await worker.cachedUrls()).some((entry) => entry.includes("/api/"))).toBe(false);
  });

  it("sends a page that can't load offline to the kept offline screen", async () => {
    const worker = loadWorker();
    await worker.dispatch("install", {});
    network.online = false;
    try {
      const away = await (await worker.dispatch("fetch", get("/?folder=INBOX", "navigate"))).responded!;
      expect([away.status, away.headers.get("location")]).toEqual([302, `${ORIGIN}/offline?next=%2F%3Ffolder%3DINBOX`]);
      const offline = await (await worker.dispatch("fetch", get("/offline?next=%2F", "navigate"))).responded!;
      expect(await offline.text()).toBe(offlineHtml);
    } finally {
      network.online = true;
    }
  });

  it("deletes the caches of older builds when it takes over", async () => {
    const worker = loadWorker(`${ORIGIN}/sw.js?v=build-2`);
    await worker.dispatch("install", {});
    const old = new FakeCache();
    worker.stores.set("batmail-static-build-1", old);
    worker.stores.set("someone-elses-cache", new FakeCache());
    await worker.dispatch("activate", {});
    expect([...worker.stores.keys()].sort()).toEqual(["batmail-static-build-2", "someone-elses-cache"]);
  });

  it("keeps a version name safe to use as a cache name", async () => {
    const worker = loadWorker(`${ORIGIN}/sw.js?v=${encodeURIComponent("../../evil name")}`);
    await worker.dispatch("install", {});
    expect([...worker.stores.keys()]).toEqual(["batmail-static-....evilname"]);
    expect([...worker.stores.keys()][0]).toMatch(/^batmail-static-[A-Za-z0-9._-]+$/);
  });
});

describe("push notices", () => {
  const push = (payload: unknown) => ({ data: { json: () => payload } });

  it("shows one notice per address, sets the badge, and never links outside the app", async () => {
    const worker = loadWorker();
    await worker.dispatch(
      "push",
      push({ title: "Ada: Notes", body: "hello@example.com", tag: "batmail-a1", url: "/?message=m1&messageAccountId=a1", unread: 2 }),
    );
    await worker.dispatch("push", push({ title: "Grace: Hi", body: "hello@example.com", tag: "batmail-a1", url: "//evil.example/x", unread: 0 }));
    await worker.dispatch("push", push({ title: "Eve", url: "https://evil.example/" }));
    await worker.dispatch("push", push({ title: "Mallory", url: "/\\evil.example" }));
    expect(worker.shown.map(({ title, options }) => [title, options.tag, (options.data as { url: string }).url])).toEqual([
      ["Ada: Notes", "batmail-a1", "/?message=m1&messageAccountId=a1"],
      ["Grace: Hi", "batmail-a1", "/"],
      ["Eve", "batmail-new-mail", "/"],
      ["Mallory", "batmail-new-mail", "/"],
    ]);
    expect(worker.badges).toEqual([2, "cleared"]);
  });

  it("shows nothing for a payload that isn't a notice", async () => {
    const worker = loadWorker();
    await worker.dispatch("push", push({ nothing: true }));
    await worker.dispatch("push", { data: { json: () => JSON.parse("not json") } });
    expect(worker.shown).toEqual([]);
  });

  it("a tap opens the message in the window already open, or a new one", async () => {
    const worker = loadWorker();
    const focus = vi.fn(async () => undefined);
    const postMessage = vi.fn();
    worker.windows.push(
      { url: "https://other.example/", focused: true, focus: vi.fn(), postMessage: vi.fn() },
      { url: `${ORIGIN}/admin/settings`, focused: false, visibilityState: "visible", focus, postMessage },
    );
    const close = vi.fn();
    await worker.dispatch("notificationclick", { notification: { close, data: { url: "/?message=m1&messageAccountId=a1" } } });
    expect(close).toHaveBeenCalledOnce();
    expect(focus).toHaveBeenCalledOnce();
    expect(postMessage).toHaveBeenCalledWith({ type: "batmail:open", url: "/?message=m1&messageAccountId=a1" });
    expect(worker.opened).toEqual([]);

    worker.windows.length = 0;
    await worker.dispatch("notificationclick", { notification: { close, data: { url: "//evil.example/" } } });
    expect(worker.opened).toEqual([`${ORIGIN}/`]);
  });
});
