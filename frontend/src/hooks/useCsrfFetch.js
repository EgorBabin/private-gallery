import { useCallback, useRef } from 'react';
import { invalidateSessionCache } from '@/hooks/useCheckSession';
import { t } from '@/i18n';
import {
  ApiError,
  normalizeServerErrorMessage,
  normalizeToastStatus,
  parseRetryAfterSeconds,
} from '@/utils/apiResponse';
import {
  CSRF_FETCH_TIMEOUT_MS,
  getCsrfToken,
  invalidateCsrfToken,
  isInvalidCsrfResponse,
} from '@/utils/csrfToken';
import { invalidateAllGalleryCaches } from '@/utils/galleryCache';
import {
  clearAllOfflineCaches,
  clearAllOfflineCachesBounded,
} from '@/utils/offlinePreviewCache';
import { clampPercent } from '@/utils/imageFormats';
import { resolveSafeRedirect } from '@/utils/safeRedirect';

export { getCsrfToken, invalidateCsrfToken, resolveSafeRedirect };

const PROGRESS_THROTTLE_MS = 200;
const UPLOAD_IDLE_TIMEOUT_MS = 120_000;
const SERVER_PROCESSING_TIMEOUT_MS = 300_000;

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function assertSameOriginRequest(url) {
  const raw =
    typeof url === 'string'
      ? url
      : url instanceof URL
        ? url.href
        : url && typeof url.url === 'string'
          ? url.url
          : '';
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    throw new Error('Invalid request URL');
  }
  if (typeof window === 'undefined' || !window.location?.origin) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith('//')) {
      throw new Error('Cross-origin authenticated request is forbidden');
    }
    return;
  }
  let parsed;
  try {
    parsed = new URL(trimmed, window.location.origin);
  } catch {
    throw new Error('Invalid request URL');
  }
  if (parsed.origin !== window.location.origin) {
    throw new Error('Cross-origin authenticated request is forbidden');
  }
}

function parseXhrJson(xhr) {
  const contentType = String(
    xhr.getResponseHeader('content-type') || '',
  ).toLowerCase();
  if (!contentType.includes('application/json')) {
    return null;
  }
  try {
    return JSON.parse(xhr.responseText || 'null');
  } catch {
    return null;
  }
}

function createAbortError() {
  const err = new Error(t('upload.cancelledMessage'));
  err.name = 'AbortError';
  err.status = 'warning';
  return err;
}

function formatXhrErrorMessage(httpStatus, data, ok, retryAfterSec = null) {
  if (ok) {
    return (
      (typeof data?.message === 'string' && data.message.trim()) ||
      t('upload.filesUploaded')
    );
  }
  if (isInvalidCsrfResponse(httpStatus, data)) {
    return t('errors.invalidCsrf');
  }
  const serverMessage =
    (typeof data?.message === 'string' && data.message.trim()) ||
    (typeof data?.error === 'string' && data.error.trim()) ||
    '';
  return normalizeServerErrorMessage(serverMessage, httpStatus, {
    code: data?.code,
    retryAfterSec,
    fallback: t('errors.uploadStatus', { status: httpStatus }),
  });
}

