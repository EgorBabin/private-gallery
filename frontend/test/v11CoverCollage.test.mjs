import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

import en from '../src/i18n/en.js';
import { translate } from '../src/i18n/index.js';
import ru from '../src/i18n/ru.js';
import {
  COLLAGE_BG_HEX,
  COLLAGE_GAP_PX,
  COLLAGE_HEIGHT,
  COLLAGE_LAYOUTS,
  COLLAGE_MAX_ITEMS,
  COLLAGE_MIN_ITEMS,
  COLLAGE_RADIUS_PX,
  COLLAGE_WIDTH,
  computeCollageCells,
} from '../src/utils/collageLayout.js';
import {
  evictOfflinePreviewKey,
  isSafePreviewSignedUrl,
  isValidPreviewKey,
  resolvePreviewSrc,
} from '../src/utils/offlinePreviewCache.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(FRONTEND_ROOT, '..');
const SW_PATH = path.join(FRONTEND_ROOT, 'public/sw.js');

function readFrontend(relPath) {
  return fs.readFileSync(path.join(FRONTEND_ROOT, relPath), 'utf8');
}

function readFrontendBuffer(relPath) {
  return fs.readFileSync(path.join(FRONTEND_ROOT, relPath));
}

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function extractBalancedBlock(source, anchor, openChar = '{', closeChar = '}') {
  const start = source.indexOf(anchor);
  assert.ok(start >= 0, `Could not find ${anchor}`);
  const openIdx = source.indexOf(openChar, start);
  assert.ok(openIdx >= 0, `Could not find ${openChar} after ${anchor}`);
  let depth = 0;
  for (let i = openIdx; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start, i + 1);
      }
    }
  }
  throw new Error(`Unbalanced ${openChar}${closeChar} for ${anchor}`);
}

function extractPlaceholders(str) {
  const found = new Set();
  const re = /\{([a-zA-Z0-9_]+)\}/g;
  let match;
  while ((match = re.exec(str)) !== null) {
    found.add(match[1]);
  }
  return Array.from(found).sort();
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
} = {}) {
  const listeners = new Map();
  const clientMap = new Map([
    ['win-root', { id: 'win-root', url: `${origin}/`, type: 'window' }],
    [
      'win-edit',
      { id: 'win-edit', url: `${origin}/edit/2026/adriatic`, type: 'window' },
    ],
  ]);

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

  return { swSelf, cachesImpl, dispatchEvent };
}

// =========================================================================
// 1. Runtime geometry tests: 2..10 × 4 layouts × 3 gaps (108 cases) + BE parity
// =========================================================================

