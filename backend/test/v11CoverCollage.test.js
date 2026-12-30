import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import sharp from 'sharp';
import pool from '../db.js';
import {
    COLLAGE_BG_HEX,
    COLLAGE_GAP_PX,
    COLLAGE_HEIGHT,
    COLLAGE_LAYOUTS,
    COLLAGE_MAX_ITEMS,
    COLLAGE_MIN_ITEMS,
    COLLAGE_RADIUS_PX,
    COLLAGE_WIDTH,
    computeCollageCells,
} from '../utils/collageLayout.js';
import {
    COLLAGE_MAX_SOURCE_BYTES,
    generateCoverCollageBuffer,
} from '../utils/collageGenerator.js';
import {
    computeCardStats,
    isCustomCoverKeyForFolder,
    normalizePreviewInput,
    resolveActiveCardPreview,
    syncCardByPath,
} from '../utils/galleryCardSync.js';
import { categoryOf } from '../utils/auditLog.js';
import { createGalleryRouter } from '../routes/gallery.js';
import { requireEditorOrAdmin } from '../utils/requireRole.js';
import {
    buildCoverCollageRateLimitKey,
    coverCollageRateLimiter,
    createAlbumCoverCollage,
    handleCreateCoverCollage,
    handleDeleteCardAdmin,
    handleSetAlbumCover,
    handleUpdateCardAdmin,
    isValidAlbumPreviewKeyForFolder,
    isValidCardPreviewKey,
    setAlbumCover,
    uploadRateLimiter,
} from '../routes/galleryEdit.js';
import { resolveRemappedPreviewKey } from '../workers/galleryReorderJobProcessor.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

async function withTestServer(app, fn) {
    const server = await new Promise((resolve) => {
        const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
    });
    const { port } = server.address();
    try {
        return await fn(`http://127.0.0.1:${port}`);
    } finally {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
    }
}

async function makeFixtureImage(
    color,
    { format = 'webp', width = 200, height = 150, withExif = false } = {},
) {
    let pipeline = sharp({
        create: {
            width,
            height,
            channels: 3,
            background: color,
        },
    });
    if (withExif) {
        pipeline = pipeline.withExif({
            IFD0: { Make: 'TestCam', Model: 'V11-Sensor' },
            IFD3: { GPSLatitudeRef: 'N', GPSLongitudeRef: 'E' },
        });
    }
    if (format === 'png') {
        return pipeline.png().toBuffer();
    }
    if (format === 'jpeg') {
        return pipeline.jpeg({ quality: 85 }).toBuffer();
    }
    return pipeline.webp({ quality: 85 }).toBuffer();
}

function listWebpRiffChunks(buf) {
    assert.ok(Buffer.isBuffer(buf) && buf.length >= 12);
    assert.equal(buf.toString('latin1', 0, 4), 'RIFF');
    assert.equal(buf.toString('latin1', 8, 12), 'WEBP');
    const chunks = [];
    let offset = 12;
    while (offset + 8 <= buf.length) {
        const fourCc = buf.toString('latin1', offset, offset + 4);
        const size = buf.readUInt32LE(offset + 4);
        chunks.push(fourCc);
        offset += 8 + size + (size & 1);
    }
    return chunks;
}

// =========================================================================
// 1. Exhaustive Geometry Tests: 2..10 × 4 layouts × 3 gaps = 108 cases
// =========================================================================

test('collageLayout: computeCollageCells invariants across all counts (2..10), layouts, and gaps', async () => {
    assert.equal(COLLAGE_WIDTH, 800);
    assert.equal(COLLAGE_HEIGHT, 600);
    assert.equal(COLLAGE_MIN_ITEMS, 2);
    assert.equal(COLLAGE_MAX_ITEMS, 10);
    assert.deepEqual(COLLAGE_LAYOUTS, ['auto', 'hero', 'mosaic', 'strips']);
    assert.deepEqual(COLLAGE_GAP_PX, { none: 0, thin: 6, wide: 12 });
    assert.deepEqual(COLLAGE_RADIUS_PX, { none: 0, soft: 10 });
    assert.deepEqual(COLLAGE_BG_HEX, {
        dark: '#0d131c',
        slate: '#1e2b3f',
        light: '#f1f5f9',
    });

    // Out-of-range counts return empty array
    for (const badCount of [0, 1, -2, 11, 2.5, NaN, null]) {
        assert.deepEqual(computeCollageCells({ count: badCount }), []);
    }

    const gaps = Object.keys(COLLAGE_GAP_PX);
    for (const layout of COLLAGE_LAYOUTS) {
        for (const gap of gaps) {
            const gapPx = COLLAGE_GAP_PX[gap];

            for (
                let count = COLLAGE_MIN_ITEMS;
                count <= COLLAGE_MAX_ITEMS;
                count += 1
            ) {
                const cells = computeCollageCells({
                    count,
                    width: COLLAGE_WIDTH,
                    height: COLLAGE_HEIGHT,
                    layout,
                    gap,
                });
                const label = `layout=${layout} gap=${gap} count=${count}`;
                assert.equal(cells.length, count, `${label}: exact count`);

                let minX = Infinity;
                let minY = Infinity;
                let maxX = -Infinity;
                let maxY = -Infinity;

                for (let i = 0; i < cells.length; i += 1) {
                    const c = cells[i];
                    assert.ok(
                        Number.isInteger(c.x) &&
                            Number.isInteger(c.y) &&
                            Number.isInteger(c.width) &&
                            Number.isInteger(c.height),
                        `${label} cell[${i}]: integer coordinates`,
                    );
                    assert.ok(
                        c.width >= 16 && c.height >= 16,
                        `${label} cell[${i}]: dimensions >= 16`,
                    );
                    assert.ok(
                        c.x >= 0 &&
                            c.y >= 0 &&
                            c.x + c.width <= COLLAGE_WIDTH &&
                            c.y + c.height <= COLLAGE_HEIGHT,
                        `${label} cell[${i}]: inside canvas bounds`,
                    );
                    minX = Math.min(minX, c.x);
                    minY = Math.min(minY, c.y);
                    maxX = Math.max(maxX, c.x + c.width);
                    maxY = Math.max(maxY, c.y + c.height);
                }

                // Flush outer edges (pad = 0, ZERO 1px drift)
                assert.equal(minX, 0, `${label}: left edge flush to 0`);
                assert.equal(minY, 0, `${label}: top edge flush to 0`);
                assert.equal(
                    maxX,
                    COLLAGE_WIDTH,
                    `${label}: right edge flush to width`,
                );
                assert.equal(
                    maxY,
                    COLLAGE_HEIGHT,
                    `${label}: bottom edge flush to height`,
                );

                // Zero overlapping cells & inner spacing >= gapPx
                for (let i = 0; i < cells.length; i += 1) {
                    for (let j = i + 1; j < cells.length; j += 1) {
                        const a = cells[i];
                        const b = cells[j];
                        const separatedX =
                            a.x + a.width + gapPx <= b.x ||
                            b.x + b.width + gapPx <= a.x;
                        const separatedY =
                            a.y + a.height + gapPx <= b.y ||
                            b.y + b.height + gapPx <= a.y;
                        assert.ok(
                            separatedX || separatedY,
                            `${label}: cells ${i} and ${j} must not overlap and must respect gap=${gapPx}`,
                        );
                    }
                }
            }
        }
    }

    // Verify exact pixel-for-pixel parity with frontend collageLayout.js
    const feModuleUrl = pathToFileURL(
        path.join(REPO_ROOT, 'frontend', 'src', 'utils', 'collageLayout.js'),
    ).href;
    const feLayout = await import(feModuleUrl);
    for (const layout of COLLAGE_LAYOUTS) {
        for (const gap of gaps) {
            for (
                let count = COLLAGE_MIN_ITEMS;
                count <= COLLAGE_MAX_ITEMS;
                count += 1
            ) {
                assert.deepEqual(
                    computeCollageCells({ count, layout, gap }),
                    feLayout.computeCollageCells({ count, layout, gap }),
                    `BE/FE parity mismatch for layout=${layout} gap=${gap} count=${count}`,
                );
            }
        }
    }
});

// =========================================================================
// 2. Sharp Compositor Tests: 800×600 WebP, zero EXIF/XMP/ICC, rounded masks
// =========================================================================

