import {
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import {
  ArrowUp,
  Film,
  Image as ImageIcon,
  Link2Off,
  Play,
  RefreshCw,
} from 'lucide-react';
import BrandLogo from '@/components/BrandLogo/BrandLogo';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { useTitle } from '@/hooks/useTitle';
import { formatNumber, useI18n } from '@/i18n';
import { formatLongDate } from '@/utils/formatTime';
import { getMasonryBreakpoints, useGalleryScale } from '@/utils/galleryScale';
import { formatDuration } from '@/utils/imageFormats';
import styles from './ShareView.module.css';

const loadLightbox = () => import('@/components/Lightbox/Lightbox');
const Lightbox = lazy(loadLightbox);

const SHARE_TOKEN_RE = /^[A-Za-z0-9_-]{32,64}$/;
const SHARE_PAGE_SIZE = 120;
const FETCH_TIMEOUT_MS = 8000;
const LOAD_MORE_MARGIN = '1500px';
const EAGER_TILE_COUNT = 12;
const HIGH_PRIORITY_TILE_COUNT = 6;
const SKELETON_COUNT = 12;
const LIGHTBOX_POPSTATE_EXIT_MS = 170;

function pickByWidth(breakpoints, width) {
  for (const [minWidth, value] of breakpoints) {
    if (width >= minWidth) return value;
  }
  return breakpoints[breakpoints.length - 1][1];
}

function normalizeShareFilter(raw) {
  const val = String(raw || '')
    .trim()
    .toLowerCase();
  if (val === 'photo' || val === 'video') return val;
  return 'all';
}

function filterShareItems(items, filter) {
  if (!Array.isArray(items)) return [];
  const normalized = normalizeShareFilter(filter);
  if (normalized === 'photo') {
    return items.filter((item) => item && !item.isVideo);
  }
  if (normalized === 'video') {
    return items.filter((item) => item && Boolean(item.isVideo));
  }
  return items;
}

async function fetchWithTimeout(
  url,
  options = {},
  timeoutMs = FETCH_TIMEOUT_MS,
) {
  const outerSignal = options.signal;
  const controller = new AbortController();
  let timedOut = false;

  const onOuterAbort = () => {
    controller.abort(outerSignal?.reason);
  };
  if (outerSignal) {
    if (outerSignal.aborted) {
      controller.abort(outerSignal.reason);
    } else {
      outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
  }

  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (timedOut && !outerSignal?.aborted) {
      const timeoutErr = new Error('Request timed out');
      timeoutErr.isTimeout = true;
      throw timeoutErr;
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
    if (outerSignal) {
      outerSignal.removeEventListener('abort', onOuterAbort);
    }
  }
}

function useColumnLayout() {
  const [scale] = useGalleryScale();
  const [windowWidth, setWindowWidth] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1024,
  );

  useEffect(() => {
    let lastWidth = window.innerWidth;
    const update = () => {
      const width = window.innerWidth;
      if (width === lastWidth) return;
      lastWidth = width;
      setWindowWidth(width);
    };
    window.addEventListener('resize', update, { passive: true });
    return () => window.removeEventListener('resize', update);
  }, []);

  return useMemo(() => {
    const { columns: colBp, gutters: gutterBp } = getMasonryBreakpoints(scale);
    return {
      columns: pickByWidth(colBp, windowWidth),
      gutter: pickByWidth(gutterBp, windowWidth),
    };
  }, [scale, windowWidth]);
}

function buildColumns(items, columnCount, allowTailRebalance = true) {
  const safeCols = Math.max(1, Math.floor(Number(columnCount) || 1));
  const columns = Array.from({ length: safeCols }, () => []);
  const heights = new Array(safeCols).fill(0);
  const ratios = items.map((item) => {
    const w = Number(item?.width);
    const h = Number(item?.height);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      return Math.min(2.2, Math.max(0.45, h / w));
    }
    return 0.75;
  });
  const GUTTER_UNIT = 0.04;

  for (let index = 0; index < items.length; index += 1) {
    let target = 0;
    for (let c = 1; c < safeCols; c += 1) {
      if (heights[c] < heights[target]) target = c;
    }
    if (columns[target].length > 0) {
      heights[target] += GUTTER_UNIT;
    }
    columns[target].push(index);
    heights[target] += ratios[index];
  }

  if (allowTailRebalance && safeCols > 1 && items.length > safeCols) {
    for (let pass = 0; pass < safeCols; pass += 1) {
      let tallest = 0;
      for (let c = 1; c < safeCols; c += 1) {
        if (heights[c] > heights[tallest]) tallest = c;
      }
      if (columns[tallest].length < 2) break;
      const curMax = heights[tallest];
      const tallIdx = columns[tallest][columns[tallest].length - 1];
      const tallRatio = ratios[tallIdx];

      let bestMove = null;
      let bestMax = curMax - 0.08;

      for (let c = 0; c < safeCols; c += 1) {
        if (c === tallest) continue;

        const moveTallH = heights[tallest] - tallRatio - GUTTER_UNIT;
        const moveOtherH =
          heights[c] + (columns[c].length > 0 ? GUTTER_UNIT : 0) + tallRatio;
        let candMax = Math.max(moveTallH, moveOtherH);
        for (let k = 0; k < safeCols; k += 1) {
          if (k !== tallest && k !== c && heights[k] > candMax) {
            candMax = heights[k];
          }
        }
        if (candMax < bestMax) {
          bestMax = candMax;
          bestMove = { kind: 'move', from: tallest, to: c };
        }

        if (columns[c].length >= 2) {
          const otherIdx = columns[c][columns[c].length - 1];
          const otherRatio = ratios[otherIdx];
          if (otherRatio < tallRatio) {
            const swapTallH = heights[tallest] - tallRatio + otherRatio;
            const swapOtherH = heights[c] - otherRatio + tallRatio;
            let swapMax = Math.max(swapTallH, swapOtherH);
            for (let k = 0; k < safeCols; k += 1) {
              if (k !== tallest && k !== c && heights[k] > swapMax) {
                swapMax = heights[k];
              }
            }
            if (swapMax < bestMax) {
              bestMax = swapMax;
              bestMove = { kind: 'swap', a: tallest, b: c };
            }
          }
        }
      }

      if (!bestMove) break;
      if (bestMove.kind === 'move') {
        const moved = columns[bestMove.from].pop();
        heights[bestMove.from] -= ratios[moved] + GUTTER_UNIT;
        if (columns[bestMove.to].length > 0) {
          heights[bestMove.to] += GUTTER_UNIT;
        }
        columns[bestMove.to].push(moved);
        heights[bestMove.to] += ratios[moved];
      } else {
        const idxA = columns[bestMove.a].pop();
        const idxB = columns[bestMove.b].pop();
        columns[bestMove.a].push(idxB);
        columns[bestMove.b].push(idxA);
        heights[bestMove.a] = heights[bestMove.a] - ratios[idxA] + ratios[idxB];
        heights[bestMove.b] = heights[bestMove.b] - ratios[idxB] + ratios[idxA];
      }
    }
  }

  return columns;
}

