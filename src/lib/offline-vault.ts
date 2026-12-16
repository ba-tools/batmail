"use client";

import { apiFetch } from "@/platform/http/client-fetch";

export const OFFLINE_DATABASE_NAME = "batmail-offline";
const OFFLINE_DATABASE_VERSION = 1;
const DEVICE_KEY_ID = "device-key";
const ACCOUNTS_ID = "accounts";
const OFFLINE_MAIL_SETTING_ID = "offline-mail-enabled";
/** Opened messages kept for offline reading: the most recent ones only. */
export const OFFLINE_MESSAGE_LIMIT = 200;

export type OfflineAccount = {
  id: string;
  emailAddress: string;
  displayName: string | null;
};

export type OfflineDraftPayload = {
  localId: string;
  accountId: string;
  subject: string;
  text: string;
  recipients: Array<{
    type: "TO" | "CC" | "BCC" | "REPLY_TO";
    address: string;
  }>;
  sendRequested: boolean;
  updatedAt: string;
};

type EncryptedRow = {
  id: string;
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: ArrayBuffer;
  updatedAt: string;
};

type MetaRow = {
  key: string;
  value: unknown;
};

type SyncResult = {
  synced: number;
  queued: number;
  pending: number;
  requiresSession: boolean;
};

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionComplete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("IndexedDB transaction failed"));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
  });
}

export function openOfflineDatabase(
  factory: IDBFactory = globalThis.indexedDB,
): Promise<IDBDatabase> {
  if (!factory) {
    return Promise.reject(new Error("Encrypted offline storage is unavailable"));
  }
  return new Promise((resolve, reject) => {
    const request = factory.open(
      OFFLINE_DATABASE_NAME,
      OFFLINE_DATABASE_VERSION,
    );
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains("meta")) {
        database.createObjectStore("meta", { keyPath: "key" });
      }
      if (!database.objectStoreNames.contains("drafts")) {
        database.createObjectStore("drafts", { keyPath: "id" });
      }
      if (!database.objectStoreNames.contains("messages")) {
        database.createObjectStore("messages", { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("Encrypted offline storage failed"));
  });
}

async function getMeta<T>(
  database: IDBDatabase,
  key: string,
): Promise<T | null> {
  const transaction = database.transaction("meta", "readonly");
  const row = await requestResult(
    transaction.objectStore("meta").get(key) as IDBRequest<
      MetaRow | undefined
    >,
  );
  return (row?.value as T | undefined) ?? null;
}

async function setMeta(
  database: IDBDatabase,
  key: string,
  value: unknown,
): Promise<void> {
  const transaction = database.transaction("meta", "readwrite");
  transaction.objectStore("meta").put({ key, value } satisfies MetaRow);
  await transactionComplete(transaction);
}

async function getDeviceKey(database: IDBDatabase): Promise<CryptoKey> {
  const existing = await getMeta<CryptoKey>(database, DEVICE_KEY_ID);
  if (existing) return existing;

  const key = await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  await setMeta(database, DEVICE_KEY_ID, key);
  return key;
}

async function encryptValue(
  database: IDBDatabase,
  value: unknown,
): Promise<Pick<EncryptedRow, "iv" | "ciphertext">> {
  const key = await getDeviceKey(database);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(value));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    plaintext,
  );
  return { iv, ciphertext };
}

async function decryptValue<T>(
  database: IDBDatabase,
  row: EncryptedRow,
): Promise<T> {
  const key = await getDeviceKey(database);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: row.iv },
    key,
    row.ciphertext,
  );
  return JSON.parse(new TextDecoder().decode(plaintext)) as T;
}

async function putEncrypted(
  storeName: "drafts" | "messages",
  id: string,
  value: unknown,
): Promise<void> {
  const database = await openOfflineDatabase();
  try {
    const encrypted = await encryptValue(database, value);
    const transaction = database.transaction(storeName, "readwrite");
    transaction.objectStore(storeName).put({
      id,
      ...encrypted,
      updatedAt: new Date().toISOString(),
    } satisfies EncryptedRow);
    await transactionComplete(transaction);
  } finally {
    database.close();
  }
}

async function listEncrypted<T>(
  storeName: "drafts" | "messages",
): Promise<T[]> {
  const database = await openOfflineDatabase();
  try {
    const transaction = database.transaction(storeName, "readonly");
    const rows = await requestResult(
      transaction.objectStore(storeName).getAll() as IDBRequest<
        EncryptedRow[]
      >,
    );
    return await Promise.all(
      rows
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map((row) => decryptValue<T>(database, row)),
    );
  } finally {
    database.close();
  }
}

async function deleteEncrypted(
  storeName: "drafts" | "messages",
  id: string,
): Promise<void> {
  const database = await openOfflineDatabase();
  try {
    const transaction = database.transaction(storeName, "readwrite");
    transaction.objectStore(storeName).delete(id);
    await transactionComplete(transaction);
  } finally {
    database.close();
  }
}

export async function saveOfflineDraft(
  payload: Omit<OfflineDraftPayload, "localId" | "updatedAt"> & {
    localId?: string;
  },
): Promise<OfflineDraftPayload> {
  const draft: OfflineDraftPayload = {
    ...payload,
    localId: payload.localId ?? crypto.randomUUID(),
    updatedAt: new Date().toISOString(),
  };
  await putEncrypted("drafts", draft.localId, draft);
  return draft;
}

export function listOfflineDrafts() {
  return listEncrypted<OfflineDraftPayload>("drafts");
}

