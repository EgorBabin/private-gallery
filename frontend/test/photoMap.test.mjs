import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  SEA_CUTOUTS,
  WORLD_BOUNDS,
  WORLD_LANDMASSES,
} from '../src/data/worldContinents.js';
import {
  HYDROLOGY_LAKES,
  RIVER_TIER1,
  RIVER_TIER2,
} from '../src/data/worldHydrology.js';
import {
  MAX_MERCATOR_LAT,
  TILE_SIZE,
  buildExternalMapUrl,
  buildGraticulePath,
  clampLat,
  clusterMapPoints,
  computeMetricRings,
  computeSmartViewport,
  computeViewportGraticule,
  formatCoordinates,
  getVisibleTiles,
  haversineKm,
  isValidCoord,
  lonLatToScreenPx,
  lonLatToWorldPx,
  normalizeLon,
  polylineToMercatorPath,
  polylineToSmoothMercatorPath,
  ringToMercatorPath,
  screenPxToLonLat,
  worldPxToLonLat,
} from '../src/utils/mapMath.js';
import {
  GALLERY_CARDS_CACHE_KEY,
  GALLERY_ITEMS_CACHE_KEY,
  GALLERY_ITEMS_CACHE_MAX_AGE_MS,
} from '../src/utils/galleryCache.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_ROOT = path.resolve(__dirname, '..');

function readFrontendFile(relPath) {
  return fs.readFileSync(path.join(FRONTEND_ROOT, relPath), 'utf8');
}

function pointInRing(lon, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const intersects =
      yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function isInAnyRing(lon, lat, polygons) {
  return polygons.some((poly) => pointInRing(lon, lat, poly.ring));
}

function cross2d(a, b, c) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function onSegment(a, b, p) {
  return (
    Math.min(a[0], b[0]) <= p[0] + 1e-9 &&
    p[0] <= Math.max(a[0], b[0]) + 1e-9 &&
    Math.min(a[1], b[1]) <= p[1] + 1e-9 &&
    p[1] <= Math.max(a[1], b[1]) + 1e-9
  );
}

function segmentsIntersect(a, b, c, d) {
  const o1 = cross2d(a, b, c);
  const o2 = cross2d(a, b, d);
  const o3 = cross2d(c, d, a);
  const o4 = cross2d(c, d, b);

  if (
    ((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) &&
    ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))
  ) {
    return true;
  }
  if (Math.abs(o1) < 1e-12 && onSegment(a, b, c)) return true;
  if (Math.abs(o2) < 1e-12 && onSegment(a, b, d)) return true;
  if (Math.abs(o3) < 1e-12 && onSegment(c, d, a)) return true;
  if (Math.abs(o4) < 1e-12 && onSegment(c, d, b)) return true;
  return false;
}

function signedRingArea(ring) {
  let area = 0;
  for (let i = 0; i < ring.length - 1; i += 1) {
    area += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  }
  return area / 2;
}

function loadMapPageHelpers() {
  const src = readFrontendFile('src/pages/Map/MapPage.jsx');
  const startMarker = '/* testable-helpers:start */';
  const endMarker = '/* testable-helpers:end */';
  const startIdx = src.indexOf(startMarker);
  const endIdx = src.indexOf(endMarker);
  assert.ok(startIdx >= 0 && endIdx > startIdx, 'Missing testable-helpers');
  const snippet = src.slice(startIdx + startMarker.length, endIdx);
  const factory = vm.runInThisContext(
    `(function(computeSmartViewport, isValidCoord, GALLERY_CARDS_CACHE_KEY, GALLERY_ITEMS_CACHE_KEY, GALLERY_ITEMS_CACHE_MAX_AGE_MS) {\n${snippet}\nreturn { normalizeFolderPath, buildAlbumRoute, sanitizeMapPayload, buildOfflineMapDataFromStorage, buildMapPointsAndPlaces };\n})`,
    { filename: 'src/pages/Map/MapPage.jsx' },
  );
  return factory(
    computeSmartViewport,
    isValidCoord,
    GALLERY_CARDS_CACHE_KEY,
    GALLERY_ITEMS_CACHE_KEY,
    GALLERY_ITEMS_CACHE_MAX_AGE_MS,
  );
}

