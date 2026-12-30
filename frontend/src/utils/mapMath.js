// Pure-JS Web Mercator projection, smart auto-framing, screen-space clustering,
// slippy tile math, and XSS-safe external map link builder.

export const MAX_MERCATOR_LAT = 85.05112878;
export const MAX_CENTER_LAT = 85;
export const TILE_SIZE = 256;
export const MIN_MAP_ZOOM = 1.4;
export const MIN_COMPACT_MAP_ZOOM = 0.35;
export const MAX_MAP_ZOOM = 18;
export const DEFAULT_EMPTY_VIEWPORT = {
  centerLat: 45,
  centerLon: 35,
  zoom: 2.2,
};

const EARTH_RADIUS_KM = 6371.0088;
const EARTH_EQUATOR_KM = 40075.017;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const METRIC_RING_KM_STEPS = [0.25, 0.5, 1, 2, 5, 10, 25, 50, 100];

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;

function toFiniteCoordNumber(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const num = Number(trimmed);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

export function isValidCoord(lat, lon) {
  const latNum = toFiniteCoordNumber(lat);
  const lonNum = toFiniteCoordNumber(lon);
  if (latNum === null || lonNum === null) {
    return false;
  }
  return latNum >= -90 && latNum <= 90 && lonNum >= -180 && lonNum <= 180;
}

export function clampLat(lat) {
  const num = Number(lat);
  if (!Number.isFinite(num)) return 0;
  return Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, num));
}

export function normalizeLon(lon) {
  const num = Number(lon);
  if (!Number.isFinite(num)) return 0;
  if (num >= -180 && num <= 180) {
    return Object.is(num, -0) ? 0 : num;
  }
  let wrapped = ((((num + 180) % 360) + 360) % 360) - 180;
  if (wrapped === -180 && num > 0) {
    wrapped = 180;
  }
  return Object.is(wrapped, -0) ? 0 : wrapped;
}

export function clampZoom(
  zoom,
  minZoom = MIN_MAP_ZOOM,
  maxZoom = MAX_MAP_ZOOM,
) {
  const num = Number(zoom);
  if (!Number.isFinite(num)) return minZoom;
  return Math.max(minZoom, Math.min(maxZoom, num));
}

export function lonLatToWorldPx(lon, lat, zoom = 0) {
  const zoomNum = Number(zoom);
  const safeZoom = Number.isFinite(zoomNum)
    ? Math.max(-10, Math.min(30, zoomNum))
    : 0;
  const lonNum = Number(lon);
  const safeLon = Number.isFinite(lonNum) ? lonNum : 0;
  const scale = TILE_SIZE * Math.pow(2, safeZoom);
  const clampedLat = clampLat(lat);
  const sinLat = Math.sin(clampedLat * DEG_TO_RAD);
  const x = ((safeLon + 180) / 360) * scale;
  const y =
    (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale;
  return { x, y };
}

export function worldPxToLonLat(x, y, zoom = 0) {
  const zoomNum = Number(zoom);
  const safeZoom = Number.isFinite(zoomNum)
    ? Math.max(-10, Math.min(30, zoomNum))
    : 0;
  const scale = TILE_SIZE * Math.pow(2, safeZoom);
  const xNum = Number(x);
  const yNum = Number(y);
  const safeX = Number.isFinite(xNum) ? xNum : scale / 2;
  const safeY = Number.isFinite(yNum) ? yNum : scale / 2;
  const rawLon = (safeX / scale) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * safeY) / scale;
  const lat = RAD_TO_DEG * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return {
    lat: clampLat(lat),
    lon: normalizeLon(rawLon),
  };
}

export function lonLatToScreenPx(lon, lat, viewport) {
  const { centerLat, centerLon, zoom, width, height } = viewport;
  const worldSize = TILE_SIZE * Math.pow(2, zoom);
  const centerPx = lonLatToWorldPx(centerLon, centerLat, zoom);
  const ptPx = lonLatToWorldPx(lon, lat, zoom);

  let dx = ptPx.x - centerPx.x;
  if (dx > worldSize / 2) {
    dx -= worldSize;
  } else if (dx < -worldSize / 2) {
    dx += worldSize;
  }

  return {
    x: width / 2 + dx,
    y: height / 2 + (ptPx.y - centerPx.y),
  };
}