test('collageGenerator: composites 800×600 WebP with zero metadata and validates inputs', async () => {
    const [redJpegWithExif, greenPng, blueWebp, goldWebp] = await Promise.all([
        makeFixtureImage(
            { r: 220, g: 40, b: 40 },
            { format: 'jpeg', withExif: true },
        ),
        makeFixtureImage({ r: 30, g: 190, b: 70 }, { format: 'png' }),
        makeFixtureImage({ r: 40, g: 110, b: 230 }, { format: 'webp' }),
        makeFixtureImage({ r: 240, g: 190, b: 30 }, { format: 'webp' }),
    ]);

    // Confirm input fixture really carries EXIF so metadata stripping is proven
    const inputMeta = await sharp(redJpegWithExif).metadata();
    assert.ok(inputMeta.exif, 'test fixture should have EXIF metadata');

    // Test 4-photo soft rounded collage on light background
    const collage4 = await generateCoverCollageBuffer({
        imageBuffers: [redJpegWithExif, greenPng, blueWebp, goldWebp],
        layout: 'mosaic',
        gap: 'wide',
        radius: 'soft',
        background: 'light',
    });
    const meta4 = await sharp(collage4).metadata();
    assert.equal(meta4.format, 'webp');
    assert.equal(meta4.width, COLLAGE_WIDTH);
    assert.equal(meta4.height, COLLAGE_HEIGHT);
    assert.equal(meta4.exif, undefined, 'output WebP must contain 0 EXIF');
    assert.equal(meta4.xmp, undefined, 'output WebP must contain 0 XMP');
    assert.equal(meta4.icc, undefined, 'output WebP must contain 0 ICC');
    assert.equal(meta4.iptc, undefined, 'output WebP must contain 0 IPTC');

    const chunks = listWebpRiffChunks(collage4);
    assert.equal(chunks.includes('EXIF'), false);
    assert.equal(chunks.includes('XMP '), false);
    assert.equal(chunks.includes('ICCP'), false);

    // Check rounded top-left corner pixel (0, 0) reveals light bg #f1f5f9
    // instead of solid red (220, 40, 40), outer top edge (400, 0) sits flush to
    // cell[0] red (pad = 0, no outer border), and inner gap divider matches #f1f5f9
    const { data: rawPixels, info } = await sharp(collage4)
        .raw()
        .toBuffer({ resolveWithObject: true });
    const r0 = rawPixels[0];
    const g0 = rawPixels[1];
    const b0 = rawPixels[2];
    assert.ok(
        g0 > 200 && b0 > 200,
        `rounded corner (0,0) should reveal light bg, got rgb(${r0},${g0},${b0})`,
    );

    const topEdgeOff = Math.floor(info.width / 2) * info.channels;
    const rt = rawPixels[topEdgeOff];
    const gt = rawPixels[topEdgeOff + 1];
    const bt = rawPixels[topEdgeOff + 2];
    assert.ok(
        rt > 180 && gt < 80 && bt < 80,
        `outer top edge (400,0) must be flush red tile (pad=0), got rgb(${rt},${gt},${bt})`,
    );

    const mosaicCells4 = computeCollageCells({
        count: 4,
        layout: 'mosaic',
        gap: 'wide',
    });
    const dividerY =
        mosaicCells4[0].y +
        mosaicCells4[0].height +
        Math.floor(COLLAGE_GAP_PX.wide / 2);
    const dividerOff =
        (dividerY * info.width + Math.floor(info.width / 2)) * info.channels;
    const rd = rawPixels[dividerOff];
    const gd = rawPixels[dividerOff + 1];
    const bd = rawPixels[dividerOff + 2];
    assert.ok(
        Math.abs(rd - 241) <= 8 &&
            Math.abs(gd - 245) <= 8 &&
            Math.abs(bd - 249) <= 8,
        `inner divider pixel (400,${dividerY}) should reveal light bg #f1f5f9, got rgb(${rd},${gd},${bd})`,
    );

    // Test 10-photo hero collage with gap='none', radius='none'
    const tenBuffers = Array.from({ length: 10 }, (_, i) =>
        i % 2 === 0 ? blueWebp : goldWebp,
    );
    const collage10 = await generateCoverCollageBuffer({
        imageBuffers: tenBuffers,
        layout: 'hero',
        gap: 'none',
        radius: 'none',
        background: 'dark',
    });
    const meta10 = await sharp(collage10).metadata();
    assert.equal(meta10.format, 'webp');
    assert.equal(meta10.width, COLLAGE_WIDTH);
    assert.equal(meta10.height, COLLAGE_HEIGHT);
    assert.equal(meta10.exif, undefined);

    // Validation rejections
    await assert.rejects(
        () => generateCoverCollageBuffer({ imageBuffers: [blueWebp] }),
        /between 2 and 10/,
    );
    await assert.rejects(
        () =>
            generateCoverCollageBuffer({
                imageBuffers: Array.from({ length: 11 }, () => blueWebp),
            }),
        /between 2 and 10/,
    );
    await assert.rejects(
        () =>
            generateCoverCollageBuffer({
                imageBuffers: [blueWebp, Buffer.alloc(0)],
            }),
        /empty/i,
    );
    await assert.rejects(
        () =>
            generateCoverCollageBuffer({
                imageBuffers: [
                    blueWebp,
                    Buffer.alloc(COLLAGE_MAX_SOURCE_BYTES + 1, 1),
                ],
            }),
        /exceeds maximum/i,
    );
});

// =========================================================================
// 3. covers/<folder>/collage.webp Preservation in Sync, Gallery Cards & Audit
// =========================================================================

