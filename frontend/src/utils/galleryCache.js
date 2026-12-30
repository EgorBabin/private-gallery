// Общие ключи кэша галереи в localStorage.
// После загрузки, перестановки или удаления в GalleryEdit сбрасываем кэш
// соответствующей папки и списка карточек, чтобы изменения сразу были видны.

export const GALLERY_ITEMS_CACHE_KEY = 'gallery_items_cache_v2';
export const GALLERY_CARDS_CACHE_KEY = 'gallery_cards_cache';
export const GALLERY_ITEMS_CACHE_MAX_FOLDERS = 30;
export const GALLERY_ITEMS_CACHE_MAX_ITEMS = 300;
// Подписанные URL очищаются перед записью (превью обслуживает SW), поэтому
// офлайн-каталог безопасно хранится до 14 дней и мгновенно очищается при выходе/401.
export const GALLERY_ITEMS_CACHE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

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
    const cappedEntry = Array.isArray(entry.items)
      ? {
          ...entry,
          items: entry.items.slice(0, GALLERY_ITEMS_CACHE_MAX_ITEMS),
          updatedAt: Date.now(),
        }
      : { ...entry, updatedAt: Date.now() };
    root[key] = cappedEntry;
    const keep = Object.entries(root)
      .sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0))
      .slice(0, GALLERY_ITEMS_CACHE_MAX_FOLDERS);

    while (keep.length > 0) {
      try {
        store.setItem(
          GALLERY_ITEMS_CACHE_KEY,
          JSON.stringify(Object.fromEntries(keep)),
        );
        return;
      } catch (err) {
        if (err?.name !== 'QuotaExceededError' && keep.length === 1) {
          return;
        }
        // Вытесняем самую старую папку (кроме текущей, если есть другие)
        if (keep.length > 1) {
          let evictIdx = keep.length - 1;
          if (keep[evictIdx][0] === key) {
            evictIdx -= 1;
          }
          keep.splice(evictIdx, 1);
          continue;
        }
        // Даже одна папка не помещается — аккуратно урезаем число элементов
        const onlyEntry = keep[0][1];
        if (Array.isArray(onlyEntry?.items) && onlyEntry.items.length > 20) {
          keep[0] = [
            keep[0][0],
            {
              ...onlyEntry,
              items: onlyEntry.items.slice(
                0,
                Math.floor(onlyEntry.items.length / 2),
              ),
            },
          ];
          continue;
        }
        return;
      }
    }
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
