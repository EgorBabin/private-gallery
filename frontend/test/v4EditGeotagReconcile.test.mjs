import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { formatNumber } from '../src/i18n/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_ROOT = path.resolve(__dirname, '..');

function readFrontendFile(relPath) {
  return fs.readFileSync(path.join(FRONTEND_ROOT, relPath), 'utf8');
}

function loadTestableHelpers(relPath, exportNames) {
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
  const factory = vm.runInThisContext(
    `(function(formatNumber) {\n${snippet}\nreturn { ${exportNames.join(', ')} };\n})`,
    { filename: relPath },
  );
  return factory(formatNumber);
}

function makeStubTranslator(dict) {
  return (key, params = {}) => {
    const raw = dict[key] ?? key;
    return raw.replace(/\{([a-zA-Z0-9_]+)\}/g, (full, name) =>
      name in params ? String(params[name]) : full,
    );
  };
}

const EDIT_HELPERS = loadTestableHelpers('src/pages/Gallery/GalleryEdit.jsx', [
  'parseReconcileStatusPayload',
  'hasRichReconcileMetrics',
  'formatReconcileMetricsText',
  'isValidAlbumMapCoords',
  'hasTileGpsCoords',
  'sortSavedPlacesList',
  'buildBatchGeoPayload',
  'applyBatchGeoToItems',
]);

const T = makeStubTranslator({
  'edit.reconcileRunning': 'Проверяем S3…',
  'edit.reconcileDone': 'Проверка S3 завершена',
  'edit.reconcileProgressRich':
    'Проверено: {scanned} · Метаданные: {meta} · GPS: {gps} · Превью: {created}',
  'edit.reconcileDoneRich':
    'Готово: проверено {scanned}, обновлено метаданных {meta}, добавлено GPS {gps}, создано превью {created}',
});

