import { t } from '../i18n/index.js';
import {
  ApiError,
  normalizeServerErrorMessage,
  normalizeToastStatus,
  parseRetryAfterSeconds,
} from './apiResponse.js';
import {
  getCsrfToken as defaultGetCsrfToken,
  invalidateCsrfToken as defaultInvalidateCsrfToken,
  isInvalidCsrfResponse,
} from './csrfToken.js';
import { invalidateAllGalleryCaches } from './galleryCache.js';
import {
  clearAllOfflineCaches,
  clearAllOfflineCachesBounded,
} from './offlinePreviewCache.js';
import { clampPercent } from './imageFormats.js';
import { resolveSafeRedirect } from './safeRedirect.js';

export const MULTIPART_BASE_API = '/api/gallery/upload/multipart';
export const DEFAULT_CHUNK_SIZE_BYTES = 16 * 1024 * 1024;
export const LARGE_CHUNK_SIZE_BYTES = 32 * 1024 * 1024;
export const LARGE_VIDEO_THRESHOLD_BYTES = 4 * 1024 * 1024 * 1024;
export const MIN_PART_SIZE_BYTES = 5 * 1024 * 1024;
export const MAX_MULTIPART_PARTS = 10_000;
export const LARGE_UPLOAD_PRECISION_THRESHOLD_BYTES = 100 * 1024 * 1024;
export const INIT_RETRY_BACKOFF_MS = [1000, 2500];
export const RETRY_BACKOFF_MS = [1000, 2000, 4000, 8000];
export const COMPLETE_RETRY_BACKOFF_MS = [2000, 4000, 6000, 8000];
export const PROGRESS_EMIT_INTERVAL_MS = 200;
export const ABORT_CLEANUP_TIMEOUT_MS = 4000;
export const CONTROL_REQUEST_TIMEOUT_MS = 30_000;
export const COVER_UPLOAD_TIMEOUT_MS = 60_000;
export const COMPLETE_REQUEST_TIMEOUT_MS = 90_000;
export const MAX_UNCONFIRMED_TRANSFER_PERCENT = 99;

const CHUNK_IDLE_TIMEOUT_MS = 120_000;
const CHUNK_PROCESSING_TIMEOUT_MS = 180_000;
const SPEED_WINDOW_MS = 8000;
const SPEED_MIN_ELAPSED_MS = 400;
const RETRYABLE_HTTP_STATUSES = new Set([0, 408, 429, 500, 502, 503, 504]);
const RETRYABLE_INIT_HTTP_STATUSES = new Set([429, 503]);

export function selectPartSize(
  fileSize,
  {
    chunkSizeBytes = DEFAULT_CHUNK_SIZE_BYTES,
    largeChunkSizeBytes = LARGE_CHUNK_SIZE_BYTES,
    largeThresholdBytes = LARGE_VIDEO_THRESHOLD_BYTES,
  } = {},
) {
  const size = Math.max(0, Number(fileSize) || 0);
  const base =
    Number(chunkSizeBytes) > 0
      ? Math.floor(Number(chunkSizeBytes))
      : DEFAULT_CHUNK_SIZE_BYTES;
  const large =
    Number(largeChunkSizeBytes) > 0
      ? Math.floor(Number(largeChunkSizeBytes))
      : LARGE_CHUNK_SIZE_BYTES;
  const chosen = size > largeThresholdBytes ? Math.max(base, large) : base;
  return Math.max(MIN_PART_SIZE_BYTES, chosen);
}

export function buildPartRanges(fileSize, partSize) {
  const size = Math.max(0, Number(fileSize) || 0);
  const chunk = Math.max(1, Math.floor(Number(partSize) || 0));
  if (size <= 0) {
    return [];
  }
  const totalParts = Math.ceil(size / chunk);
  const parts = [];
  for (let i = 0; i < totalParts; i += 1) {
    const start = i * chunk;
    const end = Math.min(size, start + chunk);
    parts.push({
      partNumber: i + 1,
      start,
      end,
      size: end - start,
    });
  }
  return parts;
}

export function resolveUploadConcurrency(override) {
  if (Number.isInteger(override) && override >= 1) {
    return Math.min(4, override);
  }
  if (typeof navigator !== 'undefined' && navigator?.connection) {
    const conn = navigator.connection;
    if (conn.saveData) {
      return 1;
    }
    const effective = String(conn.effectiveType || '').toLowerCase();
    if (effective === 'slow-2g' || effective === '2g' || effective === '3g') {
      return 1;
    }
    if (
      Number.isFinite(conn.downlink) &&
      conn.downlink > 0 &&
      conn.downlink < 5
    ) {
      return 1;
    }
  }
  return 2;
}

export function formatUploadSpeed(bytesPerSec) {
  const rate = Number(bytesPerSec);
  if (!Number.isFinite(rate) || rate <= 0) {
    return '';
  }
  const mbPerSec = rate / (1024 * 1024);
  if (mbPerSec < 0.1) {
    const kbPerSec = Math.max(1, Math.round(rate / 1024));
    return `${kbPerSec} ${t('common.unitKBs')}`;
  }
  const unitMb = t('common.unitMBs');
  if (mbPerSec < 100) {
    return `${mbPerSec.toFixed(1)} ${unitMb}`;
  }
  return `${Math.round(mbPerSec)} ${unitMb}`;
}

export function formatEta(seconds) {
  const raw = Number(seconds);
  if (!Number.isFinite(raw) || raw <= 0 || raw > 7 * 86400) {
    return '';
  }
  const rounded = Math.max(1, Math.round(raw));
  const unitSec = t('common.unitSec');
  if (rounded < 60) {
    return `~${rounded} ${unitSec}`;
  }
  const unitMin = t('common.unitMin');
  if (rounded < 3600) {
    const mins = Math.floor(rounded / 60);
    const secs = rounded % 60;
    return secs > 0
      ? `~${mins} ${unitMin} ${secs} ${unitSec}`
      : `~${mins} ${unitMin}`;
  }
  const unitHour = t('common.unitHour');
  const hours = Math.floor(rounded / 3600);
  const mins = Math.floor((rounded % 3600) / 60);
  return mins > 0
    ? `~${hours} ${unitHour} ${mins} ${unitMin}`
    : `~${hours} ${unitHour}`;
}

export function formatProgressPercent(percent, bytesTotal = 0) {
  const num = Number(percent);
  if (!Number.isFinite(num) || num <= 0) {
    return '0%';
  }
  if (num >= 100) {
    return '100%';
  }
  if (Number(bytesTotal) > LARGE_UPLOAD_PRECISION_THRESHOLD_BYTES) {
    const clamped = Math.min(99.9, Math.max(0.1, Number(num.toFixed(1))));
    return `${clamped.toFixed(1)}%`;
  }
  return `${clampPercent(num)}%`;
}

export class UploadSpeedTracker {
  constructor({
    windowMs = SPEED_WINDOW_MS,
    minElapsedMs = SPEED_MIN_ELAPSED_MS,
    now = () => Date.now(),
  } = {}) {
    this.windowMs = windowMs;
    this.minElapsedMs = minElapsedMs;
    this.now = now;
    this.samples = [];
    this.smoothedSpeed = 0;
  }

