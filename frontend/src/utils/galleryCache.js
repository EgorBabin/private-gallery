// Общие ключи кэша галереи в localStorage.
// После загрузки, перестановки или удаления в GalleryEdit сбрасываем кэш
// соответствующей папки и списка карточек, чтобы изменения сразу были видны.

export const GALLERY_ITEMS_CACHE_KEY = 'gallery_items_cache_v2';
export const GALLERY_CARDS_CACHE_KEY = 'gallery_cards_cache';
export const GALLERY_ITEMS_CACHE_MAX_FOLDERS = 8;
// подписанные ссылки стабильны 1 час (S3_SIGNED_URL_WINDOW_SEC) и живут
// минимум ещё час после получения: кэш моложе часа всегда с рабочими ссылками
export const GALLERY_ITEMS_CACHE_MAX_AGE_MS = 50 * 60 * 1000;

const LEGACY_GALLERY_ITEMS_CACHE_KEY = 'gallery_items_cache';
const LAST_UPLOAD_FOLDER_STORAGE_KEY = 'gallery_last_upload_folder';

let galleryCacheEpoch = 0;
let persistentCachingAllowed = true;

export function getGalleryCacheEpoch() {
  return galleryCacheEpoch;
}

export function isPersistentCachingAllowed() {
  return persistentCachingAllowed;
}

export function setPersistentCachingAllowed(allowed, storage) {
  const next = Boolean(allowed);
  persistentCachingAllowed = next;
  if (!next) {
    invalidateAllGalleryCaches(storage);
  }
  return next;
}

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

function normalizeFolderKey(folderPath) {
  return String(folderPath || '')
    .trim()
    .replace(/^\/+|\/+$/g, '');
}

export function readGalleryFolderCache(folderPath, storage) {
  if (!persistentCachingAllowed && !storage) {
    return null;
  }
  const store = storage ?? getDefaultStorage();
  const key = normalizeFolderKey(folderPath);
  if (!store || !key) {
    return null;
  }
  try {
    const raw = store.getItem(GALLERY_ITEMS_CACHE_KEY);
    if (!raw) {
      return null;
    }
    const root = JSON.parse(raw);
    if (!root || typeof root !== 'object' || Array.isArray(root)) {
      return null;
    }
    const entry = root[key];
    if (!entry || !Array.isArray(entry.items)) {
      return null;
    }
    if (
      Date.now() - Number(entry.updatedAt || 0) >
      GALLERY_ITEMS_CACHE_MAX_AGE_MS
    ) {
      // Активно удаляем протухшие записи из localStorage, чтобы на диске не лежали старые URL и имена.
      delete root[key];
      try {
        if (Object.keys(root).length === 0) {
          store.removeItem(GALLERY_ITEMS_CACHE_KEY);
        } else {
          store.setItem(GALLERY_ITEMS_CACHE_KEY, JSON.stringify(root));
        }
      } catch {
        // ignore storage write errors during expiry cleanup
      }
      return null;
    }
    return entry;
  } catch {
    return null;
  }
}

export function writeGalleryFolderCache(
  folderPath,
  entry,
  storage,
  { expectedEpoch } = {},
) {
  if (!persistentCachingAllowed && !storage) {
    return;
  }
  if (expectedEpoch !== undefined && expectedEpoch !== galleryCacheEpoch) {
    return;
  }
  const store = storage ?? getDefaultStorage();
  const key = normalizeFolderKey(folderPath);
  if (!store || !key || !entry) {
    return;
  }
  try {
    const parsed = JSON.parse(store.getItem(GALLERY_ITEMS_CACHE_KEY) || '{}');
    const root =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed
        : {};
    root[key] = { ...entry, updatedAt: Date.now() };
    const keep = Object.entries(root)
      .sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0))
      .slice(0, GALLERY_ITEMS_CACHE_MAX_FOLDERS);
    store.setItem(
      GALLERY_ITEMS_CACHE_KEY,
      JSON.stringify(Object.fromEntries(keep)),
    );
  } catch {
    // переполнение или запрет localStorage не критичны
  }
}

export function invalidateGalleryFolderCache(folderPath, storage) {
  galleryCacheEpoch += 1;
  const store = storage ?? getDefaultStorage();
  if (!store) {
    return;
  }

  if (folderPath) {
    try {
      const normalized = normalizeFolderKey(folderPath);
      const raw = store.getItem(GALLERY_ITEMS_CACHE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && normalized in parsed) {
          delete parsed[normalized];
          store.setItem(GALLERY_ITEMS_CACHE_KEY, JSON.stringify(parsed));
        }
      }
    } catch {
      try {
        store.removeItem(GALLERY_ITEMS_CACHE_KEY);
      } catch {
        // localStorage недоступен
      }
    }
  }

  try {
    store.removeItem(GALLERY_CARDS_CACHE_KEY);
  } catch {
    // localStorage недоступен
  }
}

export function invalidateAllGalleryCaches(storage) {
  galleryCacheEpoch += 1;
  const store = storage ?? getDefaultStorage();
  if (!store) {
    return;
  }

  for (const key of [
    GALLERY_ITEMS_CACHE_KEY,
    GALLERY_CARDS_CACHE_KEY,
    LEGACY_GALLERY_ITEMS_CACHE_KEY,
    LAST_UPLOAD_FOLDER_STORAGE_KEY,
  ]) {
    try {
      store.removeItem(key);
    } catch {
      // localStorage недоступен
    }
  }
}