export function useCsrfFetch() {
  return useCallback(async (url, options = {}) => {
    assertSameOriginRequest(url);
    const method = (options.method || 'GET').toUpperCase();
    const isMutating = MUTATING_METHODS.has(method);
    const isFormData = options.body instanceof FormData;

    const sendWithToken = async (token) => {
      const headers = new Headers(options.headers || undefined);
      if (isMutating) {
        headers.set('X-CSRF-Token', token);
        if (!isFormData && !headers.has('Content-Type')) {
          headers.set('Content-Type', 'application/json');
        }
      }
      return fetch(url, {
        credentials: 'include',
        ...options,
        headers,
      });
    };

    let activeToken = null;
    if (isMutating) {
      activeToken = await getCsrfToken({
        signal: options.signal,
        timeoutMs: CSRF_FETCH_TIMEOUT_MS,
      });
      if (!activeToken) throw new Error(t('errors.csrfNotReady'));
    }

    const res = await sendWithToken(activeToken);

    if (res.status === 401) {
      invalidateSessionCache();
      invalidateCsrfToken();
      invalidateAllGalleryCaches();
      void clearAllOfflineCaches({ preserveShell: true });
      return res;
    }

    if (isMutating && res.status === 403) {
      let data = null;
      try {
        const ct = String(res.headers.get('content-type') || '').toLowerCase();
        if (ct.includes('application/json')) {
          data = await res.clone().json();
        }
      } catch {
        data = null;
      }

      if (isInvalidCsrfResponse(res.status, data)) {
        const refreshedToken = await getCsrfToken({
          forceRefresh: true,
          failedToken: activeToken,
          signal: options.signal,
          timeoutMs: CSRF_FETCH_TIMEOUT_MS,
        });
        const retryRes = await sendWithToken(refreshedToken);
        if (retryRes.status === 401) {
          invalidateSessionCache();
          invalidateCsrfToken();
          invalidateAllGalleryCaches();
          void clearAllOfflineCaches({ preserveShell: true });
        }
        return retryRes;
      }
    }

    return res;
  }, []);
}

/**
 * XHR-загрузка FormData с реальным прогрессом (xhr.upload.onprogress),
 * общим CSRF-кэшем и автообновлением токена при 403 Invalid CSRF token,
 * watchdog-таймером простоя, отменой (AbortSignal) и безопасным редиректом на 401.
 */
