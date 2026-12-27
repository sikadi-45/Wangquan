// Durable browser persistence for the sql.js user database.
//
// A 600-task/day workload produces thousands of cards and many snapshots; the
// old localStorage/base64 bridge hits its ~5 MB quota quickly.  IndexedDB
// stores the exported SQLite bytes as a binary Blob-like value instead.  This
// module is only a byte-store adapter behind the app's persistence callback;
// SQLite WASM remains the single user database.

export const LEGACY_STORAGE_KEY = "word-origin.user.sqlite.v1";
// Historical storage names predate the product name "忘荃". Keep them stable
// so existing learning data continues to load after the rename.
const DB_NAME = "word-origin-local";
const STORE_NAME = "files";
const DB_KEY = "user.sqlite";
const DB_VERSION = 1;

export function bytesToBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

export function base64ToBytes(encoded) {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function asBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("IndexedDB request failed"));
  });
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error("IndexedDB transaction failed"));
    transaction.onabort = () => reject(transaction.error || new Error("IndexedDB transaction aborted"));
  });
}

function openIndexedDb(indexedDBImpl) {
  return new Promise((resolve, reject) => {
    let request;
    try {
      request = indexedDBImpl.open(DB_NAME, DB_VERSION);
    } catch (error) {
      reject(error);
      return;
    }
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE_NAME)) database.createObjectStore(STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Could not open IndexedDB"));
    request.onblocked = () => reject(new Error("IndexedDB upgrade is blocked by another tab"));
  });
}

function readLegacyBytes(localStorageImpl) {
  if (!localStorageImpl) return null;
  try {
    const encoded = localStorageImpl.getItem(LEGACY_STORAGE_KEY);
    if (!encoded) return null;
    return base64ToBytes(encoded);
  } catch {
    return null;
  }
}

function createIndexedDbAdapter(database, localStorageImpl) {
  let migrated = false;
  return {
    backend: "indexeddb",
    async load() {
      const transaction = database.transaction(STORE_NAME, "readonly");
      const finished = transactionDone(transaction);
      const stored = asBytes(await requestResult(transaction.objectStore(STORE_NAME).get(DB_KEY)));
      await finished;
      if (stored && stored.length > 0) return stored;

      // One-time migration from the original localStorage build.  The legacy
      // copy is only removed after IndexedDB has acknowledged the new bytes.
      const legacy = readLegacyBytes(localStorageImpl);
      if (!legacy || legacy.length === 0) return null;
      await this.save(legacy);
      migrated = true;
      try {
        localStorageImpl?.removeItem(LEGACY_STORAGE_KEY);
      } catch {
        // A leftover legacy copy is harmless once IndexedDB is the source of truth.
      }
      return legacy;
    },
    async save(bytes) {
      const payload = asBytes(bytes);
      if (!payload) throw new TypeError("Persistence payload must be bytes");
      const transaction = database.transaction(STORE_NAME, "readwrite");
      transaction.objectStore(STORE_NAME).put(payload, DB_KEY);
      await transactionDone(transaction);
    },
    didMigrate() {
      return migrated;
    },
  };
}

function createLocalStorageFallback(localStorageImpl) {
  return {
    backend: "localstorage",
    async load() {
      return readLegacyBytes(localStorageImpl);
    },
    async save(bytes) {
      if (!localStorageImpl) throw new Error("No persistent browser storage is available");
      localStorageImpl.setItem(LEGACY_STORAGE_KEY, bytesToBase64(bytes));
    },
    didMigrate() {
      return false;
    },
  };
}

/**
 * Prefer IndexedDB.  If it is unavailable (private mode, old browser, blocked
 * storage) fall back to the original localStorage bridge instead of losing the
 * ability to persist progress.
 */
export async function openUserPersistence({
  indexedDBImpl = globalThis.indexedDB,
  localStorageImpl = globalThis.localStorage,
} = {}) {
  if (indexedDBImpl) {
    try {
      const database = await openIndexedDb(indexedDBImpl);
      return createIndexedDbAdapter(database, localStorageImpl);
    } catch (error) {
      console.warn("IndexedDB unavailable; falling back to localStorage persistence", error);
    }
  }
  return createLocalStorageFallback(localStorageImpl);
}