export async function cacheOfflineAccounts(
  accounts: OfflineAccount[],
): Promise<void> {
  const database = await openOfflineDatabase();
  try {
    const encrypted = await encryptValue(database, accounts);
    await setMeta(database, ACCOUNTS_ID, encrypted);
  } finally {
    database.close();
  }
}

export async function getOfflineAccounts(): Promise<OfflineAccount[]> {
  const database = await openOfflineDatabase();
  try {
    const row = await getMeta<
      Pick<EncryptedRow, "iv" | "ciphertext">
    >(database, ACCOUNTS_ID);
    if (!row) return [];
    return decryptValue<OfflineAccount[]>(database, {
      id: ACCOUNTS_ID,
      updatedAt: "",
      ...row,
    });
  } finally {
    database.close();
  }
}

/**
 * Turning it off and deleting what was kept is one change: a page that closes
 * halfway leaves both undone, never the setting off with messages still here.
 */
export async function setOfflineMailEnabled(enabled: boolean) {
  const database = await openOfflineDatabase();
  try {
    const transaction = database.transaction(["meta", "messages"], "readwrite");
    transaction
      .objectStore("meta")
      .put({ key: OFFLINE_MAIL_SETTING_ID, value: enabled } satisfies MetaRow);
    if (!enabled) transaction.objectStore("messages").clear();
    await transactionComplete(transaction);
  } finally {
    database.close();
  }
}

export async function isOfflineMailEnabled() {
  const database = await openOfflineDatabase();
  try {
    return (
      (await getMeta<boolean>(
        database,
        OFFLINE_MAIL_SETTING_ID,
      )) === true
    );
  } finally {
    database.close();
  }
}

export async function cacheOfflineMessage(
  message: { id: string } & Record<string, unknown>,
) {
  if (!(await isOfflineMailEnabled())) return;
  await putEncrypted("messages", message.id, message);
  await pruneOfflineMessages();
}

/** Keeps the most recently opened messages; older copies are deleted. */
async function pruneOfflineMessages(limit = OFFLINE_MESSAGE_LIMIT) {
  const database = await openOfflineDatabase();
  try {
    const transaction = database.transaction("messages", "readwrite");
    const store = transaction.objectStore("messages");
    const rows = await requestResult(
      store.getAll() as IDBRequest<EncryptedRow[]>,
    );
    rows
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(limit)
      .forEach((row) => store.delete(row.id));
    await transactionComplete(transaction);
  } finally {
    database.close();
  }
}

/** Messages kept on this device, for the offline screen; none unless opted in. */
export async function listOfflineMessages<T extends { id: string }>(): Promise<T[]> {
  if (!(await isOfflineMailEnabled())) return [];
  return listEncrypted<T>("messages");
}

export async function getOfflineMessage<T extends { id: string }>(
  id: string,
): Promise<T | null> {
  const messages = await listEncrypted<T>("messages");
  return messages.find((message) => message.id === id) ?? null;
}

function escapedHtml(value: string) {
  return `<div>${value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("\n", "<br>")}</div>`;
}

let syncing: Promise<SyncResult> | null = null;

/**
 * Saves (and sends) the drafts written offline. One run at a time on a page:
 * a second call while one runs waits for it instead of starting another.
 */
export function syncOfflineDrafts(
  // The app's own fetch: each save and send carries the CSRF header.
  fetcher: (input: string, init?: RequestInit) => Promise<Response> = apiFetch,
): Promise<SyncResult> {
  if (syncing) {
    return syncing.then(() => ({ synced: 0, queued: 0, pending: 0, requiresSession: false }));
  }
  const run = (async () => {
    const locks = (globalThis.navigator as (Navigator & { locks?: LockManager }) | undefined)?.locks;
    // Across tabs too, where the browser can: each draft is reserved once
    // either way (its idempotency key), this just avoids the extra calls.
    return locks
      ? locks.request("batmail-offline-sync", () => syncOnce(fetcher))
      : syncOnce(fetcher);
  })();
  syncing = run;
  void run.finally(() => {
    if (syncing === run) syncing = null;
  }).catch(() => undefined);
  return run;
}

async function syncOnce(
  fetcher: (input: string, init?: RequestInit) => Promise<Response>,
): Promise<SyncResult> {
  const drafts = await listOfflineDrafts();
  const result: SyncResult = {
    synced: 0,
    queued: 0,
    pending: drafts.length,
    requiresSession: false,
  };

  for (const draft of drafts) {
    let response: Response;
    try {
      response = await fetcher("/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accountId: draft.accountId,
          mode: "new",
          clientIdempotencyKey: `offline:${draft.localId}`,
          subject: draft.subject,
          text: draft.text,
          html: escapedHtml(draft.text),
          recipients: draft.recipients,
        }),
      });
    } catch {
      break;
    }
    if (response.status === 401) {
      result.requiresSession = true;
      break;
    }
    if (!response.ok) continue;

    const body = (await response.json()) as {
      data?: { id?: string };
    };
    const serverDraftId = body.data?.id;
    if (!serverDraftId) continue;

    if (draft.sendRequested) {
      let sendResponse: Response;
      try {
        sendResponse = await fetcher(
          `/api/drafts/${serverDraftId}/send`,
          { method: "POST" },
        );
      } catch {
        break;
      }
      if (sendResponse.status === 401) {
        result.requiresSession = true;
        break;
      }
      if (!sendResponse.ok) continue;
      result.queued += 1;
    }

    await deleteEncrypted("drafts", draft.localId);
    result.synced += 1;
    result.pending -= 1;
  }

  return result;
}
