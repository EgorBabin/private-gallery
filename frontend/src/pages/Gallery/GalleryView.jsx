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
import {
  ArrowLeft,
  ChevronRight,
  Film,
  Image as ImageIcon,
  MapPin,
  Play,
  Plus,
  Share2,
  Upload,
  WifiOff,
} from 'lucide-react';
import { sileo } from 'sileo';
import AccountMenu from '@/components/AccountMenu/AccountMenu';
import BrandLogo from '@/components/BrandLogo/BrandLogo';
import ShareModal from '@/components/ShareModal/ShareModal';
import NotFound from '@/pages/404/404';
import { useUpload } from '@/context/UploadContext';
import {
  invalidateSessionCache,
  useCheckSession,
} from '@/hooks/useCheckSession';
import { useCsrfFetch } from '@/hooks/useCsrfFetch';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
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
import { getMasonryBreakpoints, useGalleryScale } from '@/utils/galleryScale';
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
const PhotoMap = lazy(() => import('@/components/PhotoMap/PhotoMap'));
const PhotoMapModal = lazy(() => import('@/components/PhotoMap/PhotoMapModal'));

let lightboxPreloaded = false;
function preloadLightbox() {
  if (lightboxPreloaded) return;
  lightboxPreloaded = true;
  loadLightbox().catch(() => {
    lightboxPreloaded = false;
  });
}

const API = '/api/gallery';
const MAP_API = '/api/gallery/map';
const SET_COVER_API = '/api/gallery/set-cover';
const SOFT_DELETE_API = '/api/gallery/media-soft-delete';
const UNDO_RESTORE_RETRY_DELAYS_MS = [400, 800, 1400, 2200];
const PAGE_SIZE = 120;
const OFFLINE_CACHE_MAX_ITEMS = 300;
const FETCH_TIMEOUT_MS = 8000;
const LOAD_MORE_MARGIN = '1500px';
const EAGER_TILE_COUNT = 12;
const HIGH_PRIORITY_TILE_COUNT = 6;
const SKELETON_COUNT = 12;
const LIGHTBOX_POPSTATE_EXIT_MS = 170;

// === PURE HELPERS START ===
function normalizeMediaFilter(raw) {
  const val = String(raw || '')
    .trim()
    .toLowerCase();
  if (val === 'photo' || val === 'video') return val;
  return 'all';
}

function filterMediaItems(items, filter) {
  if (!Array.isArray(items)) return [];
  const normalized = normalizeMediaFilter(filter);
  if (normalized === 'photo') {
    return items.filter((item) => item && !item.isVideo);
  }
  if (normalized === 'video') {
    return items.filter((item) => item && Boolean(item.isVideo));
  }
  return items;
}

function shouldShowMediaFilter({ photoCount = 0, videoCount = 0 } = {}) {
  return Number(photoCount) > 0 && Number(videoCount) > 0;
}

function extractDeepLinkItemKey(search) {
  if (!search) return '';
  try {
    const params = new URLSearchParams(search);
    return String(params.get('item') || '').trim();
  } catch {
    return '';
  }
}

function findItemIndexByKey(items, targetKey) {
  if (!Array.isArray(items) || !targetKey) return -1;
  const clean = String(targetKey).trim().replace(/^\/+/, '');
  if (!clean) return -1;
  const withPreview = clean.startsWith('preview/') ? clean : `preview/${clean}`;
  return items.findIndex(
    (item) =>
      item?.key === clean ||
      item?.key === withPreview ||
      (typeof item?.key === 'string' && item.key.replace(/^\/+/, '') === clean),
  );
}

function buildRouteWithSearch(pathname, search) {
  return `${pathname || '/'}${search || ''}`;
}

function isValidGeoCoords(lat, lon) {
  if (
    lat === null ||
    lat === undefined ||
    lat === '' ||
    lon === null ||
    lon === undefined ||
    lon === ''
  ) {
    return false;
  }
  const la = Number(lat);
  const lo = Number(lon);
  if (!Number.isFinite(la) || !Number.isFinite(lo)) return false;
  if (la < -90 || la > 90 || lo < -180 || lo > 180) return false;
  if (Math.abs(la) < 1e-6 && Math.abs(lo) < 1e-6) return false;
  return true;
}

function normalizeAlbumMapData(rawMap) {
  if (!rawMap || typeof rawMap !== 'object') return null;
  const hasManualPin = isValidGeoCoords(rawMap.lat, rawMap.lon);
  const cleanLabel =
    typeof rawMap.label === 'string' && rawMap.label.trim()
      ? rawMap.label.trim()
      : null;
  return {
    enabled: rawMap.enabled !== false,
    lat: hasManualPin ? Number(rawMap.lat) : null,
    lon: hasManualPin ? Number(rawMap.lon) : null,
    label: cleanLabel,
    geoCount: Math.max(0, Math.floor(Number(rawMap.geoCount) || 0)),
  };
}

function resolveAlbumMapState({
  albumMap = null,
  items = [],
  extraGeoItems = null,
  folderPath = '',
  albumTitle = '',
} = {}) {
  const normalizedMap = normalizeAlbumMapData(albumMap);
  if (normalizedMap && normalizedMap.enabled === false) {
    return {
      visible: false,
      hasManualPin: false,
      geoCount: 0,
      points: [],
    };
  }

  const sourceList =
    Array.isArray(extraGeoItems) && extraGeoItems.length > 0
      ? extraGeoItems
      : Array.isArray(items)
        ? items
        : [];
  const points = [];
  const seenKeys = new Set();
  for (const item of sourceList) {
    if (!item || !isValidGeoCoords(item.latitude, item.longitude)) continue;
    const key = String(item.key || '');
    if (key && seenKeys.has(key)) continue;
    if (key) seenKeys.add(key);
    points.push({
      key,
      etag: item.etag || undefined,
      url: item.url || undefined,
      folderPath: item.folderPath || folderPath,
      albumTitle: item.albumTitle || albumTitle,
      isVideo: Boolean(item.isVideo),
      takenAt: item.takenAt || null,
      latitude: Number(item.latitude),
      longitude: Number(item.longitude),
    });
  }

  const hasManualPin = Boolean(
    normalizedMap && isValidGeoCoords(normalizedMap.lat, normalizedMap.lon),
  );
  const geoCount = Math.max(points.length, normalizedMap?.geoCount || 0);
  const visible =
    normalizedMap?.enabled !== false && (hasManualPin || geoCount > 0);

  if (visible && points.length === 0 && hasManualPin) {
    const coverItem =
      Array.isArray(items) && items.length > 0 ? items[0] : null;
    points.push({
      previewKey: coverItem?.key || undefined,
      previewEtag: coverItem?.etag || undefined,
      url: coverItem?.url || undefined,
      folderPath,
      albumTitle,
      latitude: normalizedMap.lat,
      longitude: normalizedMap.lon,
      label: normalizedMap.label || albumTitle || '',
      count: Math.max(1, geoCount),
      isAlbumPin: true,
    });
  }

  return {
    visible,
    hasManualPin,
    geoCount,
    points,
  };
}

