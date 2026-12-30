import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { sanitizeDisplayText } from '../src/utils/imageFormats.js';
import {
  MAX_CENTER_LAT,
  MIN_COMPACT_MAP_ZOOM,
  computeMetricRings,
  computeSmartViewport,
  computeViewportGraticule,
  formatCoordinates,
  isValidCoord,
  lonLatToScreenPx,
  lonLatToWorldPx,
  worldPxToLonLat,
} from '../src/utils/mapMath.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_ROOT = path.resolve(__dirname, '..');

function readFrontendFile(relPath) {
  return fs.readFileSync(path.join(FRONTEND_ROOT, relPath), 'utf8');
}

function loadHelperBlock(relPath, exportNames, globals = {}) {
  const src = readFrontendFile(relPath);
  const startMarker = '/* testable-helpers:start */';
  const endMarker = '/* testable-helpers:end */';
  const startIdx = src.indexOf(startMarker);
  const endIdx = src.indexOf(endMarker);
  assert.ok(
    startIdx >= 0 && endIdx > startIdx,
    `Missing helper block in ${relPath}`,
  );
  const snippet = src.slice(startIdx + startMarker.length, endIdx);
  const globalNames = Object.keys(globals);
  const factory = vm.runInThisContext(
    `(function(${globalNames.join(', ')}) {\n${snippet}\nreturn { ${exportNames.join(', ')} };\n})`,
    { filename: relPath },
  );
  return factory(...globalNames.map((name) => globals[name]));
}

describe('Red-team #517 #3 + #520 #2 — computeSmartViewport framing without clipping', () => {
  it('fits 15-29 km Moscow/SPb city-scale multi-pin albums without overriding fitZoom up to 11', () => {
    // ~24.5 km N-S span across Moscow (55.65°N to 55.87°N)
    const moscowWide = [
      { latitude: 55.65, longitude: 37.6173 },
      { latitude: 55.87, longitude: 37.6173 },
    ];

    const viewports = [
      { name: 'mobile map', width: 355, height: 360 },
      { name: 'desktop map', width: 900, height: 420 },
      { name: 'modal map', width: 920, height: 520 },
      { name: 'LocationPicker', width: 460, height: 270 },
    ];

    for (const vpCfg of viewports) {
      const vp = computeSmartViewport(moscowWide, vpCfg.width, vpCfg.height, {
        compact: false,
      });
      assert.ok(
        vp.zoom < 11,
        `${vpCfg.name}: expected zoom < 11 for 24.5 km span, got ${vp.zoom}`,
      );
      const fullVp = { ...vp, width: vpCfg.width, height: vpCfg.height };
      for (const pt of moscowWide) {
        const scr = lonLatToScreenPx(pt.longitude, pt.latitude, fullVp);
        assert.ok(
          scr.x >= 24 && scr.x <= vpCfg.width - 24,
          `${vpCfg.name}: pin x clipped (${scr.x.toFixed(1)})`,
        );
        assert.ok(
          scr.y >= 24 && scr.y <= vpCfg.height - 24,
          `${vpCfg.name}: pin y clipped (${scr.y.toFixed(1)})`,
        );
      }
    }
  });

  it('always respects caller maxZoom even when maxZoom < 11 for both multi-pin and single/co-located points', () => {
    const cityPair = [
      { latitude: 55.7558, longitude: 37.6173 },
      { latitude: 55.7648, longitude: 37.6312 },
    ];
    const cappedPair = computeSmartViewport(cityPair, 900, 560, {
      compact: false,
      maxZoom: 9.5,
    });
    assert.ok(
      cappedPair.zoom <= 9.5,
      `Expected zoom <= caller maxZoom (9.5), got ${cappedPair.zoom}`,
    );

    const single = [{ latitude: 55.7558, longitude: 37.6173 }];
    const cappedSingle = computeSmartViewport(single, 900, 560, {
      compact: false,
      maxZoom: 10,
    });
    assert.equal(cappedSingle.zoom, 10);

    const colocated = [
      { latitude: 55.7558, longitude: 37.6173 },
      { latitude: 55.75585, longitude: 37.61735 },
    ];
    const normalColocated = computeSmartViewport(colocated, 900, 560, {
      compact: false,
    });
    assert.equal(normalColocated.zoom, 13);
  });

  it('fits wide-latitude Home .mapCard (Amalfi 40.6°N -> Tromsø 69.6°N) unclipped vertically on 375x667 & 1440x900', () => {
    assert.equal(MIN_COMPACT_MAP_ZOOM, 0.35);

    const wideLatGallery = [
      { latitude: 40.6333, longitude: 14.6029 }, // Amalfi
      { latitude: 55.7558, longitude: 37.6173 }, // Moscow
      { latitude: 69.6492, longitude: 18.9553 }, // Tromsø
    ];

    const cards = [
      { name: '375x667 mobile .mapCardCanvas', width: 291, height: 94 },
      { name: '1440x900 desktop .mapCardCanvas', width: 882, height: 110 },
    ];

    for (const card of cards) {
      const vp = computeSmartViewport(wideLatGallery, card.width, card.height, {
        compact: true,
      });
      assert.ok(
        vp.zoom >= MIN_COMPACT_MAP_ZOOM && vp.zoom < 1.45,
        `${card.name}: expected compact zoom in [0.35, 1.45), got ${vp.zoom}`,
      );

      const fullVp = { ...vp, width: card.width, height: card.height };
      for (const pt of wideLatGallery) {
        const scr = lonLatToScreenPx(pt.longitude, pt.latitude, fullVp);
        // .pinCompact is 30px diameter -> 15px half-height
        assert.ok(
          scr.y - 15 >= 0 && scr.y + 15 <= card.height,
          `${card.name}: pin (${pt.latitude}) vertically clipped at y=${scr.y.toFixed(1)} in h=${card.height}`,
        );
        assert.ok(
          scr.x - 15 >= 0 && scr.x + 15 <= card.width,
          `${card.name}: pin (${pt.latitude}) horizontally clipped at x=${scr.x.toFixed(1)} in w=${card.width}`,
        );
      }
    }
  });
});

