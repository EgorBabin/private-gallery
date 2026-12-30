import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  ArrowLeft,
  ArrowUpRight,
  Bookmark,
  Compass,
  FolderOpen,
  Images,
  MapPin,
  Play,
  RefreshCw,
  WifiOff,
  X,
} from 'lucide-react';
import AccountMenu from '@/components/AccountMenu/AccountMenu';
import BrandLogo from '@/components/BrandLogo/BrandLogo';
import PhotoMap from '@/components/PhotoMap/PhotoMap';
import { invalidateSessionCache } from '@/hooks/useCheckSession';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { useTitle } from '@/hooks/useTitle';
import { formatNumber, useI18n } from '@/i18n';
import { parseApiResponse } from '@/utils/apiResponse';
import { formatShortDate } from '@/utils/formatTime';
import {
  GALLERY_CARDS_CACHE_KEY,
  GALLERY_ITEMS_CACHE_KEY,
  GALLERY_ITEMS_CACHE_MAX_AGE_MS,
  invalidateAllGalleryCaches,
} from '@/utils/galleryCache';
import { sanitizeDisplayText } from '@/utils/imageFormats';
import {
  computeSmartViewport,
  haversineKm,
  isValidCoord,
} from '@/utils/mapMath';
import {
  clearAllOfflineCaches,
  pinAllowedS3OriginFromUrl,
  resolvePreviewSrc,
} from '@/utils/offlinePreviewCache';
import styles from './MapPage.module.css';

const MAP_API = '/api/gallery/map';
const PLACES_API = '/api/gallery/places';
const MAP_FETCH_TIMEOUT_MS = 8000;
const MIN_PLACE_RADIUS_M = 500;
const MAX_PLACE_RADIUS_M = 500000;

/* testable-helpers:start */
function normalizeFolderPath(raw) {
  return String(raw || '')
    .trim()
    .replace(/^\/+|\/+$/g, '');
}

function buildAlbumRoute(folderPath, itemKey = '') {
  const cleanFolder = normalizeFolderPath(folderPath);
  const base = cleanFolder ? `/${cleanFolder}` : '/';
  const cleanKey = typeof itemKey === 'string' ? itemKey.trim() : '';
  return cleanKey ? `${base}?item=${encodeURIComponent(cleanKey)}` : base;
}

function sanitizeMapPayload(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};

  const rawItems = Array.isArray(src.items) ? src.items : [];
  const items = rawItems
    .filter((entry) => entry && isValidCoord(entry.latitude, entry.longitude))
    .map((entry) => ({
      key: String(entry.key || '').trim(),
      etag: entry.etag ? String(entry.etag) : '',
      folderPath: normalizeFolderPath(entry.folderPath),
      albumTitle: String(entry.albumTitle || '').trim(),
      albumYear: Number.isFinite(Number(entry.albumYear))
        ? Number(entry.albumYear)
        : null,
      isVideo: Boolean(entry.isVideo),
      takenAt: entry.takenAt || null,
      latitude: Number(entry.latitude),
      longitude: Number(entry.longitude),
      url: typeof entry.url === 'string' ? entry.url : '',
    }))
    .filter((entry) => Boolean(entry.key));

  const rawAlbumPins = Array.isArray(src.albumPins) ? src.albumPins : [];
  const albumPins = rawAlbumPins
    .filter((pin) => pin && typeof pin === 'object')
    .map((pin) => {
      const hasPinCoords = isValidCoord(pin.mapLat, pin.mapLon);
      return {
        folderPath: normalizeFolderPath(pin.folderPath),
        title: String(pin.title || '').trim(),
        year: Number.isFinite(Number(pin.year)) ? Number(pin.year) : null,
        photoCount: Math.max(0, Math.floor(Number(pin.photoCount) || 0)),
        videoCount: Math.max(0, Math.floor(Number(pin.videoCount) || 0)),
        geoCount: Math.max(0, Math.floor(Number(pin.geoCount) || 0)),
        mapLat: hasPinCoords ? Number(pin.mapLat) : null,
        mapLon: hasPinCoords ? Number(pin.mapLon) : null,
        mapLabel: pin.mapLabel ? String(pin.mapLabel).trim() : '',
        previewKey: pin.previewKey ? String(pin.previewKey).trim() : '',
        previewEtag: pin.previewEtag ? String(pin.previewEtag) : '',
        coverUrl: typeof pin.coverUrl === 'string' ? pin.coverUrl : '',
      };
    })
    .filter((pin) => Boolean(pin.folderPath));

  const rawCfg = src.config && typeof src.config === 'object' ? src.config : {};
  const config = {
    streetsEnabled: rawCfg.streetsEnabled !== false,
    tileInvert: rawCfg.tileInvert !== false,
    attribution:
      typeof rawCfg.attribution === 'string' ? rawCfg.attribution.trim() : '',
    externalLinkTemplate:
      typeof rawCfg.externalLinkTemplate === 'string'
        ? rawCfg.externalLinkTemplate.trim()
        : null,
  };

  const rawTotals =
    src.totals && typeof src.totals === 'object' ? src.totals : {};
  const mappedFolders = new Set();
  for (const item of items) {
    if (item.folderPath) mappedFolders.add(item.folderPath);
  }
  for (const pin of albumPins) {
    if (
      pin.folderPath &&
      (pin.geoCount > 0 || (pin.mapLat !== null && pin.mapLon !== null))
    ) {
      mappedFolders.add(pin.folderPath);
    }
  }

  return {
    items,
    albumPins,
    config,
    totals: {
      geoItems: Math.max(
        items.length,
        Math.floor(Number(rawTotals.geoItems) || 0),
      ),
      albumPins: Math.max(
        albumPins.filter((p) => p.mapLat !== null && p.mapLon !== null).length,
        Math.floor(Number(rawTotals.albumPins) || 0),
      ),
      mappedAlbums: Math.max(
        mappedFolders.size,
        Math.floor(Number(rawTotals.mappedAlbums) || 0),
      ),
    },
  };
}

