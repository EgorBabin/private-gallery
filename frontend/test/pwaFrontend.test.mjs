import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  ALLOWED_S3_ORIGIN_STORAGE_KEY,
  CACHE_PREFIX,
  META_CACHE_NAME,
  PREVIEW_CACHE_NAME,
  clearAllOfflineCaches,
  ensurePersistentStorageIfEnabled,
  evictOfflinePreviewKey,
  extractPreviewEtag,
  isBlockedPrivateOrInternalHost,
  isSafePreviewSignedUrl,
  isValidPreviewKey,
  pinAllowedS3OriginFromUrl,
  resolvePreviewSrc,
} from '../src/utils/offlinePreviewCache.js';
import {
  LAST_UPLOAD_FOLDER_KEY,
  clearShareTargetQueue,
  consumeShareTargetFiles,
  getLastUploadFolder,
  peekShareTargetCount,
  setLastUploadFolder,
} from '../src/utils/shareTargetQueue.js';
import {
  sendTestPush,
  urlBase64ToUint8Array,
} from '../src/utils/pushNotifications.js';
import { setLanguageLocal } from '../src/i18n/index.js';
import { uploadVideoChunked } from '../src/utils/chunkedUpload.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SW_PATH = path.resolve(__dirname, '../public/sw.js');

function createMockStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    key(i) {
      return Array.from(map.keys())[i] ?? null;
    },
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(String(k), String(v));
    },
    removeItem(k) {
      map.delete(String(k));
    },
    clear() {
      map.clear();
    },
    _map: map,
  };
}

function createMockCaches(
  initialCaches = {},
  { failFirstPutWithQuota = false } = {},
) {
  const stores = new Map();
  let quotaFailedOnce = false;
  for (const [name, entries] of Object.entries(initialCaches)) {
    stores.set(name, new Map(Object.entries(entries)));
  }

  function wrapCache(name, map) {
    return {
      async match(req) {
        const key = typeof req === 'string' ? req : req.url;
        const found = map.get(key);
        return found ? found.clone() : undefined;
      },
      async put(req, res) {
        if (
          failFirstPutWithQuota &&
          name === PREVIEW_CACHE_NAME &&
          !quotaFailedOnce
        ) {
          quotaFailedOnce = true;
          const err = new Error('Quota exceeded');
          err.name = 'QuotaExceededError';
          throw err;
        }
        const key = typeof req === 'string' ? req : req.url;
        map.set(key, res.clone());
      },
      async delete(req) {
        const key = typeof req === 'string' ? req : req.url;
        return map.delete(key);
      },
      async keys() {
        return Array.from(map.keys()).map((url) => new Request(url));
      },
    };
  }

  return {
    _stores: stores,
    async open(name) {
      if (!stores.has(name)) {
        stores.set(name, new Map());
      }
      return wrapCache(name, stores.get(name));
    },
    async has(name) {
      return stores.has(name);
    },
    async keys() {
      return Array.from(stores.keys());
    },
    async delete(name) {
      return stores.delete(name);
    },
  };
}

