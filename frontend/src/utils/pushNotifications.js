import { t } from '../i18n/index.js';
import {
  normalizeServerErrorMessage,
  parseRetryAfterSeconds,
} from './apiResponse.js';
import { getCsrfToken, isInvalidCsrfResponse } from './csrfToken.js';
import { registerServiceWorker } from './offlinePreviewCache.js';

const PUSH_CONFIG_API = '/api/push/config';
const PUSH_PREFERENCES_API = '/api/push/preferences';
const PUSH_SUBSCRIBE_API = '/api/push/subscribe';
const PUSH_TEST_API = '/api/push/test';
const BASE64URL_RE = /^[A-Za-z0-9\-_]+=*$/;

export const DEFAULT_PUSH_PREFERENCES = Object.freeze({
  newMedia: true,
  guestDrops: true,
  ownUploadsDone: true,
  captions: false,
});

const PUSH_PREFERENCE_KEYS = Object.freeze([
  'newMedia',
  'guestDrops',
  'ownUploadsDone',
  'captions',
]);

let cachedPushState = {
  loaded: false,
  enabled: false,
  publicKey: null,
  subscribedEndpoints: null,
  preferences: { ...DEFAULT_PUSH_PREFERENCES },
};
let preferencesMutationSeq = 0;
let lastPrefWriteSeq = 0;
let inflightPrefMutations = 0;

export function normalizePushPreferences(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    newMedia:
      typeof src.newMedia === 'boolean'
        ? src.newMedia
        : DEFAULT_PUSH_PREFERENCES.newMedia,
    guestDrops:
      typeof src.guestDrops === 'boolean'
        ? src.guestDrops
        : DEFAULT_PUSH_PREFERENCES.guestDrops,
    ownUploadsDone:
      typeof src.ownUploadsDone === 'boolean'
        ? src.ownUploadsDone
        : DEFAULT_PUSH_PREFERENCES.ownUploadsDone,
    captions:
      typeof src.captions === 'boolean'
        ? src.captions
        : DEFAULT_PUSH_PREFERENCES.captions,
  };
}

export function getVisiblePushPreferenceKeys(canEdit = false) {
  return canEdit
    ? ['newMedia', 'guestDrops', 'ownUploadsDone', 'captions']
    : ['newMedia', 'guestDrops', 'captions'];
}

export function areAllPushCategoriesMuted(preferences, canEdit = false) {
  const normalized = normalizePushPreferences(preferences);
  return getVisiblePushPreferenceKeys(canEdit).every(
    (key) => normalized[key] === false,
  );
}

export function getCachedPushState() {
  return {
    enabled: cachedPushState.enabled,
    publicKey: cachedPushState.publicKey,
    subscribedEndpoints: Array.isArray(cachedPushState.subscribedEndpoints)
      ? [...cachedPushState.subscribedEndpoints]
      : null,
    preferences: normalizePushPreferences(cachedPushState.preferences),
  };
}

function validatePreferencePatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, patch: null };
  }
  const entries = Object.entries(patch);
  if (entries.length === 0) {
    return { ok: false, patch: null };
  }
  const clean = {};
  for (const [key, value] of entries) {
    if (!PUSH_PREFERENCE_KEYS.includes(key) || typeof value !== 'boolean') {
      return { ok: false, patch: null };
    }
    clean[key] = value;
  }
  return { ok: true, patch: clean };
}

function extractSubscribePreferences(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const clean = {};
  for (const key of PUSH_PREFERENCE_KEYS) {
    if (typeof raw[key] === 'boolean') {
      clean[key] = raw[key];
    }
  }
  if (Object.keys(clean).length === 0) {
    return null;
  }
  return normalizePushPreferences(clean);
}

async function fallbackMutatingFetch(url, init = {}) {
  const sendWithToken = (csrfToken) => {
    const headers = new Headers(init.headers || undefined);
    headers.set('X-CSRF-Token', csrfToken);
    return fetch(url, {
      credentials: 'include',
      ...init,
      headers,
    });
  };

  const token = await getCsrfToken();
  const res = await sendWithToken(token);
  if (res.status === 403) {
    let data = null;
    try {
      const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
      if (ct.includes('application/json') && typeof res.clone === 'function') {
        data = await res.clone().json();
      }
    } catch {
      data = null;
    }
    if (isInvalidCsrfResponse(res.status, data)) {
      const refreshedToken = await getCsrfToken({
        forceRefresh: true,
        failedToken: token,
      });
      return sendWithToken(refreshedToken);
    }
  }
  return res;
}