  reset() {
    this.samples = [];
    this.smoothedSpeed = 0;
  }

  record(transferredBytes, timestampMs = this.now()) {
    const bytes = Math.max(0, Number(transferredBytes) || 0);
    const t = Number(timestampMs);
    if (!Number.isFinite(t)) {
      return this.smoothedSpeed;
    }

    const last = this.samples[this.samples.length - 1];
    if (last && bytes < last.bytes) {
      // Перезапуск счётчика: не допускаем отрицательную дельту скорости
      this.samples = [{ t, bytes }];
      return this.smoothedSpeed;
    }
    if (last && t <= last.t) {
      last.bytes = Math.max(last.bytes, bytes);
    } else {
      this.samples.push({ t, bytes });
    }

    const cutoff = t - this.windowMs;
    while (this.samples.length > 2 && this.samples[1].t < cutoff) {
      this.samples.shift();
    }

    const oldest = this.samples[0];
    const dtMs = t - oldest.t;
    const dBytes = bytes - oldest.bytes;
    if (dtMs < this.minElapsedMs || dBytes <= 0) {
      return this.smoothedSpeed;
    }

    const instantSpeed = (dBytes / dtMs) * 1000;
    this.smoothedSpeed =
      this.smoothedSpeed > 0
        ? this.smoothedSpeed * 0.35 + instantSpeed * 0.65
        : instantSpeed;
    return this.smoothedSpeed;
  }

  getStats(remainingBytes) {
    const remaining = Math.max(0, Number(remainingBytes) || 0);
    if (remaining <= 0) {
      return { speedBytesPerSec: 0, etaSec: null };
    }
    const speedBytesPerSec =
      Number.isFinite(this.smoothedSpeed) && this.smoothedSpeed > 0
        ? this.smoothedSpeed
        : 0;
    const etaSec = speedBytesPerSec > 0 ? remaining / speedBytesPerSec : null;
    return { speedBytesPerSec, etaSec };
  }
}

/**
 * Учёт прогресса по нескольким батчам:
 * attemptedBytes растёт для каждого завершённого батча (успешного или с ошибкой),
 * чтобы прогресс-бар никогда не откатывался назад при частичном сбое,
 * а countSkippedBatchItems учитывает все пропущенные батчи при раннем выходе.
 */
export function computeBatchProgressAccounting({
  attemptedBytes = 0,
  batchLoadedBytes = 0,
  batchTotalBytes = 0,
  totalBytes = 0,
  uploadFinished = false,
  serverConfirmed = false,
} = {}) {
  const safeTotal = Math.max(0, Number(totalBytes) || 0);
  const safeAttempted = Math.max(0, Number(attemptedBytes) || 0);
  const safeBatchTotal = Math.max(0, Number(batchTotalBytes) || 0);
  const clampedBatchLoaded = uploadFinished
    ? safeBatchTotal
    : Math.min(safeBatchTotal, Math.max(0, Number(batchLoadedBytes) || 0));
  const aggregateLoaded = Math.min(
    safeTotal,
    safeAttempted + clampedBatchLoaded,
  );
  const rawPercent =
    safeTotal > 0
      ? Math.min(100, Math.max(0, (aggregateLoaded / safeTotal) * 100))
      : serverConfirmed
        ? 100
        : 0;
  const exactPercent = serverConfirmed
    ? rawPercent
    : Math.min(MAX_UNCONFIRMED_TRANSFER_PERCENT, rawPercent);

  return {
    bytesLoaded: aggregateLoaded,
    bytesTotal: safeTotal,
    exactPercent,
    percent: clampPercent(exactPercent),
  };
}

export function countRemainingBatchItems(batches, fromIndex) {
  if (!Array.isArray(batches)) {
    return 0;
  }
  const start = Math.max(0, Number(fromIndex) || 0);
  let count = 0;
  for (let i = start; i < batches.length; i += 1) {
    count += Array.isArray(batches[i]?.items) ? batches[i].items.length : 0;
  }
  return count;
}

export function isRetryableUploadError(err) {
  if (!err || err.name === 'AbortError') {
    return false;
  }
  if (err instanceof ApiError) {
    return RETRYABLE_HTTP_STATUSES.has(err.httpStatus);
  }
  // Network TypeError из fetch или аналогичная ошибка транспорта
  return err instanceof TypeError || err.httpStatus === 0;
}

export function isRetryableInitError(err) {
  if (!err || err.name === 'AbortError') {
    return false;
  }
  return (
    err instanceof ApiError && RETRYABLE_INIT_HTTP_STATUSES.has(err.httpStatus)
  );
}

function isRetryableCompleteError(err) {
  if (!err || err.name === 'AbortError') {
    return false;
  }
  if (err instanceof ApiError && err.httpStatus === 409) {
    return true;
  }
  return isRetryableUploadError(err);
}

function createAbortError({ completeUncertain = false } = {}) {
  const err = new Error(
    completeUncertain
      ? t('upload.cancelUncertainNotice')
      : t('upload.cancelledMessage'),
  );
  err.name = 'AbortError';
  err.status = 'warning';
  if (completeUncertain) {
    err.completeUncertain = true;
  }
  return err;
}

function createBoundedSignal(parentSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  let timer = null;

  const onParentAbort = () => {
    controller.abort();
  };

  if (parentSignal?.aborted) {
    controller.abort();
  } else if (parentSignal) {
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }

  const ms = Number(timeoutMs);
  if (Number.isFinite(ms) && ms > 0 && !controller.signal.aborted) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, ms);
  }

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut && !parentSignal?.aborted,
    cleanup: () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (parentSignal) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
    },
  };
}

