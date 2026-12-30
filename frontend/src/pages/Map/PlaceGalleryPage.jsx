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
import { createPortal } from 'react-dom';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  ArrowLeft,
  ArrowUpRight,
  FolderOpen,
  MapPin,
  Play,
  WifiOff,
  X,
} from 'lucide-react';
import AccountMenu from '@/components/AccountMenu/AccountMenu';
import BrandLogo from '@/components/BrandLogo/BrandLogo';
import {
  invalidateSessionCache,
  useCheckSession,
} from '@/hooks/useCheckSession';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { useTitle } from '@/hooks/useTitle';
import { formatNumber, useI18n } from '@/i18n';
import { parseApiResponse } from '@/utils/apiResponse';
import {
  invalidateAllGalleryCaches,
  invalidateGalleryFolderCache,
} from '@/utils/galleryCache';
import {
  clearMemoryFolderPrefetch,
  invalidateMemoryFolderPrefetch,
} from '@/pages/Gallery/galleryPrefetchMemory';
import { getMasonryBreakpoints, useGalleryScale } from '@/utils/galleryScale';
import { formatDuration, sanitizeDisplayText } from '@/utils/imageFormats';
import { formatCoordinates, isValidCoord } from '@/utils/mapMath';
import {
  clearAllOfflineCaches,
  evictOfflinePreviewKey,
  extractPreviewEtag,
  pinAllowedS3OriginFromUrl,
  resolvePreviewSrc,
  subscribeOfflineCacheStatus,
} from '@/utils/offlinePreviewCache';
import styles from './PlaceGalleryPage.module.css';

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

const PLACE_API = '/api/gallery/map/place';
const PAGE_SIZE = 120;
const FETCH_TIMEOUT_MS = 8000;
const EAGER_TILE_COUNT = 12;
const HIGH_PRIORITY_TILE_COUNT = 6;
const SKELETON_COUNT = 12;
const MIN_RADIUS_M = 50;
const MAX_RADIUS_M = 500000;
const DEFAULT_RADIUS_M = 500;
const FOLDER_PATH_RE = /^\d{1,4}\/[A-Za-z]+$/;

/* testable-helpers:start */
function normalizeFolderPath(raw) {
  return String(raw || '')
    .trim()
    .replace(/^\/+|\/+$/g, '');
}

function isValidPlaceCoord(lat, lon) {
  if (
    (typeof lat === 'string' && !lat.trim()) ||
    (typeof lon === 'string' && !lon.trim())
  ) {
    return false;
  }
  if (!isValidCoord(lat, lon)) return false;
  const la = Number(lat);
  const lo = Number(lon);
  if (Math.abs(la) < 1e-6 && Math.abs(lo) < 1e-6) return false;
  return true;
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const EARTH_RADIUS_M = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(Number(lat2) - Number(lat1));
  const dLon = toRad(Number(lon2) - Number(lon1));
  const rLat1 = toRad(Number(lat1));
  const rLat2 = toRad(Number(lat2));
  const sinHalfLat = Math.sin(dLat / 2);
  const sinHalfLon = Math.sin(dLon / 2);
  const a =
    sinHalfLat * sinHalfLat +
    Math.cos(rLat1) * Math.cos(rLat2) * sinHalfLon * sinHalfLon;
  const clamped = Math.min(1, Math.max(0, a));
  return EARTH_RADIUS_M * 2 * Math.asin(Math.sqrt(clamped));
}

function clampRadiusM(rawMeters) {
  const num = Number(rawMeters);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_RADIUS_M;
  return Math.max(MIN_RADIUS_M, Math.min(MAX_RADIUS_M, Math.round(num)));
}

function normalizeMediaType(raw) {
  const clean = String(raw || '')
    .trim()
    .toLowerCase();
  if (clean === 'photo' || clean === 'video') return clean;
  return 'all';
}

function parsePlaceGalleryParams(search) {
  const params = new URLSearchParams(typeof search === 'string' ? search : '');

  const rawPlaceId = params.get('placeId');
  const parsedId =
    rawPlaceId !== null && /^\d+$/.test(rawPlaceId.trim())
      ? Number(rawPlaceId.trim())
      : null;
  const placeId =
    Number.isSafeInteger(parsedId) && parsedId > 0 ? parsedId : null;

  const rawLat = params.get('lat');
  const rawLon = params.get('lon');
  const hasCoords = isValidPlaceCoord(rawLat, rawLon);
  const lat = hasCoords ? Math.round(Number(rawLat) * 1e6) / 1e6 : null;
  const lon = hasCoords ? Math.round(Number(rawLon) * 1e6) / 1e6 : null;

  let radiusM = DEFAULT_RADIUS_M;
  const rawRadiusM = params.get('radiusM');
  const rawRadiusKm = params.get('radiusKm') ?? params.get('r');
  if (rawRadiusM !== null && rawRadiusM.trim() !== '') {
    radiusM = clampRadiusM(rawRadiusM);
  } else if (rawRadiusKm !== null && rawRadiusKm.trim() !== '') {
    const km = Number(rawRadiusKm);
    if (Number.isFinite(km) && km > 0) {
      radiusM = clampRadiusM(km * 1000);
    }
  }

  const label = sanitizeDisplayText(params.get('label') || '', 80);
  const cleanPath = normalizeFolderPath(params.get('path') || '');
  const path = FOLDER_PATH_RE.test(cleanPath) ? cleanPath : '';
  const type = normalizeMediaType(params.get('type'));

  return {
    placeId,
    lat,
    lon,
    radiusM,
    label,
    path,
    type,
    hasValidQuery: Boolean(placeId || hasCoords),
  };
}

