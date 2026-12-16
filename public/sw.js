/* global self, caches, fetch */

// Static-only service worker. Authenticated pages and API responses are
// deliberately absent from every cache path. It also shows new-mail
// notifications: the payload arrives encrypted for this device.
//
// The page registers it as /sw.js?v=<build>, so every new build installs a
// new worker that waits ("Update ready · Reload") with its own cache.
const VERSION =
  (new URL(self.location.href).searchParams.get("v") || "dev").replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64) || "dev";
const STATIC_CACHE = `batmail-static-${VERSION}`;
const ICONS = [
  "/icon-192.png",
  "/icon-512.png",
  "/icon-maskable-192.png",
  "/icon-maskable-512.png",
  "/apple-touch-icon.png",
];
const STATIC_SHELL = ["/manifest.webmanifest", ...ICONS];

self.addEventListener("install", (event) => {
  event.waitUntil(precacheOfflineShell());
});

async function precacheOfflineShell() {
  const cache = await caches.open(STATIC_CACHE);
  await cache.addAll(
    STATIC_SHELL.map((path) => new Request(path, { credentials: "omit", cache: "no-store" })),
  );

  // Fetched without credentials: the kept offline screen is the signed-out page,
  // never one rendered for a session.
  const response = await fetch("/offline", {
    credentials: "omit",
    cache: "no-store",
  });
  if (!response.ok) {
    throw new Error("Offline shell could not be prepared");
  }
  const html = await response.clone().text();
  await cache.put("/offline", response);

  // Next.js emits the public offline route as HTML plus immutable build
  // assets. Cache only those exact same-origin dependencies; never follow
  // arbitrary links or cache authenticated page/API responses.
  const dependencies = new Set(
    [...html.matchAll(/(?:src|href)="(\/_next\/static\/[^"]+)"/g)].map(
      (match) => match[1],
    ),
  );
  await Promise.all(
    [...dependencies].map(async (path) => {
      const asset = await fetch(path, {
        credentials: "omit",
        cache: "no-store",
      });
      if (asset.ok) await cache.put(path, asset);
    }),
  );
}

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(
          names
            .filter(
              (name) =>
                name.startsWith("batmail-static-") &&
                name !== STATIC_CACHE,
            )
            .map((name) => caches.delete(name)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

function isImmutableStaticAsset(url) {
  return (
    url.origin === self.location.origin &&
    (url.pathname.startsWith("/_next/static/") ||
      ICONS.includes(url.pathname) ||
      url.pathname === "/manifest.webmanifest")
  );
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) {
    return;
  }

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).catch(async () => {
        if (url.pathname !== "/offline") {
          // The offline screen returns here once Batmail answers again.
          const offline = new URL("/offline", self.location.origin);
          offline.searchParams.set("next", url.pathname + url.search);
          return Response.redirect(offline.href, 302);
        }
        const cached = await caches.match("/offline");
        return (
          cached ??
          new Response("Batmail is offline", {
            status: 503,
            headers: { "Content-Type": "text/plain; charset=utf-8" },
          })
        );
      }),
    );
    return;
  }

  if (!isImmutableStaticAsset(url)) return;
  event.respondWith(
    caches.match(request).then(
      (cached) =>
        cached ??
        fetch(request).then((response) => {
          if (response.ok) {
            const copy = response.clone();
            void caches
              .open(STATIC_CACHE)
              .then((cache) => cache.put(request, copy));
          }
          return response;
        }),
    ),
  );
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") {
    void self.skipWaiting();
  }
});

/** A path inside this app, or "/": a notice never leads anywhere else. */
function appPath(value) {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) {
    return "/";
  }
  try {
    const url = new URL(value, self.location.origin);
    return url.origin === self.location.origin ? url.pathname + url.search + url.hash : "/";
  } catch {
    return "/";
  }
}

self.addEventListener("push", (event) => {
  let payload = null;
  try {
    payload = event.data ? event.data.json() : null;
  } catch {
    payload = null;
  }
  if (!payload || typeof payload.title !== "string") return;
  const url = appPath(payload.url);
  const tasks = [
    self.registration.showNotification(payload.title, {
      body: typeof payload.body === "string" ? payload.body : "",
      // One notice per address: a burst replaces instead of piling up.
      tag: typeof payload.tag === "string" ? payload.tag : "batmail-new-mail",
      renotify: true,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      data: { url },
    }),
  ];
  if (typeof payload.unread === "number" && "setAppBadge" in self.navigator) {
    tasks.push(
      (payload.unread > 0
        ? self.navigator.setAppBadge(payload.unread)
        : self.navigator.clearAppBadge()
      ).catch(() => undefined),
    );
  }
  event.waitUntil(Promise.all(tasks));
});

/**
 * Opens a message from a notice: in a window that's already open (the page
 * moves there itself, so nothing being written is lost), or a new one.
 */
async function openNotificationTarget(value) {
  const path = appPath(value);
  const windows = (await self.clients.matchAll({ type: "window", includeUncontrolled: true })).filter(
    (client) => new URL(client.url).origin === self.location.origin,
  );
  const existing =
    windows.find((client) => client.focused) ||
    windows.find((client) => client.visibilityState === "visible") ||
    windows[0];
  if (!existing) {
    return self.clients.openWindow(new URL(path, self.location.origin).href);
  }
  try {
    await existing.focus();
  } catch {
    // Some browsers refuse focus outside the click; the page still moves.
  }
  existing.postMessage({ type: "batmail:open", url: path });
  return existing;
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  event.waitUntil(openNotificationTarget(data.url));
});
