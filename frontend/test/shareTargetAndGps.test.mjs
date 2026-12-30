import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  canPreviewInBrowser,
  canPreviewVideoInBrowser,
  getMediaKind,
  isUploadableImage,
  isUploadableVideo,
} from '../src/utils/imageFormats.js';
import { uploadVideoChunked } from '../src/utils/chunkedUpload.js';
import {
  ALLOWED_S3_ORIGIN_STORAGE_KEY,
  META_CACHE_NAME,
  OFFLINE_SESSION_HINT_KEY,
  PREVIEW_CACHE_NAME,
  SHELL_CACHE_NAME,
  clearAllOfflineCaches,
} from '../src/utils/offlinePreviewCache.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_DIR = path.resolve(__dirname, '..');
const SW_PATH = path.resolve(FRONTEND_DIR, 'public/sw.js');
const MANIFEST_PATH = path.resolve(FRONTEND_DIR, 'public/manifest.webmanifest');
const VITE_CONFIG_PATH = path.resolve(FRONTEND_DIR, 'vite.config.js');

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

function createMockIndexedDb() {
  const stores = new Map();
  const getStoreData = (name) => {
    if (!stores.has(name)) stores.set(name, []);
    return stores.get(name);
  };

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
        objectStoreNames: { contains: (name) => stores.has(name) },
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

function createSyntheticFile({ name, type = '', size = 128 }) {
  return {
    name,
    type,
    size,
    lastModified: Date.now(),
    async arrayBuffer() {
      return new ArrayBuffer(0);
    },
  };
}

function createFormDataMock(items) {
  return {
    getAll(field) {
      return field === 'media' ? items : [];
    },
  };
}

function loadServiceWorkerSandbox({
  origin = 'https://gallery.example.com',
  cachesImpl = createMockCaches(),
  idbImpl = createMockIndexedDb(),
  clientsById,
} = {}) {
  const listeners = new Map();
  const clientMap = new Map(
    Object.entries(
      clientsById || {
        'win-map': { id: 'win-map', url: `${origin}/map`, type: 'window' },
        'win-map-slash': {
          id: 'win-map-slash',
          url: `${origin}/map/`,
          type: 'window',
        },
        'win-share-target': {
          id: 'win-share-target',
          url: `${origin}/share-target?received=1`,
          type: 'window',
        },
        'win-login': {
          id: 'win-login',
          url: `${origin}/login`,
          type: 'window',
        },
        'win-guest-share': {
          id: 'win-guest-share',
          url: `${origin}/share/guest-token`,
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
    indexedDB: idbImpl,
    fetch: async () => new Response('ok', { status: 200 }),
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

  return { swSelf, cachesImpl, idbImpl, dispatchEvent };
}

describe('manifest.webmanifest & vite.config.js — Android WebAPK readiness', () => {
  it('defines id="/", raster PNG icons only (zero SVG), shortcuts, and valid share_target', () => {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));

    assert.equal(manifest.id, '/');
    assert.equal(manifest.start_url, '/');
    assert.equal(manifest.scope, '/');
    assert.equal(manifest.display, 'standalone');

    assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 3);
    for (const icon of manifest.icons) {
      assert.equal(icon.type, 'image/png', `Icon ${icon.src} must be PNG`);
      assert.equal(
        String(icon.src).toLowerCase().endsWith('.svg'),
        false,
        'Manifest must not contain SVG icons',
      );
    }
    assert.ok(
      manifest.icons.some(
        (i) =>
          i.src === '/icon-192.png' &&
          i.sizes === '192x192' &&
          i.purpose === 'any',
      ),
    );
    assert.ok(
      manifest.icons.some(
        (i) =>
          i.src === '/icon-512.png' &&
          i.sizes === '512x512' &&
          i.purpose === 'any',
      ),
    );
    assert.ok(
      manifest.icons.some(
        (i) =>
          i.src === '/icon-maskable-512.png' &&
          i.sizes === '512x512' &&
          i.purpose === 'maskable',
      ),
    );

    assert.ok(
      Array.isArray(manifest.shortcuts) && manifest.shortcuts.length >= 1,
    );
    const quickUpload = manifest.shortcuts[0];
    assert.equal(quickUpload.url, '/edit');
    assert.equal(quickUpload.icons?.[0]?.src, '/icon-192.png');
    assert.equal(quickUpload.icons?.[0]?.type, 'image/png');

    assert.equal(manifest.share_target?.action, '/share-target');
    assert.equal(manifest.share_target?.method, 'POST');
    assert.equal(manifest.share_target?.enctype, 'multipart/form-data');
    assert.equal(manifest.share_target?.params?.files?.[0]?.name, 'media');
  });

  it('serves dev /manifest.webmanifest with Cache-Control: no-cache (not no-store)', () => {
    const viteSrc = fs.readFileSync(VITE_CONFIG_PATH, 'utf8');
    assert.match(viteSrc, /'Cache-Control',\s*'no-cache'/);
    assert.doesNotMatch(viteSrc, /no-cache,\s*no-store/);
  });
});

describe('public/sw.js — Android Share Intent CSRF handling, trailing slash, dot/tmp MIME fallback, 2GiB limit & dropped count', () => {
  it('allows Android Intent.ACTION_SEND with Sec-Fetch-Site: cross-site, Origin: null, and android-app:// Referer', async () => {
    const sw = loadServiceWorkerSandbox();
    const file = createSyntheticFile({
      name: 'PXL_20260715.jpg',
      type: 'image/jpeg',
      size: 2048,
    });

    const res = await sw.dispatchEvent('fetch', {
      request: {
        url: 'https://gallery.example.com/share-target',
        method: 'POST',
        mode: 'navigate',
        headers: new Headers({
          'Sec-Fetch-Site': 'cross-site',
          Origin: 'null',
          Referer: 'android-app://com.google.android.apps.photos/',
        }),
        async formData() {
          return createFormDataMock([file]);
        },
      },
    });

    assert.equal(res.status, 303);
    assert.equal(
      res.headers.get('location'),
      'https://gallery.example.com/share-target?received=1',
    );
    assert.equal((sw.idbImpl._stores.get('shared_files') || []).length, 1);
  });

  it('allows Android Share Intent with trailing slash /share-target/ and absent Origin/Referer', async () => {
    const sw = loadServiceWorkerSandbox();
    const file = createSyntheticFile({
      name: 'IMG_2025.08.15',
      type: 'image/jpeg',
      size: 4096,
    });

    const res = await sw.dispatchEvent('fetch', {
      request: {
        url: 'https://gallery.example.com/share-target/',
        method: 'POST',
        mode: 'navigate',
        headers: new Headers({
          'Sec-Fetch-Site': 'cross-site',
        }),
        async formData() {
          return createFormDataMock([file]);
        },
      },
    });

    assert.equal(res.status, 303);
    assert.equal(
      res.headers.get('location'),
      'https://gallery.example.com/share-target?received=1',
    );
    const stored = sw.idbImpl._stores.get('shared_files') || [];
    assert.equal(stored.length, 1);
    assert.equal(stored[0].name, 'IMG_2025.08.15');
  });

  it('blocks cross-site web <form> CSRF with external HTTP(S) Origin or Referer or non-navigate mode', async () => {
    const sw = loadServiceWorkerSandbox();
    const validFile = createSyntheticFile({
      name: 'attack.jpg',
      type: 'image/jpeg',
      size: 512,
    });

    const blockedCases = [
      {
        label: 'external https Origin',
        mode: 'navigate',
        headers: {
          'Sec-Fetch-Site': 'cross-site',
          Origin: 'https://evil.example.com',
        },
      },
      {
        label: 'external http Origin',
        mode: 'navigate',
        headers: {
          'Sec-Fetch-Site': 'cross-site',
          Origin: 'http://evil.example.com',
        },
      },
      {
        label: 'Origin: null with external https Referer (sandboxed iframe)',
        mode: 'navigate',
        headers: {
          'Sec-Fetch-Site': 'cross-site',
          Origin: 'null',
          Referer: 'https://evil.example.com/csrf.html',
        },
      },
      {
        label: 'absent Origin with external http Referer',
        mode: 'navigate',
        headers: {
          'Sec-Fetch-Site': 'cross-site',
          Referer: 'http://evil.example.com/form',
        },
      },
      {
        label: 'non-navigate fetch mode',
        mode: 'cors',
        headers: {
          'Sec-Fetch-Site': 'same-origin',
          Origin: 'https://gallery.example.com',
        },
      },
    ];

    for (const c of blockedCases) {
      const res = await sw.dispatchEvent('fetch', {
        request: {
          url: 'https://gallery.example.com/share-target',
          method: 'POST',
          mode: c.mode,
          headers: new Headers(c.headers),
          async formData() {
            return createFormDataMock([validFile]);
          },
        },
      });
      assert.equal(res.status, 403, `Expected 403 for ${c.label}`);
    }
    assert.equal((sw.idbImpl._stores.get('shared_files') || []).length, 0);
  });

  it('accepts dot/tmp filenames via non-SVG MIME fallback, supports up to 2GiB files, rejects SVG/oversized, and counts all rejections into dropped', async () => {
    const sw = loadServiceWorkerSandbox();
    const GIB = 1024 * 1024 * 1024;
    const files = [
      createSyntheticFile({
        name: 'IMG_2025.08.15',
        type: 'image/jpeg',
        size: 1024,
      }),
      createSyntheticFile({
        name: '1000012345.tmp',
        type: 'video/mp4',
        size: Math.floor(1.5 * GIB),
      }),
      createSyntheticFile({
        name: 'RAW_0001.CR3',
        type: '',
        size: 25 * 1024 * 1024,
      }),
      // Rejected entries (3 total -> must appear in dropped=3)
      createSyntheticFile({
        name: 'vector.svg',
        type: 'image/svg+xml',
        size: 512,
      }),
      createSyntheticFile({
        name: 'manual.pdf',
        type: 'application/pdf',
        size: 4096,
      }),
      createSyntheticFile({
        name: 'too_big.mp4',
        type: 'video/mp4',
        size: 2 * GIB + 1,
      }),
    ];

    const res = await sw.dispatchEvent('fetch', {
      request: {
        url: 'https://gallery.example.com/share-target',
        method: 'POST',
        mode: 'navigate',
        headers: new Headers({
          'Sec-Fetch-Site': 'cross-site',
          Origin: 'null',
        }),
        async formData() {
          return createFormDataMock(files);
        },
      },
    });

    assert.equal(res.status, 303);
    assert.equal(
      res.headers.get('location'),
      'https://gallery.example.com/share-target?received=1&dropped=3',
    );
    const stored = sw.idbImpl._stores.get('shared_files') || [];
    assert.deepEqual(
      stored.map((item) => item.name),
      ['IMG_2025.08.15', '1000012345.tmp', 'RAW_0001.CR3'],
    );
  });

  it('authorizes /map, /map/, and /share-target clients for /__pg_preview__ while blocking /login and /share/*', async () => {
    const k = 'preview/2026/trip/1.webp';
    const stableUrl = `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k)}&e=etag1`;
    const cachesImpl = createMockCaches({
      [PREVIEW_CACHE_NAME]: {
        [stableUrl]: new Response('PREVIEW_OK', { status: 200 }),
      },
    });
    const sw = loadServiceWorkerSandbox({ cachesImpl });

    for (const cid of ['win-map', 'win-map-slash', 'win-share-target']) {
      const res = await sw.dispatchEvent('fetch', {
        clientId: cid,
        request: new Request(stableUrl, { method: 'GET' }),
      });
      assert.equal(res.status, 200, `Expected 200 for ${cid}`);
    }

    for (const cid of ['win-login', 'win-guest-share']) {
      const res = await sw.dispatchEvent('fetch', {
        clientId: cid,
        request: new Request(stableUrl, { method: 'GET' }),
      });
      assert.equal(res.status, 403, `Expected 403 for ${cid}`);
    }
  });

  it('preserves static public pg-shell-v1 on 401 wipe (preserveShell: true) while wiping previews, share DB, and private storage', async () => {
    const cachesImpl = createMockCaches({
      [PREVIEW_CACHE_NAME]: {
        'https://gallery.example.com/__pg_preview__?k=preview%2F2026%2Fa%2F1.webp&e=1':
          new Response('secret'),
      },
      [SHELL_CACHE_NAME]: {
        'https://gallery.example.com/index.html': new Response('<html></html>'),
      },
      [META_CACHE_NAME]: {
        'https://gallery.example.com/__pg_meta__/offline-enabled': new Response(
          '1',
        ),
      },
    });
    const idbImpl = createMockIndexedDb();
    idbImpl._stores.set('shared_files', [
      { file: createSyntheticFile({ name: 'a.jpg', type: 'image/jpeg' }) },
    ]);
    const sw = loadServiceWorkerSandbox({ cachesImpl, idbImpl });

    await sw.dispatchEvent('message', {
      data: {
        type: 'SET_ALLOWED_S3_ORIGIN',
        origin: 'https://storage.yandexcloud.net',
      },
      ports: [{ postMessage() {} }],
    });

    await sw.dispatchEvent('message', {
      data: { type: 'CLEAR_ALL_CACHES', preserveShell: true },
      ports: [{ postMessage() {} }],
    });

    assert.equal(await cachesImpl.has(PREVIEW_CACHE_NAME), false);
    assert.equal(await cachesImpl.has(SHELL_CACHE_NAME), true);
    assert.equal(await cachesImpl.has(META_CACHE_NAME), true);
    assert.equal((idbImpl._stores.get('shared_files') || []).length, 0);

    // Also verify main-thread clearAllOfflineCaches({ preserveShell: true })
    const storage = createMockStorage({
      gallery_cards_cache: '{"cards":[]}',
      gallery_items_cache_v2: '{}',
      [OFFLINE_SESSION_HINT_KEY]: '{"username":"a"}',
      [ALLOWED_S3_ORIGIN_STORAGE_KEY]: 'https://storage.yandexcloud.net',
    });
    const mainCaches = createMockCaches({
      [PREVIEW_CACHE_NAME]: {
        'https://gallery.example.com/p': new Response('x'),
      },
      [SHELL_CACHE_NAME]: {
        'https://gallery.example.com/index.html': new Response('html'),
      },
      [META_CACHE_NAME]: { 'https://gallery.example.com/m': new Response('1') },
    });
    const swMsgs = [];
    const res = await clearAllOfflineCaches({
      cachesImpl: mainCaches,
      storage,
      idb: createMockIndexedDb(),
      preserveShell: true,
      swController: {
        postMessage(msg, ports) {
          swMsgs.push(msg);
          ports?.[0]?.postMessage?.({ ok: true });
          ports?.[0]?.close?.();
        },
      },
    });

    assert.equal(res.ok, true);
    assert.equal(await mainCaches.has(PREVIEW_CACHE_NAME), false);
    assert.equal(await mainCaches.has(SHELL_CACHE_NAME), true);
    assert.equal(await mainCaches.has(META_CACHE_NAME), true);
    assert.equal(storage.getItem('gallery_cards_cache'), null);
    assert.equal(storage.getItem(OFFLINE_SESSION_HINT_KEY), null);
    assert.equal(storage.getItem(ALLOWED_S3_ORIGIN_STORAGE_KEY), null);
    assert.deepEqual(swMsgs, [
      { type: 'CLEAR_ALL_CACHES', preserveShell: true },
    ]);
  });
});

describe('imageFormats — Android content:// dot/temp MIME fallback & SVG rejection', () => {
  it('accepts dot/tmp filenames via valid non-SVG image/* or video/* MIME', () => {
    assert.equal(
      isUploadableImage({ name: 'IMG_2025.08.15', type: 'image/jpeg' }),
      true,
    );
    assert.equal(
      isUploadableImage({ name: '1000012345.tmp', type: 'image/webp' }),
      true,
    );
    assert.equal(isUploadableImage({ name: 'RAW_01.CR3', type: '' }), true);
    assert.equal(
      isUploadableVideo({ name: '1000012345.tmp', type: 'video/mp4' }),
      true,
    );
    assert.equal(
      isUploadableVideo({ name: 'VID_2025.08.15', type: 'video/quicktime' }),
      true,
    );
    assert.equal(
      getMediaKind({ name: 'IMG_2025.08.15', type: 'image/jpeg' }),
      'image',
    );
    assert.equal(
      getMediaKind({ name: '1000012345.tmp', type: 'video/mp4' }),
      'video',
    );
    assert.equal(
      canPreviewInBrowser({ name: 'IMG_2025.08.15', type: 'image/jpeg' }),
      true,
    );
    assert.equal(
      canPreviewVideoInBrowser({ name: '1000012345.tmp', type: 'video/mp4' }),
      true,
    );
  });

  it('rejects SVG, non-media files, and mismatched known extensions', () => {
    assert.equal(
      isUploadableImage({ name: 'logo.svg', type: 'image/svg+xml' }),
      false,
    );
    assert.equal(
      isUploadableImage({ name: 'sneaky.svg', type: 'image/png' }),
      false,
    );
    assert.equal(
      isUploadableImage({ name: 'noext', type: 'image/svg+xml' }),
      false,
    );
    assert.equal(
      isUploadableImage({ name: 'doc.pdf', type: 'application/pdf' }),
      false,
    );
    assert.equal(
      isUploadableImage({ name: 'spoof.html', type: 'image/jpeg' }),
      false,
    );
    assert.equal(
      isUploadableVideo({ name: 'spoof.exe', type: 'video/mp4' }),
      false,
    );
    assert.equal(
      isUploadableVideo({ name: 'doc.pdf', type: 'application/pdf' }),
      false,
    );
    assert.equal(
      isUploadableImage({ name: 'clip.mp4', type: 'image/jpeg' }),
      false,
    );
    assert.equal(
      isUploadableVideo({ name: 'photo.jpg', type: 'video/mp4' }),
      false,
    );
    assert.equal(
      canPreviewInBrowser({ name: 'shot.heic', type: 'image/heic' }),
      false,
    );
    assert.equal(
      canPreviewInBrowser({ name: 'logo.svg', type: 'image/svg+xml' }),
      false,
    );
  });
});

describe('stripGps plumbing — chunkedUpload, UploadContext, UploadPanel, Admin & routing', () => {
  it('forwards explicit stripGps boolean to both /multipart/init and /multipart/:id/complete', async () => {
    for (const expectedStripGps of [true, false]) {
      const recorded = {};
      const fakeFile = {
        name: 'trip.mp4',
        type: 'video/mp4',
        size: 1024,
        slice(start, end) {
          return { size: Math.max(0, end - start) };
        },
      };

      const fetchImpl = async (url, opts) => {
        if (url.endsWith('/init')) {
          recorded.init = JSON.parse(opts.body);
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => ({ uploadId: 'up-gps', partSize: 1024 }),
          };
        }
        if (url.endsWith('/up-gps/complete')) {
          recorded.complete = JSON.parse(opts.body);
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => ({
              status: 'success',
              file: { success: true, statusKey: 'job-gps' },
            }),
          };
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      };

      await uploadVideoChunked({
        file: fakeFile,
        folderPath: '2026/adriatic',
        stripGps: expectedStripGps,
        fetchImpl,
        putPartImpl: async () => ({ status: 'success' }),
        getCsrfToken: async () => 'csrf-ok',
        invalidateCsrfToken: () => {},
      });

      assert.equal(recorded.init.stripGps, expectedStripGps);
      assert.equal(recorded.complete.stripGps, expectedStripGps);
    }
  });

  it('omits stripGps from multipart JSON when undefined so backend applies stripGpsByDefault', async () => {
    const recorded = {};
    const fakeFile = {
      name: 'trip.mp4',
      type: 'video/mp4',
      size: 1024,
      slice(start, end) {
        return { size: Math.max(0, end - start) };
      },
    };

    const fetchImpl = async (url, opts) => {
      if (url.endsWith('/init')) {
        recorded.init = JSON.parse(opts.body);
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ uploadId: 'up-gps-omit', partSize: 1024 }),
        };
      }
      if (url.endsWith('/up-gps-omit/complete')) {
        recorded.complete = JSON.parse(opts.body);
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({
            status: 'success',
            file: { success: true, statusKey: 'job-gps-omit' },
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

    assert.equal('stripGps' in recorded.init, false);
    assert.equal('stripGps' in recorded.complete, false);
  });

  it('wires stripGps, Admin GPS default, /map routes, Firefox Android notes, pure px CSS, and LF endings', () => {
    const read = (rel) => fs.readFileSync(path.join(FRONTEND_DIR, rel), 'utf8');

    const uploadPanel = read('src/components/UploadPanel/UploadPanel.jsx');
    assert.match(uploadPanel, /config\?\.stripGpsByDefault/);
    assert.match(
      uploadPanel,
      /onUpload\?\.\(readyItems,\s*\{\s*notifyFamily,\s*stripGps\s*\}\)/,
    );
    assert.match(uploadPanel, /upload\.stripGpsLabel/);

    const uploadContext = read('src/context/UploadContext.jsx');
    assert.match(
      uploadContext,
      /stripGpsByDefault:\s*Boolean\(config\.stripGpsByDefault\)/,
    );
    assert.match(
      uploadContext,
      /formData\.append\('stripGps',\s*effectiveStripGps\s*\?\s*'true'\s*:\s*'false'\)/,
    );
    assert.match(uploadContext, /stripGps:\s*effectiveStripGps/);

    assert.equal(
      fs.existsSync(
        path.join(
          FRONTEND_DIR,
          'src/components/QuickUploadDrawer/QuickUploadDrawer.jsx',
        ),
      ),
      false,
      'QuickUploadDrawer must be removed in V6 (replaced by /edit/:year/:category?upload=1)',
    );

    const galleryEdit = read('src/pages/Gallery/GalleryEdit.jsx');
    assert.match(
      galleryEdit,
      /const stripGpsByDefault = Boolean\(data\?\.stripGpsByDefault\)/,
    );
    assert.match(galleryEdit, /stripGps:\s*opts\?\.stripGps/);

    const galleryView = read('src/pages/Gallery/GalleryView.jsx');
    assert.match(galleryView, /nav\(`\/edit\/\$\{prefixKey\}\?upload=1`\)/);
    assert.doesNotMatch(galleryView, /QuickUploadDrawer/);

    const shareTarget = read('src/pages/ShareTarget/ShareTargetPage.jsx');
    assert.match(
      shareTarget,
      /stripGpsByDefault:\s*Boolean\(cfgData\.stripGpsByDefault\)/,
    );
    assert.match(shareTarget, /stripGps:\s*opts\?\.stripGps/);

    const adminUsers = read('src/pages/Admin/Users.jsx');
    assert.match(adminUsers, /\/api\/admin\/settings/);
    assert.match(adminUsers, /stripGpsByDefault/);
    assert.match(adminUsers, /admin\.gpsDefaultLabel/);

    const appJsx = read('src/App.jsx');
    assert.match(appJsx, /import\('@\/pages\/Map\/MapPage'\)/);
    assert.match(appJsx, /path="\/map"/);

    const headerJsx = read('src/components/Header/Header.jsx');
    assert.match(headerJsx, /const isMap = normalized === '\/map'/);
    assert.match(
      headerJsx,
      /isHidden:\s*isAuth \|\| isShare \|\| isMap \|\| !isKnown/,
    );
    assert.match(headerJsx, /route\.isMap/);

    // Automatic 401 / unauthenticated handlers preserve static public pg-shell-v1
    for (const rel of [
      'src/hooks/useHttpInterceptor.js',
      'src/hooks/useCheckSession.jsx',
      'src/hooks/useCsrfFetch.js',
      'src/utils/csrfToken.js',
      'src/utils/chunkedUpload.js',
      'src/context/UploadContext.jsx',
      'src/pages/ShareTarget/ShareTargetPage.jsx',
      'src/pages/Stats/FamilyStats.jsx',
      'src/pages/Admin/Control.jsx',
    ]) {
      const src = read(rel);
      const calls = src.match(/clearAllOfflineCaches(?:Bounded)?\([^)]*\)/g);
      assert.ok(calls && calls.length > 0, `Expected wipe call in ${rel}`);
      for (const call of calls) {
        assert.match(
          call,
          /preserveShell:\s*true/,
          `${rel} automatic 401 wipe must preserve pg-shell-v1: ${call}`,
        );
      }
    }

    const installBanner = read(
      'src/components/InstallBanner/InstallBanner.jsx',
    );
    assert.match(installBanner, /normalized === '\/map'/);
    assert.match(installBanner, /install\.firefoxAndroidShareNote/);

    const accountMenu = read('src/components/AccountMenu/AccountMenu.jsx');
    assert.match(accountMenu, /handleNavigate\('\/map'\)/);
    assert.match(accountMenu, /shortcuts\.menuLabel/);
    assert.match(accountMenu, /install\.androidShareTitle/);

    const shortcutModal = read(
      'src/components/ShortcutSetupModal/ShortcutSetupModal.jsx',
    );
    assert.match(shortcutModal, /shortcuts\.androidSectionTitle/);
    assert.match(shortcutModal, /shortcuts\.androidChromeNote/);
    assert.match(shortcutModal, /shortcuts\.androidFirefoxNote/);

    const cssFiles = [
      'src/components/InstallBanner/InstallBanner.module.css',
      'src/components/AccountMenu/AccountMenu.module.css',
      'src/components/ShortcutSetupModal/ShortcutSetupModal.module.css',
      'src/components/UploadPanel/UploadPanel.module.css',
      'src/pages/Admin/Users.module.css',
    ];
    for (const rel of cssFiles) {
      const css = read(rel);
      const cssWithoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
      assert.doesNotMatch(
        cssWithoutComments,
        /\d(?:\.\d+)?rem\b/i,
        `${rel} must never use rem units`,
      );
      assert.equal(css.includes('\r'), false, `${rel} must use pure LF`);
    }

    const codeFiles = [
      'public/manifest.webmanifest',
      'vite.config.js',
      'public/sw.js',
      'src/utils/imageFormats.js',
      'src/utils/offlinePreviewCache.js',
      'src/hooks/useHttpInterceptor.js',
      'src/hooks/useCheckSession.jsx',
      'src/hooks/useCsrfFetch.js',
      'src/utils/csrfToken.js',
      'src/pages/Stats/FamilyStats.jsx',
      'src/pages/Admin/Control.jsx',
      'src/components/InstallBanner/InstallBanner.jsx',
      'src/components/AccountMenu/AccountMenu.jsx',
      'src/components/ShortcutSetupModal/ShortcutSetupModal.jsx',
      'src/components/Header/Header.jsx',
      'src/App.jsx',
      'src/pages/Admin/Users.jsx',
      'src/components/UploadPanel/UploadPanel.jsx',
      'src/context/UploadContext.jsx',
      'src/utils/chunkedUpload.js',
      'src/pages/Gallery/GalleryView.jsx',
      'src/pages/Gallery/GalleryEdit.jsx',
      'src/pages/ShareTarget/ShareTargetPage.jsx',
      'src/i18n/ru.js',
      'src/i18n/en.js',
      'test/i18n.test.mjs',
      'test/shareTargetAndGps.test.mjs',
    ];
    for (const rel of codeFiles) {
      const text = read(rel);
      assert.equal(text.includes('\r'), false, `${rel} must use pure LF`);
    }
  });
});
