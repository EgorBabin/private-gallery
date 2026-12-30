import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import ru from '../src/i18n/ru.js';
import en from '../src/i18n/en.js';
import { formatBytes, formatNumber } from '../src/i18n/index.js';
import { formatLongDateTime } from '../src/utils/formatTime.js';
import {
  formatDuration,
  sanitizeDisplayName,
  sanitizeDisplayText,
} from '../src/utils/imageFormats.js';
import { formatCoordinates, isValidCoord } from '../src/utils/mapMath.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(FRONTEND_DIR, '..');

function readFrontend(relPath) {
  return fs.readFileSync(path.join(FRONTEND_DIR, relPath), 'utf8');
}

function readRepo(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function extractCssBlock(css, selectorPattern) {
  const clean = stripCssComments(css);
  const re = new RegExp(`${selectorPattern}\\s*\\{([^}]*)\\}`, 'm');
  const match = clean.match(re);
  return match ? match[1] : null;
}

function loadLightboxPureHelpers() {
  const src = readFrontend('src/components/Lightbox/Lightbox.jsx');
  const startMarker = '// === PURE HELPERS START ===';
  const endMarker = '// === PURE HELPERS END ===';
  const startIdx = src.indexOf(startMarker);
  const endIdx = src.indexOf(endMarker);
  assert.ok(
    startIdx !== -1 && endIdx > startIdx,
    'Lightbox.jsx must expose PURE HELPERS block',
  );
  const body = src.slice(startIdx + startMarker.length, endIdx);
  const sandbox = {
    SCREEN_SIZES: [1280, 1920, 2560],
    VIDEO_SIZE_PRIORITY: ['1080', '1440', '720'],
    CAPTION_MAX_LENGTH: 300,
    EPOCH_CUTOFF_MS: Date.UTC(1971, 0, 1),
    AMBIENT_CANVAS_SIZE: 24,
    AMBIENT_SCRATCH_SIZE: 6,
    INLINE_IMAGE_EXT_RE: /\.(?:jpe?g|png|webp|avif|gif)$/i,
    SEQUENTIAL_FILENAME_RE:
      /^(?:delete_)?(?:video_)?\d+(?:__(?:deleteCreated|deleteAt)_\d{8})?(?:\.[A-Za-z0-9]+)?$/i,
    EXT_FORMAT_LABELS: {
      jpg: 'JPEG',
      jpeg: 'JPEG',
      png: 'PNG',
      webp: 'WebP',
      mp4: 'MP4',
    },
    formatBytes,
    formatNumber,
    formatLongDateTime,
    formatDuration,
    sanitizeDisplayName,
    sanitizeDisplayText,
    Date,
    Number,
    String,
    Math,
    Boolean,
    Array,
    Object,
    encodeURIComponent,
  };
  const fn = vm.runInNewContext(
    `(function() {\n${body}\nreturn { extractFolderPathFromKey, resolveItemFolderPath, resolveItemEffectiveLocation, buildInfoRows };\n})`,
    sandbox,
    { filename: 'Lightbox.v6.helpers.js' },
  );
  return fn();
}

function loadPlaceGalleryHelpers() {
  const src = readFrontend('src/pages/Map/PlaceGalleryPage.jsx');
  const startMarker = '/* testable-helpers:start */';
  const endMarker = '/* testable-helpers:end */';
  const startIdx = src.indexOf(startMarker);
  const endIdx = src.indexOf(endMarker);
  assert.ok(
    startIdx !== -1 && endIdx > startIdx,
    'PlaceGalleryPage.jsx must expose testable-helpers block',
  );
  const body = src.slice(startIdx + startMarker.length, endIdx);
  const sandbox = {
    PLACE_API: '/api/gallery/map/place',
    PAGE_SIZE: 120,
    MIN_RADIUS_M: 50,
    MAX_RADIUS_M: 500000,
    DEFAULT_RADIUS_M: 500,
    FOLDER_PATH_RE: /^\d{1,4}\/[A-Za-z]+$/,
    isValidCoord,
    formatCoordinates,
    sanitizeDisplayText,
    URLSearchParams,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    encodeURIComponent,
  };
  const fn = vm.runInNewContext(
    `(function() {\n${body}\nreturn { isValidPlaceCoord, haversineMeters, clampRadiusM, normalizeFolderPath };\n})`,
    sandbox,
    { filename: 'PlaceGalleryPage.v6.helpers.js' },
  );
  return fn();
}

function walkFiles(dir, predicate, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(fullPath, predicate, out);
    } else if (predicate(fullPath, entry.name)) {
      out.push(fullPath);
    }
  }
  return out;
}

