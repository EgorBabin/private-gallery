import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  detectBurstAndDuplicateGroups,
  runWithConcurrency,
} from '../src/utils/contentFingerprint.js';
import { buildUploadBatches } from '../src/utils/imageFormats.js';
import {
  MAX_QUEUE_FILES,
  consumeShareTargetFiles,
} from '../src/utils/shareTargetQueue.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_DIR = path.resolve(__dirname, '..');

function readFrontend(relPath) {
  return fs.readFileSync(path.join(FRONTEND_DIR, relPath), 'utf8');
}

function createMockIndexedDb(initialRecords = []) {
  const storeData = initialRecords.slice();
  return {
    open() {
      const req = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      };
      const db = {
        objectStoreNames: { contains: () => true },
        createObjectStore() {
          return {};
        },
        close() {},
        transaction() {
          const tx = {
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore() {
              return {
                getAll() {
                  const getReq = {
                    result: null,
                    onsuccess: null,
                    onerror: null,
                  };
                  queueMicrotask(() => {
                    getReq.result = storeData.slice();
                    getReq.onsuccess?.();
                  });
                  return getReq;
                },
                clear() {
                  storeData.length = 0;
                },
              };
            },
          };
          queueMicrotask(() => {
            queueMicrotask(() => {
              tx.oncomplete?.();
            });
          });
          return tx;
        },
      };
      req.result = db;
      queueMicrotask(() => {
        req.onsuccess?.();
      });
      return req;
    },
  };
}

