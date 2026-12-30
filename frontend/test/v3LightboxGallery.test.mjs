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

function makeStubTranslator(dict) {
  return (key, params = {}) => {
    const raw = dict[key] ?? key;
    return raw.replace(/\{([a-zA-Z0-9_]+)\}/g, (full, name) =>
      name in params ? String(params[name]) : full,
    );
  };
}

const lightboxSource = readFrontendFile('src/components/Lightbox/Lightbox.jsx');
const lightboxCss = readFrontendFile(
  'src/components/Lightbox/Lightbox.module.css',
);
const shareModalSource = readFrontendFile(
  'src/components/ShareModal/ShareModal.jsx',
);
const shareModalCss = readFrontendFile(
  'src/components/ShareModal/ShareModal.module.css',
);
const galleryListSource = readFrontendFile('src/pages/Gallery/GalleryList.jsx');
const galleryListCss = readFrontendFile(
  'src/pages/Gallery/GalleryList.module.css',
);
const galleryViewSource = readFrontendFile('src/pages/Gallery/GalleryView.jsx');
const galleryViewCss = readFrontendFile(
  'src/pages/Gallery/GalleryView.module.css',
);
const shareViewSource = readFrontendFile('src/pages/Share/ShareView.jsx');
const shareViewCss = readFrontendFile('src/pages/Share/ShareView.module.css');
const galleryEditSource = readFrontendFile('src/pages/Gallery/GalleryEdit.jsx');
const useDialogA11ySource = readFrontendFile('src/components/useDialogA11y.js');

const lightboxHelpers = loadPureHelpers(
  'src/components/Lightbox/Lightbox.jsx',
  [
    'buildSrcSet',
    'buildHighResSrcSet',
    'resolveHighResScreenUrl',
    'computePhotoStageAspect',
    'normalizeCaptionText',
    'resolveItemViewsCount',
    'resolveItemCaption',
    'resolveItemEffectiveLocation',
    'buildInfoRows',
  ],
);

const shareModalHelpers = loadPureHelpers(
  'src/components/ShareModal/ShareModal.jsx',
  [
    'DROP_TTL_OPTIONS',
    'DROP_MAX_FILES_OPTIONS',
    'normalizeShareRow',
    'normalizeDropRow',
    'canRevokeLink',
    'buildCreateDropPayload',
    'buildDropShareUrl',
  ],
);

const galleryListHelpers = loadTestableHelpers(
  'src/pages/Gallery/GalleryList.jsx',
  [
    'getCardStaggerDelayMs',
    'formatOnThisDayChipLabel',
    'shouldShowYearReviewChip',
    'buildOnThisDayUrl',
    'resolveCardCoverSrc',
  ],
  { LS_CARDS_OFFLINE_MAX_AGE_MS: 14 * 24 * 60 * 60 * 1000 },
);

const galleryViewHelpers = loadPureHelpers(
  'src/pages/Gallery/GalleryView.jsx',
  ['patchGalleryItemFields', 'buildAlbumSubtitleText'],
);