function buildOfflineMapDataFromStorage(storage, now = Date.now()) {
  if (!storage) return null;
  const items = [];
  const albumPins = [];
  const cardByPath = new Map();

  try {
    const rawCards = storage.getItem(GALLERY_CARDS_CACHE_KEY);
    if (rawCards) {
      const parsed = JSON.parse(rawCards);
      const savedAt = Number(parsed?.savedAt || 0);
      const fresh = !savedAt || now - savedAt <= GALLERY_ITEMS_CACHE_MAX_AGE_MS;
      const cardList = Array.isArray(parsed?.cards)
        ? parsed.cards
        : Array.isArray(parsed)
          ? parsed
          : [];
      if (fresh) {
        for (const card of cardList) {
          if (!card) continue;
          const folderPath = normalizeFolderPath(card.path || card.folderPath);
          if (!folderPath) continue;
          cardByPath.set(folderPath, card);
          if (card.mapEnabled === false) continue;
          const hasPin = isValidCoord(card.mapLat, card.mapLon);
          const geoCount = Math.max(0, Math.floor(Number(card.geoCount) || 0));
          if (hasPin || geoCount > 0) {
            const totalMedia = Math.max(
              0,
              Math.floor(Number(card.imageCount) || 0),
            );
            const videoCount = Math.max(
              0,
              Math.floor(Number(card.videoCount) || 0),
            );
            albumPins.push({
              folderPath,
              title: String(card.title || '').trim() || folderPath,
              year: Number.isFinite(Number(card.year))
                ? Number(card.year)
                : null,
              photoCount: Math.max(0, totalMedia - videoCount),
              videoCount,
              geoCount,
              mapLat: hasPin ? Number(card.mapLat) : null,
              mapLon: hasPin ? Number(card.mapLon) : null,
              mapLabel: card.mapLabel ? String(card.mapLabel).trim() : '',
              previewKey: card.previewKey ? String(card.previewKey).trim() : '',
              previewEtag: card.previewEtag ? String(card.previewEtag) : '',
              coverUrl: '',
            });
          }
        }
      }
    }
  } catch {
    // ignore malformed cards cache
  }

  try {
    const rawItems = storage.getItem(GALLERY_ITEMS_CACHE_KEY);
    if (rawItems) {
      const parsed = JSON.parse(rawItems);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [folderKey, entry] of Object.entries(parsed)) {
          if (!entry || !Array.isArray(entry.items)) continue;
          const updatedAt = Number(entry.updatedAt || 0);
          if (updatedAt && now - updatedAt > GALLERY_ITEMS_CACHE_MAX_AGE_MS) {
            continue;
          }
          const folderPath = normalizeFolderPath(folderKey);
          const card = cardByPath.get(folderPath);
          if (card && card.mapEnabled === false) continue;
          const albumTitle =
            String(entry.title || card?.title || '').trim() || folderPath;
          const albumYear = Number.isFinite(Number(card?.year))
            ? Number(card.year)
            : null;

          for (const item of entry.items) {
            if (!item || !isValidCoord(item.latitude, item.longitude)) continue;
            const key = String(item.key || '').trim();
            if (!key) continue;
            items.push({
              key,
              etag: item.etag ? String(item.etag) : '',
              folderPath,
              albumTitle,
              albumYear,
              isVideo: Boolean(item.isVideo),
              takenAt: item.takenAt || null,
              latitude: Number(item.latitude),
              longitude: Number(item.longitude),
              url: typeof item.url === 'string' ? item.url : '',
            });
          }
        }
      }
    }
  } catch {
    // ignore malformed items cache
  }

  if (items.length === 0 && albumPins.length === 0) {
    return null;
  }

  return sanitizeMapPayload({
    items,
    albumPins,
    config: {
      streetsEnabled: false,
      tileInvert: true,
      attribution: '',
      externalLinkTemplate: null,
    },
  });
}