function patchGalleryItemFields(items, targetKey, patch) {
  if (!Array.isArray(items) || !targetKey || !patch) return items;
  let changed = false;
  const next = items.map((entry) => {
    if (!entry || entry.key !== targetKey) return entry;
    let entryChanged = false;
    for (const [k, v] of Object.entries(patch)) {
      if (entry[k] !== v) {
        entryChanged = true;
        break;
      }
    }
    if (!entryChanged) return entry;
    changed = true;
    return { ...entry, ...patch };
  });
  return changed ? next : items;
}

function buildAlbumSubtitleText({
  year,
  showMediaFilter = false,
  loadError = false,
  notFound = false,
  loaded = false,
  allTotal = null,
  photoTotal = null,
  videoTotal = null,
  nextOffset = null,
  totalCount = null,
  itemsLength = 0,
  effectivePhotoCount = 0,
  effectiveVideoCount = 0,
  lang = 'ru',
  t,
  tp,
}) {
  const parts = [String(year)];
  if ((loadError && itemsLength === 0) || showMediaFilter) {
    return parts.join(' · ');
  }
  if (allTotal !== null && videoTotal !== null) {
    const exactPhotoTotal =
      photoTotal !== null ? photoTotal : Math.max(0, allTotal - videoTotal);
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
    nextOffset !== null && totalCount !== null && totalCount > itemsLength;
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
  } else if (loaded || itemsLength > 0) {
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
    if (itemsLength === 0 && loaded && !notFound) {
      parts.push(t('common.empty'));
    }
  }
  return parts.join(' · ');
}
// === PURE HELPERS END ===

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

// SWR: отдаём кэш альбома сразу при монтировании (и офлайн, и на медленной сети/lie-fi),
// пока фоновый сетевой запрос обновляет список.
function readInitialFolderCache(folderPath) {
  const mem = readMemoryFolderPrefetch(folderPath);
  if (mem) return mem;
  const disk = readGalleryFolderCache(folderPath);
  if (!disk || !Array.isArray(disk.items) || disk.items.length === 0) {
    return null;
  }
  const isOffline =
    typeof navigator !== 'undefined' && navigator.onLine === false;
  if (isOffline) return disk;
  if (isServiceWorkerControlling() && isOfflinePreviewCacheEnabled()) {
    return disk;
  }
  const hasSignedUrls = disk.items.every(
    (it) => typeof it?.url === 'string' && it.url,
  );
  return hasSignedUrls ? disk : null;
}