describe('V3 Lightbox — Zero-jump progressive preview & smooth open/close animations', () => {
  it('buildHighResSrcSet omits 400w while keeping legacy buildSrcSet intact', () => {
    const meta = {
      screen1280: { url: 'https://s3.example/1280.webp' },
      screen1920: { url: 'https://s3.example/1920.webp' },
      screen2560: { url: 'https://s3.example/2560.webp' },
    };

    const legacy = lightboxHelpers.buildSrcSet(
      'https://s3.example/400.webp',
      meta,
    );
    assert.ok(legacy.includes('400w'));

    const highRes = lightboxHelpers.buildHighResSrcSet(meta);
    assert.equal(highRes.includes('400w'), false);
    assert.equal(
      highRes,
      'https://s3.example/1280.webp 1280w, https://s3.example/1920.webp 1920w, https://s3.example/2560.webp 2560w',
    );

    assert.equal(
      lightboxHelpers.buildHighResSrcSet({
        screen1280: { url: 'https://s3.example/1280.webp' },
      }),
      undefined,
    );
    assert.equal(
      lightboxHelpers.resolveHighResScreenUrl({
        screen1920: { url: 'https://s3.example/1920.webp' },
      }),
      'https://s3.example/1920.webp',
    );
  });

  it('computePhotoStageAspect resolves aspect from item, meta, or probed dims and returns null when unknown', () => {
    assert.deepEqual(
      lightboxHelpers.computePhotoStageAspect(
        { width: 4000, height: 3000 },
        null,
        null,
      ),
      { width: 4000, height: 3000, aspect: 4000 / 3000 },
    );
    assert.deepEqual(
      lightboxHelpers.computePhotoStageAspect(
        {},
        { width: 1080, height: 1920 },
        null,
      ),
      { width: 1080, height: 1920, aspect: 1080 / 1920 },
    );
    assert.deepEqual(
      lightboxHelpers.computePhotoStageAspect({}, null, {
        width: 1600,
        height: 1200,
      }),
      { width: 1600, height: 1200, aspect: 1600 / 1200 },
    );
    assert.equal(
      lightboxHelpers.computePhotoStageAspect({ width: 0, height: 0 }, null),
      null,
    );
  });

  it('wires locked-aspect photoStage, 2-layer progressive decode, and smooth open/close keyframes', () => {
    assert.match(lightboxSource, /swiper-zoom-target/);
    assert.match(lightboxSource, /styles\.photoStage/);
    assert.match(lightboxSource, /styles\.photoStageAuto/);
    assert.match(lightboxSource, /'--photo-aspect'/);
    assert.match(lightboxSource, /buildHighResSrcSet/);
    assert.match(lightboxSource, /el\.decode/);
    assert.match(lightboxSource, /PREVIEW_BLUR_STYLE/);
    assert.match(lightboxSource, /const\s+showBlurredBase\s*=\s*!previewOnly;/);
    assert.match(lightboxSource, /LIGHTBOX_CLOSE_ANIM_MS\s*=\s*170/);
    assert.match(lightboxSource, /safeClose\(\{\s*immediate:\s*true\s*\}\)/);
    assert.match(lightboxSource, /styles\.overlayClosing/);

    assert.match(lightboxCss, /@keyframes\s+lightbox-overlay-in/);
    assert.match(lightboxCss, /@keyframes\s+lightbox-overlay-out/);
    assert.match(lightboxCss, /@keyframes\s+lightbox-container-in/);
    assert.match(lightboxCss, /@keyframes\s+lightbox-container-out/);
    assert.match(lightboxCss, /scale\(0\.92\)/);
    assert.match(lightboxCss, /scale\(0\.93\)/);
    assert.match(
      lightboxCss,
      /220ms\s+cubic-bezier\(0\.22,\s*1,\s*0\.36,\s*1\)/,
    );
    assert.match(lightboxCss, /170ms\s+cubic-bezier\(0\.4,\s*0,\s*1,\s*1\)/);
    assert.match(
      lightboxCss,
      /var\(--photo-max-h\)\s*\*\s*var\(--photo-aspect/,
    );
    assert.match(lightboxCss, /scale\(1\.03\)/);
    assert.match(lightboxCss, /transition:\s*opacity\s+220ms\s+ease/);
    assert.match(
      lightboxCss,
      /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.overlayClosing[\s\S]*animation:\s*none/,
    );
  });
});

describe('V3 Lightbox — Views counter & Photo captions with strict guest privacy', () => {
  const stubT = makeStubTranslator({
    'lightbox.infoType': 'Тип',
    'lightbox.infoTypePhoto': 'Фото',
    'lightbox.infoTypeVideo': 'Видео',
    'lightbox.viewsLabel': 'Просмотры',
    'lightbox.infoUploader': 'Добавил',
  });

  it('resolveItemViewsCount computes monotonic non-negative max across override, meta, and item', () => {
    assert.equal(
      lightboxHelpers.resolveItemViewsCount(
        { viewsCount: 4 },
        { viewsCount: 3 },
        5,
      ),
      5,
    );
    assert.equal(
      lightboxHelpers.resolveItemViewsCount({ viewsCount: 7 }, null, null),
      7,
    );
    assert.equal(
      lightboxHelpers.resolveItemViewsCount({ viewsCount: -2 }, {}, null),
      0,
    );
  });

  it('normalizeCaptionText and resolveItemCaption sanitize, cap at 300 chars, support clearing, and hide in guest share mode', () => {
    assert.equal(
      lightboxHelpers.normalizeCaptionText('  Привет\u0007\nмир \t!  '),
      'Привет мир !',
    );
    assert.equal(
      lightboxHelpers.normalizeCaptionText('Я'.repeat(350)).length,
      300,
    );

    const item = { caption: 'Закат в Которе' };
    const meta = { caption: 'Обновлённая подпись' };

    assert.equal(
      lightboxHelpers.resolveItemCaption(item, meta, { isShareMode: false }),
      'Обновлённая подпись',
    );
    assert.equal(
      lightboxHelpers.resolveItemCaption(item, meta, {
        isShareMode: false,
        captionOverride: '',
      }),
      '',
    );
    assert.equal(
      lightboxHelpers.resolveItemCaption(item, meta, { isShareMode: true }),
      '',
    );
  });

  it('buildInfoRows includes views row in authenticated mode when > 0 and NEVER in guest share mode', () => {
    const authRows = lightboxHelpers.buildInfoRows(
      { key: 'preview/2026/a/1.webp', viewsCount: 12 },
      {},
      stubT,
      'ru',
      { isShareMode: false },
    );
    assert.equal(authRows.find((r) => r.key === 'views')?.value, '12');

    const zeroRows = lightboxHelpers.buildInfoRows(
      { key: 'preview/2026/a/1.webp', viewsCount: 0 },
      {},
      stubT,
      'ru',
      { isShareMode: false },
    );
    assert.equal(
      zeroRows.some((r) => r.key === 'views'),
      false,
    );

    for (const shareAllowDownload of [false, true]) {
      const shareRows = lightboxHelpers.buildInfoRows(
        { key: 'preview/2026/a/1.webp', viewsCount: 42 },
        { viewsCount: 42 },
        stubT,
        'ru',
        { isShareMode: true, shareAllowDownload },
      );
      assert.equal(
        shareRows.some((r) => r.key === 'views'),
        false,
      );
    }
  });

  it('wires 600ms POST /api/gallery/media-view, all-roles PUT /api/gallery/media-caption, and bottom caption pill', () => {
    assert.match(lightboxSource, /\/api\/gallery\/media-view/);
    assert.match(lightboxSource, /MEDIA_VIEW_DELAY_MS\s*=\s*600/);
    assert.match(lightboxSource, /onMediaViewed\?\.\(targetKey,\s*nextCount\)/);
    assert.match(lightboxSource, /\/api\/gallery\/media-caption/);
    assert.match(
      lightboxSource,
      /onCaptionSaved\?\.\(targetKey,\s*savedCaption \|\| null,\s*savedBy\)/,
    );
    assert.match(
      lightboxSource,
      /const\s+effectivePauseKeyboard\s*=\s*pauseKeyboard\s*\|\|\s*mapModalOpen\s*\|\|\s*captionEditorOpen/,
    );
    assert.match(lightboxSource, /lightbox\.captionAddAction/);
    assert.match(lightboxSource, /lightbox\.captionEditAction/);
    assert.match(lightboxSource, /lightbox\.captionCharsLeft/);
    assert.match(lightboxSource, /styles\.viewsPill/);
    assert.match(lightboxSource, /styles\.captionBarVideo/);
    assert.match(lightboxCss, /\.viewsPill\s*\{[\s\S]*?opacity:\s*0\.85;/);
    assert.match(lightboxCss, /bottom:\s*calc\(76px \+ var\(--safe-bottom\)\)/);
    assert.match(lightboxCss, /text-overflow:\s*ellipsis/);
    assert.match(lightboxCss, /max-height:\s*140px/);
  });
});

describe('V3 ShareModal — Drop-Link tab & entrance animations', () => {
  it('exposes exact TTL & maxFiles chips and normalizes drop rows & payloads cleanly', () => {
    assert.deepEqual(
      shareModalHelpers.DROP_TTL_OPTIONS.map((o) => o.hours),
      [24, 72, 168, 720],
    );
    assert.deepEqual(
      shareModalHelpers.DROP_MAX_FILES_OPTIONS,
      [15, 30, 50, 100],
    );

    const normalized = shareModalHelpers.normalizeDropRow({
      id: 'd-1',
      folder_path: '2026/wedding',
      label: '  От гостей  ',
      max_files: 50,
      uploaded_count: 12,
      expires_at: '2026-12-31T23:59:59Z',
      created_by: 'admin',
    });
    assert.deepEqual(normalized, {
      id: 'd-1',
      folderPath: '2026/wedding',
      label: 'От гостей',
      maxFiles: 50,
      uploadedCount: 12,
      remainingFiles: 38,
      expiresAt: '2026-12-31T23:59:59Z',
      createdBy: 'admin',
      createdByUserId: null,
      createdAt: null,
    });

    assert.deepEqual(
      shareModalHelpers.buildCreateDropPayload({
        folderPath: '2026/wedding',
        ttlHours: 72,
        maxFiles: 30,
        label: '  Друзья  ',
      }),
      {
        path: '2026/wedding',
        ttlHours: 72,
        maxFiles: 30,
        label: 'Друзья',
      },
    );

    assert.equal(
      shareModalHelpers.buildDropShareUrl(
        '/drop/abcDEF123',
        'https://gallery.example.com/',
      ),
      'https://gallery.example.com/drop/abcDEF123',
    );
    assert.equal(
      shareModalHelpers.buildDropShareUrl(
        'tok999',
        'https://gallery.example.com',
      ),
      'https://gallery.example.com/drop/tok999',
    );
  });

  it('wires 2-tab guest switcher (album mode only), /api/gallery/drops endpoints, and 180ms modal animations', () => {
    assert.match(shareModalSource, /\/api\/gallery\/drops/);
    assert.match(shareModalSource, /role="tablist"/);
    assert.match(shareModalSource, /drop\.tabViewLink/);
    assert.match(shareModalSource, /drop\.tabDropLink/);
    assert.match(shareModalSource, /drop\.maxFilesOption/);
    assert.match(shareModalSource, /drop\.progressBadge/);
    assert.match(shareModalSource, /drop\.revokeBtn/);
    assert.match(shareModalCss, /@keyframes\s+share-backdrop-in/);
    assert.match(shareModalCss, /@keyframes\s+share-modal-in/);
    assert.match(
      shareModalCss,
      /@media\s*\(prefers-reduced-motion:\s*reduce\)/,
    );
  });
});

describe('V3 GalleryList — BrandLogo, Manage Albums, Memories chips & staggered card animations', () => {
  it('caps card entrance stagger delay at 240ms and gates Memories/YearReview chips accurately', () => {
    assert.equal(galleryListHelpers.getCardStaggerDelayMs(0), 0);
    assert.equal(galleryListHelpers.getCardStaggerDelayMs(3), 90);
    assert.equal(galleryListHelpers.getCardStaggerDelayMs(8), 240);
    assert.equal(galleryListHelpers.getCardStaggerDelayMs(25), 240);

    const t = makeStubTranslator({
      'memories.onThisDayChip': '{years} г. назад · {count}',
      'memories.onThisDayChipMulti': 'В этот день · {count}',
    });
    assert.equal(
      galleryListHelpers.formatOnThisDayChipLabel(
        { total: 0, groups: [] },
        { t, lang: 'ru' },
      ),
      '',
    );
    assert.equal(
      galleryListHelpers.formatOnThisDayChipLabel(
        { total: 5, groups: [{ year: 2024, yearsAgo: 2, items: [] }] },
        { t, lang: 'ru' },
      ),
      '2 г. назад · 5',
    );
    assert.equal(
      galleryListHelpers.formatOnThisDayChipLabel(
        {
          total: 9,
          groups: [
            { year: 2025, yearsAgo: 1, items: [] },
            { year: 2023, yearsAgo: 3, items: [] },
          ],
        },
        { t, lang: 'ru' },
      ),
      'В этот день · 9',
    );

    assert.equal(
      galleryListHelpers.shouldShowYearReviewChip({
        isOnline: true,
        isSeason: true,
        dismissed: false,
        totalMedia: 3,
      }),
      true,
    );
    assert.equal(
      galleryListHelpers.shouldShowYearReviewChip({
        isOnline: true,
        isSeason: true,
        dismissed: false,
        totalMedia: 2,
      }),
      false,
    );
    assert.equal(
      galleryListHelpers.shouldShowYearReviewChip({
        isOnline: true,
        isSeason: false,
        dismissed: false,
        totalMedia: 50,
      }),
      false,
    );
    assert.equal(
      galleryListHelpers.shouldShowYearReviewChip({
        isOnline: true,
        isSeason: true,
        dismissed: true,
        totalMedia: 50,
      }),
      false,
    );
  });

  it('uses BrandLogo button, Link to /edit (removing QuickNewAlbumModal), Memories chips & GPU card animations', () => {
    assert.match(
      galleryListSource,
      /import BrandLogo from '@\/components\/BrandLogo\/BrandLogo'/,
    );
    assert.match(
      galleryListSource,
      /<BrandLogo\s+size=\{28\}\s+reeling=\{logoReeling\}\s+loading=\{refreshing\}\s*\/>/,
    );
    assert.match(galleryListSource, /nav\.refreshHomeAria/);
    assert.match(galleryListSource, /to="\/edit"/);
    assert.match(galleryListSource, /nav\.manageAlbums/);
    assert.equal(galleryListSource.includes('QuickNewAlbumModal'), false);
    assert.equal(
      galleryListHelpers.buildOnThisDayUrl(new Date(2026, 0, 5, 0, 15, 0)),
      '/api/gallery/memories/on-this-day?month=1&day=5',
    );
    assert.equal(
      galleryListHelpers.buildOnThisDayUrl(new Date(2026, 11, 29, 23, 45, 0)),
      '/api/gallery/memories/on-this-day?month=12&day=29',
    );
    assert.match(galleryListSource, /fetch\(buildOnThisDayUrl\(now\)/);
    assert.match(galleryListSource, /\/api\/gallery\/memories\/on-this-day/);
    assert.match(galleryListSource, /useOnThisDayEnabled/);
    assert.match(galleryListSource, /OnThisDayModal/);
    assert.match(galleryListSource, /YearReviewModal/);
    assert.match(galleryListSource, /memories\.yearReviewChip/);
    assert.match(galleryListCss, /@keyframes\s+card-enter/);
    assert.match(galleryListCss, /\.card:active[\s\S]*scale\(0\.985\)/);
    assert.equal(galleryListCss.includes('104px'), false);
  });
});

describe('V3 GalleryView & ShareView — BrandLogo, AccountMenu, tile reveal, caption/views sync & popstate exit', () => {
  it('patchGalleryItemFields updates only matching item immutably', () => {
    const list = [
      { key: 'preview/2026/a/1.webp', caption: null, viewsCount: 2 },
      { key: 'preview/2026/a/2.webp', caption: 'Hi', viewsCount: 5 },
    ];
    const same = galleryViewHelpers.patchGalleryItemFields(
      list,
      'preview/2026/a/2.webp',
      { caption: 'Hi' },
    );
    assert.equal(same, list);

    const updated = galleryViewHelpers.patchGalleryItemFields(
      list,
      'preview/2026/a/1.webp',
      { caption: 'Море', captionUpdatedBy: 'alice' },
    );
    assert.notEqual(updated, list);
    assert.equal(updated[0].caption, 'Море');
    assert.equal(updated[0].captionUpdatedBy, 'alice');
    assert.equal(updated[1], list[1]);
  });

  it('GalleryView includes BrandLogo, AccountMenu, caption/views sync, popstate exit & trimmed dock padding', () => {
    assert.match(
      galleryViewSource,
      /import BrandLogo from '@\/components\/BrandLogo\/BrandLogo'/,
    );
    assert.match(
      galleryViewSource,
      /import AccountMenu from '@\/components\/AccountMenu\/AccountMenu'/,
    );
    assert.match(
      galleryViewSource,
      /<BrandLogo\s+size=\{22\}\s+decorative\s*\/>/,
    );
    assert.match(galleryViewSource, /<AccountMenu\s*\/>/);
    assert.match(galleryViewSource, /onCaptionSaved=\{handleCaptionSaved\}/);
    assert.match(galleryViewSource, /onMediaViewed=\{handleMediaViewed\}/);
    assert.match(
      galleryViewSource,
      /onSlideIndexChange=\{handleLightboxSlideIndexChange\}/,
    );
    assert.match(galleryViewSource, /a\.caption/);
    assert.match(galleryViewSource, /a\.viewsCount/);
    assert.match(galleryViewSource, /exiting=\{isPopstateExiting\}/);
    assert.equal(
      (galleryViewSource.match(/<Lightbox\b/g) || []).length,
      1,
      'GalleryView must keep a single <Lightbox> JSX node across active and popstate-exiting states',
    );
    assert.match(
      galleryViewSource,
      /nav\(`\/edit\/\$\{prefixKey\}\?upload=1`\)/,
      'GalleryView + Add and drag-drop must redirect directly to /edit/:year/:category?upload=1',
    );
    assert.equal(galleryViewSource.includes('QuickUploadDrawer'), false);

    assert.match(galleryViewCss, /220ms\s+ease/);
    assert.match(galleryViewCss, /\.item:active[\s\S]*scale\(0\.985\)/);
    assert.equal(galleryViewCss.includes('104px'), false);
  });

  it('ShareView includes decorative BrandLogo, smooth tile reveal, popstate exit & strict zero-auth privacy', () => {
    assert.match(
      shareViewSource,
      /import BrandLogo from '@\/components\/BrandLogo\/BrandLogo'/,
    );
    assert.match(
      shareViewSource,
      /<BrandLogo\s+size=\{24\}\s+decorative\s*\/>/,
    );
    assert.match(shareViewSource, /exiting=\{isPopstateExiting\}/);
    assert.equal(
      (shareViewSource.match(/<Lightbox\b/g) || []).length,
      1,
      'ShareView must keep a single <Lightbox> JSX node across active and popstate-exiting states',
    );
    assert.match(
      shareViewSource,
      /onSlideIndexChange=\{handleLightboxSlideIndexChange\}/,
    );
    assert.equal(shareViewSource.includes('AccountMenu'), false);
    assert.equal(shareViewSource.includes("credentials: 'include'"), false);

    assert.match(shareViewCss, /220ms\s+ease/);
    assert.match(shareViewCss, /\.item:active[\s\S]*scale\(0\.985\)/);
  });
});

describe('V3 Audit Regression Guards — Lightbox, ShareModal, GalleryList, GalleryEdit, GalleryView, ShareView & useDialogA11y', () => {
  it('guards Lightbox currentItemPreviewSrc with isShareMode to avoid SW 403 on /share/:token', () => {
    assert.match(
      lightboxSource,
      /const\s+currentItemPreviewSrc\s*=\s*useMemo\(\(\)\s*=>\s*\{[\s\S]*?return\s+isShareMode\s*\?\s*currentItem\.url\s*\|\|\s*''\s*:\s*resolvePreviewSrc\(currentItem\)\s*\|\|\s*currentItem\.url\s*\|\|\s*'';\s*\},\s*\[currentItem,\s*isShareMode\]\);/,
    );
  });

  it('suppresses exact GPS coordinates and location info row in Lightbox when albumMap.enabled === false', () => {
    const itemWithGps = {
      key: 'preview/2026/trip/1.webp',
      latitude: 42.42466,
      longitude: 18.77123,
    };
    const metaWithGps = {
      latitude: 42.42471,
      longitude: 18.77129,
    };
    const disabledAlbumMap = {
      enabled: false,
      lat: 42.43,
      lon: 18.77,
      label: 'Kotor',
    };
    const enabledAlbumMap = {
      enabled: true,
      lat: 42.43,
      lon: 18.77,
      label: 'Kotor',
    };

    assert.equal(
      lightboxHelpers.resolveItemEffectiveLocation(itemWithGps, metaWithGps, {
        isShareMode: false,
        albumMap: disabledAlbumMap,
      }),
      null,
    );

    const stubT = makeStubTranslator({
      'lightbox.infoType': 'Type',
      'lightbox.infoTypePhoto': 'Photo',
      'map.coordinatesLabel': 'Coordinates',
    });
    const disabledRows = lightboxHelpers.buildInfoRows(
      itemWithGps,
      metaWithGps,
      stubT,
      'en',
      {
        isShareMode: false,
        albumMap: disabledAlbumMap,
      },
    );
    assert.equal(
      disabledRows.some((r) => r.key === 'location'),
      false,
    );

    // Still resolves exact GPS when map is enabled or albumMap is null
    assert.deepEqual(
      lightboxHelpers.resolveItemEffectiveLocation(itemWithGps, metaWithGps, {
        isShareMode: false,
        albumMap: enabledAlbumMap,
      }),
      {
        latitude: 42.42471,
        longitude: 18.77129,
        isAlbumFallback: false,
        label: '',
      },
    );
    assert.deepEqual(
      lightboxHelpers.resolveItemEffectiveLocation(itemWithGps, metaWithGps, {
        isShareMode: false,
        albumMap: null,
      }),
      {
        latitude: 42.42471,
        longitude: 18.77129,
        isAlbumFallback: false,
        label: '',
      },
    );
  });

  it('clears Ambilight active slot on loader.onerror and adds per-key SW proxy onError fallback in LightboxSlide', () => {
    assert.match(
      lightboxSource,
      /loader\.onerror\s*=\s*\(\)\s*=>\s*\{\s*if\s*\(!cancelled\)\s*\{\s*activeSlotRef\.current\s*=\s*-1;\s*setActiveSlot\(-1\);\s*\}\s*\};/,
    );
    assert.match(
      lightboxSource,
      /const\s+\[failedProxyPreview,\s*setFailedProxyPreview\]\s*=\s*useState\(\{/,
    );
    assert.match(
      lightboxSource,
      /failedProxyPreview\.key\s*===\s*item\.key\s*&&\s*failedProxyPreview\.src\s*===\s*rawPreviewSrc/,
    );
    assert.match(
      lightboxSource,
      /evictOfflinePreviewKey\(\s*item\.key,\s*extractPreviewEtag\(item\)/,
    );
  });

  it('ShareModal enforces owner RBAC on shares/drops revoke and uses activeMutationsRef Set without cross-aborting', () => {
    const shareByOther = shareModalHelpers.normalizeShareRow({
      id: 's-1',
      createdByUserId: 1,
    });
    const shareBySelf = shareModalHelpers.normalizeShareRow({
      id: 's-2',
      created_by_user_id: 7,
    });
    const shareLegacy = shareModalHelpers.normalizeShareRow({
      id: 's-3',
      createdByUserId: null,
    });
    const dropByOther = shareModalHelpers.normalizeDropRow({
      id: 'd-1',
      created_by_user_id: 2,
    });
    const dropBySelf = shareModalHelpers.normalizeDropRow({
      id: 'd-2',
      createdByUserId: 7,
    });

    assert.equal(shareByOther.createdByUserId, 1);
    assert.equal(shareBySelf.createdByUserId, 7);
    assert.equal(shareLegacy.createdByUserId, null);
    assert.equal(dropByOther.createdByUserId, 2);
    assert.equal(dropBySelf.createdByUserId, 7);

    // Admin can revoke any link
    for (const row of [
      shareByOther,
      shareBySelf,
      shareLegacy,
      dropByOther,
      dropBySelf,
    ]) {
      assert.equal(
        shareModalHelpers.canRevokeLink(row, {
          isAdmin: true,
          currentUserId: 99,
        }),
        true,
      );
    }

    // Editor can revoke own and legacy links, but NOT links created by another user
    assert.equal(
      shareModalHelpers.canRevokeLink(shareBySelf, {
        isAdmin: false,
        currentUserId: 7,
      }),
      true,
    );
    assert.equal(
      shareModalHelpers.canRevokeLink(dropBySelf, {
        isAdmin: false,
        currentUserId: '7',
      }),
      true,
    );
    assert.equal(
      shareModalHelpers.canRevokeLink(shareLegacy, {
        isAdmin: false,
        currentUserId: 7,
      }),
      true,
    );
    assert.equal(
      shareModalHelpers.canRevokeLink(shareByOther, {
        isAdmin: false,
        currentUserId: 7,
      }),
      false,
    );
    assert.equal(
      shareModalHelpers.canRevokeLink(dropByOther, {
        isAdmin: false,
        currentUserId: 7,
      }),
      false,
    );

    // Omitting currentUserId keeps safe default true
    assert.equal(shareModalHelpers.canRevokeLink(shareByOther, {}), true);

    // Uses activeMutationsRef Set instead of single shared mutationAbortRef
    assert.equal(shareModalSource.includes('mutationAbortRef'), false);
    assert.match(
      shareModalSource,
      /const\s+activeMutationsRef\s*=\s*useRef\(new Set\(\)\)/,
    );
    assert.match(
      shareModalSource,
      /activeMutationsRef\.current\.add\(controller\)/,
    );
    assert.match(
      shareModalSource,
      /activeMutationsRef\.current\.delete\(controller\)/,
    );
    assert.match(shareModalSource, /abortAllActiveMutations/);
    assert.match(shareModalSource, /canRevokeLink\(item,/);

    // GalleryView passes isAdmin and currentUser into ShareModal
    assert.match(
      galleryViewSource,
      /<ShareModal[\s\S]*isAdmin=\{isAdmin\}[\s\S]*currentUser=\{user\}/,
    );
  });

  it('GalleryList skips unbacked cache-only cover URLs while online and preserves offline cache covers', () => {
    let calls = 0;
    const mockResolve = (card) => {
      calls += 1;
      return card.thumbnailUrl
        ? `/__pg_preview__?k=${card.previewKey}&u=${card.thumbnailUrl}`
        : `/__pg_preview__?k=${card.previewKey}`;
    };

    const hydratedCard = {
      id: 1,
      previewKey: 'preview/2026/trip/1.webp',
      thumbnailUrl: null,
    };
    const freshCard = {
      id: 2,
      previewKey: 'preview/2026/trip/2.webp',
      thumbnailUrl: 'https://s3.example/2.webp?sig=1',
    };

    // Online + hydrated (thumbnailUrl: null) -> empty placeholder, zero SW proxy call
    assert.equal(
      galleryListHelpers.resolveCardCoverSrc(hydratedCard, {
        isOffline: false,
        resolveSrc: mockResolve,
      }),
      '',
    );
    assert.equal(calls, 0);

    // Offline + hydrated (thumbnailUrl: null) -> uses SW preview cache
    assert.equal(
      galleryListHelpers.resolveCardCoverSrc(hydratedCard, {
        isOffline: true,
        resolveSrc: mockResolve,
      }),
      '/__pg_preview__?k=preview/2026/trip/1.webp',
    );
    assert.equal(calls, 1);

    // Online + signed thumbnailUrl -> uses SW preview proxy with &u=
    assert.equal(
      galleryListHelpers.resolveCardCoverSrc(freshCard, {
        isOffline: false,
        resolveSrc: mockResolve,
      }),
      '/__pg_preview__?k=preview/2026/trip/2.webp&u=https://s3.example/2.webp?sig=1',
    );
    assert.equal(calls, 2);

    assert.match(galleryListSource, /resolveCardCoverSrc\(c,\s*\{/);
  });

  it('useDialogA11y keeps scroll locked (1 -> 2 -> 1 -> 0) and prevents focus jump across nested Lightbox modals', () => {
    class MockHTMLElement {
      constructor(name) {
        this.name = name;
        this.isConnected = true;
        this.focusCalls = 0;
        this.attrs = new Map();
      }
      focus() {
        this.focusCalls += 1;
        mockDocument.activeElement = this;
      }
      hasAttribute(attr) {
        return this.attrs.has(attr);
      }
      setAttribute(attr, val) {
        this.attrs.set(attr, String(val));
      }
      getAttribute(attr) {
        return this.attrs.get(attr) ?? null;
      }
      contains(node) {
        return node === this;
      }
      querySelectorAll() {
        return [];
      }
    }

    const overflowHistory = [];
    const bodyStyle = {
      _overflow: '',
      paddingRight: '',
      get overflow() {
        return this._overflow;
      },
      set overflow(val) {
        this._overflow = val;
        overflowHistory.push(val);
      },
    };
    const docElStyle = { overflow: '' };
    const mockDocument = {
      body: { style: bodyStyle },
      documentElement: { style: docElStyle, clientWidth: 1000 },
      activeElement: null,
      addEventListener() {},
      removeEventListener() {},
    };
    const timers = new Map();
    let nextTimerId = 1;
    const mockWindow = {
      innerWidth: 1016,
      setTimeout(fn) {
        const id = nextTimerId++;
        timers.set(id, fn);
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
    };
    const flushTimers = () => {
      for (const [id, fn] of Array.from(timers.entries())) {
        timers.delete(id);
        fn();
      }
    };

    function createHookInstance(hookFn) {
      const refs = [];
      const effects = [];
      let refIdx = 0;
      let effIdx = 0;
      const runtime = {
        useRef(initial) {
          const i = refIdx++;
          if (!(i in refs)) refs[i] = { current: initial };
          return refs[i];
        },
        useEffect(cb, deps) {
          const i = effIdx++;
          const prev = effects[i];
          const changed =
            !prev ||
            !deps ||
            !prev.deps ||
            deps.length !== prev.deps.length ||
            deps.some((d, idx) => !Object.is(d, prev.deps[idx]));
          if (changed) {
            effects[i] = { cb, deps, pending: true, cleanup: prev?.cleanup };
          }
        },
      };
      return {
        render(props) {
          refIdx = 0;
          effIdx = 0;
          hookFn(runtime, props);
          for (const eff of effects) {
            if (eff && eff.pending) {
              eff.cleanup?.();
              eff.cleanup = eff.cb() || null;
              eff.pending = false;
            }
          }
        },
        unmount() {
          for (const eff of effects) {
            eff?.cleanup?.();
            if (eff) eff.cleanup = null;
          }
        },
      };
    }

    const stripped = useDialogA11ySource
      .replace(/^import\s+[^;]+;\s*$/m, '')
      .replace(/export\s+function\s+useDialogA11y/, 'function useDialogA11y');
    const buildHook = new Function(
      'document',
      'window',
      'HTMLElement',
      `
      let __rt = null;
      const useRef = (v) => __rt.useRef(v);
      const useEffect = (cb, deps) => __rt.useEffect(cb, deps);
      ${stripped}
      return (rt, props) => {
        __rt = rt;
        return useDialogA11y(props);
      };
    `,
    );
    const runUseDialogA11y = buildHook(
      mockDocument,
      mockWindow,
      MockHTMLElement,
    );

    const gridTile = new MockHTMLElement('gridTile');
    const lightboxEl = new MockHTMLElement('lightbox');
    const nestedEl = new MockHTMLElement('nestedModal');
    mockDocument.activeElement = gridTile;

    const lightboxDialog = createHookInstance(runUseDialogA11y);
    const nestedDialog = createHookInstance(runUseDialogA11y);

    // 1. Open Lightbox -> scroll locks (0 -> 1) and focus moves into Lightbox
    lightboxDialog.render({
      open: true,
      lockScroll: true,
      restoreFocus: true,
      containerRef: { current: lightboxEl },
    });
    flushTimers();
    assert.equal(bodyStyle.overflow, 'hidden');
    assert.equal(bodyStyle.paddingRight, '16px');
    assert.equal(mockDocument.activeElement, lightboxEl);
    assert.equal(gridTile.focusCalls, 0);

    // 2. Lightbox pauses focus trap while opening lazy nested modal -> lock MUST NOT drop to 0, NO focus jump!
    lightboxDialog.render({
      open: false,
      lockScroll: true,
      restoreFocus: false,
      containerRef: { current: lightboxEl },
    });
    assert.equal(bodyStyle.overflow, 'hidden');
    assert.equal(bodyStyle.paddingRight, '16px');
    assert.equal(mockDocument.activeElement, lightboxEl);
    assert.equal(
      gridTile.focusCalls,
      0,
      'Pausing Lightbox for nested modal must not jump focus back to grid',
    );

    // 3. Nested modal mounts (1 -> 2), takes focus, and closes (2 -> 1), returning focus to Lightbox
    nestedDialog.render({
      open: true,
      containerRef: { current: nestedEl },
    });
    flushTimers();
    assert.equal(bodyStyle.overflow, 'hidden');
    assert.equal(mockDocument.activeElement, nestedEl);
    nestedDialog.unmount();
    assert.equal(bodyStyle.overflow, 'hidden');
    assert.equal(mockDocument.activeElement, lightboxEl);

    // 4. Lightbox resumes (open: true) then closes (open: false, lockScroll: false, restoreFocus: true) -> 1 -> 0 & restores focus to gridTile
    lightboxDialog.render({
      open: true,
      lockScroll: true,
      restoreFocus: true,
      containerRef: { current: lightboxEl },
    });
    flushTimers();
    assert.equal(bodyStyle.overflow, 'hidden');
    assert.equal(gridTile.focusCalls, 0);

    lightboxDialog.render({
      open: false,
      lockScroll: false,
      restoreFocus: true,
      containerRef: { current: lightboxEl },
    });
    assert.equal(bodyStyle.overflow, '');
    assert.equal(bodyStyle.paddingRight, '');
    assert.equal(mockDocument.activeElement, gridTile);
    assert.equal(gridTile.focusCalls, 1);
    assert.deepEqual(overflowHistory, ['hidden', '']);

    // 5. Hardware Back (popstate): parent passes exiting=true AND pauseKeyboard=true with no nested modal open -> MUST restore focus to gridTile and unlock scroll!
    const popstateLightbox = createHookInstance(runUseDialogA11y);
    gridTile.focusCalls = 0;
    mockDocument.activeElement = gridTile;
    const computeRestoreFocus = ({
      mapModalOpen = false,
      captionEditorOpen = false,
      pauseKeyboard = false,
      exiting = false,
    }) => !(mapModalOpen || captionEditorOpen || (pauseKeyboard && !exiting));

    assert.equal(
      computeRestoreFocus({ pauseKeyboard: true, exiting: true }),
      true,
      'Hardware Back (exiting=true, pauseKeyboard=true) must keep restoreFocus=true when no nested modal is open',
    );
    assert.equal(
      computeRestoreFocus({ pauseKeyboard: true, exiting: false }),
      false,
      'Nested ShareModal (pauseKeyboard=true, exiting=false) must suppress restoreFocus',
    );
    assert.equal(
      computeRestoreFocus({ mapModalOpen: true, exiting: false }),
      false,
      'Nested PhotoMapModal must suppress restoreFocus',
    );
    assert.equal(
      computeRestoreFocus({ captionEditorOpen: true, exiting: false }),
      false,
      'Nested caption editor must suppress restoreFocus',
    );

    popstateLightbox.render({
      open: true,
      lockScroll: true,
      restoreFocus: computeRestoreFocus({
        pauseKeyboard: false,
        exiting: false,
      }),
      containerRef: { current: lightboxEl },
    });
    flushTimers();
    assert.equal(bodyStyle.overflow, 'hidden');
    assert.equal(mockDocument.activeElement, lightboxEl);

    // Hardware Back flips exiting=true & pauseKeyboard=true simultaneously
    popstateLightbox.render({
      open: false,
      lockScroll: false,
      restoreFocus: computeRestoreFocus({
        pauseKeyboard: true,
        exiting: true,
      }),
      containerRef: { current: lightboxEl },
    });
    assert.equal(bodyStyle.overflow, '');
    assert.equal(mockDocument.activeElement, gridTile);
    assert.equal(
      gridTile.focusCalls,
      1,
      'Hardware Back (popstate) must restore focus to the grid tile',
    );
    popstateLightbox.unmount();

    // 6. Explicit lockScroll: false leaves body scroll unlocked
    const noLockDialog = createHookInstance(runUseDialogA11y);
    noLockDialog.render({
      open: true,
      lockScroll: false,
      containerRef: { current: nestedEl },
    });
    assert.equal(bodyStyle.overflow, '');
    noLockDialog.unmount();

    // Lightbox wires lockScroll, hardware-Back restoreFocus & !overlayClosing PhotoMapModal gate properly
    assert.match(
      lightboxSource,
      /useDialogA11y\(\{\s*open:\s*!effectivePauseKeyboard\s*&&\s*!exiting\s*&&\s*!isClosing,\s*lockScroll:\s*!exiting\s*&&\s*!isClosing,\s*restoreFocus:\s*!\(\s*mapModalOpen\s*\|\|\s*captionEditorOpen\s*\|\|\s*locationEditOpen\s*\|\|\s*\(pauseKeyboard\s*&&\s*!exiting\)\s*\),/,
    );
    assert.match(
      lightboxSource,
      /useDialogA11y\(\{\s*open:\s*locationEditOpen\s*&&\s*!exiting\s*&&\s*!isClosing,\s*containerRef:\s*locationDialogRef,\s*initialFocusRef:\s*locationCloseBtnRef,\s*onClose:\s*handleCloseLocationEditor,\s*canClose:\s*!locationSaving,\s*\}\);/,
    );
    assert.match(
      lightboxSource,
      /!overlayClosing\s*&&\s*!isShareMode\s*&&\s*mapModalOpen\s*&&\s*effectiveLocation[\s\S]*?<PhotoMapModal/,
    );
  });

  it('guards GalleryEdit create/save concurrency, GalleryView quick soft-delete, and removes duplicate online listeners', () => {
    // GalleryEdit double-submit & concurrent-save guards
    assert.match(
      galleryEditSource,
      /const\s+\[creatingCard,\s*setCreatingCard\]\s*=\s*useState\(false\)/,
    );
    assert.match(
      galleryEditSource,
      /handleCreateCard\s*=\s*async\s*\(event\)\s*=>\s*\{[\s\S]*?if\s*\(creatingCard\s*\|\|\s*creatingCardRef\.current\)/,
    );
    assert.match(
      galleryEditSource,
      /handleCreateCardFromPath\s*=\s*async\s*\(\)\s*=>\s*\{[\s\S]*?if\s*\(creatingCard\s*\|\|\s*creatingCardRef\.current\)/,
    );
    assert.match(
      galleryEditSource,
      /handleSaveCard\s*=\s*async\s*\(card\)\s*=>\s*\{[\s\S]*?if\s*\(busyCardId\s*!==\s*null/,
    );
    assert.match(
      galleryEditSource,
      /disabled=\{reorderingAlbums\s*\|\|\s*busyCardId\s*!==\s*null\}/,
    );
    assert.equal(
      (galleryEditSource.match(/disabled=\{creatingCard\}/g) || []).length >= 2,
      true,
      'Both create buttons must be disabled while creatingCard is true',
    );

    // GalleryView quick soft-delete per-key Set guard & counter decrements strictly inside removedCount > 0
    assert.match(
      galleryViewSource,
      /const\s+deletingKeysRef\s*=\s*useRef\(new Set\(\)\)/,
    );
    assert.match(
      galleryViewSource,
      /if\s*\(!key\s*\|\|\s*deletingKeysRef\.current\.has\(key\)\)\s*return;/,
    );
    assert.match(
      galleryViewSource,
      /finally\s*\{\s*deletingKeysRef\.current\.delete\(key\);\s*\}/,
    );
    assert.match(
      galleryViewSource,
      /if\s*\(removedCount\s*>\s*0\)\s*\{[\s\S]*?setAllTotal[\s\S]*?setVideoTotal[\s\S]*?setPhotoTotal[\s\S]*?setAlbumMap[\s\S]*?geoCount[\s\S]*?\}/,
    );

    // No duplicate window.addEventListener('online', ...) alongside 'pg:network-restored'
    for (const [name, src] of [
      ['GalleryView.jsx', galleryViewSource],
      ['ShareView.jsx', shareViewSource],
      ['Lightbox.jsx', lightboxSource],
    ]) {
      assert.match(
        src,
        /addEventListener\('pg:network-restored'/,
        `${name} must listen to pg:network-restored`,
      );
      assert.doesNotMatch(
        src,
        /addEventListener\('online'/,
        `${name} must not attach duplicate 'online' listener alongside 'pg:network-restored'`,
      );
    }
  });
});

describe('V4 Mobile Polish, Navigation & Minimalist Cleanup', () => {
  const appSource = readFrontendFile('src/App.jsx');
  const headerSource = readFrontendFile('src/components/Header/Header.jsx');
  const familyStatsSource = readFrontendFile('src/pages/Stats/FamilyStats.jsx');
  const familyStatsCss = readFrontendFile(
    'src/pages/Stats/FamilyStats.module.css',
  );
  const uploadPanelCss = readFrontendFile(
    'src/components/UploadPanel/UploadPanel.module.css',
  );
  const adminCss = readFrontendFile('src/pages/Admin/Admin.module.css');
  const controlCss = readFrontendFile('src/pages/Admin/Control.module.css');
  const accountMenuCss = readFrontendFile(
    'src/components/AccountMenu/AccountMenu.module.css',
  );
  const yearReviewCss = readFrontendFile(
    'src/components/Memories/YearReviewModal.module.css',
  );
  const dropUploadCss = readFrontendFile(
    'src/pages/Drop/DropUploadPage.module.css',
  );

  it('registers /map/place route in App.jsx and allows scroll-to-top FAB on /map/place in Header.jsx', () => {
    assert.match(
      appSource,
      /const\s+PlaceGalleryPage\s*=\s*lazy\(\(\)\s*=>\s*import\('@\/pages\/Map\/PlaceGalleryPage'\)\)/,
    );
    assert.match(
      appSource,
      /<Route[\s\S]*path="\/map\/place"[\s\S]*<PlaceGalleryPage\s*\/>/,
    );
    assert.match(appSource, /map\\\/place\\\/\?\$/);

    const reMatch = appSource.match(
      /const\s+SCROLL_PROGRESS_VISIBLE_RE\s*=\s*(\/[^\n]+\/i);/,
    );
    assert.ok(reMatch, 'Expected SCROLL_PROGRESS_VISIBLE_RE in App.jsx');
    const scrollProgressRe = vm.runInThisContext(reMatch[1]);
    assert.equal(scrollProgressRe.test('/map/place'), true);
    assert.equal(scrollProgressRe.test('/map/place/'), true);
    assert.equal(scrollProgressRe.test('/map'), false);

    assert.match(
      headerSource,
      /const\s+isMapPlace\s*=\s*normalized\s*===\s*'\/map\/place'/,
    );
    assert.match(headerSource, /isKnown\s*=[\s\S]*isMapPlace/);
    assert.match(
      headerSource,
      /isHidden:\s*isAuth\s*\|\|\s*isShare\s*\|\|\s*isMap\s*\|\|\s*!isKnown/,
    );
  });

  it('renders Year chips first with separated Memories group in GalleryList, removes duplicate Home /map link and nested mapCardOpen pill', () => {
    // Year chips render first inside .chipsSection (.yearChipsWrap), followed by separated .memoryChips group
    const chipsSectionStart = galleryListSource.indexOf(
      'className={styles.chipsSection}',
    );
    assert.ok(chipsSectionStart > 0);
    const yearsListIdx = galleryListSource.indexOf(
      'years.length >= 2 &&',
      chipsSectionStart,
    );
    const memoryChipsIdx = galleryListSource.indexOf(
      'className={styles.memoryChips}',
      chipsSectionStart,
    );
    const onThisDayIdx = galleryListSource.indexOf(
      'showOnThisDayChip &&',
      memoryChipsIdx,
    );
    const yearReviewIdx = galleryListSource.indexOf(
      'showYearReviewChip &&',
      memoryChipsIdx,
    );
    assert.ok(
      yearsListIdx > chipsSectionStart &&
        memoryChipsIdx > yearsListIdx &&
        onThisDayIdx > memoryChipsIdx &&
        yearReviewIdx > onThisDayIdx,
      'Year chips must render first in .chipsSection, followed by dedicated .memoryChips group',
    );

    // No duplicate /map link inside .headerMeta
    const headerMetaStart = galleryListSource.indexOf(
      'className={styles.headerMeta}',
    );
    const headerAccountStart = galleryListSource.indexOf(
      'className={styles.headerAccount}',
    );
    assert.ok(headerMetaStart > 0 && headerAccountStart > headerMetaStart);
    const headerMetaSnippet = galleryListSource.slice(
      headerMetaStart,
      headerAccountStart,
    );
    assert.equal(
      headerMetaSnippet.includes('to="/map"'),
      false,
      'Home headerMeta must not duplicate the /map link',
    );
    assert.match(headerMetaSnippet, /nav\.manageShort/);
    assert.match(headerMetaSnippet, /aria-label=\{t\('nav\.manageAlbums'\)\}/);
    assert.match(headerMetaSnippet, /title=\{t\('nav\.manageAlbums'\)\}/);

    // No nested .mapCardOpen pill; uses subtle ChevronRight
    assert.equal(galleryListSource.includes('mapCardOpen'), false);
    assert.equal(galleryListSource.includes('map.homeCardOpen'), false);
    assert.match(galleryListSource, /ChevronRight/);
    assert.match(galleryListSource, /styles\.mapCardChevron/);
    assert.equal(galleryListCss.includes('.mapCardOpen'), false);
    assert.match(galleryListCss, /\.yearChips\s*\{[\s\S]*flex-wrap:\s*nowrap/);
    assert.match(
      galleryListCss,
      /\.yearChips\s*\{[\s\S]*scrollbar-width:\s*none/,
    );
    assert.match(
      galleryListCss,
      /@media\s*\(max-width:\s*640px\)[\s\S]*\.manageAlbumsBtn\s*\{[\s\S]*width:\s*40px;[\s\S]*height:\s*40px;/,
    );
  });

  it('uses icon-only circular 40px actionsTrigger twin to closeBtn in Lightbox without text label', () => {
    assert.equal(lightboxSource.includes('actionsTriggerLabel'), false);
    assert.equal(lightboxSource.includes('lightbox.moreActions'), false);
    assert.match(lightboxSource, /aria-label=\{t\('lightbox\.actionsAria'\)\}/);
    assert.match(lightboxSource, /title=\{t\('lightbox\.actionsTitle'\)\}/);

    assert.equal(lightboxCss.includes('.actionsTriggerLabel'), false);
    assert.match(
      lightboxCss,
      /\.downloadBtn,\s*\.actionsTrigger\s*\{[\s\S]*width:\s*40px;[\s\S]*height:\s*40px;[\s\S]*padding:\s*0;[\s\S]*border-radius:\s*999px;/,
    );
    assert.match(
      lightboxCss,
      /\.closeBtn\s*\{[\s\S]*width:\s*40px;[\s\S]*height:\s*40px;[\s\S]*border-radius:\s*999px;/,
    );
    assert.doesNotMatch(
      lightboxCss,
      /@media\s*\(max-width:\s*600px\)[\s\S]*\.actionsTrigger,\s*\.closeBtn\s*\{\s*width:\s*34px;/,
    );
  });

  it('eliminates duplicated photo/video counts in GalleryView & ShareView subtitles, pins AccountMenu in 3-area Grid, and removes albumMapExpand pill', () => {
    const stubT = makeStubTranslator({ 'common.empty': 'Пусто' });
    const stubTp = (key, n, params) => {
      if (key === 'common.photosCount') return `${params.count} фото`;
      if (key === 'common.videosCount') return `${params.count} видео`;
      return `${key}:${n}`;
    };

    // Mixed album (showMediaFilter=true): subtitle omits repeated photo/video counts
    assert.equal(
      galleryViewHelpers.buildAlbumSubtitleText({
        year: 2026,
        showMediaFilter: true,
        allTotal: 8,
        photoTotal: 6,
        videoTotal: 2,
        loaded: true,
        itemsLength: 8,
        effectivePhotoCount: 6,
        effectiveVideoCount: 2,
        lang: 'ru',
        t: stubT,
        tp: stubTp,
      }),
      '2026',
    );

    // Photo-only album (showMediaFilter=false): keeps plain year + count subtitle
    assert.equal(
      galleryViewHelpers.buildAlbumSubtitleText({
        year: 2026,
        showMediaFilter: false,
        allTotal: 6,
        photoTotal: 6,
        videoTotal: 0,
        loaded: true,
        itemsLength: 6,
        effectivePhotoCount: 6,
        effectiveVideoCount: 0,
        lang: 'ru',
        t: stubT,
        tp: stubTp,
      }),
      '2026 · 6 фото',
    );

    // Empty album (showMediaFilter=false): keeps year + empty label
    assert.equal(
      galleryViewHelpers.buildAlbumSubtitleText({
        year: 2026,
        showMediaFilter: false,
        allTotal: 0,
        photoTotal: 0,
        videoTotal: 0,
        loaded: true,
        itemsLength: 0,
        lang: 'ru',
        t: stubT,
        tp: stubTp,
      }),
      '2026 · Пусто',
    );

    // GalleryView 3-area Grid + compact filter + no albumMapExpand pill
    assert.match(galleryViewSource, /styles\.headerAccount/);
    assert.match(galleryViewSource, /album\.filterAllShort/);
    assert.equal(galleryViewSource.includes('albumMapExpand'), false);
    assert.match(galleryViewSource, /styles\.albumMapChevron/);
    assert.match(
      galleryViewCss,
      /grid-template-areas:\s*'left actions account'/,
    );
    assert.match(
      galleryViewCss,
      /@media\s*\(max-width:\s*720px\)[\s\S]*'left account'\s*'actions actions'/,
    );
    assert.equal(galleryViewCss.includes('.albumMapExpand'), false);

    // ShareView omits photo/video counts when showMediaFilter is true and keeps short filter words visible on mobile
    assert.match(shareViewSource, /if\s*\(!showMediaFilter\)\s*\{/);
    assert.match(shareViewSource, /album\.filterAllShort/);
    assert.doesNotMatch(
      shareViewCss,
      /\.filterLabelText\s*\{\s*display:\s*none;/,
    );
    assert.match(
      shareViewCss,
      /@media\s*\(max-width:\s*420px\)\s*\{\s*\.filterIcon\s*\{\s*display:\s*none;/,
    );
  });

  it('applies whole-app 375px/390px mobile overflow and alignment fixes', () => {
    assert.match(familyStatsSource, /styles\.backLinkText/);
    assert.doesNotMatch(
      familyStatsCss,
      /\.backLinkText\s*\{\s*display:\s*none;/,
    );
    assert.match(familyStatsCss, /\.backLink\s*\{[\s\S]*min-height:\s*40px;/);
    assert.match(uploadPanelCss, /minmax\(144px,\s*1fr\)/);
    assert.match(adminCss, /\.tabs\s*\{[\s\S]*scrollbar-width:\s*none/);
    assert.match(adminCss, /\.cardHead\s*\{[\s\S]*flex-wrap:\s*wrap/);
    assert.match(
      controlCss,
      /\.summaryCard:last-child:nth-child\(odd\)\s*\{\s*grid-column:\s*1\s*\/\s*-1;/,
    );
    assert.match(
      accountMenuCss,
      /\.trigger:not\(\.triggerExpanded\)\s*\{\s*width:\s*34px;\s*height:\s*34px;/,
    );
    assert.match(shareModalCss, /\.listItem\s*\{[\s\S]*flex-wrap:\s*wrap/);
    assert.match(
      shareModalCss,
      /@media\s*\(max-width:\s*440px\)[\s\S]*\.modal\s*\{\s*padding:\s*14px;[\s\S]*\.copyBtn\s*\{\s*width:\s*34px;/,
    );
    assert.match(
      yearReviewCss,
      /\.yearPills\s*\{[\s\S]*max-width:\s*100%;[\s\S]*overflow-x:\s*auto;[\s\S]*scrollbar-width:\s*none;/,
    );
    assert.match(dropUploadCss, /\.quotaRow\s*\{[\s\S]*flex-wrap:\s*wrap/);
  });
});

describe('V3 Global CSS & Formatting Guards across all owned files', () => {
  const OWNED_CSS = [
    ['Lightbox.module.css', lightboxCss],
    ['ShareModal.module.css', shareModalCss],
    ['GalleryList.module.css', galleryListCss],
    ['GalleryView.module.css', galleryViewCss],
    ['ShareView.module.css', shareViewCss],
    [
      'FamilyStats.module.css',
      readFrontendFile('src/pages/Stats/FamilyStats.module.css'),
    ],
    [
      'UploadPanel.module.css',
      readFrontendFile('src/components/UploadPanel/UploadPanel.module.css'),
    ],
    ['Admin.module.css', readFrontendFile('src/pages/Admin/Admin.module.css')],
    [
      'Control.module.css',
      readFrontendFile('src/pages/Admin/Control.module.css'),
    ],
    [
      'AccountMenu.module.css',
      readFrontendFile('src/components/AccountMenu/AccountMenu.module.css'),
    ],
    [
      'YearReviewModal.module.css',
      readFrontendFile('src/components/Memories/YearReviewModal.module.css'),
    ],
    [
      'DropUploadPage.module.css',
      readFrontendFile('src/pages/Drop/DropUploadPage.module.css'),
    ],
  ];

  const OWNED_ALL = [
    ...OWNED_CSS,
    ['App.jsx', readFrontendFile('src/App.jsx')],
    ['Header.jsx', readFrontendFile('src/components/Header/Header.jsx')],
    ['Lightbox.jsx', lightboxSource],
    ['ShareModal.jsx', shareModalSource],
    ['useDialogA11y.js', useDialogA11ySource],
    ['GalleryList.jsx', galleryListSource],
    ['GalleryView.jsx', galleryViewSource],
    ['GalleryEdit.jsx', galleryEditSource],
    ['ShareView.jsx', shareViewSource],
    ['FamilyStats.jsx', readFrontendFile('src/pages/Stats/FamilyStats.jsx')],
    ['ru.js', readFrontendFile('src/i18n/ru.js')],
    ['en.js', readFrontendFile('src/i18n/en.js')],
    [
      'v3LightboxGallery.test.mjs',
      readFrontendFile('test/v3LightboxGallery.test.mjs'),
    ],
  ];

  it('uses strictly px (zero rem) and zero backdrop-filter in all owned CSS', () => {
    for (const [label, css] of OWNED_CSS) {
      const noComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
      assert.equal(
        /\b\d*\.?\d+rem\b/i.test(noComments),
        false,
        `${label} must not use rem`,
      );
      assert.equal(
        /backdrop-filter\s*:/i.test(noComments),
        false,
        `${label} must not use backdrop-filter`,
      );
    }
  });

  it('uses pure LF line endings across all owned files', () => {
    for (const [label, content] of OWNED_ALL) {
      assert.equal(content.includes('\r'), false, `${label} must use pure LF`);
    }
  });
});
