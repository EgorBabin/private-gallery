import { useSyncExternalStore } from 'react';

export const NETWORK_RESTORED_EVENT = 'pg:network-restored';
export const OFFLINE_DEBOUNCE_MS = 350;

const listeners = new Set();

function readNavigatorOnline() {
  try {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return false;
    }
  } catch {
    // ignore navigator access errors
  }
  return true;
}

let currentOnline = readNavigatorOnline();
let offlineTimer = null;
let restoredTimer = null;
let initialized = false;

function notifyListeners() {
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {
      // ignore individual subscriber errors
    }
  }
}

function dispatchNetworkRestored() {
  if (
    typeof window === 'undefined' ||
    typeof window.dispatchEvent !== 'function'
  ) {
    return;
  }
  try {
    window.dispatchEvent(new CustomEvent(NETWORK_RESTORED_EVENT));
  } catch {
    try {
      window.dispatchEvent(new Event(NETWORK_RESTORED_EVENT));
    } catch {
      // ignore event dispatch errors
    }
  }
}

function cancelPendingNetworkRestored() {
  if (restoredTimer !== null) {
    clearTimeout(restoredTimer);
    restoredTimer = null;
  }
}

function scheduleNetworkRestored() {
  cancelPendingNetworkRestored();
  // Defer past the current synchronous tick so React flushes useSyncExternalStore
  // (updating isOnline / isOnlineRef) before pg:network-restored listeners run.
  restoredTimer = setTimeout(() => {
    restoredTimer = null;
    if (!currentOnline) {
      return;
    }
    dispatchNetworkRestored();
  }, 0);
}

function setOnlineImmediate({ emitRestored = true } = {}) {
  if (offlineTimer !== null) {
    clearTimeout(offlineTimer);
    offlineTimer = null;
  }
  const wasOffline = !currentOnline;
  if (wasOffline) {
    currentOnline = true;
    notifyListeners();
  }
  if (emitRestored && wasOffline) {
    scheduleNetworkRestored();
  }
}

function scheduleOffline() {
  if (!currentOnline || offlineTimer !== null) {
    return;
  }
  offlineTimer = setTimeout(() => {
    offlineTimer = null;
    if (readNavigatorOnline()) {
      return;
    }
    if (currentOnline) {
      cancelPendingNetworkRestored();
      currentOnline = false;
      notifyListeners();
    }
  }, OFFLINE_DEBOUNCE_MS);
}

function ensureGlobalListeners() {
  if (initialized || typeof window === 'undefined') {
    return;
  }
  initialized = true;
  currentOnline = readNavigatorOnline();

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('online', () => {
      setOnlineImmediate({ emitRestored: true });
    });
    window.addEventListener('offline', () => {
      scheduleOffline();
    });
  }
}

if (typeof window !== 'undefined') {
  ensureGlobalListeners();
}

export function getOnlineStatus() {
  ensureGlobalListeners();
  return currentOnline;
}

export function markNetworkRestored() {
  ensureGlobalListeners();
  const wasOffline = !currentOnline;
  if (offlineTimer !== null) {
    clearTimeout(offlineTimer);
    offlineTimer = null;
  }
  if (wasOffline) {
    currentOnline = true;
    notifyListeners();
  }
  scheduleNetworkRestored();
}

function subscribe(listener) {
  ensureGlobalListeners();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot() {
  ensureGlobalListeners();
  return currentOnline;
}

export function useOnlineStatus() {
  const isOnline = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return { isOnline };
}
