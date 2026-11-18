"use client";

// Saves the work queue in the browser (IndexedDB) so a reload, a closed tab or a restarted PC loses nothing:
// every video's status, prompt, reel details, on-screen text — and the video files themselves, so finished
// items can be regenerated and unfinished ones resumed without re-uploading or re-downloading.
// Everything stays on this computer; nothing is sent anywhere.

const DB_NAME = "video-to-prompt";
const DB_VERSION = 1;
const KV = "kv"; // small JSON values: the queue list, UI state
const FILES = "files"; // video blobs, keyed by item id

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") return reject(new Error("IndexedDB unavailable"));
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(KV)) db.createObjectStore(KV);
      if (!db.objectStoreNames.contains(FILES)) db.createObjectStore(FILES);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
  });
  dbPromise.catch(() => (dbPromise = null));
  return dbPromise;
}

function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(store, mode);
        const req = fn(t.objectStore(store));
        t.oncomplete = () => resolve(req.result);
        t.onerror = () => reject(t.error ?? req.error ?? new Error("IndexedDB error"));
        t.onabort = () => reject(t.error ?? new Error("IndexedDB aborted"));
      }),
  );
}

export async function getValue<T>(key: string): Promise<T | undefined> {
  try {
    return (await tx<T>(KV, "readonly", (s) => s.get(key) as IDBRequest<T>)) ?? undefined;
  } catch {
    return undefined;
  }
}

export async function setValue(key: string, value: unknown): Promise<void> {
  try {
    await tx(KV, "readwrite", (s) => s.put(value, key));
  } catch {
    // storage blocked or full — the app keeps working, it just won't remember this
  }
}

/** Stores the video so the item survives a reload. Returns false when the browser refused (e.g. disk full). */
export async function saveFile(id: string, file: File): Promise<boolean> {
  try {
    await tx(FILES, "readwrite", (s) => s.put({ blob: file, name: file.name, type: file.type, lastModified: file.lastModified }, id));
    return true;
  } catch {
    return false;
  }
}

export async function loadFile(id: string): Promise<File | undefined> {
  try {
    const rec = await tx<{ blob: Blob; name: string; type: string; lastModified: number } | undefined>(FILES, "readonly", (s) => s.get(id));
    return rec ? new File([rec.blob], rec.name, { type: rec.type, lastModified: rec.lastModified }) : undefined;
  } catch {
    return undefined;
  }
}

export async function deleteFiles(ids: string[]): Promise<void> {
  if (!ids.length) return;
  try {
    await openDb().then(
      (db) =>
        new Promise<void>((resolve, reject) => {
          const t = db.transaction(FILES, "readwrite");
          const s = t.objectStore(FILES);
          for (const id of ids) s.delete(id);
          t.oncomplete = () => resolve();
          t.onerror = () => reject(t.error);
        }),
    );
  } catch {
    // ignore
  }
}

/** Approximate space used / available for saved videos, when the browser reports it. */
export async function storageEstimate(): Promise<{ usage: number; quota: number } | null> {
  try {
    const e = await navigator.storage?.estimate?.();
    return e?.usage !== undefined && e.quota !== undefined ? { usage: e.usage, quota: e.quota } : null;
  } catch {
    return null;
  }
}

/** Ask the browser not to evict the saved session under storage pressure (best effort). */
export async function requestPersistence(): Promise<void> {
  try {
    if (navigator.storage?.persisted && !(await navigator.storage.persisted())) await navigator.storage.persist?.();
  } catch {
    // ignore
  }
}