export function screenPxToLonLat(screenX, screenY, viewport) {
  const { centerLat, centerLon, zoom, width, height } = viewport;
  const centerPx = lonLatToWorldPx(centerLon, centerLat, zoom);
  const worldX = centerPx.x + (screenX - width / 2);
  const worldY = centerPx.y + (screenY - height / 2);
  return worldPxToLonLat(worldX, worldY, zoom);
}

export function haversineKm(lat1, lon1, lat2, lon2) {
  if (!isValidCoord(lat1, lon1) || !isValidCoord(lat2, lon2)) {
    return 0;
  }
  const dLat = (Number(lat2) - Number(lat1)) * DEG_TO_RAD;
  const dLon = (Number(lon2) - Number(lon1)) * DEG_TO_RAD;
  const rLat1 = Number(lat1) * DEG_TO_RAD;
  const rLat2 = Number(lat2) * DEG_TO_RAD;
  const sinDLat = Math.sin(dLat / 2);
  const sinDLon = Math.sin(dLon / 2);
  const a =
    sinDLat * sinDLat + Math.cos(rLat1) * Math.cos(rLat2) * sinDLon * sinDLon;
  const c =
    2 * Math.atan2(Math.sqrt(Math.min(1, a)), Math.sqrt(Math.max(0, 1 - a)));
  return EARTH_RADIUS_KM * c;
}

export function extractPointCoords(point) {
  if (!point || typeof point !== 'object') return null;
  const lat = point.latitude ?? point.lat;
  const lon = point.longitude ?? point.lon;
  if (!isValidCoord(lat, lon)) return null;
  return { lat: Number(lat), lon: Number(lon) };
}

function computeLonSpan(lons) {
  const sorted = lons.map(normalizeLon).sort((a, b) => a - b);
  if (sorted.length === 1) {
    return {
      centerLon: sorted[0],
      spanDeg: 0,
      minLon: sorted[0],
      maxLon: sorted[0],
    };
  }

  // Standard span without antimeridian wrap
  const directSpan = sorted[sorted.length - 1] - sorted[0];

  // Find the largest empty gap around the circle to support crossing ±180°
  let maxGap = 360 - directSpan;
  let gapEndIdx = 0;
  for (let i = 1; i < sorted.length; i += 1) {
    const gap = sorted[i] - sorted[i - 1];
    if (gap > maxGap) {
      maxGap = gap;
      gapEndIdx = i;
    }
  }

  const bestSpan = Math.max(0, 360 - maxGap);
  const startLon = sorted[gapEndIdx];
  const centerLon = normalizeLon(startLon + bestSpan / 2);
  return {
    centerLon,
    spanDeg: bestSpan,
    minLon: startLon,
    maxLon: startLon + bestSpan,
  };
}

