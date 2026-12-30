import {
  GALLERY_CARDS_CACHE_KEY,
  invalidateAllGalleryCaches,
  setPersistentCachingAllowed as setGalleryPersistentCachingAllowed,
} from './galleryCache.js';
import { LAST_UPLOAD_FOLDER_KEY } from './shareTargetQueue.js';

export const OFFLINE_PREVIEW_ENABLED_KEY = 'pg_offline_previews_enabled';
export const ALLOWED_S3_ORIGIN_STORAGE_KEY = 'pg_allowed_s3_origin';
export const OFFLINE_SESSION_HINT_KEY = 'pg_offline_session_hint';
export const PENDING_CACHE_WIPE_KEY = 'pg_pending_cache_wipe';
export const AUTH_SYNC_CHANNEL_NAME = 'pg-auth-sync';
export const AUTH_SYNC_STORAGE_KEY = 'pg_auth_cleared_at';
export const PREVIEW_CACHE_NAME = 'pg-previews-v1';
export const SHELL_CACHE_NAME = 'pg-shell-v2';
export const META_CACHE_NAME = 'pg-meta-v1';
export const CACHE_PREFIX = 'pg-';
export const APPROX_BYTES_PER_PREVIEW = 38000;

const SHARE_TARGET_DB_NAME = 'pg-share-target-db';
const SHARE_TARGET_DB_VERSION = 1;
const SHARE_TARGET_STORE = 'shared_files';

