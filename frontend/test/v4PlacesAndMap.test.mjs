import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { sanitizeDisplayText } from '../src/utils/imageFormats.js';
import {
  formatCoordinates,
  haversineKm,
  isValidCoord,
} from '../src/utils/mapMath.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_ROOT = path.resolve(__dirname, '..');

function readFrontendFile(relPath) {
  return fs.readFileSync(path.join(FRONTEND_ROOT, relPath), 'utf8');
}

function loadHelperBlock(
  relPath,
  exportNames,
  {
    startMarker = '/* testable-helpers:start */',
    endMarker = '/* testable-helpers:end */',
    globals = {},
  } = {},
) {
  const src = readFrontendFile(relPath);
  const startIdx = src.indexOf(startMarker);
  const endIdx = src.indexOf(endMarker);
  assert.ok(
    startIdx >= 0 && endIdx > startIdx,
    `Missing helper block (${startMarker}) in ${relPath}`,
  );
  const snippet = src.slice(startIdx + startMarker.length, endIdx);
  const globalNames = Object.keys(globals);
  const factory = vm.runInThisContext(
    `(function(${globalNames.join(', ')}) {\n${snippet}\nreturn { ${exportNames.join(', ')} };\n})`,
    { filename: relPath },
  );
  return factory(...globalNames.map((name) => globals[name]));
}

describe('LocationPicker — coordinate parser, validator & saved-place matcher', () => {
  const helpers = loadHelperBlock(
    'src/components/PhotoMap/LocationPicker.jsx',
    [
      'roundCoord',
      'isValidLocationCoord',
      'normalizePickerValue',
      'parseCoordsInput',
      'isPlaceMatchedToValue',
      'findMatchingSavedPlace',
      'normalizePlaceName',
    ],
    {
      globals: {
        isValidCoord,
        PLACE_MATCH_TOLERANCE_DEG: 0.0001,
        PLACE_NAME_MAX_LENGTH: 80,
      },
    },
  );

  it('parses comma, space, semicolon, and parenthesized lat/lon inputs cleanly', () => {
    assert.deepEqual(helpers.parseCoordsInput('55.7558, 37.6173'), {
      lat: 55.7558,
      lon: 37.6173,
    });
    assert.deepEqual(helpers.parseCoordsInput('  -33.868821   151.209295  '), {
      lat: -33.868821,
      lon: 151.209295,
    });
    assert.deepEqual(helpers.parseCoordsInput('(42.4246619, 18.7712349)'), {
      lat: 42.424662,
      lon: 18.771235,
    });
    assert.deepEqual(helpers.parseCoordsInput('51.4769; 0'), {
      lat: 51.4769,
      lon: 0,
    });
    assert.deepEqual(helpers.parseCoordsInput('0, 36.8219'), {
      lat: 0,
      lon: 36.8219,
    });
  });

  it('rejects Null Island (0, 0), out-of-range values, and malformed strings', () => {
    assert.equal(helpers.parseCoordsInput('0, 0'), null);
    assert.equal(helpers.parseCoordsInput('0.0000001, -0.0000001'), null);
    assert.equal(helpers.parseCoordsInput('91.0, 37.6'), null);
    assert.equal(helpers.parseCoordsInput('55.75, 181.0'), null);
    assert.equal(helpers.parseCoordsInput('55.75'), null);
    assert.equal(helpers.parseCoordsInput('55.75, 37.6, 12'), null);
    assert.equal(helpers.parseCoordsInput('Moscow, Russia'), null);
    assert.equal(helpers.parseCoordsInput(''), null);
    assert.equal(helpers.parseCoordsInput(null), null);
  });

  it('normalizes both { lat, lon } and { latitude, longitude } values and rejects Null Island', () => {
    assert.deepEqual(
      helpers.normalizePickerValue({
        latitude: 42.4246614,
        longitude: 18.7712346,
      }),
      { lat: 42.424661, lon: 18.771235 },
    );
    assert.equal(helpers.normalizePickerValue({ lat: 0, lon: 0 }), null);
    assert.equal(helpers.normalizePickerValue(null), null);
  });

  it('matches saved places within ~0.0001° (~11m) including across the antimeridian', () => {
    const places = [
      { id: 1, name: 'Дом', latitude: 55.7558, longitude: 37.6173 },
      { id: 2, name: 'Котор', latitude: 42.4247, longitude: 18.7712 },
      { id: 3, name: 'Чукотка', latitude: 66.0, longitude: 179.99996 },
    ];

    // Exact match
    assert.equal(
      helpers.isPlaceMatchedToValue(places[0], { lat: 55.7558, lon: 37.6173 }),
      true,
    );
    // Within ~0.00008° (~9m)
    assert.equal(
      helpers.findMatchingSavedPlace(places, { lat: 55.75588, lon: 37.61735 })
        ?.id,
      1,
    );
    // Beyond 0.0001° (~50m)
    assert.equal(
      helpers.findMatchingSavedPlace(places, { lat: 55.7563, lon: 37.6173 }),
      null,
    );
    // Antimeridian wrap within 0.00008°
    assert.equal(
      helpers.findMatchingSavedPlace(places, { lat: 66.0, lon: -179.99996 })
        ?.id,
      3,
    );
  });

  it('sanitizes saved place names by collapsing control chars/whitespace and capping at 80 chars', () => {
    assert.equal(
      helpers.normalizePlaceName('  Дом\tна\nберегу\u0007  '),
      'Дом на берегу',
    );
    assert.equal(helpers.normalizePlaceName('   '), '');
    assert.equal(helpers.normalizePlaceName('А'.repeat(120)).length, 80);
  });
});

