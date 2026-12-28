import {
  GALLERY_ITEMS_CACHE_MAX_AGE_MS,
  getGalleryCacheEpoch,
} from '@/utils/galleryCache';
import { subscribeAuthCleared } from '@/utils/offlinePreviewCache';

const MAX_MEMORY_FOLDERS = 8;
const prefetchMap = new Map();

function normalizeFolderKey(folderPath) {
  return String(folderPath || '')
    .trim()
    .replace(/^\/+|\/+$/g, '');
}

export function clearMemoryFolderPrefetch() {
  prefetchMap.clear();
}

export function invalidateMemoryFolderPrefetch(folderPath) {
  const key = normalizeFolderKey(folderPath);
  if (!key) {
    prefetchMap.clear();
    return;
  }
  prefetchMap.delete(key);
}

export function readMemoryFolderPrefetch(folderPath) {
  const key = normalizeFolderKey(folderPath);
  if (!key) return null;
  const entry = prefetchMap.get(key);
  if (!entry) return null;
  if (
    entry.epoch !== getGalleryCacheEpoch() ||
    Date.now() - entry.updatedAt > GALLERY_ITEMS_CACHE_MAX_AGE_MS
  ) {
    prefetchMap.delete(key);
    return null;
  }
  return entry;
}

export function writeMemoryFolderPrefetch(
  folderPath,
  entry,
  { expectedEpoch } = {},
) {
  const key = normalizeFolderKey(folderPath);
  if (!key || !entry || !Array.isArray(entry.items)) return;
  const currentEpoch = getGalleryCacheEpoch();
  if (expectedEpoch !== undefined && expectedEpoch !== currentEpoch) {
    return;
  }
  prefetchMap.delete(key);
  prefetchMap.set(key, {
    ...entry,
    epoch: currentEpoch,
    updatedAt: Date.now(),
  });
  while (prefetchMap.size > MAX_MEMORY_FOLDERS) {
    const oldestKey = prefetchMap.keys().next().value;
    prefetchMap.delete(oldestKey);
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('gallery:logout', clearMemoryFolderPrefetch);
  window.addEventListener('gallery:unauthorized', clearMemoryFolderPrefetch);
  subscribeAuthCleared(clearMemoryFolderPrefetch);
}
