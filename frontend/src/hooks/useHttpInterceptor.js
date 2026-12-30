import { useLayoutEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { invalidateSessionCache } from '@/hooks/useCheckSession';
import { invalidateCsrfToken } from '@/hooks/useCsrfFetch';
import { invalidateAllGalleryCaches } from '@/utils/galleryCache';
import { clearAllOfflineCachesBounded } from '@/utils/offlinePreviewCache';
import { resolveSafeRedirect } from '@/utils/safeRedirect';

const UNAUTHORIZED_COOLDOWN_MS = 1000;

let activeUnauthorizedHandler = null;
let inflightUnauthorizedPromise = null;
let lastUnauthorizedAt = 0;

function isSameOriginUrl(input) {
  if (typeof window === 'undefined' || !window.location?.origin) {
    return false;
  }
  let rawUrl = '';
  if (typeof input === 'string') {
    rawUrl = input;
  } else if (input instanceof URL) {
    rawUrl = input.href;
  } else if (input && typeof input.url === 'string') {
    rawUrl = input.url;
  } else {
    return false;
  }
  try {
    const resolved = new URL(rawUrl, window.location.origin);
    return resolved.origin === window.location.origin;
  } catch {
    return false;
  }
}

function isPublicSharePath(pathname) {
  const lower = String(pathname || '').toLowerCase();
  return (
    lower === '/share' ||
    lower.startsWith('/share/') ||
    lower === '/drop' ||
    lower.startsWith('/drop/')
  );
}

function isLoginPath(pathname) {
  const lower = String(pathname || '').toLowerCase();
  return (
    lower === '/login' ||
    lower.startsWith('/login/') ||
    lower === '/auth' ||
    lower.startsWith('/auth/')
  );
}

async function tryParseJson(response) {
  const contentType = String(
    response?.headers?.get?.('content-type') || '',
  ).toLowerCase();
  if (!contentType.includes('application/json')) {
    return null;
  }
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export default function useHttpInterceptor({
  redirectTo = '/login',
  replace = true,
} = {}) {
  const navigate = useNavigate();
  const navConfigRef = useRef({ navigate, redirectTo, replace });
  navConfigRef.current = { navigate, redirectTo, replace };

  useLayoutEffect(() => {
    const handleUnauthorized = async (rawDest) => {
      const currentPath = window.location?.pathname || '';
      if (isPublicSharePath(currentPath)) {
        return undefined;
      }
      if (inflightUnauthorizedPromise) {
        return inflightUnauthorizedPromise;
      }
      const now = Date.now();
      if (now - lastUnauthorizedAt < UNAUTHORIZED_COOLDOWN_MS) {
        return undefined;
      }
      lastUnauthorizedAt = now;

      const run = (async () => {
        invalidateSessionCache();
        invalidateCsrfToken();
        invalidateAllGalleryCaches();
        try {
          window.dispatchEvent(new Event('gallery:unauthorized'));
        } catch {
          // ignore event dispatch failures
        }
        await clearAllOfflineCachesBounded(800, { preserveShell: true });

        const latestPath = window.location?.pathname || '';
        if (isPublicSharePath(latestPath) || isLoginPath(latestPath)) {
          return;
        }

        const cfg = navConfigRef.current;
        let dest = resolveSafeRedirect(rawDest, cfg.redirectTo);
        if (dest === '/login') {
          dest = '/login?reason=expired';
        }
        const currentFull = `${latestPath}${window.location?.search || ''}`;
        if (latestPath === dest || currentFull === dest) {
          return;
        }

        try {
          cfg.navigate(dest, { replace: cfg.replace });
        } catch {
          window.location.href = dest;
        }
      })().finally(() => {
        if (inflightUnauthorizedPromise === run) {
          inflightUnauthorizedPromise = null;
        }
      });

      inflightUnauthorizedPromise = run;
      return run;
    };

    activeUnauthorizedHandler = handleUnauthorized;

    const originalFetch = window.fetch;
    const boundFetch = originalFetch.bind(window);

    const wrappedFetch = async (...args) => {
      const [input, init, ...rest] = args;
      const sameOrigin = isSameOriginUrl(input);
      const isRequestObj =
        typeof Request !== 'undefined' && input instanceof Request;
      let nextInit = init;
      if (sameOrigin && !isRequestObj) {
        if (!init) {
          nextInit = { credentials: 'include' };
        } else if (init.credentials === undefined) {
          nextInit = { ...init, credentials: 'include' };
        }
      }
      const fetchArgs = nextInit !== init ? [input, nextInit, ...rest] : args;

      const res = await boundFetch(...fetchArgs);

      if (res.status === 401 && sameOrigin) {
        const data = await tryParseJson(res.clone());
        const rawDest = data?.redirect || res.headers.get('x-redirect');
        if (activeUnauthorizedHandler) {
          await activeUnauthorizedHandler(rawDest);
        }
      }

      return res;
    };

    window.fetch = wrappedFetch;

    return () => {
      if (activeUnauthorizedHandler === handleUnauthorized) {
        activeUnauthorizedHandler = null;
      }
      if (window.fetch === wrappedFetch) {
        window.fetch = originalFetch;
      }
    };
  }, []);
}
