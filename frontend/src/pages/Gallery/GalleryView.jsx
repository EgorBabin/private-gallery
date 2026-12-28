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
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Play, Plus, Share2, Upload, WifiOff } from 'lucide-react';
import { sileo } from 'sileo';
import QuickUploadDrawer from '@/components/QuickUploadDrawer/QuickUploadDrawer';
import ShareModal from '@/components/ShareModal/ShareModal';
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
  invalidateGalleryFolderCache,
  isPersistentCachingAllowed,
  readGalleryFolderCache,
  writeGalleryFolderCache,
} from '@/utils/galleryCache';
import { formatDuration } from '@/utils/imageFormats';
import { notify, notifyError } from '@/utils/notifications';
import {
  clearAllOfflineCaches,
  evictOfflinePreviewKey,
  extractPreviewEtag,
  isOfflinePreviewCacheEnabled,
  isServiceWorkerControlling,
  pinAllowedS3OriginFromUrl,
  resolvePreviewSrc,
  subscribeOfflineCacheStatus,
} from '@/utils/offlinePreviewCache';
import {
  clearMemoryFolderPrefetch,
  invalidateMemoryFolderPrefetch,
  readMemoryFolderPrefetch,
  writeMemoryFolderPrefetch,
} from './galleryPrefetchMemory';
import styles from './GalleryView.module.css';

const loadLightbox = () => import('@/components/Lightbox/Lightbox');
const Lightbox = lazy(loadLightbox);

let lightboxPreloaded = false;
function preloadLightbox() {
  if (lightboxPreloaded) return;
  lightboxPreloaded = true;
  loadLightbox().catch(() => {
    lightboxPreloaded = false;
  });
}

const API = '/api/gallery';
const SET_COVER_API = '/api/gallery/set-cover';
const SOFT_DELETE_API = '/api/gallery/media-soft-delete';
const UNDO_RESTORE_RETRY_DELAYS_MS = [400, 800, 1400, 2200];
const PAGE_SIZE = 120;
const LOAD_MORE_MARGIN = '1500px';
const EAGER_TILE_COUNT = 12;
const HIGH_PRIORITY_TILE_COUNT = 6;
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
const SKELETON_COUNT = 12;