test('galleryCardSync, gallery.js & auditLog preserve covers/<folder>/collage.webp cleanly', async () => {
    const folder = '2026/adriatic';
    const collageKey = `covers/${folder}/collage.webp`;

    // normalizePreviewInput preserves covers/ and strips leading slashes
    assert.equal(normalizePreviewInput(collageKey), collageKey);
    assert.equal(normalizePreviewInput(`/${collageKey}`), collageKey);
    assert.equal(
        normalizePreviewInput('preview/2026/adriatic/01.webp'),
        'preview/2026/adriatic/01.webp',
    );
    assert.equal(
        normalizePreviewInput('2026/adriatic/01.webp'),
        'preview/2026/adriatic/01.webp',
    );
    assert.equal(normalizePreviewInput(null), null);

    // isCustomCoverKeyForFolder strict folder & filename scoping
    assert.equal(isCustomCoverKeyForFolder(collageKey, folder), true);
    assert.equal(
        isCustomCoverKeyForFolder('covers/2026/other/collage.webp', folder),
        false,
    );
    assert.equal(
        isCustomCoverKeyForFolder(
            'covers/2026/adriatic/../other/collage.webp',
            folder,
        ),
        false,
    );
    assert.equal(
        isCustomCoverKeyForFolder('covers/2026/adriatic/collage.png', folder),
        false,
    );

    // auditLog categoryOf classifies cover-collage as admin
    assert.equal(
        categoryOf('/api/gallery/cover-collage', 'Обновлён коллаж обложки'),
        'admin',
    );

    const nonEmptyStats = computeCardStats(folder, [
        { key: `preview/${folder}/01.webp`, etag: 'e1' },
        { key: `preview/${folder}/02.webp`, etag: 'e2' },
    ]);
    const emptyStats = computeCardStats(folder, []);

    // resolveActiveCardPreview preserves covers/ when imageCount > 0
    assert.deepEqual(
        resolveActiveCardPreview(collageKey, null, nonEmptyStats, {
            folderPath: folder,
            currentPreviewEtag: 'etag-collage-1',
        }),
        { previewKey: collageKey, previewEtag: 'etag-collage-1' },
    );

    // resolveActiveCardPreview clears covers/ when album becomes empty
    assert.deepEqual(
        resolveActiveCardPreview(collageKey, null, emptyStats, {
            folderPath: folder,
            currentPreviewEtag: 'etag-collage-1',
        }),
        { previewKey: null, previewEtag: null },
    );

    // resolveActiveCardPreview rejects cross-album covers/ and falls back to firstImageKey
    assert.deepEqual(
        resolveActiveCardPreview(
            'covers/2026/other/collage.webp',
            null,
            nonEmptyStats,
            {
                folderPath: folder,
                currentPreviewEtag: 'etag-other',
            },
        ),
        { previewKey: `preview/${folder}/01.webp`, previewEtag: 'e1' },
    );

    // syncCardByPath (non-forceRefresh): preserves collage when imageCount > 0 without HEAD
    let headCalls = 0;
    let syncPatches = [];
    const keptCard = await syncCardByPath(folder, null, {
        deps: {
            getCardByPath: async () => ({
                id: 10,
                path: folder,
                imageCount: 2,
                videoCount: 0,
                previewKey: collageKey,
                previewEtag: 'etag-collage-1',
            }),
            loadCardStatsFromS3: async () => nonEmptyStats,
            headObjectMeta: async () => {
                headCalls += 1;
                return { exists: true, etag: 'etag-collage-1' };
            },
            syncCardFields: async (id, patch) => {
                syncPatches.push(patch);
                return { id, path: folder, ...patch };
            },
            clearPreviewCache: async () => {},
            clearMediaIndex: async () => {},
        },
    });
    assert.equal(headCalls, 0);
    assert.equal(syncPatches.length, 0);
    assert.equal(keptCard.previewKey, collageKey);
    assert.equal(keptCard.previewEtag, 'etag-collage-1');

    // syncCardByPath: clears collage and best-effort deletes S3 orphan when imageCount === 0
    syncPatches = [];
    const deletedEmptyCovers = [];
    const clearedCard = await syncCardByPath(folder, null, {
        deps: {
            getCardByPath: async () => ({
                id: 10,
                path: folder,
                imageCount: 2,
                videoCount: 0,
                previewKey: collageKey,
                previewEtag: 'etag-collage-1',
            }),
            loadCardStatsFromS3: async () => emptyStats,
            syncCardFields: async (id, patch) => {
                syncPatches.push(patch);
                return { id, path: folder, ...patch };
            },
            deleteFromS3: async (key) => {
                deletedEmptyCovers.push(key);
            },
            clearPreviewCache: async () => {},
            clearMediaIndex: async () => {},
        },
    });
    assert.equal(syncPatches.length, 1);
    assert.equal(clearedCard.previewKey, null);
    assert.equal(clearedCard.previewEtag, null);
    assert.deepEqual(deletedEmptyCovers, [collageKey]);

    // syncCardByPath with forceRefresh=true: S3 404 (exists: false) falls back to firstImageKey
    syncPatches = [];
    const fallback404 = await syncCardByPath(folder, null, {
        forceRefresh: true,
        deps: {
            getCardByPath: async () => ({
                id: 10,
                path: folder,
                imageCount: 2,
                videoCount: 0,
                previewKey: collageKey,
                previewEtag: 'etag-collage-1',
            }),
            loadCardStatsFromS3: async () => nonEmptyStats,
            headObjectMeta: async (key) => {
                assert.equal(key, collageKey);
                return { exists: false, etag: null };
            },
            syncCardFields: async (id, patch) => {
                syncPatches.push(patch);
                return { id, path: folder, ...patch };
            },
            clearPreviewCache: async () => {},
            clearMediaIndex: async () => {},
        },
    });
    assert.equal(syncPatches.length, 1);
    assert.equal(fallback404.previewKey, `preview/${folder}/01.webp`);
    assert.equal(fallback404.previewEtag, 'e1');

    // syncCardByPath with forceRefresh=true: thrown NoSuchKey falls back to firstImageKey
    syncPatches = [];
    const fallbackThrown = await syncCardByPath(folder, null, {
        forceRefresh: true,
        deps: {
            getCardByPath: async () => ({
                id: 10,
                path: folder,
                imageCount: 2,
                videoCount: 0,
                previewKey: collageKey,
                previewEtag: 'etag-collage-1',
            }),
            loadCardStatsFromS3: async () => nonEmptyStats,
            headObjectMeta: async () => {
                const err = new Error('Not found');
                err.code = 'NoSuchKey';
                throw err;
            },
            syncCardFields: async (id, patch) => {
                syncPatches.push(patch);
                return { id, path: folder, ...patch };
            },
            clearPreviewCache: async () => {},
            clearMediaIndex: async () => {},
        },
    });
    assert.equal(fallbackThrown.previewKey, `preview/${folder}/01.webp`);

    // syncCardByPath with forceRefresh=true: transient 503 preserves collage!
    syncPatches = [];
    const preservedOn503 = await syncCardByPath(folder, null, {
        forceRefresh: true,
        deps: {
            getCardByPath: async () => ({
                id: 10,
                path: folder,
                imageCount: 2,
                videoCount: 0,
                previewKey: collageKey,
                previewEtag: 'etag-collage-1',
            }),
            loadCardStatsFromS3: async () => nonEmptyStats,
            headObjectMeta: async () => {
                const err = new Error('ServiceUnavailable');
                err.$metadata = { httpStatusCode: 503 };
                throw err;
            },
            syncCardFields: async (id, patch) => {
                syncPatches.push(patch);
                return { id, path: folder, ...patch };
            },
            clearPreviewCache: async () => {},
            clearMediaIndex: async () => {},
        },
    });
    assert.equal(syncPatches.length, 0);
    assert.equal(preservedOn503.previewKey, collageKey);
    assert.equal(preservedOn503.previewEtag, 'etag-collage-1');

    // GET /api/gallery/cards preserves covers/ prefix when signing
    const signedKeys = [];
    const galleryApp = express();
    galleryApp.use((req, _res, next) => {
        req.session = { user: { id: 1, role: 'user' } };
        next();
    });
    galleryApp.use(
        '/api/gallery',
        createGalleryRouter({
            listCards: async () => [
                {
                    id: 10,
                    path: folder,
                    year: 2026,
                    title: 'Адриатика',
                    imageCount: 2,
                    videoCount: 0,
                    sortOrder: 10,
                    previewKey: collageKey,
                    previewEtag: 'etag-collage-1',
                    mapEnabled: true,
                },
            ],
            getUnreadCountsForUser: async () => new Map(),
            getStableSignedUrl: async (key, ver) => {
                signedKeys.push({ key, ver });
                return `https://cdn.example/${key}?v=${ver}`;
            },
        }),
    );
    await withTestServer(galleryApp, async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/gallery/cards`);
        assert.equal(res.status, 200);
        const json = await res.json();
        assert.equal(json.cards.length, 1);
        assert.equal(json.cards[0].previewKey, collageKey);
        assert.equal(
            json.cards[0].thumbnailUrl,
            `https://cdn.example/${collageKey}?v=etag-collage-1`,
        );
        assert.deepEqual(signedKeys, [
            { key: collageKey, ver: 'etag-collage-1' },
        ]);
    });
});

// =========================================================================
// 4. POST /api/gallery/cover-collage HTTP Validation, RBAC, Happy Path & set-cover Cleanup
// =========================================================================