function raceWithBoundedSignal(promise, boundedSignal, isTimedOut) {
  const wrapped = Promise.resolve().then(() => promise);
  // Prevent unhandled rejection if wrapped rejects after abort/timeout wins the race
  wrapped.catch(() => {});

  if (boundedSignal.aborted) {
    return Promise.reject(
      isTimedOut()
        ? new ApiError(t('errors.uploadTimeout'), {
            status: 'error',
            httpStatus: 0,
          })
        : createAbortError(),
    );
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(
        isTimedOut()
          ? new ApiError(t('errors.uploadTimeout'), {
              status: 'error',
              httpStatus: 0,
            })
          : createAbortError(),
      );
    };

    boundedSignal.addEventListener('abort', onAbort, { once: true });
    wrapped.then(
      (val) => {
        if (settled) return;
        settled = true;
        boundedSignal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        boundedSignal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function isValidCompletePayload(data) {
  if (!data || typeof data !== 'object') {
    return false;
  }
  const entry =
    data.file && typeof data.file === 'object'
      ? data.file
      : Array.isArray(data.files) &&
          data.files[0] &&
          typeof data.files[0] === 'object'
        ? data.files[0]
        : null;
  if (!entry) {
    return false;
  }
  const hasStatusKey =
    typeof entry.statusKey === 'string' && entry.statusKey.trim().length > 0;
  return entry.success === true && hasStatusKey;
}

function sleepWithSignal(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function defaultWaitForOnline(signal) {
  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    return Promise.resolve();
  }
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  if (
    typeof window === 'undefined' ||
    typeof window.addEventListener !== 'function'
  ) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      window.removeEventListener('online', onOnline);
      signal?.removeEventListener('abort', onAbort);
    };
    const onOnline = () => {
      cleanup();
      resolve();
    };
    const onAbort = () => {
      cleanup();
      reject(createAbortError());
    };
    window.addEventListener('online', onOnline, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function defaultIsOnline() {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

function assertSameOriginUploadUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) {
    throw new ApiError('Invalid upload URL', {
      status: 'error',
      httpStatus: 400,
    });
  }
  const hasOrigin = typeof window !== 'undefined' && window.location?.origin;
  if (!hasOrigin) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//')) {
      throw new ApiError('Cross-origin upload URL is forbidden', {
        status: 'error',
        httpStatus: 400,
      });
    }
    return;
  }
  let parsed;
  try {
    parsed = new URL(raw, window.location.origin);
  } catch {
    throw new ApiError('Invalid upload URL', {
      status: 'error',
      httpStatus: 400,
    });
  }
  if (parsed.origin !== window.location.origin) {
    throw new ApiError('Cross-origin upload URL is forbidden', {
      status: 'error',
      httpStatus: 400,
    });
  }
}

function parseJsonResponseSafe(text, contentType) {
  if (
    !String(contentType || '')
      .toLowerCase()
      .includes('application/json')
  ) {
    return null;
  }
  try {
    return JSON.parse(text || 'null');
  } catch {
    return null;
  }
}

function pickErrorMessage(
  httpStatus,
  data,
  fallback,
  retryAfterSec = null,
  { isPartUpload = false } = {},
) {
  if (isInvalidCsrfResponse(httpStatus, data)) {
    return t('errors.invalidCsrf');
  }
  const serverMsg =
    (typeof data?.message === 'string' && data.message.trim()) ||
    (typeof data?.error === 'string' && data.error.trim()) ||
    '';
  return normalizeServerErrorMessage(serverMsg, httpStatus, {
    code: data?.code,
    retryAfterSec,
    fallback: fallback || t('errors.uploadStatus', { status: httpStatus }),
    isPartUpload,
  });
}

function handleUnauthorizedResponse(rawDest, onUnauthorized) {
  invalidateAllGalleryCaches();
  const wipePromise = clearAllOfflineCachesBounded(800, {
    preserveShell: true,
  });
  const safeDest = resolveSafeRedirect(rawDest, '/login');
  if (typeof onUnauthorized === 'function') {
    onUnauthorized(safeDest);
  } else if (typeof window !== 'undefined' && window.location?.assign) {
    void wipePromise.finally(() => {
      window.location.assign(safeDest);
    });
  }
}

function defaultPutPartXhr({
  url,
  chunk,
  token,
  signal,
  onProgress,
  onUnauthorized,
  invalidateCsrfToken,
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }

    try {
      assertSameOriginUploadUrl(url);
    } catch (err) {
      reject(err);
      return;
    }

    const xhr = new XMLHttpRequest();
    let settled = false;
    let timedOut = false;
    let watchdogTimer = null;

    const clearWatchdog = () => {
      if (watchdogTimer !== null) {
        clearTimeout(watchdogTimer);
        watchdogTimer = null;
      }
    };

    const cleanup = () => {
      clearWatchdog();
      signal?.removeEventListener('abort', handleAbort);
      xhr.upload.onprogress = null;
      xhr.upload.onload = null;
      xhr.onload = null;
      xhr.onerror = null;
      xhr.ontimeout = null;
      xhr.onabort = null;
    };

    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const resetWatchdog = (ms) => {
      if (settled) return;
      clearWatchdog();
      watchdogTimer = setTimeout(() => {
        timedOut = true;
        invalidateCsrfToken();
        try {
          xhr.abort();
        } catch {
          // ignore
        }
        finishReject(
          new ApiError(t('errors.partTimeout'), {
            status: 'error',
            httpStatus: 0,
          }),
        );
      }, ms);
    };

    const handleAbort = () => {
      try {
        xhr.abort();
      } catch {
        // ignore
      }
      finishReject(createAbortError());
    };

    signal?.addEventListener('abort', handleAbort, { once: true });

    xhr.open('PUT', url, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader('X-CSRF-Token', token);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('Accept', 'application/json');

    resetWatchdog(CHUNK_IDLE_TIMEOUT_MS);

    xhr.upload.onprogress = (event) => {
      resetWatchdog(CHUNK_IDLE_TIMEOUT_MS);
      if (typeof onProgress === 'function') {
        const total =
          event.lengthComputable && event.total > 0
            ? event.total
            : Number(chunk?.size || 0);
        onProgress(Math.min(total || event.loaded, event.loaded));
      }
    };

    xhr.upload.onload = () => {
      resetWatchdog(CHUNK_PROCESSING_TIMEOUT_MS);
      if (typeof onProgress === 'function') {
        onProgress(Number(chunk?.size || 0));
      }
    };

    xhr.onload = () => {
      const httpStatus = xhr.status;
      const ok = httpStatus >= 200 && httpStatus < 300;
      const data = parseJsonResponseSafe(
        xhr.responseText,
        xhr.getResponseHeader('content-type'),
      );

      if (httpStatus === 401) {
        invalidateCsrfToken();
        invalidateAllGalleryCaches();
        void clearAllOfflineCaches({ preserveShell: true });
        finishReject(
          new ApiError(t('errors.sessionExpired'), {
            status: 'warning',
            httpStatus,
            payload: data,
          }),
        );
        handleUnauthorizedResponse(
          data?.redirect || xhr.getResponseHeader('x-redirect'),
          onUnauthorized,
        );
        return;
      }

      if (!ok) {
        const retryAfterSec = parseRetryAfterSeconds(xhr);
        const message = pickErrorMessage(
          httpStatus,
          data,
          t('errors.partUploadStatus', { status: httpStatus }),
          retryAfterSec,
          { isPartUpload: true },
        );
        const err = new ApiError(message, {
          status: normalizeToastStatus(data?.status, { ok: false, httpStatus }),
          httpStatus,
          payload: data,
          code: data?.code ?? null,
          retryAfterSec,
        });
        finishReject(err);
        return;
      }

      finishResolve(data || { status: 'success' });
    };

    xhr.onerror = () => {
      invalidateCsrfToken();
      finishReject(
        new ApiError(t('errors.connectionLost'), {
          status: 'error',
          httpStatus: 0,
        }),
      );
    };

    xhr.ontimeout = () => {
      invalidateCsrfToken();
      finishReject(
        new ApiError(t('errors.uploadTimeout'), {
          status: 'error',
          httpStatus: 0,
        }),
      );
    };

    xhr.onabort = () => {
      if (timedOut) {
        finishReject(
          new ApiError(t('errors.uploadTimeout'), {
            status: 'error',
            httpStatus: 0,
          }),
        );
        return;
      }
      finishReject(createAbortError());
    };

    xhr.send(chunk);
  });
}

