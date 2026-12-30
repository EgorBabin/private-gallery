import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { formatBytes, formatNumber } from '../src/i18n/index.js';
import ruDict from '../src/i18n/ru.js';
import enDict from '../src/i18n/en.js';
import { formatLongDateTime } from '../src/utils/formatTime.js';
import {
  formatDuration,
  sanitizeDisplayName,
  sanitizeDisplayText,
} from '../src/utils/imageFormats.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_ROOT = path.resolve(__dirname, '..');

const LIGHTBOX_JSX_PATH = path.join(
  FRONTEND_ROOT,
  'src/components/Lightbox/Lightbox.jsx',
);
const LIGHTBOX_CSS_PATH = path.join(
  FRONTEND_ROOT,
  'src/components/Lightbox/Lightbox.module.css',
);
const SHARE_MODAL_JSX_PATH = path.join(
  FRONTEND_ROOT,
  'src/components/ShareModal/ShareModal.jsx',
);
const SHARE_MODAL_CSS_PATH = path.join(
  FRONTEND_ROOT,
  'src/components/ShareModal/ShareModal.module.css',
);
const GALLERY_VIEW_JSX_PATH = path.join(
  FRONTEND_ROOT,
  'src/pages/Gallery/GalleryView.jsx',
);
const GALLERY_VIEW_CSS_PATH = path.join(
  FRONTEND_ROOT,
  'src/pages/Gallery/GalleryView.module.css',
);
const SHARE_VIEW_JSX_PATH = path.join(
  FRONTEND_ROOT,
  'src/pages/Share/ShareView.jsx',
);
const SHARE_VIEW_CSS_PATH = path.join(
  FRONTEND_ROOT,
  'src/pages/Share/ShareView.module.css',
);

const lightboxSource = fs.readFileSync(LIGHTBOX_JSX_PATH, 'utf8');
const lightboxCss = fs.readFileSync(LIGHTBOX_CSS_PATH, 'utf8');
const shareModalSource = fs.readFileSync(SHARE_MODAL_JSX_PATH, 'utf8');
const shareModalCss = fs.readFileSync(SHARE_MODAL_CSS_PATH, 'utf8');
const galleryViewSource = fs.readFileSync(GALLERY_VIEW_JSX_PATH, 'utf8');
const galleryViewCss = fs.readFileSync(GALLERY_VIEW_CSS_PATH, 'utf8');
const shareViewSource = fs.readFileSync(SHARE_VIEW_JSX_PATH, 'utf8');
const shareViewCss = fs.readFileSync(SHARE_VIEW_CSS_PATH, 'utf8');

