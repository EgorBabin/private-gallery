import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import {
  AlertCircle,
  ArrowUpRight,
  Calendar,
  Eye,
  Play,
  RefreshCw,
  Shuffle,
  Sparkles,
  WifiOff,
  X,
} from 'lucide-react';
import { useDialogA11y } from '@/components/useDialogA11y';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { formatNumber, useI18n } from '@/i18n';
import { formatLongDate } from '@/utils/formatTime';
import { sanitizeDisplayText } from '@/utils/imageFormats';
import { resolvePreviewSrc } from '@/utils/offlinePreviewCache';
import styles from './RandomMemoryModal.module.css';

const RANDOM_MEMORY_API = '/api/gallery/memories/random';
const FETCH_TIMEOUT_MS = 8000;

// === PURE HELPERS START ===
function normalizeFolderPath(raw) {
  const clean = String(raw || '')
    .trim()
    .replace(/^\/+|\/+$/g, '');
  if (!clean || clean.includes('..') || clean.includes('://')) {
    return '';
  }
  return clean;
}

function buildRandomMemoryRequestUrl(excludeKey = '') {
  const cleanKey = typeof excludeKey === 'string' ? excludeKey.trim() : '';
  if (!cleanKey) {
    return RANDOM_MEMORY_API;
  }
  const params = new URLSearchParams({ excludeKey: cleanKey });
  return `${RANDOM_MEMORY_API}?${params}`;
}

function buildMemoryAlbumHref(item) {
  const folder = normalizeFolderPath(item?.folderPath);
  if (!folder) return '/';
  const key = typeof item?.key === 'string' ? item.key.trim() : '';
  if (!key) return `/${folder}`;
  return `/${folder}?item=${encodeURIComponent(key)}`;
}

function normalizeRandomMemoryItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const key = typeof raw.key === 'string' ? raw.key.trim() : '';
  if (!key) return null;
  const albumYearNum = Number(raw.albumYear);
  const albumYear =
    Number.isInteger(albumYearNum) &&
    albumYearNum >= 1900 &&
    albumYearNum <= 9999
      ? albumYearNum
      : null;
  const viewsNum = Number(raw.viewsCount);
  return {
    key,
    etag: raw.etag ?? null,
    folderPath: normalizeFolderPath(raw.folderPath),
    albumTitle: sanitizeDisplayText(raw.albumTitle || '', 100),
    albumYear,
    url: typeof raw.url === 'string' ? raw.url.trim() : '',
    screenUrl: typeof raw.screenUrl === 'string' ? raw.screenUrl.trim() : '',
    width: Number(raw.width) > 0 ? Number(raw.width) : 0,
    height: Number(raw.height) > 0 ? Number(raw.height) : 0,
    isVideo: Boolean(raw.isVideo),
    takenAt: raw.takenAt || null,
    caption: sanitizeDisplayText(raw.caption || '', 300),
    viewsCount:
      Number.isFinite(viewsNum) && viewsNum > 0 ? Math.floor(viewsNum) : 0,
    latitude:
      typeof raw.latitude === 'number' && Number.isFinite(raw.latitude)
        ? raw.latitude
        : null,
    longitude:
      typeof raw.longitude === 'number' && Number.isFinite(raw.longitude)
        ? raw.longitude
        : null,
  };
}
// === PURE HELPERS END ===

