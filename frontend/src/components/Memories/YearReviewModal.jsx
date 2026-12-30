import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import {
  AlertCircle,
  Calendar,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  Film,
  FolderOpen,
  Image as ImageIcon,
  MapPin,
  Play,
  Quote,
  RefreshCw,
  Sparkles,
  WifiOff,
  X,
} from 'lucide-react';
import PhotoMap from '@/components/PhotoMap/PhotoMap';
import { useDialogA11y } from '@/components/useDialogA11y';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { formatNumber, useI18n } from '@/i18n';
import { sanitizeDisplayText } from '@/utils/imageFormats';
import {
  dismissYearReview,
  getSeasonalReviewYear,
} from '@/utils/memoriesPrefs';
import { resolvePreviewSrc } from '@/utils/offlinePreviewCache';
import styles from './YearReviewModal.module.css';

const MEMORIES_YEARS_API = '/api/gallery/memories/years';
const YEAR_REVIEW_API = '/api/gallery/memories/year-review';
const FETCH_TIMEOUT_MS = 8000;
const SWIPE_THRESHOLD_PX = 48;

// === PURE HELPERS START ===
function toSafeInt(val) {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.floor(num);
}

function toSafeYear(val) {
  const num = Number(val);
  if (!Number.isInteger(num) || num < 1900 || num > 9999) {
    return null;
  }
  return num;
}