export function urlBase64ToUint8Array(base64String) {
  const trimmed = String(base64String || '').trim();
  if (!trimmed || !BASE64URL_RE.test(trimmed)) {
    throw new Error(t('errors.pushInvalidVapidFormat'));
  }
  const padding = '='.repeat((4 - (trimmed.length % 4)) % 4);
  const base64 = (trimmed + padding).replace(/-/g, '+').replace(/_/g, '/');

  let rawData;
  if (typeof atob === 'function') {
    rawData = atob(base64);
  } else if (typeof globalThis.Buffer !== 'undefined') {
    rawData = globalThis.Buffer.from(base64, 'base64').toString('binary');
  } else {
    throw new Error(t('errors.pushBase64Unavailable'));
  }

  const output = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i += 1) {
    output[i] = rawData.charCodeAt(i);
  }
  return output;
}

export function isIosDevice(navImpl) {
  const nav = navImpl ?? (typeof navigator !== 'undefined' ? navigator : null);
  if (!nav) return false;
  const ua = String(nav.userAgent || '');
  if (/iPad|iPhone|iPod/i.test(ua)) {
    return true;
  }
  return nav.platform === 'MacIntel' && Number(nav.maxTouchPoints) > 1;
}

export function isStandaloneDisplayMode(winImpl, navImpl) {
  const win = winImpl ?? (typeof window !== 'undefined' ? window : null);
  const nav = navImpl ?? (typeof navigator !== 'undefined' ? navigator : null);
  if (nav?.standalone === true) {
    return true;
  }
  try {
    if (win?.matchMedia?.('(display-mode: standalone)')?.matches) {
      return true;
    }
  } catch {
    // ignore matchMedia failures
  }
  return false;
}

