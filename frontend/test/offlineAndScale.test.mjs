import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_GALLERY_SCALE,
  GALLERY_SCALES,
  GALLERY_SCALE_STORAGE_KEY,
  getGalleryScale,
  getMasonryBreakpoints,
  normalizeGalleryScale,
  setGalleryScale,
} from '../src/utils/galleryScale.js';
import { detectInstallPlatform } from '../src/hooks/useInstallPrompt.js';
import {
  GALLERY_CARDS_CACHE_KEY,
  GALLERY_ITEMS_CACHE_KEY,
  GALLERY_ITEMS_CACHE_MAX_AGE_MS,
  GALLERY_ITEMS_CACHE_MAX_FOLDERS,
  GALLERY_ITEMS_CACHE_MAX_ITEMS,
  invalidateAllGalleryCaches,
  readGalleryFolderCache,
  writeGalleryFolderCache,
} from '../src/utils/galleryCache.js';
import {
  ALLOWED_S3_ORIGIN_STORAGE_KEY,
  OFFLINE_SESSION_HINT_KEY,
  clearAllOfflineCaches,
} from '../src/utils/offlinePreviewCache.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_DIR = path.resolve(__dirname, '..');
const SW_PATH = path.resolve(FRONTEND_DIR, 'public/sw.js');

