import { afterEach, describe, expect, it, vi } from "vitest";
import { BROWSER_STORAGE_STEP_LIMIT_MS, purgePrivateBrowserStorage } from "@/lib/browser-storage";

afterEach(() => {
  vi.useRealTimers();
});

describe("the sign-out wipe", () => {
  it("finishes even when the browser never answers one of its calls", async () => {
    vi.useFakeTimers();
    const never = () => new Promise<never>(() => undefined);
    const close = vi.fn();
    const deleteCache = vi.fn().mockResolvedValue(true);
    const done = vi.fn();

    void purgePrivateBrowserStorage({
      caches: { keys: vi.fn().mockResolvedValue(["batmail-static-1"]), delete: deleteCache },
      indexedDB: { deleteDatabase: vi.fn(() => ({}) as IDBOpenDBRequest) },
      serviceWorker: {
        getRegistrations: vi.fn().mockResolvedValue([
          { getNotifications: vi.fn().mockResolvedValue([{ close }]), unregister: vi.fn(never) },
        ]),
      } as never,
      clearAppBadge: vi.fn(never),
    }).then(done);

    await vi.advanceTimersByTimeAsync(BROWSER_STORAGE_STEP_LIMIT_MS - 1);
    expect(done).not.toHaveBeenCalled();
    // What could be done was done.
    expect(close).toHaveBeenCalledOnce();
    expect(deleteCache).toHaveBeenCalledWith("batmail-static-1");

    await vi.advanceTimersByTimeAsync(BROWSER_STORAGE_STEP_LIMIT_MS + 1);
    expect(done).toHaveBeenCalledOnce();
  });

  it("doesn't wait out the limit when every call answers", async () => {
    vi.useFakeTimers();
    const done = vi.fn();
    void purgePrivateBrowserStorage({
      caches: { keys: vi.fn().mockResolvedValue([]), delete: vi.fn() },
      serviceWorker: {
        getRegistrations: vi.fn().mockResolvedValue([
          { getNotifications: vi.fn().mockResolvedValue([]), unregister: vi.fn().mockResolvedValue(true) },
        ]),
      } as never,
      clearAppBadge: vi.fn().mockResolvedValue(undefined),
    }).then(done);
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalledOnce();
  });
});