describe('mapMath — Web Mercator projection & slippy tiles', () => {
  it('round-trips lon/lat <-> world pixels accurately across global landmarks', () => {
    const samples = [
      { name: 'Moscow', lon: 37.6173, lat: 55.7558 },
      { name: 'Sochi', lon: 39.7231, lat: 43.5855 },
      { name: 'Antalya', lon: 30.7133, lat: 36.8969 },
      { name: 'Kotor', lon: 18.7712, lat: 42.4247 },
      { name: 'Tokyo', lon: 139.6917, lat: 35.6895 },
      { name: 'New York', lon: -74.006, lat: 40.7128 },
      { name: 'Sydney', lon: 151.2093, lat: -33.8688 },
      { name: 'Null Island', lon: 0, lat: 0 },
    ];

    for (const zoom of [0, 2.5, 6, 13.7]) {
      for (const sample of samples) {
        const px = lonLatToWorldPx(sample.lon, sample.lat, zoom);
        const back = worldPxToLonLat(px.x, px.y, zoom);
        assert.ok(
          Math.abs(back.lat - sample.lat) < 1e-6,
          `${sample.name} lat mismatch at z=${zoom}`,
        );
        assert.ok(
          Math.abs(back.lon - sample.lon) < 1e-6,
          `${sample.name} lon mismatch at z=${zoom}`,
        );
      }
    }
  });

  it('clamps extreme latitudes to Web Mercator limits and normalizes longitudes', () => {
    assert.equal(clampLat(90), MAX_MERCATOR_LAT);
    assert.equal(clampLat(-90), -MAX_MERCATOR_LAT);
    assert.equal(clampLat(42.5), 42.5);
    assert.equal(normalizeLon(190), -170);
    assert.equal(normalizeLon(-190), 170);
    assert.equal(normalizeLon(180), 180);
    assert.equal(isValidCoord(55.75, 37.62), true);
    assert.equal(isValidCoord(null, 37.62), false);
    assert.equal(isValidCoord(undefined, 37.62), false);
    assert.equal(isValidCoord(true, 37.62), false);
    assert.equal(isValidCoord(91, 0), false);
    assert.equal(isValidCoord(0, 181), false);
  });

  it('round-trips screen pixels <-> lon/lat accurately', () => {
    const vp = {
      centerLat: 45.2,
      centerLon: 34.5,
      zoom: 5.4,
      width: 900,
      height: 540,
    };
    const pt = lonLatToScreenPx(39.7231, 43.5855, vp);
    const back = screenPxToLonLat(pt.x, pt.y, vp);
    assert.ok(Math.abs(back.lat - 43.5855) < 1e-5);
    assert.ok(Math.abs(back.lon - 39.7231) < 1e-5);
  });

  it('computes accurate haversine distances in km', () => {
    // Moscow to Saint Petersburg ~ 635 km
    const dist = haversineKm(55.7558, 37.6173, 59.9343, 30.3351);
    assert.ok(dist > 620 && dist < 655, `Unexpected distance: ${dist}`);
    assert.equal(haversineKm(55.75, 37.62, 55.75, 37.62), 0);
  });

  it('generates same-origin bounded slippy tiles with valid coordinates', () => {
    const tiles = getVisibleTiles(55.7558, 37.6173, 12.2, 800, 500);
    assert.ok(tiles.length >= 6 && tiles.length <= 40);
    for (const tile of tiles) {
      const maxIdx = Math.pow(2, tile.z);
      assert.ok(tile.x >= 0 && tile.x < maxIdx);
      assert.ok(tile.y >= 0 && tile.y < maxIdx);
      assert.ok(tile.width > 0 && tile.height > 0);
      assert.match(tile.url, /^\/api\/gallery\/map-tiles\/\d+\/\d+\/\d+$/);
    }
  });
});

