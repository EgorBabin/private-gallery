import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ru from '../src/i18n/ru.js';
import en from '../src/i18n/en.js';
import { formatNumber } from '../src/i18n/index.js';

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

function createMockTranslator(dict = {}) {
  const t = (key, params) => {
    const tpl = dict[key];
    if (!tpl) return key;
    if (!params) return tpl;
    return tpl.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name) =>
      Object.prototype.hasOwnProperty.call(params, name)
        ? String(params[name])
        : match,
    );
  };
  const tp = (baseKey, count, params) => {
    const merged = { count, ...(params || {}) };
    return t(`${baseKey}_other`, merged);
  };
  return { t, tp };
}

describe('GalleryList — clean icon counts, a11y, scale & offline helpers', () => {
  const LS_CARDS_OFFLINE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
  const helpers = loadTestableHelpers(
    'src/pages/Gallery/GalleryList.jsx',
    [
      'extractCardCounts',
      'buildCardCountsAria',
      'computeGallerySummaryCounts',
      'isCardsCacheFresh',
      'shouldEvictCoverOnError',
    ],
    { LS_CARDS_OFFLINE_MAX_AGE_MS },
  );

  it('extractCardCounts splits photos and videos accurately and handles empty/negative inputs', () => {
    assert.deepEqual(
      helpers.extractCardCounts({ year: 2025, imageCount: 15, videoCount: 3 }),
      { year: '2025', total: 15, photos: 12, videos: 3, isEmpty: false },
    );
    assert.deepEqual(
      helpers.extractCardCounts({ year: 2026, imageCount: 4, videoCount: 0 }),
      { year: '2026', total: 4, photos: 4, videos: 0, isEmpty: false },
    );
    assert.deepEqual(
      helpers.extractCardCounts({ year: 2024, imageCount: 2, videoCount: 5 }),
      { year: '2024', total: 2, photos: 0, videos: 5, isEmpty: false },
    );
    assert.deepEqual(
      helpers.extractCardCounts({ year: 2023, imageCount: 0, videoCount: 0 }),
      { year: '2023', total: 0, photos: 0, videos: 0, isEmpty: true },
    );
    assert.deepEqual(helpers.extractCardCounts({}), {
      year: '',
      total: 0,
      photos: 0,
      videos: 0,
      isEmpty: true,
    });
  });

  it('buildCardCountsAria generates descriptive screen-reader labels for photo, video, and empty cards', () => {
    const { t, tp } = createMockTranslator({
      'gallery.photoCountAria': 'Фото: {count}',
      'gallery.videoCountAria': 'Видео: {count}',
      'gallery.emptyAlbumShort': 'Пусто',
      'common.empty': 'Пусто',
    });

    assert.equal(
      helpers.buildCardCountsAria(
        { year: 2025, imageCount: 15, videoCount: 3 },
        { lang: 'ru', t, tp },
      ),
      '2025 · Фото: 12 · Видео: 3',
    );
    assert.equal(
      helpers.buildCardCountsAria(
        { year: 2025, imageCount: 8, videoCount: 0 },
        { lang: 'ru', t, tp },
      ),
      '2025 · Фото: 8',
    );
    assert.equal(
      helpers.buildCardCountsAria(
        { year: 2024, imageCount: 0, videoCount: 0 },
        { lang: 'ru', t, tp },
      ),
      '2024 · Пусто',
    );
  });

  it('computeGallerySummaryCounts aggregates albums, photos, and videos cleanly', () => {
    assert.equal(helpers.computeGallerySummaryCounts(null, 0), null);
    assert.deepEqual(
      helpers.computeGallerySummaryCounts(
        [
          { imageCount: 20, videoCount: 2 },
          { imageCount: 10, videoCount: 1 },
        ],
        3,
      ),
      { albums: 2, photos: 27, videos: 3 },
    );
  });

  it('offline catalog cache lasts 14 days (not 50 min) and never evicts cover offline', () => {
    const now = Date.parse('2026-12-20T12:00:00Z');
    const twoHoursAgo = now - 2 * 60 * 60 * 1000;
    const tenDaysAgo = now - 10 * 24 * 60 * 60 * 1000;
    const fifteenDaysAgo = now - 15 * 24 * 60 * 60 * 1000;

    assert.equal(helpers.isCardsCacheFresh(twoHoursAgo, now), true);
    assert.equal(helpers.isCardsCacheFresh(tenDaysAgo, now), true);
    assert.equal(helpers.isCardsCacheFresh(fifteenDaysAgo, now), false);
    assert.equal(helpers.isCardsCacheFresh(0, now), false);

    assert.equal(helpers.shouldEvictCoverOnError(false), false);
    assert.equal(helpers.shouldEvictCoverOnError(true), true);
    assert.equal(helpers.shouldEvictCoverOnError(undefined), true);
  });

  it('wires useGalleryScale, useOnlineStatus, pg:network-restored, and removes redundant local offline pill', () => {
    const jsx = readFrontendFile('src/pages/Gallery/GalleryList.jsx');
    const css = readFrontendFile('src/pages/Gallery/GalleryList.module.css');

    assert.match(jsx, /useGalleryScale/);
    assert.match(jsx, /data-scale=\{scale\}/);
    assert.match(jsx, /useOnlineStatus/);
    assert.match(jsx, /pg:network-restored/);
    assert.match(jsx, /CARDS_FETCH_TIMEOUT_MS\s*=\s*8000/);
    assert.doesNotMatch(jsx, /LS_THUMBNAILS_MAX_AGE_MS/);
    assert.doesNotMatch(jsx, /offlinePill/);
    assert.doesNotMatch(jsx, /WifiOff/);
    assert.match(jsx, /to="\/stats"/);

    assert.match(css, /\.grid\[data-scale='compact'\]/);
    assert.match(css, /\.grid\[data-scale='large'\]/);
    assert.match(css, /minmax\(210px,\s*1fr\)/);
    assert.match(css, /height:\s*184px/);
    assert.match(css, /height:\s*276px/);
  });
});