describe('Red-team #517 #36 & #37 — coordinate validation, finite projection & Arctic MAX_CENTER_LAT=85', () => {
  it('rejects whitespace strings, arrays, objects, booleans, and non-finite values in isValidCoord', () => {
    const badInputs = [
      [' ', 37.6],
      [55.7, '   '],
      ['\t\n', 10],
      ['', 10],
      [[], 37.6],
      [55.7, []],
      [[55.7], 37.6],
      [{}, 37.6],
      [true, 37.6],
      [false, 37.6],
      [null, 37.6],
      [undefined, 37.6],
      [NaN, 37.6],
      [Infinity, 37.6],
      [55.7, -Infinity],
      ['Infinity', 37.6],
      ['NaN', 37.6],
    ];
    for (const [lat, lon] of badInputs) {
      assert.equal(
        isValidCoord(lat, lon),
        false,
        `Expected invalid coord for (${JSON.stringify(lat)}, ${JSON.stringify(lon)})`,
      );
    }

    assert.equal(isValidCoord(' 55.7558 ', '37.6173'), true);
    assert.equal(isValidCoord(85, 0), true);
    assert.equal(isValidCoord(-85, -180), true);
  });

  it('guards non-finite lon/lat/zoom in lonLatToWorldPx and worldPxToLonLat', () => {
    const cases = [
      [NaN, 55.7, 4],
      [Infinity, 55.7, 4],
      [-Infinity, 55.7, 4],
      [37.6, 55.7, Infinity],
      [37.6, 55.7, -Infinity],
      [37.6, 55.7, NaN],
      [37.6, 55.7, 1e6],
      [undefined, undefined, undefined],
    ];
    for (const [lon, lat, zoom] of cases) {
      const px = lonLatToWorldPx(lon, lat, zoom);
      assert.ok(
        Number.isFinite(px.x) && Number.isFinite(px.y),
        `Expected finite world px for (${lon}, ${lat}, ${zoom}), got (${px.x}, ${px.y})`,
      );
    }

    const geo = worldPxToLonLat(NaN, Infinity, Infinity);
    assert.ok(Number.isFinite(geo.lat) && Number.isFinite(geo.lon));
  });

  it('raises MAX_CENTER_LAT to 85 so Arctic pins up to 85° remain reachable', () => {
    assert.equal(MAX_CENTER_LAT, 85);

    const arcticGraticule = computeViewportGraticule({
      centerLat: 84.5,
      centerLon: 15.0,
      zoom: 9,
      width: 800,
      height: 500,
    });
    assert.ok(
      arcticGraticule.parallels.some((p) => p.lat >= 84 && p.lat <= 85),
      `Expected Arctic parallels between 84°N and 85°N, got ${JSON.stringify(arcticGraticule.parallels)}`,
    );

    const polar85 = computeViewportGraticule({
      centerLat: 85.0,
      centerLon: 15.0,
      zoom: 9,
      width: 800,
      height: 500,
    });
    assert.ok(
      polar85.parallels.some((p) => p.lat === 85),
      `Expected 85°N parallel, got ${JSON.stringify(polar85.parallels)}`,
    );

    const rings = computeMetricRings(84.5, 11, { compact: false });
    assert.ok(rings.length >= 1, 'Expected valid metric rings at 84.5°N');
  });
});