describe('V11 collageLayout — 108 geometry cases & backend pixel-for-pixel parity', () => {
  it('exports frozen geometry constants and handles out-of-range inputs safely', () => {
    assert.equal(COLLAGE_WIDTH, 800);
    assert.equal(COLLAGE_HEIGHT, 600);
    assert.equal(COLLAGE_MIN_ITEMS, 2);
    assert.equal(COLLAGE_MAX_ITEMS, 10);
    assert.deepEqual(COLLAGE_LAYOUTS, ['auto', 'hero', 'mosaic', 'strips']);
    assert.deepEqual(COLLAGE_GAP_PX, { none: 0, thin: 6, wide: 12 });
    assert.deepEqual(COLLAGE_RADIUS_PX, { none: 0, soft: 10 });
    assert.deepEqual(COLLAGE_BG_HEX, {
      dark: '#0d131c',
      slate: '#1e2b3f',
      light: '#f1f5f9',
    });

    assert.equal(Object.isFrozen(COLLAGE_LAYOUTS), true);
    assert.equal(Object.isFrozen(COLLAGE_GAP_PX), true);
    assert.equal(Object.isFrozen(COLLAGE_RADIUS_PX), true);
    assert.equal(Object.isFrozen(COLLAGE_BG_HEX), true);

    for (const badCount of [0, 1, -2, 11, 2.5, NaN, null, undefined]) {
      assert.deepEqual(computeCollageCells({ count: badCount }), []);
    }
    assert.deepEqual(computeCollageCells({ count: 4, width: 0 }), []);
    assert.deepEqual(computeCollageCells({ count: 4, height: -10 }), []);
    assert.deepEqual(computeCollageCells({ count: 4, width: NaN }), []);
    // With pad = 0 (flush outer edges), small 20x20 canvas with wide 12px inner gap yields 4 flush 4x4 cells
    assert.deepEqual(
      computeCollageCells({ count: 4, width: 20, height: 20, gap: 'wide' }),
      [
        { x: 0, y: 0, width: 4, height: 4 },
        { x: 16, y: 0, width: 4, height: 4 },
        { x: 0, y: 16, width: 4, height: 4 },
        { x: 16, y: 16, width: 4, height: 4 },
      ],
    );

    // Unknown layout/gap fall back cleanly to auto/thin
    assert.deepEqual(
      computeCollageCells({ count: 5, layout: 'unknown', gap: 'bogus' }),
      computeCollageCells({ count: 5, layout: 'auto', gap: 'thin' }),
    );
  });

  it('satisfies exact cell count, integer bounds within 800x600, >=16px dimensions, zero overlap, and exact BE equality across all 108 cases', async () => {
    const backendLayout = await import(
      pathToFileURL(path.join(REPO_ROOT, 'backend/utils/collageLayout.js')).href
    );

    assert.equal(backendLayout.COLLAGE_WIDTH, COLLAGE_WIDTH);
    assert.equal(backendLayout.COLLAGE_HEIGHT, COLLAGE_HEIGHT);
    assert.equal(backendLayout.COLLAGE_MIN_ITEMS, COLLAGE_MIN_ITEMS);
    assert.equal(backendLayout.COLLAGE_MAX_ITEMS, COLLAGE_MAX_ITEMS);
    assert.deepEqual(backendLayout.COLLAGE_LAYOUTS, COLLAGE_LAYOUTS);
    assert.deepEqual(backendLayout.COLLAGE_GAP_PX, COLLAGE_GAP_PX);
    assert.deepEqual(backendLayout.COLLAGE_RADIUS_PX, COLLAGE_RADIUS_PX);
    assert.deepEqual(backendLayout.COLLAGE_BG_HEX, COLLAGE_BG_HEX);

    const gapNames = Object.keys(COLLAGE_GAP_PX);
    let casesChecked = 0;

    for (
      let count = COLLAGE_MIN_ITEMS;
      count <= COLLAGE_MAX_ITEMS;
      count += 1
    ) {
      for (const layout of COLLAGE_LAYOUTS) {
        for (const gap of gapNames) {
          casesChecked += 1;
          const label = `count=${count}, layout=${layout}, gap=${gap}`;
          const gapPx = COLLAGE_GAP_PX[gap];

          const cells = computeCollageCells({
            count,
            width: COLLAGE_WIDTH,
            height: COLLAGE_HEIGHT,
            layout,
            gap,
          });
          const backendCells = backendLayout.computeCollageCells({
            count,
            width: COLLAGE_WIDTH,
            height: COLLAGE_HEIGHT,
            layout,
            gap,
          });

          assert.equal(cells.length, count, `${label}: exact count mismatch`);
          assert.deepEqual(
            cells,
            backendCells,
            `${label}: FE/BE collageLayout mismatch`,
          );

          let minX = Infinity;
          let minY = Infinity;
          let maxRight = -Infinity;
          let maxBottom = -Infinity;

          for (let i = 0; i < cells.length; i += 1) {
            const c = cells[i];
            assert.ok(
              Number.isInteger(c.x) &&
                Number.isInteger(c.y) &&
                Number.isInteger(c.width) &&
                Number.isInteger(c.height),
              `${label} cell[${i}]: coordinates must be integers`,
            );
            assert.ok(
              c.width >= 16 && c.height >= 16,
              `${label} cell[${i}]: expected >=16x16, got ${c.width}x${c.height}`,
            );
            assert.ok(
              c.x >= 0 &&
                c.y >= 0 &&
                c.x + c.width <= COLLAGE_WIDTH &&
                c.y + c.height <= COLLAGE_HEIGHT,
              `${label} cell[${i}]: out of 800x600 bounds`,
            );

            if (c.x < minX) minX = c.x;
            if (c.y < minY) minY = c.y;
            if (c.x + c.width > maxRight) maxRight = c.x + c.width;
            if (c.y + c.height > maxBottom) maxBottom = c.y + c.height;

            for (let j = i + 1; j < cells.length; j += 1) {
              const other = cells[j];
              const separated =
                c.x + c.width + gapPx <= other.x ||
                other.x + other.width + gapPx <= c.x ||
                c.y + c.height + gapPx <= other.y ||
                other.y + other.height + gapPx <= c.y;
              assert.ok(
                separated,
                `${label}: cells[${i}] and cells[${j}] overlap or violate gap=${gapPx}`,
              );
            }
          }

          assert.equal(minX, 0, `${label}: left edge must be flush to 0`);
          assert.equal(minY, 0, `${label}: top edge must be flush to 0`);
          assert.equal(
            maxRight,
            COLLAGE_WIDTH,
            `${label}: right edge must be flush with 800`,
          );
          assert.equal(
            maxBottom,
            COLLAGE_HEIGHT,
            `${label}: bottom edge must be flush with 600`,
          );
        }
      }
    }

    assert.equal(casesChecked, 108);
  });
});