describe('V6 InfoHint — Portal popover, viewport clamping, event isolation & zero-rem CSS', () => {
  const jsx = readFrontend('src/components/InfoHint/InfoHint.jsx');
  const css = readFrontend('src/components/InfoHint/InfoHint.module.css');

  it('portals to document.body with viewport clamping, top/bottom flip & click stopPropagation/preventDefault', () => {
    assert.match(jsx, /import\s*\{\s*createPortal\s*\}\s*from\s*'react-dom'/);
    assert.match(jsx, /const VIEWPORT_MARGIN = 12;/);
    assert.match(jsx, /const POPOVER_GAP = 8;/);
    assert.match(jsx, /const HOVER_CLOSE_GRACE_MS = 140;/);
    assert.match(jsx, /useLayoutEffect\(/);
    assert.match(jsx, /createPortal\([\s\S]*?document\.body\s*,?\s*\)/);

    // Viewport clamping and automatic top/bottom flip
    assert.match(
      jsx,
      /Math\.min\(Math\.max\(idealLeft,\s*VIEWPORT_MARGIN\),\s*maxLeft\)/,
    );
    assert.match(
      jsx,
      /spaceBelow >= height \+ POPOVER_GAP \|\| spaceBelow >= spaceAbove[\s\S]*\?\s*'bottom'[\s\S]*:\s*'top'/,
    );
    assert.match(
      jsx,
      /Math\.min\(Math\.max\(rawTop,\s*VIEWPORT_MARGIN\),\s*maxTop\)/,
    );

    // Safe inside <label> and dropzones: prevents parent activation
    assert.match(
      jsx,
      /handleTriggerClick[\s\S]*?event\.stopPropagation\(\);\s*event\.preventDefault\(\);/,
    );
    assert.match(
      jsx,
      /handlePopoverClick[\s\S]*?event\.stopPropagation\(\);\s*event\.preventDefault\(\);/,
    );

    // Mouse-only hover, outside pointerdown, capture-phase Escape, scroll/resize listeners
    assert.match(jsx, /event\.pointerType !== 'mouse'/);
    assert.match(jsx, /document\.addEventListener\('pointerdown',/);
    assert.match(
      jsx,
      /window\.addEventListener\('keydown',\s*onKeyDown,\s*true\)/,
    );
    assert.match(
      jsx,
      /window\.addEventListener\('scroll',\s*onScroll,\s*true\)/,
    );
    assert.match(jsx, /role="tooltip"/);
    assert.match(jsx, /aria-expanded=\{open\}/);
  });

  it('uses fixed z-index 10050, zero rem, zero backdrop-filter, and reduced-motion support', () => {
    const cleanCss = stripCssComments(css);
    const popoverBlock = extractCssBlock(css, '\\.popover');
    assert.ok(popoverBlock, 'Expected .popover CSS block');
    assert.match(popoverBlock, /position:\s*fixed;/);
    assert.match(popoverBlock, /z-index:\s*10050;/);

    assert.doesNotMatch(
      cleanCss,
      /\b\d*\.?\d+rem\b/i,
      'InfoHint.module.css must never use rem units',
    );
    assert.doesNotMatch(
      cleanCss,
      /backdrop-filter\s*:/i,
      'InfoHint.module.css must never use backdrop-filter',
    );
    assert.match(cleanCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  });
});

describe('V6 Mobile Lightbox ambient-blur compositing fix', () => {
  const jsx = readFrontend('src/components/Lightbox/Lightbox.jsx');
  const css = readFrontend('src/components/Lightbox/Lightbox.module.css');

  it('portals Lightbox overlay to document.body and places navEdge buttons outside .container', () => {
    assert.match(
      jsx,
      /typeof document !== 'undefined'\s*\?\s*createPortal\(overlayContent,\s*document\.body\)\s*:\s*overlayContent/,
    );

    // .navEdgePrev and .navEdgeNext must be siblings AFTER .container closes inside overlayContent
    const overlayStart = jsx.indexOf('const overlayContent = (');
    assert.ok(overlayStart >= 0, 'Expected overlayContent in Lightbox.jsx');
    const overlaySlice = jsx.slice(overlayStart);
    const containerEndIdx = overlaySlice.indexOf(
      'onProbeMedia={handleProbeMedia}\n        />\n      </div>',
    );
    const navPrevIdx = overlaySlice.indexOf('styles.navEdgePrev');
    const navNextIdx = overlaySlice.indexOf('styles.navEdgeNext');
    assert.ok(containerEndIdx > 0, 'Expected .container closing tag');
    assert.ok(
      navPrevIdx > containerEndIdx && navNextIdx > navPrevIdx,
      'navEdgePrev and navEdgeNext must live outside .container as direct children of .overlay',
    );
  });

  it('enforces isolation, explicit z-ordering, zero contain:strict, and zero will-change:opacity on ambientCanvas', () => {
    for (const selector of [
      '\\.overlay',
      '\\.ambientBackdrop',
      '\\.container',
      '\\.photoStage',
      '\\.photoStageAuto',
    ]) {
      const block = extractCssBlock(css, selector);
      assert.ok(block, `Expected ${selector} block in Lightbox.module.css`);
      assert.match(
        block,
        /isolation:\s*isolate;/,
        `${selector} must set isolation: isolate`,
      );
    }

    const backdropBlock = extractCssBlock(css, '\\.ambientBackdrop');
    assert.match(backdropBlock, /z-index:\s*0;/);
    assert.doesNotMatch(
      backdropBlock,
      /contain:\s*strict;/,
      '.ambientBackdrop must not set contain: strict',
    );

    const canvasBlock = extractCssBlock(css, '\\.ambientCanvas');
    assert.ok(canvasBlock, 'Expected .ambientCanvas block');
    assert.match(canvasBlock, /z-index:\s*0;/);
    assert.doesNotMatch(
      canvasBlock,
      /will-change:\s*opacity;/,
      '.ambientCanvas must not set will-change: opacity',
    );

    const vignetteBlock = extractCssBlock(css, '\\.ambientVignette');
    assert.ok(vignetteBlock, 'Expected .ambientVignette block');
    assert.match(vignetteBlock, /z-index:\s*1;/);

    const containerBlock = extractCssBlock(css, '\\.container');
    assert.match(containerBlock, /z-index:\s*2;/);
    assert.match(containerBlock, /transform:\s*translate3d\(0,\s*0,\s*0\);/);

    const stackedAutoBlock = extractCssBlock(
      css,
      '\\.previewBaseImgAutoStacked',
    );
    assert.ok(stackedAutoBlock, 'Expected .previewBaseImgAutoStacked block');
    assert.match(stackedAutoBlock, /position:\s*absolute;/);
    assert.match(stackedAutoBlock, /inset:\s*0;/);
    assert.match(stackedAutoBlock, /z-index:\s*0;/);

    const highResBlock = extractCssBlock(css, '\\.highResImg');
    assert.match(highResBlock, /z-index:\s*2;/);
  });

  it('delays initial ambient paint by AMBIENT_OPEN_DELAY_MS = 240, guards LightboxSlide with prevKeyRef, and stacks previewBaseImgAuto on highResReady', () => {
    assert.match(jsx, /const AMBIENT_OPEN_DELAY_MS = 240;/);
    assert.match(
      jsx,
      /activeSlotRef\.current === -1\s*\?\s*prefersReducedMotion\(\)\s*\?\s*0\s*:\s*AMBIENT_OPEN_DELAY_MS\s*:\s*AMBIENT_DEBOUNCE_MS/,
    );
    assert.match(
      jsx,
      /const prevKeyRef = useRef\(item\.key\);[\s\S]*?useEffect\(\(\) => \{\s*if \(prevKeyRef\.current === item\.key\) return;\s*prevKeyRef\.current = item\.key;/,
    );
    assert.match(
      jsx,
      /highResReady\s*\?\s*`\$\{styles\.previewBaseImgAuto\} \$\{styles\.previewBaseImgAutoStacked\}`\s*:\s*styles\.previewBaseImgAuto/,
    );
  });
});

describe('V6 Single-photo GPS add/edit/clear across Lightbox, PhotoMapModal, GalleryView & PlaceGalleryPage', () => {
  const helpers = loadLightboxPureHelpers();
  const lightboxJsx = readFrontend('src/components/Lightbox/Lightbox.jsx');
  const mapModalJsx = readFrontend('src/components/PhotoMap/PhotoMapModal.jsx');
  const galleryViewJsx = readFrontend('src/pages/Gallery/GalleryView.jsx');
  const placeGalleryJsx = readFrontend('src/pages/Map/PlaceGalleryPage.jsx');

  it('extractFolderPathFromKey and resolveItemFolderPath handle all S3 stages and multi-album items accurately', () => {
    assert.equal(
      helpers.extractFolderPathFromKey('preview/2026/kotor/1.webp'),
      '2026/kotor',
    );
    assert.equal(
      helpers.extractFolderPathFromKey('/original_photo/2025/summer/img.jpg'),
      '2025/summer',
    );
    assert.equal(
      helpers.extractFolderPathFromKey('original_video/2024/alps/video_1.mp4'),
      '2024/alps',
    );
    assert.equal(
      helpers.extractFolderPathFromKey('screen1920/2026/sea/4.webp'),
      '2026/sea',
    );
    assert.equal(
      helpers.extractFolderPathFromKey('video1080/2026/sea/v.mp4'),
      '2026/sea',
    );
    assert.equal(
      helpers.extractFolderPathFromKey('preview/invalid/1.webp'),
      '',
    );
    assert.equal(helpers.extractFolderPathFromKey(''), '');

    // Priority: item.folderPath -> extractFolderPathFromKey(item.key) -> fallbackFolderPath
    assert.equal(
      helpers.resolveItemFolderPath(
        { folderPath: '/2026/montenegro/', key: 'preview/2025/other/1.webp' },
        '2024/fallback',
      ),
      '2026/montenegro',
    );
    assert.equal(
      helpers.resolveItemFolderPath(
        { folderPath: '', key: 'preview/2025/other/1.webp' },
        '2024/fallback',
      ),
      '2025/other',
    );
    assert.equal(
      helpers.resolveItemFolderPath(
        { folderPath: 'bad/folder/path', key: 'misc.webp' },
        '/2024/fallback/',
      ),
      '2024/fallback',
    );
    assert.equal(
      helpers.resolveItemFolderPath({ key: 'misc.webp' }, 'not-a-path'),
      '',
    );
  });

  it('buildInfoRows always includes location row when canEditLocation is true even without GPS, and hides it in share mode', () => {
    const echoT = (k) => k;
    const itemNoGps = { key: 'preview/2026/kotor/1.webp', name: 'shot.jpg' };

    const editableRows = helpers.buildInfoRows(itemNoGps, null, echoT, 'ru', {
      canEditLocation: true,
    });
    const locEditable = editableRows.find((r) => r.key === 'location');
    assert.ok(
      locEditable,
      'Expected location row when canEditLocation is true',
    );
    assert.equal(locEditable.hasLocation, false);
    assert.equal(locEditable.value, '—');

    const viewerRows = helpers.buildInfoRows(itemNoGps, null, echoT, 'ru', {
      canEditLocation: false,
    });
    assert.equal(
      viewerRows.some((r) => r.key === 'location'),
      false,
      'Viewer without GPS should not see empty location row',
    );

    const shareRows = helpers.buildInfoRows(
      { ...itemNoGps, latitude: 42.42, longitude: 18.77 },
      null,
      echoT,
      'ru',
      { isShareMode: true, canEditLocation: true },
    );
    assert.equal(
      shareRows.some((r) => r.key === 'location'),
      false,
      'Share mode must never reveal location row',
    );
  });

  it('wires Lightbox LocationPicker modal, PhotoMapModal onEditLocation, and GalleryView/PlaceGalleryPage handleUpdateItemLocation', () => {
    assert.match(
      lightboxJsx,
      /const LazyLocationPicker = lazy\(\(\) => import\('\.\.\/PhotoMap\/LocationPicker'\)\);/,
    );
    assert.match(
      lightboxJsx,
      /const API_BATCH_MEDIA_LOCATION = '\/api\/gallery\/media-location\/batch';/,
    );
    assert.match(lightboxJsx, /locationOverridesByKey/);
    assert.match(lightboxJsx, /locationSavingRef/);
    assert.match(lightboxJsx, /onUpdateItemLocation/);
    assert.match(lightboxJsx, /map\.addLocation/);
    assert.match(lightboxJsx, /map\.editLocation/);
    assert.match(lightboxJsx, /map\.clearLocation/);
    assert.match(lightboxJsx, /map\.photoLocationSaved/);
    assert.match(lightboxJsx, /map\.photoLocationCleared/);
    assert.match(lightboxJsx, /map\.photoLocationFailed/);
    assert.match(
      lightboxJsx,
      /onEditLocation=\{[\s\S]*?handleEditLocationFromMap/,
    );

    assert.match(mapModalJsx, /onEditLocation,/);
    assert.match(
      mapModalJsx,
      /canEdit && isOnline && singleItem && typeof onEditLocation === 'function'/,
    );
    assert.match(mapModalJsx, /map\.addLocation/);
    assert.match(mapModalJsx, /map\.editLocation/);

    assert.match(
      galleryViewJsx,
      /const handleUpdateItemLocation = useCallback/,
    );
    assert.match(
      galleryViewJsx,
      /onUpdateItemLocation=\{handleUpdateItemLocation\}/,
    );
    assert.match(
      galleryViewJsx,
      /handleUpdateItemLocation[\s\S]*?invalidateMemoryFolderPrefetch\(prefixKey\);\s*invalidateGalleryFolderCache\(prefixKey\);/,
    );

    assert.match(
      placeGalleryJsx,
      /const handleUpdateItemLocation = useCallback/,
    );
    assert.match(
      placeGalleryJsx,
      /onUpdateItemLocation=\{handleUpdateItemLocation\}/,
    );
    assert.match(
      placeGalleryJsx,
      /handleUpdateItemLocation[\s\S]*?invalidateMemoryFolderPrefetch\(affectedFolder\);\s*invalidateGalleryFolderCache\(affectedFolder\);/,
    );
  });
});

describe('V6 ShareModal photo-picker layout fix', () => {
  const css = readFrontend('src/components/ShareModal/ShareModal.module.css');

  it('prevents flex shrinkage and guarantees crisp square thumbnail tiles with z-index badges', () => {
    const modalChildrenBlock = extractCssBlock(css, '\\.modal > \\*');
    assert.ok(modalChildrenBlock, 'Expected .modal > * rule');
    assert.match(modalChildrenBlock, /flex-shrink:\s*0;/);

    for (const sel of [
      '\\.header',
      '\\.privateSection',
      '\\.guestSection',
      '\\.pickerWrap',
    ]) {
      const block = extractCssBlock(css, sel);
      assert.ok(block, `Expected ${sel} rule`);
      assert.match(
        block,
        /flex-shrink:\s*0;/,
        `${sel} must set flex-shrink: 0`,
      );
    }

    const gridBlock = extractCssBlock(css, '\\.pickerGrid');
    assert.ok(gridBlock, 'Expected .pickerGrid rule');
    assert.match(gridBlock, /align-content:\s*start;/);
    assert.match(gridBlock, /align-items:\s*start;/);
    assert.match(gridBlock, /flex:\s*0 0 auto;/);

    const tileBlock = extractCssBlock(css, '\\.pickerTile');
    assert.ok(tileBlock, 'Expected .pickerTile rule');
    assert.match(tileBlock, /width:\s*100%;/);
    assert.match(tileBlock, /height:\s*auto;/);
    assert.match(tileBlock, /min-width:\s*0;/);
    assert.match(tileBlock, /min-height:\s*0;/);
    assert.match(tileBlock, /aspect-ratio:\s*1 \/ 1;/);

    const thumbBlock = extractCssBlock(css, '\\.pickerThumb');
    assert.ok(thumbBlock, 'Expected .pickerThumb rule');
    assert.match(thumbBlock, /position:\s*absolute;/);
    assert.match(thumbBlock, /inset:\s*0;/);

    const checkBadgeBlock = extractCssBlock(css, '\\.pickerCheckBadge');
    const videoBadgeBlock = extractCssBlock(css, '\\.pickerVideoBadge');
    assert.match(checkBadgeBlock, /z-index:\s*1;/);
    assert.match(videoBadgeBlock, /z-index:\s*1;/);
  });
});

describe('V6 Firefox translate prompt fix (HTML, Vite, Caddy, i18n sync & BrandLogo)', () => {
  const indexHtml = readFrontend('index.html');
  const viteConfig = readFrontend('vite.config.js');
  const caddyfile = readRepo('caddy/Caddyfile');
  const caddyDockerfile = readRepo('caddy/Dockerfile');
  const dockerCompose = readRepo('docker-compose.yaml');
  const brandLogoJsx = readFrontend('src/components/BrandLogo/BrandLogo.jsx');

  it('templates language & notranslate attributes across index.html, Caddyfile, Dockerfile and compose', () => {
    assert.match(
      indexHtml,
      /<html lang="%VITE_DEFAULT_LANGUAGE%" translate="no" class="notranslate">/,
    );
    assert.match(
      indexHtml,
      /<meta http-equiv="Content-Language" content="%VITE_DEFAULT_LANGUAGE%" \/>/,
    );
    assert.match(indexHtml, /<meta name="google" content="notranslate" \/>/);
    assert.match(indexHtml, /<body translate="no" class="notranslate">/);
    assert.match(
      indexHtml,
      /<div id="root" translate="no" class="notranslate"><\/div>/,
    );

    assert.match(
      viteConfig,
      /defaultLanguage === 'en' \? 'Private Gallery' : 'Приватная галерея'/,
    );
    assert.match(
      viteConfig,
      /defaultLanguage === 'en' \? 'Gallery' : 'Галерея'/,
    );
    assert.match(
      viteConfig,
      /\.replace\(\/%VITE_DEFAULT_LANGUAGE%\/g,\s*defaultLanguage\)/,
    );

    assert.match(
      caddyfile,
      /@spaHtml not path \/sw\.js \/sw-precache\.json\s+header @spaHtml Content-Language "\{\$DEFAULT_LANGUAGE:ru\}"/,
    );
    assert.match(caddyDockerfile, /ARG VITE_DEFAULT_LANGUAGE=ru/);
    assert.match(
      dockerCompose,
      /VITE_DEFAULT_LANGUAGE:\s*\$\{DEFAULT_LANGUAGE:-ru\}/,
    );
    assert.match(
      dockerCompose,
      /- DEFAULT_LANGUAGE=\$\{DEFAULT_LANGUAGE:-ru\}/,
    );

    // BrandLogo must use localized appShortName fallback instead of hardcoded English 'Gallery'
    assert.match(brandLogoJsx, /const \{ appShortName \} = useI18n\(\);/);
    assert.match(
      brandLogoJsx,
      /String\(label \|\| ''\)\.trim\(\) \|\| appShortName/,
    );
    assert.doesNotMatch(brandLogoJsx, /\|\|\s*'Gallery'/);
  });

  it('syncDocumentMeta synchronizes html/body/#root notranslate, Content-Language, and default document.title', async () => {
    const createMockEl = () => {
      const attrs = new Map();
      const classes = new Set();
      return {
        lang: '',
        attrs,
        classes,
        setAttribute(k, v) {
          attrs.set(k, String(v));
        },
        getAttribute(k) {
          return attrs.get(k) ?? null;
        },
        classList: {
          add(cls) {
            classes.add(cls);
          },
          has(cls) {
            return classes.has(cls);
          },
        },
      };
    };

    const htmlEl = createMockEl();
    const bodyEl = createMockEl();
    const rootEl = createMockEl();
    const contentLangMeta = createMockEl();
    const appleTitleMeta = createMockEl();
    const ogTitleMeta = createMockEl();

    const prevDocument = globalThis.document;
    globalThis.document = {
      documentElement: htmlEl,
      body: bodyEl,
      title: 'Private Gallery',
      getElementById(id) {
        return id === 'root' ? rootEl : null;
      },
      querySelector(sel) {
        if (sel === 'meta[http-equiv="Content-Language"]') {
          return contentLangMeta;
        }
        if (sel === 'meta[name="apple-mobile-web-app-title"]') {
          return appleTitleMeta;
        }
        if (sel === 'meta[property="og:title"]') {
          return ogTitleMeta;
        }
        return null;
      },
    };

    try {
      const i18nMod = await import('../src/i18n/index.js');
      const prevLang = i18nMod.getLang();

      i18nMod.setLanguageLocal('ru');
      assert.equal(htmlEl.lang, 'ru');
      assert.equal(htmlEl.getAttribute('translate'), 'no');
      assert.equal(htmlEl.classList.has('notranslate'), true);
      assert.equal(bodyEl.getAttribute('translate'), 'no');
      assert.equal(bodyEl.classList.has('notranslate'), true);
      assert.equal(rootEl.getAttribute('translate'), 'no');
      assert.equal(rootEl.classList.has('notranslate'), true);
      assert.equal(contentLangMeta.getAttribute('content'), 'ru');
      assert.equal(globalThis.document.title, ru['common.appNameDefault']);

      i18nMod.setLanguageLocal('en');
      assert.equal(htmlEl.lang, 'en');
      assert.equal(contentLangMeta.getAttribute('content'), 'en');
      assert.equal(globalThis.document.title, en['common.appNameDefault']);

      i18nMod.setLanguageLocal(prevLang);
    } finally {
      if (prevDocument === undefined) {
        delete globalThis.document;
      } else {
        globalThis.document = prevDocument;
      }
    }
  });
});

describe('V6 UploadPanel, DropUploadPage, UploadContext handoff & GalleryView redirect', () => {
  const uploadPanelJsx = readFrontend(
    'src/components/UploadPanel/UploadPanel.jsx',
  );
  const uploadPanelCss = readFrontend(
    'src/components/UploadPanel/UploadPanel.module.css',
  );
  const dropPageJsx = readFrontend('src/pages/Drop/DropUploadPage.jsx');
  const dropPageCss = readFrontend('src/pages/Drop/DropUploadPage.module.css');
  const uploadContextJsx = readFrontend('src/context/UploadContext.jsx');
  const galleryViewJsx = readFrontend('src/pages/Gallery/GalleryView.jsx');

  it('makes UploadPanel mobile-first tap-first, collapses dropzone on >= 1 file, uses InfoHint, and dedupes initialFiles', () => {
    assert.match(
      uploadPanelJsx,
      /import InfoHint from '\.\.\/InfoHint\/InfoHint'/,
    );
    assert.match(uploadPanelJsx, /upload\.dropzoneTitle/);
    assert.match(uploadPanelJsx, /upload\.dropzoneSubDesktop/);
    assert.match(
      uploadPanelCss,
      /@media\s*\(pointer:\s*coarse\)\s*\{[\s\S]*?\.dropzoneSubDesktop\s*\{\s*display:\s*none;/,
    );

    // Collapses dropzone when items.length >= 1, adds + Add more in queueToolbar, keeps hidden input mounted
    assert.match(
      uploadPanelJsx,
      /\{items\.length === 0 && \(\s*<div className=\{styles\.dropzoneWrap\}>/,
    );
    assert.match(uploadPanelJsx, /upload\.addMoreFiles/);
    assert.match(uploadPanelJsx, /styles\.wrapDragActive/);

    // Permanent hint paragraphs replaced with InfoHint; idle health banner hidden
    assert.doesNotMatch(uploadPanelJsx, /styles\.optionHint/);
    assert.doesNotMatch(uploadPanelJsx, /<p[^>]*styles\.softLimitBody/);
    assert.match(uploadPanelJsx, /<InfoHint[\s\S]*?text=\{limitsText\}/);
    assert.match(uploadPanelJsx, /<InfoHint[\s\S]*?text=\{stripGpsHintText\}/);
    assert.match(
      uploadPanelJsx,
      /<InfoHint[\s\S]*?text=\{t\('upload\.softLimitBody'\)\}/,
    );
    assert.match(
      uploadPanelJsx,
      /if \(health\.status !== 'busy' && health\.status !== 'low_disk'\)\s*\{\s*return null;\s*\}/,
    );

    // StrictMode-safe WeakSet dedupe for initialFiles
    assert.match(uploadPanelJsx, /initialFiles = null,/);
    assert.match(uploadPanelJsx, /onConsumeInitialFiles,/);
    assert.match(
      uploadPanelJsx,
      /const consumedInitialFilesRef = useRef\(new WeakSet\(\)\);/,
    );
  });

  it('collapses DropUploadPage dropzone on >= 1 file and moves limits & privacy copy into InfoHint', () => {
    assert.match(
      dropPageJsx,
      /import InfoHint from '\.\.\/\.\.\/components\/InfoHint\/InfoHint'/,
    );
    assert.match(
      dropPageJsx,
      /\{queue\.length === 0 && \(\s*<div className=\{styles\.dropzoneWrap\}>/,
    );
    assert.match(dropPageJsx, /drop\.addMore/);
    assert.match(dropPageJsx, /styles\.formBodyDragActive/);
    assert.match(dropPageCss, /\.formBodyDragActive\s*\{/);
    assert.match(dropPageJsx, /<InfoHint[\s\S]*?drop\.dropzoneSub/);
    assert.match(dropPageJsx, /drop\.privacyBadge/);
    assert.match(
      dropPageJsx,
      /<InfoHint[\s\S]*?text=\{t\('drop\.privacyFooter'\)\}/,
    );
  });

  it('wires UploadContext stashPendingEditorFiles/consumePendingEditorFiles with TTL and abortEverything cleanup', () => {
    assert.match(
      uploadContextJsx,
      /const PENDING_EDITOR_FILES_TTL_MS = 60_000;/,
    );
    assert.match(
      uploadContextJsx,
      /const pendingEditorFilesRef = useRef\(null\);/,
    );
    assert.match(
      uploadContextJsx,
      /abortEverything[\s\S]*?pendingEditorFilesRef\.current = null;/,
    );
    assert.match(
      uploadContextJsx,
      /const stashPendingEditorFiles = useCallback/,
    );
    assert.match(
      uploadContextJsx,
      /const consumePendingEditorFiles = useCallback/,
    );
    assert.match(
      uploadContextJsx,
      /Date\.now\(\) - entry\.ts < PENDING_EDITOR_FILES_TTL_MS/,
    );
  });

  it('redirects GalleryView + Add and drag-drop to /edit/:prefix?upload=1 and removes QuickUploadDrawer completely', () => {
    assert.match(
      galleryViewJsx,
      /stashPendingEditorFiles\?\.\(prefixKey,\s*files\)/,
    );
    assert.match(galleryViewJsx, /nav\(`\/edit\/\$\{prefixKey\}\?upload=1`\)/);
    assert.doesNotMatch(galleryViewJsx, /QuickUploadDrawer/);

    const qudDir = path.join(FRONTEND_DIR, 'src/components/QuickUploadDrawer');
    assert.equal(
      fs.existsSync(qudDir),
      false,
      'QuickUploadDrawer directory must be deleted',
    );

    const allSrcFiles = walkFiles(path.join(FRONTEND_DIR, 'src'), (_p, name) =>
      /\.(?:js|jsx|css)$/.test(name),
    );
    for (const filePath of allSrcFiles) {
      const content = fs.readFileSync(filePath, 'utf8');
      assert.equal(
        content.includes('QuickUploadDrawer'),
        false,
        `Stale QuickUploadDrawer reference found in ${filePath}`,
      );
    }
  });
});

describe('V6 LocationPicker quick presets & unambiguous CTA hierarchy', () => {
  const jsx = readFrontend('src/components/PhotoMap/LocationPicker.jsx');

  it('uses Quick presets copy, demoted preset trigger in header, InfoHint popovers, and no competing bare Save button', () => {
    assert.equal(ru['places.heading'], 'Быстрые шаблоны');
    assert.equal(en['places.heading'], 'Quick presets');
    assert.equal(ru['places.saveBtn'], 'Добавить шаблон');
    assert.equal(en['places.saveBtn'], 'Add preset');
    assert.notEqual(ru['places.saveBtn'], ru['common.save']);
    assert.notEqual(en['places.saveBtn'], en['common.save']);

    assert.match(jsx, /import InfoHint from '\.\.\/InfoHint\/InfoHint'/);
    assert.match(jsx, /<InfoHint[\s\S]*?text=\{t\('places\.headingHint'\)\}/);
    assert.match(jsx, /<InfoHint[\s\S]*?text=\{t\('places\.pickHint'\)\}/);
    assert.match(
      jsx,
      /placesHeader[\s\S]*?saveTriggerBtn[\s\S]*?places\.saveCurrentBtn/,
    );
    assert.match(jsx, /places\.saveBtn/);
    assert.doesNotMatch(jsx, /t\('places\.empty'\)/);
  });
});

describe('V6 GalleryEdit — Clean Album Manager cards, per-tile GPS, unified Geo Modal & ?upload=1 handoff', () => {
  const jsx = readFrontend('src/pages/Gallery/GalleryEdit.jsx');
  const css = readFrontend('src/pages/Gallery/GalleryEdit.module.css');

  it('implements collapsible + New Album and single-select expandable Album Manager cards', () => {
    assert.match(jsx, /galleryEdit\.newAlbumBtn/);
    assert.match(jsx, /FolderPlus/);
    assert.match(jsx, /createFormOpen/);
    assert.match(jsx, /selectedCardId === card\.id/);
    assert.match(jsx, /aria-expanded=\{isSelected\}/);
    assert.match(jsx, /galleryEdit\.cardActionsAria/);

    // Clear unambiguous actions: Edit -> /edit/:path (tagging edit-list origin), Open album -> /:path, Rename -> inline
    assert.match(
      jsx,
      /onNavigate\(`\/edit\/\$\{cleanCardPath\}`,\s*\{\s*state:\s*\{\s*from:\s*'edit-list'\s*\},?\s*\}\)[\s\S]*?galleryEdit\.editAlbumBtn/,
    );
    assert.match(
      jsx,
      /onNavigate\(`\/\$\{cleanCardPath\}`\)[\s\S]*?galleryEdit\.openAlbum/,
    );
    assert.match(jsx, /onStartRename\(card\)[\s\S]*?galleryEdit\.renameAlbum/);

    const gridBlock = extractCssBlock(css, '\\.albumCardsGrid');
    assert.ok(gridBlock, 'Expected .albumCardsGrid block');
    assert.match(gridBlock, /align-items:\s*start;/);
  });

  it('uses passive GPS badge on EditableMediaTile, unified single/batch Geo Modal from sticky bar, clean Album Map & Trash InfoHint', () => {
    // Passive GPS badge in unified EditableMediaTile (zero clickable tile buttons)
    assert.match(
      jsx,
      /<span[\s\S]*?role="img"[\s\S]*?styles\.tileGpsBadge[\s\S]*?edit\.tileHasGpsAria/,
    );
    assert.doesNotMatch(jsx, /styles\.tileGpsBtn\b/);
    assert.doesNotMatch(jsx, /onOpenSingleGeo/);

    // Unified single/batch Geo Modal (1 selected photo sets singleGeoTargetKey automatically)
    assert.match(
      jsx,
      /const handleOpenBatchGeoModal = useCallback\([\s\S]*?if \(selectedKeys\.size === 1\) \{[\s\S]*?setSingleGeoTargetKey\(singleKey\);/,
    );
    assert.match(jsx, /const isSingleGeoMode = Boolean\(singleGeoTargetKey\);/);
    assert.match(jsx, /edit\.batchGeoSingleTitle/);
    assert.match(jsx, /edit\.batchGeoApplySingle/);
    assert.match(jsx, /edit\.batchGeoClear/);
    assert.match(jsx, /<InfoHint[\s\S]*?text=\{t\('edit\.batchGeoHint'\)\}/);

    // Album map section: InfoHint sibling, zero duplicate clear/coords/hint controls
    assert.match(jsx, /<InfoHint[\s\S]*?text=\{t\('map\.editAlbumPinHint'\)\}/);
    assert.doesNotMatch(jsx, /map\.editPickHint/);
    assert.doesNotMatch(jsx, /map\.editPickedCoords/);
    assert.doesNotMatch(jsx, /map\.editClearPin/);
    assert.match(jsx, /map\.editSaveMap/);

    // Compact trash heading with InfoHint
    assert.match(jsx, /galleryEdit\.inTrashShortTitle/);
    assert.match(
      jsx,
      /<InfoHint[\s\S]*?text=\{t\('galleryEdit\.inTrashFolderTitle'\)\}/,
    );
  });

  it('handles ?upload=1 smooth scroll/focus/highlight and stashed drag-drop file handoff', () => {
    assert.match(jsx, /consumePendingEditorFiles\?\.\(targetPathFromUrl\)/);
    assert.match(jsx, /initialFiles=\{handoffFiles\}/);
    assert.match(jsx, /params\.get\('upload'\) !== '1'/);
    assert.match(jsx, /params\.delete\('upload'\)/);
    assert.match(
      jsx,
      /nav\(nextUrl,\s*\{\s*replace:\s*true,\s*state:\s*location\.state\s*\}\)/,
    );
    assert.match(jsx, /node\.scrollIntoView\(/);
    assert.match(jsx, /node\.focus\?\.\(\{\s*preventScroll:\s*true\s*\}\)/);
    assert.match(jsx, /setUploadHighlight\(true\)/);
  });
});

describe('V6 Global Hygiene — Pure LF, 0 rem across all module.css, 0 fullscreen backdrop-filter & i18n parity', () => {
  it('enforces 0 rem across ALL frontend/src/**/*.module.css and 0 backdrop-filter across all V6 CSS modules', () => {
    const allModuleCss = walkFiles(path.join(FRONTEND_DIR, 'src'), (_p, name) =>
      name.endsWith('.module.css'),
    );
    assert.ok(allModuleCss.length > 0, 'Expected CSS module files');

    for (const filePath of allModuleCss) {
      const raw = fs.readFileSync(filePath, 'utf8');
      assert.equal(raw.includes('\r'), false, `${filePath} must use pure LF`);
      const clean = stripCssComments(raw);
      assert.doesNotMatch(
        clean,
        /\b\d*\.?\d+rem\b/i,
        `Forbidden rem unit found in ${filePath}`,
      );
    }

    const v6CssModules = [
      'src/components/InfoHint/InfoHint.module.css',
      'src/components/Lightbox/Lightbox.module.css',
      'src/components/PhotoMap/LocationPicker.module.css',
      'src/components/PhotoMap/PhotoMapModal.module.css',
      'src/components/ShareModal/ShareModal.module.css',
      'src/components/UploadPanel/UploadPanel.module.css',
      'src/pages/Drop/DropUploadPage.module.css',
      'src/pages/Gallery/GalleryEdit.module.css',
      'src/pages/Gallery/GalleryView.module.css',
    ];
    for (const rel of v6CssModules) {
      const clean = stripCssComments(readFrontend(rel));
      assert.doesNotMatch(
        clean,
        /backdrop-filter\s*:/i,
        `${rel} must never use backdrop-filter`,
      );
    }
  });

  it('enforces pure LF across all V6 modified/new files and RU/EN i18n key parity', () => {
    const v6Files = [
      'frontend/index.html',
      'frontend/vite.config.js',
      'caddy/Caddyfile',
      'caddy/Dockerfile',
      'docker-compose.yaml',
      'frontend/src/i18n/index.js',
      'frontend/src/i18n/ru.js',
      'frontend/src/i18n/en.js',
      'frontend/src/components/BrandLogo/BrandLogo.jsx',
      'frontend/src/components/useDialogA11y.js',
      'frontend/src/components/InfoHint/InfoHint.jsx',
      'frontend/src/components/InfoHint/InfoHint.module.css',
      'frontend/src/components/Lightbox/Lightbox.jsx',
      'frontend/src/components/Lightbox/Lightbox.module.css',
      'frontend/src/components/PhotoMap/LocationPicker.jsx',
      'frontend/src/components/PhotoMap/LocationPicker.module.css',
      'frontend/src/components/PhotoMap/PhotoMapModal.jsx',
      'frontend/src/components/PhotoMap/PhotoMapModal.module.css',
      'frontend/src/components/ShareModal/ShareModal.module.css',
      'frontend/src/components/UploadPanel/UploadPanel.jsx',
      'frontend/src/components/UploadPanel/UploadPanel.module.css',
      'frontend/src/context/UploadContext.jsx',
      'frontend/src/pages/Drop/DropUploadPage.jsx',
      'frontend/src/pages/Drop/DropUploadPage.module.css',
      'frontend/src/pages/Gallery/GalleryEdit.jsx',
      'frontend/src/pages/Gallery/GalleryEdit.module.css',
      'frontend/src/pages/Gallery/GalleryView.jsx',
      'frontend/src/pages/Gallery/GalleryView.module.css',
      'frontend/src/pages/Map/PlaceGalleryPage.jsx',
      'frontend/test/v6UxAndBugs.test.mjs',
    ];
    for (const rel of v6Files) {
      const content = readRepo(rel);
      assert.equal(content.includes('\r'), false, `${rel} must use pure LF`);
    }

    const ruKeys = Object.keys(ru).sort();
    const enKeys = Object.keys(en).sort();
    assert.deepEqual(
      ruKeys,
      enKeys,
      'ru.js and en.js must have 100% identical key sets',
    );
  });
});

describe('V6 Audit-Fix Regressions (#569 & #570)', () => {
  it('guards useDialogA11y keydown with event.defaultPrevented and stops native propagation on LocationPicker preset Escape', () => {
    const dialogA11yJs = readFrontend('src/components/useDialogA11y.js');
    const pickerJsx = readFrontend(
      'src/components/PhotoMap/LocationPicker.jsx',
    );

    // useDialogA11y must bail immediately when a child handler already prevented Escape/keydown
    assert.match(
      dialogA11yJs,
      /const onKeyDown = \(event\) => \{\s*if \(event\.defaultPrevented\) return;\s*if \(!isTopmostDialog\(\)\) return;/,
    );

    // LocationPicker inline preset input Escape handler must stop both React & native propagation
    assert.match(
      pickerJsx,
      /else if \(e\.key === 'Escape'\) \{\s*e\.preventDefault\(\);\s*e\.stopPropagation\(\);\s*e\.nativeEvent\?\.stopPropagation\?\.\(\);\s*setSaveFormOpen\(false\);/,
    );
  });

  it('gates UploadPanel initialFiles consumption on configLoaded and wires uploadConfigLoaded + handleConsumeInitialFiles in GalleryEdit', () => {
    const uploadPanelJsx = readFrontend(
      'src/components/UploadPanel/UploadPanel.jsx',
    );
    const galleryEditJsx = readFrontend('src/pages/Gallery/GalleryEdit.jsx');

    assert.match(uploadPanelJsx, /configLoaded = true,/);
    assert.match(
      uploadPanelJsx,
      /useEffect\(\(\) => \{\s*if \(\s*!configLoaded \|\|\s*isBusy \|\|\s*!initialFiles \|\|\s*typeof onAddFilesRef\.current !== 'function'\s*\) \{\s*return;\s*\}[\s\S]*?consumedInitialFilesRef\.current\.has\(file\)[\s\S]*?consumedInitialFilesRef\.current\.add\(file\)[\s\S]*?onAddFilesRef\.current\(fresh\);\s*onConsumeInitialFilesRef\.current\?\.\(\);\s*\}\s*\},\s*\[initialFiles,\s*isBusy,\s*configLoaded\]\);/,
    );

    assert.match(
      galleryEditJsx,
      /const \[uploadConfigLoaded,\s*setUploadConfigLoaded\] = useState\(false\);/,
    );
    assert.match(
      galleryEditJsx,
      /finally \{\s*if \(isMountedRef\.current && !controller\.signal\.aborted\) \{\s*setUploadConfigLoaded\(true\);\s*\}\s*\}/,
    );
    assert.match(
      galleryEditJsx,
      /const handleConsumeInitialFiles = useCallback\(\(\) => \{\s*setHandoffFilesState\(\(prev\) =>\s*prev\.files \? \{ folderPath: '', files: null \} : prev,?\s*\);\s*\},\s*\[\]\);/,
    );
    assert.match(
      galleryEditJsx,
      /<UploadPanel[\s\S]*?initialFiles=\{handoffFiles\}[\s\S]*?onConsumeInitialFiles=\{handleConsumeInitialFiles\}[\s\S]*?configLoaded=\{uploadConfigLoaded\}/,
    );
  });

  it('prevents UploadPanel .nameRow/.fileSize flex overflow and allows multi-line ShareModal .scopeBtn labels', () => {
    const uploadCss = readFrontend(
      'src/components/UploadPanel/UploadPanel.module.css',
    );
    const shareCss = readFrontend(
      'src/components/ShareModal/ShareModal.module.css',
    );

    const nameRowBlock = extractCssBlock(uploadCss, '\\.nameRow');
    assert.ok(nameRowBlock, 'Expected .nameRow CSS block');
    assert.match(nameRowBlock, /min-width:\s*0;/);

    const fileSizeBlock = extractCssBlock(uploadCss, '\\.fileSize');
    assert.ok(fileSizeBlock, 'Expected .fileSize CSS block');
    assert.match(fileSizeBlock, /flex-shrink:\s*0;/);

    const scopeBtnBlock = extractCssBlock(shareCss, '\\.scopeBtn');
    assert.ok(scopeBtnBlock, 'Expected .scopeBtn CSS block');
    assert.match(scopeBtnBlock, /min-height:\s*32px;/);
    assert.match(scopeBtnBlock, /height:\s*auto;/);
    assert.match(scopeBtnBlock, /display:\s*inline-flex;/);
    assert.match(scopeBtnBlock, /align-items:\s*center;/);
    assert.match(scopeBtnBlock, /justify-content:\s*center;/);
    assert.match(scopeBtnBlock, /line-height:\s*1\.25;/);
  });

  it('hardens InfoHint with stopImmediatePropagation, hover-aware focus restoration, single-open event, and focusout dismissal', () => {
    const jsx = readFrontend('src/components/InfoHint/InfoHint.jsx');

    assert.match(jsx, /const INFO_HINT_OPEN_EVENT = 'pg:infohint-open';/);
    assert.match(jsx, /const openedByHoverRef = useRef\(false\);/);
    assert.match(
      jsx,
      /window\.dispatchEvent\(\s*new CustomEvent\(INFO_HINT_OPEN_EVENT,\s*\{\s*detail:\s*\{\s*instanceId:\s*popoverId\s*\},?\s*\}\)/,
    );
    assert.match(
      jsx,
      /if \(event\.key === 'Escape'\) \{\s*const shouldRestoreFocus = !openedByHoverRef\.current;\s*event\.preventDefault\(\);\s*event\.stopPropagation\(\);\s*event\.stopImmediatePropagation\?\.\(\);\s*closeHint\(\);\s*if \(shouldRestoreFocus\) \{\s*triggerRef\.current\?\.focus\?\.\(\);\s*\}\s*\}/,
    );
    assert.match(
      jsx,
      /const onOtherHintOpen = \(event\) => \{\s*if \(event\?\.detail\?\.instanceId !== popoverId\) \{\s*closeHint\(\);\s*\}\s*\};/,
    );
    assert.match(
      jsx,
      /window\.addEventListener\(INFO_HINT_OPEN_EVENT,\s*onOtherHintOpen\);/,
    );
    assert.match(
      jsx,
      /const onFocusOut = \(event\) => \{[\s\S]*?const nextTarget = event\.relatedTarget;[\s\S]*?rootRef\.current\?\.contains\(nextTarget\) \|\|\s*popoverRef\.current\?\.contains\(nextTarget\)[\s\S]*?closeHint\(\);/,
    );
    assert.match(
      jsx,
      /rootEl\?\.addEventListener\('focusout',\s*onFocusOut\);/,
    );
    assert.match(
      jsx,
      /popoverEl\?\.addEventListener\('focusout',\s*onFocusOut\);/,
    );
  });

  it('uses functional replacers in vite.config.js and preserves $& / $$ / $1 literally in transformIndexHtml', async () => {
    const viteConfigSrc = readFrontend('vite.config.js');
    assert.match(
      viteConfigSrc,
      /\.replace\(\/%VITE_APP_NAME%\/g,\s*\(\) => escapedName\)/,
    );
    assert.match(
      viteConfigSrc,
      /\.replace\(\s*\/%VITE_PROTOCOL%%VITE_DOMAIN%\\\/\/g,\s*\(\) => escapedOgUrl,?\s*\)/,
    );

    const prevEnv = {
      VITE_APP_NAME: process.env.VITE_APP_NAME,
      VITE_DEFAULT_LANGUAGE: process.env.VITE_DEFAULT_LANGUAGE,
      VITE_PROTOCOL: process.env.VITE_PROTOCOL,
      VITE_DOMAIN: process.env.VITE_DOMAIN,
    };

    try {
      process.env.VITE_APP_NAME = 'A&B $& $$ $1 Gallery';
      process.env.VITE_DEFAULT_LANGUAGE = 'en';
      process.env.VITE_PROTOCOL = 'https';
      process.env.VITE_DOMAIN = 'gallery.example.com';

      const viteConfigMod = await import('../vite.config.js');
      const config = viteConfigMod.default({
        mode: 'production',
        command: 'build',
      });
      const appMeta = config.plugins.find((p) => p && p.name === 'app-meta');
      assert.ok(appMeta, 'Expected app-meta Vite plugin');

      const sampleHtml = [
        '<html lang="%VITE_DEFAULT_LANGUAGE%">',
        '<title>%VITE_APP_NAME%</title>',
        '<meta property="og:title" content="%VITE_APP_NAME%" />',
        '<meta property="og:url" content="%VITE_PROTOCOL%%VITE_DOMAIN%/" />',
        '</html>',
      ].join('\n');

      const transformed = appMeta.transformIndexHtml.handler(sampleHtml);
      assert.ok(
        transformed.includes('<title>A&amp;B $&amp; $$ $1 Gallery</title>'),
        `Expected literal $& / $$ / $1 preservation in title, got: ${transformed}`,
      );
      assert.ok(
        transformed.includes('content="A&amp;B $&amp; $$ $1 Gallery"'),
        'Expected literal $& / $$ / $1 preservation in og:title',
      );
      assert.equal(
        transformed.includes('%VITE_APP_NAME%'),
        false,
        '$& must never re-inject the %VITE_APP_NAME% placeholder',
      );
      assert.ok(
        transformed.includes(
          '<meta property="og:url" content="https://gallery.example.com/" />',
        ),
        'Expected safe og:url substitution',
      );

      // Directly verify functional replacer semantics for escapedOgUrl containing $& and $$
      const syntheticOgUrl = 'https://example.com/$&/$$/';
      const ogOut =
        '<meta property="og:url" content="%VITE_PROTOCOL%%VITE_DOMAIN%/" />'.replace(
          /%VITE_PROTOCOL%%VITE_DOMAIN%\//g,
          () => syntheticOgUrl,
        );
      assert.equal(
        ogOut,
        '<meta property="og:url" content="https://example.com/$&/$$/" />',
      );
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
    }
  });

  it('fixes Lightbox z-index layering, menuOpen/infoOpen mutual exclusion, unmount-safe GPS callback, allowClear={false}, and video_?\\d+ regex', () => {
    const lightboxCss = readFrontend(
      'src/components/Lightbox/Lightbox.module.css',
    );
    const lightboxJsx = readFrontend('src/components/Lightbox/Lightbox.jsx');
    const helpers = loadLightboxPureHelpers();

    // .topBar (10005) always paints above .infoDrawer (10004)
    const topBarBlock = extractCssBlock(lightboxCss, '\\.topBar');
    const infoDrawerBlock = extractCssBlock(lightboxCss, '\\.infoDrawer');
    assert.ok(topBarBlock, 'Expected .topBar block');
    assert.ok(infoDrawerBlock, 'Expected .infoDrawer block');
    assert.match(topBarBlock, /z-index:\s*10005;/);
    assert.match(infoDrawerBlock, /z-index:\s*10004;/);

    // Mutually exclusive menuOpen / infoOpen across click, ArrowDown/Up, KeyI, and toggle
    assert.match(
      lightboxJsx,
      /if \(!menuOpen\) \{\s*setInfoOpen\(false\);\s*setMenuOpen\(true\);\s*\} else \{\s*setMenuOpen\(false\);\s*\}/,
    );
    assert.match(
      lightboxJsx,
      /handleMenuTriggerKeyDown[\s\S]*?menuFocusTargetRef\.current = 'first';\s*setInfoOpen\(false\);\s*setMenuOpen\(true\);[\s\S]*?menuFocusTargetRef\.current = 'last';\s*setInfoOpen\(false\);\s*setMenuOpen\(true\);/,
    );
    assert.match(
      lightboxJsx,
      /if \(e\.code === 'KeyI' \|\| e\.key === 'i' \|\| e\.key === 'I'\) \{\s*e\.preventDefault\(\);\s*if \(!infoOpen\) \{\s*setMenuOpen\(false\);\s*setInfoOpen\(true\);\s*\} else \{\s*setInfoOpen\(false\);\s*\}\s*\}/,
    );
    assert.match(
      lightboxJsx,
      /const handleActionToggleInfo = useCallback\(\(\) => \{\s*setMenuOpen\(false\);\s*setInfoOpen\(\(prev\) => !prev\);\s*\},\s*\[\]\);/,
    );

    // Parent onUpdateItemLocation runs BEFORE isMountedRef guard in submitPhotoLocation & handleClearLocation
    const submitStart = lightboxJsx.indexOf('const submitPhotoLocation =');
    const clearStart = lightboxJsx.indexOf('const handleClearLocation =');
    const shareStart = lightboxJsx.indexOf('const handleActionShare =');
    assert.ok(
      submitStart > 0 && clearStart > submitStart && shareStart > clearStart,
      'Expected submitPhotoLocation and handleClearLocation blocks',
    );
    const submitSlice = lightboxJsx.slice(submitStart, clearStart);
    const submitCallbackIdx = submitSlice.indexOf(
      'onUpdateItemLocation(targetKey, nextLat, nextLon)',
    );
    const submitMountedGuardIdx = submitSlice.indexOf(
      'if (!isMountedRef.current) return;',
    );
    const submitLocalStateIdx = submitSlice.indexOf(
      'setLocationOverridesByKey',
    );
    assert.ok(
      submitCallbackIdx > 0 &&
        submitMountedGuardIdx > submitCallbackIdx &&
        submitLocalStateIdx > submitMountedGuardIdx,
      'submitPhotoLocation must invoke onUpdateItemLocation before isMountedRef guard and keep local setState after it',
    );

    const clearSlice = lightboxJsx.slice(clearStart, shareStart);
    const clearCallbackIdx = clearSlice.indexOf(
      'onUpdateItemLocation(targetKey, null, null)',
    );
    const clearMountedGuardIdx = clearSlice.indexOf(
      'if (!isMountedRef.current) return;',
    );
    const clearLocalStateIdx = clearSlice.indexOf('setLocationOverridesByKey');
    assert.ok(
      clearCallbackIdx > 0 &&
        clearMountedGuardIdx > clearCallbackIdx &&
        clearLocalStateIdx > clearMountedGuardIdx,
      'handleClearLocation must invoke onUpdateItemLocation before isMountedRef guard and keep local setState after it',
    );

    // LocationPicker in Lightbox Photo Geo Modal explicitly disables redundant allowClear
    assert.match(
      lightboxJsx,
      /<LazyLocationPicker[\s\S]*?canManagePlaces[\s\S]*?allowClear=\{false\}/,
    );

    // video_?\d+ stage-strip regex works for both video1080 and video_1080 prefixes
    assert.match(
      lightboxJsx,
      /\^\(\?:preview\|original_photo\|original_video\|original\|screen\\d\+\|video_\?\\d\+\)\\\//,
    );
    assert.equal(
      helpers.extractFolderPathFromKey('video_1080/2026/kotor/clip.mp4'),
      '2026/kotor',
    );
    assert.equal(
      helpers.extractFolderPathFromKey('video1080/2026/kotor/clip.mp4'),
      '2026/kotor',
    );
  });

  it('sets allowClear={false} on GalleryEdit Photo Geo Modal LocationPicker while retaining allowClear on Album Map', () => {
    const jsx = readFrontend('src/pages/Gallery/GalleryEdit.jsx');

    const albumPickerMatch = jsx.match(
      /<LocationPicker\s+value=\{pickedAlbumPoint\}[\s\S]*?\/>/,
    );
    assert.ok(albumPickerMatch, 'Expected Album Map LocationPicker');
    assert.match(albumPickerMatch[0], /\ballowClear\b(?!=\{false\})/);

    const photoGeoPickerMatch = jsx.match(
      /<LocationPicker\s+value=\{batchGeoPoint\}[\s\S]*?\/>/,
    );
    assert.ok(photoGeoPickerMatch, 'Expected Photo Geo Modal LocationPicker');
    assert.match(photoGeoPickerMatch[0], /\ballowClear=\{false\}/);
  });

  it('evicts items and clamps counts/albums/lightbox in PlaceGalleryPage on GPS clear or move outside effectiveRadiusM', () => {
    const jsx = readFrontend('src/pages/Map/PlaceGalleryPage.jsx');
    const helpers = loadPlaceGalleryHelpers();

    // Unit-test haversineMeters helper (Earth radius 6,371,000 m)
    assert.equal(
      helpers.haversineMeters(42.4247, 18.7712, 42.4247, 18.7712),
      0,
    );
    const dist1km = helpers.haversineMeters(42.4247, 18.7712, 42.4337, 18.7712);
    assert.ok(
      dist1km > 995 && dist1km < 1006,
      `Expected ~1000.7m for 0.009 deg lat, got ${dist1km}`,
    );
    const antipodal = helpers.haversineMeters(0, 0, 0, 180);
    assert.ok(
      Number.isFinite(antipodal) && Math.abs(antipodal - Math.PI * 6371000) < 1,
      `Expected finite half-circumference, got ${antipodal}`,
    );

    // Stage-strip regex handles both video1080 and video_1080
    assert.match(
      jsx,
      /\^\(\?:preview\|original_photo\|original_video\|original\|screen\\d\+\|video_\?\\d\+\)\\\//,
    );

    // Radius check + in-place patch vs eviction + count/album/lightbox clamping
    assert.match(
      jsx,
      /const stillMatchesPlace =\s*hasNextCoords &&\s*\(!hasCenterCoords \|\|\s*haversineMeters\(\s*placeCenterLat,\s*placeCenterLon,\s*normalizedLat,\s*normalizedLon,?\s*\) <= placeRadiusM\);/,
    );
    assert.match(
      jsx,
      /const nextItems = currentItems\.filter\(\(it\) => it\.key !== targetKey\);[\s\S]*?setTotalCount\(\(prev\) => Math\.max\(0,\s*prev - 1\)\);[\s\S]*?setVideoTotal[\s\S]*?setPhotoTotal[\s\S]*?setAlbums\([\s\S]*?\.filter\(\(album\) => album\.count > 0\)/,
    );
    assert.match(
      jsx,
      /setNextOffset\(\(prev\) =>\s*prev !== null \? Math\.max\(0,\s*prev - 1\) : null,?\s*\);[\s\S]*?if \(nextLength === 0\) \{\s*setOpenIndex\(-1\);\s*setActiveLightboxIndex\(-1\);\s*\} else \{[\s\S]*?Math\.min\(prev,\s*nextLength - 1\)[\s\S]*?Math\.min\(preferred,\s*nextLength - 1\)/,
    );
  });
});