describe('PlaceGalleryPage — URL query parser, API URL builder & radius formatting', () => {
  const helpers = loadHelperBlock(
    'src/pages/Map/PlaceGalleryPage.jsx',
    [
      'normalizeFolderPath',
      'isValidPlaceCoord',
      'clampRadiusM',
      'normalizeMediaType',
      'parsePlaceGalleryParams',
      'buildPlaceGalleryApiUrl',
      'formatRadiusLabel',
      'resolvePlaceDisplayTitle',
      'buildAlbumItemRoute',
      'sanitizePlacePayload',
    ],
    {
      globals: {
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
    },
  );

  it('parses placeId, ad-hoc lat/lon + radiusM, r (km), label, path, and type safely', () => {
    const byId = helpers.parsePlaceGalleryParams('?placeId=42&type=video');
    assert.equal(byId.placeId, 42);
    assert.equal(byId.type, 'video');
    assert.equal(byId.hasValidQuery, true);

    const byKm = helpers.parsePlaceGalleryParams(
      '?lat=42.4247&lon=18.7712&r=2.5&label=%D0%9A%D0%BE%D1%82%D0%BE%D1%80&path=2026/adriatic',
    );
    assert.equal(byKm.placeId, null);
    assert.equal(byKm.lat, 42.4247);
    assert.equal(byKm.lon, 18.7712);
    assert.equal(byKm.radiusM, 2500);
    assert.equal(byKm.label, 'Котор');
    assert.equal(byKm.path, '2026/adriatic');
    assert.equal(byKm.type, 'all');
    assert.equal(byKm.hasValidQuery, true);

    // Clamps extreme radiusM and rejects invalid path / Null Island
    const extreme = helpers.parsePlaceGalleryParams(
      '?lat=55.75&lon=37.62&radiusM=9999999&path=../etc/passwd',
    );
    assert.equal(extreme.radiusM, 500000);
    assert.equal(extreme.path, '');

    const tiny = helpers.parsePlaceGalleryParams(
      '?lat=55.75&lon=37.62&radiusM=10',
    );
    assert.equal(tiny.radiusM, 50);

    const nullIsland = helpers.parsePlaceGalleryParams('?lat=0&lon=0');
    assert.equal(nullIsland.hasValidQuery, false);

    const empty = helpers.parsePlaceGalleryParams('');
    assert.equal(empty.hasValidQuery, false);
  });

  it('builds /api/gallery/map/place URLs cleanly for placeId, ad-hoc coords, pagination & type filter', () => {
    const q1 = helpers.parsePlaceGalleryParams('?placeId=7&path=2026/summer');
    assert.equal(
      helpers.buildPlaceGalleryApiUrl(q1, {
        offset: 120,
        limit: 120,
        typeOverride: 'photo',
      }),
      '/api/gallery/map/place?placeId=7&path=2026%2Fsummer&type=photo&limit=120&offset=120',
    );

    const q2 = helpers.parsePlaceGalleryParams(
      '?lat=55.7558&lon=37.6173&radiusM=1200&label=Moscow',
    );
    assert.equal(
      helpers.buildPlaceGalleryApiUrl(q2),
      '/api/gallery/map/place?lat=55.7558&lon=37.6173&radiusM=1200&label=Moscow&limit=120',
    );

    assert.equal(
      helpers.buildPlaceGalleryApiUrl(helpers.parsePlaceGalleryParams('')),
      '',
    );
  });

  it('formats radius labels cleanly in RU and EN and resolves place title priority', () => {
    assert.equal(helpers.formatRadiusLabel(500, 'ru'), '500 м');
    assert.equal(helpers.formatRadiusLabel(500, 'en'), '500 m');
    assert.equal(helpers.formatRadiusLabel(1500, 'ru'), '1.5 км');
    assert.equal(helpers.formatRadiusLabel(2000, 'en'), '2 km');
    assert.equal(helpers.formatRadiusLabel(15400, 'ru'), '15 км');

    assert.equal(
      helpers.resolvePlaceDisplayTitle(
        {
          name: 'Дом',
          matchedPlaceName: 'Район',
          latitude: 55.7,
          longitude: 37.6,
        },
        'Label',
        'Fallback',
      ),
      'Дом',
    );
    assert.equal(
      helpers.resolvePlaceDisplayTitle(
        { name: '', matchedPlaceName: 'Дача', latitude: 55.7, longitude: 37.6 },
        'Label',
        'Fallback',
      ),
      'Дача',
    );
    assert.equal(
      helpers.resolvePlaceDisplayTitle(
        {
          name: '',
          matchedPlaceName: '',
          latitude: 55.7558,
          longitude: 37.6173,
        },
        '',
        'Fallback',
      ),
      '55.7558, 37.6173',
    );
    assert.equal(
      helpers.resolvePlaceDisplayTitle(null, 'Котор', 'Fallback'),
      'Котор',
    );
    assert.equal(
      helpers.resolvePlaceDisplayTitle(null, '', 'Fallback'),
      'Fallback',
    );
  });

  it('builds safe parent-album deep links and sanitizes API payloads', () => {
    assert.equal(
      helpers.buildAlbumItemRoute(
        '/2026/adriatic/',
        'preview/2026/adriatic/1.webp',
      ),
      '/2026/adriatic?item=preview%2F2026%2Fadriatic%2F1.webp',
    );

    const payload = helpers.sanitizePlacePayload({
      place: {
        id: 5,
        name: 'Котор',
        latitude: 42.4247,
        longitude: 18.7712,
        radiusM: 800,
      },
      items: [
        {
          key: 'preview/2026/adriatic/1.webp',
          folderPath: '/2026/adriatic/',
          albumTitle: 'Адриатика',
          isVideo: false,
        },
        { key: '' },
      ],
      albums: [
        {
          folderPath: '2026/adriatic',
          title: 'Адриатика',
          year: 2026,
          count: 1,
        },
      ],
      total: 10,
      photoTotal: 8,
      videoTotal: 2,
      nextOffset: 1,
      hasMore: true,
    });
    assert.equal(payload.place.id, 5);
    assert.equal(payload.items.length, 1);
    assert.equal(payload.items[0].folderPath, '2026/adriatic');
    assert.equal(payload.albums.length, 1);
    assert.equal(payload.hasMore, true);
    assert.equal(payload.nextOffset, 1);
  });
});

describe('MapPage V4 helpers — Saved Places & cluster-to-place URL builder (incl. antimeridian)', () => {
  const helpers = loadHelperBlock(
    'src/pages/Map/MapPage.jsx',
    [
      'sanitizeSavedPlacesPayload',
      'computeClusterPlaceRadiusM',
      'findMatchingSavedPlaceForCluster',
      'buildClusterPlaceGalleryUrl',
    ],
    {
      startMarker: '/* v4-testable-helpers:start */',
      endMarker: '/* v4-testable-helpers:end */',
      globals: {
        isValidCoord,
        haversineKm,
        sanitizeDisplayText,
        MIN_PLACE_RADIUS_M: 500,
        MAX_PLACE_RADIUS_M: 500000,
      },
    },
  );

  it('sanitizes GET /api/gallery/places payloads and filters invalid entries', () => {
    const places = helpers.sanitizeSavedPlacesPayload({
      places: [
        {
          id: 1,
          name: 'Дом',
          latitude: 55.7558123,
          longitude: 37.6173456,
          radiusM: 500,
        },
        {
          id: 2,
          name: 'Null Island',
          latitude: 0,
          longitude: 0,
          radiusM: 500,
        },
        { id: -1, name: 'Bad ID', latitude: 42.4, longitude: 18.7 },
        { id: 3, name: '   ', latitude: 42.4, longitude: 18.7 },
      ],
    });
    assert.equal(places.length, 1);
    assert.deepEqual(places[0], {
      id: 1,
      name: 'Дом',
      latitude: 55.755812,
      longitude: 37.617346,
      radiusM: 500,
      icon: null,
      sortOrder: 0,
    });
  });

  it('computes tight cluster radiusM >= 500m covering all points including across the antimeridian', () => {
    // Tight cluster -> clamps to minimum 500m
    const tightCluster = {
      lat: 55.7558,
      lon: 37.6173,
      items: [
        { latitude: 55.7558, longitude: 37.6173 },
        { latitude: 55.756, longitude: 37.6175 },
      ],
    };
    assert.equal(helpers.computeClusterPlaceRadiusM(tightCluster), 500);

    // Wider cluster (~2 km from center -> ~2500m)
    const cityCluster = {
      lat: 55.7558,
      lon: 37.6173,
      items: [
        { latitude: 55.7558, longitude: 37.6173 },
        { latitude: 55.7738, longitude: 37.6173 }, // ~2.0 km north
      ],
    };
    const cityRadius = helpers.computeClusterPlaceRadiusM(cityCluster);
    assert.ok(
      cityRadius >= 2400 && cityRadius <= 2650,
      `Expected ~2500m radius, got ${cityRadius}`,
    );

    // Antimeridian cluster (±179.9° at lat 65° -> ~4.7 km from 180° -> ~5900m, NOT 500km!)
    const antiCluster = {
      lat: 65.0,
      lon: 180.0,
      label: 'Chukotka',
      items: [
        { latitude: 65.0, longitude: 179.9 },
        { latitude: 65.0, longitude: -179.9 },
      ],
    };
    const antiRadius = helpers.computeClusterPlaceRadiusM(antiCluster);
    assert.ok(
      antiRadius >= 5000 && antiRadius <= 7000,
      `Expected tight antimeridian radius ~5900m, got ${antiRadius}`,
    );

    const antiUrl = helpers.buildClusterPlaceGalleryUrl(antiCluster, []);
    assert.match(
      antiUrl,
      /^\/map\/place\?lat=65&lon=180&radiusM=\d+&label=Chukotka$/,
    );
  });

  it('uses ?placeId=... when a saved place covers the entire clicked cluster, and ad-hoc coords when wider', () => {
    const savedPlaces = [
      {
        id: 10,
        name: 'Дом',
        latitude: 55.7558,
        longitude: 37.6173,
        radiusM: 500,
      },
      {
        id: 11,
        name: 'Центр',
        latitude: 55.7558,
        longitude: 37.6173,
        radiusM: 3000,
      },
    ];

    // Tight cluster right at Дом -> matches closest/smallest matching place (id 10)
    const homeCluster = {
      lat: 55.7559,
      lon: 37.6174,
      label: 'Москва',
      items: [
        { latitude: 55.7558, longitude: 37.6173 },
        { latitude: 55.756, longitude: 37.6175 },
      ],
    };
    assert.equal(
      helpers.buildClusterPlaceGalleryUrl(homeCluster, savedPlaces),
      '/map/place?placeId=10',
    );

    // Cluster spanning 1.5 km -> wider than Дом (500m), covered by Центр (3000m)
    const districtCluster = {
      lat: 55.7558,
      lon: 37.6173,
      label: 'Москва',
      items: [
        { latitude: 55.7558, longitude: 37.6173 },
        { latitude: 55.77, longitude: 37.6173 },
      ],
    };
    assert.equal(
      helpers.buildClusterPlaceGalleryUrl(districtCluster, savedPlaces),
      '/map/place?placeId=11',
    );

    // Cluster spanning 10 km -> wider than both saved places -> uses ad-hoc lat/lon/radiusM so zero photos are missed
    const wideCluster = {
      lat: 55.7558,
      lon: 37.6173,
      label: 'Москва',
      items: [
        { latitude: 55.7558, longitude: 37.6173 },
        { latitude: 55.85, longitude: 37.6173 },
      ],
    };
    const wideUrl = helpers.buildClusterPlaceGalleryUrl(
      wideCluster,
      savedPlaces,
    );
    assert.match(wideUrl, /^\/map\/place\?lat=55\.7558&lon=37\.6173&radiusM=/);
  });
});

describe('PhotoMapModal — nearby place gallery link builder', () => {
  const helpers = loadHelperBlock(
    'src/components/PhotoMap/PhotoMapModal.jsx',
    ['buildNearbyPlaceUrl'],
    {
      globals: {
        isValidCoord,
        sanitizeDisplayText,
        NEARBY_PLACE_RADIUS_M: 500,
      },
    },
  );

  it('builds /map/place?lat=...&lon=...&radiusM=500&label=... and rejects Null Island / missing coords', () => {
    assert.equal(
      helpers.buildNearbyPlaceUrl(
        { latitude: 42.4246619, longitude: 18.7712349 },
        'Котор',
      ),
      '/map/place?lat=42.424662&lon=18.771235&radiusM=500&label=%D0%9A%D0%BE%D1%82%D0%BE%D1%80',
    );
    assert.equal(
      helpers.buildNearbyPlaceUrl({ latitude: 55.7558, longitude: 37.6173 }),
      '/map/place?lat=55.7558&lon=37.6173&radiusM=500',
    );
    assert.equal(
      helpers.buildNearbyPlaceUrl({ latitude: 0, longitude: 0 }, 'Bad'),
      null,
    );
    assert.equal(helpers.buildNearbyPlaceUrl(null, 'Bad'), null);
  });
});

describe('V4 Places & Map contract compliance (pure LF, 0 rem, 0 backdrop-filter, wiring)', () => {
  const OWNED_CSS_FILES = [
    'src/components/PhotoMap/LocationPicker.module.css',
    'src/pages/Map/PlaceGalleryPage.module.css',
    'src/pages/Map/MapPage.module.css',
    'src/components/PhotoMap/PhotoMapModal.module.css',
  ];

  const OWNED_ALL_FILES = [
    ...OWNED_CSS_FILES,
    'src/components/PhotoMap/LocationPicker.jsx',
    'src/components/PhotoMap/PhotoMap.jsx',
    'src/components/PhotoMap/PhotoMapModal.jsx',
    'src/pages/Map/PlaceGalleryPage.jsx',
    'src/pages/Map/MapPage.jsx',
    'test/v4PlacesAndMap.test.mjs',
  ];

  it('has ZERO rem units, ZERO backdrop-filter, and includes prefers-reduced-motion in all CSS modules', () => {
    for (const rel of OWNED_CSS_FILES) {
      const css = readFrontendFile(rel);
      const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
      assert.doesNotMatch(
        stripped,
        /\b\d*\.?\d+rem\b/i,
        `Forbidden rem unit found in ${rel}`,
      );
      assert.doesNotMatch(
        stripped,
        /backdrop-filter/i,
        `Forbidden backdrop-filter found in ${rel}`,
      );
      assert.match(
        css,
        /@media\s*\(prefers-reduced-motion:\s*reduce\)/,
        `Missing prefers-reduced-motion media query in ${rel}`,
      );
    }
  });

  it('uses pure LF line endings (zero CR / CRLF) across all V4 places & map files', () => {
    for (const rel of OWNED_ALL_FILES) {
      const raw = readFrontendFile(rel);
      assert.equal(
        raw.includes('\r'),
        false,
        `Found CR/CRLF line ending in ${rel}`,
      );
    }
  });

  it('wires required exports, contracts, i18n keys, and mobile-safe layouts across components', () => {
    const pickerSrc = readFrontendFile(
      'src/components/PhotoMap/LocationPicker.jsx',
    );
    assert.match(pickerSrc, /export function LocationPicker\(/);
    assert.match(pickerSrc, /export default LocationPicker;/);
    assert.match(pickerSrc, /places\.saveCurrentBtn/);
    assert.match(pickerSrc, /places\.deleteAria/);
    assert.match(pickerSrc, /places\.clearPoint/);
    assert.match(pickerSrc, /places\.coordsInvalid/);
    assert.doesNotMatch(pickerSrc, /<form[\s>]/);
    assert.doesNotMatch(pickerSrc, /type="number"/);

    const photoMapSrc = readFrontendFile(
      'src/components/PhotoMap/PhotoMap.jsx',
    );
    assert.match(photoMapSrc, /focusPoint\?\.seq/);
    assert.match(photoMapSrc, /externalFocusAppliedRef/);

    const placePageSrc = readFrontendFile('src/pages/Map/PlaceGalleryPage.jsx');
    assert.match(placePageSrc, /\/api\/gallery\/map\/place/);
    assert.match(placePageSrc, /new AbortController\(\)/);
    assert.match(
      placePageSrc,
      /clearAllOfflineCaches\(\{\s*preserveShell:\s*true\s*\}\)/,
    );
    assert.match(placePageSrc, /useGalleryScale/);
    assert.match(placePageSrc, /import\('@\/components\/Lightbox\/Lightbox'\)/);
    assert.match(placePageSrc, /placeGallery\.loadMore/);
    assert.match(placePageSrc, /placeGallery\.backToMap/);

    const placeCss = readFrontendFile(
      'src/pages/Map/PlaceGalleryPage.module.css',
    );
    assert.match(placeCss, /'left actions account'/);
    assert.match(placeCss, /'left account'/);

    const mapPageSrc = readFrontendFile('src/pages/Map/MapPage.jsx');
    assert.match(mapPageSrc, /\/api\/gallery\/places/);
    assert.match(mapPageSrc, /map\.viewAllAtPlace/);
    assert.match(mapPageSrc, /focusPoint=\{focusPoint\}/);

    const modalSrc = readFrontendFile(
      'src/components/PhotoMap/PhotoMapModal.jsx',
    );
    assert.match(modalSrc, /map\.viewAllNearby/);
    assert.match(modalSrc, /nearbyPlaceUrl/);
  });
});
