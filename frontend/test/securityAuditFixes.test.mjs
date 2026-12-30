import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { ApiError, parseApiResponse } from '../src/utils/apiResponse.js';
import {
  MIN_PART_SIZE_BYTES,
  uploadVideoChunked,
} from '../src/utils/chunkedUpload.js';
import { getCsrfToken, invalidateCsrfToken } from '../src/utils/csrfToken.js';
import { formatDateTime, formatShortDate } from '../src/utils/formatTime.js';
import {
  GALLERY_CARDS_CACHE_KEY,
  GALLERY_ITEMS_CACHE_KEY,
  GALLERY_ITEMS_CACHE_MAX_AGE_MS,
  getGalleryCacheEpoch,
  invalidateAllGalleryCaches,
  readGalleryFolderCache,
  setPersistentCachingAllowed,
  writeGalleryFolderCache,
} from '../src/utils/galleryCache.js';
import { fileExtension } from '../src/utils/imageFormats.js';
import {
  ALLOWED_S3_ORIGIN_STORAGE_KEY,
  clearAllOfflineCaches,
  getAllowedS3Origin,
  hasPendingCacheWipe,
  isBlockedPrivateOrInternalHost,
  OFFLINE_PREVIEW_ENABLED_KEY,
  PENDING_CACHE_WIPE_KEY,
  pinAllowedS3OriginFromUrl,
  retryPendingCacheWipeIfNeeded,
  setOfflinePreviewCacheEnabled,
  setPersistentCachingAllowed as setOfflinePersistentCachingAllowed,
} from '../src/utils/offlinePreviewCache.js';
import { extractClientTakenAtMs } from '../src/utils/contentFingerprint.js';
import viteConfigFn from '../vite.config.js';
import os from 'node:os';
import { unsubscribeFromPush } from '../src/utils/pushNotifications.js';
import { resolveSafeRedirect } from '../src/utils/safeRedirect.js';
import {
  getLastUploadFolder,
  LAST_UPLOAD_FOLDER_KEY,
  peekShareTargetCount,
  setLastUploadFolder,
} from '../src/utils/shareTargetQueue.js';
import { refreshAppConfig } from '../src/i18n/index.js';
import enDict from '../src/i18n/en.js';
import ruDict from '../src/i18n/ru.js';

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

