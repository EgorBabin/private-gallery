import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import ru from '../src/i18n/ru.js';
import en from '../src/i18n/en.js';
import { setLanguageLocal, t } from '../src/i18n/index.js';
import {
  ApiError,
  normalizeServerErrorMessage,
  parseApiResponse,
  parseRetryAfterSeconds,
} from '../src/utils/apiResponse.js';
import {
  INIT_RETRY_BACKOFF_MS,
  uploadVideoChunked,
} from '../src/utils/chunkedUpload.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_ROOT = path.resolve(__dirname, '..');
const SRC_ROOT = path.join(FRONTEND_ROOT, 'src');

function readFrontend(relPath) {
  return fs.readFileSync(path.join(FRONTEND_ROOT, relPath), 'utf8');
}

function walkFiles(dir, exts) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

function extractPlaceholders(str) {
  return Array.from(
    new Set(
      Array.from(String(str).matchAll(/\{([a-zA-Z0-9_]+)\}/g), (m) => m[1]),
    ),
  ).sort();
}

function extractBalancedFunction(source, signaturePrefix) {
  const start = source.indexOf(signaturePrefix);
  assert.ok(start >= 0, `Could not find ${signaturePrefix}`);
  const braceStart = source.indexOf('{', start);
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start, i + 1);
      }
    }
  }
  throw new Error(`Unbalanced braces for ${signaturePrefix}`);
}

function makeFakeVideoFile(size = 7 * 1024 * 1024, name = 'clip.mp4') {
  const bytes = new Uint8Array(size);
  bytes.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70], 0);
  return {
    name,
    size,
    type: 'video/mp4',
    lastModified: 1_700_000_000_000,
    slice(start = 0, end = size) {
      const s = Math.max(0, Math.min(size, start));
      const e = Math.max(s, Math.min(size, end));
      return new Blob([bytes.subarray(s, e)], { type: 'video/mp4' });
    },
  };
}

// --- 1. Dark Sileo Toasts & 56-char Title Limit ---