function buildPlaceGalleryApiUrl(
  query,
  { offset = 0, limit = PAGE_SIZE, typeOverride = null } = {},
) {
  if (!query || !query.hasValidQuery) return '';
  const params = new URLSearchParams();
  if (query.placeId) {
    params.set('placeId', String(query.placeId));
  } else if (query.lat !== null && query.lon !== null) {
    params.set('lat', String(query.lat));
    params.set('lon', String(query.lon));
    params.set('radiusM', String(clampRadiusM(query.radiusM)));
  }
  if (query.label) {
    params.set('label', query.label);
  }
  if (query.path) {
    params.set('path', query.path);
  }
  const activeType = normalizeMediaType(typeOverride ?? query.type);
  if (activeType !== 'all') {
    params.set('type', activeType);
  }
  const safeLimit = Math.max(
    1,
    Math.min(500, Math.floor(Number(limit) || PAGE_SIZE)),
  );
  const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
  params.set('limit', String(safeLimit));
  if (safeOffset > 0) {
    params.set('offset', String(safeOffset));
  }
  return `${PLACE_API}?${params.toString()}`;
}

function formatRadiusLabel(radiusM, lang = 'ru') {
  const meters = clampRadiusM(radiusM);
  const isRu = String(lang || '')
    .toLowerCase()
    .startsWith('ru');
  if (meters < 1000) {
    return `${meters} ${isRu ? 'м' : 'm'}`;
  }
  const km = meters / 1000;
  const formatted =
    km < 10 ? String(Number(km.toFixed(1))) : String(Math.round(km));
  return `${formatted} ${isRu ? 'км' : 'km'}`;
}

function resolvePlaceDisplayTitle(place, labelParam, fallbackTitle = '') {
  const candidates = [
    place?.name,
    place?.matchedPlaceName,
    labelParam,
    place && isValidCoord(place.latitude, place.longitude)
      ? formatCoordinates(place.latitude, place.longitude)
      : '',
    fallbackTitle,
  ];
  for (const candidate of candidates) {
    const clean = sanitizeDisplayText(candidate, 80);
    if (clean) return clean;
  }
  return '';
}

function buildAlbumItemRoute(folderPath, itemKey = '') {
  const cleanFolder = normalizeFolderPath(folderPath);
  const base = cleanFolder ? `/${cleanFolder}` : '/';
  const cleanKey = typeof itemKey === 'string' ? itemKey.trim() : '';
  return cleanKey ? `${base}?item=${encodeURIComponent(cleanKey)}` : base;
}

function sanitizePlacePayload(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawPlace =
    src.place && typeof src.place === 'object' ? src.place : null;
  const place = rawPlace
    ? {
        id:
          Number.isSafeInteger(Number(rawPlace.id)) && Number(rawPlace.id) > 0
            ? Number(rawPlace.id)
            : null,
        name: sanitizeDisplayText(rawPlace.name || '', 80),
        matchedPlaceName: sanitizeDisplayText(
          rawPlace.matchedPlaceName || '',
          80,
        ),
        latitude: isValidCoord(rawPlace.latitude, rawPlace.longitude)
          ? Number(rawPlace.latitude)
          : null,
        longitude: isValidCoord(rawPlace.latitude, rawPlace.longitude)
          ? Number(rawPlace.longitude)
          : null,
        radiusM: clampRadiusM(rawPlace.radiusM),
        icon: typeof rawPlace.icon === 'string' ? rawPlace.icon.trim() : null,
      }
    : null;

  const rawItems = Array.isArray(src.items) ? src.items : [];
  const items = rawItems
    .filter((it) => it && typeof it.key === 'string' && it.key.trim())
    .map((it) => ({
      ...it,
      key: it.key.trim(),
      folderPath: normalizeFolderPath(it.folderPath),
      albumTitle: sanitizeDisplayText(it.albumTitle || '', 80),
      isVideo: Boolean(it.isVideo),
    }));

  const rawAlbums = Array.isArray(src.albums) ? src.albums : [];
  const albums = rawAlbums
    .filter((a) => a && typeof a === 'object')
    .map((a) => ({
      folderPath: normalizeFolderPath(a.folderPath || a.path),
      title: sanitizeDisplayText(a.title || a.folderPath || '', 80),
      year: Number.isFinite(Number(a.year)) ? Number(a.year) : null,
      count: Math.max(0, Math.floor(Number(a.count) || 0)),
    }))
    .filter((a) => Boolean(a.folderPath));

  const total = Number.isFinite(Number(src.total))
    ? Math.max(0, Math.floor(Number(src.total)))
    : items.length;
  const photoTotal = Number.isFinite(Number(src.photoTotal))
    ? Math.max(0, Math.floor(Number(src.photoTotal)))
    : null;
  const videoTotal = Number.isFinite(Number(src.videoTotal))
    ? Math.max(0, Math.floor(Number(src.videoTotal)))
    : null;
  const nextOffset =
    src.nextOffset !== null &&
    src.nextOffset !== undefined &&
    Number.isFinite(Number(src.nextOffset))
      ? Math.max(0, Math.floor(Number(src.nextOffset)))
      : null;
  const hasMore = Boolean(src.hasMore && nextOffset !== null);
  const mapConfig =
    src.mapConfig && typeof src.mapConfig === 'object'
      ? src.mapConfig
      : src.config && typeof src.config === 'object'
        ? src.config
        : null;

  return {
    place,
    items,
    albums,
    total,
    photoTotal,
    videoTotal,
    nextOffset,
    hasMore,
    mapConfig,
  };
}
/* testable-helpers:end */

