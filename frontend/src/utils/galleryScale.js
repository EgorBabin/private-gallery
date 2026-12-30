import { useSyncExternalStore } from 'react';

export const GALLERY_SCALE_STORAGE_KEY = 'pg_gallery_scale';
export const GALLERY_SCALES = ['compact', 'normal', 'large'];
export const DEFAULT_GALLERY_SCALE = 'normal';

const MASONRY_BREAKPOINTS = {
  compact: {
    columns: [
      [1200, 8],
      [980, 6],
      [760, 5],
      [0, 4],
    ],
    gutters: [
      [980, 6],
      [760, 4],
      [0, 3],
    ],
  },
  normal: {
    columns: [
      [1200, 6],
      [980, 5],
      [760, 4],
      [0, 3],
    ],
    gutters: [
      [980, 7],
      [760, 5],
      [0, 3],
    ],
  },
  large: {
    columns: [
      [1200, 4],
      [980, 3],
      [640, 2],
      [0, 1],
    ],
    gutters: [
      [980, 10],
      [640, 8],
      [0, 6],
    ],
  },
};

const listeners = new Set();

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

export function normalizeGalleryScale(value) {
  const clean = String(value ?? '')
    .trim()
    .toLowerCase();
  return GALLERY_SCALES.includes(clean) ? clean : DEFAULT_GALLERY_SCALE;
}

function readStoredScale(storage) {
  const store = storage ?? getDefaultStorage();
  if (!store) return DEFAULT_GALLERY_SCALE;
  try {
    return normalizeGalleryScale(store.getItem(GALLERY_SCALE_STORAGE_KEY));
  } catch {
    return DEFAULT_GALLERY_SCALE;
  }
}

function syncDocumentUiScale(scale) {
  if (typeof document === 'undefined' || !document.documentElement) {
    return;
  }
  try {
    document.documentElement.dataset.uiScale = normalizeGalleryScale(scale);
  } catch {
    // ignore DOM sync errors
  }
}

let currentScale = readStoredScale();
syncDocumentUiScale(currentScale);

function notifyListeners() {
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {
      // ignore individual subscriber errors
    }
  }
}

if (
  typeof window !== 'undefined' &&
  typeof window.addEventListener === 'function'
) {
  window.addEventListener('storage', (event) => {
    if (event.key !== GALLERY_SCALE_STORAGE_KEY) return;
    const next = normalizeGalleryScale(event.newValue);
    if (next === currentScale) return;
    currentScale = next;
    syncDocumentUiScale(next);
    notifyListeners();
  });
}

export function getGalleryScale(storage) {
  if (storage) {
    return readStoredScale(storage);
  }
  return currentScale;
}

export function setGalleryScale(scale, storage) {
  const next = normalizeGalleryScale(scale);
  const store = storage ?? getDefaultStorage();
  try {
    store?.setItem(GALLERY_SCALE_STORAGE_KEY, next);
  } catch {
    // ignore storage failures
  }
  if (!storage) {
    syncDocumentUiScale(next);
    if (next !== currentScale) {
      currentScale = next;
      notifyListeners();
    }
  }
  return next;
}

function subscribe(listener) {
  if (typeof listener !== 'function') {
    return () => {};
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot() {
  return currentScale;
}

export function useGalleryScale() {
  const scale = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return [scale, setGalleryScale];
}

export function getMasonryBreakpoints(scale) {
  const safe = normalizeGalleryScale(scale);
  const preset = MASONRY_BREAKPOINTS[safe] || MASONRY_BREAKPOINTS.normal;
  return {
    columns: preset.columns.map(([minWidth, cols]) => [minWidth, cols]),
    gutters: preset.gutters.map(([minWidth, px]) => [minWidth, px]),
  };
}