describe('detectBurstAndDuplicateGroups — intra-queue duplicates & burst series', () => {
  it('handles empty and invalid inputs safely', () => {
    for (const input of [null, undefined, [], 'not-array']) {
      const res = detectBurstAndDuplicateGroups(input, {}, {});
      assert.equal(res.localDuplicateIds.size, 0);
      assert.deepEqual(res.burstGroups, []);
      assert.equal(res.burstById.size, 0);
      assert.equal(res.burstPhotoCount, 0);
    }
  });

  it('detects intra-queue exact duplicates while keeping the first occurrence', () => {
    const items = [
      { id: 'a', kind: 'image' },
      { id: 'b', kind: 'image' },
      { id: 'c', kind: 'image' },
      { id: 'd', kind: 'video' },
      { id: 'e', kind: 'video' },
      { id: 'f', kind: 'image' },
    ];
    const fps = {
      a: 'v1:100:aaaa',
      b: 'v1:100:aaaa',
      c: 'v1:100:aaaa',
      d: 'v1:5000:dddd',
      e: 'v1:5000:dddd',
      f: '',
    };

    const res = detectBurstAndDuplicateGroups(items, {}, fps);
    assert.deepEqual(Array.from(res.localDuplicateIds).sort(), ['b', 'c', 'e']);
    assert.equal(res.localDuplicateIds.has('a'), false);
    assert.equal(res.localDuplicateIds.has('d'), false);
    assert.equal(res.localDuplicateIds.has('f'), false);
  });

  it('groups consecutive non-video photos within burstWindowMs and excludes videos & missing timestamps', () => {
    const base = Date.parse('2026-07-15T12:00:00Z');
    const items = [
      { id: 'p3', kind: 'image' },
      { id: 'p1', kind: 'image' },
      { id: 'v1', kind: 'video' },
      { id: 'p2', kind: 'image' },
      { id: 'p4', kind: 'image' },
      { id: 'p5', kind: 'image' },
      { id: 'p6', kind: 'image' },
      { id: 'pNoDate', kind: 'image' },
    ];
    const takenAtById = {
      p1: base,
      p2: base + 2000, // +2s from p1 -> burst #1
      p3: base + 6000, // +4s from p2 (exact boundary <= 4000ms) -> burst #1
      p4: base + 10001, // +4001ms from p3 -> starts new run
      v1: base + 11000, // video -> ignored for burst
      p5: base + 12500, // +2499ms from p4 -> burst #2 (video did not split it)
      p6: base + 30000, // standalone
      pNoDate: null,
    };
    const fps = {
      p1: 'v1:1:1',
      p2: 'v1:2:2',
      p3: 'v1:3:3',
      p4: 'v1:4:4',
      p5: 'v1:5:5',
      p6: 'v1:6:6',
      v1: 'v1:7:7',
    };

    const res = detectBurstAndDuplicateGroups(items, takenAtById, fps);
    assert.equal(res.localDuplicateIds.size, 0);
    assert.deepEqual(res.burstGroups, [
      { groupIndex: 1, itemIds: ['p1', 'p2', 'p3'] },
      { groupIndex: 2, itemIds: ['p4', 'p5'] },
    ]);
    assert.equal(res.burstPhotoCount, 5);
    assert.deepEqual(res.burstById.get('p1'), { groupIndex: 1, groupSize: 3 });
    assert.deepEqual(res.burstById.get('p3'), { groupIndex: 1, groupSize: 3 });
    assert.deepEqual(res.burstById.get('p4'), { groupIndex: 2, groupSize: 2 });
    assert.deepEqual(res.burstById.get('p5'), { groupIndex: 2, groupSize: 2 });
    assert.equal(res.burstById.has('v1'), false);
    assert.equal(res.burstById.has('p6'), false);
    assert.equal(res.burstById.has('pNoDate'), false);
  });

  it('does not treat an exact intra-queue duplicate copy as a false burst series', () => {
    const base = Date.parse('2026-08-01T10:00:00Z');
    const items = [
      { id: 'orig', kind: 'image' },
      { id: 'copy', kind: 'image' },
    ];
    const takenAt = { orig: base, copy: base };
    const fps = { orig: 'v1:42:samehash', copy: 'v1:42:samehash' };

    const res = detectBurstAndDuplicateGroups(items, takenAt, fps);
    assert.deepEqual(Array.from(res.localDuplicateIds), ['copy']);
    assert.deepEqual(res.burstGroups, []);
    assert.equal(res.burstById.size, 0);

    // Distinct rapid shot alongside the duplicate copy still forms a real burst
    const withRealBurst = detectBurstAndDuplicateGroups(
      [...items, { id: 'shot2', kind: 'image' }],
      { ...takenAt, shot2: base + 1200 },
      { ...fps, shot2: 'v1:43:differenthash' },
    );
    assert.deepEqual(Array.from(withRealBurst.localDuplicateIds), ['copy']);
    assert.deepEqual(withRealBurst.burstGroups, [
      { groupIndex: 1, itemIds: ['orig', 'shot2'] },
    ]);
  });

  it('supports Map inputs and custom burstWindowMs', () => {
    const items = [
      { id: '1', kind: 'image' },
      { id: '2', kind: 'image' },
      { id: '3', kind: 'image' },
    ];
    const takenAt = new Map([
      ['1', 10_000],
      ['2', 11_000],
      ['3', 13_500],
    ]);
    const fps = new Map([
      ['1', 'v1:1:a'],
      ['2', 'v1:1:b'],
      ['3', 'v1:1:c'],
    ]);

    const tight = detectBurstAndDuplicateGroups(items, takenAt, fps, {
      burstWindowMs: 1500,
    });
    assert.deepEqual(tight.burstGroups, [
      { groupIndex: 1, itemIds: ['1', '2'] },
    ]);
    assert.equal(tight.burstById.has('3'), false);
  });
});

