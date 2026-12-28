import { useCallback, useEffect, useState } from 'react';
import { invalidateCsrfToken } from '@/utils/csrfToken';
import { invalidateAllGalleryCaches } from '@/utils/galleryCache';
import {
  clearAllOfflineCaches,
  ensurePersistentStorageIfEnabled,
  setPersistentCachingAllowed,
  subscribeAuthCleared,
} from '@/utils/offlinePreviewCache';

const SESSION_CACHE_TTL_MS = 5000;

let cachedSession = null;
let cachedSessionAt = 0;
let inflightSessionPromise = null;
let sessionGeneration = 0;
let authClearedSeq = 0;

const sessionSubscribers = new Set();

function isPublicAuthOrSharePath(pathname) {
  const lower = String(pathname || '').toLowerCase();
  return (
    lower === '/login' ||
    lower.startsWith('/login/') ||
    lower === '/auth' ||
    lower.startsWith('/auth/') ||
    lower === '/share' ||
    lower.startsWith('/share/')
  );
}

function notifySessionSubscribers(result, { includeDisabled = false } = {}) {
  for (const subscriber of Array.from(sessionSubscribers)) {
    if (!includeDisabled && !subscriber.enabled) continue;
    try {
      subscriber.onUpdate(result);
    } catch {
      // ignore individual subscriber errors
    }
  }
}

export function invalidateSessionCache() {
  cachedSession = null;
  cachedSessionAt = 0;
  inflightSessionPromise = null;
  sessionGeneration += 1;
}

function handleSessionClearedEvent() {
  authClearedSeq += 1;
  invalidateSessionCache();
  notifySessionSubscribers(
    {
      authenticated: false,
      user: null,
      remember: true,
      networkError: false,
    },
    { includeDisabled: true },
  );
}

function handleCrossTabAuthCleared() {
  authClearedSeq += 1;
  invalidateSessionCache();
  invalidateCsrfToken();
  invalidateAllGalleryCaches();
  void clearAllOfflineCaches({ broadcast: false });
  notifySessionSubscribers(
    {
      authenticated: false,
      user: null,
      remember: true,
      networkError: false,
    },
    { includeDisabled: true },
  );
  try {
    if (
      typeof window !== 'undefined' &&
      !isPublicAuthOrSharePath(window.location?.pathname)
    ) {
      window.location.replace('/login');
    }
  } catch {
    // ignore navigation errors
  }
}

function handleWindowOnlineEvent() {
  let hasEnabledSubscriber = false;
  for (const subscriber of sessionSubscribers) {
    if (subscriber.enabled) {
      hasEnabledSubscriber = true;
      break;
    }
  }
  if (!hasEnabledSubscriber) return;

  invalidateSessionCache();
  void fetchSessionDeduped();
}

if (typeof window !== 'undefined') {
  window.addEventListener('gallery:logout', handleSessionClearedEvent);
  window.addEventListener('gallery:unauthorized', handleSessionClearedEvent);
  window.addEventListener('online', handleWindowOnlineEvent);
  subscribeAuthCleared(handleCrossTabAuthCleared);
}

function fetchSessionDeduped() {
  const now = Date.now();
  if (
    cachedSession &&
    cachedSession.authenticated &&
    now - cachedSessionAt < SESSION_CACHE_TTL_MS
  ) {
    return Promise.resolve(cachedSession);
  }

  if (!inflightSessionPromise) {
    const gen = sessionGeneration;
    const clearedBefore = authClearedSeq;
    const promise = fetch('/api/check-session', {
      credentials: 'include',
      headers: { Accept: 'application/json' },
    })
      .then((res) => {
        if (res.status === 401) {
          invalidateSessionCache();
          invalidateCsrfToken();
          invalidateAllGalleryCaches();
          const alreadyClearedByInterceptor = authClearedSeq !== clearedBefore;
          if (!alreadyClearedByInterceptor) {
            void clearAllOfflineCaches();
          }
          return {
            authenticated: false,
            user: null,
            remember: true,
            networkError: false,
            alreadyCleared: true,
          };
        }
        if (!res.ok) throw new Error('Network error');
        return res.json();
      })
      .then((data) => {
        const authenticated = Boolean(data?.authenticated);
        const user = authenticated ? data?.user || null : null;
        if (!authenticated) {
          if (!data?.alreadyCleared) {
            invalidateSessionCache();
            invalidateAllGalleryCaches();
            void clearAllOfflineCaches();
          }
          const result = {
            authenticated: false,
            user: null,
            remember: true,
            networkError: false,
          };
          notifySessionSubscribers(result, { includeDisabled: true });
          return result;
        }
        if (gen !== sessionGeneration) {
          return {
            authenticated: false,
            user: null,
            remember: true,
            networkError: false,
          };
        }
        const remember = data?.remember !== false;
        setPersistentCachingAllowed(remember);
        const result = {
          authenticated: true,
          user,
          remember,
          networkError: false,
        };
        cachedSession = result;
        cachedSessionAt = Date.now();
        if (remember) {
          void ensurePersistentStorageIfEnabled();
        }
        notifySessionSubscribers(result);
        return result;
      })
      .catch(() => {
        const result = {
          authenticated: false,
          user: null,
          remember: true,
          networkError: true,
        };
        notifySessionSubscribers(result);
        return result;
      })
      .finally(() => {
        if (inflightSessionPromise === promise) {
          inflightSessionPromise = null;
        }
      });
    inflightSessionPromise = promise;
  }

  return inflightSessionPromise;
}