function pickByWidth(breakpoints, width) {
  for (const [minWidth, value] of breakpoints) {
    if (width >= minWidth) return value;
  }
  return breakpoints[breakpoints.length - 1][1];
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
      scale,
      windowWidth,
    };
  }, [scale, windowWidth]);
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

const PlaceGridItem = memo(function PlaceGridItem({
  item,
  previewSrc,
  index,
  onOpen,
  ariaLabel,
  isOnline,
  notCachedLabel,
  showAlbumBadge = true,
}) {
  const imgRef = useRef(null);
  const [fadeState, setFadeState] = useState('pending');
  const [failedProxySrc, setFailedProxySrc] = useState('');
  const [imgFailed, setImgFailed] = useState(false);
  const prevOnlineRef = useRef(isOnline);

  const hasSize = item.width > 0 && item.height > 0;
  const isVideo = Boolean(item.isVideo);
  const durationLabel =
    isVideo && Number.isFinite(Number(item.durationSec)) && item.durationSec > 0
      ? formatDuration(item.durationSec)
      : '';
  const albumLabel = item.albumTitle || '';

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
    const wasOnline = prevOnlineRef.current;
    prevOnlineRef.current = isOnline;
    if (!wasOnline && isOnline) {
      setFailedProxySrc('');
      setImgFailed(false);
    }
  }, [isOnline]);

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

      {showAlbumBadge && albumLabel && (
        <span className={styles.albumBadge} aria-hidden="true">
          {albumLabel}
        </span>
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

export default function PlaceGalleryPage() {
  const { lang, t, tp } = useI18n();
  const location = useLocation();
  const nav = useNavigate();
  const { canEdit } = useCheckSession();
  const { isOnline } = useOnlineStatus();
  const {
    columns: columnCount,
    gutter,
    scale,
    windowWidth,
  } = useColumnLayout();

  const query = useMemo(
    () => parsePlaceGalleryParams(location.search),
    [location.search],
  );
  const mediaFilter = query.type;
  const placeKey = `${query.placeId ?? ''}|${query.lat ?? ''}|${query.lon ?? ''}|${query.radiusM}|${query.label}|${query.path}`;
  const queryKey = `${placeKey}|${mediaFilter}`;

  const [place, setPlace] = useState(null);
  const [items, setItems] = useState([]);
  const [albums, setAlbums] = useState([]);
  const [totalCount, setTotalCount] = useState(0);
  const [photoTotal, setPhotoTotal] = useState(null);
  const [videoTotal, setVideoTotal] = useState(null);
  const [nextOffset, setNextOffset] = useState(null);
  const [hasMore, setHasMore] = useState(false);
  const [mapConfig, setMapConfig] = useState(null);
  const [loadedPlaceKey, setLoadedPlaceKey] = useState(placeKey);

  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [notFound, setNotFound] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [offlineCacheVersion, setOfflineCacheVersion] = useState(0);

  const [openIndex, setOpenIndex] = useState(-1);
  const [activeLightboxIndex, setActiveLightboxIndex] = useState(-1);

  const itemsRef = useRef(items);
  itemsRef.current = items;
  const activeLightboxIndexRef = useRef(activeLightboxIndex);
  activeLightboxIndexRef.current = activeLightboxIndex;
  const abortRef = useRef(null);
  const loadMoreAbortRef = useRef(null);
  const requestSeqRef = useRef(0);
  const prevPlaceKeyRef = useRef(placeKey);
  const loadingMoreRef = useRef(false);
  const mountedRef = useRef(true);
  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
      loadMoreAbortRef.current?.abort();
      loadMoreAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    return subscribeOfflineCacheStatus(() => {
      setOfflineCacheVersion((v) => v + 1);
    });
  }, []);

  useEffect(() => {
    setOpenIndex(-1);
    setActiveLightboxIndex(-1);
  }, [queryKey]);

  const fetchInitial = useCallback(async () => {
    abortRef.current?.abort();
    abortRef.current = null;
    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
    loadingMoreRef.current = false;
    setLoadingMore(false);

    const seq = ++requestSeqRef.current;
    const placeChanged = prevPlaceKeyRef.current !== placeKey;
    if (placeChanged) {
      prevPlaceKeyRef.current = placeKey;
      setPlace(null);
      setItems([]);
      setAlbums([]);
      setTotalCount(0);
      setPhotoTotal(null);
      setVideoTotal(null);
      setNextOffset(null);
      setHasMore(false);
      setOpenIndex(-1);
      setActiveLightboxIndex(-1);
    } else {
      setNextOffset(null);
      setHasMore(false);
    }

    if (!query.hasValidQuery) {
      setPlace(null);
      setItems([]);
      setAlbums([]);
      setTotalCount(0);
      setPhotoTotal(null);
      setVideoTotal(null);
      setNextOffset(null);
      setHasMore(false);
      setLoadedPlaceKey(placeKey);
      setNotFound(true);
      setLoadError(false);
      setLoading(false);
      return;
    }

    const url = buildPlaceGalleryApiUrl(query, {
      offset: 0,
      limit: PAGE_SIZE,
      typeOverride: mediaFilter,
    });
    if (!url) {
      setLoadedPlaceKey(placeKey);
      setNotFound(true);
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    let timedOut = false;
    const timeoutId = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, FETCH_TIMEOUT_MS);

    setLoading(true);
    setLoadError(false);
    setNotFound(false);

    try {
      const res = await fetch(url, {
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
        invalidateSessionCache();
        invalidateAllGalleryCaches();
        void clearAllOfflineCaches({ preserveShell: true });
        nav('/login?reason=expired', { replace: true });
        return;
      }

      if (res.status === 404) {
        setPlace(null);
        setItems([]);
        setAlbums([]);
        setTotalCount(0);
        setPhotoTotal(0);
        setVideoTotal(0);
        setNextOffset(null);
        setHasMore(false);
        setLoadedPlaceKey(placeKey);
        setNotFound(true);
        setLoadError(false);
        return;
      }

      const { data } = await parseApiResponse(
        res,
        tRef.current('placeGallery.errorLoad'),
      );
      if (
        !mountedRef.current ||
        requestSeqRef.current !== seq ||
        controller.signal.aborted
      ) {
        return;
      }

      const sanitized = sanitizePlacePayload(data);
      const firstSignedUrl = sanitized.items.find((it) => it.url)?.url || '';
      if (firstSignedUrl) {
        pinAllowedS3OriginFromUrl(firstSignedUrl);
      }

      setPlace(sanitized.place);
      setItems(sanitized.items);
      setAlbums(sanitized.albums);
      setTotalCount(sanitized.total);
      setPhotoTotal(sanitized.photoTotal);
      setVideoTotal(sanitized.videoTotal);
      setNextOffset(sanitized.nextOffset);
      setHasMore(sanitized.hasMore);
      if (sanitized.mapConfig) {
        setMapConfig(sanitized.mapConfig);
      }
      setLoadedPlaceKey(placeKey);
      setNotFound(false);
      setLoadError(false);
    } catch (err) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      if (
        (err?.name === 'AbortError' || controller.signal.aborted) &&
        !timedOut
      ) {
        return;
      }
      setLoadedPlaceKey(placeKey);
      setLoadError(true);
    } finally {
      window.clearTimeout(timeoutId);
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      if (mountedRef.current && requestSeqRef.current === seq) {
        setLoading(false);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryKey, nav]);

  useEffect(() => {
    void fetchInitial();
  }, [fetchInitial]);

  const loadMore = useCallback(async () => {
    if (
      loadingMoreRef.current ||
      loadedPlaceKey !== placeKey ||
      !hasMore ||
      nextOffset === null ||
      !query.hasValidQuery
    ) {
      return;
    }

    const url = buildPlaceGalleryApiUrl(query, {
      offset: nextOffset,
      limit: PAGE_SIZE,
      typeOverride: mediaFilter,
    });
    if (!url) return;

    loadingMoreRef.current = true;
    setLoadingMore(true);
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;
    const activeSeq = requestSeqRef.current;
    const timeoutId = window.setTimeout(() => {
      controller.abort();
    }, FETCH_TIMEOUT_MS);

    try {
      const res = await fetch(url, {
        credentials: 'include',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });

      if (
        !mountedRef.current ||
        requestSeqRef.current !== activeSeq ||
        controller.signal.aborted
      ) {
        return;
      }

      if (res.status === 401) {
        invalidateSessionCache();
        invalidateAllGalleryCaches();
        void clearAllOfflineCaches({ preserveShell: true });
        nav('/login?reason=expired', { replace: true });
        return;
      }

      const { data } = await parseApiResponse(
        res,
        tRef.current('placeGallery.errorLoad'),
      );
      if (
        !mountedRef.current ||
        requestSeqRef.current !== activeSeq ||
        controller.signal.aborted
      ) {
        return;
      }

      const sanitized = sanitizePlacePayload(data);
      setItems((prev) => {
        const seen = new Set(prev.map((it) => it.key));
        const merged = [...prev];
        for (const item of sanitized.items) {
          if (!seen.has(item.key)) {
            seen.add(item.key);
            merged.push(item);
          }
        }
        return merged;
      });
      setTotalCount(sanitized.total);
      if (sanitized.photoTotal !== null) setPhotoTotal(sanitized.photoTotal);
      if (sanitized.videoTotal !== null) setVideoTotal(sanitized.videoTotal);
      setNextOffset(sanitized.nextOffset);
      setHasMore(sanitized.hasMore);
    } catch {
      // keep existing items; user can retry Load More
    } finally {
      window.clearTimeout(timeoutId);
      if (loadMoreAbortRef.current === controller) {
        loadMoreAbortRef.current = null;
      }
      if (requestSeqRef.current === activeSeq) {
        loadingMoreRef.current = false;
        if (mountedRef.current) {
          setLoadingMore(false);
        }
      }
    }
  }, [hasMore, loadedPlaceKey, mediaFilter, nav, nextOffset, placeKey, query]);

  const handleSelectFilter = useCallback(
    (nextType) => {
      const normalized = normalizeMediaType(nextType);
      if (normalized === mediaFilter) return;
      const params = new URLSearchParams(location.search);
      if (normalized === 'all') {
        params.delete('type');
      } else {
        params.set('type', normalized);
      }
      nav(
        {
          pathname: location.pathname,
          search: params.toString() ? `?${params.toString()}` : '',
        },
        { replace: true },
      );
    },
    [mediaFilter, location.pathname, location.search, nav],
  );

  const handleClearAlbumScope = useCallback(() => {
    const params = new URLSearchParams(location.search);
    params.delete('path');
    nav(
      {
        pathname: location.pathname,
        search: params.toString() ? `?${params.toString()}` : '',
      },
      { replace: true },
    );
  }, [location.pathname, location.search, nav]);

  const handleOpenLightbox = useCallback((index) => {
    setOpenIndex(index);
    setActiveLightboxIndex(index);
  }, []);

  const handleCloseLightbox = useCallback(() => {
    setOpenIndex(-1);
    setActiveLightboxIndex(-1);
  }, []);

  const handleLightboxSlideIndexChange = useCallback((nextIdx) => {
    if (Number.isInteger(nextIdx) && nextIdx >= 0) {
      setActiveLightboxIndex(nextIdx);
    }
  }, []);

  const handleUpdateItemLocation = useCallback(
    (targetKey, nextLat, nextLon) => {
      if (!targetKey) return;
      const hasNextCoords = isValidPlaceCoord(nextLat, nextLon);
      const normalizedLat = hasNextCoords ? Number(nextLat) : null;
      const normalizedLon = hasNextCoords ? Number(nextLon) : null;
      const currentItems = itemsRef.current;
      const matched = currentItems.find((it) => it?.key === targetKey);
      const keyMatch = String(targetKey)
        .replace(/^\/+/, '')
        .replace(
          /^(?:preview|original_photo|original_video|original|screen\d+|video_?\d+)\//i,
          '',
        )
        .match(/^(\d{1,4}\/[A-Za-z]+)(?:\/|$)/);
      const affectedFolder =
        normalizeFolderPath(matched?.folderPath) ||
        (keyMatch ? keyMatch[1] : '');

      const isActivePlace = loadedPlaceKey === placeKey;
      const placeCenterLat =
        isActivePlace && isValidPlaceCoord(place?.latitude, place?.longitude)
          ? place.latitude
          : query.lat;
      const placeCenterLon =
        isActivePlace && isValidPlaceCoord(place?.latitude, place?.longitude)
          ? place.longitude
          : query.lon;
      const placeRadiusM = clampRadiusM(
        (isActivePlace ? place?.radiusM : null) ?? query.radiusM,
      );
      const hasCenterCoords = isValidPlaceCoord(placeCenterLat, placeCenterLon);
      const stillMatchesPlace =
        hasNextCoords &&
        (!hasCenterCoords ||
          haversineMeters(
            placeCenterLat,
            placeCenterLon,
            normalizedLat,
            normalizedLon,
          ) <= placeRadiusM);

      if (matched) {
        if (stillMatchesPlace) {
          itemsRef.current = currentItems.map((it) =>
            it.key === targetKey
              ? { ...it, latitude: normalizedLat, longitude: normalizedLon }
              : it,
          );
          setItems((prev) =>
            prev.map((it) =>
              it.key === targetKey
                ? { ...it, latitude: normalizedLat, longitude: normalizedLon }
                : it,
            ),
          );
        } else {
          const nextItems = currentItems.filter((it) => it.key !== targetKey);
          const nextLength = nextItems.length;
          itemsRef.current = nextItems;
          setItems((prev) => prev.filter((it) => it.key !== targetKey));
          setTotalCount((prev) => Math.max(0, prev - 1));
          if (matched.isVideo) {
            setVideoTotal((prev) =>
              prev !== null ? Math.max(0, prev - 1) : prev,
            );
          } else {
            setPhotoTotal((prev) =>
              prev !== null ? Math.max(0, prev - 1) : prev,
            );
          }
          if (affectedFolder) {
            setAlbums((prev) =>
              prev
                .map((album) =>
                  album.folderPath === affectedFolder
                    ? { ...album, count: Math.max(0, album.count - 1) }
                    : album,
                )
                .filter((album) => album.count > 0),
            );
          }
          setNextOffset((prev) =>
            prev !== null ? Math.max(0, prev - 1) : null,
          );
          if (nextLength === 0) {
            setOpenIndex(-1);
            setActiveLightboxIndex(-1);
          } else {
            const currentActiveIdx = activeLightboxIndexRef.current;
            setActiveLightboxIndex((prev) =>
              prev < 0 ? prev : Math.min(prev, nextLength - 1),
            );
            setOpenIndex((prev) => {
              if (prev < 0) return prev;
              if (prev < nextLength) return prev;
              const preferred = currentActiveIdx >= 0 ? currentActiveIdx : prev;
              return Math.min(preferred, nextLength - 1);
            });
          }
        }
      }

      if (affectedFolder) {
        invalidateMemoryFolderPrefetch(affectedFolder);
        invalidateGalleryFolderCache(affectedFolder);
      } else {
        clearMemoryFolderPrefetch();
        invalidateAllGalleryCaches();
      }
    },
    [
      loadedPlaceKey,
      placeKey,
      place?.latitude,
      place?.longitude,
      place?.radiusM,
      query.lat,
      query.lon,
      query.radiusM,
    ],
  );

  const handleClearItemLocation = useCallback(
    (targetKey) => {
      handleUpdateItemLocation(targetKey, null, null);
    },
    [handleUpdateItemLocation],
  );

  const handleCaptionSaved = useCallback((targetKey, caption, updatedBy) => {
    if (!targetKey) return;
    setItems((prev) =>
      prev.map((it) =>
        it.key === targetKey
          ? { ...it, caption: caption || null, captionUpdatedBy: updatedBy }
          : it,
      ),
    );
  }, []);

  const handleMediaViewed = useCallback((targetKey, viewsCount) => {
    if (!targetKey || !Number.isFinite(Number(viewsCount))) return;
    setItems((prev) =>
      prev.map((it) =>
        it.key === targetKey ? { ...it, viewsCount: Number(viewsCount) } : it,
      ),
    );
  }, []);

  const isSwitchingPlace = loadedPlaceKey !== placeKey;
  const activePlace = isSwitchingPlace ? null : place;
  const activeItems = useMemo(
    () => (isSwitchingPlace ? [] : items),
    [isSwitchingPlace, items],
  );
  const activeAlbums = isSwitchingPlace ? [] : albums;

  const displayTitle = useMemo(
    () =>
      resolvePlaceDisplayTitle(
        activePlace,
        query.label,
        t('placeGallery.defaultTitle'),
      ),
    [activePlace, query.label, t],
  );

  useTitle(displayTitle);

  const effectivePhotoTotal = useMemo(() => {
    if (isSwitchingPlace) return 0;
    if (photoTotal !== null) return photoTotal;
    return items.filter((it) => !it.isVideo).length;
  }, [isSwitchingPlace, photoTotal, items]);

  const effectiveVideoTotal = useMemo(() => {
    if (isSwitchingPlace) return 0;
    if (videoTotal !== null) return videoTotal;
    return items.filter((it) => it.isVideo).length;
  }, [isSwitchingPlace, videoTotal, items]);

  const showMediaFilter = effectivePhotoTotal > 0 && effectiveVideoTotal > 0;
  const effectiveRadiusM = activePlace?.radiusM ?? query.radiusM;

  const subtitleText = useMemo(() => {
    const parts = [];
    if (query.hasValidQuery && !notFound) {
      parts.push(
        t('placeGallery.radiusLabel', {
          radius: formatRadiusLabel(effectiveRadiusM, lang),
        }),
      );
    }
    // Single source of truth: omit photo/video counts when inline segmented filter is visible
    if (
      !showMediaFilter &&
      !loading &&
      !isSwitchingPlace &&
      !loadError &&
      !notFound
    ) {
      if (effectivePhotoTotal > 0) {
        parts.push(
          tp('common.photosCount', effectivePhotoTotal, {
            count: formatNumber(effectivePhotoTotal, lang),
          }),
        );
      }
      if (effectiveVideoTotal > 0) {
        parts.push(
          tp('common.videosCount', effectiveVideoTotal, {
            count: formatNumber(effectiveVideoTotal, lang),
          }),
        );
      }
    }
    return parts.join(' · ');
  }, [
    query.hasValidQuery,
    notFound,
    effectiveRadiusM,
    lang,
    showMediaFilter,
    loading,
    isSwitchingPlace,
    loadError,
    effectivePhotoTotal,
    effectiveVideoTotal,
    t,
    tp,
  ]);

  const columns = useMemo(
    () => buildColumns(activeItems, columnCount),
    [activeItems, columnCount],
  );

  const previewSrcByKey = useMemo(() => {
    const map = new Map();
    for (const item of activeItems) {
      if (!item?.key) continue;
      map.set(item.key, resolvePreviewSrc(item) || item.url || '');
    }
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeItems, offlineCacheVersion]);

  const activeLightboxItem = useMemo(() => {
    if (isSwitchingPlace || openIndex < 0) return null;
    const idx =
      activeLightboxIndex >= 0 && activeLightboxIndex < activeItems.length
        ? activeLightboxIndex
        : openIndex;
    return activeItems[idx] || null;
  }, [isSwitchingPlace, openIndex, activeLightboxIndex, activeItems]);

  const openVideoLabel = t('shareView.openVideoAria');
  const openImageLabel = t('shareView.openImageAria');
  const notCachedTileLabel = t('offline.notCachedTile');
  const showSkeleton = (loading && items.length === 0) || isSwitchingPlace;
  const showAlbumsStrip =
    !notFound && (activeAlbums.length > 0 || Boolean(query.path));
  const hideNarrowMobileAlbumBadge =
    showAlbumsStrip && scale !== 'large' && windowWidth <= 640;

  return (
    <main className={styles.page}>
      <header className={styles.header}>
        <div className={styles.headerLeft}>
          <Link to="/map" className={styles.backLink}>
            <ArrowLeft className={styles.iconXs} aria-hidden="true" />
            <BrandLogo size={22} decorative />
            <span>{t('placeGallery.backToMap')}</span>
          </Link>

          <h1 className={styles.placeTitle}>{displayTitle}</h1>

          {subtitleText && (
            <div className={styles.subtitleRow}>
              <MapPin className={styles.subtitleIcon} aria-hidden="true" />
              <p className={styles.placeSubtitle}>{subtitleText}</p>
            </div>
          )}
        </div>

        <div className={styles.headerActions}>
          {showMediaFilter && (
            <div
              className={styles.filterGroup}
              role="group"
              aria-label={t('header.mediaFilterAria')}
            >
              <button
                type="button"
                className={`${styles.filterChip} ${
                  mediaFilter === 'all' ? styles.filterChipActive : ''
                }`}
                aria-pressed={mediaFilter === 'all'}
                onClick={() => handleSelectFilter('all')}
              >
                {t('common.all')}
              </button>
              <button
                type="button"
                className={`${styles.filterChip} ${
                  mediaFilter === 'photo' ? styles.filterChipActive : ''
                }`}
                aria-pressed={mediaFilter === 'photo'}
                onClick={() => handleSelectFilter('photo')}
              >
                {t('gallery.filterPhotosCount', {
                  count: formatNumber(effectivePhotoTotal, lang),
                })}
              </button>
              <button
                type="button"
                className={`${styles.filterChip} ${
                  mediaFilter === 'video' ? styles.filterChipActive : ''
                }`}
                aria-pressed={mediaFilter === 'video'}
                onClick={() => handleSelectFilter('video')}
              >
                {t('common.videosWithCount', {
                  count: formatNumber(effectiveVideoTotal, lang),
                })}
              </button>
            </div>
          )}
        </div>

        <div className={styles.headerAccount}>
          <AccountMenu />
        </div>
      </header>

      {/* Inline Album Links Strip */}
      {showAlbumsStrip && (
        <nav
          className={styles.albumsBar}
          aria-label={t('placeGallery.fromAlbums')}
        >
          <span className={styles.albumsBarLabel}>
            {t('placeGallery.fromAlbums')}:
          </span>

          {activeAlbums.map((album) => (
            <Link
              key={album.folderPath}
              to={buildAlbumItemRoute(album.folderPath)}
              className={styles.albumChip}
              title={t('placeGallery.openAlbum')}
            >
              <FolderOpen className={styles.iconXxs} aria-hidden="true" />
              <span className={styles.albumChipTitle}>
                {album.title || album.folderPath}
              </span>
              {album.count > 0 && (
                <span className={styles.albumChipCount}>
                  {formatNumber(album.count, lang)}
                </span>
              )}
              <ArrowUpRight className={styles.iconXxs} aria-hidden="true" />
            </Link>
          ))}

          {query.path && (
            <button
              type="button"
              className={styles.clearScopeBtn}
              onClick={handleClearAlbumScope}
            >
              <X className={styles.iconXxs} aria-hidden="true" />
              <span>{t('common.all')}</span>
            </button>
          )}
        </nav>
      )}

      {/* Masonry Media Grid */}
      <div className={styles.gridWrap} onPointerEnter={preloadLightbox}>
        {!showSkeleton && loadError ? (
          <section className={styles.stateBox} role="alert">
            <p className={styles.stateText}>{t('placeGallery.errorLoad')}</p>
            <button
              type="button"
              className={styles.primaryBtn}
              onClick={() => void fetchInitial()}
            >
              {t('common.retry')}
            </button>
          </section>
        ) : !showSkeleton && (notFound || activeItems.length === 0) ? (
          <section className={styles.stateBox}>
            <span className={styles.emptyEmblem} aria-hidden="true">
              <MapPin className={styles.iconLg} />
            </span>
            <p className={styles.stateText}>{t('placeGallery.empty')}</p>
            <Link to="/map" className={styles.primaryBtn}>
              <ArrowLeft className={styles.iconXs} aria-hidden="true" />
              <span>{t('placeGallery.backToMap')}</span>
            </Link>
          </section>
        ) : (
          <div
            className={`${styles.grid} ${
              showAlbumsStrip && scale !== 'large'
                ? styles.gridHideMobileAlbumBadge
                : ''
            }`}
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
                      const item = activeItems[index];
                      const baseLabel = item.isVideo
                        ? openVideoLabel
                        : openImageLabel;
                      return (
                        <PlaceGridItem
                          key={item.key}
                          item={item}
                          previewSrc={previewSrcByKey.get(item.key) || ''}
                          index={index}
                          onOpen={handleOpenLightbox}
                          ariaLabel={`${baseLabel} ${index + 1}`}
                          isOnline={isOnline}
                          notCachedLabel={notCachedTileLabel}
                          showAlbumBadge={!hideNarrowMobileAlbumBadge}
                        />
                      );
                    })}
                  </div>
                ))}
          </div>
        )}

        {hasMore && nextOffset !== null && !showSkeleton && (
          <div className={styles.loadMoreWrap}>
            <button
              type="button"
              className={styles.loadMoreBtn}
              onClick={() => void loadMore()}
              disabled={loadingMore}
            >
              {loadingMore ? t('common.loading') : t('placeGallery.loadMore')}
            </button>
          </div>
        )}
      </div>

      {/* Lazy Lightbox spanning all photos at this location */}
      {!isSwitchingPlace && openIndex >= 0 && activeItems.length > 0 && (
        <Suspense fallback={null}>
          <Lightbox
            startIndex={openIndex}
            items={activeItems}
            totalCount={totalCount}
            onClose={handleCloseLightbox}
            hasMore={hasMore && nextOffset !== null}
            onNeedMore={loadMore}
            canEdit={canEdit}
            folderPath={activeLightboxItem?.folderPath || ''}
            albumTitle={activeLightboxItem?.albumTitle || ''}
            mapConfig={mapConfig}
            onUpdateItemLocation={handleUpdateItemLocation}
            onClearItemLocation={handleClearItemLocation}
            onCaptionSaved={handleCaptionSaved}
            onMediaViewed={handleMediaViewed}
            onSlideIndexChange={handleLightboxSlideIndexChange}
          />
        </Suspense>
      )}

      {/* Unobtrusive jump-to-parent-album pill while viewing inside Lightbox */}
      {openIndex >= 0 &&
        activeLightboxItem?.folderPath &&
        typeof document !== 'undefined' &&
        createPortal(
          <Link
            to={buildAlbumItemRoute(
              activeLightboxItem.folderPath,
              activeLightboxItem.key,
            )}
            className={styles.lightboxAlbumPill}
            title={t('placeGallery.openAlbum')}
            onClick={(e) => {
              e.stopPropagation();
            }}
          >
            <FolderOpen className={styles.iconXxs} aria-hidden="true" />
            <span className={styles.lightboxAlbumTitle}>
              {activeLightboxItem.albumTitle || activeLightboxItem.folderPath}
            </span>
            <ArrowUpRight className={styles.iconXxs} aria-hidden="true" />
          </Link>,
          document.body,
        )}
    </main>
  );
}
