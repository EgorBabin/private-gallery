import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ApiError } from '../src/utils/apiResponse.js';
import {
  MAX_UNCONFIRMED_TRANSFER_PERCENT,
  UploadSpeedTracker,
  computeBatchProgressAccounting,
  uploadVideoChunked,
} from '../src/utils/chunkedUpload.js';
import {
  CSRF_FETCH_TIMEOUT_MS,
  getCsrfToken,
  invalidateCsrfToken,
} from '../src/utils/csrfToken.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_ROOT = path.resolve(__dirname, '..');

function readFrontend(relPath) {
  return fs.readFileSync(path.join(FRONTEND_ROOT, relPath), 'utf8');
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeFile(totalSize, { name = 'clip.mp4' } = {}) {
  return {
    name,
    type: 'video/mp4',
    size: totalSize,
    slice(start, end) {
      const clampedStart = Math.max(0, start);
      const clampedEnd = Math.min(totalSize, end);
      return {
        start: clampedStart,
        end: clampedEnd,
        size: Math.max(0, clampedEnd - clampedStart),
      };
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
  };
}

describe('Fix 1 [#517 #8] — Bounded & abortable getCsrfToken() across csrfToken, chunkedUpload & useCsrfFetch', () => {
  it('supports shared in-flight callers when one caller aborts without breaking remaining callers', async () => {
    invalidateCsrfToken();
    const pending = createDeferred();
    let sharedSignal = null;
    let fetchCount = 0;

    const mockFetch = async (_url, init) => {
      fetchCount += 1;
      sharedSignal = init?.signal;
      return pending.promise;
    };

    const acA = new AbortController();
    const acB = new AbortController();

    const pA = getCsrfToken({
      fetchImpl: mockFetch,
      signal: acA.signal,
      timeoutMs: 5000,
    });
    const pB = getCsrfToken({
      fetchImpl: mockFetch,
      signal: acB.signal,
      timeoutMs: 5000,
    });

    assert.equal(fetchCount, 1);
    assert.ok(sharedSignal);
    assert.equal(sharedSignal.aborted, false);

    // Caller A cancels -> A rejects with AbortError, shared fetch stays alive for Caller B!
    acA.abort();
    await assert.rejects(pA, (err) => err?.name === 'AbortError');
    assert.equal(sharedSignal.aborted, false);

    pending.resolve(makeJsonResponse(200, { csrfToken: 'shared-tok-1' }));
    assert.equal(await pB, 'shared-tok-1');
    invalidateCsrfToken();
  });

  it('aborts the underlying fetch socket when ALL waiting callers abort or time out, and recovers cleanly', async () => {
    invalidateCsrfToken();
    const signals = [];
    const mockFetch = async (_url, init) => {
      signals.push(init?.signal);
      return new Promise(() => {});
    };

    // Two waiters both abort -> underlying fetch signal aborts on the second abort
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = getCsrfToken({
      fetchImpl: mockFetch,
      signal: ac1.signal,
      timeoutMs: 5000,
    });
    const p2 = getCsrfToken({
      fetchImpl: mockFetch,
      signal: ac2.signal,
      timeoutMs: 5000,
    });
    ac1.abort();
    await assert.rejects(p1, (err) => err?.name === 'AbortError');
    assert.equal(signals[0].aborted, false);
    ac2.abort();
    await assert.rejects(p2, (err) => err?.name === 'AbortError');
    assert.equal(signals[0].aborted, true);

    // Bounded timeout rejects with retryable ApiError(httpStatus: 0, isTimeout: true) and aborts socket
    assert.equal(CSRF_FETCH_TIMEOUT_MS, 15_000);
    const startedAt = Date.now();
    await assert.rejects(
      () => getCsrfToken({ fetchImpl: mockFetch, timeoutMs: 40 }),
      (err) =>
        err instanceof ApiError &&
        err.httpStatus === 0 &&
        err.isTimeout === true,
    );
    assert.equal(signals[1].aborted, true);
    assert.ok(Date.now() - startedAt < 1000);

    // Next call starts a fresh fetch cleanly
    const fresh = await getCsrfToken({
      fetchImpl: async () =>
        makeJsonResponse(200, { csrfToken: 'recovered-tok' }),
    });
    assert.equal(fresh, 'recovered-tok');
    invalidateCsrfToken();
  });

  it('never deadlocks Cancel when getCsrfToken hangs inside uploadSinglePartWithRetry and runs DELETE cleanup', async () => {
    const file = createFakeFile(2000);
    const cancelController = new AbortController();
    const deleteCalls = [];
    let partCsrfSignal = null;
    let csrfCalls = 0;

    const fetchImpl = async (url, opts = {}) => {
      if (url.endsWith('/init')) {
        return makeJsonResponse(201, {
          status: 'success',
          uploadId: 'up-csrf-hang',
          partSize: 2000,
          totalParts: 1,
        });
      }
      if (opts.method === 'DELETE' && url.endsWith('/up-csrf-hang')) {
        deleteCalls.push(url);
        return makeJsonResponse(200, { status: 'success', aborted: true });
      }
      throw new Error(`Unexpected call: ${opts.method} ${url}`);
    };

    const getCsrfTokenHangingOnPart = async ({ signal } = {}) => {
      csrfCalls += 1;
      if (csrfCalls === 1) return 'init-tok';
      if (csrfCalls === 2) {
        partCsrfSignal = signal;
        setTimeout(() => cancelController.abort(), 15);
        // Simulate stalled network socket that ignores signal
        return new Promise(() => {});
      }
      return 'cleanup-tok';
    };

    const startedAt = Date.now();
    await assert.rejects(
      () =>
        uploadVideoChunked({
          file,
          folderPath: '2026/trip',
          signal: cancelController.signal,
          controlTimeoutMs: 5000,
          fetchImpl,
          putPartImpl: async () => {
            throw new Error('putPartImpl should not run when CSRF hung');
          },
          getCsrfToken: getCsrfTokenHangingOnPart,
          invalidateCsrfToken: () => {},
        }),
      (err) => err?.name === 'AbortError',
    );

    assert.ok(Date.now() - startedAt < 1000);
    assert.ok(partCsrfSignal?.aborted, 'part CSRF signal must be aborted');
    assert.equal(deleteCalls.length, 1);
  });

  it('retries uploadSinglePartWithRetry when getCsrfToken hits bounded controlTimeoutMs', async () => {
    const file = createFakeFile(1000);
    let csrfCalls = 0;

    const res = await uploadVideoChunked({
      file,
      folderPath: '2026/trip',
      controlTimeoutMs: 40,
      fetchImpl: async (url) => {
        if (url.endsWith('/init')) {
          return makeJsonResponse(201, {
            status: 'success',
            uploadId: 'up-csrf-timeout',
            partSize: 1000,
            totalParts: 1,
          });
        }
        if (url.endsWith('/complete')) {
          return makeJsonResponse(200, {
            status: 'success',
            file: { success: true, statusKey: 'status/after-timeout.json' },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
      putPartImpl: async ({ token, onProgress }) => {
        assert.equal(token, 'tok-retry-ok');
        onProgress(1000);
        return { status: 'success', partNumber: 1, etag: 'e1' };
      },
      getCsrfToken: async () => {
        csrfCalls += 1;
        if (csrfCalls === 1) return 'tok-init';
        if (csrfCalls === 2) return new Promise(() => {}); // times out at 40ms
        return 'tok-retry-ok';
      },
      invalidateCsrfToken: () => {},
      sleepImpl: async () => {},
    });

    assert.equal(res.file.statusKey, 'status/after-timeout.json');
    assert.ok(csrfCalls >= 3);
  });

  it('passes signal and bounded CSRF_FETCH_TIMEOUT_MS in useCsrfFetch & useCsrfUpload', () => {
    const src = readFrontend('src/hooks/useCsrfFetch.js');
    assert.match(src, /CSRF_FETCH_TIMEOUT_MS/);
    assert.match(
      src,
      /getCsrfToken\(\{\s*signal,\s*timeoutMs:\s*CSRF_FETCH_TIMEOUT_MS,\s*\}\)/,
    );
    assert.match(
      src,
      /getCsrfToken\(\{\s*forceRefresh:\s*true,\s*failedToken:\s*activeToken,\s*signal,\s*timeoutMs:\s*CSRF_FETCH_TIMEOUT_MS,\s*\}\)/,
    );
  });
});

describe('Fix 2 [#517 #12, #13, #14] — UploadContext authEndedRef, cancel teardown lock & calm 99% cap / zero speed', () => {
  it('zeros speed when remaining <= 0 and caps unconfirmed transfer progress at 99% until serverConfirmed', () => {
    let clock = 1000;
    const tracker = new UploadSpeedTracker({
      windowMs: 5000,
      minElapsedMs: 200,
      now: () => clock,
    });
    tracker.record(0, clock);
    clock += 1000;
    tracker.record(10 * 1024 * 1024, clock);

    const mid = tracker.getStats(5 * 1024 * 1024);
    assert.ok(mid.speedBytesPerSec > 0);
    assert.ok(mid.etaSec > 0);

    // Remaining <= 0 MUST return speedBytesPerSec: 0 and etaSec: null
    assert.deepEqual(tracker.getStats(0), {
      speedBytesPerSec: 0,
      etaSec: null,
    });
    assert.deepEqual(tracker.getStats(-50), {
      speedBytesPerSec: 0,
      etaSec: null,
    });

    // Unconfirmed uploadFinished stays capped at 99%
    assert.equal(MAX_UNCONFIRMED_TRANSFER_PERCENT, 99);
    const pendingConfirm = computeBatchProgressAccounting({
      attemptedBytes: 0,
      batchLoadedBytes: 50_000_000,
      batchTotalBytes: 50_000_000,
      totalBytes: 50_000_000,
      uploadFinished: true,
      serverConfirmed: false,
    });
    assert.equal(pendingConfirm.exactPercent, 99);
    assert.equal(pendingConfirm.percent, 99);

    const confirmed = computeBatchProgressAccounting({
      attemptedBytes: 50_000_000,
      batchLoadedBytes: 0,
      batchTotalBytes: 0,
      totalBytes: 50_000_000,
      uploadFinished: true,
      serverConfirmed: true,
    });
    assert.equal(confirmed.exactPercent, 100);
    assert.equal(confirmed.percent, 100);
  });

  it('caps uploadVideoChunked progress at <= 99% and zeros speed during cover/finalize, emitting 100% only after /complete OK', async () => {
    const file = createFakeFile(4000);
    const coverFile = new Blob(['cover-bytes'], { type: 'image/jpeg' });
    let clock = 5000;
    let completeResolved = false;
    const eventsBeforeComplete = [];
    const eventsAfterComplete = [];

    await uploadVideoChunked({
      file,
      coverFile,
      folderPath: '2026/trip',
      concurrency: 1,
      progressIntervalMs: 0,
      now: () => clock,
      fetchImpl: async (url) => {
        if (url.endsWith('/init')) {
          return makeJsonResponse(201, {
            status: 'success',
            uploadId: 'up-calm',
            partSize: 2000,
            totalParts: 2,
          });
        }
        if (url.endsWith('/cover')) {
          return makeJsonResponse(200, { status: 'success' });
        }
        if (url.endsWith('/complete')) {
          completeResolved = true;
          return makeJsonResponse(200, {
            status: 'success',
            file: { success: true, statusKey: 'status/calm.json' },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
      putPartImpl: async ({ chunk, onProgress }) => {
        clock += 500;
        onProgress(chunk.size / 2);
        clock += 500;
        onProgress(chunk.size);
        return { status: 'success', etag: 'e' };
      },
      getCsrfToken: async () => 'tok',
      invalidateCsrfToken: () => {},
      onProgress: (ev) => {
        if (completeResolved) {
          eventsAfterComplete.push(ev);
        } else {
          eventsBeforeComplete.push(ev);
        }
      },
    });

    assert.ok(eventsBeforeComplete.length > 0);
    for (const ev of eventsBeforeComplete) {
      assert.ok(
        ev.exactPercent <= 99 && ev.percent <= 99,
        `Unconfirmed progress must stay <= 99%, got ${ev.exactPercent}`,
      );
      assert.equal(ev.confirmed, false);
    }

    // Cover & finalizing progress events must zero out displayed speed
    const finalizeEvent = eventsBeforeComplete[eventsBeforeComplete.length - 1];
    assert.equal(finalizeEvent.speedBytesPerSec, 0);
    assert.equal(finalizeEvent.etaSec, null);

    // Final event emitted after /complete resolves hits 100% with speed=0
    assert.equal(eventsAfterComplete.length, 1);
    assert.equal(eventsAfterComplete[0].exactPercent, 100);
    assert.equal(eventsAfterComplete[0].percent, 100);
    assert.equal(eventsAfterComplete[0].confirmed, true);
    assert.equal(eventsAfterComplete[0].speedBytesPerSec, 0);
    assert.equal(eventsAfterComplete[0].etaSec, null);
  });

  it('UploadContext tracks authEndedRef on logout/unauthorized and keeps isUploading locked until finally settles', () => {
    const src = readFrontend('src/context/UploadContext.jsx');
    assert.match(src, /const authEndedRef = useRef\(false\);/);
    assert.match(
      src,
      /const onAuthEnded = \(\) => \{\s*authEndedRef\.current = true;\s*abortEverything\(\);\s*\};/,
    );
    assert.match(
      src,
      /const endedByAuth = wasUnauthorized \|\| authEndedRef\.current;\s*if \(!isMountedRef\.current \|\| endedByAuth\) \{\s*dismissUploadToast\(\);/,
    );
    assert.match(
      src,
      /if \(authEndedRef\.current \|\| pollController\.signal\.aborted\) \{\s*return;\s*\}\s*setLastUploadFolder\(folderPath\);/,
    );

    // cancelUpload and toast onCancel MUST NOT unlock isUploadingRef synchronously before finally
    assert.match(
      src,
      /const cancelUpload = useCallback\(\(\) => \{\s*const activeController = uploadAbortRef\.current;\s*if \(activeController && !activeController\.signal\.aborted\) \{\s*activeController\.abort\(\);\s*\}\s*\}, \[\]\);/,
    );
    assert.match(
      src,
      /onCancel:\s*\(\) => \{\s*if \(!abortController\.signal\.aborted\) \{\s*abortController\.abort\(\);\s*\}\s*\},/,
    );
  });
});

describe('Fix 3 [#517 #5, #6, #7, #17, #18] — GalleryEdit race guards, Set mutex & folder-switch resets', () => {
  const src = readFrontend('src/pages/Gallery/GalleryEdit.jsx');

  it('guards handleSaveAlbumMap with folderSnapshot, cardIdSnapshot & saveSeq so album switching never clobbers next album form', () => {
    assert.match(
      src,
      /const handleSaveAlbumMap = useCallback\(async \(\) => \{[\s\S]*?const folderSnapshot = activeFolderPathRef\.current;[\s\S]*?const cardIdSnapshot = activeCard\.id;[\s\S]*?const saveSeq = \+\+saveAlbumMapSeqRef\.current;[\s\S]*?if \(\s*activeFolderPathRef\.current === folderSnapshot &&\s*syncedMapCardIdRef\.current === cardIdSnapshot\s*\) \{\s*setAlbumMapForm\([\s\S]*?setAlbumMapDirty\(false\);[\s\S]*?\}[\s\S]*?if \(saveAlbumMapSeqRef\.current === saveSeq\) \{\s*savingAlbumMapRef\.current = false;/,
    );
  });

  it('aborts silent GET /previews & clears timers in all 4 unified media mutation handlers and protects galleryPendingDeleteItems when reorderDirty', () => {
    assert.match(
      src,
      /const cancelPendingGalleryLoads = useCallback\(\(\) => \{\s*galleryLoadAbortRef\.current\?\.abort\(\);\s*galleryLoadAbortRef\.current = null;\s*galleryLoadSeqRef\.current \+= 1;\s*clearSoftDeleteRefreshTimers\(\);\s*\}/,
    );
    // All 4 unified media mutation handlers (handleRestoreMediaItem, handleSubmitBatchGeo x2,
    // handleUndoBatchSoftDelete, handleBatchSoftDelete) call cancelPendingGalleryLoads()
    const calls = src.match(/cancelPendingGalleryLoads\(\);/g) || [];
    assert.ok(
      calls.length >= 5,
      `Expected >= 5 cancelPendingGalleryLoads() calls across the 4 media mutation handlers, found ${calls.length}`,
    );
    assert.match(
      src,
      /const handleRestoreMediaItem = useCallback\([\s\S]*?cancelPendingGalleryLoads\(\);/,
    );
    assert.match(
      src,
      /const handleSubmitBatchGeo = useCallback\([\s\S]*?cancelPendingGalleryLoads\(\);[\s\S]*?cancelPendingGalleryLoads\(\);/,
    );
    assert.match(
      src,
      /const handleUndoBatchSoftDelete = useCallback\([\s\S]*?cancelPendingGalleryLoads\(\);/,
    );
    assert.match(
      src,
      /const handleBatchSoftDelete = async \(\) => \{[\s\S]*?cancelPendingGalleryLoads\(\);/,
    );

    // Silent loadGalleryItems never overwrites galleryPendingDeleteItems while reorderDirtyRef is true
    assert.doesNotMatch(
      src,
      /if \(silent && reorderDirtyRef\.current\) \{\s*setGalleryPendingDeleteItems\(pendingItems\);/,
    );
    assert.match(
      src,
      /if \(\s*silent &&\s*\(reorderDirtyRef\.current \|\|\s*mediaActionBusyKeysRef\.current\.size > 0 \|\|\s*batchBusyRef\.current \|\|\s*batchGeoSavingRef\.current \|\|\s*savingReorderRef\.current \|\|\s*sortingByDateRef\.current\)\s*\) \{\s*return;\s*\}/,
    );
  });

  it('uses mediaActionBusyKeysRef Set mutex, adds synchronous ref guards to all mutations, guards handleSubmitBatchGeo & handleCreateCard', () => {
    assert.match(src, /const mediaActionBusyKeysRef = useRef\(new Set\(\)\);/);
    assert.match(
      src,
      /const \[mediaActionBusyKeys, setMediaActionBusyKey\] = useReducer\(/,
    );
    assert.match(src, /mediaActionBusyKeys\.size > 0/);
    assert.match(src, /actionBusy=\{mediaActionBusyKeys\.has\(item\.key\)\}/);

    // Synchronous ref guards on all 6+ mutation handlers
    for (const refName of [
      'savingReorderRef',
      'sortingByDateRef',
      'batchBusyRef',
      'batchGeoSavingRef',
      'reorderingAlbumsRef',
      'reconcileActiveRef',
      'savingAlbumMapRef',
    ]) {
      assert.match(
        src,
        new RegExp(`const ${refName} = useRef\\(false\\);`),
        `Expected imperative mutex ref ${refName}`,
      );
    }

    // handleSubmitBatchGeo guards modal-close & selection reset with activeFolderPathRef.current === folderSnapshot
    assert.match(
      src,
      /if \(activeFolderPathRef\.current === folderSnapshot\) \{\s*setBatchGeoModalOpen\(false\);\s*setBatchGeoPoint\(null\);\s*setSelectedKeys\(new Set\(\)\);\s*setSingleGeoTargetKey\(null\);\s*\}/,
    );

    // Folder switch resets savingReorder, sortingByDate, batchBusy, savingAlbumMap
    assert.match(
      src,
      /setSavingReorder\(false\);\s*setSortingByDate\(false\);\s*setBatchBusy\(false\);[\s\S]*?setBatchGeoSaving\(false\);[\s\S]*?setSavingAlbumMap\(false\);[\s\S]*?\}, \[targetPathFromUrl,/,
    );

    // handleCreateCard checks isMountedRef.current before nav() and tags edit-list origin state
    assert.match(
      src,
      /await loadCards\(\);\s*if \(isMountedRef\.current\) \{\s*nav\(`\/edit\/\$\{createdPath\}`,\s*\{\s*state:\s*\{\s*from:\s*'edit-list'\s*\}\s*\}\);\s*\}/,
    );
  });
});

describe('Fix 4 [#520 #1 + #517 #15, #29] — GalleryView CSS specificity, loadMore abort, deep-link filter reset & unmount cleanup', () => {
  const jsx = readFrontend('src/pages/Gallery/GalleryView.jsx');
  const css = readFrontend('src/pages/Gallery/GalleryView.module.css');

  it('raises .albumMapVisual .albumMapCanvas specificity in both desktop and mobile @media rules with pure px & 0 backdrop-filter', () => {
    const matches = css.match(/\.albumMapVisual \.albumMapCanvas,/g) || [];
    assert.equal(
      matches.length,
      2,
      'Expected .albumMapVisual .albumMapCanvas in both desktop and @media(max-width:600px)',
    );
    assert.match(
      css,
      /@media \(max-width: 600px\)[\s\S]*?\.albumMapVisual \.albumMapCanvas,\s*\.albumMapVisual \.albumMapVisualFallback\s*\{\s*left:\s*14%;\s*width:\s*86%;\s*\}/,
    );
  });

  it('aborts loadMoreAbortRef & resets loadingMoreRef in handleRestored, subscribeFolderUpdates & handleRetryLoad', () => {
    assert.match(
      jsx,
      /const handleRestored = \(\) => \{\s*isOnlineRef\.current =[\s\S]*?loadMoreAbortRef\.current\?\.abort\(\);\s*loadMoreAbortRef\.current = null;\s*loadingMoreRef\.current = false;\s*refreshAbortRef\.current\?\.abort\(\);/,
    );
    assert.match(
      jsx,
      /subscribeFolderUpdates\(prefixKey, \(\) => \{\s*if \(!isOnlineRef\.current\) return;\s*loadMoreAbortRef\.current\?\.abort\(\);\s*loadMoreAbortRef\.current = null;\s*loadingMoreRef\.current = false;\s*refreshAbortRef\.current\?\.abort\(\);/,
    );
    assert.match(
      jsx,
      /const handleRetryLoad = useCallback\(\(\) => \{\s*loadMoreAbortRef\.current\?\.abort\(\);\s*loadMoreAbortRef\.current = null;\s*loadingMoreRef\.current = false;\s*refreshAbortRef\.current\?\.abort\(\);/,
    );
  });

  it('resets mediaFilter to all on same-album ?item= deep-link when filtered and aborts refreshAbortRef on unmount after offline mount', () => {
    assert.match(
      jsx,
      /const foundIdx = findItemIndexByKey\(visibleItems, deepLinkItemKey\);[\s\S]*?if \(mediaFilter !== 'all'\) \{\s*setMediaFilter\('all'\);\s*return;\s*\}/,
    );
    assert.match(
      jsx,
      /if \(browserOffline\) \{\s*applyOfflineFallback\(mediaFilter\);\s*return \(\) => \{\s*refreshAbortRef\.current\?\.abort\(\);/,
    );
    assert.match(
      jsx,
      /isMountedRef\.current = false;\s*refreshAbortRef\.current\?\.abort\(\);\s*refreshAbortRef\.current = null;\s*loadMoreAbortRef\.current\?\.abort\(\);/,
    );
    assert.match(jsx, /if \(signal\?\.aborted \|\| !isMountedRef\.current\)/);
  });
});

describe('Fix 5 [#517 #16, #27, #28] — Lightbox 170ms close race, VideoSlide cleanup & HD stale-meta error handling', () => {
  const src = readFrontend('src/components/Lightbox/Lightbox.jsx');

  it('handles 170ms close animation re-open race, resets prevStartIndexRef on exiting/closing, and prevents click-through during UI close', () => {
    assert.match(src, /const prevExitingRef = useRef\(exiting\);/);
    assert.match(src, /if \(exiting\) \{\s*prevStartIndexRef\.current = null;/);
    assert.match(
      src,
      /if \(isClosing\) \{\s*prevStartIndexRef\.current = null;/,
    );
    assert.match(
      src,
      /if \(isMountedRef\.current && closingRef\.current\) \{\s*onClose\?\.\(\);\s*\}/,
    );
    assert.match(
      src,
      /style=\{isClosing && !exiting \? \{ pointerEvents: 'auto' \} : undefined\}/,
    );
  });

  it('cleans up VideoSlide decoder dynamically on unmount even after offline->online mount', () => {
    assert.doesNotMatch(
      src,
      /useEffect\(\(\) => \{\s*const el = videoRef\.current;\s*return \(\) => \{/,
    );
    assert.match(
      src,
      /useEffect\(\(\) => \{\s*return \(\) => \{\s*const el = videoRef\.current;\s*if \(!el\) return;\s*cleanupVideoEl\(el\);\s*\};/,
    );
    assert.match(src, /const setVideoNode = useCallback\(/);
    assert.match(src, /<video\s+ref=\{setVideoNode\}/);
  });

  it('transitions hdStatus to error when onRefreshStaleMeta fails or does not advance metaVersion', () => {
    assert.match(src, /const inflightPromisesRef = useRef\(new Map\(\)\);/);
    assert.match(
      src,
      /const refreshResult = onRefreshStaleMeta\(item\.key, \{\s*forceOnError: true,\s*\}\);[\s\S]*?if \(!refreshed\) \{\s*onHdStatusChange\?\.\(item\.key, 'error'\);\s*\}/,
    );
    assert.match(
      src,
      /if \(nextStatus === 'error'\) \{\s*hdActiveKeyRef\.current = '';\s*setHdActiveKey\(''\);\s*setHdStatus\('error'\);\s*return;\s*\}/,
    );
  });
});

describe('Fix 6 [#517 #31 & #33] — ShortcutSetupModal guards/clipboard & useDialogA11y topmost stack', () => {
  it('ShortcutSetupModal disables Create while loading, aborts stale loadTokens, guards Create/Revoke with refs, and calls setSelectionRange', () => {
    const src = readFrontend(
      'src/components/ShortcutSetupModal/ShortcutSetupModal.jsx',
    );
    assert.match(src, /const creatingRef = useRef\(false\);/);
    assert.match(src, /const revokingRef = useRef\(false\);/);
    assert.match(
      src,
      /disabled=\{loading \|\| creating \|\| tokens\.length >= 5\}/,
    );
    assert.match(src, /disabled=\{loading \|\| creating\}/);
    assert.match(src, /loadAbortRef\.current\?\.abort\(\);/);
    assert.match(src, /loadSeqRef\.current \+= 1;/);
    assert.match(src, /textarea\.setSelectionRange\(0,\s*text\.length\);/);
  });

  it('useDialogA11y routes Tab, Shift+Tab & Escape strictly to the topmost open dialog in a stacked modal pair', () => {
    const useDialogA11ySource = readFrontend('src/components/useDialogA11y.js');

    class MockHTMLElement {
      constructor(name, children = []) {
        this.name = name;
        this.isConnected = true;
        this.children = children;
        this.attrs = new Map();
        this.offsetParent = {};
      }
      focus() {
        mockDocument.activeElement = this;
      }
      hasAttribute(attr) {
        return this.attrs.has(attr);
      }
      setAttribute(attr, val) {
        this.attrs.set(attr, String(val));
      }
      getAttribute(attr) {
        return this.attrs.get(attr) ?? null;
      }
      closest() {
        return null;
      }
      getClientRects() {
        return [{ width: 10, height: 10 }];
      }
      contains(node) {
        return node === this || this.children.includes(node);
      }
      querySelectorAll() {
        return this.children;
      }
    }

    const keydownListeners = [];
    const mockDocument = {
      body: { style: { overflow: '', paddingRight: '' } },
      documentElement: { style: { overflow: '' }, clientWidth: 1000 },
      activeElement: null,
      addEventListener(type, fn) {
        if (type === 'keydown') keydownListeners.push(fn);
      },
      removeEventListener(type, fn) {
        if (type === 'keydown') {
          const idx = keydownListeners.indexOf(fn);
          if (idx >= 0) keydownListeners.splice(idx, 1);
        }
      },
    };
    const timers = new Map();
    let nextTimerId = 1;
    const mockWindow = {
      innerWidth: 1000,
      setTimeout(fn) {
        const id = nextTimerId++;
        timers.set(id, fn);
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
    };
    const flushTimers = () => {
      for (const [id, fn] of Array.from(timers.entries())) {
        timers.delete(id);
        fn();
      }
    };
    const dispatchKey = (key, { shiftKey = false } = {}) => {
      let defaultPrevented = false;
      let stopped = false;
      const ev = {
        key,
        shiftKey,
        preventDefault() {
          defaultPrevented = true;
        },
        stopPropagation() {
          stopped = true;
        },
      };
      for (const fn of keydownListeners.slice()) {
        fn(ev);
      }
      return { defaultPrevented, stopped };
    };

    function createHookInstance(hookFn) {
      const refs = [];
      const effects = [];
      let refIdx = 0;
      let effIdx = 0;
      const runtime = {
        useRef(initial) {
          const i = refIdx++;
          if (!(i in refs)) refs[i] = { current: initial };
          return refs[i];
        },
        useEffect(cb, deps) {
          const i = effIdx++;
          const prev = effects[i];
          const changed =
            !prev ||
            !deps ||
            !prev.deps ||
            deps.length !== prev.deps.length ||
            deps.some((d, idx) => !Object.is(d, prev.deps[idx]));
          if (changed) {
            effects[i] = { cb, deps, pending: true, cleanup: prev?.cleanup };
          }
        },
      };
      return {
        render(props) {
          refIdx = 0;
          effIdx = 0;
          hookFn(runtime, props);
          for (const eff of effects) {
            if (eff && eff.pending) {
              eff.cleanup?.();
              eff.cleanup = eff.cb() || null;
              eff.pending = false;
            }
          }
        },
        unmount() {
          for (const eff of effects) {
            eff?.cleanup?.();
            if (eff) eff.cleanup = null;
          }
        },
      };
    }

    const stripped = useDialogA11ySource
      .replace(/^import\s+[^;]+;\s*$/m, '')
      .replace(/export\s+function\s+useDialogA11y/, 'function useDialogA11y');
    const runUseDialogA11y = new Function(
      'document',
      'window',
      'HTMLElement',
      `
      let __rt = null;
      const useRef = (v) => __rt.useRef(v);
      const useEffect = (cb, deps) => __rt.useEffect(cb, deps);
      ${stripped}
      return (rt, props) => {
        __rt = rt;
        return useDialogA11y(props);
      };
    `,
    )(mockDocument, mockWindow, MockHTMLElement);

    const drawerBtn1 = new MockHTMLElement('drawerBtn1');
    const drawerBtn2 = new MockHTMLElement('drawerBtn2');
    const drawerEl = new MockHTMLElement('QuickUploadDrawer', [
      drawerBtn1,
      drawerBtn2,
    ]);

    const previewBtn1 = new MockHTMLElement('previewBtn1');
    const previewBtn2 = new MockHTMLElement('previewBtn2');
    const previewModalEl = new MockHTMLElement('QueuePreviewModal', [
      previewBtn1,
      previewBtn2,
    ]);

    let drawerClosedCount = 0;
    let previewClosedCount = 0;
    const drawerHook = createHookInstance(runUseDialogA11y);
    const previewHook = createHookInstance(runUseDialogA11y);

    // 1. Open QuickUploadDrawer (stays open: true while QueuePreviewModal portals on top)
    drawerHook.render({
      open: true,
      containerRef: { current: drawerEl },
      onClose: () => {
        drawerClosedCount += 1;
      },
      closeOnEscape: true,
    });
    flushTimers();
    assert.equal(mockDocument.activeElement, drawerBtn1);

    // 2. Open portaled QueuePreviewModal on top of QuickUploadDrawer
    previewHook.render({
      open: true,
      containerRef: { current: previewModalEl },
      onClose: () => {
        previewClosedCount += 1;
      },
      closeOnEscape: true,
    });
    flushTimers();
    assert.equal(mockDocument.activeElement, previewBtn1);

    // 3. Pressing Tab from previewBtn2 MUST wrap to previewBtn1 (NOT jump into drawerBtn1!)
    mockDocument.activeElement = previewBtn2;
    const tabRes = dispatchKey('Tab');
    assert.equal(tabRes.defaultPrevented, true);
    assert.equal(mockDocument.activeElement, previewBtn1);

    // 4. Pressing Shift+Tab from previewBtn1 MUST wrap to previewBtn2 (NOT drawerBtn2!)
    const shiftTabRes = dispatchKey('Tab', { shiftKey: true });
    assert.equal(shiftTabRes.defaultPrevented, true);
    assert.equal(mockDocument.activeElement, previewBtn2);

    // 5. Pressing Escape MUST close ONLY QueuePreviewModal, NOT QuickUploadDrawer underneath!
    dispatchKey('Escape');
    assert.equal(previewClosedCount, 1);
    assert.equal(drawerClosedCount, 0);

    // 6. Unmount QueuePreviewModal -> focus returns to drawerBtn1 & QuickUploadDrawer regains Escape/Tab
    previewHook.unmount();
    assert.equal(mockDocument.activeElement, drawerBtn1);

    dispatchKey('Tab', { shiftKey: true });
    assert.equal(mockDocument.activeElement, drawerBtn2);

    dispatchKey('Escape');
    assert.equal(drawerClosedCount, 1);
    drawerHook.unmount();
  });
});

describe('Hygiene — Pure LF (CR=0), zero rem & zero backdrop-filter across all owned files', () => {
  const OWNED_FILES = [
    'src/utils/csrfToken.js',
    'src/utils/chunkedUpload.js',
    'src/hooks/useCsrfFetch.js',
    'src/context/UploadContext.jsx',
    'src/pages/Gallery/GalleryEdit.jsx',
    'src/pages/Gallery/GalleryView.jsx',
    'src/pages/Gallery/GalleryView.module.css',
    'src/components/Lightbox/Lightbox.jsx',
    'src/components/ShortcutSetupModal/ShortcutSetupModal.jsx',
    'src/components/useDialogA11y.js',
    'test/redteamUploadEditLbFixes.test.mjs',
  ];

  it('enforces pure LF (0 CR) on every owned file and pure px / 0 backdrop-filter on GalleryView.module.css', () => {
    for (const rel of OWNED_FILES) {
      const content = readFrontend(rel);
      assert.equal(
        content.includes('\r'),
        false,
        `${rel} must use pure LF (CR=0)`,
      );
    }

    const css = readFrontend('src/pages/Gallery/GalleryView.module.css');
    const noComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(noComments, /\d(?:\.\d+)?rem\b/i);
    assert.doesNotMatch(noComments, /backdrop-filter/i);
  });
});