describe('mapMath — smart auto-framing & dynamic screen-space clustering', () => {
  it('returns graceful Eurasia default viewport for empty points', () => {
    const full = computeSmartViewport([], 900, 540, { compact: false });
    assert.equal(full.centerLat, 45);
    assert.equal(full.centerLon, 35);
    assert.equal(full.zoom, 2.2);

    const compact = computeSmartViewport([], 360, 120, { compact: true });
    assert.equal(compact.zoom, 1.8);
  });

  it('frames single-city memories at regional zoom when compact and city zoom when interactive', () => {
    const moscowParks = [
      { latitude: 55.7558, longitude: 37.6173 }, // Kremlin
      { latitude: 55.7299, longitude: 37.6014 }, // Gorky Park
      { latitude: 55.8298, longitude: 37.6336 }, // VDNKh
    ];

    const compactVp = computeSmartViewport(moscowParks, 360, 120, {
      compact: true,
    });
    assert.ok(
      compactVp.zoom >= 4.0 && compactVp.zoom <= 5.6,
      `Expected regional zoom for compact single city, got ${compactVp.zoom}`,
    );

    const interactiveVp = computeSmartViewport(moscowParks, 900, 560, {
      compact: false,
    });
    assert.ok(
      interactiveVp.zoom >= 11 && interactiveVp.zoom <= 14.5,
      `Expected city zoom for interactive single city, got ${interactiveVp.zoom}`,
    );

    const singlePointVp = computeSmartViewport(
      [{ latitude: 42.4247, longitude: 18.7712 }],
      900,
      560,
      { compact: false },
    );
    assert.equal(singlePointVp.zoom, 13);
  });

  it('supports opt-in preferCityZoom for compact Streets mini-maps while preserving default Silhouette zoom', () => {
    const moscowParks = [
      { latitude: 55.7558, longitude: 37.6173 },
      { latitude: 55.7299, longitude: 37.6014 },
      { latitude: 55.8298, longitude: 37.6336 },
    ];
    const moscowCenterPair = [
      { latitude: 55.7558, longitude: 37.6173 },
      { latitude: 55.7648, longitude: 37.6312 },
    ];
    const kotorPin = [{ latitude: 42.4247, longitude: 18.7712 }];

    // Default compact Silhouette zoom remains untouched (4.0..5.6)
    const defaultCompact = computeSmartViewport(moscowParks, 360, 120, {
      compact: true,
    });
    assert.ok(
      defaultCompact.zoom >= 4.0 && defaultCompact.zoom <= 5.6,
      `Expected regional zoom 4.0..5.6, got ${defaultCompact.zoom}`,
    );

    // Compact Streets single pin -> 11.2
    const singleStreets = computeSmartViewport(kotorPin, 360, 120, {
      compact: true,
      preferCityZoom: true,
    });
    assert.equal(singleStreets.zoom, 11.2);

    // Compact Streets tight city spread (< 30 km) -> clamped to 8.5..13.5
    const parksStreets = computeSmartViewport(moscowParks, 360, 120, {
      compact: true,
      preferCityZoom: true,
    });
    assert.ok(
      parksStreets.zoom >= 8.5 && parksStreets.zoom <= 13.5,
      `Expected compact city zoom 8.5..13.5, got ${parksStreets.zoom}`,
    );

    const pairStreets = computeSmartViewport(moscowCenterPair, 360, 120, {
      compact: true,
      preferCityZoom: true,
    });
    assert.ok(
      pairStreets.zoom >= 10.5 && pairStreets.zoom <= 13.5,
      `Expected compact city pair zoom 10.5..13.5, got ${pairStreets.zoom}`,
    );

    // Moscow 4-pin album inside 374x84 compact Streets card: zero vertical/horizontal clipping, zoom >= 8.5
    const moscowFourPins = [
      { latitude: 55.7539, longitude: 37.6208 },
      { latitude: 55.7447, longitude: 37.6054 },
      { latitude: 55.764, longitude: 37.5925 },
      { latitude: 55.7103, longitude: 37.5428 },
    ];
    const compactCardVp = computeSmartViewport(moscowFourPins, 374, 84, {
      compact: true,
      preferCityZoom: true,
    });
    assert.ok(
      compactCardVp.zoom >= 8.5 && compactCardVp.zoom <= 13.5,
      `Expected compact 4-pin Moscow zoom in [8.5, 13.5], got ${compactCardVp.zoom}`,
    );
    const fullCompactCardVp = { ...compactCardVp, width: 374, height: 84 };
    for (const pt of moscowFourPins) {
      const scr = lonLatToScreenPx(
        pt.longitude,
        pt.latitude,
        fullCompactCardVp,
      );
      assert.ok(
        scr.y >= 20 && scr.y <= 64,
        `Compact Streets pin clipped vertically: y=${scr.y.toFixed(2)}`,
      );
      assert.ok(
        scr.x >= 22 && scr.x <= 352,
        `Compact Streets pin clipped horizontally: x=${scr.x.toFixed(2)}`,
      );
    }

    // Multi-region trips still frame the full trip even with preferCityZoom
    const multiRegion = computeSmartViewport(
      [
        { latitude: 55.7558, longitude: 37.6173 },
        { latitude: 43.5855, longitude: 39.7231 },
      ],
      360,
      120,
      { compact: true, preferCityZoom: true },
    );
    assert.ok(
      multiRegion.zoom < 6,
      `Multi-region compact map should stay regional, got ${multiRegion.zoom}`,
    );
  });

  it('frames multi-region memories (Moscow + Caucasus + Turkey) cleanly with breathing room', () => {
    const points = [
      { latitude: 55.7558, longitude: 37.6173 }, // Moscow
      { latitude: 43.5855, longitude: 39.7231 }, // Sochi / Caucasus
      { latitude: 36.8969, longitude: 30.7133 }, // Antalya / Turkey
    ];

    const width = 1000;
    const height = 600;
    const vp = computeSmartViewport(points, width, height, { compact: false });
    assert.ok(
      vp.zoom >= 3.2 && vp.zoom <= 5.2,
      `Unexpected regional zoom: ${vp.zoom}`,
    );

    // Every point must lie well inside the viewport (respecting breathing margin)
    const fullVp = { ...vp, width, height };
    for (const pt of points) {
      const scr = lonLatToScreenPx(pt.longitude, pt.latitude, fullVp);
      assert.ok(scr.x > 60 && scr.x < width - 60, `Point x clipped: ${scr.x}`);
      assert.ok(scr.y > 50 && scr.y < height - 50, `Point y clipped: ${scr.y}`);
    }
  });

  it('handles antimeridian-crossing trips across the Pacific cleanly without zooming to 13', () => {
    const width = 1000;
    const height = 600;
    const scenarios = [
      {
        name: 'Tokyo + Hawaii',
        points: [
          { latitude: 35.6895, longitude: 139.65 },
          { latitude: 21.3069, longitude: -157.86 },
        ],
        minZoom: 1.6,
        maxZoom: 5.5,
      },
      {
        name: 'Fiji + Samoa',
        points: [
          { latitude: -17.7134, longitude: 177.9 },
          { latitude: -13.8333, longitude: -171.7 },
        ],
        minZoom: 4.0,
        maxZoom: 8.0,
      },
      {
        name: 'Kamchatka + Alaska',
        points: [
          { latitude: 53.02, longitude: 158.65 },
          { latitude: 61.22, longitude: -149.9 },
        ],
        minZoom: 1.6,
        maxZoom: 5.5,
      },
      {
        name: 'Chukotka (±179.5°)',
        points: [
          { latitude: 66.0, longitude: 179.5 },
          { latitude: 66.0, longitude: -179.5 },
        ],
        minZoom: 7.0,
        maxZoom: 11.5,
      },
    ];

    for (const scenario of scenarios) {
      const vp = computeSmartViewport(scenario.points, width, height, {
        compact: false,
      });
      // Center longitude should stay near the Pacific/antimeridian, NOT Europe
      assert.ok(
        Math.abs(vp.centerLon) > 140,
        `${scenario.name}: expected Pacific centerLon, got ${vp.centerLon}`,
      );
      assert.notEqual(
        vp.zoom,
        13,
        `${scenario.name}: must never collapse to street-level zoom 13`,
      );
      assert.ok(
        vp.zoom >= scenario.minZoom && vp.zoom <= scenario.maxZoom,
        `${scenario.name}: expected zoom in [${scenario.minZoom}, ${scenario.maxZoom}], got ${vp.zoom}`,
      );

      const fullVp = { ...vp, width, height };
      for (const pt of scenario.points) {
        const scr = lonLatToScreenPx(pt.longitude, pt.latitude, fullVp);
        assert.ok(
          scr.x > 40 && scr.x < width - 40,
          `${scenario.name}: point x clipped (${scr.x})`,
        );
        assert.ok(
          scr.y > 40 && scr.y < height - 40,
          `${scenario.name}: point y clipped (${scr.y})`,
        );
      }
    }

    // Global >180° longitude span must also stay framed at world zoom (never wrap spreadKm < 30km)
    const globalSpan = [
      { latitude: 40.0, longitude: 0.0 },
      { latitude: 40.0, longitude: 139.7 },
      { latitude: 40.0, longitude: -122.4 },
    ];
    const globalVp = computeSmartViewport(globalSpan, width, height, {
      compact: false,
    });
    assert.ok(
      globalVp.zoom >= 1.6 && globalVp.zoom < 3.5,
      `Global >180° trip should stay at world zoom, got ${globalVp.zoom}`,
    );
  });

  it('merges nearby pins at low zoom and splits them as zoom increases', () => {
    const items = [
      {
        key: 'preview/2026/moscow/1.webp',
        latitude: 55.7558,
        longitude: 37.6173,
      },
      { key: 'preview/2026/moscow/2.webp', latitude: 55.762, longitude: 37.63 },
      {
        key: 'preview/2026/sochi/1.webp',
        latitude: 43.5855,
        longitude: 39.7231,
      },
    ];

    const lowZoomClusters = clusterMapPoints(
      items,
      { centerLat: 49.5, centerLon: 38.5, zoom: 4, width: 900, height: 600 },
      44,
    );
    assert.equal(lowZoomClusters.length, 2);
    const moscowCluster = lowZoomClusters.find((c) => c.count === 2);
    assert.ok(moscowCluster);
    assert.equal(moscowCluster.items.length, 2);
    assert.ok(moscowCluster.spreadDeg > 0.005);

    const highZoomClusters = clusterMapPoints(
      items.slice(0, 2),
      {
        centerLat: 55.759,
        centerLon: 37.624,
        zoom: 13.5,
        width: 900,
        height: 600,
      },
      44,
    );
    assert.equal(highZoomClusters.length, 2);
    assert.equal(highZoomClusters[0].count, 1);
    assert.equal(highZoomClusters[1].count, 1);
  });

  it('keeps wide Eurasian trips strictly inside narrow mobile viewports (368x716)', () => {
    const widePoints = [
      { latitude: 38.72, longitude: -9.14 }, // Lisbon
      { latitude: 55.7558, longitude: 37.6173 }, // Moscow
      { latitude: 53.3, longitude: 108.17 }, // Baikal
    ];
    const width = 368;
    const height = 716;
    const vp = computeSmartViewport(widePoints, width, height, {
      compact: false,
    });
    const fullVp = { ...vp, width, height };
    for (const pt of widePoints) {
      const scr = lonLatToScreenPx(pt.longitude, pt.latitude, fullVp);
      assert.ok(
        scr.x >= 24 && scr.x <= width - 24,
        `Mobile pin x out of bounds: ${scr.x}`,
      );
      assert.ok(
        scr.y >= 24 && scr.y <= height - 24,
        `Mobile pin y out of bounds: ${scr.y}`,
      );
    }
  });

  it('clusters antimeridian-straddling points around ±180° instead of prime meridian 0°', () => {
    const points = [
      { key: 'preview/2026/chukotka/1.webp', latitude: 65, longitude: 179.9 },
      { key: 'preview/2026/alaska/1.webp', latitude: 65, longitude: -179.9 },
    ];
    const clusters = clusterMapPoints(
      points,
      { centerLat: 65, centerLon: 180, zoom: 5, width: 800, height: 500 },
      44,
    );
    assert.equal(clusters.length, 1);
    assert.equal(clusters[0].count, 2);
    assert.ok(
      Math.abs(clusters[0].lon) >= 179.8,
      `Expected antimeridian cluster lon near ±180, got ${clusters[0].lon}`,
    );
    assert.ok(
      clusters[0].spreadDeg > 0 && clusters[0].spreadDeg < 1,
      `Expected small wrapped spreadDeg, got ${clusters[0].spreadDeg}`,
    );
  });

  it('preserves album pin counts and isAlbumPin semantics during clustering', () => {
    const points = [
      {
        key: 'album:2026/caucasus',
        latitude: 43.58,
        longitude: 39.72,
        count: 14,
        isAlbumPin: true,
        label: 'Кавказ',
      },
    ];
    const clusters = clusterMapPoints(
      points,
      { centerLat: 43.58, centerLon: 39.72, zoom: 6, width: 800, height: 500 },
      44,
    );
    assert.equal(clusters.length, 1);
    assert.equal(clusters[0].count, 14);
    assert.equal(clusters[0].isAlbumPin, true);
    assert.equal(clusters[0].label, 'Кавказ');
  });
});