const PREVIEW_PROXY_PATH = '/__pg_preview__';
const META_ALLOWED_ORIGIN_PATH = '/__pg_meta__/allowed-s3-origin';
const PREVIEW_KEY_RE = /^(?:preview|covers)\/\d{1,4}\/[A-Za-z]+\/[^/?#\\]+$/;
const ETAG_RE = /^[A-Za-z0-9._-]{1,128}$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const VALID_TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;
const SW_UPDATE_THROTTLE_MS = 15 * 60 * 1000;
const SW_MESSAGE_TIMEOUT_MS = 2500;
const BOUNDED_WIPE_TIMEOUT_MS = 800;

const BLOCKED_HOST_SUFFIXES = [
  '.local',
  '.internal',
  '.localhost',
  '.localdomain',
  '.lan',
  '.home.arpa',
  '.arpa',
  '.corp',
  '.intranet',
];

const statusListeners = new Set();
const authClearedListeners = new Set();

let swRegistration = null;
let swRegisterPromise = null;
let swListenersAttached = false;
let authSyncAttached = false;
let authSyncChannel = null;
let lastUpdateCheckAt = 0;
let storagePersistGranted = false;
let storagePersistInflight = null;
let pinnedS3OriginMemory = '';
let persistentCachingAllowed = true;
let pendingWipePromise = null;

function hasControlChars(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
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

function getDefaultCaches() {
  try {
    if (typeof window !== 'undefined' && window.caches) {
      return window.caches;
    }
    if (typeof caches !== 'undefined') {
      return caches;
    }
    return null;
  } catch {
    return null;
  }
}

function isLocalDevHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1';
}

function parseIpv4Octets(host) {
  const m = IPV4_RE.exec(host);
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return parts;
}

function isPrivateOrReservedIpv4(octets) {
  const [a, b, c] = octets;
  if (a === 0) return true;
  if (a === 10) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv6Groups(raw) {
  let addr = raw;
  if (addr.startsWith('[') && addr.endsWith(']')) {
    addr = addr.slice(1, -1);
  }
  const zoneIdx = addr.indexOf('%');
  if (zoneIdx >= 0) {
    addr = addr.slice(0, zoneIdx);
  }
  if (!addr || !addr.includes(':')) return null;

  const lastColon = addr.lastIndexOf(':');
  const tail = addr.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = parseIpv4Octets(tail);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = addr.split('::');
  if (halves.length > 2) return null;

  const parsePart = (part) => {
    if (!part) return [];
    const items = part.split(':');
    const out = [];
    for (const item of items) {
      if (!/^[0-9a-f]{1,4}$/i.test(item)) return null;
      out.push(Number.parseInt(item, 16));
    }
    return out;
  };

  const left = parsePart(halves[0]);
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parsePart(halves[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

function isPrivateOrReservedIpv6(raw) {
  const g = parseIpv6Groups(raw);
  if (!g) return true;
  if (g.every((v) => v === 0)) return true;
  if (g.slice(0, 7).every((v) => v === 0) && g[7] === 1) return true;
  const isV4Mapped =
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0xffff;
  if (isV4Mapped) {
    const octets = [
      (g[6] >> 8) & 0xff,
      g[6] & 0xff,
      (g[7] >> 8) & 0xff,
      g[7] & 0xff,
    ];
    return isPrivateOrReservedIpv4(octets);
  }
  // Deprecated IPv4-compatible ::/96 (e.g. ::127.0.0.1)
  if (
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0
  ) {
    return true;
  }
  // IPv4-translated ::ffff:0:0:0/96
  if (
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0xffff &&
    g[5] === 0
  ) {
    return true;
  }
  // Discard-only 100::/64
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
  // Teredo 2001:0000::/32
  if (g[0] === 0x2001 && g[1] === 0x0000) return true;
  // 6to4 2002::/16
  if (g[0] === 0x2002) return true;
  if (g[0] === 0x0064 && g[1] === 0xff9b) return true;
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return true;
  if ((g[0] & 0xff00) === 0xff00) return true;
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
  return false;
}

export function isBlockedPrivateOrInternalHost(hostname, pageHost = '') {
  const host = String(hostname || '')
    .trim()
    .toLowerCase();
  if (!host || host.endsWith('.') || hasControlChars(host)) {
    return true;
  }
  if (isLocalDevHost(host)) {
    return !isLocalDevHost(pageHost);
  }
  if (host.includes(':') || host.startsWith('[')) {
    return isPrivateOrReservedIpv6(host);
  }
  const octets = parseIpv4Octets(host);
  if (octets) {
    return isPrivateOrReservedIpv4(octets);
  }
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) {
    return true;
  }
  if (!host.includes('.')) {
    return true;
  }
  if (host === 'metadata.google.internal') {
    return true;
  }
  for (const suffix of BLOCKED_HOST_SUFFIXES) {
    if (host.endsWith(suffix)) {
      return true;
    }
  }
  const labels = host.split('.');
  const tld = labels[labels.length - 1];
  if (!VALID_TLD_RE.test(tld)) {
    return true;
  }
  return false;
}

function resolvePageOriginInfo(currentOrigin) {
  const pageOrigin =
    currentOrigin ??
    (typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : '');
  let pageHost = '';
  try {
    pageHost = pageOrigin ? new URL(pageOrigin).hostname : '';
  } catch {
    pageHost = '';
  }
  return { pageOrigin, pageHost };
}

function validatePublicS3OriginUrl(rawUrl, currentOrigin) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed || trimmed.length > 4096 || hasControlChars(trimmed)) {
    return '';
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '';
  }
  if (parsed.username || parsed.password) {
    return '';
  }
  const { pageOrigin, pageHost } = resolvePageOriginInfo(currentOrigin);
  const isSameOrigin = Boolean(pageOrigin) && parsed.origin === pageOrigin;
  const isHttps = parsed.protocol === 'https:';
  const isAllowedDevHttp =
    parsed.protocol === 'http:' &&
    isLocalDevHost(parsed.hostname) &&
    isLocalDevHost(pageHost);

  if (!isHttps && !isAllowedDevHttp) {
    return '';
  }
  if (
    !isSameOrigin &&
    isBlockedPrivateOrInternalHost(parsed.hostname, pageHost)
  ) {
    return '';
  }
  return parsed.origin;
}

function getConfiguredS3Origin(currentOrigin) {
  try {
    const raw = String(import.meta.env?.VITE_S3_PUBLIC_ORIGIN || '').trim();
    if (!raw) return '';
    return validatePublicS3OriginUrl(raw, currentOrigin);
  } catch {
    return '';
  }
}

function getEffectiveAllowedS3Origin({ storage, currentOrigin } = {}) {
  const configured = getConfiguredS3Origin(currentOrigin);
  if (configured) return configured;
  if (pinnedS3OriginMemory) {
    const validated = validatePublicS3OriginUrl(
      pinnedS3OriginMemory,
      currentOrigin,
    );
    if (validated) return validated;
  }
  const store = storage ?? getDefaultStorage();
  if (store) {
    try {
      const saved = store.getItem(ALLOWED_S3_ORIGIN_STORAGE_KEY);
      if (saved) {
        const validated = validatePublicS3OriginUrl(saved, currentOrigin);
        if (validated) {
          pinnedS3OriginMemory = validated;
          return validated;
        }
      }
    } catch {
      // ignore storage errors
    }
  }
  return '';
}

function notifyStatusListeners() {
  for (const listener of Array.from(statusListeners)) {
    try {
      listener();
    } catch {
      // individual subscriber error should not affect others
    }
  }
}

export function subscribeOfflineCacheStatus(listener) {
  if (typeof listener !== 'function') {
    return () => {};
  }
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

function notifyAuthClearedListeners(source = 'sync') {
  for (const listener of Array.from(authClearedListeners)) {
    try {
      listener({ source });
    } catch {
      // individual listener error must not break others
    }
  }
}

function ensureAuthSyncListeners() {
  if (authSyncAttached || typeof window === 'undefined') {
    return;
  }
  authSyncAttached = true;

  if (typeof BroadcastChannel === 'function') {
    try {
      authSyncChannel = new BroadcastChannel(AUTH_SYNC_CHANNEL_NAME);
      authSyncChannel.addEventListener('message', (event) => {
        if (event?.data?.type === 'AUTH_CLEARED') {
          notifyAuthClearedListeners('broadcast');
        }
      });
    } catch {
      authSyncChannel = null;
    }
  }

  try {
    window.addEventListener('storage', (event) => {
      if (event.key === AUTH_SYNC_STORAGE_KEY && event.newValue) {
        notifyAuthClearedListeners('storage');
      }
    });
  } catch {
    // ignore listener errors
  }

  try {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', (event) => {
        if (event?.data?.type === 'AUTH_CLEARED') {
          notifyAuthClearedListeners('sw');
        }
      });
    }
  } catch {
    // ignore SW message listener errors
  }
}