export function computeSmartViewport(
  points,
  width = 800,
  height = 480,
  {
    compact = false,
    preferCityZoom = false,
    singleCityThresholdKm = 30,
    paddingRatio = 0.21,
    minZoom = 1.6,
    maxZoom = 15,
  } = {},
) {
  const safeW = Math.max(120, Number(width) || 800);
  const safeH = Math.max(80, Number(height) || 480);

  const valid = [];
  if (Array.isArray(points)) {
    for (const pt of points) {
      const coords = extractPointCoords(pt);
      if (coords) {
        valid.push(coords);
      }
    }
  }

  if (valid.length === 0) {
    return {
      centerLat: DEFAULT_EMPTY_VIEWPORT.centerLat,
      centerLon: DEFAULT_EMPTY_VIEWPORT.centerLon,
      zoom: compact ? 1.8 : DEFAULT_EMPTY_VIEWPORT.zoom,
    };
  }

  let minLat = Infinity;
  let maxLat = -Infinity;
  const lons = [];
  for (const pt of valid) {
    if (pt.lat < minLat) minLat = pt.lat;
    if (pt.lat > maxLat) maxLat = pt.lat;
    lons.push(pt.lon);
  }

  const { centerLon, spanDeg } = computeLonSpan(lons);
  const northPx = lonLatToWorldPx(0, maxLat, 0);
  const southPx = lonLatToWorldPx(0, minLat, 0);
  const centerMercY = (northPx.y + southPx.y) / 2;
  const centerLat = worldPxToLonLat(TILE_SIZE / 2, centerMercY, 0).lat;

  const spreadKm =
    valid.length === 1
      ? 0
      : haversineKm(minLat, 0, maxLat, Math.min(spanDeg, 180));

  // Single place or tight single-city spread (< singleCityThresholdKm)
  if (valid.length === 1 || spreadKm < singleCityThresholdKm) {
    if (compact) {
      if (preferCityZoom) {
        if (valid.length === 1 || spreadKm <= 0.05) {
          return {
            centerLat,
            centerLon,
            zoom: clampZoom(11.2, minZoom, maxZoom),
          };
        }
        const clampedPad = Math.max(
          0.14,
          Math.min(0.32, Number(paddingRatio) || 0.21),
        );
        const pinMarginX = 22;
        const pinMarginY = 21;
        const availW = Math.max(
          40,
          Math.min(safeW * (1 - 2 * clampedPad), safeW - 2 * pinMarginX),
        );
        const availH = Math.max(
          36,
          Math.min(safeH * (1 - 2 * clampedPad), safeH - 2 * pinMarginY),
        );
        const dx0 = Math.max(1e-6, (spanDeg / 360) * TILE_SIZE);
        const dy0 = Math.max(1e-6, Math.abs(southPx.y - northPx.y));
        const scaleX = availW / dx0;
        const scaleY = availH / dy0;
        const fitZoom = Math.log2(Math.min(scaleX, scaleY));
        const compactUpper = Math.min(maxZoom, 13.5);
        const compactLower = Math.min(8.5, compactUpper);
        return {
          centerLat,
          centerLon,
          zoom: clampZoom(fitZoom, compactLower, compactUpper),
        };
      }
      // Regional/continent context so you immediately see WHERE on the continent
      const regionalZoom = safeH < 120 ? 4.4 : 4.9;
      return {
        centerLat,
        centerLon,
        zoom: clampZoom(regionalZoom, minZoom, 5.6),
      };
    }

    const upper = Math.min(maxZoom, 14.5);
    const lower = Math.min(minZoom, upper);

    if (spreadKm <= 0.05) {
      // Single point or tightly co-located photos -> clear city/neighborhood street scale
      return {
        centerLat,
        centerLon,
        zoom: clampZoom(Math.min(upper, 13), lower, upper),
      };
    }

    // Multiple photos across a single city/district -> fit all pins unclipped while respecting caller maxZoom
    const clampedPad = Math.max(
      0.14,
      Math.min(0.32, Number(paddingRatio) || 0.21),
    );
    const pinMarginX = 34;
    const pinMarginY = 34;
    const availW = Math.max(
      40,
      Math.min(safeW * (1 - 2 * clampedPad), safeW - 2 * pinMarginX),
    );
    const availH = Math.max(
      40,
      Math.min(safeH * (1 - 2 * clampedPad), safeH - 2 * pinMarginY),
    );
    const dx0 = (spanDeg / 360) * TILE_SIZE;
    const dy0 = Math.abs(southPx.y - northPx.y);
    let zoomX = upper;
    let zoomY = upper;
    if (dx0 > 1e-6) {
      zoomX = Math.log2(availW / dx0);
    }
    if (dy0 > 1e-6) {
      zoomY = Math.log2(availH / dy0);
    }
    const fitZoom = Math.min(zoomX, zoomY);
    return {
      centerLat,
      centerLon,
      zoom: clampZoom(fitZoom, lower, upper),
    };
  }

  // Multi-region memories -> balanced breathing margin framing exact bounding box
  const clampedPad = Math.max(
    0.14,
    Math.min(0.32, Number(paddingRatio) || 0.21),
  );
  const pinMarginX = compact ? 22 : 34;
  const pinMarginY = compact ? 20 : 34;
  const availW = Math.max(
    40,
    Math.min(safeW * (1 - 2 * clampedPad), safeW - 2 * pinMarginX),
  );
  const availH = Math.max(
    36,
    Math.min(safeH * (1 - 2 * clampedPad), safeH - 2 * pinMarginY),
  );

  const dx0 = (spanDeg / 360) * TILE_SIZE;
  const dy0 = Math.abs(southPx.y - northPx.y);

  let zoomX = maxZoom;
  let zoomY = maxZoom;
  if (dx0 > 1e-6) {
    zoomX = Math.log2(availW / dx0);
  }
  if (dy0 > 1e-6) {
    zoomY = Math.log2(availH / dy0);
  }

  const effectiveMinZoom = compact
    ? Math.min(minZoom, MIN_COMPACT_MAP_ZOOM)
    : minZoom;
  const fitZoom = clampZoom(Math.min(zoomX, zoomY), effectiveMinZoom, maxZoom);

  return {
    centerLat,
    centerLon,
    zoom: fitZoom,
  };
}