export function useCsrfUpload({ onUnauthorized } = {}) {
  const onUnauthorizedRef = useRef(onUnauthorized);
  onUnauthorizedRef.current = onUnauthorized;

  return useCallback(
    async (url, formData, { onProgress, signal, headers } = {}) => {
      assertSameOriginRequest(url);
      if (signal?.aborted) {
        throw createAbortError();
      }

      const executeXhr = (activeToken) =>
        new Promise((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          let settled = false;
          let timedOut = false;
          let uploadFinished = false;
          let lastProgressAt = 0;
          let lastTotal = 0;
          let watchdogTimer = null;

          const clearWatchdog = () => {
            if (watchdogTimer !== null) {
              clearTimeout(watchdogTimer);
              watchdogTimer = null;
            }
          };

          const cleanup = () => {
            clearWatchdog();
            if (signal) {
              signal.removeEventListener('abort', handleAbort);
            }
            xhr.upload.onprogress = null;
            xhr.upload.onload = null;
            xhr.onload = null;
            xhr.onerror = null;
            xhr.ontimeout = null;
            xhr.onabort = null;
          };

          const finishResolve = (value) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(value);
          };

          const finishReject = (err) => {
            if (settled) return;
            settled = true;
            if (err instanceof ApiError) {
              err.uploadFinished = Boolean(uploadFinished);
            }
            cleanup();
            reject(err);
          };

          const resetWatchdog = (ms) => {
            if (settled) return;
            clearWatchdog();
            watchdogTimer = window.setTimeout(() => {
              timedOut = true;
              invalidateCsrfToken();
              try {
                xhr.abort();
              } catch {
                // ignore
              }
              finishReject(
                new ApiError(t('errors.uploadTimeout'), {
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

          if (signal) {
            signal.addEventListener('abort', handleAbort, { once: true });
          }

          xhr.open('POST', url, true);
          xhr.withCredentials = true;
          xhr.setRequestHeader('X-CSRF-Token', activeToken);
          xhr.setRequestHeader('Accept', 'application/json');
          if (headers && typeof headers === 'object') {
            for (const [key, value] of Object.entries(headers)) {
              if (value != null && value !== '') {
                xhr.setRequestHeader(key, String(value));
              }
            }
          }

          resetWatchdog(UPLOAD_IDLE_TIMEOUT_MS);

          xhr.upload.onprogress = (event) => {
            resetWatchdog(UPLOAD_IDLE_TIMEOUT_MS);
            if (typeof onProgress !== 'function') {
              return;
            }
            if (!event.lengthComputable || event.total <= 0) {
              return;
            }
            lastTotal = event.total;
            const exactPercent = Math.min(
              100,
              Math.max(0, (event.loaded / event.total) * 100),
            );
            const percent = clampPercent(exactPercent);
            const now = Date.now();
            if (
              event.loaded < event.total &&
              now - lastProgressAt < PROGRESS_THROTTLE_MS
            ) {
              return;
            }
            lastProgressAt = now;
            onProgress({
              loaded: event.loaded,
              total: event.total,
              percent,
              exactPercent,
            });
          };

          xhr.upload.onload = () => {
            const alreadyFinished = uploadFinished;
            uploadFinished = true;
            resetWatchdog(SERVER_PROCESSING_TIMEOUT_MS);
            if (typeof onProgress !== 'function' || alreadyFinished) {
              return;
            }
            onProgress({
              loaded: lastTotal,
              total: lastTotal,
              percent: 100,
              exactPercent: 100,
              uploadFinished: true,
            });
          };

          xhr.onload = () => {
            const httpStatus = xhr.status;
            const ok = httpStatus >= 200 && httpStatus < 300;
            const data = parseXhrJson(xhr);

            if (httpStatus === 401) {
              invalidateSessionCache();
              invalidateCsrfToken();
              invalidateAllGalleryCaches();
              const wipePromise = clearAllOfflineCachesBounded(800, {
                preserveShell: true,
              });
              const rawDest =
                data?.redirect || xhr.getResponseHeader('x-redirect');
              const safeDest = resolveSafeRedirect(rawDest, '/login');
              // Сначала фиксируем 401 в Promise, чтобы синхронный abort из onUnauthorized
              // не замаскировал ошибку сессии под пользовательскую отмену (AbortError).
              finishReject(
                new ApiError(t('errors.sessionExpired'), {
                  status: 'warning',
                  httpStatus,
                  payload: data,
                }),
              );
              if (typeof onUnauthorizedRef.current === 'function') {
                onUnauthorizedRef.current(safeDest);
              } else {
                void wipePromise.finally(() => {
                  window.location.assign(safeDest);
                });
              }
              return;
            }

            const retryAfterSec = ok ? null : parseRetryAfterSeconds(xhr);
            const message = formatXhrErrorMessage(
              httpStatus,
              data,
              ok,
              retryAfterSec,
            );
            const status = normalizeToastStatus(data?.status, {
              ok,
              httpStatus,
            });

            if (!ok) {
              finishReject(
                new ApiError(message, {
                  status,
                  httpStatus,
                  payload: data,
                  code: data?.code ?? null,
                  retryAfterSec,
                }),
              );
              return;
            }

            finishResolve({ data, message, status, httpStatus });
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

          xhr.send(formData);
        });

      let activeToken;
      try {
        activeToken = await getCsrfToken({
          signal,
          timeoutMs: CSRF_FETCH_TIMEOUT_MS,
        });
      } catch (err) {
        if (
          err instanceof ApiError &&
          typeof err.uploadFinished !== 'boolean'
        ) {
          err.uploadFinished = false;
        }
        throw err;
      }
      if (signal?.aborted) {
        throw createAbortError();
      }

      try {
        return await executeXhr(activeToken);
      } catch (err) {
        if (
          err instanceof ApiError &&
          isInvalidCsrfResponse(err.httpStatus, err.payload) &&
          !signal?.aborted
        ) {
          let refreshedToken;
          try {
            refreshedToken = await getCsrfToken({
              forceRefresh: true,
              failedToken: activeToken,
              signal,
              timeoutMs: CSRF_FETCH_TIMEOUT_MS,
            });
          } catch (refreshErr) {
            if (
              refreshErr instanceof ApiError &&
              typeof refreshErr.uploadFinished !== 'boolean'
            ) {
              refreshErr.uploadFinished = false;
            }
            throw refreshErr;
          }
          if (signal?.aborted) {
            throw createAbortError();
          }
          return executeXhr(refreshedToken);
        }
        throw err;
      }
    },
    [],
  );
}