function createMockIndexedDb() {
  const stores = new Map();

  function getStoreData(name) {
    if (!stores.has(name)) {
      stores.set(name, []);
    }
    return stores.get(name);
  }

  return {
    _stores: stores,
    open() {
      const req = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      };
      const db = {
        objectStoreNames: {
          contains: (name) => stores.has(name),
        },
        createObjectStore(name) {
          if (!stores.has(name)) stores.set(name, []);
          return {};
        },
        close() {},
        transaction(storeName) {
          const tx = {
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore() {
              const list = getStoreData(storeName);
              return {
                clear() {
                  list.length = 0;
                },
                add(val) {
                  list.push(val);
                },
                getAll() {
                  const getReq = {
                    result: null,
                    onsuccess: null,
                    onerror: null,
                  };
                  queueMicrotask(() => {
                    getReq.result = list.slice();
                    getReq.onsuccess?.();
                  });
                  return getReq;
                },
                count() {
                  const countReq = {
                    result: 0,
                    onsuccess: null,
                    onerror: null,
                  };
                  queueMicrotask(() => {
                    countReq.result = list.length;
                    countReq.onsuccess?.();
                  });
                  return countReq;
                },
              };
            },
          };
          queueMicrotask(() => {
            queueMicrotask(() => {
              tx.oncomplete?.();
            });
          });
          return tx;
        },
      };
      req.result = db;
      queueMicrotask(() => {
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
}

function loadServiceWorkerSandbox({
  origin = 'https://gallery.example.com',
  fetchImpl,
  cachesImpl = createMockCaches(),
  idbImpl = createMockIndexedDb(),
  clientsById,
} = {}) {
  const listeners = new Map();
  const calls = {
    skipWaiting: 0,
    clientsClaim: 0,
    notifications: [],
    openedWindows: [],
    focusedClients: [],
    navigatedClients: [],
    fetchCalls: [],
  };
  let mockClients = [];
  const clientMap = new Map(
    Object.entries(
      clientsById || {
        'win-gallery': {
          id: 'win-gallery',
          url: `${origin}/2026/adriatic`,
          type: 'window',
        },
        'win-login': {
          id: 'win-login',
          url: `${origin}/login`,
          type: 'window',
        },
        'win-share': {
          id: 'win-share',
          url: `${origin}/share/public-token`,
          type: 'window',
        },
        'win-evil': {
          id: 'win-evil',
          url: 'https://evil.example.com/page',
          type: 'window',
        },
      },
    ),
  );

  const swSelf = {
    location: new URL(`${origin}/sw.js`),
    caches: cachesImpl,
    skipWaiting: async () => {
      calls.skipWaiting += 1;
    },
    clients: {
      claim: async () => {
        calls.clientsClaim += 1;
      },
      get: async (id) => clientMap.get(id) ?? undefined,
      matchAll: async () => mockClients,
      openWindow: async (url) => {
        calls.openedWindows.push(url);
        return { url };
      },
    },
    registration: {
      showNotification: async (title, options) => {
        calls.notifications.push({ title, options });
      },
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };

  const trackedFetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    calls.fetchCalls.push({ url, init });
    if (fetchImpl) {
      return fetchImpl(input, init);
    }
    return new Response('ok', { status: 200 });
  };

  const sandbox = {
    self: swSelf,
    caches: cachesImpl,
    indexedDB: idbImpl,
    fetch: trackedFetch,
    URL,
    URLSearchParams,
    Request,
    Response,
    Headers,
    File,
    Blob,
    FormData,
    Promise,
    Set,
    Map,
    Date,
    Number,
    String,
    Boolean,
    Math,
    Array,
    Object,
    Error,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout,
    clearTimeout,
  };

  const code = fs.readFileSync(SW_PATH, 'utf8');
  vm.runInNewContext(code, sandbox, { filename: 'sw.js' });

  async function dispatchEvent(type, eventObj = {}) {
    const waitPromises = [];
    let respondedPromise = null;
    const evt = {
      ...eventObj,
      waitUntil(p) {
        waitPromises.push(Promise.resolve(p));
      },
      respondWith(p) {
        respondedPromise = Promise.resolve(p);
      },
    };
    for (const handler of listeners.get(type) || []) {
      handler(evt);
    }
    const response = respondedPromise ? await respondedPromise : undefined;
    if (waitPromises.length > 0) {
      await Promise.all(waitPromises);
    }
    return response;
  }

  return {
    swSelf,
    cachesImpl,
    idbImpl,
    calls,
    setMockClients(list) {
      mockClients = list;
    },
    dispatchEvent,
  };
}

describe('offlinePreviewCache — resolvePreviewSrc, pinning & validation', () => {
  const validOrigin = 'https://storage.yandexcloud.net';
  const validItem = {
    key: 'preview/2026/adriatic/1735300001.webp',
    etag: '"abc123def456"',
    url: `${validOrigin}/my-bucket/preview/2026/adriatic/1735300001.webp?X-Amz-Signature=deadbeef`,
  };

  it('returns raw signed URL when SW is not controlling, toggle is off, or S3 origin is unpinned', () => {
    assert.equal(
      resolvePreviewSrc(validItem, {
        controller: false,
        enabled: true,
        allowedOrigin: validOrigin,
      }),
      validItem.url,
    );
    assert.equal(
      resolvePreviewSrc(validItem, {
        controller: true,
        enabled: false,
        allowedOrigin: validOrigin,
      }),
      validItem.url,
    );
    // Unpinned cross-origin fails closed without wrapping in /__pg_preview__
    assert.equal(
      resolvePreviewSrc(validItem, {
        controller: true,
        enabled: true,
        allowedOrigin: '',
        currentOrigin: 'https://gallery.example.com',
      }),
      validItem.url,
    );
  });

  it('builds safe encoded /__pg_preview__ URL when SW is controlling, toggle is on, and origin is pinned', () => {
    const resolved = resolvePreviewSrc(validItem, {
      controller: true,
      enabled: true,
      allowedOrigin: validOrigin,
      currentOrigin: 'https://gallery.example.com',
    });
    const parsed = new URL(resolved, 'https://gallery.example.com');
    assert.equal(parsed.pathname, '/__pg_preview__');
    assert.equal(parsed.searchParams.get('k'), validItem.key);
    assert.equal(parsed.searchParams.get('e'), 'abc123def456');
    assert.equal(parsed.searchParams.get('u'), validItem.url);
  });

  it('supports pinAllowedS3OriginFromUrl for valid public HTTPS origins and rejects private/internal hosts', () => {
    const storage = createMockStorage();
    const posted = [];
    const swController = {
      postMessage(msg) {
        posted.push(msg);
      },
    };

    const pinned = pinAllowedS3OriginFromUrl(validItem.url, {
      storage,
      currentOrigin: 'https://gallery.example.com',
      swController,
    });
    assert.equal(pinned, validOrigin);
    assert.equal(storage.getItem(ALLOWED_S3_ORIGIN_STORAGE_KEY), validOrigin);
    assert.deepEqual(posted, [
      { type: 'SET_ALLOWED_S3_ORIGIN', origin: validOrigin },
    ]);

    const rejectedUrls = [
      'http://storage.yandexcloud.net/bucket/preview/2026/a/1.webp',
      'https://10.0.0.1/preview/2026/a/1.webp',
      'https://172.16.0.1/preview/2026/a/1.webp',
      'https://192.168.1.1/preview/2026/a/1.webp',
      'https://127.0.0.2/preview/2026/a/1.webp',
      'https://169.254.169.254/preview/2026/a/1.webp',
      'https://100.64.0.1/preview/2026/a/1.webp',
      'https://[::1]/preview/2026/a/1.webp',
      'https://[fc00::1]/preview/2026/a/1.webp',
      'https://[fe80::1]/preview/2026/a/1.webp',
      'https://[ff02::1]/preview/2026/a/1.webp',
      'https://printer.local/preview/2026/a/1.webp',
      'https://api.internal/preview/2026/a/1.webp',
      'https://backend.gallery-net/preview/2026/a/1.webp',
      'https://backend/preview/2026/a/1.webp',
    ];
    for (const bad of rejectedUrls) {
      assert.equal(
        pinAllowedS3OriginFromUrl(bad, {
          storage,
          currentOrigin: 'https://gallery.example.com',
          swController,
        }),
        '',
        `expected ${bad} to be rejected`,
      );
    }
    assert.equal(posted.length, 1);
  });

  it('supports album card objects (previewKey + thumbnailUrl) and offline cache lookup without signed url', () => {
    const card = {
      previewKey: 'preview/2026/adriatic/cover.webp',
      thumbnailUrl: null,
    };
    const resolved = resolvePreviewSrc(card, {
      controller: true,
      enabled: true,
      currentOrigin: 'https://gallery.example.com',
    });
    assert.equal(
      resolved,
      '/__pg_preview__?k=preview%2F2026%2Fadriatic%2Fcover.webp&e=v1',
    );
  });

  it('derives stable etag fallback from lastModified or size when etag is absent', () => {
    assert.equal(
      extractPreviewEtag({ lastModified: '2026-06-14T16:42:00.000Z' }),
      `lm_${Date.parse('2026-06-14T16:42:00.000Z')}`,
    );
    assert.equal(extractPreviewEtag({ size: 42100 }), 'sz_42100');
    assert.equal(extractPreviewEtag({}), 'v1');
  });

  it('rejects path traversal, control chars, non-preview keys, private IPs, and unsafe signed URLs', () => {
    assert.equal(
      isValidPreviewKey('preview/2026/adriatic/../secret.webp'),
      false,
    );
    assert.equal(
      isValidPreviewKey('original_photo/2026/adriatic/1.jpg'),
      false,
    );
    assert.equal(isValidPreviewKey('preview/2026/adriatic/1.webp\n'), false);
    assert.equal(isValidPreviewKey('preview/2026/adriatic/1.webp'), true);

    assert.equal(
      isBlockedPrivateOrInternalHost('10.0.0.1', 'gallery.example.com'),
      true,
    );
    assert.equal(
      isBlockedPrivateOrInternalHost('172.16.5.1', 'gallery.example.com'),
      true,
    );
    assert.equal(
      isBlockedPrivateOrInternalHost('192.168.0.1', 'gallery.example.com'),
      true,
    );
    assert.equal(
      isBlockedPrivateOrInternalHost('100.64.0.1', 'gallery.example.com'),
      true,
    );
    assert.equal(
      isBlockedPrivateOrInternalHost(
        '[::ffff:127.0.0.1]',
        'gallery.example.com',
      ),
      true,
    );
    assert.equal(
      isBlockedPrivateOrInternalHost('[fc00::1]', 'gallery.example.com'),
      true,
    );
    assert.equal(
      isBlockedPrivateOrInternalHost('[fe80::1]', 'gallery.example.com'),
      true,
    );
    assert.equal(
      isBlockedPrivateOrInternalHost(
        'storage.yandexcloud.net',
        'gallery.example.com',
      ),
      false,
    );

    const k = 'preview/2026/adriatic/1.webp';
    assert.equal(
      isSafePreviewSignedUrl(
        `https://storage.yandexcloud.net/bucket/${k}?X-Amz-Signature=abc`,
        k,
        {
          allowedOrigin: 'https://storage.yandexcloud.net',
          currentOrigin: 'https://gallery.example.com',
        },
      ),
      true,
    );
    assert.equal(
      isSafePreviewSignedUrl(`http://evil.example.com/bucket/${k}`, k, {
        allowedOrigin: 'https://storage.yandexcloud.net',
        currentOrigin: 'https://gallery.example.com',
      }),
      false,
    );
    assert.equal(
      isSafePreviewSignedUrl(
        `https://user:pass@storage.yandexcloud.net/bucket/${k}`,
        k,
        {
          allowedOrigin: 'https://storage.yandexcloud.net',
          currentOrigin: 'https://gallery.example.com',
        },
      ),
      false,
    );
    assert.equal(
      isSafePreviewSignedUrl(`https://169.254.169.254/${k}`, k, {
        allowedOrigin: 'https://169.254.169.254',
        currentOrigin: 'https://gallery.example.com',
      }),
      false,
    );
    assert.equal(
      isSafePreviewSignedUrl(
        'https://storage.yandexcloud.net/bucket/preview/2026/adriatic/other.webp',
        k,
        {
          allowedOrigin: 'https://storage.yandexcloud.net',
          currentOrigin: 'https://gallery.example.com',
        },
      ),
      false,
    );
  });

  it('evictOfflinePreviewKey removes cached entry and notifies SW with EVICT_PREVIEW_KEY', async () => {
    const k = 'preview/2026/adriatic/bad.webp';
    const stableUrl = `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k)}&e=etag9`;
    const cachesImpl = createMockCaches({
      [PREVIEW_CACHE_NAME]: {
        [stableUrl]: new Response('broken-opaque'),
      },
    });
    const posted = [];
    const swController = {
      postMessage(msg, ports) {
        posted.push(msg);
        ports?.[0]?.postMessage?.({ ok: true, evicted: 1 });
        ports?.[0]?.close?.();
      },
    };

    const ok = await evictOfflinePreviewKey(k, 'etag9', {
      cachesImpl,
      swController,
      currentOrigin: 'https://gallery.example.com',
    });
    assert.equal(ok, true);
    assert.equal(cachesImpl._stores.get(PREVIEW_CACHE_NAME).size, 0);
    assert.deepEqual(posted, [
      { type: 'EVICT_PREVIEW_KEY', key: k, etag: 'etag9' },
    ]);
  });

  it('ensurePersistentStorageIfEnabled retries after false and latches only when granted', async () => {
    let calls = 0;
    const navImpl = {
      storage: {
        async persist() {
          calls += 1;
          return calls >= 2;
        },
      },
    };
    const storage = createMockStorage();

    assert.equal(
      await ensurePersistentStorageIfEnabled({ storage, navImpl }),
      false,
    );
    assert.equal(
      await ensurePersistentStorageIfEnabled({ storage, navImpl }),
      true,
    );
    // Third call is latched true -> does not re-invoke persist()
    assert.equal(
      await ensurePersistentStorageIfEnabled({ storage, navImpl }),
      true,
    );
    assert.equal(calls, 2);
  });
});

describe('public/sw.js — clientId isolation, fail-closed SSRF, meta preservation, eviction & nav hygiene', () => {
  it('install calls skipWaiting and activate prunes obsolete caches (including legacy pg-shell-v1) then claims clients', async () => {
    const cachesImpl = createMockCaches({
      'pg-previews-v1': {},
      'pg-shell-v2': {},
      'pg-shell-v1': {
        'https://gallery.example.com/icon-192.png': new Response('old-icon'),
      },
      'pg-meta-v1': {},
      'pg-previews-v0': {
        'https://gallery.example.com/old': new Response('x'),
      },
      'legacy-cache': {
        'https://gallery.example.com/old2': new Response('y'),
      },
    });
    const sw = loadServiceWorkerSandbox({ cachesImpl });

    await sw.dispatchEvent('install');
    assert.equal(sw.calls.skipWaiting, 1);

    await sw.dispatchEvent('activate');
    assert.equal(sw.calls.clientsClaim, 1);
    const remaining = await cachesImpl.keys();
    assert.equal(await cachesImpl.has('pg-shell-v1'), false);
    assert.deepEqual(remaining.sort(), [
      'pg-meta-v1',
      'pg-previews-v1',
      'pg-shell-v2',
    ]);
  });

  it('[CRITICAL #1] blocks cross-site / empty-clientId / public-client / navigate access to /__pg_preview__', async () => {
    const k = 'preview/2026/trip/1.webp';
    const stableUrl = `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k)}&e=real_etag_9f8e7d`;
    const cachesImpl = createMockCaches({
      'pg-previews-v1': {
        [stableUrl]: new Response('SECRET_FAMILY_PHOTO_BYTES', { status: 200 }),
      },
    });
    const sw = loadServiceWorkerSandbox({
      origin: 'https://gallery.example.com',
      cachesImpl,
    });

    // 1. Cross-site <img> with empty clientId and wildcard e=v1 -> MUST be 403!
    const crossSiteEmptyClient = await sw.dispatchEvent('fetch', {
      clientId: '',
      request: new Request(
        `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k)}&e=v1`,
        { method: 'GET' },
      ),
    });
    assert.equal(crossSiteEmptyClient.status, 403);

    // 2. Cross-site clientId pointing to evil origin -> 403
    const evilClientRes = await sw.dispatchEvent('fetch', {
      clientId: 'win-evil',
      request: new Request(stableUrl, { method: 'GET' }),
    });
    assert.equal(evilClientRes.status, 403);

    // 3. Same-origin public /share/* or /login client -> 403
    const shareClientRes = await sw.dispatchEvent('fetch', {
      clientId: 'win-share',
      request: new Request(stableUrl, { method: 'GET' }),
    });
    assert.equal(shareClientRes.status, 403);

    const loginClientRes = await sw.dispatchEvent('fetch', {
      clientId: 'win-login',
      request: new Request(stableUrl, { method: 'GET' }),
    });
    assert.equal(loginClientRes.status, 403);

    // 4. Sec-Fetch-Site: cross-site even with valid clientId -> 403
    const crossSiteHeaderRes = await sw.dispatchEvent('fetch', {
      clientId: 'win-gallery',
      request: new Request(stableUrl, {
        method: 'GET',
        headers: { 'Sec-Fetch-Site': 'cross-site' },
      }),
    });
    assert.equal(crossSiteHeaderRes.status, 403);

    // 5. mode: 'navigate' -> 403
    const navRes = await sw.dispatchEvent('fetch', {
      clientId: 'win-gallery',
      request: {
        url: stableUrl,
        method: 'GET',
        mode: 'navigate',
        headers: new Headers(),
      },
    });
    assert.equal(navRes.status, 403);

    // 6. Verified same-origin gallery client succeeds (200)
    const legitRes = await sw.dispatchEvent('fetch', {
      clientId: 'win-gallery',
      request: new Request(stableUrl, { method: 'GET' }),
    });
    assert.equal(legitRes.status, 200);
    assert.equal(await legitRes.text(), 'SECRET_FAMILY_PHOTO_BYTES');
  });

  it('[CRITICAL #2] fails closed when allowedS3Origin is unset and blocks RFC1918, IPv6, .local, evil.com', async () => {
    const sw = loadServiceWorkerSandbox({
      origin: 'https://gallery.example.com',
      fetchImpl: async () => new Response('should-not-fetch', { status: 200 }),
    });
    const k = 'preview/2026/adriatic/1.webp';

    // Without SET_ALLOWED_S3_ORIGIN, ANY cross-origin preview URL fails closed (403)
    const unpinnedUrls = [
      `https://evil.com/${k}`,
      `https://storage.yandexcloud.net/bucket/${k}`,
      `https://10.0.0.1/${k}`,
      `https://172.16.0.1/${k}`,
      `https://192.168.1.1/${k}`,
      `https://127.0.0.2/${k}`,
      `https://169.254.169.254/${k}`,
      `https://100.64.0.1/${k}`,
      `https://[::1]/${k}`,
      `https://[fc00::1]/${k}`,
      `https://[fe80::1]/${k}`,
      `https://[ff02::1]/${k}`,
      `https://printer.local/${k}`,
      `https://backend.gallery-net/${k}`,
      `http://s3.example.com/b/${k}`,
      `https://user:pass@s3.example.com/b/${k}`,
    ];

    for (const u of unpinnedUrls) {
      const res = await sw.dispatchEvent('fetch', {
        clientId: 'win-gallery',
        request: new Request(
          `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k)}&e=abc&u=${encodeURIComponent(u)}`,
          { method: 'GET' },
        ),
      });
      assert.equal(res.status, 403, `expected 403 for ${u}, got ${res.status}`);
    }

    // Attempt to pin private/internal origins via SET_ALLOWED_S3_ORIGIN -> rejected (returns '')
    for (const badOrigin of [
      'https://10.0.0.1',
      'https://192.168.1.1',
      'https://[::1]',
      'https://[fc00::1]',
      'https://printer.local',
      'https://backend.gallery-net',
    ]) {
      let reply = null;
      await sw.dispatchEvent('message', {
        data: { type: 'SET_ALLOWED_S3_ORIGIN', origin: badOrigin },
        ports: [
          {
            postMessage(m) {
              reply = m;
            },
          },
        ],
      });
      assert.equal(reply.origin, '', `expected ${badOrigin} not to be pinned`);
    }

    assert.equal(sw.calls.fetchCalls.length, 0);
  });

  it('[CRITICAL #3] CLEAR_ALL_CACHES wipes private caches and pinned allowedS3Origin while preserving offlineEnabled preference', async () => {
    const sw = loadServiceWorkerSandbox({
      origin: 'https://gallery.example.com',
      fetchImpl: async () =>
        new Response('image-bytes', {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        }),
    });

    await sw.dispatchEvent('message', {
      data: {
        type: 'SET_ALLOWED_S3_ORIGIN',
        origin: 'https://storage.yandexcloud.net',
      },
      ports: [{ postMessage() {} }],
    });
    await sw.dispatchEvent('message', {
      data: { type: 'SET_OFFLINE_ENABLED', enabled: false },
      ports: [{ postMessage() {} }],
    });

    // Seed private caches & share target DB
    const pCache = await sw.cachesImpl.open('pg-previews-v1');
    await pCache.put(
      'https://gallery.example.com/__pg_preview__?k=preview%2F2026%2Fa%2F1.webp&e=1',
      new Response('secret'),
    );
    const sCache = await sw.cachesImpl.open('pg-shell-v2');
    await sCache.put(
      'https://gallery.example.com/index.html',
      new Response('<html></html>'),
    );

    // Trigger CLEAR_ALL_CACHES (as on 401 / logout)
    await sw.dispatchEvent('message', {
      data: { type: 'CLEAR_ALL_CACHES' },
      ports: [{ postMessage() {} }],
    });

    // Private caches gone, pg-meta-v1 preserved (with offlineEnabled=false), allowedS3Origin cleared
    assert.equal(await sw.cachesImpl.has('pg-previews-v1'), false);
    assert.equal(await sw.cachesImpl.has('pg-shell-v2'), false);
    assert.equal(await sw.cachesImpl.has('pg-meta-v1'), true);

    const k = 'preview/2026/adriatic/1.webp';
    // Previously pinned S3 origin is cleared on logout/401 -> fails closed (403) until re-pinned
    const afterClearRes = await sw.dispatchEvent('fetch', {
      clientId: 'win-gallery',
      request: new Request(
        `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k)}&e=e1&u=${encodeURIComponent(`https://storage.yandexcloud.net/bucket/${k}`)}`,
      ),
    });
    assert.equal(afterClearRes.status, 403);

    // Re-pinning after new login preserves offlineEnabled=false without populating pg-previews-v1
    await sw.dispatchEvent('message', {
      data: {
        type: 'SET_ALLOWED_S3_ORIGIN',
        origin: 'https://storage.yandexcloud.net',
      },
      ports: [{ postMessage() {} }],
    });
    const validRes = await sw.dispatchEvent('fetch', {
      clientId: 'win-gallery',
      request: new Request(
        `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k)}&e=e1&u=${encodeURIComponent(`https://storage.yandexcloud.net/bucket/${k}`)}`,
      ),
    });
    assert.equal(validRes.status, 200);
    assert.equal(await sw.cachesImpl.has('pg-previews-v1'), false);
  });

  it('caches CORS image/* previews under stable (k, e) keys without signed URLs, prunes old etags, handles EVICT_PREVIEW_KEY & QuotaExceededError', async () => {
    const cachesImpl = createMockCaches({}, { failFirstPutWithQuota: true });
    const sw = loadServiceWorkerSandbox({
      origin: 'https://gallery.example.com',
      cachesImpl,
      fetchImpl: async () =>
        new Response('image-bytes', {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        }),
    });

    await sw.dispatchEvent('message', {
      data: {
        type: 'SET_ALLOWED_S3_ORIGIN',
        origin: 'https://storage.yandexcloud.net',
      },
      ports: [{ postMessage() {} }],
    });

    const k = 'preview/2026/adriatic/100.webp';
    const signedUrl1 = `https://storage.yandexcloud.net/bucket/${k}?X-Amz-Signature=secret-one`;
    const proxyUrl1 = `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k)}&e=etag1&u=${encodeURIComponent(signedUrl1)}`;

    // 1. Cache miss recovers from QuotaExceededError, fetches with cors + omit + no-referrer, and stores stable key
    const res1 = await sw.dispatchEvent('fetch', {
      clientId: 'win-gallery',
      request: new Request(proxyUrl1, { method: 'GET' }),
    });
    assert.equal(res1.status, 200);
    assert.equal(sw.calls.fetchCalls.length, 1);
    assert.equal(sw.calls.fetchCalls[0].init.mode, 'cors');
    assert.equal(sw.calls.fetchCalls[0].init.credentials, 'omit');
    assert.equal(sw.calls.fetchCalls[0].init.referrerPolicy, 'no-referrer');
    assert.equal(sw.calls.fetchCalls[0].init.cache, 'no-store');

    const previewStore = sw.cachesImpl._stores.get('pg-previews-v1');
    const storedKeys = Array.from(previewStore.keys());
    assert.deepEqual(storedKeys, [
      `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k)}&e=etag1`,
    ]);
    assert.equal(storedKeys[0].includes('X-Amz-Signature'), false);

    // 2. Cache hit with rotated signed URL -> 0 extra network calls
    const signedUrl2 = `https://storage.yandexcloud.net/bucket/${k}?X-Amz-Signature=secret-two`;
    const proxyUrl1Rotated = `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k)}&e=etag1&u=${encodeURIComponent(signedUrl2)}`;
    const res2 = await sw.dispatchEvent('fetch', {
      clientId: 'win-gallery',
      request: new Request(proxyUrl1Rotated, { method: 'GET' }),
    });
    assert.equal(res2.status, 200);
    assert.equal(sw.calls.fetchCalls.length, 1);

    // 3. New etag replaces and prunes old etag1
    const proxyUrlEtag2 = `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k)}&e=etag2&u=${encodeURIComponent(signedUrl2)}`;
    const res3 = await sw.dispatchEvent('fetch', {
      clientId: 'win-gallery',
      request: new Request(proxyUrlEtag2, { method: 'GET' }),
    });
    assert.equal(res3.status, 200);
    assert.deepEqual(Array.from(previewStore.keys()), [
      `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k)}&e=etag2`,
    ]);

    // 4. GET_PREVIEW_STATS returns exact count & approxBytes
    let statsReply = null;
    await sw.dispatchEvent('message', {
      data: { type: 'GET_PREVIEW_STATS' },
      ports: [
        {
          postMessage(msg) {
            statsReply = msg;
          },
        },
      ],
    });
    assert.deepEqual({ ...statsReply }, { count: 1, approxBytes: 38000 });

    // 5. [IMPORTANT #4] EVICT_PREVIEW_KEY removes broken cached entry
    let evictReply = null;
    await sw.dispatchEvent('message', {
      data: { type: 'EVICT_PREVIEW_KEY', key: k, etag: 'etag2' },
      ports: [
        {
          postMessage(msg) {
            evictReply = msg;
          },
        },
      ],
    });
    assert.equal(evictReply.ok, true);
    assert.equal(evictReply.evicted, 1);
    assert.equal(previewStore.size, 0);
  });

  it('clears corsUnsupportedOrigins on CLEAR_ALL_CACHES so re-login re-checks CORS support', async () => {
    let allowCors = false;
    const sw = loadServiceWorkerSandbox({
      origin: 'https://gallery.example.com',
      fetchImpl: async (_url, init) => {
        if (init?.mode === 'cors' && !allowCors) {
          throw new TypeError('CORS blocked');
        }
        if (init?.mode === 'no-cors') {
          const opaque = {
            ok: false,
            status: 0,
            type: 'opaque',
            headers: new Headers(),
            clone() {
              return { ...opaque };
            },
          };
          return opaque;
        }
        return new Response('cors-img', {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        });
      },
    });

    await sw.dispatchEvent('message', {
      data: {
        type: 'SET_ALLOWED_S3_ORIGIN',
        origin: 'https://storage.yandexcloud.net',
      },
      ports: [{ postMessage() {} }],
    });

    const k1 = 'preview/2026/trip/c1.webp';
    const k2 = 'preview/2026/trip/c2.webp';
    await sw.dispatchEvent('fetch', {
      clientId: 'win-gallery',
      request: new Request(
        `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k1)}&e=e1&u=${encodeURIComponent(`https://storage.yandexcloud.net/b/${k1}`)}`,
      ),
    });
    // 2nd fetch skips cors -> directly no-cors
    await sw.dispatchEvent('fetch', {
      clientId: 'win-gallery',
      request: new Request(
        `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k2)}&e=e1&u=${encodeURIComponent(`https://storage.yandexcloud.net/b/${k2}`)}`,
      ),
    });
    assert.deepEqual(
      sw.calls.fetchCalls.map((c) => c.init.mode),
      ['cors', 'no-cors', 'no-cors'],
    );

    // Logout clears corsUnsupportedOrigins; re-login tries cors again
    allowCors = true;
    await sw.dispatchEvent('message', {
      data: { type: 'CLEAR_ALL_CACHES' },
      ports: [{ postMessage() {} }],
    });
    await sw.dispatchEvent('message', {
      data: {
        type: 'SET_ALLOWED_S3_ORIGIN',
        origin: 'https://storage.yandexcloud.net',
      },
      ports: [{ postMessage() {} }],
    });
    const k3 = 'preview/2026/trip/c3.webp';
    const res3 = await sw.dispatchEvent('fetch', {
      clientId: 'win-gallery',
      request: new Request(
        `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k3)}&e=e1&u=${encodeURIComponent(`https://storage.yandexcloud.net/b/${k3}`)}`,
      ),
    });
    assert.equal(res3.status, 200);
    assert.equal(sw.calls.fetchCalls[3].init.mode, 'cors');
  });

  it('[IMPORTANT #6] never caches /auth or /login or /share/* navigation and refuses text/html under /assets/*', async () => {
    let online = true;
    const sw = loadServiceWorkerSandbox({
      origin: 'https://gallery.example.com',
      fetchImpl: async (req) => {
        if (!online) throw new TypeError('offline');
        const url = typeof req === 'string' ? req : req.url;
        const isValidJs = url.endsWith('/assets/app-ok.js');
        const headers = new Headers({
          'Content-Type': isValidJs
            ? 'application/javascript; charset=utf-8'
            : 'text/html; charset=utf-8',
        });
        const mockRes = {
          ok: true,
          status: 200,
          type: 'basic',
          headers,
          clone() {
            return { ...mockRes };
          },
          text: async () =>
            isValidJs ? 'console.log(1);' : `<html>${url}</html>`,
        };
        return mockRes;
      },
    });

    // /auth, /login, /share/* must NOT populate pg-shell-v2
    for (const pathName of [
      '/auth',
      '/auth/callback',
      '/login',
      '/share/tok',
    ]) {
      const r = await sw.dispatchEvent('fetch', {
        request: {
          url: `https://gallery.example.com${pathName}`,
          method: 'GET',
          mode: 'navigate',
        },
      });
      assert.equal(r.status, 200);
    }
    assert.equal(await sw.cachesImpl.has('pg-shell-v2'), false);

    // /assets/Lightbox-OLD.js returning Caddy SPA text/html fallback must NOT be cached
    const spaFallbackAsset = await sw.dispatchEvent('fetch', {
      request: new Request(
        'https://gallery.example.com/assets/Lightbox-OLD.js',
      ),
    });
    assert.equal(spaFallbackAsset.status, 200);
    const shellStore = sw.cachesImpl._stores.get('pg-shell-v2');
    assert.equal(
      shellStore?.has('https://gallery.example.com/assets/Lightbox-OLD.js') ||
        false,
      false,
    );

    // Real JS asset IS cached
    const realJsAsset = await sw.dispatchEvent('fetch', {
      request: new Request('https://gallery.example.com/assets/app-ok.js'),
    });
    assert.equal(realJsAsset.status, 200);
    assert.equal(
      shellStore.has('https://gallery.example.com/assets/app-ok.js'),
      true,
    );

    // Gallery navigation caches /index.html
    const homeRes = await sw.dispatchEvent('fetch', {
      request: {
        url: 'https://gallery.example.com/',
        method: 'GET',
        mode: 'navigate',
      },
    });
    assert.equal(homeRes.status, 200);

    // Offline checks
    online = false;
    const offlineGallery = await sw.dispatchEvent('fetch', {
      request: {
        url: 'https://gallery.example.com/2026/adriatic',
        method: 'GET',
        mode: 'navigate',
      },
    });
    assert.equal(offlineGallery.status, 200);

    for (const sensitivePath of ['/auth', '/login', '/share/tok']) {
      const r = await sw.dispatchEvent('fetch', {
        request: {
          url: `https://gallery.example.com${sensitivePath}`,
          method: 'GET',
          mode: 'navigate',
        },
      });
      assert.equal(r.status, 503);
    }

    // Offline uncached /assets/* returns 503 with exactly ONE fetch attempt (no redundant retry in catch)
    const fetchesBefore = sw.calls.fetchCalls.length;
    const offlineAsset = await sw.dispatchEvent('fetch', {
      request: new Request('https://gallery.example.com/assets/missing.js'),
    });
    assert.equal(offlineAsset.status, 503);
    assert.equal(sw.calls.fetchCalls.length - fetchesBefore, 1);
  });

  it('[CRITICAL #2] cacheEpoch blocks in-flight preview/shell/asset/icon fetches from writing to Cache Storage after CLEAR_ALL_CACHES, CLEAR_PREVIEW_CACHE, or SET_OFFLINE_ENABLED(false)', async () => {
    const deferredResolvers = new Map();
    const waitForFetchStart = new Map();
    const fetchStartedPromises = new Map();

    const createDeferred = (key) => {
      let resolve;
      const promise = new Promise((r) => {
        resolve = r;
      });
      deferredResolvers.set(key, resolve);
      let markStarted;
      fetchStartedPromises.set(
        key,
        new Promise((r) => {
          markStarted = r;
        }),
      );
      waitForFetchStart.set(key, markStarted);
      return promise;
    };

    const sw = loadServiceWorkerSandbox({
      origin: 'https://gallery.example.com',
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input.url;
        for (const [key, markStarted] of waitForFetchStart.entries()) {
          if (url.includes(key)) {
            markStarted();
            return deferredResolvers.get(key).__promise;
          }
        }
        return new Response('ok', { status: 200 });
      },
    });

    await sw.dispatchEvent('message', {
      data: {
        type: 'SET_ALLOWED_S3_ORIGIN',
        origin: 'https://storage.yandexcloud.net',
      },
      ports: [{ postMessage() {} }],
    });

    const makeControllable = (key) => {
      const p = createDeferred(key);
      const resolve = deferredResolvers.get(key);
      resolve.__promise = p;
      return {
        started: fetchStartedPromises.get(key),
        resolve,
      };
    };

    const makeBasicResponse = (body, contentType) => {
      const headers = new Headers({ 'Content-Type': contentType });
      const res = {
        ok: true,
        status: 200,
        type: 'basic',
        headers,
        clone() {
          return { ...res };
        },
        text: async () => body,
      };
      return res;
    };

    // 1. In-flight preview + nav + asset + icon resolved AFTER CLEAR_ALL_CACHES
    const k1 = 'preview/2026/trip/inflight1.webp';
    const preview1 = makeControllable('inflight1.webp');
    const nav1 = makeControllable('/2026/navonly');
    const asset1 = makeControllable('/assets/chunk-inflight.js');
    const icon1 = makeControllable('/icon-192.png');

    const previewFetchP = sw.dispatchEvent('fetch', {
      clientId: 'win-gallery',
      request: new Request(
        `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k1)}&e=e1&u=${encodeURIComponent(`https://storage.yandexcloud.net/bucket/${k1}`)}`,
      ),
    });
    const navFetchP = sw.dispatchEvent('fetch', {
      request: {
        url: 'https://gallery.example.com/2026/navonly',
        method: 'GET',
        mode: 'navigate',
      },
    });
    const assetFetchP = sw.dispatchEvent('fetch', {
      request: new Request(
        'https://gallery.example.com/assets/chunk-inflight.js',
      ),
    });
    const iconFetchP = sw.dispatchEvent('fetch', {
      request: new Request('https://gallery.example.com/icon-192.png'),
    });

    await Promise.all([
      preview1.started,
      nav1.started,
      asset1.started,
      icon1.started,
    ]);

    // Trigger CLEAR_ALL_CACHES (logout / 401) while all 4 fetches are in-flight
    await sw.dispatchEvent('message', {
      data: { type: 'CLEAR_ALL_CACHES' },
      ports: [{ postMessage() {} }],
    });

    preview1.resolve(
      new Response('SECRET_BYTES', {
        status: 200,
        headers: { 'Content-Type': 'image/webp' },
      }),
    );
    nav1.resolve(makeBasicResponse('<html>shell</html>', 'text/html'));
    asset1.resolve(
      makeBasicResponse('console.log(1);', 'application/javascript'),
    );
    icon1.resolve(makeBasicResponse('png-bytes', 'image/png'));

    const [pRes, nRes, aRes, iRes] = await Promise.all([
      previewFetchP,
      navFetchP,
      assetFetchP,
      iconFetchP,
    ]);
    assert.equal(pRes.status, 200);
    assert.equal(nRes.status, 200);
    assert.equal(aRes.status, 200);
    assert.equal(iRes.status, 200);

    // None of the stale in-flight fetches may re-populate Cache Storage!
    assert.equal(await sw.cachesImpl.has('pg-previews-v1'), false);
    assert.equal(await sw.cachesImpl.has('pg-shell-v2'), false);

    // Re-pin S3 origin for subsequent session tests (CLEAR_ALL_CACHES wiped pinned origin)
    await sw.dispatchEvent('message', {
      data: {
        type: 'SET_ALLOWED_S3_ORIGIN',
        origin: 'https://storage.yandexcloud.net',
      },
      ports: [{ postMessage() {} }],
    });

    // 2. In-flight preview resolved AFTER CLEAR_PREVIEW_CACHE must NOT cache
    const k2 = 'preview/2026/trip/inflight2.webp';
    const preview2 = makeControllable('inflight2.webp');
    const preview2P = sw.dispatchEvent('fetch', {
      clientId: 'win-gallery',
      request: new Request(
        `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k2)}&e=e2&u=${encodeURIComponent(`https://storage.yandexcloud.net/bucket/${k2}`)}`,
      ),
    });
    await preview2.started;
    await sw.dispatchEvent('message', {
      data: { type: 'CLEAR_PREVIEW_CACHE' },
      ports: [{ postMessage() {} }],
    });
    preview2.resolve(
      new Response('SECRET_BYTES_2', {
        status: 200,
        headers: { 'Content-Type': 'image/webp' },
      }),
    );
    assert.equal((await preview2P).status, 200);
    assert.equal(await sw.cachesImpl.has('pg-previews-v1'), false);

    // 3. In-flight preview resolved AFTER SET_OFFLINE_ENABLED(false) must NOT cache
    const k3 = 'preview/2026/trip/inflight3.webp';
    const preview3 = makeControllable('inflight3.webp');
    const preview3P = sw.dispatchEvent('fetch', {
      clientId: 'win-gallery',
      request: new Request(
        `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k3)}&e=e3&u=${encodeURIComponent(`https://storage.yandexcloud.net/bucket/${k3}`)}`,
      ),
    });
    await preview3.started;
    await sw.dispatchEvent('message', {
      data: { type: 'SET_OFFLINE_ENABLED', enabled: false },
      ports: [{ postMessage() {} }],
    });
    preview3.resolve(
      new Response('SECRET_BYTES_3', {
        status: 200,
        headers: { 'Content-Type': 'image/webp' },
      }),
    );
    assert.equal((await preview3P).status, 200);
    assert.equal(await sw.cachesImpl.has('pg-previews-v1'), false);
  });

  it('handles POST /share-target into IndexedDB, reports ?dropped=N over 15 files, and allows offline shell fallback for /share-target', async () => {
    let online = true;
    const sw = loadServiceWorkerSandbox({
      origin: 'https://gallery.example.com',
      fetchImpl: async () => {
        if (!online) throw new TypeError('offline');
        const headers = new Headers({
          'Content-Type': 'text/html; charset=utf-8',
        });
        const mockRes = {
          ok: true,
          status: 200,
          type: 'basic',
          headers,
          clone() {
            return { ...mockRes };
          },
          text: async () => '<html>shell</html>',
        };
        return mockRes;
      },
    });

    const form = new FormData();
    form.append(
      'media',
      new File(['hello-photo'], 'beach.jpg', { type: 'image/jpeg' }),
    );
    form.append(
      'media',
      new File(['hello-video'], 'clip.mp4', { type: 'video/mp4' }),
    );

    const req = {
      url: 'https://gallery.example.com/share-target',
      method: 'POST',
      async formData() {
        return form;
      },
    };

    const res = await sw.dispatchEvent('fetch', { request: req });
    assert.equal(res.status, 303);
    assert.equal(
      res.headers.get('location'),
      'https://gallery.example.com/share-target?received=1',
    );

    const stored = sw.idbImpl._stores.get('shared_files') || [];
    assert.equal(stored.length, 2);
    assert.equal(stored[0].name, 'beach.jpg');
    assert.equal(stored[1].name, 'clip.mp4');

    // Sending 153 files (> 150) saves 150 and redirects with ?received=1&dropped=3
    const overflowForm = new FormData();
    for (let i = 1; i <= 153; i += 1) {
      overflowForm.append(
        'media',
        new File([`bytes-${i}`], `img-${i}.jpg`, { type: 'image/jpeg' }),
      );
    }
    const overflowRes = await sw.dispatchEvent('fetch', {
      request: {
        url: 'https://gallery.example.com/share-target',
        method: 'POST',
        async formData() {
          return overflowForm;
        },
      },
    });
    assert.equal(overflowRes.status, 303);
    assert.equal(
      overflowRes.headers.get('location'),
      'https://gallery.example.com/share-target?received=1&dropped=3',
    );
    assert.equal((sw.idbImpl._stores.get('shared_files') || []).length, 150);

    // Seed cached shell via '/' navigation online, then verify offline /share-target falls back to shell
    await sw.dispatchEvent('fetch', {
      request: {
        url: 'https://gallery.example.com/',
        method: 'GET',
        mode: 'navigate',
      },
    });
    online = false;
    const offlineShareTarget = await sw.dispatchEvent('fetch', {
      request: {
        url: 'https://gallery.example.com/share-target?received=1',
        method: 'GET',
        mode: 'navigate',
      },
    });
    assert.equal(offlineShareTarget.status, 200);
    // Sensitive routes remain 503 offline
    const offlineLogin = await sw.dispatchEvent('fetch', {
      request: {
        url: 'https://gallery.example.com/login',
        method: 'GET',
        mode: 'navigate',
      },
    });
    assert.equal(offlineLogin.status, 503);
  });

  it('sanitizes Web Push notification payloads and rejects external click URLs', async () => {
    const sw = loadServiceWorkerSandbox({
      origin: 'https://gallery.example.com',
    });

    await sw.dispatchEvent('push', {
      data: {
        json: () => ({
          title: 'Новые фото',
          body: 'Василий добавил(а) 4 фото в «Адриатика»',
          url: 'https://evil.example.com/phish',
          tag: 'album-2026-adriatic',
        }),
      },
    });

    assert.equal(sw.calls.notifications.length, 1);
    assert.equal(sw.calls.notifications[0].options.icon, '/icon-192.png');
    assert.equal(sw.calls.notifications[0].options.badge, '/badge-72.png');
    assert.equal(sw.calls.notifications[0].options.renotify, false);
    assert.equal(sw.calls.notifications[0].options.data.url, '/');

    await sw.dispatchEvent('push', {
      data: {
        json: () => ({
          title: 'Новые фото',
          body: 'Добавлено 2 фото',
          url: '/2026/adriatic',
          tag: 'album-2026-adriatic',
        }),
      },
    });
    assert.equal(sw.calls.notifications[1].options.data.url, '/2026/adriatic');

    let closed = false;
    await sw.dispatchEvent('notificationclick', {
      notification: {
        data: { url: '/2026/adriatic' },
        close() {
          closed = true;
        },
      },
    });
    assert.equal(closed, true);
    assert.deepEqual(sw.calls.openedWindows, [
      'https://gallery.example.com/2026/adriatic',
    ]);
  });
});

describe('clearAllOfflineCaches — instant security wipe preserving non-private meta', () => {
  it('deletes private pg-* caches, gallery_* localStorage keys, share queue, and preserves pg-meta-v1', async () => {
    const storage = createMockStorage({
      gallery_items_cache_v2: '{"2026/a":{}}',
      gallery_cards_cache: '{"cards":[]}',
      [LAST_UPLOAD_FOLDER_KEY]: '2026/adriatic',
      pg_install_dismissed: '1',
      [ALLOWED_S3_ORIGIN_STORAGE_KEY]: 'https://storage.yandexcloud.net',
    });
    const cachesImpl = createMockCaches({
      [PREVIEW_CACHE_NAME]: {
        'https://gallery.example.com/__pg_preview__?k=preview%2F2026%2Fa%2F1.webp&e=1':
          new Response('x'),
      },
      [`${CACHE_PREFIX}shell-v2`]: {
        'https://gallery.example.com/index.html': new Response('html'),
      },
      [META_CACHE_NAME]: {
        'https://gallery.example.com/__pg_meta__/offline-enabled': new Response(
          '0',
        ),
      },
      'unrelated-cache': {
        'https://example.com/a': new Response('keep'),
      },
    });
    const idb = createMockIndexedDb();
    idb._stores.set('shared_files', [
      { file: new File(['abc'], 'a.jpg', { type: 'image/jpeg' }) },
    ]);

    const swMessages = [];
    const swController = {
      postMessage(msg, ports) {
        swMessages.push(msg);
        ports?.[0]?.postMessage?.({ ok: true });
        ports?.[0]?.close?.();
      },
    };

    const clearRes = await clearAllOfflineCaches({
      cachesImpl,
      storage,
      idb,
      swController,
    });
    assert.equal(clearRes.ok, true);
    assert.deepEqual(clearRes.errors, []);

    // Private pg-* caches wiped, pg-meta-v1 and unrelated preserved
    assert.deepEqual((await cachesImpl.keys()).sort(), [
      META_CACHE_NAME,
      'unrelated-cache',
    ]);

    // All gallery_* keys and dynamically pinned S3 origin wiped; device UI prefs preserved
    assert.equal(storage.getItem('gallery_items_cache_v2'), null);
    assert.equal(storage.getItem('gallery_cards_cache'), null);
    assert.equal(storage.getItem(LAST_UPLOAD_FOLDER_KEY), null);
    assert.equal(storage.getItem(ALLOWED_S3_ORIGIN_STORAGE_KEY), null);
    assert.equal(storage.getItem('pg_install_dismissed'), '1');

    // Share target IndexedDB cleared
    assert.equal((idb._stores.get('shared_files') || []).length, 0);

    // SW received CLEAR_ALL_CACHES
    assert.deepEqual(swMessages, [{ type: 'CLEAR_ALL_CACHES' }]);
  });
});

describe('shareTargetQueue — folder persistence & IndexedDB queue', () => {
  it('stores and validates last upload folder path', () => {
    const storage = createMockStorage();
    setLastUploadFolder('/2026/adriatic/', storage);
    assert.equal(getLastUploadFolder(storage), '2026/adriatic');

    setLastUploadFolder('../etc/passwd', storage);
    assert.equal(getLastUploadFolder(storage), '2026/adriatic');

    storage.setItem(LAST_UPLOAD_FOLDER_KEY, 'invalid-folder');
    assert.equal(getLastUploadFolder(storage), '');
  });

  it('peeks, consumes atomically, and clears shared files from IndexedDB', async () => {
    const idb = createMockIndexedDb();
    const f1 = new File(['photo1'], 'one.jpg', { type: 'image/jpeg' });
    const f2 = new File(['photo2'], 'two.jpg', { type: 'image/jpeg' });
    idb._stores.set('shared_files', [
      { file: f1, name: f1.name, type: f1.type },
      { file: f2, name: f2.name, type: f2.type },
    ]);

    assert.equal(await peekShareTargetCount({ idb }), 2);

    const consumed = await consumeShareTargetFiles({ idb });
    assert.equal(consumed.length, 2);
    assert.equal(consumed[0].name, 'one.jpg');
    assert.equal(consumed[1].name, 'two.jpg');

    assert.equal(await peekShareTargetCount({ idb }), 0);

    idb._stores.set('shared_files', [{ file: f1, name: f1.name }]);
    await clearShareTargetQueue({ idb });
    assert.equal(await peekShareTargetCount({ idb }), 0);
  });
});

describe('pushNotifications — VAPID base64url -> Uint8Array', () => {
  it('decodes standard 65-byte uncompressed P-256 VAPID base64url key accurately', () => {
    const rawKey = new Uint8Array(65);
    rawKey[0] = 0x04;
    for (let i = 1; i < 65; i += 1) {
      rawKey[i] = (i * 37 + 11) & 0xff;
    }
    const base64url = Buffer.from(rawKey).toString('base64url');
    assert.equal(base64url.includes('='), false);

    const decoded = urlBase64ToUint8Array(base64url);
    assert.ok(decoded instanceof Uint8Array);
    assert.equal(decoded.length, 65);
    assert.deepEqual(Array.from(decoded), Array.from(rawKey));
  });

  it('rejects empty or invalid VAPID key strings', () => {
    assert.throws(() => urlBase64ToUint8Array(''));
    assert.throws(() => urlBase64ToUint8Array('   '));
    assert.throws(() => urlBase64ToUint8Array('not valid!@#'));
  });
});

describe('pushNotifications — sendTestPush', () => {
  it('posts current subscription endpoint to /api/push/test and returns counts on 200', async () => {
    setLanguageLocal('ru');
    let calledUrl = null;
    let calledInit = null;
    const csrfFetch = async (url, init) => {
      calledUrl = url;
      calledInit = init;
      return {
        ok: true,
        status: 200,
        json: async () => ({ sent: 1, expired: 0, failed: 0, total: 1 }),
      };
    };

    const result = await sendTestPush(csrfFetch, {
      getSubscription: async () => ({
        endpoint: 'https://fcm.googleapis.com/fcm/send/test-sub-1',
      }),
    });

    assert.equal(calledUrl, '/api/push/test');
    assert.equal(calledInit.method, 'POST');
    assert.deepEqual(JSON.parse(calledInit.body), {
      endpoint: 'https://fcm.googleapis.com/fcm/send/test-sub-1',
    });
    assert.equal(result.ok, true);
    assert.equal(result.sent, 1);
    assert.equal(result.expired, 0);
    assert.equal(result.failed, 0);
    assert.equal(result.status, 200);
    assert.ok(result.message.length > 0);
  });

  it('#14: refuses to send {} when local SW subscription is null or throws', async () => {
    let fetchCalls = 0;
    const csrfFetch = async () => {
      fetchCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ sent: 2, expired: 0, failed: 0 }),
      };
    };

    setLanguageLocal('ru');
    const nullResult = await sendTestPush(csrfFetch, {
      getSubscription: async () => null,
    });
    assert.equal(fetchCalls, 0);
    assert.equal(nullResult.ok, false);
    assert.equal(nullResult.reason, 'no_local_subscription');
    assert.equal(nullResult.sent, 0);
    assert.ok(nullResult.message.length > 0);

    setLanguageLocal('en');
    try {
      const throwResult = await sendTestPush(csrfFetch, {
        getSubscription: async () => {
          throw new Error('PushManager unavailable');
        },
      });
      assert.equal(fetchCalls, 0);
      assert.equal(throwResult.ok, false);
      assert.equal(throwResult.reason, 'no_local_subscription');
      assert.doesNotMatch(throwResult.message, /[А-Яа-яЁё]/);
    } finally {
      setLanguageLocal('ru');
    }
  });

  it('maps 404, 429, 502, 503 and network errors to localized messages without Russian leakage in EN', async () => {
    const activeSub = async () => ({
      endpoint: 'https://fcm.googleapis.com/fcm/send/test-sub-1',
    });
    setLanguageLocal('en');
    try {
      const res404 = await sendTestPush(
        async () => ({
          ok: false,
          status: 404,
          json: async () => ({
            message: 'Подписка на уведомления не найдена',
          }),
        }),
        { getSubscription: activeSub },
      );
      assert.equal(res404.ok, false);
      assert.equal(res404.status, 404);
      assert.doesNotMatch(res404.message, /[А-Яа-яЁё]/);

      const res429 = await sendTestPush(
        async () => ({
          ok: false,
          status: 429,
          json: async () => ({ message: 'Слишком много запросов' }),
        }),
        { getSubscription: activeSub },
      );
      assert.equal(res429.ok, false);
      assert.equal(res429.status, 429);
      assert.doesNotMatch(res429.message, /[А-Яа-яЁё]/);

      const res502 = await sendTestPush(
        async () => ({
          ok: false,
          status: 502,
          json: async () => ({
            sent: 0,
            expired: 1,
            failed: 1,
            message: 'Не удалось доставить тестовое уведомление',
          }),
        }),
        { getSubscription: activeSub },
      );
      assert.equal(res502.ok, false);
      assert.equal(res502.status, 502);
      assert.equal(res502.expired, 1);
      assert.equal(res502.failed, 1);
      assert.doesNotMatch(res502.message, /[А-Яа-яЁё]/);

      const res503 = await sendTestPush(
        async () => ({
          ok: false,
          status: 503,
          json: async () => ({}),
        }),
        { getSubscription: activeSub },
      );
      assert.equal(res503.ok, false);
      assert.equal(res503.status, 503);
      assert.doesNotMatch(res503.message, /[А-Яа-яЁё]/);

      const resNet = await sendTestPush(
        async () => {
          throw new TypeError('Failed to fetch');
        },
        { getSubscription: activeSub },
      );
      assert.equal(resNet.ok, false);
      assert.equal(resNet.status, 0);
      assert.doesNotMatch(resNet.message, /[А-Яа-яЁё]/);
    } finally {
      setLanguageLocal('ru');
    }
  });
});