describe('mapMath — coordinate formatting & XSS-safe external map URLs', () => {
  it('formats valid coordinates and rejects invalid inputs', () => {
    assert.equal(formatCoordinates(42.4247123, 18.771249), '42.4247, 18.7712');
    assert.equal(formatCoordinates(null, 18.77), '');
    assert.equal(formatCoordinates(95, 18.77), '');
  });

  it('allows valid https templates and blocks javascript:, http:, and malformed links', () => {
    assert.equal(
      buildExternalMapUrl(
        'https://www.openstreetmap.org/?mlat={lat}&mlon={lon}#map=15/{lat}/{lon}',
        42.4247,
        18.7712,
      ),
      'https://www.openstreetmap.org/?mlat=42.424700&mlon=18.771200#map=15/42.424700/18.771200',
    );

    assert.equal(
      buildExternalMapUrl('javascript:alert({lat},{lon})', 42.42, 18.77),
      null,
    );
    assert.equal(
      buildExternalMapUrl('JAVASCRIPT://example.com/{lat}/{lon}', 42.42, 18.77),
      null,
    );
    assert.equal(
      buildExternalMapUrl('data:text/html,{lat},{lon}', 42.42, 18.77),
      null,
    );
    assert.equal(
      buildExternalMapUrl(
        'http://maps.example.com/?q={lat},{lon}',
        42.42,
        18.77,
      ),
      null,
    );
    assert.equal(
      buildExternalMapUrl('//maps.example.com/?q={lat},{lon}', 42.42, 18.77),
      null,
    );
    assert.equal(
      buildExternalMapUrl('https://maps.example.com/?q={lat}', 42.42, 18.77),
      null,
    );
    assert.equal(
      buildExternalMapUrl(
        'https://user:pass@maps.example.com/?q={lat},{lon}',
        42.42,
        18.77,
      ),
      null,
    );
    assert.equal(
      buildExternalMapUrl(
        'https://maps.example.com/?q={lat},{lon}',
        null,
        18.77,
      ),
      null,
    );
  });
});

