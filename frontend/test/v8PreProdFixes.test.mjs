import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import en from '../src/i18n/en.js';
import { setLanguageLocal, t } from '../src/i18n/index.js';
import ru from '../src/i18n/ru.js';
import {
  ApiError,
  normalizeServerErrorMessage,
  parseApiResponse,
  parseRetryAfterSeconds,
} from '../src/utils/apiResponse.js';
import {
  isRetryableInitError,
  uploadVideoChunked,
} from '../src/utils/chunkedUpload.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_ROOT = path.resolve(__dirname, '..');

function readFrontend(relPath) {
  return fs.readFileSync(path.join(FRONTEND_ROOT, relPath), 'utf8');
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

function extractFunctionBlock(source, signaturePrefix) {
  const start = source.indexOf(signaturePrefix);
  assert.ok(start >= 0, `Could not find ${signaturePrefix}`);
  const paramsOpen = source.indexOf('(', start);
  assert.ok(paramsOpen >= 0, `Could not find ( for ${signaturePrefix}`);
  let parenDepth = 0;
  let paramsClose = -1;
  for (let i = paramsOpen; i < source.length; i += 1) {
    if (source[i] === '(') parenDepth += 1;
    else if (source[i] === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) {
        paramsClose = i;
        break;
      }
    }
  }
  assert.ok(paramsClose > paramsOpen, `Unbalanced () for ${signaturePrefix}`);
  const braceOpen = source.indexOf('{', paramsClose);
  assert.ok(braceOpen > paramsClose, `Could not find { for ${signaturePrefix}`);
  let braceDepth = 0;
  for (let i = braceOpen; i < source.length; i += 1) {
    if (source[i] === '{') braceDepth += 1;
    else if (source[i] === '}') {
      braceDepth -= 1;
      if (braceDepth === 0) {
        return source.slice(start, i + 1);
      }
    }
  }
  throw new Error(`Unbalanced {} for ${signaturePrefix}`);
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

function makeJsonResponse(status, body, headers = {}) {
  const map = new Map(
    Object.entries({ 'content-type': 'application/json', ...headers }).map(
      ([k, v]) => [k.toLowerCase(), v],
    ),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (key) => map.get(String(key).toLowerCase()) ?? null,
    },
    json: async () => body,
    body: { cancel: async () => {} },
  };
}

// --- 1. Upload Idempotency & Resilience (useCsrfFetch, UploadContext, DropUploadPage, chunkedUpload) ---