test('POST /api/gallery/cover-collage: validates RBAC, keys, busy folder, and generates real Sharp collage', async () => {
    const folder = '2026/trip';
    const [img1, img2, img3] = await Promise.all([
        makeFixtureImage({ r: 210, g: 70, b: 60 }, { format: 'webp' }),
        makeFixtureImage({ r: 60, g: 160, b: 220 }, { format: 'webp' }),
        makeFixtureImage({ r: 90, g: 200, b: 110 }, { format: 'webp' }),
    ]);

    const s3Buffers = new Map([
        [`preview/${folder}/1.webp`, img1],
        [`preview/${folder}/2.webp`, img2],
        [`preview/${folder}/3.webp`, img3],
    ]);

    let activeRole = 'editor';
    let cardExists = true;
    let folderBusy = false;
    let simulateOversized = false;
    const uploadedObjects = [];
    const savedCovers = [];
    const invalidatedFolders = [];
    const auditLogs = [];
    const fetchMaxBytesSeen = [];

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.session = { user: { id: 42, role: activeRole } };
        next();
    });
    app.post('/api/gallery/cover-collage', requireEditorOrAdmin, (req, res) =>
        handleCreateCoverCollage(req, res, {
            getCardByPath: async (p) =>
                cardExists && p === folder
                    ? { id: 77, path: folder, previewKey: null }
                    : null,
            getFoldersWithActiveJobs: async (types) => {
                assert.deepEqual(types, [
                    'gallery-reorder',
                    'gallery-reconcile',
                    'gallery-soft-delete',
                ]);
                return folderBusy ? new Set([folder]) : new Set();
            },
            getFolderPreviews: async () => [
                { key: `preview/${folder}/1.webp`, etag: 'e1' },
                { key: `preview/${folder}/2.webp`, etag: 'e2' },
                { key: `preview/${folder}/3.webp`, etag: 'e3' },
            ],
            refreshFolderPreviews: async () => [
                { key: `preview/${folder}/1.webp`, etag: 'e1' },
                { key: `preview/${folder}/2.webp`, etag: 'e2' },
                { key: `preview/${folder}/3.webp`, etag: 'e3' },
            ],
            getObjectBufferFromS3: async (key, opts) => {
                fetchMaxBytesSeen.push(opts?.maxBytes);
                if (simulateOversized) {
                    const err = new Error('Too large');
                    err.code = 'ObjectTooLarge';
                    throw err;
                }
                return s3Buffers.get(key) || Buffer.alloc(0);
            },
            uploadToS3: async (buffer, key, contentType, opts) => {
                uploadedObjects.push({ buffer, key, contentType, opts });
                return { ETag: '"etag-generated-collage-77"' };
            },
            updateCardPreviewKey: async (cardId, previewKey, previewEtag) => {
                savedCovers.push({ cardId, previewKey, previewEtag });
                return {
                    id: cardId,
                    path: folder,
                    previewKey,
                    previewEtag,
                };
            },
            invalidateCardExistsCache: async (f) => {
                invalidatedFolders.push(f);
            },
            getStableSignedUrl: async (key, ver) =>
                `https://s3.local/${key}?v=${ver}`,
            logAction: (_req, action, details, extra) => {
                auditLogs.push({ action, details, extra });
            },
        }),
    );

    const postCollage = (baseUrl, payload) =>
        fetch(`${baseUrl}/api/gallery/cover-collage`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
            },
            body: JSON.stringify(payload),
        });

    await withTestServer(app, async (baseUrl) => {
        // RBAC: regular user rejected with 403
        activeRole = 'user';
        const userRes = await postCollage(baseUrl, {
            folderPath: folder,
            keys: [`preview/${folder}/1.webp`, `preview/${folder}/2.webp`],
        });
        assert.equal(userRes.status, 403);

        activeRole = 'editor';

        // < 2 keys -> 400
        const tooFew = await postCollage(baseUrl, {
            folderPath: folder,
            keys: [`preview/${folder}/1.webp`],
        });
        assert.equal(tooFew.status, 400);

        // > 10 keys -> 400
        const tooMany = await postCollage(baseUrl, {
            folderPath: folder,
            keys: Array.from(
                { length: 11 },
                (_, i) => `preview/${folder}/${i + 1}.webp`,
            ),
        });
        assert.equal(tooMany.status, 400);

        // Duplicate keys -> 400
        const dupKeys = await postCollage(baseUrl, {
            folderPath: folder,
            keys: [`preview/${folder}/1.webp`, `preview/${folder}/1.webp`],
        });
        assert.equal(dupKeys.status, 400);

        // Cross-album key -> 400
        const crossAlbum = await postCollage(baseUrl, {
            folderPath: folder,
            keys: [`preview/${folder}/1.webp`, 'preview/2026/other/2.webp'],
        });
        assert.equal(crossAlbum.status, 400);

        // Soft-deleted key -> 400
        const softDeleted = await postCollage(baseUrl, {
            folderPath: folder,
            keys: [
                `preview/${folder}/1.webp`,
                `preview/${folder}/delete_2__deleteCreated_20260601.webp`,
            ],
        });
        assert.equal(softDeleted.status, 400);

        // Invalid layout/gap/radius/background -> 400
        const badLayout = await postCollage(baseUrl, {
            folderPath: folder,
            keys: [`preview/${folder}/1.webp`, `preview/${folder}/2.webp`],
            layout: 'spiral',
        });
        assert.equal(badLayout.status, 400);

        // Missing key in S3 folder previews -> 400
        const missingKey = await postCollage(baseUrl, {
            folderPath: folder,
            keys: [`preview/${folder}/1.webp`, `preview/${folder}/999.webp`],
        });
        assert.equal(missingKey.status, 400);

        // Missing album -> 404 ALBUM_NOT_FOUND
        cardExists = false;
        const notFoundRes = await postCollage(baseUrl, {
            folderPath: folder,
            keys: [`preview/${folder}/1.webp`, `preview/${folder}/2.webp`],
        });
        assert.equal(notFoundRes.status, 404);
        assert.equal((await notFoundRes.json()).code, 'ALBUM_NOT_FOUND');
        cardExists = true;

        // Busy folder -> 409 FOLDER_BUSY
        folderBusy = true;
        const busyRes = await postCollage(baseUrl, {
            folderPath: folder,
            keys: [`preview/${folder}/1.webp`, `preview/${folder}/2.webp`],
        });
        assert.equal(busyRes.status, 409);
        assert.equal((await busyRes.json()).code, 'FOLDER_BUSY');
        folderBusy = false;

        // Oversized preview object from S3 -> 400
        simulateOversized = true;
        const oversizedRes = await postCollage(baseUrl, {
            folderPath: folder,
            keys: [`preview/${folder}/1.webp`, `preview/${folder}/2.webp`],
        });
        assert.equal(oversizedRes.status, 400);
        simulateOversized = false;

        // Happy path -> 200 with real Sharp 800×600 WebP uploaded to covers/<folder>/collage.webp
        const okRes = await postCollage(baseUrl, {
            folderPath: folder,
            keys: [
                `preview/${folder}/1.webp`,
                `preview/${folder}/2.webp`,
                `preview/${folder}/3.webp`,
            ],
            layout: 'hero',
            gap: 'thin',
            radius: 'soft',
            background: 'slate',
        });
        assert.equal(okRes.status, 200);
        const okJson = await okRes.json();
        assert.equal(okJson.status, 'success');
        assert.equal(okJson.message, 'Коллаж обложки сохранён');
        assert.equal(okJson.previewKey, `covers/${folder}/collage.webp`);
        assert.equal(okJson.previewEtag, 'etag-generated-collage-77');
        assert.equal(
            okJson.thumbnailUrl,
            `https://s3.local/covers/${folder}/collage.webp?v=etag-generated-collage-77`,
        );

        assert.equal(uploadedObjects.length, 1);
        const uploaded = uploadedObjects[0];
        assert.equal(uploaded.key, `covers/${folder}/collage.webp`);
        assert.equal(uploaded.contentType, 'image/webp');
        assert.equal(
            uploaded.opts?.cacheControl,
            'private, max-age=31536000, immutable',
        );
        assert.ok(
            uploaded.opts?.signal instanceof AbortSignal,
            'putS3 must receive request AbortSignal',
        );
        const outMeta = await sharp(uploaded.buffer).metadata();
        assert.equal(outMeta.format, 'webp');
        assert.equal(outMeta.width, COLLAGE_WIDTH);
        assert.equal(outMeta.height, COLLAGE_HEIGHT);
        assert.equal(outMeta.exif, undefined);

        // Verified <= 512 KiB per fetched preview buffer limit
        assert.ok(
            fetchMaxBytesSeen.every(
                (bytes) => Number.isInteger(bytes) && bytes <= 512 * 1024,
            ),
            'S3 preview fetch must enforce <= 512 KiB maxBytes',
        );

        assert.deepEqual(savedCovers, [
            {
                cardId: 77,
                previewKey: `covers/${folder}/collage.webp`,
                previewEtag: 'etag-generated-collage-77',
            },
        ]);
        assert.deepEqual(invalidatedFolders, [folder]);
        assert.equal(auditLogs.length, 1);
    });
});

test('covers/ key validation, rate limit key & set-cover cleanup of stale collage', async () => {
    // Card preview key validators allow covers/<folder>/<name>.webp while enforcing folder scope
    assert.equal(isValidCardPreviewKey('covers/2026/trip/collage.webp'), true);
    assert.equal(isValidCardPreviewKey('covers/2026/trip/evil.html'), false);
    assert.equal(
        isValidAlbumPreviewKeyForFolder(
            'covers/2026/trip/collage.webp',
            '2026/trip',
        ),
        true,
    );
    assert.equal(
        isValidAlbumPreviewKeyForFolder(
            'covers/2026/other/collage.webp',
            '2026/trip',
        ),
        false,
    );

    // Per-user rate-limit key builder
    assert.equal(
        buildCoverCollageRateLimitKey({ session: { user: { id: 9 } } }),
        'cover-collage:user:9',
    );
    assert.equal(
        buildCoverCollageRateLimitKey({ ip: '127.0.0.1' }),
        'cover-collage:ip:127.0.0.1',
    );

    // set-cover stays restricted to preview/ media items (rejects covers/ target)
    const rejectCoverTarget = await setAlbumCover({
        rawPath: '2026/trip',
        rawPreviewKey: 'covers/2026/trip/collage.webp',
    });
    assert.equal(rejectCoverTarget.ok, false);
    assert.equal(rejectCoverTarget.httpStatus, 400);

    // set-cover replaces an existing covers/ key and best-effort deletes the stale collage in S3
    const deletedKeys = [];
    const saved = [];
    const res = await setAlbumCover({
        rawPath: '2026/trip',
        rawPreviewKey: 'preview/2026/trip/1.webp',
        deps: {
            getCardByPath: async () => ({
                id: 12,
                path: '2026/trip',
                previewKey: 'covers/2026/trip/collage.webp',
                previewEtag: 'etag-old-collage',
            }),
            getFolderPreviews: async () => [
                { key: 'preview/2026/trip/1.webp', etag: '"etag-photo-1"' },
            ],
            updateCardPreviewKey: async (id, key, etag) => {
                saved.push({ id, key, etag });
            },
            invalidateCardExistsCache: async () => {},
            deleteFromS3: async (key) => {
                deletedKeys.push(key);
            },
        },
    });
    assert.equal(res.ok, true);
    assert.equal(res.previewKey, 'preview/2026/trip/1.webp');
    assert.equal(res.previewEtag, 'etag-photo-1');
    assert.deepEqual(saved, [
        {
            id: 12,
            key: 'preview/2026/trip/1.webp',
            etag: 'etag-photo-1',
        },
    ]);
    assert.deepEqual(deletedKeys, ['covers/2026/trip/collage.webp']);

    // POST /api/gallery/set-cover HTTP response exposes both previewKey and previewEtag
    const setCoverAuditLogs = [];
    const setCoverApp = express();
    setCoverApp.use(express.json());
    setCoverApp.use((req, _res, next) => {
        req.session = { user: { id: 42, role: 'editor' } };
        next();
    });
    setCoverApp.post('/api/gallery/set-cover', (req, res) =>
        handleSetAlbumCover(req, res, {
            getCardByPath: async (p) =>
                p === '2026/trip'
                    ? {
                          id: 12,
                          path: '2026/trip',
                          previewKey: 'covers/2026/trip/collage.webp',
                          previewEtag: 'etag-old-collage',
                      }
                    : null,
            getFolderPreviews: async () => [
                { key: 'preview/2026/trip/1.webp', etag: '"etag-http-1"' },
            ],
            updateCardPreviewKey: async () => {},
            invalidateCardExistsCache: async () => {},
            deleteFromS3: async () => {},
            logAction: (_req, action, details, extra) => {
                setCoverAuditLogs.push({ action, details, extra });
            },
        }),
    );

    await withTestServer(setCoverApp, async (baseUrl) => {
        const httpRes = await fetch(`${baseUrl}/api/gallery/set-cover`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
            },
            body: JSON.stringify({
                path: '2026/trip',
                previewKey: 'preview/2026/trip/1.webp',
            }),
        });
        assert.equal(httpRes.status, 200);
        const httpJson = await httpRes.json();
        assert.equal(httpJson.status, 'success');
        assert.equal(httpJson.message, 'Обложка альбома обновлена');
        assert.equal(httpJson.previewKey, 'preview/2026/trip/1.webp');
        assert.equal(httpJson.previewEtag, 'etag-http-1');
        assert.equal(setCoverAuditLogs.length, 1);
    });

    // set-cover still succeeds even if best-effort deleteFromS3 fails
    const resilientRes = await setAlbumCover({
        rawPath: '2026/trip',
        rawPreviewKey: 'preview/2026/trip/1.webp',
        deps: {
            getCardByPath: async () => ({
                id: 12,
                path: '2026/trip',
                previewKey: 'covers/2026/trip/collage.webp',
            }),
            getFolderPreviews: async () => [
                { key: 'preview/2026/trip/1.webp', etag: 'etag-photo-1' },
            ],
            updateCardPreviewKey: async () => {},
            invalidateCardExistsCache: async () => {},
            deleteFromS3: async () => {
                throw new Error('S3 transient error');
            },
        },
    });
    assert.equal(resilientRes.ok, true);
});

