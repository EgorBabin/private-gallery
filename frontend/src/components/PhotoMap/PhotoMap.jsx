import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Globe,
  Info,
  Layers,
  LocateFixed,
  MapPin,
  Minus,
  Plus,
} from 'lucide-react';
import { SEA_CUTOUTS, WORLD_LANDMASSES } from '@/data/worldContinents';
import {
  HYDROLOGY_LAKES,
  RIVER_TIER1,
  RIVER_TIER2,
} from '@/data/worldHydrology';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { useI18n } from '@/i18n';
import {
  MAX_CENTER_LAT,
  MAX_MAP_ZOOM,
  MIN_COMPACT_MAP_ZOOM,
  MIN_MAP_ZOOM,
  TILE_SIZE,
  clampZoom,
  clusterMapPoints,
  computeMetricRings,
  computeSmartViewport,
  computeViewportGraticule,
  extractPointCoords,
  getVisibleTiles,
  lonLatToScreenPx,
  lonLatToWorldPx,
  normalizeLon,
  polylineToSmoothMercatorPath,
  ringToMercatorPath,
  screenPxToLonLat,
  worldPxToLonLat,
} from '@/utils/mapMath';
import { resolvePreviewSrc } from '@/utils/offlinePreviewCache';
import styles from './PhotoMap.module.css';

const DRAG_CLICK_THRESHOLD_PX = 6;
const FLY_DURATION_MS = 280;
const SINGLE_TILE_RETRY_DELAY_MS = 350;
const MAX_RADAR_ANCHORS = 6;
const EMPTY_GRATICULE = {
  linesPath: '',
  ticksPath: '',
  lonLabels: [],
  latLabels: [],
};

// Precompute static zoom-0 Web Mercator SVG paths once at module load
// so pan & pinch-zoom only update a single SVG <g transform="..."> at 60fps.
const LANDMASS_PATHS = WORLD_LANDMASSES.map((entry) => ({
  id: entry.id,
  d: ringToMercatorPath(entry.ring),
}));

const SEA_PATHS = SEA_CUTOUTS.map((entry) => ({
  id: entry.id,
  d: ringToMercatorPath(entry.ring),
}));

const HYDROLOGY_LAKES_PATH = HYDROLOGY_LAKES.map((entry) =>
  ringToMercatorPath(entry.ring),
)
  .filter(Boolean)
  .join('');

const RIVER_TIER1_PATH = RIVER_TIER1.map((entry) =>
  polylineToSmoothMercatorPath(entry.coords),
)
  .filter(Boolean)
  .join('');

const RIVER_TIER2_PATH = RIVER_TIER2.map((entry) =>
  polylineToSmoothMercatorPath(entry.coords),
)
  .filter(Boolean)
  .join('');

const WORLD_COPIES = [-TILE_SIZE, 0, TILE_SIZE];
const RADAR_LABEL_MIN_DIST_PX = 160;

function computeRiverOpacity(zoom, fadeStart, fadeEnd) {
  if (zoom < fadeStart) return 0;
  let opacity = 1;
  if (zoom < fadeEnd) {
    opacity = (zoom - fadeStart) / (fadeEnd - fadeStart);
  } else if (zoom > 10.5) {
    const soften = Math.min(1, (zoom - 10.5) / 2.5);
    opacity = 1 - soften * 0.35;
  }
  const clamped = Math.max(0, Math.min(1, opacity));
  return Math.round(clamped * 100) / 100;
}

function getLocalPoint(el, clientX, clientY) {
  const rect = el.getBoundingClientRect();
  const layoutW = el.clientWidth;
  const layoutH = el.clientHeight;
  const scaleX = rect.width > 0 && layoutW > 0 ? layoutW / rect.width : 1;
  const scaleY = rect.height > 0 && layoutH > 0 ? layoutH / rect.height : 1;
  return {
    x: (clientX - rect.left) * scaleX,
    y: (clientY - rect.top) * scaleY,
  };
}

function clampCenterLat(lat) {
  const num = Number(lat);
  if (!Number.isFinite(num)) return 0;
  return Math.max(-MAX_CENTER_LAT, Math.min(MAX_CENTER_LAT, num));
}