export function subscribeAuthCleared(listener) {
  if (typeof listener !== 'function') {
    return () => {};
  }
  ensureAuthSyncListeners();
  authClearedListeners.add(listener);
  return () => {
    authClearedListeners.delete(listener);
  };
}

export function broadcastAuthCleared() {
  if (typeof window === 'undefined') return;
  ensureAuthSyncListeners();
  try {
    authSyncChannel?.postMessage({ type: 'AUTH_CLEARED', ts: Date.now() });
  } catch {
    // ignore closed channel
  }
  const store = getDefaultStorage();
  try {
    store?.setItem(AUTH_SYNC_STORAGE_KEY, String(Date.now()));
    store?.removeItem(AUTH_SYNC_STORAGE_KEY);
  } catch {
    // ignore storage fallback errors
  }
}

export function getAllowedS3Origin({ storage, currentOrigin } = {}) {
  return getEffectiveAllowedS3Origin({ storage, currentOrigin });
}

export function isPersistentCachingAllowed() {
  return persistentCachingAllowed;
}

export function setPersistentCachingAllowed(
  allowed,
  { storage, cachesImpl, swController } = {},
) {
  const next = Boolean(allowed);
  const changed = persistentCachingAllowed !== next;
  persistentCachingAllowed = next;
  setGalleryPersistentCachingAllowed(next, storage);

  if (!next) {
    const store = storage ?? getDefaultStorage();
    try {
      store?.removeItem(LAST_UPLOAD_FOLDER_KEY);
      store?.removeItem(ALLOWED_S3_ORIGIN_STORAGE_KEY);
      store?.removeItem(OFFLINE_SESSION_HINT_KEY);
    } catch {
      // ignore storage errors
    }
    const cacheStorage = cachesImpl ?? getDefaultCaches();
    try {
      void cacheStorage?.delete(PREVIEW_CACHE_NAME)?.catch?.(() => {});
    } catch {
      // ignore
    }
    const { pageOrigin } = resolvePageOriginInfo();
    if (cacheStorage && pageOrigin && typeof cacheStorage.has === 'function') {
      void cacheStorage
        .has(META_CACHE_NAME)
        .then((hasMeta) =>
          hasMeta
            ? cacheStorage.open(META_CACHE_NAME).then((metaCache) =>
                metaCache.delete(
                  new Request(`${pageOrigin}/__pg_meta__/allowed-s3-origin`, {
                    method: 'GET',
                  }),
                ),
              )
            : null,
        )
        .catch(() => {});
    }
    void postMessageToSw(
      { type: 'SET_OFFLINE_ENABLED', enabled: false },
      { target: swController },
    );
    void postMessageToSw(
      {
        type: 'SET_ALLOWED_S3_ORIGIN',
        origin: pinnedS3OriginMemory,
        persist: false,
      },
      { target: swController },
    );
  } else if (changed) {
    const enabled = isOfflinePreviewCacheEnabled(storage);
    void postMessageToSw(
      { type: 'SET_OFFLINE_ENABLED', enabled },
      { target: swController },
    );
  }

  if (changed) {
    notifyStatusListeners();
  }
  return next;
}

export function isValidPreviewKey(key) {
  if (typeof key !== 'string' || !key || key.length > 256) {
    return false;
  }
  if (key.includes('..') || hasControlChars(key)) {
    return false;
  }
  return PREVIEW_KEY_RE.test(key);
}

export function isValidPreviewEtag(etag) {
  return typeof etag === 'string' && ETAG_RE.test(etag);
}

export function extractPreviewEtag(item) {
  if (!item || typeof item !== 'object') {
    return 'v1';
  }
  const rawEtag = String(item.etag || item.previewEtag || '')
    .trim()
    .replace(/^"+|"+$/g, '');
  if (rawEtag) {
    const cleaned = rawEtag.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 128);
    if (isValidPreviewEtag(cleaned)) {
      return cleaned;
    }
  }

  if (item.lastModified) {
    const ms = Date.parse(String(item.lastModified));
    if (Number.isFinite(ms) && ms > 0) {
      return `lm_${ms}`;
    }
  }

  const size = Number(item.size);
  if (Number.isFinite(size) && size > 0) {
    return `sz_${Math.floor(size)}`;
  }

  return 'v1';
}

export function isSafePreviewSignedUrl(
  rawUrl,
  previewKey,
  { allowedOrigin = '', currentOrigin } = {},
) {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > 4096) {
    return false;
  }
  if (hasControlChars(rawUrl) || !isValidPreviewKey(previewKey)) {
    return false;
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  if (parsed.username || parsed.password) {
    return false;
  }

  const { pageOrigin, pageHost } = resolvePageOriginInfo(currentOrigin);
  const isSameOrigin = Boolean(pageOrigin) && parsed.origin === pageOrigin;
  const isHttps = parsed.protocol === 'https:';
  const isAllowedDevHttp =
    parsed.protocol === 'http:' &&
    isLocalDevHost(parsed.hostname) &&
    isLocalDevHost(pageHost);

  if (!isHttps && !isAllowedDevHttp) {
    return false;
  }

  if (!isSameOrigin) {
    if (!allowedOrigin || parsed.origin !== allowedOrigin) {
      return false;
    }
    if (isBlockedPrivateOrInternalHost(parsed.hostname, pageHost)) {
      return false;
    }
  }

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    return false;
  }
  if (
    decodedPath.includes('..') ||
    decodedPath.includes('\\') ||
    hasControlChars(decodedPath)
  ) {
    return false;
  }

  return decodedPath.endsWith(`/${previewKey}`);
}