// =========================================================================
// 5. Audit #652 LOW #1-#3 Regressions: Reorder Guard, Orphan Cleanup & forceRefresh
// =========================================================================

test('LOW #1: resolveRemappedPreviewKey returns null for covers/ even when a preview/.../collage.webp item moves', () => {
    const folder = '2026/trip';
    const moves = [
        {
            sourceKey: `preview/${folder}/collage.webp`,
            targetKey: `preview/${folder}/05.webp`,
            fromPreviewKey: `preview/${folder}/collage.webp`,
            toPreviewKey: `preview/${folder}/05.webp`,
        },
        {
            sourceKey: `original_photo/${folder}/collage.jpg`,
            targetKey: `original_photo/${folder}/05.jpg`,
        },
    ];

    assert.equal(
        resolveRemappedPreviewKey(
            `covers/${folder}/collage.webp`,
            folder,
            moves,
        ),
        null,
    );
    assert.equal(
        resolveRemappedPreviewKey(
            `/covers/${folder}/collage.webp`,
            folder,
            moves,
        ),
        null,
    );
    // A regular single-photo cover literally named collage.webp still remaps normally
    assert.equal(
        resolveRemappedPreviewKey(
            `preview/${folder}/collage.webp`,
            folder,
            moves,
        ),
        `preview/${folder}/05.webp`,
    );
});

test('LOW #2 & #3: PUT/DELETE /cards-admin/:id best-effort deletes orphaned covers/ and forceRefreshes covers/ previewKey', async () => {
    let currentCard = {
        id: 55,
        path: '2026/oldtrip',
        year: 2026,
        title: 'Old Trip',
        sortOrder: 1,
        previewKey: 'covers/2026/oldtrip/collage.webp',
        previewEtag: 'etag-old',
        imageCount: 2,
        videoCount: 0,
        mapEnabled: true,
        mapLat: null,
        mapLon: null,
        mapLabel: null,
    };
    let busyFolders = new Set();
    let failDeleteFromS3 = false;
    const deletedS3Keys = [];
    const syncCalls = [];
    let headMetaResult = { exists: true, etag: '"etag-verified-collage"' };
    let useRealSync = false;

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.session = { user: { id: 1, role: 'admin' } };
        next();
    });

    app.put('/api/gallery/cards-admin/:id', (req, res) =>
        handleUpdateCardAdmin(req, res, {
            getCardById: async (id) =>
                String(id) === String(currentCard.id)
                    ? { ...currentCard }
                    : null,
            getFoldersWithActiveJobs: async () => busyFolders,
            updateCard: async (_id, patch) => {
                const nextPreviewKey =
                    patch.previewKey !== undefined
                        ? patch.previewKey
                        : currentCard.previewKey;
                const previewChanged =
                    patch.previewKey !== undefined &&
                    nextPreviewKey !== currentCard.previewKey;
                currentCard = {
                    ...currentCard,
                    ...patch,
                    previewKey: nextPreviewKey,
                    previewEtag: previewChanged
                        ? null
                        : currentCard.previewEtag,
                };
                return { ...currentCard };
            },
            revokeShareLinksByFolder: async () => {},
            revokeDropLinksByFolder: async () => {},
            abortActiveUploadSessionsForFolder: async () => {},
            deletePendingPushQueueForFolder: async () => {},
            clearPreviewCache: async () => {},
            clearMediaIndex: async () => {},
            deleteFromS3: async (key) => {
                deletedS3Keys.push(key);
                if (failDeleteFromS3) {
                    throw new Error('S3 delete transient error');
                }
            },
            syncCardByPath: async (folderPath, preferredPreviewKey, opts) => {
                syncCalls.push({ folderPath, preferredPreviewKey, opts });
                if (!useRealSync) {
                    return { ...currentCard };
                }
                const stats = computeCardStats(folderPath, [
                    { key: `preview/${folderPath}/01.webp`, etag: 'e1' },
                    { key: `preview/${folderPath}/02.webp`, etag: 'e2' },
                ]);
                return syncCardByPath(folderPath, preferredPreviewKey, {
                    ...opts,
                    deps: {
                        getCardByPath: async () => ({ ...currentCard }),
                        loadCardStatsFromS3: async () => stats,
                        headObjectMeta: async () => headMetaResult,
                        syncCardFields: async (_id, patch) => {
                            currentCard = { ...currentCard, ...patch };
                            return { ...currentCard };
                        },
                        clearPreviewCache: async () => {},
                        clearMediaIndex: async () => {},
                    },
                });
            },
            getGeoCountForFolder: async () => 0,
            signPreviewUrl: async (k) => (k ? `https://s3.local/${k}` : null),
            logAction: () => {},
        }),
    );

    app.delete('/api/gallery/cards-admin/:id', (req, res) =>
        handleDeleteCardAdmin(req, res, {
            getCardById: async (id) =>
                String(id) === String(currentCard.id)
                    ? { ...currentCard }
                    : null,
            getFoldersWithActiveJobs: async () => busyFolders,
            deleteCard: async (id) =>
                String(id) === String(currentCard.id)
                    ? { ...currentCard }
                    : null,
            revokeShareLinksByFolder: async () => {},
            revokeDropLinksByFolder: async () => {},
            abortActiveUploadSessionsForFolder: async () => {},
            deletePendingPushQueueForFolder: async () => {},
            clearPreviewCache: async () => {},
            clearMediaIndex: async () => {},
            deleteFromS3: async (key) => {
                deletedS3Keys.push(key);
                if (failDeleteFromS3) {
                    throw new Error('S3 delete transient error');
                }
            },
            logAction: () => {},
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        // 1. Title-only edit on a card with covers/ keeps the collage untouched & skips forceRefresh
        const titleRes = await fetch(`${baseUrl}/api/gallery/cards-admin/55`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: 'Renamed Title' }),
        });
        assert.equal(titleRes.status, 200);
        assert.deepEqual(deletedS3Keys, []);
        assert.equal(syncCalls.length, 1);
        assert.equal(syncCalls[0].opts, undefined);

        // 2. Rename card.path best-effort deletes orphaned covers/<oldPath>/collage.webp
        const renameRes = await fetch(`${baseUrl}/api/gallery/cards-admin/55`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: '2026/newtrip' }),
        });
        assert.equal(renameRes.status, 200);
        assert.deepEqual(deletedS3Keys, ['covers/2026/oldtrip/collage.webp']);

        // 3. Rename card whose cover is a normal preview/ NEVER deletes user media
        deletedS3Keys.length = 0;
        currentCard.previewKey = 'preview/2026/newtrip/01.webp';
        const renamePreviewRes = await fetch(
            `${baseUrl}/api/gallery/cards-admin/55`,
            {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ path: '2026/thirdtrip' }),
            },
        );
        assert.equal(renamePreviewRes.status, 200);
        assert.deepEqual(deletedS3Keys, []);

        // 4. Rename still returns 200 when best-effort deleteFromS3 fails
        deletedS3Keys.length = 0;
        currentCard.previewKey = 'covers/2026/thirdtrip/collage.webp';
        failDeleteFromS3 = true;
        const resilientRenameRes = await fetch(
            `${baseUrl}/api/gallery/cards-admin/55`,
            {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ path: '2026/fourthtrip' }),
            },
        );
        assert.equal(resilientRenameRes.status, 200);
        assert.deepEqual(deletedS3Keys, ['covers/2026/thirdtrip/collage.webp']);
        failDeleteFromS3 = false;

        // 5. LOW #3: PUT with covers/ previewKey passes forceRefresh: true and populates previewEtag
        useRealSync = true;
        syncCalls.length = 0;
        deletedS3Keys.length = 0;
        currentCard.previewKey = 'preview/2026/fourthtrip/01.webp';
        currentCard.previewEtag = 'e1';
        headMetaResult = { exists: true, etag: '"etag-verified-collage"' };
        const setValidCoverRes = await fetch(
            `${baseUrl}/api/gallery/cards-admin/55`,
            {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    previewKey: 'covers/2026/fourthtrip/collage.webp',
                }),
            },
        );
        assert.equal(setValidCoverRes.status, 200);
        const setValidCoverJson = await setValidCoverRes.json();
        assert.deepEqual(syncCalls[0].opts, { forceRefresh: true });
        assert.equal(
            setValidCoverJson.card.previewKey,
            'covers/2026/fourthtrip/collage.webp',
        );
        assert.equal(
            currentCard.previewEtag,
            'etag-verified-collage',
            'verified covers/ key must persist previewEtag for fast-path signing',
        );

        // 6. LOW #3: PUT with nonexistent covers/ key falls back to first active preview via forceRefresh
        syncCalls.length = 0;
        deletedS3Keys.length = 0;
        headMetaResult = { exists: false, etag: null };
        const setMissingCoverRes = await fetch(
            `${baseUrl}/api/gallery/cards-admin/55`,
            {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    previewKey: 'covers/2026/fourthtrip/ghost.webp',
                }),
            },
        );
        assert.equal(setMissingCoverRes.status, 200);
        const setMissingCoverJson = await setMissingCoverRes.json();
        assert.deepEqual(syncCalls[0].opts, { forceRefresh: true });
        assert.equal(
            setMissingCoverJson.card.previewKey,
            'preview/2026/fourthtrip/01.webp',
        );
        assert.equal(currentCard.previewEtag, 'e1');
        // Replacing old covers/.../collage.webp also cleaned up the replaced cover
        assert.deepEqual(deletedS3Keys, [
            'covers/2026/fourthtrip/collage.webp',
        ]);

        // 7. DELETE /cards-admin/:id best-effort deletes orphaned covers/<path>/collage.webp
        deletedS3Keys.length = 0;
        currentCard.previewKey = 'covers/2026/fourthtrip/collage.webp';
        const delCoverRes = await fetch(
            `${baseUrl}/api/gallery/cards-admin/55`,
            { method: 'DELETE' },
        );
        assert.equal(delCoverRes.status, 200);
        assert.deepEqual(deletedS3Keys, [
            'covers/2026/fourthtrip/collage.webp',
        ]);

        // 8. DELETE /cards-admin/:id still succeeds if deleteFromS3 fails
        deletedS3Keys.length = 0;
        failDeleteFromS3 = true;
        const delResilientRes = await fetch(
            `${baseUrl}/api/gallery/cards-admin/55`,
            { method: 'DELETE' },
        );
        assert.equal(delResilientRes.status, 200);
        assert.deepEqual(deletedS3Keys, [
            'covers/2026/fourthtrip/collage.webp',
        ]);
        failDeleteFromS3 = false;

        // 9. DELETE /cards-admin/:id preserves user preview/ media (never calls deleteFromS3)
        deletedS3Keys.length = 0;
        currentCard.previewKey = 'preview/2026/fourthtrip/01.webp';
        const delPreviewRes = await fetch(
            `${baseUrl}/api/gallery/cards-admin/55`,
            { method: 'DELETE' },
        );
        assert.equal(delPreviewRes.status, 200);
        assert.deepEqual(deletedS3Keys, []);

        // 10. DELETE /cards-admin/:id blocked by 409 FOLDER_BUSY never deletes covers/
        deletedS3Keys.length = 0;
        currentCard.previewKey = 'covers/2026/fourthtrip/collage.webp';
        busyFolders = new Set(['2026/fourthtrip']);
        const delBusyRes = await fetch(
            `${baseUrl}/api/gallery/cards-admin/55`,
            { method: 'DELETE' },
        );
        assert.equal(delBusyRes.status, 409);
        assert.deepEqual(deletedS3Keys, []);
        busyFolders = new Set();
    });
});

