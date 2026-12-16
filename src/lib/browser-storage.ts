/** Every IndexedDB database this app makes, removed at sign-out. */
const INDEXED_DB_NAMES = ["batmail-offline"];

interface BrowserStorageEnvironment {
  caches?: Pick<CacheStorage, "keys" | "delete">;
  indexedDB?: Pick<IDBFactory, "deleteDatabase">;
  serviceWorker?: Pick<ServiceWorkerContainer, "getRegistrations">;
  clearAppBadge?: () => Promise<void>;
}

/**
 * How long sign-out waits on any one browser call. Some never settle (a
 * service worker's unregister can wait on a push service that doesn't
 * answer); the wipe has started by then, and sign-out must still finish.
 */
export const BROWSER_STORAGE_STEP_LIMIT_MS = 3_000;

function within<T>(promise: Promise<T>): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(
      () => resolve(undefined),
      BROWSER_STORAGE_STEP_LIMIT_MS,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(undefined);
      },
    );
  });
}

function deleteDatabase(
  indexedDB: Pick<IDBFactory, "deleteDatabase">,
  name: string,
): Promise<void> {
  return new Promise((resolve) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => resolve();
    request.onblocked = () => resolve();
  });
}

export async function purgePrivateBrowserStorage(
  environment: BrowserStorageEnvironment = {
    caches: globalThis.caches,
    indexedDB: globalThis.indexedDB,
    serviceWorker: globalThis.navigator?.serviceWorker,
    clearAppBadge: globalThis.navigator?.clearAppBadge?.bind(
      globalThis.navigator,
    ),
  },
): Promise<void> {
  const registrations =
    (environment.serviceWorker
      ? await within(environment.serviceWorker.getRegistrations())
      : undefined) ?? [];

  await Promise.all([
    ...(environment.caches
      ? [
          within(
            environment.caches
              .keys()
              .then((names) =>
                Promise.all(
                  names.map((name) =>
                    environment.caches!.delete(name).catch(() => false),
                  ),
                ),
              )
              .then(() => undefined),
          ),
        ]
      : []),
    ...(environment.indexedDB
      ? INDEXED_DB_NAMES.map((name) =>
          within(deleteDatabase(environment.indexedDB!, name)),
        )
      : []),
    ...registrations.map(async (registration) => {
      const notifications =
        ("getNotifications" in registration
          ? await within(registration.getNotifications())
          : undefined) ?? [];
      notifications.forEach((notification) => notification.close());
      await within(registration.unregister());
    }),
    environment.clearAppBadge
      ? within(environment.clearAppBadge())
      : Promise.resolve(),
  ]);
}
