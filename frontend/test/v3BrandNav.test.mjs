import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ru from '../src/i18n/ru.js';
import en from '../src/i18n/en.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(FRONTEND_DIR, 'public');
const SW_PATH = path.join(PUBLIC_DIR, 'sw.js');

function readFrontend(relPath) {
  return fs.readFileSync(path.join(FRONTEND_DIR, relPath), 'utf8');
}

function parsePngInfo(filePath) {
  const buf = fs.readFileSync(filePath);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(buf.subarray(0, 8).equals(sig), true, `${filePath} invalid PNG`);
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const colorType = buf[25];

  const chunkTypes = [];
  let offset = 8;
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    chunkTypes.push(type);
    offset += 12 + len;
    if (type === 'IEND') break;
  }
  return { width, height, colorType, chunkTypes, bytes: buf.length };
}

function createMockCaches(initial = {}) {
  const stores = new Map();
  for (const [name, entries] of Object.entries(initial)) {
    stores.set(name, new Map(Object.entries(entries)));
  }
  function wrap(map) {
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
        return Array.from(map.keys()).map((u) => new Request(u));
      },
    };
  }
  return {
    _stores: stores,
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      return wrap(stores.get(name));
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
        objectStoreNames: { contains: (n) => stores.has(n) },
        createObjectStore(n) {
          if (!stores.has(n)) stores.set(n, []);
          return {};
        },
        close() {},
        transaction(storeName) {
          const tx = {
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
                  list.push(val);
                },
              };
            },
          };
          queueMicrotask(() => {
            queueMicrotask(() => tx.oncomplete?.());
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

function loadSwSandbox({
  origin = 'https://gallery.example.com',
  cachesImpl = createMockCaches(),
  idbImpl = createMockIndexedDb(),
  fetchImpl,
  clientsById,
} = {}) {
  const listeners = new Map();
  const clientMap = new Map(
    Object.entries(
      clientsById || {
        'win-gallery': {
          id: 'win-gallery',
          url: `${origin}/2026/summer`,
          type: 'window',
        },
        'win-drop': {
          id: 'win-drop',
          url: `${origin}/drop/secret-drop-token`,
          type: 'window',
        },
        'win-drop-root': {
          id: 'win-drop-root',
          url: `${origin}/drop`,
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

  return { dispatchEvent, cachesImpl, idbImpl };
}

describe('BrandLogo component & regenerated curved filmstrip PWA assets', () => {
  it('defines BrandLogo with named & default exports, SVG clipPath, and idle/reeling/loading animations', () => {
    const jsx = readFrontend('src/components/BrandLogo/BrandLogo.jsx');
    const css = readFrontend('src/components/BrandLogo/BrandLogo.module.css');

    assert.match(jsx, /export function BrandLogo\(/);
    assert.match(jsx, /export default BrandLogo;/);
    assert.match(jsx, /useId\(\)/);
    assert.match(jsx, /<clipPath\b/);
    assert.match(jsx, /loading\s*=\s*false/);
    assert.match(jsx, /reeling\s*=\s*false/);
    assert.match(jsx, /size\s*=\s*28/);
    assert.match(jsx, /decorative\s*=\s*true/);
    assert.match(jsx, /label\s*=\s*''/);
    assert.match(jsx, /aria-label=\{accessibleLabel\}/);

    assert.match(
      css,
      /\.idle\s+\.sprockets,\s*\.idle\s+\.crossbars\s*\{\s*animation:\s*none;/,
    );
    assert.match(css, /480ms/);
    assert.match(css, /1\.6s linear infinite/);
    assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  });

  it('regenerates all 4 brand SVGs with curved S-filmstrip Bezier geometry (no legacy Lucide film rect)', () => {
    for (const file of [
      'favicon.dark.svg',
      'favicon.light.svg',
      'icon-192.svg',
      'icon-512.svg',
    ]) {
      const svg = fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8');
      assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
      assert.match(svg, /<clipPath\b/);
      assert.match(svg, /C \d+/);
      assert.doesNotMatch(svg, /lucide-film/);
      assert.equal(svg.includes('\r'), false, `${file} must be pure LF`);
    }
  });

  it('regenerates all 5 PNG brand icons with exact sizes, color types, and ZERO metadata chunks (EXIF/XMP/ICC/C2PA)', () => {
    const specs = [
      { file: 'icon-192.png', width: 192, height: 192, colorType: 6 },
      { file: 'icon-512.png', width: 512, height: 512, colorType: 6 },
      { file: 'icon-maskable-512.png', width: 512, height: 512, colorType: 2 },
      { file: 'apple-touch-icon.png', width: 180, height: 180, colorType: 2 },
      { file: 'badge-72.png', width: 72, height: 72, colorType: 6 },
    ];
    const forbiddenMetaChunks = new Set([
      'eXIf',
      'iTXt',
      'tEXt',
      'zTXt',
      'iCCP',
      'caBX',
      'jumb',
    ]);

    for (const spec of specs) {
      const info = parsePngInfo(path.join(PUBLIC_DIR, spec.file));
      assert.equal(info.width, spec.width, `${spec.file} width`);
      assert.equal(info.height, spec.height, `${spec.file} height`);
      assert.equal(info.colorType, spec.colorType, `${spec.file} colorType`);
      assert.ok(info.bytes > 200, `${spec.file} non-empty`);
      for (const chunk of info.chunkTypes) {
        assert.equal(
          forbiddenMetaChunks.has(chunk),
          false,
          `${spec.file} must not contain metadata chunk ${chunk}`,
        );
      }
    }
  });
});

describe('Bottom dock removal, Header Scroll-to-Top & InstallBanner updates', () => {
  it('removes 3-icon bottom dock from Header and keeps floating Scroll-to-Top (> 320px) for all roles', () => {
    const jsx = readFrontend('src/components/Header/Header.jsx');
    const css = readFrontend('src/components/Header/Header.module.css');

    assert.doesNotMatch(jsx, /viewportGradient/);
    assert.doesNotMatch(jsx, /dockLink/);
    assert.doesNotMatch(jsx, /FolderCog/);
    assert.doesNotMatch(jsx, /ArrowUpToLine/);
    assert.match(jsx, /SCROLL_TOP_THRESHOLD_PX\s*=\s*320/);
    assert.match(
      jsx,
      /normalized === '\/drop' \|\| normalized\.startsWith\('\/drop\/'\)/,
    );
    assert.match(jsx, /nav\.scrollTopAria/);
    assert.match(jsx, /scrollTopFab/);

    assert.doesNotMatch(css, /\.dockLink/);
    assert.doesNotMatch(css, /\.viewportGradient/);
    assert.match(css, /\.scrollTopFab/);
    assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  });

  it('removes wrapAboveDock from InstallBanner and hides banner on /drop/*', () => {
    const jsx = readFrontend('src/components/InstallBanner/InstallBanner.jsx');
    const css = readFrontend(
      'src/components/InstallBanner/InstallBanner.module.css',
    );

    assert.doesNotMatch(jsx, /wrapAboveDock/);
    assert.doesNotMatch(jsx, /hasEditorDock/);
    assert.match(jsx, /normalized === '\/drop'/);
    assert.match(jsx, /normalized\.startsWith\('\/drop\/'\)/);

    assert.doesNotMatch(css, /\.wrapAboveDock/);
    assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  });
});

describe('AccountMenu overhaul, BrandLogo placements & Admin 2-switch GPS + Drop-Links Control', () => {
  it('wires Admin links, contextual album edit, Random memory, On This Day switch, and pop-in animations in AccountMenu', () => {
    const jsx = readFrontend('src/components/AccountMenu/AccountMenu.jsx');
    const css = readFrontend(
      'src/components/AccountMenu/AccountMenu.module.css',
    );

    assert.match(jsx, /useOnThisDayEnabled/);
    assert.match(jsx, /\.\.\/\.\.\/utils\/memoriesPrefs/);
    assert.match(jsx, /RandomMemoryModal/);
    assert.match(jsx, /memories\.randomAction/);
    assert.match(jsx, /memories\.onThisDayToggleLabel/);
    assert.match(jsx, /ALBUM_VIEW_RE/);
    assert.match(jsx, /nav\.editCurrentAlbum/);
    assert.match(jsx, /nav\.adminSectionTitle/);
    assert.match(jsx, /\/admin\/control/);
    assert.match(jsx, /\/admin\/stats/);
    assert.match(jsx, /\/admin\/logs/);

    assert.match(css, /max-height:\s*calc\(100dvh - 84px\)/);
    assert.match(css, /overflow-y:\s*auto/);
    assert.match(css, /overscroll-behavior:\s*contain/);
    assert.match(css, /@keyframes account-dropdown-down/);
    assert.match(css, /@keyframes account-modal-in/);
    assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  });

  it('places BrandLogo across Login, 404, AdminNav, FamilyStats (+ YearReview), MapPage, and App fallbacks', () => {
    const login = readFrontend('src/pages/Login/Login.jsx');
    const notFound = readFrontend('src/pages/404/404.jsx');
    const adminNav = readFrontend('src/pages/Admin/AdminNav.jsx');
    const stats = readFrontend('src/pages/Stats/FamilyStats.jsx');
    const mapPage = readFrontend('src/pages/Map/MapPage.jsx');
    const app = readFrontend('src/App.jsx');

    for (const [name, src] of [
      ['Login.jsx', login],
      ['404.jsx', notFound],
      ['AdminNav.jsx', adminNav],
      ['FamilyStats.jsx', stats],
      ['MapPage.jsx', mapPage],
      ['App.jsx', app],
    ]) {
      assert.match(src, /<BrandLogo\b/, `Expected <BrandLogo> in ${name}`);
    }

    assert.match(adminNav, /to="\/"/);
    assert.match(adminNav, /nav\.homeAria/);
    assert.match(stats, /YearReviewModal/);
    assert.match(stats, /allowYearSwitch/);
    assert.match(stats, /memories\.yearReviewOpenFromStats/);
    assert.match(app, /<BrandLogo size=\{38\} loading decorative \/>/);
    assert.match(app, /aria-label=\{t\('common\.loading'\)\}/);
    assert.match(app, /\{!isPublicAuthOrShare && <OfflineBanner \/>\}/);
  });

  it('upgrades Admin/Users.jsx to 2-switch GPS policy with amber warning on stripGpsDerived=false', () => {
    const users = readFrontend('src/pages/Admin/Users.jsx');
    const usersCss = readFrontend('src/pages/Admin/Users.module.css');

    assert.match(users, /stripGpsOriginals/);
    assert.match(users, /stripGpsDerived/);
    assert.match(users, /admin\.gpsOriginalsLabel/);
    assert.match(users, /admin\.gpsDerivedLabel/);
    assert.match(users, /admin\.gpsDerivedShareWarning/);
    assert.match(users, /admin\.gpsStripYes/);
    assert.match(users, /admin\.gpsStripNo/);
    assert.match(users, /stripGpsDerived === false/);
    assert.match(usersCss, /@media \(prefers-reduced-motion: reduce\)/);
  });

  it('adds activeDrops summary tile, section, and revoke endpoint in Admin/Control.jsx', () => {
    const control = readFrontend('src/pages/Admin/Control.jsx');
    const controlCss = readFrontend('src/pages/Admin/Control.module.css');

    assert.match(control, /activeDrops/);
    assert.match(control, /\/api\/gallery\/drops/);
    assert.match(control, /drop\.controlSummaryDrops/);
    assert.match(control, /drop\.controlSectionTitle/);
    assert.match(control, /drop\.controlEmptyDrops/);
    assert.match(control, /drop\.progressBadge/);
    assert.match(control, /drop\.revokeBtn/);
    assert.match(control, /drop\.revokeConfirm/);
    assert.match(controlCss, /@media \(prefers-reduced-motion: reduce\)/);
  });
});

describe('Public /drop/:token routing, interceptor & Service Worker security', () => {
  it('wires /drop/:token before /:year/:category in App.jsx and exempts /drop/* in useHttpInterceptor.js', () => {
    const app = readFrontend('src/App.jsx');
    const interceptor = readFrontend('src/hooks/useHttpInterceptor.js');

    assert.match(app, /import\('@\/pages\/Drop\/DropUploadPage'\)/);
    assert.match(app, /lowerPath === '\/drop'/);
    assert.match(app, /lowerPath\.startsWith\('\/drop\/'\)/);
    const dropRouteIdx = app.indexOf('path="/drop/:token"');
    const albumRouteIdx = app.indexOf('path="/:year/:category"');
    assert.ok(dropRouteIdx > 0 && albumRouteIdx > dropRouteIdx);

    assert.match(interceptor, /lower === '\/drop'/);
    assert.match(interceptor, /lower\.startsWith\('\/drop\/'\)/);

    // Public /drop/* and /share/* MUST return from handleUnauthorized BEFORE any cache/session wipe
    const handlerStart = interceptor.indexOf(
      'const handleUnauthorized = async',
    );
    const guardIdx = interceptor.indexOf(
      'if (isPublicSharePath(currentPath))',
      handlerStart,
    );
    const wipeSessionIdx = interceptor.indexOf(
      'invalidateSessionCache()',
      handlerStart,
    );
    const wipeCsrfIdx = interceptor.indexOf(
      'invalidateCsrfToken()',
      handlerStart,
    );
    const wipeGalleryIdx = interceptor.indexOf(
      'invalidateAllGalleryCaches()',
      handlerStart,
    );
    const wipeOfflineIdx = interceptor.indexOf(
      'clearAllOfflineCachesBounded(',
      handlerStart,
    );
    assert.ok(handlerStart > 0 && guardIdx > handlerStart);
    assert.ok(
      guardIdx < wipeSessionIdx &&
        guardIdx < wipeCsrfIdx &&
        guardIdx < wipeGalleryIdx &&
        guardIdx < wipeOfflineIdx,
      'isPublicSharePath guard must execute BEFORE all auth/offline cache wipes',
    );
  });

  it('blocks /drop/* clients from /__pg_preview__, skips shell caching on /drop/*, and accepts up to 150 Share Target files in sw.js', async () => {
    const k = 'preview/2026/trip/1.webp';
    const stableUrl = `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(k)}&e=abc`;
    const cachesImpl = createMockCaches({
      'pg-previews-v1': {
        [stableUrl]: new Response('PRIVATE_PREVIEW', {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        }),
      },
    });

    let online = true;
    const sw = loadSwSandbox({
      cachesImpl,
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

    // 1) /drop/* clients MUST receive 403 on /__pg_preview__
    for (const cid of ['win-drop', 'win-drop-root']) {
      const res = await sw.dispatchEvent('fetch', {
        clientId: cid,
        request: new Request(stableUrl),
      });
      assert.equal(res.status, 403, `Expected 403 for ${cid}`);
    }

    // 2) Authenticated gallery client still succeeds
    const okRes = await sw.dispatchEvent('fetch', {
      clientId: 'win-gallery',
      request: new Request(stableUrl),
    });
    assert.equal(okRes.status, 200);

    // 3) Navigating to /drop/:token never writes pg-shell-v2 and returns 503 offline
    await sw.dispatchEvent('fetch', {
      request: {
        url: 'https://gallery.example.com/drop/abc123',
        method: 'GET',
        mode: 'navigate',
      },
    });
    assert.equal(await cachesImpl.has('pg-shell-v2'), false);

    // Seed shell via '/' then verify /drop/:token still returns 503 offline
    await sw.dispatchEvent('fetch', {
      request: {
        url: 'https://gallery.example.com/',
        method: 'GET',
        mode: 'navigate',
      },
    });
    online = false;
    const offlineDrop = await sw.dispatchEvent('fetch', {
      request: {
        url: 'https://gallery.example.com/drop/abc123',
        method: 'GET',
        mode: 'navigate',
      },
    });
    assert.equal(offlineDrop.status, 503);

    // 4) SHARE_TARGET_MAX_FILES = 150: sending 153 files saves 150 and reports dropped=3
    const form = new FormData();
    for (let i = 1; i <= 153; i += 1) {
      form.append(
        'media',
        new File([`x-${i}`], `img-${i}.jpg`, { type: 'image/jpeg' }),
      );
    }
    const shareRes = await sw.dispatchEvent('fetch', {
      request: {
        url: 'https://gallery.example.com/share-target',
        method: 'POST',
        mode: 'navigate',
        headers: new Headers({ 'Sec-Fetch-Site': 'none' }),
        async formData() {
          return form;
        },
      },
    });
    assert.equal(shareRes.status, 303);
    assert.equal(
      shareRes.headers.get('location'),
      'https://gallery.example.com/share-target?received=1&dropped=3',
    );
    assert.equal((sw.idbImpl._stores.get('shared_files') || []).length, 150);
  });
});

describe('Strict CSS px-only, zero backdrop-filter, pure LF & i18n integrity across all owned files', () => {
  const CSS_FILES = [
    'src/components/BrandLogo/BrandLogo.module.css',
    'src/components/Header/Header.module.css',
    'src/components/InstallBanner/InstallBanner.module.css',
    'src/components/AccountMenu/AccountMenu.module.css',
    'src/pages/Login/Login.module.css',
    'src/pages/Admin/AdminNav.module.css',
    'src/pages/Admin/Admin.module.css',
    'src/pages/Admin/Users.module.css',
    'src/pages/Admin/Control.module.css',
    'src/pages/Stats/FamilyStats.module.css',
    'src/pages/Map/MapPage.module.css',
    'src/components/PhotoMap/PhotoMapModal.module.css',
  ];

  const ALL_CODE_FILES = [
    ...CSS_FILES,
    'src/index.css',
    'src/components/BrandLogo/BrandLogo.jsx',
    'src/components/Header/Header.jsx',
    'src/components/InstallBanner/InstallBanner.jsx',
    'src/components/AccountMenu/AccountMenu.jsx',
    'src/pages/Login/Login.jsx',
    'src/pages/404/404.jsx',
    'src/pages/Admin/AdminNav.jsx',
    'src/pages/Admin/Users.jsx',
    'src/pages/Admin/Control.jsx',
    'src/pages/Stats/FamilyStats.jsx',
    'src/pages/Map/MapPage.jsx',
    'src/App.jsx',
    'src/hooks/useHttpInterceptor.js',
    'public/sw.js',
    'src/i18n/ru.js',
    'src/i18n/en.js',
    'test/i18n.test.mjs',
    'test/v3BrandNav.test.mjs',
  ];

  it('uses strictly px units (zero rem) and zero backdrop-filter across all owned CSS modules', () => {
    for (const rel of CSS_FILES) {
      const css = readFrontend(rel);
      const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
      assert.doesNotMatch(
        stripped,
        /\b\d*\.?\d+rem\b/i,
        `Forbidden rem unit in ${rel}`,
      );
      assert.doesNotMatch(
        stripped,
        /backdrop-filter\s*:/i,
        `Forbidden backdrop-filter in ${rel}`,
      );
    }
  });

  it('uses pure LF line endings (zero CR) across all owned files', () => {
    for (const rel of ALL_CODE_FILES) {
      const text = readFrontend(rel);
      assert.equal(text.includes('\r'), false, `Found CR/CRLF in ${rel}`);
    }
  });

  it('references only valid i18n keys present in both ru.js and en.js', () => {
    const jsxFiles = ALL_CODE_FILES.filter((f) => f.endsWith('.jsx'));
    const singleKeyRe =
      /(?:\bt|\btRef\.current)\(\s*'([a-zA-Z0-9_.-]+)'|labelKey:\s*'([a-zA-Z0-9_.-]+)'/g;
    for (const rel of jsxFiles) {
      const src = readFrontend(rel);
      let m;
      while ((m = singleKeyRe.exec(src)) !== null) {
        const key = m[1] || m[2];
        assert.ok(key in ru, `Missing '${key}' in ru.js (from ${rel})`);
        assert.ok(key in en, `Missing '${key}' in en.js (from ${rel})`);
      }
    }
  });
});