function buildMapPointsAndPlaces(mapData) {
  if (!mapData) {
    return { mapPoints: [], places: [] };
  }

  const itemsByFolder = new Map();
  for (const item of mapData.items) {
    if (!item.folderPath) continue;
    const list = itemsByFolder.get(item.folderPath);
    if (list) {
      list.push(item);
    } else {
      itemsByFolder.set(item.folderPath, [item]);
    }
  }

  const pinByFolder = new Map();
  for (const pin of mapData.albumPins) {
    pinByFolder.set(pin.folderPath, pin);
  }

  const mapPoints = mapData.items.map((item) => {
    const pin = pinByFolder.get(item.folderPath);
    return {
      ...item,
      label: pin?.mapLabel || item.albumTitle || item.folderPath,
      isAlbumPin: false,
    };
  });

  for (const pin of mapData.albumPins) {
    const folderItems = itemsByFolder.get(pin.folderPath) || [];
    if (
      folderItems.length === 0 &&
      pin.mapLat !== null &&
      pin.mapLon !== null
    ) {
      const totalMedia = Math.max(1, pin.photoCount + pin.videoCount);
      mapPoints.push({
        key: pin.previewKey || `album:${pin.folderPath}`,
        previewKey: pin.previewKey || '',
        etag: pin.previewEtag || '',
        previewEtag: pin.previewEtag || '',
        url: pin.coverUrl || '',
        coverUrl: pin.coverUrl || '',
        folderPath: pin.folderPath,
        albumTitle: pin.title || pin.folderPath,
        label: pin.mapLabel || pin.title || pin.folderPath,
        latitude: pin.mapLat,
        longitude: pin.mapLon,
        count: totalMedia,
        isAlbumPin: true,
      });
    }
  }

  // Build Place Chips ("пазлы воспоминаний") per album/region
  const folderSet = new Set([
    ...itemsByFolder.keys(),
    ...mapData.albumPins
      .filter((p) => p.mapLat !== null && p.mapLon !== null)
      .map((p) => p.folderPath),
  ]);

  const places = [];
  for (const folderPath of folderSet) {
    const pin = pinByFolder.get(folderPath);
    const folderItems = itemsByFolder.get(folderPath) || [];
    const coordsSource =
      folderItems.length > 0
        ? folderItems
        : pin && pin.mapLat !== null && pin.mapLon !== null
          ? [{ latitude: pin.mapLat, longitude: pin.mapLon }]
          : [];
    if (coordsSource.length === 0) continue;

    const framed = computeSmartViewport(coordsSource, 880, 520, {
      compact: false,
    });
    const label =
      pin?.mapLabel || pin?.title || folderItems[0]?.albumTitle || folderPath;
    const year = pin?.year ?? folderItems[0]?.albumYear ?? null;
    const count =
      folderItems.length > 0
        ? folderItems.length
        : Math.max(1, (pin?.photoCount || 0) + (pin?.videoCount || 0));

    places.push({
      folderPath,
      label,
      year,
      lat: framed.centerLat,
      lon: framed.centerLon,
      zoom: framed.zoom,
      points: coordsSource,
      count,
      isManualOnly: folderItems.length === 0,
    });
  }

  places.sort((a, b) => {
    const yearDiff = (b.year || 0) - (a.year || 0);
    if (yearDiff !== 0) return yearDiff;
    if (b.count !== a.count) return b.count - a.count;
    return a.label.localeCompare(b.label);
  });

  return { mapPoints, places };
}
/* testable-helpers:end */

/* v4-testable-helpers:start */
function roundMapCoord(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  const rounded = Math.round(n * 1e6) / 1e6;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function isValidNonNullCoord(lat, lon) {
  if (!isValidCoord(lat, lon)) return false;
  const la = Number(lat);
  const lo = Number(lon);
  return !(Math.abs(la) < 1e-6 && Math.abs(lo) < 1e-6);
}

function sanitizeSavedPlacesPayload(raw) {
  const list = Array.isArray(raw?.places)
    ? raw.places
    : Array.isArray(raw)
      ? raw
      : [];
  const out = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const id = Number(entry.id);
    if (!Number.isSafeInteger(id) || id <= 0) continue;
    if (!isValidNonNullCoord(entry.latitude, entry.longitude)) continue;
    const name = sanitizeDisplayText(entry.name || '', 80);
    if (!name) continue;
    const rawRadius = Number(entry.radiusM);
    const radiusM =
      Number.isFinite(rawRadius) && rawRadius >= 50
        ? Math.max(50, Math.min(MAX_PLACE_RADIUS_M, Math.round(rawRadius)))
        : MIN_PLACE_RADIUS_M;
    out.push({
      id,
      name,
      latitude: roundMapCoord(entry.latitude),
      longitude: roundMapCoord(entry.longitude),
      radiusM,
      icon: typeof entry.icon === 'string' ? entry.icon.trim() : null,
      sortOrder: Number.isFinite(Number(entry.sortOrder))
        ? Number(entry.sortOrder)
        : 0,
    });
  }
  return out;
}