function prefersReducedMotion() {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

const ShareGridItem = memo(function ShareGridItem({
  item,
  index,
  onOpen,
  ariaLabel,
  altText,
}) {
  const imgRef = useRef(null);
  const [fadeState, setFadeState] = useState('pending');
  const hasSize = item.width > 0 && item.height > 0;
  const isVideo = Boolean(item.isVideo);
  const durationLabel =
    isVideo && Number.isFinite(Number(item.durationSec)) && item.durationSec > 0
      ? formatDuration(item.durationSec)
      : '';

  useLayoutEffect(() => {
    const el = imgRef.current;
    if (el && el.complete && el.naturalWidth > 0) {
      setFadeState('instant');
    } else {
      setFadeState('pending');
    }
  }, [item.url]);

  const fadeClass =
    fadeState === 'instant'
      ? styles.imgInstant
      : fadeState === 'loaded'
        ? styles.imgLoaded
        : styles.imgPending;

  return (
    <div
      className={styles.item}
      style={
        hasSize ? { aspectRatio: `${item.width} / ${item.height}` } : undefined
      }
      onClick={() => onOpen(index)}
      role="button"
      tabIndex={0}
      aria-label={ariaLabel}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen(index);
        }
      }}
    >
      {item.url && (
        <img
          ref={imgRef}
          src={item.url}
          width={hasSize ? item.width : undefined}
          height={hasSize ? item.height : undefined}
          loading={index < EAGER_TILE_COUNT ? 'eager' : 'lazy'}
          fetchPriority={index < HIGH_PRIORITY_TILE_COUNT ? 'high' : 'auto'}
          decoding="async"
          alt={altText}
          onLoad={() =>
            setFadeState((prev) => (prev === 'instant' ? prev : 'loaded'))
          }
          onError={() =>
            setFadeState((prev) => (prev === 'instant' ? prev : 'loaded'))
          }
          className={`${hasSize ? styles.imgFill : styles.img} ${fadeClass}`}
        />
      )}
      {isVideo && (
        <div className={styles.videoPill} aria-hidden="true">
          <Play className={styles.videoPillIcon} fill="currentColor" />
          {durationLabel && <span>{durationLabel}</span>}
        </div>
      )}
    </div>
  );
});