describe('GalleryEdit — parseReconcileStatusPayload & rich reconcile metrics formatting', () => {
  it('parses V4 rich metadata, GPS, video, dimensions, phase, and forceMetadataScan fields', () => {
    const parsed = EDIT_HELPERS.parseReconcileStatusPayload({
      status: 'success',
      job: {
        status: 'running',
        phase: 'metadata-backfill',
        total: 80,
        processed: 42,
        created: 3,
        succeeded: 3,
        failed: 1,
        skipped: 12,
        scannedOriginals: 35,
        videosScanned: 7,
        metadataScanned: 42,
        metadataUpdated: 19,
        gpsBackfilled: 14,
        dimensionsBackfilled: 6,
        forceMetadataScan: true,
        message: 'Scanning originals',
      },
    });

    assert.deepEqual(parsed, {
      status: 'running',
      total: 80,
      processed: 42,
      created: 3,
      errorCount: 1,
      error: '',
      phase: 'metadata-backfill',
      succeeded: 3,
      failed: 1,
      skipped: 12,
      scannedOriginals: 35,
      videosScanned: 7,
      metadataScanned: 42,
      metadataUpdated: 19,
      gpsBackfilled: 14,
      dimensionsBackfilled: 6,
      forceMetadataScan: true,
      message: 'Scanning originals',
    });
    assert.equal(EDIT_HELPERS.hasRichReconcileMetrics(parsed), true);
    assert.equal(
      EDIT_HELPERS.formatReconcileMetricsText(parsed, T),
      'Проверено: 42 · Метаданные: 19 · GPS: 14 · Превью: 3',
    );
    assert.equal(
      EDIT_HELPERS.formatReconcileMetricsText(parsed, T, { done: true }),
      'Готово: проверено 42, обновлено метаданных 19, добавлено GPS 14, создано превью 3',
    );

    // Must prefer safe.created directly even when succeeded > created
    const parsedMoreSucceeded = EDIT_HELPERS.parseReconcileStatusPayload({
      status: 'success',
      job: {
        status: 'done',
        phase: 'done',
        total: 20,
        processed: 20,
        created: 2,
        succeeded: 15,
        scannedOriginals: 20,
        metadataUpdated: 13,
        gpsBackfilled: 5,
      },
    });
    assert.equal(
      EDIT_HELPERS.formatReconcileMetricsText(parsedMoreSucceeded, T, {
        done: true,
      }),
      'Готово: проверено 20, обновлено метаданных 13, добавлено GPS 5, создано превью 2',
    );
  });

  it('sanitizes negative/NaN rich counters and supports progress wrapper objects', () => {
    const parsed = EDIT_HELPERS.parseReconcileStatusPayload({
      progress: {
        state: 'completed',
        phase: '  done  ',
        total: '20',
        processed: -5,
        succeeded: 4,
        scannedOriginals: 15,
        videosScanned: 5,
        metadataUpdated: 0,
        dimensionsBackfilled: 8,
        gpsBackfilled: '3',
        forceMetadataScan: 0,
      },
    });

    assert.equal(parsed.status, 'completed');
    assert.equal(parsed.phase, 'done');
    assert.equal(parsed.processed, 0);
    assert.equal(parsed.created, 4);
    assert.equal(parsed.scannedOriginals, 15);
    assert.equal(parsed.videosScanned, 5);
    assert.equal(parsed.dimensionsBackfilled, 8);
    assert.equal(parsed.gpsBackfilled, 3);
    assert.equal(parsed.forceMetadataScan, false);
    assert.equal(
      EDIT_HELPERS.formatReconcileMetricsText(parsed, T, { done: true }),
      'Готово: проверено 20, обновлено метаданных 8, добавлено GPS 3, создано превью 4',
    );
  });

  it('preserves exact legacy 6-field shape and fallback text when rich V4 fields are absent', () => {
    const parsed = EDIT_HELPERS.parseReconcileStatusPayload({
      status: 'success',
      job: { status: 'running', processed: 4, total: 12, created: 2 },
    });

    assert.deepEqual(parsed, {
      status: 'running',
      total: 12,
      processed: 4,
      created: 2,
      errorCount: 0,
      error: '',
    });
    assert.equal(EDIT_HELPERS.hasRichReconcileMetrics(parsed), false);
    assert.equal(
      EDIT_HELPERS.formatReconcileMetricsText(parsed, T),
      'Проверяем S3… (4 / 12)',
    );
    assert.equal(
      EDIT_HELPERS.formatReconcileMetricsText(parsed, T, { done: true }),
      'Проверка S3 завершена (4 / 12)',
    );
  });
});