function createMockCaches(initialCaches = {}) {
  const stores = new Map();
  for (const [name, entries] of Object.entries(initialCaches)) {
    stores.set(name, new Map(Object.entries(entries)));
  }

  function wrapCache(map) {
    return {
      async match(req) {
        const key = typeof req === 'string' ? req : req.url;
        const found = map.get(key);
        return found ? found.clone() : undefined;
      },
      async put(req, res) {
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
      if (!stores.has(name)) stores.set(name, new Map());
      return wrapCache(stores.get(name));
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

function createMockIndexedDb({ failOnPutQuota = false } = {}) {
  const stores = new Map();
  return {
    _stores: stores,
    open() {
      const req = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      const db = {
        objectStoreNames: { contains: (n) => stores.has(n) },
        createObjectStore(n) {
          if (!stores.has(n)) stores.set(n, []);
          return {};
        },
        close() {},
        transaction(storeName) {
          const tx = {
            error: null,
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore() {
              if (!stores.has(storeName)) stores.set(storeName, []);
              const list = stores.get(storeName);
              return {
                clear() {
                  list.length = 0;
                },
                add(val) {
                  if (failOnPutQuota) {
                    const qErr = new Error('QuotaExceededError');
                    qErr.name = 'QuotaExceededError';
                    tx.error = qErr;
                    queueMicrotask(() => tx.onerror?.());
                    return;
                  }
                  list.push(val);
                },
              };
            },
          };
          queueMicrotask(() => {
            if (!failOnPutQuota) {
              queueMicrotask(() => tx.oncomplete?.());
            }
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

function loadSw({
  origin = 'https://gallery.example.com',
  fetchImpl,
  cachesImpl = createMockCaches(),
  idbImpl = createMockIndexedDb(),
  clientsById,
  windowClients = [],
  pushSub = null,
  activeNotifications = [],
} = {}) {
  const listeners = new Map();
  const fetchCalls = [];
  const shownNotifications = [];

  const clientMap = new Map(
    Object.entries(
      clientsById || {
        'win-gallery': {
          id: 'win-gallery',
          url: `${origin}/2026/adriatic`,
          type: 'window',
        },
        'win-login-upper': {
          id: 'win-login-upper',
          url: `${origin}/LOGIN`,
          type: 'window',
        },
        'win-share-mixed': {
          id: 'win-share-mixed',
          url: `${origin}/Share/secret-token`,
          type: 'window',
        },
        'win-404': {
          id: 'win-404',
          url: `${origin}/404`,
          type: 'window',
        },
        'win-unknown': {
          id: 'win-unknown',
          url: `${origin}/random-unlisted-path`,
          type: 'window',
        },
      },
    ),
  );

  const swSelf = {
    location: new URL(`${origin}/sw.js`),
    caches: cachesImpl,
    skipWaiting: async () => {},
    clients: {
      claim: async () => {},
      get: async (id) => clientMap.get(id) ?? undefined,
      matchAll: async () => windowClients,
      openWindow: async () => ({}),
    },
    registration: {
      pushManager: {
        getSubscription: async () => pushSub,
      },
      getNotifications: async () => activeNotifications,
      showNotification: async (title, options) => {
        shownNotifications.push({ title, options });
      },
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };

  const sandbox = {
    self: swSelf,
    caches: cachesImpl,
    indexedDB: idbImpl,
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      fetchCalls.push({ url, init });
      if (fetchImpl) return fetchImpl(input, init);
      return new Response('img', {
        status: 200,
        headers: { 'Content-Type': 'image/webp' },
      });
    },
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
    TypeError,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout,
    clearTimeout,
  };

  vm.runInNewContext(fs.readFileSync(SW_PATH, 'utf8'), sandbox, {
    filename: 'sw.js',
  });

  async function dispatchEvent(type, eventObj = {}) {
    const waits = [];
    let responded = null;
    const evt = {
      ...eventObj,
      waitUntil(p) {
        waits.push(Promise.resolve(p));
      },
      respondWith(p) {
        responded = Promise.resolve(p);
      },
    };
    for (const fn of listeners.get(type) || []) {
      fn(evt);
    }
    const res = responded ? await responded : undefined;
    if (waits.length > 0) await Promise.all(waits);
    return res;
  }

  return { dispatchEvent, cachesImpl, idbImpl, fetchCalls, shownNotifications };
}

describe('SW security hardening — HIGH-1, HIGH-2, HIGH-3, HIGH-4, CRITICAL-1/2', () => {
  it('blocks mixed-case /LOGIN, /Share/*, /404, unknown routes, and non-image destinations on /__pg_preview__', async () => {
    const k = 'preview/2026/trip/1.webp';
    const stableUrl = `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k)}&e=abc`;
    const cachesImpl = createMockCaches({
      'pg-previews-v1': {
        [stableUrl]: new Response('SECRET', {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        }),
      },
    });
    const sw = loadSw({ cachesImpl });

    for (const cid of [
      'win-login-upper',
      'win-share-mixed',
      'win-404',
      'win-unknown',
    ]) {
      const res = await sw.dispatchEvent('fetch', {
        clientId: cid,
        request: new Request(stableUrl),
      });
      assert.equal(res.status, 403, `expected 403 for clientId=${cid}`);
    }

    const nonImageRes = await sw.dispatchEvent('fetch', {
      clientId: 'win-gallery',
      request: {
        url: stableUrl,
        method: 'GET',
        mode: 'same-origin',
        destination: 'script',
        headers: new Headers(),
      },
    });
    assert.equal(nonImageRes.status, 403);

    const imageRes = await sw.dispatchEvent('fetch', {
      clientId: 'win-gallery',
      request: {
        url: stableUrl,
        method: 'GET',
        mode: 'no-cors',
        destination: 'image',
        headers: new Headers(),
      },
    });
    assert.equal(imageRes.status, 200);
  });

  it('never caches mixed-case /Login or /Share/* navigation into pg-shell-v2', async () => {
    let online = true;
    const sw = loadSw({
      fetchImpl: async () => {
        if (!online) throw new TypeError('offline');
        const res = {
          ok: true,
          status: 200,
          type: 'basic',
          headers: new Headers({ 'Content-Type': 'text/html; charset=utf-8' }),
          clone() {
            return { ...res };
          },
        };
        return res;
      },
    });

    for (const p of ['/Login', '/AUTH/callback', '/Share/abc123']) {
      await sw.dispatchEvent('fetch', {
        request: {
          url: `https://gallery.example.com${p}`,
          method: 'GET',
          mode: 'navigate',
        },
      });
    }
    assert.equal(await sw.cachesImpl.has('pg-shell-v2'), false);

    // Seed shell via '/' then verify mixed-case sensitive routes still return 503 offline
    await sw.dispatchEvent('fetch', {
      request: {
        url: 'https://gallery.example.com/',
        method: 'GET',
        mode: 'navigate',
      },
    });
    online = false;
    for (const p of ['/Login', '/Share/abc123']) {
      const r = await sw.dispatchEvent('fetch', {
        request: {
          url: `https://gallery.example.com${p}`,
          method: 'GET',
          mode: 'navigate',
        },
      });
      assert.equal(r.status, 503, `expected 503 offline for ${p}`);
    }
  });

  it('authorizes event.source in SW message handler and broadcasts AUTH_CLEARED + cleans Push/Notifications on CLEAR_ALL_CACHES', async () => {
    let unsubscribed = false;
    let closedNotifs = 0;
    const postedToOtherTab = [];
    const postedToSenderTab = [];

    const sw = loadSw({
      pushSub: {
        unsubscribe: async () => {
          unsubscribed = true;
          return true;
        },
      },
      activeNotifications: [
        {
          close() {
            closedNotifs += 1;
          },
        },
        {
          close() {
            closedNotifs += 1;
          },
        },
      ],
      windowClients: [
        {
          id: 'tab-sender',
          url: 'https://gallery.example.com/',
          postMessage(msg) {
            postedToSenderTab.push(msg);
          },
        },
        {
          id: 'tab-other',
          url: 'https://gallery.example.com/2026/trip',
          postMessage(msg) {
            postedToOtherTab.push(msg);
          },
        },
      ],
    });

    // Reject privileged messages from /login, /share/*, /404, cross-origin, and null
    for (const badSource of [
      null,
      { id: 's1', url: 'https://evil.example/' },
      { id: 's2', url: 'https://gallery.example.com/login' },
      { id: 's3', url: 'https://gallery.example.com/Share/tok' },
      { id: 's4', url: 'https://gallery.example.com/404' },
    ]) {
      let reply = null;
      await sw.dispatchEvent('message', {
        source: badSource,
        data: { type: 'GET_PREVIEW_STATS' },
        ports: [
          {
            postMessage(m) {
              reply = m;
            },
          },
        ],
      });
      assert.equal(reply?.ok, false);
      assert.equal(reply?.error, 'Forbidden');
    }

    // Valid gallery client can pin S3 origin
    let pinReply = null;
    await sw.dispatchEvent('message', {
      source: { id: 'tab-sender', url: 'https://gallery.example.com/' },
      data: {
        type: 'SET_ALLOWED_S3_ORIGIN',
        origin: 'https://storage.yandexcloud.net',
      },
      ports: [
        {
          postMessage(m) {
            pinReply = m;
          },
        },
      ],
    });
    assert.equal(pinReply?.origin, 'https://storage.yandexcloud.net');

    // CLEAR_ALL_CACHES broadcasts AUTH_CLEARED to other tabs, unsubscribes push, closes notifications, and wipes pinned origin
    let clearReply = null;
    await sw.dispatchEvent('message', {
      source: { id: 'tab-sender', url: 'https://gallery.example.com/' },
      data: { type: 'CLEAR_ALL_CACHES' },
      ports: [
        {
          postMessage(m) {
            clearReply = m;
          },
        },
      ],
    });
    assert.equal(clearReply?.ok, true);
    assert.equal(unsubscribed, true);
    assert.equal(closedNotifs, 2);
    assert.deepEqual(postedToSenderTab, []);
    assert.deepEqual(
      postedToOtherTab.map((m) => ({ ...m })),
      [{ type: 'AUTH_CLEARED' }],
    );
  });

  it('rejects cross-site POST /share-target, filters unsafe files, and sets ?error=quota on QuotaExceededError', async () => {
    const sw = loadSw();

    const makePostReq = ({ mode = 'navigate', headers = {}, files = [] }) => {
      const form = new FormData();
      for (const f of files) form.append('media', f);
      return {
        url: 'https://gallery.example.com/share-target',
        method: 'POST',
        mode,
        headers: new Headers(headers),
        async formData() {
          return form;
        },
      };
    };

    const crossSiteExternalReferer = await sw.dispatchEvent('fetch', {
      request: makePostReq({
        headers: {
          'Sec-Fetch-Site': 'cross-site',
          Origin: 'null',
          Referer: 'https://evil.example/csrf-form',
        },
        files: [new File(['a'], 'a.jpg', { type: 'image/jpeg' })],
      }),
    });
    assert.equal(crossSiteExternalReferer.status, 403);

    const evilOrigin = await sw.dispatchEvent('fetch', {
      request: makePostReq({
        headers: {
          'Sec-Fetch-Site': 'cross-site',
          Origin: 'https://evil.example',
        },
        files: [new File(['a'], 'a.jpg', { type: 'image/jpeg' })],
      }),
    });
    assert.equal(evilOrigin.status, 403);

    const corsFetch = await sw.dispatchEvent('fetch', {
      request: makePostReq({
        mode: 'cors',
        files: [new File(['a'], 'a.jpg', { type: 'image/jpeg' })],
      }),
    });
    assert.equal(corsFetch.status, 403);

    // Valid Android Share Intent (Sec-Fetch-Site: cross-site, Origin: null, android-app:// Referer)
    // filters out .html/.svg and reports dropped=2 honestly
    const filteredRes = await sw.dispatchEvent('fetch', {
      request: makePostReq({
        headers: {
          'Sec-Fetch-Site': 'cross-site',
          Origin: 'null',
          Referer: 'android-app://com.google.android.apps.photos/',
        },
        files: [
          new File(['<html>'], 'evil.html', { type: 'text/html' }),
          new File(['<svg>'], 'xss.svg', { type: 'image/svg+xml' }),
          new File(['jpg'], 'ok.jpg', { type: 'image/jpeg' }),
        ],
      }),
    });
    assert.equal(filteredRes.status, 303);
    assert.equal(
      filteredRes.headers.get('location'),
      'https://gallery.example.com/share-target?received=1&dropped=2',
    );
    assert.equal(sw.idbImpl._stores.get('shared_files').length, 1);
    assert.equal(sw.idbImpl._stores.get('shared_files')[0].name, 'ok.jpg');

    // QuotaExceededError redirects with ?received=0&error=quota
    const swQuota = loadSw({
      idbImpl: createMockIndexedDb({ failOnPutQuota: true }),
    });
    const quotaRes = await swQuota.dispatchEvent('fetch', {
      request: makePostReq({
        headers: { 'Sec-Fetch-Site': 'none' },
        files: [new File(['jpg'], 'big.jpg', { type: 'image/jpeg' })],
      }),
    });
    assert.equal(quotaRes.status, 303);
    assert.equal(
      quotaRes.headers.get('location'),
      'https://gallery.example.com/share-target?received=0&error=quota',
    );
  });

  it('refuses to cache non-image or 403/500 CORS preview responses, caches non-CORS origins for single no-cors fetch, and caps only opaque entries at 120 without evicting CORS entries', async () => {
    const swErrors = loadSw({
      fetchImpl: async (url) => {
        if (String(url).includes('err403')) {
          return new Response('<Error>AccessDenied</Error>', {
            status: 403,
            headers: { 'Content-Type': 'application/xml' },
          });
        }
        return new Response('<html>not an image</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      },
    });

    await swErrors.dispatchEvent('message', {
      data: {
        type: 'SET_ALLOWED_S3_ORIGIN',
        origin: 'https://storage.yandexcloud.net',
      },
      ports: [{ postMessage() {} }],
    });

    for (const file of ['err403.webp', 'html200.webp']) {
      const k = `preview/2026/trip/${file}`;
      const u = `https://storage.yandexcloud.net/b/${k}`;
      await swErrors.dispatchEvent('fetch', {
        clientId: 'win-gallery',
        request: new Request(
          `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k)}&e=e1&u=${encodeURIComponent(u)}`,
        ),
      });
    }
    const errStore = swErrors.cachesImpl._stores.get('pg-previews-v1');
    assert.equal(errStore ? errStore.size : 0, 0);

    // Pre-seed 130 CORS entries, then load 125 opaque thumbnails from a non-CORS S3 origin:
    // 1) 1st thumbnail tries cors (throws) + no-cors (2 fetches); 2nd+ thumbnails do only 1 no-cors fetch (total 126).
    // 2) Opaque cap is 120 and ONLY evicts opaque entries — all 130 CORS entries stay untouched!
    const initialCorsEntries = {};
    for (let i = 1; i <= 130; i += 1) {
      const ck = `preview/2026/cors/c${i}.webp`;
      const stable = `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(ck)}&e=e1`;
      const corsRes = {
        ok: true,
        status: 200,
        type: 'cors',
        headers: new Headers({ 'Content-Type': 'image/webp' }),
        clone() {
          return { ...corsRes };
        },
      };
      initialCorsEntries[stable] = corsRes;
    }

    const swOpaque = loadSw({
      cachesImpl: createMockCaches({
        'pg-previews-v1': initialCorsEntries,
      }),
      fetchImpl: async (_url, init) => {
        if (init?.mode === 'cors') {
          throw new TypeError('CORS blocked');
        }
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
      },
    });
    await swOpaque.dispatchEvent('message', {
      data: {
        type: 'SET_ALLOWED_S3_ORIGIN',
        origin: 'https://storage.yandexcloud.net',
      },
      ports: [{ postMessage() {} }],
    });

    // 1st opaque thumbnail: 1 failed cors + 1 successful no-cors = 2 fetches; CORS entries remain 130
    const kFirst = 'preview/2026/trip/p1.webp';
    await swOpaque.dispatchEvent('fetch', {
      clientId: 'win-gallery',
      request: new Request(
        `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(kFirst)}&e=e1&u=${encodeURIComponent(`https://storage.yandexcloud.net/b/${kFirst}`)}`,
      ),
    });
    assert.equal(swOpaque.fetchCalls.length, 2);
    assert.equal(swOpaque.fetchCalls[0].init.mode, 'cors');
    assert.equal(swOpaque.fetchCalls[1].init.mode, 'no-cors');
    assert.equal(swOpaque.cachesImpl._stores.get('pg-previews-v1').size, 131);

    // 2nd opaque thumbnail: skips cors and does ONLY 1 no-cors fetch!
    const kSecond = 'preview/2026/trip/p2.webp';
    await swOpaque.dispatchEvent('fetch', {
      clientId: 'win-gallery',
      request: new Request(
        `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(kSecond)}&e=e1&u=${encodeURIComponent(`https://storage.yandexcloud.net/b/${kSecond}`)}`,
      ),
    });
    assert.equal(swOpaque.fetchCalls.length, 3);
    assert.equal(swOpaque.fetchCalls[2].init.mode, 'no-cors');

    // Fill through 125 opaque thumbnails -> 126 total fetches, 130 CORS + 120 opaque = 250 entries
    for (let i = 3; i <= 125; i += 1) {
      const k = `preview/2026/trip/p${i}.webp`;
      const u = `https://storage.yandexcloud.net/b/${k}`;
      await swOpaque.dispatchEvent('fetch', {
        clientId: 'win-gallery',
        request: new Request(
          `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k)}&e=e1&u=${encodeURIComponent(u)}`,
        ),
      });
    }
    assert.equal(swOpaque.fetchCalls.length, 126);
    const mixedStore = swOpaque.cachesImpl._stores.get('pg-previews-v1');
    assert.equal(mixedStore.size, 250);

    let survivingCors = 0;
    let survivingOpaque = 0;
    for (const res of mixedStore.values()) {
      if (res.type === 'cors') survivingCors += 1;
      if (res.type === 'opaque') survivingOpaque += 1;
    }
    assert.equal(survivingCors, 130);
    assert.equal(survivingOpaque, 120);

    // Offline outage (both cors and no-cors throw) must NOT poison corsUnsupportedOrigins
    let offline = true;
    const swOffline = loadSw({
      fetchImpl: async (_url, init) => {
        if (offline) throw new TypeError('Failed to fetch (offline)');
        assert.equal(init?.mode, 'cors');
        return new Response('img', {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        });
      },
    });
    await swOffline.dispatchEvent('message', {
      data: {
        type: 'SET_ALLOWED_S3_ORIGIN',
        origin: 'https://storage.yandexcloud.net',
      },
      ports: [{ postMessage() {} }],
    });
    const kOff = 'preview/2026/trip/off.webp';
    const uOff = `https://storage.yandexcloud.net/b/${kOff}`;
    const offRes = await swOffline.dispatchEvent('fetch', {
      clientId: 'win-gallery',
      request: new Request(
        `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(kOff)}&e=e1&u=${encodeURIComponent(uOff)}`,
      ),
    });
    assert.equal(offRes.status, 503);
    offline = false;
    const onlineRes = await swOffline.dispatchEvent('fetch', {
      clientId: 'win-gallery',
      request: new Request(
        `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(kOff)}&e=e1&u=${encodeURIComponent(uOff)}`,
      ),
    });
    assert.equal(onlineRes.status, 200);

    // Cold concurrent 20-photo burst on non-CORS S3 must single-flight probe -> exact 21 GETs (1 cors + 20 no-cors)
    const swColdBurst = loadSw({
      fetchImpl: async (_url, init) => {
        await new Promise((r) => setTimeout(r, 5));
        if (init?.mode === 'cors') {
          throw new TypeError('CORS blocked');
        }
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
      },
    });
    await swColdBurst.dispatchEvent('message', {
      data: {
        type: 'SET_ALLOWED_S3_ORIGIN',
        origin: 'https://storage.yandexcloud.net',
      },
      ports: [{ postMessage() {} }],
    });
    await Promise.all(
      Array.from({ length: 20 }, (_, idx) => {
        const k = `preview/2026/burst/b${idx + 1}.webp`;
        const u = `https://storage.yandexcloud.net/b/${k}`;
        return swColdBurst.dispatchEvent('fetch', {
          clientId: 'win-gallery',
          request: new Request(
            `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k)}&e=e1&u=${encodeURIComponent(u)}`,
          ),
        });
      }),
    );
    const corsCalls = swColdBurst.fetchCalls.filter(
      (c) => c.init?.mode === 'cors',
    ).length;
    const noCorsCalls = swColdBurst.fetchCalls.filter(
      (c) => c.init?.mode === 'no-cors',
    ).length;
    assert.equal(corsCalls, 1);
    assert.equal(noCorsCalls, 20);
    assert.equal(swColdBurst.fetchCalls.length, 21);
    assert.equal(swColdBurst.cachesImpl._stores.get('pg-previews-v1').size, 20);

    // Cold concurrent 20-photo burst on CORS-enabled S3 -> exact 20 cors GETs, 0 no-cors
    const swCorsBurst = loadSw({
      fetchImpl: async (_url, init) => {
        await new Promise((r) => setTimeout(r, 5));
        assert.equal(init?.mode, 'cors');
        return new Response('img', {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        });
      },
    });
    await swCorsBurst.dispatchEvent('message', {
      data: {
        type: 'SET_ALLOWED_S3_ORIGIN',
        origin: 'https://storage.yandexcloud.net',
      },
      ports: [{ postMessage() {} }],
    });
    await Promise.all(
      Array.from({ length: 20 }, (_, idx) => {
        const k = `preview/2026/corsburst/c${idx + 1}.webp`;
        const u = `https://storage.yandexcloud.net/b/${k}`;
        return swCorsBurst.dispatchEvent('fetch', {
          clientId: 'win-gallery',
          request: new Request(
            `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k)}&e=e1&u=${encodeURIComponent(u)}`,
          ),
        });
      }),
    );
    assert.equal(swCorsBurst.fetchCalls.length, 20);
    assert.equal(swCorsBurst.cachesImpl._stores.get('pg-previews-v1').size, 20);
  });

  it('sanitizes control/bidi chars in push notifications and blocks extended IPv6 private ranges', async () => {
    const sw = loadSw();
    await sw.dispatchEvent('push', {
      data: {
        json: () => ({
          title: 'Alert\u202E\u0007Title',
          body: 'Line1\r\n\u202ELine2',
          url: '/2026/trip',
          tag: 'tag\u0000x',
        }),
      },
    });
    assert.equal(sw.shownNotifications[0].title, 'AlertTitle');
    assert.equal(sw.shownNotifications[0].options.body, 'Line1Line2');
    assert.equal(sw.shownNotifications[0].options.tag, 'tagx');

    for (const host of [
      '[::127.0.0.1]',
      '[::ffff:0:127.0.0.1]',
      '[2002:0a00:0001::1]',
      '[2001:0000:4136:e378::1]',
      '[100::1]',
    ]) {
      assert.equal(
        isBlockedPrivateOrInternalHost(host, 'gallery.example.com'),
        true,
        `expected ${host} to be blocked`,
      );
    }
  });
});

describe('galleryCache, safeRedirect & csrfToken security fixes', () => {
  it('enforces write epoch, non-remembered caching toggle, and active expiry deletion', () => {
    const storage = createMockStorage();
    setPersistentCachingAllowed(true, storage);

    const epochBefore = getGalleryCacheEpoch();
    invalidateAllGalleryCaches(storage);
    // Stale epoch write must be ignored
    writeGalleryFolderCache('2026/stale', { items: [{ key: '1' }] }, storage, {
      expectedEpoch: epochBefore,
    });
    assert.equal(readGalleryFolderCache('2026/stale', storage), null);

    // Expired entry is actively deleted from storage on read
    writeGalleryFolderCache('2026/old', { items: [{ key: '1' }] }, storage);
    const parsed = JSON.parse(storage.getItem(GALLERY_ITEMS_CACHE_KEY));
    parsed['2026/old'].updatedAt =
      Date.now() - GALLERY_ITEMS_CACHE_MAX_AGE_MS - 1000;
    storage.setItem(GALLERY_ITEMS_CACHE_KEY, JSON.stringify(parsed));
    assert.equal(readGalleryFolderCache('2026/old', storage), null);
    assert.equal(storage.getItem(GALLERY_ITEMS_CACHE_KEY), null);

    // Non-remembered session disables persistent default-storage caching and wipes existing caches
    storage.setItem(GALLERY_CARDS_CACHE_KEY, '{"cards":[]}');
    setPersistentCachingAllowed(false, storage);
    assert.equal(storage.getItem(GALLERY_CARDS_CACHE_KEY), null);
    setPersistentCachingAllowed(true, storage);
  });

  it('hardens resolveSafeRedirect against C0/DEL control chars, non-UI prefixes, and unsafe fallbacks', () => {
    assert.equal(resolveSafeRedirect('/ok\x0b/evil'), '/login');
    assert.equal(resolveSafeRedirect('/ok\x7f/evil'), '/login');
    assert.equal(resolveSafeRedirect('/api/logout'), '/login');
    assert.equal(resolveSafeRedirect('/__pg_preview__?k=1'), '/login');
    assert.equal(
      resolveSafeRedirect('  /2026/trip?page=2#top  '),
      '/2026/trip?page=2#top',
    );
    assert.equal(
      resolveSafeRedirect('https://evil.com', '//evil.com'),
      '/login',
    );
  });

  it('deduplicates concurrent CSRF forceRefresh calls using failedToken', async () => {
    invalidateCsrfToken();
    let fetches = 0;
    const mockFetch = async () => {
      fetches += 1;
      await Promise.resolve();
      return {
        ok: true,
        status: 200,
        json: async () => ({ csrfToken: `tok-${fetches}` }),
      };
    };

    const initial = await getCsrfToken({ fetchImpl: mockFetch });
    assert.equal(initial, 'tok-1');

    const [r1, r2] = await Promise.all([
      getCsrfToken({
        forceRefresh: true,
        failedToken: 'tok-1',
        fetchImpl: mockFetch,
      }),
      getCsrfToken({
        forceRefresh: true,
        failedToken: 'tok-1',
        fetchImpl: mockFetch,
      }),
    ]);
    assert.equal(r1, 'tok-2');
    assert.equal(r2, 'tok-2');
    assert.equal(fetches, 2);

    // Subsequent stale retry with failedToken='tok-1' immediately reuses cached 'tok-2'
    const r3 = await getCsrfToken({
      forceRefresh: true,
      failedToken: 'tok-1',
      fetchImpl: mockFetch,
    });
    assert.equal(r3, 'tok-2');
    assert.equal(fetches, 2);
    invalidateCsrfToken();
  });
});

describe('chunkedUpload, pushNotifications & util robustness fixes', () => {
  it('blocks cross-origin baseUrl, preserves 401 over synchronous abort, and clamps malformed server partSize', async () => {
    const fakeFile = {
      name: 'clip.mp4',
      type: 'video/mp4',
      size: 20 * 1024 * 1024,
      slice(start, end) {
        return { start, end, size: Math.max(0, end - start) };
      },
    };

    // Cross-origin baseUrl fails before any network call
    let fetchCalled = false;
    await assert.rejects(
      () =>
        uploadVideoChunked({
          file: fakeFile,
          folderPath: '2026/trip',
          baseUrl: 'https://evil.example/upload',
          fetchImpl: async () => {
            fetchCalled = true;
            throw new Error('should not be called');
          },
          getCsrfToken: async () => 'tok',
        }),
      (err) => err instanceof ApiError && err.httpStatus === 400,
    );
    assert.equal(fetchCalled, false);

    // Synchronous abort triggered inside onUnauthorized during /complete MUST still reject with 401 (not AbortError)
    const extAbort = new AbortController();
    const deleteCalls = [];
    const uploadedPartSizes = [];
    await assert.rejects(
      () =>
        uploadVideoChunked({
          file: fakeFile,
          folderPath: '2026/trip',
          signal: extAbort.signal,
          fetchImpl: async (url, opts = {}) => {
            if (url.endsWith('/init')) {
              return {
                ok: true,
                status: 201,
                headers: { get: () => 'application/json' },
                // Malformed tiny partSize: 1 byte on 20 MiB file -> must be clamped to MIN_PART_SIZE_BYTES!
                json: async () => ({ uploadId: 'up-clamp', partSize: 1 }),
              };
            }
            if (url.endsWith('/up-clamp/complete')) {
              return {
                ok: false,
                status: 401,
                headers: { get: () => 'application/json' },
                json: async () => ({ redirect: '/login' }),
              };
            }
            if (opts.method === 'DELETE') {
              deleteCalls.push(url);
            }
            throw new Error(`Unexpected ${url}`);
          },
          putPartImpl: async ({ chunk, onProgress }) => {
            uploadedPartSizes.push(chunk.size);
            onProgress(chunk.size);
            return { status: 'success' };
          },
          getCsrfToken: async () => 'tok',
          invalidateCsrfToken: () => {},
          onUnauthorized: () => {
            // Simulates UploadContext.handleUnauthorized -> abortEverything()
            extAbort.abort();
          },
        }),
      (err) => err instanceof ApiError && err.httpStatus === 401,
    );
    assert.equal(deleteCalls.length, 0);
    assert.equal(uploadedPartSizes.length, 4);
    assert.equal(uploadedPartSizes[0], MIN_PART_SIZE_BYTES);
  });

  it('unsubscribeFromPush preserves browser subscription if server DELETE fails when non-silent', async () => {
    const prevNavigator = Object.getOwnPropertyDescriptor(
      globalThis,
      'navigator',
    );
    let browserUnsubscribed = false;
    const mockSub = {
      endpoint: 'https://push.example/sub/1',
      async unsubscribe() {
        browserUnsubscribed = true;
        return true;
      },
    };
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        serviceWorker: {
          getRegistration: async () => ({
            pushManager: { getSubscription: async () => mockSub },
          }),
        },
      },
    });

    try {
      const failRes = await unsubscribeFromPush(async () => ({
        ok: false,
        status: 500,
      }));
      assert.equal(failRes.ok, false);
      assert.equal(failRes.subscribed, true);
      assert.equal(browserUnsubscribed, false);

      const okRes = await unsubscribeFromPush(async (_url, init) => {
        assert.equal(init.method, 'DELETE');
        assert.deepEqual(JSON.parse(init.body), {
          endpoint: 'https://push.example/sub/1',
        });
        return { ok: true, status: 200 };
      });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.subscribed, false);
      assert.equal(browserUnsubscribed, true);
    } finally {
      if (prevNavigator) {
        Object.defineProperty(globalThis, 'navigator', prevNavigator);
      } else {
        delete globalThis.navigator;
      }
    }
  });

  it('handles epoch 0 dates, uppercase JSON content-type, trimmed extensions, and IDB onblocked', async () => {
    assert.notEqual(formatDateTime(0, 'en'), '—');
    assert.notEqual(formatShortDate(0, 'en'), '—');
    assert.equal(fileExtension({ name: 'photo.JPG   ' }), '.jpg');

    const parsed = await parseApiResponse({
      ok: true,
      status: 200,
      headers: { get: () => 'Application/JSON; charset=utf-8' },
      json: async () => ({ message: 'ok', value: 42 }),
    });
    assert.equal(parsed.data.value, 42);

    const blockedIdb = {
      open() {
        const req = {
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null,
          onblocked: null,
        };
        queueMicrotask(() => req.onblocked?.());
        return req;
      },
    };
    assert.equal(await peekShareTargetCount({ idb: blockedIdb }), 0);
  });

  it('supports CLEAR_ALL_CACHES broadcast:false and allows restrictive SW commands from /share-target', async () => {
    const postedToOtherTab = [];
    const sw = loadSw({
      cachesImpl: createMockCaches({
        'pg-previews-v1': {
          'https://gallery.example.com/__pg_preview__?k=preview%2F2026%2Ftrip%2F1.webp&e=abc':
            new Response('img', {
              status: 200,
              headers: { 'Content-Type': 'image/webp' },
            }),
        },
      }),
      windowClients: [
        {
          id: 'tab-sender',
          url: 'https://gallery.example.com/',
          postMessage() {},
        },
        {
          id: 'tab-other',
          url: 'https://gallery.example.com/2026/trip',
          postMessage(msg) {
            postedToOtherTab.push(msg);
          },
        },
      ],
    });

    // /share-target can send restrictive SET_OFFLINE_ENABLED:false & CLEAR_PREVIEW_CACHE
    let disableReply = null;
    await sw.dispatchEvent('message', {
      source: {
        id: 'tab-share-target',
        url: 'https://gallery.example.com/share-target',
      },
      data: { type: 'SET_OFFLINE_ENABLED', enabled: false },
      ports: [{ postMessage: (m) => (disableReply = m) }],
    });
    assert.deepEqual({ ...disableReply }, { ok: true, enabled: false });

    let clearPrevReply = null;
    await sw.dispatchEvent('message', {
      source: {
        id: 'tab-share-target',
        url: 'https://gallery.example.com/share-target',
      },
      data: { type: 'CLEAR_PREVIEW_CACHE' },
      ports: [{ postMessage: (m) => (clearPrevReply = m) }],
    });
    assert.deepEqual({ ...clearPrevReply }, { ok: true });

    // /share-target still CANNOT enable offline preview caching
    let enableReply = null;
    await sw.dispatchEvent('message', {
      source: {
        id: 'tab-share-target',
        url: 'https://gallery.example.com/share-target',
      },
      data: { type: 'SET_OFFLINE_ENABLED', enabled: true },
      ports: [{ postMessage: (m) => (enableReply = m) }],
    });
    assert.equal(enableReply?.ok, false);
    assert.equal(enableReply?.error, 'Forbidden');

    // CLEAR_ALL_CACHES with broadcast:false wipes caches WITHOUT notifying other tabs
    let localClearReply = null;
    await sw.dispatchEvent('message', {
      source: { id: 'tab-sender', url: 'https://gallery.example.com/' },
      data: { type: 'CLEAR_ALL_CACHES', broadcast: false },
      ports: [{ postMessage: (m) => (localClearReply = m) }],
    });
    assert.deepEqual(
      { ok: localClearReply?.ok, errors: [...(localClearReply?.errors || [])] },
      { ok: true, errors: [] },
    );
    assert.deepEqual(postedToOtherTab, []);
  });

  it('gates non-remembered offline toggle, lastUploadFolder, clearAllOfflineCaches broadcast:false, and app-config credentials:omit', async () => {
    const prevLocalStorage = Object.getOwnPropertyDescriptor(
      globalThis,
      'localStorage',
    );
    const prevNavigator = Object.getOwnPropertyDescriptor(
      globalThis,
      'navigator',
    );
    const mockStorage = createMockStorage();
    let persistCalled = false;
    const swMessages = [];
    const mockSwController = {
      postMessage(msg, ports) {
        swMessages.push(msg);
        ports?.[0]?.postMessage?.({ ok: true });
      },
    };

    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: mockStorage,
    });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        storage: {
          persist: async () => {
            persistCalled = true;
            return true;
          },
        },
      },
    });

    try {
      mockStorage.setItem(LAST_UPLOAD_FOLDER_KEY, '2026/prior');
      setOfflinePersistentCachingAllowed(false, {
        swController: mockSwController,
      });
      assert.equal(mockStorage.getItem(LAST_UPLOAD_FOLDER_KEY), null);

      // setLastUploadFolder must skip default storage when non-remembered
      setLastUploadFolder('2026/secret');
      assert.equal(mockStorage.getItem(LAST_UPLOAD_FOLDER_KEY), null);
      assert.equal(getLastUploadFolder(), '');

      // setOfflinePreviewCacheEnabled(true) must stay disabled when non-remembered
      swMessages.length = 0;
      const enabledResult = await setOfflinePreviewCacheEnabled(true, {
        swController: mockSwController,
      });
      assert.equal(enabledResult, false);
      assert.equal(persistCalled, false);
      assert.equal(mockStorage.getItem(OFFLINE_PREVIEW_ENABLED_KEY), null);
      assert.deepEqual(swMessages, [
        { type: 'SET_OFFLINE_ENABLED', enabled: false },
      ]);

      // clearAllOfflineCaches({ broadcast: false }) forwards broadcast: false to SW
      swMessages.length = 0;
      await clearAllOfflineCaches({
        broadcast: false,
        swController: mockSwController,
      });
      assert.deepEqual(swMessages, [
        { type: 'CLEAR_ALL_CACHES', broadcast: false },
      ]);
    } finally {
      setOfflinePersistentCachingAllowed(true, {
        swController: mockSwController,
      });
      if (prevLocalStorage) {
        Object.defineProperty(globalThis, 'localStorage', prevLocalStorage);
      } else {
        delete globalThis.localStorage;
      }
      if (prevNavigator) {
        Object.defineProperty(globalThis, 'navigator', prevNavigator);
      } else {
        delete globalThis.navigator;
      }
    }

    // refreshAppConfig must use credentials: 'omit' for ShareView isolation
    let seenCredentials = null;
    await refreshAppConfig({
      fetchImpl: async (_url, init) => {
        seenCredentials = init?.credentials;
        return {
          ok: true,
          json: async () => ({}),
        };
      },
    });
    assert.equal(seenCredentials, 'omit');

    // Lightbox Prev/Next aria keys exist in both dictionaries
    assert.ok(enDict['lightbox.prevAria']);
    assert.ok(enDict['lightbox.nextAria']);
    assert.ok(ruDict['lightbox.prevAria']);
    assert.ok(ruDict['lightbox.nextAria']);
  });

  it('removes pg_allowed_s3_origin from localStorage and pg-meta-v1 on setPersistentCachingAllowed(false) race while keeping session memory', async () => {
    const storage = createMockStorage();
    const swMessages = [];
    const mockSwController = {
      postMessage(msg, ports) {
        swMessages.push(msg);
        ports?.[0]?.postMessage?.({ ok: true });
      },
    };
    const originA = 'https://storage.yandexcloud.net';
    const originB = 'https://s3.eu-central.example.com';

    try {
      setOfflinePersistentCachingAllowed(true, {
        storage,
        swController: mockSwController,
      });
      swMessages.length = 0;

      // Race: /api/gallery/cards resolves and pins origin BEFORE /api/check-session returns remember:false
      const pinned = pinAllowedS3OriginFromUrl(
        `${originA}/bucket/preview/2026/trip/1.webp`,
        {
          storage,
          currentOrigin: 'https://gallery.example.com',
          swController: mockSwController,
        },
      );
      assert.equal(pinned, originA);
      assert.equal(storage.getItem(ALLOWED_S3_ORIGIN_STORAGE_KEY), originA);

      // /api/check-session resolves with remember:false -> must wipe localStorage key, keep tab memory, and tell SW persist:false
      swMessages.length = 0;
      setOfflinePersistentCachingAllowed(false, {
        storage,
        swController: mockSwController,
      });
      assert.equal(storage.getItem(ALLOWED_S3_ORIGIN_STORAGE_KEY), null);
      assert.equal(
        getAllowedS3Origin({
          storage,
          currentOrigin: 'https://gallery.example.com',
        }),
        originA,
      );
      assert.deepEqual(swMessages, [
        { type: 'SET_OFFLINE_ENABLED', enabled: false },
        { type: 'SET_ALLOWED_S3_ORIGIN', origin: originA, persist: false },
      ]);

      // Subsequent pin during remember:false session must NOT write pg_allowed_s3_origin to localStorage
      swMessages.length = 0;
      const pinned2 = pinAllowedS3OriginFromUrl(
        `${originB}/bucket/preview/2026/trip/2.webp`,
        {
          storage,
          currentOrigin: 'https://gallery.example.com',
          swController: mockSwController,
        },
      );
      assert.equal(pinned2, originB);
      assert.equal(storage.getItem(ALLOWED_S3_ORIGIN_STORAGE_KEY), null);
      assert.equal(
        getAllowedS3Origin({
          storage,
          currentOrigin: 'https://gallery.example.com',
        }),
        originB,
      );
      assert.deepEqual(swMessages, [
        { type: 'SET_ALLOWED_S3_ORIGIN', origin: originB, persist: false },
      ]);
    } finally {
      await clearAllOfflineCaches({ storage, swController: mockSwController });
      setOfflinePersistentCachingAllowed(true, {
        storage,
        swController: mockSwController,
      });
    }

    // Verify SW side: SET_ALLOWED_S3_ORIGIN with persist:false deletes META_ALLOWED_ORIGIN_KEY while keeping memory
    const sw = loadSw();
    await sw.dispatchEvent('message', {
      source: { id: 'tab-1', url: 'https://gallery.example.com/' },
      data: { type: 'SET_ALLOWED_S3_ORIGIN', origin: originA },
      ports: [{ postMessage() {} }],
    });
    const metaStore = sw.cachesImpl._stores.get('pg-meta-v1');
    const metaKey = 'https://gallery.example.com/__pg_meta__/allowed-s3-origin';
    assert.equal(metaStore.has(metaKey), true);

    await sw.dispatchEvent('message', {
      source: { id: 'tab-1', url: 'https://gallery.example.com/' },
      data: { type: 'SET_ALLOWED_S3_ORIGIN', origin: originA, persist: false },
      ports: [{ postMessage() {} }],
    });
    assert.equal(metaStore.has(metaKey), false);

    // In-memory origin remains active for the session
    const k = 'preview/2026/trip/session.webp';
    const res = await sw.dispatchEvent('fetch', {
      clientId: 'win-gallery',
      request: new Request(
        `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k)}&e=e1&u=${encodeURIComponent(`${originA}/b/${k}`)}`,
      ),
    });
    assert.equal(res.status, 200);

    // Non-gallery client still cannot pin a non-empty origin even with persist:false
    let badReply = null;
    await sw.dispatchEvent('message', {
      source: { id: 'tab-login', url: 'https://gallery.example.com/login' },
      data: {
        type: 'SET_ALLOWED_S3_ORIGIN',
        origin: originB,
        persist: false,
      },
      ports: [{ postMessage: (m) => (badReply = m) }],
    });
    assert.equal(badReply?.ok, false);
    assert.equal(badReply?.error, 'Forbidden');
  });
});

describe('Pre-release audit regressions — #1, #3, #11, #27', () => {
  it('#1: clearAllOfflineCaches & SW CLEAR_ALL_CACHES return structured { ok: false, errors }, set pg_pending_cache_wipe, and clear marker on retry', async () => {
    const storage = createMockStorage({
      gallery_cards_cache: '{"cards":[]}',
    });
    let failDelete = true;
    const flakyCaches = {
      async keys() {
        return ['pg-previews-v1'];
      },
      async delete() {
        if (failDelete) {
          throw new Error('Cache storage locked');
        }
        return true;
      },
    };

    const failRes = await clearAllOfflineCaches({
      cachesImpl: flakyCaches,
      storage,
      broadcast: false,
    });
    assert.equal(failRes.ok, false);
    assert.ok(failRes.errors.includes('caches_delete'));
    assert.equal(storage.getItem(PENDING_CACHE_WIPE_KEY), '1');
    assert.equal(hasPendingCacheWipe(storage), true);

    // SW timeout also produces ok: false and sets retry marker
    const hangingSw = {
      postMessage() {
        // intentionally never replies
      },
    };
    const timeoutRes = await clearAllOfflineCaches({
      cachesImpl: createMockCaches(),
      storage,
      swController: hangingSw,
      swTimeoutMs: 30,
      broadcast: false,
    });
    assert.equal(timeoutRes.ok, false);
    assert.ok(timeoutRes.errors.includes('sw_timeout'));
    assert.equal(storage.getItem(PENDING_CACHE_WIPE_KEY), '1');

    // SW CLEAR_ALL_CACHES returns { ok: false, errors } when SW cache delete rejects
    const swWithBadCaches = loadSw({
      cachesImpl: {
        async keys() {
          return ['pg-previews-v1'];
        },
        async delete() {
          throw new Error('SW cache delete failed');
        },
        async has() {
          return false;
        },
      },
    });
    let swFailReply = null;
    await swWithBadCaches.dispatchEvent('message', {
      source: { id: 'tab-1', url: 'https://gallery.example.com/' },
      data: { type: 'CLEAR_ALL_CACHES', broadcast: false },
      ports: [{ postMessage: (m) => (swFailReply = m) }],
    });
    assert.equal(swFailReply?.ok, false);
    assert.ok(Array.isArray(swFailReply?.errors));
    assert.ok(swFailReply.errors.includes('caches_delete'));

    // Auto-retry succeeds once Cache Storage recovers and clears pg_pending_cache_wipe
    failDelete = false;
    const retryRes = await retryPendingCacheWipeIfNeeded({
      cachesImpl: flakyCaches,
      storage,
    });
    assert.equal(retryRes.ok, true);
    assert.deepEqual(retryRes.errors, []);
    assert.equal(storage.getItem(PENDING_CACHE_WIPE_KEY), null);
    assert.equal(hasPendingCacheWipe(storage), false);
  });

  it('#27: SW handlePreviewRequest passes cache: no-store on cors, fallback no-cors, and cached no-cors fetches', async () => {
    const swCors = loadSw({
      fetchImpl: async () =>
        new Response('img', {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        }),
    });
    await swCors.dispatchEvent('message', {
      source: { id: 't1', url: 'https://gallery.example.com/' },
      data: {
        type: 'SET_ALLOWED_S3_ORIGIN',
        origin: 'https://storage.yandexcloud.net',
      },
      ports: [{ postMessage() {} }],
    });
    const k1 = 'preview/2026/priv/1.webp';
    await swCors.dispatchEvent('fetch', {
      clientId: 'win-gallery',
      request: new Request(
        `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k1)}&e=e1&u=${encodeURIComponent(`https://storage.yandexcloud.net/b/${k1}`)}`,
      ),
    });
    assert.equal(swCors.fetchCalls.length, 1);
    assert.equal(swCors.fetchCalls[0].init.mode, 'cors');
    assert.equal(swCors.fetchCalls[0].init.cache, 'no-store');

    const swNoCors = loadSw({
      fetchImpl: async (_url, init) => {
        if (init?.mode === 'cors') {
          throw new TypeError('CORS blocked');
        }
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
      },
    });
    await swNoCors.dispatchEvent('message', {
      source: { id: 't1', url: 'https://gallery.example.com/' },
      data: {
        type: 'SET_ALLOWED_S3_ORIGIN',
        origin: 'https://storage.yandexcloud.net',
      },
      ports: [{ postMessage() {} }],
    });
    for (const name of ['a.webp', 'b.webp']) {
      const k = `preview/2026/priv/${name}`;
      await swNoCors.dispatchEvent('fetch', {
        clientId: 'win-gallery',
        request: new Request(
          `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k)}&e=e1&u=${encodeURIComponent(`https://storage.yandexcloud.net/b/${k}`)}`,
        ),
      });
    }
    assert.equal(swNoCors.fetchCalls.length, 3);
    assert.equal(swNoCors.fetchCalls[0].init.mode, 'cors');
    assert.equal(swNoCors.fetchCalls[0].init.cache, 'no-store');
    assert.equal(swNoCors.fetchCalls[1].init.mode, 'no-cors');
    assert.equal(swNoCors.fetchCalls[1].init.cache, 'no-store');
    assert.equal(swNoCors.fetchCalls[2].init.mode, 'no-cors');
    assert.equal(swNoCors.fetchCalls[2].init.cache, 'no-store');
  });

  it('#3: vite.config.js appMetaPlugin skips writing manifest.webmanifest when build.write=false and throws on invalid JSON when write=true', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-vite-manifest-'));
    try {
      const distDir = path.join(tmpDir, 'dist');
      fs.mkdirSync(distDir, { recursive: true });
      const manifestPath = path.join(distDir, 'manifest.webmanifest');
      const originalContent = '{"name":"Keep Me","short_name":"Keep"}\n';
      fs.writeFileSync(manifestPath, originalContent, 'utf8');
      const pastTime = new Date('2025-01-01T00:00:00Z');
      fs.utimesSync(manifestPath, pastTime, pastTime);
      const beforeStat = fs.statSync(manifestPath);

      const cfg = viteConfigFn({ mode: 'production', command: 'build' });
      const plugin = cfg.plugins.find((p) => p && p.name === 'app-meta');
      assert.ok(plugin);

      // Dry-run build (write: false) must leave existing manifest bytes and mtime untouched
      plugin.configResolved({
        root: tmpDir,
        build: { outDir: 'dist', write: false },
      });
      plugin.closeBundle();
      const afterDryRunStat = fs.statSync(manifestPath);
      assert.equal(fs.readFileSync(manifestPath, 'utf8'), originalContent);
      assert.equal(afterDryRunStat.mtimeMs, beforeStat.mtimeMs);

      // Normal build (write: true) updates manifest cleanly
      plugin.configResolved({
        root: tmpDir,
        build: { outDir: 'dist', write: true },
      });
      plugin.closeBundle();
      const updatedJson = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      assert.equal(typeof updatedJson.name, 'string');
      assert.ok(updatedJson.name.length > 0);
      assert.equal(typeof updatedJson.short_name, 'string');
      assert.ok(updatedJson.short_name.length > 0);

      // Invalid JSON on normal build propagates error instead of swallowing it
      fs.writeFileSync(manifestPath, '{broken json', 'utf8');
      assert.throws(() => plugin.closeBundle());
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('#11: extractClientTakenAtMs rejects invalid calendar dates (2025:02:29, 2026:04:31) with/without offset and accepts leap day 2024:02:29', async () => {
    const buildTiffWithDates = ({
      dateTimeOriginal = null,
      offsetTimeOriginal = null,
      ifd0DateTime = null,
    }) => {
      const buf = new Uint8Array(512);
      const view = new DataView(buf.buffer);
      const writeAscii = (offset, text) => {
        for (let i = 0; i < text.length; i += 1) {
          buf[offset + i] = text.charCodeAt(i);
        }
      };
      buf[0] = 0x49;
      buf[1] = 0x49;
      view.setUint16(2, 0x002a, true);
      view.setUint32(4, 8, true);

      const ifd0 = [];
      let cursor = 120;
      if (ifd0DateTime) {
        const s = `${ifd0DateTime}\0`;
        writeAscii(cursor, s);
        ifd0.push({ tag: 0x0132, type: 2, count: s.length, value: cursor });
        cursor += s.length + 2;
      }
      if (dateTimeOriginal || offsetTimeOriginal) {
        const exifOff = cursor;
        const exifEntries = [];
        let dataCursor = exifOff + 64;
        if (dateTimeOriginal) {
          const s = `${dateTimeOriginal}\0`;
          writeAscii(dataCursor, s);
          exifEntries.push({
            tag: 0x9003,
            type: 2,
            count: s.length,
            value: dataCursor,
          });
          dataCursor += s.length + 2;
        }
        if (offsetTimeOriginal) {
          const s = `${offsetTimeOriginal}\0`;
          writeAscii(dataCursor, s);
          exifEntries.push({
            tag: 0x9011,
            type: 2,
            count: s.length,
            value: dataCursor,
          });
        }
        view.setUint16(exifOff, exifEntries.length, true);
        exifEntries.forEach((e, i) => {
          const o = exifOff + 2 + i * 12;
          view.setUint16(o, e.tag, true);
          view.setUint16(o + 2, e.type, true);
          view.setUint32(o + 4, e.count, true);
          view.setUint32(o + 8, e.value, true);
        });
        ifd0.push({ tag: 0x8769, type: 4, count: 1, value: exifOff });
      }
      view.setUint16(8, ifd0.length, true);
      ifd0.forEach((e, i) => {
        const o = 10 + i * 12;
        view.setUint16(o, e.tag, true);
        view.setUint16(o + 2, e.type, true);
        view.setUint32(o + 4, e.count, true);
        view.setUint32(o + 8, e.value, true);
      });
      return buf;
    };

    const makeFile = (bytes, lastModified = 0) => ({
      name: 'shot.tif',
      size: bytes.byteLength,
      lastModified,
      slice(start, end) {
        const sub = bytes.slice(start, end);
        return {
          size: sub.byteLength,
          arrayBuffer: async () =>
            sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength),
        };
      },
    });

    // Invalid non-leap Feb 29 -> returns null (or falls back to lastModified)
    assert.equal(
      await extractClientTakenAtMs(
        makeFile(buildTiffWithDates({ ifd0DateTime: '2025:02:29 12:00:00' })),
      ),
      null,
    );
    assert.equal(
      await extractClientTakenAtMs(
        makeFile(
          buildTiffWithDates({
            dateTimeOriginal: '2025:02:29 12:00:00',
            offsetTimeOriginal: '+03:00',
          }),
          1_740_000_000_000,
        ),
      ),
      1_740_000_000_000,
    );

    // Invalid Apr 31 -> falls through from DateTimeOriginal to valid IFD0 DateTime
    const fallbackMs = await extractClientTakenAtMs(
      makeFile(
        buildTiffWithDates({
          dateTimeOriginal: '2026:04:31 09:30:00',
          offsetTimeOriginal: '+00:00',
          ifd0DateTime: '2026:04:30 09:30:00',
        }),
      ),
    );
    assert.equal(fallbackMs, new Date(2026, 3, 30, 9, 30, 0).getTime());

    assert.equal(
      await extractClientTakenAtMs(
        makeFile(buildTiffWithDates({ ifd0DateTime: '2026:04:31 09:30:00' })),
      ),
      null,
    );

    // Valid leap day 2024:02:29 parses cleanly both without and with timezone offset
    const leapLocal = await extractClientTakenAtMs(
      makeFile(buildTiffWithDates({ ifd0DateTime: '2024:02:29 10:15:00' })),
    );
    assert.equal(leapLocal, new Date(2024, 1, 29, 10, 15, 0).getTime());

    const leapOffset = await extractClientTakenAtMs(
      makeFile(
        buildTiffWithDates({
          dateTimeOriginal: '2024:02:29 10:15:00',
          offsetTimeOriginal: '+03:00',
        }),
      ),
    );
    assert.equal(leapOffset, Date.parse('2024-02-29T10:15:00+03:00'));
  });
});