function createMockStorage(initial = {}, { maxBytes = Infinity } = {}) {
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
      const strVal = String(v);
      if (strVal.length > maxBytes) {
        const err = new Error('Quota exceeded');
        err.name = 'QuotaExceededError';
        throw err;
      }
      map.set(String(k), strVal);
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
      if (!stores.has(name)) {
        stores.set(name, new Map());
      }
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

function loadSwSandbox({
  origin = 'https://gallery.example.com',
  fetchImpl,
  cachesImpl = createMockCaches(),
  clientsById,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
} = {}) {
  const listeners = new Map();
  const clientMap = new Map(
    Object.entries(
      clientsById || {
        'win-root': { id: 'win-root', url: `${origin}/`, type: 'window' },
        'win-stats': {
          id: 'win-stats',
          url: `${origin}/stats`,
          type: 'window',
        },
        'win-control': {
          id: 'win-control',
          url: `${origin}/admin/control`,
          type: 'window',
        },
        'win-login': {
          id: 'win-login',
          url: `${origin}/login`,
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
      matchAll: async () => [],
      openWindow: async () => null,
    },
    registration: {
      showNotification: async () => {},
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };

  const sandbox = {
    self: swSelf,
    caches: cachesImpl,
    fetch: async (input, init) => {
      if (fetchImpl) return fetchImpl(input, init);
      return new Response('ok', { status: 200 });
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
    encodeURIComponent,
    decodeURIComponent,
    setTimeout: setTimeoutImpl,
    clearTimeout: clearTimeoutImpl,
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

  return { swSelf, cachesImpl, dispatchEvent };
}

describe('galleryScale — persistence, normalization & masonry breakpoints', () => {
  it('exposes exact scales and normalizes invalid inputs to normal', () => {
    assert.deepEqual(GALLERY_SCALES, ['compact', 'normal', 'large']);
    assert.equal(DEFAULT_GALLERY_SCALE, 'normal');
    assert.equal(normalizeGalleryScale('compact'), 'compact');
    assert.equal(normalizeGalleryScale('LARGE'), 'large');
    assert.equal(normalizeGalleryScale(' normal '), 'normal');
    assert.equal(normalizeGalleryScale('huge'), 'normal');
    assert.equal(normalizeGalleryScale(null), 'normal');
  });

  it('persists and reads gallery scale from storage cleanly', () => {
    const storage = createMockStorage();
    assert.equal(getGalleryScale(storage), 'normal');

    assert.equal(setGalleryScale('compact', storage), 'compact');
    assert.equal(storage.getItem(GALLERY_SCALE_STORAGE_KEY), 'compact');
    assert.equal(getGalleryScale(storage), 'compact');

    assert.equal(setGalleryScale('large', storage), 'large');
    assert.equal(getGalleryScale(storage), 'large');

    assert.equal(setGalleryScale('invalid', storage), 'normal');
    assert.equal(getGalleryScale(storage), 'normal');
  });

  it('returns exact masonry breakpoints for compact, normal, and large', () => {
    assert.deepEqual(getMasonryBreakpoints('compact'), {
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
    });

    assert.deepEqual(getMasonryBreakpoints('normal'), {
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
    });

    assert.deepEqual(getMasonryBreakpoints('large'), {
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
    });

    // Unknown scale falls back to normal
    assert.deepEqual(
      getMasonryBreakpoints('unknown'),
      getMasonryBreakpoints('normal'),
    );
  });
});

describe('useInstallPrompt — Firefox Android/Desktop, Safari macOS, iOS & native detection', () => {
  const nonStandaloneWin = {
    matchMedia: () => ({ matches: false }),
  };
  const standaloneWin = {
    matchMedia: () => ({ matches: true }),
  };

  it('detects Firefox Android and sets installPlatform to firefox-android', () => {
    const info = detectInstallPlatform({
      navImpl: {
        userAgent:
          'Mozilla/5.0 (Android 14; Mobile; rv:132.0) Gecko/132.0 Firefox/132.0',
      },
      winImpl: nonStandaloneWin,
      canPromptNative: false,
    });
    assert.equal(info.isFirefoxAndroid, true);
    assert.equal(info.isFirefoxDesktop, false);
    assert.equal(info.isIos, false);
    assert.equal(info.isSafariMac, false);
    assert.equal(info.installPlatform, 'firefox-android');
  });

  it('detects Firefox Desktop and sets installPlatform to firefox-desktop', () => {
    const info = detectInstallPlatform({
      navImpl: {
        userAgent:
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0',
      },
      winImpl: nonStandaloneWin,
      canPromptNative: false,
    });
    assert.equal(info.isFirefoxDesktop, true);
    assert.equal(info.isFirefoxAndroid, false);
    assert.equal(info.installPlatform, 'firefox-desktop');
  });

  it('detects Safari macOS (and not Chrome on macOS)', () => {
    const safariMac = detectInstallPlatform({
      navImpl: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15',
      },
      winImpl: nonStandaloneWin,
      canPromptNative: false,
    });
    assert.equal(safariMac.isSafariMac, true);
    assert.equal(safariMac.installPlatform, 'safari-mac');

    const chromeMac = detectInstallPlatform({
      navImpl: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
      winImpl: nonStandaloneWin,
      canPromptNative: false,
    });
    assert.equal(chromeMac.isSafariMac, false);
    assert.equal(chromeMac.installPlatform, 'manual');
  });

  it('prioritizes native prompt when available and iOS on iPhone/iPad', () => {
    const nativeInfo = detectInstallPlatform({
      navImpl: {
        userAgent:
          'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
      },
      winImpl: nonStandaloneWin,
      canPromptNative: true,
    });
    assert.equal(nativeInfo.canPromptNative, true);
    assert.equal(nativeInfo.installPlatform, 'native');

    const iosInfo = detectInstallPlatform({
      navImpl: {
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      },
      winImpl: nonStandaloneWin,
      canPromptNative: false,
    });
    assert.equal(iosInfo.isIos, true);
    assert.equal(iosInfo.installPlatform, 'ios');

    const standaloneInfo = detectInstallPlatform({
      navImpl: {
        userAgent:
          'Mozilla/5.0 (Android 14; Mobile; rv:132.0) Gecko/132.0 Firefox/132.0',
      },
      winImpl: standaloneWin,
      canPromptNative: true,
    });
    assert.equal(standaloneInfo.isStandalone, true);
    assert.equal(standaloneInfo.canPromptNative, false);
  });
});

describe('galleryCache & offlinePreviewCache — 14-day TTL, 30 folders, 300 items, QuotaExceeded & wipe', () => {
  it('uses 14-day retention, 30-folder cap, and 300-item cap per folder', () => {
    assert.equal(GALLERY_ITEMS_CACHE_MAX_AGE_MS, 14 * 24 * 60 * 60 * 1000);
    assert.equal(GALLERY_ITEMS_CACHE_MAX_FOLDERS, 30);
    assert.equal(GALLERY_ITEMS_CACHE_MAX_ITEMS, 300);

    const storage = createMockStorage();
    const bigItems = Array.from({ length: 350 }, (_, i) => ({
      key: `preview/2026/trip/${i}.webp`,
      url: null,
    }));
    writeGalleryFolderCache('2026/trip', { items: bigItems }, storage);
    const readBack = readGalleryFolderCache('2026/trip', storage);
    assert.ok(readBack);
    assert.equal(readBack.items.length, 300);

    // 10-day-old entry is still valid (< 14 days)
    const raw = JSON.parse(storage.getItem(GALLERY_ITEMS_CACHE_KEY));
    raw['2026/trip'].updatedAt = Date.now() - 10 * 24 * 60 * 60 * 1000;
    storage.setItem(GALLERY_ITEMS_CACHE_KEY, JSON.stringify(raw));
    assert.ok(readGalleryFolderCache('2026/trip', storage));

    // 15-day-old entry expires and gets removed
    raw['2026/trip'].updatedAt = Date.now() - 15 * 24 * 60 * 60 * 1000;
    storage.setItem(GALLERY_ITEMS_CACHE_KEY, JSON.stringify(raw));
    assert.equal(readGalleryFolderCache('2026/trip', storage), null);
  });

  it('evicts oldest folder on QuotaExceededError instead of failing silently', () => {
    const storage = createMockStorage({}, { maxBytes: 420 });
    writeGalleryFolderCache(
      '2025/old',
      {
        items: Array.from({ length: 6 }, (_, i) => ({
          key: `preview/2025/old/${i}.webp`,
        })),
      },
      storage,
    );
    // Make old entry slightly older so eviction prefers it
    const seeded = JSON.parse(storage.getItem(GALLERY_ITEMS_CACHE_KEY));
    seeded['2025/old'].updatedAt -= 10000;
    storage.setItem(GALLERY_ITEMS_CACHE_KEY, JSON.stringify(seeded));

    writeGalleryFolderCache(
      '2026/new',
      {
        items: Array.from({ length: 6 }, (_, i) => ({
          key: `preview/2026/new/${i}.webp`,
        })),
      },
      storage,
    );

    assert.equal(readGalleryFolderCache('2025/old', storage), null);
    assert.equal(readGalleryFolderCache('2026/new', storage)?.items.length, 6);
  });

  it('wipes pg_offline_session_hint and gallery_cards_cache on clearAllOfflineCaches & logout', async () => {
    const storage = createMockStorage({
      [GALLERY_ITEMS_CACHE_KEY]: '{"2026/a":{"items":[]}}',
      [GALLERY_CARDS_CACHE_KEY]: '{"cards":[]}',
      [OFFLINE_SESSION_HINT_KEY]: JSON.stringify({
        username: 'alice',
        role: 'admin',
      }),
      [ALLOWED_S3_ORIGIN_STORAGE_KEY]: 'https://storage.yandexcloud.net',
      [GALLERY_SCALE_STORAGE_KEY]: 'large',
    });

    const res = await clearAllOfflineCaches({
      storage,
      cachesImpl: createMockCaches(),
    });
    assert.equal(res.ok, true);
    assert.equal(storage.getItem(GALLERY_ITEMS_CACHE_KEY), null);
    assert.equal(storage.getItem(GALLERY_CARDS_CACHE_KEY), null);
    assert.equal(storage.getItem(OFFLINE_SESSION_HINT_KEY), null);
    assert.equal(storage.getItem(ALLOWED_S3_ORIGIN_STORAGE_KEY), null);
    // Non-private UI scale preference is preserved
    assert.equal(storage.getItem(GALLERY_SCALE_STORAGE_KEY), 'large');

    invalidateAllGalleryCaches(storage);
    assert.equal(storage.getItem(GALLERY_CARDS_CACHE_KEY), null);
  });
});

describe('public/sw.js — /stats & /admin/control clients, ANY-etag fallback, precache & nav timeout', () => {
  it('authorizes /stats and /admin/control clients for /__pg_preview__ while still blocking /login', async () => {
    const k = 'preview/2026/trip/pic.webp';
    const stableUrl = `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k)}&e=etag_old`;
    const cachesImpl = createMockCaches({
      'pg-previews-v1': {
        [stableUrl]: new Response('IMG_DATA', { status: 200 }),
      },
    });
    const sw = loadSwSandbox({ cachesImpl });

    // /stats client with DIFFERENT etag (non-v1!) hits fallback cache offline!
    const statsRes = await sw.dispatchEvent('fetch', {
      clientId: 'win-stats',
      request: new Request(
        `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k)}&e=etag_new_mismatch`,
      ),
    });
    assert.equal(statsRes.status, 200);
    assert.equal(await statsRes.text(), 'IMG_DATA');

    // /admin/control client also authorized
    const controlRes = await sw.dispatchEvent('fetch', {
      clientId: 'win-control',
      request: new Request(
        `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k)}&e=sz_999`,
      ),
    });
    assert.equal(controlRes.status, 200);

    // /login still strictly blocked (403)
    const loginRes = await sw.dispatchEvent('fetch', {
      clientId: 'win-login',
      request: new Request(stableUrl),
    });
    assert.equal(loginRes.status, 403);
  });

  it('falls back to cached preview on network failure for any non-v1 etag and falls back to cached shell on lie-fi nav timeout', async () => {
    const k = 'preview/2026/trip/liefi.webp';
    const cachedStableUrl = `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k)}&e=old_etag_1`;
    const cachesImpl = createMockCaches({
      'pg-previews-v1': {
        [cachedStableUrl]: new Response('CACHED_PREVIEW_BYTES', {
          status: 200,
        }),
      },
      'pg-shell-v2': {
        'https://gallery.example.com/index.html': new Response(
          '<html>cached-shell</html>',
          {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          },
        ),
      },
    });

    const sw = loadSwSandbox({
      cachesImpl,
      // Compress 3500ms nav timeout to 25ms for fast deterministic testing
      setTimeoutImpl: (fn, ms) => setTimeout(fn, Math.min(Number(ms) || 0, 25)),
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input.url;
        if (url.includes('storage.yandexcloud.net')) {
          throw new TypeError('Failed to fetch');
        }
        // Simulate hung lie-fi navigation that never resolves
        return new Promise(() => {});
      },
    });

    await sw.dispatchEvent('message', {
      data: {
        type: 'SET_ALLOWED_S3_ORIGIN',
        origin: 'https://storage.yandexcloud.net',
      },
      ports: [{ postMessage() {} }],
    });

    const previewRes = await sw.dispatchEvent('fetch', {
      clientId: 'win-root',
      request: new Request(
        `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k)}&e=new_etag_2&u=${encodeURIComponent(`https://storage.yandexcloud.net/bucket/${k}`)}`,
      ),
    });
    assert.equal(previewRes.status, 200);
    assert.equal(await previewRes.text(), 'CACHED_PREVIEW_BYTES');

    const t0 = Date.now();
    const navRes = await sw.dispatchEvent('fetch', {
      request: {
        url: 'https://gallery.example.com/stats',
        method: 'GET',
        mode: 'navigate',
      },
    });
    assert.equal(navRes.status, 200);
    assert.equal(await navRes.text(), '<html>cached-shell</html>');
    assert.ok(Date.now() - t0 < 1000);
  });

  it('precaches valid /sw-precache.json entries on install and rejects SPA text/html for JS chunks', async () => {
    const cachesImpl = createMockCaches();
    const sw = loadSwSandbox({
      cachesImpl,
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input.url;
        if (url.endsWith('/sw-precache.json')) {
          return new Response(
            JSON.stringify({
              urls: [
                '/index.html',
                '/assets/Lightbox-abc123.js',
                '/assets/Lightbox-abc123.css',
                '/assets/broken-html.js',
                '/../evil.js',
              ],
            }),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            },
          );
        }
        if (url.endsWith('/index.html')) {
          return new Response('<html>app</html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          });
        }
        if (url.endsWith('/assets/broken-html.js')) {
          return new Response('<html>fallback</html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          });
        }
        if (url.endsWith('.css')) {
          return new Response('body{}', {
            status: 200,
            headers: { 'Content-Type': 'text/css' },
          });
        }
        return new Response('export default 1;', {
          status: 200,
          headers: { 'Content-Type': 'application/javascript' },
        });
      },
    });

    await sw.dispatchEvent('install');

    const shellStore = cachesImpl._stores.get('pg-shell-v2');
    assert.ok(shellStore);
    assert.equal(
      shellStore.has('https://gallery.example.com/index.html'),
      true,
    );
    assert.equal(
      shellStore.has('https://gallery.example.com/assets/Lightbox-abc123.js'),
      true,
    );
    assert.equal(
      shellStore.has('https://gallery.example.com/assets/Lightbox-abc123.css'),
      true,
    );
    assert.equal(
      shellStore.has('https://gallery.example.com/assets/broken-html.js'),
      false,
    );
    assert.equal(
      shellStore.has('https://gallery.example.com/../evil.js'),
      false,
    );
  });

  it('always refreshes /index.html and /manifest.webmanifest with no-cache on deploy while skipping already-cached hashed /assets/*', async () => {
    const cachesImpl = createMockCaches({
      'pg-shell-v2': {
        'https://gallery.example.com/index.html': new Response(
          '<html>v1-stale</html>',
          {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          },
        ),
        'https://gallery.example.com/manifest.webmanifest': new Response(
          '{"name":"v1"}',
          {
            status: 200,
            headers: { 'Content-Type': 'application/manifest+json' },
          },
        ),
        'https://gallery.example.com/assets/app-hash1.js': new Response(
          'export const v = 1;',
          {
            status: 200,
            headers: { 'Content-Type': 'application/javascript' },
          },
        ),
      },
    });
    const fetchLog = [];
    const sw = loadSwSandbox({
      cachesImpl,
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input.url;
        fetchLog.push({ url, cache: init?.cache });
        if (url.endsWith('/sw-precache.json')) {
          return new Response(
            JSON.stringify({
              urls: [
                '/index.html',
                '/manifest.webmanifest',
                '/assets/app-hash1.js',
                '/assets/app-hash2.js',
              ],
            }),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            },
          );
        }
        if (url.endsWith('/index.html')) {
          return new Response('<html>v2-fresh</html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          });
        }
        if (url.endsWith('/manifest.webmanifest')) {
          return new Response('{"name":"v2"}', {
            status: 200,
            headers: { 'Content-Type': 'application/manifest+json' },
          });
        }
        return new Response('export const v = 2;', {
          status: 200,
          headers: { 'Content-Type': 'application/javascript' },
        });
      },
    });

    await sw.dispatchEvent('install');

    const shellStore = cachesImpl._stores.get('pg-shell-v2');
    assert.equal(
      await shellStore.get('https://gallery.example.com/index.html').text(),
      '<html>v2-fresh</html>',
    );
    assert.equal(
      await shellStore
        .get('https://gallery.example.com/manifest.webmanifest')
        .text(),
      '{"name":"v2"}',
    );
    assert.equal(
      shellStore.has('https://gallery.example.com/assets/app-hash2.js'),
      true,
    );

    const fetchedByUrl = new Map(fetchLog.map((entry) => [entry.url, entry]));
    assert.equal(
      fetchedByUrl.get('https://gallery.example.com/index.html')?.cache,
      'no-cache',
    );
    assert.equal(
      fetchedByUrl.get('https://gallery.example.com/manifest.webmanifest')
        ?.cache,
      'no-cache',
    );
    assert.equal(
      fetchedByUrl.has('https://gallery.example.com/assets/app-hash1.js'),
      false,
    );
    assert.equal(
      fetchedByUrl.has('https://gallery.example.com/assets/app-hash2.js'),
      true,
    );
  });

  it('has notranslate attributes in index.html and strictly px-only checkbox CSS', () => {
    const html = fs.readFileSync(path.join(FRONTEND_DIR, 'index.html'), 'utf8');
    assert.match(html, /<html[^>]+translate="no"[^>]+class="notranslate"/);
    assert.match(html, /<meta\s+name="google"\s+content="notranslate"\s*\/>/);

    const css = fs.readFileSync(
      path.join(FRONTEND_DIR, 'src/index.css'),
      'utf8',
    );
    const checkboxSection = css.slice(
      css.indexOf("input[type='checkbox']"),
      css.indexOf('body {'),
    );
    assert.ok(checkboxSection.includes('appearance: none;'));
    assert.equal(checkboxSection.includes('rem'), false);

    const offlineBannerCss = fs.readFileSync(
      path.join(
        FRONTEND_DIR,
        'src/components/OfflineBanner/OfflineBanner.module.css',
      ),
      'utf8',
    );
    assert.equal(offlineBannerCss.includes('rem'), false);
  });
});