describe('GalleryEdit — batch geotagging payload builder, 200-key validation & immediate state updates', () => {
  it('builds valid set-coordinates payload with 6-decimal rounding, dedupe, and soft-delete filtering', () => {
    const payload = EDIT_HELPERS.buildBatchGeoPayload({
      folderPath: '/2026/adriatic/',
      keys: [
        'preview/2026/adriatic/1.webp',
        'preview/2026/adriatic/1.webp',
        'preview/2026/adriatic/delete_2__deleteAt_20270101.webp',
        'preview/2026/adriatic/delete_3__deleteCreated_20261201.webp',
        'preview/2026/adriatic/4.webp',
      ],
      latitude: 42.4246619,
      longitude: 18.7712341,
    });

    assert.deepEqual(payload, {
      folderPath: '2026/adriatic',
      keys: ['preview/2026/adriatic/1.webp', 'preview/2026/adriatic/4.webp'],
      latitude: 42.424662,
      longitude: 18.771234,
    });
  });

  it('builds valid clear-coordinates and placeId payloads', () => {
    const cleared = EDIT_HELPERS.buildBatchGeoPayload({
      folderPath: '2026/home',
      keys: ['preview/2026/home/1.webp', 'preview/2026/home/2.webp'],
      latitude: null,
      longitude: null,
    });
    assert.deepEqual(cleared, {
      folderPath: '2026/home',
      keys: ['preview/2026/home/1.webp', 'preview/2026/home/2.webp'],
      latitude: null,
      longitude: null,
    });

    const byPlace = EDIT_HELPERS.buildBatchGeoPayload({
      folderPath: '2026/home',
      keys: ['preview/2026/home/1.webp'],
      placeId: 7,
    });
    assert.deepEqual(byPlace, {
      folderPath: '2026/home',
      keys: ['preview/2026/home/1.webp'],
      placeId: 7,
    });
  });

  it('enforces exact 1..200 key limit, valid folderPath, and rejects Null Island / invalid coordinates', () => {
    const keys200 = Array.from(
      { length: 200 },
      (_, idx) => `preview/2026/trip/${idx + 1}.webp`,
    );
    const maxOk = EDIT_HELPERS.buildBatchGeoPayload({
      folderPath: '2026/trip',
      keys: keys200,
      latitude: 55.7558,
      longitude: 37.6173,
    });
    assert.equal(maxOk.keys.length, 200);

    const keys201 = [...keys200, 'preview/2026/trip/201.webp'];
    assert.throws(
      () =>
        EDIT_HELPERS.buildBatchGeoPayload({
          folderPath: '2026/trip',
          keys: keys201,
          latitude: 55.7558,
          longitude: 37.6173,
        }),
      /200/,
    );

    assert.throws(
      () =>
        EDIT_HELPERS.buildBatchGeoPayload({
          folderPath: '2026/trip',
          keys: [],
          latitude: 55.7558,
          longitude: 37.6173,
        }),
      /required/i,
    );

    assert.throws(
      () =>
        EDIT_HELPERS.buildBatchGeoPayload({
          folderPath: '../escape',
          keys: ['preview/2026/trip/1.webp'],
          latitude: 55.7558,
          longitude: 37.6173,
        }),
      /folderPath/i,
    );

    for (const [lat, lon] of [
      [0, 0],
      [91, 10],
      [10, -181],
      [55.75, null],
      [NaN, 37.61],
    ]) {
      assert.throws(
        () =>
          EDIT_HELPERS.buildBatchGeoPayload({
            folderPath: '2026/trip',
            keys: ['preview/2026/trip/1.webp'],
            latitude: lat,
            longitude: lon,
          }),
        /Invalid coordinates/,
      );
    }
  });

  it('immutably applies and clears coordinates on gallery items and detects tile GPS status', () => {
    const initial = [
      { key: 'preview/2026/trip/1.webp', latitude: null, longitude: null },
      { key: 'preview/2026/trip/2.webp', latitude: 55.75, longitude: 37.61 },
      { key: 'preview/2026/trip/3.webp', latitude: null, longitude: null },
    ];
    const applied = EDIT_HELPERS.applyBatchGeoToItems(
      initial,
      ['preview/2026/trip/1.webp', 'preview/2026/trip/3.webp'],
      42.4246612,
      18.7712349,
    );
    assert.equal(initial[0].latitude, null);
    assert.equal(applied[0].latitude, 42.424661);
    assert.equal(applied[0].longitude, 18.771235);
    assert.equal(applied[1], initial[1]);
    assert.equal(EDIT_HELPERS.hasTileGpsCoords(applied[0]), true);
    assert.equal(EDIT_HELPERS.hasTileGpsCoords(initial[0]), false);
    assert.equal(
      EDIT_HELPERS.hasTileGpsCoords({ latitude: 0, longitude: 0 }),
      false,
    );
    assert.equal(
      EDIT_HELPERS.hasTileGpsCoords({ latitude: 0, longitude: 36.82 }),
      true,
    );

    const cleared = EDIT_HELPERS.applyBatchGeoToItems(
      applied,
      ['preview/2026/trip/1.webp', 'preview/2026/trip/2.webp'],
      null,
      null,
    );
    assert.equal(cleared[0].latitude, null);
    assert.equal(cleared[0].longitude, null);
    assert.equal(cleared[1].latitude, null);
    assert.equal(cleared[1].longitude, null);
    assert.equal(cleared[2].latitude, 42.424661);
  });

  it('sorts saved places consistently by sortOrder DESC, name ASC, id ASC', () => {
    const sorted = EDIT_HELPERS.sortSavedPlacesList([
      { id: 3, name: 'Дача', sortOrder: 0 },
      { id: 2, name: 'Дом', sortOrder: 10 },
      { id: 1, name: 'Алтай', sortOrder: 0 },
    ]);
    assert.deepEqual(
      sorted.map((p) => p.id),
      [2, 1, 3],
    );
  });
});

