import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate } from 'react-router-dom';
import { ChevronDown, ChevronUp, Plus, WifiOff, X } from 'lucide-react';
import AccountMenu from '@/components/AccountMenu/AccountMenu';
import { useDialogA11y } from '@/components/useDialogA11y';
import { useUpload } from '@/context/UploadContext';
import {
  invalidateSessionCache,
  useCheckSession,
} from '@/hooks/useCheckSession';
import { useCsrfFetch } from '@/hooks/useCsrfFetch';
import { useTitle } from '@/hooks/useTitle';
import { formatNumber, useI18n } from '@/i18n';
import { parseApiResponse } from '@/utils/apiResponse';
import {
  GALLERY_CARDS_CACHE_KEY,
  getGalleryCacheEpoch,
  invalidateAllGalleryCaches,
  isPersistentCachingAllowed,
} from '@/utils/galleryCache';
import { notify, notifyError } from '@/utils/notifications';
import {
  clearAllOfflineCaches,
  evictOfflinePreviewKey,
  extractPreviewEtag,
  pinAllowedS3OriginFromUrl,
  resolvePreviewSrc,
  subscribeOfflineCacheStatus,
} from '@/utils/offlinePreviewCache';
import { CATEGORY_RE, slugifyAlbumCategory } from '@/utils/transliterate';
import {
  clearMemoryFolderPrefetch,
  readMemoryFolderPrefetch,
  writeMemoryFolderPrefetch,
} from './galleryPrefetchMemory';
import styles from './GalleryList.module.css';

const API = '/api/gallery';
const CARDS_ADMIN_API = '/api/gallery/cards-admin';
const LS_KEY = GALLERY_CARDS_CACHE_KEY;
// подписанные ссылки на обложки живут минимум час после получения (окно
// S3_SIGNED_URL_WINDOW_SEC): более старый кэш показываем без обложек
const LS_THUMBNAILS_MAX_AGE_MS = 50 * 60 * 1000;
const PREFETCH_HOVER_DELAY_MS = 120;
const PREFETCH_PAGE_SIZE = 120;
const MIN_ALBUM_YEAR = 1900;
const MAX_ALBUM_YEAR = 2100;

function normalizeAlbumPath(raw) {
  return String(raw || '')
    .trim()
    .replace(/^\/+|\/+$/g, '');
}

function isValidAlbumYear(cleanYear) {
  if (!/^\d{4}$/.test(cleanYear)) return false;
  const num = Number(cleanYear);
  return num >= MIN_ALBUM_YEAR && num <= MAX_ALBUM_YEAR;
}

function stripSignedThumbnailsForStorage(cards) {
  return (Array.isArray(cards) ? cards : []).map((card) => ({
    ...card,
    thumbnailUrl: null,
  }));
}

function formatNewBadge(count, { lang, tp }) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  if (n <= 0) return '';
  return tp('account.newBadge', n, { count: formatNumber(n, lang) });
}

function formatCardMediaMeta(card, { lang, t, tp }) {
  const total = Math.max(0, Number(card?.imageCount) || 0);
  const videos = Math.max(0, Number(card?.videoCount) || 0);
  const photos = Math.max(0, total - videos);
  const parts = [];
  if (card?.year !== undefined && card?.year !== null && card?.year !== '') {
    parts.push(String(card.year));
  }
  if (photos > 0) {
    parts.push(
      tp('common.photosCount', photos, { count: formatNumber(photos, lang) }),
    );
  }
  if (videos > 0) {
    parts.push(
      tp('common.videosCount', videos, { count: formatNumber(videos, lang) }),
    );
  }
  if (photos === 0 && videos === 0) {
    parts.push(t('common.empty'));
  }
  return parts.join(' · ');
}

function sortCardsDesc(list) {
  return (Array.isArray(list) ? list : [])
    .slice()
    .sort(
      (a, b) =>
        Number(b?.sortOrder || 0) - Number(a?.sortOrder || 0) ||
        Number(b?.id || 0) - Number(a?.id || 0),
    );
}