function parseStrictCoord(val) {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : null;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const num = Number(trimmed);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

function normalizeFolderPath(raw) {
  const clean = String(raw || '')
    .trim()
    .replace(/^\/+|\/+$/g, '');
  if (!clean || clean.includes('..') || clean.includes('://')) {
    return '';
  }
  return clean;
}

function buildAlbumRoute(folderPath) {
  const folder = normalizeFolderPath(folderPath);
  return folder ? `/${folder}` : '/';
}

function buildItemRoute(folderPath, key) {
  const folder = normalizeFolderPath(folderPath);
  if (!folder) return '/';
  const cleanKey = typeof key === 'string' ? key.trim() : '';
  if (!cleanKey) return `/${folder}`;
  return `/${folder}?item=${encodeURIComponent(cleanKey)}`;
}

function formatMonthName(month, locale) {
  const m = Number(month);
  if (!Number.isInteger(m) || m < 1 || m > 12) return '';
  try {
    const dt = new Date(2024, m - 1, 15);
    const label = new Intl.DateTimeFormat(locale || 'ru-RU', {
      month: 'long',
    }).format(dt);
    if (!label) return '';
    return label.charAt(0).toUpperCase() + label.slice(1);
  } catch {
    return '';
  }
}

function normalizeYearReviewData(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const year = toSafeYear(raw.year);
  const rawTotals =
    raw.totals && typeof raw.totals === 'object' ? raw.totals : {};
  const photos = toSafeInt(rawTotals.photos);
  const videos = toSafeInt(rawTotals.videos);
  const totalMedia =
    rawTotals.totalMedia !== undefined
      ? toSafeInt(rawTotals.totalMedia)
      : photos + videos;
  const albums = toSafeInt(rawTotals.albums);
  const totalViews = toSafeInt(rawTotals.totalViews);
  const mappedPlaces = toSafeInt(rawTotals.mappedPlaces);
  const captionedCount = toSafeInt(rawTotals.captionedCount);

  const rawTopMonth =
    raw.topMonth && typeof raw.topMonth === 'object' ? raw.topMonth : null;
  const topMonthNum = Number(rawTopMonth?.month);
  const topMonth =
    rawTopMonth &&
    Number.isInteger(topMonthNum) &&
    topMonthNum >= 1 &&
    topMonthNum <= 12
      ? {
          month: topMonthNum,
          count: toSafeInt(rawTopMonth.count),
        }
      : null;

  const topAlbums = (Array.isArray(raw.topAlbums) ? raw.topAlbums : [])
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry) => {
      const folderPath = normalizeFolderPath(entry.folderPath);
      return {
        folderPath,
        title: sanitizeDisplayText(entry.title || folderPath, 90),
        year: toSafeYear(entry.year) ?? year,
        count: toSafeInt(entry.count),
        coverUrl:
          typeof entry.coverUrl === 'string' ? entry.coverUrl.trim() : '',
        previewKey:
          typeof entry.previewKey === 'string' ? entry.previewKey.trim() : '',
        previewEtag: entry.previewEtag ?? null,
      };
    })
    .filter((entry) => Boolean(entry.folderPath));

  const captionedMoments = (
    Array.isArray(raw.captionedMoments) ? raw.captionedMoments : []
  )
    .filter((entry) => entry && typeof entry === 'object' && entry.key)
    .map((entry) => ({
      key: String(entry.key).trim(),
      etag: entry.etag ?? null,
      folderPath: normalizeFolderPath(entry.folderPath),
      albumTitle: sanitizeDisplayText(entry.albumTitle || '', 90),
      url: typeof entry.url === 'string' ? entry.url.trim() : '',
      width: toSafeInt(entry.width),
      height: toSafeInt(entry.height),
      takenAt: entry.takenAt || null,
      caption: sanitizeDisplayText(entry.caption || '', 300),
      captionUpdatedBy: sanitizeDisplayText(entry.captionUpdatedBy || '', 60),
      viewsCount: toSafeInt(entry.viewsCount),
    }))
    .filter((entry) => Boolean(entry.key && entry.caption));

  const highlights = (Array.isArray(raw.highlights) ? raw.highlights : [])
    .filter((entry) => entry && typeof entry === 'object' && entry.key)
    .map((entry) => ({
      key: String(entry.key).trim(),
      etag: entry.etag ?? null,
      folderPath: normalizeFolderPath(entry.folderPath),
      albumTitle: sanitizeDisplayText(entry.albumTitle || '', 90),
      url: typeof entry.url === 'string' ? entry.url.trim() : '',
      width: toSafeInt(entry.width),
      height: toSafeInt(entry.height),
      isVideo: Boolean(entry.isVideo),
      takenAt: entry.takenAt || null,
      caption: sanitizeDisplayText(entry.caption || '', 160),
      viewsCount: toSafeInt(entry.viewsCount),
    }))
    .filter((entry) => Boolean(entry.key));

  const mapPoints = (Array.isArray(raw.mapPoints) ? raw.mapPoints : [])
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry) => {
      const lat = parseStrictCoord(entry.latitude ?? entry.lat);
      const lon = parseStrictCoord(entry.longitude ?? entry.lon);
      if (
        lat === null ||
        lon === null ||
        lat < -90 ||
        lat > 90 ||
        lon < -180 ||
        lon > 180 ||
        (Math.abs(lat) < 1e-6 && Math.abs(lon) < 1e-6)
      ) {
        return null;
      }
      return {
        key: typeof entry.key === 'string' ? entry.key.trim() : '',
        etag: entry.etag ?? null,
        folderPath: normalizeFolderPath(entry.folderPath),
        albumTitle: sanitizeDisplayText(entry.albumTitle || '', 90),
        latitude: lat,
        longitude: lon,
        url: typeof entry.url === 'string' ? entry.url.trim() : '',
        label: sanitizeDisplayText(entry.label || entry.albumTitle || '', 80),
      };
    })
    .filter(Boolean);

  return {
    year,
    isSeasonActive: Boolean(raw.isSeasonActive),
    totals: {
      photos,
      videos,
      totalMedia,
      albums,
      totalViews,
      mappedPlaces,
      captionedCount,
    },
    topMonth,
    topAlbums,
    captionedMoments,
    highlights,
    mapPoints,
  };
}

function buildYearReviewSlides(review) {
  if (!review) return [];
  const hasContent =
    review.totals.totalMedia > 0 ||
    review.totals.albums > 0 ||
    review.topAlbums.length > 0 ||
    review.highlights.length > 0 ||
    review.captionedMoments.length > 0 ||
    review.mapPoints.length > 0;

  if (!hasContent) return [];

  const slides = [];

  // Slide 1: Cover + Year stats + busiest month
  const coverSource =
    review.highlights[0] ||
    (review.topAlbums[0]
      ? {
          previewKey: review.topAlbums[0].previewKey,
          previewEtag: review.topAlbums[0].previewEtag,
          url: review.topAlbums[0].coverUrl,
        }
      : null);

  slides.push({
    id: 'intro',
    kind: 'intro',
    year: review.year,
    totals: review.totals,
    topMonth: review.topMonth,
    coverSource,
  });

  // Slide 2: Top Albums
  if (review.topAlbums.length > 0) {
    slides.push({
      id: 'albums',
      kind: 'albums',
      albums: review.topAlbums.slice(0, 6),
    });
  }

  // Slide 3: Places Map (strictly gated by non-empty mapPoints)
  if (review.mapPoints.length > 0) {
    const seenLabels = new Set();
    const placeChips = [];
    for (const pt of review.mapPoints) {
      const label = pt.label || pt.albumTitle;
      if (!label) continue;
      const dedupeKey = `${pt.folderPath}|${label.toLowerCase()}`;
      if (seenLabels.has(dedupeKey)) continue;
      seenLabels.add(dedupeKey);
      placeChips.push({
        label,
        folderPath: pt.folderPath,
      });
      if (placeChips.length >= 5) break;
    }
    slides.push({
      id: 'map',
      kind: 'map',
      points: review.mapPoints,
      placesCount: review.totals.mappedPlaces || review.mapPoints.length,
      placeChips,
    });
  }

  // Slide 4: Captioned Moments
  if (review.captionedMoments.length > 0) {
    slides.push({
      id: 'captions',
      kind: 'captions',
      moments: review.captionedMoments.slice(0, 6),
    });
  }

  // Slide 5: Highlight Mosaic Collage
  if (review.highlights.length > 0) {
    slides.push({
      id: 'collage',
      kind: 'collage',
      items: review.highlights.slice(0, 12),
    });
  }

  return slides;
}