function formatUtcDateToken(isoOrDate) {
  const d = isoOrDate ? new Date(isoOrDate) : new Date();
  const safe = Number.isFinite(d.getTime()) ? d : new Date();
  const y = String(safe.getUTCFullYear()).padStart(4, '0');
  const m = String(safe.getUTCMonth() + 1).padStart(2, '0');
  const day = String(safe.getUTCDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

function buildSoftDeletedPreviewKey(
  previewKey,
  { queuedAt = null, targetKey = null } = {},
) {
  if (typeof targetKey === 'string' && targetKey.trim()) {
    return targetKey.trim();
  }
  const key = String(previewKey || '');
  const slashIdx = key.lastIndexOf('/');
  const dir = slashIdx >= 0 ? key.slice(0, slashIdx + 1) : '';
  const filename = slashIdx >= 0 ? key.slice(slashIdx + 1) : key;
  const dotIdx = filename.lastIndexOf('.');
  const base = dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
  const ext = dotIdx > 0 ? filename.slice(dotIdx) : '';
  if (/^delete_.+__(?:deleteCreated|deleteAt)_\d{8}$/.test(base)) {
    return key;
  }
  return `${dir}delete_${base}__deleteCreated_${formatUtcDateToken(queuedAt)}${ext}`;
}

function sleepMs(ms) {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function normalizeAlbumPathKey(raw) {
  return String(raw || '')
    .trim()
    .replace(/^\/+|\/+$/g, '');
}

// Сбрасываем кэшированный бейдж «новое» только после подтверждённой загрузки альбома
function clearCardNewCountInLocalCache(folderPath, expectedEpoch) {
  if (
    !isPersistentCachingAllowed() ||
    expectedEpoch !== getGalleryCacheEpoch()
  ) {
    return;
  }
  const normalized = normalizeAlbumPathKey(folderPath);
  if (!normalized) return;
  try {
    const parsed = JSON.parse(
      localStorage.getItem(GALLERY_CARDS_CACHE_KEY) || 'null',
    );
    if (!parsed || !Array.isArray(parsed.cards)) return;
    let changed = false;
    const nextCards = parsed.cards.map((card) => {
      const p = normalizeAlbumPathKey(
        card?.path || `${card?.year}/${card?.category}`,
      );
      if (p === normalized && Number(card?.newCount) > 0) {
        changed = true;
        return { ...card, newCount: 0 };
      }
      return card;
    });
    const prevRecent = Array.isArray(parsed.recentUpdates)
      ? parsed.recentUpdates
      : [];
    const nextRecent = prevRecent.filter(
      (u) => normalizeAlbumPathKey(u?.path) !== normalized,
    );
    if (nextRecent.length !== prevRecent.length) {
      changed = true;
    }
    if (!changed) return;
    localStorage.setItem(
      GALLERY_CARDS_CACHE_KEY,
      JSON.stringify({
        ...parsed,
        cards: nextCards,
        recentUpdates: nextRecent,
      }),
    );
  } catch {
    // ignore localStorage errors
  }
}

// старый формат кэша хранил все папки с протухшими ссылками
try {
  localStorage.removeItem('gallery_items_cache');
} catch {
  // localStorage недоступен
}

function pickByWidth(breakpoints, width) {
  for (const [minWidth, value] of breakpoints) {
    if (width >= minWidth) return value;
  }
  return breakpoints[breakpoints.length - 1][1];
}

function readInitialFolderCache(folderPath) {
  const mem = readMemoryFolderPrefetch(folderPath);
  if (mem) return mem;
  const disk = readGalleryFolderCache(folderPath);
  if (!disk || !Array.isArray(disk.items)) return null;
  const isOffline =
    typeof navigator !== 'undefined' && navigator.onLine === false;
  if (isOffline) return disk;
  // Онлайн не рендерим URL-less записи из localStorage до ответа сети,
  // чтобы не создавать серию 404 в SW для неокэшированных/вытесненных плиток.
  const hasSignedUrls =
    disk.items.length > 0 &&
    disk.items.every((it) => typeof it?.url === 'string' && it.url);
  return hasSignedUrls ? disk : null;
}

function isSameGalleryItem(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.key === b.key &&
    a.etag === b.etag &&
    a.url === b.url &&
    a.width === b.width &&
    a.height === b.height &&
    a.name === b.name &&
    Boolean(a.isVideo) === Boolean(b.isVideo) &&
    a.durationSec === b.durationSec &&
    a.takenAt === b.takenAt &&
    a.cameraModel === b.cameraModel &&
    a.fileSize === b.fileSize
  );
}

// Сохраняем ссылки на неизменившиеся объекты элементов, чтобы memo(GridItem)
// не перерисовывал сетку после фонового обновления из сети.
function reconcileGalleryItems(prevItems, freshItems) {
  if (!Array.isArray(freshItems)) return prevItems;
  if (!Array.isArray(prevItems) || prevItems.length === 0) return freshItems;

  const prevByKey = new Map();
  for (const item of prevItems) {
    if (item?.key) prevByKey.set(item.key, item);
  }

  const merged = freshItems.map((fresh) => {
    const prev = fresh?.key ? prevByKey.get(fresh.key) : null;
    if (prev && isSameGalleryItem(prev, fresh)) {
      return prev;
    }
    return fresh;
  });

  if (
    merged.length === prevItems.length &&
    merged.every((item, idx) => item === prevItems[idx])
  ) {
    return prevItems;
  }
  return merged;
}

// Число колонок меняется только на брейкпоинтах по ширине окна:
// изменение высоты контейнера при догрузке страниц и появление адресной
// строки на телефоне не вызывают лишних пересчётов.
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

// Раскладка по самой короткой колонке по известным пропорциям: порядок
// уже размещённых элементов не меняется при догрузке следующих страниц.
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

function hasDraggedFiles(dataTransfer) {
  if (!dataTransfer) return false;
  if (dataTransfer.types && Array.from(dataTransfer.types).includes('Files')) {
    return true;
  }
  return Boolean(dataTransfer.files && dataTransfer.files.length > 0);
}

const GridItem = memo(function GridItem({
  item,
  previewSrc,
  index,
  onOpen,
  ariaLabel,
  onlineRetryTick = 0,
}) {
  const imgRef = useRef(null);
  const [fadeState, setFadeState] = useState('pending');
  const [failedProxySrc, setFailedProxySrc] = useState('');
  const [imgFailed, setImgFailed] = useState(false);
  const hasSize = item.width > 0 && item.height > 0;
  const isVideo = Boolean(item.isVideo);
  const durationLabel =
    isVideo && Number.isFinite(Number(item.durationSec)) && item.durationSec > 0
      ? formatDuration(item.durationSec)
      : '';

  const isProxySrc =
    typeof previewSrc === 'string' && previewSrc.startsWith('/__pg_preview__');
  const directUrl = typeof item?.url === 'string' ? item.url : '';
  const useDirectFallback = Boolean(
    isProxySrc &&
      failedProxySrc === previewSrc &&
      directUrl &&
      directUrl !== previewSrc,
  );
  const activeSrc = useDirectFallback ? directUrl : previewSrc;

  useEffect(() => {
    setFailedProxySrc('');
    setImgFailed(false);
  }, [previewSrc, directUrl]);

  useEffect(() => {
    if (onlineRetryTick === 0) return;
    setFailedProxySrc('');
    setImgFailed(false);
    setFadeState((prev) =>
      prev === 'loaded' || prev === 'instant' ? prev : 'pending',
    );
  }, [onlineRetryTick]);

  useLayoutEffect(() => {
    if (imgFailed) return;
    const el = imgRef.current;
    if (el && el.complete && el.naturalWidth > 0) {
      setFadeState('instant');
    } else {
      setFadeState((prev) =>
        prev === 'loaded' || prev === 'instant' ? prev : 'pending',
      );
    }
  }, [activeSrc, imgFailed]);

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
      {activeSrc && !imgFailed && (
        <img
          ref={imgRef}
          src={activeSrc}
          width={hasSize ? item.width : undefined}
          height={hasSize ? item.height : undefined}
          loading={index < EAGER_TILE_COUNT ? 'eager' : 'lazy'}
          fetchPriority={index < HIGH_PRIORITY_TILE_COUNT ? 'high' : 'auto'}
          decoding="async"
          alt={item.name ?? ''}
          onLoad={() =>
            setFadeState((prev) => (prev === 'instant' ? prev : 'loaded'))
          }
          onError={() => {
            if (isProxySrc && failedProxySrc !== previewSrc) {
              if (item?.key) {
                void evictOfflinePreviewKey(item.key, extractPreviewEtag(item));
              }
              if (directUrl && directUrl !== previewSrc) {
                setFailedProxySrc(previewSrc);
                return;
              }
            }
            setImgFailed(true);
          }}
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

export default function GalleryView() {
  const { lang, t, tp } = useI18n();
  const { year, category } = useParams();
  const prefixKey = `${year}/${category}`;
  const location = useLocation();
  const nav = useNavigate();

  const { canEdit } = useCheckSession();
  const csrfFetch = useCsrfFetch();
  const { subscribeFolderUpdates } = useUpload();

  const [items, setItems] = useState(
    () => readInitialFolderCache(prefixKey)?.items || [],
  );
  const [cardTitle, setCardTitle] = useState(
    () => readInitialFolderCache(prefixKey)?.title || '',
  );
  const [totalCount, setTotalCount] = useState(() => {
    const cachedTotal = readInitialFolderCache(prefixKey)?.total;
    return Number.isFinite(Number(cachedTotal)) ? Number(cachedTotal) : null;
  });
  const [allTotal, setAllTotal] = useState(() => {
    const cachedTotal = readInitialFolderCache(prefixKey)?.total;
    return Number.isFinite(Number(cachedTotal)) ? Number(cachedTotal) : null;
  });
  const [videoTotal, setVideoTotal] = useState(() => {
    const cachedVideoTotal = readInitialFolderCache(prefixKey)?.videoTotal;
    return Number.isFinite(Number(cachedVideoTotal))
      ? Number(cachedVideoTotal)
      : null;
  });
  const [nextOffset, setNextOffset] = useState(
    () => readInitialFolderCache(prefixKey)?.nextOffset ?? null,
  );
  const [loaded, setLoaded] = useState(false);
  const [notFound, setNotFound] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [staleCacheError, setStaleCacheError] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(false);
  const [isOfflineMode, setIsOfflineMode] = useState(false);
  const [offlineCacheVersion, setOfflineCacheVersion] = useState(0);
  const [onlineRetryTick, setOnlineRetryTick] = useState(0);
  const [mediaFilter, setMediaFilter] = useState('all');

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [droppedFiles, setDroppedFiles] = useState(null);
  const [shareModalOpen, setShareModalOpen] = useState(false);
  const [pageDragging, setPageDragging] = useState(false);

  const loadingMoreRef = useRef(false);
  const loadMoreAbortRef = useRef(null);
  const sentinelRef = useRef(null);
  const openedHereRef = useRef(false);
  const dragDepthRef = useRef(0);
  const refreshAbortRef = useRef(null);
  const loadedPrefixRef = useRef('');
  const activePrefixRef = useRef(prefixKey);
  activePrefixRef.current = prefixKey;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const cardTitleRef = useRef(cardTitle);
  cardTitleRef.current = cardTitle;
  const videoTotalRef = useRef(videoTotal);
  videoTotalRef.current = videoTotal;
  const mediaFilterRef = useRef(mediaFilter);
  mediaFilterRef.current = mediaFilter;
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const displayTitle = cardTitle || category;
  useTitle(displayTitle ? `${displayTitle} (${year})` : `${year} ${category}`);

  useEffect(() => {
    return subscribeOfflineCacheStatus(() => {
      setOfflineCacheVersion((prev) => prev + 1);
    });
  }, []);

  // Прогреваем ленивый чанк Lightbox в простое, чтобы клик открывался мгновенно
  useEffect(() => {
    if (lightboxPreloaded) return undefined;
    if (typeof window.requestIdleCallback === 'function') {
      const idleId = window.requestIdleCallback(() => preloadLightbox(), {
        timeout: 2000,
      });
      return () => window.cancelIdleCallback?.(idleId);
    }
    const timer = window.setTimeout(() => preloadLightbox(), 1200);
    return () => window.clearTimeout(timer);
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
      loaded &&
      !loadError &&
      mediaFilter === 'video' &&
      effectiveVideoCount === 0
    ) {
      setMediaFilter('all');
    }
  }, [loaded, loadError, mediaFilter, effectiveVideoCount]);

  // Синхронизируем счётчик видео и активный фильтр с Zero-Chrome плашкой Header
  useEffect(() => {
    window.dispatchEvent(
      new CustomEvent('gallery:album-meta', {
        detail: {
          path: prefixKey,
          videoCount: effectiveVideoCount,
          mediaFilter,
        },
      }),
    );
    return () => {
      window.dispatchEvent(
        new CustomEvent('gallery:album-meta', {
          detail: { path: '', videoCount: 0, mediaFilter: 'all' },
        }),
      );
    };
  }, [prefixKey, effectiveVideoCount, mediaFilter]);

  useEffect(() => {
    const onExternalFilter = (event) => {
      const nextFilter = event?.detail?.filter === 'video' ? 'video' : 'all';
      setMediaFilter(nextFilter);
    };
    window.addEventListener('gallery:album-filter', onExternalFilter);
    return () =>
      window.removeEventListener('gallery:album-filter', onExternalFilter);
  }, []);

  const visibleItems = useMemo(
    () =>
      mediaFilter === 'video' ? items.filter((item) => item?.isVideo) : items,
    [items, mediaFilter],
  );

  // Мемоизируем вычисление previewSrc для всех видимых плиток, чтобы открытия
  // Lightbox / ShareModal / Drawer не вызывали N парсингов URL на каждый рендер
  const previewSrcByKey = useMemo(() => {
    void offlineCacheVersion;
    const map = new Map();
    for (const item of visibleItems) {
      if (item?.key) {
        map.set(item.key, resolvePreviewSrc(item));
      }
    }
    return map;
  }, [visibleItems, offlineCacheVersion]);

  const { columns: columnCount, gutter } = useColumnLayout();
  const columns = useMemo(
    () => buildColumns(visibleItems, columnCount),
    [visibleItems, columnCount],
  );

  const fetchPage = useCallback(
    async (offset, signal, limit = PAGE_SIZE, filter = 'all') => {
      const params = new URLSearchParams({
        prefix: `${prefixKey}/`,
        limit: String(limit),
        offset: String(offset),
      });
      if (filter === 'video') {
        params.set('type', 'video');
      }
      const res = await fetch(`${API}/previews?${params}`, {
        credentials: 'include',
        signal,
      });
      if (res.status === 401 || res.status === 403) {
        clearMemoryFolderPrefetch();
        invalidateSessionCache();
        invalidateAllGalleryCaches();
        void clearAllOfflineCaches();
        setItems([]);
        setCardTitle('');
        setTotalCount(null);
        setAllTotal(null);
        setVideoTotal(null);
        setNextOffset(null);
        setLoaded(false);
        setNotFound(false);
        setLoadError(false);
        setStaleCacheError(false);
        setLoadMoreError(false);
        nav('/login', { replace: true });
        return null;
      }
      if (res.status === 404) {
        const err = new Error('previews 404');
        err.httpStatus = 404;
        throw err;
      }
      if (!res.ok) {
        const err = new Error(`previews ${res.status}`);
        err.httpStatus = res.status;
        throw err;
      }
      return res.json();
    },
    [prefixKey, nav],
  );

  const refreshFirstPage = useCallback(
    async (signal, { preserveTail = false, filter = 'all' } = {}) => {
      const fetchEpoch = getGalleryCacheEpoch();
      const targetCount =
        preserveTail && itemsRef.current.length > PAGE_SIZE
          ? itemsRef.current.length
          : PAGE_SIZE;

      try {
        const collected = [];
        let pageOffset = 0;
        let next = null;
        let resolvedTitle = '';
        let resolvedTotal = 0;
        let resolvedAllTotal = null;
        let resolvedVideoTotal = null;

        while (true) {
          const remaining = Math.max(PAGE_SIZE, targetCount - collected.length);
          const pageLimit = Math.min(500, remaining);
          const data = await fetchPage(pageOffset, signal, pageLimit, filter);
          if (signal?.aborted || !data) return;

          const batch = Array.isArray(data.items) ? data.items : [];
          if (pageOffset === 0) {
            resolvedTitle = data.title || '';
            resolvedTotal = Number.isFinite(Number(data.total))
              ? Number(data.total)
              : batch.length;
            if (Number.isFinite(Number(data.allTotal))) {
              resolvedAllTotal = Number(data.allTotal);
            } else if (filter === 'all') {
              resolvedAllTotal = resolvedTotal;
            }
            if (Number.isFinite(Number(data.videoTotal))) {
              resolvedVideoTotal = Number(data.videoTotal);
            } else if (filter === 'video') {
              resolvedVideoTotal = resolvedTotal;
            }
          }
          collected.push(...batch);
          next = data.nextOffset ?? null;
          if (
            next === null ||
            batch.length === 0 ||
            collected.length >= targetCount
          ) {
            break;
          }
          pageOffset = next;
        }

        if (signal?.aborted) return;

        const firstWithUrl = collected.find(
          (it) => typeof it?.url === 'string' && it.url,
        );
        if (firstWithUrl) {
          pinAllowedS3OriginFromUrl(firstWithUrl.url);
        }

        const total = Math.max(resolvedTotal, collected.length);
        setItems((prev) => reconcileGalleryItems(prev, collected));
        setNextOffset(next);
        if (resolvedTitle) {
          setCardTitle(resolvedTitle);
        }
        setTotalCount(total);
        if (resolvedAllTotal !== null) {
          setAllTotal(Math.max(resolvedAllTotal, filter === 'all' ? total : 0));
        }
        if (resolvedVideoTotal !== null) {
          setVideoTotal(resolvedVideoTotal);
        }
        setIsOfflineMode(false);
        setNotFound(false);
        setLoadError(false);
        setStaleCacheError(false);
        setLoadMoreError(false);
        setLoaded(true);

        if (filter === 'all') {
          const firstPageItems = collected.slice(0, PAGE_SIZE);
          const firstPageNextOffset =
            collected.length > PAGE_SIZE ? PAGE_SIZE : next;
          writeMemoryFolderPrefetch(
            prefixKey,
            {
              items: firstPageItems,
              title: resolvedTitle || cardTitleRef.current,
              total,
              videoTotal: resolvedVideoTotal,
              nextOffset: firstPageNextOffset,
            },
            { expectedEpoch: fetchEpoch },
          );

          const useSwCache =
            isServiceWorkerControlling() && isOfflinePreviewCacheEnabled();
          const itemsToCache = useSwCache
            ? firstPageItems.map((item) => ({ ...item, url: null }))
            : firstPageItems;
          writeGalleryFolderCache(
            prefixKey,
            {
              items: itemsToCache,
              title: resolvedTitle || cardTitleRef.current,
              total,
              videoTotal: resolvedVideoTotal,
            },
            undefined,
            { expectedEpoch: fetchEpoch },
          );

          if (collected.length === 0 || Boolean(firstWithUrl)) {
            clearCardNewCountInLocalCache(prefixKey, fetchEpoch);
          }
        }
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) return;
        if (err?.httpStatus === 404) {
          invalidateMemoryFolderPrefetch(prefixKey);
          invalidateGalleryFolderCache(prefixKey);
          setItems([]);
          setTotalCount(0);
          setAllTotal(0);
          setVideoTotal(0);
          setNextOffset(null);
          setIsOfflineMode(false);
          setLoadError(false);
          setStaleCacheError(false);
          setNotFound(true);
          setLoaded(true);
          return;
        }
        if (err?.httpStatus) {
          setIsOfflineMode(false);
          if (itemsRef.current.length > 0) {
            setStaleCacheError(true);
            setLoadError(false);
          } else {
            setLoadError(true);
            setStaleCacheError(false);
          }
          setLoaded(true);
          return;
        }
        const isBrowserOffline =
          typeof navigator !== 'undefined' && !navigator.onLine;
        if (itemsRef.current.length === 0) {
          const fallback = readGalleryFolderCache(prefixKey);
          const fallbackItems = Array.isArray(fallback?.items)
            ? filter === 'video'
              ? fallback.items.filter((it) => it?.isVideo)
              : fallback.items
            : [];
          if (fallbackItems.length > 0) {
            setItems(fallbackItems);
            if (fallback.title) setCardTitle(fallback.title);
            if (filter === 'all' && Number.isFinite(Number(fallback.total))) {
              setTotalCount(Number(fallback.total));
              setAllTotal(Number(fallback.total));
            } else if (filter === 'video') {
              setTotalCount(fallbackItems.length);
            }
            if (Number.isFinite(Number(fallback.videoTotal))) {
              setVideoTotal(Number(fallback.videoTotal));
            }
            setIsOfflineMode(isBrowserOffline);
            setStaleCacheError(true);
            setLoadError(false);
          } else {
            if (isBrowserOffline) {
              setIsOfflineMode(true);
            }
            setLoadError(true);
            setStaleCacheError(false);
          }
        } else {
          if (isBrowserOffline) {
            setIsOfflineMode(true);
          }
          setStaleCacheError(true);
          setLoadError(false);
        }
        setLoaded(true);
      }
    },
    [fetchPage, prefixKey],
  );

  // первая страница (и переключение фильтра «Все / Видео»): показываем кэш сразу,
  // затем аккуратно сверяем со свежими данными сервера
  useEffect(() => {
    const prefixChanged = loadedPrefixRef.current !== prefixKey;
    if (prefixChanged) {
      setDrawerOpen(false);
      setShareModalOpen(false);
      setDroppedFiles(null);
      if (mediaFilter !== 'all') {
        setMediaFilter('all');
        return undefined;
      }
    }
    loadedPrefixRef.current = prefixKey;

    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
    loadingMoreRef.current = false;
    refreshAbortRef.current?.abort();

    const controller = new AbortController();
    refreshAbortRef.current = controller;

    if (mediaFilter === 'all') {
      const cached = readInitialFolderCache(prefixKey);
      setItems(cached?.items || []);
      if (prefixChanged || !cardTitleRef.current) {
        setCardTitle(cached?.title || '');
      }
      const cachedTotal = Number.isFinite(Number(cached?.total))
        ? Number(cached.total)
        : null;
      setTotalCount(cachedTotal);
      if (prefixChanged) {
        setAllTotal(cachedTotal);
        setVideoTotal(
          Number.isFinite(Number(cached?.videoTotal))
            ? Number(cached.videoTotal)
            : null,
        );
      }
      setNextOffset(cached?.nextOffset ?? null);
    } else {
      setItems([]);
      setTotalCount(videoTotalRef.current);
      setNextOffset(null);
    }

    setLoaded(false);
    setNotFound(false);
    setLoadError(false);
    setStaleCacheError(false);
    setLoadMoreError(false);
    setIsOfflineMode(false);

    void refreshFirstPage(controller.signal, {
      preserveTail: false,
      filter: mediaFilter,
    });

    const onOffline = () => {
      setIsOfflineMode(true);
    };
    const onOnline = () => {
      setOnlineRetryTick((prev) => prev + 1);
      refreshAbortRef.current?.abort();
      const onlineController = new AbortController();
      refreshAbortRef.current = onlineController;
      void refreshFirstPage(onlineController.signal, {
        preserveTail: true,
        filter: mediaFilterRef.current,
      });
    };
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);

    return () => {
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      controller.abort();
      refreshAbortRef.current?.abort();
      refreshAbortRef.current = null;
      loadMoreAbortRef.current?.abort();
      loadMoreAbortRef.current = null;
      loadingMoreRef.current = false;
    };
  }, [prefixKey, mediaFilter, refreshFirstPage]);

  // Автоматически обновляем альбом после завершения фоновой загрузки/обработки
  useEffect(() => {
    return subscribeFolderUpdates(prefixKey, () => {
      refreshAbortRef.current?.abort();
      const controller = new AbortController();
      refreshAbortRef.current = controller;
      void refreshFirstPage(controller.signal, {
        preserveTail: true,
        filter: mediaFilterRef.current,
      });
    });
  }, [prefixKey, subscribeFolderUpdates, refreshFirstPage]);

  const handleRetryLoad = useCallback(() => {
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    setLoadError(false);
    setStaleCacheError(false);
    setLoadMoreError(false);
    if (itemsRef.current.length === 0) {
      setLoaded(false);
    }
    void refreshFirstPage(controller.signal, {
      preserveTail: itemsRef.current.length > PAGE_SIZE,
      filter: mediaFilterRef.current,
    });
  }, [refreshFirstPage]);

  const loadMore = useCallback(async () => {
    if (!loaded || nextOffset === null || loadingMoreRef.current) return;
    const folderSnapshot = prefixKey;
    const filterSnapshot = mediaFilter;
    loadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;
    loadingMoreRef.current = true;
    setLoadMoreError(false);
    try {
      const data = await fetchPage(
        nextOffset,
        controller.signal,
        PAGE_SIZE,
        filterSnapshot,
      );
      if (
        !data ||
        controller.signal.aborted ||
        activePrefixRef.current !== folderSnapshot ||
        mediaFilterRef.current !== filterSnapshot
      ) {
        return;
      }
      const moreItems = Array.isArray(data.items) ? data.items : [];
      const firstMoreWithUrl = moreItems.find(
        (it) => typeof it?.url === 'string' && it.url,
      );
      if (firstMoreWithUrl) {
        pinAllowedS3OriginFromUrl(firstMoreWithUrl.url);
      }
      if (
        controller.signal.aborted ||
        activePrefixRef.current !== folderSnapshot ||
        mediaFilterRef.current !== filterSnapshot
      ) {
        return;
      }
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
      setNextOffset(data.nextOffset ?? null);
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) {
        return;
      }
      if (
        isMountedRef.current &&
        activePrefixRef.current === folderSnapshot &&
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
  }, [loaded, nextOffset, fetchPage, prefixKey, mediaFilter]);

  useEffect(() => {
    const node = sentinelRef.current;
    if (!node || nextOffset === null || loadMoreError) return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void loadMore();
      },
      { rootMargin: LOAD_MORE_MARGIN },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [loadMore, nextOffset, mediaFilter, loaded, loadMoreError]);

  // открытый лайтбокс хранится в истории: кнопка «назад» на телефоне
  // закрывает его, а не уводит со страницы. При удалении последнего элемента
  // аккуратно прижимаем индекс к соседу, а при пустом списке чистим history state.
  const rawOpenIndex = location.state?.lightbox;
  const hasOpenState = Number.isInteger(rawOpenIndex) && rawOpenIndex >= 0;
  const openIndex =
    hasOpenState && visibleItems.length > 0
      ? Math.min(rawOpenIndex, visibleItems.length - 1)
      : -1;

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

  useEffect(() => {
    if (loaded && hasOpenState && visibleItems.length === 0) {
      close();
    }
  }, [loaded, hasOpenState, visibleItems.length, close]);

  // Полноэкранный Drag-and-Drop для editor/admin прямо на странице альбома
  useEffect(() => {
    if (!canEdit || drawerOpen || shareModalOpen || openIndex >= 0) {
      dragDepthRef.current = 0;
      setPageDragging(false);
      return undefined;
    }

    const onDragEnter = (event) => {
      if (!hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
      dragDepthRef.current += 1;
      setPageDragging(true);
    };

    const onDragOver = (event) => {
      if (!hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
    };

    const onDragLeave = (event) => {
      if (dragDepthRef.current <= 0) return;
      dragDepthRef.current -= 1;
      if (dragDepthRef.current === 0 || event.relatedTarget === null) {
        dragDepthRef.current = 0;
        setPageDragging(false);
      }
    };

    const onDrop = (event) => {
      if (!hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
      dragDepthRef.current = 0;
      setPageDragging(false);

      const files = [];
      const dtItems = event.dataTransfer?.items;
      if (dtItems && dtItems.length > 0) {
        for (const dtItem of Array.from(dtItems)) {
          const entry =
            typeof dtItem.webkitGetAsEntry === 'function'
              ? dtItem.webkitGetAsEntry()
              : null;
          if (entry?.isDirectory) continue;
          if (dtItem.kind === 'file') {
            const file = dtItem.getAsFile();
            if (file) files.push(file);
          }
        }
      } else if (event.dataTransfer?.files) {
        files.push(...Array.from(event.dataTransfer.files));
      }

      if (files.length > 0) {
        setDroppedFiles(files);
        setDrawerOpen(true);
      }
    };

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [canEdit, drawerOpen, shareModalOpen, openIndex]);

  const handleSetCover = useCallback(
    async (keyOrItem) => {
      const previewKey =
        typeof keyOrItem === 'string' ? keyOrItem : keyOrItem?.key;
      if (!previewKey) return;
      try {
        const res = await csrfFetch(SET_COVER_API, {
          method: 'POST',
          body: JSON.stringify({
            path: prefixKey,
            previewKey,
          }),
        });
        await parseApiResponse(res, t('galleryView.coverUpdateError'));
        invalidateGalleryFolderCache(prefixKey);
        notify({
          status: 'success',
          title: t('galleryView.coverUpdatedTitle'),
          message: t('galleryView.coverUpdatedMessage'),
        });
      } catch (err) {
        notifyError(err, t('galleryView.coverUpdateError'));
      }
    },
    [csrfFetch, prefixKey, t],
  );

  const sendRestoreWithRetry = useCallback(
    async (folderPath, deletedKey) => {
      let lastErr = null;
      for (
        let attempt = 0;
        attempt <= UNDO_RESTORE_RETRY_DELAYS_MS.length;
        attempt += 1
      ) {
        try {
          const restoreRes = await csrfFetch(SOFT_DELETE_API, {
            method: 'POST',
            body: JSON.stringify({
              path: folderPath,
              key: deletedKey,
              action: 'restore',
            }),
          });
          if (
            (restoreRes.status === 404 || restoreRes.status === 409) &&
            attempt < UNDO_RESTORE_RETRY_DELAYS_MS.length
          ) {
            await sleepMs(UNDO_RESTORE_RETRY_DELAYS_MS[attempt]);
            continue;
          }
          return await parseApiResponse(
            restoreRes,
            t('galleryView.restoreError'),
          );
        } catch (err) {
          lastErr = err;
          if (
            (err?.httpStatus === 404 || err?.httpStatus === 409) &&
            attempt < UNDO_RESTORE_RETRY_DELAYS_MS.length
          ) {
            await sleepMs(UNDO_RESTORE_RETRY_DELAYS_MS[attempt]);
            continue;
          }
          throw err;
        }
      }
      throw lastErr || new Error(t('galleryView.restoreError'));
    },
    [csrfFetch, t],
  );

  const handleQuickSoftDelete = useCallback(
    async (itemOrKey) => {
      const key = typeof itemOrKey === 'string' ? itemOrKey : itemOrKey?.key;
      if (!key) return;

      const folderSnapshot = prefixKey;
      const currentItems = itemsRef.current;
      const snapshotItem =
        (typeof itemOrKey === 'object' && itemOrKey) ||
        currentItems.find((entry) => entry.key === key) ||
        null;
      const originalIndex = currentItems.findIndex(
        (entry) => entry.key === key,
      );

      try {
        const res = await csrfFetch(SOFT_DELETE_API, {
          method: 'POST',
          body: JSON.stringify({
            path: folderSnapshot,
            key,
            action: 'delete',
          }),
        });
        const { data } = await parseApiResponse(
          res,
          t('galleryView.trashError'),
        );
        invalidateMemoryFolderPrefetch(folderSnapshot);
        invalidateGalleryFolderCache(folderSnapshot);
        void evictOfflinePreviewKey(
          key,
          snapshotItem ? extractPreviewEtag(snapshotItem) : undefined,
        );

        const deletedKey = buildSoftDeletedPreviewKey(key, {
          queuedAt: data?.queuedAt,
          targetKey:
            data?.targetPreviewKey ||
            data?.deletedKey ||
            data?.targetKey ||
            null,
        });

        if (
          isMountedRef.current &&
          activePrefixRef.current === folderSnapshot
        ) {
          // Отменяем устаревшую догрузку, чтобы не пропустить следующий элемент после сдвига списка
          loadMoreAbortRef.current?.abort();
          loadMoreAbortRef.current = null;
          loadingMoreRef.current = false;

          const removedCount = itemsRef.current.some(
            (entry) => entry.key === key,
          )
            ? 1
            : 0;
          const latestRemaining = itemsRef.current.filter(
            (entry) => entry.key !== key,
          );
          const remainingVisibleCount =
            mediaFilterRef.current === 'video'
              ? latestRemaining.filter((entry) => entry?.isVideo).length
              : latestRemaining.length;
          if (removedCount > 0) {
            setItems((prev) => prev.filter((entry) => entry.key !== key));
            setTotalCount((prev) =>
              prev !== null ? Math.max(0, prev - removedCount) : null,
            );
            setNextOffset((prev) =>
              prev !== null ? Math.max(0, prev - removedCount) : null,
            );
          }
          setAllTotal((prev) => (prev !== null ? Math.max(0, prev - 1) : null));
          if (snapshotItem?.isVideo) {
            setVideoTotal((prev) =>
              prev !== null ? Math.max(0, prev - 1) : null,
            );
          }
          if (hasOpenStateRef.current && remainingVisibleCount === 0) {
            close();
          }
        }

        let undoClicked = false;
        const undoToastId = sileo.action({
          title: t('galleryView.trashedTitle'),
          description: t('galleryView.trashedDescription'),
          duration: 8000,
          autopilot: { expand: 0, collapse: 0 },
          button: {
            title: t('common.undo'),
            onClick: () => {
              if (undoClicked) return;
              undoClicked = true;
              sileo.dismiss(undoToastId);
              void (async () => {
                try {
                  await sendRestoreWithRetry(folderSnapshot, deletedKey);
                  invalidateMemoryFolderPrefetch(folderSnapshot);
                  invalidateGalleryFolderCache(folderSnapshot);
                  if (
                    isMountedRef.current &&
                    snapshotItem &&
                    activePrefixRef.current === folderSnapshot
                  ) {
                    loadMoreAbortRef.current?.abort();
                    loadMoreAbortRef.current = null;
                    loadingMoreRef.current = false;

                    setAllTotal((prev) => (prev !== null ? prev + 1 : null));
                    if (snapshotItem.isVideo) {
                      setVideoTotal((prev) =>
                        prev !== null ? prev + 1 : null,
                      );
                    }

                    const matchesFilter =
                      mediaFilterRef.current === 'all' ||
                      Boolean(snapshotItem.isVideo);
                    const alreadyPresent = itemsRef.current.some(
                      (entry) => entry.key === key,
                    );
                    if (matchesFilter && !alreadyPresent) {
                      setItems((prev) => {
                        if (prev.some((entry) => entry.key === key)) {
                          return prev;
                        }
                        const next = prev.slice();
                        const insertAt =
                          originalIndex >= 0 && originalIndex <= next.length
                            ? originalIndex
                            : next.length;
                        next.splice(insertAt, 0, snapshotItem);
                        return next;
                      });
                      setTotalCount((prev) =>
                        prev !== null ? prev + 1 : null,
                      );
                      setNextOffset((prev) =>
                        prev !== null ? prev + 1 : null,
                      );
                    }
                  }
                  notify({
                    status: 'success',
                    title: t('galleryView.restoredTitle'),
                    message: t('galleryView.restoredMessage'),
                  });
                } catch (restoreErr) {
                  notifyError(restoreErr, t('galleryView.restoreError'));
                }
              })();
            },
          },
        });
      } catch (err) {
        notifyError(err, t('galleryView.trashError'));
      }
    },
    [close, csrfFetch, prefixKey, sendRestoreWithRetry, t],
  );

  const subtitleText = useMemo(() => {
    const parts = [String(year)];
    if (loadError && items.length === 0) {
      return parts.join(' · ');
    }
    if (allTotal !== null && videoTotal !== null) {
      const exactPhotoTotal = Math.max(0, allTotal - videoTotal);
      if (exactPhotoTotal > 0) {
        parts.push(
          tp('common.photosCount', exactPhotoTotal, {
            count: formatNumber(exactPhotoTotal, lang),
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
      if (allTotal === 0 && loaded && !notFound) {
        parts.push(t('common.empty'));
      }
      return parts.join(' · ');
    }

    const hasMorePages =
      nextOffset !== null && totalCount !== null && totalCount > items.length;
    if (hasMorePages) {
      parts.push(
        tp('common.mediaCount', totalCount, {
          count: formatNumber(totalCount, lang),
        }),
      );
      if (effectiveVideoCount > 0) {
        parts.push(
          t('common.videoPlusCount', {
            count: formatNumber(effectiveVideoCount, lang),
          }),
        );
      }
    } else if (loaded || items.length > 0) {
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
      if (items.length === 0 && loaded && !notFound) {
        parts.push(t('common.empty'));
      }
    }
    return parts.join(' · ');
  }, [
    year,
    loadError,
    notFound,
    allTotal,
    videoTotal,
    nextOffset,
    totalCount,
    loaded,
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
  const showSkeleton = items.length === 0 && !loaded;

  return (
    <>
      <header className={styles.albumHeader}>
        <div className={styles.headerLeft}>
          <Link to="/" className={styles.backLink}>
            <ArrowLeft className={styles.iconXs} aria-hidden="true" />
            <span>{t('common.albums')}</span>
          </Link>
          <h1 className={styles.albumTitle}>{displayTitle}</h1>
          <div className={styles.subtitleRow}>
            <p className={styles.albumSubtitle}>{subtitleText}</p>
            {isOfflineMode && (
              <span className={styles.offlinePill} role="status">
                <WifiOff className={styles.offlineIcon} aria-hidden="true" />
                <span>{t('common.offlineMode')}</span>
              </span>
            )}
            {staleCacheError && visibleItems.length > 0 && (
              <span className={styles.offlinePill} role="status">
                <span>{t('galleryView.staleCacheHint')}</span>
              </span>
            )}
          </div>
        </div>

        <div className={styles.headerActions}>
          {effectiveVideoCount > 0 && (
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

          {canEdit && !notFound && (
            <div className={styles.editorActions}>
              <button
                type="button"
                className={styles.addBtn}
                onClick={() => setDrawerOpen(true)}
              >
                <Plus className={styles.iconXs} aria-hidden="true" />
                <span>{t('common.add')}</span>
              </button>
              <button
                type="button"
                className={styles.iconActionBtn}
                onClick={() => setShareModalOpen(true)}
                aria-label={t('galleryView.shareAlbumAria')}
                title={t('galleryView.shareAlbumAria')}
              >
                <Share2 className={styles.iconSm} aria-hidden="true" />
              </button>
            </div>
          )}
        </div>
      </header>

      <div className={styles.gridWrap} onPointerEnter={preloadLightbox}>
        {!showSkeleton && visibleItems.length === 0 ? (
          <div className={styles.emptyState}>
            <p className={styles.emptyText}>
              {notFound
                ? t('notFound.title')
                : loadError
                  ? t('galleryView.loadError')
                  : mediaFilter === 'video'
                    ? t('galleryView.emptyVideos')
                    : t('galleryView.emptyAll')}
            </p>
            {notFound ? (
              <Link to="/" className={styles.addBtn}>
                <ArrowLeft className={styles.iconXs} aria-hidden="true" />
                <span>{t('common.backToGallery')}</span>
              </Link>
            ) : loadError ? (
              <button
                type="button"
                className={styles.addBtn}
                onClick={handleRetryLoad}
              >
                <span>{t('common.retry')}</span>
              </button>
            ) : (
              canEdit &&
              mediaFilter === 'all' && (
                <button
                  type="button"
                  className={styles.addBtn}
                  onClick={() => setDrawerOpen(true)}
                >
                  <Plus className={styles.iconXs} aria-hidden="true" />
                  <span>{t('galleryView.addMediaBtn')}</span>
                </button>
              )
            )}
          </div>
        ) : (
          <div
            className={styles.grid}
            style={{ gap: `${gutter}px` }}
            data-cache-v={offlineCacheVersion}
          >
            {showSkeleton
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
                        <GridItem
                          key={item.key}
                          item={item}
                          previewSrc={previewSrcByKey.get(item.key) || ''}
                          index={index}
                          onOpen={open}
                          ariaLabel={`${baseLabel} ${index + 1}`}
                          onlineRetryTick={onlineRetryTick}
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
            style={{ padding: '24px 16px' }}
            role="alert"
          >
            <p className={styles.emptyText}>{t('galleryView.loadMoreError')}</p>
            <button
              type="button"
              className={styles.addBtn}
              onClick={() => void loadMore()}
            >
              <span>{t('common.retry')}</span>
            </button>
          </div>
        )}
        {nextOffset !== null && !loadMoreError && (
          <div
            ref={sentinelRef}
            className={styles.sentinel}
            aria-hidden="true"
          />
        )}
      </div>

      {pageDragging && canEdit && (
        <div className={styles.dropOverlay} aria-hidden="true">
          <div className={styles.dropOverlayBox}>
            <Upload className={styles.dropOverlayIcon} />
            <div className={styles.dropOverlayTitle}>
              {t('galleryView.dropTitle', { title: displayTitle })}
            </div>
            <div className={styles.dropOverlayHint}>
              {t('galleryView.dropHint')}
            </div>
          </div>
        </div>
      )}

      {canEdit && (
        <>
          <QuickUploadDrawer
            open={drawerOpen}
            folderPath={prefixKey}
            albumTitle={displayTitle}
            initialFiles={droppedFiles}
            onConsumeInitialFiles={() => setDroppedFiles(null)}
            onClose={() => setDrawerOpen(false)}
          />
          <ShareModal
            open={shareModalOpen}
            folderPath={prefixKey}
            albumTitle={displayTitle}
            onClose={() => setShareModalOpen(false)}
          />
        </>
      )}

      {openIndex >= 0 && (
        <Suspense fallback={null}>
          <Lightbox
            startIndex={openIndex}
            items={visibleItems}
            totalCount={lightboxTotalCount}
            onClose={close}
            hasMore={nextOffset !== null}
            onNeedMore={loadMore}
            canEdit={canEdit}
            folderPath={prefixKey}
            onSetCover={handleSetCover}
            onSoftDelete={handleQuickSoftDelete}
          />
        </Suspense>
      )}
    </>
  );
}