describe('Red-team #517 #4, #20, #22, #24, #35 — PhotoMap sizing, tiles, pointers, mobile perf & recovery', () => {
  const src = readFrontendFile('src/components/PhotoMap/PhotoMap.jsx');
  const css = readFrontendFile('src/components/PhotoMap/PhotoMap.module.css');

  it('measures el.clientWidth / el.clientHeight instead of getBoundingClientRect inside ResizeObserver', () => {
    const measureBlock = src.match(/const measure = \(\) => \{[\s\S]*?\};/);
    assert.ok(measureBlock, 'Expected measure() callback');
    assert.match(measureBlock[0], /el\.clientWidth/);
    assert.match(measureBlock[0], /el\.clientHeight/);
    assert.doesNotMatch(measureBlock[0], /getBoundingClientRect/);
  });

  it('imports MAX_CENTER_LAT and MIN_COMPACT_MAP_ZOOM from mapMath without hardcoding 82', () => {
    assert.match(src, /MAX_CENTER_LAT/);
    assert.match(src, /MIN_COMPACT_MAP_ZOOM/);
    assert.doesNotMatch(src, /const MAX_CENTER_LAT\s*=\s*82/);
    assert.match(src, /compact \? MIN_COMPACT_MAP_ZOOM : MIN_MAP_ZOOM/);
  });

  it('fixes StreetTileImg cached-load mount race and retries error tiles on pg:network-restored', () => {
    assert.match(src, /el && el\.complete && el\.naturalWidth > 0/);
    assert.match(src, /tileRetryEpoch/);
    assert.match(src, /pg:network-restored/);
    assert.match(src, /prev === 'error' \? 'loading' : prev/);
    assert.doesNotMatch(
      src,
      /useEffect\(\(\) => \{\s*setStatus\('loading'\);\s*\}, \[tile\.url\]\)/,
    );
  });

  it('cleans up ghost pointers on onLostPointerCapture', () => {
    assert.match(
      src,
      /onLostPointerCapture=\{\(e\) => finishPointer\(e, true\)\}/,
    );
  });

  it('RAF-coalesces pointermove, memoizes SilhouetteWorldLayer, skips SVG in Streets mode, and blocks Safari gestures', () => {
    assert.match(src, /const moveRafRef = useRef\(null\)/);
    assert.match(src, /scheduleViewportUpdate/);
    assert.match(
      src,
      /const SilhouetteWorldLayer = memo\(function SilhouetteWorldLayer/,
    );
    assert.match(src, /\{effectiveMode === 'silhouette' && \(\s*<svg/);
    assert.match(
      src,
      /addEventListener\('gesturestart',\s*handleGesture,\s*\{\s*passive:\s*false\s*\}\)/,
    );
    assert.match(
      src,
      /addEventListener\('gesturechange',\s*handleGesture,\s*\{\s*passive:\s*false\s*\}\)/,
    );
    assert.match(css, /\.pin\s*\{[^}]*touch-action:\s*none/s);
  });

  it('resets ClusterPin imgFailed when isOnline transitions false -> true', () => {
    const clusterBlock = src.match(
      /const ClusterPin = memo\(function ClusterPin[\s\S]*?^\}\);/m,
    );
    assert.ok(clusterBlock, 'Expected ClusterPin component');
    assert.match(clusterBlock[0], /isOnline/);
    assert.match(clusterBlock[0], /!wasOnline && isOnline/);
    assert.match(clusterBlock[0], /setImgFailed\(false\)/);
  });
});

describe('Red-team #517 #21 — LocationPicker blur error preservation & 6-decimal Apply precision', () => {
  const src = readFrontendFile('src/components/PhotoMap/LocationPicker.jsx');
  const helpers = loadHelperBlock(
    'src/components/PhotoMap/LocationPicker.jsx',
    ['roundCoord', 'formatPickerCoords', 'parseCoordsInput'],
    {
      isValidCoord,
      PLACE_MATCH_TOLERANCE_DEG: 0.0001,
      PLACE_NAME_MAX_LENGTH: 80,
    },
  );

  it('preserves full 6-decimal precision while formatting shorter coordinates to 4 decimals', () => {
    assert.equal(
      helpers.formatPickerCoords(55.755812, 37.617345),
      '55.755812, 37.617345',
    );
    assert.equal(
      helpers.formatPickerCoords(55.7558, 37.6173),
      '55.7558, 37.6173',
    );
    assert.equal(helpers.formatPickerCoords(55.75, 37.6), '55.7500, 37.6000');
    assert.deepEqual(
      helpers.parseCoordsInput(
        helpers.formatPickerCoords(55.755812, 37.617345),
      ),
      { lat: 55.755812, lon: 37.617345 },
    );
  });

  it('does not reset coordsError on blur and prevents blur before applyCoordsBtn onClick', () => {
    assert.doesNotMatch(src, /coordsFocused/);
    assert.match(src, /prevValueKeyRef\.current === valueKey/);
    assert.match(
      src,
      /className=\{styles\.applyCoordsBtn\}[\s\S]*?onMouseDown=\{\(e\) => e\.preventDefault\(\)\}/,
    );
  });
});

describe('Red-team #517 #2 & #35 — MapPage recovery & cluster strip onError fallbacks', () => {
  const mapPageSrc = readFrontendFile('src/pages/Map/MapPage.jsx');
  const modalSrc = readFrontendFile(
    'src/components/PhotoMap/PhotoMapModal.jsx',
  );

  it('bypasses stale !isOnlineRef.current when pg:network-restored fires on MapPage', () => {
    assert.match(mapPageSrc, /forceOnline = false/);
    assert.match(mapPageSrc, /!forceOnline &&/);
    assert.match(
      mapPageSrc,
      /onNetworkRestored[\s\S]*?loadMapData\(\{[\s\S]*?forceOnline:\s*true/,
    );
  });

  it('provides onError fallback and online recovery on cluster thumbnail strips in MapPage and PhotoMapModal', () => {
    assert.match(mapPageSrc, /const MemoryStripThumb = memo\(/);
    assert.match(
      mapPageSrc,
      /className=\{styles\.memoryThumbImg\}[\s\S]*?onError=/,
    );
    assert.match(mapPageSrc, /!wasOnline && isOnline/);

    assert.match(modalSrc, /const ModalClusterThumb = memo\(/);
    assert.match(modalSrc, /className=\{styles\.thumbImg\}[\s\S]*?onError=/);
    assert.match(modalSrc, /!wasOnline && isOnline/);
  });
});

describe('Red-team #517 #23, #35, #36 — PlaceGalleryPage stale switch, loadMore timeout, whitespace coords & recovery', () => {
  const src = readFrontendFile('src/pages/Map/PlaceGalleryPage.jsx');
  const helpers = loadHelperBlock(
    'src/pages/Map/PlaceGalleryPage.jsx',
    [
      'isValidPlaceCoord',
      'parsePlaceGalleryParams',
      'normalizeFolderPath',
      'clampRadiusM',
      'normalizeMediaType',
    ],
    {
      isValidCoord,
      formatCoordinates,
      sanitizeDisplayText,
      PLACE_API: '/api/gallery/map/place',
      PAGE_SIZE: 120,
      MIN_RADIUS_M: 50,
      MAX_RADIUS_M: 500000,
      DEFAULT_RADIUS_M: 500,
      FOLDER_PATH_RE: /^\d{1,4}\/[A-Za-z]+$/,
    },
  );

  it('rejects whitespace-only coordinates in isValidPlaceCoord and parsePlaceGalleryParams', () => {
    assert.equal(helpers.isValidPlaceCoord(' ', '37.6173'), false);
    assert.equal(helpers.isValidPlaceCoord('55.7558', '  '), false);
    assert.equal(helpers.isValidPlaceCoord([], 37.6173), false);
    assert.equal(helpers.isValidPlaceCoord(0, 0), false);
    assert.equal(helpers.isValidPlaceCoord('55.7558', '37.6173'), true);

    const badQuery = helpers.parsePlaceGalleryParams('?lat=%20&lon=37.6173');
    assert.equal(badQuery.hasValidQuery, false);
  });

  it('derives mediaFilter from query.type, clears stale state on placeKey switch, adds 8s timeout to loadMore & resets imgFailed online', () => {
    assert.match(src, /const mediaFilter = query\.type;/);
    assert.doesNotMatch(src, /useState\(query\.type\)/);
    assert.match(src, /const placeKey = /);
    assert.match(
      src,
      /const placeChanged = prevPlaceKeyRef\.current !== placeKey;/,
    );
    assert.match(src, /const isSwitchingPlace = loadedPlaceKey !== placeKey;/);

    const loadMoreBlock = src.match(
      /const loadMore = useCallback\(async \(\) => \{[\s\S]*?\}, \[[^\]]+\]\);/,
    );
    assert.ok(loadMoreBlock, 'Expected loadMore callback');
    assert.match(loadMoreBlock[0], /FETCH_TIMEOUT_MS/);
    assert.match(loadMoreBlock[0], /requestSeqRef\.current !== activeSeq/);
    assert.match(loadMoreBlock[0], /clearTimeout\(timeoutId\)/);

    const gridItemBlock = src.match(
      /const PlaceGridItem = memo\(function PlaceGridItem[\s\S]*?^\}\);/m,
    );
    assert.ok(gridItemBlock, 'Expected PlaceGridItem component');
    assert.match(gridItemBlock[0], /!wasOnline && isOnline/);
    assert.match(gridItemBlock[0], /setImgFailed\(false\)/);
  });
});

describe('Red-team #520 #1 & #3 — GalleryList CSS specificity & preview server 32-char tokens', () => {
  it('boosts .mapCardVisual .mapCardCanvas specificity above PhotoMap .root and preserves px-only/no-backdrop-filter/LF hygiene', () => {
    const css = readFrontendFile('src/pages/Gallery/GalleryList.module.css');
    assert.match(
      css,
      /\.mapCardVisual\s+\.mapCardCanvas,\s*\.mapCardVisual\s+\.mapCardVisualFallback\s*\{[^}]*position:\s*absolute[^}]*width:\s*76%/s,
    );
    assert.match(
      css,
      /@media\s*\(max-width:\s*600px\)[\s\S]*?\.mapCardVisual\s+\.mapCardCanvas,\s*\.mapCardVisual\s+\.mapCardVisualFallback\s*\{[^}]*left:\s*44%[^}]*width:\s*56%/s,
    );
    assert.match(
      css,
      /@media\s*\(max-width:\s*520px\)[\s\S]*?\.mapCardVisual\s+\.mapCardCanvas,\s*\.mapCardVisual\s+\.mapCardVisualFallback\s*\{[^}]*left:\s*48%[^}]*width:\s*52%/s,
    );

    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(stripped, /\b\d*\.?\d+rem\b/i);
    assert.doesNotMatch(stripped, /backdrop-filter/i);
    assert.equal(css.includes('\r'), false);
  });

  it('uses valid 32-char tokens in local_preview_server.mjs when present', () => {
    const previewPath =
      'C:\\Users\\Василий Шашлыков\\.gemini\\antigravity\\brain\\0febdae5-73b4-4e46-bbeb-9430a1d2b236\\scratch\\local_preview_server.mjs';
    if (!fs.existsSync(previewPath)) {
      return;
    }
    const raw = fs.readFileSync(previewPath, 'utf8');
    const tokenRe = /^[A-Za-z0-9_-]{32,64}$/;
    const shareToken = 'demo-share-token-private-gallery';
    const dropToken = 'demo-drop-token-private-gallery0';
    assert.match(shareToken, tokenRe);
    assert.match(dropToken, tokenRe);
    assert.ok(raw.includes(`token: '${shareToken}'`));
    assert.ok(raw.includes(`token: '${dropToken}'`));
    assert.ok(raw.includes(`/share/${shareToken}`));
    assert.ok(raw.includes(`/drop/${dropToken}`));
  });
});