describe('V8 Upload Idempotency & Resilience', () => {
  it('attaches err.uploadFinished unconditionally via xhr.upload.onload in useCsrfFetch.js', () => {
    const src = readFrontend('src/hooks/useCsrfFetch.js');

    const uploadOnload = extractBalancedBlock(src, 'xhr.upload.onload = () =>');
    const setFlagIdx = uploadOnload.indexOf('uploadFinished = true;');
    const onProgressGuardIdx = uploadOnload.indexOf(
      "typeof onProgress !== 'function'",
    );
    assert.ok(setFlagIdx >= 0, 'xhr.upload.onload must set uploadFinished');
    assert.ok(
      onProgressGuardIdx > setFlagIdx,
      'uploadFinished = true must execute before onProgress check',
    );

    const finishReject = extractBalancedBlock(src, 'const finishReject =');
    assert.match(
      finishReject,
      /if\s*\(\s*err instanceof ApiError\s*\)\s*\{\s*err\.uploadFinished\s*=\s*Boolean\(uploadFinished\);/,
    );

    const preXhrFalseMatches = src.match(/err\.uploadFinished\s*=\s*false;/g);
    const refreshFalseMatches = src.match(
      /refreshErr\.uploadFinished\s*=\s*false;/g,
    );
    assert.equal(preXhrFalseMatches?.length, 1);
    assert.equal(refreshFalseMatches?.length, 1);
  });

  it('restricts UploadContext batch retries strictly to 429/503 or pre-uploadFinished 0/TypeError and keeps highWaterBytes monotonic', () => {
    const src = readFrontend('src/context/UploadContext.jsx');

    assert.match(
      src,
      /const RETRYABLE_BATCH_STATUSES\s*=\s*new Set\(\[429,\s*503\]\);/,
    );

    const fnSrc = extractBalancedBlock(src, 'function isRetryableBatchError(');
    const isRetryableBatchError = new Function(
      `const RETRYABLE_BATCH_STATUSES = new Set([429, 503]); ${fnSrc}; return isRetryableBatchError;`,
    )();

    // Strictly retryable cases
    assert.equal(
      isRetryableBatchError({ httpStatus: 429, uploadFinished: false }),
      true,
    );
    assert.equal(
      isRetryableBatchError({ httpStatus: 429, uploadFinished: true }),
      true,
    );
    assert.equal(
      isRetryableBatchError({ httpStatus: 503, uploadFinished: false }),
      true,
    );
    assert.equal(
      isRetryableBatchError({ httpStatus: 503, uploadFinished: true }),
      true,
    );
    assert.equal(
      isRetryableBatchError({ httpStatus: 0, uploadFinished: false }),
      true,
    );
    assert.equal(
      isRetryableBatchError(
        Object.assign(new TypeError('Failed to fetch'), {
          uploadFinished: false,
        }),
      ),
      true,
    );

    // NEVER retry post-uploadFinished network drops / timeouts
    assert.equal(
      isRetryableBatchError({ httpStatus: 0, uploadFinished: true }),
      false,
    );
    assert.equal(
      isRetryableBatchError(
        Object.assign(new TypeError('Failed to fetch'), {
          uploadFinished: true,
        }),
      ),
      false,
    );

    // NEVER retry ambiguous / non-idempotent HTTP errors (502, 504, 408, 500, etc.)
    for (const status of [400, 401, 403, 408, 413, 500, 502, 504, 507]) {
      assert.equal(
        isRetryableBatchError({ httpStatus: status, uploadFinished: false }),
        false,
        `HTTP ${status} must NOT retry on batch upload`,
      );
      assert.equal(
        isRetryableBatchError({ httpStatus: status, uploadFinished: true }),
        false,
        `HTTP ${status} post-uploadFinished must NOT retry on batch upload`,
      );
    }

    const abortErr = new Error('Cancelled');
    abortErr.name = 'AbortError';
    assert.equal(isRetryableBatchError(abortErr), false);

    // Monotonic highWaterBytes tracking and retry detail reset
    assert.match(src, /let highWaterBytes\s*=\s*0;/);
    assert.match(
      src,
      /const monotonicPartLoaded\s*=\s*Math\.max\(\s*partBytesLoaded,\s*Math\.max\(0,\s*highWaterBytes\s*-\s*attemptedBytes\),\s*\);/,
    );
    assert.match(
      src,
      /const monotonicBatchLoaded\s*=\s*Math\.max\(\s*batchLoaded,\s*Math\.max\(0,\s*highWaterBytes\s*-\s*attemptedBytes\),\s*\);/,
    );
    assert.match(
      src,
      /highWaterBytes\s*=\s*Math\.max\(\s*highWaterBytes,\s*agg\.bytesLoaded,?\s*\);/,
    );
    assert.match(
      src,
      /else if\s*\(batchRetryAttempt\s*>\s*0\)\s*\{\s*progressToast\.update\(\{\s*detail:\s*batchTransferDetail,\s*\}\);/,
    );
  });

  it('keeps credentials: omit & zero XMLHttpRequest in DropUploadPage and retries POST strictly on 429/503', async () => {
    const src = readFrontend('src/pages/Drop/DropUploadPage.jsx');

    assert.doesNotMatch(src, /XMLHttpRequest/);
    assert.match(src, /credentials:\s*'omit'/);
    assert.match(
      src,
      /const RETRYABLE_DROP_UPLOAD_STATUSES\s*=\s*new Set\(\[429,\s*503\]\);/,
    );

    const waitSrc = extractFunctionBlock(src, 'function waitWithSignal(');
    const safeRetrySrc = extractFunctionBlock(
      src,
      'function isSafeDropRetryStatus(',
    );
    const fetchDropSrc = extractFunctionBlock(
      src,
      'async function fetchDropWithTimeout(',
    );

    const buildDropHelpers = (mockFetch) =>
      new Function(
        'fetch',
        'window',
        'INFO_TIMEOUT_MS',
        'parseRetryAfterSeconds',
        `const RETRYABLE_DROP_UPLOAD_STATUSES = new Set([429, 503]);
        ${waitSrc}
        ${safeRetrySrc}
        ${fetchDropSrc}
        return { isSafeDropRetryStatus, fetchDropWithTimeout };`,
      )(
        mockFetch,
        {
          setTimeout: globalThis.setTimeout,
          clearTimeout: globalThis.clearTimeout,
        },
        8000,
        parseRetryAfterSeconds,
      );

    // Pure status classification check
    const { isSafeDropRetryStatus } = buildDropHelpers(async () => {
      throw new Error('unused');
    });
    assert.equal(isSafeDropRetryStatus(429, 'POST'), true);
    assert.equal(isSafeDropRetryStatus(503, 'POST'), true);
    for (const status of [0, 400, 408, 409, 413, 500, 502, 504, 507]) {
      assert.equal(
        isSafeDropRetryStatus(status, 'POST'),
        false,
        `POST /drop/:token/upload must NOT retry HTTP ${status}`,
      );
    }
    assert.equal(isSafeDropRetryStatus(502, 'GET'), true);
    assert.equal(isSafeDropRetryStatus(504, 'GET'), true);

    // Runtime check: POST 502 & 504 & network TypeError must NEVER retry
    for (const status of [502, 504]) {
      let calls = 0;
      const seenCredentials = [];
      const { fetchDropWithTimeout } = buildDropHelpers(async (_url, opts) => {
        calls += 1;
        seenCredentials.push(opts.credentials);
        return makeJsonResponse(status, { error: `HTTP ${status}` });
      });
      const res = await fetchDropWithTimeout(
        '/api/drop/tok/upload',
        { method: 'POST' },
        5000,
        { maxRetries: 1, retryDelayMs: 1 },
      );
      assert.equal(res.status, status);
      assert.equal(calls, 1, `POST must not retry HTTP ${status}`);
      assert.deepEqual(seenCredentials, ['omit']);
    }

    {
      let netCalls = 0;
      const { fetchDropWithTimeout } = buildDropHelpers(async () => {
        netCalls += 1;
        throw new TypeError('Failed to fetch');
      });
      await assert.rejects(
        () =>
          fetchDropWithTimeout(
            '/api/drop/tok/upload',
            { method: 'POST' },
            5000,
            { maxRetries: 1, retryDelayMs: 1 },
          ),
        (err) => err instanceof TypeError,
      );
      assert.equal(netCalls, 1, 'POST must not retry network TypeError');
    }

    // Runtime check: POST 429 & 503 DO retry once
    for (const status of [429, 503]) {
      let calls = 0;
      const { fetchDropWithTimeout } = buildDropHelpers(async (_url, opts) => {
        calls += 1;
        assert.equal(opts.credentials, 'omit');
        if (calls === 1) {
          return makeJsonResponse(status, { error: `HTTP ${status}` });
        }
        return makeJsonResponse(200, { uploaded: 1 });
      });
      const res = await fetchDropWithTimeout(
        '/api/drop/tok/upload',
        { method: 'POST' },
        5000,
        { maxRetries: 1, retryDelayMs: 1 },
      );
      assert.equal(res.status, 200);
      assert.equal(calls, 2, `POST must retry once on HTTP ${status}`);
    }
  });

  it('retries chunkedUpload /multipart/init strictly on 429/503 and NEVER retries 502/504/408/500/network errors at runtime', async () => {
    // Unit checks on isRetryableInitError
    assert.equal(
      isRetryableInitError(new ApiError('429', { httpStatus: 429 })),
      true,
    );
    assert.equal(
      isRetryableInitError(new ApiError('503', { httpStatus: 503 })),
      true,
    );
    for (const status of [0, 400, 401, 403, 408, 500, 502, 504, 507]) {
      assert.equal(
        isRetryableInitError(new ApiError(`${status}`, { httpStatus: status })),
        false,
        `isRetryableInitError must return false for HTTP ${status}`,
      );
    }
    assert.equal(isRetryableInitError(new TypeError('net')), false);
    const abortErr = new Error('aborted');
    abortErr.name = 'AbortError';
    assert.equal(isRetryableInitError(abortErr), false);

    // Runtime test: 502, 504, 408, 500 on POST /multipart/init must NOT retry
    for (const status of [502, 504, 408, 500]) {
      let initAttempts = 0;
      let partCalls = 0;
      let deleteCalls = 0;
      const sleepLog = [];

      const fetchImpl = async (url, opts = {}) => {
        if (url.endsWith('/multipart/init')) {
          initAttempts += 1;
          return makeJsonResponse(status, { error: `HTTP ${status}` });
        }
        if (opts.method === 'DELETE') {
          deleteCalls += 1;
        }
        throw new Error(`Unexpected fetch: ${opts.method} ${url}`);
      };

      await assert.rejects(
        () =>
          uploadVideoChunked({
            file: makeFakeVideoFile(),
            folderPath: '2026/trip',
            getCsrfToken: async () => 'tok-init',
            invalidateCsrfToken: () => {},
            fetchImpl,
            putPartImpl: async () => {
              partCalls += 1;
              return { partNumber: 1, etag: '"e1"' };
            },
            sleepImpl: async (ms) => {
              sleepLog.push(ms);
            },
            waitForOnline: async () => {},
          }),
        (err) => err instanceof ApiError && err.httpStatus === status,
      );

      assert.equal(
        initAttempts,
        1,
        `/multipart/init must NOT retry HTTP ${status}`,
      );
      assert.equal(sleepLog.length, 0);
      assert.equal(partCalls, 0);
      assert.equal(deleteCalls, 0);
    }

    // Runtime test: network error (httpStatus 0) on /multipart/init must NOT retry
    {
      let initAttempts = 0;
      const sleepLog = [];
      await assert.rejects(
        () =>
          uploadVideoChunked({
            file: makeFakeVideoFile(),
            folderPath: '2026/trip',
            getCsrfToken: async () => 'tok-init',
            invalidateCsrfToken: () => {},
            fetchImpl: async (url) => {
              if (url.endsWith('/multipart/init')) {
                initAttempts += 1;
                throw new TypeError('Failed to fetch');
              }
              throw new Error(`Unexpected fetch: ${url}`);
            },
            putPartImpl: async () => ({ partNumber: 1, etag: '"e1"' }),
            sleepImpl: async (ms) => {
              sleepLog.push(ms);
            },
            waitForOnline: async () => {},
          }),
        (err) => err instanceof ApiError && err.httpStatus === 0,
      );
      assert.equal(initAttempts, 1);
      assert.equal(sleepLog.length, 0);
    }

    // Runtime test: 429 on /multipart/init DOES retry and succeeds on attempt 2
    {
      let initAttempts = 0;
      const sleepLog = [];
      const fetchImpl = async (url) => {
        if (url.endsWith('/multipart/init')) {
          initAttempts += 1;
          if (initAttempts === 1) {
            return makeJsonResponse(
              429,
              { error: 'Too many requests' },
              { 'retry-after': '2' },
            );
          }
          return makeJsonResponse(201, {
            status: 'success',
            uploadId: 'u-429-ok',
            partSize: 7 * 1024 * 1024,
            totalParts: 1,
            statusKey: 'processing/2026/trip/status-429.json',
          });
        }
        if (url.endsWith('/u-429-ok/complete')) {
          return makeJsonResponse(200, {
            status: 'success',
            file: {
              success: true,
              kind: 'video',
              filename: 'clip.mp4',
              statusKey: 'processing/2026/trip/status-429.json',
            },
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      };

      const res = await uploadVideoChunked({
        file: makeFakeVideoFile(),
        folderPath: '2026/trip',
        getCsrfToken: async () => 'tok-429',
        invalidateCsrfToken: () => {},
        fetchImpl,
        putPartImpl: async () => ({ partNumber: 1, etag: '"e1"' }),
        sleepImpl: async (ms) => {
          sleepLog.push(ms);
        },
        waitForOnline: async () => {},
      });

      assert.equal(initAttempts, 2);
      assert.equal(sleepLog.length, 1);
      assert.ok(sleepLog[0] >= 2000);
      assert.equal(res.file?.statusKey, 'processing/2026/trip/status-429.json');
    }
  });
});

// --- 2. Localized Specific Error Codes (PLACES_LIMIT_REACHED & TOKENS_LIMIT_REACHED) ---

describe('V8 Specific Limit Error Codes in apiResponse.js', () => {
  it('resolves PLACES_LIMIT_REACHED and TOKENS_LIMIT_REACHED to their specific RU & EN messages instead of QUOTA_REACHED', async () => {
    try {
      for (const [lang, dict, quotaText] of [
        ['ru', ru, 'Лимит загрузок исчерпан'],
        ['en', en, 'Upload limit reached'],
      ]) {
        setLanguageLocal(lang);

        assert.equal(t('errors.codes.QUOTA_REACHED'), quotaText);

        for (const code of ['PLACES_LIMIT_REACHED', 'TOKENS_LIMIT_REACHED']) {
          const expected = dict[`errors.codes.${code}`];
          assert.ok(expected && expected.length > 0);
          assert.notEqual(expected, quotaText);
          assert.notEqual(expected, 'Лимит загрузок исчерпан');

          assert.equal(
            normalizeServerErrorMessage('raw fallback', 409, { code }),
            expected,
          );
          assert.equal(
            normalizeServerErrorMessage('raw fallback', 409, {
              code: code.toLowerCase(),
            }),
            expected,
          );

          await assert.rejects(
            () =>
              parseApiResponse(
                makeJsonResponse(409, {
                  status: 'warning',
                  code,
                  error: 'limit reached',
                }),
              ),
            (err) =>
              err instanceof ApiError &&
              err.httpStatus === 409 &&
              err.code === code &&
              err.message === expected &&
              err.message !== quotaText &&
              err.message !== 'Лимит загрузок исчерпан',
          );
        }

        // QUOTA_REACHED continues to resolve to its upload quota message
        assert.equal(
          normalizeServerErrorMessage('raw fallback', 409, {
            code: 'QUOTA_REACHED',
          }),
          quotaText,
        );
      }
    } finally {
      setLanguageLocal('ru');
    }
  });
});

// --- 3. OfflineBanner Dataset, InstallBanner Suppression & CSS Clearances ---

describe('V8 OfflineBanner & InstallBanner Collision Clearances', () => {
  it('syncs document.documentElement.dataset.offlineBanner in OfflineBanner.jsx and cleans it up', () => {
    const src = readFrontend('src/components/OfflineBanner/OfflineBanner.jsx');
    assert.match(
      src,
      /const isBannerVisible\s*=\s*!isOnline\s*\|\|\s*showReconnected;/,
    );
    assert.match(
      src,
      /document\.documentElement\.dataset\.offlineBanner\s*=\s*'true';/,
    );
    const deleteMatches = src.match(
      /delete document\.documentElement\.dataset\.offlineBanner;/g,
    );
    assert.ok(
      (deleteMatches?.length || 0) >= 2,
      'OfflineBanner must clear dataset.offlineBanner both when hidden and on cleanup',
    );
  });

  it('hides InstallBanner whenever !isOnline', () => {
    const src = readFrontend('src/components/InstallBanner/InstallBanner.jsx');
    assert.match(src, /useOnlineStatus/);
    assert.match(src, /const\s*\{\s*isOnline\s*\}\s*=\s*useOnlineStatus\(\);/);
    assert.match(
      src,
      /if\s*\(\s*!isOnline\s*\|\|[\s\S]*?\)\s*\{\s*return null;/,
    );
  });

  it('raises ScrollTopFab and UploadPanel sticky actions above OfflineBanner', () => {
    const headerCss = readFrontend('src/components/Header/Header.module.css');
    const shareCss = readFrontend('src/pages/Share/ShareView.module.css');
    const uploadCss = readFrontend(
      'src/components/UploadPanel/UploadPanel.module.css',
    );

    const scrollTopClearanceRe =
      /@media\s*\(max-width:\s*640px\)\s*\{[\s\S]*?:global\(html\[data-offline-banner='true'\]\)\s+\.scrollTopFab\s*\{[\s\S]*?bottom:\s*calc\(max\(18px,\s*env\(safe-area-inset-bottom,\s*0px\)\)\s*\+\s*72px\);/;

    assert.match(headerCss, scrollTopClearanceRe);
    assert.match(shareCss, scrollTopClearanceRe);
    assert.match(
      uploadCss,
      /:global\(html\[data-offline-banner='true'\]\)\s+\.actionsSticky\s*\{[\s\S]*?bottom:\s*calc\(max\(12px,\s*env\(safe-area-inset-bottom,\s*0px\)\)\s*\+\s*72px\);/,
    );
  });
});

// --- 4. Narrow Mobile Wrapping & Grid Reflow (GalleryEdit & FamilyStats) ---

describe('V8 Narrow Mobile Overflow & Wrapping Fixes', () => {
  it('enables wrapping and single-column narrow breakpoints in GalleryEdit.module.css', () => {
    const css = readFrontend('src/pages/Gallery/GalleryEdit.module.css');

    const albumActionsBtnRule = extractBalancedBlock(
      css,
      '.albumCardActions > a,\n.albumCardActions > button',
    );
    assert.match(albumActionsBtnRule, /min-width:\s*0;/);
    assert.match(albumActionsBtnRule, /white-space:\s*normal;/);
    assert.match(albumActionsBtnRule, /text-align:\s*center;/);
    assert.match(albumActionsBtnRule, /overflow-wrap:\s*break-word;/);
    assert.match(albumActionsBtnRule, /height:\s*auto;/);

    const rootPendingBtnRule = extractBalancedBlock(
      css,
      '.rootPendingActions button,\n.rootPendingActionBtn',
    );
    assert.match(rootPendingBtnRule, /min-width:\s*0;/);
    assert.match(rootPendingBtnRule, /white-space:\s*normal;/);
    assert.match(rootPendingBtnRule, /overflow-wrap:\s*break-word;/);

    const media520 = extractBalancedBlock(css, '@media (max-width: 520px)');
    assert.match(media520, /\.sectionHeadLeft\s*\{[\s\S]*?flex:\s*1 1 0;/);

    const media420 = extractBalancedBlock(css, '@media (max-width: 420px)');
    assert.match(
      media420,
      /\.rootPendingGrid\s*\{[\s\S]*?grid-template-columns:\s*1fr;/,
    );

    const media380 = extractBalancedBlock(css, '@media (max-width: 380px)');
    assert.match(
      media380,
      /\.albumCardActions\s*\{[\s\S]*?grid-template-columns:\s*1fr;/,
    );
  });

  it('constrains and wraps onlinePill cleanly at <= 380px in FamilyStats.module.css', () => {
    const css = readFrontend('src/pages/Stats/FamilyStats.module.css');

    const statTileRule = extractBalancedBlock(css, '.statTile {');
    assert.match(statTileRule, /min-width:\s*0;/);

    const statValueRowRule = extractBalancedBlock(css, '.statValueRow {');
    assert.match(statValueRowRule, /min-width:\s*0;/);

    const onlinePillRule = extractBalancedBlock(css, '.onlinePill {');
    assert.match(onlinePillRule, /max-width:\s*100%;/);
    assert.match(onlinePillRule, /min-width:\s*0;/);
    assert.match(onlinePillRule, /box-sizing:\s*border-box;/);

    const media380 = extractBalancedBlock(css, '@media (max-width: 380px)');
    assert.match(
      media380,
      /\.onlinePill\s*\{[\s\S]*?white-space:\s*normal;[\s\S]*?text-align:\s*center;[\s\S]*?overflow-wrap:\s*break-word;/,
    );
  });
});

// --- 5. GalleryEdit Cache Preservation & Upload Config Timeout ---

describe('V8 GalleryEdit Cache Preservation & Upload Config 8000ms Timeout', () => {
  const editSrc = readFrontend('src/pages/Gallery/GalleryEdit.jsx');

  it('avoids redundant invalidateAllGalleryCaches() in handleRestoreRootPendingItem and handleSubmitBatchGeo', () => {
    const restoreBody = extractBalancedBlock(
      editSrc,
      'const handleRestoreRootPendingItem = useCallback(',
      '(',
      ')',
    );
    assert.match(restoreBody, /invalidateGalleryFolderCache\(folderPath\);/);
    assert.doesNotMatch(restoreBody, /invalidateAllGalleryCaches\(/);

    const batchGeoBody = extractBalancedBlock(
      editSrc,
      'const handleSubmitBatchGeo = useCallback(',
      '(',
      ')',
    );
    assert.match(
      batchGeoBody,
      /invalidateGalleryFolderCache\(folderSnapshot\);/,
    );
    assert.doesNotMatch(batchGeoBody, /invalidateAllGalleryCaches\(/);
  });

  it('enforces an 8000ms AbortController timeout on UPLOAD_CONFIG_API fetch', () => {
    assert.match(editSrc, /const UPLOAD_CONFIG_TIMEOUT_MS\s*=\s*8000;/);

    const fetchIdx = editSrc.indexOf('fetch(UPLOAD_CONFIG_API');
    assert.ok(fetchIdx > 0, 'Could not find fetch(UPLOAD_CONFIG_API');
    const effectStart = editSrc.lastIndexOf('useEffect(() => {', fetchIdx);
    assert.ok(effectStart >= 0, 'Could not find UPLOAD_CONFIG_API useEffect');
    const effectBlock = extractBalancedBlock(
      editSrc.slice(effectStart),
      'useEffect(() => {',
      '(',
      ')',
    );

    assert.match(
      effectBlock,
      /const requestController\s*=\s*new AbortController\(\);/,
    );
    assert.match(
      effectBlock,
      /const timeoutId\s*=\s*window\.setTimeout\(\(\)\s*=>\s*\{\s*requestController\.abort\(\);\s*\},\s*UPLOAD_CONFIG_TIMEOUT_MS\);/,
    );
    assert.match(
      effectBlock,
      /fetch\(UPLOAD_CONFIG_API,\s*\{[\s\S]*?signal:\s*requestController\.signal/,
    );
    assert.match(effectBlock, /window\.clearTimeout\(timeoutId\);/);
    assert.match(
      effectBlock,
      /if\s*\(isMountedRef\.current\s*&&\s*!controller\.signal\.aborted\)\s*\{\s*setUploadConfigLoaded\(true\);/,
    );
  });
});

// --- 6. PhotoMap Single-Tile 1-Shot Retry Guard ---

describe('V8 PhotoMap Single-Tile 1-Shot Retry Guard', () => {
  it('retries a single failed viewport tile once after SINGLE_TILE_RETRY_DELAY_MS before triggering Streets fallback', () => {
    const src = readFrontend('src/components/PhotoMap/PhotoMap.jsx');

    assert.match(src, /const SINGLE_TILE_RETRY_DELAY_MS\s*=\s*350;/);
    assert.match(
      src,
      /const singleTileRetryRef\s*=\s*useRef\(\{\s*key:\s*null,\s*targetEpoch:\s*-1\s*\}\);/,
    );

    const evalBlock = extractBalancedBlock(
      src,
      'const evaluateTileFallback = useCallback(',
      '(',
      ')',
    );
    assert.match(
      evalBlock,
      /if\s*\(loadedCount\s*===\s*0\s*&&\s*errorCount\s*>=\s*currentTiles\.length\)/,
    );
    assert.match(evalBlock, /if\s*\(currentTiles\.length\s*===\s*1\)/);
    assert.match(evalBlock, /targetEpoch:\s*currentEpoch\s*\+\s*1/);
    assert.match(
      evalBlock,
      /window\.setTimeout\([\s\S]*?setTileRetryEpoch\(\(prev\)\s*=>\s*prev\s*\+\s*1\)[\s\S]*?SINGLE_TILE_RETRY_DELAY_MS\)/,
    );
    assert.match(evalBlock, /setStreetsUnavailableFallback\(true\);/);

    // Verify cleanup on load, mode switch, reconnect, and unmount
    assert.ok(
      (src.match(/clearSingleTileRetryTimer\(\);/g)?.length || 0) >= 5,
      'PhotoMap must clear single-tile retry timer across load/pan/mode/reconnect/unmount',
    );
  });
});

// --- 7. Masonry loadMore Column Stability (GalleryView & ShareView) ---

describe('V8 Masonry loadMore Column Stability (GalleryView & ShareView)', () => {
  const gallerySrc = readFrontend('src/pages/Gallery/GalleryView.jsx');
  const shareSrc = readFrontend('src/pages/Share/ShareView.jsx');

  function extractBuildColumns(source) {
    const fnSrc = extractBalancedBlock(source, 'function buildColumns(');
    return new Function(`${fnSrc}; return buildColumns;`)();
  }

  function mapItemPositions(columns) {
    const pos = new Map();
    columns.forEach((col, colIdx) => {
      col.forEach((itemIdx, rowIdx) => {
        pos.set(itemIdx, { colIdx, rowIdx });
      });
    });
    return pos;
  }

  // Page 1 intentionally creates an uneven tail so tail-rebalance DOES trigger when enabled
  const page1 = [
    { key: 'p1-0', width: 4000, height: 3000 },
    { key: 'p1-1', width: 4000, height: 3000 },
    { key: 'p1-2', width: 4000, height: 3000 },
    { key: 'p1-3', width: 4000, height: 3000 },
    { key: 'p1-4', width: 4000, height: 3000 },
    { key: 'p1-5', width: 4000, height: 3000 },
    { key: 'p1-6', width: 4000, height: 3000 },
    { key: 'p1-7', width: 4000, height: 3000 },
    { key: 'p1-8', width: 2000, height: 4200 }, // tall portrait creating tail imbalance
    { key: 'p1-9', width: 4000, height: 2000 },
    { key: 'p1-10', width: 4000, height: 2000 },
    { key: 'p1-11', width: 4000, height: 2000 },
    { key: 'p1-12', width: 2000, height: 4400 }, // second tall portrait on tail
  ];

  const page2 = [
    { key: 'p2-0', width: 3000, height: 4000 },
    { key: 'p2-1', width: 4000, height: 2600 },
    { key: 'p2-2', width: 3000, height: 4500 },
    { key: 'p2-3', width: 4000, height: 3000 },
    { key: 'p2-4', width: 2400, height: 3600 },
    { key: 'p2-5', width: 4000, height: 2250 },
    { key: 'p2-6', width: 3000, height: 4000 },
    { key: 'p2-7', width: 4000, height: 3000 },
  ];

  for (const [label, src] of [
    ['GalleryView.jsx', gallerySrc],
    ['ShareView.jsx', shareSrc],
  ]) {
    it(`gates allowTailRebalance on !hasMore and keeps 100% of page-1 columns stable on loadMore append in ${label}`, () => {
      assert.match(src, /const hasMore\s*=\s*nextOffset\s*!==\s*null;/);
      assert.match(
        src,
        /buildColumns\(visibleItems,\s*columnCount,\s*!hasMore\)/,
      );
      assert.match(
        src,
        /if\s*\(allowTailRebalance\s*&&\s*safeCols\s*>\s*1\s*&&\s*items\.length\s*>\s*safeCols\)/,
      );

      const buildColumns = extractBuildColumns(src);

      // Verify dataset actually triggers tail rebalance when allowed (non-trivial test)
      const colsRebalanced = buildColumns(page1, 4, true);
      const colsGreedy = buildColumns(page1, 4, false);
      assert.notDeepEqual(
        colsRebalanced,
        colsGreedy,
        `${label}: tail rebalance must actively adjust uneven tail when hasMore=false`,
      );

      // Simulate loadMore append while hasMore=true -> ZERO page-1 items may change column or row
      const colsAfterAppend = buildColumns([...page1, ...page2], 4, false);
      const beforePos = mapItemPositions(colsGreedy);
      const afterPos = mapItemPositions(colsAfterAppend);

      let movedCount = 0;
      for (let idx = 0; idx < page1.length; idx += 1) {
        const b = beforePos.get(idx);
        const a = afterPos.get(idx);
        assert.ok(b && a);
        if (b.colIdx !== a.colIdx || b.rowIdx !== a.rowIdx) {
          movedCount += 1;
        }
      }
      assert.equal(
        movedCount,
        0,
        `${label}: expected 0 page-1 tiles to move on loadMore append`,
      );

      // Final page (hasMore=false, default allowTailRebalance=true) preserves all items exactly once
      const finalCols = buildColumns([...page1, ...page2], 4);
      const flattened = finalCols.flat().sort((a, b) => a - b);
      assert.deepEqual(
        flattened,
        Array.from({ length: page1.length + page2.length }, (_, i) => i),
      );
    });
  }

  it('also supports object option { allowTailRebalance: false } in GalleryView buildColumns', () => {
    const buildColumns = extractBuildColumns(gallerySrc);
    assert.deepEqual(
      buildColumns(page1, 4, { allowTailRebalance: false }),
      buildColumns(page1, 4, false),
    );
  });
});

// --- 8. LocationPicker .savePlaceBox Escape Handler ---

describe('V8 LocationPicker .savePlaceBox Escape Containment', () => {
  it('handles Escape on the .savePlaceBox container with nativeEvent.stopPropagation() and focus restore', () => {
    const src = readFrontend('src/components/PhotoMap/LocationPicker.jsx');

    const saveBoxIdx = src.indexOf('className={styles.savePlaceBox}');
    assert.ok(saveBoxIdx >= 0);
    const saveBoxChunk = src.slice(saveBoxIdx, saveBoxIdx + 2000);

    assert.match(saveBoxChunk, /onKeyDown=\{\(e\)\s*=>\s*\{/);
    assert.match(
      saveBoxChunk,
      /e\.key\s*===\s*'Enter'\s*&&\s*e\.target\s*===\s*placeNameInputRef\.current/,
    );
    assert.match(
      saveBoxChunk,
      /else if\s*\(e\.key\s*===\s*'Escape'\)\s*\{[\s\S]*?e\.preventDefault\(\);[\s\S]*?e\.stopPropagation\(\);[\s\S]*?e\.nativeEvent\?\.stopPropagation\?\.\(\);[\s\S]*?setSaveFormOpen\(false\);[\s\S]*?saveTriggerBtnRef\.current\?\.focus\(\);/,
    );

    const inputStart = saveBoxChunk.indexOf('<input');
    const inputEnd = saveBoxChunk.indexOf('/>', inputStart);
    assert.ok(inputStart > 0 && inputEnd > inputStart);
    const inputTag = saveBoxChunk.slice(inputStart, inputEnd + 2);
    assert.doesNotMatch(
      inputTag,
      /onKeyDown=/,
      'Escape/Enter handling must live on .savePlaceBox container rather than only on the input',
    );
  });
});
