import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { formatBytes, formatNumber } from '../src/i18n/index.js';
import { formatLongDateTime } from '../src/utils/formatTime.js';
import {
  formatDuration,
  sanitizeDisplayName,
  sanitizeDisplayText,
} from '../src/utils/imageFormats.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_ROOT = path.resolve(__dirname, '..');

function readFrontendFile(relPath) {
  return fs.readFileSync(path.join(FRONTEND_ROOT, relPath), 'utf8');
}

function loadTestableHelpers(relPath, exportNames, extraGlobals = {}) {
  const src = readFrontendFile(relPath);
  const startMarker = '/* testable-helpers:start */';
  const endMarker = '/* testable-helpers:end */';
  const startIdx = src.indexOf(startMarker);
  const endIdx = src.indexOf(endMarker);
  assert.ok(
    startIdx >= 0 && endIdx > startIdx,
    `Expected testable-helpers block in ${relPath}`,
  );
  const snippet = src.slice(startIdx + startMarker.length, endIdx);
  const globalNames = Object.keys(extraGlobals);
  const factory = vm.runInThisContext(
    `(function(formatNumber${globalNames.length ? `, ${globalNames.join(', ')}` : ''}) {\n${snippet}\nreturn { ${exportNames.join(', ')} };\n})`,
    { filename: relPath },
  );
  return factory(formatNumber, ...globalNames.map((k) => extraGlobals[k]));
}

function loadPureHelpers(relPath, exportNames, extraSandbox = {}) {
  const src = readFrontendFile(relPath);
  const startMarker = '// === PURE HELPERS START ===';
  const endMarker = '// === PURE HELPERS END ===';
  const startIdx = src.indexOf(startMarker);
  const endIdx = src.indexOf(endMarker);
  assert.ok(
    startIdx >= 0 && endIdx > startIdx,
    `Expected PURE HELPERS block in ${relPath}`,
  );

  const beforeBlock = src.slice(0, startIdx);
  const constLines = [];
  const constRe = /^const\s+[A-Z0-9_]+\s*=[\s\S]*?;\s*$/gm;
  let match;
  while ((match = constRe.exec(beforeBlock)) !== null) {
    const stmt = match[0];
    if (
      !stmt.includes('lazy(') &&
      !stmt.includes('import(') &&
      !stmt.includes('React')
    ) {
      constLines.push(stmt);
    }
  }

  const helperCode = src.slice(startIdx + startMarker.length, endIdx);
  const injected = {
    formatBytes,
    formatNumber,
    formatLongDateTime,
    formatDuration,
    sanitizeDisplayName,
    sanitizeDisplayText,
    ...extraSandbox,
  };
  const factory = new Function(
    ...Object.keys(injected),
    `
    ${constLines.join('\n')}
    ${helperCode}
    return { ${exportNames.join(', ')} };
  `,
  );
  return factory(...Object.values(injected));
}

function makeStubTranslator(dict) {
  return (key, params = {}) => {
    const raw = dict[key] ?? key;
    return raw.replace(/\{([a-zA-Z0-9_]+)\}/g, (full, name) =>
      name in params ? String(params[name]) : full,
    );
  };
}

const LIGHTBOX_T = makeStubTranslator({
  'lightbox.infoType': 'Тип',
  'lightbox.infoTypePhoto': 'Фото',
  'lightbox.infoTypeVideo': 'Видео',
  'lightbox.metaResolution': 'Разрешение',
  'lightbox.metaDuration': 'Длительность',
  'lightbox.metaSize': 'Размер',
  'lightbox.metaTakenAt': 'Дата съёмки',
  'lightbox.infoUploadedAt': 'Загружено',
  'lightbox.infoUploader': 'Добавил',
  'lightbox.metaCamera': 'Камера',
  'lightbox.infoAlbum': 'Альбом',
  'lightbox.infoPosition': 'В альбоме',
  'lightbox.infoPositionValue': '{current} из {total}',
  'lightbox.metaFile': 'Файл',
  'map.coordinatesLabel': 'Координаты',
});