describe('GalleryEdit — album DnD reorder payload, rollback & admin reconcile helpers', () => {
  const helpers = loadTestableHelpers('src/pages/Gallery/GalleryEdit.jsx', [
    'moveArrayItem',
    'resolveAlbumDragIndices',
    'applyOptimisticAlbumOrder',
    'buildAlbumReorderPayload',
    'mergeServerReorderedCards',
    'parseReconcileStatusPayload',
  ]);

  const sampleCards = [
    {
      id: 101,
      path: '2026/summer',
      title: 'Summer',
      sortOrder: 30,
      thumbnailUrl: 'https://s3.example/1.webp',
    },
    {
      id: 102,
      path: '2025/winter',
      title: 'Winter',
      sortOrder: 20,
      thumbnailUrl: 'https://s3.example/2.webp',
    },
    {
      id: 103,
      path: '2024/autumn',
      title: 'Autumn',
      sortOrder: 10,
      thumbnailUrl: 'https://s3.example/3.webp',
    },
  ];

  it('resolveAlbumDragIndices handles @dnd-kit/react@0.3.2 source.index quirk and standard target.id drops', () => {
    // @dnd-kit/react@0.3.2 quirk: target.id === source.id, source.index carries destination
    assert.deepEqual(
      helpers.resolveAlbumDragIndices(
        sampleCards,
        { id: '101', index: 2 },
        { id: '101' },
      ),
      { fromIndex: 0, toIndex: 2 },
    );

    // Fallback to target.id when source.index unchanged
    assert.deepEqual(
      helpers.resolveAlbumDragIndices(
        sampleCards,
        { id: '103', index: 2 },
        { id: '101' },
      ),
      { fromIndex: 2, toIndex: 0 },
    );

    // No-op when dropped in same position or unknown id
    assert.equal(
      helpers.resolveAlbumDragIndices(
        sampleCards,
        { id: '102', index: 1 },
        { id: '102' },
      ),
      null,
    );
    assert.equal(
      helpers.resolveAlbumDragIndices(
        sampleCards,
        { id: '999', index: 0 },
        { id: '101' },
      ),
      null,
    );
  });

  it('applyOptimisticAlbumOrder constructs PUT reorder payload and preserves snapshot immutability for rollback', () => {
    const beforeSnapshot = sampleCards.map((c) => ({ ...c }));
    const { nextCards, order } = helpers.applyOptimisticAlbumOrder(
      sampleCards,
      2,
      0,
    );

    // Payload order matches top-to-bottom order
    assert.deepEqual(order, [103, 101, 102]);
    assert.deepEqual(helpers.buildAlbumReorderPayload(nextCards), {
      order: [103, 101, 102],
    });

    // Descending sortOrder guarantees sortedCards stays in exact new order without flicker
    assert.deepEqual(
      nextCards.map((c) => c.sortOrder),
      [3, 2, 1],
    );

    // Original snapshot untouched -> clean rollback on server error
    assert.deepEqual(sampleCards, beforeSnapshot);
  });

  it('mergeServerReorderedCards keeps already-signed thumbnails if server omits thumbnailUrl', () => {
    const merged = helpers.mergeServerReorderedCards(sampleCards, [
      { id: 103, path: '2024/autumn', sortOrder: 3, thumbnailUrl: null },
      { id: 101, path: '2026/summer', sortOrder: 2 },
      {
        id: 102,
        path: '2025/winter',
        sortOrder: 1,
        thumbnailUrl: 'https://s3.example/fresh-2.webp',
      },
    ]);
    assert.equal(merged[0].thumbnailUrl, 'https://s3.example/3.webp');
    assert.equal(merged[1].thumbnailUrl, 'https://s3.example/1.webp');
    assert.equal(merged[2].thumbnailUrl, 'https://s3.example/fresh-2.webp');
  });

  it('parseReconcileStatusPayload distinguishes sendSuccess wrapper status from nested job status', () => {
    // sendSuccess wraps { status: 'success', job: { status: 'running', ... } }
    assert.deepEqual(
      helpers.parseReconcileStatusPayload({
        status: 'success',
        job: { status: 'running', processed: 4, total: 12, created: 2 },
      }),
      {
        status: 'running',
        total: 12,
        processed: 4,
        created: 2,
        errorCount: 0,
        error: '',
      },
    );

    // Direct status object
    assert.deepEqual(
      helpers.parseReconcileStatusPayload({
        status: 'done',
        processed: 12,
        total: 12,
        created: 5,
        errorCount: 0,
      }),
      {
        status: 'done',
        total: 12,
        processed: 12,
        created: 5,
        errorCount: 0,
        error: '',
      },
    );
  });

  it('removes sortOrder inputs & move buttons, uses DragDropProvider/handleRef, and gates reconcile strictly on isAdmin', () => {
    const jsx = readFrontendFile('src/pages/Gallery/GalleryEdit.jsx');

    assert.doesNotMatch(jsx, /CornerLeftUp/);
    assert.doesNotMatch(jsx, /CornerRightDown/);
    assert.doesNotMatch(jsx, /handleMoveCard/);
    assert.doesNotMatch(jsx, /type="number"/);
    assert.match(jsx, /\/api\/gallery\/cards-admin\/reorder/);
    assert.match(jsx, /handleRef/);
    assert.match(jsx, /edit\.dragAlbumAria/);
    assert.match(
      jsx,
      /if\s*\(\s*dragDisabled\s*\|\|\s*isDragSource\s*\|\|\s*event\.defaultPrevented\s*\)/,
    );
    assert.match(jsx, /ArrowUp/);
    assert.match(jsx, /ArrowDown/);
    assert.match(jsx, /\/api\/gallery\/reconcile-status/);
    assert.match(jsx, /\/api\/gallery\/reconcile-active/);
    assert.match(jsx, /isAdmin\s*&&/);
    assert.match(jsx, /edit\.reconcileConflict/);
  });
});