function computeClusterPlaceRadiusM(cluster) {
  if (!cluster || !isValidCoord(cluster.lat, cluster.lon)) {
    return MIN_PLACE_RADIUS_M;
  }
  const centerLat = Number(cluster.lat);
  const centerLon = Number(cluster.lon);
  const items = Array.isArray(cluster.items) ? cluster.items : [];
  let maxDistKm = 0;
  for (const item of items) {
    if (!item) continue;
    const lat = item.latitude ?? item.lat;
    const lon = item.longitude ?? item.lon;
    if (!isValidCoord(lat, lon)) continue;
    const distKm = haversineKm(centerLat, centerLon, Number(lat), Number(lon));
    if (distKm > maxDistKm) {
      maxDistKm = distKm;
    }
  }
  return Math.max(
    MIN_PLACE_RADIUS_M,
    Math.min(MAX_PLACE_RADIUS_M, Math.round(maxDistKm * 1250)),
  );
}

function findMatchingSavedPlaceForCluster(cluster, savedPlaces = []) {
  if (
    !cluster ||
    !isValidNonNullCoord(cluster.lat, cluster.lon) ||
    !Array.isArray(savedPlaces) ||
    savedPlaces.length === 0
  ) {
    return null;
  }
  const cLat = Number(cluster.lat);
  const cLon = Number(cluster.lon);
  const items = Array.isArray(cluster.items) ? cluster.items : [];

  let best = null;
  let bestDistKm = Infinity;
  for (const sp of savedPlaces) {
    if (!sp || !isValidNonNullCoord(sp.latitude, sp.longitude)) continue;
    const radiusKm = Math.max(50, Number(sp.radiusM) || 500) / 1000;
    const centerDistKm = haversineKm(sp.latitude, sp.longitude, cLat, cLon);
    if (centerDistKm > radiusKm) continue;

    let coversAllItems = true;
    for (const item of items) {
      const iLat = item?.latitude ?? item?.lat;
      const iLon = item?.longitude ?? item?.lon;
      if (!isValidCoord(iLat, iLon)) continue;
      if (
        haversineKm(sp.latitude, sp.longitude, Number(iLat), Number(iLon)) >
        radiusKm
      ) {
        coversAllItems = false;
        break;
      }
    }
    if (!coversAllItems) continue;

    if (
      centerDistKm < bestDistKm ||
      (Math.abs(centerDistKm - bestDistKm) < 1e-6 &&
        best &&
        sp.radiusM < best.radiusM)
    ) {
      bestDistKm = centerDistKm;
      best = sp;
    }
  }
  return best;
}

function buildClusterPlaceGalleryUrl(cluster, savedPlaces = []) {
  if (!cluster || !isValidNonNullCoord(cluster.lat, cluster.lon)) {
    return '';
  }
  const matchedSaved = findMatchingSavedPlaceForCluster(cluster, savedPlaces);
  if (matchedSaved) {
    return `/map/place?placeId=${encodeURIComponent(String(matchedSaved.id))}`;
  }
  const lat = roundMapCoord(cluster.lat);
  const lon = roundMapCoord(cluster.lon);
  const radiusM = computeClusterPlaceRadiusM(cluster);
  const params = new URLSearchParams();
  params.set('lat', String(lat));
  params.set('lon', String(lon));
  params.set('radiusM', String(radiusM));
  const cleanLabel = sanitizeDisplayText(cluster.label || '', 80);
  if (cleanLabel) {
    params.set('label', cleanLabel);
  }
  return `/map/place?${params.toString()}`;
}
/* v4-testable-helpers:end */

const MemoryStripThumb = memo(function MemoryStripThumb({
  item,
  targetPath,
  dateLabel,
  ariaLabel,
  isOnline,
}) {
  const directUrl = String(item.url || item.coverUrl || '').trim();
  const resolvedSrc = useMemo(
    () =>
      resolvePreviewSrc({
        key: item.previewKey || item.key,
        etag: item.previewEtag || item.etag,
        url: directUrl,
      }) || directUrl,
    [item.previewKey, item.key, item.previewEtag, item.etag, directUrl],
  );
  const [useDirectFallback, setUseDirectFallback] = useState(false);
  const [imgFailed, setImgFailed] = useState(false);
  const prevOnlineRef = useRef(isOnline);

  useEffect(() => {
    setUseDirectFallback(false);
    setImgFailed(false);
  }, [resolvedSrc]);

  useEffect(() => {
    const wasOnline = prevOnlineRef.current;
    prevOnlineRef.current = isOnline;
    if (!wasOnline && isOnline) {
      setUseDirectFallback(false);
      setImgFailed(false);
    }
  }, [isOnline]);

  const imgSrc = useDirectFallback ? directUrl : resolvedSrc;
  const showImage = Boolean(imgSrc) && !imgFailed;

  return (
    <Link to={targetPath} className={styles.memoryThumb} aria-label={ariaLabel}>
      {showImage ? (
        <img
          src={imgSrc}
          alt=""
          loading="lazy"
          decoding="async"
          className={styles.memoryThumbImg}
          onError={() => {
            if (
              !useDirectFallback &&
              directUrl &&
              directUrl !== resolvedSrc &&
              isOnline &&
              (typeof navigator === 'undefined' || navigator.onLine !== false)
            ) {
              setUseDirectFallback(true);
            } else {
              setImgFailed(true);
            }
          }}
        />
      ) : (
        <span className={styles.memoryThumbFallback} aria-hidden="true">
          <MapPin className={styles.iconSm} />
        </span>
      )}

      {item.isVideo && (
        <span className={styles.memoryVideoBadge} aria-hidden="true">
          <Play className={styles.iconXxs} />
        </span>
      )}

      {dateLabel && <span className={styles.memoryDateBadge}>{dateLabel}</span>}
    </Link>
  );
});

