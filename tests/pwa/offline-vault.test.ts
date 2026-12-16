import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import {
  OFFLINE_DATABASE_NAME,
  getOfflineAccounts,
  isOfflineMailEnabled,
  listOfflineDrafts,
  openOfflineDatabase,
  saveOfflineDraft,
  cacheOfflineAccounts,
  cacheOfflineMessage,
  listOfflineMessages,
  OFFLINE_MESSAGE_LIMIT,
  setOfflineMailEnabled,
  syncOfflineDrafts,
} from "@/lib/offline-vault";

describe("encrypted offline vault", () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      value: new IDBFactory(),
    });
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => {
      const request = indexedDB.deleteDatabase(OFFLINE_DATABASE_NAME);
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
      request.onblocked = () => resolve();
    });
  });

  it("stores draft and identity content as ciphertext under a non-exportable key", async () => {
    await cacheOfflineAccounts([
      {
        id: "01984d40-67d0-7bd1-bb56-34c144230101",
        emailAddress: "private@example.com",
        displayName: "Private",
      },
    ]);
    const draft = await saveOfflineDraft({
      accountId: "01984d40-67d0-7bd1-bb56-34c144230101",
      subject: "Private subject",
      text: "Sensitive offline body",
      recipients: [{ type: "TO", address: "recipient@example.com" }],
      sendRequested: false,
    });

    await expect(listOfflineDrafts()).resolves.toEqual([draft]);
    await expect(getOfflineAccounts()).resolves.toEqual([
      {
        id: "01984d40-67d0-7bd1-bb56-34c144230101",
        emailAddress: "private@example.com",
        displayName: "Private",
      },
    ]);

    const database = await openOfflineDatabase();
    const draftRow = await request(
      database.transaction("drafts").objectStore("drafts").get(draft.localId),
    );
    const accountRow = await request(
      database.transaction("meta").objectStore("meta").get("accounts"),
    );
    const keyRow = await request(
      database.transaction("meta").objectStore("meta").get("device-key"),
    );
    database.close();

    expect(JSON.stringify(draftRow)).not.toContain("Private subject");
    expect(JSON.stringify(draftRow)).not.toContain("Sensitive offline body");
    expect(JSON.stringify(accountRow)).not.toContain("private@example.com");
    expect((keyRow as { value: CryptoKey }).value.extractable).toBe(false);
  });

  it("replays one stable reservation and cannot duplicate an offline send", async () => {
    const draft = await saveOfflineDraft({
      accountId: "01984d40-67d0-7bd1-bb56-34c144230101",
      subject: "Idempotent send",
      text: "One delivery only",
      recipients: [{ type: "TO", address: "recipient@example.com" }],
      sendRequested: true,
    });
    let sendAttempts = 0;
    const createBodies: string[] = [];
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/drafts") {
        createBodies.push(String(init?.body));
        return new Response(
          JSON.stringify({
            data: {
              id: "01984d40-67d0-7bd1-bb56-34c144230202",
            },
          }),
          { status: 201 },
        );
      }
      sendAttempts += 1;
      if (sendAttempts === 1) throw new Error("connection dropped");
      return new Response(
        JSON.stringify({
          data: {
            messageId: "01984d40-67d0-7bd1-bb56-34c144230303",
            idempotentReplay: true,
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const interrupted = await syncOfflineDrafts(fetcher);
    expect(interrupted).toMatchObject({ synced: 0, pending: 1 });
    await expect(listOfflineDrafts()).resolves.toHaveLength(1);

    const recovered = await syncOfflineDrafts(fetcher);
    expect(recovered).toMatchObject({ synced: 1, queued: 1, pending: 0 });
    await expect(listOfflineDrafts()).resolves.toEqual([]);
    expect(createBodies).toHaveLength(2);
    expect(createBodies[0]).toBe(createBodies[1]);
    expect(JSON.parse(createBodies[0])).toMatchObject({
      clientIdempotencyKey: `offline:${draft.localId}`,
    });
    expect(sendAttempts).toBe(2);
  });

  it("saves and sends with the CSRF header the server requires", async () => {
    await saveOfflineDraft({
      accountId: "01984d40-67d0-7bd1-bb56-34c144230101",
      subject: "Written offline",
      text: "Back online now",
      recipients: [{ type: "TO", address: "recipient@example.com" }],
      sendRequested: true,
    });
    vi.stubGlobal("document", { cookie: "theme=dark; batmail_csrf=csrf-token-123" });
    const seen: Array<{ url: string; method: string; csrf: string | null }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        seen.push({
          url: String(input),
          method: String(init?.method),
          csrf: new Headers(init?.headers).get("x-csrf-token"),
        });
        return String(input) === "/api/drafts"
          ? new Response(JSON.stringify({ data: { id: "01984d40-67d0-7bd1-bb56-34c144230202" } }), { status: 201 })
          : new Response(JSON.stringify({ data: {} }), { status: 202 });
      }),
    );
    try {
      // No fetcher passed: the default is the app's own.
      await expect(syncOfflineDrafts()).resolves.toMatchObject({ synced: 1, queued: 1, pending: 0 });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(seen).toEqual([
      { url: "/api/drafts", method: "POST", csrf: "csrf-token-123" },
      { url: "/api/drafts/01984d40-67d0-7bd1-bb56-34c144230202/send", method: "POST", csrf: "csrf-token-123" },
    ]);
  });

  it("two syncs at once save each draft once", async () => {
    await saveOfflineDraft({
      accountId: "01984d40-67d0-7bd1-bb56-34c144230101",
      subject: "Once",
      text: "Only one save",
      recipients: [{ type: "TO", address: "recipient@example.com" }],
      sendRequested: false,
    });
    const fetcher = vi.fn(async () =>
      new Response(JSON.stringify({ data: { id: "01984d40-67d0-7bd1-bb56-34c144230202" } }), { status: 201 }),
    );
    const [first, second] = await Promise.all([syncOfflineDrafts(fetcher), syncOfflineDrafts(fetcher)]);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(first.synced + second.synced).toBe(1);
    await expect(listOfflineDrafts()).resolves.toEqual([]);
  });

  it("keeps opened mail only when opted in, and only the most recent", async () => {
    await cacheOfflineMessage({ id: "not-kept", subject: "Private" });
    await expect(listOfflineMessages()).resolves.toEqual([]);

    await setOfflineMailEnabled(true);
    for (let index = 0; index < OFFLINE_MESSAGE_LIMIT + 3; index += 1) {
      await cacheOfflineMessage({ id: `message-${index}`, subject: `Subject ${index}` });
      // Distinct times, so "most recent" is well defined.
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    const kept = await listOfflineMessages<{ id: string }>();
    expect(kept).toHaveLength(OFFLINE_MESSAGE_LIMIT);
    expect(kept.map((message) => message.id)).not.toContain("message-0");
    expect(kept[0].id).toBe(`message-${OFFLINE_MESSAGE_LIMIT + 2}`);

    // Turning it off deletes every kept message.
    await setOfflineMailEnabled(false);
    await expect(listOfflineMessages()).resolves.toEqual([]);
    await setOfflineMailEnabled(true);
    await expect(listOfflineMessages()).resolves.toEqual([]);
  }, 30_000);

  it("keeps encrypted work pending when the session is invalid", async () => {
    await saveOfflineDraft({
      accountId: "01984d40-67d0-7bd1-bb56-34c144230101",
      subject: "Session gate",
      text: "Do not dispatch",
      recipients: [{ type: "TO", address: "recipient@example.com" }],
      sendRequested: true,
    });
    const fetcher = vi.fn(
      async () => new Response(null, { status: 401 }),
    ) as typeof fetch;

    await expect(syncOfflineDrafts(fetcher)).resolves.toMatchObject({
      requiresSession: true,
      synced: 0,
      queued: 0,
      pending: 1,
    });
    await expect(listOfflineDrafts()).resolves.toHaveLength(1);
  });

  it("turns off and deletes as one change, so an interruption leaves neither half", async () => {
    await setOfflineMailEnabled(true);
    await cacheOfflineMessage({ id: "kept", subject: "Kept" });
    // As when the page closes before the deletion is through.
    const clear = vi.spyOn(IDBObjectStore.prototype, "clear").mockImplementation(function (this: IDBObjectStore) {
      this.transaction.abort();
      return {} as IDBRequest<undefined>;
    });
    await expect(setOfflineMailEnabled(false)).rejects.toThrow();
    clear.mockRestore();
    await expect(isOfflineMailEnabled()).resolves.toBe(true);
    await expect(listOfflineMessages()).resolves.toEqual([{ id: "kept", subject: "Kept" }]);

    await setOfflineMailEnabled(false);
    await expect(isOfflineMailEnabled()).resolves.toBe(false);
    await setOfflineMailEnabled(true);
    await expect(listOfflineMessages()).resolves.toEqual([]);
  });
});

function request<T>(value: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    value.onsuccess = () => resolve(value.result);
    value.onerror = () => reject(value.error);
  });
}
