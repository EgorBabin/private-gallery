import {
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  BarChart3,
  ChevronRight,
  Film,
  FolderCog,
  Image as ImageIcon,
  Map as MapIcon,
} from 'lucide-react';
import AccountMenu from '@/components/AccountMenu/AccountMenu';
import BrandLogo from '@/components/BrandLogo/BrandLogo';
import { useUpload } from '@/context/UploadContext';
import {
  invalidateSessionCache,
  useCheckSession,
} from '@/hooks/useCheckSession';
import { useTitle } from '@/hooks/useTitle';
import { formatNumber, useI18n } from '@/i18n';
import {
  GALLERY_CARDS_CACHE_KEY,
  getGalleryCacheEpoch,
  invalidateAllGalleryCaches,
  isPersistentCachingAllowed,
} from '@/utils/galleryCache';
import {
  dismissYearReview,
  getSeasonalReviewYear,
  isYearReviewDismissed,
  isYearReviewSeason,
  useOnThisDayEnabled,
} from '@/utils/memoriesPrefs';
import {
  clearAllOfflineCaches,
  evictOfflinePreviewKey,
  extractPreviewEtag,
  pinAllowedS3OriginFromUrl,
  resolvePreviewSrc,
  subscribeOfflineCacheStatus,
} from '@/utils/offlinePreviewCache';
import { useOnlineStatus } from '../../hooks/useOnlineStatus';
import { useGalleryScale } from '../../utils/galleryScale';
import {
  clearMemoryFolderPrefetch,
  readMemoryFolderPrefetch,
  writeMemoryFolderPrefetch,
} from './galleryPrefetchMemory';
import styles from './GalleryList.module.css';

const PhotoMap = lazy(() => import('@/components/PhotoMap/PhotoMap'));
const OnThisDayModal = lazy(
  () => import('@/components/Memories/OnThisDayModal'),
);
const YearReviewModal = lazy(
  () => import('@/components/Memories/YearReviewModal'),
);

const API = '/api/gallery';
const MAP_API = '/api/gallery/map';
const LS_KEY = GALLERY_CARDS_CACHE_KEY;
// Подписанные URL очищаются перед сохранением в localStorage —
// метаданные каталога безопасно живут 14 дней для надёжного офлайн-режима.
const LS_CARDS_OFFLINE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const CARDS_FETCH_TIMEOUT_MS = 8000;
const NETWORK_REFRESH_DEDUPE_MS = 400;
const PREFETCH_HOVER_DELAY_MS = 120;
const PREFETCH_PAGE_SIZE = 120;
const LOGO_REEL_DURATION_MS = 480;

function normalizeAlbumPath(raw) {
  return String(raw || '')
    .trim()
    .replace(/^\/+|\/+$/g, '');
}