const AlbumCoverImage = memo(function AlbumCoverImage({
  card,
  coverSrc,
  eager,
  onlineRetryTick = 0,
}) {
  const [failedProxySrc, setFailedProxySrc] = useState('');
  const [imgFailed, setImgFailed] = useState(false);
  const isProxySrc =
    typeof coverSrc === 'string' && coverSrc.startsWith('/__pg_preview__');
  const directUrl =
    typeof card?.thumbnailUrl === 'string' ? card.thumbnailUrl : '';
  const useDirectFallback = Boolean(
    isProxySrc &&
      failedProxySrc === coverSrc &&
      directUrl &&
      directUrl !== coverSrc,
  );
  const activeSrc = useDirectFallback ? directUrl : coverSrc;

  useEffect(() => {
    setFailedProxySrc('');
    setImgFailed(false);
  }, [coverSrc, directUrl, onlineRetryTick]);

  if (!activeSrc || imgFailed) {
    return null;
  }

  return (
    <img
      src={activeSrc}
      alt=""
      className={styles.photo}
      loading={eager ? 'eager' : 'lazy'}
      fetchPriority={eager ? 'high' : 'auto'}
      decoding="async"
      onError={() => {
        if (isProxySrc && failedProxySrc !== coverSrc) {
          if (card?.previewKey) {
            void evictOfflinePreviewKey(
              card.previewKey,
              extractPreviewEtag(card),
            );
          }
          if (directUrl && directUrl !== coverSrc) {
            setFailedProxySrc(coverSrc);
            return;
          }
        }
        setImgFailed(true);
      }}
    />
  );
});