export default function ShareView() {
  const { lang, t, tp } = useI18n();
  const { token } = useParams();
  const safeToken = String(token || '').trim();
  const location = useLocation();
  const nav = useNavigate();
  const { isOnline } = useOnlineStatus();

  const [status, setStatus] = useState('loading'); // 'loading' | 'ready' | 'invalid' | 'error'
  const [album, setAlbum] = useState(null);
  const [items, setItems] = useState([]);
  const [totalCount, setTotalCount] = useState(null);
  const [allTotal, setAllTotal] = useState(null);
  const [photoTotal, setPhotoTotal] = useState(null);
  const [videoTotal, setVideoTotal] = useState(null);
  const [nextOffset, setNextOffset] = useState(null);
  const [mediaFilter, setMediaFilter] = useState('all');
  const [filterLoading, setFilterLoading] = useState(false);
  const [filterError, setFilterError] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(false);
  const [retryTick, setRetryTick] = useState(0);
  const [showScrollTop, setShowScrollTop] = useState(false);
  const [shareViewGrant, setShareViewGrant] = useState('');
  const [exitingLightbox, setExitingLightbox] = useState(null);

  const sentinelRef = useRef(null);
  const loadingMoreRef = useRef(false);
  const loadMoreAbortRef = useRef(null);
  const loadedTokenRef = useRef('');
  const allItemsCacheRef = useRef([]);
  const allNextOffsetCacheRef = useRef(null);
  const shareViewGrantRef = useRef('');
  const allTotalRef = useRef(null);
  allTotalRef.current = allTotal;
  const activeTokenRef = useRef(safeToken);
  activeTokenRef.current = safeToken;
  const statusRef = useRef(status);
  statusRef.current = status;
  const mediaFilterRef = useRef(mediaFilter);
  mediaFilterRef.current = mediaFilter;
  const isOnlineRef = useRef(isOnline);
  isOnlineRef.current = isOnline;
  const openedHereRef = useRef(false);
  const closedViaUiRef = useRef(false);
  const prevOpenIndexRef = useRef(-1);
  const activeLightboxIndexRef = useRef(-1);
  const lastLightboxSnapshotRef = useRef(null);
  const exitTimerRef = useRef(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (exitTimerRef.current !== null) {
        clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
    };
  }, []);

  useTitle(
    album?.title
      ? `${album.title}${album.year ? ` (${album.year})` : ''}`
      : t('shareView.defaultTitle'),
  );

  useEffect(() => {
    const onRestored = () => {
      if (statusRef.current === 'error') {
        setRetryTick((prev) => prev + 1);
      }
    };
    window.addEventListener('pg:network-restored', onRestored);
    return () => {
      window.removeEventListener('pg:network-restored', onRestored);
    };
  }, []);

  useEffect(() => {
    const tokenChanged = loadedTokenRef.current !== safeToken;
    if (tokenChanged) {
      allItemsCacheRef.current = [];
      allNextOffsetCacheRef.current = null;
      shareViewGrantRef.current = '';
      setShareViewGrant('');
      setExitingLightbox(null);
      lastLightboxSnapshotRef.current = null;
      if (exitTimerRef.current !== null) {
        clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
      if (mediaFilter !== 'all') {
        setMediaFilter('all');
        return undefined;
      }
    }
    loadedTokenRef.current = safeToken;

    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
    loadingMoreRef.current = false;

    if (!SHARE_TOKEN_RE.test(safeToken)) {
      setStatus('invalid');
      setAlbum(null);
      setItems([]);
      setTotalCount(null);
      setAllTotal(null);
      setPhotoTotal(null);
      setVideoTotal(null);
      setNextOffset(null);
      setFilterLoading(false);
      setFilterError(false);
      setLoadMoreError(false);
      return undefined;
    }

    const isInitialLoad = tokenChanged || statusRef.current !== 'ready';

    // Возврат на фильтр «Все» из «Фото»/«Видео» восстанавливаем из кэша без повторного
    // GET offset=0&type=all, чтобы не сжечь лишний просмотр у ссылок с maxViews=1.
    if (
      !isInitialLoad &&
      mediaFilter === 'all' &&
      allItemsCacheRef.current.length > 0
    ) {
      setItems(allItemsCacheRef.current);
      setTotalCount(allTotalRef.current ?? allItemsCacheRef.current.length);
      setNextOffset(allNextOffsetCacheRef.current);
      setFilterLoading(false);
      setFilterError(false);
      setLoadMoreError(false);
      return undefined;
    }

    const browserOffline =
      !isOnlineRef.current ||
      (typeof navigator !== 'undefined' && navigator.onLine === false);

    if (browserOffline) {
      if (!isInitialLoad && allItemsCacheRef.current.length > 0) {
        setItems(filterShareItems(allItemsCacheRef.current, mediaFilter));
        setFilterLoading(false);
        setFilterError(false);
        setNextOffset(null);
      } else if (isInitialLoad) {
        setStatus('error');
        setFilterLoading(false);
      }
      return undefined;
    }

    const controller = new AbortController();
    if (isInitialLoad) {
      setStatus('loading');
      setAlbum(null);
      setItems([]);
      setTotalCount(null);
      setAllTotal(null);
      setPhotoTotal(null);
      setVideoTotal(null);
      setFilterLoading(false);
    } else {
      setFilterLoading(true);
      setItems([]);
    }
    setFilterError(false);
    setLoadMoreError(false);
    setNextOffset(null);

    const normalizedFilter = normalizeShareFilter(mediaFilter);
    const params = new URLSearchParams({
      limit: String(SHARE_PAGE_SIZE),
      offset: '0',
    });
    if (normalizedFilter === 'photo' || normalizedFilter === 'video') {
      params.set('type', normalizedFilter);
    }

    const reqHeaders = { Accept: 'application/json' };
    if (shareViewGrantRef.current) {
      reqHeaders['X-Share-Grant'] = shareViewGrantRef.current;
    }

    fetchWithTimeout(
      `/api/share/${encodeURIComponent(safeToken)}?${params}`,
      {
        credentials: 'omit',
        headers: reqHeaders,
        signal: controller.signal,
      },
      FETCH_TIMEOUT_MS,
    )
      .then((res) => {
        if (!res.ok) {
          const err = new Error(`share ${res.status}`);
          err.httpStatus = res.status;
          throw err;
        }
        return res.json();
      })
      .then((data) => {
        if (controller.signal.aborted) return;
        if (!data?.album) {
          setStatus('invalid');
          setFilterLoading(false);
          return;
        }
        if (typeof data.viewGrant === 'string' && data.viewGrant.trim()) {
          const cleanGrant = data.viewGrant.trim();
          shareViewGrantRef.current = cleanGrant;
          setShareViewGrant(cleanGrant);
        }
        const firstItems = Array.isArray(data.items) ? data.items : [];
        const resolvedTotal = Number.isFinite(Number(data.total))
          ? Number(data.total)
          : firstItems.length;
        const resolvedAll = Number.isFinite(Number(data.allTotal))
          ? Number(data.allTotal)
          : normalizedFilter === 'all'
            ? resolvedTotal
            : null;
        const resolvedVideo = Number.isFinite(Number(data.videoTotal))
          ? Number(data.videoTotal)
          : normalizedFilter === 'video'
            ? resolvedTotal
            : null;
        const resolvedPhoto = Number.isFinite(Number(data.photoTotal))
          ? Number(data.photoTotal)
          : normalizedFilter === 'photo'
            ? resolvedTotal
            : resolvedAll !== null && resolvedVideo !== null
              ? Math.max(0, resolvedAll - resolvedVideo)
              : null;

        setAlbum(data.album);
        setItems(firstItems);
        if (normalizedFilter === 'all') {
          allItemsCacheRef.current = firstItems;
        }
        setTotalCount(resolvedTotal);
        if (resolvedAll !== null) setAllTotal(resolvedAll);
        if (resolvedPhoto !== null) setPhotoTotal(resolvedPhoto);
        if (resolvedVideo !== null) setVideoTotal(resolvedVideo);

        const resolvedNext =
          (data.hasMore || data.isTruncated) &&
          Number.isInteger(data.nextOffset)
            ? data.nextOffset
            : null;
        if (normalizedFilter === 'all') {
          allNextOffsetCacheRef.current = resolvedNext;
        }
        setNextOffset(resolvedNext);
        setStatus('ready');
        setFilterLoading(false);
        setFilterError(false);
        setLoadMoreError(false);
      })
      .catch((err) => {
        if (
          (err?.name === 'AbortError' && !err?.isTimeout) ||
          controller.signal.aborted
        ) {
          return;
        }
        if (err?.httpStatus === 404 || err?.httpStatus === 410) {
          setAlbum(null);
          setItems([]);
          setTotalCount(null);
          setAllTotal(null);
          setPhotoTotal(null);
          setVideoTotal(null);
          setNextOffset(null);
          setFilterLoading(false);
          setFilterError(false);
          setLoadMoreError(false);
          setStatus('invalid');
          return;
        }
        if (isInitialLoad) {
          setAlbum(null);
          setItems([]);
          setTotalCount(null);
          setAllTotal(null);
          setPhotoTotal(null);
          setVideoTotal(null);
          setNextOffset(null);
          setFilterLoading(false);
          setFilterError(false);
          setStatus('error');
        } else {
          setFilterLoading(false);
          setFilterError(true);
        }
      });

    return () => {
      controller.abort();
      loadMoreAbortRef.current?.abort();
      loadMoreAbortRef.current = null;
      loadingMoreRef.current = false;
    };
  }, [safeToken, mediaFilter, retryTick]);

  const loadMore = useCallback(async () => {
    if (
      status !== 'ready' ||
      filterLoading ||
      nextOffset === null ||
      loadingMoreRef.current ||
      !isOnlineRef.current ||
      !SHARE_TOKEN_RE.test(safeToken)
    ) {
      return;
    }
    const tokenSnapshot = safeToken;
    const filterSnapshot = normalizeShareFilter(mediaFilter);
    loadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;
    loadingMoreRef.current = true;
    setLoadMoreError(false);
    try {
      const params = new URLSearchParams({
        limit: String(SHARE_PAGE_SIZE),
        offset: String(nextOffset),
      });
      if (filterSnapshot === 'photo' || filterSnapshot === 'video') {
        params.set('type', filterSnapshot);
      }
      const reqHeaders = { Accept: 'application/json' };
      if (shareViewGrantRef.current) {
        reqHeaders['X-Share-Grant'] = shareViewGrantRef.current;
      }
      const res = await fetchWithTimeout(
        `/api/share/${encodeURIComponent(tokenSnapshot)}?${params}`,
        {
          credentials: 'omit',
          headers: reqHeaders,
          signal: controller.signal,
        },
        FETCH_TIMEOUT_MS,
      );
      if (
        controller.signal.aborted ||
        activeTokenRef.current !== tokenSnapshot ||
        mediaFilterRef.current !== filterSnapshot
      ) {
        return;
      }
      if (res.status === 404 || res.status === 410) {
        setStatus('invalid');
        return;
      }
      if (!res.ok) {
        setLoadMoreError(true);
        return;
      }
      const data = await res.json().catch(() => null);
      if (
        controller.signal.aborted ||
        activeTokenRef.current !== tokenSnapshot ||
        mediaFilterRef.current !== filterSnapshot
      ) {
        return;
      }
      if (!data) {
        setLoadMoreError(true);
        return;
      }
      if (typeof data.viewGrant === 'string' && data.viewGrant.trim()) {
        const cleanGrant = data.viewGrant.trim();
        shareViewGrantRef.current = cleanGrant;
        setShareViewGrant(cleanGrant);
      }
      const moreItems = Array.isArray(data.items) ? data.items : [];
      setItems((prev) => {
        const seen = new Set(prev.map((item) => item.key));
        const merged = prev.concat(
          moreItems.filter((item) => !seen.has(item.key)),
        );
        if (filterSnapshot === 'all') {
          allItemsCacheRef.current = merged;
        }
        return merged;
      });
      if (Number.isFinite(Number(data.total))) {
        setTotalCount(Number(data.total));
        if (filterSnapshot === 'all') {
          setAllTotal(Number(data.total));
        }
      }
      if (Number.isFinite(Number(data.allTotal))) {
        setAllTotal(Number(data.allTotal));
      }
      if (Number.isFinite(Number(data.photoTotal))) {
        setPhotoTotal(Number(data.photoTotal));
      }
      if (Number.isFinite(Number(data.videoTotal))) {
        setVideoTotal(Number(data.videoTotal));
      }
      const resolvedNext =
        (data.hasMore || data.isTruncated) && Number.isInteger(data.nextOffset)
          ? data.nextOffset
          : null;
      if (filterSnapshot === 'all') {
        allNextOffsetCacheRef.current = resolvedNext;
      }
      setNextOffset(resolvedNext);
    } catch (err) {
      if (
        (err?.name === 'AbortError' && !err?.isTimeout) ||
        controller.signal.aborted
      ) {
        return;
      }
      if (
        activeTokenRef.current === tokenSnapshot &&
        mediaFilterRef.current === filterSnapshot
      ) {
        setLoadMoreError(true);
      }
    } finally {
      if (loadMoreAbortRef.current === controller) {
        loadMoreAbortRef.current = null;
        loadingMoreRef.current = false;
      }
    }
  }, [status, filterLoading, nextOffset, safeToken, mediaFilter]);

  useEffect(() => {
    const node = sentinelRef.current;
    if (
      !node ||
      nextOffset === null ||
      filterLoading ||
      loadMoreError ||
      !isOnline
    ) {
      return undefined;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void loadMore();
      },
      { rootMargin: LOAD_MORE_MARGIN },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [
    loadMore,
    nextOffset,
    mediaFilter,
    filterLoading,
    loadMoreError,
    isOnline,
  ]);

  useEffect(() => {
    const onScroll = () => {
      setShowScrollTop(window.scrollY > window.innerHeight * 1.5);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  const loadedVideoCount = useMemo(
    () => items.reduce((sum, it) => sum + (it?.isVideo ? 1 : 0), 0),
    [items],
  );
  const loadedPhotoCount = useMemo(
    () => items.reduce((sum, it) => sum + (it && !it.isVideo ? 1 : 0), 0),
    [items],
  );
  const effectiveVideoCount =
    videoTotal !== null ? videoTotal : loadedVideoCount;
  const effectivePhotoCount =
    photoTotal !== null
      ? photoTotal
      : allTotal !== null && videoTotal !== null
        ? Math.max(0, allTotal - videoTotal)
        : loadedPhotoCount;
  const showMediaFilter = effectivePhotoCount > 0 && effectiveVideoCount > 0;

  useEffect(() => {
    if (status !== 'ready' || filterLoading || filterError) return;
    if (mediaFilter === 'video' && effectiveVideoCount === 0) {
      setMediaFilter('all');
    } else if (mediaFilter === 'photo' && effectivePhotoCount === 0) {
      setMediaFilter('all');
    }
  }, [
    status,
    filterLoading,
    filterError,
    mediaFilter,
    effectiveVideoCount,
    effectivePhotoCount,
  ]);

  const visibleItems = useMemo(
    () => filterShareItems(items, mediaFilter),
    [items, mediaFilter],
  );

  const hasMore = nextOffset !== null;
  const { columns: columnCount, gutter } = useColumnLayout();
  const columns = useMemo(
    () => buildColumns(visibleItems, columnCount, !hasMore),
    [visibleItems, columnCount, hasMore],
  );

  const rawOpenIndex = location.state?.lightbox;
  const hasOpenState = Number.isInteger(rawOpenIndex) && rawOpenIndex >= 0;
  const openIndex =
    hasOpenState && rawOpenIndex < visibleItems.length ? rawOpenIndex : -1;

  const hasOpenStateRef = useRef(hasOpenState);
  hasOpenStateRef.current = hasOpenState;

  useEffect(() => {
    if (!hasOpenState) {
      openedHereRef.current = false;
    }
  }, [hasOpenState]);

  const currentRouteUrl = `${location.pathname}${location.search}`;

  const open = useCallback(
    (index) => {
      const historyLightbox =
        typeof window !== 'undefined'
          ? (window.history.state?.usr?.lightbox ??
            window.history.state?.lightbox)
          : undefined;
      const alreadyOpen =
        hasOpenStateRef.current ||
        (Number.isInteger(historyLightbox) && historyLightbox >= 0);
      if (alreadyOpen) {
        nav(currentRouteUrl, { replace: true, state: { lightbox: index } });
        return;
      }
      openedHereRef.current = true;
      nav(currentRouteUrl, { state: { lightbox: index } });
    },
    [nav, currentRouteUrl],
  );

  const close = useCallback(() => {
    closedViaUiRef.current = true;
    if (openedHereRef.current) {
      openedHereRef.current = false;
      nav(-1);
    } else {
      nav(currentRouteUrl, { replace: true, state: null });
    }
  }, [nav, currentRouteUrl]);

  const handleLightboxSlideIndexChange = useCallback((idx) => {
    activeLightboxIndexRef.current = idx;
    if (lastLightboxSnapshotRef.current) {
      lastLightboxSnapshotRef.current = {
        ...lastLightboxSnapshotRef.current,
        startIndex: idx,
      };
    }
  }, []);

  const subtitleText = useMemo(() => {
    if (!album) return '';
    const parts = [];
    if (album.year) parts.push(String(album.year));
    if (!showMediaFilter) {
      if (allTotal !== null && videoTotal !== null) {
        const exactPhotos =
          photoTotal !== null ? photoTotal : Math.max(0, allTotal - videoTotal);
        if (exactPhotos > 0) {
          parts.push(
            tp('common.photosCount', exactPhotos, {
              count: formatNumber(exactPhotos, lang),
            }),
          );
        }
        if (videoTotal > 0) {
          parts.push(
            tp('common.videosCount', videoTotal, {
              count: formatNumber(videoTotal, lang),
            }),
          );
        }
      } else {
        const hasMorePages =
          nextOffset !== null &&
          totalCount !== null &&
          totalCount > items.length;
        if (hasMorePages) {
          parts.push(
            tp('common.mediaCount', totalCount, {
              count: formatNumber(totalCount, lang),
            }),
          );
        } else {
          if (effectivePhotoCount > 0) {
            parts.push(
              tp('common.photosCount', effectivePhotoCount, {
                count: formatNumber(effectivePhotoCount, lang),
              }),
            );
          }
          if (effectiveVideoCount > 0) {
            parts.push(
              tp('common.videosCount', effectiveVideoCount, {
                count: formatNumber(effectiveVideoCount, lang),
              }),
            );
          }
        }
      }
    }
    const exp = formatLongDate(album.expiresAt, lang);
    if (exp) parts.push(t('shareView.accessUntil', { date: exp }));
    return parts.join(' · ');
  }, [
    album,
    showMediaFilter,
    allTotal,
    photoTotal,
    videoTotal,
    nextOffset,
    totalCount,
    items.length,
    effectivePhotoCount,
    effectiveVideoCount,
    lang,
    t,
    tp,
  ]);

  const lightboxTotalCount =
    mediaFilter === 'video'
      ? (videoTotal ?? totalCount ?? visibleItems.length)
      : mediaFilter === 'photo'
        ? (photoTotal ?? totalCount ?? visibleItems.length)
        : (totalCount ?? allTotal ?? visibleItems.length);

  const lightboxOpenActive =
    openIndex >= 0 && status === 'ready' && !filterLoading;

  useLayoutEffect(() => {
    const effectiveIdx = lightboxOpenActive ? openIndex : -1;
    const prev = prevOpenIndexRef.current;
    prevOpenIndexRef.current = effectiveIdx;

    if (effectiveIdx >= 0) {
      closedViaUiRef.current = false;
      if (exitTimerRef.current !== null) {
        clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
      setExitingLightbox(null);
      const trackedIdx =
        prev >= 0 &&
        activeLightboxIndexRef.current >= 0 &&
        activeLightboxIndexRef.current < visibleItems.length
          ? activeLightboxIndexRef.current
          : effectiveIdx;
      activeLightboxIndexRef.current = trackedIdx;
      lastLightboxSnapshotRef.current = {
        startIndex: trackedIdx,
        items: visibleItems,
        totalCount: lightboxTotalCount,
      };
      return;
    }

    if (prev >= 0 && effectiveIdx < 0) {
      if (closedViaUiRef.current) {
        closedViaUiRef.current = false;
        return;
      }
      const snapshot = lastLightboxSnapshotRef.current;
      if (!prefersReducedMotion() && snapshot?.items?.length > 0) {
        setExitingLightbox(snapshot);
        if (exitTimerRef.current !== null) {
          clearTimeout(exitTimerRef.current);
        }
        exitTimerRef.current = window.setTimeout(() => {
          exitTimerRef.current = null;
          if (isMountedRef.current) {
            setExitingLightbox(null);
          }
        }, LIGHTBOX_POPSTATE_EXIT_MS);
      }
    }
  }, [lightboxOpenActive, openIndex, visibleItems, lightboxTotalCount]);

  const isPopstateClosingTransition =
    !lightboxOpenActive &&
    prevOpenIndexRef.current >= 0 &&
    !closedViaUiRef.current &&
    !prefersReducedMotion() &&
    Boolean(lastLightboxSnapshotRef.current?.items?.length);

  const activeExitingSnapshot = !lightboxOpenActive
    ? exitingLightbox ||
      (isPopstateClosingTransition ? lastLightboxSnapshotRef.current : null)
    : null;

  const isPopstateExiting =
    !lightboxOpenActive && Boolean(activeExitingSnapshot);
  const showLightbox = lightboxOpenActive || isPopstateExiting;

  const lightboxRenderItems = isPopstateExiting
    ? activeExitingSnapshot.items
    : visibleItems;
  const lightboxRenderStartIndex = isPopstateExiting
    ? activeExitingSnapshot.startIndex
    : openIndex;
  const lightboxRenderTotalCount = isPopstateExiting
    ? activeExitingSnapshot.totalCount
    : lightboxTotalCount;

  const handleLightboxClose = useCallback(() => {
    if (!lightboxOpenActive) {
      setExitingLightbox(null);
      return;
    }
    close();
  }, [lightboxOpenActive, close]);

  const openVideoLabel = t('shareView.openVideoAria');
  const openImageLabel = t('shareView.openImageAria');

  const retryButtonStyle = {
    height: '36px',
    padding: '0 16px',
    fontSize: '13px',
    border: '1px solid var(--accent-1)',
  };

  if (status === 'invalid') {
    return (
      <main className={styles.invalidPage}>
        <section className={styles.invalidCard} aria-labelledby="share-expired">
          <div className={styles.invalidIconWrap} aria-hidden="true">
            <Link2Off className={styles.invalidIcon} />
          </div>
          <h1 id="share-expired" className={styles.invalidTitle}>
            {t('shareView.invalidTitle')}
          </h1>
          <p className={styles.invalidSubtitle}>
            {t('shareView.invalidSubtitle')}
          </p>
        </section>
      </main>
    );
  }

  if (status === 'error') {
    return (
      <main className={styles.invalidPage}>
        <section
          className={styles.invalidCard}
          aria-labelledby="share-load-error"
          role="alert"
        >
          <div className={styles.invalidIconWrap} aria-hidden="true">
            <RefreshCw className={styles.invalidIcon} />
          </div>
          <h1 id="share-load-error" className={styles.invalidTitle}>
            {t('common.toastError')}
          </h1>
          <p className={styles.invalidSubtitle}>{t('shareView.loadError')}</p>
          <button
            type="button"
            className={`${styles.filterChip} ${styles.filterChipActive}`}
            style={retryButtonStyle}
            onClick={() => setRetryTick((prev) => prev + 1)}
          >
            {t('common.retry')}
          </button>
        </section>
      </main>
    );
  }

  const showGridSkeleton = status === 'loading' || filterLoading;

  return (
    <main className={styles.page}>
      <header className={styles.header}>
        <div className={styles.headerLeft}>
          <div className={styles.titleRow}>
            <BrandLogo size={24} decorative />
            <h1 className={styles.title}>
              {status === 'loading'
                ? t('shareView.loadingAlbum')
                : album?.title || t('common.album')}
            </h1>
          </div>
          {subtitleText && <p className={styles.subtitle}>{subtitleText}</p>}
        </div>

        {status === 'ready' && showMediaFilter && (
          <div
            className={styles.filterGroup}
            role="group"
            aria-label={t('header.mediaFilterAria')}
          >
            <button
              type="button"
              className={`${styles.filterChip} ${mediaFilter === 'all' ? styles.filterChipActive : ''}`}
              aria-pressed={mediaFilter === 'all'}
              onClick={() => setMediaFilter('all')}
            >
              {t('album.filterAllShort')}
            </button>
            <button
              type="button"
              className={`${styles.filterChip} ${mediaFilter === 'photo' ? styles.filterChipActive : ''}`}
              aria-pressed={mediaFilter === 'photo'}
              aria-label={t('gallery.filterPhotosCount', {
                count: formatNumber(effectivePhotoCount, lang),
              })}
              title={t('gallery.filterPhotosCount', {
                count: formatNumber(effectivePhotoCount, lang),
              })}
              onClick={() => setMediaFilter('photo')}
            >
              <ImageIcon className={styles.filterIcon} aria-hidden="true" />
              <span className={styles.filterLabelText}>
                {t('galleryView.filterPhotosShort')}
              </span>
              <span className={styles.filterCount}>
                {formatNumber(effectivePhotoCount, lang)}
              </span>
            </button>
            <button
              type="button"
              className={`${styles.filterChip} ${mediaFilter === 'video' ? styles.filterChipActive : ''}`}
              aria-pressed={mediaFilter === 'video'}
              aria-label={t('common.videosWithCount', {
                count: formatNumber(effectiveVideoCount, lang),
              })}
              title={t('common.videosWithCount', {
                count: formatNumber(effectiveVideoCount, lang),
              })}
              onClick={() => setMediaFilter('video')}
            >
              <Film className={styles.filterIcon} aria-hidden="true" />
              <span className={styles.filterLabelText}>
                {t('galleryView.filterVideosShort')}
              </span>
              <span className={styles.filterCount}>
                {formatNumber(effectiveVideoCount, lang)}
              </span>
            </button>
          </div>
        )}
      </header>

      <div className={styles.gridWrap}>
        {status === 'ready' && !filterLoading && filterError ? (
          <div
            className={styles.emptyState}
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: '14px',
            }}
            role="alert"
          >
            <p style={{ margin: 0 }}>{t('shareView.loadError')}</p>
            <button
              type="button"
              className={`${styles.filterChip} ${styles.filterChipActive}`}
              style={retryButtonStyle}
              onClick={() => setRetryTick((prev) => prev + 1)}
            >
              {t('common.retry')}
            </button>
          </div>
        ) : status === 'ready' &&
          !filterLoading &&
          visibleItems.length === 0 ? (
          <div className={styles.emptyState} role="status" aria-live="polite">
            {mediaFilter === 'video'
              ? t('galleryView.emptyVideos')
              : t('shareView.emptyAlbum')}
          </div>
        ) : (
          <div className={styles.grid} style={{ gap: `${gutter}px` }}>
            {showGridSkeleton
              ? Array.from({ length: columnCount }, (_, c) => (
                  <div
                    key={c}
                    className={styles.column}
                    style={{ gap: `${gutter}px` }}
                  >
                    {Array.from(
                      { length: Math.ceil(SKELETON_COUNT / columnCount) },
                      (_, i) => (
                        <div
                          key={i}
                          className={`${styles.item} ${styles.skeleton}`}
                          aria-hidden="true"
                        />
                      ),
                    )}
                  </div>
                ))
              : columns.map((indexes, c) => (
                  <div
                    key={c}
                    className={styles.column}
                    style={{ gap: `${gutter}px` }}
                  >
                    {indexes.map((index) => {
                      const item = visibleItems[index];
                      const baseLabel = item.isVideo
                        ? openVideoLabel
                        : openImageLabel;
                      return (
                        <ShareGridItem
                          key={item.key}
                          item={item}
                          index={index}
                          onOpen={open}
                          ariaLabel={`${baseLabel} ${index + 1}`}
                          altText={baseLabel}
                        />
                      );
                    })}
                  </div>
                ))}
          </div>
        )}
        {loadMoreError && nextOffset !== null && (
          <div
            className={styles.emptyState}
            style={{
              padding: '24px 16px',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: '12px',
            }}
            role="alert"
          >
            <p style={{ margin: 0 }}>{t('galleryView.loadMoreError')}</p>
            <button
              type="button"
              className={`${styles.filterChip} ${styles.filterChipActive}`}
              style={retryButtonStyle}
              onClick={() => void loadMore()}
            >
              {t('common.retry')}
            </button>
          </div>
        )}
        {nextOffset !== null &&
          !filterLoading &&
          !loadMoreError &&
          isOnline && (
            <div
              ref={sentinelRef}
              className={styles.sentinel}
              aria-hidden="true"
            />
          )}
      </div>

      {showScrollTop && (
        <button
          type="button"
          className={styles.scrollTopFab}
          onClick={() =>
            window.scrollTo({
              top: 0,
              behavior: prefersReducedMotion() ? 'auto' : 'smooth',
            })
          }
          aria-label={t('header.scrollTop')}
          title={t('header.scrollTop')}
        >
          <ArrowUp className={styles.fabIcon} aria-hidden="true" />
        </button>
      )}

      {showLightbox && (
        <Suspense fallback={null}>
          <Lightbox
            startIndex={lightboxRenderStartIndex}
            items={lightboxRenderItems}
            totalCount={lightboxRenderTotalCount}
            onClose={handleLightboxClose}
            hasMore={!isPopstateExiting && nextOffset !== null}
            onNeedMore={isPopstateExiting ? undefined : loadMore}
            shareToken={safeToken}
            shareAllowDownload={Boolean(album?.allowDownload)}
            shareViewGrant={shareViewGrant}
            albumTitle={album?.title || ''}
            canEdit={false}
            onSlideIndexChange={handleLightboxSlideIndexChange}
            exiting={isPopstateExiting}
            pauseKeyboard={isPopstateExiting}
          />
        </Suspense>
      )}
    </main>
  );
}
