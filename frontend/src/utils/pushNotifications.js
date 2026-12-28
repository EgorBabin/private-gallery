import { t } from '../i18n/index.js';
import { getCsrfToken } from './csrfToken.js';
import { registerServiceWorker } from './offlinePreviewCache.js';

const PUSH_CONFIG_API = '/api/push/config';
const PUSH_SUBSCRIBE_API = '/api/push/subscribe';
const PUSH_TEST_API = '/api/push/test';
const BASE64URL_RE = /^[A-Za-z0-9\-_]+=*$/;

async function fallbackMutatingFetch(url, init = {}) {
  const token = await getCsrfToken();
  const headers = new Headers(init.headers || undefined);
  headers.set('X-CSRF-Token', token);
  return fetch(url, {
    credentials: 'include',
    ...init,
    headers,
  });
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

async function fetchPushConfig(fetchImpl = fetch) {
  try {
    const res = await fetchImpl(PUSH_CONFIG_API, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      return {
        ok: false,
        enabled: false,
        publicKey: null,
        subscribedEndpoints: null,
      };
    }
    const data = await res.json();
    const publicKey =
      typeof data?.publicKey === 'string' && data.publicKey.trim()
        ? data.publicKey.trim()
        : null;
    const enabled = Boolean(data?.enabled && publicKey);
    const subscribedEndpoints = Array.isArray(data?.subscribedEndpoints)
      ? data.subscribedEndpoints.filter((item) => typeof item === 'string')
      : null;
    return { ok: true, enabled, publicKey, subscribedEndpoints };
  } catch {
    return {
      ok: false,
      enabled: false,
      publicKey: null,
      subscribedEndpoints: null,
    };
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
      requiresIosInstall: false,
      permission: 'unsupported',
      subscribed: false,
      endpoint: null,
      publicKey: null,
    };
  }

  const ios = isIosDevice();
  const standalone = isStandaloneDisplayMode();
  const requiresIosInstall = ios && !standalone;

  if (requiresIosInstall) {
    const cfg = await fetchPushConfig(fetchImpl);
    return {
      supported: false,
      serverEnabled: cfg.enabled,
      requiresIosInstall: true,
      permission:
        typeof Notification !== 'undefined'
          ? Notification.permission
          : 'default',
      subscribed: false,
      endpoint: null,
      publicKey: cfg.publicKey,
    };
  }

  const browserSupported = isBrowserPushSupported();
  if (!browserSupported) {
    return {
      supported: false,
      serverEnabled: false,
      requiresIosInstall: false,
      permission: 'unsupported',
      subscribed: false,
      endpoint: null,
      publicKey: null,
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

  const subscribed =
    Boolean(endpoint) &&
    permission === 'granted' &&
    cfg.enabled &&
    (cfg.subscribedEndpoints === null ||
      cfg.subscribedEndpoints.includes(endpoint));

  return {
    supported: browserSupported && cfg.enabled,
    serverEnabled: cfg.enabled,
    requiresIosInstall: false,
    permission,
    subscribed,
    endpoint,
    publicKey: cfg.publicKey,
  };
}

export async function subscribeToPush(csrfFetch) {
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

  const doFetch =
    typeof csrfFetch === 'function' ? csrfFetch : fallbackMutatingFetch;
  const cfg = await fetchPushConfig(fetch);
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

  try {
    const res = await doFetch(PUSH_SUBSCRIBE_API, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        endpoint,
        keys: { p256dh, auth },
      }),
    });
    if (!res.ok) {
      await rollbackSubscription();
      let serverMsg = t('errors.pushSaveFailed');
      try {
        const errData = await res.json();
        if (typeof errData?.message === 'string' && errData.message.trim()) {
          serverMsg = errData.message.trim();
        } else if (typeof errData?.error === 'string' && errData.error.trim()) {
          serverMsg = errData.error.trim();
        }
      } catch {
        // ignore JSON parse error
      }
      return {
        ok: false,
        subscribed: false,
        requiresIosInstall: false,
        permission,
        reason: 'server_error',
        message: serverMsg,
      };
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

  return {
    ok: true,
    subscribed: true,
    requiresIosInstall: false,
    permission,
    endpoint,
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
      data = await res.json();
    } catch {
      data = null;
    }

    const sent = Math.max(0, Number(data?.sent) || 0);
    const expired = Math.max(0, Number(data?.expired) || 0);
    const failed = Math.max(0, Number(data?.failed) || 0);
    const status = Number(res.status) || 0;

    if (!res.ok) {
      let message;
      if (status === 429) {
        message = t('errors.http429');
      } else if (status === 404) {
        message = t('account.testPushNotFound');
      } else if (status === 503) {
        message = t('errors.pushServerDisabled');
      } else if (status === 401) {
        message = t('errors.sessionExpired');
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