function resolveInitialReviewYear(initialYear, yearsData) {
  const explicit = toSafeYear(initialYear);
  if (explicit !== null) return explicit;
  const available = Array.isArray(yearsData?.years)
    ? yearsData.years.map(toSafeYear).filter((y) => y !== null)
    : [];
  const seasonal = toSafeYear(yearsData?.seasonalYear);
  if (
    seasonal !== null &&
    (available.length === 0 || available.includes(seasonal))
  ) {
    return seasonal;
  }
  if (available.length > 0) {
    return available[0];
  }
  return seasonal ?? getSeasonalReviewYear();
}
// === PURE HELPERS END ===

async function fetchJsonWithTimeout(url, signal, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  let timedOut = false;

  const onOuterAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener('abort', onOuterAbort, { once: true });
    }
  }

  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const res = await fetch(url, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (res.status === 401) {
      return { unauthorized: true, data: null };
    }
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.httpStatus = res.status;
      throw err;
    }
    const data = await res.json().catch(() => null);
    return { unauthorized: false, data };
  } catch (err) {
    if (timedOut && !signal?.aborted) {
      const timeoutErr = new Error('Request timed out');
      timeoutErr.isTimeout = true;
      throw timeoutErr;
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
    if (signal) {
      signal.removeEventListener('abort', onOuterAbort);
    }
  }
}

const ResolvedThumb = memo(function ResolvedThumb({
  item,
  alt = '',
  className = '',
}) {
  const directUrl = item?.url || item?.coverUrl || '';
  const resolvedSrc = useMemo(
    () =>
      resolvePreviewSrc({
        key: item?.key || item?.previewKey,
        previewKey: item?.previewKey,
        etag: item?.etag || item?.previewEtag,
        previewEtag: item?.previewEtag,
        url: directUrl,
      }) || directUrl,
    [item?.key, item?.previewKey, item?.etag, item?.previewEtag, directUrl],
  );
  const [useDirect, setUseDirect] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setUseDirect(false);
    setFailed(false);
  }, [resolvedSrc]);

  const src = useDirect ? directUrl : resolvedSrc;
  if (!src || failed) {
    return (
      <div className={styles.thumbFallback} aria-hidden="true">
        <Sparkles className={styles.fallbackIcon} />
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      decoding="async"
      className={className}
      onError={() => {
        if (
          !useDirect &&
          directUrl &&
          directUrl !== resolvedSrc &&
          (typeof navigator === 'undefined' || navigator.onLine !== false)
        ) {
          setUseDirect(true);
        } else {
          setFailed(true);
        }
      }}
    />
  );
});

