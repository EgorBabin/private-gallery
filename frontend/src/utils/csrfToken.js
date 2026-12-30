import { t } from '../i18n/index.js';
import { ApiError } from './apiResponse.js';
import { invalidateAllGalleryCaches } from './galleryCache.js';
import { clearAllOfflineCaches } from './offlinePreviewCache.js';

export const CSRF_FETCH_TIMEOUT_MS = 15_000;

let cachedCsrfToken = null;
let inflightEntry = null;
let csrfGeneration = 0;

function createCsrfAbortError() {
  const err = new Error(t('upload.cancelledMessage'));
  err.name = 'AbortError';
  err.status = 'warning';
  return err;
}

function createCsrfTimeoutError() {
  const err = new ApiError(t('errors.csrfFetchFailed'), {
    status: 'error',
    httpStatus: 0,
  });
  err.isTimeout = true;
  return err;
}

export function invalidateCsrfToken() {
  cachedCsrfToken = null;
  inflightEntry = null;
  csrfGeneration += 1;
}

if (
  typeof window !== 'undefined' &&
  typeof window.addEventListener === 'function'
) {
  window.addEventListener('gallery:logout', invalidateCsrfToken);
  window.addEventListener('gallery:unauthorized', invalidateCsrfToken);
}

export function isInvalidCsrfResponse(httpStatus, data) {
  if (httpStatus !== 403) {
    return false;
  }
  const errText = String(data?.error || data?.message || '')
    .trim()
    .toLowerCase();
  return errText === 'invalid csrf token';
}

async function fetchCsrfToken(fetchImpl = fetch, { signal } = {}) {
  const init = {
    credentials: 'include',
    headers: { Accept: 'application/json' },
  };
  if (signal) {
    init.signal = signal;
  }
  const res = await fetchImpl('/api/csrf-token', init);
  if (!res.ok) {
    if (res.status === 401) {
      invalidateCsrfToken();
      invalidateAllGalleryCaches();
      void clearAllOfflineCaches({ preserveShell: true });
      try {
        if (
          typeof window !== 'undefined' &&
          typeof window.dispatchEvent === 'function'
        ) {
          window.dispatchEvent(new Event('gallery:unauthorized'));
        }
      } catch {
        // ignore event dispatch failures
      }
    }
    throw new ApiError(t('errors.csrfFetchFailed'), {
      status: res.status >= 500 ? 'error' : 'warning',
      httpStatus: res.status,
    });
  }
  const data = await res.json();
  if (!data?.csrfToken) {
    throw new Error(t('errors.csrfNotReady'));
  }
  return data.csrfToken;
}

function waitForInflightCsrf(entry, { signal, timeoutMs }) {
  if (signal?.aborted) {
    return Promise.reject(createCsrfAbortError());
  }

  const effectiveTimeoutMs =
    Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Number(timeoutMs)
      : CSRF_FETCH_TIMEOUT_MS;

  entry.waiters += 1;

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;

    const release = (abandoned) => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (abandoned && entry.waiters === 0) {
        if (inflightEntry === entry) {
          inflightEntry = null;
        }
        try {
          entry.controller.abort();
        } catch {
          // ignore abort errors
        }
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      release(true);
      reject(createCsrfAbortError());
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      release(true);
      reject(createCsrfTimeoutError());
    }, effectiveTimeoutMs);

    entry.promise.then(
      (token) => {
        if (settled) return;
        settled = true;
        release(false);
        resolve(token);
      },
      (err) => {
        if (settled) return;
        settled = true;
        release(false);
        reject(err);
      },
    );
  });
}

export async function getCsrfToken({
  forceRefresh = false,
  failedToken = null,
  fetchImpl = fetch,
  signal,
  timeoutMs = CSRF_FETCH_TIMEOUT_MS,
} = {}) {
  if (signal?.aborted) {
    throw createCsrfAbortError();
  }
  if (forceRefresh) {
    if (failedToken && cachedCsrfToken && cachedCsrfToken !== failedToken) {
      return cachedCsrfToken;
    }
    if (
      inflightEntry &&
      inflightEntry.isRefresh &&
      (!failedToken || inflightEntry.refreshToken === failedToken)
    ) {
      return waitForInflightCsrf(inflightEntry, { signal, timeoutMs });
    }
    invalidateCsrfToken();
  }
  if (cachedCsrfToken) {
    return cachedCsrfToken;
  }
  if (!inflightEntry) {
    const gen = csrfGeneration;
    const controller = new AbortController();
    const entry = {
      controller,
      waiters: 0,
      isRefresh: Boolean(forceRefresh),
      refreshToken: forceRefresh ? failedToken : null,
      promise: null,
    };
    const promise = fetchCsrfToken(fetchImpl, { signal: controller.signal })
      .then((next) => {
        if (gen === csrfGeneration) {
          cachedCsrfToken = next;
        }
        return next;
      })
      .finally(() => {
        if (inflightEntry === entry) {
          inflightEntry = null;
        }
      });
    // Prevent unhandled rejection when all waiting callers abort/timeout first
    promise.catch(() => {});
    entry.promise = promise;
    inflightEntry = entry;
  }
  return waitForInflightCsrf(inflightEntry, { signal, timeoutMs });
}