function prefersReducedMotion() {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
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
    a.fileSize === b.fileSize &&
    a.uploadedAt === b.uploadedAt &&
    a.uploaderName === b.uploaderName &&
    a.latitude === b.latitude &&
    a.longitude === b.longitude &&
    (a.caption ?? null) === (b.caption ?? null) &&
    (a.captionUpdatedBy ?? null) === (b.captionUpdatedBy ?? null) &&
    Number(a.viewsCount || 0) === Number(b.viewsCount || 0)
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

// Раскладка по самой короткой колонке по оценке высоты (height / width + gutter)
// с финальной балансировкой хвоста, чтобы портретные/альбомные кадры ровно
// распределялись по колонкам на широких экранах без нависающего «хвоста».
function buildColumns(items, columnCount) {
  const tailOpt = arguments[2];
  const allowTailRebalance =
    typeof tailOpt === 'object' && tailOpt !== null
      ? tailOpt.allowTailRebalance !== false
      : tailOpt !== false;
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

  // Выравниваем нижний край (только последние элементы колонок с >= 2 карточками,
  // чтобы верхний ряд всегда оставался в естественном порядке, и только когда весь альбом загружен).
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

        // Вариант 1: перенести последний элемент самой высокой колонки в другую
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

        // Вариант 2: обменять последние элементы двух колонок (>= 2 в обеих)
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
  isOnline,
  notCachedLabel,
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

  const showOfflinePlaceholder = (!activeSrc || imgFailed) && !isOnline;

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
            const browserOnline =
              typeof navigator === 'undefined' || navigator.onLine !== false;
            if (isProxySrc && failedProxySrc !== previewSrc) {
              // Никогда не вытесняем кэш превью, когда устройство офлайн
              if (browserOnline && isOnline && item?.key) {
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
      {showOfflinePlaceholder && (
        <div className={styles.offlineTilePlaceholder} aria-hidden="true">
          <WifiOff className={styles.offlineTileIcon} />
          <span>{notCachedLabel}</span>
        </div>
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

  const { canEdit, isAdmin, user } = useCheckSession();
  const { isOnline } = useOnlineStatus();
  const csrfFetch = useCsrfFetch();
  const { subscribeFolderUpdates, stashPendingEditorFiles } = useUpload();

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
  const [photoTotal, setPhotoTotal] = useState(() => {
    const cached = readInitialFolderCache(prefixKey);
    if (Number.isFinite(Number(cached?.photoTotal))) {
      return Number(cached.photoTotal);
    }
    if (
      Number.isFinite(Number(cached?.total)) &&
      Number.isFinite(Number(cached?.videoTotal))
    ) {
      return Math.max(0, Number(cached.total) - Number(cached.videoTotal));
    }
    return null;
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
  const [albumMap, setAlbumMap] = useState(() =>
    normalizeAlbumMapData(readInitialFolderCache(prefixKey)?.map ?? null),
  );
  const [mapConfig, setMapConfig] = useState(
    () => readInitialFolderCache(prefixKey)?.mapConfig ?? null,
  );
  const [albumMapExtraItems, setAlbumMapExtraItems] = useState(null);
  const [mapModalOpen, setMapModalOpen] = useState(false);
  const [pendingMapItemKey, setPendingMapItemKey] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [notFound, setNotFound] = useState(false);
  const [accessDenied, setAccessDenied] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(false);
  const [offlineCacheVersion, setOfflineCacheVersion] = useState(0);
  const [onlineRetryTick, setOnlineRetryTick] = useState(0);
  const [mediaFilter, setMediaFilter] = useState('all');

  const [shareModalOpen, setShareModalOpen] = useState(false);
  const [shareTargetItem, setShareTargetItem] = useState(null);
  const [pageDragging, setPageDragging] = useState(false);
  const [exitingLightbox, setExitingLightbox] = useState(null);

  const loadingMoreRef = useRef(false);
  const loadMoreAbortRef = useRef(null);
  const sentinelRef = useRef(null);
  const openedHereRef = useRef(false);
  const closedViaUiRef = useRef(false);
  const prevOpenIndexRef = useRef(-1);
  const activeLightboxIndexRef = useRef(-1);
  const lastLightboxSnapshotRef = useRef(null);
  const exitTimerRef = useRef(null);
  const dragDepthRef = useRef(0);
  const refreshAbortRef = useRef(null);
  const deletingKeysRef = useRef(new Set());
  const [loadedPrefix, setLoadedPrefix] = useState(prefixKey);
  const loadedPrefixRef = useRef(loadedPrefix);
  loadedPrefixRef.current = loadedPrefix;
  const startedPrefixRef = useRef('');
  const deepLinkHandledKeyRef = useRef('');
  const allLoadedItemsRef = useRef(
    readInitialFolderCache(prefixKey)?.items || [],
  );
  const activePrefixRef = useRef(prefixKey);
  activePrefixRef.current = prefixKey;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const cardTitleRef = useRef(cardTitle);
  cardTitleRef.current = cardTitle;
  const photoTotalRef = useRef(photoTotal);
  photoTotalRef.current = photoTotal;
  const videoTotalRef = useRef(videoTotal);
  videoTotalRef.current = videoTotal;
  const mediaFilterRef = useRef(mediaFilter);
  mediaFilterRef.current = mediaFilter;
  const isOnlineRef = useRef(isOnline);
  isOnlineRef.current = isOnline;
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      refreshAbortRef.current?.abort();
      refreshAbortRef.current = null;
      loadMoreAbortRef.current?.abort();
      loadMoreAbortRef.current = null;
      loadingMoreRef.current = false;
      if (exitTimerRef.current !== null) {
        clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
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
  const effectiveAllCount =
    allTotal !== null
      ? allTotal
      : effectivePhotoCount + effectiveVideoCount || items.length;
  const showMediaFilter = shouldShowMediaFilter({
    photoCount: effectivePhotoCount,
    videoCount: effectiveVideoCount,
  });

  useEffect(() => {
    if (!loaded || loadError) return;
    if (mediaFilter === 'video' && effectiveVideoCount === 0) {
      setMediaFilter('all');
    } else if (mediaFilter === 'photo' && effectivePhotoCount === 0) {
      setMediaFilter('all');
    }
  }, [
    loaded,
    loadError,
    mediaFilter,
    effectiveVideoCount,
    effectivePhotoCount,
  ]);

  // Синхронизируем счётчики фото/видео и активный 3-way фильтр с Header
  useEffect(() => {
    window.dispatchEvent(
      new CustomEvent('gallery:album-meta', {
        detail: {
          path: prefixKey,
          photoTotal: effectivePhotoCount,
          videoTotal: effectiveVideoCount,
          allTotal: effectiveAllCount,
          videoCount: effectiveVideoCount,
          mediaFilter,
        },
      }),
    );
    return () => {
      window.dispatchEvent(
        new CustomEvent('gallery:album-meta', {
          detail: {
            path: '',
            photoTotal: 0,
            videoTotal: 0,
            allTotal: 0,
            videoCount: 0,
            mediaFilter: 'all',
          },
        }),
      );
    };
  }, [
    prefixKey,
    effectivePhotoCount,
    effectiveVideoCount,
    effectiveAllCount,
    mediaFilter,
  ]);

  useEffect(() => {
    const onExternalFilter = (event) => {
      setMediaFilter(normalizeMediaFilter(event?.detail?.filter));
    };
    window.addEventListener('gallery:album-filter', onExternalFilter);
    return () =>
      window.removeEventListener('gallery:album-filter', onExternalFilter);
  }, []);

  const visibleItems = useMemo(
    () => filterMediaItems(items, mediaFilter),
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

  const hasMore = nextOffset !== null;
  const { columns: columnCount, gutter } = useColumnLayout();
  const columns = useMemo(
    () => buildColumns(visibleItems, columnCount, !hasMore),
    [visibleItems, columnCount, hasMore],
  );

  const fetchPage = useCallback(
    async (offset, signal, limit = PAGE_SIZE, filter = 'all') => {
      const normalizedFilter = normalizeMediaFilter(filter);
      const params = new URLSearchParams({
        prefix: `${prefixKey}/`,
        limit: String(limit),
        offset: String(offset),
      });
      if (normalizedFilter === 'photo' || normalizedFilter === 'video') {
        params.set('type', normalizedFilter);
      }
      const res = await fetchWithTimeout(
        `${API}/previews?${params}`,
        {
          credentials: 'include',
          signal,
        },
        FETCH_TIMEOUT_MS,
      );
      if (res.status === 401) {
        if (signal?.aborted || !isMountedRef.current) {
          return null;
        }
        clearMemoryFolderPrefetch();
        invalidateSessionCache();
        invalidateAllGalleryCaches();
        void clearAllOfflineCaches({ preserveShell: true });
        setItems([]);
        setCardTitle('');
        setTotalCount(null);
        setAllTotal(null);
        setPhotoTotal(null);
        setVideoTotal(null);
        setNextOffset(null);
        setAlbumMap(null);
        setMapConfig(null);
        setAlbumMapExtraItems(null);
        setMapModalOpen(false);
        setLoaded(false);
        setNotFound(false);
        setAccessDenied(false);
        setLoadError(false);
        setLoadMoreError(false);
        nav('/login?reason=expired', { replace: true });
        return null;
      }
      if (res.status === 403) {
        const err = new Error('previews 403');
        err.httpStatus = 403;
        throw err;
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

  const applyOfflineFallback = useCallback(
    (filter) => {
      if (!isMountedRef.current) return;
      const normalizedFilter = normalizeMediaFilter(filter);
      const cached = readGalleryFolderCache(prefixKey);
      const baseItems =
        allLoadedItemsRef.current.length > 0
          ? allLoadedItemsRef.current
          : Array.isArray(cached?.items)
            ? cached.items
            : [];
      const filtered = filterMediaItems(baseItems, normalizedFilter);

      if (baseItems.length > 0) {
        allLoadedItemsRef.current = baseItems;
        setItems(filtered);
        if (cached?.title && !cardTitleRef.current) {
          setCardTitle(cached.title);
        }
        const cachedAll = Number.isFinite(Number(cached?.total))
          ? Number(cached.total)
          : baseItems.length;
        const cachedVideos = Number.isFinite(Number(cached?.videoTotal))
          ? Number(cached.videoTotal)
          : baseItems.reduce((sum, it) => sum + (it?.isVideo ? 1 : 0), 0);
        const cachedPhotos = Number.isFinite(Number(cached?.photoTotal))
          ? Number(cached.photoTotal)
          : Math.max(0, cachedAll - cachedVideos);
        setAllTotal(cachedAll);
        setVideoTotal(cachedVideos);
        setPhotoTotal(cachedPhotos);
        setTotalCount(normalizedFilter === 'all' ? cachedAll : filtered.length);
        setNextOffset(null);
        if (cached?.map !== undefined) {
          setAlbumMap(normalizeAlbumMapData(cached.map));
        }
        if (cached?.mapConfig !== undefined) {
          setMapConfig(cached.mapConfig ?? null);
        }
        setLoadError(false);
        setAccessDenied(false);
        setNotFound(false);
      } else {
        setItems([]);
        setNextOffset(null);
        setAccessDenied(false);
        setLoadError(true);
      }
      setLoaded(true);
    },
    [prefixKey],
  );

  const refreshFirstPage = useCallback(
    async (signal, { preserveTail = false, filter = 'all' } = {}) => {
      const normalizedFilter = normalizeMediaFilter(filter);
      const browserOffline =
        !isOnlineRef.current ||
        (typeof navigator !== 'undefined' && navigator.onLine === false);
      if (browserOffline) {
        applyOfflineFallback(normalizedFilter);
        return;
      }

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
        let resolvedPhotoTotal = null;
        let resolvedVideoTotal = null;
        let resolvedMap = undefined;
        let resolvedMapConfig = undefined;

        while (true) {
          const remaining = Math.max(PAGE_SIZE, targetCount - collected.length);
          const pageLimit = Math.min(500, remaining);
          const data = await fetchPage(
            pageOffset,
            signal,
            pageLimit,
            normalizedFilter,
          );
          if (signal?.aborted || !isMountedRef.current || !data) return;

          const batch = Array.isArray(data.items) ? data.items : [];
          if (pageOffset === 0) {
            resolvedTitle = data.title || '';
            if (data.map !== undefined) {
              resolvedMap = normalizeAlbumMapData(data.map);
            }
            if (data.mapConfig !== undefined) {
              resolvedMapConfig = data.mapConfig ?? null;
            }
            resolvedTotal = Number.isFinite(Number(data.total))
              ? Number(data.total)
              : batch.length;
            if (Number.isFinite(Number(data.allTotal))) {
              resolvedAllTotal = Number(data.allTotal);
            } else if (normalizedFilter === 'all') {
              resolvedAllTotal = resolvedTotal;
            }
            if (Number.isFinite(Number(data.videoTotal))) {
              resolvedVideoTotal = Number(data.videoTotal);
            } else if (normalizedFilter === 'video') {
              resolvedVideoTotal = resolvedTotal;
            }
            if (Number.isFinite(Number(data.photoTotal))) {
              resolvedPhotoTotal = Number(data.photoTotal);
            } else if (normalizedFilter === 'photo') {
              resolvedPhotoTotal = resolvedTotal;
            } else if (
              resolvedAllTotal !== null &&
              resolvedVideoTotal !== null
            ) {
              resolvedPhotoTotal = Math.max(
                0,
                resolvedAllTotal - resolvedVideoTotal,
              );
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

        if (signal?.aborted || !isMountedRef.current) return;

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
          setAllTotal(
            Math.max(resolvedAllTotal, normalizedFilter === 'all' ? total : 0),
          );
        }
        if (resolvedPhotoTotal !== null) {
          setPhotoTotal(resolvedPhotoTotal);
        }
        if (resolvedVideoTotal !== null) {
          setVideoTotal(resolvedVideoTotal);
        }
        if (resolvedMap !== undefined) {
          setAlbumMap(resolvedMap);
        }
        if (resolvedMapConfig !== undefined) {
          setMapConfig(resolvedMapConfig);
        }
        setAlbumMapExtraItems(null);
        setNotFound(false);
        setAccessDenied(false);
        setLoadError(false);
        setLoadMoreError(false);
        setLoaded(true);

        if (normalizedFilter === 'all') {
          allLoadedItemsRef.current = collected;
          const firstPageItems = collected.slice(0, PAGE_SIZE);
          const firstPageNextOffset =
            collected.length > PAGE_SIZE ? PAGE_SIZE : next;
          writeMemoryFolderPrefetch(
            prefixKey,
            {
              items: firstPageItems,
              title: resolvedTitle || cardTitleRef.current,
              total,
              photoTotal: resolvedPhotoTotal,
              videoTotal: resolvedVideoTotal,
              nextOffset: firstPageNextOffset,
              map: resolvedMap !== undefined ? resolvedMap : null,
              mapConfig:
                resolvedMapConfig !== undefined ? resolvedMapConfig : null,
            },
            { expectedEpoch: fetchEpoch },
          );

          const persistSlice = collected.slice(0, OFFLINE_CACHE_MAX_ITEMS);
          const useSwCache =
            isServiceWorkerControlling() && isOfflinePreviewCacheEnabled();
          const itemsToCache = useSwCache
            ? persistSlice.map((item) => ({ ...item, url: null }))
            : persistSlice;
          writeGalleryFolderCache(
            prefixKey,
            {
              items: itemsToCache,
              title: resolvedTitle || cardTitleRef.current,
              total,
              photoTotal: resolvedPhotoTotal,
              videoTotal: resolvedVideoTotal,
              map: resolvedMap !== undefined ? resolvedMap : null,
              mapConfig:
                resolvedMapConfig !== undefined ? resolvedMapConfig : null,
            },
            undefined,
            { expectedEpoch: fetchEpoch },
          );

          if (collected.length === 0 || Boolean(firstWithUrl)) {
            clearCardNewCountInLocalCache(prefixKey, fetchEpoch);
          }
        }
      } catch (err) {
        if (
          (err?.name === 'AbortError' && !err?.isTimeout) ||
          signal?.aborted ||
          !isMountedRef.current
        ) {
          return;
        }
        if (err?.httpStatus === 403) {
          setAccessDenied(true);
          setLoadError(false);
          setNotFound(false);
          setLoaded(true);
          return;
        }
        if (err?.httpStatus === 404) {
          invalidateMemoryFolderPrefetch(prefixKey);
          invalidateGalleryFolderCache(prefixKey);
          allLoadedItemsRef.current = [];
          setItems([]);
          setTotalCount(0);
          setAllTotal(0);
          setPhotoTotal(0);
          setVideoTotal(0);
          setNextOffset(null);
          setAlbumMap(null);
          setMapConfig(null);
          setAlbumMapExtraItems(null);
          setMapModalOpen(false);
          setAccessDenied(false);
          setLoadError(false);
          setNotFound(true);
          setLoaded(true);
          return;
        }
        if (err?.httpStatus) {
          if (itemsRef.current.length === 0) {
            setLoadError(true);
          }
          setLoaded(true);
          return;
        }
        applyOfflineFallback(normalizedFilter);
      }
    },
    [fetchPage, prefixKey, applyOfflineFallback],
  );

  // первая страница (и переключение фильтра «Все / Фото / Видео»):
  // показываем кэш сразу (SWR), а офлайн фильтруем локально без сетевых запросов
  useEffect(() => {
    const prefixChanged = startedPrefixRef.current !== prefixKey;
    if (prefixChanged) {
      deepLinkHandledKeyRef.current = '';
      setShareModalOpen(false);
      setShareTargetItem(null);
      setMapModalOpen(false);
      setAlbumMapExtraItems(null);
      setPendingMapItemKey('');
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
      const seeded = readInitialFolderCache(prefixKey);
      const seededTitle = seeded?.title || '';
      cardTitleRef.current = seededTitle;
      setCardTitle(seededTitle);
      setNotFound(false);
      allLoadedItemsRef.current = seeded?.items || [];
      setAlbumMap(normalizeAlbumMapData(seeded?.map ?? null));
      setMapConfig(seeded?.mapConfig ?? null);
    }
    startedPrefixRef.current = prefixKey;
    setLoadedPrefix(prefixKey);

    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
    loadingMoreRef.current = false;
    refreshAbortRef.current?.abort();

    const browserOffline =
      !isOnlineRef.current ||
      (typeof navigator !== 'undefined' && navigator.onLine === false);

    if (browserOffline) {
      applyOfflineFallback(mediaFilter);
      return () => {
        refreshAbortRef.current?.abort();
        refreshAbortRef.current = null;
        loadMoreAbortRef.current?.abort();
        loadMoreAbortRef.current = null;
        loadingMoreRef.current = false;
      };
    }

    const controller = new AbortController();
    refreshAbortRef.current = controller;

    if (mediaFilter === 'all') {
      const cached = readInitialFolderCache(prefixKey);
      if (cached?.items?.length > 0) {
        setItems(cached.items);
        allLoadedItemsRef.current = cached.items;
      } else if (prefixChanged) {
        setItems([]);
      }
      if (prefixChanged || !cardTitleRef.current) {
        setCardTitle(cached?.title || '');
      }
      const cachedTotal = Number.isFinite(Number(cached?.total))
        ? Number(cached.total)
        : null;
      setTotalCount(cachedTotal);
      if (prefixChanged) {
        setAllTotal(cachedTotal);
        const cachedVideo = Number.isFinite(Number(cached?.videoTotal))
          ? Number(cached.videoTotal)
          : null;
        const cachedPhoto = Number.isFinite(Number(cached?.photoTotal))
          ? Number(cached.photoTotal)
          : cachedTotal !== null && cachedVideo !== null
            ? Math.max(0, cachedTotal - cachedVideo)
            : null;
        setVideoTotal(cachedVideo);
        setPhotoTotal(cachedPhoto);
      }
      setNextOffset(cached?.nextOffset ?? null);
    } else {
      const localFiltered = filterMediaItems(
        allLoadedItemsRef.current,
        mediaFilter,
      );
      setItems(localFiltered);
      setTotalCount(
        mediaFilter === 'photo' ? photoTotalRef.current : videoTotalRef.current,
      );
      setNextOffset(null);
    }

    setLoaded(false);
    setNotFound(false);
    setAccessDenied(false);
    setLoadError(false);
    setLoadMoreError(false);

    void refreshFirstPage(controller.signal, {
      preserveTail: false,
      filter: mediaFilter,
    });

    return () => {
      controller.abort();
      refreshAbortRef.current?.abort();
      refreshAbortRef.current = null;
      loadMoreAbortRef.current?.abort();
      loadMoreAbortRef.current = null;
      loadingMoreRef.current = false;
    };
  }, [prefixKey, mediaFilter, refreshFirstPage, applyOfflineFallback]);

  // Автоматически обновляем альбом при возврате сети
  useEffect(() => {
    const handleRestored = () => {
      isOnlineRef.current =
        typeof navigator === 'undefined' || navigator.onLine !== false;
      setOnlineRetryTick((prev) => prev + 1);
      loadMoreAbortRef.current?.abort();
      loadMoreAbortRef.current = null;
      loadingMoreRef.current = false;
      refreshAbortRef.current?.abort();
      const onlineController = new AbortController();
      refreshAbortRef.current = onlineController;
      void refreshFirstPage(onlineController.signal, {
        preserveTail: true,
        filter: mediaFilterRef.current,
      });
    };
    window.addEventListener('pg:network-restored', handleRestored);
    return () => {
      window.removeEventListener('pg:network-restored', handleRestored);
    };
  }, [refreshFirstPage]);

  // Автоматически обновляем альбом после завершения фоновой загрузки/обработки
  useEffect(() => {
    return subscribeFolderUpdates(prefixKey, () => {
      if (!isOnlineRef.current) return;
      loadMoreAbortRef.current?.abort();
      loadMoreAbortRef.current = null;
      loadingMoreRef.current = false;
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
    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
    loadingMoreRef.current = false;
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    setLoadError(false);
    setAccessDenied(false);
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
    if (
      !loaded ||
      nextOffset === null ||
      loadingMoreRef.current ||
      !isOnlineRef.current
    ) {
      return;
    }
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
        const merged = prev.concat(
          moreItems.filter((item) => !seen.has(item.key)),
        );
        if (filterSnapshot === 'all') {
          allLoadedItemsRef.current = merged;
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
      setNextOffset(data.nextOffset ?? null);
    } catch (err) {
      if (
        (err?.name === 'AbortError' && !err?.isTimeout) ||
        controller.signal.aborted
      ) {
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
    if (!node || nextOffset === null || loadMoreError || !isOnline) {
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
  }, [loadMore, nextOffset, mediaFilter, loaded, loadMoreError, isOnline]);

  // открытый лайтбокс хранится в истории: кнопка «назад» на телефоне
  // закрывает его, а не уводит со страницы. Сохраняем location.search!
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

  const currentRouteUrl = buildRouteWithSearch(
    location.pathname,
    location.search,
  );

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

  const handleCaptionSaved = useCallback(
    (targetKey, caption, captionUpdatedBy) => {
      if (!targetKey) return;
      const patch = {
        caption: caption || null,
        captionUpdatedBy: captionUpdatedBy || null,
      };
      allLoadedItemsRef.current = patchGalleryItemFields(
        allLoadedItemsRef.current,
        targetKey,
        patch,
      );
      setItems((prev) => patchGalleryItemFields(prev, targetKey, patch));
      invalidateMemoryFolderPrefetch(prefixKey);
      invalidateGalleryFolderCache(prefixKey);
    },
    [prefixKey],
  );

  const handleMediaViewed = useCallback((targetKey, viewsCount) => {
    if (!targetKey || !Number.isFinite(Number(viewsCount))) return;
    const nextCount = Math.max(0, Math.floor(Number(viewsCount)));
    const applyMonotonic = (list) => {
      if (!Array.isArray(list)) return list;
      let changed = false;
      const updated = list.map((entry) => {
        if (!entry || entry.key !== targetKey) return entry;
        const currentCount = Math.max(
          0,
          Math.floor(Number(entry.viewsCount) || 0),
        );
        if (nextCount <= currentCount) return entry;
        changed = true;
        return { ...entry, viewsCount: nextCount };
      });
      return changed ? updated : list;
    };
    allLoadedItemsRef.current = applyMonotonic(allLoadedItemsRef.current);
    setItems((prev) => applyMonotonic(prev));
  }, []);

  // Deep-link ?item=<previewKey>: автоматически находим и открываем нужный кадр
  const deepLinkItemKey = useMemo(
    () => extractDeepLinkItemKey(location.search),
    [location.search],
  );

  useEffect(() => {
    if (
      loadedPrefix !== prefixKey ||
      loadedPrefixRef.current !== prefixKey ||
      !deepLinkItemKey ||
      deepLinkHandledKeyRef.current === deepLinkItemKey
    ) {
      return;
    }
    const foundIdx = findItemIndexByKey(visibleItems, deepLinkItemKey);
    if (foundIdx >= 0) {
      deepLinkHandledKeyRef.current = deepLinkItemKey;
      open(foundIdx);
      return;
    }
    if (mediaFilter !== 'all') {
      setMediaFilter('all');
      return;
    }
    if (!loaded) return;
    if (nextOffset !== null && isOnline && !loadMoreError) {
      void loadMore();
      return;
    }
    deepLinkHandledKeyRef.current = deepLinkItemKey;
  }, [
    loadedPrefix,
    prefixKey,
    deepLinkItemKey,
    visibleItems,
    mediaFilter,
    loaded,
    nextOffset,
    isOnline,
    loadMoreError,
    loadMore,
    open,
  ]);

  useEffect(() => {
    if (loaded && hasOpenState && visibleItems.length === 0) {
      close();
    }
  }, [loaded, hasOpenState, visibleItems.length, close]);

  const handleOpenAlbumUpload = useCallback(
    (files = null) => {
      if (!canEdit) return;
      if (!isOnlineRef.current) {
        notify({
          status: 'warning',
          message: t('common.offlineMode'),
        });
        return;
      }
      if (Array.isArray(files) && files.length > 0) {
        stashPendingEditorFiles?.(prefixKey, files);
      }
      nav(`/edit/${prefixKey}?upload=1`);
    },
    [canEdit, nav, prefixKey, stashPendingEditorFiles, t],
  );

  // Полноэкранный Drag-and-Drop для editor/admin прямо на странице альбома
  useEffect(() => {
    if (
      !canEdit ||
      !isOnline ||
      shareModalOpen ||
      mapModalOpen ||
      openIndex >= 0
    ) {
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
        handleOpenAlbumUpload(files);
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
  }, [
    canEdit,
    isOnline,
    shareModalOpen,
    mapModalOpen,
    openIndex,
    handleOpenAlbumUpload,
  ]);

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
      if (!key || deletingKeysRef.current.has(key)) return;
      deletingKeysRef.current.add(key);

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
          loadMoreAbortRef.current?.abort();
          loadMoreAbortRef.current = null;
          loadingMoreRef.current = false;

          const removedCount = itemsRef.current.some(
            (entry) => entry.key === key,
          )
            ? 1
            : 0;
          allLoadedItemsRef.current = allLoadedItemsRef.current.filter(
            (entry) => entry.key !== key,
          );
          setAlbumMapExtraItems((prev) =>
            Array.isArray(prev)
              ? prev.filter((entry) => entry?.key !== key)
              : prev,
          );
          const latestRemaining = itemsRef.current.filter(
            (entry) => entry.key !== key,
          );
          const remainingVisibleCount = filterMediaItems(
            latestRemaining,
            mediaFilterRef.current,
          ).length;
          if (removedCount > 0) {
            setItems((prev) => prev.filter((entry) => entry.key !== key));
            setTotalCount((prev) =>
              prev !== null ? Math.max(0, prev - removedCount) : null,
            );
            setNextOffset((prev) =>
              prev !== null ? Math.max(0, prev - removedCount) : null,
            );
            setAllTotal((prev) =>
              prev !== null ? Math.max(0, prev - removedCount) : null,
            );
            if (snapshotItem?.isVideo) {
              setVideoTotal((prev) =>
                prev !== null ? Math.max(0, prev - removedCount) : null,
              );
            } else {
              setPhotoTotal((prev) =>
                prev !== null ? Math.max(0, prev - removedCount) : null,
              );
            }
            if (
              snapshotItem &&
              isValidGeoCoords(snapshotItem.latitude, snapshotItem.longitude)
            ) {
              setAlbumMap((prev) =>
                prev
                  ? {
                      ...prev,
                      geoCount: Math.max(
                        0,
                        (Number(prev.geoCount) || 0) - removedCount,
                      ),
                    }
                  : prev,
              );
            }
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
                    if (
                      isValidGeoCoords(
                        snapshotItem.latitude,
                        snapshotItem.longitude,
                      )
                    ) {
                      setAlbumMap((prev) =>
                        prev
                          ? {
                              ...prev,
                              geoCount: Math.max(
                                0,
                                (Number(prev.geoCount) || 0) + 1,
                              ),
                            }
                          : prev,
                      );
                      setAlbumMapExtraItems(null);
                    }
                    if (snapshotItem.isVideo) {
                      setVideoTotal((prev) =>
                        prev !== null ? prev + 1 : null,
                      );
                    } else {
                      setPhotoTotal((prev) =>
                        prev !== null ? prev + 1 : null,
                      );
                    }

                    if (
                      !allLoadedItemsRef.current.some(
                        (entry) => entry.key === key,
                      )
                    ) {
                      const nextAll = allLoadedItemsRef.current.slice();
                      nextAll.push(snapshotItem);
                      allLoadedItemsRef.current = nextAll;
                    }

                    const matchesFilter =
                      mediaFilterRef.current === 'all' ||
                      (mediaFilterRef.current === 'video' &&
                        Boolean(snapshotItem.isVideo)) ||
                      (mediaFilterRef.current === 'photo' &&
                        !snapshotItem.isVideo);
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
      } finally {
        deletingKeysRef.current.delete(key);
      }
    },
    [close, csrfFetch, prefixKey, sendRestoreWithRetry, t],
  );

  const handleOpenAlbumShare = useCallback(() => {
    setShareTargetItem(null);
    setShareModalOpen(true);
  }, []);

  const handleOpenShareItem = useCallback((item) => {
    if (!item?.key) return;
    setShareTargetItem(item);
    setShareModalOpen(true);
  }, []);

  const handleCloseShareModal = useCallback(() => {
    setShareModalOpen(false);
    setShareTargetItem(null);
  }, []);

  const allItemsForMap =
    mediaFilter === 'all' || allLoadedItemsRef.current.length === 0
      ? items
      : allLoadedItemsRef.current;

  const albumMapState = useMemo(
    () =>
      resolveAlbumMapState({
        albumMap,
        items: allItemsForMap,
        extraGeoItems: albumMapExtraItems,
        folderPath: prefixKey,
        albumTitle: displayTitle,
      }),
    [albumMap, allItemsForMap, albumMapExtraItems, prefixKey, displayTitle],
  );

  // Если часть гео-кадров альбома лежит на следующих страницах пагинации,
  // подгружаем полную выборку координат альбома при открытии мини-карты или модалки.
  useEffect(() => {
    if (!albumMapState.visible || !isOnline) return undefined;
    const loadedGeoCount = allItemsForMap.reduce(
      (sum, it) =>
        sum + (isValidGeoCoords(it?.latitude, it?.longitude) ? 1 : 0),
      0,
    );
    const needsFullAlbumMap =
      albumMapState.geoCount > loadedGeoCount &&
      (mapModalOpen || loadedGeoCount === 0);
    if (!needsFullAlbumMap || albumMapExtraItems !== null) return undefined;

    const controller = new AbortController();
    fetchWithTimeout(
      `${MAP_API}?path=${encodeURIComponent(prefixKey)}`,
      {
        credentials: 'include',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      },
      FETCH_TIMEOUT_MS,
    )
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!data || controller.signal.aborted || !isMountedRef.current) return;
        const mapItems = Array.isArray(data.items) ? data.items : [];
        if (mapItems.length > 0) {
          setAlbumMapExtraItems(mapItems);
        }
        if (data.config && !mapConfig) {
          setMapConfig(data.config);
        }
      })
      .catch(() => {
        // Офлайн/таймаут не критичны — используем уже загруженные элементы
      });

    return () => controller.abort();
  }, [
    albumMapState.visible,
    albumMapState.geoCount,
    allItemsForMap,
    albumMapExtraItems,
    isOnline,
    mapModalOpen,
    mapConfig,
    prefixKey,
  ]);

  const openLightboxByKey = useCallback(
    (targetKey) => {
      if (!targetKey) return;
      const foundIdx = findItemIndexByKey(visibleItems, targetKey);
      if (foundIdx >= 0) {
        setPendingMapItemKey('');
        open(foundIdx);
        return;
      }
      if (mediaFilterRef.current !== 'all') {
        setMediaFilter('all');
      }
      setPendingMapItemKey(targetKey);
    },
    [visibleItems, open],
  );

  useEffect(() => {
    if (!pendingMapItemKey) return;
    const foundIdx = findItemIndexByKey(visibleItems, pendingMapItemKey);
    if (foundIdx >= 0) {
      setPendingMapItemKey('');
      open(foundIdx);
      return;
    }
    if (!loaded) return;
    if (nextOffset !== null && isOnline && !loadMoreError) {
      void loadMore();
      return;
    }
    setPendingMapItemKey('');
  }, [
    pendingMapItemKey,
    visibleItems,
    loaded,
    nextOffset,
    isOnline,
    loadMoreError,
    loadMore,
    open,
  ]);

  const handleUpdateItemLocation = useCallback(
    (targetKey, nextLat, nextLon) => {
      if (!targetKey) return;
      const hasNextCoords = isValidGeoCoords(nextLat, nextLon);
      const normalizedLat = hasNextCoords ? Number(nextLat) : null;
      const normalizedLon = hasNextCoords ? Number(nextLon) : null;

      const existingItem =
        allLoadedItemsRef.current.find((entry) => entry?.key === targetKey) ||
        itemsRef.current.find((entry) => entry?.key === targetKey) ||
        null;
      const hadCoords = Boolean(
        existingItem &&
          isValidGeoCoords(existingItem.latitude, existingItem.longitude),
      );
      const patch = { latitude: normalizedLat, longitude: normalizedLon };

      allLoadedItemsRef.current = patchGalleryItemFields(
        allLoadedItemsRef.current,
        targetKey,
        patch,
      );
      setItems((prev) => patchGalleryItemFields(prev, targetKey, patch));

      setAlbumMapExtraItems((prev) => {
        if (!Array.isArray(prev)) return prev;
        if (!hasNextCoords) {
          return prev.filter((entry) => entry?.key !== targetKey);
        }
        const exists = prev.some((entry) => entry?.key === targetKey);
        if (exists) {
          return prev.map((entry) =>
            entry?.key === targetKey ? { ...entry, ...patch } : entry,
          );
        }
        if (existingItem) {
          return [
            ...prev,
            {
              key: existingItem.key,
              etag: existingItem.etag || undefined,
              url: existingItem.url || undefined,
              folderPath: prefixKey,
              albumTitle: cardTitleRef.current || '',
              isVideo: Boolean(existingItem.isVideo),
              takenAt: existingItem.takenAt || null,
              latitude: normalizedLat,
              longitude: normalizedLon,
            },
          ];
        }
        return prev;
      });

      const geoDelta = (hasNextCoords ? 1 : 0) - (hadCoords ? 1 : 0);
      if (geoDelta !== 0) {
        setAlbumMap((prev) => {
          if (prev) {
            return {
              ...prev,
              geoCount: Math.max(0, (Number(prev.geoCount) || 0) + geoDelta),
            };
          }
          if (geoDelta > 0) {
            return {
              enabled: true,
              lat: null,
              lon: null,
              label: null,
              geoCount: 1,
            };
          }
          return prev;
        });
      }

      invalidateMemoryFolderPrefetch(prefixKey);
      invalidateGalleryFolderCache(prefixKey);
    },
    [prefixKey],
  );

  const handleClearItemLocation = useCallback(
    (clearedKey) => {
      handleUpdateItemLocation(clearedKey, null, null);
    },
    [handleUpdateItemLocation],
  );

  const albumMapTitle = albumMap?.label || t('map.albumMiniTitle');
  const albumMapSubtitle =
    albumMapState.geoCount > 0
      ? t('map.albumPhotosOnMap', {
          count: formatNumber(albumMapState.geoCount, lang),
        })
      : t('map.albumManualPinBadge');
  const albumMiniMapMode =
    (mapConfig ? mapConfig.streetsEnabled !== false : loaded) && isOnline
      ? 'streets'
      : 'silhouette';

  const subtitleText = useMemo(
    () =>
      buildAlbumSubtitleText({
        year,
        showMediaFilter,
        loadError,
        notFound,
        loaded,
        allTotal,
        photoTotal,
        videoTotal,
        nextOffset,
        totalCount,
        itemsLength: items.length,
        effectivePhotoCount,
        effectiveVideoCount,
        lang,
        t,
        tp,
      }),
    [
      year,
      showMediaFilter,
      loadError,
      notFound,
      allTotal,
      photoTotal,
      videoTotal,
      nextOffset,
      totalCount,
      loaded,
      items.length,
      effectivePhotoCount,
      effectiveVideoCount,
      lang,
      t,
      tp,
    ],
  );

  const lightboxTotalCount =
    mediaFilter === 'video'
      ? (videoTotal ?? totalCount ?? visibleItems.length)
      : mediaFilter === 'photo'
        ? (photoTotal ?? totalCount ?? visibleItems.length)
        : (totalCount ?? allTotal ?? visibleItems.length);

  // Сохраняем снимок открытого Lightbox для плавной popstate-анимации при кнопке «Назад»
  useLayoutEffect(() => {
    const prev = prevOpenIndexRef.current;
    prevOpenIndexRef.current = openIndex;

    if (openIndex >= 0) {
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
          : openIndex;
      activeLightboxIndexRef.current = trackedIdx;
      lastLightboxSnapshotRef.current = {
        startIndex: trackedIdx,
        items: visibleItems,
        totalCount: lightboxTotalCount,
      };
      return;
    }

    if (prev >= 0 && openIndex < 0) {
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
  }, [openIndex, visibleItems, lightboxTotalCount]);

  const isPopstateClosingTransition =
    openIndex < 0 &&
    prevOpenIndexRef.current >= 0 &&
    !closedViaUiRef.current &&
    !prefersReducedMotion() &&
    Boolean(lastLightboxSnapshotRef.current?.items?.length);

  const activeExitingSnapshot =
    openIndex < 0
      ? exitingLightbox ||
        (isPopstateClosingTransition ? lastLightboxSnapshotRef.current : null)
      : null;

  const isPopstateExiting = openIndex < 0 && Boolean(activeExitingSnapshot);
  const showLightbox = openIndex >= 0 || isPopstateExiting;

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
    if (openIndex < 0) {
      setExitingLightbox(null);
      return;
    }
    close();
  }, [openIndex, close]);

  const albumItemsForShare = useMemo(() => {
    const base =
      mediaFilter === 'all' || allLoadedItemsRef.current.length === 0
        ? items
        : allLoadedItemsRef.current;
    if (
      shareTargetItem?.key &&
      !base.some((it) => it?.key === shareTargetItem.key)
    ) {
      return [shareTargetItem, ...base];
    }
    return base;
  }, [items, mediaFilter, shareTargetItem]);

  const privateShareUrl = useMemo(() => {
    const origin =
      typeof window !== 'undefined' ? window.location.origin || '' : '';
    const base = `${origin}/${prefixKey}`;
    if (shareTargetItem?.key) {
      return `${base}?item=${encodeURIComponent(shareTargetItem.key)}`;
    }
    return base;
  }, [prefixKey, shareTargetItem]);

  const openVideoLabel = t('shareView.openVideoAria');
  const openImageLabel = t('shareView.openImageAria');
  const notCachedTileLabel = t('offline.notCachedTile');
  const showSkeleton = items.length === 0 && !loaded;
  const inlineShareOnly = !showMediaFilter && !canEdit && !notFound;

  if (notFound) {
    return <NotFound />;
  }

  return (
    <main className={styles.page}>
      <header
        className={`${styles.albumHeader}${inlineShareOnly ? ` ${styles.albumHeaderCompact}` : ''}`}
      >
        <div className={styles.headerLeft}>
          <Link to="/" className={styles.backLink}>
            <ArrowLeft className={styles.iconXs} aria-hidden="true" />
            <BrandLogo size={22} decorative />
            <span>{t('common.albums')}</span>
          </Link>
          <h1 className={styles.albumTitle}>{displayTitle}</h1>
          <div className={styles.subtitleRow}>
            <p className={styles.albumSubtitle}>{subtitleText}</p>
            {inlineShareOnly && (
              <button
                type="button"
                className={styles.iconActionBtn}
                onClick={handleOpenAlbumShare}
                disabled={!isOnline}
                aria-label={t('galleryView.shareAlbumAria')}
                title={
                  isOnline
                    ? t('galleryView.shareAlbumAria')
                    : t('galleryView.offlineShareDisabled')
                }
              >
                <Share2 className={styles.iconSm} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        {(showMediaFilter || canEdit) && !notFound && (
          <div className={styles.headerActions}>
            {showMediaFilter && (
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

            <div className={styles.editorActions}>
              {canEdit && (
                <button
                  type="button"
                  className={styles.addBtn}
                  onClick={() => handleOpenAlbumUpload()}
                  disabled={!isOnline}
                  aria-label={t('common.add')}
                  title={isOnline ? t('common.add') : t('common.offlineMode')}
                >
                  <Plus className={styles.iconXs} aria-hidden="true" />
                  <span className={styles.addBtnText}>{t('common.add')}</span>
                </button>
              )}
              <button
                type="button"
                className={styles.iconActionBtn}
                onClick={handleOpenAlbumShare}
                disabled={!isOnline}
                aria-label={t('galleryView.shareAlbumAria')}
                title={
                  isOnline
                    ? t('galleryView.shareAlbumAria')
                    : t('galleryView.offlineShareDisabled')
                }
              >
                <Share2 className={styles.iconSm} aria-hidden="true" />
              </button>
            </div>
          </div>
        )}

        <div className={styles.headerAccount}>
          <AccountMenu />
        </div>
      </header>

      {!notFound && albumMapState.visible && (
        <div className={styles.albumMapWrap}>
          <button
            type="button"
            className={styles.albumMapCard}
            onClick={() => setMapModalOpen(true)}
            aria-label={`${albumMapTitle} — ${albumMapSubtitle}`}
            title={t('map.albumExpand')}
          >
            <div className={styles.albumMapVisual} aria-hidden="true">
              <Suspense
                fallback={<div className={styles.albumMapVisualFallback} />}
              >
                <PhotoMap
                  compact
                  interactive={false}
                  mode={albumMiniMapMode}
                  mapConfig={mapConfig}
                  points={albumMapState.points}
                  height="100%"
                  className={styles.albumMapCanvas}
                />
              </Suspense>
              <div className={styles.albumMapScrim} />
            </div>

            <div className={styles.albumMapInfo}>
              <div className={styles.albumMapTitleRow}>
                <MapPin className={styles.albumMapPinIcon} aria-hidden="true" />
                <span className={styles.albumMapTitle}>{albumMapTitle}</span>
              </div>
              <span className={styles.albumMapMeta}>{albumMapSubtitle}</span>
            </div>

            <ChevronRight
              className={styles.albumMapChevron}
              aria-hidden="true"
            />
          </button>
        </div>
      )}

      <div className={styles.gridWrap} onPointerEnter={preloadLightbox}>
        {!showSkeleton && visibleItems.length === 0 ? (
          <div
            className={styles.emptyState}
            role={loadError || accessDenied ? 'alert' : 'status'}
            aria-live="polite"
          >
            <p className={styles.emptyText}>
              {accessDenied
                ? t('errors.accessDenied')
                : loadError
                  ? t('galleryView.loadError')
                  : mediaFilter === 'video'
                    ? t('galleryView.emptyVideos')
                    : t('galleryView.emptyAll')}
            </p>
            {accessDenied ? (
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
                  onClick={() => handleOpenAlbumUpload()}
                  disabled={!isOnline}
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
                          isOnline={isOnline}
                          notCachedLabel={notCachedTileLabel}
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
        {nextOffset !== null && !loadMoreError && isOnline && (
          <div
            ref={sentinelRef}
            className={styles.sentinel}
            aria-hidden="true"
          />
        )}
      </div>

      {pageDragging && canEdit && isOnline && (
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

      <ShareModal
        open={shareModalOpen}
        folderPath={prefixKey}
        albumTitle={displayTitle}
        albumItems={albumItemsForShare}
        totalAlbumItems={allTotal}
        initialSelectedKey={shareTargetItem?.key || null}
        canCreateGuestLink={canEdit}
        isAdmin={isAdmin}
        currentUser={user}
        privateUrl={privateShareUrl}
        onClose={handleCloseShareModal}
      />

      {mapModalOpen && (
        <Suspense fallback={null}>
          <PhotoMapModal
            open={mapModalOpen}
            onClose={() => setMapModalOpen(false)}
            title={albumMap?.label || displayTitle}
            subtitle={albumMapSubtitle}
            points={albumMapState.points}
            initialMode="streets"
            mapConfig={mapConfig}
            onSelectItem={(item) => {
              if (!item?.key || item.isAlbumPin) return;
              setMapModalOpen(false);
              openLightboxByKey(item.key);
            }}
          />
        </Suspense>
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
            canEdit={canEdit}
            folderPath={prefixKey}
            albumTitle={displayTitle}
            albumMap={albumMap}
            mapConfig={mapConfig}
            onSetCover={handleSetCover}
            onSoftDelete={handleQuickSoftDelete}
            onOpenShareItem={handleOpenShareItem}
            onUpdateItemLocation={handleUpdateItemLocation}
            onClearItemLocation={handleClearItemLocation}
            onCaptionSaved={handleCaptionSaved}
            onMediaViewed={handleMediaViewed}
            onSlideIndexChange={handleLightboxSlideIndexChange}
            exiting={isPopstateExiting}
            pauseKeyboard={isPopstateExiting || shareModalOpen || mapModalOpen}
          />
        </Suspense>
      )}
    </main>
  );
}
