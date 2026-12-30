import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  Accessibility,
  AutoScroller,
  Feedback,
  defaultPreset,
} from '@dnd-kit/dom';
import { resolveCustomizable } from '@dnd-kit/abstract';
import {
  COLLAGE_BG_HEX,
  COLLAGE_GAP_PX,
  COLLAGE_HEIGHT,
  COLLAGE_LAYOUTS,
  COLLAGE_MAX_ITEMS,
  COLLAGE_MIN_ITEMS,
  COLLAGE_WIDTH,
  computeCollageCells,
} from '../src/utils/collageLayout.js';
import en from '../src/i18n/en.js';
import ru from '../src/i18n/ru.js';
import { translate } from '../src/i18n/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(FRONTEND_DIR, '..');

function readFrontend(relPath) {
  return fs.readFileSync(path.join(FRONTEND_DIR, relPath), 'utf8');
}

function readFrontendBuffer(relPath) {
  return fs.readFileSync(path.join(FRONTEND_DIR, relPath));
}

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function extractBalancedBlock(source, marker, openCh = '{', closeCh = '}') {
  const startIdx = source.indexOf(marker);
  assert.notEqual(startIdx, -1, `Expected to find marker: ${marker}`);
  const openIdx = source.indexOf(openCh, startIdx);
  assert.notEqual(openIdx, -1, `Expected ${openCh} after marker: ${marker}`);
  let depth = 0;
  for (let i = openIdx; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) {
        return source.slice(startIdx, i + 1);
      }
    }
  }
  assert.fail(`Unbalanced ${openCh}${closeCh} block for marker: ${marker}`);
}