describe('worldContinents — polygon integrity & regional coastline accuracy', () => {
  it('validates all landmass and inland sea polygon rings and SVG path generation', () => {
    assert.ok(WORLD_LANDMASSES.length >= 25);
    assert.ok(SEA_CUTOUTS.length >= 4);

    for (const poly of [...WORLD_LANDMASSES, ...SEA_CUTOUTS]) {
      assert.ok(typeof poly.id === 'string' && poly.id.length > 0);
      assert.ok(
        Array.isArray(poly.ring) && poly.ring.length >= 4,
        `${poly.id} too few vertices`,
      );
      const first = poly.ring[0];
      const last = poly.ring[poly.ring.length - 1];
      assert.deepEqual(first, last, `${poly.id} ring is not closed`);

      for (const [lon, lat] of poly.ring) {
        assert.ok(
          Number.isFinite(lon) &&
            lon >= WORLD_BOUNDS.minLon &&
            lon <= WORLD_BOUNDS.maxLon,
          `${poly.id} invalid lon ${lon}`,
        );
        assert.ok(
          Number.isFinite(lat) &&
            lat >= WORLD_BOUNDS.minLat &&
            lat <= WORLD_BOUNDS.maxLat,
          `${poly.id} invalid lat ${lat}`,
        );
      }

      const d = ringToMercatorPath(poly.ring);
      assert.ok(d.startsWith('M') && d.endsWith('Z'));
      assert.doesNotMatch(d, /NaN|Infinity/);
    }

    const graticule = buildGraticulePath({ latStep: 30, lonStep: 30 });
    assert.ok(graticule.includes(`L${TILE_SIZE},`));
    assert.doesNotMatch(graticule, /NaN/);
  });

  it('has ZERO self-intersecting (bowtie) polygon rings across all landmasses and sea cutouts', () => {
    for (const poly of [...WORLD_LANDMASSES, ...SEA_CUTOUTS]) {
      const ring = poly.ring;
      const edgeCount = ring.length - 1;
      for (let i = 0; i < edgeCount; i += 1) {
        const a = ring[i];
        const b = ring[i + 1];
        for (let j = i + 2; j < edgeCount; j += 1) {
          // Skip adjacent closing edge pair (edge 0 and last edge share vertex 0)
          if (i === 0 && j === edgeCount - 1) continue;
          const c = ring[j];
          const d = ring[j + 1];
          assert.equal(
            segmentsIntersect(a, b, c, d),
            false,
            `${poly.id} self-intersects between edge ${i} ([${a}]->[${b}]) and edge ${j} ([${c}]->[${d}])`,
          );
        }
      }
    }

    const michHuron = SEA_CUTOUTS.find(
      (s) => s.id === 'great_lakes_michigan_huron',
    );
    assert.ok(michHuron);
    assert.ok(
      Math.abs(signedRingArea(michHuron.ring)) > 10,
      `Expected non-degenerate Lakes Michigan & Huron area, got ${signedRingArea(michHuron.ring)}`,
    );
  });

  it('places key cities on land and major seas/oceans in water', () => {
    const landCities = [
      ['Moscow', 37.62, 55.75],
      ['Saint Petersburg', 30.5, 59.8],
      ['Krasnodar/Caucasus', 39.0, 45.0],
      ['Ankara/Turkey', 32.85, 39.93],
      ['Crimea inland', 34.1, 45.0],
      ['Paris', 2.35, 48.86],
      ['London', -0.12, 51.51],
      ['Madrid', -3.7, 40.4],
      ['Rome', 12.6, 41.95],
      ['New York', -74.5, 41.0],
      ['La Paz (Baja California)', -110.31, 24.14],
      ['Loreto (Baja California)', -111.34, 26.01],
      ['Tokyo inland', 139.0, 36.2],
      ['Sydney inland', 150.0, -33.5],
    ];
    for (const [name, lon, lat] of landCities) {
      assert.equal(
        isInAnyRing(lon, lat, WORLD_LANDMASSES),
        true,
        `${name} [${lon}, ${lat}] should be inside landmass`,
      );
      assert.equal(
        isInAnyRing(lon, lat, SEA_CUTOUTS),
        false,
        `${name} [${lon}, ${lat}] should not be inside a sea cutout`,
      );
    }

    const openSeas = [
      ['Black Sea center', 34.0, 43.0],
      ['Mediterranean Sea', 18.0, 35.0],
      ['Adriatic Sea', 15.5, 42.8],
      ['Atlantic Ocean', -35.0, 30.0],
      ['Baltic Sea', 19.5, 57.5],
    ];
    for (const [name, lon, lat] of openSeas) {
      assert.equal(
        isInAnyRing(lon, lat, WORLD_LANDMASSES),
        false,
        `${name} [${lon}, ${lat}] should be open water`,
      );
    }

    const inlandSeas = [
      ['Caspian Sea center', 50.5, 41.5],
      ['Lake Baikal', 107.6, 53.3],
    ];
    for (const [name, lon, lat] of inlandSeas) {
      assert.equal(
        isInAnyRing(lon, lat, SEA_CUTOUTS),
        true,
        `${name} [${lon}, ${lat}] should be inside SEA_CUTOUTS`,
      );
    }
  });
});