describe('AdminNav, Logs checkbox alignment & Admin Control Panel', () => {
  const helpers = loadTestableHelpers('src/pages/Admin/Control.jsx', [
    'extractFolderPathFromPreviewKey',
    'normalizeControlOverview',
    'computeControlSummary',
    'groupTrashItemsByFolder',
    'chunkKeys',
    'formatShareScopeText',
    'formatShareViewsText',
  ]);

  it('normalizeControlOverview and computeControlSummary handle full, partial, and empty payloads safely', () => {
    const full = helpers.normalizeControlOverview({
      pendingDeletions: {
        items: [
          { key: 'preview/2026/a/delete_1__deleteAt_20270101.webp' },
          { key: 'preview/2026/a/delete_2__deleteAt_20270101.webp' },
        ],
        isTruncated: true,
      },
      activeShares: [{ id: 's1' }],
      uploadTokens: [{ id: 't1' }, { id: 't2' }, { id: 't3' }],
      backups: {
        config: {
          enabled: true,
          prefix: '_backups/db',
          intervalHours: 24,
          retentionCount: 14,
          encrypted: true,
        },
        items: [{ name: 'gallery-2026-12-29_000000.sql.gz.enc' }],
        activeJob: { id: 7 },
      },
    });

    assert.deepEqual(helpers.computeControlSummary(full), {
      trashCount: 2,
      trashTruncated: true,
      sharesCount: 1,
      tokensCount: 3,
      backupsCount: 1,
      backupEnabled: true,
      backupRunning: true,
      hasAttention: true,
    });

    assert.deepEqual(helpers.computeControlSummary(null), {
      trashCount: 0,
      trashTruncated: false,
      sharesCount: 0,
      tokensCount: 0,
      backupsCount: 0,
      backupEnabled: false,
      backupRunning: false,
      hasAttention: false,
    });
  });

  it('groupTrashItemsByFolder groups selected items per album and falls back to preview key path', () => {
    const items = [
      {
        key: 'preview/2026/summer/delete_1__deleteAt_20270101.webp',
        folderPath: '2026/summer',
      },
      {
        key: 'preview/2026/summer/delete_2__deleteAt_20270101.webp',
        folderPath: '',
      },
      {
        key: 'preview/2025/winter/delete_3__deleteAt_20270101.webp',
      },
      {
        key: 'preview/2025/winter/delete_4__deleteAt_20270101.webp',
      },
    ];
    const selected = new Set([items[0].key, items[1].key, items[2].key]);
    const grouped = helpers.groupTrashItemsByFolder(items, selected);

    assert.equal(grouped.size, 2);
    assert.equal(grouped.get('2026/summer').length, 2);
    assert.equal(grouped.get('2025/winter').length, 1);
    assert.equal(
      helpers.extractFolderPathFromPreviewKey(
        'preview/2025/winter/delete_3__deleteAt_20270101.webp',
      ),
      '2025/winter',
    );
  });

  it('chunkKeys splits large purge selections into batches <= 50', () => {
    const keys = Array.from({ length: 105 }, (_, idx) => `k-${idx}`);
    const chunks = helpers.chunkKeys(keys, 50);
    assert.equal(chunks.length, 3);
    assert.equal(chunks[0].length, 50);
    assert.equal(chunks[1].length, 50);
    assert.equal(chunks[2].length, 5);
  });

  it('formatShareScopeText and formatShareViewsText render scope and view limit badges accurately', () => {
    const { t } = createMockTranslator({
      'shareModal.scopeBadgeAll': 'Весь альбом',
      'shareModal.scopeBadgeSingle': '1 фото',
      'shareModal.scopeBadgeSelected': '{count} файлов',
      'shareModal.viewsWithLimit': '{views} / {max}',
      'shareModal.viewsCount': 'просмотров: {count}',
    });

    assert.equal(
      helpers.formatShareScopeText({ selectedCount: null }, t),
      'Весь альбом',
    );
    assert.equal(
      helpers.formatShareScopeText({ selectedCount: 1 }, t),
      '1 фото',
    );
    assert.equal(
      helpers.formatShareScopeText({ selectedCount: 7 }, t),
      '7 файлов',
    );

    assert.equal(
      helpers.formatShareViewsText(
        { viewsCount: 2, maxViews: 5 },
        { lang: 'ru', t },
      ),
      '2 / 5',
    );
    assert.equal(
      helpers.formatShareViewsText(
        { viewsCount: 14, maxViews: null },
        { lang: 'ru', t },
      ),
      'просмотров: 14',
    );
  });

  it('AdminNav adds /admin/control tab and Logs aligns onlyFailures checkbox properly', () => {
    const navJsx = readFrontendFile('src/pages/Admin/AdminNav.jsx');
    const logsJsx = readFrontendFile('src/pages/Admin/Logs.jsx');
    const logsCss = readFrontendFile('src/pages/Admin/Logs.module.css');
    const controlJsx = readFrontendFile('src/pages/Admin/Control.jsx');

    assert.match(navJsx, /\/admin\/control/);
    assert.match(navJsx, /adminControl\.navLabel/);
    assert.match(logsJsx, /Logs\.module\.css/);
    assert.match(logsCss, /display:\s*inline-flex/);
    assert.match(logsCss, /align-items:\s*center/);
    assert.match(logsCss, /gap:\s*8px/);
    assert.match(logsCss, /cursor:\s*pointer/);

    assert.match(controlJsx, /export default function AdminControl/);
    assert.match(controlJsx, /\/api\/admin\/control-overview/);
    assert.match(controlJsx, /\/api\/admin\/media-purge/);
    assert.match(controlJsx, /\/api\/admin\/upload-tokens/);
    assert.match(controlJsx, /\/api\/admin\/backups/);
    assert.doesNotMatch(
      controlJsx,
      /disabled=\{backupBusy\s*\|\|\s*!backups\?\.config\?\.enabled/,
    );
    assert.match(controlJsx, /disabled=\{backupBusy\s*\|\|\s*!isOnline\}/);
  });
});

describe('FamilyStats — zero-PII sanitization, activity sorting & contribution bars', () => {
  const helpers = loadTestableHelpers('src/pages/Stats/FamilyStats.jsx', [
    'toSafeInt',
    'toSafeIso',
    'normalizeAlbumPath',
    'buildAlbumRoutePath',
    'sanitizeFamilyStatsData',
    'sortMembersByActivity',
    'buildContributionRows',
    'getMemberInitial',
    'getAvatarToneIndex',
  ]);

  it('sanitizeFamilyStatsData strictly strips all PII fields from members and totals', () => {
    const sanitized = helpers.sanitizeFamilyStatsData({
      totals: {
        albums: 5,
        photos: 120,
        videos: 8,
        totalMedia: 128,
        membersCount: 2,
        onlineCount: 1,
        secretInternalField: 'should-not-pass',
      },
      members: [
        {
          id: 1,
          username: 'Мария',
          role: 'editor',
          online: true,
          lastSeenAt: '2026-12-29T08:00:00Z',
          lastLoginAt: '2026-12-29T07:00:00Z',
          uploadedPhotos: 80,
          uploadedVideos: 4,
          uploadedTotal: 84,
          // Injected PII that must NEVER survive sanitization:
          email: ['maria@example.com'],
          ip: '203.0.113.42',
          lastLoginIp: '198.51.100.10',
          device: 'iPhone 16 Pro',
          lastLoginDevice: 'Safari iOS',
          telegramId: '123456789',
          telegramID: '123456789',
          activeSessions: 3,
          pushDevices: 2,
          uploadTokens: [{ id: 'secret' }],
        },
      ],
      recentAlbums: [
        {
          folderPath: '/2026/summer/',
          title: 'Лето 2026',
          year: 2026,
          photoCount: 30,
          videoCount: 2,
          lastUploadAt: '2026-12-28T18:30:00Z',
          lastUploaderName: 'Мария',
          uploaderEmail: 'maria@example.com',
        },
        {
          folderPath: '',
          title: 'Invalid empty path',
        },
      ],
    });

    assert.equal(sanitized.members.length, 1);
    const member = sanitized.members[0];
    assert.deepEqual(Object.keys(member).sort(), [
      'id',
      'lastLoginAt',
      'lastSeenAt',
      'online',
      'uploadedPhotos',
      'uploadedTotal',
      'uploadedVideos',
      'username',
    ]);
    for (const forbidden of [
      'email',
      'ip',
      'lastLoginIp',
      'device',
      'lastLoginDevice',
      'telegramId',
      'telegramID',
      'activeSessions',
      'pushDevices',
      'uploadTokens',
    ]) {
      assert.equal(
        forbidden in member,
        false,
        `PII field leaked: ${forbidden}`,
      );
    }

    assert.equal(sanitized.recentAlbums.length, 1);
    assert.equal(sanitized.recentAlbums[0].folderPath, '2026/summer');
    assert.equal('uploaderEmail' in sanitized.recentAlbums[0], false);
    assert.equal(
      helpers.buildAlbumRoutePath(sanitized.recentAlbums[0].folderPath),
      '/2026/summer',
    );
  });

  it('sortMembersByActivity puts online members first, then most recently seen', () => {
    const sorted = helpers.sortMembersByActivity([
      {
        id: 1,
        username: 'Борис',
        online: false,
        lastSeenAt: '2026-12-28T10:00:00Z',
      },
      {
        id: 2,
        username: 'Анна',
        online: false,
        lastSeenAt: '2026-12-29T05:00:00Z',
      },
      {
        id: 3,
        username: 'Вера',
        online: true,
        lastSeenAt: '2026-12-27T01:00:00Z',
      },
      { id: 4, username: 'Глеб', online: false, lastSeenAt: null },
    ]);
    assert.deepEqual(
      sorted.map((m) => m.username),
      ['Вера', 'Анна', 'Борис', 'Глеб'],
    );
  });

  it('buildContributionRows ranks top uploaders and keeps small non-zero bars visible', () => {
    const rows = helpers.buildContributionRows([
      {
        id: 1,
        username: 'Zero',
        uploadedPhotos: 0,
        uploadedVideos: 0,
        uploadedTotal: 0,
      },
      {
        id: 2,
        username: 'One',
        uploadedPhotos: 1,
        uploadedVideos: 0,
        uploadedTotal: 1,
      },
      {
        id: 3,
        username: 'Top',
        uploadedPhotos: 90,
        uploadedVideos: 10,
        uploadedTotal: 100,
      },
    ]);
    assert.deepEqual(
      rows.map((r) => r.username),
      ['Top', 'One', 'Zero'],
    );
    assert.equal(rows[0].fillPct, 100);
    assert.ok(rows[1].fillPct >= 6, 'Small non-zero bar stays visible');
    assert.equal(rows[2].fillPct, 0);
  });

  it('extracts initials cleanly and contains zero PII references in JSX', () => {
    assert.equal(helpers.getMemberInitial('василий'), 'В');
    assert.equal(helpers.getMemberInitial('Alice'), 'A');
    assert.equal(helpers.getMemberInitial('   '), '?');
    const tone = helpers.getAvatarToneIndex('Alice');
    assert.ok(tone >= 0 && tone < 5);

    const jsx = readFrontendFile('src/pages/Stats/FamilyStats.jsx');
    const codeOnly = jsx
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '');
    assert.match(codeOnly, /export default function FamilyStats/);
    assert.match(codeOnly, /\/api\/gallery\/stats/);
    assert.match(codeOnly, /tRef\.current\('familyStats\.errorLoad'\)/);
    assert.match(codeOnly, /\},\s*\[\s*nav\s*\]\s*,?\s*\);/);
    assert.doesNotMatch(
      codeOnly,
      /lastLoginIp|lastLoginDevice|telegramId|activeSessions|pushDevices/,
    );
    assert.doesNotMatch(codeOnly, /\.email\b/);
  });
});