describe('runWithConcurrency — bounded mobile worker pool', () => {
  it('caps active workers strictly at 6 across 30 async tasks and preserves result order', async () => {
    const inputs = Array.from({ length: 30 }, (_, i) => i);
    let active = 0;
    let maxActive = 0;

    const results = await runWithConcurrency(inputs, 6, async (value) => {
      active += 1;
      if (active > maxActive) maxActive = active;
      await new Promise((resolve) => setTimeout(resolve, (value % 5) + 1));
      active -= 1;
      return value * 2;
    });

    assert.equal(maxActive, 6);
    assert.deepEqual(
      results,
      inputs.map((v) => v * 2),
    );
  });

  it('handles empty list cleanly', async () => {
    const res = await runWithConcurrency([], 6, async (x) => x);
    assert.deepEqual(res, []);
  });
});

describe('Soft 15-photo curation limit, 150-file queue cap & 15-file server batching', () => {
  it('splits 150 queued photos into 10 sequential 15-file HTTP batches', () => {
    const items = Array.from({ length: 150 }, (_, idx) => ({
      id: `p-${idx + 1}`,
      kind: 'image',
      file: { size: 500_000 },
    }));

    const batches = buildUploadBatches(items, { maxFiles: 15 });
    assert.equal(batches.length, 10);
    for (const batch of batches) {
      assert.equal(batch.kind, 'photo');
      assert.equal(batch.items.length, 15);
    }
  });

  it('raises shareTargetQueue consume cap to MAX_QUEUE_FILES = 150', async () => {
    assert.equal(MAX_QUEUE_FILES, 150);

    const fortyRecords = Array.from({ length: 40 }, (_, i) => ({
      file: { name: `shot-${i + 1}.jpg`, type: 'image/jpeg', size: 1024 },
      name: `shot-${i + 1}.jpg`,
      type: 'image/jpeg',
    }));
    const consumed40 = await consumeShareTargetFiles({
      idb: createMockIndexedDb(fortyRecords),
    });
    assert.equal(consumed40.length, 40);

    const overCapRecords = Array.from({ length: 170 }, (_, i) => ({
      file: { name: `bulk-${i + 1}.jpg`, type: 'image/jpeg', size: 1024 },
      name: `bulk-${i + 1}.jpg`,
      type: 'image/jpeg',
    }));
    const consumedCap = await consumeShareTargetFiles({
      idb: createMockIndexedDb(overCapRecords),
    });
    assert.equal(consumedCap.length, 150);
  });

  it('GalleryEdit normalizeUploadConfigPatch keeps maxFiles=15 and sets maxQueueFiles=150', () => {
    const src = readFrontend('src/pages/Gallery/GalleryEdit.jsx');
    const startIdx = src.indexOf('/* testable-helpers:start */');
    const endIdx = src.indexOf('/* testable-helpers:end */');
    const snippet = src.slice(
      startIdx + '/* testable-helpers:start */'.length,
      endIdx,
    );
    const { normalizeUploadConfigPatch } = vm.runInThisContext(
      `(function() {\n${snippet}\nreturn { normalizeUploadConfigPatch };\n})()`,
      { filename: 'GalleryEdit.jsx' },
    );

    const defaults = {
      maxPhotoMb: 100,
      maxVideoMb: 5120,
      chunkUploadThresholdMb: 64,
      chunkSizeMb: 16,
      largeChunkSizeMb: 32,
      multipartEnabled: true,
      maxFiles: 15,
      maxQueueFiles: 150,
      maxVideoDurationSec: 3600,
      stripGpsByDefault: false,
      imageExtensions: ['.jpg'],
      videoExtensions: ['.mp4'],
    };

    const defaultMerged = normalizeUploadConfigPatch({}, defaults);
    assert.equal(defaultMerged.maxFiles, 15);
    assert.equal(defaultMerged.maxQueueFiles, 150);

    const serverMerged = normalizeUploadConfigPatch(
      { maxFiles: 15, maxQueueFiles: 150, stripGpsByDefault: true },
      defaults,
    );
    assert.equal(serverMerged.maxFiles, 15);
    assert.equal(serverMerged.maxQueueFiles, 150);
    assert.equal(serverMerged.stripGpsByDefault, true);
  });
});

