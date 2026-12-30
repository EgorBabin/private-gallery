import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import viteConfigFn from '../vite.config.js';
import {
  ALLOWED_S3_ORIGIN_STORAGE_KEY,
  META_CACHE_NAME,
  PREVIEW_CACHE_NAME,
  clearAllOfflineCaches,
} from '../src/utils/offlinePreviewCache.js';
import {
  DEFAULT_PUSH_PREFERENCES,
  fetchPushConfig,
  getCachedPushState,
  getPushState,
  subscribeToPush,
  unsubscribeFromPush,
  updatePushPreferences,
} from '../src/utils/pushNotifications.js';
import {
  getSeasonalReviewYear,
  isYearReviewSeason,
} from '../src/utils/memoriesPrefs.js';
import { sanitizeDisplayText } from '../src/utils/imageFormats.js';
import { formatNumber, setLanguageLocal } from '../src/i18n/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_DIR = path.resolve(__dirname, '..');
const SW_PATH = path.join(FRONTEND_DIR, 'public/sw.js');

function readFrontend(relPath) {
  return fs.readFileSync(path.join(FRONTEND_DIR, relPath), 'utf8');
}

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

function loadSwSandbox({
  origin = 'https://gallery.example.com',
  cachesImpl = createMockCaches(),
  fetchImpl,
  clientsById = {},
} = {}) {
  const listeners = new Map();
  const clientMap = new Map(Object.entries(clientsById));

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
      return new Response('ok', {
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

  return { dispatchEvent, cachesImpl };
}

function makeValidVapidKeyBase64Url() {
  const raw = new Uint8Array(65);
  raw[0] = 0x04;
  for (let i = 1; i < 65; i += 1) {
    raw[i] = (i * 31 + 13) & 0xff;
  }
  return Buffer.from(raw).toString('base64url');
}

function installMockPushBrowser({
  permission = 'granted',
  subscription = null,
} = {}) {
  const saved = {
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    Notification: Object.getOwnPropertyDescriptor(globalThis, 'Notification'),
  };

  const mockPushManager = {
    async getSubscription() {
      return subscription;
    },
    async subscribe() {
      return {
        endpoint: 'https://fcm.googleapis.com/fcm/send/sub-new',
        toJSON() {
          return {
            endpoint: 'https://fcm.googleapis.com/fcm/send/sub-new',
            keys: { p256dh: 'BTestP256dh', auth: 'TestAuth' },
          };
        },
        async unsubscribe() {
          return true;
        },
      };
    },
  };

  const mockNotification = {
    permission,
    requestPermission: async () => permission,
  };

  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      PushManager: function MockPushManager() {},
      Notification: mockNotification,
      matchMedia: () => ({ matches: false }),
    },
  });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      userAgent: 'Mozilla/5.0 (Linux; Android 14)',
      platform: 'Linux armv8l',
      maxTouchPoints: 5,
      standalone: false,
      serviceWorker: {
        async getRegistration() {
          return { pushManager: mockPushManager };
        },
        ready: Promise.resolve({ pushManager: mockPushManager }),
      },
    },
  });
  Object.defineProperty(globalThis, 'Notification', {
    configurable: true,
    value: mockNotification,
  });

  return () => {
    for (const [key, desc] of Object.entries(saved)) {
      if (desc) {
        Object.defineProperty(globalThis, key, desc);
      } else {
        delete globalThis[key];
      }
    }
  };
}

function loadPureHelpersFromMarkers(
  relPath,
  startMarker,
  endMarker,
  exports,
  injected = {},
) {
  const src = readFrontend(relPath);
  const startIdx = src.indexOf(startMarker);
  const endIdx = src.indexOf(endMarker);
  assert.ok(
    startIdx >= 0 && endIdx > startIdx,
    `Markers missing in ${relPath}`,
  );
  const code = src.slice(startIdx + startMarker.length, endIdx);
  const factory = new Function(
    ...Object.keys(injected),
    `
    ${code}
    return { ${exports.join(', ')} };
  `,
  );
  return factory(...Object.values(injected));
}

