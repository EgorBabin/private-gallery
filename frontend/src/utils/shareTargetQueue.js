import { isPersistentCachingAllowed } from './galleryCache.js';

const SHARE_TARGET_DB_NAME = 'pg-share-target-db';
const SHARE_TARGET_DB_VERSION = 1;
const SHARE_TARGET_STORE = 'shared_files';
export const MAX_QUEUE_FILES = 150;
const SHARE_TARGET_MAX_FILES = MAX_QUEUE_FILES;

export const LAST_UPLOAD_FOLDER_KEY = 'gallery_last_upload_folder';
const CARD_PATH_RE = /^\d{1,4}\/[A-Za-z]+$/;

let inflightConsumePromise = null;

function getDefaultStorage() {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
    if (typeof localStorage !== 'undefined') {
      return localStorage;
    }
    return null;
  } catch {
    return null;
  }
}

function getDefaultIndexedDb() {
  try {
    if (typeof indexedDB !== 'undefined') {
      return indexedDB;
    }
    return null;
  } catch {
    return null;
  }
}

function openShareTargetDb(idb) {
  const factory = idb ?? getDefaultIndexedDb();
  if (!factory || typeof factory.open !== 'function') {
    return Promise.resolve(null);
  }
  return new Promise((resolve, reject) => {
    try {
      const req = factory.open(SHARE_TARGET_DB_NAME, SHARE_TARGET_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(SHARE_TARGET_STORE)) {
          db.createObjectStore(SHARE_TARGET_STORE, {
            keyPath: 'id',
            autoIncrement: true,
          });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        if (db) {
          db.onversionchange = () => {
            try {
              db.close();
            } catch {
              // ignore close failures
            }
          };
        }
        resolve(db);
      };
      req.onerror = () =>
        reject(req.error || new Error('Failed to open share target DB'));
      req.onblocked = () =>
        reject(new Error('Share target DB upgrade blocked'));
    } catch (err) {
      reject(err);
    }
  });
}

function recordToFile(record, index) {
  if (!record || typeof record !== 'object') return null;
  const raw = record.file;
  if (!raw) return null;
  if (typeof File !== 'undefined' && raw instanceof File) {
    return Number(raw.size) > 0 ? raw : null;
  }
  if (
    typeof File !== 'undefined' &&
    typeof Blob !== 'undefined' &&
    raw instanceof Blob
  ) {
    if (!(Number(raw.size) > 0)) return null;
    return new File([raw], record.name || `shared-${index + 1}`, {
      type: record.type || raw.type || '',
      lastModified: Number(record.lastModified) || Date.now(),
    });
  }
  if (typeof raw === 'object' && Number(raw.size) > 0) {
    return raw;
  }
  return null;
}

async function consumeShareTargetFilesInternal(idb) {
  let db = null;
  try {
    db = await openShareTargetDb(idb);
    if (!db) return [];
    const records = await new Promise((resolve, reject) => {
      const tx = db.transaction(SHARE_TARGET_STORE, 'readwrite');
      const store = tx.objectStore(SHARE_TARGET_STORE);
      const getAllReq = store.getAll();
      let result = [];
      getAllReq.onsuccess = () => {
        result = Array.isArray(getAllReq.result) ? getAllReq.result : [];
        store.clear();
      };
      getAllReq.onerror = () => reject(getAllReq.error);
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });

    const files = [];
    for (let i = 0; i < records.length; i += 1) {
      if (files.length >= SHARE_TARGET_MAX_FILES) break;
      const file = recordToFile(records[i], i);
      if (file) files.push(file);
    }
    return files;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export async function consumeShareTargetFiles({ idb } = {}) {
  if (idb) {
    return consumeShareTargetFilesInternal(idb);
  }
  if (!inflightConsumePromise) {
    const promise = consumeShareTargetFilesInternal(null).finally(() => {
      if (inflightConsumePromise === promise) {
        inflightConsumePromise = null;
      }
    });
    inflightConsumePromise = promise;
  }
  return inflightConsumePromise;
}

export async function peekShareTargetCount({ idb } = {}) {
  let db = null;
  try {
    db = await openShareTargetDb(idb);
    if (!db) return 0;
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(SHARE_TARGET_STORE, 'readonly');
      const req = tx.objectStore(SHARE_TARGET_STORE).count();
      req.onsuccess = () => resolve(Number(req.result) || 0);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return 0;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export async function clearShareTargetQueue({ idb } = {}) {
  let db = null;
  try {
    db = await openShareTargetDb(idb);
    if (!db) return;
    await new Promise((resolve, reject) => {
      const tx = db.transaction(SHARE_TARGET_STORE, 'readwrite');
      tx.objectStore(SHARE_TARGET_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } catch {
    // ignore storage errors during security wipe
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function normalizeFolderPath(raw) {
  return String(raw || '')
    .trim()
    .replace(/^\/+|\/+$/g, '');
}

export function getLastUploadFolder(storage) {
  if (!storage && !isPersistentCachingAllowed()) return '';
  const store = storage ?? getDefaultStorage();
  if (!store) return '';
  try {
    const normalized = normalizeFolderPath(
      store.getItem(LAST_UPLOAD_FOLDER_KEY),
    );
    return CARD_PATH_RE.test(normalized) ? normalized : '';
  } catch {
    return '';
  }
}

export function setLastUploadFolder(folderPath, storage) {
  if (!storage && !isPersistentCachingAllowed()) return;
  const store = storage ?? getDefaultStorage();
  if (!store) return;
  const normalized = normalizeFolderPath(folderPath);
  if (!CARD_PATH_RE.test(normalized)) return;
  try {
    store.setItem(LAST_UPLOAD_FOLDER_KEY, normalized);
  } catch {
    // ignore storage quota/permission errors
  }
}