function isBrowserPushSupported() {
  return (
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

function keysEqual(a, b) {
  if (!a || !b) return false;
  const bytesA = a instanceof Uint8Array ? a : new Uint8Array(a);
  const bytesB = b instanceof Uint8Array ? b : new Uint8Array(b);
  if (bytesA.length !== bytesB.length) return false;
  for (let i = 0; i < bytesA.length; i += 1) {
    if (bytesA[i] !== bytesB[i]) return false;
  }
  return true;
}

export async function fetchPushConfig(fetchImpl = fetch) {
  const startPrefSeq = preferencesMutationSeq;
  try {
    const res = await fetchImpl(PUSH_CONFIG_API, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      const status = Number(res.status) || 0;
      const isTransientError = status === 0 || status >= 500 || status === 429;
      return {
        ok: false,
        networkError: isTransientError,
        status,
        enabled: isTransientError ? cachedPushState.enabled : false,
        publicKey: isTransientError ? cachedPushState.publicKey : null,
        subscribedEndpoints:
          isTransientError && Array.isArray(cachedPushState.subscribedEndpoints)
            ? [...cachedPushState.subscribedEndpoints]
            : null,
        preferences: normalizePushPreferences(cachedPushState.preferences),
      };
    }
    const data = typeof res.json === 'function' ? await res.json() : {};
    const publicKey =
      typeof data?.publicKey === 'string' && data.publicKey.trim()
        ? data.publicKey.trim()
        : null;
    const enabled = Boolean(data?.enabled && publicKey);
    const subscribedEndpoints = Array.isArray(data?.subscribedEndpoints)
      ? data.subscribedEndpoints.filter((item) => typeof item === 'string')
      : null;
    const serverPreferences = normalizePushPreferences(
      data?.preferences ?? data?.payload?.preferences,
    );
    const stalePreferences =
      inflightPrefMutations > 0 || preferencesMutationSeq !== startPrefSeq;
    const effectivePreferences = stalePreferences
      ? normalizePushPreferences(cachedPushState.preferences)
      : serverPreferences;
    cachedPushState = {
      loaded: true,
      enabled,
      publicKey,
      subscribedEndpoints,
      preferences: effectivePreferences,
    };
    return {
      ok: true,
      networkError: false,
      status: Number(res.status) || 200,
      enabled,
      publicKey,
      subscribedEndpoints,
      preferences: { ...effectivePreferences },
    };
  } catch {
    return {
      ok: false,
      networkError: true,
      status: 0,
      enabled: cachedPushState.enabled,
      publicKey: cachedPushState.publicKey,
      subscribedEndpoints: Array.isArray(cachedPushState.subscribedEndpoints)
        ? [...cachedPushState.subscribedEndpoints]
        : null,
      preferences: normalizePushPreferences(cachedPushState.preferences),
    };
  }
}

export async function updatePushPreferences(csrfFetch, patch) {
  const checked = validatePreferencePatch(patch);
  if (!checked.ok) {
    return {
      ok: false,
      preferences: normalizePushPreferences(cachedPushState.preferences),
      error: t('push.prefSaveError'),
    };
  }

  const doFetch =
    typeof csrfFetch === 'function' ? csrfFetch : fallbackMutatingFetch;
  const reqSeq = ++preferencesMutationSeq;
  inflightPrefMutations += 1;

  try {
    const res = await doFetch(PUSH_PREFERENCES_API, {
      method: 'PUT',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(checked.patch),
    });

    let data = null;
    try {
      data = typeof res.json === 'function' ? await res.json() : null;
    } catch {
      data = null;
    }

    const status = Number(res.status) || 0;
    if (!res.ok) {
      const retryAfterSec = parseRetryAfterSeconds(res);
      let error;
      if (status === 401) {
        error = t('errors.sessionExpired');
      } else if (
        status === 429 ||
        status === 408 ||
        status === 502 ||
        status === 503 ||
        status === 504 ||
        data?.code
      ) {
        error = normalizeServerErrorMessage('', status, {
          code: data?.code,
          retryAfterSec,
          fallback: t('push.prefSaveError'),
        });
      } else {
        error = t('push.prefSaveError');
      }
      return {
        ok: false,
        preferences: normalizePushPreferences(cachedPushState.preferences),
        error,
      };
    }

    const rawPreferences = data?.preferences ?? data?.payload?.preferences;
    const nextPreferences =
      rawPreferences && typeof rawPreferences === 'object'
        ? normalizePushPreferences(rawPreferences)
        : normalizePushPreferences({
            ...cachedPushState.preferences,
            ...checked.patch,
          });
    if (reqSeq >= lastPrefWriteSeq) {
      lastPrefWriteSeq = reqSeq;
      cachedPushState = {
        ...cachedPushState,
        preferences: nextPreferences,
      };
    }

    return {
      ok: true,
      preferences: normalizePushPreferences(cachedPushState.preferences),
      error: null,
    };
  } catch {
    return {
      ok: false,
      preferences: normalizePushPreferences(cachedPushState.preferences),
      error: t('errors.noServerConnection'),
    };
  } finally {
    inflightPrefMutations = Math.max(0, inflightPrefMutations - 1);
  }
}

async function getSwRegistration() {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }
  try {
    const existing =
      (await navigator.serviceWorker.getRegistration('/')) ||
      (await navigator.serviceWorker.getRegistration());
    if (existing) return existing;
  } catch {
    // fall through
  }
  try {
    const registered = await registerServiceWorker();
    if (registered) return registered;
  } catch {
    // fall through
  }
  try {
    return await navigator.serviceWorker.ready;
  } catch {
    return null;
  }
}

export async function getPushState({ fetchImpl = fetch } = {}) {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return {
      supported: false,
      serverEnabled: false,
      networkError: false,
      requiresIosInstall: false,
      permission: 'unsupported',
      subscribed: false,
      endpoint: null,
      publicKey: null,
      preferences: normalizePushPreferences(cachedPushState.preferences),
    };
  }

  const ios = isIosDevice();
  const standalone = isStandaloneDisplayMode();
  const requiresIosInstall = ios && !standalone;

  if (requiresIosInstall) {
    const cfg = await fetchPushConfig(fetchImpl);
    const serverEnabled = cfg.networkError
      ? cachedPushState.loaded
        ? cachedPushState.enabled
        : true
      : cfg.enabled;
    return {
      supported: false,
      serverEnabled,
      networkError: Boolean(cfg.networkError),
      requiresIosInstall: true,
      permission:
        typeof Notification !== 'undefined'
          ? Notification.permission
          : 'default',
      subscribed: false,
      endpoint: null,
      publicKey: cfg.publicKey,
      preferences: cfg.preferences,
    };
  }

  const browserSupported = isBrowserPushSupported();
  if (!browserSupported) {
    return {
      supported: false,
      serverEnabled: false,
      networkError: false,
      requiresIosInstall: false,
      permission: 'unsupported',
      subscribed: false,
      endpoint: null,
      publicKey: null,
      preferences: normalizePushPreferences(cachedPushState.preferences),
    };
  }

  const permission = Notification.permission || 'default';
  const cfg = await fetchPushConfig(fetchImpl);

  let endpoint = null;
  try {
    const reg =
      (await navigator.serviceWorker.getRegistration('/')) ||
      (await navigator.serviceWorker.getRegistration());
    const sub = await reg?.pushManager?.getSubscription();
    endpoint = sub?.endpoint || null;
  } catch {
    endpoint = null;
  }

  const serverEnabled = cfg.networkError
    ? cachedPushState.loaded
      ? cachedPushState.enabled
      : true
    : cfg.enabled;

  const subscribed =
    Boolean(endpoint) &&
    permission === 'granted' &&
    serverEnabled &&
    (cfg.subscribedEndpoints === null ||
      cfg.subscribedEndpoints.includes(endpoint));

  return {
    supported: browserSupported && serverEnabled,
    serverEnabled,
    networkError: Boolean(cfg.networkError),
    requiresIosInstall: false,
    permission,
    subscribed,
    endpoint,
    publicKey: cfg.publicKey,
    preferences: cfg.preferences,
  };
}