afterEach(async () => {
  setLanguageLocal('ru');
  await unsubscribeFromPush(async () => ({ ok: true, status: 200 }), {
    silent: true,
  });
});

describe('[HIGH #517 #1] SW AUTHORIZED_GALLERY_CLIENT_RE authorizes /map/place', () => {
  it('allows /__pg_preview__ and privileged SW messages from /map/place and /map/place/ with queries while rejecting unknown/public paths', async () => {
    const origin = 'https://gallery.example.com';
    const k = 'preview/2026/trip/place-shot.webp';
    const stableUrl = `${origin}/__pg_preview__?k=${encodeURIComponent(k)}&e=etag42`;
    const cachesImpl = createMockCaches({
      [PREVIEW_CACHE_NAME]: {
        [stableUrl]: new Response('OFFLINE_PLACE_THUMB', { status: 200 }),
      },
    });

    const sw = loadSwSandbox({
      origin,
      cachesImpl,
      clientsById: {
        'win-place': {
          id: 'win-place',
          url: `${origin}/map/place?placeId=17&type=photo`,
          type: 'window',
        },
        'win-place-slash': {
          id: 'win-place-slash',
          url: `${origin}/map/place/?placeId=17`,
          type: 'window',
        },
        'win-place-mixed': {
          id: 'win-place-mixed',
          url: `${origin}/Map/Place?placeId=99`,
          type: 'window',
        },
        'win-place-extra': {
          id: 'win-place-extra',
          url: `${origin}/map/place/extra`,
          type: 'window',
        },
        'win-map-unknown': {
          id: 'win-map-unknown',
          url: `${origin}/map/other`,
          type: 'window',
        },
        'win-login': {
          id: 'win-login',
          url: `${origin}/login`,
          type: 'window',
        },
      },
    });

    for (const cid of ['win-place', 'win-place-slash', 'win-place-mixed']) {
      const res = await sw.dispatchEvent('fetch', {
        clientId: cid,
        request: new Request(stableUrl, { method: 'GET' }),
      });
      assert.equal(res.status, 200, `Expected 200 for ${cid}`);
      assert.equal(await res.text(), 'OFFLINE_PLACE_THUMB');
    }

    for (const cid of ['win-place-extra', 'win-map-unknown', 'win-login']) {
      const res = await sw.dispatchEvent('fetch', {
        clientId: cid,
        request: new Request(stableUrl, { method: 'GET' }),
      });
      assert.equal(res.status, 403, `Expected 403 for ${cid}`);
    }

    const placeSource = {
      id: 'win-place',
      url: `${origin}/map/place?placeId=17`,
    };
    const sendMsg = async (source, data) => {
      let reply = null;
      await sw.dispatchEvent('message', {
        source,
        data,
        ports: [{ postMessage: (msg) => (reply = msg) }],
      });
      return reply;
    };

    const pinReply = await sendMsg(placeSource, {
      type: 'SET_ALLOWED_S3_ORIGIN',
      origin: 'https://storage.yandexcloud.net',
    });
    assert.equal(pinReply?.ok, true);
    assert.equal(pinReply?.origin, 'https://storage.yandexcloud.net');

    const statsReply = await sendMsg(placeSource, {
      type: 'GET_PREVIEW_STATS',
    });
    assert.equal(statsReply?.count, 1);

    const toggleReply = await sendMsg(placeSource, {
      type: 'SET_OFFLINE_ENABLED',
      enabled: true,
    });
    assert.equal(toggleReply?.ok, true);
    assert.equal(toggleReply?.enabled, true);

    const evictReply = await sendMsg(placeSource, {
      type: 'EVICT_PREVIEW_KEY',
      key: k,
      etag: 'etag42',
    });
    assert.equal(evictReply?.ok, true);
    assert.equal(evictReply?.evicted, 1);

    const deniedReply = await sendMsg(
      { id: 'win-place-extra', url: `${origin}/map/place/extra` },
      { type: 'GET_PREVIEW_STATS' },
    );
    assert.equal(deniedReply?.ok, false);
    assert.equal(deniedReply?.error, 'Forbidden');
  });
});

