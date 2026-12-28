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
import { ArrowUp, Link2Off, Play, RefreshCw } from 'lucide-react';
import { useTitle } from '@/hooks/useTitle';
import { formatNumber, useI18n } from '@/i18n';
import { formatLongDate } from '@/utils/formatTime';
import { formatDuration } from '@/utils/imageFormats';
import styles from './ShareView.module.css';

const loadLightbox = () => import('@/components/Lightbox/Lightbox');
const Lightbox = lazy(loadLightbox);

const SHARE_TOKEN_RE = /^[A-Za-z0-9_-]{32,64}$/;
const SHARE_PAGE_SIZE = 120;
const LOAD_MORE_MARGIN = '1500px';
const EAGER_TILE_COUNT = 12;
const HIGH_PRIORITY_TILE_COUNT = 6;
const SKELETON_COUNT = 12;
const COLUMN_BREAKPOINTS = [
  [1200, 6],
  [980, 5],
  [760, 4],
  [0, 3],
];
const GUTTER_BREAKPOINTS = [
  [980, 7],
  [760, 5],
  [0, 3],
];

function pickByWidth(breakpoints, width) {
  for (const [minWidth, value] of breakpoints) {
    if (width >= minWidth) return value;
  }
  return breakpoints[breakpoints.length - 1][1];
}

function useColumnLayout() {
  const [layout, setLayout] = useState(() => {
    const width = typeof window !== 'undefined' ? window.innerWidth : 1024;
    return {
      columns: pickByWidth(COLUMN_BREAKPOINTS, width),
      gutter: pickByWidth(GUTTER_BREAKPOINTS, width),
    };
  });

  useEffect(() => {
    let lastWidth = window.innerWidth;
    const update = () => {
      const width = window.innerWidth;
      if (width === lastWidth) return;
      lastWidth = width;
      const columns = pickByWidth(COLUMN_BREAKPOINTS, width);
      const gutter = pickByWidth(GUTTER_BREAKPOINTS, width);
      setLayout((prev) =>
        prev.columns === columns && prev.gutter === gutter
          ? prev
          : { columns, gutter },
      );
    };
    window.addEventListener('resize', update, { passive: true });
    return () => window.removeEventListener('resize', update);
  }, []);

  return layout;
}

