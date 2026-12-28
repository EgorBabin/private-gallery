import { t } from '../i18n/index.js';
import { ApiError } from './apiResponse.js';
import { invalidateAllGalleryCaches } from './galleryCache.js';
import { clearAllOfflineCaches } from './offlinePreviewCache.js';

let cachedCsrfToken = null;
let inflightCsrfPromise = null;
let inflightRefreshToken = null;
let inflightIsRefresh = false;
let csrfGeneration = 0;

export function invalidateCsrfToken() {
  cachedCsrfToken = null;
  inflightCsrfPromise = null;
  inflightRefreshToken = null;
  inflightIsRefresh = false;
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

async function fetchCsrfToken(fetchImpl = fetch) {
  const res = await fetchImpl('/api/csrf-token', {
    credentials: 'include',
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    if (res.status === 401) {
      invalidateCsrfToken();
      invalidateAllGalleryCaches();
      void clearAllOfflineCaches();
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

export async function getCsrfToken({
  forceRefresh = false,
  failedToken = null,
  fetchImpl = fetch,
} = {}) {
  if (forceRefresh) {
    if (failedToken && cachedCsrfToken && cachedCsrfToken !== failedToken) {
      return cachedCsrfToken;
    }
    if (
      inflightCsrfPromise &&
      inflightIsRefresh &&
      (!failedToken || inflightRefreshToken === failedToken)
    ) {
      return inflightCsrfPromise;
    }
    invalidateCsrfToken();
  }
  if (cachedCsrfToken) {
    return cachedCsrfToken;
  }
  if (!inflightCsrfPromise) {
    const gen = csrfGeneration;
    inflightIsRefresh = Boolean(forceRefresh);
    inflightRefreshToken = forceRefresh ? failedToken : null;
    const promise = fetchCsrfToken(fetchImpl)
      .then((next) => {
        if (gen === csrfGeneration) {
          cachedCsrfToken = next;
        }
        return next;
      })
      .finally(() => {
        if (inflightCsrfPromise === promise) {
          inflightCsrfPromise = null;
          inflightIsRefresh = false;
          inflightRefreshToken = null;
        }
      });
    inflightCsrfPromise = promise;
  }
  return inflightCsrfPromise;
}