// =========================================================================
// 6. Audit #677 #2 & #3 Regressions: Races, Soft-Delete, Abort, Serialization & Orphan Cleanup
// =========================================================================

test('Audit #677 #2: gallery-soft-delete returns 409 FOLDER_BUSY before and mid-collage', async () => {
    const folder = '2026/softdel';
    const [img1, img2] = await Promise.all([
        makeFixtureImage({ r: 200, g: 50, b: 50 }),
        makeFixtureImage({ r: 50, g: 120, b: 210 }),
    ]);

    const seenJobTypes = [];
    let softDeleteActive = true;
    let putCalls = 0;
    let saveCalls = 0;

    const baseDeps = () => ({
        getCardByPath: async () => ({ id: 88, path: folder, previewKey: null }),
        getFoldersWithActiveJobs: async (types) => {
            seenJobTypes.push(types);
            return softDeleteActive && types.includes('gallery-soft-delete')
                ? new Set([folder])
                : new Set();
        },
        getFolderPreviews: async () => [
            { key: `preview/${folder}/1.webp`, etag: 'e1' },
            { key: `preview/${folder}/2.webp`, etag: 'e2' },
        ],
        getObjectBufferFromS3: async (key) =>
            key.endsWith('1.webp') ? img1 : img2,
        uploadToS3: async () => {
            putCalls += 1;
            return { ETag: '"etag-should-not-upload"' };
        },
        updateCardPreviewKey: async (id, key, etag) => {
            saveCalls += 1;
            return { id, path: folder, previewKey: key, previewEtag: etag };
        },
        invalidateCardExistsCache: async () => {},
        getStableSignedUrl: async (k, v) => `https://s3.local/${k}?v=${v}`,
    });

    // 1. gallery-soft-delete active before collage starts -> 409 FOLDER_BUSY
    const resBefore = await createAlbumCoverCollage({
        rawFolderPath: folder,
        keys: [`preview/${folder}/1.webp`, `preview/${folder}/2.webp`],
        deps: baseDeps(),
    });
    assert.equal(resBefore.ok, false);
    assert.equal(resBefore.httpStatus, 409);
    assert.equal(resBefore.code, 'FOLDER_BUSY');
    assert.equal(putCalls, 0);
    assert.equal(saveCalls, 0);
    assert.ok(
        seenJobTypes.every((t) => t.includes('gallery-soft-delete')),
        'must check gallery-soft-delete in active job types',
    );

    // 2. gallery-soft-delete starts mid-Sharp -> re-checked inside lock -> 409 FOLDER_BUSY, zero S3 upload
    softDeleteActive = false;
    const resMid = await createAlbumCoverCollage({
        rawFolderPath: folder,
        keys: [`preview/${folder}/1.webp`, `preview/${folder}/2.webp`],
        deps: {
            ...baseDeps(),
            generateCoverCollageBuffer: async (opts) => {
                softDeleteActive = true;
                return generateCoverCollageBuffer(opts);
            },
        },
    });
    assert.equal(resMid.ok, false);
    assert.equal(resMid.httpStatus, 409);
    assert.equal(resMid.code, 'FOLDER_BUSY');
    assert.equal(putCalls, 0);
    assert.equal(saveCalls, 0);
});