describe('worldHydrology & mapMath — rivers, inland lakes, adaptive graticule & metric radar rings', () => {
  it('validates polylineToMercatorPath and smooth polylineToSmoothMercatorPath open SVG path generation', () => {
    const sampleCoords = [
      [35.85, 55.52],
      [37.6173, 55.7495],
      [38.84, 55.08],
    ];
    const pathD = polylineToMercatorPath(sampleCoords);
    assert.ok(pathD.startsWith('M'));
    assert.ok(pathD.includes('L'));
    assert.equal(pathD.endsWith('Z'), false);
    assert.doesNotMatch(pathD, /NaN|Infinity/);

    const smoothD = polylineToSmoothMercatorPath(sampleCoords);
    assert.ok(smoothD.startsWith('M'));
    assert.ok(smoothD.includes('Q'));
    assert.equal(smoothD.endsWith('Z'), false);
    assert.doesNotMatch(smoothD, /NaN|Infinity/);

    const twoPtSmooth = polylineToSmoothMercatorPath(sampleCoords.slice(0, 2));
    assert.ok(twoPtSmooth.startsWith('M') && twoPtSmooth.includes('L'));
    assert.equal(twoPtSmooth.includes('Q'), false);

    assert.equal(polylineToMercatorPath([]), '');
    assert.equal(polylineToMercatorPath([[37.6, 55.7]]), '');
    assert.equal(polylineToMercatorPath(null), '');
    assert.equal(polylineToSmoothMercatorPath([]), '');
    assert.equal(polylineToSmoothMercatorPath([[37.6, 55.7]]), '');
    assert.equal(polylineToSmoothMercatorPath(null), '');
  });

  it('validates RIVER_TIER1 (19), RIVER_TIER2 (17, incl. Moskva <= 5km from Moscow), and non-self-intersecting HYDROLOGY_LAKES (5)', () => {
    assert.equal(RIVER_TIER1.length, 19);
    assert.equal(RIVER_TIER2.length, 17);
    assert.equal(HYDROLOGY_LAKES.length, 5);

    const ids = new Set();
    for (const river of [...RIVER_TIER1, ...RIVER_TIER2]) {
      assert.ok(typeof river.id === 'string' && river.id.length > 0);
      assert.equal(ids.has(river.id), false, `Duplicate id ${river.id}`);
      ids.add(river.id);
      assert.ok(
        Array.isArray(river.coords) && river.coords.length >= 2,
        `${river.id} too few points`,
      );
      for (const [lon, lat] of river.coords) {
        assert.ok(
          Number.isFinite(lon) &&
            lon >= WORLD_BOUNDS.minLon &&
            lon <= WORLD_BOUNDS.maxLon,
          `${river.id} invalid lon ${lon}`,
        );
        assert.ok(
          Number.isFinite(lat) &&
            lat >= WORLD_BOUNDS.minLat &&
            lat <= WORLD_BOUNDS.maxLat,
          `${river.id} invalid lat ${lat}`,
        );
      }
      const d = polylineToMercatorPath(river.coords);
      assert.ok(d.startsWith('M') && d.includes('L') && !d.endsWith('Z'));
      assert.doesNotMatch(d, /NaN|Infinity/);

      const smoothD = polylineToSmoothMercatorPath(river.coords);
      assert.ok(
        smoothD.startsWith('M') &&
          smoothD.includes('Q') &&
          !smoothD.endsWith('Z'),
      );
      assert.doesNotMatch(smoothD, /NaN|Infinity/);
    }

    // Moskva River must have rich S-bend vertices and pass within <= 5 km of Moscow center (55.7558, 37.6173)
    const moskva = RIVER_TIER2.find((r) => r.id === 'moskva');
    assert.ok(moskva, 'Missing Moskva River in RIVER_TIER2');
    assert.ok(
      moskva.coords.length >= 18,
      `Expected >= 18 Moskva River S-bend vertices, got ${moskva.coords.length}`,
    );
    const hydrologyBytes = Buffer.byteLength(
      readFrontendFile('src/data/worldHydrology.js'),
      'utf8',
    );
    assert.ok(
      hydrologyBytes <= 11264,
      `Expected worldHydrology.js <= 11 KB, got ${hydrologyBytes} bytes`,
    );
    const minDistKm = Math.min(
      ...moskva.coords.map(([lon, lat]) =>
        haversineKm(55.7558, 37.6173, lat, lon),
      ),
    );
    assert.ok(
      minDistKm <= 5,
      `Expected Moskva River <= 5 km from Moscow center, got ${minDistKm.toFixed(2)} km`,
    );

    // Every inland lake must be closed, non-degenerate, non-self-intersecting, and disjoint from all landCities
    const landCities = [
      ['Moscow', 37.62, 55.75],
      ['Saint Petersburg', 30.5, 59.8],
      ['Krasnodar/Caucasus', 39.0, 45.0],
      ['Ankara/Turkey', 32.85, 39.93],
      ['Crimea inland', 34.1, 45.0],
      ['Paris', 2.35, 48.86],
      ['London', -0.12, 51.51],
      ['Madrid', -3.7, 40.4],
      ['Rome', 12.6, 41.95],
      ['New York', -74.5, 41.0],
      ['La Paz (Baja California)', -110.31, 24.14],
      ['Loreto (Baja California)', -111.34, 26.01],
      ['Tokyo inland', 139.0, 36.2],
      ['Sydney inland', 150.0, -33.5],
    ];

    for (const lake of HYDROLOGY_LAKES) {
      assert.ok(typeof lake.id === 'string' && lake.id.length > 0);
      assert.ok(Array.isArray(lake.ring) && lake.ring.length >= 4);
      assert.deepEqual(
        lake.ring[0],
        lake.ring[lake.ring.length - 1],
        `${lake.id} ring is not closed`,
      );
      assert.ok(
        Math.abs(signedRingArea(lake.ring)) > 0.05,
        `${lake.id} degenerate area`,
      );

      const edgeCount = lake.ring.length - 1;
      for (let i = 0; i < edgeCount; i += 1) {
        const a = lake.ring[i];
        const b = lake.ring[i + 1];
        for (let j = i + 2; j < edgeCount; j += 1) {
          if (i === 0 && j === edgeCount - 1) continue;
          const c = lake.ring[j];
          const d = lake.ring[j + 1];
          assert.equal(
            segmentsIntersect(a, b, c, d),
            false,
            `${lake.id} self-intersects between edge ${i} and ${j}`,
          );
        }
      }

      const d = ringToMercatorPath(lake.ring);
      assert.ok(d.startsWith('M') && d.endsWith('Z'));
      assert.doesNotMatch(d, /NaN|Infinity/);

      for (const [city, lon, lat] of landCities) {
        assert.equal(
          pointInRing(lon, lat, lake.ring),
          false,
          `${city} [${lon}, ${lat}] must not fall inside ${lake.id}`,
        );
      }
    }
  });

  it('computes adaptive viewport-culled graticule across Moscow zoom bands and the antimeridian', () => {
    const zoomExpectations = [
      [2.0, 30],
      [3.5, 10],
      [4.9, 5],
      [7.0, 1],
      [9.5, 0.25],
      [11.5, 0.1],
      [13.5, 0.02],
      [15.0, 0.005],
    ];

    for (const [zoom, expectedStep] of zoomExpectations) {
      const g = computeViewportGraticule({
        centerLat: 55.7558,
        centerLon: 37.6173,
        zoom,
        width: 800,
        height: 500,
      });
      assert.equal(g.stepDeg, expectedStep, `Unexpected step at z=${zoom}`);
      assert.ok(g.meridians.length > 0, `Expected meridians at z=${zoom}`);
      assert.ok(g.parallels.length > 0, `Expected parallels at z=${zoom}`);
      for (const m of g.meridians) {
        assert.ok(m.x >= -1 && m.x <= 801);
        assert.ok(typeof m.label === 'string' && m.label.includes('°'));
      }
      for (const p of g.parallels) {
        assert.ok(p.y >= -1 && p.y <= 501);
        assert.ok(typeof p.label === 'string' && p.label.includes('°'));
      }
    }

    // Moscow compact Silhouette (z=4.9, 360x120) crosses 55°N and 35°E/40°E
    const compactMoscow = computeViewportGraticule({
      centerLat: 55.7558,
      centerLon: 37.6173,
      zoom: 4.9,
      width: 360,
      height: 120,
    });
    assert.equal(compactMoscow.stepDeg, 5);
    assert.ok(compactMoscow.parallels.some((p) => p.label === '55°N'));
    assert.ok(compactMoscow.meridians.some((m) => m.label === '35°E'));
    assert.ok(compactMoscow.meridians.some((m) => m.label === '40°E'));

    // Antimeridian crossing (179.5°E): continuous left-to-right screen positions across 180°
    const anti = computeViewportGraticule({
      centerLat: 65,
      centerLon: 179.5,
      zoom: 5.0,
      width: 800,
      height: 500,
    });
    assert.ok(anti.meridians.some((m) => m.label === '175°E'));
    assert.ok(anti.meridians.some((m) => m.label === '180°'));
    assert.ok(anti.meridians.some((m) => m.label === '175°W'));
    for (let i = 1; i < anti.meridians.length; i += 1) {
      assert.ok(
        anti.meridians[i].x > anti.meridians[i - 1].x,
        'Antimeridian lines must remain strictly ordered left-to-right',
      );
    }
  });

  it('computes true Mercator metric radar rings for interactive (z>=6.0) and compact (z>=4.2) Silhouette', () => {
    const allowedLabels = new Set([
      '250 m',
      '500 m',
      '1 km',
      '2 km',
      '5 km',
      '10 km',
      '25 km',
      '50 km',
      '100 km',
    ]);

    assert.deepEqual(computeMetricRings(55.7558, 5.9, { compact: false }), []);
    assert.deepEqual(computeMetricRings(55.7558, 4.1, { compact: true }), []);

    const compactRings = computeMetricRings(55.7558, 4.4, { compact: true });
    assert.equal(compactRings.length, 2);
    assert.equal(compactRings[0].radiusPx, 26);
    assert.equal(compactRings[1].radiusPx, 52);

    for (const zoom of [6.0, 8.0, 11.0, 13.0, 14.0]) {
      const rings = computeMetricRings(55.7558, zoom, { compact: false });
      assert.ok(
        rings.length >= 2 && rings.length <= 3,
        `Expected 2..3 rings at Moscow z=${zoom}, got ${rings.length}`,
      );
      for (let i = 0; i < rings.length; i += 1) {
        assert.ok(rings[i].radiusPx >= 30 && rings[i].radiusPx <= 195);
        assert.ok(allowedLabels.has(rings[i].label));
        if (i > 0) {
          assert.ok(rings[i].radiusPx > rings[i - 1].radiusPx);
        }
      }
    }

    // Doubling zoom scale (+1 zoom) doubles pixel radius for the same km ring
    const r11 = computeMetricRings(55.7558, 11.0, { compact: false }).find(
      (r) => r.km === 2,
    );
    const r12 = computeMetricRings(55.7558, 12.0, { compact: false }).find(
      (r) => r.km === 2,
    );
    assert.ok(r11 && r12);
    assert.ok(Math.abs(r12.radiusPx / r11.radiusPx - 2) < 1e-6);
  });
});