function prefersReducedMotion() {
  if (typeof window === 'undefined' || !window.matchMedia) {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function buildPointsSignature(points) {
  if (!Array.isArray(points) || points.length === 0) return 'empty';
  let first = '';
  let last = '';
  let count = 0;
  let latSum = 0;
  let lonSum = 0;
  for (let i = 0; i < points.length; i += 1) {
    const coords = extractPointCoords(points[i]);
    if (!coords) continue;
    count += 1;
    latSum += coords.lat;
    lonSum += coords.lon;
    const tag = `${coords.lat.toFixed(3)},${coords.lon.toFixed(3)}`;
    if (!first) first = tag;
    last = tag;
  }
  if (count === 0) return 'empty';
  return `${count}:${first}:${last}:${latSum.toFixed(2)}:${lonSum.toFixed(2)}`;
}

function formatPinCount(count) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  if (n > 99) return '99+';
  return String(n);
}

const SilhouetteWorldLayer = memo(function SilhouetteWorldLayer({
  tier1RiverOpacity,
  tier2RiverOpacity,
}) {
  return (
    <>
      {WORLD_COPIES.map((offsetX) => (
        <g
          key={offsetX}
          transform={offsetX === 0 ? undefined : `translate(${offsetX} 0)`}
        >
          {LANDMASS_PATHS.map((land) => (
            <path
              key={land.id}
              d={land.d}
              className={styles.landmass}
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {SEA_PATHS.map((sea) => (
            <path
              key={sea.id}
              d={sea.d}
              className={styles.seaCutout}
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {HYDROLOGY_LAKES_PATH && (
            <path
              d={HYDROLOGY_LAKES_PATH}
              className={styles.seaCutout}
              vectorEffect="non-scaling-stroke"
            />
          )}
          {tier1RiverOpacity > 0.01 && RIVER_TIER1_PATH && (
            <path
              d={RIVER_TIER1_PATH}
              className={styles.riverTier1}
              style={{ opacity: tier1RiverOpacity }}
              vectorEffect="non-scaling-stroke"
            />
          )}
          {tier2RiverOpacity > 0.01 && RIVER_TIER2_PATH && (
            <path
              d={RIVER_TIER2_PATH}
              className={styles.riverTier2}
              style={{ opacity: tier2RiverOpacity }}
              vectorEffect="non-scaling-stroke"
            />
          )}
        </g>
      ))}
    </>
  );
});

const StreetTileImg = memo(function StreetTileImg({
  tile,
  retryEpoch = 0,
  onLoad,
  onError,
}) {
  const imgRef = useRef(null);
  const prevUrlRef = useRef(tile.url);
  const prevRetryEpochRef = useRef(retryEpoch);
  const [status, setStatus] = useState('loading');

  useEffect(() => {
    const urlChanged = prevUrlRef.current !== tile.url;
    prevUrlRef.current = tile.url;
    const retryChanged = prevRetryEpochRef.current !== retryEpoch;
    prevRetryEpochRef.current = retryEpoch;

    if (urlChanged) {
      const el = imgRef.current;
      setStatus(
        el && el.complete && el.naturalWidth > 0 ? 'loaded' : 'loading',
      );
      return;
    }

    if (retryChanged) {
      setStatus((prev) => (prev === 'error' ? 'loading' : prev));
    }
  }, [tile.url, retryEpoch]);

  useEffect(() => {
    if (status !== 'loading') return;
    const el = imgRef.current;
    if (el && el.complete && el.naturalWidth > 0) {
      setStatus('loaded');
    }
  }, [status, tile.url]);

  useEffect(() => {
    if (status === 'loaded') {
      onLoad?.(tile.key, retryEpoch);
    }
  }, [status, tile.key, retryEpoch, onLoad]);

  if (status === 'error') {
    return null;
  }

  return (
    <img
      ref={imgRef}
      src={tile.url}
      alt=""
      aria-hidden="true"
      draggable={false}
      decoding="async"
      className={`${styles.tileImg} ${
        status === 'loaded' ? styles.tileImgLoaded : ''
      }`}
      style={{
        left: `${tile.left}px`,
        top: `${tile.top}px`,
        width: `${tile.width}px`,
        height: `${tile.height}px`,
      }}
      onLoad={() => {
        setStatus('loaded');
        onLoad?.(tile.key, retryEpoch);
      }}
      onError={() => {
        setStatus('error');
        onError?.(tile.key, retryEpoch);
      }}
    />
  );
});

const ClusterPin = memo(function ClusterPin({
  cluster,
  compact,
  interactive,
  selected,
  isOnline,
  onSelect,
}) {
  const rep = cluster.representative || {};
  const directUrl = String(rep.url || rep.coverUrl || '').trim();
  const resolvedSrc = useMemo(
    () =>
      resolvePreviewSrc({
        key: rep.key || rep.previewKey,
        previewKey: rep.previewKey,
        etag: rep.etag || rep.previewEtag,
        previewEtag: rep.previewEtag,
        url: directUrl,
      }) || directUrl,
    [rep.key, rep.previewKey, rep.etag, rep.previewEtag, directUrl],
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
  const showCount = cluster.count > 1;

  const pinClassName = [
    styles.pin,
    compact ? styles.pinCompact : '',
    cluster.isAlbumPin ? styles.pinAlbum : styles.pinPhoto,
    selected ? styles.pinSelected : '',
  ]
    .filter(Boolean)
    .join(' ');

  const transformStyle = {
    transform: `translate3d(${cluster.x.toFixed(1)}px, ${cluster.y.toFixed(1)}px, 0) translate(-50%, -50%)`,
  };

  const innerContent = (
    <>
      <span className={styles.pinCircle}>
        {showImage ? (
          <img
            src={imgSrc}
            alt=""
            draggable={false}
            loading="lazy"
            decoding="async"
            className={styles.pinThumb}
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
          <span className={styles.pinFallback} aria-hidden="true">
            <MapPin className={styles.pinFallbackIcon} />
          </span>
        )}
      </span>
      {showCount && (
        <span className={styles.pinBadge} aria-hidden="true">
          {formatPinCount(cluster.count)}
        </span>
      )}
    </>
  );

  if (!interactive || compact) {
    return (
      <div className={pinClassName} style={transformStyle} aria-hidden="true">
        {innerContent}
      </div>
    );
  }

  const labelPart = cluster.label ? `${cluster.label}, ` : '';
  const ariaLabel = `${labelPart}${cluster.count}`;

  return (
    <button
      type="button"
      className={pinClassName}
      style={transformStyle}
      aria-label={ariaLabel}
      aria-pressed={selected ? 'true' : undefined}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        onSelect?.(cluster);
      }}
    >
      {innerContent}
    </button>
  );
});

export function PhotoMap({
  points = [],
  mode,
  onModeChange,
  mapConfig,
  compact = false,
  interactive,
  pickMode = false,
  pickedPoint = null,
  onPick,
  focusPoint = null,
  fitRequest = null,
  selectedKey = null,
  onClusterSelect,
  height,
  className = '',
}) {
  const { t } = useI18n();
  const { isOnline } = useOnlineStatus();
  const uid = useId();
  const blueGlowId = `${uid}-glow-blue`;
  const tealGlowId = `${uid}-glow-teal`;

  const isInteractive =
    interactive !== undefined ? Boolean(interactive) : !compact;
  const streetsAllowedByConfig = mapConfig?.streetsEnabled !== false;
  const canUseStreets = streetsAllowedByConfig && isOnline;
  const tileInvert = mapConfig?.tileInvert !== false;
  const attribution =
    typeof mapConfig?.attribution === 'string' && mapConfig.attribution.trim()
      ? mapConfig.attribution.trim()
      : '© OpenStreetMap contributors';

  const [internalMode, setInternalMode] = useState(
    mode === 'streets' ? 'streets' : 'silhouette',
  );
  const [streetsUnavailableFallback, setStreetsUnavailableFallback] =
    useState(false);
  const requestedMode = mode !== undefined ? mode : internalMode;
  const wantsStreets = requestedMode === 'streets' && canUseStreets;
  const effectiveMode =
    wantsStreets && !streetsUnavailableFallback ? 'streets' : 'silhouette';
  const preferCompactCityZoom = compact && effectiveMode === 'streets';

  const containerRef = useRef(null);
  const [size, setSize] = useState(() => ({
    width: compact ? 360 : 720,
    height: typeof height === 'number' ? height : compact ? 132 : 420,
  }));
  const [measured, setMeasured] = useState(false);
  const sizeRef = useRef(size);
  sizeRef.current = size;

  const [viewport, setViewport] = useState(() =>
    computeSmartViewport(points, size.width, size.height, {
      compact,
      preferCityZoom: preferCompactCityZoom,
    }),
  );
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;

  const [dragging, setDragging] = useState(false);
  const [tileRetryEpoch, setTileRetryEpoch] = useState(0);

  const effectiveModeRef = useRef(effectiveMode);
  effectiveModeRef.current = effectiveMode;
  const tileRetryEpochRef = useRef(tileRetryEpoch);
  tileRetryEpochRef.current = tileRetryEpoch;
  const visibleTilesRef = useRef([]);
  const tileResultsRef = useRef(new Map());
  const singleTileRetryRef = useRef({ key: null, targetEpoch: -1 });
  const singleTileRetryTimerRef = useRef(null);

  const clearSingleTileRetryTimer = useCallback(() => {
    if (singleTileRetryTimerRef.current !== null) {
      window.clearTimeout(singleTileRetryTimerRef.current);
      singleTileRetryTimerRef.current = null;
    }
  }, []);

  const animFrameRef = useRef(null);
  const moveRafRef = useRef(null);
  const activePointersRef = useRef(new Map());
  const gestureRef = useRef({
    moved: false,
    startX: 0,
    startY: 0,
    hadMultiTouch: false,
  });
  const lastAutoFrameSigRef = useRef('');
  const userInteractedRef = useRef(false);
  const externalFocusAppliedRef = useRef(false);

  const minAllowedZoom = compact ? MIN_COMPACT_MAP_ZOOM : MIN_MAP_ZOOM;

  const cancelAnimation = useCallback(() => {
    if (animFrameRef.current !== null) {
      cancelAnimationFrame(animFrameRef.current);
      animFrameRef.current = null;
    }
  }, []);

  const cancelMoveRaf = useCallback(() => {
    if (moveRafRef.current !== null) {
      cancelAnimationFrame(moveRafRef.current);
      moveRafRef.current = null;
    }
  }, []);

  const commitViewport = useCallback(
    (next) => {
      cancelMoveRaf();
      const clamped = {
        centerLat: clampCenterLat(next.centerLat),
        centerLon: normalizeLon(next.centerLon),
        zoom: clampZoom(next.zoom, minAllowedZoom, MAX_MAP_ZOOM),
      };
      viewportRef.current = clamped;
      setViewport(clamped);
    },
    [cancelMoveRaf, minAllowedZoom],
  );

  const scheduleViewportUpdate = useCallback(
    (next) => {
      const clamped = {
        centerLat: clampCenterLat(next.centerLat),
        centerLon: normalizeLon(next.centerLon),
        zoom: clampZoom(next.zoom, minAllowedZoom, MAX_MAP_ZOOM),
      };
      viewportRef.current = clamped;
      if (typeof requestAnimationFrame !== 'function') {
        setViewport(clamped);
        return;
      }
      if (moveRafRef.current === null) {
        moveRafRef.current = requestAnimationFrame(() => {
          moveRafRef.current = null;
          setViewport(viewportRef.current);
        });
      }
    },
    [minAllowedZoom],
  );

  const animateToViewport = useCallback(
    (target) => {
      cancelAnimation();
      cancelMoveRaf();
      const dest = {
        centerLat: clampCenterLat(target.centerLat),
        centerLon: normalizeLon(target.centerLon),
        zoom: clampZoom(target.zoom, minAllowedZoom, MAX_MAP_ZOOM),
      };

      if (
        prefersReducedMotion() ||
        typeof requestAnimationFrame !== 'function'
      ) {
        commitViewport(dest);
        return;
      }

      const start = viewportRef.current;
      const startTime = performance.now();
      let dLon = dest.centerLon - start.centerLon;
      if (dLon > 180) dLon -= 360;
      if (dLon < -180) dLon += 360;
      const dLat = dest.centerLat - start.centerLat;
      const dZoom = dest.zoom - start.zoom;

      if (
        Math.abs(dLat) < 1e-5 &&
        Math.abs(dLon) < 1e-5 &&
        Math.abs(dZoom) < 1e-3
      ) {
        commitViewport(dest);
        return;
      }

      const step = (now) => {
        const elapsed = now - startTime;
        const progress = Math.min(1, elapsed / FLY_DURATION_MS);
        const eased = 1 - Math.pow(1 - progress, 3);
        commitViewport({
          centerLat: start.centerLat + dLat * eased,
          centerLon: start.centerLon + dLon * eased,
          zoom: start.zoom + dZoom * eased,
        });
        if (progress < 1) {
          animFrameRef.current = requestAnimationFrame(step);
        } else {
          animFrameRef.current = null;
        }
      };

      animFrameRef.current = requestAnimationFrame(step);
    },
    [cancelAnimation, cancelMoveRaf, commitViewport, minAllowedZoom],
  );

  useEffect(
    () => () => {
      cancelAnimation();
      cancelMoveRaf();
      clearSingleTileRetryTimer();
    },
    [cancelAnimation, cancelMoveRaf, clearSingleTileRetryTimer],
  );

  // Clear temporary Streets outage fallback when Streets is no longer requested/available
  useEffect(() => {
    if (!wantsStreets) {
      clearSingleTileRetryTimer();
      singleTileRetryRef.current = { key: null, targetEpoch: -1 };
      setStreetsUnavailableFallback(false);
    }
  }, [wantsStreets, clearSingleTileRetryTimer]);

  // Retry failed Street tiles automatically when network connectivity recovers
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onNetworkRestored = () => {
      clearSingleTileRetryTimer();
      singleTileRetryRef.current = { key: null, targetEpoch: -1 };
      setStreetsUnavailableFallback(false);
      setTileRetryEpoch((prev) => prev + 1);
    };
    window.addEventListener('pg:network-restored', onNetworkRestored);
    return () => {
      window.removeEventListener('pg:network-restored', onNetworkRestored);
    };
  }, [clearSingleTileRetryTimer]);

  // Measure actual container layout pixel dimensions cleanly
  // (clientWidth/clientHeight stay accurate during CSS scale() open animations)
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return undefined;

    const measure = () => {
      const width = el.clientWidth;
      const height = el.clientHeight;
      if (width <= 0 || height <= 0) return;
      const nextW = Math.max(80, Math.round(width));
      const nextH = Math.max(60, Math.round(height));
      sizeRef.current = { width: nextW, height: nextH };
      setSize((prev) =>
        prev.width === nextW && prev.height === nextH
          ? prev
          : { width: nextW, height: nextH },
      );
      setMeasured(true);
    };

    measure();
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', measure, { passive: true });
    return () => window.removeEventListener('resize', measure);
  }, []);

  const pointsSig = useMemo(() => buildPointsSignature(points), [points]);

  // Smart auto-framing using live measured container dimensions
  useEffect(() => {
    if (compact) {
      const framed = computeSmartViewport(points, size.width, size.height, {
        compact: true,
        preferCityZoom: preferCompactCityZoom,
      });
      commitViewport(framed);
      lastAutoFrameSigRef.current = pointsSig;
      return;
    }

    if (!measured) {
      return;
    }

    if (externalFocusAppliedRef.current) {
      lastAutoFrameSigRef.current = pointsSig;
      return;
    }

    const sigChanged = lastAutoFrameSigRef.current !== pointsSig;
    const hadPointsBefore =
      lastAutoFrameSigRef.current !== '' &&
      lastAutoFrameSigRef.current !== 'empty';
    if (sigChanged) {
      lastAutoFrameSigRef.current = pointsSig;
    }

    // Re-frame automatically on initial measure, resize before user pan/zoom,
    // or when points transition from empty to loaded
    if (userInteractedRef.current && (!sigChanged || hadPointsBefore)) {
      return;
    }

    if (pointsSig === 'empty' && pickedPoint) {
      const pickedCoords = extractPointCoords(pickedPoint);
      if (pickedCoords) {
        commitViewport({
          centerLat: pickedCoords.lat,
          centerLon: pickedCoords.lon,
          zoom: Math.max(viewportRef.current.zoom, 10),
        });
        return;
      }
    }

    const framed = computeSmartViewport(points, size.width, size.height, {
      compact: false,
    });
    commitViewport(framed);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    pointsSig,
    compact,
    preferCompactCityZoom,
    measured,
    size.width,
    size.height,
    commitViewport,
  ]);

  // Respond to external fitRequest (e.g. Place Chips, Fit All, Cluster Zoom) using live sizeRef
  useEffect(() => {
    if (!fitRequest || typeof fitRequest !== 'object') return;
    const targetPoints =
      Array.isArray(fitRequest.points) && fitRequest.points.length > 0
        ? fitRequest.points
        : points;
    const maxZ =
      Number.isFinite(Number(fitRequest.maxZoom)) &&
      Number(fitRequest.maxZoom) > 0
        ? Number(fitRequest.maxZoom)
        : 15;
    const framed = computeSmartViewport(
      targetPoints,
      sizeRef.current.width,
      sizeRef.current.height,
      { compact: false, maxZoom: maxZ },
    );
    const minZ = Number(fitRequest.minZoom);
    const target = {
      centerLat: framed.centerLat,
      centerLon: framed.centerLon,
      zoom:
        Number.isFinite(minZ) && minZ > 0
          ? clampZoom(Math.max(framed.zoom, minZ), MIN_MAP_ZOOM, MAX_MAP_ZOOM)
          : framed.zoom,
    };
    userInteractedRef.current = true;
    if (fitRequest.animate === false) {
      cancelAnimation();
      commitViewport(target);
    } else {
      animateToViewport(target);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitRequest, animateToViewport, cancelAnimation, commitViewport]);

  const focusLat = focusPoint?.lat ?? focusPoint?.latitude;
  const focusLon = focusPoint?.lon ?? focusPoint?.longitude;
  const focusZoom = focusPoint?.zoom;
  const focusSeq = focusPoint?.seq;

  // Respond to external focusPoint changes smoothly (including re-clicking same chip)
  useEffect(() => {
    const coords = extractPointCoords(focusPoint);
    if (!coords) return;
    userInteractedRef.current = true;
    externalFocusAppliedRef.current = true;
    const targetZoom =
      Number.isFinite(Number(focusZoom)) && Number(focusZoom) > 0
        ? Number(focusZoom)
        : Math.max(viewportRef.current.zoom, 11.5);
    animateToViewport({
      centerLat: coords.lat,
      centerLon: coords.lon,
      zoom: targetZoom,
    });
  }, [focusPoint, focusLat, focusLon, focusZoom, focusSeq, animateToViewport]);

  const zoomAtPoint = useCallback(
    (deltaZoom, localX, localY, { animate = false } = {}) => {
      const vp = viewportRef.current;
      const { width, height: h } = sizeRef.current;
      const nextZoom = clampZoom(
        vp.zoom + deltaZoom,
        MIN_MAP_ZOOM,
        MAX_MAP_ZOOM,
      );
      if (Math.abs(nextZoom - vp.zoom) < 1e-4) return;

      const anchorGeo = screenPxToLonLat(localX, localY, {
        ...vp,
        width,
        height: h,
      });
      const anchorWorld = lonLatToWorldPx(
        anchorGeo.lon,
        anchorGeo.lat,
        nextZoom,
      );
      const nextCenterWorldX = anchorWorld.x - (localX - width / 2);
      const nextCenterWorldY = anchorWorld.y - (localY - h / 2);
      const nextCenter = worldPxToLonLat(
        nextCenterWorldX,
        nextCenterWorldY,
        nextZoom,
      );

      userInteractedRef.current = true;
      const target = {
        centerLat: nextCenter.lat,
        centerLon: nextCenter.lon,
        zoom: nextZoom,
      };
      if (animate) {
        animateToViewport(target);
      } else {
        cancelAnimation();
        commitViewport(target);
      }
    },
    [animateToViewport, cancelAnimation, commitViewport],
  );

  // Non-passive mouse wheel zoom + Safari pinch gesture prevention
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !isInteractive) return undefined;

    const handleWheel = (event) => {
      event.preventDefault();
      const pt = getLocalPoint(el, event.clientX, event.clientY);
      const rawDelta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
      const deltaZoom = Math.max(-0.85, Math.min(0.85, -rawDelta * 0.0024));
      zoomAtPoint(deltaZoom, pt.x, pt.y, { animate: false });
    };

    const handleGesture = (event) => {
      if (event.cancelable) {
        event.preventDefault();
      }
    };

    el.addEventListener('wheel', handleWheel, { passive: false });
    el.addEventListener('gesturestart', handleGesture, { passive: false });
    el.addEventListener('gesturechange', handleGesture, { passive: false });
    el.addEventListener('gestureend', handleGesture, { passive: false });
    return () => {
      el.removeEventListener('wheel', handleWheel);
      el.removeEventListener('gesturestart', handleGesture);
      el.removeEventListener('gesturechange', handleGesture);
      el.removeEventListener('gestureend', handleGesture);
    };
  }, [isInteractive, zoomAtPoint]);

  const handlePointerDown = useCallback(
    (event) => {
      if (!isInteractive) return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      const el = containerRef.current;
      if (!el) return;

      cancelAnimation();
      const pt = getLocalPoint(el, event.clientX, event.clientY);

      const pointers = activePointersRef.current;
      if (pointers.size === 0) {
        gestureRef.current = {
          moved: false,
          startX: pt.x,
          startY: pt.y,
          hadMultiTouch: false,
        };
      } else {
        gestureRef.current.hadMultiTouch = true;
        gestureRef.current.moved = true;
      }

      pointers.set(event.pointerId, pt);
      setDragging(true);
      try {
        el.setPointerCapture(event.pointerId);
      } catch {
        // ignore pointer capture failures
      }
    },
    [isInteractive, cancelAnimation],
  );

  const handlePointerMove = useCallback(
    (event) => {
      if (!isInteractive) return;
      const pointers = activePointersRef.current;
      if (!pointers.has(event.pointerId)) return;

      const el = containerRef.current;
      if (!el) return;
      const nextPt = getLocalPoint(el, event.clientX, event.clientY);

      const vp = viewportRef.current;
      const { width, height: h } = sizeRef.current;

      if (pointers.size === 1) {
        if (!gestureRef.current.moved) {
          const distFromStart = Math.hypot(
            nextPt.x - gestureRef.current.startX,
            nextPt.y - gestureRef.current.startY,
          );
          if (distFromStart <= DRAG_CLICK_THRESHOLD_PX) {
            return;
          }
          gestureRef.current.moved = true;
          pointers.set(event.pointerId, nextPt);
          return;
        }

        const prevPt = pointers.get(event.pointerId);
        const dx = nextPt.x - prevPt.x;
        const dy = nextPt.y - prevPt.y;
        pointers.set(event.pointerId, nextPt);
        if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) return;

        const centerWorld = lonLatToWorldPx(
          vp.centerLon,
          vp.centerLat,
          vp.zoom,
        );
        const nextCenter = worldPxToLonLat(
          centerWorld.x - dx,
          centerWorld.y - dy,
          vp.zoom,
        );
        userInteractedRef.current = true;
        scheduleViewportUpdate({
          centerLat: nextCenter.lat,
          centerLon: nextCenter.lon,
          zoom: vp.zoom,
        });
        return;
      }

      if (pointers.size >= 2) {
        const entries = Array.from(pointers.entries());
        const [idA, oldA] = entries[0];
        const [idB, oldB] = entries[1];
        const prevMidX = (oldA.x + oldB.x) / 2;
        const prevMidY = (oldA.y + oldB.y) / 2;
        const prevDist = Math.hypot(oldB.x - oldA.x, oldB.y - oldA.y);

        pointers.set(event.pointerId, nextPt);
        const newA = pointers.get(idA);
        const newB = pointers.get(idB);
        if (!newA || !newB) return;

        const nextMidX = (newA.x + newB.x) / 2;
        const nextMidY = (newA.y + newB.y) / 2;
        const nextDist = Math.hypot(newB.x - newA.x, newB.y - newA.y);

        const anchorGeo = screenPxToLonLat(prevMidX, prevMidY, {
          ...vp,
          width,
          height: h,
        });
        const deltaZoom =
          prevDist > 8 && nextDist > 8 ? Math.log2(nextDist / prevDist) : 0;
        const nextZoom = clampZoom(
          vp.zoom + deltaZoom,
          MIN_MAP_ZOOM,
          MAX_MAP_ZOOM,
        );
        const anchorWorld = lonLatToWorldPx(
          anchorGeo.lon,
          anchorGeo.lat,
          nextZoom,
        );
        const nextCenter = worldPxToLonLat(
          anchorWorld.x - (nextMidX - width / 2),
          anchorWorld.y - (nextMidY - h / 2),
          nextZoom,
        );

        gestureRef.current.moved = true;
        userInteractedRef.current = true;
        scheduleViewportUpdate({
          centerLat: nextCenter.lat,
          centerLon: nextCenter.lon,
          zoom: nextZoom,
        });
      }
    },
    [isInteractive, scheduleViewportUpdate],
  );

  const finishPointer = useCallback(
    (event, cancelled = false) => {
      const pointers = activePointersRef.current;
      const wasTracked = pointers.has(event.pointerId);
      pointers.delete(event.pointerId);

      const el = containerRef.current;
      if (el) {
        try {
          if (el.hasPointerCapture?.(event.pointerId)) {
            el.releasePointerCapture(event.pointerId);
          }
        } catch {
          // ignore
        }
      }

      if (moveRafRef.current !== null) {
        cancelMoveRaf();
        setViewport(viewportRef.current);
      }

      if (pointers.size === 0) {
        setDragging(false);
        if (
          !cancelled &&
          wasTracked &&
          pickMode &&
          !gestureRef.current.moved &&
          !gestureRef.current.hadMultiTouch &&
          typeof onPick === 'function'
        ) {
          const coords = screenPxToLonLat(
            gestureRef.current.startX,
            gestureRef.current.startY,
            {
              ...viewportRef.current,
              width: sizeRef.current.width,
              height: sizeRef.current.height,
            },
          );
          onPick({
            lat: Math.round(coords.lat * 1e6) / 1e6,
            lon: Math.round(coords.lon * 1e6) / 1e6,
          });
        }
      }
    },
    [cancelMoveRaf, pickMode, onPick],
  );

  const handleDoubleClick = useCallback(
    (event) => {
      if (!isInteractive || pickMode) return;
      const el = containerRef.current;
      if (!el) return;
      const pt = getLocalPoint(el, event.clientX, event.clientY);
      zoomAtPoint(1.2, pt.x, pt.y, {
        animate: true,
      });
    },
    [isInteractive, pickMode, zoomAtPoint],
  );

  const handleModeSwitch = useCallback(
    (nextMode) => {
      if (nextMode === 'streets' && !canUseStreets) return;
      clearSingleTileRetryTimer();
      singleTileRetryRef.current = { key: null, targetEpoch: -1 };
      setStreetsUnavailableFallback(false);
      if (nextMode === 'streets') {
        setTileRetryEpoch((prev) => prev + 1);
      }
      if (mode === undefined) {
        setInternalMode(nextMode);
      }
      onModeChange?.(nextMode);
    },
    [canUseStreets, clearSingleTileRetryTimer, mode, onModeChange],
  );

  const handleZoomIn = useCallback(() => {
    zoomAtPoint(1, sizeRef.current.width / 2, sizeRef.current.height / 2, {
      animate: true,
    });
  }, [zoomAtPoint]);

  const handleZoomOut = useCallback(() => {
    zoomAtPoint(-1, sizeRef.current.width / 2, sizeRef.current.height / 2, {
      animate: true,
    });
  }, [zoomAtPoint]);

  const handleFitAll = useCallback(() => {
    const source =
      points.length > 0
        ? points
        : pickedPoint
          ? [{ latitude: pickedPoint.lat, longitude: pickedPoint.lon }]
          : [];
    const target = computeSmartViewport(
      source,
      sizeRef.current.width,
      sizeRef.current.height,
      { compact: false },
    );
    animateToViewport(target);
  }, [points, pickedPoint, animateToViewport]);

  const fullViewport = useMemo(
    () => ({
      centerLat: viewport.centerLat,
      centerLon: viewport.centerLon,
      zoom: viewport.zoom,
      width: size.width,
      height: size.height,
    }),
    [
      viewport.centerLat,
      viewport.centerLon,
      viewport.zoom,
      size.width,
      size.height,
    ],
  );

  const handlePinSelect = useCallback(
    (cluster) => {
      onClusterSelect?.(cluster, {
        zoom: viewportRef.current.zoom,
        width: sizeRef.current.width,
        height: sizeRef.current.height,
      });
    },
    [onClusterSelect],
  );

  const clusters = useMemo(
    () => clusterMapPoints(points, fullViewport, compact ? 30 : 44),
    [points, fullViewport, compact],
  );

  const visibleTiles = useMemo(() => {
    if (effectiveMode !== 'streets') return [];
    return getVisibleTiles(
      fullViewport.centerLat,
      fullViewport.centerLon,
      fullViewport.zoom,
      fullViewport.width,
      fullViewport.height,
    );
  }, [effectiveMode, fullViewport]);

  visibleTilesRef.current = visibleTiles;

  const visibleTilesKey = useMemo(
    () =>
      visibleTiles.length === 0
        ? ''
        : visibleTiles.map((tile) => tile.key).join('|'),
    [visibleTiles],
  );

  const evaluateTileFallback = useCallback(() => {
    if (effectiveModeRef.current !== 'streets') return;
    const currentTiles = visibleTilesRef.current;
    if (currentTiles.length === 0) return;
    const currentEpoch = tileRetryEpochRef.current;
    let loadedCount = 0;
    let errorCount = 0;
    for (let i = 0; i < currentTiles.length; i += 1) {
      const entry = tileResultsRef.current.get(currentTiles[i].key);
      if (!entry || entry.epoch !== currentEpoch) continue;
      if (entry.status === 'loaded') {
        loadedCount += 1;
      } else if (entry.status === 'error') {
        errorCount += 1;
      }
    }
    if (loadedCount === 0 && errorCount >= currentTiles.length) {
      if (currentTiles.length === 1) {
        const singleKey = currentTiles[0].key;
        const retryState = singleTileRetryRef.current;
        if (
          retryState.key !== singleKey ||
          currentEpoch < retryState.targetEpoch
        ) {
          if (retryState.key !== singleKey) {
            singleTileRetryRef.current = {
              key: singleKey,
              targetEpoch: currentEpoch + 1,
            };
            clearSingleTileRetryTimer();
            singleTileRetryTimerRef.current = window.setTimeout(() => {
              singleTileRetryTimerRef.current = null;
              if (effectiveModeRef.current === 'streets') {
                setTileRetryEpoch((prev) => prev + 1);
              }
            }, SINGLE_TILE_RETRY_DELAY_MS);
          }
          return;
        }
      }
      setStreetsUnavailableFallback(true);
    }
  }, [clearSingleTileRetryTimer]);

  const handleStreetTileLoad = useCallback(
    (tileKey, epoch) => {
      if (
        effectiveModeRef.current !== 'streets' ||
        epoch !== tileRetryEpochRef.current
      ) {
        return;
      }
      tileResultsRef.current.set(tileKey, { epoch, status: 'loaded' });
      if (singleTileRetryRef.current.key === tileKey) {
        clearSingleTileRetryTimer();
        singleTileRetryRef.current = { key: null, targetEpoch: -1 };
      }
    },
    [clearSingleTileRetryTimer],
  );

  const handleStreetTileError = useCallback(
    (tileKey, epoch) => {
      if (
        effectiveModeRef.current !== 'streets' ||
        epoch !== tileRetryEpochRef.current
      ) {
        return;
      }
      tileResultsRef.current.set(tileKey, { epoch, status: 'error' });
      evaluateTileFallback();
    },
    [evaluateTileFallback],
  );

  useEffect(() => {
    if (effectiveMode !== 'streets') {
      clearSingleTileRetryTimer();
      singleTileRetryRef.current = { key: null, targetEpoch: -1 };
      tileResultsRef.current.clear();
      return;
    }
    const activeKeys = new Set(visibleTiles.map((tile) => tile.key));
    if (
      singleTileRetryRef.current.key !== null &&
      (visibleTiles.length !== 1 ||
        !activeKeys.has(singleTileRetryRef.current.key))
    ) {
      clearSingleTileRetryTimer();
      singleTileRetryRef.current = { key: null, targetEpoch: -1 };
    }
    for (const [key, entry] of tileResultsRef.current.entries()) {
      if (!activeKeys.has(key) || entry.epoch !== tileRetryEpoch) {
        tileResultsRef.current.delete(key);
      }
    }
    evaluateTileFallback();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    effectiveMode,
    visibleTilesKey,
    tileRetryEpoch,
    evaluateTileFallback,
    clearSingleTileRetryTimer,
  ]);

  const pickedCoords = useMemo(
    () => extractPointCoords(pickedPoint),
    [pickedPoint],
  );

  const pickedScreen = useMemo(() => {
    if (!pickedCoords) return null;
    return lonLatToScreenPx(pickedCoords.lon, pickedCoords.lat, fullViewport);
  }, [pickedCoords, fullViewport]);

  // Exact zoom-0 Mercator affine transform shared with slippy tiles (only in Silhouette mode)
  const svgTransform = useMemo(() => {
    if (effectiveMode !== 'silhouette') return '';
    const scale = Math.pow(2, fullViewport.zoom);
    const center0 = lonLatToWorldPx(
      fullViewport.centerLon,
      fullViewport.centerLat,
      0,
    );
    const tx = fullViewport.width / 2 - center0.x * scale;
    const ty = fullViewport.height / 2 - center0.y * scale;
    return `translate(${tx.toFixed(2)} ${ty.toFixed(2)}) scale(${scale.toFixed(6)})`;
  }, [effectiveMode, fullViewport]);

  const tier1RiverOpacity =
    effectiveMode === 'silhouette'
      ? computeRiverOpacity(fullViewport.zoom, 2.6, 4.2)
      : 0;
  const tier2RiverOpacity =
    effectiveMode === 'silhouette'
      ? computeRiverOpacity(fullViewport.zoom, 4.0, 5.5)
      : 0;

  const viewportGraticule = useMemo(() => {
    if (effectiveMode !== 'silhouette') return null;
    return computeViewportGraticule(fullViewport);
  }, [effectiveMode, fullViewport]);

  const graticuleOverlay = useMemo(() => {
    if (effectiveMode !== 'silhouette' || !viewportGraticule) {
      return EMPTY_GRATICULE;
    }
    const { meridians, parallels, topY, bottomY } = viewportGraticule;
    const lineSegs = [];
    for (let i = 0; i < meridians.length; i += 1) {
      const x = meridians[i].x.toFixed(1);
      lineSegs.push(`M${x},${topY.toFixed(1)}L${x},${bottomY.toFixed(1)}`);
    }
    for (let i = 0; i < parallels.length; i += 1) {
      const y = parallels[i].y.toFixed(1);
      lineSegs.push(`M0,${y}L${fullViewport.width.toFixed(1)},${y}`);
    }

    let ticksPath = '';
    if (fullViewport.zoom >= 6.5) {
      const tickSegs = [];
      const half = 3.5;
      for (let i = 0; i < meridians.length; i += 1) {
        const mx = meridians[i].x;
        for (let j = 0; j < parallels.length; j += 1) {
          if (tickSegs.length >= 160) break;
          const py = parallels[j].y;
          tickSegs.push(
            `M${(mx - half).toFixed(1)},${py.toFixed(1)}L${(mx + half).toFixed(1)},${py.toFixed(1)}M${mx.toFixed(1)},${(py - half).toFixed(1)}L${mx.toFixed(1)},${(py + half).toFixed(1)}`,
          );
        }
      }
      ticksPath = tickSegs.join('');
    }

    const showLabels =
      !compact && effectiveMode === 'silhouette' && fullViewport.zoom >= 4.2;
    const lonLabels = [];
    const latLabels = [];

    if (showLabels) {
      let lastLabelX = -Infinity;
      const minX = 52;
      const maxX = fullViewport.width - 68;
      for (let i = 0; i < meridians.length; i += 1) {
        const m = meridians[i];
        if (m.x < minX || m.x > maxX) continue;
        if (m.x - lastLabelX < 58) continue;
        lastLabelX = m.x;
        lonLabels.push(m);
      }

      let lastLabelY = -Infinity;
      const minY = 56;
      const maxY = fullViewport.height - 24;
      for (let i = 0; i < parallels.length; i += 1) {
        const p = parallels[i];
        if (p.y < minY || p.y > maxY) continue;
        if (Math.abs(p.y - lastLabelY) < 38) continue;
        lastLabelY = p.y;
        latLabels.push(p);
      }
    }

    return {
      linesPath: lineSegs.join(''),
      ticksPath,
      lonLabels,
      latLabels,
    };
  }, [
    viewportGraticule,
    fullViewport.width,
    fullViewport.height,
    fullViewport.zoom,
    compact,
    effectiveMode,
  ]);

  const radarOverlay = useMemo(() => {
    if (effectiveMode !== 'silhouette') {
      return { opacity: 0, anchors: [] };
    }
    const minZoom = compact ? 4.2 : 6.0;
    if (fullViewport.zoom < minZoom) {
      return { opacity: 0, anchors: [] };
    }

    const opacity = compact
      ? 1
      : Math.min(1, 0.2 + ((fullViewport.zoom - 6.0) / 1.5) * 0.8);

    const margin = 48;
    const visibleClusters = clusters
      .filter(
        (c) =>
          c.x >= -margin &&
          c.x <= fullViewport.width + margin &&
          c.y >= -margin &&
          c.y <= fullViewport.height + margin,
      )
      .sort((a, b) => b.count - a.count)
      .slice(0, MAX_RADAR_ANCHORS);

    const rawAnchors = [];
    if (
      pickedCoords &&
      pickedScreen &&
      pickedScreen.x >= -margin &&
      pickedScreen.x <= fullViewport.width + margin &&
      pickedScreen.y >= -margin &&
      pickedScreen.y <= fullViewport.height + margin
    ) {
      rawAnchors.push({
        id: 'picked-anchor',
        x: pickedScreen.x,
        y: pickedScreen.y,
        lat: pickedCoords.lat,
        isTeal: true,
      });
    }

    for (let i = 0; i < visibleClusters.length; i += 1) {
      const c = visibleClusters[i];
      if (
        pickedScreen &&
        Math.hypot(c.x - pickedScreen.x, c.y - pickedScreen.y) < 18
      ) {
        continue;
      }
      rawAnchors.push({
        id: c.id,
        x: c.x,
        y: c.y,
        lat: c.lat,
        isTeal: Boolean(c.isAlbumPin),
      });
    }

    const labeledAnchors = [];
    const anchors = [];

    for (let i = 0; i < rawAnchors.length; i += 1) {
      const anchor = rawAnchors[i];
      const rings = computeMetricRings(anchor.lat, fullViewport.zoom, {
        compact,
      });
      if (rings.length === 0) continue;

      let ticksPath = '';
      let scaleTag = null;

      if (!compact) {
        const tickRing = rings[Math.min(1, rings.length - 1)];
        const r = tickRing.radiusPx;
        const halfTick = 2.5;
        const x = anchor.x;
        const y = anchor.y;
        ticksPath = [
          `M${x.toFixed(1)},${(y - r - halfTick).toFixed(1)}L${x.toFixed(1)},${(y - r + halfTick).toFixed(1)}`,
          `M${x.toFixed(1)},${(y + r - halfTick).toFixed(1)}L${x.toFixed(1)},${(y + r + halfTick).toFixed(1)}`,
          `M${(x - r - halfTick).toFixed(1)},${y.toFixed(1)}L${(x - r + halfTick).toFixed(1)},${y.toFixed(1)}`,
          `M${(x + r - halfTick).toFixed(1)},${y.toFixed(1)}L${(x + r + halfTick).toFixed(1)},${y.toFixed(1)}`,
        ].join('');

        const tagX = x + r * 0.7071 + 4;
        const tagY = y - r * 0.7071 - 3;
        const fitsBounds =
          tagX >= 48 &&
          tagX <= fullViewport.width - 56 &&
          tagY >= 52 &&
          tagY <= fullViewport.height - 22;
        const farFromOtherLabels = labeledAnchors.every(
          (pos) =>
            Math.hypot(pos.cx - x, pos.cy - y) >= RADAR_LABEL_MIN_DIST_PX &&
            Math.hypot(pos.tagX - tagX, pos.tagY - tagY) >=
              RADAR_LABEL_MIN_DIST_PX,
        );
        if (tickRing.label && fitsBounds && farFromOtherLabels) {
          labeledAnchors.push({ cx: x, cy: y, tagX, tagY });
          scaleTag = { x: tagX, y: tagY, text: tickRing.label };
        }
      }

      anchors.push({
        id: anchor.id,
        x: anchor.x,
        y: anchor.y,
        isTeal: anchor.isTeal,
        rings,
        ticksPath,
        scaleTag,
      });
    }

    return { opacity, anchors };
  }, [
    effectiveMode,
    compact,
    fullViewport.zoom,
    fullViewport.width,
    fullViewport.height,
    clusters,
    pickedCoords,
    pickedScreen,
  ]);

  const heightStyle =
    height !== undefined
      ? { height: typeof height === 'number' ? `${height}px` : height }
      : undefined;

  const rootClassName = [
    styles.root,
    compact ? styles.rootCompact : '',
    isInteractive ? styles.rootInteractive : '',
    pickMode ? styles.rootPickMode : '',
    dragging ? styles.rootDragging : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  const streetsDisabledTitle = !streetsAllowedByConfig
    ? t('map.streetsUnavailable')
    : !isOnline
      ? t('map.offlineSilhouetteNote')
      : t('map.modeStreetsHint');

  return (
    <div
      ref={containerRef}
      className={rootClassName}
      style={heightStyle}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(e) => finishPointer(e, false)}
      onPointerCancel={(e) => finishPointer(e, true)}
      onLostPointerCapture={(e) => finishPointer(e, true)}
      onDoubleClick={handleDoubleClick}
    >
      {/* Layer 1: Dark-blue minimalist vector silhouette (100% local/offline; skipped in Streets mode for mobile perf) */}
      {effectiveMode === 'silhouette' && (
        <svg
          className={styles.mapSvg}
          viewBox={`0 0 ${size.width} ${size.height}`}
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <defs>
            <radialGradient id={blueGlowId} cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="rgba(95, 142, 255, 0.26)" />
              <stop offset="55%" stopColor="rgba(95, 142, 255, 0.09)" />
              <stop offset="100%" stopColor="rgba(95, 142, 255, 0)" />
            </radialGradient>
            <radialGradient id={tealGlowId} cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="rgba(94, 178, 174, 0.28)" />
              <stop offset="55%" stopColor="rgba(94, 178, 174, 0.09)" />
              <stop offset="100%" stopColor="rgba(94, 178, 174, 0)" />
            </radialGradient>
          </defs>

          <g transform={svgTransform}>
            <SilhouetteWorldLayer
              tier1RiverOpacity={tier1RiverOpacity}
              tier2RiverOpacity={tier2RiverOpacity}
            />
          </g>

          {/* Adaptive viewport-culled cartographic graticule + intersection ticks & degree edge labels */}
          {graticuleOverlay.linesPath && (
            <g>
              <path
                d={graticuleOverlay.linesPath}
                className={styles.graticule}
              />
              {graticuleOverlay.ticksPath && (
                <path
                  d={graticuleOverlay.ticksPath}
                  className={styles.graticuleTicks}
                />
              )}
              {graticuleOverlay.lonLabels.map((m) => (
                <text
                  key={`lon-${m.rawLon}`}
                  x={m.x.toFixed(1)}
                  y={Math.max(12, size.height - 7)}
                  textAnchor="middle"
                  className={styles.graticuleLabel}
                >
                  {m.label}
                </text>
              ))}
              {graticuleOverlay.latLabels.map((p) => (
                <text
                  key={`lat-${p.lat}`}
                  x={8}
                  y={(p.y - 4).toFixed(1)}
                  textAnchor="start"
                  className={styles.graticuleLabel}
                >
                  {p.label}
                </text>
              ))}
            </g>
          )}

          {/* Local topographic/radar concentric metric rings around anchors in Silhouette mode */}
          {radarOverlay.anchors.length > 0 && (
            <g style={{ opacity: radarOverlay.opacity }}>
              {radarOverlay.anchors.map((anchor) => (
                <g key={`radar-${anchor.id}`}>
                  {anchor.rings.map((ring, idx) => {
                    const ringClass = compact
                      ? idx === 0
                        ? styles.radarRingInner
                        : styles.radarRingCompactOuter
                      : idx === 0
                        ? styles.radarRingInner
                        : idx === 1
                          ? styles.radarRingMid
                          : styles.radarRingOuter;
                    return (
                      <circle
                        key={`${anchor.id}-r-${idx}`}
                        cx={anchor.x.toFixed(1)}
                        cy={anchor.y.toFixed(1)}
                        r={ring.radiusPx.toFixed(1)}
                        className={`${ringClass} ${
                          anchor.isTeal ? styles.radarRingTeal : ''
                        }`}
                      />
                    );
                  })}
                  {anchor.ticksPath && (
                    <path
                      d={anchor.ticksPath}
                      className={`${styles.radarTicks} ${
                        anchor.isTeal ? styles.radarTicksTeal : ''
                      }`}
                    />
                  )}
                  {anchor.scaleTag && (
                    <text
                      x={anchor.scaleTag.x.toFixed(1)}
                      y={anchor.scaleTag.y.toFixed(1)}
                      className={styles.radarLabel}
                    >
                      {anchor.scaleTag.text}
                    </text>
                  )}
                </g>
              ))}
            </g>
          )}

          {/* Soft ambient radial memory glow under clusters in Silhouette mode */}
          <g>
            {clusters.map((cluster) => {
              const glowRadius = compact
                ? 24 + Math.min(14, cluster.count * 1.2)
                : 34 + Math.min(24, cluster.count * 1.6);
              return (
                <circle
                  key={`glow-${cluster.id}`}
                  cx={cluster.x}
                  cy={cluster.y}
                  r={glowRadius}
                  fill={
                    cluster.isAlbumPin
                      ? `url(#${tealGlowId})`
                      : `url(#${blueGlowId})`
                  }
                />
              );
            })}
          </g>
        </svg>
      )}

      {/* Layer 2: Privacy-shielded same-origin Street Tile layer */}
      {effectiveMode === 'streets' && (
        <div
          className={`${styles.tileLayer} ${
            tileInvert ? styles.tileLayerInverted : ''
          }`}
          aria-hidden="true"
        >
          {visibleTiles.map((tile) => (
            <StreetTileImg
              key={tile.key}
              tile={tile}
              retryEpoch={tileRetryEpoch}
              onLoad={handleStreetTileLoad}
              onError={handleStreetTileError}
            />
          ))}
        </div>
      )}

      {/* Layer 3: Circular photo-thumbnail cluster pins */}
      <div className={styles.pinsLayer}>
        {clusters.map((cluster) => {
          const isSelected = Boolean(
            selectedKey &&
              (cluster.id === selectedKey ||
                cluster.items.some((item) => item?.key === selectedKey)),
          );
          return (
            <ClusterPin
              key={cluster.id}
              cluster={cluster}
              compact={compact}
              interactive={isInteractive && !pickMode}
              selected={isSelected}
              isOnline={isOnline}
              onSelect={handlePinSelect}
            />
          );
        })}

        {/* Pick mode marker */}
        {pickedScreen && (
          <div
            className={styles.pickedMarker}
            style={{
              transform: `translate3d(${pickedScreen.x.toFixed(1)}px, ${pickedScreen.y.toFixed(1)}px, 0) translate(-50%, -100%)`,
            }}
            aria-hidden="true"
          >
            <span className={styles.pickedHalo} />
            <span className={styles.pickedPinHead}>
              <MapPin className={styles.pickedPinIcon} />
            </span>
            <span className={styles.pickedDot} />
          </div>
        )}
      </div>

      {/* Layer 4: Interactive controls (hidden in compact preview mode) */}
      {isInteractive && !compact && (
        <>
          <div
            className={styles.modeSwitch}
            role="group"
            aria-label={t('map.title')}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className={`${styles.modeBtn} ${
                effectiveMode === 'silhouette' ? styles.modeBtnActive : ''
              }`}
              aria-pressed={effectiveMode === 'silhouette'}
              title={t('map.modeSilhouetteHint')}
              onClick={() => handleModeSwitch('silhouette')}
            >
              <Globe className={styles.modeIcon} aria-hidden="true" />
              <span>{t('map.modeSilhouette')}</span>
            </button>

            <button
              type="button"
              className={`${styles.modeBtn} ${
                effectiveMode === 'streets' ? styles.modeBtnActive : ''
              }`}
              aria-pressed={effectiveMode === 'streets'}
              disabled={!canUseStreets}
              title={streetsDisabledTitle}
              onClick={() => handleModeSwitch('streets')}
            >
              <Layers className={styles.modeIcon} aria-hidden="true" />
              <span>{t('map.modeStreets')}</span>
            </button>
          </div>

          <div
            className={styles.zoomControls}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className={styles.controlBtn}
              onClick={handleZoomIn}
              disabled={viewport.zoom >= MAX_MAP_ZOOM - 0.05}
              aria-label={t('map.zoomIn')}
              title={t('map.zoomIn')}
            >
              <Plus className={styles.controlIcon} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={styles.controlBtn}
              onClick={handleZoomOut}
              disabled={viewport.zoom <= MIN_MAP_ZOOM + 0.05}
              aria-label={t('map.zoomOut')}
              title={t('map.zoomOut')}
            >
              <Minus className={styles.controlIcon} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={styles.controlBtn}
              onClick={handleFitAll}
              aria-label={t('map.fitAll')}
              title={t('map.fitAll')}
            >
              <LocateFixed className={styles.controlIcon} aria-hidden="true" />
            </button>
          </div>

          {effectiveMode === 'streets' && attribution && (
            <div
              className={styles.attribution}
              onPointerDown={(e) => e.stopPropagation()}
            >
              {attribution}
            </div>
          )}

          {effectiveMode === 'silhouette' &&
            streetsUnavailableFallback &&
            wantsStreets && (
              <div
                className={styles.streetsFallbackPill}
                role="status"
                aria-live="polite"
              >
                <Info className={styles.fallbackIcon} aria-hidden="true" />
                <span>{t('map.streetsUnavailableFallback')}</span>
              </div>
            )}
        </>
      )}
    </div>
  );
}

export default PhotoMap;