test('Audit #677 #2: album deleted or renamed mid-collage never leaks S3 cover or returns 200 OK', async () => {
    const folder = '2026/vanish';
    const [img1, img2] = await Promise.all([
        makeFixtureImage({ r: 180, g: 80, b: 60 }),
        makeFixtureImage({ r: 60, g: 180, b: 120 }),
    ]);

    const makeBaseDeps = () => ({
        getFoldersWithActiveJobs: async () => new Set(),
        getFolderPreviews: async () => [
            { key: `preview/${folder}/1.webp`, etag: 'e1' },
            { key: `preview/${folder}/2.webp`, etag: 'e2' },
        ],
        getObjectBufferFromS3: async (key) =>
            key.endsWith('1.webp') ? img1 : img2,
        invalidateCardExistsCache: async () => {},
        getStableSignedUrl: async (k, v) => `https://s3.local/${k}?v=${v}`,
    });

    // 1. Card deleted mid-Sharp -> locked re-verify sees null -> 404 ALBUM_NOT_FOUND, 0 S3 uploads
    {
        let card = { id: 101, path: folder, previewKey: null };
        let putCalls = 0;
        let saveCalls = 0;
        const res = await createAlbumCoverCollage({
            rawFolderPath: folder,
            keys: [`preview/${folder}/1.webp`, `preview/${folder}/2.webp`],
            deps: {
                ...makeBaseDeps(),
                getCardByPath: async () => card,
                generateCoverCollageBuffer: async (opts) => {
                    card = null;
                    return generateCoverCollageBuffer(opts);
                },
                uploadToS3: async () => {
                    putCalls += 1;
                    return { ETag: '"etag-leaked"' };
                },
                updateCardPreviewKey: async () => {
                    saveCalls += 1;
                    return null;
                },
            },
        });
        assert.equal(res.ok, false);
        assert.equal(res.httpStatus, 404);
        assert.equal(res.code, 'ALBUM_NOT_FOUND');
        assert.equal(putCalls, 0);
        assert.equal(saveCalls, 0);
    }

    // 2. Card renamed and replaced by different card id mid-Sharp -> 404 ALBUM_NOT_FOUND, 0 S3 uploads
    {
        let card = { id: 101, path: folder, previewKey: null };
        let putCalls = 0;
        let saveCalls = 0;
        const res = await createAlbumCoverCollage({
            rawFolderPath: folder,
            keys: [`preview/${folder}/1.webp`, `preview/${folder}/2.webp`],
            deps: {
                ...makeBaseDeps(),
                getCardByPath: async () => card,
                generateCoverCollageBuffer: async (opts) => {
                    card = { id: 202, path: folder, previewKey: null };
                    return generateCoverCollageBuffer(opts);
                },
                uploadToS3: async () => {
                    putCalls += 1;
                    return { ETag: '"etag-leaked"' };
                },
                updateCardPreviewKey: async () => {
                    saveCalls += 1;
                    return null;
                },
            },
        });
        assert.equal(res.ok, false);
        assert.equal(res.httpStatus, 404);
        assert.equal(res.code, 'ALBUM_NOT_FOUND');
        assert.equal(putCalls, 0);
        assert.equal(saveCalls, 0);
    }

    // 3. Card deleted between putS3 and saveCover -> saveCover returns null -> deletes uploaded S3 cover & returns 404
    {
        const s3Objects = new Set();
        const deletedKeys = [];
        const res = await createAlbumCoverCollage({
            rawFolderPath: folder,
            keys: [`preview/${folder}/1.webp`, `preview/${folder}/2.webp`],
            deps: {
                ...makeBaseDeps(),
                getCardByPath: async () => ({
                    id: 101,
                    path: folder,
                    previewKey: null,
                }),
                uploadToS3: async (_buf, key) => {
                    s3Objects.add(key);
                    return { ETag: '"etag-orphan"' };
                },
                updateCardPreviewKey: async () => null,
                deleteFromS3: async (key) => {
                    deletedKeys.push(key);
                    s3Objects.delete(key);
                },
            },
        });
        assert.equal(res.ok, false);
        assert.equal(res.httpStatus, 404);
        assert.equal(res.code, 'ALBUM_NOT_FOUND');
        assert.deepEqual(deletedKeys, [`covers/${folder}/collage.webp`]);
        assert.equal(s3Objects.size, 0, 'uploaded S3 cover must be cleaned up');
    }

    // 4. Card path renamed between putS3 and saveCover -> deletes uploaded S3 cover, repairs renamed card, returns 409
    {
        const s3Objects = new Set();
        const deletedKeys = [];
        const repairedPaths = [];
        const res = await createAlbumCoverCollage({
            rawFolderPath: folder,
            keys: [`preview/${folder}/1.webp`, `preview/${folder}/2.webp`],
            deps: {
                ...makeBaseDeps(),
                getCardByPath: async () => ({
                    id: 101,
                    path: folder,
                    previewKey: null,
                }),
                uploadToS3: async (_buf, key) => {
                    s3Objects.add(key);
                    return { ETag: '"etag-wrong-path"' };
                },
                updateCardPreviewKey: async (id, key, etag) => ({
                    id,
                    path: '2026/renamed',
                    previewKey: key,
                    previewEtag: etag,
                }),
                deleteFromS3: async (key) => {
                    deletedKeys.push(key);
                    s3Objects.delete(key);
                },
                syncCardByPath: async (p) => {
                    repairedPaths.push(p);
                },
            },
        });
        assert.equal(res.ok, false);
        assert.equal(res.httpStatus, 409);
        assert.equal(res.code, 'ALBUM_PATH_CHANGED');
        assert.deepEqual(deletedKeys, [`covers/${folder}/collage.webp`]);
        assert.deepEqual(repairedPaths, ['2026/renamed']);
        assert.equal(s3Objects.size, 0, 'uploaded S3 cover must be cleaned up');
    }
});

test('Audit #677 #2: mid-Sharp client abort skips putS3 and saveCover, and putS3 receives signal', async () => {
    const folder = '2026/abortme';
    const [img1, img2] = await Promise.all([
        makeFixtureImage({ r: 100, g: 140, b: 220 }),
        makeFixtureImage({ r: 220, g: 160, b: 80 }),
    ]);

    // 1. Client disconnects mid-Sharp -> AbortError thrown before putS3 & saveCover
    {
        const controller = new AbortController();
        let putCalls = 0;
        let saveCalls = 0;

        await assert.rejects(
            () =>
                createAlbumCoverCollage({
                    rawFolderPath: folder,
                    keys: [
                        `preview/${folder}/1.webp`,
                        `preview/${folder}/2.webp`,
                    ],
                    signal: controller.signal,
                    deps: {
                        getCardByPath: async () => ({
                            id: 303,
                            path: folder,
                            previewKey: null,
                        }),
                        getFoldersWithActiveJobs: async () => new Set(),
                        getFolderPreviews: async () => [
                            { key: `preview/${folder}/1.webp`, etag: 'e1' },
                            { key: `preview/${folder}/2.webp`, etag: 'e2' },
                        ],
                        getObjectBufferFromS3: async (key) =>
                            key.endsWith('1.webp') ? img1 : img2,
                        generateCoverCollageBuffer: async (opts) => {
                            const buf = await generateCoverCollageBuffer(opts);
                            controller.abort();
                            return buf;
                        },
                        uploadToS3: async () => {
                            putCalls += 1;
                            return { ETag: '"etag-should-not-happen"' };
                        },
                        updateCardPreviewKey: async () => {
                            saveCalls += 1;
                            return null;
                        },
                        invalidateCardExistsCache: async () => {},
                        getStableSignedUrl: async () => 'https://s3.local/x',
                    },
                }),
            (err) => err?.name === 'AbortError',
        );
        assert.equal(putCalls, 0);
        assert.equal(saveCalls, 0);
    }

    // 2. Client disconnects during putS3 -> putS3 receives signal and aborts before saveCover
    {
        const controller = new AbortController();
        let receivedSignal = null;
        let saveCalls = 0;

        await assert.rejects(
            () =>
                createAlbumCoverCollage({
                    rawFolderPath: folder,
                    keys: [
                        `preview/${folder}/1.webp`,
                        `preview/${folder}/2.webp`,
                    ],
                    signal: controller.signal,
                    deps: {
                        getCardByPath: async () => ({
                            id: 303,
                            path: folder,
                            previewKey: null,
                        }),
                        getFoldersWithActiveJobs: async () => new Set(),
                        getFolderPreviews: async () => [
                            { key: `preview/${folder}/1.webp`, etag: 'e1' },
                            { key: `preview/${folder}/2.webp`, etag: 'e2' },
                        ],
                        getObjectBufferFromS3: async (key) =>
                            key.endsWith('1.webp') ? img1 : img2,
                        uploadToS3: async (_buf, _key, _ct, opts) => {
                            receivedSignal = opts?.signal || null;
                            controller.abort();
                            if (opts?.signal?.aborted) {
                                const err = new Error('Upload aborted');
                                err.name = 'AbortError';
                                throw err;
                            }
                            return { ETag: '"etag-late"' };
                        },
                        updateCardPreviewKey: async () => {
                            saveCalls += 1;
                            return null;
                        },
                        invalidateCardExistsCache: async () => {},
                        getStableSignedUrl: async () => 'https://s3.local/x',
                    },
                }),
            (err) => err?.name === 'AbortError',
        );
        assert.equal(receivedSignal, controller.signal);
        assert.equal(saveCalls, 0);
    }
});