export function getVisibleTiles(
  centerLat,
  centerLon,
  zoom,
  width,
  height,
  { maxTileZoom = 18, tileEndpoint = '/api/gallery/map-tiles' } = {},
) {
  const safeW = Math.max(1, Number(width) || 1);
  const safeH = Math.max(1, Number(height) || 1);
  const safeZoom = clampZoom(zoom, 0, maxTileZoom);
  const tileZoom = Math.max(0, Math.min(maxTileZoom, Math.round(safeZoom)));
  const count = Math.pow(2, tileZoom);
  const displayTileSize = TILE_SIZE * Math.pow(2, safeZoom - tileZoom);

  const centerPx = lonLatToWorldPx(centerLon, centerLat, safeZoom);
  const minWorldX = centerPx.x - safeW / 2;
  const maxWorldX = centerPx.x + safeW / 2;
  const minWorldY = centerPx.y - safeH / 2;
  const maxWorldY = centerPx.y + safeH / 2;

  const startX = Math.floor(minWorldX / displayTileSize);
  const endX = Math.floor(maxWorldX / displayTileSize);
  const startY = Math.max(0, Math.floor(minWorldY / displayTileSize));
  const endY = Math.min(count - 1, Math.floor(maxWorldY / displayTileSize));

  const tiles = [];
  const maxTiles = 96;

  for (let ty = startY; ty <= endY; ty += 1) {
    for (let tx = startX; tx <= endX; tx += 1) {
      if (tiles.length >= maxTiles) break;
      const wrappedX = ((tx % count) + count) % count;
      const exactLeft = safeW / 2 + (tx * displayTileSize - centerPx.x);
      const exactTop = safeH / 2 + (ty * displayTileSize - centerPx.y);
      const left = Math.floor(exactLeft);
      const top = Math.floor(exactTop);
      const tileW = Math.ceil(exactLeft + displayTileSize) - left;
      const tileH = Math.ceil(exactTop + displayTileSize) - top;

      tiles.push({
        key: `${tileZoom}/${wrappedX}/${ty}/${tx}`,
        z: tileZoom,
        x: wrappedX,
        y: ty,
        left,
        top,
        width: tileW,
        height: tileH,
        url: `${tileEndpoint}/${tileZoom}/${wrappedX}/${ty}`,
      });
    }
  }

  return tiles;
}

