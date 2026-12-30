import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  MEMORIES_PREFS_EVENT,
  ON_THIS_DAY_STORAGE_KEY,
  YEAR_REVIEW_DISMISSED_PREFIX,
  dismissYearReview,
  getOnThisDayEnabled,
  getSeasonalReviewYear,
  isYearReviewDismissed,
  isYearReviewSeason,
  setOnThisDayEnabled,
} from '../src/utils/memoriesPrefs.js';
import {
  isUploadableImage,
  sanitizeDisplayText,
} from '../src/utils/imageFormats.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_ROOT = path.resolve(__dirname, '..');

function readFrontend(relPath) {
  return fs.readFileSync(path.join(FRONTEND_ROOT, relPath), 'utf8');
}

function extractPureHelpers(source, exportNames, extraSandbox = {}) {
  const startMarker = '// === PURE HELPERS START ===';
  const endMarker = '// === PURE HELPERS END ===';
  const startIdx = source.indexOf(startMarker);
  const endIdx = source.indexOf(endMarker);
  assert.ok(startIdx >= 0 && endIdx > startIdx, 'PURE HELPERS markers missing');

  const beforeBlock = source.slice(0, startIdx);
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

  const helperCode = source.slice(startIdx + startMarker.length, endIdx);
  const injected = {
    sanitizeDisplayText,
    isUploadableImage,
    getSeasonalReviewYear,
    ...extraSandbox,
  };
  const argNames = Object.keys(injected);
  const argValues = Object.values(injected);
  const factory = new Function(
    ...argNames,
    `
    ${constLines.join('\n')}
    ${helperCode}
    return { ${exportNames.join(', ')} };
  `,
  );
  return factory(...argValues);
}

function createMockStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(String(key), String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
    _store: store,
  };
}

const onThisDaySrc = readFrontend('src/components/Memories/OnThisDayModal.jsx');
const onThisDayCss = readFrontend(
  'src/components/Memories/OnThisDayModal.module.css',
);
const randomMemorySrc = readFrontend(
  'src/components/Memories/RandomMemoryModal.jsx',
);
const randomMemoryCss = readFrontend(
  'src/components/Memories/RandomMemoryModal.module.css',
);
const yearReviewSrc = readFrontend(
  'src/components/Memories/YearReviewModal.jsx',
);
const yearReviewCss = readFrontend(
  'src/components/Memories/YearReviewModal.module.css',
);
const dropPageSrc = readFrontend('src/pages/Drop/DropUploadPage.jsx');
const dropPageCss = readFrontend('src/pages/Drop/DropUploadPage.module.css');

const onThisDayHelpers = extractPureHelpers(onThisDaySrc, [
  'normalizeFolderPath',
  'buildMemoryItemRoute',
  'formatMonthDayLabel',
  'normalizeOnThisDayGroups',
]);

const randomMemoryHelpers = extractPureHelpers(randomMemorySrc, [
  'normalizeFolderPath',
  'buildRandomMemoryRequestUrl',
  'buildMemoryAlbumHref',
  'normalizeRandomMemoryItem',
]);

const yearReviewHelpers = extractPureHelpers(yearReviewSrc, [
  'normalizeFolderPath',
  'buildAlbumRoute',
  'buildItemRoute',
  'formatMonthName',
  'normalizeYearReviewData',
  'buildYearReviewSlides',
  'resolveInitialReviewYear',
]);

const dropHelpers = extractPureHelpers(dropPageSrc, [
  'isValidDropToken',
  'normalizeDropInfo',
  'computeDropQuotaPercent',
  'buildFileSignature',
  'validateDropIncomingFiles',
  'chunkDropFiles',
  'parseDropUploadResponse',
  'resolveDropConflictState',
  'sanitizeGuestName',
]);