test('Audit #677 #2: concurrent cover-collage requests on same folder serialize putS3 + saveCover without ETag desync', async () => {
    const folder = '2026/race';
    const [img1, img2] = await Promise.all([
        makeFixtureImage({ r: 210, g: 50, b: 90 }),
        makeFixtureImage({ r: 40, g: 190, b: 170 }),
    ]);

    let s3State = { buffer: null, etag: null };
    let dbState = { previewKey: null, previewEtag: null };
    const timeline = [];
    let releaseFirstUpload = null;
    let firstUploadStarted = null;
    const firstUploadReady = new Promise((resolve) => {
        firstUploadStarted = resolve;
    });
    const firstUploadGate = new Promise((resolve) => {
        releaseFirstUpload = resolve;
    });

    const makeReqDeps = (label, { blockUpload = false } = {}) => ({
        getCardByPath: async () => ({
            id: 404,
            path: folder,
            previewKey: dbState.previewKey,
            previewEtag: dbState.previewEtag,
        }),
        getFoldersWithActiveJobs: async () => new Set(),
        getFolderPreviews: async () => [
            { key: `preview/${folder}/1.webp`, etag: 'e1' },
            { key: `preview/${folder}/2.webp`, etag: 'e2' },
        ],
        getObjectBufferFromS3: async (key) =>
            key.endsWith('1.webp') ? img1 : img2,
        // Use distinct buffers per request so S3 state clearly reflects which request won last
        generateCoverCollageBuffer: async () =>
            Buffer.from(`collage-${label}`, 'utf8'),
        // Bypass coverSharpSemaphore in this test so both requests reach the per-folder lock concurrently
        withCoverSharpSlot: async (fn) => fn(),
        uploadToS3: async (buf, key) => {
            timeline.push(`putStart:${label}`);
            if (blockUpload) {
                firstUploadStarted();
                await firstUploadGate;
            }
            const etag = `etag-${label}`;
            s3State = { key, buffer: buf.toString('utf8'), etag };
            timeline.push(`putEnd:${label}`);
            return { ETag: `"${etag}"` };
        },
        updateCardPreviewKey: async (id, key, etag) => {
            timeline.push(`save:${label}`);
            dbState = { previewKey: key, previewEtag: etag };
            return { id, path: folder, previewKey: key, previewEtag: etag };
        },
        invalidateCardExistsCache: async () => {},
        getStableSignedUrl: async (k, v) => `https://s3.local/${k}?v=${v}`,
    });

    const reqA = createAlbumCoverCollage({
        rawFolderPath: folder,
        keys: [`preview/${folder}/1.webp`, `preview/${folder}/2.webp`],
        deps: makeReqDeps('A', { blockUpload: true }),
    });

    // Wait until A is inside putS3, then fire B concurrently on the same folder
    await firstUploadReady;
    const reqB = createAlbumCoverCollage({
        rawFolderPath: folder,
        keys: [`preview/${folder}/1.webp`, `preview/${folder}/2.webp`],
        deps: makeReqDeps('B', { blockUpload: false }),
    });

    // Give B plenty of time to reach the per-folder lock while A is still uploading
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.deepEqual(
        timeline,
        ['putStart:A'],
        'request B must wait in per-folder lock until request A finishes putS3 + saveCover',
    );

    releaseFirstUpload();
    const [resA, resB] = await Promise.all([reqA, reqB]);

    assert.equal(resA.ok, true);
    assert.equal(resB.ok, true);
    assert.deepEqual(timeline, [
        'putStart:A',
        'putEnd:A',
        'save:A',
        'putStart:B',
        'putEnd:B',
        'save:B',
    ]);
    assert.equal(s3State.buffer, 'collage-B');
    assert.equal(s3State.etag, 'etag-B');
    assert.equal(
        dbState.previewEtag,
        s3State.etag,
        'DB previewEtag must always match the final S3 upload',
    );

    // Verify lock recovers cleanly after a failure so subsequent requests are never wedged
    await assert.rejects(
        () =>
            createAlbumCoverCollage({
                rawFolderPath: folder,
                keys: [`preview/${folder}/1.webp`, `preview/${folder}/2.webp`],
                deps: {
                    ...makeReqDeps('FAIL'),
                    uploadToS3: async () => {
                        throw new Error('S3 transient outage');
                    },
                },
            }),
        /S3 transient outage/,
    );
    const resAfterFail = await createAlbumCoverCollage({
        rawFolderPath: folder,
        keys: [`preview/${folder}/1.webp`, `preview/${folder}/2.webp`],
        deps: makeReqDeps('C'),
    });
    assert.equal(resAfterFail.ok, true);
    assert.equal(resAfterFail.previewEtag, 'etag-C');
    assert.equal(dbState.previewEtag, s3State.etag);
});

test('Audit #677 #3: syncCardByPath cleans up S3 covers/ orphan when album becomes empty without blocking or deleting preview/', async () => {
    const folder = '2026/emptying';
    const collageKey = `covers/${folder}/collage.webp`;
    const emptyStats = computeCardStats(folder, []);

    // 1. Atomic syncCardFields path: deletes covers/<folder>/collage.webp AFTER DB update, non-blocking even if S3 delete rejects
    {
        const events = [];
        let releaseSlowDelete = null;
        const slowDeletePromise = new Promise((_resolve, reject) => {
            releaseSlowDelete = () => reject(new Error('S3 slow failure'));
        });
        const card = await syncCardByPath(folder, null, {
            deps: {
                getCardByPath: async () => ({
                    id: 501,
                    path: folder,
                    imageCount: 3,
                    videoCount: 0,
                    previewKey: collageKey,
                    previewEtag: 'etag-c1',
                }),
                loadCardStatsFromS3: async () => emptyStats,
                syncCardFields: async (id, patch) => {
                    events.push('db-updated');
                    return { id, path: folder, ...patch };
                },
                deleteFromS3: (key) => {
                    events.push(`delete:${key}`);
                    return slowDeletePromise;
                },
                clearPreviewCache: async () => {},
                clearMediaIndex: async () => {},
            },
        });
        // syncCardByPath resolved immediately without waiting on slowDeletePromise
        assert.equal(card.previewKey, null);
        assert.deepEqual(events, ['db-updated', `delete:${collageKey}`]);
        releaseSlowDelete();
        await new Promise((resolve) => setImmediate(resolve));
    }

    // 2. Legacy per-step updateCardPreviewKey path also cleans up covers/ orphan after DB update
    {
        const deletedKeys = [];
        const card = await syncCardByPath(folder, null, {
            deps: {
                getCardByPath: async () => ({
                    id: 502,
                    path: folder,
                    imageCount: 1,
                    videoCount: 0,
                    previewKey: collageKey,
                    previewEtag: 'etag-c2',
                }),
                loadCardStatsFromS3: async () => emptyStats,
                updateCardImageCount: async (id, imageCount, videoCount) => ({
                    id,
                    path: folder,
                    imageCount,
                    videoCount,
                    previewKey: collageKey,
                    previewEtag: 'etag-c2',
                }),
                updateCardPreviewKey: async (id, previewKey, previewEtag) => ({
                    id,
                    path: folder,
                    imageCount: 0,
                    videoCount: 0,
                    previewKey,
                    previewEtag,
                }),
                deleteFromS3: async (key) => {
                    deletedKeys.push(key);
                },
                clearPreviewCache: async () => {},
                clearMediaIndex: async () => {},
            },
        });
        assert.equal(card.previewKey, null);
        assert.deepEqual(deletedKeys, [collageKey]);
    }

    // 3. Regular preview/ cover or cross-album covers/ key is NEVER deleted when album becomes empty
    for (const nonOwnedKey of [
        `preview/${folder}/01.webp`,
        'covers/2026/other/collage.webp',
    ]) {
        const deletedKeys = [];
        await syncCardByPath(folder, null, {
            deps: {
                getCardByPath: async () => ({
                    id: 503,
                    path: folder,
                    imageCount: 1,
                    videoCount: 0,
                    previewKey: nonOwnedKey,
                    previewEtag: 'etag-x',
                }),
                loadCardStatsFromS3: async () => emptyStats,
                syncCardFields: async (id, patch) => ({
                    id,
                    path: folder,
                    ...patch,
                }),
                deleteFromS3: async (key) => {
                    deletedKeys.push(key);
                },
                clearPreviewCache: async () => {},
                clearMediaIndex: async () => {},
            },
        });
        assert.deepEqual(
            deletedKeys,
            [],
            `must never delete ${nonOwnedKey} on empty-album sync`,
        );
    }

    // 4. If DB update throws, S3 covers/ key is NOT prematurely deleted
    {
        const deletedKeys = [];
        await assert.rejects(
            () =>
                syncCardByPath(folder, null, {
                    deps: {
                        getCardByPath: async () => ({
                            id: 504,
                            path: folder,
                            imageCount: 1,
                            videoCount: 0,
                            previewKey: collageKey,
                            previewEtag: 'etag-c4',
                        }),
                        loadCardStatsFromS3: async () => emptyStats,
                        syncCardFields: async () => {
                            throw new Error('DB write failed');
                        },
                        deleteFromS3: async (key) => {
                            deletedKeys.push(key);
                        },
                        clearPreviewCache: async () => {},
                        clearMediaIndex: async () => {},
                    },
                }),
            /DB write failed/,
        );
        assert.deepEqual(deletedKeys, []);
    }
});

after(async () => {
    uploadRateLimiter.stop();
    coverCollageRateLimiter.stop();
    await pool.end().catch(() => {});
});