export function isOfflinePreviewCacheEnabled(storage) {
  if (!persistentCachingAllowed && !storage) {
    return false;
  }
  const store = storage ?? getDefaultStorage();
  if (!store) return true;
  try {
    const raw = store.getItem(OFFLINE_PREVIEW_ENABLED_KEY);
    if (raw === null || raw === undefined) return true;
    return raw !== '0' && raw !== 'false';
  } catch {
    return true;
  }
}

export function isServiceWorkerControlling(navImpl) {
  try {
    const nav =
      navImpl ?? (typeof navigator !== 'undefined' ? navigator : null);
    return Boolean(nav?.serviceWorker?.controller);
  } catch {
    return false;
  }
}

function getActiveServiceWorkerTarget(swControllerOverride) {
  if (swControllerOverride) return swControllerOverride;
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }
  return (
    navigator.serviceWorker.controller ||
    swRegistration?.active ||
    swRegistration?.waiting ||
    null
  );
}

function postMessageToSw(
  payload,
  { expectReply = false, target, timeoutMs = SW_MESSAGE_TIMEOUT_MS } = {},
) {
  const worker = getActiveServiceWorkerTarget(target);
  if (!worker || typeof worker.postMessage !== 'function') {
    return Promise.resolve(null);
  }

  if (!expectReply || typeof MessageChannel === 'undefined') {
    try {
      worker.postMessage(payload);
    } catch {
      // ignore closed worker
    }
    return Promise.resolve(null);
  }

  const effectiveTimeout =
    Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Number(timeoutMs)
      : SW_MESSAGE_TIMEOUT_MS;

  return new Promise((resolve) => {
    let settled = false;
    const channel = new MessageChannel();
    const cleanup = () => {
      try {
        channel.port1.onmessage = null;
        channel.port1.close();
      } catch {
        // ignore
      }
      try {
        channel.port2.close();
      } catch {
        // ignore
      }
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(null);
    }, effectiveTimeout);

    channel.port1.onmessage = (event) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve(event.data ?? null);
    };

    try {
      worker.postMessage(payload, [channel.port2]);
    } catch {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        cleanup();
        resolve(null);
      }
    }
  });
}

export function pinAllowedS3OriginFromUrl(
  rawUrl,
  { storage, currentOrigin, swController } = {},
) {
  const origin = validatePublicS3OriginUrl(rawUrl, currentOrigin);
  if (!origin) {
    return '';
  }

  const changed = pinnedS3OriginMemory !== origin;
  pinnedS3OriginMemory = origin;

  if (persistentCachingAllowed) {
    const store = storage ?? getDefaultStorage();
    try {
      store?.setItem(ALLOWED_S3_ORIGIN_STORAGE_KEY, origin);
    } catch {
      // ignore storage errors
    }
  }

  const swPayload = persistentCachingAllowed
    ? { type: 'SET_ALLOWED_S3_ORIGIN', origin }
    : { type: 'SET_ALLOWED_S3_ORIGIN', origin, persist: false };
  void postMessageToSw(swPayload, { target: swController });

  if (changed) {
    notifyStatusListeners();
  }
  return origin;
}

export async function ensurePersistentStorageIfEnabled({
  storage,
  navImpl,
} = {}) {
  if (!isOfflinePreviewCacheEnabled(storage)) {
    return false;
  }
  if (storagePersistGranted) {
    return true;
  }
  const nav = navImpl ?? (typeof navigator !== 'undefined' ? navigator : null);
  if (!nav?.storage || typeof nav.storage.persist !== 'function') {
    return false;
  }
  if (!storagePersistInflight) {
    storagePersistInflight = Promise.resolve()
      .then(() => nav.storage.persist())
      .then((granted) => {
        if (granted === true) {
          storagePersistGranted = true;
          return true;
        }
        return false;
      })
      .catch(() => false)
      .finally(() => {
        storagePersistInflight = null;
      });
  }
  return storagePersistInflight;
}

function syncSwConfig(target) {
  const enabled = isOfflinePreviewCacheEnabled();
  const origin = getEffectiveAllowedS3Origin();
  void postMessageToSw({ type: 'SET_OFFLINE_ENABLED', enabled }, { target });
  if (origin) {
    const payload = persistentCachingAllowed
      ? { type: 'SET_ALLOWED_S3_ORIGIN', origin }
      : { type: 'SET_ALLOWED_S3_ORIGIN', origin, persist: false };
    void postMessageToSw(payload, { target });
  } else if (!persistentCachingAllowed) {
    void postMessageToSw(
      { type: 'SET_ALLOWED_S3_ORIGIN', origin: '', persist: false },
      { target },
    );
  }
}