describe('memoriesPrefs — On This Day preferences & Year Review season helpers', () => {
  it('defaults On This Day to enabled and persists boolean toggles cleanly', () => {
    const storage = createMockStorage();
    assert.equal(getOnThisDayEnabled(storage), true);

    assert.equal(setOnThisDayEnabled(false, storage), false);
    assert.equal(storage.getItem(ON_THIS_DAY_STORAGE_KEY), '0');
    assert.equal(getOnThisDayEnabled(storage), false);

    assert.equal(setOnThisDayEnabled(true, storage), true);
    assert.equal(storage.getItem(ON_THIS_DAY_STORAGE_KEY), '1');
    assert.equal(getOnThisDayEnabled(storage), true);

    storage.setItem(ON_THIS_DAY_STORAGE_KEY, 'false');
    assert.equal(getOnThisDayEnabled(storage), false);
  });

  it('dispatches pg:memories-prefs-change custom event when toggling globally', () => {
    const prevWindow = globalThis.window;
    const prevLocalStorage = globalThis.localStorage;
    const dispatched = [];
    const mockStorage = createMockStorage();

    globalThis.window = {
      localStorage: mockStorage,
      dispatchEvent(evt) {
        dispatched.push(evt);
        return true;
      },
      addEventListener() {},
      removeEventListener() {},
    };
    globalThis.localStorage = mockStorage;

    try {
      assert.equal(getOnThisDayEnabled(), true);
      setOnThisDayEnabled(false);
      assert.equal(getOnThisDayEnabled(), false);
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0].type, MEMORIES_PREFS_EVENT);
      assert.equal(dispatched[0].detail?.onThisDayEnabled, false);

      dismissYearReview(2026);
      assert.equal(isYearReviewDismissed(2026), true);
      assert.equal(dispatched.length, 2);
      assert.equal(dispatched[1].type, MEMORIES_PREFS_EVENT);
      assert.equal(dispatched[1].detail?.dismissedYear, 2026);

      // Restore clean default for subsequent tests
      setOnThisDayEnabled(true);
    } finally {
      globalThis.window = prevWindow;
      globalThis.localStorage = prevLocalStorage;
    }
  });

  it('degrades safely if storage throws errors', () => {
    const brokenStorage = {
      getItem() {
        throw new Error('SecurityError');
      },
      setItem() {
        throw new Error('QuotaExceededError');
      },
    };
    assert.equal(getOnThisDayEnabled(brokenStorage), true);
    assert.equal(setOnThisDayEnabled(false, brokenStorage), false);
    assert.equal(isYearReviewDismissed(2026, brokenStorage), false);
    assert.equal(dismissYearReview(2026, brokenStorage), true);
  });

  it('isYearReviewSeason is true ONLY from Dec 15 through Jan 15 inclusive', () => {
    assert.equal(isYearReviewSeason(new Date(2026, 11, 14, 23, 59)), false);
    assert.equal(isYearReviewSeason(new Date(2026, 11, 15, 0, 0)), true);
    assert.equal(isYearReviewSeason(new Date(2026, 11, 25, 12, 0)), true);
    assert.equal(isYearReviewSeason(new Date(2026, 11, 31, 23, 59)), true);
    assert.equal(isYearReviewSeason(new Date(2027, 0, 1, 0, 0)), true);
    assert.equal(isYearReviewSeason(new Date(2027, 0, 15, 23, 59)), true);
    assert.equal(isYearReviewSeason(new Date(2027, 0, 16, 0, 0)), false);
    assert.equal(isYearReviewSeason(new Date(2026, 6, 15, 12, 0)), false);
    assert.equal(isYearReviewSeason(new Date('invalid')), false);
  });

  it('getSeasonalReviewYear returns year in Dec and year - 1 in Jan or outside season', () => {
    assert.equal(getSeasonalReviewYear(new Date(2026, 11, 15)), 2026);
    assert.equal(getSeasonalReviewYear(new Date(2026, 11, 31)), 2026);
    assert.equal(getSeasonalReviewYear(new Date(2027, 0, 1)), 2026);
    assert.equal(getSeasonalReviewYear(new Date(2027, 0, 15)), 2026);
    assert.equal(getSeasonalReviewYear(new Date(2027, 0, 20)), 2026);
    assert.equal(getSeasonalReviewYear(new Date(2026, 5, 10)), 2025);
  });

  it('tracks per-year dismissal via pg_year_review_dismissed_${year}', () => {
    const storage = createMockStorage();
    assert.equal(isYearReviewDismissed(2026, storage), false);
    assert.equal(dismissYearReview(2026, storage), true);
    assert.equal(storage.getItem(`${YEAR_REVIEW_DISMISSED_PREFIX}2026`), '1');
    assert.equal(isYearReviewDismissed(2026, storage), true);
    assert.equal(isYearReviewDismissed(2025, storage), false);
    assert.equal(isYearReviewDismissed('not-a-year', storage), false);
    assert.equal(dismissYearReview(0, storage), false);
  });
});