describe('V7 Dark Sileo Toasts & 56-char Title Limit', () => {
  const notificationsSrc = readFrontend('src/utils/notifications.jsx');
  const indexCss = readFrontend('src/index.css');
  const colorsCss = readFrontend('src/colors.css');

  it('uses dark #24344d fill, sileoToastButton style, and 56-char title truncation in notify & finish', () => {
    assert.match(notificationsSrc, /fill:\s*'#24344d'/);
    assert.match(notificationsSrc, /button:\s*'sileoToastButton'/);
    const limit56Matches = notificationsSrc.match(
      /sanitizeDisplayText\([^)]*,\s*56\)/g,
    );
    assert.ok(
      (limit56Matches?.length || 0) >= 2,
      'Both notify() and createProgressToast().finish() must use 56-char title limit',
    );
    assert.doesNotMatch(notificationsSrc, /sanitizeDisplayText\([^)]*,\s*28\)/);
  });

  it('configures AAA dark-surface Sileo tokens, higher-specificity dark description override, 36px action pill & mobile clearance', () => {
    assert.match(
      colorsCss,
      /html:root\s*\{[\s\S]*--sileo-state-success:\s*#5eead4/i,
    );
    assert.match(colorsCss, /--sileo-state-error:\s*#ffb4b4/i);
    assert.match(colorsCss, /--sileo-state-warning:\s*#fcd34d/i);
    assert.match(colorsCss, /--sileo-state-info:\s*#a8d1ff/i);
    assert.match(
      indexCss,
      /section\[data-sileo-viewport\]\[data-theme\]\s+\[data-sileo-description\]/,
    );
    assert.match(indexCss, /\[data-sileo-button\][\s\S]*?min-height:\s*36px/);
    assert.match(
      indexCss,
      /@media\s*\(max-width:\s*640px\)[\s\S]*?top:\s*max\(10px,\s*env\(safe-area-inset-top,\s*0px\)\)/,
    );
    assert.match(colorsCss, /--accent-1:\s*#709bff/i);
    assert.match(colorsCss, /--color-login-btn-telegram:\s*#336871/i);
  });
});

// --- 2. Unified Error Normalizer, Retry-After, LTE Batch & Multipart /init + Abort CSRF Retries ---

describe('V7 Network Resilience — apiResponse, 429 Retry-After, LTE Batch & Multipart Retries', () => {
  it('parses Retry-After seconds from delta-seconds, Fetch Headers, XHR, and HTTP-date safely', () => {
    assert.equal(parseRetryAfterSeconds('60'), 60);
    assert.equal(parseRetryAfterSeconds(3.2), 4);
    assert.equal(parseRetryAfterSeconds('0'), null);
    assert.equal(parseRetryAfterSeconds('-10'), null);
    assert.equal(parseRetryAfterSeconds('999999'), 86_400);
    assert.equal(parseRetryAfterSeconds(null), null);
    assert.equal(
      parseRetryAfterSeconds({
        headers: { get: (k) => (k === 'retry-after' ? '15' : null) },
      }),
      15,
    );
    assert.equal(
      parseRetryAfterSeconds({
        getResponseHeader: (k) => (k === 'retry-after' ? '45' : null),
      }),
      45,
    );
    const futureDate = new Date(Date.now() + 30_000).toUTCString();
    const parsedFuture = parseRetryAfterSeconds(futureDate);
    assert.ok(parsedFuture >= 25 && parsedFuture <= 35);
  });

  it('normalizes machine error codes, raw middleware strings, 429 Retry-After hints, and never leaks CSRF jargon', async () => {
    try {
      for (const lang of ['ru', 'en']) {
        setLanguageLocal(lang);
        for (const code of [
          'ALBUM_NOT_FOUND',
          'DUPLICATE_PATH',
          'LOW_DISK_SPACE',
          'VIDEO_SLOTS_FULL',
          'QUOTA_REACHED',
          'FOLDER_BUSY',
        ]) {
          assert.equal(
            normalizeServerErrorMessage('raw fallback', 409, { code }),
            t(`errors.codes.${code}`),
          );
        }

        const csrfMsg = normalizeServerErrorMessage('Invalid CSRF token', 403);
        assert.equal(csrfMsg, t('errors.invalidCsrf'));
        assert.equal(/csrf/i.test(csrfMsg), false);

        assert.equal(
          normalizeServerErrorMessage('Cross-site request blocked', 403),
          t('errors.invalidCsrf'),
        );
        assert.equal(
          normalizeServerErrorMessage('Internal Server Error', 500),
          t('errors.generic'),
        );
        assert.equal(
          normalizeServerErrorMessage('Bad Gateway', 502),
          t('errors.http502'),
        );
        assert.equal(
          normalizeServerErrorMessage('Payload Too Large', 413, {
            isPartUpload: true,
          }),
          t('errors.http413Part'),
        );

        const msg429 = normalizeServerErrorMessage('Too many requests', 429, {
          retryAfterSec: 60,
        });
        assert.ok(msg429.includes(t('errors.http429')));
        assert.ok(msg429.includes(t('errors.retryAfterSec', { seconds: 60 })));

        // parseApiResponse attaches code & retryAfterSec onto ApiError
        await assert.rejects(
          () =>
            parseApiResponse({
              ok: false,
              status: 429,
              headers: {
                get: (k) => {
                  const lower = k.toLowerCase();
                  if (lower === 'content-type') return 'application/json';
                  if (lower === 'retry-after') return '60';
                  return null;
                },
              },
              json: async () => ({
                status: 'warning',
                code: 'VIDEO_SLOTS_FULL',
                message: 'raw',
              }),
            }),
          (err) =>
            err instanceof ApiError &&
            err.httpStatus === 429 &&
            err.code === 'VIDEO_SLOTS_FULL' &&
            err.retryAfterSec === 60 &&
            err.message.includes(t('errors.codes.VIDEO_SLOTS_FULL')) &&
            err.message.includes(t('errors.retryAfterSec', { seconds: 60 })),
        );
      }
    } finally {
      setLanguageLocal('ru');
    }
  });

  it('retries transient 503 on POST /multipart/init and refreshes CSRF on 403 in sendMultipartAbort', async () => {
    assert.deepEqual(INIT_RETRY_BACKOFF_MS, [1000, 2500]);

    // Case A: /init fails once with 503, retries and succeeds on attempt 2
    let initAttempts = 0;
    let partAttempts = 0;
    let completeAttempts = 0;
    const sleepLog = [];
    const fetchMockA = async (url) => {
      if (url.endsWith('/upload/multipart/init')) {
        initAttempts += 1;
        if (initAttempts === 1) {
          return {
            ok: false,
            status: 503,
            headers: new Headers({ 'content-type': 'application/json' }),
            json: async () => ({ error: 'Service Unavailable' }),
          };
        }
        return {
          ok: true,
          status: 201,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({
            status: 'success',
            uploadId: 'u-init-retry',
            partSize: 7 * 1024 * 1024,
            totalParts: 1,
            statusKey: 'processing/2026/trip/status-1.json',
          }),
        };
      }
      if (url.endsWith('/complete')) {
        completeAttempts += 1;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({
            status: 'success',
            file: {
              success: true,
              kind: 'video',
              filename: 'clip.mp4',
              statusKey: 'processing/2026/trip/status-1.json',
            },
          }),
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };
    const uploadPartMockA = async () => {
      partAttempts += 1;
      return { partNumber: 1, etag: '"etag-1"' };
    };

    const result = await uploadVideoChunked({
      file: makeFakeVideoFile(),
      folderPath: '2026/trip',
      getCsrfToken: async () => 'tok-1',
      invalidateCsrfToken: () => {},
      fetchImpl: fetchMockA,
      putPartImpl: uploadPartMockA,
      sleepImpl: async (ms) => {
        sleepLog.push(ms);
      },
      waitForOnline: async () => {},
    });
    assert.equal(initAttempts, 2);
    assert.equal(partAttempts, 1);
    assert.equal(completeAttempts, 1);
    assert.equal(result.file?.statusKey, 'processing/2026/trip/status-1.json');
    assert.equal(sleepLog.length, 1);

    // Case B: User cancels -> sendMultipartAbort receives 403 Invalid CSRF token -> refreshes CSRF once & retries DELETE
    const abortController = new AbortController();
    const deleteTokens = [];
    let csrfRefreshCalls = 0;
    const fetchMockB = async (url, opts = {}) => {
      if (url.endsWith('/upload/multipart/init')) {
        return {
          ok: true,
          status: 201,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({
            status: 'success',
            uploadId: 'u-abort-csrf',
            partSize: 7 * 1024 * 1024,
            totalParts: 1,
            statusKey: 'processing/2026/trip/status-2.json',
          }),
        };
      }
      if (
        url.includes('/upload/multipart/u-abort-csrf') &&
        opts.method === 'DELETE'
      ) {
        const tok =
          opts.headers?.['X-CSRF-Token'] || opts.headers?.['x-csrf-token'];
        deleteTokens.push(tok);
        if (deleteTokens.length === 1) {
          return {
            ok: false,
            status: 403,
            headers: new Headers({ 'content-type': 'application/json' }),
            json: async () => ({ error: 'Invalid CSRF token' }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ aborted: true }),
        };
      }
      throw new Error(`Unexpected fetch: ${opts.method} ${url}`);
    };

    await assert.rejects(
      () =>
        uploadVideoChunked({
          file: makeFakeVideoFile(),
          folderPath: '2026/trip',
          signal: abortController.signal,
          getCsrfToken: async ({ forceRefresh } = {}) => {
            if (forceRefresh) {
              csrfRefreshCalls += 1;
              return 'tok-refreshed';
            }
            return 'tok-stale';
          },
          invalidateCsrfToken: () => {},
          fetchImpl: fetchMockB,
          putPartImpl: async () => {
            abortController.abort();
            const err = new Error('Aborted');
            err.name = 'AbortError';
            throw err;
          },
          sleepImpl: async () => {},
          waitForOnline: async () => {},
        }),
      (err) => err?.name === 'AbortError',
    );
    assert.equal(csrfRefreshCalls, 1);
    assert.deepEqual(deleteTokens, ['tok-stale', 'tok-refreshed']);
  });

  it('wires bounded LTE batch retries in UploadContext and DropUploadPage', () => {
    const uploadCtxSrc = readFrontend('src/context/UploadContext.jsx');
    const dropSrc = readFrontend('src/pages/Drop/DropUploadPage.jsx');
    assert.match(
      uploadCtxSrc,
      /BATCH_RETRY_DELAYS_MS\s*=\s*\[\s*1500,\s*3500\s*\]/,
    );
    assert.match(uploadCtxSrc, /waitForOnline/);
    assert.match(uploadCtxSrc, /retryAfterSec/);
    assert.match(uploadCtxSrc, /\/login\?reason=expired/);
    assert.match(dropSrc, /normalizeServerErrorMessage/);
    assert.match(dropSrc, /parseRetryAfterSeconds/);
    assert.match(dropSrc, /truncateCodePoints/);
  });
});

// --- 3. OfflineBanner, AccountMenu, Lightbox ---

describe('V7 OfflineBanner, AccountMenu & Lightbox', () => {
  it('anchors OfflineBanner to bottom with safe-area inset and 36px retry CTA', () => {
    const css = readFrontend(
      'src/components/OfflineBanner/OfflineBanner.module.css',
    );
    assert.match(
      css,
      /\.wrap\s*\{[\s\S]*bottom:\s*max\(12px,\s*env\(safe-area-inset-bottom,\s*0px\)\);[\s\S]*left:\s*50%;[\s\S]*z-index:\s*70;/,
    );
    assert.doesNotMatch(css, /\.wrap\s*\{[^}]*top:\s*10px/);
    assert.match(css, /\.retryBtn\s*\{[\s\S]*min-height:\s*36px;/);
  });

  it('adds scroll-cue tracking and logoutConfirmRef auto-scroll in AccountMenu', () => {
    const jsx = readFrontend('src/components/AccountMenu/AccountMenu.jsx');
    const css = readFrontend(
      'src/components/AccountMenu/AccountMenu.module.css',
    );
    assert.match(jsx, /canScrollDown/);
    assert.match(
      jsx,
      /scrollHeight\s*-\s*[^-]+\.scrollTop\s*-\s*[^>]+\.clientHeight\s*>\s*6/,
    );
    assert.match(jsx, /logoutConfirmRef\.current\?\.scrollIntoView\?\.\(/);
    assert.match(css, /\.scrollCue\s*\{[\s\S]*position:\s*sticky/);
    assert.match(css, /\.switch::after\s*\{/);
  });

  it('hardens Lightbox focus rings, caption wrap, share direct download, 404 item unavailable & bright video spinner', () => {
    const jsx = readFrontend('src/components/Lightbox/Lightbox.jsx');
    const css = readFrontend('src/components/Lightbox/Lightbox.module.css');
    assert.match(css, /\.captionActions\s*\{[\s\S]*flex-wrap:\s*wrap/);
    assert.match(
      css,
      /\.captionBtnPrimary,[\s\S]*?min-height:\s*38px;[\s\S]*?height:\s*auto;/,
    );
    assert.match(
      jsx,
      /isShareMode\s*&&\s*shareAllowDownload\s*&&\s*downloadHref\s*&&\s*!isCurrentUnavailable/,
    );
    assert.match(jsx, /unavailableByKey/);
    assert.match(jsx, /lightbox\.itemUnavailable/);
    assert.match(
      jsx,
      /res\.status\s*===\s*405\s*\|\|\s*res\.status\s*===\s*501/,
    );
    assert.match(
      css,
      /\.videoSpinner\s*\{[\s\S]*color:\s*rgba\(241,\s*245,\s*249,\s*0\.9\)/,
    );
    assert.match(css, /color-scheme:\s*dark/);
  });
});

// --- 4. PhotoMap, PlaceGalleryPage, MapPage & FamilyStats ---

describe('V7 Map & FamilyStats — Streets Auto-Fallback, Mobile Pill Cleanup & Mobile Back Nav', () => {
  it('auto-falls back PhotoMap from Streets to Silhouette on full tile outage and clears on reconnect', () => {
    const jsx = readFrontend('src/components/PhotoMap/PhotoMap.jsx');
    assert.match(jsx, /streetsUnavailableFallback/);
    assert.match(
      jsx,
      /loadedCount\s*===\s*0\s*&&\s*errorCount\s*>=\s*currentTiles\.length/,
    );
    assert.match(jsx, /map\.streetsUnavailableFallback/);
    assert.match(jsx, /pg:network-restored/);
  });

  it('cleans up narrow mobile album pills in PlaceGalleryPage and keeps visible mobile back nav on MapPage & FamilyStats', () => {
    const placeJsx = readFrontend('src/pages/Map/PlaceGalleryPage.jsx');
    const placeCss = readFrontend('src/pages/Map/PlaceGalleryPage.module.css');
    const mapJsx = readFrontend('src/pages/Map/MapPage.jsx');
    const mapCss = readFrontend('src/pages/Map/MapPage.module.css');
    const statsJsx = readFrontend('src/pages/Stats/FamilyStats.jsx');
    const statsCss = readFrontend('src/pages/Stats/FamilyStats.module.css');

    assert.match(
      placeJsx,
      /hideNarrowMobileAlbumBadge\s*=\s*showAlbumsStrip\s*&&\s*scale\s*!==\s*'large'\s*&&\s*windowWidth\s*<=\s*640/,
    );
    assert.match(placeJsx, /gridHideMobileAlbumBadge/);
    assert.match(placeJsx, /\/login\?reason=expired/);
    assert.match(placeCss, /\.backLink\s*\{[\s\S]*min-height:\s*40px;/);
    assert.match(
      placeCss,
      /@media\s*\(max-width:\s*600px\)[\s\S]*\.lightboxAlbumPill\s*\{[\s\S]*min-height:\s*36px;/,
    );

    assert.match(mapJsx, /\/login\?reason=expired/);
    assert.match(mapCss, /\.backLink\s*\{[\s\S]*min-height:\s*40px;/);
    assert.match(mapCss, /\.placeChipsWrap/);

    assert.match(statsJsx, /\/login\?reason=expired/);
    assert.match(statsJsx, /stats\.viewOnlyNote/);
    assert.match(statsJsx, /stats\.emptyMembers/);
    assert.match(statsCss, /\.backLink\s*\{[\s\S]*min-height:\s*40px;/);
    assert.doesNotMatch(statsCss, /\.backLinkText\s*\{\s*display:\s*none;/);
  });
});

// --- 5. GalleryList, GalleryView (Balanced Masonry + 404 NotFound + 401/403), Login & App ---

describe('V7 GalleryList, GalleryView Balanced Masonry, 401 vs 403 & 404 NotFound', () => {
  it('balances mixed portrait/landscape masonry columns in GalleryView without desktop bottom overhang', () => {
    const viewSrc = readFrontend('src/pages/Gallery/GalleryView.jsx');
    const fnSrc = extractBalancedFunction(
      viewSrc,
      'function buildColumns(items, columnCount)',
    );
    const buildColumns = new Function(`${fnSrc}; return buildColumns;`)();

    const mixedItems = [
      { key: '1', width: 4000, height: 3000 },
      { key: '2', width: 3000, height: 4000 },
      { key: '3', width: 4000, height: 2250 },
      { key: '4', width: 2000, height: 4000 },
      { key: '5', width: 4000, height: 3000 },
      { key: '6', width: 2400, height: 3600 },
      { key: '7', width: 4000, height: 2600 },
      { key: '8', width: 1000, height: 5000 }, // extreme tall clamped to 2.2
      { key: '9', width: 5000, height: 1000 }, // extreme wide clamped to 0.45
      { key: '10', width: 3000, height: 4000 },
      { key: '11', width: 4000, height: 3000 },
      { key: '12', width: 3000, height: 4500 },
    ];
    const cols = buildColumns(mixedItems, 4);
    assert.equal(cols.length, 4);
    const totalPlaced = cols.reduce((acc, c) => acc + c.length, 0);
    assert.equal(totalPlaced, mixedItems.length);

    const colHeights = cols.map((col) =>
      col.reduce((sum, idx, pos) => {
        const item = mixedItems[idx];
        const w = Number(item.width);
        const h = Number(item.height);
        return (
          sum + Math.min(2.2, Math.max(0.45, h / w)) + (pos > 0 ? 0.04 : 0)
        );
      }, 0),
    );
    const spread = Math.max(...colHeights) - Math.min(...colHeights);
    assert.ok(
      spread < 1.2,
      `Expected balanced columns with small spread, got ${spread.toFixed(2)} (${colHeights.map((v) => v.toFixed(2)).join(', ')})`,
    );
  });

  it('separates 401 (/login?reason=expired) from 403 (accessDenied), renders <NotFound /> on album 404, and handles ?reason=expired in Login', () => {
    const listSrc = readFrontend('src/pages/Gallery/GalleryList.jsx');
    const viewSrc = readFrontend('src/pages/Gallery/GalleryView.jsx');
    const loginSrc = readFrontend('src/pages/Login/Login.jsx');
    const appSrc = readFrontend('src/App.jsx');

    assert.match(listSrc, /\/login\?reason=expired/);
    assert.match(listSrc, /setAccessDenied\(true\)/);
    assert.match(viewSrc, /\/login\?reason=expired/);
    assert.match(viewSrc, /setAccessDenied\(true\)/);
    assert.match(viewSrc, /if\s*\(notFound\)\s*\{\s*return\s*<NotFound\s*\/>/);
    assert.match(loginSrc, /reason.*expired|get\('reason'\)\s*===\s*'expired'/);
    assert.match(loginSrc, /errors\.sessionExpired/);
    assert.match(appSrc, /ValidatedGalleryEdit/);
  });
});

// --- 6. GalleryEdit, UploadPanel & Admin ---

describe('V7 GalleryEdit, UploadPanel & Admin Upgrades', () => {
  it('enforces 2-col mobile grid, root trash restore, single-geo thumbnail & factual deleteConfirmNote in GalleryEdit', () => {
    const editJsx = readFrontend('src/pages/Gallery/GalleryEdit.jsx');
    const editCss = readFrontend('src/pages/Gallery/GalleryEdit.module.css');

    assert.match(
      editCss,
      /@media\s*\(max-width:\s*480px\)[\s\S]*?\.reorderGrid\s*\{[\s\S]*?grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/,
    );
    assert.match(editJsx, /handleRestoreRootPendingItem/);
    assert.match(editJsx, /styles\.geoModalThumb/);
    assert.match(editJsx, /galleryEdit\.deleteConfirmNote/);
    assert.equal(
      ru['galleryEdit.deleteConfirmNote'],
      'Удаляется только карточка альбома и ссылки; файлы в хранилище останутся.',
    );
    assert.equal(
      en['galleryEdit.deleteConfirmNote'],
      'Only the album card and links are removed; files in storage stay intact.',
    );
  });

  it('bounds UploadPanel queue inside .gridScroll with sticky CTA and passes EXIF-only timestamps to burst detection', () => {
    const jsx = readFrontend('src/components/UploadPanel/UploadPanel.jsx');
    const css = readFrontend(
      'src/components/UploadPanel/UploadPanel.module.css',
    );
    assert.match(
      css,
      /\.gridScroll\s*\{[\s\S]*max-height:\s*360px;[\s\S]*overflow-y:\s*auto;[\s\S]*overscroll-behavior:\s*contain;/,
    );
    assert.match(css, /\.actionsSticky/);
    assert.match(
      jsx,
      /detectBurstAndDuplicateGroups\(\s*readyItems,\s*exifTakenAtById,\s*fingerprintById/,
    );
  });

  it('gates Users sticky saveBar on dirtyCount/saving, auto-scrolls AdminNav, and surfaces backups.lastStatus in Control', () => {
    const usersJsx = readFrontend('src/pages/Admin/Users.jsx');
    const navJsx = readFrontend('src/pages/Admin/AdminNav.jsx');
    const controlJsx = readFrontend('src/pages/Admin/Control.jsx');

    assert.match(usersJsx, /\(dirtyCount\s*>\s*0\s*\|\|\s*saving\)\s*&&/);
    assert.match(navJsx, /aria-current="page"|\[aria-current="page"\]/);
    assert.match(navJsx, /scrollIntoView/);
    assert.match(controlJsx, /backups\?\.lastStatus\?\.status\s*===\s*'error'/);
    assert.match(controlJsx, /admin\.backupFailedToast/);
    assert.match(controlJsx, /sizeBytes\s*\?\?\s*[^\s;]+\.size/);
  });
});

// --- 7. Global V7 Codebase-Wide Invariants ---

describe('V7 Global Invariants — Landmarks, Focus Rings, LF, 0 rem, 0 backdrop-filter, 100% RU/EN Parity', () => {
  it('renders <main> landmark on every route page component', () => {
    const pageFiles = walkFiles(path.join(SRC_ROOT, 'pages'), ['.jsx']).filter(
      (f) => path.basename(f) !== 'AdminNav.jsx',
    );
    assert.ok(pageFiles.length >= 15);
    for (const file of pageFiles) {
      const src = fs.readFileSync(file, 'utf8');
      assert.match(
        src,
        /<main[\s>]/,
        `Page ${path.relative(SRC_ROOT, file)} must contain a <main> landmark`,
      );
    }
  });

  it('has ZERO :focus-visible { outline: none | 0 }, ZERO rem in *.module.css, ZERO backdrop-filter, and pure LF across frontend/src', () => {
    const cssFiles = walkFiles(SRC_ROOT, ['.css']);
    const codeFiles = walkFiles(SRC_ROOT, ['.js', '.jsx', '.css']);

    for (const file of cssFiles) {
      const raw = fs.readFileSync(file, 'utf8');
      const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, '');
      const rel = path.relative(SRC_ROOT, file);

      const focusVisibleRules =
        stripped.match(/[^{}]*:focus-visible[^{]*\{[^}]*\}/g) || [];
      for (const rule of focusVisibleRules) {
        assert.doesNotMatch(
          rule,
          /outline\s*:\s*(none|0)\b/i,
          `${rel} must not suppress focus ring with outline: none on :focus-visible`,
        );
      }

      assert.doesNotMatch(
        stripped,
        /backdrop-filter/i,
        `${rel} must not use backdrop-filter`,
      );

      if (file.endsWith('.module.css')) {
        assert.doesNotMatch(
          stripped,
          /\b\d*\.?\d+rem\b/i,
          `${rel} must use px strictly (0 rem)`,
        );
      }
    }

    for (const file of codeFiles) {
      const raw = fs.readFileSync(file, 'utf8');
      assert.equal(
        raw.includes('\r'),
        false,
        `${path.relative(SRC_ROOT, file)} must use pure LF (CR=0)`,
      );
    }
  });

  it('maintains 100% RU/EN i18n key and placeholder parity across ru.js and en.js', () => {
    const ruKeys = Object.keys(ru).sort();
    const enKeys = Object.keys(en).sort();
    assert.deepEqual(
      ruKeys,
      enKeys,
      'ru.js and en.js must have identical keys',
    );
    for (const key of ruKeys) {
      assert.deepEqual(
        extractPlaceholders(ru[key]),
        extractPlaceholders(en[key]),
        `Placeholder mismatch for i18n key ${key}`,
      );
    }
  });
});