describe('chunkedUpload — notifyFamily & notifyBatchId forwarding', () => {
  it('forwards notifyFamily and notifyBatchId to /multipart/init and /multipart/:id/complete', async () => {
    const recordedBodies = {};
    const fakeFile = {
      name: 'vacation.mp4',
      type: 'video/mp4',
      size: 1024,
      slice(start, end) {
        return { size: Math.max(0, end - start) };
      },
    };

    const fetchImpl = async (url, opts) => {
      if (url.endsWith('/init')) {
        recordedBodies.init = JSON.parse(opts.body);
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({
            uploadId: 'up-notify-test',
            partSize: 1024,
          }),
        };
      }
      if (url.endsWith('/up-notify-test/complete')) {
        recordedBodies.complete = JSON.parse(opts.body);
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({
            status: 'success',
            file: { success: true, statusKey: 'job-1' },
          }),
        };
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    await uploadVideoChunked({
      file: fakeFile,
      folderPath: '2026/adriatic',
      notifyFamily: false,
      notifyBatchId: 'batch-uuid-42',
      fetchImpl,
      putPartImpl: async () => ({ status: 'success' }),
      getCsrfToken: async () => 'csrf-ok',
      invalidateCsrfToken: () => {},
    });

    assert.equal(recordedBodies.init.notifyFamily, false);
    assert.equal(recordedBodies.init.notifyBatchId, 'batch-uuid-42');
    assert.equal(recordedBodies.complete.notifyFamily, false);
    assert.equal(recordedBodies.complete.notifyBatchId, 'batch-uuid-42');
  });

  it('defaults notifyFamily to true when omitted', async () => {
    const recordedBodies = {};
    const fakeFile = {
      name: 'vacation.mp4',
      type: 'video/mp4',
      size: 1024,
      slice(start, end) {
        return { size: Math.max(0, end - start) };
      },
    };

    const fetchImpl = async (url, opts) => {
      if (url.endsWith('/init')) {
        recordedBodies.init = JSON.parse(opts.body);
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ uploadId: 'up-default', partSize: 1024 }),
        };
      }
      if (url.endsWith('/up-default/complete')) {
        recordedBodies.complete = JSON.parse(opts.body);
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({
            status: 'success',
            file: { success: true, statusKey: 'job-2' },
          }),
        };
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    await uploadVideoChunked({
      file: fakeFile,
      folderPath: '2026/adriatic',
      fetchImpl,
      putPartImpl: async () => ({ status: 'success' }),
      getCsrfToken: async () => 'csrf-ok',
      invalidateCsrfToken: () => {},
    });

    assert.equal(recordedBodies.init.notifyFamily, true);
    assert.equal(recordedBodies.complete.notifyFamily, true);
  });
});
