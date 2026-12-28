import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { ApiError } from '../src/utils/apiResponse.js';
import {
  COMPLETE_RETRY_BACKOFF_MS,
  DEFAULT_CHUNK_SIZE_BYTES,
  LARGE_CHUNK_SIZE_BYTES,
  LARGE_VIDEO_THRESHOLD_BYTES,
  MIN_PART_SIZE_BYTES,
  RETRY_BACKOFF_MS,
  UploadSpeedTracker,
  buildPartRanges,
  computeBatchProgressAccounting,
  countRemainingBatchItems,
  formatEta,
  formatProgressPercent,
  formatUploadSpeed,
  isRetryableUploadError,
  selectPartSize,
  uploadVideoChunked,
} from '../src/utils/chunkedUpload.js';
import {
  GALLERY_CARDS_CACHE_KEY,
  GALLERY_ITEMS_CACHE_KEY,
} from '../src/utils/galleryCache.js';

function createFakeFile(
  totalSize,
  { name = 'clip.mp4', type = 'video/mp4' } = {},
) {
  return {
    name,
    type,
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

describe('chunkedUpload — part sizing & slicing', () => {
  it('selects 16 MiB for <= 4 GiB and 32 MiB for > 4 GiB with 5 MiB S3 floor', () => {
    assert.equal(selectPartSize(100 * 1024 * 1024), DEFAULT_CHUNK_SIZE_BYTES);
    assert.equal(
      selectPartSize(LARGE_VIDEO_THRESHOLD_BYTES),
      DEFAULT_CHUNK_SIZE_BYTES,
    );
    assert.equal(
      selectPartSize(LARGE_VIDEO_THRESHOLD_BYTES + 1),
      LARGE_CHUNK_SIZE_BYTES,
    );
    assert.equal(
      selectPartSize(10 * 1024 * 1024 * 1024),
      LARGE_CHUNK_SIZE_BYTES,
    );
    assert.equal(
      selectPartSize(50 * 1024 * 1024, { chunkSizeBytes: 1024 }),
      MIN_PART_SIZE_BYTES,
    );
  });

  it('slices file sizes into exact contiguous 1-indexed part ranges', () => {
    const parts = buildPartRanges(40, 16);
    assert.deepEqual(parts, [
      { partNumber: 1, start: 0, end: 16, size: 16 },
      { partNumber: 2, start: 16, end: 32, size: 16 },
      { partNumber: 3, start: 32, end: 40, size: 8 },
    ]);

    assert.deepEqual(buildPartRanges(16, 16), [
      { partNumber: 1, start: 0, end: 16, size: 16 },
    ]);
    assert.deepEqual(buildPartRanges(0, 16), []);
  });
});

describe('chunkedUpload — speed, ETA, precision & progress accounting', () => {
  it('formats upload speed and ETA cleanly in Russian', () => {
    assert.equal(formatUploadSpeed(0), '');
    assert.equal(formatUploadSpeed(-10), '');
    assert.equal(formatUploadSpeed(50 * 1024), '50 КБ/с');
    assert.equal(formatUploadSpeed(12.34 * 1024 * 1024), '12.3 МБ/с');
    assert.equal(formatUploadSpeed(125.6 * 1024 * 1024), '126 МБ/с');

    assert.equal(formatEta(0), '');
    assert.equal(formatEta(12), '~12 с');
    assert.equal(formatEta(80), '~1 мин 20 с');
    assert.equal(formatEta(120), '~2 мин');
    assert.equal(formatEta(3720), '~1 ч 2 мин');
    assert.equal(formatEta(7200), '~2 ч');
  });

  it('formats progress percent with 0.1% precision above 100 MB and integer below', () => {
    const small = 50 * 1024 * 1024;
    const large = 500 * 1024 * 1024;
    assert.equal(formatProgressPercent(0, large), '0%');
    assert.equal(formatProgressPercent(100, large), '100%');
    assert.equal(formatProgressPercent(42.34, large), '42.3%');
    assert.equal(formatProgressPercent(0.02, large), '0.1%');
    assert.equal(formatProgressPercent(99.98, large), '99.9%');
    assert.equal(formatProgressPercent(42.6, small), '43%');
  });

  it('tracks rolling speed and ETA smoothly without negative deltas', () => {
    let clock = 1000;
    const tracker = new UploadSpeedTracker({
      windowMs: 5000,
      minElapsedMs: 500,
      now: () => clock,
    });

    tracker.record(0, clock);
    clock += 1000;
    tracker.record(10 * 1024 * 1024, clock);
    const s1 = tracker.getStats(30 * 1024 * 1024);
    assert.ok(Math.abs(s1.speedBytesPerSec - 10 * 1024 * 1024) < 1024);
    assert.ok(Math.abs(s1.etaSec - 3) < 0.05);

    // Откат счётчика не должен обнулять или делать скорость отрицательной
    clock += 500;
    tracker.record(2 * 1024 * 1024, clock);
    const s2 = tracker.getStats(30 * 1024 * 1024);
    assert.ok(s2.speedBytesPerSec > 0);
  });

  it('prevents progress bar jumping backwards on failed batch and counts skipped batches', () => {
    // Batch 1 (50 MB) failed -> attemptedBytes advances to 50 MB of 100 MB total
    const afterBatch1Failed = computeBatchProgressAccounting({
      attemptedBytes: 50_000_000,
      batchLoadedBytes: 0,
      batchTotalBytes: 50_000_000,
      totalBytes: 100_000_000,
    });
    assert.equal(afterBatch1Failed.percent, 50);
    assert.equal(afterBatch1Failed.bytesLoaded, 50_000_000);

    const midBatch2 = computeBatchProgressAccounting({
      attemptedBytes: 50_000_000,
      batchLoadedBytes: 25_000_000,
      batchTotalBytes: 50_000_000,
      totalBytes: 100_000_000,
    });
    assert.equal(midBatch2.percent, 75);

    const batches = [
      { items: [{ id: '1' }, { id: '2' }] },
      { items: [{ id: '3' }] },
      { items: [{ id: '4' }, { id: '5' }, { id: '6' }] },
    ];
    assert.equal(countRemainingBatchItems(batches, 1), 4);
    assert.equal(countRemainingBatchItems(batches, 2), 3);
    assert.equal(countRemainingBatchItems(batches, 3), 0);
  });

  it('classifies retryable vs fatal upload errors properly', () => {
    assert.equal(
      isRetryableUploadError(new ApiError('net', { httpStatus: 0 })),
      true,
    );
    assert.equal(
      isRetryableUploadError(new ApiError('502', { httpStatus: 502 })),
      true,
    );
    assert.equal(
      isRetryableUploadError(new ApiError('429', { httpStatus: 429 })),
      true,
    );
    assert.equal(
      isRetryableUploadError(new ApiError('400', { httpStatus: 400 })),
      false,
    );
    assert.equal(
      isRetryableUploadError(new ApiError('401', { httpStatus: 401 })),
      false,
    );
    assert.equal(
      isRetryableUploadError(new ApiError('507', { httpStatus: 507 })),
      false,
    );
    const abortErr = new Error('aborted');
    abortErr.name = 'AbortError';
    assert.equal(isRetryableUploadError(abortErr), false);
  });
});

describe('chunkedUpload — uploadVideoChunked end-to-end flows', () => {
  it('uploads parts concurrently with cover, complete, and live progress/speed/ETA', async () => {
    const file = createFakeFile(4000, { name: 'holiday.mp4' });
    const coverFile = new Blob(['cover'], { type: 'image/jpeg' });
    const calls = [];
    const uploadedParts = [];
    let activeWorkers = 0;
    let maxConcurrentWorkers = 0;
    let clock = 10_000;

    const fetchImpl = async (url, opts = {}) => {
      calls.push({ url, method: opts.method, headers: opts.headers });
      if (url.endsWith('/init')) {
        const body = JSON.parse(opts.body);
        assert.equal(body.path, '2026/summer');
        assert.equal(body.filename, 'holiday.mp4');
        assert.equal(body.fileSize, 4000);
        return makeJsonResponse(201, {
          status: 'success',
          uploadId: 'up-123',
          partSize: 1500,
          totalParts: 3,
          statusKey: 'status/video_1.json',
        });
      }
      if (url.endsWith('/up-123/cover')) {
        assert.ok(opts.body instanceof FormData);
        assert.ok(opts.body.get('cover'));
        return makeJsonResponse(200, { status: 'success' });
      }
      if (url.endsWith('/up-123/complete')) {
        return makeJsonResponse(200, {
          status: 'success',
          file: {
            success: true,
            kind: 'video',
            filename: 'holiday.mp4',
            statusKey: 'status/video_1.json',
            hasCustomCover: true,
          },
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const putPartImpl = async ({ url, chunk, partNumber, onProgress }) => {
      activeWorkers += 1;
      maxConcurrentWorkers = Math.max(maxConcurrentWorkers, activeWorkers);
      try {
        clock += 600;
        onProgress(Math.floor(chunk.size / 2));
        await Promise.resolve();
        clock += 600;
        onProgress(chunk.size);
        uploadedParts.push({
          partNumber,
          start: chunk.start,
          end: chunk.end,
          size: chunk.size,
          url,
        });
        return { status: 'success', partNumber, etag: `etag-${partNumber}` };
      } finally {
        activeWorkers -= 1;
      }
    };

    const progressEvents = [];
    const result = await uploadVideoChunked({
      file,
      coverFile,
      folderPath: '2026/summer',
      concurrency: 2,
      progressIntervalMs: 0,
      fetchImpl,
      putPartImpl,
      getCsrfToken: async () => 'csrf-ok',
      invalidateCsrfToken: () => {},
      now: () => clock,
      onProgress: (ev) => progressEvents.push(ev),
    });

    assert.equal(result.file.statusKey, 'status/video_1.json');
    assert.equal(result.file.hasCustomCover, true);
    assert.equal(maxConcurrentWorkers, 2);
    assert.equal(uploadedParts.length, 3);
    assert.deepEqual(
      uploadedParts.map((p) => p.partNumber).sort((a, b) => a - b),
      [1, 2, 3],
    );
    assert.equal(
      calls.some((c) => c.method === 'DELETE'),
      false,
    );

    // Прогресс монотонный и рассчитывает скорость
    for (let i = 1; i < progressEvents.length; i += 1) {
      assert.ok(
        progressEvents[i].bytesLoaded >= progressEvents[i - 1].bytesLoaded,
      );
    }
    assert.ok(progressEvents.some((ev) => ev.speedBytesPerSec > 0));
  });

  it('retries failed parts with exponential backoff (1s, 2s, 4s, 8s) and waits for online', async () => {
    const file = createFakeFile(2000);
    const sleepLog = [];
    const retryHints = [];
    let part1Attempts = 0;
    let online = true;
    let waitedForOnline = 0;

    const fetchImpl = async (url) => {
      if (url.endsWith('/init')) {
        return makeJsonResponse(201, {
          status: 'success',
          uploadId: 'up-retry',
          partSize: 2000,
          totalParts: 1,
        });
      }
      if (url.endsWith('/complete')) {
        return makeJsonResponse(200, {
          status: 'success',
          file: { success: true, statusKey: 'status/ok.json' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const putPartImpl = async ({ onProgress }) => {
      part1Attempts += 1;
      if (part1Attempts <= 2) {
        throw new ApiError('502', { httpStatus: 502 });
      }
      if (part1Attempts === 3) {
        online = false;
        throw new ApiError('offline', { httpStatus: 0 });
      }
      onProgress(2000);
      return { status: 'success', partNumber: 1, etag: 'e1' };
    };

    const res = await uploadVideoChunked({
      file,
      folderPath: '2026/trip',
      concurrency: 1,
      retryDelaysMs: RETRY_BACKOFF_MS,
      progressIntervalMs: 0,
      fetchImpl,
      putPartImpl,
      getCsrfToken: async () => 'tok',
      invalidateCsrfToken: () => {},
      isOnline: () => online,
      waitForOnline: async () => {
        waitedForOnline += 1;
        online = true;
      },
      sleepImpl: async (ms) => {
        sleepLog.push(ms);
      },
      onProgress: (ev) => {
        if (ev.retryHint) retryHints.push(ev.retryHint);
      },
    });

    assert.equal(res.file.statusKey, 'status/ok.json');
    assert.equal(part1Attempts, 4);
    assert.deepEqual(sleepLog, [1000, 2000]);
    assert.equal(waitedForOnline, 1);
    assert.ok(retryHints.some((h) => h.includes('Переподключение')));
    assert.ok(retryHints.some((h) => h.includes('Нет сети')));
  });

  it('aborts active parts and calls DELETE /multipart/:uploadId on user Cancel', async () => {
    const file = createFakeFile(3000);
    const controller = new AbortController();
    const deleteCalls = [];
    let partSignalAborted = false;

    const fetchImpl = async (url, opts = {}) => {
      if (url.endsWith('/init')) {
        return makeJsonResponse(201, {
          status: 'success',
          uploadId: 'up-cancel',
          partSize: 1500,
          totalParts: 2,
        });
      }
      if (opts.method === 'DELETE' && url.endsWith('/up-cancel')) {
        deleteCalls.push({ url, token: opts.headers['X-CSRF-Token'] });
        return makeJsonResponse(200, { status: 'success', aborted: true });
      }
      throw new Error(`Unexpected call: ${opts.method} ${url}`);
    };

    const putPartImpl = async ({ signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          partSignalAborted = true;
          const err = new Error('Загрузка отменена');
          err.name = 'AbortError';
          reject(err);
        });
        setTimeout(() => controller.abort(), 5);
      });

    await assert.rejects(
      () =>
        uploadVideoChunked({
          file,
          folderPath: '2026/trip',
          signal: controller.signal,
          fetchImpl,
          putPartImpl,
          getCsrfToken: async () => 'csrf-del',
          invalidateCsrfToken: () => {},
        }),
      (err) => err?.name === 'AbortError',
    );

    assert.equal(partSignalAborted, true);
    assert.equal(deleteCalls.length, 1);
    assert.equal(deleteCalls[0].token, 'csrf-del');
  });

  it('stops immediately without retry on fatal 400 and cleans up with DELETE', async () => {
    const file = createFakeFile(3000);
    const deleteCalls = [];
    let attempts = 0;

    const fetchImpl = async (url, opts = {}) => {
      if (url.endsWith('/init')) {
        return makeJsonResponse(201, {
          status: 'success',
          uploadId: 'up-bad',
          partSize: 1500,
          totalParts: 2,
        });
      }
      if (opts.method === 'DELETE' && url.endsWith('/up-bad')) {
        deleteCalls.push(url);
        return makeJsonResponse(200, { status: 'success', aborted: true });
      }
      throw new Error(`Unexpected call: ${opts.method} ${url}`);
    };

    const putPartImpl = async () => {
      attempts += 1;
      throw new ApiError('Файл не является допустимым видео', {
        status: 'warning',
        httpStatus: 400,
      });
    };

    await assert.rejects(
      () =>
        uploadVideoChunked({
          file,
          folderPath: '2026/trip',
          concurrency: 1,
          fetchImpl,
          putPartImpl,
          getCsrfToken: async () => 'tok',
          invalidateCsrfToken: () => {},
          sleepImpl: async () => {
            throw new Error('Should not sleep on 400');
          },
        }),
      (err) => err instanceof ApiError && err.httpStatus === 400,
    );

    assert.equal(attempts, 1);
    assert.equal(deleteCalls.length, 1);
  });

  it('refreshes CSRF token on 403 Invalid CSRF token and succeeds', async () => {
    const file = createFakeFile(1000);
    let tokenCounter = 0;
    let partAttempt = 0;

    const getCsrfToken = async ({ forceRefresh = false } = {}) => {
      if (forceRefresh || tokenCounter === 0) {
        tokenCounter += 1;
      }
      return `tok-${tokenCounter}`;
    };

    const fetchImpl = async (url) => {
      if (url.endsWith('/init')) {
        return makeJsonResponse(201, {
          status: 'success',
          uploadId: 'up-csrf',
          partSize: 1000,
          totalParts: 1,
        });
      }
      if (url.endsWith('/complete')) {
        return makeJsonResponse(200, {
          status: 'success',
          file: { success: true, statusKey: 'status/csrf.json' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const putPartImpl = async ({ token, onProgress }) => {
      partAttempt += 1;
      if (partAttempt === 1) {
        assert.equal(token, 'tok-1');
        throw new ApiError('Invalid CSRF token', {
          httpStatus: 403,
          payload: { error: 'Invalid CSRF token' },
        });
      }
      assert.equal(token, 'tok-2');
      onProgress(1000);
      return { status: 'success', partNumber: 1, etag: 'e1' };
    };

    const res = await uploadVideoChunked({
      file,
      folderPath: '2026/trip',
      fetchImpl,
      putPartImpl,
      getCsrfToken,
      invalidateCsrfToken: () => {},
    });

    assert.equal(res.file.statusKey, 'status/csrf.json');
    assert.equal(partAttempt, 2);
  });

  it('stops after max 1 CSRF refresh on persistent 403 Invalid CSRF token (no infinite loop)', async () => {
    const file = createFakeFile(1000);
    let tokenCalls = 0;
    let putCalls = 0;
    const deleteCalls = [];

    const getCsrfToken = async ({ forceRefresh = false } = {}) => {
      if (forceRefresh || tokenCalls === 0) {
        tokenCalls += 1;
      }
      return `tok-${tokenCalls}`;
    };

    const fetchImpl = async (url, opts = {}) => {
      if (url.endsWith('/init')) {
        return makeJsonResponse(201, {
          status: 'success',
          uploadId: 'up-csrf-loop',
          partSize: 1000,
          totalParts: 1,
        });
      }
      if (opts.method === 'DELETE' && url.endsWith('/up-csrf-loop')) {
        deleteCalls.push(url);
        return makeJsonResponse(200, { status: 'success', aborted: true });
      }
      throw new Error(`Unexpected call: ${opts.method} ${url}`);
    };

    const putPartImpl = async () => {
      putCalls += 1;
      throw new ApiError('Invalid CSRF token', {
        httpStatus: 403,
        payload: { error: 'Invalid CSRF token' },
      });
    };

    await assert.rejects(
      () =>
        uploadVideoChunked({
          file,
          folderPath: '2026/trip',
          fetchImpl,
          putPartImpl,
          getCsrfToken,
          invalidateCsrfToken: () => {},
        }),
      (err) => err instanceof ApiError && err.httpStatus === 403,
    );

    assert.equal(putCalls, 2);
    assert.equal(tokenCalls, 2);
    assert.equal(deleteCalls.length, 1);
  });

  it('retries transient 502 on POST /cover without discarding uploaded parts', async () => {
    const file = createFakeFile(1500);
    const coverFile = new Blob(['img'], { type: 'image/jpeg' });
    let coverAttempts = 0;
    const sleepLog = [];
    const deleteCalls = [];

    const fetchImpl = async (url, opts = {}) => {
      if (url.endsWith('/init')) {
        return makeJsonResponse(201, {
          status: 'success',
          uploadId: 'up-cover-retry',
          partSize: 1500,
          totalParts: 1,
        });
      }
      if (url.endsWith('/up-cover-retry/cover')) {
        coverAttempts += 1;
        if (coverAttempts < 3) {
          return makeJsonResponse(502, { error: 'Bad gateway' });
        }
        return makeJsonResponse(200, { status: 'success' });
      }
      if (url.endsWith('/up-cover-retry/complete')) {
        return makeJsonResponse(200, {
          status: 'success',
          file: {
            success: true,
            statusKey: 'status/cover-ok.json',
            hasCustomCover: true,
          },
        });
      }
      if (opts.method === 'DELETE') {
        deleteCalls.push(url);
        return makeJsonResponse(200, { status: 'success', aborted: true });
      }
      throw new Error(`Unexpected call: ${opts.method} ${url}`);
    };

    const res = await uploadVideoChunked({
      file,
      coverFile,
      folderPath: '2026/trip',
      retryDelaysMs: RETRY_BACKOFF_MS,
      fetchImpl,
      putPartImpl: async ({ onProgress }) => {
        onProgress(1500);
        return { status: 'success', partNumber: 1, etag: 'e1' };
      },
      getCsrfToken: async () => 'tok',
      invalidateCsrfToken: () => {},
      sleepImpl: async (ms) => {
        sleepLog.push(ms);
      },
    });

    assert.equal(res.file.statusKey, 'status/cover-ok.json');
    assert.equal(coverAttempts, 3);
    assert.deepEqual(sleepLog, [1000, 2000]);
    assert.equal(deleteCalls.length, 0);
  });

  it('skips redundant DELETE abort on 401 unauthorized', async () => {
    const file = createFakeFile(1000);
    const deleteCalls = [];

    const fetchImpl = async (url, opts = {}) => {
      if (url.endsWith('/init')) {
        return makeJsonResponse(201, {
          status: 'success',
          uploadId: 'up-401',
          partSize: 1000,
          totalParts: 1,
        });
      }
      if (opts.method === 'DELETE') {
        deleteCalls.push(url);
        return makeJsonResponse(401, { error: 'Unauthorized' });
      }
      throw new Error(`Unexpected call: ${opts.method} ${url}`);
    };

    await assert.rejects(
      () =>
        uploadVideoChunked({
          file,
          folderPath: '2026/trip',
          fetchImpl,
          putPartImpl: async () => {
            throw new ApiError('Сессия истекла', {
              status: 'warning',
              httpStatus: 401,
            });
          },
          getCsrfToken: async () => 'tok',
          invalidateCsrfToken: () => {},
          onUnauthorized: () => {},
        }),
      (err) => err instanceof ApiError && err.httpStatus === 401,
    );

    assert.equal(deleteCalls.length, 0);
  });

  it('retries /complete across transient 504 -> 409 (completing) -> 200 without calling DELETE', async () => {
    const file = createFakeFile(1500);
    const sleepLog = [];
    const retryHints = [];
    const deleteCalls = [];
    let completeAttempts = 0;

    const fetchImpl = async (url, opts = {}) => {
      if (url.endsWith('/init')) {
        return makeJsonResponse(201, {
          status: 'success',
          uploadId: 'up-complete-409',
          partSize: 1500,
          totalParts: 1,
        });
      }
      if (url.endsWith('/up-complete-409/complete')) {
        completeAttempts += 1;
        if (completeAttempts === 1) {
          return makeJsonResponse(504, { error: 'Gateway Timeout' });
        }
        if (completeAttempts === 2) {
          return makeJsonResponse(409, {
            status: 'warning',
            message: 'Завершение загрузки уже выполняется',
          });
        }
        return makeJsonResponse(200, {
          status: 'success',
          file: {
            success: true,
            kind: 'video',
            statusKey: 'status/idempotent-ok.json',
          },
        });
      }
      if (opts.method === 'DELETE') {
        deleteCalls.push(url);
        return makeJsonResponse(200, { status: 'success', aborted: true });
      }
      throw new Error(`Unexpected call: ${opts.method} ${url}`);
    };

    const res = await uploadVideoChunked({
      file,
      folderPath: '2026/trip',
      progressIntervalMs: 0,
      fetchImpl,
      putPartImpl: async ({ onProgress }) => {
        onProgress(1500);
        return { status: 'success', partNumber: 1, etag: 'e1' };
      },
      getCsrfToken: async () => 'tok',
      invalidateCsrfToken: () => {},
      sleepImpl: async (ms) => {
        sleepLog.push(ms);
      },
      onProgress: (ev) => {
        if (ev.retryHint) retryHints.push(ev.retryHint);
      },
    });

    assert.equal(res.file.statusKey, 'status/idempotent-ok.json');
    assert.equal(completeAttempts, 3);
    assert.deepEqual(sleepLog, COMPLETE_RETRY_BACKOFF_MS.slice(0, 2));
    assert.equal(deleteCalls.length, 0);
    assert.ok(retryHints.some((h) => h.includes('сборку видео')));
  });

  it('never calls DELETE when /complete exhausts all 5 attempts on 409 or 504 timeout', async () => {
    for (const statuses of [
      [504, 409, 409, 409, 409],
      [504, 504, 504, 504, 504],
    ]) {
      const file = createFakeFile(1500);
      const sleepLog = [];
      const deleteCalls = [];
      let completeAttempts = 0;

      const fetchImpl = async (url, opts = {}) => {
        if (url.endsWith('/init')) {
          return makeJsonResponse(201, {
            status: 'success',
            uploadId: 'up-complete-exhaust',
            partSize: 1500,
            totalParts: 1,
          });
        }
        if (url.endsWith('/up-complete-exhaust/complete')) {
          const code = statuses[completeAttempts] ?? 409;
          completeAttempts += 1;
          return makeJsonResponse(code, {
            status: 'warning',
            message:
              code === 409
                ? 'Завершение загрузки уже выполняется'
                : 'Gateway Timeout',
          });
        }
        if (opts.method === 'DELETE') {
          deleteCalls.push(url);
          return makeJsonResponse(200, { status: 'success', aborted: true });
        }
        throw new Error(`Unexpected call: ${opts.method} ${url}`);
      };

      const expectedFinalStatus = statuses[statuses.length - 1];
      await assert.rejects(
        () =>
          uploadVideoChunked({
            file,
            folderPath: '2026/trip',
            fetchImpl,
            putPartImpl: async ({ onProgress }) => {
              onProgress(1500);
              return { status: 'success', partNumber: 1, etag: 'e1' };
            },
            getCsrfToken: async () => 'tok',
            invalidateCsrfToken: () => {},
            sleepImpl: async (ms) => {
              sleepLog.push(ms);
            },
          }),
        (err) =>
          err instanceof ApiError && err.httpStatus === expectedFinalStatus,
      );

      assert.equal(completeAttempts, 5);
      assert.deepEqual(sleepLog, COMPLETE_RETRY_BACKOFF_MS);
      assert.equal(deleteCalls.length, 0);
    }
  });

  it('waits for online before retrying /complete when offline and succeeds with 200', async () => {
    const file = createFakeFile(1500);
    const sleepLog = [];
    const retryHints = [];
    const deleteCalls = [];
    let online = true;
    let waitedForOnline = 0;
    let completeAttempts = 0;

    const fetchImpl = async (url, opts = {}) => {
      if (url.endsWith('/init')) {
        return makeJsonResponse(201, {
          status: 'success',
          uploadId: 'up-complete-offline',
          partSize: 1500,
          totalParts: 1,
        });
      }
      if (url.endsWith('/up-complete-offline/complete')) {
        completeAttempts += 1;
        if (completeAttempts === 1) {
          // Срыв сети прямо во время /complete
          online = false;
          throw new TypeError('Failed to fetch');
        }
        assert.equal(online, true);
        return makeJsonResponse(200, {
          status: 'success',
          file: {
            success: true,
            kind: 'video',
            statusKey: 'status/offline-recovered.json',
          },
        });
      }
      if (opts.method === 'DELETE') {
        deleteCalls.push(url);
        return makeJsonResponse(200, { status: 'success', aborted: true });
      }
      throw new Error(`Unexpected call: ${opts.method} ${url}`);
    };

    const res = await uploadVideoChunked({
      file,
      folderPath: '2026/trip',
      progressIntervalMs: 0,
      fetchImpl,
      putPartImpl: async ({ onProgress }) => {
        onProgress(1500);
        // Сеть пропадает ещё до первой попытки /complete
        online = false;
        return { status: 'success', partNumber: 1, etag: 'e1' };
      },
      getCsrfToken: async () => 'tok',
      invalidateCsrfToken: () => {},
      isOnline: () => online,
      waitForOnline: async () => {
        waitedForOnline += 1;
        online = true;
      },
      sleepImpl: async (ms) => {
        sleepLog.push(ms);
      },
      onProgress: (ev) => {
        if (ev.retryHint) retryHints.push(ev.retryHint);
      },
    });

    assert.equal(res.file.statusKey, 'status/offline-recovered.json');
    assert.equal(waitedForOnline, 2);
    assert.equal(completeAttempts, 2);
    assert.deepEqual(sleepLog, []);
    assert.equal(deleteCalls.length, 0);
    assert.ok(retryHints.some((h) => h.includes('Нет сети')));
  });

  it('clears gallery localStorage caches immediately on 401 before redirecting', async () => {
    const prevLocalStorageDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      'localStorage',
    );
    const store = new Map();
    const mockStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };

    const seedGalleryCaches = () => {
      mockStorage.setItem(
        GALLERY_CARDS_CACHE_KEY,
        JSON.stringify({
          cards: [
            {
              title: 'Secret Family Trip',
              thumbnailUrl: 'https://s3.example/signed?X-Amz-Signature=abc',
            },
          ],
          savedAt: Date.now(),
        }),
      );
      mockStorage.setItem(
        GALLERY_ITEMS_CACHE_KEY,
        JSON.stringify({
          '2026/secret': {
            items: [{ key: '1', url: 'https://s3.example/signed-item' }],
            title: 'Secret',
            updatedAt: Date.now(),
          },
        }),
      );
    };

    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: mockStorage,
    });

    try {
      // 1) 401 на /complete (fetchJsonWithCsrf): кэш должен быть очищен ДО вызова onUnauthorized
      seedGalleryCaches();
      let cacheClearedBeforeRedirect = false;
      let redirectDest = null;
      const deleteCalls = [];

      await assert.rejects(
        () =>
          uploadVideoChunked({
            file: createFakeFile(1000),
            folderPath: '2026/secret',
            fetchImpl: async (url, opts = {}) => {
              if (url.endsWith('/init')) {
                return makeJsonResponse(201, {
                  status: 'success',
                  uploadId: 'up-401-cache',
                  partSize: 1000,
                  totalParts: 1,
                });
              }
              if (url.endsWith('/up-401-cache/complete')) {
                return makeJsonResponse(401, { redirect: '/login' });
              }
              if (opts.method === 'DELETE') {
                deleteCalls.push(url);
                return makeJsonResponse(401, { error: 'Unauthorized' });
              }
              throw new Error(`Unexpected call: ${opts.method} ${url}`);
            },
            putPartImpl: async ({ onProgress }) => {
              onProgress(1000);
              return { status: 'success', partNumber: 1, etag: 'e1' };
            },
            getCsrfToken: async () => 'tok',
            invalidateCsrfToken: () => {},
            onUnauthorized: (dest) => {
              redirectDest = dest;
              cacheClearedBeforeRedirect =
                mockStorage.getItem(GALLERY_CARDS_CACHE_KEY) === null &&
                mockStorage.getItem(GALLERY_ITEMS_CACHE_KEY) === null;
            },
          }),
        (err) => err instanceof ApiError && err.httpStatus === 401,
      );

      assert.equal(redirectDest, '/login');
      assert.equal(cacheClearedBeforeRedirect, true);
      assert.equal(mockStorage.getItem(GALLERY_CARDS_CACHE_KEY), null);
      assert.equal(mockStorage.getItem(GALLERY_ITEMS_CACHE_KEY), null);
      assert.equal(deleteCalls.length, 0);

      // 2) 401 из putPartImpl тоже гарантированно очищает localStorage кэш
      seedGalleryCaches();
      await assert.rejects(
        () =>
          uploadVideoChunked({
            file: createFakeFile(1000),
            folderPath: '2026/secret',
            fetchImpl: async (url) => {
              if (url.endsWith('/init')) {
                return makeJsonResponse(201, {
                  status: 'success',
                  uploadId: 'up-401-part-cache',
                  partSize: 1000,
                  totalParts: 1,
                });
              }
              throw new Error(`Unexpected URL: ${url}`);
            },
            putPartImpl: async () => {
              throw new ApiError('Сессия истекла', {
                status: 'warning',
                httpStatus: 401,
              });
            },
            getCsrfToken: async () => 'tok',
            invalidateCsrfToken: () => {},
            onUnauthorized: () => {},
          }),
        (err) => err instanceof ApiError && err.httpStatus === 401,
      );

      assert.equal(mockStorage.getItem(GALLERY_CARDS_CACHE_KEY), null);
      assert.equal(mockStorage.getItem(GALLERY_ITEMS_CACHE_KEY), null);
    } finally {
      if (prevLocalStorageDesc) {
        Object.defineProperty(globalThis, 'localStorage', prevLocalStorageDesc);
      } else {
        delete globalThis.localStorage;
      }
    }
  });

  it('rejects immediately without network calls if AbortSignal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    let fetchCalled = false;

    await assert.rejects(
      () =>
        uploadVideoChunked({
          file: createFakeFile(1024),
          folderPath: '2026/trip',
          signal: controller.signal,
          fetchImpl: async () => {
            fetchCalled = true;
            return makeJsonResponse(200, {});
          },
          getCsrfToken: async () => 'tok',
          invalidateCsrfToken: () => {},
        }),
      (err) => err?.name === 'AbortError',
    );
    assert.equal(fetchCalled, false);
  });

  it('#36: recovers from truncated HTTP 200 JSON on /complete via GET session state (completed, completing -> completed, and 503 fallback to idempotent POST)', async () => {
    // 1) Truncated HTTP 200 when server already recorded completed -> immediate GET recovery
    const deleteCalls1 = [];
    let getCalls1 = 0;
    let completeCalls1 = 0;
    const res1 = await uploadVideoChunked({
      file: createFakeFile(1500, { name: 'done.mp4' }),
      folderPath: '2026/trip',
      fetchImpl: async (url, opts = {}) => {
        if (url.endsWith('/init')) {
          return makeJsonResponse(201, {
            status: 'success',
            uploadId: 'up-trunc-done',
            partSize: 1500,
            totalParts: 1,
          });
        }
        if (opts.method === 'POST' && url.endsWith('/up-trunc-done/complete')) {
          completeCalls1 += 1;
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => {
              throw new SyntaxError('Unexpected end of JSON input');
            },
          };
        }
        if (opts.method === 'GET' && url.endsWith('/up-trunc-done')) {
          getCalls1 += 1;
          return makeJsonResponse(200, {
            status: 'success',
            uploadId: 'up-trunc-done',
            sessionStatus: 'completed',
            baseName: 'done.mp4',
            statusKey: 'status/recovered-immediate.json',
            hasCustomCover: false,
          });
        }
        if (opts.method === 'DELETE') {
          deleteCalls1.push(url);
        }
        throw new Error(`Unexpected call: ${opts.method} ${url}`);
      },
      putPartImpl: async ({ onProgress }) => {
        onProgress(1500);
        return { status: 'success', partNumber: 1, etag: 'e1' };
      },
      getCsrfToken: async () => 'tok',
      invalidateCsrfToken: () => {},
      sleepImpl: async () => {},
    });
    assert.equal(res1.file.success, true);
    assert.equal(res1.file.statusKey, 'status/recovered-immediate.json');
    assert.equal(completeCalls1, 1);
    assert.equal(getCalls1, 1);
    assert.equal(deleteCalls1.length, 0);

    // 2) Truncated HTTP 200 while server is still completing -> polls GET until completed
    let getCalls2 = 0;
    const sleepLog2 = [];
    const res2 = await uploadVideoChunked({
      file: createFakeFile(1500, { name: 'assembling.mp4' }),
      folderPath: '2026/trip',
      fetchImpl: async (url, opts = {}) => {
        if (url.endsWith('/init')) {
          return makeJsonResponse(201, {
            status: 'success',
            uploadId: 'up-trunc-completing',
            partSize: 1500,
            totalParts: 1,
          });
        }
        if (
          opts.method === 'POST' &&
          url.endsWith('/up-trunc-completing/complete')
        ) {
          return makeJsonResponse(200, null);
        }
        if (opts.method === 'GET' && url.endsWith('/up-trunc-completing')) {
          getCalls2 += 1;
          if (getCalls2 === 1) {
            return makeJsonResponse(200, {
              status: 'success',
              uploadId: 'up-trunc-completing',
              sessionStatus: 'completing',
            });
          }
          return makeJsonResponse(200, {
            status: 'success',
            uploadId: 'up-trunc-completing',
            sessionStatus: 'completed',
            baseName: 'assembling.mp4',
            statusKey: 'status/recovered-after-completing.json',
            hasCustomCover: true,
          });
        }
        throw new Error(`Unexpected call: ${opts.method} ${url}`);
      },
      putPartImpl: async ({ onProgress }) => {
        onProgress(1500);
        return { status: 'success', partNumber: 1, etag: 'e1' };
      },
      getCsrfToken: async () => 'tok',
      invalidateCsrfToken: () => {},
      sleepImpl: async (ms) => {
        sleepLog2.push(ms);
      },
    });
    assert.equal(res2.file.success, true);
    assert.equal(res2.file.statusKey, 'status/recovered-after-completing.json');
    assert.equal(res2.file.hasCustomCover, true);
    assert.equal(getCalls2, 2);
    assert.equal(sleepLog2.length, 1);

    // 3) Truncated HTTP 200 + DB temporarily unavailable (503 on GET) -> retries idempotent POST /complete on same uploadId
    let completeCalls3 = 0;
    let getCalls3 = 0;
    const res3 = await uploadVideoChunked({
      file: createFakeFile(1500, { name: 'db-retry.mp4' }),
      folderPath: '2026/trip',
      fetchImpl: async (url, opts = {}) => {
        if (url.endsWith('/init')) {
          return makeJsonResponse(201, {
            status: 'success',
            uploadId: 'up-trunc-db503',
            partSize: 1500,
            totalParts: 1,
          });
        }
        if (
          opts.method === 'POST' &&
          url.endsWith('/up-trunc-db503/complete')
        ) {
          completeCalls3 += 1;
          if (completeCalls3 === 1) {
            return {
              ok: true,
              status: 200,
              headers: { get: () => 'application/json' },
              json: async () => {
                throw new Error('Body stream aborted');
              },
            };
          }
          return makeJsonResponse(200, {
            status: 'success',
            file: {
              success: true,
              kind: 'video',
              statusKey: 'status/recovered-idempotent-post.json',
            },
          });
        }
        if (opts.method === 'GET' && url.endsWith('/up-trunc-db503')) {
          getCalls3 += 1;
          return makeJsonResponse(503, { error: 'DB unavailable' });
        }
        throw new Error(`Unexpected call: ${opts.method} ${url}`);
      },
      putPartImpl: async ({ onProgress }) => {
        onProgress(1500);
        return { status: 'success', partNumber: 1, etag: 'e1' };
      },
      getCsrfToken: async () => 'tok',
      invalidateCsrfToken: () => {},
      sleepImpl: async () => {},
    });
    assert.equal(res3.file.success, true);
    assert.equal(res3.file.statusKey, 'status/recovered-idempotent-post.json');
    assert.equal(getCalls3, 1);
    assert.equal(completeCalls3, 2);
  });

  it('#37: tags AbortError with completeUncertain=true when cancelled during /complete without sending DELETE', async () => {
    const controller = new AbortController();
    const deleteCalls = [];

    await assert.rejects(
      () =>
        uploadVideoChunked({
          file: createFakeFile(1500),
          folderPath: '2026/trip',
          signal: controller.signal,
          fetchImpl: async (url, opts = {}) => {
            if (url.endsWith('/init')) {
              return makeJsonResponse(201, {
                status: 'success',
                uploadId: 'up-cancel-complete',
                partSize: 1500,
                totalParts: 1,
              });
            }
            if (url.endsWith('/up-cancel-complete/complete')) {
              controller.abort();
              return new Promise(() => {});
            }
            if (opts.method === 'DELETE') {
              deleteCalls.push(url);
            }
            throw new Error(`Unexpected call: ${opts.method} ${url}`);
          },
          putPartImpl: async ({ onProgress }) => {
            onProgress(1500);
            return { status: 'success', partNumber: 1, etag: 'e1' };
          },
          getCsrfToken: async () => 'tok',
          invalidateCsrfToken: () => {},
        }),
      (err) => err?.name === 'AbortError' && err?.completeUncertain === true,
    );

    assert.equal(deleteCalls.length, 0);
  });

  it('#38: enforces bounded abort cleanup timeout when DELETE or CSRF hangs on cancel', async () => {
    const controller = new AbortController();
    let deleteSignalAborted = false;
    const startedAt = Date.now();

    await assert.rejects(
      () =>
        uploadVideoChunked({
          file: createFakeFile(1500),
          folderPath: '2026/trip',
          signal: controller.signal,
          abortCleanupTimeoutMs: 60,
          fetchImpl: async (url, opts = {}) => {
            if (url.endsWith('/init')) {
              return makeJsonResponse(201, {
                status: 'success',
                uploadId: 'up-hang-delete',
                partSize: 1500,
                totalParts: 1,
              });
            }
            if (opts.method === 'DELETE' && url.endsWith('/up-hang-delete')) {
              opts.signal?.addEventListener('abort', () => {
                deleteSignalAborted = true;
              });
              // Intentionally hang forever
              return new Promise(() => {});
            }
            throw new Error(`Unexpected call: ${opts.method} ${url}`);
          },
          putPartImpl: async ({ signal }) =>
            new Promise((_, reject) => {
              signal.addEventListener('abort', () => {
                const err = new Error('aborted');
                err.name = 'AbortError';
                reject(err);
              });
              setTimeout(() => controller.abort(), 5);
            }),
          getCsrfToken: async () => 'tok',
          invalidateCsrfToken: () => {},
        }),
      (err) => err?.name === 'AbortError' && !err?.completeUncertain,
    );

    const elapsedMs = Date.now() - startedAt;
    assert.equal(deleteSignalAborted, true);
    assert.ok(
      elapsedMs < 1000,
      `Expected bounded cleanup timeout, took ${elapsedMs}ms`,
    );
  });
});