export async function subscribeToPush(
  csrfFetch,
  { preferences, fetchImpl = fetch } = {},
) {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return {
      ok: false,
      subscribed: false,
      requiresIosInstall: false,
      permission: 'unsupported',
      reason: 'unsupported',
      message: t('errors.pushUnsupported'),
    };
  }

  const ios = isIosDevice();
  const standalone = isStandaloneDisplayMode();
  if (ios && !standalone) {
    return {
      ok: false,
      subscribed: false,
      requiresIosInstall: true,
      permission:
        typeof Notification !== 'undefined'
          ? Notification.permission
          : 'default',
      reason: 'ios_install_required',
      message: t('errors.pushIosInstallRequired'),
    };
  }

  if (!isBrowserPushSupported()) {
    return {
      ok: false,
      subscribed: false,
      requiresIosInstall: false,
      permission: 'unsupported',
      reason: 'unsupported',
      message: t('errors.pushUnsupported'),
    };
  }

  // Strictly synchronous user-gesture call path (iOS Safari 16.4+ & Firefox)
  let permission = Notification.permission;
  if (permission === 'default') {
    try {
      permission = await Notification.requestPermission();
    } catch {
      permission = Notification.permission;
    }
  }

  if (permission !== 'granted') {
    return {
      ok: false,
      subscribed: false,
      requiresIosInstall: false,
      permission,
      reason: permission === 'denied' ? 'denied' : 'dismissed',
      message:
        permission === 'denied'
          ? t('errors.pushPermissionDenied')
          : t('errors.pushPermissionDismissed'),
    };
  }

  const validatedPreferences = extractSubscribePreferences(preferences);
  const doFetch =
    typeof csrfFetch === 'function' ? csrfFetch : fallbackMutatingFetch;
  const cfg = await fetchPushConfig(fetchImpl);
  if (!cfg.ok && cfg.networkError) {
    return {
      ok: false,
      subscribed: false,
      requiresIosInstall: false,
      permission,
      reason: 'network_error',
      message: t('errors.noServerConnection'),
    };
  }
  if (!cfg.enabled || !cfg.publicKey) {
    return {
      ok: false,
      subscribed: false,
      requiresIosInstall: false,
      permission,
      reason: 'server_disabled',
      message: t('errors.pushServerDisabled'),
    };
  }

  const reg = await getSwRegistration();
  if (!reg?.pushManager) {
    return {
      ok: false,
      subscribed: false,
      requiresIosInstall: false,
      permission,
      reason: 'sw_unavailable',
      message: t('errors.pushSwUnavailable'),
    };
  }

  let applicationServerKey;
  try {
    applicationServerKey = urlBase64ToUint8Array(cfg.publicKey);
  } catch {
    return {
      ok: false,
      subscribed: false,
      requiresIosInstall: false,
      permission,
      reason: 'invalid_vapid_key',
      message: t('errors.pushInvalidVapid'),
    };
  }

  let subscription = null;
  let createdNewSubscription = false;
  try {
    subscription = await reg.pushManager.getSubscription();
    if (
      subscription?.options?.applicationServerKey &&
      !keysEqual(
        subscription.options.applicationServerKey,
        applicationServerKey,
      )
    ) {
      await subscription.unsubscribe().catch(() => {});
      subscription = null;
    }
    if (!subscription) {
      subscription = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey,
      });
      createdNewSubscription = true;
    }
  } catch {
    return {
      ok: false,
      subscribed: false,
      requiresIosInstall: false,
      permission,
      reason: 'subscribe_failed',
      message: t('errors.pushSubscribeFailed'),
    };
  }

  const rollbackSubscription = async () => {
    if (createdNewSubscription && subscription) {
      try {
        await subscription.unsubscribe();
      } catch {
        // ignore rollback failure
      }
    }
  };

  const serialized =
    typeof subscription.toJSON === 'function' ? subscription.toJSON() : null;
  const endpoint = String(
    serialized?.endpoint || subscription.endpoint || '',
  ).trim();
  const p256dh = String(serialized?.keys?.p256dh || '')
    .trim()
    .replace(/=+$/g, '');
  const auth = String(serialized?.keys?.auth || '')
    .trim()
    .replace(/=+$/g, '');

  if (!endpoint || !p256dh || !auth) {
    await rollbackSubscription();
    return {
      ok: false,
      subscribed: false,
      requiresIosInstall: false,
      permission,
      reason: 'invalid_subscription',
      message: t('errors.pushInvalidSubscription'),
    };
  }

  const bodyPayload = {
    endpoint,
    keys: { p256dh, auth },
  };
  if (validatedPreferences) {
    bodyPayload.preferences = validatedPreferences;
  }

  let savedPreferences = validatedPreferences || cfg.preferences;
  try {
    const res = await doFetch(PUSH_SUBSCRIBE_API, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(bodyPayload),
    });
    if (!res.ok) {
      await rollbackSubscription();
      const retryAfterSec = parseRetryAfterSeconds(res);
      let errData = null;
      try {
        errData = typeof res.json === 'function' ? await res.json() : null;
      } catch {
        errData = null;
      }
      const rawServerMsg =
        (typeof errData?.message === 'string' && errData.message.trim()) ||
        (typeof errData?.error === 'string' && errData.error.trim()) ||
        '';
      const serverMsg = normalizeServerErrorMessage(rawServerMsg, res.status, {
        code: errData?.code,
        retryAfterSec,
        fallback: t('errors.pushSaveFailed'),
      });
      return {
        ok: false,
        subscribed: false,
        requiresIosInstall: false,
        permission,
        reason: 'server_error',
        message: serverMsg,
      };
    }

    try {
      const okData = typeof res.json === 'function' ? await res.json() : null;
      const rawOkPrefs = okData?.preferences ?? okData?.payload?.preferences;
      if (rawOkPrefs && typeof rawOkPrefs === 'object') {
        savedPreferences = normalizePushPreferences(rawOkPrefs);
      }
    } catch {
      // ignore optional JSON parse error
    }
  } catch {
    await rollbackSubscription();
    return {
      ok: false,
      subscribed: false,
      requiresIosInstall: false,
      permission,
      reason: 'network_error',
      message: t('errors.noServerConnection'),
    };
  }

  const normalizedSaved = normalizePushPreferences(savedPreferences);
  preferencesMutationSeq += 1;
  lastPrefWriteSeq = preferencesMutationSeq;
  cachedPushState = {
    ...cachedPushState,
    preferences: normalizedSaved,
  };

  return {
    ok: true,
    subscribed: true,
    requiresIosInstall: false,
    permission,
    endpoint,
    preferences: { ...normalizedSaved },
  };
}

