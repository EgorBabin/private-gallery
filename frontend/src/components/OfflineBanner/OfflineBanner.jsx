import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw, Wifi, WifiOff } from 'lucide-react';
import { markNetworkRestored, useOnlineStatus } from '@/hooks/useOnlineStatus';
import { useI18n } from '@/i18n';
import styles from './OfflineBanner.module.css';

const RETRY_TIMEOUT_MS = 4000;
const RECONNECTED_VISIBLE_MS = 2400;

export default function OfflineBanner() {
  const { t } = useI18n();
  const { isOnline } = useOnlineStatus();
  const [checking, setChecking] = useState(false);
  const [showReconnected, setShowReconnected] = useState(false);

  const wasOfflineRef = useRef(!isOnline);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!isOnline) {
      wasOfflineRef.current = true;
      setShowReconnected(false);
      return undefined;
    }

    if (wasOfflineRef.current) {
      wasOfflineRef.current = false;
      setShowReconnected(true);
      const timer = window.setTimeout(() => {
        if (isMountedRef.current) {
          setShowReconnected(false);
        }
      }, RECONNECTED_VISIBLE_MS);
      return () => {
        window.clearTimeout(timer);
      };
    }

    return undefined;
  }, [isOnline]);

  const handleRetry = useCallback(async () => {
    if (checking) return;
    setChecking(true);
    const controller =
      typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller
      ? window.setTimeout(() => {
          try {
            controller.abort();
          } catch {
            // ignore abort errors
          }
        }, RETRY_TIMEOUT_MS)
      : null;

    try {
      const res = await fetch('/api/check-session', {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
        signal: controller ? controller.signal : undefined,
      });
      if (res && res.status < 500) {
        markNetworkRestored();
      }
    } catch {
      // still offline
    } finally {
      if (timer !== null) {
        window.clearTimeout(timer);
      }
      if (isMountedRef.current) {
        setChecking(false);
      }
    }
  }, [checking]);

  const isBannerVisible = !isOnline || showReconnected;

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    if (!isBannerVisible) {
      delete document.documentElement.dataset.offlineBanner;
      return undefined;
    }
    document.documentElement.dataset.offlineBanner = 'true';
    return () => {
      delete document.documentElement.dataset.offlineBanner;
    };
  }, [isBannerVisible]);

  if (!isBannerVisible) {
    return null;
  }

  return (
    <div className={styles.wrap} role="status" aria-live="polite">
      {isOnline ? (
        <div className={`${styles.pill} ${styles.pillOnline}`}>
          <Wifi className={styles.onlineIcon} aria-hidden="true" />
          <span className={styles.text}>{t('offline.reconnected')}</span>
        </div>
      ) : (
        <div className={styles.pill}>
          <WifiOff className={styles.offlineIcon} aria-hidden="true" />
          <div className={styles.copy}>
            <span className={styles.text}>{t('offline.bannerText')}</span>
            <span className={styles.hint} title={t('offline.bannerCachedHint')}>
              {t('offline.bannerCachedHint')}
            </span>
          </div>
          <button
            type="button"
            className={styles.retryBtn}
            onClick={handleRetry}
            disabled={checking}
          >
            <RefreshCw
              className={`${styles.retryIcon} ${checking ? styles.spin : ''}`}
              aria-hidden="true"
            />
            <span>{t('offline.retry')}</span>
          </button>
        </div>
      )}
    </div>
  );
}
