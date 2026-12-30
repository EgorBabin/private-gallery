import { useSyncExternalStore } from 'react';

export const ON_THIS_DAY_STORAGE_KEY = 'pg_memories_on_this_day';
export const MEMORIES_PREFS_EVENT = 'pg:memories-prefs-change';
export const YEAR_REVIEW_DISMISSED_PREFIX = 'pg_year_review_dismissed_';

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

function parseEnabledFlag(raw) {
  if (raw === null || raw === undefined) return true;
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === '0' || normalized === 'false') {
    return false;
  }
  return true;
}

function normalizeYear(year) {
  const num = Number(year);
  if (!Number.isInteger(num) || num < 1900 || num > 9999) {
    return null;
  }
  return num;
}

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function toValidDate(input) {
  if (input instanceof Date) {
    return Number.isNaN(input.getTime()) ? null : input;
  }
  if (input === undefined) {
    return new Date();
  }
  if (typeof input === 'string') {
    const match = DATE_ONLY_RE.exec(input.trim());
    if (match) {
      const year = Number(match[1]);
      const month = Number(match[2]);
      const day = Number(match[3]);
      if (month < 1 || month > 12 || day < 1 || day > 31) {
        return null;
      }
      const localDate = new Date(year, month - 1, day);
      if (
        localDate.getFullYear() !== year ||
        localDate.getMonth() !== month - 1 ||
        localDate.getDate() !== day
      ) {
        return null;
      }
      return localDate;
    }
  }
  const parsed = new Date(input);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

let cachedOnThisDayEnabled = (() => {
  const store = getDefaultStorage();
  if (!store) return true;
  try {
    return parseEnabledFlag(store.getItem(ON_THIS_DAY_STORAGE_KEY));
  } catch {
    return true;
  }
})();

function notifyListeners() {
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {
      // ignore individual subscriber errors
    }
  }
}

function dispatchPrefsChangeEvent(detail) {
  if (
    typeof window === 'undefined' ||
    typeof window.dispatchEvent !== 'function'
  ) {
    return;
  }
  try {
    if (typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(MEMORIES_PREFS_EVENT, { detail }));
    } else if (typeof Event === 'function') {
      window.dispatchEvent(new Event(MEMORIES_PREFS_EVENT));
    }
  } catch {
    // ignore event dispatch errors in restricted environments
  }
}

if (
  typeof window !== 'undefined' &&
  typeof window.addEventListener === 'function'
) {
  window.addEventListener('storage', (event) => {
    if (
      event.key === ON_THIS_DAY_STORAGE_KEY ||
      (typeof event.key === 'string' &&
        event.key.startsWith(YEAR_REVIEW_DISMISSED_PREFIX))
    ) {
      if (event.key === ON_THIS_DAY_STORAGE_KEY) {
        cachedOnThisDayEnabled = parseEnabledFlag(event.newValue);
      }
      notifyListeners();
    }
  });

  window.addEventListener(MEMORIES_PREFS_EVENT, (event) => {
    if (event?.detail && typeof event.detail.onThisDayEnabled === 'boolean') {
      cachedOnThisDayEnabled = event.detail.onThisDayEnabled;
    } else {
      const store = getDefaultStorage();
      if (store) {
        try {
          cachedOnThisDayEnabled = parseEnabledFlag(
            store.getItem(ON_THIS_DAY_STORAGE_KEY),
          );
        } catch {
          // keep cached value
        }
      }
    }
    notifyListeners();
  });
}

export function getOnThisDayEnabled(storage) {
  const store = storage ?? getDefaultStorage();
  if (!store) {
    return cachedOnThisDayEnabled;
  }
  try {
    const val = parseEnabledFlag(store.getItem(ON_THIS_DAY_STORAGE_KEY));
    if (!storage) {
      cachedOnThisDayEnabled = val;
    }
    return val;
  } catch {
    return storage ? true : cachedOnThisDayEnabled;
  }
}

export function setOnThisDayEnabled(enabled, storage) {
  const next = Boolean(enabled);
  const store = storage ?? getDefaultStorage();
  try {
    store?.setItem(ON_THIS_DAY_STORAGE_KEY, next ? '1' : '0');
  } catch {
    // ignore storage quota/privacy mode errors
  }
  if (!storage) {
    cachedOnThisDayEnabled = next;
    notifyListeners();
    dispatchPrefsChangeEvent({ onThisDayEnabled: next });
  }
  return next;
}

function subscribeOnThisDay(listener) {
  if (typeof listener !== 'function') {
    return () => {};
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getOnThisDaySnapshot() {
  return getOnThisDayEnabled();
}

function getOnThisDayServerSnapshot() {
  return true;
}

export function useOnThisDayEnabled() {
  const enabled = useSyncExternalStore(
    subscribeOnThisDay,
    getOnThisDaySnapshot,
    getOnThisDayServerSnapshot,
  );
  return [enabled, setOnThisDayEnabled];
}

/**
 * Returns true ONLY from Dec 15 through Jan 15 inclusive.
 */
export function isYearReviewSeason(date = new Date()) {
  const d = toValidDate(date);
  if (!d) return false;
  const month = d.getMonth() + 1;
  const day = d.getDate();
  return (month === 12 && day >= 15) || (month === 1 && day <= 15);
}

/**
 * Returns `year` in Dec, `year - 1` in Jan (and `year - 1` outside season).
 */
export function getSeasonalReviewYear(date = new Date()) {
  const d = toValidDate(date) ?? new Date();
  const year = d.getFullYear();
  const month = d.getMonth() + 1;
  return month === 12 ? year : year - 1;
}

export function isYearReviewDismissed(year, storage) {
  const cleanYear = normalizeYear(year);
  if (cleanYear === null) return false;
  const store = storage ?? getDefaultStorage();
  if (!store) return false;
  try {
    const raw = store.getItem(`${YEAR_REVIEW_DISMISSED_PREFIX}${cleanYear}`);
    if (raw === null || raw === undefined) return false;
    const normalized = String(raw).trim().toLowerCase();
    return normalized === '1' || normalized === 'true';
  } catch {
    return false;
  }
}

export function dismissYearReview(year, storage) {
  const cleanYear = normalizeYear(year);
  if (cleanYear === null) return false;
  const store = storage ?? getDefaultStorage();
  try {
    store?.setItem(`${YEAR_REVIEW_DISMISSED_PREFIX}${cleanYear}`, '1');
  } catch {
    // ignore storage errors
  }
  if (!storage) {
    notifyListeners();
    dispatchPrefsChangeEvent({ dismissedYear: cleanYear });
  }
  return true;
}