export default function YearReviewModal({
  open,
  onClose,
  initialYear,
  allowYearSwitch = false,
  onDismissSeason,
}) {
  const { lang, locale, t, tp } = useI18n();
  const { isOnline } = useOnlineStatus();
  const modalRef = useRef(null);
  const mountedRef = useRef(true);
  const yearsAbortRef = useRef(null);
  const reviewAbortRef = useRef(null);
  const reviewSeqRef = useRef(0);
  const swipeStartRef = useRef(null);
  const isOnlineRef = useRef(isOnline);
  isOnlineRef.current = isOnline;

  const [availableYears, setAvailableYears] = useState([]);
  const [activeYear, setActiveYear] = useState(() => toSafeYear(initialYear));
  const [review, setReview] = useState(null);
  const [status, setStatus] = useState('loading'); // 'loading' | 'ready' | 'empty' | 'error'
  const [slideIndex, setSlideIndex] = useState(0);
  const [yearsRetryTick, setYearsRetryTick] = useState(0);
  const [reviewRetryTick, setReviewRetryTick] = useState(0);
  const activeYearRef = useRef(activeYear);
  activeYearRef.current = activeYear;

  useDialogA11y({
    open,
    containerRef: modalRef,
    onClose,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      yearsAbortRef.current?.abort();
      reviewAbortRef.current?.abort();
    };
  }, []);

  // Load available years (when allowYearSwitch or no explicit initialYear)
  useEffect(() => {
    const explicitYear = toSafeYear(initialYear);
    if (!open) {
      yearsAbortRef.current?.abort();
      yearsAbortRef.current = null;
      setActiveYear(explicitYear);
      setSlideIndex(0);
      return undefined;
    }

    if (!allowYearSwitch && explicitYear !== null) {
      setAvailableYears([explicitYear]);
      setActiveYear(explicitYear);
      return undefined;
    }

    if (explicitYear !== null) {
      setActiveYear(explicitYear);
    }

    if (
      !isOnlineRef.current ||
      (typeof navigator !== 'undefined' && navigator.onLine === false)
    ) {
      if (explicitYear === null && activeYearRef.current === null) {
        setStatus((prev) => (prev === 'ready' ? prev : 'error'));
      }
      return undefined;
    }

    yearsAbortRef.current?.abort();
    const controller = new AbortController();
    yearsAbortRef.current = controller;

    if (explicitYear === null && activeYearRef.current === null) {
      setStatus('loading');
    }

    void fetchJsonWithTimeout(MEMORIES_YEARS_API, controller.signal)
      .then(({ unauthorized, data }) => {
        if (!mountedRef.current || controller.signal.aborted || unauthorized) {
          return;
        }
        const parsedYears = (Array.isArray(data?.years) ? data.years : [])
          .map(toSafeYear)
          .filter((y) => y !== null);
        const deduped = Array.from(new Set(parsedYears)).sort((a, b) => b - a);
        const resolved = resolveInitialReviewYear(initialYear, data);
        if (
          resolved !== null &&
          !deduped.includes(resolved) &&
          deduped.length === 0
        ) {
          setAvailableYears([resolved]);
        } else {
          setAvailableYears(deduped);
        }
        if (explicitYear === null) {
          setActiveYear((prev) => prev ?? resolved);
        }
      })
      .catch((err) => {
        if (
          !mountedRef.current ||
          (err?.name === 'AbortError' && !err?.isTimeout) ||
          controller.signal.aborted
        ) {
          return;
        }
        if (explicitYear === null && activeYearRef.current === null) {
          setStatus((prev) => (prev === 'ready' ? prev : 'error'));
        }
      });

    return () => {
      controller.abort();
    };
  }, [open, initialYear, allowYearSwitch, yearsRetryTick]);

  // Load selected year review
  useEffect(() => {
    if (!open || activeYear === null) {
      return undefined;
    }

    if (
      !isOnlineRef.current ||
      (typeof navigator !== 'undefined' && navigator.onLine === false)
    ) {
      setStatus('error');
      return undefined;
    }

    reviewAbortRef.current?.abort();
    const controller = new AbortController();
    reviewAbortRef.current = controller;
    const seq = ++reviewSeqRef.current;

    setStatus('loading');
    setSlideIndex(0);

    const params = new URLSearchParams({ year: String(activeYear) });
    void fetchJsonWithTimeout(`${YEAR_REVIEW_API}?${params}`, controller.signal)
      .then(({ unauthorized, data }) => {
        if (
          !mountedRef.current ||
          reviewSeqRef.current !== seq ||
          controller.signal.aborted ||
          unauthorized
        ) {
          return;
        }
        const normalized = normalizeYearReviewData(data);
        const nextSlides = buildYearReviewSlides(normalized);
        setReview(normalized);
        setSlideIndex(0);
        setStatus(nextSlides.length > 0 ? 'ready' : 'empty');
      })
      .catch((err) => {
        if (!mountedRef.current || reviewSeqRef.current !== seq) {
          return;
        }
        if (
          (err?.name === 'AbortError' && !err?.isTimeout) ||
          controller.signal.aborted
        ) {
          return;
        }
        setStatus('error');
      });

    return () => {
      controller.abort();
    };
  }, [open, activeYear, reviewRetryTick]);

  const handleRetry = useCallback(() => {
    if (activeYearRef.current === null) {
      setYearsRetryTick((prev) => prev + 1);
      return;
    }
    setReviewRetryTick((prev) => prev + 1);
    if (allowYearSwitch && availableYears.length === 0) {
      setYearsRetryTick((prev) => prev + 1);
    }
  }, [allowYearSwitch, availableYears.length]);

  const slides = useMemo(() => buildYearReviewSlides(review), [review]);
  const safeSlideIndex =
    slides.length > 0 ? Math.min(slideIndex, slides.length - 1) : 0;
  const activeSlide = slides[safeSlideIndex] || null;
  const isFirstSlide = safeSlideIndex <= 0;
  const isLastSlide = slides.length > 0 && safeSlideIndex >= slides.length - 1;

  const goPrev = useCallback(() => {
    setSlideIndex((prev) => Math.max(0, prev - 1));
  }, []);

  const goNext = useCallback(() => {
    setSlideIndex((prev) => {
      if (slides.length === 0) return 0;
      return Math.min(slides.length - 1, prev + 1);
    });
  }, [slides.length]);

  // Keyboard ArrowLeft / ArrowRight slide navigation
  useEffect(() => {
    if (!open || status !== 'ready' || slides.length <= 1) {
      return undefined;
    }
    const onKeyDown = (event) => {
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      ) {
        return;
      }
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        goNext();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        goPrev();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, status, slides.length, goNext, goPrev]);

  const handleStageClick = useCallback(
    (event) => {
      if (status !== 'ready' || slides.length <= 1) return;
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest('a, button, select, input, [data-no-stage-nav="1"]')
      ) {
        return;
      }
      const rect = event.currentTarget.getBoundingClientRect();
      if (!rect.width) return;
      const relX = (event.clientX - rect.left) / rect.width;
      if (relX < 0.28) {
        goPrev();
      } else if (relX > 0.72) {
        goNext();
      }
    },
    [status, slides.length, goPrev, goNext],
  );

  const handleTouchStart = useCallback((event) => {
    if (event.touches.length !== 1) return;
    const touch = event.touches[0];
    swipeStartRef.current = { x: touch.clientX, y: touch.clientY };
  }, []);

  const handleTouchEnd = useCallback(
    (event) => {
      const start = swipeStartRef.current;
      swipeStartRef.current = null;
      if (!start || event.changedTouches.length !== 1) return;
      const touch = event.changedTouches[0];
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      if (
        Math.abs(dx) >= SWIPE_THRESHOLD_PX &&
        Math.abs(dx) > Math.abs(dy) * 1.4
      ) {
        if (dx < 0) {
          goNext();
        } else {
          goPrev();
        }
      }
    },
    [goNext, goPrev],
  );

  const handleDismissSeason = useCallback(() => {
    const targetYear = activeYear ?? getSeasonalReviewYear();
    dismissYearReview(targetYear);
    onDismissSeason?.(targetYear);
    onClose?.();
  }, [activeYear, onDismissSeason, onClose]);

  if (!open || typeof document === 'undefined') {
    return null;
  }

  const displayYear = activeYear ?? getSeasonalReviewYear();
  const showYearSwitcher = allowYearSwitch && availableYears.length > 1;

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
        aria-labelledby="year-review-title"
        tabIndex={-1}
      >
        {/* Top segmented progress bar */}
        {status === 'ready' && slides.length > 0 && (
          <div
            className={styles.progressBar}
            role="tablist"
            aria-label={t('memories.yearReviewTitle', { year: displayYear })}
          >
            {slides.map((slide, idx) => {
              const isCompleted = idx < safeSlideIndex;
              const isActive = idx === safeSlideIndex;
              return (
                <button
                  key={slide.id}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  aria-label={`${idx + 1} / ${slides.length}`}
                  className={styles.progressSegmentBtn}
                  onClick={() => setSlideIndex(idx)}
                >
                  <span
                    className={`${styles.progressSegmentTrack} ${
                      isCompleted
                        ? styles.progressCompleted
                        : isActive
                          ? styles.progressActive
                          : ''
                    }`}
                  />
                </button>
              );
            })}
          </div>
        )}

        <header className={styles.header}>
          <div className={styles.headerLead}>
            <span className={styles.badgeIcon} aria-hidden="true">
              <Sparkles className={styles.iconSm} />
            </span>
            <h2 id="year-review-title" className={styles.title}>
              {t('memories.yearReviewTitle', { year: displayYear })}
            </h2>
          </div>

          <div className={styles.headerRight}>
            {showYearSwitcher && (
              <div
                className={styles.yearPills}
                role="group"
                aria-label={t('galleryList.yearFilterAria')}
              >
                {availableYears.slice(0, 6).map((yr) => (
                  <button
                    key={yr}
                    type="button"
                    className={`${styles.yearPill} ${
                      yr === activeYear ? styles.yearPillActive : ''
                    }`}
                    aria-pressed={yr === activeYear}
                    onClick={() => setActiveYear(yr)}
                  >
                    {yr}
                  </button>
                ))}
              </div>
            )}

            <button
              type="button"
              className={styles.closeBtn}
              onClick={() => onClose?.()}
              aria-label={t('memories.yearReviewClose')}
            >
              <X className={styles.iconSm} aria-hidden="true" />
            </button>
          </div>
        </header>

        <div
          className={styles.stage}
          onClick={handleStageClick}
          onTouchStart={handleTouchStart}
          onTouchEnd={handleTouchEnd}
        >
          {status === 'loading' ? (
            <div className={styles.skeletonStage} aria-hidden="true">
              <div className={styles.skeletonHero} />
              <div className={styles.skeletonRow}>
                <div className={styles.skeletonTile} />
                <div className={styles.skeletonTile} />
              </div>
            </div>
          ) : status === 'error' ? (
            <div className={styles.stateBox} role="alert">
              {!isOnline ? (
                <WifiOff className={styles.stateIcon} aria-hidden="true" />
              ) : (
                <AlertCircle className={styles.stateIcon} aria-hidden="true" />
              )}
              <p className={styles.stateText}>
                {!isOnline ? t('offline.bannerText') : t('errors.generic')}
              </p>
              <button
                type="button"
                className={styles.retryBtn}
                onClick={handleRetry}
              >
                <RefreshCw className={styles.iconXs} aria-hidden="true" />
                <span>{t('common.retry')}</span>
              </button>
            </div>
          ) : status === 'empty' || !activeSlide ? (
            <div className={styles.stateBox} role="status">
              <Sparkles className={styles.stateIcon} aria-hidden="true" />
              <p className={styles.stateText}>
                {t('memories.yearReviewEmpty')}
              </p>
            </div>
          ) : (
            <div
              key={`${displayYear}-${activeSlide.id}`}
              className={styles.slideCanvas}
            >
              {activeSlide.kind === 'intro' && (
                <div className={styles.introSlide}>
                  <div className={styles.heroCard}>
                    {activeSlide.coverSource && (
                      <div className={styles.heroBgWrap} aria-hidden="true">
                        <ResolvedThumb
                          item={activeSlide.coverSource}
                          className={styles.heroBgImg}
                        />
                        <div className={styles.heroScrim} />
                      </div>
                    )}
                    <div className={styles.heroContent}>
                      <span className={styles.slideEyebrow}>
                        {t('memories.yearReviewSlideIntro')}
                      </span>
                      <div className={styles.heroYear}>{displayYear}</div>
                      <p className={styles.heroSummary}>
                        {t('memories.yearReviewTotalMedia', {
                          photos: formatNumber(activeSlide.totals.photos, lang),
                          videos: formatNumber(activeSlide.totals.videos, lang),
                        })}
                      </p>
                    </div>
                  </div>

                  <div className={styles.statsGrid}>
                    <div className={styles.statCard}>
                      <div className={styles.statLabelRow}>
                        <ImageIcon
                          className={styles.statIcon}
                          aria-hidden="true"
                        />
                        <span className={styles.statLabel}>
                          {t('memories.yearReviewPhotosShort')}
                        </span>
                      </div>
                      <div className={styles.statValue}>
                        {formatNumber(activeSlide.totals.photos, lang)}
                      </div>
                    </div>

                    <div className={styles.statCard}>
                      <div className={styles.statLabelRow}>
                        <Film className={styles.statIcon} aria-hidden="true" />
                        <span className={styles.statLabel}>
                          {t('memories.yearReviewVideosShort')}
                        </span>
                      </div>
                      <div className={styles.statValue}>
                        {formatNumber(activeSlide.totals.videos, lang)}
                      </div>
                    </div>

                    <div className={styles.statCard}>
                      <div className={styles.statLabelRow}>
                        <FolderOpen
                          className={styles.statIcon}
                          aria-hidden="true"
                        />
                        <span className={styles.statLabel}>
                          {t('memories.yearReviewAlbumsShort')}
                        </span>
                      </div>
                      <div className={styles.statValue}>
                        {formatNumber(activeSlide.totals.albums, lang)}
                      </div>
                    </div>
                  </div>

                  {activeSlide.totals.totalViews > 0 && (
                    <div className={styles.viewsBanner}>
                      <Eye className={styles.viewsIcon} aria-hidden="true" />
                      <span>
                        {t('memories.yearReviewViewsTotal', {
                          count: formatNumber(
                            activeSlide.totals.totalViews,
                            lang,
                          ),
                        })}
                      </span>
                    </div>
                  )}

                  {activeSlide.topMonth && (
                    <div className={styles.topMonthCard}>
                      <div className={styles.topMonthLead}>
                        <Calendar
                          className={styles.topMonthIcon}
                          aria-hidden="true"
                        />
                        <div className={styles.topMonthText}>
                          <span className={styles.topMonthLabel}>
                            {t('memories.yearReviewTopMonth')}
                          </span>
                          <span className={styles.topMonthValue}>
                            {formatMonthName(
                              activeSlide.topMonth.month,
                              locale,
                            )}
                          </span>
                        </div>
                      </div>
                      {activeSlide.topMonth.count > 0 && (
                        <span className={styles.topMonthCount}>
                          {tp(
                            'memories.yearReviewFilesCount',
                            activeSlide.topMonth.count,
                            {
                              count: formatNumber(
                                activeSlide.topMonth.count,
                                lang,
                              ),
                            },
                          )}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              )}

              {activeSlide.kind === 'albums' && (
                <div className={styles.sectionSlide}>
                  <h3 className={styles.slideHeading}>
                    {t('memories.yearReviewSlideAlbums')}
                  </h3>
                  <div className={styles.albumsGrid}>
                    {activeSlide.albums.map((album) => (
                      <Link
                        key={album.folderPath}
                        to={buildAlbumRoute(album.folderPath)}
                        className={styles.albumCard}
                        onClick={() => onClose?.()}
                      >
                        <div className={styles.albumThumbWrap}>
                          <ResolvedThumb
                            item={album}
                            alt={album.title}
                            className={styles.albumThumbImg}
                          />
                          <div className={styles.albumCardOverlay}>
                            <span className={styles.albumCardTitle}>
                              {album.title}
                            </span>
                            {album.count > 0 && (
                              <span className={styles.albumCardCount}>
                                {tp(
                                  'memories.yearReviewFilesCount',
                                  album.count,
                                  {
                                    count: formatNumber(album.count, lang),
                                  },
                                )}
                              </span>
                            )}
                          </div>
                        </div>
                      </Link>
                    ))}
                  </div>
                </div>
              )}

              {activeSlide.kind === 'map' && (
                <div className={styles.sectionSlide}>
                  <div className={styles.slideHeadingRow}>
                    <h3 className={styles.slideHeading}>
                      {t('memories.yearReviewSlideMap')}
                    </h3>
                    <span className={styles.placesBadge}>
                      <MapPin className={styles.iconXxs} aria-hidden="true" />
                      <span>
                        {t('memories.yearReviewPlacesCount', {
                          count: formatNumber(activeSlide.placesCount, lang),
                        })}
                      </span>
                    </span>
                  </div>

                  <div className={styles.mapFrame} data-no-stage-nav="1">
                    <PhotoMap
                      compact
                      mode="silhouette"
                      points={activeSlide.points}
                      height={264}
                    />
                  </div>

                  {activeSlide.placeChips.length > 0 && (
                    <div className={styles.placeChips}>
                      {activeSlide.placeChips.map((place) =>
                        place.folderPath ? (
                          <Link
                            key={`${place.folderPath}-${place.label}`}
                            to={buildAlbumRoute(place.folderPath)}
                            className={styles.placeChip}
                            onClick={() => onClose?.()}
                          >
                            <MapPin
                              className={styles.iconXxs}
                              aria-hidden="true"
                            />
                            <span>{place.label}</span>
                          </Link>
                        ) : (
                          <span
                            key={place.label}
                            className={styles.placeChipStatic}
                          >
                            <MapPin
                              className={styles.iconXxs}
                              aria-hidden="true"
                            />
                            <span>{place.label}</span>
                          </span>
                        ),
                      )}
                    </div>
                  )}
                </div>
              )}

              {activeSlide.kind === 'captions' && (
                <div className={styles.sectionSlide}>
                  <div className={styles.slideHeadingRow}>
                    <h3 className={styles.slideHeading}>
                      {t('memories.yearReviewSlideCaptions')}
                    </h3>
                    <span className={styles.slideSubLabel}>
                      {t('memories.yearReviewCaptionedTitle')}
                    </span>
                  </div>

                  <div className={styles.captionsList}>
                    {activeSlide.moments.map((moment) => (
                      <Link
                        key={moment.key}
                        to={buildItemRoute(moment.folderPath, moment.key)}
                        className={styles.captionCard}
                        onClick={() => onClose?.()}
                      >
                        <div className={styles.captionThumb}>
                          <ResolvedThumb
                            item={moment}
                            alt={moment.albumTitle}
                            className={styles.captionThumbImg}
                          />
                        </div>
                        <div className={styles.captionBody}>
                          <div className={styles.captionQuoteRow}>
                            <Quote
                              className={styles.quoteIcon}
                              aria-hidden="true"
                            />
                            <p className={styles.captionText}>
                              {moment.caption}
                            </p>
                          </div>
                          <div className={styles.captionMeta}>
                            {moment.albumTitle && (
                              <span className={styles.captionAlbum}>
                                {moment.albumTitle}
                              </span>
                            )}
                            {moment.captionUpdatedBy && (
                              <span className={styles.captionAuthor}>
                                · {moment.captionUpdatedBy}
                              </span>
                            )}
                          </div>
                        </div>
                      </Link>
                    ))}
                  </div>
                </div>
              )}

              {activeSlide.kind === 'collage' && (
                <div className={styles.sectionSlide}>
                  <h3 className={styles.slideHeading}>
                    {t('memories.yearReviewSlideCollage')}
                  </h3>

                  <div className={styles.collageGrid}>
                    {activeSlide.items.map((item, idx) => (
                      <Link
                        key={item.key}
                        to={buildItemRoute(item.folderPath, item.key)}
                        className={`${styles.collageTile} ${
                          idx === 0 && activeSlide.items.length >= 5
                            ? styles.collageTileFeatured
                            : ''
                        }`}
                        onClick={() => onClose?.()}
                      >
                        <ResolvedThumb
                          item={item}
                          alt={item.albumTitle}
                          className={styles.collageImg}
                        />
                        {item.isVideo && (
                          <span
                            className={styles.videoBadge}
                            aria-hidden="true"
                          >
                            <Play
                              className={styles.videoIcon}
                              fill="currentColor"
                            />
                          </span>
                        )}
                        {item.albumTitle && (
                          <span className={styles.collageLabel}>
                            {item.albumTitle}
                          </span>
                        )}
                      </Link>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        <footer className={styles.footer}>
          <div className={styles.footerLeft}>
            {typeof onDismissSeason === 'function' && (
              <button
                type="button"
                className={styles.dismissSeasonBtn}
                onClick={handleDismissSeason}
              >
                <EyeOff className={styles.iconXs} aria-hidden="true" />
                <span>{t('memories.yearReviewDismissSeason')}</span>
              </button>
            )}
          </div>

          {status === 'ready' && slides.length > 0 && (
            <div className={styles.navControls}>
              <button
                type="button"
                className={styles.navBtn}
                onClick={goPrev}
                disabled={isFirstSlide}
                aria-label={t('memories.yearReviewPrev')}
              >
                <ChevronLeft className={styles.iconSm} aria-hidden="true" />
              </button>

              <span className={styles.slideCounter}>
                {safeSlideIndex + 1} / {slides.length}
              </span>

              {isLastSlide ? (
                <button
                  type="button"
                  className={styles.closeActionBtn}
                  onClick={() => onClose?.()}
                >
                  {t('memories.yearReviewClose')}
                </button>
              ) : (
                <button
                  type="button"
                  className={styles.navBtnPrimary}
                  onClick={goNext}
                  aria-label={t('memories.yearReviewNext')}
                >
                  <span>{t('memories.yearReviewNext')}</span>
                  <ChevronRight className={styles.iconSm} aria-hidden="true" />
                </button>
              )}
            </div>
          )}
        </footer>
      </div>
    </div>,
    document.body,
  );
}