function prefersReducedMotion() {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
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

/* testable-helpers:start */
function extractCardCounts(card) {
  const total = Math.max(0, Math.floor(Number(card?.imageCount) || 0));
  const videos = Math.max(0, Math.floor(Number(card?.videoCount) || 0));
  const photos = Math.max(0, total - videos);
  const year =
    card?.year !== undefined && card?.year !== null && card?.year !== ''
      ? String(card.year)
      : '';
  return {
    year,
    total,
    photos,
    videos,
    isEmpty: photos === 0 && videos === 0,
  };
}

function translateWithFallback(t, key, params, fallback) {
  const translated = t(key, params);
  if (!translated || translated === key) {
    return fallback;
  }
  return translated;
}

function buildCardCountsAria(card, { lang, t, tp, formatNum = formatNumber }) {
  const { year, photos, videos, isEmpty } = extractCardCounts(card);
  const parts = [];
  if (year) {
    parts.push(year);
  }
  if (photos > 0) {
    const formatted = formatNum(photos, lang);
    parts.push(
      translateWithFallback(
        t,
        'gallery.photoCountAria',
        { count: formatted },
        tp('common.photosCount', photos, { count: formatted }),
      ),
    );
  }
  if (videos > 0) {
    const formatted = formatNum(videos, lang);
    parts.push(
      translateWithFallback(
        t,
        'gallery.videoCountAria',
        { count: formatted },
        tp('common.videosCount', videos, { count: formatted }),
      ),
    );
  }
  if (isEmpty) {
    parts.push(
      translateWithFallback(
        t,
        'gallery.emptyAlbumShort',
        undefined,
        t('common.empty'),
      ),
    );
  }
  return parts.join(' · ');
}

function computeGallerySummaryCounts(cards, videoAllCount) {
  if (!Array.isArray(cards)) {
    return null;
  }
  const totalMedia = cards.reduce(
    (sum, c) => sum + Math.max(0, Math.floor(Number(c?.imageCount) || 0)),
    0,
  );
  const videos = Math.max(0, Math.floor(Number(videoAllCount) || 0));
  const photos = Math.max(0, totalMedia - videos);
  return {
    albums: cards.length,
    photos,
    videos,
  };
}

function isCardsCacheFresh(savedAt, now = Date.now()) {
  const ts = Number(savedAt || 0);
  if (!Number.isFinite(ts) || ts <= 0) {
    return false;
  }
  return now - ts < LS_CARDS_OFFLINE_MAX_AGE_MS;
}

function shouldEvictCoverOnError(navigatorOnline) {
  return navigatorOnline !== false;
}

function isValidMapCoord(lat, lon) {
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

function computeHomeMapSummary(cards) {
  if (!Array.isArray(cards) || cards.length === 0) {
    return {
      hasLocations: false,
      mappedAlbums: 0,
      totalGeoPhotos: 0,
      cardPoints: [],
    };
  }
  let mappedAlbums = 0;
  let totalGeoPhotos = 0;
  const cardPoints = [];
  for (const card of cards) {
    if (!card || card.mapEnabled === false) continue;
    const geoCount = Math.max(0, Math.floor(Number(card.geoCount) || 0));
    const hasManualPin = isValidMapCoord(card.mapLat, card.mapLon);
    if (!hasManualPin && geoCount === 0) continue;
    mappedAlbums += 1;
    totalGeoPhotos += geoCount;
    if (hasManualPin) {
      const cardPath = String(
        card.path ||
          (card.year && card.category ? `${card.year}/${card.category}` : ''),
      )
        .trim()
        .replace(/^\/+|\/+$/g, '');
      cardPoints.push({
        key: card.previewKey || `album:${cardPath || card.id || mappedAlbums}`,
        etag: card.previewEtag || card.etag || undefined,
        url: card.thumbnailUrl || undefined,
        folderPath: cardPath,
        albumTitle: card.title || card.category || '',
        latitude: Number(card.mapLat),
        longitude: Number(card.mapLon),
        label: card.mapLabel || card.title || card.category || '',
        count: Math.max(1, geoCount),
        isAlbumPin: true,
      });
    }
  }
  return {
    hasLocations: mappedAlbums > 0,
    mappedAlbums,
    totalGeoPhotos,
    cardPoints,
  };
}

function mergeHomeMapPoints(cardPoints, mapApiData) {
  const fallback = Array.isArray(cardPoints) ? cardPoints : [];
  if (!mapApiData || typeof mapApiData !== 'object') {
    return fallback;
  }
  const points = [];
  const foldersWithItems = new Set();
  const rawItems = Array.isArray(mapApiData.items) ? mapApiData.items : [];
  for (const item of rawItems) {
    if (!item || !isValidMapCoord(item.latitude, item.longitude)) continue;
    const folderPath = String(item.folderPath || '')
      .trim()
      .replace(/^\/+|\/+$/g, '');
    if (folderPath) foldersWithItems.add(folderPath);
    points.push({
      key: item.key,
      etag: item.etag || undefined,
      url: item.url || undefined,
      folderPath,
      albumTitle: item.albumTitle || '',
      isVideo: Boolean(item.isVideo),
      takenAt: item.takenAt || null,
      latitude: Number(item.latitude),
      longitude: Number(item.longitude),
    });
  }
  const rawPins = Array.isArray(mapApiData.albumPins)
    ? mapApiData.albumPins
    : [];
  for (const pin of rawPins) {
    if (!pin || !isValidMapCoord(pin.mapLat, pin.mapLon)) continue;
    const folderPath = String(pin.folderPath || '')
      .trim()
      .replace(/^\/+|\/+$/g, '');
    if (folderPath && foldersWithItems.has(folderPath)) continue;
    points.push({
      key: pin.previewKey || `album:${folderPath || points.length}`,
      etag: pin.previewEtag || undefined,
      url: pin.coverUrl || undefined,
      folderPath,
      albumTitle: pin.title || '',
      latitude: Number(pin.mapLat),
      longitude: Number(pin.mapLon),
      label: pin.mapLabel || pin.title || '',
      count: Math.max(1, Number(pin.geoCount) || 1),
      isAlbumPin: true,
    });
  }
  return points.length > 0 ? points : fallback;
}

function getCardStaggerDelayMs(index) {
  const safe = Math.max(0, Math.floor(Number(index) || 0));
  return Math.min(safe * 30, 240);
}

function formatOnThisDayChipLabel(data, { t, lang, formatNum = formatNumber }) {
  const total = Math.max(0, Math.floor(Number(data?.total) || 0));
  const groups = Array.isArray(data?.groups) ? data.groups : [];
  if (total <= 0 || groups.length === 0) return '';
  if (groups.length === 1) {
    const yearsAgo = Math.max(1, Math.floor(Number(groups[0]?.yearsAgo) || 1));
    return t('memories.onThisDayChip', {
      years: formatNum(yearsAgo, lang),
      count: formatNum(total, lang),
    });
  }
  return t('memories.onThisDayChipMulti', {
    count: formatNum(total, lang),
  });
}

function shouldShowYearReviewChip({
  isOnline = true,
  isSeason = false,
  dismissed = false,
  totalMedia = 0,
} = {}) {
  return Boolean(
    isOnline && isSeason && !dismissed && Number(totalMedia || 0) >= 3,
  );
}

function buildOnThisDayUrl(date = new Date()) {
  const safe =
    date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const params = new URLSearchParams({
    month: String(safe.getMonth() + 1),
    day: String(safe.getDate()),
  });
  return `/api/gallery/memories/on-this-day?${params.toString()}`;
}

function resolveCardCoverSrc(card, { isOffline = false, resolveSrc } = {}) {
  if (!card || typeof card !== 'object') {
    return '';
  }
  const hasSignedUrl = Boolean(
    String(card.thumbnailUrl || card.url || card.previewUrl || '').trim(),
  );
  if (!hasSignedUrl && !isOffline) {
    return '';
  }
  return typeof resolveSrc === 'function' ? resolveSrc(card) : '';
}
/* testable-helpers:end */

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
        const navOnline =
          typeof navigator === 'undefined' ? true : navigator.onLine;
        if (isProxySrc && failedProxySrc !== coverSrc) {
          if (card?.previewKey && shouldEvictCoverOnError(navOnline)) {
            void evictOfflinePreviewKey(
              card.previewKey,
              extractPreviewEtag(card),
            );
          }
          if (directUrl && directUrl !== coverSrc && navOnline !== false) {
            setFailedProxySrc(coverSrc);
            return;
          }
        }
        setImgFailed(true);
      }}
    />
  );
});