describe('GalleryEdit — V4 source wiring, GPS tile badge, LocationPicker, mobile polish & CSS hygiene', () => {
  const jsx = readFrontendFile('src/pages/Gallery/GalleryEdit.jsx');
  const css = readFrontendFile('src/pages/Gallery/GalleryEdit.module.css');

  it('fetches Saved Places with AbortController, passes includeHiddenGeo=1 on previews, and wires batch geotag API', () => {
    assert.match(jsx, /\/api\/gallery\/places/);
    assert.match(jsx, /\/api\/gallery\/media-location\/batch/);
    assert.match(jsx, /includeHiddenGeo:\s*'1'/);
    assert.match(jsx, /places\.savedToast/);
    assert.match(jsx, /places\.deletedToast/);
    assert.match(jsx, /places\.errorSave/);
    assert.match(jsx, /places\.errorDelete/);
    assert.match(jsx, /handleCreateSavedPlace/);
    assert.match(jsx, /handleDeleteSavedPlace/);
  });

  it('renders subtle GPS tile badge in SelectablePreviewCard and interactive GPS button in SortablePreviewCard without colliding with video badge', () => {
    const badgeMatches = jsx.match(/styles\.tileGpsBadge\b/g) || [];
    const videoOffsetMatches =
      jsx.match(/styles\.tileGpsBadgeWithVideo\b/g) || [];
    const passiveAriaMatches = jsx.match(/edit\.tileHasGpsAria/g) || [];
    const editAriaMatches = jsx.match(/edit\.tileGeoEditAria/g) || [];
    const setAriaMatches = jsx.match(/edit\.tileGeoSetAria/g) || [];
    assert.equal(
      badgeMatches.length,
      2,
      'GPS tile badge/button must render in both SelectablePreviewCard and SortablePreviewCard',
    );
    assert.equal(
      videoOffsetMatches.length,
      2,
      'GPS tile badge/button must apply video offset class in both preview cards',
    );
    assert.ok(
      passiveAriaMatches.length >= 2,
      'SelectablePreviewCard GPS badge must provide aria-label and title using edit.tileHasGpsAria',
    );
    assert.ok(
      editAriaMatches.length >= 2 && setAriaMatches.length >= 2,
      'SortablePreviewCard interactive GPS button must provide aria-label and title for edit/set states',
    );
    assert.match(jsx, /styles\.tileGpsBtn\b/);
    assert.match(jsx, /onOpenSingleGeo\?\.\(item\)/);
    assert.match(jsx, /tileGpsBadgeWithVideo/);
    assert.match(css, /\.tileGpsBadge\s*\{/);
    assert.match(css, /\.tileGpsBtn\s*\{/);
    assert.match(css, /\.tileGpsBadgeWithVideo\s*\{\s*right:\s*36px;/);
  });

  it('integrates lazy LocationPicker in both unified Geo Modal (portaled + useDialogA11y) and Album Map Pin section', () => {
    assert.match(
      jsx,
      /lazy\(\s*\(\)\s*=>\s*import\(['"]\.\.\/\.\.\/components\/PhotoMap\/LocationPicker['"]\)/,
    );
    assert.match(jsx, /createPortal\(/);
    assert.match(jsx, /useDialogA11y\(\{/);
    assert.match(jsx, /edit\.batchGeoBtn/);
    assert.match(jsx, /edit\.batchGeoSingleTitle/);
    assert.match(jsx, /edit\.batchGeoTitle/);
    assert.match(jsx, /edit\.batchGeoHint/);
    assert.match(jsx, /edit\.batchGeoApplySingle/);
    assert.match(jsx, /edit\.batchGeoApply/);
    assert.match(jsx, /edit\.batchGeoClear/);
    assert.match(jsx, /edit\.batchGeoApplied/);
    assert.match(jsx, /edit\.batchGeoCleared/);
    assert.match(jsx, /edit\.batchGeoError/);

    const pickerUsages = jsx.match(/<LocationPicker\b/g) || [];
    assert.equal(
      pickerUsages.length,
      2,
      'LocationPicker must be used in both albumMapCard and Batch Geotagging modal',
    );
    assert.match(jsx, /places=\{savedPlaces\}/);
    assert.match(jsx, /onCreatePlace=\{handleCreateSavedPlace\}/);
    assert.match(jsx, /onDeletePlace=\{handleDeleteSavedPlace\}/);
    assert.match(jsx, /points=\{editMapGeoPoints\}/);
    assert.match(jsx, /mapConfig=\{editMapConfig\}/);
    assert.match(jsx, /canManagePlaces/);
    assert.match(jsx, /allowClear/);
  });

  it('wires rich reconcile banners and admin-only forceMetadataScan toggle', () => {
    assert.match(jsx, /edit\.reconcileProgressRich/);
    assert.match(jsx, /edit\.reconcileDoneRich/);
    assert.match(jsx, /edit\.reconcileForceMeta/);
    assert.match(jsx, /forceMetadataScan:\s*Boolean\(forceMetadataScan\)/);
    assert.match(jsx, /reconcileForceMeta/);
    assert.match(
      jsx,
      /isAdmin\s*&&\s*canUpload\s*&&\s*\(\s*<label className=\{styles\.reconcileForceToggle\}/,
    );
  });

  it('fixes all 4 mobile header/toolbar wrapping issues cleanly on <=640px', () => {
    assert.match(css, /\.sectionHead\s*\{[\s\S]*?flex-wrap:\s*nowrap;/);
    assert.match(css, /\.folderTopBar\s*\{[\s\S]*?flex-wrap:\s*nowrap;/);
    assert.match(
      css,
      /@media \(max-width: 640px\)\s*\{[\s\S]*?\.sectionHead h1\s*\{\s*font-size:\s*18px;/,
    );
    assert.match(css, /\.compactBtnLabel\s*\{\s*display:\s*none;/);
    assert.match(css, /\.iconCollapseBtn\s*\{/);
    assert.match(css, /\.reorderToolBtn\s*\{/);
    assert.match(css, /\.albumCardActions\s*>\s*button\s*\{/);
    assert.match(css, /\.batchBarRight\s*\{[\s\S]*?flex-wrap:\s*nowrap;/);
  });

  it('enforces pure LF, strict px-only CSS (zero rem), zero backdrop-filter, and reduced-motion support', () => {
    const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(
      cssNoComments,
      /\b\d*\.?\d+rem\b/i,
      'GalleryEdit.module.css must never use rem units',
    );
    assert.doesNotMatch(
      cssNoComments,
      /backdrop-filter/i,
      'GalleryEdit.module.css must never use backdrop-filter',
    );
    assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);

    for (const rel of [
      'src/pages/Gallery/GalleryEdit.jsx',
      'src/pages/Gallery/GalleryEdit.module.css',
      'test/v4EditGeotagReconcile.test.mjs',
    ]) {
      const content = readFrontendFile(rel);
      assert.equal(content.includes('\r'), false, `${rel} must use pure LF`);
    }
  });
});