async function fetchJsonWithCsrf({
  url,
  method,
  body,
  isFormData = false,
  signal,
  timeoutMs = CONTROL_REQUEST_TIMEOUT_MS,
  requireJson = false,
  onRequestStart,
  fetchImpl,
  getCsrfToken,
  invalidateCsrfToken,
  onUnauthorized,
  fallbackError,
}) {
  assertSameOriginUploadUrl(url);

  const send = async (token) => {
    const headers = {
      Accept: 'application/json',
      'X-CSRF-Token': token,
    };
    if (!isFormData && body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const bounded = createBoundedSignal(signal, timeoutMs);
    try {
      let res;
      try {
        onRequestStart?.();
        res = await raceWithBoundedSignal(
          fetchImpl(url, {
            method,
            credentials: 'include',
            headers,
            body: isFormData
              ? body
              : body !== undefined
                ? JSON.stringify(body)
                : undefined,
            signal: bounded.signal,
          }),
          bounded.signal,
          bounded.isTimedOut,
        );
      } catch (err) {
        if (signal?.aborted) {
          throw createAbortError();
        }
        if (bounded.isTimedOut()) {
          invalidateCsrfToken();
          throw new ApiError(t('errors.uploadTimeout'), {
            status: 'error',
            httpStatus: 0,
          });
        }
        if (err?.name === 'AbortError') {
          throw createAbortError();
        }
        invalidateCsrfToken();
        throw new ApiError(t('errors.connectionLost'), {
          status: 'error',
          httpStatus: 0,
        });
      }

      let data = null;
      let jsonParseFailed = false;
      const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
      if (ct.includes('application/json')) {
        try {
          data = await raceWithBoundedSignal(
            res.json(),
            bounded.signal,
            bounded.isTimedOut,
          );
        } catch (err) {
          if (signal?.aborted) {
            throw createAbortError();
          }
          if (bounded.isTimedOut()) {
            invalidateCsrfToken();
            throw new ApiError(t('errors.uploadTimeout'), {
              status: 'error',
              httpStatus: 0,
            });
          }
          if (err?.name === 'AbortError') {
            throw createAbortError();
          }
          data = null;
          jsonParseFailed = true;
        }
      } else if (requireJson && res.ok) {
        jsonParseFailed = true;
      }

      if (res.status === 401) {
        invalidateCsrfToken();
        invalidateAllGalleryCaches();
        void clearAllOfflineCaches({ preserveShell: true });
        handleUnauthorizedResponse(
          data?.redirect || res.headers?.get?.('x-redirect'),
          onUnauthorized,
        );
        throw new ApiError(t('errors.sessionExpired'), {
          status: 'warning',
          httpStatus: 401,
          payload: data,
        });
      }

      if (!res.ok) {
        const retryAfterSec = parseRetryAfterSeconds(res);
        const err = new ApiError(
          pickErrorMessage(res.status, data, fallbackError, retryAfterSec),
          {
            status: normalizeToastStatus(data?.status, {
              ok: false,
              httpStatus: res.status,
            }),
            httpStatus: res.status,
            payload: data,
            code: data?.code ?? null,
            retryAfterSec,
          },
        );
        throw err;
      }

      if (requireJson && (jsonParseFailed || data === null)) {
        const truncatedErr = new ApiError(
          fallbackError || t('upload.incompleteVideoResponse'),
          {
            status: 'error',
            httpStatus: 0,
            payload: data,
          },
        );
        truncatedErr.truncatedResponse = true;
        throw truncatedErr;
      }

      return data;
    } finally {
      bounded.cleanup();
    }
  };

  const tokenBounded = createBoundedSignal(signal, timeoutMs);
  let token;
  try {
    token = await raceWithBoundedSignal(
      getCsrfToken({ signal: tokenBounded.signal, timeoutMs }),
      tokenBounded.signal,
      tokenBounded.isTimedOut,
    );
  } finally {
    tokenBounded.cleanup();
  }
  if (signal?.aborted) {
    throw createAbortError();
  }

  try {
    return await send(token);
  } catch (err) {
    if (
      err instanceof ApiError &&
      isInvalidCsrfResponse(err.httpStatus, err.payload) &&
      !signal?.aborted
    ) {
      const refreshBounded = createBoundedSignal(signal, timeoutMs);
      let refreshed;
      try {
        refreshed = await raceWithBoundedSignal(
          getCsrfToken({
            forceRefresh: true,
            failedToken: token,
            signal: refreshBounded.signal,
            timeoutMs,
          }),
          refreshBounded.signal,
          refreshBounded.isTimedOut,
        );
      } finally {
        refreshBounded.cleanup();
      }
      if (signal?.aborted) {
        throw createAbortError();
      }
      return send(refreshed);
    }
    throw err;
  }
}

async function fetchMultipartSessionState({
  baseUrl,
  uploadId,
  signal,
  timeoutMs = CONTROL_REQUEST_TIMEOUT_MS,
  fetchImpl,
  onUnauthorized,
  invalidateCsrfToken,
}) {
  const url = `${baseUrl}/${encodeURIComponent(uploadId)}`;
  assertSameOriginUploadUrl(url);
  const bounded = createBoundedSignal(signal, timeoutMs);
  try {
    const res = await raceWithBoundedSignal(
      fetchImpl(url, {
        method: 'GET',
        credentials: 'include',
        headers: {
          Accept: 'application/json',
        },
        signal: bounded.signal,
      }),
      bounded.signal,
      bounded.isTimedOut,
    );

    let data = null;
    const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
    if (ct.includes('application/json')) {
      try {
        data = await raceWithBoundedSignal(
          res.json(),
          bounded.signal,
          bounded.isTimedOut,
        );
      } catch (err) {
        if (signal?.aborted) {
          throw createAbortError();
        }
        if (bounded.isTimedOut()) {
          return { ok: false, httpStatus: 0, data: null };
        }
        if (err?.name === 'AbortError') {
          throw createAbortError();
        }
        data = null;
      }
    }

    if (res.status === 401) {
      invalidateCsrfToken();
      invalidateAllGalleryCaches();
      void clearAllOfflineCaches({ preserveShell: true });
      handleUnauthorizedResponse(
        data?.redirect || res.headers?.get?.('x-redirect'),
        onUnauthorized,
      );
      throw new ApiError(t('errors.sessionExpired'), {
        status: 'warning',
        httpStatus: 401,
        payload: data,
      });
    }

    return { ok: Boolean(res.ok), httpStatus: Number(res.status) || 0, data };
  } catch (err) {
    if (err instanceof ApiError && err.httpStatus === 401) {
      throw err;
    }
    if (signal?.aborted) {
      throw createAbortError();
    }
    if (bounded.isTimedOut()) {
      return { ok: false, httpStatus: 0, data: null };
    }
    if (err?.name === 'AbortError') {
      throw createAbortError();
    }
    return { ok: false, httpStatus: 0, data: null };
  } finally {
    bounded.cleanup();
  }
}

async function sendMultipartAbort({
  baseUrl,
  uploadId,
  fetchImpl,
  getCsrfToken,
  timeoutMs = ABORT_CLEANUP_TIMEOUT_MS,
}) {
  if (!uploadId) return;
  const effectiveTimeout =
    Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Number(timeoutMs)
      : ABORT_CLEANUP_TIMEOUT_MS;
  const cleanupController = new AbortController();
  let timer = null;
  let timedOut = false;

  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      cleanupController.abort();
      resolve();
    }, effectiveTimeout);
  });

  const cleanupTask = (async () => {
    try {
      const sendDelete = (csrfToken) =>
        fetchImpl(`${baseUrl}/${encodeURIComponent(uploadId)}`, {
          method: 'DELETE',
          credentials: 'include',
          headers: {
            Accept: 'application/json',
            'X-CSRF-Token': csrfToken,
          },
          keepalive: true,
          signal: cleanupController.signal,
        });

      const token = await getCsrfToken({
        signal: cleanupController.signal,
        timeoutMs: effectiveTimeout,
      }).catch(() => null);
      if (!token || timedOut || cleanupController.signal.aborted) {
        return;
      }
      const res = await sendDelete(token);
      if (
        res &&
        res.status === 403 &&
        !timedOut &&
        !cleanupController.signal.aborted
      ) {
        let data = null;
        try {
          const ct = String(
            res.headers?.get?.('content-type') || '',
          ).toLowerCase();
          if (
            ct.includes('application/json') &&
            typeof res.json === 'function'
          ) {
            data = await res.json();
          }
        } catch {
          data = null;
        }
        if (isInvalidCsrfResponse(res.status, data)) {
          const refreshedToken = await getCsrfToken({
            forceRefresh: true,
            failedToken: token,
            signal: cleanupController.signal,
            timeoutMs: effectiveTimeout,
          }).catch(() => null);
          if (
            refreshedToken &&
            !timedOut &&
            !cleanupController.signal.aborted
          ) {
            await sendDelete(refreshedToken);
          }
        }
      }
    } catch {
      // Очистка на сервере best-effort (orphan sweeper также подчистит через 24ч)
    }
  })();

  try {
    await Promise.race([cleanupTask, timeoutPromise]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

/**
 * Чанковая возобновляемая загрузка больших видео (Approach A: Backend -> S3 Multipart).
 * - Автоповтор частей с экспоненциальной задержкой (1s, 2s, 4s, 8s) и паузой до события `online`;
 * - Параллельность 2 части (или 1 на медленном канале);
 * - Живой расчёт скорости (МБ/с), ETA и 0.1% точности с обновлением каждые ~200 мс;
 * - При отмене (AbortSignal) или фатальной ошибке вызывает DELETE /multipart/:uploadId.
 */
export async function uploadVideoChunked({
  file,
  coverFile = null,
  folderPath,
  notifyFamily = true,
  notifyBatchId = null,
  stripGps,
  signal,
  onProgress,
  onUnauthorized,
  chunkSizeBytes = DEFAULT_CHUNK_SIZE_BYTES,
  largeChunkSizeBytes = LARGE_CHUNK_SIZE_BYTES,
  concurrency,
  initRetryDelaysMs = INIT_RETRY_BACKOFF_MS,
  retryDelaysMs = RETRY_BACKOFF_MS,
  completeRetryDelaysMs = COMPLETE_RETRY_BACKOFF_MS,
  progressIntervalMs = PROGRESS_EMIT_INTERVAL_MS,
  abortCleanupTimeoutMs = ABORT_CLEANUP_TIMEOUT_MS,
  controlTimeoutMs = CONTROL_REQUEST_TIMEOUT_MS,
  coverTimeoutMs = COVER_UPLOAD_TIMEOUT_MS,
  completeTimeoutMs = COMPLETE_REQUEST_TIMEOUT_MS,
  baseUrl = MULTIPART_BASE_API,
  fetchImpl = fetch,
  putPartImpl = defaultPutPartXhr,
  getCsrfToken = defaultGetCsrfToken,
  invalidateCsrfToken = defaultInvalidateCsrfToken,
  isOnline = defaultIsOnline,
  waitForOnline = defaultWaitForOnline,
  sleepImpl = sleepWithSignal,
  now = () => Date.now(),
} = {}) {
  if (!file || !(Number(file.size) > 0)) {
    throw new ApiError(t('upload.videoEmptyError'), {
      status: 'warning',
      httpStatus: 400,
    });
  }
  if (signal?.aborted) {
    throw createAbortError();
  }

  const fileSize = Number(file.size);
  const coverSize = Math.max(0, Number(coverFile?.size || 0));
  const totalBytes = fileSize + coverSize;
  const speedTracker = new UploadSpeedTracker({ now });
  const workerConcurrency = resolveUploadConcurrency(concurrency);

  const internalAbort = new AbortController();
  const handleExternalAbort = () => internalAbort.abort();
  signal?.addEventListener('abort', handleExternalAbort, { once: true });

  let uploadId = null;
  let completed = false;
  let completeMayBeInFlight = false;
  let lastEmitAt = 0;
  let highWaterBytes = 0;
  let totalWireBytes = 0;
  let activeRetryHint = '';
  let activeDetail = t('upload.detailPreparingVideo');
  const partProgress = new Map();
  const partWireProgress = new Map();
  const partRetryHints = new Map();

  const resolveActiveRetryHint = () => {
    if (activeRetryHint) {
      return activeRetryHint;
    }
    let latest = '';
    for (const hint of partRetryHints.values()) {
      if (hint) latest = hint;
    }
    return latest;
  };

  const computeLoadedBytes = () => {
    let sum = 0;
    for (const val of partProgress.values()) {
      sum += val;
    }
    return Math.min(fileSize, sum);
  };

  const emitProgress = ({
    force = false,
    loadedOverride = null,
    confirmed = false,
    hideSpeed = false,
  } = {}) => {
    if (typeof onProgress !== 'function') return;
    const t = now();
    if (!force && t - lastEmitAt < progressIntervalMs) {
      return;
    }
    lastEmitAt = t;

    const rawLoaded =
      loadedOverride !== null ? loadedOverride : computeLoadedBytes();
    highWaterBytes = Math.min(totalBytes, Math.max(highWaterBytes, rawLoaded));
    const rawPercent =
      totalBytes > 0
        ? Math.min(100, Math.max(0, (highWaterBytes / totalBytes) * 100))
        : confirmed
          ? 100
          : 0;
    const exactPercent = confirmed
      ? rawPercent
      : Math.min(MAX_UNCONFIRMED_TRANSFER_PERCENT, rawPercent);
    const remaining = Math.max(0, totalBytes - highWaterBytes);
    const { speedBytesPerSec, etaSec } =
      hideSpeed || confirmed || remaining <= 0
        ? { speedBytesPerSec: 0, etaSec: null }
        : speedTracker.getStats(remaining);

    onProgress({
      bytesLoaded: highWaterBytes,
      bytesTotal: totalBytes,
      exactPercent,
      percent: clampPercent(exactPercent),
      speedBytesPerSec,
      etaSec,
      retryHint: resolveActiveRetryHint(),
      detail: activeDetail,
      confirmed,
    });
  };

  const shouldNotifyFamily = notifyFamily !== false;
  const hasExplicitStripGps = typeof stripGps === 'boolean';
  const safeNotifyBatchId =
    typeof notifyBatchId === 'string' && notifyBatchId.trim()
      ? notifyBatchId.trim()
      : null;

  try {
    emitProgress({ force: true, loadedOverride: 0 });

    let initData = null;
    let initAttempt = 0;
    while (true) {
      if (internalAbort.signal.aborted) {
        throw createAbortError();
      }
      if (!isOnline()) {
        activeRetryHint = t('upload.retryOfflineWaiting');
        emitProgress({ force: true, loadedOverride: 0, hideSpeed: true });
        await waitForOnline(internalAbort.signal);
        activeRetryHint = t('upload.retryOnlineResuming');
        emitProgress({ force: true, loadedOverride: 0, hideSpeed: true });
      }
      try {
        initData = await fetchJsonWithCsrf({
          url: `${baseUrl}/init`,
          method: 'POST',
          body: {
            path: folderPath,
            filename: file.name || 'video.mp4',
            fileSize,
            contentType: file.type || 'application/octet-stream',
            notifyFamily: shouldNotifyFamily,
            ...(safeNotifyBatchId ? { notifyBatchId: safeNotifyBatchId } : {}),
            ...(hasExplicitStripGps ? { stripGps } : {}),
          },
          signal: internalAbort.signal,
          timeoutMs: controlTimeoutMs,
          fetchImpl,
          getCsrfToken,
          invalidateCsrfToken,
          onUnauthorized,
          fallbackError: t('upload.initFailed'),
        });
        activeRetryHint = '';
        break;
      } catch (err) {
        if (err instanceof ApiError && err.httpStatus === 401) {
          throw err;
        }
        if (err?.name === 'AbortError' || internalAbort.signal.aborted) {
          throw createAbortError();
        }
        if (!isRetryableInitError(err)) {
          throw err;
        }
        if (!isOnline()) {
          activeRetryHint = t('upload.retryOfflineWaiting');
          emitProgress({ force: true, loadedOverride: 0, hideSpeed: true });
          await waitForOnline(internalAbort.signal);
          activeRetryHint = t('upload.retryReconnecting');
          emitProgress({ force: true, loadedOverride: 0, hideSpeed: true });
          continue;
        }
        if (initAttempt >= initRetryDelaysMs.length) {
          throw err;
        }
        const baseDelay = initRetryDelaysMs[initAttempt] ?? 1000;
        const retryAfterMs =
          Number.isFinite(err?.retryAfterSec) && err.retryAfterSec > 0
            ? Math.min(30_000, err.retryAfterSec * 1000)
            : 0;
        const waitMs = Math.max(baseDelay, retryAfterMs);
        initAttempt += 1;
        activeRetryHint = t('upload.retryReconnectingAttempt', {
          attempt: initAttempt,
          total: initRetryDelaysMs.length,
        });
        emitProgress({ force: true, loadedOverride: 0, hideSpeed: true });
        await sleepImpl(waitMs, internalAbort.signal);
      }
    }

    uploadId = String(initData?.uploadId || '').trim();
    if (!uploadId) {
      throw new ApiError(t('upload.missingUploadId'), {
        status: 'error',
        httpStatus: 500,
        payload: initData,
      });
    }

    const serverPartSize = Number(initData.partSize || initData.chunkSizeBytes);
    let partSize =
      Number.isFinite(serverPartSize) && serverPartSize > 0
        ? Math.floor(serverPartSize)
        : selectPartSize(fileSize, { chunkSizeBytes, largeChunkSizeBytes });
    if (fileSize > MIN_PART_SIZE_BYTES) {
      partSize = Math.max(MIN_PART_SIZE_BYTES, partSize);
    }
    const minPartSizeForLimit = Math.ceil(fileSize / MAX_MULTIPART_PARTS);
    if (partSize < minPartSizeForLimit) {
      partSize = minPartSizeForLimit;
    }

    const parts = buildPartRanges(fileSize, partSize);
    if (parts.length === 0 || parts.length > MAX_MULTIPART_PARTS) {
      throw new ApiError(t('upload.splitPartsError'), {
        status: 'error',
        httpStatus: 400,
      });
    }

    activeDetail = t('upload.detailVideo');
    speedTracker.record(0, now());
    emitProgress({ force: true });

    let nextIndex = 0;
    let fatalError = null;

    const uploadSinglePartWithRetry = async (part) => {
      const partUrl = `${baseUrl}/${encodeURIComponent(uploadId)}/part/${part.partNumber}`;
      let shouldForceRefreshCsrf = false;
      let failedCsrfToken = null;
      let csrfRetryUsed = false;
      let attempt = 0;

      while (true) {
        if (internalAbort.signal.aborted) {
          throw createAbortError();
        }

        if (!isOnline()) {
          partRetryHints.set(part.partNumber, t('upload.retryOfflineWaiting'));
          emitProgress({ force: true });
          await waitForOnline(internalAbort.signal);
          partRetryHints.set(part.partNumber, t('upload.retryOnlineResuming'));
          emitProgress({ force: true });
        }

        const chunkBlob = file.slice(part.start, part.end);
        partProgress.set(part.partNumber, 0);
        partWireProgress.set(part.partNumber, 0);

        let token = null;
        try {
          const tokenBounded = createBoundedSignal(
            internalAbort.signal,
            controlTimeoutMs,
          );
          try {
            token = await raceWithBoundedSignal(
              getCsrfToken({
                forceRefresh: shouldForceRefreshCsrf,
                failedToken: failedCsrfToken,
                signal: tokenBounded.signal,
                timeoutMs: controlTimeoutMs,
              }),
              tokenBounded.signal,
              tokenBounded.isTimedOut,
            );
          } finally {
            tokenBounded.cleanup();
          }
          if (internalAbort.signal.aborted) {
            throw createAbortError();
          }
          shouldForceRefreshCsrf = false;
          failedCsrfToken = null;

          await putPartImpl({
            url: partUrl,
            chunk: chunkBlob,
            partNumber: part.partNumber,
            token,
            signal: internalAbort.signal,
            onUnauthorized,
            invalidateCsrfToken,
            onProgress: (loadedBytes) => {
              const clamped = Math.min(
                part.size,
                Math.max(0, Number(loadedBytes) || 0),
              );
              const prevWire = partWireProgress.get(part.partNumber) || 0;
              if (clamped > prevWire) {
                totalWireBytes += clamped - prevWire;
                partWireProgress.set(part.partNumber, clamped);
                speedTracker.record(totalWireBytes, now());
              }
              partProgress.set(part.partNumber, clamped);
              partRetryHints.delete(part.partNumber);
              emitProgress();
            },
          });

          const prevWire = partWireProgress.get(part.partNumber) || 0;
          if (part.size > prevWire) {
            totalWireBytes += part.size - prevWire;
            partWireProgress.set(part.partNumber, part.size);
            speedTracker.record(totalWireBytes, now());
          }
          partProgress.set(part.partNumber, part.size);
          partRetryHints.delete(part.partNumber);
          emitProgress({ force: true });
          return;
        } catch (err) {
          if (err instanceof ApiError && err.httpStatus === 401) {
            throw err;
          }
          if (err?.name === 'AbortError' || internalAbort.signal.aborted) {
            throw createAbortError();
          }

          if (
            err instanceof ApiError &&
            isInvalidCsrfResponse(err.httpStatus, err.payload) &&
            !csrfRetryUsed
          ) {
            csrfRetryUsed = true;
            shouldForceRefreshCsrf = true;
            failedCsrfToken = token;
            continue;
          }

          if (!isRetryableUploadError(err)) {
            throw err;
          }

          if (!isOnline()) {
            partRetryHints.set(
              part.partNumber,
              t('upload.retryOfflineWaiting'),
            );
            emitProgress({ force: true });
            await waitForOnline(internalAbort.signal);
            partRetryHints.set(part.partNumber, t('upload.retryReconnecting'));
            emitProgress({ force: true });
            continue;
          }

          if (attempt >= retryDelaysMs.length) {
            throw err;
          }

          const baseDelay = retryDelaysMs[attempt];
          const retryAfterMs =
            Number.isFinite(err?.retryAfterSec) && err.retryAfterSec > 0
              ? Math.min(30_000, err.retryAfterSec * 1000)
              : 0;
          const waitMs = Math.max(baseDelay, retryAfterMs);
          attempt += 1;

          partRetryHints.set(
            part.partNumber,
            t('upload.retryReconnectingAttempt', {
              attempt,
              total: retryDelaysMs.length,
            }),
          );
          emitProgress({ force: true });
          await sleepImpl(waitMs, internalAbort.signal);
        }
      }
    };

    const runWorker = async () => {
      while (!fatalError && !internalAbort.signal.aborted) {
        const current = nextIndex;
        if (current >= parts.length) {
          return;
        }
        nextIndex += 1;
        try {
          await uploadSinglePartWithRetry(parts[current]);
        } catch (err) {
          if (
            !fatalError ||
            (err instanceof ApiError && err.httpStatus === 401)
          ) {
            fatalError = err;
            internalAbort.abort();
          }
          throw err;
        }
      }
    };

    const workersCount = Math.min(workerConcurrency, parts.length);
    const results = await Promise.allSettled(
      Array.from({ length: workersCount }, () => runWorker()),
    );

    if (fatalError) {
      throw fatalError;
    }
    const rejected = results.find((r) => r.status === 'rejected');
    if (rejected) {
      throw rejected.reason;
    }

    if (coverFile) {
      activeDetail = t('upload.detailUploadingCover');
      activeRetryHint = '';
      partRetryHints.clear();
      emitProgress({ force: true, hideSpeed: true });

      let coverAttempt = 0;
      while (true) {
        if (internalAbort.signal.aborted) {
          throw createAbortError();
        }
        if (!isOnline()) {
          activeRetryHint = t('upload.retryOfflineWaiting');
          emitProgress({ force: true, hideSpeed: true });
          await waitForOnline(internalAbort.signal);
          activeRetryHint = t('upload.retryCover');
          emitProgress({ force: true, hideSpeed: true });
        }
        try {
          const coverForm = new FormData();
          coverForm.append('cover', coverFile);
          await fetchJsonWithCsrf({
            url: `${baseUrl}/${encodeURIComponent(uploadId)}/cover`,
            method: 'POST',
            body: coverForm,
            isFormData: true,
            signal: internalAbort.signal,
            timeoutMs: coverTimeoutMs,
            fetchImpl,
            getCsrfToken,
            invalidateCsrfToken,
            onUnauthorized,
            fallbackError: t('upload.coverUploadFailed'),
          });
          activeRetryHint = '';
          break;
        } catch (err) {
          if (err instanceof ApiError && err.httpStatus === 401) {
            throw err;
          }
          if (err?.name === 'AbortError' || internalAbort.signal.aborted) {
            throw createAbortError();
          }
          if (!isRetryableUploadError(err)) {
            throw err;
          }
          if (!isOnline()) {
            activeRetryHint = t('upload.retryOfflineWaiting');
            emitProgress({ force: true, hideSpeed: true });
            await waitForOnline(internalAbort.signal);
            activeRetryHint = t('upload.retryCover');
            emitProgress({ force: true, hideSpeed: true });
            continue;
          }
          if (coverAttempt >= retryDelaysMs.length) {
            throw err;
          }
          const baseDelay = retryDelaysMs[coverAttempt] ?? 1000;
          const retryAfterMs =
            Number.isFinite(err?.retryAfterSec) && err.retryAfterSec > 0
              ? Math.min(30_000, err.retryAfterSec * 1000)
              : 0;
          const waitMs = Math.max(baseDelay, retryAfterMs);
          coverAttempt += 1;
          activeRetryHint = t('upload.retryCoverAttempt', {
            attempt: coverAttempt,
            total: retryDelaysMs.length,
          });
          emitProgress({ force: true, hideSpeed: true });
          await sleepImpl(waitMs, internalAbort.signal);
        }
      }
      emitProgress({
        force: true,
        loadedOverride: totalBytes,
        hideSpeed: true,
      });
    }

    activeDetail = t('upload.detailFinalizing');
    activeRetryHint = '';
    emitProgress({ force: true, loadedOverride: totalBytes, hideSpeed: true });

    let completeData = null;
    let completeAttempt = 0;
    let nextAttemptUseSessionGet = false;

    const resolveSessionProbe = async () => {
      const sessionRes = await fetchMultipartSessionState({
        baseUrl,
        uploadId,
        signal: internalAbort.signal,
        timeoutMs: controlTimeoutMs,
        fetchImpl,
        onUnauthorized,
        invalidateCsrfToken,
      });

      if (sessionRes.ok && sessionRes.data) {
        const sessionStatus = String(
          sessionRes.data.sessionStatus || '',
        ).toLowerCase();
        const sessionStatusKey =
          typeof sessionRes.data.statusKey === 'string'
            ? sessionRes.data.statusKey.trim()
            : '';
        if (sessionStatus === 'completed' && sessionStatusKey) {
          return {
            outcome: 'completed',
            data: {
              status: 'success',
              file: {
                success: true,
                kind: 'video',
                filename: sessionRes.data.baseName || file.name || 'video.mp4',
                statusKey: sessionStatusKey,
                hasCustomCover: Boolean(sessionRes.data.hasCustomCover),
              },
            },
          };
        }
        if (sessionStatus === 'completing') {
          return {
            outcome: 'completing',
            error: new ApiError(t('upload.completeFailed'), {
              status: 'warning',
              httpStatus: 409,
              payload: sessionRes.data,
            }),
          };
        }
        if (
          sessionStatus === 'failed' ||
          sessionStatus === 'aborted' ||
          sessionStatus === 'expired'
        ) {
          return {
            outcome: 'fatal',
            error: new ApiError(t('upload.completeFailed'), {
              status: 'error',
              httpStatus: 409,
              payload: sessionRes.data,
            }),
          };
        }
        return { outcome: 'active' };
      }

      if (sessionRes.httpStatus === 404) {
        return {
          outcome: 'fatal',
          error: new ApiError(t('upload.completeFailed'), {
            status: 'warning',
            httpStatus: 404,
            payload: sessionRes.data,
          }),
        };
      }

      return {
        outcome: 'transient',
        error: new ApiError(t('upload.completeFailed'), {
          status: 'error',
          httpStatus: sessionRes.httpStatus || 0,
          payload: sessionRes.data,
        }),
      };
    };

    while (true) {
      if (internalAbort.signal.aborted) {
        throw createAbortError({ completeUncertain: completeMayBeInFlight });
      }
      if (!isOnline()) {
        activeRetryHint = t('upload.retryOfflineWaiting');
        emitProgress({ force: true });
        try {
          await waitForOnline(internalAbort.signal);
        } catch (waitErr) {
          if (waitErr?.name === 'AbortError' || internalAbort.signal.aborted) {
            throw createAbortError({
              completeUncertain: completeMayBeInFlight,
            });
          }
          throw waitErr;
        }
        activeRetryHint = t('upload.retryConfirm');
        emitProgress({ force: true });
      }

      let statusForHint = null;
      let retryErr = null;
      let runPostComplete = true;

      try {
        if (nextAttemptUseSessionGet) {
          const probe = await resolveSessionProbe();
          if (probe.outcome === 'completed') {
            completeData = probe.data;
            activeRetryHint = '';
            break;
          }
          if (probe.outcome === 'fatal') {
            throw probe.error;
          }
          if (probe.outcome === 'completing') {
            runPostComplete = false;
            statusForHint = 409;
            retryErr = probe.error;
          } else if (probe.outcome === 'transient') {
            runPostComplete = false;
            nextAttemptUseSessionGet = false;
            statusForHint = probe.error?.httpStatus ?? null;
            retryErr = probe.error;
          } else {
            // sessionStatus === 'active' -> run idempotent POST /complete immediately
            nextAttemptUseSessionGet = false;
            runPostComplete = true;
          }
        }

        if (runPostComplete) {
          let rawComplete = null;
          let truncatedErr = null;
          try {
            rawComplete = await fetchJsonWithCsrf({
              url: `${baseUrl}/${encodeURIComponent(uploadId)}/complete`,
              method: 'POST',
              body: {
                notifyFamily: shouldNotifyFamily,
                ...(safeNotifyBatchId
                  ? { notifyBatchId: safeNotifyBatchId }
                  : {}),
                ...(hasExplicitStripGps ? { stripGps } : {}),
              },
              signal: internalAbort.signal,
              timeoutMs: completeTimeoutMs,
              requireJson: true,
              onRequestStart: () => {
                completeMayBeInFlight = true;
              },
              fetchImpl,
              getCsrfToken,
              invalidateCsrfToken,
              onUnauthorized,
              fallbackError: t('upload.completeFailed'),
            });
          } catch (postErr) {
            if (postErr?.truncatedResponse) {
              truncatedErr = postErr;
            } else {
              throw postErr;
            }
          }

          if (!truncatedErr && isValidCompletePayload(rawComplete)) {
            completeData = rawComplete;
            activeRetryHint = '';
            break;
          }

          // HTTP 200 returned truncated/incomplete body -> query GET session state on the same uploadId
          completeMayBeInFlight = true;
          const fallbackTruncatedErr =
            truncatedErr ||
            new ApiError(t('upload.incompleteVideoResponse'), {
              status: 'error',
              httpStatus: 0,
              payload: rawComplete,
            });
          const probe = await resolveSessionProbe();
          if (probe.outcome === 'completed') {
            completeData = probe.data;
            activeRetryHint = '';
            break;
          }
          if (probe.outcome === 'fatal') {
            throw probe.error;
          }
          if (probe.outcome === 'completing') {
            nextAttemptUseSessionGet = true;
            statusForHint = 409;
            retryErr = probe.error;
          } else {
            // 'active' or transient GET failure -> retry idempotent POST /complete after backoff
            nextAttemptUseSessionGet = false;
            statusForHint = 0;
            retryErr = fallbackTruncatedErr;
          }
        }
      } catch (err) {
        if (err instanceof ApiError && err.httpStatus === 401) {
          throw err;
        }
        const status = err instanceof ApiError ? err.httpStatus : null;
        if (
          status === 409 ||
          status === 0 ||
          status === 408 ||
          status === 502 ||
          status === 503 ||
          status === 504
        ) {
          completeMayBeInFlight = true;
        }

        if (err?.name === 'AbortError' || internalAbort.signal.aborted) {
          throw createAbortError({ completeUncertain: completeMayBeInFlight });
        }

        if (!isRetryableCompleteError(err)) {
          throw err;
        }

        statusForHint = status;
        retryErr = err;
      }

      if (!isOnline()) {
        activeRetryHint = t('upload.retryOfflineWaiting');
        emitProgress({ force: true });
        try {
          await waitForOnline(internalAbort.signal);
        } catch (waitErr) {
          if (waitErr?.name === 'AbortError' || internalAbort.signal.aborted) {
            throw createAbortError({
              completeUncertain: completeMayBeInFlight,
            });
          }
          throw waitErr;
        }
        activeRetryHint = t('upload.retryConfirm');
        emitProgress({ force: true });
        continue;
      }

      if (completeAttempt >= completeRetryDelaysMs.length) {
        throw (
          retryErr ||
          new ApiError(t('upload.completeFailed'), {
            status: 'error',
            httpStatus: 0,
          })
        );
      }

      const baseDelay = completeRetryDelaysMs[completeAttempt] ?? 2000;
      const retryAfterMs =
        Number.isFinite(retryErr?.retryAfterSec) && retryErr.retryAfterSec > 0
          ? Math.min(30_000, retryErr.retryAfterSec * 1000)
          : 0;
      const waitMs = Math.max(baseDelay, retryAfterMs);
      completeAttempt += 1;

      activeRetryHint =
        statusForHint === 409
          ? t('upload.retryAssemblingAttempt', {
              attempt: completeAttempt,
              total: completeRetryDelaysMs.length,
            })
          : t('upload.retryConfirmAttempt', {
              attempt: completeAttempt,
              total: completeRetryDelaysMs.length,
            });
      emitProgress({ force: true });
      try {
        await sleepImpl(waitMs, internalAbort.signal);
      } catch (sleepErr) {
        if (sleepErr?.name === 'AbortError' || internalAbort.signal.aborted) {
          throw createAbortError({ completeUncertain: completeMayBeInFlight });
        }
        throw sleepErr;
      }
    }

    completed = true;
    emitProgress({
      force: true,
      loadedOverride: totalBytes,
      confirmed: true,
      hideSpeed: true,
    });
    return completeData;
  } catch (err) {
    if (err?.httpStatus === 401) {
      invalidateCsrfToken();
      invalidateAllGalleryCaches();
      void clearAllOfflineCaches({ preserveShell: true });
    }
    if (
      uploadId &&
      !completed &&
      !completeMayBeInFlight &&
      err?.httpStatus !== 401
    ) {
      await sendMultipartAbort({
        baseUrl,
        uploadId,
        fetchImpl,
        getCsrfToken,
        timeoutMs: abortCleanupTimeoutMs,
      });
    }
    throw err;
  } finally {
    signal?.removeEventListener('abort', handleExternalAbort);
  }
}