describe('OnThisDayModal — helpers, navigation & UI contract', () => {
  it('normalizes and sorts groups by yearsAgo ascending and sanitizes text', () => {
    const groups = onThisDayHelpers.normalizeOnThisDayGroups({
      month: 7,
      day: 15,
      groups: [
        {
          year: 2022,
          yearsAgo: 4,
          items: [
            {
              key: 'preview/2022/trip/1.webp',
              folderPath: '/2022/trip/',
              albumTitle: '  Поездка\u202E на море ',
              caption: 'Закат\u0000 у причала',
              url: 'https://s3.example/1.webp',
            },
          ],
        },
        {
          year: 2024,
          yearsAgo: 2,
          items: [
            {
              key: 'preview/2024/summer/5.webp',
              folderPath: '2024/summer',
              albumTitle: 'Лето',
              isVideo: true,
              url: 'https://s3.example/5.webp',
            },
          ],
        },
        { year: 2023, yearsAgo: 3, items: [] },
      ],
    });

    assert.equal(groups.length, 2);
    assert.equal(groups[0].year, 2024);
    assert.equal(groups[0].yearsAgo, 2);
    assert.equal(groups[0].items[0].isVideo, true);
    assert.equal(groups[1].year, 2022);
    assert.equal(groups[1].items[0].folderPath, '2022/trip');
    assert.equal(groups[1].items[0].albumTitle, 'Поездка на море');
    assert.equal(groups[1].items[0].caption, 'Закат у причала');
  });

  it('builds safe deep-link routes and blocks traversal/protocol paths', () => {
    assert.equal(
      onThisDayHelpers.buildMemoryItemRoute({
        folderPath: '2024/summer',
        key: 'preview/2024/summer/12.webp',
      }),
      '/2024/summer?item=preview%2F2024%2Fsummer%2F12.webp',
    );
    assert.equal(
      onThisDayHelpers.buildMemoryItemRoute({
        folderPath: '../etc',
        key: 'preview/2024/summer/12.webp',
      }),
      '/',
    );
    assert.equal(
      onThisDayHelpers.buildMemoryItemRoute({
        folderPath: 'https://evil.example/x',
        key: 'k',
      }),
      '/',
    );
  });

  it('formats month/day labels including Feb 29', () => {
    const feb29 = onThisDayHelpers.formatMonthDayLabel(2, 29, 'en-US');
    assert.match(feb29, /29/);
    assert.equal(onThisDayHelpers.formatMonthDayLabel(13, 1, 'en-US'), '');
  });

  it('wires portal, useDialogA11y, hide button, and exact i18n keys', () => {
    assert.match(onThisDaySrc, /createPortal\(/);
    assert.match(onThisDaySrc, /document\.body/);
    assert.match(onThisDaySrc, /useDialogA11y\(/);
    assert.match(onThisDaySrc, /setOnThisDayEnabled\(false\)/);
    assert.match(onThisDaySrc, /memories\.onThisDayTitle/);
    assert.match(onThisDaySrc, /memories\.onThisDayYearsAgo/);
    assert.match(onThisDaySrc, /memories\.onThisDayHide/);
    assert.match(onThisDaySrc, /memories\.onThisDayEmpty/);
  });
});

describe('RandomMemoryModal — API helpers & UI contract', () => {
  it('builds random memory request URL with optional encoded excludeKey', () => {
    assert.equal(
      randomMemoryHelpers.buildRandomMemoryRequestUrl(''),
      '/api/gallery/memories/random',
    );
    assert.equal(
      randomMemoryHelpers.buildRandomMemoryRequestUrl(
        'preview/2025/sea/12.webp',
      ),
      '/api/gallery/memories/random?excludeKey=preview%2F2025%2Fsea%2F12.webp',
    );
  });

  it('normalizes random memory items and builds album deep-link href', () => {
    assert.equal(randomMemoryHelpers.normalizeRandomMemoryItem(null), null);
    assert.equal(randomMemoryHelpers.normalizeRandomMemoryItem({}), null);

    const item = randomMemoryHelpers.normalizeRandomMemoryItem({
      key: 'preview/2025/alps/7.webp',
      folderPath: '2025/alps',
      albumTitle: 'Альпы',
      albumYear: 2025,
      url: 'https://s3.example/7.webp',
      screenUrl: 'https://s3.example/screen/7.webp',
      caption: 'На перевале',
      viewsCount: 9,
      latitude: 46.5,
      longitude: 7.9,
    });
    assert.equal(item.albumTitle, 'Альпы');
    assert.equal(item.albumYear, 2025);
    assert.equal(item.viewsCount, 9);
    assert.equal(
      randomMemoryHelpers.buildMemoryAlbumHref(item),
      '/2025/alps?item=preview%2F2025%2Falps%2F7.webp',
    );
  });

  it('wires portal, useDialogA11y, 8s timeout, excludeKey, and required i18n keys', () => {
    assert.match(randomMemorySrc, /createPortal\(/);
    assert.match(randomMemorySrc, /useDialogA11y\(/);
    assert.match(randomMemorySrc, /FETCH_TIMEOUT_MS\s*=\s*8000/);
    assert.match(randomMemorySrc, /excludeKey/);
    assert.match(randomMemorySrc, /memories\.randomTitle/);
    assert.match(randomMemorySrc, /memories\.randomAnother/);
    assert.match(randomMemorySrc, /memories\.randomOpenAlbum/);
    assert.match(randomMemorySrc, /memories\.randomEmpty/);
    assert.match(randomMemorySrc, /memories\.randomError/);
  });
});

describe('YearReviewModal — automatic non-empty story slides & contract', () => {
  it('builds all 5 slides in exact order when every section has data', () => {
    const normalized = yearReviewHelpers.normalizeYearReviewData({
      year: 2026,
      isSeasonActive: true,
      totals: {
        photos: 140,
        videos: 12,
        totalMedia: 152,
        albums: 6,
        totalViews: 480,
        mappedPlaces: 3,
        captionedCount: 4,
      },
      topMonth: { month: 7, count: 64 },
      topAlbums: [
        {
          folderPath: '2026/summer',
          title: 'Лето',
          year: 2026,
          count: 64,
          coverUrl: 'https://s3.example/cover.webp',
        },
      ],
      captionedMoments: [
        {
          key: 'preview/2026/summer/1.webp',
          folderPath: '2026/summer',
          albumTitle: 'Лето',
          url: 'https://s3.example/1.webp',
          caption: 'Первый день у моря',
          captionUpdatedBy: 'Анна',
        },
        {
          key: 'preview/2026/summer/2.webp',
          folderPath: '2026/summer',
          caption: '   ',
        },
      ],
      highlights: [
        {
          key: 'preview/2026/summer/1.webp',
          folderPath: '2026/summer',
          albumTitle: 'Лето',
          url: 'https://s3.example/1.webp',
        },
      ],
      mapPoints: [
        {
          key: 'preview/2026/summer/1.webp',
          folderPath: '2026/summer',
          albumTitle: 'Лето',
          latitude: 42.42,
          longitude: 18.77,
          url: 'https://s3.example/1.webp',
          label: 'Котор',
        },
        {
          key: 'bad',
          latitude: 999,
          longitude: 10,
        },
      ],
    });

    assert.equal(normalized.captionedMoments.length, 1);
    assert.equal(normalized.mapPoints.length, 1);

    const slides = yearReviewHelpers.buildYearReviewSlides(normalized);
    assert.deepEqual(
      slides.map((s) => s.kind),
      ['intro', 'albums', 'map', 'captions', 'collage'],
    );
    assert.equal(slides[2].placeChips.length, 1);
    assert.equal(slides[2].placeChips[0].label, 'Котор');
  });

  it('omits empty sections cleanly and returns empty array for empty year', () => {
    const partial = yearReviewHelpers.normalizeYearReviewData({
      year: 2025,
      totals: { photos: 10, videos: 0, totalMedia: 10, albums: 1 },
      topAlbums: [{ folderPath: '2025/home', title: 'Дом', count: 10 }],
      captionedMoments: [],
      highlights: [],
      mapPoints: [],
    });
    assert.deepEqual(
      yearReviewHelpers.buildYearReviewSlides(partial).map((s) => s.kind),
      ['intro', 'albums'],
    );

    const empty = yearReviewHelpers.normalizeYearReviewData({
      year: 2020,
      totals: { photos: 0, videos: 0, totalMedia: 0, albums: 0 },
      topAlbums: [],
      captionedMoments: [],
      highlights: [],
      mapPoints: [],
    });
    assert.deepEqual(yearReviewHelpers.buildYearReviewSlides(empty), []);
  });

  it('resolves initial year and formats localized month names', () => {
    assert.equal(
      yearReviewHelpers.resolveInitialReviewYear(2024, {
        years: [2026, 2025],
        seasonalYear: 2026,
      }),
      2024,
    );
    assert.equal(
      yearReviewHelpers.resolveInitialReviewYear(undefined, {
        years: [2026, 2025],
        seasonalYear: 2025,
      }),
      2025,
    );
    assert.equal(
      yearReviewHelpers.resolveInitialReviewYear(undefined, {
        years: [2023, 2022],
        seasonalYear: 2026,
      }),
      2023,
    );
    assert.equal(yearReviewHelpers.formatMonthName(7, 'en-US'), 'July');
    assert.equal(yearReviewHelpers.formatMonthName(0, 'en-US'), '');
  });

  it('wires PhotoMap compact silhouette, keyboard nav, progress bar, and seasonal dismiss', () => {
    assert.match(yearReviewSrc, /createPortal\(/);
    assert.match(yearReviewSrc, /useDialogA11y\(/);
    assert.match(yearReviewSrc, /\/api\/gallery\/memories\/years/);
    assert.match(yearReviewSrc, /\/api\/gallery\/memories\/year-review/);
    assert.match(yearReviewSrc, /ArrowLeft/);
    assert.match(yearReviewSrc, /ArrowRight/);
    assert.match(
      yearReviewSrc,
      /<PhotoMap[\s\S]*compact[\s\S]*mode="silhouette"/,
    );
    assert.match(yearReviewSrc, /dismissYearReview\(/);
    assert.match(yearReviewSrc, /memories\.yearReviewTitle/);
    assert.match(yearReviewSrc, /memories\.yearReviewDismissSeason/);
    assert.match(yearReviewSrc, /memories\.yearReviewSlideIntro/);
    assert.match(yearReviewSrc, /memories\.yearReviewSlideAlbums/);
    assert.match(yearReviewSrc, /memories\.yearReviewSlideMap/);
    assert.match(yearReviewSrc, /memories\.yearReviewSlideCaptions/);
    assert.match(yearReviewSrc, /memories\.yearReviewSlideCollage/);
    assert.match(yearReviewSrc, /memories\.yearReviewTotalMedia/);
    assert.match(yearReviewSrc, /memories\.yearReviewTopMonth/);
    assert.match(yearReviewSrc, /memories\.yearReviewCaptionedTitle/);
    assert.match(yearReviewSrc, /memories\.yearReviewPlacesCount/);
    assert.match(yearReviewSrc, /memories\.yearReviewViewsTotal/);
  });
});

describe('DropUploadPage — validation, chunking & strict zero-cookie isolation', () => {
  it('validates 32..64 char base64url drop tokens strictly', () => {
    assert.equal(dropHelpers.isValidDropToken('a'.repeat(43)), true);
    assert.equal(
      dropHelpers.isValidDropToken('AbCdEf0123456789_-AbCdEf0123456789'),
      true,
    );
    assert.equal(dropHelpers.isValidDropToken('short'), false);
    assert.equal(dropHelpers.isValidDropToken(`${'a'.repeat(32)}/../x`), false);
    assert.equal(dropHelpers.isValidDropToken('a'.repeat(65)), false);
  });

  it('normalizes drop info and calculates quota percentages cleanly', () => {
    const info = dropHelpers.normalizeDropInfo({
      albumTitle: '  Свадьба  ',
      albumYear: 2026,
      label: 'От друзей',
      maxFiles: 50,
      uploadedCount: 12,
      remainingFiles: 38,
      expiresAt: '2026-12-31T23:59:59Z',
      limits: {
        maxPhotoBytes: 100 * 1024 * 1024,
        maxFilesPerRequest: 15,
      },
    });
    assert.equal(info.albumTitle, 'Свадьба');
    assert.equal(info.albumYear, 2026);
    assert.equal(info.remainingFiles, 38);
    assert.equal(info.limits.maxFilesPerRequest, 15);
    assert.equal(dropHelpers.computeDropQuotaPercent(12, 50), 24);
    assert.equal(dropHelpers.computeDropQuotaPercent(60, 50), 100);
  });

  it('validates incoming drop files (photos only, size/empty/dup/quota caps)', () => {
    const files = [
      { name: 'ok1.jpg', size: 1200, type: 'image/jpeg', lastModified: 1 },
      { name: 'ok2.heic', size: 2400, type: 'image/heic', lastModified: 2 },
      { name: 'ok1.jpg', size: 1200, type: 'image/jpeg', lastModified: 1 }, // dup
      { name: 'clip.mp4', size: 5000, type: 'video/mp4', lastModified: 3 }, // video rejected
      { name: 'xss.svg', size: 300, type: 'image/svg+xml', lastModified: 4 }, // svg rejected
      { name: 'empty.png', size: 0, type: 'image/png', lastModified: 5 }, // empty
      {
        name: 'huge.jpg',
        size: 120 * 1024 * 1024,
        type: 'image/jpeg',
        lastModified: 6,
      }, // > 100 MB
      { name: 'overquota.jpg', size: 900, type: 'image/jpeg', lastModified: 7 },
    ];

    const res = dropHelpers.validateDropIncomingFiles(files, {
      existingSignatures: new Set(),
      remainingSlots: 2,
      maxPhotoBytes: 100 * 1024 * 1024,
    });

    assert.equal(res.accepted.length, 2);
    assert.equal(res.accepted[0].name, 'ok1.jpg');
    assert.equal(res.accepted[1].name, 'ok2.heic');
    assert.equal(res.skippedDuplicate, 1);
    assert.equal(res.skippedUnsupported, 2);
    assert.equal(res.skippedEmpty, 1);
    assert.equal(res.skippedTooLarge, 1);
    assert.equal(res.skippedQuota, 1);
  });

  it('chunks files into batches of maxFilesPerRequest (15) and respects maxBatchBytes', () => {
    const small35 = Array.from({ length: 35 }, (_, i) => ({
      id: `f-${i}`,
      file: { size: 1024 * 1024 },
    }));
    const batches35 = dropHelpers.chunkDropFiles(small35, {
      maxFilesPerRequest: 15,
      maxBatchBytes: 120 * 1024 * 1024,
    });
    assert.deepEqual(
      batches35.map((b) => b.length),
      [15, 15, 5],
    );

    // 4 photos x 50 MB -> must split into 2 batches of 2 (100 MB each <= 120 MB)
    const heavy4 = Array.from({ length: 4 }, (_, i) => ({
      id: `h-${i}`,
      file: { size: 50 * 1024 * 1024 },
    }));
    const heavyBatches = dropHelpers.chunkDropFiles(heavy4, {
      maxFilesPerRequest: 15,
      maxBatchBytes: 120 * 1024 * 1024,
    });
    assert.deepEqual(
      heavyBatches.map((b) => b.length),
      [2, 2],
    );
  });

  it('parses upload responses without double-counting failed + rejected and sanitizes guestName', () => {
    // Backend returns failed === rejected.length; must NOT double-count (failedCount === 2, not 4)
    const matchedBackend = dropHelpers.parseDropUploadResponse(
      {
        uploaded: 3,
        failed: 2,
        rejected: [
          { index: 1, error: 'Unsupported' },
          { index: 4, error: 'Corrupt' },
        ],
        uploadedCount: 23,
        remainingFiles: 27,
        maxFiles: 50,
      },
      5,
    );
    assert.deepEqual(matchedBackend, {
      uploaded: 3,
      failed: 2,
      rejected: 2,
      failedCount: 2,
      uploadedCount: 23,
      remainingFiles: 27,
      maxFiles: 50,
    });

    // Fallback uploaded calculation when uploaded is omitted uses Math.max(failed, rejected)
    const fallbackUploaded = dropHelpers.parseDropUploadResponse(
      {
        failed: 2,
        rejected: [{ index: 0 }, { index: 1 }],
      },
      5,
    );
    assert.equal(fallbackUploaded.failedCount, 2);
    assert.equal(fallbackUploaded.uploaded, 3);

    const arrays = dropHelpers.parseDropUploadResponse(
      {
        uploaded: [{ id: 1 }, { id: 2 }],
        failed: [{ name: 'a.jpg' }],
        rejected: [{ name: 'a.jpg' }, { name: 'b.jpg' }],
        uploadedCount: 2,
        remainingFiles: 48,
        maxFiles: 50,
      },
      4,
    );
    assert.equal(arrays.uploaded, 2);
    assert.equal(arrays.failed, 1);
    assert.equal(arrays.rejected, 2);
    assert.equal(arrays.failedCount, 2);

    assert.doesNotMatch(dropPageSrc, /parsed\.failed\s*\+\s*parsed\.rejected/);
    assert.match(
      dropPageSrc,
      /Math\.max\(parsed\.failed,\s*parsed\.rejected\)/,
    );

    assert.equal(dropHelpers.sanitizeGuestName('  Мария\u202E  '), 'Мария');
    assert.ok(dropHelpers.sanitizeGuestName('А'.repeat(80)).length <= 40);
  });

  it('handles HTTP 409 partial-quota (remainingFiles > 0) vs exhausted quota (remainingFiles === 0)', () => {
    const prevInfo = {
      albumTitle: 'Wedding',
      albumYear: 2026,
      label: '',
      maxFiles: 50,
      uploadedCount: 40,
      remainingFiles: 10,
      expiresAt: '2026-12-31T23:59:59Z',
      limits: { maxPhotoBytes: 100 * 1024 * 1024, maxFilesPerRequest: 15 },
    };

    // Partial quota: 3 slots remain, guest sent 10 -> sync remainingFiles=3, do NOT lock into quotaReached
    const partial = dropHelpers.resolveDropConflictState(
      prevInfo,
      {
        uploadedCount: 47,
        remainingFiles: 3,
        maxFiles: 50,
        message: 'Осталось мест для загрузки: 3',
      },
      'Лимит исчерпан',
    );
    assert.equal(partial.nextRemaining, 3);
    assert.equal(partial.isQuotaExhausted, false);
    assert.equal(partial.nextInfo.remainingFiles, 3);
    assert.equal(partial.nextInfo.uploadedCount, 47);
    assert.equal(partial.nextInfo.maxFiles, 50);
    assert.equal(partial.errorMessage, 'Осталось мест для загрузки: 3');

    // Fully exhausted quota (remainingFiles === 0)
    const full = dropHelpers.resolveDropConflictState(
      prevInfo,
      {
        uploadedCount: 50,
        remainingFiles: 0,
        maxFiles: 50,
        message: 'Лимит загрузок по этой ссылке исчерпан',
      },
      'Fallback quota reached',
    );
    assert.equal(full.nextRemaining, 0);
    assert.equal(full.isQuotaExhausted, true);
    assert.equal(full.nextInfo.remainingFiles, 0);
    assert.equal(full.nextInfo.uploadedCount, 50);
    assert.equal(full.errorMessage, 'Лимит загрузок по этой ссылке исчерпан');

    // Graceful fallback when 409 body lacks quota fields
    const empty409 = dropHelpers.resolveDropConflictState(
      prevInfo,
      null,
      'Fallback quota reached',
    );
    assert.equal(empty409.nextRemaining, 0);
    assert.equal(empty409.isQuotaExhausted, true);
    assert.equal(empty409.nextInfo.uploadedCount, 50);
    assert.equal(empty409.errorMessage, 'Fallback quota reached');
  });

  it('strictly enforces credentials: omit, zero auth hooks/redirects, BrandLogo & required i18n keys', () => {
    assert.match(dropPageSrc, /credentials:\s*'omit'/);
    assert.doesNotMatch(dropPageSrc, /credentials:\s*'include'/);
    assert.doesNotMatch(dropPageSrc, /useCheckSession/);
    assert.doesNotMatch(dropPageSrc, /useCsrfFetch/);
    assert.doesNotMatch(dropPageSrc, /XMLHttpRequest/);
    assert.doesNotMatch(dropPageSrc, /\/login/);

    assert.match(dropPageSrc, /<BrandLogo\s+size=\{34\}/);
    assert.match(dropPageSrc, /image\/\*,\.heic,\.heif/);
    assert.match(dropPageSrc, /MAX_GUEST_NAME_LEN\s*=\s*40/);
    assert.match(dropPageSrc, /drop\.pageTitle/);
    assert.match(dropPageSrc, /drop\.pageSubtitle/);
    assert.match(dropPageSrc, /drop\.guestNameLabel/);
    assert.match(dropPageSrc, /drop\.guestNamePlaceholder/);
    assert.match(dropPageSrc, /drop\.remainingQuota/);
    assert.match(dropPageSrc, /drop\.dropzoneHint/);
    assert.match(dropPageSrc, /drop\.dropzoneSub/);
    assert.match(dropPageSrc, /drop\.uploadBtn/);
    assert.match(dropPageSrc, /drop\.uploading/);
    assert.match(dropPageSrc, /drop\.successTitle/);
    assert.match(dropPageSrc, /drop\.successBody/);
    assert.match(dropPageSrc, /drop\.uploadMore/);
    assert.match(dropPageSrc, /drop\.quotaReached/);
    assert.match(dropPageSrc, /drop\.invalidOrExpired/);
    assert.match(dropPageSrc, /drop\.expiresLabel/);
    assert.match(dropPageSrc, /drop\.privacyFooter/);
  });
});

describe('CSS safety & LF invariants for all Memories & Drop files', () => {
  const cssEntries = [
    ['OnThisDayModal.module.css', onThisDayCss],
    ['RandomMemoryModal.module.css', randomMemoryCss],
    ['YearReviewModal.module.css', yearReviewCss],
    ['DropUploadPage.module.css', dropPageCss],
  ];

  it('uses strictly px (NEVER rem), ZERO backdrop-filter, and pairs animations with prefers-reduced-motion', () => {
    for (const [name, css] of cssEntries) {
      assert.doesNotMatch(
        css,
        /\d(?:\.\d+)?rem\b/i,
        `${name} must never use rem units (root font-size is 32px)`,
      );
      assert.doesNotMatch(
        css,
        /backdrop-filter/i,
        `${name} must never use backdrop-filter`,
      );
      assert.match(
        css,
        /@media\s*\(prefers-reduced-motion:\s*reduce\)/,
        `${name} must include prefers-reduced-motion media query`,
      );
    }
  });

  it('uses pure LF line endings across all owned files', () => {
    const ownedFiles = [
      'src/utils/memoriesPrefs.js',
      'src/components/Memories/OnThisDayModal.jsx',
      'src/components/Memories/OnThisDayModal.module.css',
      'src/components/Memories/RandomMemoryModal.jsx',
      'src/components/Memories/RandomMemoryModal.module.css',
      'src/components/Memories/YearReviewModal.jsx',
      'src/components/Memories/YearReviewModal.module.css',
      'src/pages/Drop/DropUploadPage.jsx',
      'src/pages/Drop/DropUploadPage.module.css',
      'test/memoriesAndDrop.test.mjs',
    ];
    for (const rel of ownedFiles) {
      const content = readFrontend(rel);
      assert.equal(
        content.includes('\r'),
        false,
        `${rel} must use pure LF (\\n) line endings`,
      );
    }
  });
});