// =========================================================================
// 2. Runtime tests for sw.js & offlinePreviewCache.js PREVIEW_KEY_RE
// =========================================================================

describe('V11 offlinePreviewCache & sw.js — PREVIEW_KEY_RE & covers/ support', () => {
  const VALID_KEYS = [
    'covers/2026/adriatic/collage.webp',
    'preview/2026/adriatic/1.webp',
    'covers/2025/summer/custom-cover_2.webp',
    'preview/2026/adriatic/video_clip.webp',
  ];

  const INVALID_KEYS = [
    'covers/../secret.webp',
    'covers/2026/adriatic/../secret.webp',
    'original/2026/adriatic/1.jpg',
    'original_photo/2026/adriatic/1.jpg',
    'covers/2026/123/a.webp',
    'covers/2026/adriatic/collage.webp?x=1',
    'covers/2026/adriatic/collage.webp#frag',
    'preview/2026/adriatic/1.webp?foo=bar',
    'preview/2026/adriatic/1.webp#hash',
    'covers/2026/adriatic/sub\\collage.webp',
    'covers/2026/adriatic/collage.webp\n',
    'covers/2026/adriatic/nested/collage.webp',
    '',
  ];

  it('keeps identical PREVIEW_KEY_RE in sw.js and offlinePreviewCache.js and validates keys accurately', async () => {
    const swSrc = readFrontend('public/sw.js');
    const cacheSrc = readFrontend('src/utils/offlinePreviewCache.js');
    const expectedLine =
      'const PREVIEW_KEY_RE = /^(?:preview|covers)\\/\\d{1,4}\\/[A-Za-z]+\\/[^/?#\\\\]+$/;';

    assert.ok(swSrc.includes(expectedLine), 'sw.js must define PREVIEW_KEY_RE');
    assert.ok(
      cacheSrc.includes(expectedLine),
      'offlinePreviewCache.js must define identical PREVIEW_KEY_RE',
    );

    for (const key of VALID_KEYS) {
      assert.equal(
        isValidPreviewKey(key),
        true,
        `isValidPreviewKey should accept ${key}`,
      );
    }
    for (const badKey of INVALID_KEYS) {
      assert.equal(
        isValidPreviewKey(badKey),
        false,
        `isValidPreviewKey should reject ${JSON.stringify(badKey)}`,
      );
    }

    const s3Origin = 'https://storage.yandexcloud.net';
    const collageKey = 'covers/2026/adriatic/collage.webp';
    const signedCoverUrl = `${s3Origin}/bucket/${collageKey}?X-Amz-Signature=deadbeef`;

    assert.equal(
      isSafePreviewSignedUrl(signedCoverUrl, collageKey, {
        allowedOrigin: s3Origin,
        currentOrigin: 'https://gallery.example.com',
      }),
      true,
    );

    const proxied = resolvePreviewSrc(
      {
        previewKey: collageKey,
        previewEtag: 'etag_collage_1',
        thumbnailUrl: signedCoverUrl,
      },
      {
        controller: true,
        enabled: true,
        allowedOrigin: s3Origin,
        currentOrigin: 'https://gallery.example.com',
      },
    );
    const parsed = new URL(proxied, 'https://gallery.example.com');
    assert.equal(parsed.pathname, '/__pg_preview__');
    assert.equal(parsed.searchParams.get('k'), collageKey);
    assert.equal(parsed.searchParams.get('e'), 'etag_collage_1');
    assert.equal(parsed.searchParams.get('u'), signedCoverUrl);

    // Rejected key falls back raw without wrapping in /__pg_preview__
    const badSignedUrl = `${s3Origin}/bucket/original/2026/adriatic/1.jpg`;
    assert.equal(
      resolvePreviewSrc(
        {
          previewKey: 'original/2026/adriatic/1.jpg',
          previewEtag: 'e1',
          thumbnailUrl: badSignedUrl,
        },
        {
          controller: true,
          enabled: true,
          allowedOrigin: s3Origin,
          currentOrigin: 'https://gallery.example.com',
        },
      ),
      badSignedUrl,
    );

    // evictOfflinePreviewKey removes covers/ cache entry and rejects invalid keys
    const stableKeyUrl = `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(collageKey)}&e=etag_collage_1`;
    const cachesImpl = createMockCaches({
      'pg-previews-v1': {
        [stableKeyUrl]: new Response('WEBP_BYTES', { status: 200 }),
      },
    });
    assert.equal(
      await evictOfflinePreviewKey(collageKey, 'etag_collage_1', {
        cachesImpl,
        currentOrigin: 'https://gallery.example.com',
      }),
      true,
    );
    assert.equal(cachesImpl._stores.get('pg-previews-v1').size, 0);
    assert.equal(
      await evictOfflinePreviewKey('covers/../secret.webp', 'e1', {
        cachesImpl,
        currentOrigin: 'https://gallery.example.com',
      }),
      false,
    );
  });

  it('runtime sw.js caches covers/ and preview/ keys, prunes stale ETag entries, and rejects invalid keys with 400 before fetch', async () => {
    const s3Origin = 'https://storage.yandexcloud.net';
    const fetchedUrls = [];
    const cachesImpl = createMockCaches();
    const sw = loadSwSandbox({
      cachesImpl,
      fetchImpl: async (input) => {
        const target = typeof input === 'string' ? input : input.url;
        fetchedUrls.push(target);
        return new Response(`BYTES:${target}`, {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        });
      },
    });

    await sw.dispatchEvent('message', {
      data: { type: 'SET_ALLOWED_S3_ORIGIN', origin: s3Origin },
      ports: [{ postMessage() {} }],
    });

    // Valid covers/ & preview/ keys succeed and populate pg-previews-v1
    for (const key of [
      'covers/2026/adriatic/collage.webp',
      'preview/2026/adriatic/1.webp',
    ]) {
      const signed = `${s3Origin}/bucket/${key}`;
      const res = await sw.dispatchEvent('fetch', {
        clientId: 'win-root',
        request: new Request(
          `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(key)}&e=etag_v1&u=${encodeURIComponent(signed)}`,
        ),
      });
      assert.equal(res.status, 200, `SW should serve ${key}`);
      assert.equal(await res.text(), `BYTES:${signed}`);
    }
    assert.equal(fetchedUrls.length, 2);

    // Cache hit for covers/ avoids upstream fetch
    const coverKey = 'covers/2026/adriatic/collage.webp';
    const coverSigned = `${s3Origin}/bucket/${coverKey}`;
    const hitRes = await sw.dispatchEvent('fetch', {
      clientId: 'win-edit',
      request: new Request(
        `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(coverKey)}&e=etag_v1&u=${encodeURIComponent(coverSigned)}`,
      ),
    });
    assert.equal(hitRes.status, 200);
    assert.equal(fetchedUrls.length, 2, 'Repeat cover ETag must hit SW cache');

    // New ETag for covers/ fetches fresh bytes and prunes old ETag entry
    const refreshedRes = await sw.dispatchEvent('fetch', {
      clientId: 'win-edit',
      request: new Request(
        `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(coverKey)}&e=etag_v2&u=${encodeURIComponent(coverSigned)}`,
      ),
    });
    assert.equal(refreshedRes.status, 200);
    assert.equal(fetchedUrls.length, 3);
    const cachedKeys = Array.from(
      cachesImpl._stores.get('pg-previews-v1').keys(),
    );
    assert.equal(
      cachedKeys.some((u) => u.includes('etag_v2')),
      true,
    );
    assert.equal(
      cachedKeys.some(
        (u) =>
          u.includes(encodeURIComponent(coverKey)) && u.includes('etag_v1'),
      ),
      false,
      'Stale covers/ ETag must be pruned on refresh',
    );

    // All invalid / traversal / non-preview / query+hash keys are rejected with 400 and ZERO fetch calls
    const beforeBadFetches = fetchedUrls.length;
    for (const badKey of [
      'covers/../secret.webp',
      'original/2026/adriatic/1.jpg',
      'covers/2026/123/a.webp',
      'covers/2026/adriatic/collage.webp?x=1',
      'covers/2026/adriatic/collage.webp#frag',
      'preview/2026/adriatic/1.webp?sig=1#h',
      'covers/2026/adriatic/sub\\collage.webp',
    ]) {
      const badRes = await sw.dispatchEvent('fetch', {
        clientId: 'win-root',
        request: new Request(
          `https://gallery.example.com/__pg_preview__?k=${encodeURIComponent(badKey)}&e=etag_bad&u=${encodeURIComponent(`${s3Origin}/bucket/${badKey}`)}`,
        ),
      });
      assert.equal(
        badRes.status,
        400,
        `SW must reject invalid key ${JSON.stringify(badKey)} with 400`,
      );
    }
    assert.equal(
      fetchedUrls.length,
      beforeBadFetches,
      'Rejected preview keys must never trigger upstream fetch',
    );
  });
});