describe('Upload UX, stripGps default, GalleryEdit navigation, pure px CSS & LF invariants', () => {
  it('UploadPanel resolves all 3 stripGps hint states and defers to server policy when unchecked', () => {
    const src = readFrontend('src/components/UploadPanel/UploadPanel.jsx');
    const startIdx = src.indexOf('/* testable-helpers:start */');
    const endIdx = src.indexOf('/* testable-helpers:end */');
    assert.ok(startIdx >= 0 && endIdx > startIdx);
    const snippet = src.slice(
      startIdx + '/* testable-helpers:start */'.length,
      endIdx,
    );
    const { resolveStripGpsHint, resolveUploadStripGpsOption } =
      vm.runInThisContext(
        `(function() {\n${snippet}\nreturn { resolveStripGpsHint, resolveUploadStripGpsOption };\n})()`,
        { filename: 'UploadPanel.jsx' },
      );

    const echoT = (key) => key;
    // 1) Checked -> manual strip hint & explicit true payload
    assert.equal(
      resolveStripGpsHint(true, false, echoT),
      'upload.stripGpsHintManual',
    );
    assert.equal(
      resolveStripGpsHint(true, true, echoT),
      'upload.stripGpsHintManual',
    );
    assert.equal(resolveUploadStripGpsOption(true), true);

    // 2) Unchecked + Admin stripGpsOriginals: true -> admin policy hint & undefined payload
    assert.equal(
      resolveStripGpsHint(false, true, echoT),
      'upload.stripGpsHintAdminPolicy',
    );
    assert.equal(resolveUploadStripGpsOption(false), undefined);

    // 3) Unchecked + Admin stripGpsOriginals: false -> keep GPS hint & undefined payload
    assert.equal(
      resolveStripGpsHint(false, false, echoT),
      'upload.stripGpsHintKeep',
    );

    assert.match(
      src,
      /const \[stripGpsChecked, setStripGpsChecked\] = useState\(false\);/,
    );
    assert.doesNotMatch(
      src,
      /setStripGps(?:Checked)?\(config\.stripGpsByDefault\)/,
    );
    assert.match(src, /upload\.stripGpsHintManual/);
    assert.match(src, /upload\.stripGpsHintAdminPolicy/);
    assert.match(src, /upload\.stripGpsHintKeep/);
    assert.match(
      src,
      /onUpload\?\.\(readyItems,\s*\{\s*notifyFamily,\s*stripGps\s*\}\)/,
    );
  });

  it('UploadContext omits stripGps from FormData and multipart when undefined so server policy applies', () => {
    const ctx = readFrontend('src/context/UploadContext.jsx');
    assert.match(
      ctx,
      /const effectiveStripGps =\s*typeof stripGps === 'boolean' \? stripGps : undefined;/,
    );
    assert.match(
      ctx,
      /if\s*\(\s*typeof effectiveStripGps === 'boolean'\s*\)\s*\{\s*formData\.append\(\s*'stripGps',\s*effectiveStripGps\s*\?\s*'true'\s*:\s*'false',?\s*\);/,
    );
    assert.match(ctx, /stripGps:\s*effectiveStripGps/);

    const startIdx = ctx.indexOf('/* testable-helpers:start */');
    const endIdx = ctx.indexOf('/* testable-helpers:end */');
    assert.ok(startIdx >= 0 && endIdx > startIdx);
    const snippet = ctx.slice(
      startIdx + '/* testable-helpers:start */'.length,
      endIdx,
    );
    const { buildBatchUploadFormData } = vm.runInThisContext(
      `(function() {\n${snippet}\nreturn { buildBatchUploadFormData };\n})()`,
      { filename: 'UploadContext.jsx' },
    );

    const sampleFile = new File(['abc'], 'shot.jpg', { type: 'image/jpeg' });
    const batch = { kind: 'photo', items: [{ id: '1', file: sampleFile }] };

    const fdOmitted = buildBatchUploadFormData({
      folderPath: '2026/kotor',
      shouldNotifyFamily: true,
      notifyBatchId: 'b-1',
      effectiveStripGps: undefined,
      batch,
      useLegacyVideoFlag: false,
      hasVideos: false,
    });
    assert.equal(fdOmitted.has('stripGps'), false);

    const fdTrue = buildBatchUploadFormData({
      folderPath: '2026/kotor',
      shouldNotifyFamily: true,
      notifyBatchId: 'b-2',
      effectiveStripGps: true,
      batch,
      useLegacyVideoFlag: false,
      hasVideos: false,
    });
    assert.equal(fdTrue.get('stripGps'), 'true');

    const fdFalse = buildBatchUploadFormData({
      folderPath: '2026/kotor',
      shouldNotifyFamily: true,
      notifyBatchId: 'b-3',
      effectiveStripGps: false,
      batch,
      useLegacyVideoFlag: false,
      hasVideos: false,
    });
    assert.equal(fdFalse.get('stripGps'), 'false');
  });

  it('UploadPanel wires bounded concurrency (6), burst/dup badges, Quick Preview Modal, and soft-limit gate', () => {
    const src = readFrontend('src/components/UploadPanel/UploadPanel.jsx');
    assert.match(src, /CLIENT_PREP_CONCURRENCY\s*=\s*6/);
    assert.match(src, /runWithConcurrency\(/);
    assert.doesNotMatch(src, /Promise\.all\(\s*missing\.map/);
    assert.match(src, /detectBurstAndDuplicateGroups\(/);

    assert.match(src, /upload\.burstBanner/);
    assert.match(src, /upload\.burstBadge/);
    assert.match(src, /upload\.localDupBadge/);
    assert.match(src, /upload\.removeLocalDups/);

    assert.match(src, /createPortal\(/);
    assert.match(src, /ArrowLeft/);
    assert.match(src, /ArrowRight/);
    assert.match(src, /Escape/);
    assert.match(src, /upload\.previewAria/);
    assert.match(src, /upload\.previewClose/);
    assert.match(src, /upload\.previewRemove/);

    assert.match(src, /softLimitConfirmed/);
    assert.match(src, /exceedsSoftLimit\s*&&\s*!softLimitConfirmed/);
    assert.match(
      src,
      /if\s*\(!exceedsSoftLimit\)\s*\{\s*setSoftLimitConfirmed\(false\)/,
    );
    assert.match(src, /upload\.curatedSoftPill/);
    assert.match(src, /upload\.softLimitTitle/);
    assert.match(src, /upload\.softLimitBody/);
    assert.match(src, /upload\.softLimitConfirm/);
  });

  it('raises queue cap to MAX_QUEUE_FILES = 150 while preserving per-batch maxFiles in UploadContext', () => {
    const ctx = readFrontend('src/context/UploadContext.jsx');
    assert.match(ctx, /MAX_QUEUE_FILES\s*=\s*150/);
    assert.match(
      ctx,
      /buildUploadBatches\(snapshotItems,\s*\{\s*maxFiles:\s*uploadConfig\.maxFiles/,
    );
    assert.doesNotMatch(
      ctx,
      /if\s*\(\s*uploadConfig\.maxFiles\s*>\s*0\s*&&\s*items\.length\s*>\s*uploadConfig\.maxFiles\s*\)/,
    );

    assert.equal(
      fs.existsSync(
        path.join(
          FRONTEND_DIR,
          'src/components/QuickUploadDrawer/QuickUploadDrawer.jsx',
        ),
      ),
      false,
      'QuickUploadDrawer must remain removed in V6',
    );

    for (const rel of [
      'src/components/UploadPanel/UploadPanel.jsx',
      'src/pages/Gallery/GalleryEdit.jsx',
      'src/pages/ShareTarget/ShareTargetPage.jsx',
    ]) {
      const src = readFrontend(rel);
      assert.match(
        src,
        /MAX_QUEUE_FILES\s*=\s*150/,
        `${rel} must set MAX_QUEUE_FILES = 150`,
      );
    }
  });

  it('GalleryEdit adds clickable BrandLogo Home link and AccountMenu in both root and folder top bars', () => {
    const src = readFrontend('src/pages/Gallery/GalleryEdit.jsx');
    assert.match(
      src,
      /import AccountMenu from '@\/components\/AccountMenu\/AccountMenu'/,
    );
    assert.match(
      src,
      /import BrandLogo from '@\/components\/BrandLogo\/BrandLogo'/,
    );

    const logoMatches = src.match(/<BrandLogo size=\{24\}/g) || [];
    const menuMatches = src.match(/<AccountMenu \/>/g) || [];
    const homeAriaMatches = src.match(/t\('nav\.homeAria'\)/g) || [];
    assert.equal(
      logoMatches.length,
      2,
      'BrandLogo must appear in both root and folder top bars',
    );
    assert.equal(
      menuMatches.length,
      2,
      'AccountMenu must appear in both root and folder top bars',
    );
    assert.ok(homeAriaMatches.length >= 2, 'Home link must use nav.homeAria');
  });

  it('enforces pure px CSS, zero backdrop-filter, reduced-motion support, trimmed dock padding, and pure LF endings', () => {
    const cssFiles = [
      'src/components/InfoHint/InfoHint.module.css',
      'src/components/UploadPanel/UploadPanel.module.css',
      'src/pages/Gallery/GalleryEdit.module.css',
      'src/pages/ShareTarget/ShareTargetPage.module.css',
    ];
    for (const rel of cssFiles) {
      const css = readFrontend(rel);
      const noComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
      assert.doesNotMatch(
        noComments,
        /\d(?:\.\d+)?rem\b/i,
        `${rel} must never use rem units`,
      );
      assert.doesNotMatch(
        noComments,
        /backdrop-filter/i,
        `${rel} must never use backdrop-filter`,
      );
    }

    assert.match(
      readFrontend('src/components/UploadPanel/UploadPanel.module.css'),
      /@media\s*\(prefers-reduced-motion:\s*reduce\)/,
    );

    const editCss = readFrontend('src/pages/Gallery/GalleryEdit.module.css');
    assert.doesNotMatch(editCss, /120px \+ env\(safe-area-inset-bottom/);
    assert.doesNotMatch(editCss, /padding:\s*10px 10px 110px/);
    assert.match(editCss, /40px \+ env\(safe-area-inset-bottom/);

    const shareCss = readFrontend(
      'src/pages/ShareTarget/ShareTargetPage.module.css',
    );
    assert.doesNotMatch(shareCss, /120px \+ env\(safe-area-inset-bottom/);
    assert.doesNotMatch(shareCss, /padding:\s*14px 12px 104px/);
    assert.match(shareCss, /40px \+ env\(safe-area-inset-bottom/);

    const allOwned = [
      'src/utils/contentFingerprint.js',
      'src/components/UploadPanel/UploadPanel.jsx',
      'src/components/UploadPanel/UploadPanel.module.css',
      'src/context/UploadContext.jsx',
      'src/components/InfoHint/InfoHint.jsx',
      'src/components/InfoHint/InfoHint.module.css',
      'src/pages/ShareTarget/ShareTargetPage.jsx',
      'src/pages/ShareTarget/ShareTargetPage.module.css',
      'src/utils/shareTargetQueue.js',
      'src/pages/Gallery/GalleryEdit.jsx',
      'src/pages/Gallery/GalleryEdit.module.css',
      'test/uploadBurstAndSoftLimit.test.mjs',
    ];
    for (const rel of allOwned) {
      const text = readFrontend(rel);
      assert.equal(text.includes('\r'), false, `${rel} must use pure LF`);
    }
  });
});