function extractPlaceholders(str) {
  return Array.from(
    new Set((String(str).match(/\{[a-zA-Z0-9_]+\}/g) || []).sort()),
  );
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

// =========================================================================
// 1. Unified Cover Modal (1-photo set-cover + 2..10 collage, 2-tab mobile,
//    2-col desktop, single-row .styleRow, zero .previewBadge, pad = 0 108/108)
// =========================================================================

describe('V12 Unified Cover Modal & Flush pad=0 Collage Geometry', () => {
  const modalJsx = readFrontend(
    'src/components/CoverCollageModal/CoverCollageModal.jsx',
  );
  const modalCss = readFrontend(
    'src/components/CoverCollageModal/CoverCollageModal.module.css',
  );
  const editJsx = readFrontend('src/pages/Gallery/GalleryEdit.jsx');

  it('enforces pad=0 flush outer edges and 108/108 pixel-for-pixel FE/BE parity across all counts, layouts & gaps', async () => {
    const backendLayout = await import(
      pathToFileURL(path.join(REPO_ROOT, 'backend/utils/collageLayout.js')).href
    );

    const feSrc = readFrontend('src/utils/collageLayout.js');
    assert.match(feSrc, /\bconst pad = 0;/);

    const gaps = Object.keys(COLLAGE_GAP_PX);
    let checked = 0;

    for (
      let count = COLLAGE_MIN_ITEMS;
      count <= COLLAGE_MAX_ITEMS;
      count += 1
    ) {
      for (const layout of COLLAGE_LAYOUTS) {
        for (const gap of gaps) {
          checked += 1;
          const gapPx = COLLAGE_GAP_PX[gap];
          const label = `count=${count} layout=${layout} gap=${gap}`;
          const feCells = computeCollageCells({
            count,
            width: COLLAGE_WIDTH,
            height: COLLAGE_HEIGHT,
            layout,
            gap,
          });
          const beCells = backendLayout.computeCollageCells({
            count,
            width: COLLAGE_WIDTH,
            height: COLLAGE_HEIGHT,
            layout,
            gap,
          });

          assert.equal(feCells.length, count, `${label}: exact count`);
          assert.deepEqual(feCells, beCells, `${label}: BE/FE parity`);

          let minX = Infinity;
          let minY = Infinity;
          let maxX = -Infinity;
          let maxY = -Infinity;

          for (let i = 0; i < feCells.length; i += 1) {
            const cell = feCells[i];
            assert.ok(
              Number.isInteger(cell.x) &&
                Number.isInteger(cell.y) &&
                Number.isInteger(cell.width) &&
                Number.isInteger(cell.height),
              `${label} cell[${i}]: integer rect`,
            );
            assert.ok(
              cell.width >= 16 && cell.height >= 16,
              `${label} cell[${i}]: >= 16px`,
            );
            minX = Math.min(minX, cell.x);
            minY = Math.min(minY, cell.y);
            maxX = Math.max(maxX, cell.x + cell.width);
            maxY = Math.max(maxY, cell.y + cell.height);

            for (let j = i + 1; j < feCells.length; j += 1) {
              const other = feCells[j];
              const sep =
                cell.x + cell.width + gapPx <= other.x ||
                other.x + other.width + gapPx <= cell.x ||
                cell.y + cell.height + gapPx <= other.y ||
                other.y + other.height + gapPx <= cell.y;
              assert.ok(sep, `${label}: inner gap=${gapPx} between ${i}&${j}`);
            }
          }

          assert.equal(minX, 0, `${label}: flush left=0`);
          assert.equal(minY, 0, `${label}: flush top=0`);
          assert.equal(maxX, COLLAGE_WIDTH, `${label}: flush right=800`);
          assert.equal(maxY, COLLAGE_HEIGHT, `${label}: flush bottom=600`);
        }
      }
    }

    assert.equal(checked, 108);
  });

  it('supports unified 1-photo POST /api/gallery/set-cover ({ path, previewKey }) and 2..10 POST /api/gallery/cover-collage', () => {
    // Runtime check for normalizeCoverKey helper used for currentCoverKey pre-selection
    const normalizeFnSrc = extractBalancedBlock(
      modalJsx,
      'function normalizeCoverKey(',
    );
    const normalizeCoverKey = new Function(
      `${normalizeFnSrc}; return normalizeCoverKey;`,
    )();
    assert.equal(
      normalizeCoverKey('2026/trip/1.webp'),
      'preview/2026/trip/1.webp',
    );
    assert.equal(
      normalizeCoverKey('/preview/2026/trip/1.webp'),
      'preview/2026/trip/1.webp',
    );
    assert.equal(
      normalizeCoverKey('covers/2026/trip/collage.webp'),
      'covers/2026/trip/collage.webp',
    );
    assert.equal(normalizeCoverKey(''), '');

    // Endpoints and smart open init with currentCoverKey
    assert.match(
      modalJsx,
      /const SET_COVER_API = '\/api\/gallery\/set-cover';/,
    );
    assert.match(
      modalJsx,
      /const COVER_COLLAGE_API = '\/api\/gallery\/cover-collage';/,
    );
    assert.match(modalJsx, /currentCoverKey = ''/);
    assert.match(modalJsx, /if \(validInitial\.length >= 1\)/);
    assert.match(modalJsx, /itemKeyByNormalizedCover\.get\(/);

    // 1-photo save path calls POST /api/gallery/set-cover with { path: reqFolderPath, previewKey }
    const saveFn = extractBalancedBlock(
      modalJsx,
      'const handleSave = useCallback(',
      '(',
      ')',
    );
    assert.match(
      saveFn,
      /if \(savingRef\.current \|\| selectedKeys\.length < 1\)/,
    );
    assert.match(
      saveFn,
      /if \(countSnapshot === 1\) \{[\s\S]*?csrfFetch\(SET_COVER_API,\s*\{[\s\S]*?method:\s*'POST',[\s\S]*?signal:\s*controller\.signal,[\s\S]*?body:\s*JSON\.stringify\(\{\s*path:\s*reqFolderPath,\s*previewKey:\s*targetKey,?\s*\}\)/,
    );
    assert.match(saveFn, /extractPreviewEtag\(targetItem\)/);
    assert.match(saveFn, /resolvePreviewSrc\(targetItem\)/);
    assert.match(saveFn, /t\('collage\.savedSingleTitle'\)/);
    assert.match(saveFn, /t\('collage\.savedSingleMessage'\)/);

    // 2..10 save path calls POST /api/gallery/cover-collage
    assert.match(
      saveFn,
      /csrfFetch\(COVER_COLLAGE_API,\s*\{[\s\S]*?method:\s*'POST',[\s\S]*?signal:\s*controller\.signal,[\s\S]*?body:\s*JSON\.stringify\(\{\s*folderPath:\s*reqFolderPath,\s*keys:\s*keysSnapshot,\s*layout,\s*gap,\s*radius,\s*background,?\s*\}\)/,
    );
    assert.match(saveFn, /t\('collage\.savedTitle'\)/);
    assert.match(saveFn, /t\('collage\.savedMessage'/);

    // AbortController + generation sequence guard against stale responses on close/folder change/unmount
    assert.match(modalJsx, /const saveAbortRef = useRef\(null\);/);
    assert.match(modalJsx, /const saveSeqRef = useRef\(0\);/);
    assert.match(modalJsx, /const cancelInFlightSave = useCallback\(/);
    assert.match(modalJsx, /saveSeqRef\.current \+= 1;/);
    assert.match(modalJsx, /saveAbortRef\.current\.abort\(\);/);
    assert.match(
      modalJsx,
      /useEffect\(\(\) => \{\s*if \(!open\) \{\s*cancelInFlightSave\(\{ resetState: true \}\);\s*\}\s*return \(\) => \{\s*cancelInFlightSave\(\{ resetState: true \}\);\s*\};\s*\},\s*\[open,\s*folderPath,\s*cancelInFlightSave\]\);/,
    );
    assert.match(saveFn, /const reqSeq = \+\+saveSeqRef\.current;/);
    assert.match(saveFn, /const reqFolderPath = folderPath;/);
    assert.match(saveFn, /const controller = new AbortController\(\);/);
    assert.match(saveFn, /saveAbortRef\.current = controller;/);
    assert.match(
      saveFn,
      /reqSeq !== saveSeqRef\.current \|\|\s*controller\.signal\.aborted/,
    );
    assert.match(saveFn, /err\?\.name === 'AbortError'/);
    assert.match(saveFn, /if \(saveAbortRef\.current === controller\)/);
    assert.match(saveFn, /if \(reqSeq === saveSeqRef\.current\)/);

    // CTA and full-bleed single preview
    assert.match(modalJsx, /t\('collage\.saveSingleBtn'\)/);
    assert.match(modalJsx, /t\('collage\.savingSingleBtn'\)/);
    assert.match(modalJsx, /t\('collage\.saveBtn'\)/);
    assert.match(modalJsx, /t\('collage\.singleModeHint'\)/);
    assert.match(modalJsx, /styles\.previewSingleImg/);
    assert.match(
      modalJsx,
      /disabled=\{selectedKeys\.length < COLLAGE_MIN_ITEMS \|\| saving\}/,
    );

    // GalleryEdit triggers unified cover modal from 1+ photo and passes currentCoverKey
    assert.match(
      editJsx,
      /activeMediaItems\.length < 1[\s\S]*?aria-label=\{t\('collage\.currentCoverAria'\)\}/,
    );
    assert.match(
      editJsx,
      /selectedKeys\.size >= 1 &&\s*selectedKeys\.size <= 10[\s\S]*?styles\.batchCollageBtn/,
    );
    assert.match(
      editJsx,
      /<LazyCoverCollageModal[\s\S]*?currentCoverKey=\{activeCoverKey\}/,
    );
  });

  it('implements mobile 2-tab Кадры/Оформление tablist, desktop 2-col workspace, single-row .styleRow, and removes .previewBadge', () => {
    // Accessible mobile 2-tab switcher (role="tablist", role="tab", ArrowLeft/Right/Home/End)
    assert.match(
      modalJsx,
      /const COMPACT_LAYOUT_QUERY = '\(max-width: 779px\)';/,
    );
    assert.match(modalJsx, /role="tablist"/);
    assert.match(modalJsx, /id="cover-modal-tab-frames"[\s\S]*?role="tab"/);
    assert.match(modalJsx, /id="cover-modal-tab-style"[\s\S]*?role="tab"/);
    assert.match(modalJsx, /t\('collage\.tabFrames'\)/);
    assert.match(modalJsx, /t\('collage\.tabStyle'\)/);
    assert.match(modalJsx, /aria-controls="cover-modal-panel-frames"/);
    assert.match(modalJsx, /aria-controls="cover-modal-panel-style"/);
    assert.match(
      modalJsx,
      /role=\{isCompactLayout \? 'tabpanel' : undefined\}/,
    );
    assert.match(
      modalJsx,
      /event\.key !== 'ArrowLeft' &&[\s\S]*?event\.key !== 'ArrowRight' &&[\s\S]*?event\.key !== 'Home' &&[\s\S]*?event\.key !== 'End'/,
    );

    // Zero .previewBadge clutter anywhere in JSX or CSS
    assert.doesNotMatch(modalJsx, /previewBadge/);
    assert.doesNotMatch(modalCss, /\.previewBadge\b/);

    // Single-row .styleRow (corners + background never wrap/overflow at 320-375px)
    const styleRowBlock = extractBalancedBlock(modalCss, '.styleRow {');
    assert.match(styleRowBlock, /display:\s*flex;/);
    assert.match(styleRowBlock, /flex-wrap:\s*nowrap;/);
    const cornersGroupBlock = extractBalancedBlock(modalCss, '.cornersGroup {');
    assert.match(cornersGroupBlock, /flex:\s*1 1 0;/);
    assert.match(cornersGroupBlock, /min-width:\s*0;/);
    const bgGroupBlock = extractBalancedBlock(modalCss, '.bgGroup {');
    assert.match(bgGroupBlock, /flex:\s*0 0 auto;/);

    // Desktop >= 780px 2-column workspace + mobile tabs hidden
    const desktopBlock = extractBalancedBlock(
      modalCss,
      '@media (min-width: 780px)',
    );
    assert.match(desktopBlock, /max-width:\s*860px;/);
    assert.match(
      desktopBlock,
      /grid-template-columns:\s*300px minmax\(0, 1fr\);/,
    );
    assert.match(desktopBlock, /\.mobileTabs\s*\{\s*display:\s*none;\s*\}/);
    assert.match(desktopBlock, /\.framesPanel\s*\{[\s\S]*?grid-column:\s*2;/);
    assert.match(desktopBlock, /\.stylePanel\s*\{[\s\S]*?grid-column:\s*1;/);

    // Wide desktop >= 860px bumps preview column to 320px and 5-col picker
    const wideBlock = extractBalancedBlock(
      modalCss,
      '@media (min-width: 860px)',
    );
    assert.match(wideBlock, /grid-template-columns:\s*320px minmax\(0, 1fr\);/);

    // Landscape phone safety (preview never clipped)
    const landscapeBlock = extractBalancedBlock(
      modalCss,
      '@media (max-height: 460px)',
    );
    assert.match(landscapeBlock, /max-height:\s*112px;/);
  });
});

// =========================================================================
// 2. Zero Scattered Cover Triggers across Lightbox, GalleryView & GalleryEdit
// =========================================================================

describe('V12 Zero Scattered Cover Triggers', () => {
  const lightboxJsx = readFrontend('src/components/Lightbox/Lightbox.jsx');
  const viewJsx = readFrontend('src/pages/Gallery/GalleryView.jsx');
  const editJsx = readFrontend('src/pages/Gallery/GalleryEdit.jsx');
  const editCss = readFrontend('src/pages/Gallery/GalleryEdit.module.css');

  it('removes all set-cover triggers and unused Star import from Lightbox.jsx', () => {
    assert.doesNotMatch(lightboxJsx, /\bonSetCover\b/);
    assert.doesNotMatch(lightboxJsx, /\bhandleActionSetCover\b/);
    assert.doesNotMatch(lightboxJsx, /lightbox\.setCover/);
    assert.doesNotMatch(lightboxJsx, /\bStar\b/);
    assert.match(
      lightboxJsx,
      /const showEditActions = Boolean\(\s*canEdit && !isShareMode && onSoftDelete && currentItem,?\s*\);/,
    );
  });

  it('removes SET_COVER_API, handleSetCover, and onSetCover prop from GalleryView.jsx', () => {
    assert.doesNotMatch(viewJsx, /\bSET_COVER_API\b/);
    assert.doesNotMatch(viewJsx, /\bhandleSetCover\b/);
    assert.doesNotMatch(viewJsx, /\bonSetCover\b/);
    assert.doesNotMatch(viewJsx, /\/api\/gallery\/set-cover/);
  });

  it('removes scattered per-tile buttons, selectMode, and set-cover plumbing from GalleryEdit', () => {
    for (const forbidden of [
      /\bSET_COVER_API\b/,
      /\/api\/gallery\/set-cover/,
      /\bsettingCoverKey\b/,
      /\bhandleSetCover\b/,
      /\bcoverStarButton\b/,
      /\breorderActionDelete\b/,
      /\btileGpsBtn\b/,
      /\bselectMode\b/,
      /\bhandleToggleSelectMode\b/,
      /\bhandleDeleteMediaItem\b/,
      /\bhandleOpenSingleGeoModal\b/,
      /\bSelectablePreviewCard\b/,
      /\bSortablePreviewCard\b/,
      /\bStar\b/,
      /\bCheckSquare\b/,
    ]) {
      assert.doesNotMatch(
        editJsx,
        forbidden,
        `GalleryEdit.jsx must not contain legacy ${forbidden}`,
      );
    }

    for (const forbiddenCss of [
      /\.coverStarButton\b/,
      /\.reorderHandle\b/,
      /\.reorderActionDelete\b/,
      /\.tileGpsBtn\b/,
      /\.selectPhotosBtn\b/,
    ]) {
      assert.doesNotMatch(
        editCss,
        forbiddenCss,
        `GalleryEdit.module.css must not contain legacy ${forbiddenCss}`,
      );
    }
  });
});

// =========================================================================
// 3. Unified EditableMediaTile, @dnd-kit/dom Sensors & Sticky Action Bar
// =========================================================================

describe('V12 Unified EditableMediaTile, PointerActivationConstraints & Sticky Action Bar', () => {
  const editJsx = readFrontend('src/pages/Gallery/GalleryEdit.jsx');
  const editCss = readFrontend('src/pages/Gallery/GalleryEdit.module.css');

  it('configures @dnd-kit/dom PointerActivationConstraints (Delay 260ms touch / Distance 6px mouse), excludes Accessibility plugin, and suppresses post-drag click', () => {
    assert.match(
      editJsx,
      /import\s*\{\s*Accessibility,\s*PointerActivationConstraints\s*\}\s*from\s*'@dnd-kit\/dom';/,
    );
    assert.match(
      editJsx,
      /import\s*\{\s*DragDropProvider,\s*PointerSensor\s*\}\s*from\s*'@dnd-kit\/react';/,
    );

    // Excludes @dnd-kit/dom Accessibility plugin (prevents aria-pressed & English aria-describedby on role="checkbox" tiles) while keeping AutoScroller & Feedback
    assert.match(
      editJsx,
      /const MEDIA_GRID_PLUGINS = \(defaults\) =>\s*defaults\.filter\(\(plugin\) => plugin !== Accessibility\);/,
    );
    const filteredPlugins = resolveCustomizable(
      (defaults) => defaults.filter((plugin) => plugin !== Accessibility),
      defaultPreset.plugins,
    );
    assert.equal(filteredPlugins.includes(Accessibility), false);
    assert.equal(filteredPlugins.includes(AutoScroller), true);
    assert.equal(filteredPlugins.includes(Feedback), true);

    const sensorsBlock = extractBalancedBlock(
      editJsx,
      'const MEDIA_GRID_SENSORS = [',
      '[',
      ']',
    );
    assert.match(sensorsBlock, /PointerSensor\.configure\(/);
    assert.match(sensorsBlock, /event\.pointerType === 'touch'/);
    assert.match(
      sensorsBlock,
      /new PointerActivationConstraints\.Delay\(\{\s*value:\s*260,\s*tolerance:\s*8,?\s*\}\)/,
    );
    assert.match(
      sensorsBlock,
      /new PointerActivationConstraints\.Distance\(\{\s*value:\s*6\s*\}\)/,
    );
    assert.doesNotMatch(sensorsBlock, /KeyboardSensor/);

    // Wired onto media DragDropProvider with plugins={MEDIA_GRID_PLUGINS} and onDragStart / onDragEnd click suppression
    assert.match(
      editJsx,
      /<DragDropProvider\s+plugins=\{MEDIA_GRID_PLUGINS\}\s+sensors=\{MEDIA_GRID_SENSORS\}\s+onDragStart=\{handleMediaDragStart\}\s+onDragEnd=\{handleDragEnd\}\s*>/,
    );
    assert.match(editJsx, /const suppressClickUntilRef = useRef\(0\);/);
    assert.match(
      editJsx,
      /const handleMediaDragStart = useCallback\(\(\) => \{\s*suppressClickUntilRef\.current = Number\.MAX_SAFE_INTEGER;\s*\}, \[\]\);/,
    );
    assert.match(
      editJsx,
      /const handleDragEnd = useCallback\(\s*\(event\) => \{\s*suppressClickUntilRef\.current = Date\.now\(\) \+ 250;/,
    );
  });

  it('restores batch soft-deleted tiles at their exact original indices on Undo when reorderDirty is true', () => {
    const restoreFnSrc = extractBalancedBlock(
      editJsx,
      'function restoreItemsAtOriginalIndices(',
    );
    const restoreItemsAtOriginalIndices = new Function(
      `${restoreFnSrc}; return restoreItemsAtOriginalIndices;`,
    )();

    const makeItem = (key) => ({ key });
    const a = makeItem('preview/2026/t/a.webp');
    const b = makeItem('preview/2026/t/b.webp');
    const c = makeItem('preview/2026/t/c.webp');
    const d = makeItem('preview/2026/t/d.webp');
    const e = makeItem('preview/2026/t/e.webp');

    // Non-adjacent items passed out of order restore to exact positions
    assert.deepEqual(
      restoreItemsAtOriginalIndices(
        [a, c, e],
        [
          { item: d, originalIndex: 3 },
          { item: b, originalIndex: 1 },
        ],
      ).map((it) => it.key),
      [a.key, b.key, c.key, d.key, e.key],
    );

    // Adjacent leading items restore in exact order
    assert.deepEqual(
      restoreItemsAtOriginalIndices(
        [c, d, e],
        [
          { item: a, originalIndex: 0 },
          { item: b, originalIndex: 1 },
        ],
      ).map((it) => it.key),
      [a.key, b.key, c.key, d.key, e.key],
    );

    // All items deleted -> empty list restores cleanly
    assert.deepEqual(
      restoreItemsAtOriginalIndices(
        [],
        [
          { item: c, originalIndex: 2 },
          { item: a, originalIndex: 0 },
          { item: b, originalIndex: 1 },
        ],
      ).map((it) => it.key),
      [a.key, b.key, c.key],
    );

    // Out-of-bounds indices clamp cleanly to 0..next.length without sparse slots
    assert.deepEqual(
      restoreItemsAtOriginalIndices(
        [a, b],
        [
          { item: d, originalIndex: 5 },
          { item: e, originalIndex: 9 },
        ],
      ).map((it) => it.key),
      [a.key, b.key, d.key, e.key],
    );

    // Deduplicates existing keys and appends entries without valid index
    assert.deepEqual(
      restoreItemsAtOriginalIndices(
        [a, b, c],
        [
          { item: b, originalIndex: 0 },
          { item: d, originalIndex: -1 },
        ],
      ).map((it) => it.key),
      [b.key, a.key, c.key, d.key],
    );

    // Structural wiring in handleBatchSoftDelete & handleUndoBatchSoftDelete
    const undoFn = extractBalancedBlock(
      editJsx,
      'const handleUndoBatchSoftDelete = useCallback(',
      '(',
      ')',
    );
    assert.match(undoFn, /deletedEntries/);
    assert.match(
      undoFn,
      /preserveCurrentOrder\s*\?\s*restoreItemsAtOriginalIndices\(filtered,\s*restoredEntries\)\s*:\s*sortByMediaKeyOrder\(filtered\.concat\(restored\)\)/,
    );

    const deleteFn = extractBalancedBlock(
      editJsx,
      'const handleBatchSoftDelete = async () => {',
    );
    assert.match(
      deleteFn,
      /const chosenEntries = galleryItems\s*\.map\(\(item,\s*originalIndex\) => \(\{ item,\s*originalIndex \}\)\)\s*\.filter\(\(\{ item \}\) => chosenSet\.has\(item\.key\)\);/,
    );
    assert.match(
      deleteFn,
      /const deletedEntries = succeededItems\.map\(\(item\) => \(\{\s*item,\s*originalIndex:\s*originalIndexByKey\.get\(item\.key\),?\s*\}\)\);/,
    );
    assert.match(
      deleteFn,
      /handleUndoBatchSoftDelete\(\s*folderSnapshot,\s*deletedEntries,\s*succeededDeletedKeys,\s*\{\s*preserveOrder:\s*wasReorderDirty\s*\},?\s*\)/,
    );
  });

  it('implements EditableMediaTile with zero clickable tile buttons, keyboard Space/Enter + Alt+Arrow reorder, and passive badges', () => {
    const tileBlock = extractBalancedBlock(
      editJsx,
      'const EditableMediaTile = memo(function EditableMediaTile(',
      '(',
      ')',
    );

    assert.doesNotMatch(
      tileBlock,
      /<button\b/,
      'EditableMediaTile must contain zero <button> elements',
    );
    assert.match(tileBlock, /role="checkbox"/);
    assert.match(tileBlock, /aria-checked=\{selected\}/);
    assert.match(
      tileBlock,
      /aria-label=\{t\('galleryEdit\.tileSelectAria',\s*\{\s*index:\s*index \+ 1\s*\}\)\}/,
    );
    assert.match(tileBlock, /tabIndex=\{interactive \? 0 : -1\}/);
    assert.match(
      tileBlock,
      /if \(suppressClickUntilRef && Date\.now\(\) < suppressClickUntilRef\.current\)/,
    );
    assert.match(
      tileBlock,
      /event\.altKey &&\s*\(event\.key === 'ArrowLeft' \|\| event\.key === 'ArrowUp'\)/,
    );
    assert.match(
      tileBlock,
      /event\.altKey &&\s*\(event\.key === 'ArrowRight' \|\| event\.key === 'ArrowDown'\)/,
    );
    assert.match(
      tileBlock,
      /if \(event\.key === ' ' \|\| event\.key === 'Enter'\)/,
    );
    assert.match(tileBlock, /draggable=\{false\}/);
    assert.match(tileBlock, /styles\.tileSelectIndicator/);
    assert.match(tileBlock, /styles\.tileGpsBadge/);
    assert.match(tileBlock, /styles\.reorderVideoBadge/);

    // CSS safeguards against image drag / touch callout
    const editableCss = extractBalancedBlock(editCss, '.reorderCardEditable {');
    assert.match(editableCss, /user-select:\s*none;/);
    assert.match(editableCss, /-webkit-touch-callout:\s*none;/);
    assert.match(editableCss, /touch-action:\s*manipulation;/);
    const imgCss = extractBalancedBlock(editCss, '\n.reorderImage {');
    assert.match(imgCss, /pointer-events:\s*none;/);
  });

  it('provides unified sticky .mediaStickyBar & .batchBarLayout with equal 36px heights across desktop and mobile', () => {
    assert.match(
      editJsx,
      /className=\{`\$\{styles\.mediaStickyBar\} \$\{hasSelection \? styles\.mediaStickyBarSelecting : ''\}`\}/,
    );
    assert.match(editJsx, /className=\{styles\.batchBarLayout\}/);
    assert.match(editJsx, /galleryEdit\.mediaInteractionHint/);
    assert.match(editJsx, /galleryEdit\.batchSelectAllShort/);

    const stickyBlock = extractBalancedBlock(editCss, '.mediaStickyBar {');
    assert.match(stickyBlock, /position:\s*sticky;/);
    assert.match(
      stickyBlock,
      /top:\s*calc\(8px \+ env\(safe-area-inset-top, 0px\)\);/,
    );
    assert.match(stickyBlock, /z-index:\s*15;/);

    const layoutBlock = extractBalancedBlock(editCss, '.batchBarLayout {');
    assert.match(layoutBlock, /display:\s*grid;/);
    assert.match(
      layoutBlock,
      /grid-template-areas:\s*'count actions utility';/,
    );

    const mobileBatch = extractBalancedBlock(
      editCss,
      '@media (max-width: 719px)',
    );
    assert.match(
      mobileBatch,
      /grid-template-areas:\s*'count utility'\s*'actions actions';/,
    );
    assert.match(
      mobileBatch,
      /\.batchBarRight\s*\{[\s\S]*?flex-wrap:\s*nowrap;/,
    );

    // Equal 36px button heights on resting toolbar & selection batch bar
    for (const selector of [
      '.reorderToolBtn,',
      '.batchActionBtn {',
      '.batchSelectAllBtn {',
      '.batchClearBtn {',
    ]) {
      const block = extractBalancedBlock(editCss, selector);
      assert.match(
        block,
        /height:\s*36px;/,
        `${selector} must have height: 36px`,
      );
      assert.match(
        block,
        /min-height:\s*36px;/,
        `${selector} must have min-height: 36px`,
      );
    }
    const clearBlock = extractBalancedBlock(editCss, '.batchClearBtn {');
    assert.match(clearBlock, /width:\s*36px;/);
  });
});

// =========================================================================
// 4. Logical Back Button & ?upload=1 location.state Preservation
// =========================================================================

describe('V12 Logical Back Navigation & Clean Folder Header', () => {
  const editJsx = readFrontend('src/pages/Gallery/GalleryEdit.jsx');
  const editCss = readFrontend('src/pages/Gallery/GalleryEdit.module.css');

  it('tracks cameFromEditList from location.state, swaps top-left/top-right buttons logically, and preserves state on ?upload=1 strip', () => {
    assert.match(
      editJsx,
      /const cameFromEditList = location\.state\?\.from === 'edit-list';/,
    );

    // All 3 /edit list -> album editor entry points tag state: { from: 'edit-list' }
    const editListStateTags =
      editJsx.match(/\{\s*state:\s*\{\s*from:\s*'edit-list'\s*\},?\s*\}/g) ||
      [];
    assert.ok(
      editListStateTags.length >= 3,
      `Expected >= 3 { state: { from: 'edit-list' } } navigations (SortableAlbumCard, RootPendingDeleteCard, handleCreateCard), found ${editListStateTags.length}`,
    );

    // Top-left backBtn switches between /edit (Все альбомы) and /:path (К альбому)
    assert.match(
      editJsx,
      /className=\{styles\.backBtn\}[\s\S]*?cameFromEditList \|\| !canUpload\s*\?\s*'\/edit'\s*:\s*`\/\$\{targetPathFromUrl\}`[\s\S]*?cameFromEditList \|\| !canUpload\s*\?\s*t\('galleryEdit\.allAlbumsBtn'\)\s*:\s*t\('galleryEdit\.backToAlbum'\)/,
    );

    // Top-right button complements top-left (Открыть альбом vs Все альбомы)
    assert.match(
      editJsx,
      /\{cameFromEditList \? \([\s\S]*?galleryEdit\.openAlbum[\s\S]*?\) : \([\s\S]*?navigateWithGuard\('\/edit'\)[\s\S]*?galleryEdit\.allAlbumsBtn/,
    );

    // ?upload=1 strip preserves location.state
    assert.match(
      editJsx,
      /params\.delete\('upload'\);[\s\S]*?nav\(nextUrl,\s*\{\s*replace:\s*true,\s*state:\s*location\.state\s*\}\);/,
    );

    // Clean .folderHeader alignment & <=480px full-width cover button
    const headerBlock = extractBalancedBlock(editCss, '.folderHeader {');
    assert.match(headerBlock, /align-items:\s*flex-start;/);
    const mobile480 = extractBalancedBlock(
      editCss,
      '@media (max-width: 480px)',
    );
    assert.match(
      mobile480,
      /\.coverCollageTrigger\s*\{[\s\S]*?width:\s*100%;[\s\S]*?justify-content:\s*center;/,
    );
  });
});

// =========================================================================
// 5. Smooth Page Transitions, Card Fade-In & Livelier BrandLogo Motion
// =========================================================================

describe('V12 Smooth Page Transitions & Livelier BrandLogo', () => {
  const appJsx = readFrontend('src/App.jsx');
  const indexCss = readFrontend('src/index.css');
  const galleryListCss = readFrontend(
    'src/pages/Gallery/GalleryList.module.css',
  );
  const logoJsx = readFrontend('src/components/BrandLogo/BrandLogo.jsx');
  const logoCss = readFrontend('src/components/BrandLogo/BrandLogo.module.css');

  it('uses non-remounting PageTransitionHost around Routes with zero persistent transform/forwards and reduced-motion guard', () => {
    assert.doesNotMatch(
      appJsx,
      /key=\{location\.(?:pathname|search|hash|key)\}[\s\S]*?(?:pg-page-enter|<Routes\b)/,
      'Routes wrapper must NOT be keyed by location.pathname (keeps RequireRole & GalleryEdit mounted)',
    );
    assert.match(
      appJsx,
      /<PageTransitionHost pathname=\{location\.pathname\}>\s*<Routes location=\{location\}>/,
    );

    const hostStart = appJsx.indexOf(
      'function PageTransitionHost({ pathname, children }) {',
    );
    assert.notEqual(hostStart, -1, 'Expected PageTransitionHost in App.jsx');
    const hostBlock = extractBalancedBlock(appJsx.slice(hostStart), ') {');
    assert.match(hostBlock, /const hostRef = useRef\(null\);/);
    assert.match(hostBlock, /const prevPathnameRef = useRef\(pathname\);/);
    assert.match(hostBlock, /useLayoutEffect\(\(\) => \{/);
    assert.match(hostBlock, /if \(prevPathnameRef\.current === pathname\)/);
    assert.match(hostBlock, /prefers-reduced-motion: reduce/);
    assert.match(hostBlock, /el\.classList\.remove\('pg-page-enter'\);/);
    assert.match(hostBlock, /void el\.offsetWidth;/);
    assert.match(hostBlock, /el\.classList\.add\('pg-page-enter'\);/);
    assert.match(
      hostBlock,
      /<div ref=\{hostRef\} className="pg-page-enter">\s*\{children\}\s*<\/div>/,
    );

    const keyframes = extractBalancedBlock(
      indexCss,
      '@keyframes pg-page-enter',
    );
    assert.match(keyframes, /opacity:\s*0;/);
    assert.match(keyframes, /translate3d\(0,\s*7px,\s*0\)/);
    assert.match(keyframes, /opacity:\s*1;/);
    assert.match(keyframes, /translate3d\(0,\s*0,\s*0\)/);

    const enterRule = extractBalancedBlock(indexCss, '.pg-page-enter {');
    assert.match(
      enterRule,
      /animation:\s*pg-page-enter 250ms cubic-bezier\(0\.22, 1, 0\.36, 1\);/,
    );
    assert.doesNotMatch(
      enterRule,
      /\bforwards\b|\bboth\b|will-change|transform\s*:|overflow\s*:/,
      '.pg-page-enter must not retain a transform/containing-block after animation ends',
    );

    const reducedIndex = extractBalancedBlock(
      indexCss,
      '@media (prefers-reduced-motion: reduce)',
    );
    assert.match(
      reducedIndex,
      /\.pg-page-enter\s*\{\s*animation:\s*none;\s*\}/,
    );

    // GalleryList card-fade-in & reduced-motion guard
    assert.match(galleryListCss, /@keyframes card-fade-in\s*\{/);
    const photoBlock = extractBalancedBlock(galleryListCss, '\n.photo {');
    assert.match(photoBlock, /animation:\s*card-fade-in 260ms/);
    const mapCardBlock = extractBalancedBlock(galleryListCss, '.mapCard {');
    assert.match(mapCardBlock, /animation:\s*card-fade-in 260ms/);
    const reducedList = extractBalancedBlock(
      galleryListCss,
      '@media (prefers-reduced-motion: reduce)',
    );
    assert.match(reducedList, /\.photo,/);
    assert.match(reducedList, /\.mapCard\s*\{\s*animation:\s*none;/);
  });

  it('adds autoReeling, visibility-paused periodic wind, hover micro-wind, and reduced-motion guards to BrandLogo', () => {
    assert.match(logoJsx, /useInRouterContext/);
    assert.match(logoJsx, /const AUTO_REEL_DURATION_MS = 520;/);
    assert.match(logoJsx, /const IDLE_REEL_INTERVAL_MS = 13_000;/);
    assert.match(
      logoJsx,
      /const \[autoReeling, setAutoReeling\] = useState\(false\);/,
    );
    assert.match(logoJsx, /document\.visibilityState === 'visible'/);
    assert.match(
      logoJsx,
      /document\.addEventListener\('visibilitychange',\s*handleVisibilityChange\)/,
    );
    assert.match(logoJsx, /function isPointerHoveringLogo\(/);
    assert.match(logoJsx, /prefers-reduced-motion: reduce/);
    assert.match(
      logoJsx,
      /inRouter && <BrandLogoRouteSync onPathChange=\{handleRouteChange\} \/>/,
    );
    assert.match(
      logoJsx,
      /autoReeling\s*\?\s*styles\.autoReeling\s*:\s*styles\.idle/,
    );

    // Preserves idle still, 480ms reeling, 1.6s linear infinite loading
    assert.match(
      logoCss,
      /\.idle \.sprockets,\s*\.idle \.crossbars\s*\{\s*animation:\s*none;\s*\}/,
    );
    assert.match(logoCss, /\.autoReeling \.crossbars\s*\{[\s\S]*?520ms/);
    assert.match(logoCss, /\.autoReeling \.sprockets\s*\{[\s\S]*?520ms/);
    assert.match(logoCss, /\.autoReeling \.heroFrame\s*\{[\s\S]*?520ms/);

    const hoverMedia = extractBalancedBlock(
      logoCss,
      '@media (any-hover: hover) and (prefers-reduced-motion: no-preference)',
    );
    assert.match(hoverMedia, /:global\(a:hover\) \.root\.idle \.crossbars/);
    assert.match(
      hoverMedia,
      /:global\(button:hover:not\(:disabled\)\) \.root\.idle \.crossbars/,
    );
    assert.match(hoverMedia, /\.root\.idle:hover \.crossbars/);

    const reducedLogo = extractBalancedBlock(
      logoCss,
      '@media (prefers-reduced-motion: reduce)',
    );
    assert.match(reducedLogo, /\.autoReeling \.crossbars/);
    assert.match(reducedLogo, /\.root\.idle:hover \.crossbars/);
    assert.match(reducedLogo, /animation:\s*none;/);
  });
});

// =========================================================================
// 6. V12 i18n Parity & Global Repo Hygiene
// =========================================================================

describe('V12 i18n Parity & Frontend Hygiene', () => {
  it('maintains 100% RU/EN parity and placeholder accuracy for all new V12 i18n keys', () => {
    const v12Keys = [
      'collage.openBtn',
      'collage.batchBtn',
      'collage.title',
      'collage.subtitle',
      'collage.tabFrames',
      'collage.tabStyle',
      'collage.singleModeHint',
      'collage.countCompact',
      'collage.minRequired',
      'collage.saveSingleBtn',
      'collage.savingSingleBtn',
      'collage.savedSingleTitle',
      'collage.savedSingleMessage',
      'collage.saveBtn',
      'collage.savingBtn',
      'collage.savedTitle',
      'collage.savedMessage',
      'galleryEdit.backToAlbum',
      'galleryEdit.allAlbumsBtn',
      'galleryEdit.mediaInteractionHint',
      'galleryEdit.tileSelectAria',
      'galleryEdit.batchSelectAllShort',
    ];

    assert.equal(ru['collage.tabFrames'], 'Кадры');
    assert.equal(ru['collage.tabStyle'], 'Оформление');
    assert.equal(ru['galleryEdit.allAlbumsBtn'], 'Все альбомы');
    assert.equal(ru['galleryEdit.backToAlbum'], 'К альбому');

    for (const key of v12Keys) {
      assert.equal(typeof ru[key], 'string', `Missing ru['${key}']`);
      assert.equal(typeof en[key], 'string', `Missing en['${key}']`);
      assert.ok(ru[key].trim().length > 0, `Empty ru['${key}']`);
      assert.ok(en[key].trim().length > 0, `Empty en['${key}']`);
      assert.deepEqual(
        extractPlaceholders(en[key]),
        extractPlaceholders(ru[key]),
        `Placeholder mismatch for ${key}`,
      );
    }

    for (const lang of ['ru', 'en']) {
      for (const [key, params] of [
        ['collage.countCompact', { count: 3, max: 10 }],
        ['galleryEdit.tileSelectAria', { index: 5 }],
      ]) {
        const out = translate(lang, key, params);
        assert.notEqual(out, key);
        assert.doesNotMatch(out, /\{[a-zA-Z0-9_]+\}/);
      }
    }
  });

  it('enforces CR=0, 0 rem in *.module.css, 0 backdrop-filter, and 0 :focus-visible outline:none across V12 files', () => {
    const v12Files = [
      'src/App.jsx',
      'src/index.css',
      'src/utils/collageLayout.js',
      'src/components/BrandLogo/BrandLogo.jsx',
      'src/components/BrandLogo/BrandLogo.module.css',
      'src/components/CoverCollageModal/CoverCollageModal.jsx',
      'src/components/CoverCollageModal/CoverCollageModal.module.css',
      'src/components/Lightbox/Lightbox.jsx',
      'src/pages/Gallery/GalleryView.jsx',
      'src/pages/Gallery/GalleryList.module.css',
      'src/pages/Gallery/GalleryEdit.jsx',
      'src/pages/Gallery/GalleryEdit.module.css',
      'src/i18n/ru.js',
      'src/i18n/en.js',
      'test/v12UnifiedCoverEditorMotion.test.mjs',
    ];

    for (const rel of v12Files) {
      const buf = readFrontendBuffer(rel);
      assert.equal(buf.includes(0x0d), false, `${rel} must be pure LF (CR=0)`);
    }

    const allModuleCss = walkFiles(path.join(FRONTEND_DIR, 'src'), (_p, name) =>
      name.endsWith('.module.css'),
    );
    assert.ok(allModuleCss.length > 0);
    for (const filePath of allModuleCss) {
      const clean = stripCssComments(fs.readFileSync(filePath, 'utf8'));
      assert.doesNotMatch(
        clean,
        /\b\d*\.?\d+rem\b/i,
        `${filePath} must have 0 rem units`,
      );
      assert.doesNotMatch(
        clean,
        /(?:-webkit-)?backdrop-filter\s*:/i,
        `${filePath} must have 0 backdrop-filter`,
      );
      assert.doesNotMatch(
        clean,
        /:focus-visible[^{]*\{[^}]*outline\s*:\s*(?:none|0)\b/i,
        `${filePath} must have 0 :focus-visible outline:none`,
      );
    }

    assert.equal(Object.keys(COLLAGE_BG_HEX).length, 3);
  });
});