describe('Strict CSS px-only & pure LF formatting invariants across all owned files', () => {
  const OWNED_CSS_FILES = [
    'src/pages/Gallery/GalleryList.module.css',
    'src/pages/Gallery/GalleryEdit.module.css',
    'src/pages/Admin/AdminNav.module.css',
    'src/pages/Admin/Logs.module.css',
    'src/pages/Admin/Control.module.css',
    'src/pages/Stats/FamilyStats.module.css',
  ];

  const OWNED_ALL_FILES = [
    ...OWNED_CSS_FILES,
    'src/pages/Gallery/GalleryList.jsx',
    'src/pages/Gallery/GalleryEdit.jsx',
    'src/pages/Admin/AdminNav.jsx',
    'src/pages/Admin/Logs.jsx',
    'src/pages/Admin/Control.jsx',
    'src/pages/Stats/FamilyStats.jsx',
    'test/galleryAdminStats.test.mjs',
  ];

  it('uses zero rem units in CSS (root font-size is 32px)', () => {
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

  it('uses pure LF line endings (zero CRLF) across all owned files', () => {
    for (const rel of OWNED_ALL_FILES) {
      const content = readFrontendFile(rel);
      assert.equal(
        content.includes('\r\n'),
        false,
        `Found CRLF line endings in ${rel}`,
      );
    }
  });

  it('references only valid existing i18n keys present in both ru.js and en.js', () => {
    const jsxFiles = [
      'src/pages/Gallery/GalleryList.jsx',
      'src/pages/Gallery/GalleryEdit.jsx',
      'src/pages/Admin/AdminNav.jsx',
      'src/pages/Admin/Logs.jsx',
      'src/pages/Admin/Control.jsx',
      'src/pages/Stats/FamilyStats.jsx',
    ];
    const singleKeyRe =
      /(?:\bt|\btRef\.current)\(\s*'([a-zA-Z0-9_.-]+)'|labelKey:\s*'([a-zA-Z0-9_.-]+)'/g;
    const pluralKeyRe = /\btp\(\s*'([a-zA-Z0-9_.-]+)'/g;

    for (const rel of jsxFiles) {
      const src = readFrontendFile(rel);
      let match;
      while ((match = singleKeyRe.exec(src)) !== null) {
        const key = match[1] || match[2];
        assert.ok(
          key in ru,
          `Missing i18n key '${key}' in ru.js (from ${rel})`,
        );
        assert.ok(
          key in en,
          `Missing i18n key '${key}' in en.js (from ${rel})`,
        );
      }
      while ((match = pluralKeyRe.exec(src)) !== null) {
        const baseKey = match[1];
        assert.ok(
          `${baseKey}_one` in ru || `${baseKey}_other` in ru || baseKey in ru,
          `Missing plural i18n key '${baseKey}' in ru.js (from ${rel})`,
        );
        assert.ok(
          `${baseKey}_one` in en || `${baseKey}_other` in en || baseKey in en,
          `Missing plural i18n key '${baseKey}' in en.js (from ${rel})`,
        );
      }
    }
  });
});