export default function GalleryList() {
  const { lang, appName, t, tp } = useI18n();
  useTitle('');

  const nav = useNavigate();
  const { canEdit } = useCheckSession();
  const { subscribeFolderUpdates } = useUpload();
  const [scale] = useGalleryScale();
  const { isOnline } = useOnlineStatus();
  const isOffline =
    !isOnline ||
    (typeof navigator !== 'undefined' && navigator.onLine === false);
  const [onThisDayEnabled] = useOnThisDayEnabled();

  const [cards, setCards] = useState(null);
  const [videoAllCount, setVideoAllCount] = useState(0);
  const [recentUpdates, setRecentUpdates] = useState([]);
  const [offlineEmpty, setOfflineEmpty] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [accessDenied, setAccessDenied] = useState(false);
  const [offlineCacheVersion, setOfflineCacheVersion] = useState(0);
  const [onlineRetryTick, setOnlineRetryTick] = useState(0);
  const [selectedYear, setSelectedYear] = useState('all');
  const [homeMapApiData, setHomeMapApiData] = useState(null);
  const [cardsLoadedTick, setCardsLoadedTick] = useState(0);
  const [logoReeling, setLogoReeling] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const [onThisDayData, setOnThisDayData] = useState(null);
  const [onThisDayOpen, setOnThisDayOpen] = useState(false);
  const seasonalReviewYear = useMemo(() => getSeasonalReviewYear(), []);
  const yearReviewSeasonActive = useMemo(() => isYearReviewSeason(), []);
  const [yearReviewDismissed, setYearReviewDismissed] = useState(() =>
    isYearReviewDismissed(getSeasonalReviewYear()),
  );
  const [yearReviewOpen, setYearReviewOpen] = useState(false);

  const hoverTimerRef = useRef(null);
  const logoReelTimerRef = useRef(null);
  const prefetchedPathsRef = useRef(new Set());
  const prefetchAbortRef = useRef(null);
  const cardsRef = useRef(cards);
  cardsRef.current = cards;
  const isOnlineRef = useRef(isOnline);
  isOnlineRef.current = isOnline;
  const prevOnlineRef = useRef(isOnline);
  const lastNetworkRefreshAtRef = useRef(0);
  const cardsFetchAbortRef = useRef(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (logoReelTimerRef.current !== null) {
        clearTimeout(logoReelTimerRef.current);
        logoReelTimerRef.current = null;
      }
    };
  }, []);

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
      if (
        !isOnlineRef.current ||
        (typeof navigator !== 'undefined' && navigator.onLine === false)
      ) {
        return;
      }
      const cleanPath = normalizeAlbumPath(cardPath);
      if (!cleanPath || prefetchedPathsRef.current.has(cleanPath)) return;
      if (readMemoryFolderPrefetch(cleanPath)) {
        prefetchedPathsRef.current.add(cleanPath);
        return;
      }
      cancelHoverPrefetch();
      hoverTimerRef.current = window.setTimeout(() => {
        hoverTimerRef.current = null;
        if (
          !isOnlineRef.current ||
          (typeof navigator !== 'undefined' && navigator.onLine === false)
        ) {
          return;
        }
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
            if (res.status === 401) {
              if (controller.signal.aborted || !isMountedRef.current) {
                return null;
              }
              clearMemoryFolderPrefetch();
              invalidateSessionCache();
              invalidateAllGalleryCaches();
              void clearAllOfflineCaches({ preserveShell: true });
              cancelHoverPrefetch();
              prefetchedPathsRef.current.clear();
              setCards(null);
              setVideoAllCount(0);
              nav('/login?reason=expired', { replace: true });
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
            writeMemoryFolderPrefetch(
              cleanPath,
              {
                items: data.items,
                title: data.title || '',
                total: Number.isFinite(Number(data.total))
                  ? Number(data.total)
                  : data.items.length,
                photoTotal: Number.isFinite(Number(data.photoTotal))
                  ? Number(data.photoTotal)
                  : null,
                videoTotal: Number.isFinite(Number(data.videoTotal))
                  ? Number(data.videoTotal)
                  : null,
                nextOffset: data.nextOffset ?? null,
                map: data.map ?? null,
                mapConfig: data.mapConfig ?? null,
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
    cardsFetchAbortRef.current = null;

    if (
      !isOnlineRef.current ||
      (typeof navigator !== 'undefined' && navigator.onLine === false)
    ) {
      if (!Array.isArray(cardsRef.current)) {
        setOfflineEmpty(true);
        setLoadFailed(false);
      }
      return Promise.resolve();
    }

    const controller = new AbortController();
    cardsFetchAbortRef.current = controller;
    const fetchEpoch = getGalleryCacheEpoch();
    let timedOut = false;
    const timeoutId = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, CARDS_FETCH_TIMEOUT_MS);

    return fetch(`${API}/cards`, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
      .then((res) => {
        if (res.status === 401) {
          if (controller.signal.aborted || !isMountedRef.current) {
            return null;
          }
          clearMemoryFolderPrefetch();
          invalidateSessionCache();
          invalidateAllGalleryCaches();
          void clearAllOfflineCaches({ preserveShell: true });
          cancelHoverPrefetch();
          prefetchAbortRef.current?.abort();
          prefetchedPathsRef.current.clear();
          setCards(null);
          setVideoAllCount(0);
          setRecentUpdates([]);
          setOfflineEmpty(false);
          setLoadFailed(false);
          setAccessDenied(false);
          nav('/login?reason=expired', { replace: true });
          return null;
        }
        if (res.status === 403) {
          if (controller.signal.aborted || !isMountedRef.current) {
            return null;
          }
          setAccessDenied(true);
          setLoadFailed(false);
          setOfflineEmpty(false);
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
        if (!d || controller.signal.aborted || !isMountedRef.current) return;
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
        setCardsLoadedTick((prev) => prev + 1);
        setVideoAllCount(freshVideos);
        setRecentUpdates(freshUpdates);
        setOfflineEmpty(false);
        setLoadFailed(false);
        setAccessDenied(false);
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
        if (!isMountedRef.current) {
          return;
        }
        if (
          (err?.name === 'AbortError' || controller.signal.aborted) &&
          !timedOut
        ) {
          return;
        }
        if (err?.httpStatus) {
          if (!Array.isArray(cardsRef.current)) {
            setLoadFailed(true);
            setOfflineEmpty(false);
          }
          return;
        }
        if (!Array.isArray(cardsRef.current)) {
          setOfflineEmpty(true);
          setLoadFailed(false);
        }
      })
      .finally(() => {
        window.clearTimeout(timeoutId);
        if (cardsFetchAbortRef.current === controller) {
          cardsFetchAbortRef.current = null;
        }
      });
  }, [nav, cancelHoverPrefetch]);

  const triggerSilentNetworkRefresh = useCallback(() => {
    const now = Date.now();
    if (now - lastNetworkRefreshAtRef.current < NETWORK_REFRESH_DEDUPE_MS) {
      return;
    }
    lastNetworkRefreshAtRef.current = now;
    setOnlineRetryTick((prev) => prev + 1);
    void loadCards();
  }, [loadCards]);

  useEffect(() => {
    if (isPersistentCachingAllowed()) {
      try {
        const parsed = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
        if (
          Array.isArray(parsed?.cards) &&
          isCardsCacheFresh(parsed?.savedAt)
        ) {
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

    const onNetworkRestored = () => {
      triggerSilentNetworkRefresh();
    };
    window.addEventListener('pg:network-restored', onNetworkRestored);

    return () => {
      window.removeEventListener('pg:network-restored', onNetworkRestored);
      cardsFetchAbortRef.current?.abort();
      cardsFetchAbortRef.current = null;
    };
  }, [loadCards, triggerSilentNetworkRefresh]);

  useEffect(() => {
    if (!prevOnlineRef.current && isOnline) {
      triggerSilentNetworkRefresh();
    }
    prevOnlineRef.current = isOnline;
  }, [isOnline, triggerSilentNetworkRefresh]);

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

  // Тихо подгружаем «В этот день», если включено в настройках аккаунта и есть сеть
  useEffect(() => {
    if (!onThisDayEnabled) {
      setOnThisDayData(null);
      setOnThisDayOpen(false);
      return undefined;
    }
    if (
      !isOnline ||
      (typeof navigator !== 'undefined' && navigator.onLine === false)
    ) {
      return undefined;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      controller.abort();
    }, CARDS_FETCH_TIMEOUT_MS);

    const now = new Date();
    fetch(buildOnThisDayUrl(now), {
      credentials: 'include',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (controller.signal.aborted || !isMountedRef.current) return;
        if (
          data &&
          Number(data.total) > 0 &&
          Array.isArray(data.groups) &&
          data.groups.length > 0
        ) {
          setOnThisDayData(data);
        } else {
          setOnThisDayData(null);
        }
      })
      .catch(() => {
        // Ошибка капсулы времени не мешает главной странице
      })
      .finally(() => {
        window.clearTimeout(timer);
      });

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [onThisDayEnabled, isOnline, onlineRetryTick]);

  const handleBrandClick = useCallback(() => {
    if (typeof window !== 'undefined' && window.scrollY > 10) {
      window.scrollTo({
        top: 0,
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      });
      return;
    }
    setLogoReeling(true);
    if (logoReelTimerRef.current !== null) {
      clearTimeout(logoReelTimerRef.current);
    }
    logoReelTimerRef.current = window.setTimeout(() => {
      logoReelTimerRef.current = null;
      if (isMountedRef.current) {
        setLogoReeling(false);
      }
    }, LOGO_REEL_DURATION_MS);

    setRefreshing(true);
    void Promise.resolve(loadCards()).finally(() => {
      if (isMountedRef.current) {
        setRefreshing(false);
      }
    });
  }, [loadCards]);

  const handleOpenMemoryItem = useCallback(
    (item) => {
      if (!item) return;
      setOnThisDayOpen(false);
      const folder = normalizeAlbumPath(item.folderPath);
      if (!folder) return;
      const query = item.key ? `?item=${encodeURIComponent(item.key)}` : '';
      nav(`/${folder}${query}`);
    },
    [nav],
  );

  const handleDismissYearReviewSeason = useCallback(() => {
    dismissYearReview(seasonalReviewYear);
    setYearReviewDismissed(true);
    setYearReviewOpen(false);
  }, [seasonalReviewYear]);

  const summaryCounts = useMemo(
    () => computeGallerySummaryCounts(cards, videoAllCount),
    [cards, videoAllCount],
  );

  const totalMediaCount = summaryCounts
    ? summaryCounts.photos + summaryCounts.videos
    : 0;

  const onThisDayChipLabel = useMemo(
    () =>
      onThisDayEnabled
        ? formatOnThisDayChipLabel(onThisDayData, { t, lang })
        : '',
    [onThisDayEnabled, onThisDayData, t, lang],
  );

  const showOnThisDayChip = Boolean(onThisDayChipLabel);
  const showYearReviewChip = shouldShowYearReviewChip({
    isOnline,
    isSeason: yearReviewSeasonActive,
    dismissed: yearReviewDismissed,
    totalMedia: totalMediaCount,
  });
  const showChipsRow =
    years.length >= 2 || showOnThisDayChip || showYearReviewChip;

  const homeMapSummary = useMemo(() => computeHomeMapSummary(cards), [cards]);

  useEffect(() => {
    if (!homeMapSummary.hasLocations) {
      setHomeMapApiData(null);
      return undefined;
    }
    if (
      homeMapSummary.totalGeoPhotos <= 0 ||
      !isOnline ||
      (typeof navigator !== 'undefined' && navigator.onLine === false)
    ) {
      return undefined;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      controller.abort();
    }, CARDS_FETCH_TIMEOUT_MS);

    fetch(MAP_API, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!data || controller.signal.aborted || !isMountedRef.current) return;
        const firstUrl =
          (Array.isArray(data.items)
            ? data.items.find((it) => typeof it?.url === 'string' && it.url)
                ?.url
            : '') ||
          (Array.isArray(data.albumPins)
            ? data.albumPins.find(
                (pin) => typeof pin?.coverUrl === 'string' && pin.coverUrl,
              )?.coverUrl
            : '');
        if (firstUrl) {
          pinAllowedS3OriginFromUrl(firstUrl);
        }
        setHomeMapApiData(data);
      })
      .catch(() => {
        // Офлайн или временная ошибка не критичны — показываем локальные точки
      })
      .finally(() => {
        window.clearTimeout(timer);
      });

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    homeMapSummary.hasLocations,
    homeMapSummary.mappedAlbums,
    homeMapSummary.totalGeoPhotos,
    isOnline,
    onlineRetryTick,
    cardsLoadedTick,
  ]);

  const homeMapPoints = useMemo(
    () => mergeHomeMapPoints(homeMapSummary.cardPoints, homeMapApiData),
    [homeMapSummary.cardPoints, homeMapApiData],
  );

  const homeMapMetaText = useMemo(() => {
    if (!homeMapSummary.hasLocations) return '';
    if (homeMapSummary.totalGeoPhotos > 0) {
      return t('map.homeCardMeta', {
        places: formatNumber(homeMapSummary.mappedAlbums, lang),
        photos: formatNumber(homeMapSummary.totalGeoPhotos, lang),
      });
    }
    return t('map.placesCount', {
      count: formatNumber(homeMapSummary.mappedAlbums, lang),
    });
  }, [homeMapSummary, lang, t]);

  const summaryAria = useMemo(() => {
    if (!summaryCounts) return '';
    const parts = [
      tp('galleryList.albumsCount', summaryCounts.albums, {
        count: formatNumber(summaryCounts.albums, lang),
      }),
    ];
    if (summaryCounts.photos > 0 || summaryCounts.videos === 0) {
      const formatted = formatNumber(summaryCounts.photos, lang);
      parts.push(
        translateWithFallback(
          t,
          'gallery.photoCountAria',
          { count: formatted },
          tp('common.photosCount', summaryCounts.photos, { count: formatted }),
        ),
      );
    }
    if (summaryCounts.videos > 0) {
      const formatted = formatNumber(summaryCounts.videos, lang);
      parts.push(
        translateWithFallback(
          t,
          'gallery.videoCountAria',
          { count: formatted },
          tp('common.videosCount', summaryCounts.videos, { count: formatted }),
        ),
      );
    }
    return parts.join(' · ');
  }, [summaryCounts, lang, t, tp]);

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
        <h1 className={styles.siteTitle}>
          <button
            type="button"
            className={styles.brandTitleBtn}
            onClick={handleBrandClick}
            aria-label={t('nav.refreshHomeAria')}
            title={t('nav.refreshHomeAria')}
          >
            <BrandLogo size={28} reeling={logoReeling} loading={refreshing} />
            <span className={styles.brandTitleText}>{appName}</span>
          </button>
        </h1>

        <div className={styles.headerMeta}>
          {summaryCounts && (
            <span
              className={styles.summary}
              aria-label={summaryAria}
              title={summaryAria}
            >
              <span className={styles.summaryItem} aria-hidden="true">
                {tp('galleryList.albumsCount', summaryCounts.albums, {
                  count: formatNumber(summaryCounts.albums, lang),
                })}
              </span>
              {summaryCounts.photos > 0 && (
                <>
                  <span className={styles.summaryDot} aria-hidden="true">
                    ·
                  </span>
                  <span className={styles.summaryStat} aria-hidden="true">
                    <ImageIcon size={13} className={styles.summaryIcon} />
                    <span>{formatNumber(summaryCounts.photos, lang)}</span>
                  </span>
                </>
              )}
              {summaryCounts.videos > 0 && (
                <>
                  <span className={styles.summaryDot} aria-hidden="true">
                    ·
                  </span>
                  <span className={styles.summaryStat} aria-hidden="true">
                    <Film size={13} className={styles.summaryIcon} />
                    <span>{formatNumber(summaryCounts.videos, lang)}</span>
                  </span>
                </>
              )}
            </span>
          )}

          <div className={styles.headerUtilities}>
            <Link
              to="/stats"
              className={styles.statsLink}
              aria-label={t('gallery.openStats')}
              title={t('gallery.openStats')}
            >
              <BarChart3 className={styles.iconXs} aria-hidden="true" />
              <span className={styles.statsLinkText}>
                {t('familyStats.navLabel')}
              </span>
            </Link>

            {canEdit && (
              <Link
                to="/edit"
                className={styles.manageAlbumsBtn}
                aria-label={t('nav.manageAlbums')}
                title={t('nav.manageAlbums')}
              >
                <FolderCog className={styles.iconXs} aria-hidden="true" />
                <span className={styles.manageAlbumsText}>
                  {t('nav.manageShort')}
                </span>
              </Link>
            )}
          </div>
        </div>

        <div className={styles.headerAccount}>
          <AccountMenu recentUpdates={recentUpdates} />
        </div>
      </header>

      {showChipsRow && (
        <div className={styles.chipsSection}>
          {years.length >= 2 && (
            <div className={styles.yearChipsWrap}>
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
            </div>
          )}

          {(showOnThisDayChip || showYearReviewChip) && (
            <div className={styles.memoryChips}>
              {showOnThisDayChip && (
                <button
                  type="button"
                  className={styles.memoryChip}
                  onClick={() => setOnThisDayOpen(true)}
                >
                  <span className={styles.memoryChipSpark} aria-hidden="true">
                    ✦
                  </span>
                  <span>{onThisDayChipLabel}</span>
                </button>
              )}

              {showYearReviewChip && (
                <button
                  type="button"
                  className={`${styles.memoryChip} ${styles.memoryChipReview}`}
                  onClick={() => setYearReviewOpen(true)}
                >
                  <span className={styles.memoryChipSpark} aria-hidden="true">
                    ✦
                  </span>
                  <span>
                    {t('memories.yearReviewChip', { year: seasonalReviewYear })}
                  </span>
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {homeMapSummary.hasLocations && (
        <Link
          to="/map"
          className={styles.mapCard}
          aria-label={`${t('map.homeCardTitle')} — ${homeMapMetaText}`}
        >
          <div className={styles.mapCardVisual} aria-hidden="true">
            <Suspense
              fallback={<div className={styles.mapCardVisualFallback} />}
            >
              <PhotoMap
                compact
                interactive={false}
                mode="silhouette"
                points={homeMapPoints}
                height="100%"
                className={styles.mapCardCanvas}
              />
            </Suspense>
            <div className={styles.mapCardScrim} />
          </div>
          <div className={styles.mapCardContent}>
            <div className={styles.mapCardHead}>
              <MapIcon className={styles.mapCardIcon} aria-hidden="true" />
              <h2 className={styles.mapCardTitle}>{t('map.homeCardTitle')}</h2>
            </div>
            <p className={styles.mapCardMeta}>{homeMapMetaText}</p>
          </div>
          <ChevronRight className={styles.mapCardChevron} aria-hidden="true" />
        </Link>
      )}

      {(offlineEmpty || loadFailed || accessDenied) &&
      filteredCards === null ? (
        <div
          className={styles.emptyState}
          role={loadFailed || accessDenied ? 'alert' : 'status'}
          aria-live="polite"
        >
          <p className={styles.emptyText}>
            {accessDenied
              ? t('errors.accessDenied')
              : loadFailed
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
        <div className={styles.emptyState} role="status" aria-live="polite">
          <p className={styles.emptyText}>
            {cards && cards.length > 0
              ? t('galleryList.emptyYear')
              : t('galleryList.emptyAll')}
          </p>
          {canEdit && (!cards || cards.length === 0) && (
            <Link to="/edit" className={styles.btnPrimary}>
              <FolderCog className={styles.iconXs} aria-hidden="true" />
              <span>{t('nav.manageAlbums')}</span>
            </Link>
          )}
        </div>
      ) : (
        <div
          className={styles.grid}
          data-scale={scale}
          data-cache-v={offlineCacheVersion}
        >
          {filteredCards === null
            ? skeletonCards
            : filteredCards.map((c, index) => {
                const cardPath = normalizeAlbumPath(
                  c.path || `${c.year}/${c.category}`,
                );
                const coverSrc = resolveCardCoverSrc(c, {
                  isOffline,
                  resolveSrc: resolvePreviewSrc,
                });
                const newCount = Number(c.newCount) || 0;
                const counts = extractCardCounts(c);
                const countsAria = buildCardCountsAria(c, { lang, t, tp });

                return (
                  <Link
                    key={c.id || cardPath || c.prefix}
                    to={`/${cardPath}`}
                    onPointerEnter={() => scheduleAlbumPrefetch(cardPath)}
                    onPointerLeave={cancelHoverPrefetch}
                    onFocus={() => scheduleAlbumPrefetch(cardPath)}
                    onBlur={cancelHoverPrefetch}
                    className={`${styles.card} ${styles.cardAnimated}`}
                    style={{
                      '--card-delay': `${getCardStaggerDelayMs(index)}ms`,
                    }}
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
                      <div
                        className={styles.cardSubtitle}
                        aria-label={countsAria}
                        title={countsAria}
                      >
                        {counts.year && (
                          <span className={styles.metaYear} aria-hidden="true">
                            {counts.year}
                          </span>
                        )}
                        {counts.year && (
                          <span className={styles.metaDot} aria-hidden="true">
                            ·
                          </span>
                        )}
                        {counts.isEmpty ? (
                          <span className={styles.metaEmpty} aria-hidden="true">
                            {translateWithFallback(
                              t,
                              'gallery.emptyAlbumShort',
                              undefined,
                              '0',
                            )}
                          </span>
                        ) : (
                          <span
                            className={styles.metaStatsGroup}
                            aria-hidden="true"
                          >
                            {counts.photos > 0 && (
                              <span className={styles.metaStat}>
                                <ImageIcon
                                  size={13}
                                  className={styles.metaIcon}
                                />
                                <span>{formatNumber(counts.photos, lang)}</span>
                              </span>
                            )}
                            {counts.videos > 0 && (
                              <span className={styles.metaStat}>
                                <Film size={13} className={styles.metaIcon} />
                                <span>{formatNumber(counts.videos, lang)}</span>
                              </span>
                            )}
                          </span>
                        )}
                      </div>
                    </div>
                  </Link>
                );
              })}
        </div>
      )}

      {onThisDayOpen && onThisDayData && (
        <Suspense fallback={null}>
          <OnThisDayModal
            open={onThisDayOpen}
            onClose={() => setOnThisDayOpen(false)}
            data={onThisDayData}
            onOpenItem={handleOpenMemoryItem}
          />
        </Suspense>
      )}

      {yearReviewOpen && (
        <Suspense fallback={null}>
          <YearReviewModal
            open={yearReviewOpen}
            onClose={() => setYearReviewOpen(false)}
            initialYear={seasonalReviewYear}
            allowYearSwitch={false}
            onDismissSeason={handleDismissYearReviewSeason}
          />
        </Suspense>
      )}
    </main>
  );
}