function QuickNewAlbumModal({ open, onClose, onCreated }) {
  const { t } = useI18n();
  const csrfFetch = useCsrfFetch();
  const modalRef = useRef(null);
  const titleInputRef = useRef(null);
  const isMountedRef = useRef(true);

  const [title, setTitle] = useState('');
  const [year, setYear] = useState(() => String(new Date().getFullYear()));
  const [category, setCategory] = useState('');
  const [manualCategory, setManualCategory] = useState(false);
  const [showUrlField, setShowUrlField] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useDialogA11y({
    open,
    containerRef: modalRef,
    initialFocusRef: titleInputRef,
    onClose,
    canClose: !submitting,
  });

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    setTitle('');
    setYear(String(new Date().getFullYear()));
    setCategory('');
    setManualCategory(false);
    setShowUrlField(false);
    setSubmitting(false);
  }, [open]);

  if (!open || typeof document === 'undefined') {
    return null;
  }

  const effectiveCategory = manualCategory
    ? category
    : slugifyAlbumCategory(title);
  const cleanYear = year.replace(/[^0-9]/g, '');
  const previewPath =
    cleanYear && effectiveCategory
      ? `${cleanYear}/${effectiveCategory}`
      : `${cleanYear || '2026'}/…`;

  const handleTitleChange = (value) => {
    setTitle(value);
    if (!manualCategory) {
      setCategory(slugifyAlbumCategory(value));
    }
  };

  const handleCategoryChange = (value) => {
    const cleaned = value.replace(/[^a-zA-Z]/g, '').toLowerCase();
    setCategory(cleaned);
    setManualCategory(true);
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (submitting) return;

    const cleanTitle = title.trim();
    if (!cleanTitle) {
      notify({
        status: 'warning',
        message: t('galleryList.errorTitleRequired'),
      });
      return;
    }
    if (!isValidAlbumYear(cleanYear)) {
      notify({
        status: 'warning',
        message: t('galleryList.errorYearInvalid'),
      });
      return;
    }
    if (!effectiveCategory || !CATEGORY_RE.test(effectiveCategory)) {
      setShowUrlField(true);
      notify({
        status: 'warning',
        message: t('galleryList.errorSlugInvalid'),
      });
      return;
    }

    const path = `${cleanYear}/${effectiveCategory}`;
    setSubmitting(true);
    try {
      const res = await csrfFetch(CARDS_ADMIN_API, {
        method: 'POST',
        body: JSON.stringify({
          path,
          year: Number(cleanYear),
          title: cleanTitle,
        }),
      });
      const { data, status } = await parseApiResponse(
        res,
        t('galleryList.createError'),
      );
      if (!isMountedRef.current) return;
      const createdPath = normalizeAlbumPath(data?.card?.path || path);
      invalidateAllGalleryCaches();
      notify({
        status,
        title: t('galleryList.createdTitle'),
        message: t('galleryList.createdMessage', { title: cleanTitle }),
      });
      onCreated(createdPath);
    } catch (err) {
      if (!isMountedRef.current) return;
      notifyError(err, t('galleryList.createError'));
    } finally {
      if (isMountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  return createPortal(
    <div
      className={styles.modalBackdrop}
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) {
          onClose();
        }
      }}
    >
      <div
        ref={modalRef}
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-album-title"
        tabIndex={-1}
      >
        <div className={styles.modalHead}>
          <h2 id="new-album-title" className={styles.modalTitle}>
            {t('galleryList.modalTitle')}
          </h2>
          <button
            type="button"
            className={styles.modalClose}
            onClick={onClose}
            disabled={submitting}
            aria-label={t('common.close')}
          >
            <X className={styles.iconSm} aria-hidden="true" />
          </button>
        </div>

        <form className={styles.modalForm} onSubmit={handleSubmit}>
          <label className={styles.modalField}>
            <span className={styles.modalLabel}>
              {t('galleryList.fieldTitle')}
            </span>
            <input
              ref={titleInputRef}
              type="text"
              className={styles.modalInput}
              value={title}
              onChange={(e) => handleTitleChange(e.target.value)}
              placeholder={t('galleryList.fieldTitlePlaceholder')}
              maxLength={120}
              disabled={submitting}
              required
            />
          </label>

          <label className={styles.modalField}>
            <span className={styles.modalLabel}>
              {t('galleryList.fieldYear')}
            </span>
            <input
              type="text"
              inputMode="numeric"
              className={styles.modalInput}
              value={year}
              onChange={(e) =>
                setYear(e.target.value.replace(/[^0-9]/g, '').slice(0, 4))
              }
              placeholder="2026"
              disabled={submitting}
              required
            />
          </label>

          <div className={styles.urlDisclosure}>
            <button
              type="button"
              className={styles.urlToggle}
              onClick={() => setShowUrlField((prev) => !prev)}
              aria-expanded={showUrlField}
            >
              <span>
                {t('galleryList.albumUrlLabel')}{' '}
                <code className={styles.urlPreview}>/{previewPath}</code>
              </span>
              {showUrlField ? (
                <ChevronUp className={styles.iconXs} aria-hidden="true" />
              ) : (
                <ChevronDown className={styles.iconXs} aria-hidden="true" />
              )}
            </button>

            {showUrlField && (
              <label className={styles.modalField}>
                <span className={styles.modalHint}>
                  {t('galleryList.urlHint')}
                </span>
                <input
                  type="text"
                  className={styles.modalInput}
                  value={effectiveCategory}
                  onChange={(e) => handleCategoryChange(e.target.value)}
                  placeholder={t('galleryList.urlPlaceholder')}
                  maxLength={48}
                  disabled={submitting}
                />
              </label>
            )}
          </div>

          <div className={styles.modalActions}>
            <button
              type="button"
              className={styles.btnSecondary}
              onClick={onClose}
              disabled={submitting}
            >
              {t('common.cancel')}
            </button>
            <button
              type="submit"
              className={styles.btnPrimary}
              disabled={submitting || !title.trim()}
            >
              {submitting ? t('common.creating') : t('common.create')}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}