function extractPureHelpers(source, exportNames, extraSandbox = {}) {
  const startMarker = '// === PURE HELPERS START ===';
  const endMarker = '// === PURE HELPERS END ===';
  const startIdx = source.indexOf(startMarker);
  const endIdx = source.indexOf(endMarker);
  assert.ok(startIdx >= 0 && endIdx > startIdx, 'PURE HELPERS markers missing');

  // Include top-level const declarations before PURE HELPERS START that pure helpers reference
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
    formatBytes,
    formatNumber,
    formatLongDateTime,
    formatDuration,
    sanitizeDisplayName,
    sanitizeDisplayText,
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

const lightboxHelpers = extractPureHelpers(lightboxSource, [
  'urlOf',
  'buildSrcSet',
  'pickBestVideo',
  'hasOriginalVideo',
  'isMeaningfulFilename',
  'isValidUploadedAt',
  'resolveMediaFormat',
  'isInlineViewableOriginal',
  'resolveHdViewSource',
  'getDownloadHref',
  'buildInfoRows',
  'shouldHandleEdgeTap',
  'getEdgeTapLayout',
  'shouldAllowSwiperTouchMove',
  'paintAmbientCanvas',
]);

const shareModalHelpers = extractPureHelpers(shareModalSource, [
  'MAX_SELECTED_SHARE_ITEMS',
  'TTL_OPTIONS',
  'MAX_VIEWS_OPTIONS',
  'buildPrivateShareUrl',
  'normalizeShareRow',
  'toggleSelectedKey',
  'selectAllItemKeys',
  'clearSelectedKeys',
  'buildCreateSharePayload',
  'formatShareScopeBadge',
  'formatShareViewsMeta',
]);

const galleryViewHelpers = extractPureHelpers(galleryViewSource, [
  'normalizeMediaFilter',
  'filterMediaItems',
  'shouldShowMediaFilter',
  'extractDeepLinkItemKey',
  'findItemIndexByKey',
  'buildRouteWithSearch',
]);

function makeStubTranslator(dict) {
  return (key, params = {}) => {
    const raw = dict[key] ?? key;
    return raw.replace(/\{([a-zA-Z0-9_]+)\}/g, (full, name) =>
      name in params ? String(params[name]) : full,
    );
  };
}

const RU_T = makeStubTranslator({
  'lightbox.infoType': 'Тип',
  'lightbox.infoTypePhoto': 'Фото',
  'lightbox.infoTypeVideo': 'Видео',
  'lightbox.metaResolution': 'Разрешение',
  'lightbox.metaDuration': 'Длительность',
  'lightbox.metaSize': 'Размер',
  'lightbox.metaTakenAt': 'Дата съёмки',
  'lightbox.infoUploadedAt': 'Загружено',
  'lightbox.infoUploader': 'Загрузил',
  'lightbox.metaCamera': 'Камера',
  'lightbox.infoAlbum': 'Альбом',
  'lightbox.infoPosition': 'В альбоме',
  'lightbox.infoPositionValue': '{current} из {total}',
  'lightbox.metaFile': 'Файл',
  'shareModal.scopeBadgeAll': 'Весь альбом',
  'shareModal.scopeBadgeSingle': '1 файл',
  'shareModal.scopeBadgeSelected': '{count} файлов',
  'shareModal.viewsCount': 'просмотров: {count}',
  'shareModal.viewsWithLimit': '{views} / {max}',
});

const EN_T = makeStubTranslator({
  'lightbox.infoType': 'Type',
  'lightbox.infoTypePhoto': 'Photo',
  'lightbox.infoTypeVideo': 'Video',
  'lightbox.metaResolution': 'Resolution',
  'lightbox.metaDuration': 'Duration',
  'lightbox.metaSize': 'Size',
  'lightbox.metaTakenAt': 'Taken',
  'lightbox.infoUploadedAt': 'Uploaded',
  'lightbox.infoUploader': 'Uploaded by',
  'lightbox.metaCamera': 'Camera',
  'lightbox.infoAlbum': 'Album',
  'lightbox.infoPosition': 'Position',
  'lightbox.infoPositionValue': '{current} of {total}',
  'lightbox.metaFile': 'File',
  'shareModal.scopeBadgeAll': 'Whole album',
  'shareModal.scopeBadgeSingle': '1 item',
  'shareModal.scopeBadgeSelected': '{count} items',
  'shareModal.viewsCount': 'views: {count}',
  'shareModal.viewsWithLimit': '{views} / {max}',
});

describe('Lightbox buildInfoRows — rich metadata, fallbacks & privacy', () => {
  it('renders rich photo metadata and omits raw sequential numeric filenames', () => {
    const item = {
      key: 'preview/2025/summer/12.webp',
      name: '12.webp',
      width: 4032,
      height: 3024,
      fileSize: 4_500_000,
      takenAt: '2025-07-15T12:30:00Z',
      cameraModel: 'Apple iPhone 16 Pro',
      isVideo: false,
    };
    const meta = {
      originalFormat: 'JPEG',
      uploadedAt: '2025-07-16T09:15:00Z',
      uploaderName: 'Vasily',
      original: {
        key: 'original_photo/2025/summer/12.jpg',
        url: 'https://s3/12.jpg',
      },
    };

    const rows = lightboxHelpers.buildInfoRows(item, meta, RU_T, 'ru', {
      isShareMode: false,
      albumTitle: 'Лето в Сочи',
      index: 11,
      totalCount: 48,
    });
    const byKey = Object.fromEntries(rows.map((r) => [r.key, r.value]));

    assert.equal(byKey.type, 'Фото · JPEG');
    assert.equal(byKey.resolution, '4032 × 3024');
    assert.ok(byKey.size.includes('МБ'));
    assert.ok(byKey.takenAt.includes('2025'));
    assert.ok(byKey.uploadedAt.includes('2025'));
    assert.equal(byKey.uploader, 'Vasily');
    assert.equal(byKey.camera, 'Apple iPhone 16 Pro');
    assert.equal(byKey.album, 'Лето в Сочи');
    assert.equal(byKey.position, '12 из 48');
    assert.equal(byKey.file, undefined, 'Sequential 12.webp must be omitted');
  });

  it('drops all sequential filename forms and keeps meaningful filenames', () => {
    assert.equal(lightboxHelpers.isMeaningfulFilename('12.webp'), false);
    assert.equal(lightboxHelpers.isMeaningfulFilename('01'), false);
    assert.equal(lightboxHelpers.isMeaningfulFilename('video_3.webp'), false);
    assert.equal(lightboxHelpers.isMeaningfulFilename('video_42'), false);
    assert.equal(
      lightboxHelpers.isMeaningfulFilename(
        'delete_12__deleteCreated_20260701.webp',
      ),
      false,
    );
    assert.equal(lightboxHelpers.isMeaningfulFilename(''), false);
    assert.equal(
      lightboxHelpers.isMeaningfulFilename('sunset_beach.jpg'),
      true,
    );
    assert.equal(
      lightboxHelpers.isMeaningfulFilename('IMG_2025_Paris.heic'),
      true,
    );

    const rows = lightboxHelpers.buildInfoRows(
      { key: 'preview/2025/summer/sunset.webp', name: 'sunset_beach.jpg' },
      { originalFormat: 'HEIC' },
      EN_T,
      'en',
      { isShareMode: false },
    );
    const byKey = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    assert.equal(byKey.type, 'Photo · HEIC');
    assert.equal(byKey.file, 'sunset_beach.jpg');
  });

  it('uses probed DOM dimensions & video duration as fallback and ignores 1970 epoch uploadedAt', () => {
    const videoItem = {
      key: 'preview/2025/summer/video_3.webp',
      name: 'video_3.webp',
      isVideo: true,
    };
    const videoMeta = {
      isVideo: true,
      uploadedAt: '1970-01-01T00:00:00.000Z',
      original: {
        key: 'original_video/2025/summer/3.mov',
        url: 'https://s3/3.mov',
      },
    };

    const rows = lightboxHelpers.buildInfoRows(
      videoItem,
      videoMeta,
      EN_T,
      'en',
      {
        probedMedia: { width: 1920, height: 1080, durationSec: 75.4 },
        albumTitle: 'Holiday',
        index: 0,
        totalCount: 5,
      },
    );
    const byKey = Object.fromEntries(rows.map((r) => [r.key, r.value]));

    assert.equal(byKey.type, 'Video · MOV');
    assert.equal(byKey.resolution, '1920 × 1080');
    assert.equal(byKey.duration, '1:15');
    assert.equal(byKey.uploadedAt, undefined, 'Epoch 1970 must be omitted');
    assert.equal(byKey.position, '1 of 5');
    assert.equal(byKey.file, undefined);
  });

  it('enforces guest ShareView privacy (never exposes uploaderName or uploadedAt; hides EXIF when view-only)', () => {
    const item = {
      key: 'preview/2025/summer/photo.webp',
      name: 'family_portrait.jpg',
      width: 3000,
      height: 2000,
      fileSize: 2_100_000,
      takenAt: '2025-06-01T10:00:00Z',
      cameraModel: 'Sony A7 IV',
      uploadedAt: '2025-06-02T11:00:00Z',
      uploaderName: 'AdminUser',
    };
    const meta = {
      originalFormat: 'JPEG',
      uploadedAt: '2025-06-02T11:00:00Z',
      uploaderName: 'AdminUser',
    };

    const viewOnlyRows = lightboxHelpers.buildInfoRows(item, meta, EN_T, 'en', {
      isShareMode: true,
      shareAllowDownload: false,
      albumTitle: 'Guest Album',
      index: 2,
      totalCount: 10,
    });
    const viewOnlyMap = Object.fromEntries(
      viewOnlyRows.map((r) => [r.key, r.value]),
    );
    assert.equal(viewOnlyMap.type, 'Photo · JPEG');
    assert.equal(viewOnlyMap.resolution, '3000 × 2000');
    assert.equal(viewOnlyMap.album, 'Guest Album');
    assert.equal(viewOnlyMap.position, '3 of 10');
    assert.equal(viewOnlyMap.uploader, undefined);
    assert.equal(viewOnlyMap.uploadedAt, undefined);
    assert.equal(viewOnlyMap.takenAt, undefined);
    assert.equal(viewOnlyMap.camera, undefined);
    assert.equal(viewOnlyMap.file, undefined);

    const downloadAllowedRows = lightboxHelpers.buildInfoRows(
      item,
      meta,
      EN_T,
      'en',
      {
        isShareMode: true,
        shareAllowDownload: true,
      },
    );
    const dlMap = Object.fromEntries(
      downloadAllowedRows.map((r) => [r.key, r.value]),
    );
    assert.equal(
      dlMap.uploader,
      undefined,
      'Never leak uploaderName in guest mode',
    );
    assert.equal(
      dlMap.uploadedAt,
      undefined,
      'Never leak uploadedAt in guest mode',
    );
    assert.equal(dlMap.camera, 'Sony A7 IV');
    assert.ok(dlMap.takenAt.includes('2025'));
  });
});

describe('Lightbox HD inline toggle & download logic', () => {
  it('picks inline original for web-renderable photos and screen2560 for RAW/HEIC', () => {
    const photoItem = { key: 'preview/2025/summer/1.webp', isVideo: false };

    const jpegMeta = {
      original: {
        key: 'original_photo/2025/summer/1.jpg',
        url: 'https://s3/1.jpg',
      },
      originalInlineViewable: true,
      screen2560: { url: 'https://s3/screen2560/1.webp' },
    };
    assert.deepEqual(
      lightboxHelpers.resolveHdViewSource(photoItem, jpegMeta, {
        isShareMode: false,
        isOffline: false,
      }),
      { mode: 'original', url: 'https://s3/1.jpg' },
    );

    const rawMeta = {
      original: {
        key: 'original_photo/2025/summer/1.dng',
        url: 'https://s3/1.dng',
      },
      originalInlineViewable: false,
      screen2560: { url: 'https://s3/screen2560/1.webp' },
    };
    assert.deepEqual(
      lightboxHelpers.resolveHdViewSource(photoItem, rawMeta, {
        isShareMode: false,
        isOffline: false,
      }),
      { mode: 'screen2560', url: 'https://s3/screen2560/1.webp' },
    );

    // Guest view-only never loads original even if passed
    assert.deepEqual(
      lightboxHelpers.resolveHdViewSource(photoItem, jpegMeta, {
        isShareMode: true,
        shareAllowDownload: false,
        isOffline: false,
      }),
      { mode: 'screen2560', url: 'https://s3/screen2560/1.webp' },
    );

    // Guest with download allowed can view inline JPEG original
    assert.deepEqual(
      lightboxHelpers.resolveHdViewSource(photoItem, jpegMeta, {
        isShareMode: true,
        shareAllowDownload: true,
        isOffline: false,
      }),
      { mode: 'original', url: 'https://s3/1.jpg' },
    );

    // Videos and offline return null
    assert.equal(
      lightboxHelpers.resolveHdViewSource(
        { key: 'preview/2025/summer/video_1.webp', isVideo: true },
        jpegMeta,
      ),
      null,
    );
    assert.equal(
      lightboxHelpers.resolveHdViewSource(photoItem, jpegMeta, {
        isOffline: true,
      }),
      null,
    );
  });

  it('builds safe download URLs and hides download offline or for view-only guests', () => {
    const item = { key: 'preview/2025/summer/1.webp', isVideo: false };
    const meta = {
      original: {
        key: 'original_photo/2025/summer/1.jpg',
        url: 'https://s3/1.jpg',
      },
    };

    assert.equal(
      lightboxHelpers.getDownloadHref(item, meta, { isOffline: false }),
      '/api/gallery/download?key=preview%2F2025%2Fsummer%2F1.webp',
    );
    assert.equal(
      lightboxHelpers.getDownloadHref(item, meta, { isOffline: true }),
      null,
    );
    assert.equal(
      lightboxHelpers.getDownloadHref(item, meta, {
        shareToken: 'abc123',
        shareAllowDownload: false,
      }),
      null,
    );
    assert.equal(
      lightboxHelpers.getDownloadHref(item, meta, {
        shareToken: 'abc123',
        shareAllowDownload: true,
      }),
      '/api/share/abc123/download?key=preview%2F2025%2Fsummer%2F1.webp',
    );
    assert.equal(
      lightboxHelpers.getDownloadHref(item, meta, {
        shareToken: 'abc123',
        shareAllowDownload: true,
        shareViewGrant: 'deadbeef01234567.1799000000.nonce.hmac',
      }),
      '/api/share/abc123/download?key=preview%2F2025%2Fsummer%2F1.webp&grant=deadbeef01234567.1799000000.nonce.hmac',
    );
  });
});

describe('Lightbox mobile edge-tap, pinch-zoom lock & video safety', () => {
  it('disables edge taps while zoomed, when menu is open, or at album boundaries', () => {
    assert.equal(
      lightboxHelpers.shouldHandleEdgeTap({
        direction: 'prev',
        currentIndex: 0,
        itemCount: 5,
        isZoomed: false,
      }),
      false,
    );
    assert.equal(
      lightboxHelpers.shouldHandleEdgeTap({
        direction: 'next',
        currentIndex: 4,
        itemCount: 5,
        isZoomed: false,
      }),
      false,
    );
    assert.equal(
      lightboxHelpers.shouldHandleEdgeTap({
        direction: 'next',
        currentIndex: 2,
        itemCount: 5,
        isZoomed: false,
      }),
      true,
    );
    assert.equal(
      lightboxHelpers.shouldHandleEdgeTap({
        direction: 'prev',
        currentIndex: 2,
        itemCount: 5,
        isZoomed: true,
      }),
      false,
    );
    assert.equal(
      lightboxHelpers.shouldHandleEdgeTap({
        direction: 'next',
        currentIndex: 2,
        itemCount: 5,
        isZoomed: false,
        menuOpen: true,
      }),
      false,
    );
  });

  it('restricts mobile video edge-tap width to outer peek gutter and disables layout when zoomed', () => {
    const photoLayout = lightboxHelpers.getEdgeTapLayout({
      isVideo: false,
      isZoomed: false,
      viewportWidth: 390,
    });
    const mobileVideoLayout = lightboxHelpers.getEdgeTapLayout({
      isVideo: true,
      isZoomed: false,
      viewportWidth: 390,
    });
    const tabletVideoLayout = lightboxHelpers.getEdgeTapLayout({
      isVideo: true,
      isZoomed: false,
      viewportWidth: 768,
    });
    const zoomedLayout = lightboxHelpers.getEdgeTapLayout({
      isVideo: false,
      isZoomed: true,
      viewportWidth: 390,
    });

    assert.equal(photoLayout.enabled, true);
    assert.equal(photoLayout.topOffsetPx, 64);
    assert.equal(photoLayout.maxWidthPx, 88);
    assert.equal(mobileVideoLayout.enabled, true);
    assert.equal(mobileVideoLayout.maxWidthPx, 22);
    assert.equal(tabletVideoLayout.maxWidthPx, 36);
    assert.ok(
      mobileVideoLayout.bottomOffsetPx >= 72,
      'Video edge tap zone must stay above bottom video controls',
    );
    assert.equal(zoomedLayout.enabled, false);
  });

  it('locks Swiper horizontal touchMove during multi-touch pinch and zoomed panning', () => {
    assert.equal(
      lightboxHelpers.shouldAllowSwiperTouchMove({
        multiTouchActive: false,
        zoomScale: 1,
      }),
      true,
    );
    assert.equal(
      lightboxHelpers.shouldAllowSwiperTouchMove({
        multiTouchActive: true,
        zoomScale: 1,
      }),
      false,
    );
    assert.equal(
      lightboxHelpers.shouldAllowSwiperTouchMove({
        multiTouchActive: false,
        zoomScale: 2.5,
      }),
      false,
    );
    assert.equal(
      lightboxHelpers.shouldAllowSwiperTouchMove({
        multiTouchActive: false,
        zoomScale: 1.01,
      }),
      true,
    );
  });
});

describe('ShareModal selective sharing, private URLs & limits', () => {
  it('builds private member URLs for album and single item deep-links', () => {
    assert.equal(
      shareModalHelpers.buildPrivateShareUrl(
        '2025/summer',
        null,
        'https://gallery.example.com',
      ),
      'https://gallery.example.com/2025/summer',
    );
    assert.equal(
      shareModalHelpers.buildPrivateShareUrl(
        '/2025/summer/',
        'preview/2025/summer/12.webp',
        'https://gallery.example.com/',
      ),
      'https://gallery.example.com/2025/summer?item=preview%2F2025%2Fsummer%2F12.webp',
    );
  });

  it('handles select-all, toggle, clear, and 500-item cap cleanly', () => {
    const items = [
      { key: 'preview/2025/summer/1.webp' },
      { key: 'preview/2025/summer/2.webp' },
      { key: 'preview/2025/summer/2.webp' },
      { key: 'preview/2025/summer/3.webp' },
    ];
    const all = shareModalHelpers.selectAllItemKeys(items);
    assert.equal(all.size, 3);

    const afterUnselect = shareModalHelpers.toggleSelectedKey(
      all,
      'preview/2025/summer/2.webp',
    );
    assert.equal(afterUnselect.size, 2);
    assert.equal(afterUnselect.has('preview/2025/summer/2.webp'), false);

    const afterReselect = shareModalHelpers.toggleSelectedKey(
      afterUnselect,
      'preview/2025/summer/2.webp',
    );
    assert.equal(afterReselect.size, 3);

    const cleared = shareModalHelpers.clearSelectedKeys();
    assert.equal(cleared.size, 0);

    // Enforces max cap
    const huge = Array.from({ length: 600 }, (_, i) => ({
      key: `preview/2025/summer/${i + 1}.webp`,
    }));
    const capped = shareModalHelpers.selectAllItemKeys(huge);
    assert.equal(capped.size, shareModalHelpers.MAX_SELECTED_SHARE_ITEMS);
  });

  it('builds exact POST /api/gallery/shares payloads for whole album, selective, and single-item modes', () => {
    // Whole album
    const whole = shareModalHelpers.buildCreateSharePayload({
      folderPath: '2025/summer',
      ttlHours: 168,
      label: '  Parents  ',
      allowDownload: false,
      scope: 'all',
      maxViews: null,
    });
    assert.equal(whole.errorKey, null);
    assert.deepEqual(whole.payload, {
      path: '2025/summer',
      ttlHours: 168,
      label: 'Parents',
      allowDownload: false,
      selectedItems: null,
      maxViews: null,
    });

    // Empty selective mode rejected cleanly
    const emptySelected = shareModalHelpers.buildCreateSharePayload({
      folderPath: '2025/summer',
      scope: 'selected',
      selectedKeys: new Set(),
    });
    assert.equal(emptySelected.errorKey, 'shareModal.selectAtLeastOne');
    assert.equal(emptySelected.payload, null);

    // Selective with maxViews & 1h TTL
    const selective = shareModalHelpers.buildCreateSharePayload({
      folderPath: '2025/summer',
      ttlHours: 1,
      label: '',
      allowDownload: true,
      scope: 'selected',
      selectedKeys: new Set([
        'preview/2025/summer/1.webp',
        'preview/2025/summer/4.webp',
      ]),
      maxViews: 5,
    });
    assert.equal(selective.errorKey, null);
    assert.deepEqual(selective.payload, {
      path: '2025/summer',
      ttlHours: 1,
      label: undefined,
      allowDownload: true,
      selectedItems: [
        'preview/2025/summer/1.webp',
        'preview/2025/summer/4.webp',
      ],
      maxViews: 5,
    });

    // Single-item mode locks selectedItems to 1 key even if scope === 'all'
    const single = shareModalHelpers.buildCreateSharePayload({
      folderPath: '2025/summer',
      ttlHours: 24,
      scope: 'all',
      initialSelectedKey: 'preview/2025/summer/9.webp',
      maxViews: 1,
    });
    assert.equal(single.errorKey, null);
    assert.deepEqual(single.payload.selectedItems, [
      'preview/2025/summer/9.webp',
    ]);
    assert.equal(single.payload.maxViews, 1);
  });

  it('normalizes active share rows and formats scope & view-limit badges accurately', () => {
    const wholeRow = shareModalHelpers.normalizeShareRow({
      id: 's1',
      label: 'Family',
      allowDownload: false,
      viewsCount: 4,
      maxViews: null,
      selectedCount: null,
    });
    const singleRow = shareModalHelpers.normalizeShareRow({
      id: 's2',
      allow_download: true,
      views_count: 1,
      max_views: 3,
      selected_items: ['preview/2025/summer/1.webp'],
    });
    const multiRow = shareModalHelpers.normalizeShareRow({
      id: 's3',
      viewsCount: 2,
      maxViews: 10,
      selectedCount: 7,
    });

    assert.equal(
      shareModalHelpers.formatShareScopeBadge(wholeRow, RU_T, 'ru'),
      'Весь альбом',
    );
    assert.equal(
      shareModalHelpers.formatShareScopeBadge(singleRow, RU_T, 'ru'),
      '1 файл',
    );
    assert.equal(
      shareModalHelpers.formatShareScopeBadge(multiRow, EN_T, 'en'),
      '7 items',
    );
    assert.equal(
      shareModalHelpers.formatShareViewsMeta(wholeRow, RU_T, 'ru'),
      'просмотров: 4',
    );
    assert.equal(
      shareModalHelpers.formatShareViewsMeta(singleRow, RU_T, 'ru'),
      '1 / 3',
    );
    assert.equal(
      shareModalHelpers.formatShareViewsMeta(multiRow, EN_T, 'en'),
      '2 / 10',
    );
    assert.deepEqual(
      shareModalHelpers.TTL_OPTIONS.map((o) => o.hours),
      [1, 24, 72, 168, 720],
    );
    assert.deepEqual(shareModalHelpers.MAX_VIEWS_OPTIONS, [
      null,
      1,
      3,
      5,
      10,
      25,
    ]);
  });
});

describe('GalleryView 3-way filter & deep-link helpers', () => {
  it('filters all/photo/video cleanly offline and shows filter only when both exist', () => {
    const sample = [
      { key: 'preview/2025/summer/1.webp', isVideo: false },
      { key: 'preview/2025/summer/video_2.webp', isVideo: true },
      { key: 'preview/2025/summer/3.webp', isVideo: false },
    ];

    assert.equal(galleryViewHelpers.normalizeMediaFilter('PHOTO'), 'photo');
    assert.equal(galleryViewHelpers.normalizeMediaFilter('video'), 'video');
    assert.equal(galleryViewHelpers.normalizeMediaFilter('other'), 'all');

    assert.equal(galleryViewHelpers.filterMediaItems(sample, 'all').length, 3);
    assert.deepEqual(
      galleryViewHelpers.filterMediaItems(sample, 'photo').map((i) => i.key),
      ['preview/2025/summer/1.webp', 'preview/2025/summer/3.webp'],
    );
    assert.deepEqual(
      galleryViewHelpers.filterMediaItems(sample, 'video').map((i) => i.key),
      ['preview/2025/summer/video_2.webp'],
    );

    assert.equal(
      galleryViewHelpers.shouldShowMediaFilter({
        photoCount: 5,
        videoCount: 2,
      }),
      true,
    );
    assert.equal(
      galleryViewHelpers.shouldShowMediaFilter({
        photoCount: 5,
        videoCount: 0,
      }),
      false,
    );
    assert.equal(
      galleryViewHelpers.shouldShowMediaFilter({
        photoCount: 0,
        videoCount: 3,
      }),
      false,
    );
  });

  it('parses ?item= deep-link keys, locates matching slide index, and preserves location.search', () => {
    const items = [
      { key: 'preview/2025/summer/1.webp' },
      { key: 'preview/2025/summer/12.webp' },
      { key: 'preview/2025/summer/video_3.webp' },
    ];

    const key = galleryViewHelpers.extractDeepLinkItemKey(
      '?foo=1&item=preview%2F2025%2Fsummer%2F12.webp',
    );
    assert.equal(key, 'preview/2025/summer/12.webp');
    assert.equal(galleryViewHelpers.findItemIndexByKey(items, key), 1);
    assert.equal(
      galleryViewHelpers.findItemIndexByKey(items, '2025/summer/video_3.webp'),
      2,
    );
    assert.equal(
      galleryViewHelpers.findItemIndexByKey(
        items,
        'preview/2025/summer/99.webp',
      ),
      -1,
    );
    assert.equal(
      galleryViewHelpers.buildRouteWithSearch(
        '/2025/summer',
        '?item=preview%2F2025%2Fsummer%2F12.webp',
      ),
      '/2025/summer?item=preview%2F2025%2Fsummer%2F12.webp',
    );
  });
});

describe('CSS & UX contract guards (zero rem, mobile pinch zoom, no blank-tab download)', () => {
  it('uses strictly px (zero rem) across all Lightbox, ShareModal, GalleryView, and ShareView CSS', () => {
    for (const [label, css] of [
      ['Lightbox.module.css', lightboxCss],
      ['ShareModal.module.css', shareModalCss],
      ['GalleryView.module.css', galleryViewCss],
      ['ShareView.module.css', shareViewCss],
    ]) {
      assert.equal(
        /\d\s*rem\b/i.test(css),
        false,
        `${label} must not use rem units`,
      );
    }
  });

  it('enforces Lightbox pinch-zoom isolation, capture multi-touch lock, video gutter narrowing, no counter pill, and clean download', () => {
    assert.match(lightboxCss, /touch-action:\s*none\s*!important/);
    assert.match(lightboxCss, /pointer-events:\s*none/);
    assert.equal(lightboxCss.includes('.counter'), false);
    assert.equal(
      lightboxCss.includes('width: 36px;\n    min-width: 36px;'),
      false,
    );

    // Narrow outer-peek-gutter video edge tap rules MUST come after coarse-pointer base rule
    const coarseIdx = lightboxCss.indexOf(
      '@media (hover: none) and (pointer: coarse)',
    );
    const videoNarrow899Idx = lightboxCss.indexOf('@media (max-width: 899px)');
    const videoNarrow599Idx = lightboxCss.indexOf('@media (max-width: 599px)');
    assert.ok(coarseIdx >= 0 && videoNarrow899Idx > coarseIdx);
    assert.ok(videoNarrow599Idx > videoNarrow899Idx);
    assert.match(lightboxCss, /\.navEdgePrev\.navEdgeVideo/);
    assert.match(lightboxCss, /clamp\(16px,\s*5vw,\s*22px\)/);
    assert.match(lightboxCss, /clamp\(22px,\s*6vw,\s*36px\)/);

    assert.match(
      lightboxSource,
      /addEventListener\('touchstart',\s*handleCaptureTouchStart,\s*\{\s*capture:\s*true/,
    );
    assert.match(
      lightboxSource,
      /addEventListener\('touchend',\s*handleCaptureTouchEndOrCancel,\s*\{\s*capture:\s*true/,
    );
    assert.match(
      lightboxSource,
      /addEventListener\('touchmove'[\s\S]*?passive:\s*false/,
    );
    assert.match(
      lightboxSource,
      /addEventListener\('gesturestart'[\s\S]*?passive:\s*false/,
    );
    assert.match(
      lightboxSource,
      /addEventListener\('wheel'[\s\S]*?passive:\s*false/,
    );
    assert.match(lightboxSource, /multiTouchActiveRef/);
    assert.match(lightboxSource, /hdActiveKeyRef/);
    assert.equal(lightboxSource.includes('target="_blank"'), false);
    assert.equal(lightboxSource.includes('styles.counter'), false);
  });

  it('wires viewGrant header/query across ShareView & Lightbox and sets prefetch=1 on ShareModal picker', () => {
    assert.match(shareViewSource, /data\.viewGrant/);
    assert.match(shareViewSource, /'X-Share-Grant'/);
    assert.match(shareViewSource, /shareViewGrant=\{shareViewGrant\}/);
    assert.equal(shareViewSource.includes("credentials: 'include'"), false);

    assert.match(lightboxSource, /'X-Share-Grant'/);
    assert.match(lightboxSource, /shareViewGrant\s*=\s*''/);
    assert.match(shareModalSource, /prefetch:\s*'1'/);
  });

  it('removes raw accent-color checkbox override in ShareModal and keeps z-index above Lightbox', () => {
    assert.equal(shareModalCss.includes('accent-color'), false);
    assert.match(shareModalCss, /z-index:\s*10020/);
  });

  it('removes duplicate local offline pills in GalleryView and preserves location.search in both views', () => {
    assert.equal(galleryViewSource.includes('styles.offlinePill'), false);
    assert.equal(galleryViewSource.includes('staleCacheError'), false);
    assert.match(galleryViewSource, /useGalleryScale/);
    assert.match(galleryViewSource, /useOnlineStatus/);
    assert.match(galleryViewSource, /pg:network-restored/);
    assert.match(shareViewSource, /useGalleryScale/);
    assert.match(shareViewSource, /useOnlineStatus/);
    assert.match(shareViewSource, /location\.search/);
  });

  it('uses only valid ru.js/en.js i18n keys and pure LF line endings across all owned files', () => {
    const ownedFiles = [
      ['Lightbox.jsx', lightboxSource],
      ['Lightbox.module.css', lightboxCss],
      ['ShareModal.jsx', shareModalSource],
      ['ShareModal.module.css', shareModalCss],
      ['GalleryView.jsx', galleryViewSource],
      ['GalleryView.module.css', galleryViewCss],
      ['ShareView.jsx', shareViewSource],
      ['ShareView.module.css', shareViewCss],
      [
        'lightboxAndShare.test.mjs',
        fs.readFileSync(
          path.join(FRONTEND_ROOT, 'test/lightboxAndShare.test.mjs'),
          'utf8',
        ),
      ],
    ];
    for (const [label, content] of ownedFiles) {
      assert.equal(
        content.includes('\r'),
        false,
        `${label} must use pure LF (no CR)`,
      );
    }

    const jsxFiles = [
      ['Lightbox.jsx', lightboxSource],
      ['ShareModal.jsx', shareModalSource],
      ['GalleryView.jsx', galleryViewSource],
      ['ShareView.jsx', shareViewSource],
    ];
    const keyRe = /\b(?:t|tRef\.current)\(\s*'([a-zA-Z0-9_.]+)'/g;
    const pluralRe = /\btp\(\s*'([a-zA-Z0-9_.]+)'/g;
    const labelKeyRe = /\b(?:labelKey|errorKey):\s*'([a-zA-Z0-9_.]+)'/g;

    for (const [label, src] of jsxFiles) {
      for (const re of [keyRe, labelKeyRe]) {
        re.lastIndex = 0;
        let match;
        while ((match = re.exec(src)) !== null) {
          const key = match[1];
          assert.ok(
            key in ruDict,
            `Missing i18n key '${key}' in ru.js (${label})`,
          );
          assert.ok(
            key in enDict,
            `Missing i18n key '${key}' in en.js (${label})`,
          );
        }
      }
      pluralRe.lastIndex = 0;
      let match;
      while ((match = pluralRe.exec(src)) !== null) {
        const base = match[1];
        assert.ok(
          `${base}_one` in ruDict && `${base}_other` in ruDict,
          `Missing plural i18n key '${base}' in ru.js (${label})`,
        );
        assert.ok(
          `${base}_one` in enDict && `${base}_other` in enDict,
          `Missing plural i18n key '${base}' in en.js (${label})`,
        );
      }
    }
  });

  it('Lightbox Ambilight backdrop uses 24x24 micro-pyramid canvas without CSS blur or getImageData', () => {
    const { paintAmbientCanvas } = lightboxHelpers;

    assert.equal(paintAmbientCanvas(null, null, null), false);
    assert.equal(
      paintAmbientCanvas({}, {}, { naturalWidth: 0, naturalHeight: 400 }),
      false,
    );

    const drawCalls = [];
    let getImageDataCalled = false;
    const makeMockCanvas = (name) => {
      const ctx = {
        imageSmoothingEnabled: false,
        imageSmoothingQuality: 'low',
        globalCompositeOperation: 'source-over',
        globalAlpha: 1,
        drawImage(src, x, y, w, h) {
          drawCalls.push({
            target: name,
            srcName: src.__name || 'img',
            w,
            h,
            op: this.globalCompositeOperation,
            alpha: this.globalAlpha,
          });
        },
        getImageData() {
          getImageDataCalled = true;
          throw new Error('must never call getImageData (CORS-safe)');
        },
      };
      return {
        __name: name,
        width: 0,
        height: 0,
        getContext(type, opts) {
          assert.equal(type, '2d');
          assert.deepEqual(opts, { alpha: false });
          return ctx;
        },
      };
    };

    const displayCanvas = makeMockCanvas('display');
    const scratchCanvas = makeMockCanvas('scratch');
    const ok = paintAmbientCanvas(displayCanvas, scratchCanvas, {
      __name: 'previewImg',
      naturalWidth: 400,
      naturalHeight: 300,
    });

    assert.equal(ok, true);
    assert.equal(getImageDataCalled, false);
    assert.equal(scratchCanvas.width, 6);
    assert.equal(scratchCanvas.height, 6);
    assert.equal(displayCanvas.width, 24);
    assert.equal(displayCanvas.height, 24);
    assert.equal(drawCalls.length, 5);
    assert.deepEqual(drawCalls[0], {
      target: 'scratch',
      srcName: 'previewImg',
      w: 6,
      h: 6,
      op: 'source-over',
      alpha: 1,
    });
    assert.deepEqual(drawCalls[4], {
      target: 'display',
      srcName: 'display',
      w: 24,
      h: 24,
      op: 'soft-light',
      alpha: 0.32,
    });

    // Verify CSS strictly avoids expensive full-screen GPU blur / backdrop-filter
    assert.equal(/filter\s*:\s*blur\(/i.test(lightboxCss), false);
    assert.equal(
      /^\s*backdrop-filter\s*:/im.test(lightboxCss),
      false,
      'Lightbox CSS must not use backdrop-filter',
    );
    assert.match(
      lightboxCss,
      /\.ambientBackdrop\s*\{[\s\S]*pointer-events:\s*none;/,
    );
    assert.match(
      lightboxCss,
      /\.ambientBackdrop\s*\{[^}]*isolation:\s*isolate;/,
    );
    assert.match(lightboxCss, /\.ambientBackdrop\s*\{[^}]*z-index:\s*0;/);
    assert.doesNotMatch(
      lightboxCss,
      /\.ambientBackdrop\s*\{[^}]*contain:\s*strict;/,
      'ambientBackdrop must not use contain: strict (breaks mobile WebKit/Blink z-order)',
    );
    assert.match(
      lightboxCss,
      /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.ambientCanvas\s*\{[\s\S]*transition:\s*none;/,
    );
    assert.match(
      lightboxSource,
      /<LightboxAmbientBackdrop[\s\S]*previewSrc=\{currentItemPreviewSrc\}/,
    );
  });
});
