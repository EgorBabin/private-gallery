import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_ROOT = path.resolve(__dirname, '..');

function readFrontend(relPath) {
  return fs.readFileSync(path.join(FRONTEND_ROOT, relPath), 'utf8');
}

function extractBalancedBlock(source, anchor, openChar = '{', closeChar = '}') {
  const start = source.indexOf(anchor);
  assert.ok(start >= 0, `Could not find ${anchor}`);
  const openIdx = source.indexOf(openChar, start);
  assert.ok(openIdx >= 0, `Could not find ${openChar} after ${anchor}`);
  let depth = 0;
  for (let i = openIdx; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start, i + 1);
      }
    }
  }
  throw new Error(`Unbalanced ${openChar}${closeChar} for ${anchor}`);
}

// --- 1. V9 Sileo Notifications Polish & Mobile Offset Fixes ---

describe('V9 Sileo Elevated Surface, Rim-First SVG Shadow, Mobile Offset & Contrast', () => {
  const colorsCss = readFrontend('src/colors.css');
  const indexCss = readFrontend('src/index.css');
  const notificationsSrc = readFrontend('src/utils/notifications.jsx');

  it('uses elevated #24344d surface fill and AAA high-contrast tokens in colors.css & notifications.jsx', () => {
    assert.match(notificationsSrc, /fill:\s*'#24344d'/);
    assert.doesNotMatch(notificationsSrc, /fill:\s*'#162032'/);

    const htmlRootBlock = extractBalancedBlock(colorsCss, 'html:root {');
    assert.match(htmlRootBlock, /--sileo-state-success:\s*#5eead4;/i);
    assert.match(htmlRootBlock, /--sileo-state-loading:\s*#e2ecf8;/i);
    assert.match(htmlRootBlock, /--sileo-state-error:\s*#ffb4b4;/i);
    assert.match(htmlRootBlock, /--sileo-state-warning:\s*#fcd34d;/i);
    assert.match(htmlRootBlock, /--sileo-state-info:\s*#a8d1ff;/i);
    assert.match(htmlRootBlock, /--sileo-state-action:\s*#a8d1ff;/i);
    assert.match(htmlRootBlock, /--color-sileo-surface:\s*#24344d;/i);
    assert.match(
      htmlRootBlock,
      /--color-sileo-rim:\s*rgba\(206,\s*226,\s*255,\s*0\.68\);/,
    );
    assert.match(
      htmlRootBlock,
      /--color-sileo-shadow:\s*rgba\(0,\s*0,\s*0,\s*0\.74\);/,
    );
    assert.match(htmlRootBlock, /--color-sileo-title:\s*#ffffff;/i);
    assert.match(htmlRootBlock, /--color-sileo-description:\s*#e2ecf8;/i);
    assert.match(htmlRootBlock, /--color-sileo-progress-strong:\s*#ffffff;/i);
    assert.match(htmlRootBlock, /--color-sileo-progress-text:\s*#e2ecf8;/i);
    assert.match(htmlRootBlock, /--color-sileo-progress-hint:\s*#d4e2f4;/i);
  });

  it('applies rim-first drop-shadow on [data-sileo-svg] (never on [data-sileo-toast]) and removes SVG pill/body strokes', () => {
    const toastRule = extractBalancedBlock(
      indexCss,
      'section[data-sileo-viewport] [data-sileo-toast] {',
    );
    assert.match(toastRule, /--sileo-width:\s*350px;/);
    assert.match(toastRule, /font-family:\s*inherit;/);
    assert.doesNotMatch(toastRule, /filter\s*:/);

    const svgRule = extractBalancedBlock(
      indexCss,
      'section[data-sileo-viewport] [data-sileo-svg] {',
    );
    const rimIdx = svgRule.indexOf('drop-shadow(0 0 1px var(--color-sileo-rim');
    const shadowIdx = svgRule.indexOf(
      'drop-shadow(0 12px 28px var(--color-sileo-shadow',
    );
    assert.ok(rimIdx >= 0, '[data-sileo-svg] must declare 1px rim drop-shadow');
    assert.ok(
      shadowIdx > rimIdx,
      '1px rim drop-shadow must appear BEFORE deep shadow so rim paints above blur',
    );

    const strokeRule = extractBalancedBlock(
      indexCss,
      'section[data-sileo-viewport] [data-sileo-pill],\nsection[data-sileo-viewport] [data-sileo-body] {',
    );
    assert.match(strokeRule, /stroke:\s*none;/);
  });

  it('positions mobile top viewport cleanly at max(10px, safe-area) with <=373px specificity and clamps title to 290px', () => {
    const media640 = extractBalancedBlock(
      indexCss,
      '@media (max-width: 640px)',
    );
    assert.match(
      media640,
      /section\[data-sileo-viewport\]\[data-position\^='top'\]\s*\{[\s\S]*?top:\s*max\(10px,\s*env\(safe-area-inset-top,\s*0px\)\);[\s\S]*?padding:\s*0 12px 8px;[\s\S]*?max-width:\s*100vw;/,
    );
    assert.doesNotMatch(media640, /\+\s*56px/);

    const media373 = extractBalancedBlock(
      indexCss,
      '@media (max-width: 373px)',
    );
    assert.match(
      media373,
      /section\[data-sileo-viewport\]\[data-position\^='top'\]/,
    );
    assert.match(media373, /padding:\s*0 4px 8px;/);
    assert.match(media373, /max-width:\s*100vw;/);

    const titleRule = extractBalancedBlock(
      indexCss,
      'section[data-sileo-viewport] [data-sileo-title],\nsection[data-sileo-viewport] [data-sileo-title][data-state] {',
    );
    assert.match(titleRule, /min-width:\s*0;/);
    assert.match(titleRule, /max-width:\s*290px;/);
    assert.match(titleRule, /overflow:\s*hidden;/);
    assert.match(titleRule, /text-overflow:\s*ellipsis;/);
    assert.match(titleRule, /white-space:\s*nowrap;/);

    const badgeRule = extractBalancedBlock(
      indexCss,
      'section[data-sileo-viewport] [data-sileo-badge][data-state] {',
    );
    assert.match(
      badgeRule,
      /background-color:\s*color-mix\(in srgb,\s*var\(--_c\)\s*18%,\s*rgba\(8,\s*14,\s*24,\s*0\.38\)\);/,
    );

    const buttonRule = extractBalancedBlock(
      indexCss,
      'section[data-sileo-viewport] [data-sileo-button],\nsection[data-sileo-viewport] [data-sileo-button][data-state],\nsection[data-sileo-viewport] .sileoToastButton {',
    );
    assert.match(buttonRule, /min-height:\s*36px;/);
    assert.match(
      buttonRule,
      /border:\s*1px solid rgba\(255,\s*255,\s*255,\s*0\.24\);/,
    );
    assert.match(
      buttonRule,
      /background-color:\s*rgba\(255,\s*255,\s*255,\s*0\.14\);/,
    );
    assert.match(buttonRule, /color:\s*#ffffff;/i);
    assert.match(buttonRule, /text-decoration:\s*none;/);
  });
});

// --- 2. V9 Lightbox Zoom Stacking & Lifecycle Reset Fixes ---

describe('V9 Lightbox Zoom Stacking, Neighbor Hiding & Zoom Lifecycle Reset', () => {
  const lbCss = readFrontend('src/components/Lightbox/Lightbox.module.css');
  const lbJsx = readFrontend('src/components/Lightbox/Lightbox.jsx');

  it('enforces explicit slide z-index hierarchy and hides non-active slides while zoomed in Lightbox.module.css', () => {
    const containerRule = extractBalancedBlock(lbCss, '.container {');
    assert.match(containerRule, /isolation:\s*isolate;/);

    const slideRule = extractBalancedBlock(lbCss, '.slide {');
    assert.match(slideRule, /position:\s*relative;/);
    assert.match(slideRule, /z-index:\s*1;/);

    const activeSlideRule = extractBalancedBlock(
      lbCss,
      '.slide:global(.swiper-slide-active) {',
    );
    assert.match(activeSlideRule, /position:\s*relative;/);
    assert.match(activeSlideRule, /z-index:\s*3;/);
    assert.match(activeSlideRule, /overflow:\s*visible;/);

    const zoomedSlideRule = extractBalancedBlock(
      lbCss,
      '.slide:global(.swiper-slide-zoomed) {',
    );
    assert.match(zoomedSlideRule, /position:\s*relative;/);
    assert.match(zoomedSlideRule, /z-index:\s*4;/);
    assert.match(zoomedSlideRule, /overflow:\s*visible;/);

    const swiperZoomedActiveRule = extractBalancedBlock(
      lbCss,
      '.swiperZoomed :global(.swiper-slide-active) {',
    );
    assert.match(swiperZoomedActiveRule, /z-index:\s*3;/);
    assert.match(swiperZoomedActiveRule, /overflow:\s*visible;/);

    const swiperZoomedNeighborsRule = extractBalancedBlock(
      lbCss,
      '.swiperZoomed :global(.swiper-slide:not(.swiper-slide-active)) {',
    );
    assert.match(swiperZoomedNeighborsRule, /opacity:\s*0 !important;/);
    assert.match(swiperZoomedNeighborsRule, /visibility:\s*hidden;/);
    assert.match(swiperZoomedNeighborsRule, /pointer-events:\s*none;/);
    assert.match(swiperZoomedNeighborsRule, /transition:\s*none;/);

    const zoomContainerRule = extractBalancedBlock(lbCss, '.zoomContainer {');
    assert.match(zoomContainerRule, /overflow:\s*visible;/);
  });

  it('detects residual pan transforms accurately via hasResidualZoomTranslate()', () => {
    const fnSrc = extractBalancedBlock(
      lbJsx,
      'function hasResidualZoomTranslate(',
    );
    const hasResidualZoomTranslate = new Function(
      `${fnSrc}; return hasResidualZoomTranslate;`,
    )();

    const makeMockSwiper = (transform) => ({
      el: {
        querySelector: (sel) =>
          sel === '.swiper-slide-active'
            ? {
                querySelector: (inner) =>
                  inner === '.swiper-zoom-container'
                    ? { style: { transform } }
                    : null,
              }
            : null,
      },
    });

    assert.equal(hasResidualZoomTranslate(null), false);
    assert.equal(hasResidualZoomTranslate(makeMockSwiper('')), false);
    assert.equal(hasResidualZoomTranslate(makeMockSwiper('none')), false);
    assert.equal(
      hasResidualZoomTranslate(makeMockSwiper('translate3d(0px, 0px, 0px)')),
      false,
    );
    assert.equal(
      hasResidualZoomTranslate(makeMockSwiper('translate3d(0, 0, 0)')),
      false,
    );
    assert.equal(
      hasResidualZoomTranslate(makeMockSwiper('translate3d(-42px, 18px, 0px)')),
      true,
    );
    assert.equal(
      hasResidualZoomTranslate(makeMockSwiper('translate3d(12.5px, 0px, 0px)')),
      true,
    );
  });

  it('toggles styles.swiperZoomed on .container, resets zoom via resetZoomState, snaps residual translate, and calls s.zoom.out() on slide change', () => {
    assert.match(
      lbJsx,
      /className=\{`\$\{styles\.container\}\$\{isZoomed \? ` \$\{styles\.swiperZoomed\}` : ''\}`\}/,
    );

    const resetBody = extractBalancedBlock(
      lbJsx,
      'const resetZoomState = useCallback(',
      '(',
      ')',
    );
    assert.match(resetBody, /zoomScaleRef\.current\s*=\s*1;/);
    assert.match(resetBody, /multiTouchActiveRef\.current\s*=\s*false;/);
    assert.match(resetBody, /setIsZoomed\(false\);/);
    assert.match(resetBody, /swiper\.allowTouchMove\s*=\s*true;/);
    assert.match(
      resetBody,
      /Number\(zoom\.scale\)\s*!==\s*1\s*\|\|\s*hasResidualZoomTranslate\(swiper\)/,
    );
    assert.match(resetBody, /zoom\.out\(\);/);

    // resetZoomState is invoked on reopen from closing/exiting AND on activeItemKey change
    const resetCalls = lbJsx.match(/\bresetZoomState\(\);/g) || [];
    assert.ok(
      resetCalls.length >= 3,
      `Expected at least 3 resetZoomState() calls (reopen closing, reopen exiting, activeItemKey change), got ${resetCalls.length}`,
    );

    const snapBody = extractBalancedBlock(
      lbJsx,
      'const snapNearOneZoom = useCallback(',
      '(',
      ')',
    );
    assert.match(snapBody, /if\s*\(multiTouchActiveRef\.current\)\s*return;/);
    assert.match(snapBody, /Number\(swiper\.zoom\?\.scale\)/);
    assert.match(snapBody, /hasResidualZoomTranslate\(swiper\)/);
    assert.match(snapBody, /swiper\.zoom\.out\(\);/);

    const slideChangeBody = extractBalancedBlock(
      lbJsx,
      'const handleSlideChange = useCallback(',
      '(',
      ')',
    );
    assert.match(slideChangeBody, /setIsZoomed\(false\);/);
    assert.match(
      slideChangeBody,
      /Number\(s\.zoom\.scale\)\s*!==\s*1\s*\|\|\s*hasResidualZoomTranslate\(s\)/,
    );
    assert.match(slideChangeBody, /s\.zoom\.out\(\);/);
  });
});
