import { useCallback, useEffect, useRef } from 'react';
import { useLocation } from 'react-router-dom';

const MAX_HASH_ID_LEN = 128;

export function useScrollFix({
  maxRetries = 60,
  retryInterval = 100,
  behavior = 'instant',
  topOnNavigation = true,
} = {}) {
  const location = useLocation();
  const cleanupRef = useRef(null);

  const findByHash = useCallback((hash) => {
    if (!hash) return null;
    const raw = hash.startsWith('#') ? hash.slice(1) : hash;
    if (!raw || raw.includes('=') || raw.length > MAX_HASH_ID_LEN) {
      return null;
    }

    let id = raw;
    try {
      id = decodeURIComponent(raw);
    } catch {
      id = raw;
    }
    if (!id || id.length > MAX_HASH_ID_LEN) return null;

    let el = document.getElementById(id);
    if (el) {
      return el;
    }

    const escapedId =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(id)
        : id.replace(/["\\]/g, '\\$&');

    try {
      el = document.querySelector(`[name="${escapedId}"]`);
    } catch {
      el = null;
    }
    return el;
  }, []);

  const scrollToTarget = useCallback(
    (target) => {
      if (typeof target === 'number') {
        window.scrollTo({ top: target, behavior });
      } else if (target instanceof Element) {
        target.scrollIntoView({ behavior, block: 'start', inline: 'nearest' });
      } else {
        window.scrollTo({ top: 0, behavior });
      }
    },
    [behavior],
  );

  const scrollToHashWithRetries = useCallback(
    (hash) => {
      if (!hash) return null;
      const maxWaitMs = Math.max(retryInterval, maxRetries * retryInterval);
      const startedAt = Date.now();
      let intervalId = null;
      let rafId = null;
      let observer = null;
      let finished = false;

      const cleanup = () => {
        if (intervalId !== null) {
          clearInterval(intervalId);
          intervalId = null;
        }
        if (rafId !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        if (observer) {
          observer.disconnect();
          observer = null;
        }
        finished = true;
      };

      const tryOnce = () => {
        if (finished) return true;
        const el = findByHash(hash);
        if (el) {
          cleanup();
          scrollToTarget(el);
          return true;
        }
        if (Date.now() - startedAt >= maxWaitMs) {
          cleanup();
          return false;
        }
        return false;
      };

      if (tryOnce()) return cleanup;

      intervalId = setInterval(() => {
        tryOnce();
      }, retryInterval);

      if (typeof MutationObserver !== 'undefined' && document.body) {
        observer = new MutationObserver(() => {
          if (finished || rafId !== null) return;
          if (typeof requestAnimationFrame === 'function') {
            rafId = requestAnimationFrame(() => {
              rafId = null;
              tryOnce();
            });
          } else {
            tryOnce();
          }
        });
        observer.observe(document.body, { childList: true, subtree: true });
      }

      return cleanup;
    },
    [findByHash, maxRetries, retryInterval, scrollToTarget],
  );

  useEffect(() => {
    if (cleanupRef.current) {
      try {
        cleanupRef.current();
      } catch {
        // Ignore cleanup failures when navigating away.
      }
      cleanupRef.current = null;
    }

    if (location.hash) {
      cleanupRef.current = scrollToHashWithRetries(location.hash);
    }

    return () => {
      if (cleanupRef.current) {
        try {
          cleanupRef.current();
        } catch {
          // Ignore cleanup failures during unmount.
        }
        cleanupRef.current = null;
      }
    };
  }, [location.pathname, location.hash, scrollToHashWithRetries]);

  useEffect(() => {
    if (!topOnNavigation || location.hash) {
      return undefined;
    }
    const timerId = setTimeout(() => {
      scrollToTarget(0);
    }, 0);
    return () => {
      clearTimeout(timerId);
    };
    // Intentionally scoped to pathname changes (not location.search filter edits).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.pathname, topOnNavigation, scrollToTarget]);
}