export default function RandomMemoryModal({ open, onClose }) {
  const { lang, t } = useI18n();
  const { isOnline } = useOnlineStatus();
  const modalRef = useRef(null);
  const abortRef = useRef(null);
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const isOnlineRef = useRef(isOnline);
  isOnlineRef.current = isOnline;

  const [item, setItem] = useState(null);
  const [status, setStatus] = useState('idle'); // 'idle' | 'loading' | 'ready' | 'empty' | 'error'
  const [switching, setSwitching] = useState(false);
  const [imgStep, setImgStep] = useState(0); // 0: screenUrl, 1: cached preview, 2: direct url, 3: failed
  const [imgLoaded, setImgLoaded] = useState(false);
  const statusRef = useRef(status);
  statusRef.current = status;

  useDialogA11y({
    open,
    containerRef: modalRef,
    onClose,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const fetchRandom = useCallback(
    async ({ excludeKey = '', showLoading = false } = {}) => {
      abortRef.current?.abort();
      abortRef.current = null;

      if (
        !isOnlineRef.current ||
        (typeof navigator !== 'undefined' && navigator.onLine === false)
      ) {
        setSwitching(false);
        setStatus((prev) => (prev === 'ready' ? prev : 'error'));
        return;
      }

      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++requestSeqRef.current;
      let timedOut = false;

      const timer = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, FETCH_TIMEOUT_MS);

      if (excludeKey && !showLoading && statusRef.current === 'ready') {
        setSwitching(true);
      } else {
        setStatus('loading');
        setSwitching(false);
      }

      try {
        const res = await fetch(buildRandomMemoryRequestUrl(excludeKey), {
          credentials: 'include',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });

        if (
          !mountedRef.current ||
          requestSeqRef.current !== seq ||
          controller.signal.aborted
        ) {
          return;
        }

        if (res.status === 401) {
          return;
        }

        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }

        const data = await res.json().catch(() => null);
        if (
          !mountedRef.current ||
          requestSeqRef.current !== seq ||
          controller.signal.aborted
        ) {
          return;
        }

        const normalized = normalizeRandomMemoryItem(data?.item);
        if (!normalized) {
          setItem(null);
          setStatus('empty');
        } else {
          setItem(normalized);
          setImgStep(0);
          setImgLoaded(false);
          setStatus('ready');
        }
      } catch (err) {
        if (!mountedRef.current || requestSeqRef.current !== seq) {
          return;
        }
        if (
          (err?.name === 'AbortError' || controller.signal.aborted) &&
          !timedOut
        ) {
          return;
        }
        setStatus('error');
      } finally {
        window.clearTimeout(timer);
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        if (mountedRef.current && requestSeqRef.current === seq) {
          setSwitching(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      abortRef.current = null;
      setSwitching(false);
      return undefined;
    }
    setItem(null);
    setImgStep(0);
    setImgLoaded(false);
    void fetchRandom();
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [open, fetchRandom]);

  const resolvedPreviewSrc = useMemo(() => {
    if (!item) return '';
    return (
      resolvePreviewSrc({
        key: item.key,
        etag: item.etag,
        url: item.url,
      }) || item.url
    );
  }, [item]);

  const imageCandidates = useMemo(() => {
    if (!item) return [];
    const list = [];
    if (item.screenUrl) list.push(item.screenUrl);
    if (resolvedPreviewSrc && !list.includes(resolvedPreviewSrc)) {
      list.push(resolvedPreviewSrc);
    }
    if (item.url && !list.includes(item.url)) {
      list.push(item.url);
    }
    return list;
  }, [item, resolvedPreviewSrc]);

  const currentImgSrc = imageCandidates[imgStep] || '';

  const datePill = useMemo(() => {
    if (!item) return '';
    const formatted = item.takenAt ? formatLongDate(item.takenAt, lang) : '';
    if (formatted) return formatted;
    return item.albumYear ? String(item.albumYear) : '';
  }, [item, lang]);

  const albumHref = useMemo(
    () => (item ? buildMemoryAlbumHref(item) : '/'),
    [item],
  );

  if (!open || typeof document === 'undefined') {
    return null;
  }

  return createPortal(
    <div
      className={styles.backdrop}
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose?.();
        }
      }}
    >
      <div
        ref={modalRef}
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="random-memory-title"
        tabIndex={-1}
      >
        <header className={styles.header}>
          <div className={styles.headerLead}>
            <span className={styles.badgeIcon} aria-hidden="true">
              <Sparkles className={styles.iconSm} />
            </span>
            <h2 id="random-memory-title" className={styles.title}>
              {t('memories.randomTitle')}
            </h2>
          </div>

          <button
            type="button"
            className={styles.closeBtn}
            onClick={() => onClose?.()}
            aria-label={t('common.close')}
          >
            <X className={styles.iconSm} aria-hidden="true" />
          </button>
        </header>

        <div className={styles.body}>
          {status === 'loading' ? (
            <div className={styles.skeletonFrame} aria-hidden="true">
              <div className={styles.skeletonShimmer} />
            </div>
          ) : status === 'error' ? (
            <div className={styles.stateBox} role="alert">
              {!isOnline ? (
                <WifiOff className={styles.stateIcon} aria-hidden="true" />
              ) : (
                <AlertCircle className={styles.stateIcon} aria-hidden="true" />
              )}
              <p className={styles.stateText}>
                {!isOnline
                  ? t('offline.bannerText')
                  : t('memories.randomError')}
              </p>
              <button
                type="button"
                className={styles.retryBtn}
                onClick={() =>
                  void fetchRandom({
                    excludeKey: item?.key || '',
                    showLoading: true,
                  })
                }
              >
                <RefreshCw className={styles.iconXs} aria-hidden="true" />
                <span>{t('common.retry')}</span>
              </button>
            </div>
          ) : status === 'empty' || !item ? (
            <div className={styles.stateBox} role="status">
              <Sparkles className={styles.stateIcon} aria-hidden="true" />
              <p className={styles.stateText}>{t('memories.randomEmpty')}</p>
            </div>
          ) : (
            <div
              className={`${styles.memoryWrap} ${
                switching ? styles.memorySwitching : ''
              }`}
            >
              <div className={styles.photoFrame}>
                <div className={styles.ambientGlow} aria-hidden="true" />
                {currentImgSrc ? (
                  <img
                    key={currentImgSrc}
                    src={currentImgSrc}
                    alt={item.albumTitle || t('memories.randomTitle')}
                    decoding="async"
                    className={`${styles.photoImg} ${
                      imgLoaded ? styles.photoImgLoaded : ''
                    }`}
                    onLoad={() => setImgLoaded(true)}
                    onError={() => {
                      if (imgStep + 1 < imageCandidates.length) {
                        setImgStep((prev) => prev + 1);
                      } else {
                        setImgStep(imageCandidates.length);
                        setImgLoaded(true);
                      }
                    }}
                  />
                ) : (
                  <div className={styles.photoFallback} aria-hidden="true">
                    <Sparkles className={styles.stateIcon} />
                  </div>
                )}

                {item.isVideo && (
                  <span className={styles.videoPill}>
                    <Play className={styles.videoIcon} fill="currentColor" />
                    <span>{t('common.video')}</span>
                  </span>
                )}
              </div>

              <div className={styles.metaBlock}>
                <div className={styles.metaTop}>
                  <div className={styles.albumTitle}>
                    {item.albumTitle || item.folderPath}
                  </div>
                  <div className={styles.pillsRow}>
                    {datePill && (
                      <span className={styles.metaPill}>
                        <Calendar
                          className={styles.iconXxs}
                          aria-hidden="true"
                        />
                        <span>{datePill}</span>
                      </span>
                    )}
                    {item.viewsCount > 0 && (
                      <span className={styles.metaPillMuted}>
                        <Eye className={styles.iconXxs} aria-hidden="true" />
                        <span>{formatNumber(item.viewsCount, lang)}</span>
                      </span>
                    )}
                  </div>
                </div>

                {item.caption && (
                  <p className={styles.caption}>{item.caption}</p>
                )}
              </div>
            </div>
          )}
        </div>

        {status === 'ready' && item && (
          <footer className={styles.footer}>
            <button
              type="button"
              className={styles.anotherBtn}
              disabled={switching || !isOnline}
              onClick={() => void fetchRandom({ excludeKey: item.key })}
            >
              <Shuffle
                className={`${styles.iconXs} ${
                  switching ? styles.spinIcon : ''
                }`}
                aria-hidden="true"
              />
              <span>{t('memories.randomAnother')}</span>
            </button>

            <Link
              to={albumHref}
              className={styles.openLink}
              onClick={() => onClose?.()}
            >
              <span>{t('memories.randomOpenAlbum')}</span>
              <ArrowUpRight className={styles.iconXs} aria-hidden="true" />
            </Link>
          </footer>
        )}
      </div>
    </div>,
    document.body,
  );
}
