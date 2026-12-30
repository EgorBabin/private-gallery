import { useCallback, useSyncExternalStore } from 'react';
import {
  isIosDevice,
  isStandaloneDisplayMode,
} from '../utils/pushNotifications.js';

export const INSTALL_DISMISSED_STORAGE_KEY = 'pg_install_dismissed';

const listeners = new Set();

function readDismissedFlag(storage) {
  try {
    const store =
      storage ??
      (typeof window !== 'undefined' && window.localStorage
        ? window.localStorage
        : null);
    if (!store) return false;
    return store.getItem(INSTALL_DISMISSED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function detectInstallPlatform({
  navImpl,
  winImpl,
  canPromptNative = false,
} = {}) {
  const nav = navImpl ?? (typeof navigator !== 'undefined' ? navigator : null);
  const ua = String(nav?.userAgent || '');
  const isIos = isIosDevice(nav);
  const isFirefox = /Firefox/i.test(ua);
  const isAndroid = /Android/i.test(ua);
  const isFirefoxAndroid = !isIos && isFirefox && isAndroid;
  const isFirefoxDesktop =
    !isIos && isFirefox && !isAndroid && !/Mobile|Tablet/i.test(ua);
  const isSafariMac =
    !isIos &&
    /Macintosh|Mac OS X/i.test(ua) &&
    /Safari/i.test(ua) &&
    !/Chrome|Chromium|CriOS|Edg|OPR|Opera|Firefox|FxiOS|Vivaldi|Brave/i.test(
      ua,
    );

  const isStandalone = isStandaloneDisplayMode(winImpl, nav);
  const nativeReady = Boolean(canPromptNative) && !isStandalone;

  let installPlatform = 'manual';
  if (nativeReady) {
    installPlatform = 'native';
  } else if (isIos) {
    installPlatform = 'ios';
  } else if (isFirefoxAndroid) {
    installPlatform = 'firefox-android';
  } else if (isFirefoxDesktop) {
    installPlatform = 'firefox-desktop';
  } else if (isSafariMac) {
    installPlatform = 'safari-mac';
  }

  return {
    isStandalone,
    isIos,
    isFirefoxAndroid,
    isFirefoxDesktop,
    isSafariMac,
    canPromptNative: nativeReady,
    installPlatform,
  };
}

let deferredPromptEvent = null;
let installedInSession = false;
let initialized = false;
let snapshot = buildSnapshot();

function buildSnapshot() {
  const detected = detectInstallPlatform({
    canPromptNative: Boolean(deferredPromptEvent) && !installedInSession,
  });
  const isStandalone = installedInSession || detected.isStandalone;
  const dismissed = readDismissedFlag();
  const canPromptNative = detected.canPromptNative && !isStandalone;
  const shouldShowBanner =
    !isStandalone &&
    !dismissed &&
    (canPromptNative ||
      detected.isIos ||
      detected.isFirefoxAndroid ||
      detected.isSafariMac);
  const canShowMenuItem = !isStandalone;

  return {
    isStandalone,
    isIos: detected.isIos,
    isFirefoxAndroid: detected.isFirefoxAndroid,
    isFirefoxDesktop: detected.isFirefoxDesktop,
    isSafariMac: detected.isSafariMac,
    installPlatform: canPromptNative
      ? 'native'
      : detected.installPlatform === 'native'
        ? 'manual'
        : detected.installPlatform,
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
    next.isFirefoxAndroid === snapshot.isFirefoxAndroid &&
    next.isFirefoxDesktop === snapshot.isFirefoxDesktop &&
    next.isSafariMac === snapshot.isSafariMac &&
    next.installPlatform === snapshot.installPlatform &&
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
    isFirefoxAndroid: state.isFirefoxAndroid,
    isFirefoxDesktop: state.isFirefoxDesktop,
    isSafariMac: state.isSafariMac,
    installPlatform: state.installPlatform,
    canPromptNative: state.canPromptNative,
    shouldShowBanner: state.shouldShowBanner,
    canShowMenuItem: state.canShowMenuItem,
    promptInstall,
    dismissBannerPermanently,
  };
}