export function clusterMapPoints(points, viewport, radiusPx = 44) {
  if (!Array.isArray(points) || points.length === 0 || !viewport) {
    return [];
  }

  const safeRadius = Math.max(4, Number(radiusPx) || 44);
  const radiusSq = safeRadius * safeRadius;
  const { width = 800, height = 480 } = viewport;
  const margin = safeRadius * 3;
  const clusters = [];

  for (let idx = 0; idx < points.length; idx += 1) {
    const item = points[idx];
    const coords = extractPointCoords(item);
    if (!coords) continue;

    const screen = lonLatToScreenPx(coords.lon, coords.lat, viewport);
    // Keep slightly off-screen points within margin so edge pins don't pop abruptly
    if (
      screen.x < -margin ||
      screen.x > width + margin ||
      screen.y < -margin ||
      screen.y > height + margin
    ) {
      continue;
    }

    const itemCount = Math.max(1, Math.floor(Number(item.count) || 1));
    let matched = null;
    let bestDistSq = radiusSq;

    for (let c = 0; c < clusters.length; c += 1) {
      const cluster = clusters[c];
      const dx = screen.x - cluster.x;
      const dy = screen.y - cluster.y;
      const distSq = dx * dx + dy * dy;
      if (distSq <= bestDistSq) {
        bestDistSq = distSq;
        matched = cluster;
      }
    }

    if (matched) {
      const prevWeight = matched.items.length;
      const nextWeight = prevWeight + 1;
      matched.x = (matched.x * prevWeight + screen.x) / nextWeight;
      matched.y = (matched.y * prevWeight + screen.y) / nextWeight;
      matched.sumLat += coords.lat;
      matched.lons.push(coords.lon);
      matched.minLat = Math.min(matched.minLat, coords.lat);
      matched.maxLat = Math.max(matched.maxLat, coords.lat);
      matched.items.push(item);
      matched.count += itemCount;
      if (!item.isAlbumPin) {
        matched.isAlbumPin = false;
      }
      if (
        !matched.representative?.url &&
        !matched.representative?.key &&
        (item.url || item.key)
      ) {
        matched.representative = item;
      }
    } else {
      clusters.push({
        id: String(item.key || item.folderPath || `cluster-${idx}`),
        x: screen.x,
        y: screen.y,
        sumLat: coords.lat,
        lons: [coords.lon],
        minLat: coords.lat,
        maxLat: coords.lat,
        count: itemCount,
        items: [item],
        representative: item,
        isAlbumPin: Boolean(item.isAlbumPin),
      });
    }
  }

  return clusters.map((cluster, idx) => {
    const n = cluster.items.length;
    const lat = cluster.sumLat / n;
    const lonSpan = computeLonSpan(cluster.lons);
    const lon = lonSpan.centerLon;
    const spreadDeg = Math.max(
      cluster.maxLat - cluster.minLat,
      lonSpan.spanDeg,
    );
    const rep = cluster.representative;
    const label = String(rep?.label || rep?.albumTitle || '').trim();
    const id =
      n === 1
        ? String(rep?.key || rep?.folderPath || `pt-${idx}`)
        : `cl-${String(rep?.key || rep?.folderPath || idx)}-${n}`;

    return {
      id,
      lat,
      lon,
      x: cluster.x,
      y: cluster.y,
      count: cluster.count,
      items: cluster.items,
      representative: rep,
      isAlbumPin: cluster.isAlbumPin,
      label,
      spreadDeg,
    };
  });
}

export function formatCoordinates(lat, lon) {
  if (!isValidCoord(lat, lon)) {
    return '';
  }
  return `${Number(lat).toFixed(4)}, ${Number(lon).toFixed(4)}`;
}