describe('Lightbox — effective location, album fallback & STRICT guest share zero-GPS privacy', () => {
  const helpers = loadPureHelpers('src/components/Lightbox/Lightbox.jsx', [
    'isValidGeoCoord',
    'formatGeoCoordinates',
    'resolveItemEffectiveLocation',
    'buildInfoRows',
  ]);

  const sampleItem = {
    key: 'preview/2026/adriatic/1.webp',
    name: 'sunset.jpg',
    width: 4000,
    height: 3000,
    latitude: 42.42466,
    longitude: 18.77123,
    isVideo: false,
  };
  const sampleMeta = {
    originalFormat: 'JPEG',
    latitude: 42.42471,
    longitude: 18.77129,
  };
  const sampleAlbumMap = {
    enabled: true,
    lat: 42.43,
    lon: 18.77,
    label: 'Котор, Черногория',
  };

  it('prefers exact item/meta GPS over album fallback in authenticated mode', () => {
    const loc = helpers.resolveItemEffectiveLocation(sampleItem, sampleMeta, {
      isShareMode: false,
      albumMap: sampleAlbumMap,
    });
    assert.deepEqual(loc, {
      latitude: 42.42471,
      longitude: 18.77129,
      isAlbumFallback: false,
      label: '',
    });

    const rows = helpers.buildInfoRows(
      sampleItem,
      sampleMeta,
      LIGHTBOX_T,
      'ru',
      {
        isShareMode: false,
        albumMap: sampleAlbumMap,
      },
    );
    const locRow = rows.find((r) => r.key === 'location');
    assert.ok(locRow);
    assert.equal(locRow.label, 'Координаты');
    assert.equal(locRow.value, '42.4247, 18.7713');
    assert.equal(locRow.isAlbumFallback, false);
  });

  it('falls back to manual album pin when item has no GPS and album map is enabled', () => {
    const noGpsItem = {
      key: 'preview/2026/adriatic/2.webp',
      latitude: null,
      longitude: null,
    };
    const loc = helpers.resolveItemEffectiveLocation(noGpsItem, null, {
      isShareMode: false,
      albumMap: sampleAlbumMap,
    });
    assert.deepEqual(loc, {
      latitude: 42.43,
      longitude: 18.77,
      isAlbumFallback: true,
      label: 'Котор, Черногория',
    });

    // Disabled album map suppresses fallback pin
    const disabledLoc = helpers.resolveItemEffectiveLocation(noGpsItem, null, {
      isShareMode: false,
      albumMap: { ...sampleAlbumMap, enabled: false },
    });
    assert.equal(disabledLoc, null);
  });

  it('rejects Null Island (0, 0) and out-of-range coordinates while keeping valid equator/prime-meridian points', () => {
    assert.equal(helpers.isValidGeoCoord(0, 0), null);
    assert.equal(helpers.isValidGeoCoord(91, 10), null);
    assert.equal(helpers.isValidGeoCoord(10, -181), null);
    assert.equal(helpers.isValidGeoCoord(NaN, 10), null);
    assert.equal(helpers.isValidGeoCoord(null, 18.77), null);
    assert.deepEqual(helpers.isValidGeoCoord(0, 36.8219), {
      latitude: 0,
      longitude: 36.8219,
    });
    assert.deepEqual(helpers.isValidGeoCoord(51.4769, 0), {
      latitude: 51.4769,
      longitude: 0,
    });
  });

  it('NEVER leaks GPS, album pin, or location row when isShareMode === true (both view-only and allowDownload)', () => {
    for (const shareAllowDownload of [false, true]) {
      const loc = helpers.resolveItemEffectiveLocation(sampleItem, sampleMeta, {
        isShareMode: true,
        albumMap: sampleAlbumMap,
      });
      assert.equal(loc, null);

      const rows = helpers.buildInfoRows(
        sampleItem,
        sampleMeta,
        LIGHTBOX_T,
        'ru',
        {
          isShareMode: true,
          shareAllowDownload,
          albumMap: sampleAlbumMap,
        },
      );
      assert.equal(
        rows.some((r) => r.key === 'location'),
        false,
        `Guest share (allowDownload=${shareAllowDownload}) must never expose location row`,
      );
    }
  });

  it('wires Lightbox map menu action, portaled sibling PhotoMapModal, Escape pause, and media-location clear endpoint', () => {
    const jsx = readFrontendFile('src/components/Lightbox/Lightbox.jsx');
    assert.match(jsx, /\/api\/gallery\/media-location\/clear/);
    assert.match(jsx, /!isShareMode\s*&&\s*effectiveLocation/);
    assert.match(
      jsx,
      /!isShareMode\s*&&\s*mapModalOpen\s*&&\s*effectiveLocation/,
    );
    assert.match(jsx, /map\.lightboxAction/);
    assert.match(jsx, /map\.lightboxModalTitle/);
    assert.match(jsx, /map\.clearLocationSuccess/);
    assert.match(jsx, /map\.clearLocationError/);
    assert.match(
      jsx,
      /const\s+effectivePauseKeyboard\s*=\s*pauseKeyboard\s*\|\|\s*mapModalOpen/,
    );
    assert.match(jsx, /onClearItemLocation\?\.\(targetKey\)/);
    assert.match(jsx, /focusPoint=\{mapFocusPoint\}/);
    assert.match(jsx, /singleItem=\{mapSingleItem\}/);
    assert.match(jsx, /points=\{mapModalPoints\}/);
    assert.doesNotMatch(jsx, /focusPoint=\{\{/);
    assert.doesNotMatch(jsx, /singleItem=\{\{/);
  });
});

describe('GalleryList — Home Memory Map summary, link & conditional card visibility', () => {
  const LS_CARDS_OFFLINE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
  const helpers = loadTestableHelpers(
    'src/pages/Gallery/GalleryList.jsx',
    ['isValidMapCoord', 'computeHomeMapSummary', 'mergeHomeMapPoints'],
    { LS_CARDS_OFFLINE_MAX_AGE_MS },
  );

  it('returns hasLocations=false when 0 albums have locations or all mapped albums have mapEnabled=false', () => {
    assert.deepEqual(helpers.computeHomeMapSummary([]), {
      hasLocations: false,
      mappedAlbums: 0,
      totalGeoPhotos: 0,
      cardPoints: [],
    });

    const hiddenCards = [
      {
        id: 1,
        path: '2026/home',
        title: 'Дом',
        mapEnabled: false,
        mapLat: 55.75,
        mapLon: 37.61,
        geoCount: 18,
      },
      {
        id: 2,
        path: '2026/studio',
        title: 'Студия',
        mapEnabled: true,
        mapLat: null,
        mapLon: null,
        geoCount: 0,
      },
    ];
    assert.equal(
      helpers.computeHomeMapSummary(hiddenCards).hasLocations,
      false,
    );
  });

  it('aggregates manual-pin albums and geoCount albums accurately and merges /api/gallery/map points', () => {
    const cards = [
      {
        id: 1,
        path: '2026/adriatic',
        title: 'Адриатика',
        mapEnabled: true,
        mapLat: 42.4247,
        mapLon: 18.7712,
        mapLabel: 'Котор',
        geoCount: 0,
        previewKey: 'preview/2026/adriatic/1.webp',
      },
      {
        id: 2,
        path: '2025/caucasus',
        title: 'Кавказ',
        mapEnabled: true,
        mapLat: null,
        mapLon: null,
        geoCount: 24,
      },
      {
        id: 3,
        path: '2025/private',
        title: 'Скрытый',
        mapEnabled: false,
        mapLat: 55.75,
        mapLon: 37.61,
        geoCount: 10,
      },
    ];

    const summary = helpers.computeHomeMapSummary(cards);
    assert.equal(summary.hasLocations, true);
    assert.equal(summary.mappedAlbums, 2);
    assert.equal(summary.totalGeoPhotos, 24);
    assert.equal(summary.cardPoints.length, 1);
    assert.equal(summary.cardPoints[0].isAlbumPin, true);
    assert.equal(summary.cardPoints[0].label, 'Котор');

    const merged = helpers.mergeHomeMapPoints(summary.cardPoints, {
      items: [
        {
          key: 'preview/2025/caucasus/1.webp',
          folderPath: '2025/caucasus',
          albumTitle: 'Кавказ',
          latitude: 43.35,
          longitude: 42.44,
          url: 'https://s3/1.webp',
        },
      ],
      albumPins: [
        {
          folderPath: '2026/adriatic',
          title: 'Адриатика',
          mapLat: 42.4247,
          mapLon: 18.7712,
          mapLabel: 'Котор',
          geoCount: 0,
          previewKey: 'preview/2026/adriatic/1.webp',
        },
        {
          folderPath: '2025/caucasus',
          title: 'Кавказ',
          mapLat: 43.35,
          mapLon: 42.44,
          geoCount: 24,
        },
      ],
    });
    assert.equal(merged.length, 2);
    assert.equal(merged[0].key, 'preview/2025/caucasus/1.webp');
    assert.equal(merged[1].isAlbumPin, true);
    assert.equal(merged[1].folderPath, '2026/adriatic');
  });

  it('wires clickable .mapCard /map Link, compact silhouette PhotoMap card, and prefetch map preservation without duplicate header/pill controls', () => {
    const jsx = readFrontendFile('src/pages/Gallery/GalleryList.jsx');
    assert.match(
      jsx,
      /<Link[\s\S]*?to="\/map"[\s\S]*?className=\{styles\.mapCard\}/,
    );
    assert.equal(jsx.includes('map.navLabel'), false);
    assert.match(jsx, /map\.homeCardTitle/);
    assert.match(jsx, /map\.homeCardMeta/);
    assert.equal(jsx.includes('map.homeCardOpen'), false);
    assert.equal(jsx.includes('mapCardOpen'), false);
    assert.match(jsx, /styles\.mapCardChevron/);
    assert.match(
      jsx,
      /compact[\s\S]*interactive=\{false\}[\s\S]*mode="silhouette"/,
    );
    assert.match(jsx, /map:\s*data\.map\s*\?\?\s*null/);
    assert.match(jsx, /mapConfig:\s*data\.mapConfig\s*\?\?\s*null/);
  });
});

describe('GalleryView — Album Mini-Map visibility, SWR preservation & Lightbox plumbing', () => {
  const helpers = loadPureHelpers('src/pages/Gallery/GalleryView.jsx', [
    'isValidGeoCoords',
    'normalizeAlbumMapData',
    'resolveAlbumMapState',
  ]);

  it('hides album mini-map completely when albumMap.enabled === false even if manual pin or geo items exist', () => {
    const state = helpers.resolveAlbumMapState({
      albumMap: {
        enabled: false,
        lat: 42.42,
        lon: 18.77,
        label: 'Котор',
        geoCount: 15,
      },
      items: [
        {
          key: 'preview/2026/adriatic/1.webp',
          latitude: 42.42,
          longitude: 18.77,
        },
      ],
      folderPath: '2026/adriatic',
      albumTitle: 'Адриатика',
    });
    assert.deepEqual(state, {
      visible: false,
      hasManualPin: false,
      geoCount: 0,
      points: [],
    });
  });

  it('shows album mini-map for manual pin only and for geotagged items cleanly', () => {
    const manualOnly = helpers.resolveAlbumMapState({
      albumMap: {
        enabled: true,
        lat: 42.4247,
        lon: 18.7712,
        label: 'Адриатика',
        geoCount: 0,
      },
      items: [
        { key: 'preview/2026/adriatic/1.webp', url: 'https://s3/1.webp' },
      ],
      folderPath: '2026/adriatic',
      albumTitle: 'Адриатика',
    });
    assert.equal(manualOnly.visible, true);
    assert.equal(manualOnly.hasManualPin, true);
    assert.equal(manualOnly.geoCount, 0);
    assert.equal(manualOnly.points.length, 1);
    assert.equal(manualOnly.points[0].isAlbumPin, true);
    assert.equal(manualOnly.points[0].key, undefined);
    assert.equal(
      manualOnly.points[0].previewKey,
      'preview/2026/adriatic/1.webp',
    );
    assert.equal(manualOnly.points[0].latitude, 42.4247);

    const geoItems = helpers.resolveAlbumMapState({
      albumMap: {
        enabled: true,
        lat: null,
        lon: null,
        label: null,
        geoCount: 2,
      },
      items: [
        {
          key: 'preview/2026/trip/1.webp',
          latitude: 55.7558,
          longitude: 37.6173,
        },
        {
          key: 'preview/2026/trip/2.webp',
          latitude: null,
          longitude: null,
        },
        {
          key: 'preview/2026/trip/3.webp',
          latitude: 55.7612,
          longitude: 37.6245,
        },
      ],
      folderPath: '2026/trip',
      albumTitle: 'Москва',
    });
    assert.equal(geoItems.visible, true);
    assert.equal(geoItems.hasManualPin, false);
    assert.equal(geoItems.geoCount, 2);
    assert.equal(geoItems.points.length, 2);
    assert.equal(geoItems.points[0].key, 'preview/2026/trip/1.webp');
    assert.equal(geoItems.points[1].key, 'preview/2026/trip/3.webp');

    const empty = helpers.resolveAlbumMapState({
      albumMap: {
        enabled: true,
        lat: null,
        lon: null,
        label: null,
        geoCount: 0,
      },
      items: [{ key: 'preview/2026/trip/1.webp' }],
    });
    assert.equal(empty.visible, false);
    assert.equal(empty.points.length, 0);
  });

  it('preserves map/mapConfig in prefetch & cache, compares lat/lon in isSameGalleryItem, and passes map props to Lightbox', () => {
    const jsx = readFrontendFile('src/pages/Gallery/GalleryView.jsx');
    assert.match(jsx, /a\.latitude\s*===\s*b\.latitude/);
    assert.match(jsx, /a\.longitude\s*===\s*b\.longitude/);
    assert.match(jsx, /albumMap=\{albumMap\}/);
    assert.match(jsx, /mapConfig=\{mapConfig\}/);
    assert.match(jsx, /onClearItemLocation=\{handleClearItemLocation\}/);
    assert.match(jsx, /openLightboxByKey\(item\.key\)/);
    assert.match(jsx, /map\.albumExpand/);
    assert.match(jsx, /map\.albumPhotosOnMap/);
    assert.match(jsx, /map\.albumManualPinBadge/);
    assert.match(
      jsx,
      /const\s+albumMiniMapMode\s*=\s*\(mapConfig\s*\?\s*mapConfig\.streetsEnabled\s*!==\s*false\s*:\s*loaded\)\s*&&\s*isOnline[\s\S]*?'streets'[\s\S]*?'silhouette'/,
    );
    assert.match(
      jsx,
      /<PhotoMap[\s\S]*?compact[\s\S]*?mode=\{albumMiniMapMode\}[\s\S]*?mapConfig=\{mapConfig\}/,
    );
    assert.match(jsx, /<PhotoMapModal[\s\S]*?initialMode="streets"/);
  });
});

describe('V5 Streets-Default — PhotoMapModal, LocationPicker & Home/Global Silhouette Preservation', () => {
  const modalHelpers = loadTestableHelpers(
    'src/components/PhotoMap/PhotoMapModal.jsx',
    ['resolveModalDefaultMode'],
    {
      isValidCoord: () => true,
      sanitizeDisplayText,
      NEARBY_PLACE_RADIUS_M: 500,
    },
  );

  const pickerHelpers = loadTestableHelpers(
    'src/components/PhotoMap/LocationPicker.jsx',
    ['resolveInitialPickerMode'],
    {
      isValidCoord: () => true,
      PLACE_MATCH_TOLERANCE_DEG: 0.0001,
      PLACE_NAME_MAX_LENGTH: 80,
    },
  );

  it('defaults PhotoMapModal omitted initialMode to Streets when allowed for both single and multi-item modals while honoring explicit silhouette', () => {
    assert.equal(
      modalHelpers.resolveModalDefaultMode(undefined, true),
      'streets',
    );
    assert.equal(
      modalHelpers.resolveModalDefaultMode(undefined, false),
      'silhouette',
    );
    assert.equal(
      modalHelpers.resolveModalDefaultMode('streets', true),
      'streets',
    );
    assert.equal(
      modalHelpers.resolveModalDefaultMode('streets', false),
      'silhouette',
    );
    assert.equal(
      modalHelpers.resolveModalDefaultMode('silhouette', true),
      'silhouette',
    );
    assert.equal(
      modalHelpers.resolveModalDefaultMode('silhouette', false),
      'silhouette',
    );
  });

  it('waits for mapConfig before promoting LocationPicker to Streets while keeping manual toggles sticky', () => {
    assert.equal(
      pickerHelpers.resolveInitialPickerMode(null, true),
      'silhouette',
    );
    assert.equal(
      pickerHelpers.resolveInitialPickerMode({ streetsEnabled: true }, true),
      'streets',
    );
    assert.equal(
      pickerHelpers.resolveInitialPickerMode({ streetsEnabled: false }, true),
      'silhouette',
    );
    assert.equal(
      pickerHelpers.resolveInitialPickerMode({ streetsEnabled: true }, false),
      'silhouette',
    );

    const pickerSrc = readFrontendFile(
      'src/components/PhotoMap/LocationPicker.jsx',
    );
    assert.match(pickerSrc, /useOnlineStatus\(\)/);
    assert.match(
      pickerSrc,
      /useState\(\(\)\s*=>\s*resolveInitialPickerMode\(mapConfig,\s*isOnline\)/,
    );
    assert.match(pickerSrc, /userToggledModeRef/);
    assert.match(pickerSrc, /autoPromotedStreetsRef/);
    assert.match(pickerSrc, /onModeChange=\{handleMapModeChange\}/);
  });

  it('keeps Home GalleryList, global MapPage, and YearReviewModal in Silhouette mode by default', () => {
    const mapPageSrc = readFrontendFile('src/pages/Map/MapPage.jsx');
    assert.match(mapPageSrc, /useState\('silhouette'\)/);

    const yearReviewSrc = readFrontendFile(
      'src/components/Memories/YearReviewModal.jsx',
    );
    assert.match(yearReviewSrc, /mode="silhouette"/);
  });
});

describe('GalleryEdit — stripGps plumbing & album map patch payload validation', () => {
  const helpers = loadTestableHelpers('src/pages/Gallery/GalleryEdit.jsx', [
    'isValidAlbumMapCoords',
    'toAlbumMapForm',
    'buildAlbumMapPatchPayload',
    'normalizeUploadConfigPatch',
  ]);

  it('normalizes stripGpsByDefault from upload-config response', () => {
    const defaults = {
      maxPhotoMb: 100,
      maxVideoMb: 5120,
      chunkUploadThresholdMb: 64,
      chunkSizeMb: 16,
      largeChunkSizeMb: 32,
      multipartEnabled: true,
      maxFiles: 15,
      maxVideoDurationSec: 3600,
      stripGpsByDefault: false,
      imageExtensions: ['.jpg'],
      videoExtensions: ['.mp4'],
    };

    const stripped = helpers.normalizeUploadConfigPatch(
      { stripGpsByDefault: true, maxFiles: 20 },
      defaults,
    );
    assert.equal(stripped.stripGpsByDefault, true);
    assert.equal(stripped.maxFiles, 20);

    const kept = helpers.normalizeUploadConfigPatch(
      { stripGpsByDefault: false },
      defaults,
    );
    assert.equal(kept.stripGpsByDefault, false);

    const omitted = helpers.normalizeUploadConfigPatch({}, defaults);
    assert.equal(omitted.stripGpsByDefault, false);
  });

  it('builds strict validated PUT /api/gallery/cards-admin/:id map payloads', () => {
    assert.deepEqual(
      helpers.buildAlbumMapPatchPayload({
        mapEnabled: true,
        mapLat: 42.42466123,
        mapLon: 18.77123456,
        mapLabel: '  Котор, Адриатика  ',
      }),
      {
        mapEnabled: true,
        mapLat: 42.424661,
        mapLon: 18.771235,
        mapLabel: 'Котор, Адриатика',
      },
    );

    // Truncates label to 80 chars and clears partial/invalid coords cleanly to both null
    const longLabel = 'А'.repeat(120);
    const partial = helpers.buildAlbumMapPatchPayload({
      mapEnabled: false,
      mapLat: 42.42,
      mapLon: null,
      mapLabel: longLabel,
    });
    assert.equal(partial.mapEnabled, false);
    assert.equal(partial.mapLat, null);
    assert.equal(partial.mapLon, null);
    assert.equal(partial.mapLabel.length, 80);

    // Null Island (0, 0) rejected to null/null
    const nullIsland = helpers.buildAlbumMapPatchPayload({
      mapEnabled: true,
      mapLat: 0,
      mapLon: 0,
      mapLabel: '   ',
    });
    assert.deepEqual(nullIsland, {
      mapEnabled: true,
      mapLat: null,
      mapLon: null,
      mapLabel: null,
    });
  });

  it('forwards stripGps in handleUpload, defaults album map card collapsed, and keeps zero type="number" inputs', () => {
    const jsx = readFrontendFile('src/pages/Gallery/GalleryEdit.jsx');
    assert.match(jsx, /stripGps:\s*opts\?\.stripGps/);
    assert.match(jsx, /useState\(false\)/);
    assert.match(jsx, /pickMode/);
    assert.match(jsx, /<LocationPicker\b/);
    assert.match(jsx, /map\.editSectionTitle/);
    assert.match(jsx, /map\.editMapEnabled/);
    assert.match(jsx, /map\.editMapLabelPlaceholder/);
    assert.match(jsx, /map\.editAlbumPinHint/);
    assert.match(jsx, /allowClear/);
    assert.doesNotMatch(jsx, /map\.editPickedCoords/);
    assert.doesNotMatch(jsx, /map\.editClearPin/);
    assert.match(jsx, /map\.editSaveMap/);
    assert.match(jsx, /map\.editSaved/);
    assert.doesNotMatch(jsx, /type="number"/);
  });
});

describe('Strict px-only CSS (zero rem) and pure LF line endings across all owned files', () => {
  const OWNED_CSS_FILES = [
    'src/pages/Gallery/GalleryList.module.css',
    'src/pages/Gallery/GalleryView.module.css',
    'src/pages/Gallery/GalleryEdit.module.css',
    'src/components/Lightbox/Lightbox.module.css',
  ];

  const OWNED_ALL_FILES = [
    ...OWNED_CSS_FILES,
    'src/pages/Gallery/GalleryList.jsx',
    'src/pages/Gallery/GalleryView.jsx',
    'src/pages/Gallery/GalleryEdit.jsx',
    'src/components/Lightbox/Lightbox.jsx',
    'test/mapIntegration.test.mjs',
  ];

  it('contains zero rem units in CSS (root font-size is 32px)', () => {
    for (const rel of OWNED_CSS_FILES) {
      const css = readFrontendFile(rel);
      const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
      assert.doesNotMatch(
        withoutComments,
        /\b\d*\.?\d+rem\b/i,
        `Found forbidden rem unit in ${rel}`,
      );
    }
  });

  it('uses pure LF line endings (zero CR / CRLF) across all owned files', () => {
    for (const rel of OWNED_ALL_FILES) {
      const content = readFrontendFile(rel);
      assert.equal(
        content.includes('\r'),
        false,
        `Found CR/CRLF line ending in ${rel}`,
      );
    }
  });

  it('passes preserveShell: true on all automatic 401 clearAllOfflineCaches calls in GalleryList, GalleryView, and GalleryEdit', () => {
    for (const rel of [
      'src/pages/Gallery/GalleryList.jsx',
      'src/pages/Gallery/GalleryView.jsx',
      'src/pages/Gallery/GalleryEdit.jsx',
    ]) {
      const src = readFrontendFile(rel);
      const calls = src.match(/clearAllOfflineCaches\([^)]*\)/g) || [];
      assert.ok(
        calls.length > 0,
        `Expected clearAllOfflineCaches calls in ${rel}`,
      );
      for (const call of calls) {
        assert.match(
          call,
          /\{\s*preserveShell:\s*true\s*\}/,
          `Automatic 401 wipe must preserve pg-shell-v1 in ${rel}: ${call}`,
        );
      }
    }
  });
});