describe('[MEDIUM #517 #9] swPrecachePlugin stamps deterministic SHA-256 build revision into dist/sw.js', () => {
  it('keeps public/sw.js clean and stamps a deterministic hash into dist/sw.js that changes whenever chunks change', () => {
    const publicSw = readFrontend('public/sw.js');
    assert.ok(publicSw.includes('/* __PG_SW_BUILD_REV__ */'));
    assert.doesNotMatch(publicSw, /\/\* pg-sw-rev:[0-9a-f]+ \*\//);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-sw-rev-'));
    try {
      const distDir = path.join(tmpDir, 'dist');
      const assetsDir = path.join(distDir, 'assets');
      fs.mkdirSync(assetsDir, { recursive: true });
      fs.writeFileSync(path.join(distDir, 'index.html'), '<html></html>');
      fs.writeFileSync(path.join(assetsDir, 'app-aaaa1111.js'), 'export {};');
      fs.writeFileSync(path.join(distDir, 'sw.js'), publicSw, 'utf8');

      const cfg = viteConfigFn({ mode: 'production', command: 'build' });
      const plugin = cfg.plugins.find(
        (p) => p && p.name === 'sw-precache-manifest',
      );
      assert.ok(plugin);

      // Dry-run (write: false) must leave dist/sw.js untouched
      plugin.configResolved({
        root: tmpDir,
        build: { outDir: 'dist', write: false },
      });
      plugin.closeBundle();
      assert.equal(
        fs.readFileSync(path.join(distDir, 'sw.js'), 'utf8'),
        publicSw,
      );

      // Build 1 stamps deterministic rev
      plugin.configResolved({
        root: tmpDir,
        build: { outDir: 'dist', write: true },
      });
      plugin.closeBundle();
      const swBuild1 = fs.readFileSync(path.join(distDir, 'sw.js'), 'utf8');
      const rev1 = swBuild1.match(/\/\* pg-sw-rev:([0-9a-f]{16}) \*\//)?.[1];
      assert.ok(rev1, 'Expected 16-char hex revision stamp in dist/sw.js');
      assert.equal(swBuild1.includes('/* __PG_SW_BUILD_REV__ */'), false);

      // Running closeBundle again with identical assets produces byte-identical dist/sw.js
      plugin.closeBundle();
      const swBuild1Repeat = fs.readFileSync(
        path.join(distDir, 'sw.js'),
        'utf8',
      );
      assert.equal(swBuild1Repeat, swBuild1);

      // Deploy 2 with a new chunk hash produces a different rev stamp -> triggers SW update
      fs.unlinkSync(path.join(assetsDir, 'app-aaaa1111.js'));
      fs.writeFileSync(path.join(assetsDir, 'app-bbbb2222.js'), 'export {};');
      fs.writeFileSync(path.join(distDir, 'sw.js'), publicSw, 'utf8');
      plugin.closeBundle();
      const swBuild2 = fs.readFileSync(path.join(distDir, 'sw.js'), 'utf8');
      const rev2 = swBuild2.match(/\/\* pg-sw-rev:([0-9a-f]{16}) \*\//)?.[1];
      assert.ok(rev2);
      assert.notEqual(rev2, rev1);

      // Source public/sw.js remains completely untouched
      assert.equal(readFrontend('public/sw.js'), publicSw);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('[HIGH #517 #2] useOnlineStatus defers pg:network-restored & FamilyStats uses forceOnline', () => {
  it('notifies store subscribers BEFORE firing pg:network-restored asynchronously', async () => {
    const src = readFrontend('src/hooks/useOnlineStatus.js')
      .replace(/^import[\s\S]*?;\n/gm, '')
      .replace(/\bexport const\b/g, 'const')
      .replace(/\bexport function\b/g, 'function');

    const winListeners = new Map();
    const timeline = [];
    const mockNavigator = { onLine: false };
    const mockWindow = {
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, []);
        winListeners.get(type).push(fn);
      },
      dispatchEvent(evt) {
        timeline.push(`event:${evt.type}`);
        for (const fn of winListeners.get(evt.type) || []) {
          fn(evt);
        }
        return true;
      },
    };

    let subscribedFn = null;
    const mod = new Function(
      'window',
      'navigator',
      'CustomEvent',
      'Event',
      'setTimeout',
      'clearTimeout',
      'useSyncExternalStore',
      `
      ${src}
      return {
        NETWORK_RESTORED_EVENT,
        getOnlineStatus,
        markNetworkRestored,
        useOnlineStatus,
      };
    `,
    )(
      mockWindow,
      mockNavigator,
      class CustomEvent {
        constructor(type) {
          this.type = type;
        }
      },
      class Event {
        constructor(type) {
          this.type = type;
        }
      },
      setTimeout,
      clearTimeout,
      (subscribe, getSnapshot) => {
        subscribedFn = subscribe;
        return getSnapshot();
      },
    );

    assert.equal(mod.useOnlineStatus().isOnline, false);
    let simulatedReactIsOnlineRef = false;
    subscribedFn(() => {
      timeline.push('store:notify');
      // Simulate React async commit flushing on microtask before macrotask
      queueMicrotask(() => {
        simulatedReactIsOnlineRef = mod.getOnlineStatus();
        timeline.push(`react:commit:${simulatedReactIsOnlineRef}`);
      });
    });

    let refSeenByRestoredHandler = null;
    mockWindow.addEventListener(mod.NETWORK_RESTORED_EVENT, () => {
      refSeenByRestoredHandler = simulatedReactIsOnlineRef;
    });

    // Fire browser 'online' event
    mockNavigator.onLine = true;
    for (const fn of winListeners.get('online') || []) {
      fn();
    }
    // Must NOT have fired synchronously during the 'online' tick
    assert.equal(refSeenByRestoredHandler, null);
    assert.deepEqual(timeline, ['store:notify']);

    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(refSeenByRestoredHandler, true);
    assert.deepEqual(timeline, [
      'store:notify',
      'react:commit:true',
      'event:pg:network-restored',
    ]);
  });

  it('wires forceOnline: true in FamilyStats onNetworkRestored recovery handler', () => {
    const jsx = readFrontend('src/pages/Stats/FamilyStats.jsx');
    assert.match(
      jsx,
      /async\s*\(\{\s*silent\s*=\s*false,\s*forceOnline\s*=\s*false\s*\}\s*=\s*\{\}\)/,
    );
    assert.match(jsx, /!forceOnline\s*&&/);
    assert.match(
      jsx,
      /onNetworkRestored\s*=\s*\(\)\s*=>\s*\{[\s\S]*?loadStats\(\{[\s\S]*?forceOnline:\s*true/,
    );
  });
});

describe('[MEDIUM #517 #10 + LOW #517 #26] Push preferences race guards & offline state fidelity', () => {
  it('preserves serverEnabled & subscribed while reporting networkError: true on offline/5xx in getPushState & subscribeToPush', async () => {
    const vapidKey = makeValidVapidKeyBase64Url();
    const endpoint = 'https://fcm.googleapis.com/fcm/send/offline-ep';
    const restore = installMockPushBrowser({
      permission: 'granted',
      subscription: { endpoint },
    });

    try {
      // Cold-start offline: must NOT falsely claim serverEnabled: false or flip subscribed to false
      const coldOffline = await getPushState({
        fetchImpl: async () => {
          throw new TypeError('Failed to fetch');
        },
      });
      assert.equal(coldOffline.networkError, true);
      assert.equal(coldOffline.serverEnabled, true);
      assert.equal(coldOffline.subscribed, true);

      // Warm cache online first, then 503 outage preserves cached enabled & preferences
      const online = await getPushState({
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            enabled: true,
            publicKey: vapidKey,
            subscribedEndpoints: [endpoint],
            preferences: {
              newMedia: true,
              guestDrops: false,
              ownUploadsDone: true,
              captions: true,
            },
          }),
        }),
      });
      assert.equal(online.networkError, false);
      assert.equal(online.serverEnabled, true);
      assert.equal(online.subscribed, true);

      const outage503 = await getPushState({
        fetchImpl: async () => ({ ok: false, status: 503 }),
      });
      assert.equal(outage503.networkError, true);
      assert.equal(outage503.serverEnabled, true);
      assert.equal(outage503.subscribed, true);
      assert.deepEqual(outage503.preferences, online.preferences);

      // subscribeToPush reports network_error (NOT server_disabled) on offline fetch failure
      setLanguageLocal('en');
      const subRes = await subscribeToPush(
        async () => ({ ok: true, status: 200 }),
        {
          fetchImpl: async () => {
            throw new TypeError('Failed to fetch');
          },
        },
      );
      assert.equal(subRes.ok, false);
      assert.equal(subRes.reason, 'network_error');

      // Genuine 200 { enabled: false } still reports serverEnabled: false, networkError: false
      const disabledState = await getPushState({
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            enabled: false,
            publicKey: null,
            subscribedEndpoints: [],
            preferences: DEFAULT_PUSH_PREFERENCES,
          }),
        }),
      });
      assert.equal(disabledState.networkError, false);
      assert.equal(disabledState.serverEnabled, false);
      assert.equal(disabledState.subscribed, false);
    } finally {
      restore();
    }
  });

  it('prevents stale GET /api/push/config from clobbering newer PUT /api/push/preferences in cachedPushState', async () => {
    const vapidKey = makeValidVapidKeyBase64Url();
    let resolveStaleGet;
    const staleGetPromise = fetchPushConfig(
      () =>
        new Promise((resolve) => {
          resolveStaleGet = resolve;
        }),
    );

    // PUT /api/push/preferences runs & commits while GET is in flight
    const putRes = await updatePushPreferences(
      async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          preferences: {
            newMedia: false,
            guestDrops: true,
            ownUploadsDone: true,
            captions: true,
          },
        }),
      }),
      { newMedia: false, captions: true },
    );
    assert.equal(putRes.ok, true);

    // Stale GET resolves later with old preferences
    resolveStaleGet({
      ok: true,
      status: 200,
      json: async () => ({
        enabled: true,
        publicKey: vapidKey,
        subscribedEndpoints: [],
        preferences: {
          newMedia: true,
          guestDrops: true,
          ownUploadsDone: true,
          captions: false,
        },
      }),
    });
    const cfg = await staleGetPromise;
    assert.equal(cfg.ok, true);
    // Must keep the newer PUT preferences, NOT revert to stale GET
    assert.deepEqual(cfg.preferences, {
      newMedia: false,
      guestDrops: true,
      ownUploadsDone: true,
      captions: true,
    });
    assert.deepEqual(getCachedPushState().preferences, cfg.preferences);
  });

  it('hardens AccountMenu with ref mutex, monotonic seqs, offline subtext & PushConsentModal with canClose + draftDirtyRef', () => {
    const accountJsx = readFrontend(
      'src/components/AccountMenu/AccountMenu.jsx',
    );
    assert.match(accountJsx, /savingPushPrefRef\s*=\s*useRef\(false\)/);
    assert.match(accountJsx, /pushPrefSeqRef\s*=\s*useRef\(0\)/);
    assert.match(accountJsx, /pushConfigSeqRef\s*=\s*useRef\(0\)/);
    assert.match(accountJsx, /pushPrefVersionRef\s*=\s*useRef\(0\)/);
    assert.match(accountJsx, /if\s*\([\s\S]*?savingPushPrefRef\.current/);
    assert.match(accountJsx, /pushState\.networkError/);
    assert.match(
      accountJsx,
      /else if \(pushState\.networkError\)\s*\{\s*pushSubtext = t\('errors\.noServerConnection'\)/,
    );
    assert.match(
      accountJsx,
      /onClose=\{\(\) => \{\s*if \(pushBusy \|\| savingPushPrefRef\.current \|\| savingPushPrefKey\)/,
    );

    const modalJsx = readFrontend(
      'src/components/PushConsentModal/PushConsentModal.jsx',
    );
    assert.match(modalJsx, /draftDirtyRef\s*=\s*useRef\(false\)/);
    assert.match(modalJsx, /const canClose = !busy && !savingKey;/);
    assert.match(
      modalJsx,
      /if \(isSettings \|\| draftDirtyRef\.current\) return;/,
    );
    assert.match(modalJsx, /draftDirtyRef\.current = true;/);
    assert.match(modalJsx, /disabled=\{!canClose\}/);
    // Keep handleConfirm strictly synchronous (no async)
    assert.match(modalJsx, /const handleConfirm = \(\) => \{/);
    assert.match(modalJsx, /onConfirm\?\.\(\{\s*\.\.\.draft\s*\}\)/);
  });
});

describe('[MEDIUM #517 #11] Admin Users.jsx blocks GPS policy downgrade when settings failed to load', () => {
  it('initializes both GPS states to null, disables all segmented buttons, and early-returns in handleGpsPolicyChange', () => {
    const jsx = readFrontend('src/pages/Admin/Users.jsx');
    assert.match(
      jsx,
      /const \[stripGpsOriginals, setStripGpsOriginals\] = useState\(null\);/,
    );
    assert.match(
      jsx,
      /const \[stripGpsDerived, setStripGpsDerived\] = useState\(null\);/,
    );
    assert.match(
      jsx,
      /const gpsPolicyDisabled =\s*stripGpsOriginals === null \|\|\s*stripGpsDerived === null \|\|\s*loadingSettings \|\|\s*savingGpsPolicy;/,
    );
    assert.match(
      jsx,
      /handleGpsPolicyChange[\s\S]*?if\s*\(\s*stripGpsOriginals === null \|\|\s*stripGpsDerived === null \|\|\s*savingGpsPolicy \|\|\s*loadingSettings\s*\)\s*\{\s*return;\s*\}/,
    );
    const disabledButtons = jsx.match(/disabled=\{gpsPolicyDisabled\}/g) || [];
    assert.equal(
      disabledButtons.length,
      4,
      'All 4 GPS segmented policy buttons must use gpsPolicyDisabled',
    );
  });
});

describe('[MEDIUM #517 #19 + LOW #517 #34] Memories edge cases', () => {
  it('YearReviewModal rejects null, empty string, non-numeric, and (0,0) Null Island coordinates while keeping valid equator/prime-meridian points', () => {
    const helpers = loadPureHelpersFromMarkers(
      'src/components/Memories/YearReviewModal.jsx',
      '// === PURE HELPERS START ===',
      '// === PURE HELPERS END ===',
      ['parseStrictCoord', 'normalizeYearReviewData'],
      { sanitizeDisplayText, getSeasonalReviewYear },
    );

    assert.equal(helpers.parseStrictCoord(null), null);
    assert.equal(helpers.parseStrictCoord(undefined), null);
    assert.equal(helpers.parseStrictCoord(''), null);
    assert.equal(helpers.parseStrictCoord('   '), null);
    assert.equal(helpers.parseStrictCoord(false), null);
    assert.equal(helpers.parseStrictCoord([]), null);
    assert.equal(helpers.parseStrictCoord(42.5), 42.5);
    assert.equal(helpers.parseStrictCoord(' 42.5 '), 42.5);

    const normalized = helpers.normalizeYearReviewData({
      year: 2026,
      totals: { photos: 5, videos: 0, albums: 1 },
      mapPoints: [
        { key: 'null-lat', latitude: null, longitude: null },
        { key: 'empty-str', latitude: '', longitude: '' },
        { key: 'spaces', latitude: ' ', longitude: ' ' },
        { key: 'null-island-num', latitude: 0, longitude: 0 },
        { key: 'null-island-str', latitude: '0', longitude: '0' },
        { key: 'bool-array', latitude: false, longitude: [] },
        { key: 'equator-valid', latitude: 0, longitude: 18.77, label: 'Congo' },
        {
          key: 'london-valid',
          latitude: 51.5074,
          longitude: 0,
          label: 'London',
        },
        {
          key: 'str-valid',
          latitude: '42.42',
          longitude: '18.77',
          label: 'Kotor',
        },
      ],
    });

    assert.deepEqual(
      normalized.mapPoints.map((p) => p.key),
      ['equator-valid', 'london-valid', 'str-valid'],
    );
  });

  it('YearReviewModal separates yearsRetryTick from reviewRetryTick and protects activeYear & ready state', () => {
    const jsx = readFrontend('src/components/Memories/YearReviewModal.jsx');
    assert.match(jsx, /\[yearsRetryTick, setYearsRetryTick\]/);
    assert.match(jsx, /\[reviewRetryTick, setReviewRetryTick\]/);
    assert.match(jsx, /setActiveYear\(\(prev\) => prev \?\? resolved\)/);
    assert.match(jsx, /prev === 'ready' \? prev : 'error'/);
    assert.match(jsx, /const handleRetry = useCallback/);
    assert.match(jsx, /onClick=\{handleRetry\}/);
  });

  it('RandomMemoryModal transitions to status="loading" when retrying from error even with existing item key', () => {
    const jsx = readFrontend('src/components/Memories/RandomMemoryModal.jsx');
    assert.match(jsx, /statusRef\s*=\s*useRef\(status\)/);
    assert.match(
      jsx,
      /if \(excludeKey && !showLoading && statusRef\.current === 'ready'\)/,
    );
    assert.match(
      jsx,
      /fetchRandom\(\{\s*excludeKey:\s*item\?\.key \|\| '',\s*showLoading:\s*true,\s*\}\)/,
    );
  });

  it('memoriesPrefs parses YYYY-MM-DD date-only strings as local calendar dates without UTC shift', () => {
    assert.equal(isYearReviewSeason('2026-12-14'), false);
    assert.equal(isYearReviewSeason('2026-12-15'), true);
    assert.equal(isYearReviewSeason('2026-12-31'), true);
    assert.equal(isYearReviewSeason('2027-01-01'), true);
    assert.equal(isYearReviewSeason('2027-01-15'), true);
    assert.equal(isYearReviewSeason('2027-01-16'), false);
    assert.equal(isYearReviewSeason('2026-02-30'), false);

    assert.equal(getSeasonalReviewYear('2026-12-15'), 2026);
    assert.equal(getSeasonalReviewYear('2027-01-01'), 2026);
    assert.equal(getSeasonalReviewYear('2027-01-15'), 2026);
    assert.equal(getSeasonalReviewYear('2026-06-15'), 2025);
  });
});

describe('[LOW #517 #25 & #30] Offline meta origin fallback wipe & Admin Control partial bulk purge', () => {
  it('clearAllOfflineCaches window fallback deletes /__pg_meta__/allowed-s3-origin from pg-meta-v1 while keeping offline-enabled', async () => {
    const origin = 'https://gallery.example.com';
    const allowedOriginKey = `${origin}/__pg_meta__/allowed-s3-origin`;
    const offlineEnabledKey = `${origin}/__pg_meta__/offline-enabled`;
    const cachesImpl = createMockCaches({
      [PREVIEW_CACHE_NAME]: {
        [`${origin}/__pg_preview__?k=preview%2F2026%2Fa%2F1.webp&e=1`]:
          new Response('img'),
      },
      [META_CACHE_NAME]: {
        [allowedOriginKey]: new Response('https://storage.yandexcloud.net'),
        [offlineEnabledKey]: new Response('1'),
      },
    });
    const storage = createMockStorage({
      [ALLOWED_S3_ORIGIN_STORAGE_KEY]: 'https://storage.yandexcloud.net',
    });

    // No SW controller active -> window fallback must still wipe allowed-s3-origin!
    const res = await clearAllOfflineCaches({
      cachesImpl,
      storage,
      broadcast: false,
      currentOrigin: origin,
    });
    assert.equal(res.ok, true);
    assert.equal(await cachesImpl.has(PREVIEW_CACHE_NAME), false);
    assert.equal(await cachesImpl.has(META_CACHE_NAME), true);
    const metaStore = cachesImpl._stores.get(META_CACHE_NAME);
    assert.equal(metaStore.has(allowedOriginKey), false);
    assert.equal(metaStore.has(offlineEnabledKey), true);

    // Also works without currentOrigin (fallback scanning metaCache.keys())
    metaStore.set(
      allowedOriginKey,
      new Response('https://storage.yandexcloud.net'),
    );
    const resScan = await clearAllOfflineCaches({
      cachesImpl,
      storage,
      broadcast: false,
    });
    assert.equal(resScan.ok, true);
    assert.equal(metaStore.has(allowedOriginKey), false);
    assert.equal(metaStore.has(offlineEnabledKey), true);
  });

  it('Admin/Control.jsx executePurgeChunks preserves partial success across multi-chunk errors and stops on 401/403', async () => {
    const helpers = loadPureHelpersFromMarkers(
      'src/pages/Admin/Control.jsx',
      '/* testable-helpers:start */',
      '/* testable-helpers:end */',
      ['chunkKeys', 'executePurgeChunks'],
      { formatNumber, MAX_PURGE_BATCH: 50 },
    );

    const keys = Array.from({ length: 120 }, (_, i) => `k-${i + 1}`);
    let callIdx = 0;
    const partialRes = await helpers.executePurgeChunks(
      keys,
      async (chunk) => {
        callIdx += 1;
        if (callIdx === 2) {
          const err = new Error('HTTP 500');
          err.httpStatus = 500;
          throw err;
        }
        return { purged: chunk, failed: [] };
      },
      50,
    );

    assert.equal(callIdx, 3);
    assert.equal(partialRes.purged.length, 70);
    assert.equal(partialRes.failed.length, 50);
    assert.equal(partialRes.lastError?.httpStatus, 500);

    // 401 stops immediately without firing chunk 3
    let authCalls = 0;
    const authRes = await helpers.executePurgeChunks(
      keys,
      async (chunk) => {
        authCalls += 1;
        if (authCalls === 2) {
          const err = new Error('Unauthorized');
          err.httpStatus = 401;
          throw err;
        }
        return { purged: chunk, failed: [] };
      },
      50,
    );
    assert.equal(authCalls, 2);
    assert.equal(authRes.purged.length, 50);
    assert.equal(authRes.lastError?.httpStatus, 401);
  });
});

describe('Pure LF hygiene across all owned red-team PWA/Push/Admin/Memories files', () => {
  const OWNED_FILES = [
    'public/sw.js',
    'vite.config.js',
    'src/utils/offlinePreviewCache.js',
    'src/hooks/useOnlineStatus.js',
    'src/utils/pushNotifications.js',
    'src/components/AccountMenu/AccountMenu.jsx',
    'src/components/PushConsentModal/PushConsentModal.jsx',
    'src/pages/Admin/Users.jsx',
    'src/pages/Admin/Control.jsx',
    'src/pages/Stats/FamilyStats.jsx',
    'src/components/Memories/YearReviewModal.jsx',
    'src/components/Memories/RandomMemoryModal.jsx',
    'src/utils/memoriesPrefs.js',
    'test/redteamPwaPushFixes.test.mjs',
  ];

  it('contains zero CR characters in every owned file', () => {
    for (const rel of OWNED_FILES) {
      const text = readFrontend(rel);
      assert.equal(text.includes('\r'), false, `Found CR in ${rel}`);
    }
  });
});