export function registerServiceWorker() {
  if (typeof window !== 'undefined' && hasPendingCacheWipe()) {
    void retryPendingCacheWipeIfNeeded();
  }

  if (
    typeof window === 'undefined' ||
    typeof navigator === 'undefined' ||
    !('serviceWorker' in navigator)
  ) {
    return Promise.resolve(null);
  }

  if (!swListenersAttached) {
    swListenersAttached = true;
    ensureAuthSyncListeners();

    navigator.serviceWorker.addEventListener('controllerchange', () => {
      syncSwConfig();
      notifyStatusListeners();
    });

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible' || !swRegistration) {
          return;
        }
        const now = Date.now();
        if (now - lastUpdateCheckAt < SW_UPDATE_THROTTLE_MS) {
          return;
        }
        lastUpdateCheckAt = now;
        swRegistration.update().catch(() => {});
      });
    }
  }

  if (!swRegisterPromise) {
    lastUpdateCheckAt = Date.now();
    swRegisterPromise = navigator.serviceWorker
      .register('/sw.js', { scope: '/', updateViaCache: 'none' })
      .then((reg) => {
        swRegistration = reg;

        const promoteWaiting = (worker) => {
          if (!worker) return;
          try {
            worker.postMessage({ type: 'SKIP_WAITING' });
          } catch {
            // ignore
          }
        };

        if (reg.waiting) {
          promoteWaiting(reg.waiting);
        }

        reg.addEventListener('updatefound', () => {
          const installing = reg.installing;
          if (!installing) return;
          installing.addEventListener('statechange', () => {
            if (
              installing.state === 'installed' &&
              navigator.serviceWorker.controller
            ) {
              promoteWaiting(installing);
            }
          });
        });

        const activeTarget =
          navigator.serviceWorker.controller || reg.active || null;
        if (activeTarget) {
          syncSwConfig(activeTarget);
        }
        navigator.serviceWorker.ready
          .then(async (readyReg) => {
            swRegistration = readyReg;
            const readyTarget =
              navigator.serviceWorker.controller || readyReg.active || null;
            if (hasPendingCacheWipe()) {
              await retryPendingCacheWipeIfNeeded({
                swController: readyTarget,
              });
            }
            syncSwConfig(readyTarget);
            notifyStatusListeners();
          })
          .catch(() => {});

        return reg;
      })
      .catch(() => {
        swRegisterPromise = null;
        return null;
      });
  }

  return swRegisterPromise;
}

export async function setOfflinePreviewCacheEnabled(
  enabled,
  { storage, cachesImpl, swController } = {},
) {
  const next = Boolean(enabled);
  const effectiveEnabled =
    next && (persistentCachingAllowed || Boolean(storage));
  const store = storage ?? getDefaultStorage();
  if (persistentCachingAllowed || storage || !next) {
    try {
      store?.setItem(OFFLINE_PREVIEW_ENABLED_KEY, effectiveEnabled ? '1' : '0');
    } catch {
      // ignore storage errors
    }
  }

  if (!effectiveEnabled) {
    try {
      const cacheStorage = cachesImpl ?? getDefaultCaches();
      await cacheStorage?.delete(PREVIEW_CACHE_NAME);
    } catch {
      // ignore
    }
  } else {
    void ensurePersistentStorageIfEnabled({ storage });
  }

  await postMessageToSw(
    { type: 'SET_OFFLINE_ENABLED', enabled: effectiveEnabled },
    { expectReply: true, target: swController },
  );
  notifyStatusListeners();
  return effectiveEnabled;
}

export function resolvePreviewSrc(
  item,
  { controller, enabled, storage, allowedOrigin, currentOrigin } = {},
) {
  if (!item || typeof item !== 'object') {
    return '';
  }

  const rawUrl = String(
    item.url || item.thumbnailUrl || item.previewUrl || '',
  ).trim();

  const isEnabled =
    enabled !== undefined
      ? Boolean(enabled)
      : isOfflinePreviewCacheEnabled(storage);
  const hasController =
    controller !== undefined
      ? Boolean(controller)
      : isServiceWorkerControlling();

  if (!isEnabled || !hasController) {
    return rawUrl;
  }

  const rawKey = String(item.previewKey || item.key || '')
    .trim()
    .replace(/^\/+/, '');
  if (!isValidPreviewKey(rawKey)) {
    return rawUrl;
  }

  const etag = extractPreviewEtag(item);

  if (!rawUrl) {
    return `${PREVIEW_PROXY_PATH}?k=${encodeURIComponent(rawKey)}&e=${encodeURIComponent(etag)}`;
  }

  const effectiveAllowedOrigin =
    allowedOrigin !== undefined
      ? allowedOrigin
      : getEffectiveAllowedS3Origin({ storage, currentOrigin });
  if (
    !isSafePreviewSignedUrl(rawUrl, rawKey, {
      allowedOrigin: effectiveAllowedOrigin,
      currentOrigin,
    })
  ) {
    return rawUrl;
  }

  return (
    `${PREVIEW_PROXY_PATH}` +
    `?k=${encodeURIComponent(rawKey)}` +
    `&e=${encodeURIComponent(etag)}` +
    `&u=${encodeURIComponent(rawUrl)}`
  );
}