export default function MapPage() {
  const { lang, t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
  useTitle(t('map.title'));

  const nav = useNavigate();
  const { isOnline } = useOnlineStatus();

  const [mapData, setMapData] = useState(null);
  const [savedPlaces, setSavedPlaces] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [usingOfflineCache, setUsingOfflineCache] = useState(false);
  const [mapMode, setMapMode] = useState('silhouette');
  const [activePlacePath, setActivePlacePath] = useState('all');
  const [fitRequest, setFitRequest] = useState(null);
  const [focusPoint, setFocusPoint] = useState(null);
  const [selectedCluster, setSelectedCluster] = useState(null);
  const [chipsScrollCue, setChipsScrollCue] = useState({
    left: false,
    right: false,
  });

  const placeChipsRef = useRef(null);
  const abortRef = useRef(null);
  const requestSeqRef = useRef(0);
  const fitSeqRef = useRef(0);
  const focusSeqRef = useRef(0);
  const mapDataRef = useRef(mapData);
  mapDataRef.current = mapData;
  const savedPlacesRef = useRef(savedPlaces);
  savedPlacesRef.current = savedPlaces;
  const selectedClusterRef = useRef(selectedCluster);
  selectedClusterRef.current = selectedCluster;
  const activePlacePathRef = useRef(activePlacePath);
  activePlacePathRef.current = activePlacePath;
  const isOnlineRef = useRef(isOnline);
  isOnlineRef.current = isOnline;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const loadMapData = useCallback(
    async ({ silent = false, forceOnline = false } = {}) => {
      abortRef.current?.abort();
      abortRef.current = null;

      const offlineNow =
        !forceOnline &&
        (!isOnlineRef.current ||
          (typeof navigator !== 'undefined' && navigator.onLine === false));

      if (offlineNow) {
        if (!mapDataRef.current && typeof window !== 'undefined') {
          const cached = buildOfflineMapDataFromStorage(window.localStorage);
          if (cached) {
            setMapData(cached);
            setUsingOfflineCache(true);
            setLoadError(false);
          } else {
            setUsingOfflineCache(true);
            setLoadError(false);
          }
        }
        setMapMode('silhouette');
        setLoading(false);
        return;
      }

      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++requestSeqRef.current;
      let timedOut = false;
      const timeoutId = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, MAP_FETCH_TIMEOUT_MS);

      if (!silent) {
        setLoading(true);
      }
      setLoadError(false);

      try {
        const [res, placesRes] = await Promise.all([
          fetch(MAP_API, {
            credentials: 'include',
            headers: { Accept: 'application/json' },
            signal: controller.signal,
          }),
          fetch(PLACES_API, {
            credentials: 'include',
            headers: { Accept: 'application/json' },
            signal: controller.signal,
          }).catch(() => null),
        ]);

        if (
          !mountedRef.current ||
          requestSeqRef.current !== seq ||
          controller.signal.aborted
        ) {
          return;
        }

        if (res.status === 401 || placesRes?.status === 401) {
          invalidateSessionCache();
          invalidateAllGalleryCaches();
          void clearAllOfflineCaches({ preserveShell: true });
          nav('/login?reason=expired', { replace: true });
          return;
        }

        const { data } = await parseApiResponse(
          res,
          tRef.current('errors.generic'),
        );
        if (
          !mountedRef.current ||
          requestSeqRef.current !== seq ||
          controller.signal.aborted
        ) {
          return;
        }

        if (placesRes && placesRes.ok) {
          try {
            const parsedPlaces = await placesRes.json();
            if (
              mountedRef.current &&
              requestSeqRef.current === seq &&
              !controller.signal.aborted
            ) {
              setSavedPlaces(sanitizeSavedPlacesPayload(parsedPlaces));
            }
          } catch {
            // ignore malformed saved places payload
          }
        }

        const sanitized = sanitizeMapPayload(data);
        const firstSignedUrl =
          sanitized.items.find((it) => it.url)?.url ||
          sanitized.albumPins.find((pin) => pin.coverUrl)?.coverUrl ||
          '';
        if (firstSignedUrl) {
          pinAllowedS3OriginFromUrl(firstSignedUrl);
        }

        setMapData(sanitized);
        setUsingOfflineCache(false);
        setLoadError(false);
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
        if (!mapDataRef.current && typeof window !== 'undefined') {
          const cached = buildOfflineMapDataFromStorage(window.localStorage);
          if (cached) {
            setMapData(cached);
            setUsingOfflineCache(true);
            setLoadError(false);
            return;
          }
        }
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
    },
    [nav],
  );

  useEffect(() => {
    void loadMapData();
  }, [loadMapData]);

  useEffect(() => {
    const onNetworkRestored = () => {
      void loadMapData({
        silent: Boolean(mapDataRef.current),
        forceOnline: true,
      });
    };
    window.addEventListener('pg:network-restored', onNetworkRestored);
    return () => {
      window.removeEventListener('pg:network-restored', onNetworkRestored);
    };
  }, [loadMapData]);

  const { mapPoints, places } = useMemo(
    () => buildMapPointsAndPlaces(mapData),
    [mapData],
  );

  const handleSelectAllPlaces = useCallback(() => {
    setActivePlacePath('all');
    setSelectedCluster(null);
    fitSeqRef.current += 1;
    setFitRequest({
      points: mapPoints,
      seq: fitSeqRef.current,
    });
  }, [mapPoints]);

  const handleSelectPlace = useCallback((place) => {
    setActivePlacePath(place.folderPath);
    setSelectedCluster(null);
    fitSeqRef.current += 1;
    setFitRequest({
      points:
        Array.isArray(place.points) && place.points.length > 0
          ? place.points
          : [{ latitude: place.lat, longitude: place.lon }],
      seq: fitSeqRef.current,
    });
  }, []);

  const handleSelectSavedPlace = useCallback(
    (savedPlace) => {
      if (!savedPlace) return;
      const chipKey = `saved:${savedPlace.id}`;
      if (activePlacePathRef.current === chipKey) {
        nav(`/map/place?placeId=${encodeURIComponent(String(savedPlace.id))}`);
        return;
      }
      setActivePlacePath(chipKey);
      setSelectedCluster(null);
      focusSeqRef.current += 1;
      setFocusPoint({
        lat: savedPlace.latitude,
        lon: savedPlace.longitude,
        zoom: 14,
        seq: focusSeqRef.current,
      });
    },
    [nav],
  );

  const handleClusterSelect = useCallback(
    (cluster, mapMeta) => {
      if (!cluster) return;
      // If a wide multi-region cluster merges distant cities, zoom in smoothly first
      const currentZoom = Number.isFinite(Number(mapMeta?.zoom))
        ? Number(mapMeta.zoom)
        : 0;
      if (cluster.items.length > 1 && Number(cluster.spreadDeg) > 1.2) {
        setSelectedCluster(null);
        fitSeqRef.current += 1;
        setFitRequest({
          points: cluster.items,
          minZoom: Math.min(15, Math.max(currentZoom + 1.5, 6)),
          maxZoom: 15,
          seq: fitSeqRef.current,
        });
        return;
      }
      // 2nd tap on an already-selected local pin opens the dedicated Place Gallery directly
      if (
        selectedClusterRef.current &&
        selectedClusterRef.current.id === cluster.id
      ) {
        const placeUrl = buildClusterPlaceGalleryUrl(
          cluster,
          savedPlacesRef.current,
        );
        if (placeUrl) {
          nav(placeUrl);
          return;
        }
      }
      setSelectedCluster(cluster);
    },
    [nav],
  );

  const clusterPrimaryFolder = useMemo(() => {
    if (!selectedCluster || !Array.isArray(selectedCluster.items)) return '';
    const first = selectedCluster.items.find((it) => it?.folderPath);
    return first ? normalizeFolderPath(first.folderPath) : '';
  }, [selectedCluster]);

  const clusterPlaceUrl = useMemo(
    () => buildClusterPlaceGalleryUrl(selectedCluster, savedPlaces),
    [selectedCluster, savedPlaces],
  );

  const placesTotal = mapData?.totals?.mappedAlbums || places.length;
  const photosTotal = mapData?.totals?.geoItems || mapData?.items?.length || 0;
  const showEmpty = !loading && !loadError && mapPoints.length === 0;
  const showChips = !showEmpty && (places.length > 1 || savedPlaces.length > 0);

  const updateChipsScrollCue = useCallback(() => {
    const el = placeChipsRef.current;
    if (!el) {
      setChipsScrollCue((prev) =>
        prev.left || prev.right ? { left: false, right: false } : prev,
      );
      return;
    }
    const left = el.scrollLeft > 4;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
    setChipsScrollCue((prev) =>
      prev.left === left && prev.right === right ? prev : { left, right },
    );
  }, []);

  useEffect(() => {
    if (!showChips) {
      setChipsScrollCue((prev) =>
        prev.left || prev.right ? { left: false, right: false } : prev,
      );
      return undefined;
    }
    const el = placeChipsRef.current;
    if (!el) return undefined;
    updateChipsScrollCue();
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(updateChipsScrollCue);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', updateChipsScrollCue, { passive: true });
    return () => window.removeEventListener('resize', updateChipsScrollCue);
  }, [showChips, places.length, savedPlaces.length, updateChipsScrollCue]);

  return (
    <main className={styles.page}>
      <header className={styles.topHeader}>
        <Link to="/" className={styles.backLink} aria-label={t('nav.homeAria')}>
          <ArrowLeft className={styles.backArrow} aria-hidden="true" />
          <BrandLogo size={18} decorative />
          <span className={styles.backLabel}>{t('common.albums')}</span>
        </Link>

        <div className={styles.titleBlock}>
          <h1 className={styles.title}>{t('map.title')}</h1>
          {mapData && mapPoints.length > 0 && (
            <div className={styles.summaryPills}>
              <span className={styles.summaryPill}>
                {t('map.placesCount', {
                  count: formatNumber(placesTotal, lang),
                })}
              </span>
              {photosTotal > 0 && (
                <span className={styles.summaryPill}>
                  {t('map.photosCount', {
                    count: formatNumber(photosTotal, lang),
                  })}
                </span>
              )}
            </div>
          )}
        </div>

        <div className={styles.headerRight}>
          {(!isOnline || usingOfflineCache) && (
            <span className={styles.offlineBadge}>
              <WifiOff className={styles.iconXs} aria-hidden="true" />
              <span>{t('map.offlineSilhouetteNote')}</span>
            </span>
          )}

          <button
            type="button"
            className={styles.refreshBtn}
            onClick={() => void loadMapData()}
            disabled={loading || !isOnline}
            aria-label={t('common.refresh')}
            title={t('common.refresh')}
          >
            <RefreshCw
              className={`${styles.iconXs} ${loading ? styles.spinIcon : ''}`}
              aria-hidden="true"
            />
          </button>

          <AccountMenu />
        </div>
      </header>

      {/* Compact mobile offline note when header badge is hidden */}
      {(!isOnline || usingOfflineCache) && (
        <div className={styles.offlineMobileNote} role="status">
          <WifiOff className={styles.iconXs} aria-hidden="true" />
          <span>{t('map.offlineSilhouetteNote')}</span>
        </div>
      )}

      {/* Place Chips ("пазлы воспоминаний") + Saved Places */}
      {showChips && (
        <div
          className={`${styles.placeChipsWrap} ${
            chipsScrollCue.left ? styles.placeChipsFadeLeft : ''
          } ${chipsScrollCue.right ? styles.placeChipsFadeRight : ''}`}
        >
          <nav
            ref={placeChipsRef}
            className={styles.placeChips}
            aria-label={t('map.subtitle')}
            onScroll={updateChipsScrollCue}
          >
            <button
              type="button"
              className={`${styles.placeChip} ${
                activePlacePath === 'all' ? styles.placeChipActive : ''
              }`}
              aria-pressed={activePlacePath === 'all'}
              onClick={handleSelectAllPlaces}
            >
              <Compass className={styles.iconXs} aria-hidden="true" />
              <span>{t('common.all')}</span>
            </button>

            {savedPlaces.map((savedPlace) => {
              const safeName = sanitizeDisplayText(savedPlace.name, 38);
              const chipKey = `saved:${savedPlace.id}`;
              const active = activePlacePath === chipKey;
              const placeUrl = `/map/place?placeId=${encodeURIComponent(String(savedPlace.id))}`;
              return (
                <div
                  key={chipKey}
                  className={`${styles.savedPlacePill} ${
                    active ? styles.savedPlacePillActive : ''
                  }`}
                >
                  <button
                    type="button"
                    className={styles.savedPlaceBtn}
                    aria-pressed={active}
                    onClick={() => handleSelectSavedPlace(savedPlace)}
                  >
                    <Bookmark
                      className={styles.savedPlaceIcon}
                      aria-hidden="true"
                    />
                    <span className={styles.placeChipLabel}>{safeName}</span>
                  </button>
                  <Link
                    to={placeUrl}
                    className={styles.savedPlaceOpenLink}
                    aria-label={`${safeName} — ${t('map.viewAllNearby')}`}
                    title={t('map.viewAllNearby')}
                  >
                    <ArrowUpRight
                      className={styles.iconXs}
                      aria-hidden="true"
                    />
                  </Link>
                </div>
              );
            })}

            {savedPlaces.length > 0 && places.length > 0 && (
              <span className={styles.chipsDivider} aria-hidden="true" />
            )}

            {places.map((place) => {
              const safeLabel = sanitizeDisplayText(place.label, 38);
              const active = activePlacePath === place.folderPath;
              return (
                <button
                  key={place.folderPath}
                  type="button"
                  className={`${styles.placeChip} ${
                    active ? styles.placeChipActive : ''
                  }`}
                  aria-pressed={active}
                  onClick={() => handleSelectPlace(place)}
                >
                  <span className={styles.placeChipLabel}>{safeLabel}</span>
                  <span className={styles.placeChipCount}>
                    {formatNumber(place.count, lang)}
                  </span>
                </button>
              );
            })}
          </nav>
        </div>
      )}

      {/* Main Map Stage */}
      {!mapData && loading ? (
        <section className={styles.skeletonStage} aria-hidden="true">
          <div className={styles.skeletonGlow} />
        </section>
      ) : !mapData && loadError ? (
        <section className={styles.stateBox} role="alert">
          <p className={styles.stateText}>{t('errors.generic')}</p>
          <button
            type="button"
            className={styles.primaryBtn}
            onClick={() => void loadMapData()}
          >
            {t('common.retry')}
          </button>
        </section>
      ) : showEmpty ? (
        <section className={styles.emptyStage}>
          <div className={styles.emptyBackdrop} aria-hidden="true">
            <PhotoMap
              points={[]}
              compact
              interactive={false}
              mode="silhouette"
              height="100%"
            />
          </div>
          <div className={styles.emptyCard}>
            <span className={styles.emptyEmblem} aria-hidden="true">
              <MapPin className={styles.iconLg} />
            </span>
            <h2 className={styles.emptyTitle}>{t('map.emptyTitle')}</h2>
            <p className={styles.emptyDesc}>{t('map.emptyDescription')}</p>
            <Link to="/" className={styles.primaryBtn}>
              {t('header.backToAlbums')}
            </Link>
          </div>
        </section>
      ) : (
        <section className={styles.mapStage}>
          <PhotoMap
            points={mapPoints}
            mode={mapMode}
            onModeChange={setMapMode}
            mapConfig={mapData?.config}
            interactive
            focusPoint={focusPoint}
            fitRequest={fitRequest}
            selectedKey={selectedCluster?.id || null}
            onClusterSelect={handleClusterSelect}
            height="100%"
            className={styles.mapCanvas}
          />

          {/* Interactive Memory Strip */}
          {selectedCluster && (
            <aside className={styles.memoryStrip} aria-live="polite">
              <div className={styles.stripHeader}>
                {clusterPlaceUrl ? (
                  <Link to={clusterPlaceUrl} className={styles.stripTitleLink}>
                    <h2 className={styles.stripTitle}>
                      {sanitizeDisplayText(selectedCluster.label, 60) ||
                        t('map.clusterTitle', {
                          count: formatNumber(selectedCluster.count, lang),
                        })}
                    </h2>
                    <span className={styles.stripCount}>
                      {formatNumber(selectedCluster.count, lang)}
                    </span>
                    <ArrowUpRight
                      className={styles.stripTitleArrow}
                      aria-hidden="true"
                    />
                  </Link>
                ) : (
                  <div className={styles.stripTitleGroup}>
                    <h2 className={styles.stripTitle}>
                      {sanitizeDisplayText(selectedCluster.label, 60) ||
                        t('map.clusterTitle', {
                          count: formatNumber(selectedCluster.count, lang),
                        })}
                    </h2>
                    <span className={styles.stripCount}>
                      {t('map.clusterTitle', {
                        count: formatNumber(selectedCluster.count, lang),
                      })}
                    </span>
                  </div>
                )}

                <div className={styles.stripActions}>
                  {clusterPlaceUrl && (
                    <Link
                      to={clusterPlaceUrl}
                      className={styles.viewAllAtPlaceLink}
                    >
                      <Images className={styles.iconXs} aria-hidden="true" />
                      <span>
                        {t('map.viewAllAtPlace', {
                          count: formatNumber(selectedCluster.count, lang),
                        })}
                      </span>
                    </Link>
                  )}

                  {clusterPrimaryFolder && (
                    <Link
                      to={buildAlbumRoute(clusterPrimaryFolder)}
                      className={styles.openAlbumLink}
                    >
                      <FolderOpen
                        className={styles.iconXs}
                        aria-hidden="true"
                      />
                      <span>{t('map.openAlbum')}</span>
                    </Link>
                  )}
                </div>

                <button
                  type="button"
                  className={styles.stripCloseBtn}
                  onClick={() => setSelectedCluster(null)}
                  aria-label={t('map.closePanel')}
                >
                  <X className={styles.iconSm} aria-hidden="true" />
                </button>
              </div>

              <div className={styles.stripThumbRow}>
                {selectedCluster.items.map((item, idx) => {
                  const targetPath = item.isAlbumPin
                    ? buildAlbumRoute(item.folderPath)
                    : buildAlbumRoute(item.folderPath, item.key);
                  const dateLabel = item.takenAt
                    ? formatShortDate(item.takenAt, lang)
                    : '';
                  const ariaLabel = item.isAlbumPin
                    ? `${t('map.openAlbum')}: ${sanitizeDisplayText(item.albumTitle || item.label, 50)}`
                    : t('map.openPhoto');

                  return (
                    <MemoryStripThumb
                      key={item.key || `${selectedCluster.id}-${idx}`}
                      item={item}
                      targetPath={targetPath}
                      dateLabel={dateLabel}
                      ariaLabel={ariaLabel}
                      isOnline={isOnline}
                    />
                  );
                })}
              </div>
            </aside>
          )}
        </section>
      )}
    </main>
  );
}