export function buildExternalMapUrl(template, lat, lon) {
  if (typeof template !== 'string' || !isValidCoord(lat, lon)) {
    return null;
  }
  const trimmed = template.trim();
  if (!trimmed || trimmed.length > 2048 || CONTROL_CHARS_RE.test(trimmed)) {
    return null;
  }
  if (!/^https:\/\//i.test(trimmed)) {
    return null;
  }
  if (!trimmed.includes('{lat}') || !trimmed.includes('{lon}')) {
    return null;
  }

  const latStr = Number(lat).toFixed(6);
  const lonStr = Number(lon).toFixed(6);
  const replaced = trimmed
    .replaceAll('{lat}', encodeURIComponent(latStr))
    .replaceAll('{lon}', encodeURIComponent(lonStr));

  try {
    const parsed = new URL(replaced);
    if (parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function ringToMercatorPath(ring) {
  if (!Array.isArray(ring) || ring.length < 3) {
    return '';
  }
  const parts = [];
  for (let i = 0; i < ring.length; i += 1) {
    const [lon, lat] = ring[i];
    const pt = lonLatToWorldPx(lon, lat, 0);
    const cmd = i === 0 ? 'M' : 'L';
    parts.push(`${cmd}${pt.x.toFixed(2)},${pt.y.toFixed(2)}`);
  }
  parts.push('Z');
  return parts.join('');
}

export function polylineToMercatorPath(coords) {
  if (!Array.isArray(coords) || coords.length < 2) {
    return '';
  }
  const parts = [];
  for (let i = 0; i < coords.length; i += 1) {
    const pair = coords[i];
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const [lon, lat] = pair;
    if (!isValidCoord(lat, lon)) continue;
    const pt = lonLatToWorldPx(lon, lat, 0);
    const cmd = parts.length === 0 ? 'M' : 'L';
    parts.push(`${cmd}${pt.x.toFixed(2)},${pt.y.toFixed(2)}`);
  }
  return parts.length >= 2 ? parts.join('') : '';
}

export function polylineToSmoothMercatorPath(coords) {
  if (!Array.isArray(coords) || coords.length < 2) {
    return '';
  }
  const pts = [];
  for (let i = 0; i < coords.length; i += 1) {
    const pair = coords[i];
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const [lon, lat] = pair;
    if (!isValidCoord(lat, lon)) continue;
    pts.push(lonLatToWorldPx(lon, lat, 0));
  }
  if (pts.length < 2) {
    return '';
  }
  if (pts.length === 2) {
    return `M${pts[0].x.toFixed(4)},${pts[0].y.toFixed(4)}L${pts[1].x.toFixed(4)},${pts[1].y.toFixed(4)}`;
  }

  const parts = [`M${pts[0].x.toFixed(4)},${pts[0].y.toFixed(4)}`];
  const firstMidX = (pts[0].x + pts[1].x) / 2;
  const firstMidY = (pts[0].y + pts[1].y) / 2;
  parts.push(`L${firstMidX.toFixed(4)},${firstMidY.toFixed(4)}`);

  for (let i = 1; i < pts.length - 1; i += 1) {
    const ctrl = pts[i];
    const next = pts[i + 1];
    const midX = (ctrl.x + next.x) / 2;
    const midY = (ctrl.y + next.y) / 2;
    parts.push(
      `Q${ctrl.x.toFixed(4)},${ctrl.y.toFixed(4)} ${midX.toFixed(4)},${midY.toFixed(4)}`,
    );
  }

  const last = pts[pts.length - 1];
  parts.push(`L${last.x.toFixed(4)},${last.y.toFixed(4)}`);
  return parts.join('');
}

function resolveGraticuleStep(zoom) {
  if (zoom < 2.8) return 30;
  if (zoom < 4.5) return 10;
  if (zoom < 6.5) return 5;
  if (zoom < 8.5) return 1;
  if (zoom < 10.5) return 0.25;
  if (zoom < 12.5) return 0.1;
  if (zoom < 14.5) return 0.02;
  return 0.005;
}

function graticuleDecimalsForStep(step) {
  if (step >= 1) return 0;
  if (step === 0.1) return 1;
  if (step >= 0.02) return 2;
  return 3;
}

function formatGraticuleLat(lat, decimals) {
  const absVal = Math.abs(lat);
  if (absVal < 1e-9) return '0°';
  return `${absVal.toFixed(decimals)}°${lat > 0 ? 'N' : 'S'}`;
}

function formatGraticuleLon(rawLon, decimals) {
  const norm = normalizeLon(rawLon);
  const absVal = Math.abs(norm);
  if (absVal < 1e-9) return '0°';
  if (Math.abs(absVal - 180) < 1e-9) return '180°';
  return `${absVal.toFixed(decimals)}°${norm > 0 ? 'E' : 'W'}`;
}

export function computeViewportGraticule({
  centerLat = 0,
  centerLon = 0,
  zoom = 2,
  width = 800,
  height = 480,
} = {}) {
  const safeW = Math.max(1, Number(width) || 1);
  const safeH = Math.max(1, Number(height) || 1);
  const safeZoom = clampZoom(zoom, 0, MAX_MAP_ZOOM);
  const stepDeg = resolveGraticuleStep(safeZoom);
  const decimals = graticuleDecimalsForStep(stepDeg);
  const worldSize = TILE_SIZE * Math.pow(2, safeZoom);
  const centerPx = lonLatToWorldPx(centerLon, centerLat, safeZoom);

  const topBoundY =
    safeH / 2 + (lonLatToWorldPx(0, MAX_CENTER_LAT, safeZoom).y - centerPx.y);
  const bottomBoundY =
    safeH / 2 + (lonLatToWorldPx(0, -MAX_CENTER_LAT, safeZoom).y - centerPx.y);
  const topY = Math.max(0, Math.min(safeH, topBoundY));
  const bottomY = Math.max(0, Math.min(safeH, bottomBoundY));

  const minWorldX = centerPx.x - safeW / 2;
  const maxWorldX = centerPx.x + safeW / 2;
  const minUnwrappedLon = (minWorldX / worldSize) * 360 - 180;
  const maxUnwrappedLon = (maxWorldX / worldSize) * 360 - 180;

  const meridians = [];
  const startLonIdx = Math.ceil(minUnwrappedLon / stepDeg - 1e-9);
  const endLonIdx = Math.floor(maxUnwrappedLon / stepDeg + 1e-9);
  const maxLines = 48;
  for (
    let idx = startLonIdx;
    idx <= endLonIdx && meridians.length < maxLines;
    idx += 1
  ) {
    const rawLon = Math.round(idx * stepDeg * 1e6) / 1e6;
    const worldX = ((rawLon + 180) / 360) * worldSize;
    const x = safeW / 2 + (worldX - centerPx.x);
    if (x < -1 || x > safeW + 1) continue;
    meridians.push({
      lon: normalizeLon(rawLon),
      rawLon,
      x,
      label: formatGraticuleLon(rawLon, decimals),
    });
  }

  const minWorldY = Math.max(0, centerPx.y - safeH / 2);
  const maxWorldY = Math.min(worldSize, centerPx.y + safeH / 2);
  const maxLat = Math.min(
    MAX_CENTER_LAT,
    worldPxToLonLat(centerPx.x, minWorldY, safeZoom).lat,
  );
  const minLat = Math.max(
    -MAX_CENTER_LAT,
    worldPxToLonLat(centerPx.x, maxWorldY, safeZoom).lat,
  );

  const parallels = [];
  const startLatIdx = Math.ceil(minLat / stepDeg - 1e-9);
  const endLatIdx = Math.floor(maxLat / stepDeg + 1e-9);
  for (
    let idx = startLatIdx;
    idx <= endLatIdx && parallels.length < maxLines;
    idx += 1
  ) {
    const lat = Math.round(idx * stepDeg * 1e6) / 1e6;
    if (lat < -MAX_CENTER_LAT || lat > MAX_CENTER_LAT) continue;
    const worldY = lonLatToWorldPx(0, lat, safeZoom).y;
    const y = safeH / 2 + (worldY - centerPx.y);
    if (y < -1 || y > safeH + 1) continue;
    parallels.push({
      lat,
      y,
      label: formatGraticuleLat(lat, decimals),
    });
  }

  return {
    stepDeg,
    meridians,
    parallels,
    topY,
    bottomY,
  };
}

function formatMetricRingLabel(km) {
  if (km < 1) {
    return `${Math.round(km * 1000)} m`;
  }
  return `${km} km`;
}

export function computeMetricRings(lat, zoom, { compact = false } = {}) {
  const safeZoom = Number(zoom);
  if (!Number.isFinite(safeZoom)) {
    return [];
  }

  if (compact) {
    if (safeZoom < 4.2) {
      return [];
    }
    return [
      { radiusPx: 26, km: null, label: '' },
      { radiusPx: 52, km: null, label: '' },
    ];
  }

  if (safeZoom < 6.0) {
    return [];
  }

  const safeLat = Number.isFinite(Number(lat))
    ? Math.max(-MAX_CENTER_LAT, Math.min(MAX_CENTER_LAT, Number(lat)))
    : 0;
  const cosLat = Math.max(0.1, Math.cos(safeLat * DEG_TO_RAD));
  const pxPerKm =
    (TILE_SIZE * Math.pow(2, safeZoom)) / (EARTH_EQUATOR_KM * cosLat);

  const rings = [];
  for (let i = 0; i < METRIC_RING_KM_STEPS.length; i += 1) {
    const km = METRIC_RING_KM_STEPS[i];
    const radiusPx = km * pxPerKm;
    if (radiusPx >= 30 && radiusPx <= 195) {
      rings.push({
        km,
        radiusPx,
        label: formatMetricRingLabel(km),
      });
    }
  }

  return rings;
}

export function buildGraticulePath({ latStep = 30, lonStep = 30 } = {}) {
  const segments = [];
  const safeLatStep = Math.max(5, Number(latStep) || 30);
  const safeLonStep = Math.max(5, Number(lonStep) || 30);

  for (let lat = -60; lat <= 75; lat += safeLatStep) {
    const { y } = lonLatToWorldPx(0, lat, 0);
    segments.push(`M0,${y.toFixed(2)}L${TILE_SIZE},${y.toFixed(2)}`);
  }

  const topY = lonLatToWorldPx(0, MAX_CENTER_LAT, 0).y;
  const botY = lonLatToWorldPx(0, -MAX_CENTER_LAT, 0).y;
  for (let lon = -180; lon <= 180; lon += safeLonStep) {
    const { x } = lonLatToWorldPx(lon, 0, 0);
    segments.push(
      `M${x.toFixed(2)},${topY.toFixed(2)}L${x.toFixed(2)},${botY.toFixed(2)}`,
    );
  }

  return segments.join('');
}