export function useCheckSession({ enabled = true } = {}) {
  const freshCache =
    enabled &&
    cachedSession?.authenticated &&
    Date.now() - cachedSessionAt < SESSION_CACHE_TTL_MS
      ? cachedSession
      : null;

  const [state, setState] = useState(() => ({
    checkedEnabled: enabled,
    loading: enabled ? !freshCache : false,
    authenticated: freshCache?.authenticated ?? false,
    user: freshCache?.user ?? null,
    remember: freshCache?.remember ?? true,
    networkError: false,
  }));

  const effectiveLoading =
    enabled && !freshCache && !state.checkedEnabled ? true : state.loading;

  const runCheck = useCallback(
    (force = false) => {
      if (!enabled) return Promise.resolve();
      if (force) {
        invalidateSessionCache();
      }
      setState((prev) => ({
        ...prev,
        checkedEnabled: true,
        loading: true,
      }));
      return fetchSessionDeduped().then((result) => {
        setState({
          checkedEnabled: true,
          loading: false,
          authenticated: Boolean(result?.authenticated),
          user: result?.authenticated ? result?.user || null : null,
          remember: result?.remember !== false,
          networkError: Boolean(result?.networkError),
        });
      });
    },
    [enabled],
  );

  useEffect(() => {
    let mounted = true;
    const subscriber = {
      enabled,
      onUpdate(result) {
        if (!mounted || !enabled) return;
        setState({
          checkedEnabled: enabled,
          loading: false,
          authenticated: Boolean(result?.authenticated),
          user: result?.authenticated ? result?.user || null : null,
          remember: result?.remember !== false,
          networkError: Boolean(result?.networkError),
        });
      },
    };
    sessionSubscribers.add(subscriber);

    if (!enabled) {
      setState({
        checkedEnabled: false,
        loading: false,
        authenticated: false,
        user: null,
        remember: true,
        networkError: false,
      });
    } else {
      const cacheHit =
        cachedSession?.authenticated &&
        Date.now() - cachedSessionAt < SESSION_CACHE_TTL_MS
          ? cachedSession
          : null;
      if (cacheHit) {
        setState({
          checkedEnabled: true,
          loading: false,
          authenticated: true,
          user: cacheHit.user,
          remember: cacheHit.remember !== false,
          networkError: false,
        });
      } else {
        setState((prev) => ({
          ...prev,
          checkedEnabled: true,
          loading: true,
        }));
      }
      fetchSessionDeduped()
        .then((result) => {
          if (!mounted) return;
          setState({
            checkedEnabled: true,
            loading: false,
            authenticated: Boolean(result?.authenticated),
            user: result?.authenticated ? result?.user || null : null,
            remember: result?.remember !== false,
            networkError: Boolean(result?.networkError),
          });
        })
        .catch(() => {
          if (!mounted) return;
          setState((prev) => ({
            ...prev,
            checkedEnabled: true,
            loading: false,
            networkError: true,
          }));
        });
    }

    return () => {
      mounted = false;
      sessionSubscribers.delete(subscriber);
    };
  }, [enabled]);

  const authenticated = enabled ? state.authenticated : false;
  const user = enabled ? state.user : null;
  const remember = enabled ? state.remember : true;
  const networkError = enabled ? state.networkError : false;
  const role = String(user?.role || '').toLowerCase();
  const isAdmin = authenticated && role === 'admin';
  const isEditor = authenticated && role === 'editor';
  const canEdit = isAdmin || isEditor;

  return {
    authenticated,
    loading: effectiveLoading,
    user,
    remember,
    networkError,
    retry: () => runCheck(true),
    isAdmin,
    isEditor,
    canEdit,
  };
}
