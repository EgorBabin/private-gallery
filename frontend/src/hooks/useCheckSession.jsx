import { useCallback, useEffect, useRef, useState } from 'react';
import { invalidateCsrfToken } from '@/utils/csrfToken';
import { invalidateAllGalleryCaches } from '@/utils/galleryCache';
import {
  OFFLINE_SESSION_HINT_KEY,
  clearAllOfflineCaches,
  ensurePersistentStorageIfEnabled,
  setPersistentCachingAllowed,
  subscribeAuthCleared,
} from '@/utils/offlinePreviewCache';
import { NETWORK_RESTORED_EVENT } from '@/hooks/useOnlineStatus';

const SESSION_CACHE_TTL_MS = 5000;
const SESSION_FETCH_TIMEOUT_MS = 8000;
const MAX_STALE_SESSION_RETRIES = 3;
const VALID_ROLES = new Set(['admin', 'editor', 'user']);

let cachedSession = null;
let cachedSessionAt = 0;
let inflightSessionPromise = null;
let inflightSessionController = null;
let sessionGeneration = 0;
let authClearedSeq = 0;

const sessionSubscribers = new Set();

function getDefaultStorage() {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
    if (typeof localStorage !== 'undefined') {
      return localStorage;
    }
    return null;
  } catch {
    return null;
  }
}

function normalizeRole(role) {
  const clean = String(role || '')
    .trim()
    .toLowerCase();
  return VALID_ROLES.has(clean) ? clean : 'user';
}