describe('MapPage helpers — payload sanitization, offline cache & place chips', () => {
  const helpers = loadMapPageHelpers();

  it('builds safe album routes with optional ?item= query parameter', () => {
    assert.equal(helpers.buildAlbumRoute('/2026/turkey/'), '/2026/turkey');
    assert.equal(
      helpers.buildAlbumRoute('2026/turkey', 'preview/2026/turkey/1.webp'),
      '/2026/turkey?item=preview%2F2026%2Fturkey%2F1.webp',
    );
  });

  it('reconstructs map data offline from cached cards and folder items without disabled albums', () => {
    const now = Date.parse('2026-12-29T12:00:00Z');
    const store = new Map([
      [
        GALLERY_CARDS_CACHE_KEY,
        JSON.stringify({
          savedAt: now - 3600_000,
          cards: [
            {
              path: '2026/turkey',
              title: 'Турция',
              year: 2026,
              imageCount: 12,
              videoCount: 2,
              geoCount: 0,
              mapEnabled: true,
              mapLat: 36.8969,
              mapLon: 30.7133,
              mapLabel: 'Анталья',
              previewKey: 'preview/2026/turkey/cover.webp',
            },
            {
              path: '2026/hidden',
              title: 'Скрытый',
              mapEnabled: false,
              mapLat: 55.75,
              mapLon: 37.62,
            },
          ],
        }),
      ],
      [
        GALLERY_ITEMS_CACHE_KEY,
        JSON.stringify({
          '2026/moscow': {
            title: 'Москва',
            updatedAt: now - 3600_000,
            items: [
              {
                key: 'preview/2026/moscow/01.webp',
                etag: 'abc',
                latitude: 55.7558,
                longitude: 37.6173,
              },
            ],
          },
          '2026/hidden': {
            title: 'Скрытый',
            updatedAt: now - 3600_000,
            items: [
              {
                key: 'preview/2026/hidden/01.webp',
                latitude: 55.75,
                longitude: 37.62,
              },
            ],
          },
        }),
      ],
    ]);

    const mockStorage = {
      getItem: (k) => store.get(k) ?? null,
    };

    const offline = helpers.buildOfflineMapDataFromStorage(mockStorage, now);
    assert.ok(offline);
    assert.equal(offline.config.streetsEnabled, false);
    assert.equal(offline.items.length, 1);
    assert.equal(offline.items[0].folderPath, '2026/moscow');
    assert.equal(offline.albumPins.length, 1);
    assert.equal(offline.albumPins[0].folderPath, '2026/turkey');

    const { mapPoints, places } = helpers.buildMapPointsAndPlaces(offline);
    assert.equal(mapPoints.length, 2);
    assert.equal(places.length, 2);
    assert.ok(mapPoints.some((p) => p.isAlbumPin && p.label === 'Анталья'));
  });
});