export default function GalleryList() {
  const { lang, appName, t, tp } = useI18n();
  useTitle('');

  const nav = useNavigate();
  const { canEdit } = useCheckSession();
  const { subscribeFolderUpdates } = useUpload();

  const [cards, setCards] = useState(null);
  const [videoAllCount, setVideoAllCount] = useState(0);
  const [recentUpdates, setRecentUpdates] = useState([]);
  const [isOfflineMode, setIsOfflineMode] = useState(false);
  const [offlineEmpty, setOfflineEmpty] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [offlineCacheVersion, setOfflineCacheVersion] = useState(0);
  const [onlineRetryTick, setOnlineRetryTick] = useState(0);
  const [selectedYear, setSelectedYear] = useState('all');
  const [newAlbumOpen, setNewAlbumOpen] = useState(false);

  const hoverTimerRef = useRef(null);
  const prefetchedPathsRef = useRef(new Set());
  const prefetchAbortRef = useRef(null);
  const cardsRef = useRef(cards);
  cardsRef.current = cards;
  const cardsFetchAbortRef = useRef(null);

  useEffect(() => {
    return subscribeOfflineCacheStatus(() => {
      setOfflineCacheVersion((prev) => prev + 1);
    });
  }, []);

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current !== null) {
        clearTimeout(hoverTimerRef.current);
        hoverTimerRef.current = null;
      }
      prefetchAbortRef.current?.abort();
      prefetchAbortRef.current = null;
    };
  }, []);

  const cancelHoverPrefetch = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);

  const scheduleAlbumPrefetch = useCallback(
    (cardPath) => {
      const cleanPath = normalizeAlbumPath(cardPath);
      if (!cleanPath || prefetchedPathsRef.current.has(cleanPath)) return;
      if (readMemoryFolderPrefetch(cleanPath)) {
        prefetchedPathsRef.current.add(cleanPath);
        return;
      }
      cancelHoverPrefetch();
      hoverTimerRef.current = window.setTimeout(() => {
        hoverTimerRef.current = null;
        if (prefetchedPathsRef.current.has(cleanPath)) return;
        prefetchedPathsRef.current.add(cleanPath);

        prefetchAbortRef.current?.abort();
        const controller = new AbortController();
        prefetchAbortRef.current = controller;
        const fetchEpoch = getGalleryCacheEpoch();

        const params = new URLSearchParams({
          prefix: `${cleanPath}/`,
          limit: String(PREFETCH_PAGE_SIZE),
          offset: '0',
          prefetch: '1',
        });
        fetch(`${API}/previews?${params}`, {
          credentials: 'include',
          signal: controller.signal,
        })
          .then((res) => {
            if (res.status === 401 || res.status === 403) {
              clearMemoryFolderPrefetch();
              invalidateSessionCache();
              invalidateAllGalleryCaches();
              void clearAllOfflineCaches();
              cancelHoverPrefetch();
              prefetchedPathsRef.current.clear();
              setCards(null);
              setVideoAllCount(0);
              nav('/login', { replace: true });
              return null;
            }
            if (!res.ok) {
              prefetchedPathsRef.current.delete(cleanPath);
              return null;
            }
            return res.json();
          })
          .then((data) => {
            if (
              controller.signal.aborted ||
              !data ||
              !Array.isArray(data.items)
            ) {
              return;
            }
            const firstItemWithUrl = data.items.find(
              (item) => typeof item?.url === 'string' && item.url,
            );
            if (firstItemWithUrl) {
              pinAllowedS3OriginFromUrl(firstItemWithUrl.url);
            }
            // Держим hover-префетч в памяти с живыми подписанными URL,
            // не записывая URL-less записи в localStorage (чтобы клик не вызывал 404 в SW).
            writeMemoryFolderPrefetch(
              cleanPath,
              {
                items: data.items,
                title: data.title || '',
                total: Number.isFinite(Number(data.total))
                  ? Number(data.total)
                  : data.items.length,
                videoTotal: Number.isFinite(Number(data.videoTotal))
                  ? Number(data.videoTotal)
                  : null,
                nextOffset: data.nextOffset ?? null,
              },
              { expectedEpoch: fetchEpoch },
            );
          })
          .catch(() => {
            prefetchedPathsRef.current.delete(cleanPath);
          });
      }, PREFETCH_HOVER_DELAY_MS);
    },
    [cancelHoverPrefetch, nav],
  );

  const loadCards = useCallback(() => {
    cardsFetchAbortRef.current?.abort();
    const controller = new AbortController();
    cardsFetchAbortRef.current = controller;
    const fetchEpoch = getGalleryCacheEpoch();

    return fetch(`${API}/cards`, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
      .then((res) => {
        if (res.status === 401 || res.status === 403) {
          clearMemoryFolderPrefetch();
          invalidateSessionCache();
          invalidateAllGalleryCaches();
          void clearAllOfflineCaches();
          cancelHoverPrefetch();
          prefetchAbortRef.current?.abort();
          prefetchedPathsRef.current.clear();
          if (!controller.signal.aborted) {
            setCards(null);
            setVideoAllCount(0);
            setRecentUpdates([]);
            setIsOfflineMode(false);
            setOfflineEmpty(false);
            setLoadFailed(false);
          }
          nav('/login', { replace: true });
          return null;
        }
        if (!res.ok) {
          const httpErr = new Error(`cards ${res.status}`);
          httpErr.httpStatus = res.status;
          throw httpErr;
        }
        return res.json();
      })
      .then((d) => {
        if (!d || controller.signal.aborted) return;
        const fresh = sortCardsDesc(d.cards || []);
        const firstThumb = fresh.find(
          (c) => typeof c?.thumbnailUrl === 'string' && c.thumbnailUrl,
        );
        if (firstThumb) {
          pinAllowedS3OriginFromUrl(firstThumb.thumbnailUrl);
        }
        const freshVideos = Number.isFinite(Number(d.videoAllCount))
          ? Number(d.videoAllCount)
          : fresh.reduce((sum, c) => sum + (Number(c.videoCount) || 0), 0);
        const freshUpdates = Array.isArray(d.recentUpdates)
          ? d.recentUpdates
          : [];
        setCards(fresh);
        setVideoAllCount(freshVideos);
        setRecentUpdates(freshUpdates);
        setIsOfflineMode(false);
        setOfflineEmpty(false);
        setLoadFailed(false);
        if (
          isPersistentCachingAllowed() &&
          fetchEpoch === getGalleryCacheEpoch()
        ) {
          try {
            // Не сохраняем подписанные S3 thumbnailUrl в localStorage —
            // SW отдаёт обложки из кэша по previewKey + etag.
            localStorage.setItem(
              LS_KEY,
              JSON.stringify({
                cards: stripSignedThumbnailsForStorage(fresh),
                videoAllCount: freshVideos,
                recentUpdates: freshUpdates,
                savedAt: Date.now(),
              }),
            );
          } catch {
            // переполнение или запрет localStorage не критичны
          }
        }
      })
      .catch((err) => {
        if (err?.name === 'AbortError' || controller.signal.aborted) {
          return;
        }
        if (err?.httpStatus) {
          setIsOfflineMode(false);
          if (!Array.isArray(cardsRef.current)) {
            setLoadFailed(true);
          }
          return;
        }
        setIsOfflineMode(true);
        if (!Array.isArray(cardsRef.current)) {
          setOfflineEmpty(true);
        }
      });
  }, [nav, cancelHoverPrefetch]);

  useEffect(() => {
    if (isPersistentCachingAllowed()) {
      try {
        const parsed = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
        const cacheFresh =
          Date.now() - Number(parsed?.savedAt || 0) < LS_THUMBNAILS_MAX_AGE_MS;
        if (Array.isArray(parsed?.cards) && cacheFresh) {
          const cachedCards = sortCardsDesc(
            stripSignedThumbnailsForStorage(parsed.cards),
          );
          cardsRef.current = cachedCards;
          setCards(cachedCards);
          const cachedVideos = Number.isFinite(Number(parsed.videoAllCount))
            ? Number(parsed.videoAllCount)
            : cachedCards.reduce(
                (sum, c) => sum + (Number(c.videoCount) || 0),
                0,
              );
          setVideoAllCount(cachedVideos);
          if (Array.isArray(parsed.recentUpdates)) {
            setRecentUpdates(parsed.recentUpdates);
          }
        }
      } catch {
        // нет доступа к localStorage или повреждённый кэш
      }
    }

    void loadCards();

    const onOffline = () => {
      setIsOfflineMode(true);
    };
    const onOnline = () => {
      setOnlineRetryTick((prev) => prev + 1);
      void loadCards();
    };
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);

    return () => {
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      cardsFetchAbortRef.current?.abort();
      cardsFetchAbortRef.current = null;
    };
  }, [loadCards]);

  // Автоматически обновляем обложки, счётчики и бейджи после завершения фоновой загрузки
  useEffect(() => {
    return subscribeFolderUpdates(() => {
      void loadCards();
    });
  }, [subscribeFolderUpdates, loadCards]);

  const years = useMemo(() => {
    if (!Array.isArray(cards)) return [];
    const unique = new Set();
    for (const c of cards) {
      const y = Number(c?.year);
      if (Number.isInteger(y) && y > 0) unique.add(y);
    }
    return Array.from(unique).sort((a, b) => b - a);
  }, [cards]);

  useEffect(() => {
    if (selectedYear !== 'all' && !years.includes(selectedYear)) {
      setSelectedYear('all');
    }
  }, [selectedYear, years]);

  const filteredCards = useMemo(() => {
    if (!Array.isArray(cards)) return null;
    if (selectedYear === 'all') return cards;
    return cards.filter((c) => Number(c?.year) === selectedYear);
  }, [cards, selectedYear]);

  const summaryText = useMemo(() => {
    if (!Array.isArray(cards)) return '';
    const totalMedia = cards.reduce(
      (sum, c) => sum + (Number(c?.imageCount) || 0),
      0,
    );
    const totalVideos = Math.max(0, Number(videoAllCount) || 0);
    const totalPhotos = Math.max(0, totalMedia - totalVideos);
    const parts = [
      tp('galleryList.albumsCount', cards.length, {
        count: formatNumber(cards.length, lang),
      }),
      tp('common.photosCount', totalPhotos, {
        count: formatNumber(totalPhotos, lang),
      }),
    ];
    if (totalVideos > 0) {
      parts.push(
        tp('common.videosCount', totalVideos, {
          count: formatNumber(totalVideos, lang),
        }),
      );
    }
    return parts.join(' · ');
  }, [cards, videoAllCount, lang, tp]);

  const skeletonCount = 6;
  const skeletonCards = Array.from({ length: skeletonCount }, (_, i) => (
    <div
      key={`skeleton-${i}`}
      className={`${styles.card} ${styles.skeleton}`}
      aria-hidden="true"
    >
      <div className={styles.skeletonMeta}>
        <div className={styles.skeletonTitle} />
        <div className={styles.skeletonYear} />
      </div>
    </div>
  ));

  return (
    <main className={styles.page}>
      <header className={styles.editorialHeader}>
        <h1 className={styles.siteTitle}>{appName}</h1>

        <div className={styles.headerMeta}>
          {isOfflineMode && (
            <span className={styles.offlinePill} role="status">
              <WifiOff className={styles.offlineIcon} aria-hidden="true" />
              <span>{t('common.offlineMode')}</span>
            </span>
          )}

          {summaryText && <span className={styles.summary}>{summaryText}</span>}

          {canEdit && (
            <button
              type="button"
              className={styles.newAlbumBtn}
              onClick={() => setNewAlbumOpen(true)}
            >
              <Plus className={styles.iconXs} aria-hidden="true" />
              <span>{t('galleryList.newAlbumBtn')}</span>
            </button>
          )}
        </div>

        <div className={styles.headerAccount}>
          <AccountMenu recentUpdates={recentUpdates} />
        </div>
      </header>

      {years.length >= 2 && (
        <div
          className={styles.yearChips}
          role="group"
          aria-label={t('galleryList.yearFilterAria')}
        >
          <button
            type="button"
            className={`${styles.yearChip} ${selectedYear === 'all' ? styles.yearChipActive : ''}`}
            aria-pressed={selectedYear === 'all'}
            onClick={() => setSelectedYear('all')}
          >
            {t('common.all')}
          </button>
          {years.map((y) => (
            <button
              key={y}
              type="button"
              className={`${styles.yearChip} ${selectedYear === y ? styles.yearChipActive : ''}`}
              aria-pressed={selectedYear === y}
              onClick={() => setSelectedYear(y)}
            >
              {y}
            </button>
          ))}
        </div>
      )}

      {(offlineEmpty || loadFailed) && filteredCards === null ? (
        <div className={styles.emptyState}>
          <p className={styles.emptyText}>
            {loadFailed
              ? t('galleryEdit.loadAlbumsError')
              : t('galleryList.offlineEmpty')}
          </p>
          <button
            type="button"
            className={styles.btnSecondary}
            onClick={() => void loadCards()}
          >
            {t('common.retry')}
          </button>
        </div>
      ) : filteredCards !== null && filteredCards.length === 0 ? (
        <div className={styles.emptyState}>
          <p className={styles.emptyText}>
            {cards && cards.length > 0
              ? t('galleryList.emptyYear')
              : t('galleryList.emptyAll')}
          </p>
          {canEdit && (!cards || cards.length === 0) && (
            <button
              type="button"
              className={styles.btnPrimary}
              onClick={() => setNewAlbumOpen(true)}
            >
              {t('galleryList.createFirstAlbum')}
            </button>
          )}
        </div>
      ) : (
        <div className={styles.grid} data-cache-v={offlineCacheVersion}>
          {filteredCards === null
            ? skeletonCards
            : filteredCards.map((c, index) => {
                const cardPath = normalizeAlbumPath(
                  c.path || `${c.year}/${c.category}`,
                );
                const coverSrc = resolvePreviewSrc(c);
                const newCount = Number(c.newCount) || 0;

                return (
                  <Link
                    key={c.id || cardPath || c.prefix}
                    to={`/${cardPath}`}
                    onPointerEnter={() => scheduleAlbumPrefetch(cardPath)}
                    onPointerLeave={cancelHoverPrefetch}
                    onFocus={() => scheduleAlbumPrefetch(cardPath)}
                    onBlur={cancelHoverPrefetch}
                    className={styles.card}
                  >
                    <AlbumCoverImage
                      card={c}
                      coverSrc={coverSrc}
                      eager={index < 4}
                      onlineRetryTick={onlineRetryTick}
                    />
                    <div className={styles.scrim} aria-hidden="true" />
                    {newCount > 0 && (
                      <span className={styles.newBadge}>
                        {formatNewBadge(newCount, { lang, tp })}
                      </span>
                    )}
                    <div className={styles.cardMeta}>
                      <h2 className={styles.cardTitle}>
                        {c.title || c.category}
                      </h2>
                      <p className={styles.cardSubtitle}>
                        {formatCardMediaMeta(c, { lang, t, tp })}
                      </p>
                    </div>
                  </Link>
                );
              })}
        </div>
      )}

      {canEdit && (
        <QuickNewAlbumModal
          open={newAlbumOpen}
          onClose={() => setNewAlbumOpen(false)}
          onCreated={(createdPath) => {
            setNewAlbumOpen(false);
            nav(`/${normalizeAlbumPath(createdPath)}`);
          }}
        />
      )}
    </main>
  );
}