export function readOfflineSessionHint(storage) {
  const store = storage ?? getDefaultStorage();
  if (!store) return null;
  try {
    const raw = store.getItem(OFFLINE_SESSION_HINT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const username = String(parsed.username || '').trim();
    const role = String(parsed.role || '')
      .trim()
      .toLowerCase();
    if (!username || !VALID_ROLES.has(role)) {
      return null;
    }
    return { username, role };
  } catch {
    return null;
  }
}

export function writeOfflineSessionHint(user, storage) {
  const store = storage ?? getDefaultStorage();
  if (!store) return;
  const username = String(user?.username || '').trim();
  if (!username) {
    clearOfflineSessionHint(store);
    return;
  }
  try {
    store.setItem(
      OFFLINE_SESSION_HINT_KEY,
      JSON.stringify({
        username,
        role: normalizeRole(user?.role),
      }),
    );
  } catch {
    // ignore storage failures
  }
}

export function clearOfflineSessionHint(storage) {
  const store = storage ?? getDefaultStorage();
  if (!store) return;
  try {
    store.removeItem(OFFLINE_SESSION_HINT_KEY);
  } catch {
    // ignore storage failures
  }
}

function isBrowserOffline() {
  try {
    return typeof navigator !== 'undefined' && navigator.onLine === false;
  } catch {
    return false;
  }
}

function buildOfflineFallbackResult() {
  const cachedHint = readOfflineSessionHint();
  if (cachedHint) {
    return {
      authenticated: true,
      offlineSession: true,
      user: cachedHint,
      remember: true,
      networkError: true,
    };
  }
  return {
    authenticated: false,
    offlineSession: false,
    user: null,
    remember: true,
    networkError: true,
  };
}

export function isPublicAuthOrSharePath(pathname) {
  const lower = String(pathname || '').toLowerCase();
  return (
    lower === '/login' ||
    lower.startsWith('/login/') ||
    lower === '/auth' ||
    lower.startsWith('/auth/') ||
    lower === '/share' ||
    lower.startsWith('/share/') ||
    lower === '/drop' ||
    lower.startsWith('/drop/')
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
  const controllerToAbort = inflightSessionController;
  inflightSessionController = null;
  inflightSessionPromise = null;
  sessionGeneration += 1;
  if (controllerToAbort) {
    try {
      controllerToAbort.abort();
    } catch {
      // ignore abort errors
    }
  }
}

function handleSessionClearedEvent() {
  authClearedSeq += 1;
  clearOfflineSessionHint();
  invalidateSessionCache();
  notifySessionSubscribers(
    {
      authenticated: false,
      offlineSession: false,
      user: null,
      remember: true,
      networkError: false,
    },
    { includeDisabled: true },
  );
}

function handleCrossTabAuthCleared() {
  authClearedSeq += 1;
  clearOfflineSessionHint();
  invalidateSessionCache();
  invalidateCsrfToken();
  invalidateAllGalleryCaches();
  void clearAllOfflineCaches({ broadcast: false, preserveShell: true });
  notifySessionSubscribers(
    {
      authenticated: false,
      offlineSession: false,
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
  window.addEventListener(NETWORK_RESTORED_EVENT, handleWindowOnlineEvent);
  subscribeAuthCleared(handleCrossTabAuthCleared);
}

function fetchSessionDeduped() {
  const now = Date.now();
  if (
    cachedSession &&
    cachedSession.authenticated &&
    !cachedSession.offlineSession &&
    now - cachedSessionAt < SESSION_CACHE_TTL_MS
  ) {
    return Promise.resolve(cachedSession);
  }

  if (isBrowserOffline()) {
    const offlineResult = buildOfflineFallbackResult();
    notifySessionSubscribers(offlineResult);
    return Promise.resolve(offlineResult);
  }

  if (!inflightSessionPromise) {
    const gen = sessionGeneration;
    const clearedBefore = authClearedSeq;
    const controller =
      typeof AbortController === 'function' ? new AbortController() : null;
    inflightSessionController = controller;
    const timeoutId = controller
      ? setTimeout(() => {
          try {
            controller.abort();
          } catch {
            // ignore abort errors
          }
        }, SESSION_FETCH_TIMEOUT_MS)
      : null;

    const promise = fetch('/api/check-session', {
      credentials: 'include',
      headers: { Accept: 'application/json' },
      signal: controller ? controller.signal : undefined,
    })
      .then((res) => {
        if (gen !== sessionGeneration) {
          return { stale: true };
        }
        if (res.status === 401) {
          clearOfflineSessionHint();
          if (inflightSessionController === controller) {
            inflightSessionController = null;
          }
          invalidateSessionCache();
          invalidateCsrfToken();
          invalidateAllGalleryCaches();
          const alreadyClearedByInterceptor = authClearedSeq !== clearedBefore;
          if (!alreadyClearedByInterceptor) {
            void clearAllOfflineCaches({ preserveShell: true });
          }
          return {
            authenticated: false,
            offlineSession: false,
            user: null,
            remember: true,
            networkError: false,
            alreadyCleared: true,
            clearedGen: sessionGeneration,
          };
        }
        if (!res.ok) throw new Error('Network error');
        return res.json();
      })
      .then((data) => {
        if (data?.stale) {
          return { stale: true };
        }
        const expectedGen = data?.alreadyCleared ? data.clearedGen : gen;
        if (expectedGen !== sessionGeneration) {
          return { stale: true };
        }
        const authenticated = Boolean(data?.authenticated);
        const user = authenticated ? data?.user || null : null;
        if (!authenticated) {
          clearOfflineSessionHint();
          if (!data?.alreadyCleared) {
            if (inflightSessionController === controller) {
              inflightSessionController = null;
            }
            invalidateSessionCache();
            invalidateAllGalleryCaches();
            void clearAllOfflineCaches({ preserveShell: true });
          }
          const result = {
            authenticated: false,
            offlineSession: false,
            user: null,
            remember: true,
            networkError: false,
          };
          notifySessionSubscribers(result, { includeDisabled: true });
          return result;
        }
        const remember = data?.remember !== false;
        setPersistentCachingAllowed(remember);
        if (remember) {
          writeOfflineSessionHint(user);
        } else {
          clearOfflineSessionHint();
        }
        const result = {
          authenticated: true,
          offlineSession: false,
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
        if (gen !== sessionGeneration) {
          return { stale: true };
        }
        const result = buildOfflineFallbackResult();
        notifySessionSubscribers(result);
        return result;
      })
      .finally(() => {
        if (timeoutId !== null) {
          clearTimeout(timeoutId);
        }
        if (inflightSessionController === controller) {
          inflightSessionController = null;
        }
        if (inflightSessionPromise === promise) {
          inflightSessionPromise = null;
        }
      });
    inflightSessionPromise = promise;
  }

  return inflightSessionPromise;
}

function fetchSessionWithStaleRetry(isActive) {
  const clearedBefore = authClearedSeq;
  const attempt = (staleRetries) =>
    fetchSessionDeduped().then((result) => {
      if (!isActive()) {
        return { cancelled: true };
      }
      if (result?.stale) {
        if (
          authClearedSeq === clearedBefore &&
          staleRetries < MAX_STALE_SESSION_RETRIES
        ) {
          return attempt(staleRetries + 1);
        }
        return { staleExhausted: true };
      }
      return result;
    });
  return attempt(0);
}

export function useCheckSession({ enabled = true } = {}) {
  const freshCache =
    enabled &&
    cachedSession?.authenticated &&
    !cachedSession.offlineSession &&
    Date.now() - cachedSessionAt < SESSION_CACHE_TTL_MS
      ? cachedSession
      : null;

  const initialOffline =
    enabled && !freshCache && isBrowserOffline()
      ? buildOfflineFallbackResult()
      : null;

  const [state, setState] = useState(() => ({
    checkedEnabled: enabled,
    loading: enabled ? !freshCache && !initialOffline : false,
    authenticated:
      freshCache?.authenticated ?? initialOffline?.authenticated ?? false,
    offlineSession: initialOffline?.offlineSession ?? false,
    user: freshCache?.user ?? initialOffline?.user ?? null,
    remember: freshCache?.remember ?? initialOffline?.remember ?? true,
    networkError: initialOffline?.networkError ?? false,
  }));

  const activeCheckRef = useRef(enabled);
  activeCheckRef.current = enabled;

  const effectiveLoading =
    enabled && !freshCache && !initialOffline && !state.checkedEnabled
      ? true
      : state.loading;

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
      return fetchSessionWithStaleRetry(() => activeCheckRef.current)
        .then((result) => {
          if (!activeCheckRef.current || result?.cancelled) return;
          if (result?.staleExhausted) {
            setState((prev) =>
              prev.loading || !prev.checkedEnabled
                ? { ...prev, checkedEnabled: true, loading: false }
                : prev,
            );
            return;
          }
          setState({
            checkedEnabled: true,
            loading: false,
            authenticated: Boolean(result?.authenticated),
            offlineSession: Boolean(result?.offlineSession),
            user: result?.authenticated ? result?.user || null : null,
            remember: result?.remember !== false,
            networkError: Boolean(result?.networkError),
          });
        })
        .catch(() => {
          if (!activeCheckRef.current) return;
          const fallback = buildOfflineFallbackResult();
          setState({
            checkedEnabled: true,
            loading: false,
            authenticated: fallback.authenticated,
            offlineSession: fallback.offlineSession,
            user: fallback.user,
            remember: fallback.remember,
            networkError: true,
          });
        });
    },
    [enabled],
  );

  useEffect(() => {
    let mounted = true;
    activeCheckRef.current = enabled;
    const subscriber = {
      enabled,
      onUpdate(result) {
        if (!mounted || !enabled) return;
        setState({
          checkedEnabled: enabled,
          loading: false,
          authenticated: Boolean(result?.authenticated),
          offlineSession: Boolean(result?.offlineSession),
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
        offlineSession: false,
        user: null,
        remember: true,
        networkError: false,
      });
    } else {
      const cacheHit =
        cachedSession?.authenticated &&
        !cachedSession.offlineSession &&
        Date.now() - cachedSessionAt < SESSION_CACHE_TTL_MS
          ? cachedSession
          : null;
      if (cacheHit) {
        setState({
          checkedEnabled: true,
          loading: false,
          authenticated: true,
          offlineSession: false,
          user: cacheHit.user,
          remember: cacheHit.remember !== false,
          networkError: false,
        });
      } else if (isBrowserOffline()) {
        const offlineFallback = buildOfflineFallbackResult();
        setState({
          checkedEnabled: true,
          loading: false,
          authenticated: offlineFallback.authenticated,
          offlineSession: offlineFallback.offlineSession,
          user: offlineFallback.user,
          remember: offlineFallback.remember,
          networkError: offlineFallback.networkError,
        });
      } else {
        setState((prev) => ({
          ...prev,
          checkedEnabled: true,
          loading: true,
        }));
      }
      fetchSessionWithStaleRetry(() => mounted)
        .then((result) => {
          if (!mounted || result?.cancelled) return;
          if (result?.staleExhausted) {
            setState((prev) =>
              prev.loading || !prev.checkedEnabled
                ? { ...prev, checkedEnabled: true, loading: false }
                : prev,
            );
            return;
          }
          setState({
            checkedEnabled: true,
            loading: false,
            authenticated: Boolean(result?.authenticated),
            offlineSession: Boolean(result?.offlineSession),
            user: result?.authenticated ? result?.user || null : null,
            remember: result?.remember !== false,
            networkError: Boolean(result?.networkError),
          });
        })
        .catch(() => {
          if (!mounted) return;
          const fallback = buildOfflineFallbackResult();
          setState({
            checkedEnabled: true,
            loading: false,
            authenticated: fallback.authenticated,
            offlineSession: fallback.offlineSession,
            user: fallback.user,
            remember: fallback.remember,
            networkError: true,
          });
        });
    }

    return () => {
      mounted = false;
      activeCheckRef.current = false;
      sessionSubscribers.delete(subscriber);
    };
  }, [enabled]);

  const authenticated = enabled ? state.authenticated : false;
  const offlineSession = enabled ? state.offlineSession : false;
  const user = enabled ? state.user : null;
  const remember = enabled ? state.remember : true;
  const networkError = enabled ? state.networkError : false;
  const role = String(user?.role || '').toLowerCase();
  const isAdmin = authenticated && role === 'admin';
  const isEditor = authenticated && role === 'editor';
  const canEdit = isAdmin || isEditor;

  const refresh = useCallback(() => runCheck(true), [runCheck]);

  return {
    authenticated,
    loading: effectiveLoading,
    user,
    remember,
    offlineSession,
    networkError,
    retry: refresh,
    refresh,
    isAdmin,
    isEditor,
    canEdit,
  };
}
