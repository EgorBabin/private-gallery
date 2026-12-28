import { useCallback, useSyncExternalStore } from 'react';
import {
  isIosDevice,
  isStandaloneDisplayMode,
} from '@/utils/pushNotifications';

export const INSTALL_DISMISSED_STORAGE_KEY = 'pg_install_dismissed';

const listeners = new Set();

function readDismissedFlag() {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    return window.localStorage.getItem(INSTALL_DISMISSED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

let deferredPromptEvent = null;
let installedInSession = false;
let initialized = false;
let snapshot = buildSnapshot();

function buildSnapshot() {
  const isStandalone = installedInSession || isStandaloneDisplayMode();
  const isIos = isIosDevice();
  const dismissed = readDismissedFlag();
  const canPromptNative = Boolean(deferredPromptEvent) && !isStandalone;
  const shouldShowBanner =
    !isStandalone && !dismissed && (canPromptNative || isIos);
  const canShowMenuItem = !isStandalone && (canPromptNative || isIos);
  return {
    isStandalone,
    isIos,
    canPromptNative,
    shouldShowBanner,
    canShowMenuItem,
    dismissed,
  };
}

function updateSnapshot() {
  const next = buildSnapshot();
  if (
    next.isStandalone === snapshot.isStandalone &&
    next.isIos === snapshot.isIos &&
    next.canPromptNative === snapshot.canPromptNative &&
    next.shouldShowBanner === snapshot.shouldShowBanner &&
    next.canShowMenuItem === snapshot.canShowMenuItem &&
    next.dismissed === snapshot.dismissed
  ) {
    return;
  }
  snapshot = next;
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {
      // ignore subscriber errors
    }
  }
}

function ensureGlobalListeners() {
  if (initialized || typeof window === 'undefined') {
    return;
  }
  initialized = true;
  snapshot = buildSnapshot();

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredPromptEvent = event;
    updateSnapshot();
  });

  window.addEventListener('appinstalled', () => {
    deferredPromptEvent = null;
    installedInSession = true;
    updateSnapshot();
  });

  try {
    const mql = window.matchMedia?.('(display-mode: standalone)');
    if (mql) {
      const onChange = () => updateSnapshot();
      if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', onChange);
      } else if (typeof mql.addListener === 'function') {
        mql.addListener(onChange);
      }
    }
  } catch {
    // ignore matchMedia errors
  }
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
  return snapshot;
}

if (typeof window !== 'undefined') {
  ensureGlobalListeners();
}

export function useInstallPrompt() {
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const dismissBannerPermanently = useCallback(() => {
    try {
      window.localStorage?.setItem(INSTALL_DISMISSED_STORAGE_KEY, '1');
    } catch {
      // ignore storage errors
    }
    updateSnapshot();
  }, []);

  const promptInstall = useCallback(async () => {
    const promptEvent = deferredPromptEvent;
    if (!promptEvent || typeof promptEvent.prompt !== 'function') {
      return { outcome: 'unavailable' };
    }
    deferredPromptEvent = null;
    updateSnapshot();
    try {
      await promptEvent.prompt();
      const choice = await promptEvent.userChoice;
      const outcome = choice?.outcome || 'dismissed';
      if (outcome === 'accepted') {
        installedInSession = true;
      }
      updateSnapshot();
      return { outcome };
    } catch {
      updateSnapshot();
      return { outcome: 'dismissed' };
    }
  }, []);

  return {
    isStandalone: state.isStandalone,
    isIos: state.isIos,
    canPromptNative: state.canPromptNative,
    shouldShowBanner: state.shouldShowBanner,
    canShowMenuItem: state.canShowMenuItem,
    promptInstall,
    dismissBannerPermanently,
  };
}