function buildColumns(items, columnCount) {
  const columns = Array.from({ length: columnCount }, () => []);
  const heights = new Array(columnCount).fill(0);
  items.forEach((item, index) => {
    const ratio =
      item.width > 0 && item.height > 0 ? item.height / item.width : 0.75;
    let target = 0;
    for (let c = 1; c < columnCount; c += 1) {
      if (heights[c] < heights[target]) target = c;
    }
    columns[target].push(index);
    heights[target] += ratio;
  });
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

  const [status, setStatus] = useState('loading'); // 'loading' | 'ready' | 'invalid' | 'error'
  const [album, setAlbum] = useState(null);
  const [items, setItems] = useState([]);
  const [totalCount, setTotalCount] = useState(null);
  const [allTotal, setAllTotal] = useState(null);
  const [videoTotal, setVideoTotal] = useState(null);
  const [nextOffset, setNextOffset] = useState(null);
  const [mediaFilter, setMediaFilter] = useState('all');
  const [filterLoading, setFilterLoading] = useState(false);
  const [filterError, setFilterError] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(false);
  const [retryTick, setRetryTick] = useState(0);
  const [showScrollTop, setShowScrollTop] = useState(false);

  const sentinelRef = useRef(null);
  const loadingMoreRef = useRef(false);
  const loadMoreAbortRef = useRef(null);
  const loadedTokenRef = useRef('');
  const activeTokenRef = useRef(safeToken);
  activeTokenRef.current = safeToken;
  const statusRef = useRef(status);
  statusRef.current = status;
  const mediaFilterRef = useRef(mediaFilter);
  mediaFilterRef.current = mediaFilter;
  const openedHereRef = useRef(false);

  useTitle(
    album?.title
      ? `${album.title}${album.year ? ` (${album.year})` : ''}`
      : t('shareView.defaultTitle'),
  );

  useEffect(() => {
    const tokenChanged = loadedTokenRef.current !== safeToken;
    if (tokenChanged && mediaFilter !== 'all') {
      setMediaFilter('all');
      return undefined;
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
      setVideoTotal(null);
      setNextOffset(null);
      setFilterLoading(false);
      setFilterError(false);
      setLoadMoreError(false);
      return undefined;
    }

    const controller = new AbortController();
    const isInitialLoad = tokenChanged || statusRef.current !== 'ready';
    if (isInitialLoad) {
      setStatus('loading');
      setAlbum(null);
      setItems([]);
      setTotalCount(null);
      setAllTotal(null);
      setVideoTotal(null);
      setFilterLoading(false);
    } else {
      setFilterLoading(true);
      setItems([]);
    }
    setFilterError(false);
    setLoadMoreError(false);
    setNextOffset(null);

    const params = new URLSearchParams({
      limit: String(SHARE_PAGE_SIZE),
      offset: '0',
    });
    if (mediaFilter === 'video') {
      params.set('type', 'video');
    }

    fetch(`/api/share/${encodeURIComponent(safeToken)}?${params}`, {
      credentials: 'omit',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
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
        const firstItems = Array.isArray(data.items) ? data.items : [];
        const resolvedTotal = Number.isFinite(Number(data.total))
          ? Number(data.total)
          : firstItems.length;
        setAlbum(data.album);
        setItems(firstItems);
        setTotalCount(resolvedTotal);
        if (Number.isFinite(Number(data.allTotal))) {
          setAllTotal(Number(data.allTotal));
        } else if (mediaFilter === 'all') {
          setAllTotal(resolvedTotal);
        }
        if (Number.isFinite(Number(data.videoTotal))) {
          setVideoTotal(Number(data.videoTotal));
        } else if (mediaFilter === 'video') {
          setVideoTotal(resolvedTotal);
        }
        const resolvedNext =
          data.hasMore && Number.isInteger(data.nextOffset)
            ? data.nextOffset
            : null;
        setNextOffset(resolvedNext);
        setStatus('ready');
        setFilterLoading(false);
        setFilterError(false);
        setLoadMoreError(false);
      })
      .catch((err) => {
        if (err?.name === 'AbortError' || controller.signal.aborted) return;
        if (err?.httpStatus === 404 || err?.httpStatus === 410) {
          setAlbum(null);
          setItems([]);
          setTotalCount(null);
          setAllTotal(null);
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
      !SHARE_TOKEN_RE.test(safeToken)
    ) {
      return;
    }
    const tokenSnapshot = safeToken;
    const filterSnapshot = mediaFilter;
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
      if (filterSnapshot === 'video') {
        params.set('type', 'video');
      }
      const res = await fetch(
        `/api/share/${encodeURIComponent(tokenSnapshot)}?${params}`,
        {
          credentials: 'omit',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        },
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
      const moreItems = Array.isArray(data.items) ? data.items : [];
      setItems((prev) => {
        const seen = new Set(prev.map((item) => item.key));
        return prev.concat(moreItems.filter((item) => !seen.has(item.key)));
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
      if (Number.isFinite(Number(data.videoTotal))) {
        setVideoTotal(Number(data.videoTotal));
      }
      const resolvedNext =
        data.hasMore && Number.isInteger(data.nextOffset)
          ? data.nextOffset
          : null;
      setNextOffset(resolvedNext);
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) {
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
    if (!node || nextOffset === null || filterLoading || loadMoreError) {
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
  }, [loadMore, nextOffset, mediaFilter, filterLoading, loadMoreError]);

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
  const effectiveVideoCount =
    videoTotal !== null ? videoTotal : loadedVideoCount;
  const photoCount =
    allTotal !== null && videoTotal !== null
      ? Math.max(0, allTotal - videoTotal)
      : Math.max(0, items.length - loadedVideoCount);

  useEffect(() => {
    if (
      status === 'ready' &&
      !filterLoading &&
      !filterError &&
      mediaFilter === 'video' &&
      effectiveVideoCount === 0
    ) {
      setMediaFilter('all');
    }
  }, [status, filterLoading, filterError, mediaFilter, effectiveVideoCount]);

  const visibleItems = useMemo(
    () =>
      mediaFilter === 'video' ? items.filter((item) => item?.isVideo) : items,
    [items, mediaFilter],
  );

  const { columns: columnCount, gutter } = useColumnLayout();
  const columns = useMemo(
    () => buildColumns(visibleItems, columnCount),
    [visibleItems, columnCount],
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
        nav(location.pathname, { replace: true, state: { lightbox: index } });
        return;
      }
      openedHereRef.current = true;
      nav(location.pathname, { state: { lightbox: index } });
    },
    [nav, location.pathname],
  );

  const close = useCallback(() => {
    if (openedHereRef.current) {
      openedHereRef.current = false;
      nav(-1);
    } else {
      nav(location.pathname, { replace: true, state: null });
    }
  }, [nav, location.pathname]);

  const subtitleText = useMemo(() => {
    if (!album) return '';
    const parts = [];
    if (album.year) parts.push(String(album.year));
    if (allTotal !== null && videoTotal !== null) {
      const exactPhotos = Math.max(0, allTotal - videoTotal);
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
        nextOffset !== null && totalCount !== null && totalCount > items.length;
      if (hasMorePages) {
        parts.push(
          tp('common.mediaCount', totalCount, {
            count: formatNumber(totalCount, lang),
          }),
        );
      } else {
        if (photoCount > 0) {
          parts.push(
            tp('common.photosCount', photoCount, {
              count: formatNumber(photoCount, lang),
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
    const exp = formatLongDate(album.expiresAt, lang);
    if (exp) parts.push(t('shareView.accessUntil', { date: exp }));
    return parts.join(' · ');
  }, [
    album,
    allTotal,
    videoTotal,
    nextOffset,
    totalCount,
    items.length,
    photoCount,
    effectiveVideoCount,
    lang,
    t,
    tp,
  ]);

  const lightboxTotalCount =
    mediaFilter === 'video'
      ? (videoTotal ?? totalCount ?? visibleItems.length)
      : (totalCount ?? allTotal ?? visibleItems.length);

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
          <h1 className={styles.title}>
            {status === 'loading'
              ? t('shareView.loadingAlbum')
              : album?.title || t('common.album')}
          </h1>
          {subtitleText && <p className={styles.subtitle}>{subtitleText}</p>}
        </div>

        {status === 'ready' && effectiveVideoCount > 0 && (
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
              {t('common.all')}
            </button>
            <button
              type="button"
              className={`${styles.filterChip} ${mediaFilter === 'video' ? styles.filterChipActive : ''}`}
              aria-pressed={mediaFilter === 'video'}
              onClick={() => setMediaFilter('video')}
            >
              {t('common.videosWithCount', {
                count: formatNumber(effectiveVideoCount, lang),
              })}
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
          <div className={styles.emptyState}>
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
        {nextOffset !== null && !filterLoading && !loadMoreError && (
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

      {openIndex >= 0 && status === 'ready' && !filterLoading && (
        <Suspense fallback={null}>
          <Lightbox
            startIndex={openIndex}
            items={visibleItems}
            totalCount={lightboxTotalCount}
            onClose={close}
            hasMore={nextOffset !== null}
            onNeedMore={loadMore}
            shareToken={safeToken}
            shareAllowDownload={Boolean(album?.allowDownload)}
            canEdit={false}
          />
        </Suspense>
      )}
    </main>
  );
}