export async function evictOfflinePreviewKey(
  key,
  etag,
  { cachesImpl, swController, currentOrigin } = {},
) {
  const cleanKey = String(key || '')
    .trim()
    .replace(/^\/+/, '');
  if (!isValidPreviewKey(cleanKey)) {
    return false;
  }
  const cleanEtag =
    etag !== undefined && etag !== null && String(etag).trim()
      ? extractPreviewEtag({ etag })
      : '';

  const cacheStorage = cachesImpl ?? getDefaultCaches();
  if (cacheStorage) {
    try {
      const exists =
        typeof cacheStorage.has === 'function'
          ? await cacheStorage.has(PREVIEW_CACHE_NAME)
          : true;
      if (exists) {
        const cache = await cacheStorage.open(PREVIEW_CACHE_NAME);
        const { pageOrigin } = resolvePageOriginInfo(currentOrigin);
        if (cleanEtag && pageOrigin) {
          const targetUrl =
            `${pageOrigin}${PREVIEW_PROXY_PATH}` +
            `?k=${encodeURIComponent(cleanKey)}&e=${encodeURIComponent(cleanEtag)}`;
          await cache.delete(new Request(targetUrl, { method: 'GET' }));
        } else {
          const keys = await cache.keys();
          for (const req of keys) {
            try {
              const parsed = new URL(req.url);
              if (
                parsed.searchParams.get('k') === cleanKey &&
                (!cleanEtag || parsed.searchParams.get('e') === cleanEtag)
              ) {
                await cache.delete(req);
              }
            } catch {
              // ignore malformed key
            }
          }
        }
      }
    } catch {
      // ignore local cache eviction failure
    }
  }

  await postMessageToSw(
    { type: 'EVICT_PREVIEW_KEY', key: cleanKey, etag: cleanEtag },
    { expectReply: true, target: swController },
  );
  return true;
}

export async function getOfflineCacheStats({ cachesImpl } = {}) {
  if (!cachesImpl) {
    const swStats = await postMessageToSw(
      { type: 'GET_PREVIEW_STATS' },
      { expectReply: true },
    );
    if (swStats && Number.isFinite(Number(swStats.count))) {
      const count = Math.max(0, Number(swStats.count));
      return {
        count,
        approxBytes: Number.isFinite(Number(swStats.approxBytes))
          ? Math.max(0, Number(swStats.approxBytes))
          : count * APPROX_BYTES_PER_PREVIEW,
      };
    }
  }

  const cacheStorage = cachesImpl ?? getDefaultCaches();
  if (!cacheStorage) {
    return { count: 0, approxBytes: 0 };
  }
  try {
    const exists =
      typeof cacheStorage.has === 'function'
        ? await cacheStorage.has(PREVIEW_CACHE_NAME)
        : true;
    if (!exists) {
      return { count: 0, approxBytes: 0 };
    }
    const cache = await cacheStorage.open(PREVIEW_CACHE_NAME);
    const keys = await cache.keys();
    const count = Array.isArray(keys) ? keys.length : 0;
    return { count, approxBytes: count * APPROX_BYTES_PER_PREVIEW };
  } catch {
    return { count: 0, approxBytes: 0 };
  }
}

export async function clearOfflinePreviewCache({ cachesImpl } = {}) {
  const cacheStorage = cachesImpl ?? getDefaultCaches();
  try {
    await cacheStorage?.delete(PREVIEW_CACHE_NAME);
  } catch {
    // ignore
  }
  await postMessageToSw({ type: 'CLEAR_PREVIEW_CACHE' }, { expectReply: true });
  notifyStatusListeners();
}

export function hasPendingCacheWipe(storage) {
  const store = storage ?? getDefaultStorage();
  if (!store) return false;
  try {
    return store.getItem(PENDING_CACHE_WIPE_KEY) === '1';
  } catch {
    return false;
  }
}

function setPendingCacheWipe(pending, storage) {
  const store = storage ?? getDefaultStorage();
  if (!store) return;
  try {
    if (pending) {
      store.setItem(PENDING_CACHE_WIPE_KEY, '1');
    } else {
      store.removeItem(PENDING_CACHE_WIPE_KEY);
    }
  } catch {
    // ignore storage write failures
  }
}

function clearPrivateAuthLocalStorage(storage) {
  const store = storage ?? getDefaultStorage();
  if (!store) return { ok: true, errors: [] };
  try {
    const keysToRemove = new Set([
      ALLOWED_S3_ORIGIN_STORAGE_KEY,
      OFFLINE_SESSION_HINT_KEY,
      GALLERY_CARDS_CACHE_KEY,
    ]);
    if (typeof store.length === 'number' && typeof store.key === 'function') {
      for (let i = 0; i < store.length; i += 1) {
        const key = store.key(i);
        if (
          typeof key === 'string' &&
          (key.startsWith('gallery_') ||
            key === ALLOWED_S3_ORIGIN_STORAGE_KEY ||
            key === OFFLINE_SESSION_HINT_KEY)
        ) {
          keysToRemove.add(key);
        }
      }
    } else {
      for (const key of Object.keys(store)) {
        if (
          key.startsWith('gallery_') ||
          key === ALLOWED_S3_ORIGIN_STORAGE_KEY ||
          key === OFFLINE_SESSION_HINT_KEY
        ) {
          keysToRemove.add(key);
        }
      }
    }
    for (const key of keysToRemove) {
      store.removeItem(key);
    }
    return { ok: true, errors: [] };
  } catch {
    return { ok: false, errors: ['local_storage'] };
  }
}