export async function unsubscribeFromPush(
  csrfFetch,
  { silent = false, all = false } = {},
) {
  let sub = null;
  let endpoint = null;
  try {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      const reg =
        (await navigator.serviceWorker.getRegistration('/')) ||
        (await navigator.serviceWorker.getRegistration());
      sub = (await reg?.pushManager?.getSubscription()) || null;
      endpoint = sub?.endpoint || null;
    }
  } catch {
    if (!silent) {
      return {
        ok: false,
        subscribed: false,
        message: t('errors.pushBrowserUnsubFailed'),
      };
    }
  }

  const doFetch =
    typeof csrfFetch === 'function' ? csrfFetch : fallbackMutatingFetch;

  if (silent) {
    preferencesMutationSeq += 1;
    lastPrefWriteSeq = preferencesMutationSeq;
    cachedPushState = {
      loaded: false,
      enabled: false,
      publicKey: null,
      subscribedEndpoints: null,
      preferences: { ...DEFAULT_PUSH_PREFERENCES },
    };
    if (sub) {
      try {
        await sub.unsubscribe();
      } catch {
        // ignore local unsubscribe failure during silent logout cleanup
      }
    }
    if (endpoint || all) {
      try {
        await doFetch(PUSH_SUBSCRIBE_API, {
          method: 'DELETE',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(all ? { all: true } : { endpoint }),
        });
      } catch {
        // ignore server failure during silent logout cleanup
      }
    }
    return { ok: true, subscribed: false };
  }

  if (endpoint || all) {
    try {
      const res = await doFetch(PUSH_SUBSCRIBE_API, {
        method: 'DELETE',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(all ? { all: true } : { endpoint }),
      });
      if (!res.ok && res.status !== 404) {
        return {
          ok: false,
          subscribed: Boolean(sub),
          message: t('errors.pushServerUnsubFailed'),
        };
      }
    } catch {
      return {
        ok: false,
        subscribed: Boolean(sub),
        message: t('errors.noServerConnection'),
      };
    }
  }

  if (sub) {
    try {
      await sub.unsubscribe();
    } catch {
      return {
        ok: false,
        subscribed: true,
        message: t('errors.pushBrowserUnsubFailed'),
      };
    }
  }

  return { ok: true, subscribed: false };
}