describe('Map UI & CSS contract compliance (zero rem, explicit SVG sizing, pure LF, a11y)', () => {
  const ownedFiles = [
    'src/data/worldContinents.js',
    'src/data/worldHydrology.js',
    'src/utils/mapMath.js',
    'src/components/PhotoMap/PhotoMap.jsx',
    'src/components/PhotoMap/PhotoMap.module.css',
    'src/components/PhotoMap/PhotoMapModal.jsx',
    'src/components/PhotoMap/PhotoMapModal.module.css',
    'src/components/PhotoMap/LocationPicker.jsx',
    'src/pages/Map/MapPage.jsx',
    'src/pages/Map/MapPage.module.css',
    'test/photoMap.test.mjs',
  ];

  const cssFiles = [
    'src/components/PhotoMap/PhotoMap.module.css',
    'src/components/PhotoMap/PhotoMapModal.module.css',
    'src/pages/Map/MapPage.module.css',
  ];

  it('uses zero rem units, zero backdrop-filter, and respects prefers-reduced-motion in all CSS modules', () => {
    for (const relPath of cssFiles) {
      const css = readFrontendFile(relPath);
      const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
      assert.doesNotMatch(
        stripped,
        /\d\s*rem\b/i,
        `${relPath} must strictly use px, never rem`,
      );
      assert.doesNotMatch(
        stripped,
        /backdrop-filter/i,
        `${relPath} must avoid backdrop-filter`,
      );
      assert.match(
        css,
        /@media\s*\(prefers-reduced-motion:\s*reduce\)/,
        `${relPath} must respect prefers-reduced-motion`,
      );
    }

    const photoMapCss = readFrontendFile(
      'src/components/PhotoMap/PhotoMap.module.css',
    );
    assert.match(photoMapCss, /\.mapSvg\s*\{[^}]*width:\s*100%/s);
    assert.match(photoMapCss, /\.mapSvg\s*\{[^}]*height:\s*100%/s);
    assert.match(photoMapCss, /touch-action:\s*none/);

    const modalCss = readFrontendFile(
      'src/components/PhotoMap/PhotoMapModal.module.css',
    );
    assert.match(modalCss, /z-index:\s*10030/);
  });

  it('uses pure LF line endings across all owned files', () => {
    for (const relPath of ownedFiles) {
      const raw = readFrontendFile(relPath);
      assert.equal(
        raw.includes('\r'),
        false,
        `${relPath} must use pure LF (\\n) line endings`,
      );
    }
  });

  it('exposes exact #297 component exports and portal/a11y/security wiring', () => {
    const photoMapSrc = readFrontendFile(
      'src/components/PhotoMap/PhotoMap.jsx',
    );
    assert.match(photoMapSrc, /export function PhotoMap\(/);
    assert.match(photoMapSrc, /export default PhotoMap;/);
    assert.match(
      photoMapSrc,
      /const \[measured, setMeasured\] = useState\(false\)/,
    );
    assert.match(photoMapSrc, /fitRequest = null/);
    assert.match(photoMapSrc, /if \(!gestureRef\.current\.moved\)/);
    assert.match(photoMapSrc, /RIVER_TIER1_PATH/);
    assert.match(photoMapSrc, /RIVER_TIER2_PATH/);
    assert.match(photoMapSrc, /HYDROLOGY_LAKES_PATH/);
    assert.match(photoMapSrc, /polylineToSmoothMercatorPath/);
    assert.match(photoMapSrc, /RADAR_LABEL_MIN_DIST_PX\s*=\s*160/);
    assert.match(photoMapSrc, /computeViewportGraticule/);
    assert.match(photoMapSrc, /computeMetricRings/);
    assert.match(photoMapSrc, /preferCityZoom:\s*preferCompactCityZoom/);
    assert.doesNotMatch(photoMapSrc, /tile\.openstreetmap\.org|cartocdn\.com/i);

    const modalSrc = readFrontendFile(
      'src/components/PhotoMap/PhotoMapModal.jsx',
    );
    assert.match(modalSrc, /export function PhotoMapModal\(/);
    assert.match(modalSrc, /export default PhotoMapModal;/);
    assert.match(modalSrc, /createPortal\(/);
    assert.match(modalSrc, /useDialogA11y\(/);
    assert.match(modalSrc, /stopPropagation\(\)/);
    assert.match(modalSrc, /prevOpenRef/);
    assert.match(modalSrc, /setFitRequest\(/);
    assert.doesNotMatch(modalSrc, /clusterZoomHint/);

    const pageSrc = readFrontendFile('src/pages/Map/MapPage.jsx');
    assert.match(pageSrc, /export default function MapPage\(/);
    assert.match(pageSrc, /\/api\/gallery\/map/);
    assert.match(pageSrc, /8000/);
    assert.match(
      pageSrc,
      /clearAllOfflineCaches\(\{\s*preserveShell:\s*true\s*\}\)/,
    );
    assert.match(pageSrc, /fitRequest=\{fitRequest\}/);
  });
});