async function clearShareTargetDbStrict({ idb } = {}) {
  let factory = idb ?? null;
  if (!factory) {
    try {
      if (typeof indexedDB !== 'undefined') {
        factory = indexedDB;
      }
    } catch {
      return { ok: false, errors: ['share_target_db'] };
    }
  }
  if (!factory || typeof factory.open !== 'function') {
    return { ok: true, errors: [] };
  }

  let db = null;
  try {
    db = await new Promise((resolve, reject) => {
      try {
        const req = factory.open(SHARE_TARGET_DB_NAME, SHARE_TARGET_DB_VERSION);
        req.onupgradeneeded = () => {
          const opened = req.result;
          if (!opened.objectStoreNames.contains(SHARE_TARGET_STORE)) {
            opened.createObjectStore(SHARE_TARGET_STORE, {
              keyPath: 'id',
              autoIncrement: true,
            });
          }
        };
        req.onsuccess = () => {
          const opened = req.result;
          if (opened) {
            opened.onversionchange = () => {
              try {
                opened.close();
              } catch {
                // ignore close errors
              }
            };
          }
          resolve(opened);
        };
        req.onerror = () =>
          reject(req.error || new Error('Failed to open share target DB'));
        req.onblocked = () =>
          reject(new Error('Share target DB upgrade blocked'));
      } catch (err) {
        reject(err);
      }
    });

    if (!db) {
      return { ok: true, errors: [] };
    }

    await new Promise((resolve, reject) => {
      const tx = db.transaction(SHARE_TARGET_STORE, 'readwrite');
      tx.objectStore(SHARE_TARGET_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () =>
        reject(tx.error || new Error('Share target clear failed'));
      tx.onabort = () =>
        reject(tx.error || new Error('Share target clear aborted'));
    });

    return { ok: true, errors: [] };
  } catch {
    return { ok: false, errors: ['share_target_db'] };
  } finally {
    try {
      db?.close?.();
    } catch {
      // ignore close failures
    }
  }
}

async function clearPushAndNotificationsStrict() {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return { ok: true, errors: [] };
  }
  const errors = [];
  try {
    const swContainer = navigator.serviceWorker;
    if (!swContainer || typeof swContainer.getRegistration !== 'function') {
      return { ok: true, errors: [] };
    }
    const reg =
      (await swContainer.getRegistration('/')) ||
      (await swContainer.getRegistration());
    if (!reg) return { ok: true, errors: [] };
    if (
      reg.pushManager &&
      typeof reg.pushManager.getSubscription === 'function'
    ) {
      try {
        const sub = await reg.pushManager.getSubscription();
        if (sub && typeof sub.unsubscribe === 'function') {
          const unsubOk = await sub.unsubscribe();
          if (unsubOk === false) {
            errors.push('push_unsubscribe');
          }
        }
      } catch {
        errors.push('push_unsubscribe');
      }
    }
    if (typeof reg.getNotifications === 'function') {
      try {
        const active = await reg.getNotifications();
        if (Array.isArray(active)) {
          for (const notif of active) {
            try {
              notif?.close?.();
            } catch {
              if (!errors.includes('notifications_close')) {
                errors.push('notifications_close');
              }
            }
          }
        }
      } catch {
        errors.push('notifications_list');
      }
    }
  } catch {
    errors.push('push_notifications');
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Мгновенная полная очистка всех приватных офлайн-данных при 401 и Выходе:
 * 1. Синхронно очищает все gallery_* ключи и pg_allowed_s3_origin из localStorage + сбрасывает epoch кэша;
 * 2. Синхронно отправляет CLEAR_ALL_CACHES в Service Worker (который также оповещает остальные вкладки);
 * 3. Удаляет все приватные pg-* кэши (кроме pg-meta-v1 с несекретными настройками) из Cache Storage;
 * 4. Очищает IndexedDB pg-share-target-db и отписывает Push / закрывает активные уведомления.
 * Возвращает структурированный статус { ok, errors } (без имён файлов и идентификаторов)
 * и сохраняет маркер pg_pending_cache_wipe для автоповтора при следующем запуске, если очистка неполная.
 */
export async function clearAllOfflineCaches({
  cachesImpl,
  storage,
  idb,
  swController,
  broadcast = true,
  preserveShell = false,
  swTimeoutMs,
  currentOrigin,
} = {}) {
  const errors = [];
  const pushError = (code) => {
    if (typeof code === 'string' && code && !errors.includes(code)) {
      errors.push(code);
    }
  };

  pinnedS3OriginMemory = '';
  invalidateAllGalleryCaches(storage);
  const storageRes = clearPrivateAuthLocalStorage(storage);
  if (!storageRes.ok) {
    for (const code of storageRes.errors) pushError(code);
  }
  if (broadcast && !storage) {
    broadcastAuthCleared();
  }

  const swPayload = {
    type: 'CLEAR_ALL_CACHES',
    ...(broadcast ? {} : { broadcast: false }),
    ...(preserveShell ? { preserveShell: true } : {}),
  };
  const swTarget = getActiveServiceWorkerTarget(swController);
  const swNotifyPromise = swTarget
    ? postMessageToSw(swPayload, {
        expectReply: true,
        target: swTarget,
        timeoutMs: swTimeoutMs,
      })
    : Promise.resolve({ skipped: true });

  const cacheStorage = cachesImpl ?? getDefaultCaches();
  const clearCachesPromise = (async () => {
    if (!cacheStorage || typeof cacheStorage.keys !== 'function') {
      return { ok: true, errors: [] };
    }
    const cacheErrors = [];
    let names = [];
    try {
      names = await cacheStorage.keys();
      const deleteResults = await Promise.allSettled(
        names
          .filter(
            (name) =>
              typeof name === 'string' &&
              name.startsWith(CACHE_PREFIX) &&
              name !== META_CACHE_NAME &&
              (!preserveShell || name !== SHELL_CACHE_NAME),
          )
          .map((name) => cacheStorage.delete(name)),
      );
      if (deleteResults.some((res) => res.status === 'rejected')) {
        cacheErrors.push('caches_delete');
      }
    } catch {
      cacheErrors.push('caches_keys');
    }

    try {
      const hasMeta =
        typeof cacheStorage.has === 'function'
          ? await cacheStorage.has(META_CACHE_NAME)
          : names.includes(META_CACHE_NAME);
      if (hasMeta && typeof cacheStorage.open === 'function') {
        const metaCache = await cacheStorage.open(META_CACHE_NAME);
        const { pageOrigin } = resolvePageOriginInfo(currentOrigin);
        if (pageOrigin) {
          await metaCache.delete(
            new Request(`${pageOrigin}${META_ALLOWED_ORIGIN_PATH}`, {
              method: 'GET',
            }),
          );
        } else if (typeof metaCache.keys === 'function') {
          const metaKeys = await metaCache.keys();
          for (const req of metaKeys) {
            try {
              const parsed = new URL(req.url);
              if (parsed.pathname === META_ALLOWED_ORIGIN_PATH) {
                await metaCache.delete(req);
              }
            } catch {
              // ignore malformed meta cache key
            }
          }
        }
      }
    } catch {
      cacheErrors.push('meta_origin');
    }

    return { ok: cacheErrors.length === 0, errors: cacheErrors };
  })();

  const [cachesResult, idbResult, pushResult, swResult] =
    await Promise.allSettled([
      clearCachesPromise,
      clearShareTargetDbStrict({ idb }),
      clearPushAndNotificationsStrict(),
      swNotifyPromise,
    ]);

  if (cachesResult.status === 'rejected') {
    pushError('caches_delete');
  } else if (cachesResult.value && cachesResult.value.ok === false) {
    for (const code of cachesResult.value.errors || ['caches_delete']) {
      pushError(code);
    }
  }

  if (idbResult.status === 'rejected') {
    pushError('share_target_db');
  } else if (idbResult.value && idbResult.value.ok === false) {
    for (const code of idbResult.value.errors || ['share_target_db']) {
      pushError(code);
    }
  }

  if (pushResult.status === 'rejected') {
    pushError('push_notifications');
  } else if (pushResult.value && pushResult.value.ok === false) {
    for (const code of pushResult.value.errors || ['push_notifications']) {
      pushError(code);
    }
  }

  if (swTarget) {
    if (swResult.status === 'rejected') {
      pushError('sw_clear_failed');
    } else if (swResult.value === null || swResult.value === undefined) {
      pushError('sw_timeout');
    } else if (swResult.value.ok !== true) {
      const swErrors =
        Array.isArray(swResult.value.errors) && swResult.value.errors.length > 0
          ? swResult.value.errors
          : ['sw_clear_failed'];
      for (const code of swErrors) {
        pushError(code);
      }
    }
  }

  const ok = errors.length === 0;
  setPendingCacheWipe(!ok, storage);
  notifyStatusListeners();
  return { ok, errors };
}

export async function retryPendingCacheWipeIfNeeded(options = {}) {
  const store = options.storage ?? getDefaultStorage();
  if (!hasPendingCacheWipe(store)) {
    return { ok: true, errors: [], skipped: true };
  }
  const hasCustomDeps = Boolean(
    options.storage ||
      options.cachesImpl ||
      options.idb ||
      options.swController ||
      options.swTimeoutMs,
  );
  if (!hasCustomDeps) {
    if (!pendingWipePromise) {
      pendingWipePromise = clearAllOfflineCaches({ broadcast: false }).finally(
        () => {
          pendingWipePromise = null;
        },
      );
    }
    return pendingWipePromise;
  }
  return clearAllOfflineCaches({ broadcast: false, ...options });
}

export async function clearAllOfflineCachesBounded(
  timeoutMs = BOUNDED_WIPE_TIMEOUT_MS,
  options = {},
) {
  let timer = null;
  let timedOut = false;
  try {
    const wipePromise = clearAllOfflineCaches(options);
    const result = await Promise.race([
      wipePromise,
      new Promise((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve({ ok: false, errors: ['timeout'] });
        }, timeoutMs);
      }),
    ]);
    if (timedOut) {
      setPendingCacheWipe(true, options.storage);
    }
    return result;
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}