export async function sendTestPush(csrfFetch, { getSubscription } = {}) {
  let endpoint = null;
  try {
    let sub = null;
    if (typeof getSubscription === 'function') {
      sub = await getSubscription();
    } else if (
      typeof navigator !== 'undefined' &&
      'serviceWorker' in navigator
    ) {
      const reg =
        (await navigator.serviceWorker.getRegistration('/')) ||
        (await navigator.serviceWorker.getRegistration());
      sub = await reg?.pushManager?.getSubscription();
    }
    if (typeof sub?.endpoint === 'string' && sub.endpoint.trim()) {
      endpoint = sub.endpoint.trim();
    }
  } catch {
    endpoint = null;
  }

  if (!endpoint) {
    return {
      ok: false,
      sent: 0,
      expired: 0,
      failed: 0,
      status: 0,
      reason: 'no_local_subscription',
      message: t('account.testPushNoSub'),
    };
  }

  const doFetch =
    typeof csrfFetch === 'function' ? csrfFetch : fallbackMutatingFetch;
  try {
    const res = await doFetch(PUSH_TEST_API, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ endpoint }),
    });

    let data = null;
    try {
      data = typeof res.json === 'function' ? await res.json() : null;
    } catch {
      data = null;
    }

    const sent = Math.max(0, Number(data?.sent) || 0);
    const expired = Math.max(0, Number(data?.expired) || 0);
    const failed = Math.max(0, Number(data?.failed) || 0);
    const status = Number(res.status) || 0;

    if (!res.ok) {
      const retryAfterSec = parseRetryAfterSeconds(res);
      let message;
      if (status === 429) {
        message = normalizeServerErrorMessage('', 429, {
          code: data?.code,
          retryAfterSec,
          fallback: t('errors.http429'),
        });
      } else if (status === 404) {
        message = t('account.testPushNotFound');
      } else if (status === 503) {
        message = t('errors.pushServerDisabled');
      } else if (status === 401) {
        message = t('errors.sessionExpired');
      } else if (
        status === 408 ||
        status === 502 ||
        status === 504 ||
        data?.code
      ) {
        message = normalizeServerErrorMessage('', status, {
          code: data?.code,
          fallback: t('account.testPushFailed'),
        });
      } else {
        message = t('account.testPushFailed');
      }
      return {
        ok: false,
        sent,
        expired,
        failed,
        status,
        message,
      };
    }

    return {
      ok: true,
      sent,
      expired,
      failed,
      status,
      message: t('account.testPushSentMessage'),
    };
  } catch {
    return {
      ok: false,
      sent: 0,
      expired: 0,
      failed: 0,
      status: 0,
      message: t('errors.noServerConnection'),
    };
  }
}