// =========================================================================
// 3. Structural, A11y, Security, CSS & i18n checks
// =========================================================================

describe('V11 CoverCollageModal & GalleryEdit — structural, a11y, security, CSS & i18n parity', () => {
  const modalJsx = readFrontend(
    'src/components/CoverCollageModal/CoverCollageModal.jsx',
  );
  const modalCss = readFrontend(
    'src/components/CoverCollageModal/CoverCollageModal.module.css',
  );
  const editJsx = readFrontend('src/pages/Gallery/GalleryEdit.jsx');
  const editCss = readFrontend('src/pages/Gallery/GalleryEdit.module.css');

  it('uses createPortal + useDialogA11y, dialog ARIA semantics, csrfFetch & gap=none disabling in CoverCollageModal.jsx', () => {
    assert.match(
      modalJsx,
      /import\s+\{\s*createPortal\s*\}\s+from\s+'react-dom';/,
    );
    assert.match(
      modalJsx,
      /return createPortal\([\s\S]*document\.body,?\s*\);/,
    );

    assert.match(
      modalJsx,
      /import\s+\{\s*useDialogA11y\s*\}\s+from\s+'@\/components\/useDialogA11y';/,
    );
    const dialogA11yCall = extractBalancedBlock(
      modalJsx,
      'useDialogA11y(',
      '(',
      ')',
    );
    assert.match(dialogA11yCall, /\bopen\b/);
    assert.match(dialogA11yCall, /containerRef:\s*dialogRef/);
    assert.match(dialogA11yCall, /initialFocusRef:\s*closeBtnRef/);
    assert.match(dialogA11yCall, /onClose:\s*handleRequestClose/);
    assert.match(dialogA11yCall, /canClose:\s*!saving/);
    assert.match(dialogA11yCall, /closeOnEscape:\s*true/);

    assert.match(modalJsx, /role="dialog"/);
    assert.match(modalJsx, /aria-modal="true"/);
    assert.match(modalJsx, /aria-labelledby="cover-collage-modal-title"/);
    assert.match(modalJsx, /aria-describedby="cover-collage-modal-subtitle"/);
    assert.match(modalJsx, /role="radiogroup"/);
    assert.match(modalJsx, /role="radio"/);
    assert.match(modalJsx, /role="checkbox"/);

    // Corners & background disabled when gap === 'none'
    assert.match(modalJsx, /const isGapNone\s*=\s*gap === 'none';/);
    assert.ok(
      (modalJsx.match(/disabled=\{isGapNone \|\| saving\}/g) || []).length >= 2,
      'Corners and background controls must be disabled when gap === none',
    );

    // Submits via csrfFetch + parseApiResponse for both 1-photo set-cover and 2..10 collage
    assert.match(
      modalJsx,
      /const COVER_COLLAGE_API\s*=\s*'\/api\/gallery\/cover-collage';/,
    );
    assert.match(
      modalJsx,
      /const SET_COVER_API\s*=\s*'\/api\/gallery\/set-cover';/,
    );
    assert.match(
      modalJsx,
      /csrfFetch\(SET_COVER_API,\s*\{[\s\S]*method:\s*'POST'/,
    );
    assert.match(
      modalJsx,
      /csrfFetch\(COVER_COLLAGE_API,\s*\{[\s\S]*method:\s*'POST'/,
    );
    assert.match(
      modalJsx,
      /parseApiResponse\(res,\s*t\('collage\.saveFailed'\)\)/,
    );
    assert.match(modalJsx, /savingRef\.current\s*=\s*true;/);
    assert.match(modalJsx, /if\s*\(!mountedRef\.current\)\s*return;/);
  });

  it('preserves covers/ in normalizePreviewKeyFull, wires header & contextual batchBar triggers, and invalidates only folder cache in GalleryEdit.jsx', () => {
    // Runtime verification of normalizePreviewKeyFull
    const fnSrc = extractBalancedBlock(
      editJsx,
      'function normalizePreviewKeyFull(',
    );
    const normalizePreviewKeyFull = new Function(
      `${fnSrc}; return normalizePreviewKeyFull;`,
    )();

    assert.equal(
      normalizePreviewKeyFull('covers/2026/adriatic/collage.webp'),
      'covers/2026/adriatic/collage.webp',
    );
    assert.equal(
      normalizePreviewKeyFull('/covers/2026/adriatic/collage.webp'),
      'covers/2026/adriatic/collage.webp',
    );
    assert.equal(
      normalizePreviewKeyFull('preview/2026/adriatic/1.webp'),
      'preview/2026/adriatic/1.webp',
    );
    assert.equal(
      normalizePreviewKeyFull('2026/adriatic/1.webp'),
      'preview/2026/adriatic/1.webp',
    );
    assert.equal(normalizePreviewKeyFull(''), '');
    assert.equal(normalizePreviewKeyFull(null), '');

    // Lazy modal import & Suspense wiring
    assert.match(
      editJsx,
      /const LazyCoverCollageModal\s*=\s*lazy\(\s*\(\)\s*=>\s*import\('\.\.\/\.\.\/components\/CoverCollageModal\/CoverCollageModal'\),?\s*\);/,
    );
    assert.match(
      editJsx,
      /\{collageModalOpen && \(\s*<Suspense fallback=\{null\}>\s*<LazyCoverCollageModal/,
    );

    // Header trigger inside .folderHeader (unified 1+ photo cover & 2..10 collage)
    assert.match(
      editJsx,
      /className=\{`\$\{styles\.coverCollageTrigger\}[\s\S]*?onClick=\{handleOpenCollageModal\}[\s\S]*?disabled=\{\s*!isOnline \|\|\s*activeMediaItems\.length < 1 \|\|\s*savingReorder \|\|\s*sortingByDate\s*\}[\s\S]*?aria-label=\{t\('collage\.currentCoverAria'\)\}/,
    );

    // Contextual batchBar button for 1..10 selected items
    assert.match(
      editJsx,
      /\{activeCard &&\s*selectedKeys\.size >= 1 &&\s*selectedKeys\.size <= 10 &&\s*\(\s*<button[\s\S]*?styles\.batchCollageBtn[\s\S]*?onClick=\{handleOpenBatchCollageModal\}/,
    );
    const openBatchBody = extractBalancedBlock(
      editJsx,
      'const handleOpenBatchCollageModal = useCallback(',
      '(',
      ')',
    );
    assert.match(
      openBatchBody,
      /selectedKeys\.size < 1 \|\|\s*selectedKeys\.size > 10/,
    );
    assert.match(
      openBatchBody,
      /setCollageInitialKeys\(Array\.from\(selectedKeys\)\);/,
    );

    // Escape handler yields when collageModalOpen is active
    assert.match(
      editJsx,
      /if\s*\(selectedKeys\.size === 0 \|\| batchGeoModalOpen \|\| collageModalOpen\)\s*\{\s*return undefined;\s*\}/,
    );
    assert.match(editJsx, /currentCoverKey=\{activeCoverKey\}/);

    // handleCollageSaved uses invalidateGalleryFolderCache and NEVER invalidateAllGalleryCaches
    const savedBody = extractBalancedBlock(
      editJsx,
      'const handleCollageSaved = useCallback(',
      '(',
      ')',
    );
    assert.match(savedBody, /invalidateGalleryFolderCache\(folderSnapshot\);/);
    assert.doesNotMatch(savedBody, /invalidateAllGalleryCaches\(/);
  });

  it('enforces CR=0, 0 rem, 0 backdrop-filter, 0 :focus-visible outline:none, and prefers-reduced-motion across V11 files', () => {
    const lfCheckedFiles = [
      'src/utils/collageLayout.js',
      'src/utils/offlinePreviewCache.js',
      'public/sw.js',
      'src/components/CoverCollageModal/CoverCollageModal.jsx',
      'src/components/CoverCollageModal/CoverCollageModal.module.css',
      'src/pages/Gallery/GalleryEdit.jsx',
      'src/pages/Gallery/GalleryEdit.module.css',
      'src/i18n/ru.js',
      'src/i18n/en.js',
    ];

    for (const relPath of lfCheckedFiles) {
      const buf = readFrontendBuffer(relPath);
      assert.equal(
        buf.includes(0x0d),
        false,
        `${relPath} must use pure LF line endings (CR=0)`,
      );
    }

    for (const [label, rawCss] of [
      ['CoverCollageModal.module.css', modalCss],
      ['GalleryEdit.module.css', editCss],
    ]) {
      const stripped = stripCssComments(rawCss);
      assert.doesNotMatch(
        stripped,
        /\b\d+(?:\.\d+)?rem\b/i,
        `${label} must have 0 rem units`,
      );
      assert.doesNotMatch(
        stripped,
        /(?:-webkit-)?backdrop-filter\s*:/i,
        `${label} must have 0 backdrop-filter declarations`,
      );
      assert.doesNotMatch(
        stripped,
        /:focus-visible[^{]*\{[^}]*outline\s*:\s*(?:none|0)\b/i,
        `${label} must have 0 :focus-visible outline: none rules`,
      );
      assert.match(
        stripped,
        /@media\s*\(prefers-reduced-motion:\s*reduce\)/,
        `${label} must declare @media (prefers-reduced-motion: reduce)`,
      );
    }

    const modalReducedMotion = extractBalancedBlock(
      modalCss,
      '@media (prefers-reduced-motion: reduce)',
    );
    assert.match(modalReducedMotion, /\.backdrop/);
    assert.match(modalReducedMotion, /\.modal/);
    assert.match(modalReducedMotion, /animation:\s*none;/);
    assert.match(modalReducedMotion, /\.previewCell/);
    assert.match(modalReducedMotion, /transition:\s*none;/);

    const editReducedMotion = extractBalancedBlock(
      editCss,
      '@media (prefers-reduced-motion: reduce)',
    );
    assert.match(editReducedMotion, /\.coverCollageTrigger/);
    assert.match(editReducedMotion, /transition:\s*none;/);
  });

  it('has 100% RU/EN key and placeholder parity across all collage.* i18n keys', () => {
    const ruCollageKeys = Object.keys(ru)
      .filter((k) => k.startsWith('collage.'))
      .sort();
    const enCollageKeys = Object.keys(en)
      .filter((k) => k.startsWith('collage.'))
      .sort();

    assert.deepEqual(ruCollageKeys, enCollageKeys);
    assert.ok(
      ruCollageKeys.length >= 37,
      `Expected at least 37 collage.* keys, got ${ruCollageKeys.length}`,
    );

    for (const key of ruCollageKeys) {
      assert.equal(typeof ru[key], 'string');
      assert.equal(typeof en[key], 'string');
      assert.ok(ru[key].trim().length > 0, `ru['${key}'] must be non-empty`);
      assert.ok(en[key].trim().length > 0, `en['${key}'] must be non-empty`);
      assert.deepEqual(
        extractPlaceholders(en[key]),
        extractPlaceholders(ru[key]),
        `Placeholder mismatch for ${key}`,
      );
    }

    // Verify interpolation on all parameterized collage.* keys in both locales
    for (const lang of ['ru', 'en']) {
      for (const [key, params] of [
        ['collage.selectedCount', { count: 4, max: 10 }],
        ['collage.moveLeftAria', { index: 2 }],
        ['collage.moveRightAria', { index: 2 }],
        ['collage.removeSlotAria', { index: 3 }],
        ['collage.savedMessage', { count: 6 }],
      ]) {
        const rendered = translate(lang, key, params);
        assert.notEqual(rendered, key);
        assert.doesNotMatch(
          rendered,
          /\{[a-zA-Z0-9_]+\}/,
          `${lang} ${key} left uninterpolated placeholder: ${rendered}`,
        );
      }
    }
  });
});
