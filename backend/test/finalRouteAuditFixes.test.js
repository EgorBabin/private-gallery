import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import multer from 'multer';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import pool from '../db.js';
import { createGalleryRouter } from '../routes/gallery.js';
import {
    completeMultipartSession,
    handleUploadError,
    listDropLinksRequest,
    serializeDropLink,
} from '../routes/galleryEdit.js';
import { getMapPublicConfig } from '../utils/mapTileProxy.js';
import { processGalleryReconcileJob } from '../workers/galleryReconcileJobProcessor.js';
import { sanitizeOriginalUrl } from '../utils/logger.js';
import {
    UPLOAD_ORPHAN_TMP_RE,
    WORKER_ORPHAN_TMP_RE,
    cleanupOrphanTempDirs,
} from '../utils/videoProcessor.js';
import { extractLocation, hasLocation } from '../utils/stripLocation.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(__dirname, '..');

async function withTestServer(app, fn) {
    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    try {
        return await fn(`http://127.0.0.1:${port}`);
    } finally {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
    }
}

function buildTiffWithGps(lat, lon) {
    const absLat = Math.abs(lat);
    const latDeg = Math.floor(absLat);
    const latMin = Math.floor((absLat - latDeg) * 60);
    const latSec = Math.round(((absLat - latDeg) * 60 - latMin) * 60 * 100);
    const absLon = Math.abs(lon);
    const lonDeg = Math.floor(absLon);
    const lonMin = Math.floor((absLon - lonDeg) * 60);
    const lonSec = Math.round(((absLon - lonDeg) * 60 - lonMin) * 60 * 100);

    const buf = Buffer.alloc(160, 0);
    buf.write('II', 0, 'latin1');
    buf.writeUInt16LE(42, 2);
    buf.writeUInt32LE(8, 4);
    buf.writeUInt16LE(1, 8);
    buf.writeUInt16LE(0x8825, 10);
    buf.writeUInt16LE(4, 12);
    buf.writeUInt32LE(1, 14);
    buf.writeUInt32LE(26, 18);
    buf.writeUInt32LE(0, 22);

    buf.writeUInt16LE(4, 26);
    buf.writeUInt16LE(1, 28);
    buf.writeUInt16LE(2, 30);
    buf.writeUInt32LE(2, 32);
    buf.write(`${lat >= 0 ? 'N' : 'S'}\0`, 36, 'latin1');
    buf.writeUInt16LE(2, 40);
    buf.writeUInt16LE(5, 42);
    buf.writeUInt32LE(3, 44);
    buf.writeUInt32LE(80, 48);
    buf.writeUInt16LE(3, 52);
    buf.writeUInt16LE(2, 54);
    buf.writeUInt32LE(2, 56);
    buf.write(`${lon >= 0 ? 'E' : 'W'}\0`, 60, 'latin1');
    buf.writeUInt16LE(4, 64);
    buf.writeUInt16LE(5, 66);
    buf.writeUInt32LE(3, 68);
    buf.writeUInt32LE(104, 72);
    buf.writeUInt32LE(0, 76);

    buf.writeUInt32LE(latDeg, 80);
    buf.writeUInt32LE(1, 84);
    buf.writeUInt32LE(latMin, 88);
    buf.writeUInt32LE(1, 92);
    buf.writeUInt32LE(latSec, 96);
    buf.writeUInt32LE(100, 100);

    buf.writeUInt32LE(lonDeg, 104);
    buf.writeUInt32LE(1, 108);
    buf.writeUInt32LE(lonMin, 112);
    buf.writeUInt32LE(1, 116);
    buf.writeUInt32LE(lonSec, 120);
    buf.writeUInt32LE(100, 124);
    return buf;
}

async function createGpsJpegBuffer(lat = 55.7558, lon = 37.6173) {
    const baseJpeg = await sharp({
        create: {
            width: 32,
            height: 24,
            channels: 3,
            background: { r: 25, g: 90, b: 140 },
        },
    })
        .jpeg()
        .toBuffer();
    const exifHeader = Buffer.from('Exif\0\0', 'latin1');
    const payload = Buffer.concat([exifHeader, buildTiffWithGps(lat, lon)]);
    const app1 = Buffer.alloc(4 + payload.length);
    app1[0] = 0xff;
    app1[1] = 0xe1;
    app1.writeUInt16BE(payload.length + 2, 2);
    payload.copy(app1, 4);
    return Buffer.concat([baseJpeg.subarray(0, 2), app1, baseJpeg.subarray(2)]);
}

// =========================================================================
// Fix 1 (#387 #2): map_enabled = false suppresses item GPS across
// /previews, /original, /media, /originals, /media-batch
// =========================================================================

test('Fix 1 (#387 #2): map_enabled=false suppresses GPS on /previews, /original, /media, /originals, and /media-batch', async () => {
    const cardsByPath = new Map([
        [
            '2026/secret',
            {
                id: 1,
                path: '2026/secret',
                title: 'Private Home',
                year: 2026,
                mapEnabled: false,
                mapLat: 59.9311,
                mapLon: 30.3609,
                mapLabel: 'Home',
            },
        ],
        [
            '2026/public',
            {
                id: 2,
                path: '2026/public',
                title: 'Sea Trip',
                year: 2026,
                mapEnabled: true,
                mapLat: 43.5855,
                mapLon: 39.7231,
                mapLabel: 'Sochi',
            },
        ],
        [
            '2026/legacy',
            {
                id: 3,
                path: '2026/legacy',
                title: 'Legacy Album',
                year: 2026,
                // mapEnabled omitted -> defaults to enabled (true)
            },
        ],
    ]);

    const metaCalls = [];
    let currentRole = 'user';

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.session = {
            user: { id: 11, username: 'tester', role: currentRole },
        };
        next();
    });
    app.use(
        '/api/gallery',
        createGalleryRouter({
            ensureSchema: async () => {},
            getCardByPath: async (p) => cardsByPath.get(p) || null,
            lookupActiveCard: async (p) => {
                // Simulates Redis getCardExistsCache omitting mapEnabled
                const c = cardsByPath.get(p);
                return c ? { path: c.path, title: c.title } : null;
            },
            getGeoCountForFolder: async () => 5,
            getFolderPreviews: async (folder) => [
                { key: `preview/${folder}/1.webp`, etag: 'e1', size: 1200 },
            ],
            getMediaEntry: async (folder, base) =>
                base === '1' && cardsByPath.has(folder)
                    ? {
                          e: 'e1',
                          o: `original_photo/${folder}/1.jpg`,
                          s: [1280],
                      }
                    : null,
            getMediaIndexEntriesBatch: async (folder, bases) => {
                const entries = new Map();
                for (const b of bases) {
                    if (b === '1' && cardsByPath.has(folder)) {
                        entries.set(b, {
                            e: 'e1',
                            o: `original_photo/${folder}/1.jpg`,
                            s: [1280],
                        });
                    }
                }
                return { built: true, entries };
            },
            getMediaMetadataForPreviews: async (items, opts = {}) => {
                metaCalls.push({
                    keys: items.map((i) => i.key),
                    includeLocation: opts.includeLocation,
                });
                const map = new Map();
                for (const it of items) {
                    // Intentionally include raw coords even if caller passed includeLocation:false
                    // to verify BOTH opts.includeLocation AND route-level defense-in-depth!
                    map.set(it.key, {
                        width: 400,
                        height: 300,
                        latitude: 55.7558,
                        longitude: 37.6173,
                        viewsCount: 3,
                        caption: 'Test',
                    });
                }
                return map;
            },
            getStableSignedUrl: async (k) => `https://s3.test/${k}`,
            getSignedUrlForKey: async (k) => `https://s3.test/${k}`,
            markAlbumViewed: async () => {},
            logAction: () => {},
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        for (const role of ['user', 'editor']) {
            currentRole = role;
            metaCalls.length = 0;

            // 1. /previews on map_enabled=false album -> null item coords & hidden map info
            const secPrev = await (
                await fetch(
                    `${baseUrl}/api/gallery/previews?prefix=2026/secret/`,
                )
            ).json();
            assert.equal(secPrev.items[0].latitude, null, `role=${role}`);
            assert.equal(secPrev.items[0].longitude, null, `role=${role}`);
            assert.equal(secPrev.map.enabled, false, `role=${role}`);
            assert.equal(secPrev.map.lat, null, `role=${role}`);
            assert.equal(secPrev.map.lon, null, `role=${role}`);
            assert.equal(secPrev.map.label, null, `role=${role}`);
            assert.equal(secPrev.map.geoCount, 0, `role=${role}`);
            assert.equal(metaCalls.at(-1).includeLocation, false);

            // 2. /previews on map_enabled=true album -> returns coords
            const pubPrev = await (
                await fetch(
                    `${baseUrl}/api/gallery/previews?prefix=2026/public/`,
                )
            ).json();
            assert.equal(pubPrev.items[0].latitude, 55.7558);
            assert.equal(pubPrev.items[0].longitude, 37.6173);
            assert.equal(pubPrev.map.enabled, true);
            assert.equal(pubPrev.map.lat, 43.5855);
            assert.equal(pubPrev.map.lon, 39.7231);
            assert.equal(metaCalls.at(-1).includeLocation, true);

            // 3. /previews on card without mapEnabled field -> defaults to enabled (true)
            const legPrev = await (
                await fetch(
                    `${baseUrl}/api/gallery/previews?prefix=2026/legacy/`,
                )
            ).json();
            assert.equal(legPrev.items[0].latitude, 55.7558);
            assert.equal(legPrev.items[0].longitude, 37.6173);
            assert.equal(metaCalls.at(-1).includeLocation, true);

            // 4. /original & /media on map_enabled=false -> null coords + includeLocation: false
            for (const ep of ['original', 'media']) {
                const secSingle = await (
                    await fetch(
                        `${baseUrl}/api/gallery/${ep}?key=preview/2026/secret/1.webp`,
                    )
                ).json();
                assert.equal(secSingle.latitude, null, `${ep} role=${role}`);
                assert.equal(secSingle.longitude, null, `${ep} role=${role}`);
                assert.equal(metaCalls.at(-1).includeLocation, false);

                const pubSingle = await (
                    await fetch(
                        `${baseUrl}/api/gallery/${ep}?key=preview/2026/public/1.webp`,
                    )
                ).json();
                assert.equal(pubSingle.latitude, 55.7558, `${ep} role=${role}`);
                assert.equal(
                    pubSingle.longitude,
                    37.6173,
                    `${ep} role=${role}`,
                );
                assert.equal(metaCalls.at(-1).includeLocation, true);
            }

            // 5. /originals & /media-batch with MIXED secret + public albums
            const mixedKeys = [
                'preview/2026/secret/1.webp',
                'preview/2026/public/1.webp',
            ];
            const origBatch = await (
                await fetch(
                    `${baseUrl}/api/gallery/originals?keys=${encodeURIComponent(mixedKeys.join(','))}`,
                )
            ).json();
            assert.equal(
                origBatch.items['preview/2026/secret/1.webp'].latitude,
                null,
            );
            assert.equal(
                origBatch.items['preview/2026/secret/1.webp'].longitude,
                null,
            );
            assert.equal(
                origBatch.items['preview/2026/public/1.webp'].latitude,
                55.7558,
            );
            assert.equal(
                origBatch.items['preview/2026/public/1.webp'].longitude,
                37.6173,
            );

            metaCalls.length = 0;
            const postBatch = await (
                await fetch(`${baseUrl}/api/gallery/media-batch`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ keys: mixedKeys }),
                })
            ).json();
            assert.equal(
                postBatch.items['preview/2026/secret/1.webp'].latitude,
                null,
            );
            assert.equal(
                postBatch.items['preview/2026/secret/1.webp'].longitude,
                null,
            );
            assert.equal(
                postBatch.items['preview/2026/public/1.webp'].latitude,
                55.7558,
            );
            assert.equal(
                postBatch.items['preview/2026/public/1.webp'].longitude,
                37.6173,
            );
            const secretCall = metaCalls.find((c) =>
                c.keys.includes('preview/2026/secret/1.webp'),
            );
            const publicCall = metaCalls.find((c) =>
                c.keys.includes('preview/2026/public/1.webp'),
            );
            assert.equal(secretCall?.includeLocation, false);
            assert.equal(publicCall?.includeLocation, true);
        }
    });
});

// =========================================================================
// Fix 2 (#386 #4): /memories/random avoids O(N) ORDER BY md5(...) full scan
// =========================================================================

test('Fix 2 (#386 #4): /memories/random uses indexed album-scoped queries without ORDER BY md5, honors excludeKey, delete_% and map_enabled=false', async () => {
    const gallerySrc = await fs.readFile(
        path.join(backendRoot, 'routes', 'gallery.js'),
        'utf8',
    );
    assert.equal(
        /ORDER\s+BY\s+md5\s*\(/i.test(gallerySrc),
        false,
        'gallery.js must NOT contain O(N) ORDER BY md5(...) scan',
    );

    const executedSqls = [];
    let cardsTable = [
        {
            path: '2026/alpha',
            title: 'Alpha',
            year: 2026,
            map_enabled: true,
            weight: 1,
        },
        {
            path: '2026/beta',
            title: 'Beta Secret',
            year: 2026,
            map_enabled: false,
            weight: 1,
        },
    ];
    let mediaRows = [
        {
            preview_key: 'preview/2026/alpha/1.webp',
            etag: 'ea1',
            folder_path: '2026/alpha',
            taken_at: '2026-06-01T10:00:00.000Z',
            caption: 'Alpha photo',
            views_count: 2,
            latitude: 55.75,
            longitude: 37.61,
            width: 400,
            height: 300,
        },
        {
            preview_key: 'preview/2026/beta/2.webp',
            etag: 'eb2',
            folder_path: '2026/beta',
            taken_at: '2026-06-02T10:00:00.000Z',
            caption: 'Beta photo',
            views_count: 5,
            latitude: 59.93,
            longitude: 30.31,
            width: 400,
            height: 300,
        },
        {
            preview_key:
                'preview/2026/beta/delete_9__deleteCreated_20260602.webp',
            etag: 'edel',
            folder_path: '2026/beta',
            taken_at: '2026-06-02T10:00:00.000Z',
            caption: 'Deleted',
            views_count: 0,
            latitude: 59.93,
            longitude: 30.31,
            width: 400,
            height: 300,
        },
    ];

    const app = express();
    app.use((req, _res, next) => {
        req.session = { user: { id: 1, username: 'u', role: 'user' } };
        next();
    });
    app.use(
        '/api/gallery',
        createGalleryRouter({
            ensureSchema: async () => {},
            getStableSignedUrl: async (k) => `https://signed.test/${k}`,
            query: async (sql, params = []) => {
                const norm = sql.replace(/\s+/g, ' ').trim();
                executedSqls.push({ sql: norm, params });
                assert.equal(
                    /\bmd5\s*\(/i.test(norm),
                    false,
                    `Unexpected md5() in SQL: ${norm}`,
                );

                if (
                    norm.includes('SELECT path, title, year, map_enabled') &&
                    norm.includes('FROM public.cards')
                ) {
                    return { rows: cardsTable };
                }

                // Single-album COUNT
                if (
                    norm.includes('SELECT COUNT(*)::int AS cnt') &&
                    norm.includes('WHERE folder_path = $1')
                ) {
                    assert.match(norm, /NOT LIKE '%\/delete\\_%' ESCAPE '\\'/);
                    const [folder, exclude] = params;
                    const matches = mediaRows.filter(
                        (r) =>
                            r.folder_path === folder &&
                            !r.preview_key.includes('/delete_') &&
                            (!exclude || r.preview_key !== exclude),
                    );
                    return { rows: [{ cnt: matches.length }] };
                }

                // Single-album OFFSET 1-row fetch
                if (
                    norm.includes('WHERE folder_path = $1') &&
                    norm.includes('OFFSET $3 LIMIT 1')
                ) {
                    assert.match(norm, /NOT LIKE '%\/delete\\_%' ESCAPE '\\'/);
                    const [folder, exclude, offset] = params;
                    const matches = mediaRows.filter(
                        (r) =>
                            r.folder_path === folder &&
                            !r.preview_key.includes('/delete_') &&
                            (!exclude || r.preview_key !== exclude),
                    );
                    const row = matches[offset] || null;
                    return { rows: row ? [row] : [] };
                }

                // Global fallback COUNT
                if (
                    norm.includes('SELECT COUNT(*)::int AS cnt') &&
                    norm.includes('INNER JOIN public.cards c')
                ) {
                    assert.match(norm, /NOT LIKE '%\/delete\\_%' ESCAPE '\\'/);
                    const [exclude] = params;
                    const cardSet = new Set(cardsTable.map((c) => c.path));
                    const matches = mediaRows.filter(
                        (r) =>
                            cardSet.has(r.folder_path) &&
                            !r.preview_key.includes('/delete_') &&
                            (!exclude || r.preview_key !== exclude),
                    );
                    return { rows: [{ cnt: matches.length }] };
                }

                // Global fallback OFFSET 1-row fetch
                if (
                    norm.includes('ORDER BY m.preview_key ASC OFFSET $2') &&
                    norm.includes('INNER JOIN public.cards c')
                ) {
                    const [exclude, offset] = params;
                    const cardMap = new Map(cardsTable.map((c) => [c.path, c]));
                    const matches = mediaRows
                        .filter(
                            (r) =>
                                cardMap.has(r.folder_path) &&
                                !r.preview_key.includes('/delete_') &&
                                (!exclude || r.preview_key !== exclude),
                        )
                        .sort((a, b) =>
                            a.preview_key.localeCompare(b.preview_key),
                        );
                    const row = matches[offset] || null;
                    if (!row) {
                        return { rows: [] };
                    }
                    const card = cardMap.get(row.folder_path);
                    return {
                        rows: [
                            {
                                ...row,
                                album_title: card.title,
                                album_year: card.year,
                                map_enabled: card.map_enabled,
                            },
                        ],
                    };
                }

                return { rows: [] };
            },
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        // 1. Excluding Alpha's only photo selects Beta deterministically and nulls GPS (map_enabled=false)
        const r1 = await (
            await fetch(
                `${baseUrl}/api/gallery/memories/random?excludeKey=preview/2026/alpha/1.webp`,
            )
        ).json();
        assert.equal(r1.item.key, 'preview/2026/beta/2.webp');
        assert.equal(r1.item.albumTitle, 'Beta Secret');
        assert.equal(r1.item.latitude, null);
        assert.equal(r1.item.longitude, null);

        // 2. Excluding Beta's only active photo selects Alpha with GPS intact (map_enabled=true)
        const r2 = await (
            await fetch(
                `${baseUrl}/api/gallery/memories/random?excludeKey=preview/2026/beta/2.webp`,
            )
        ).json();
        assert.equal(r2.item.key, 'preview/2026/alpha/1.webp');
        assert.equal(r2.item.latitude, 55.75);
        assert.equal(r2.item.longitude, 37.61);

        // 3. Single-photo gallery with excludeKey matching the only photo -> item: null
        cardsTable = [cardsTable[0]];
        mediaRows = [mediaRows[0]];
        const r3 = await (
            await fetch(
                `${baseUrl}/api/gallery/memories/random?excludeKey=preview/2026/alpha/1.webp`,
            )
        ).json();
        assert.equal(r3.item, null);

        // 4. Stale image_count across >5 empty albums + 1 populated album -> fallback finds it!
        cardsTable = [
            {
                path: '2026/empty1',
                title: 'E1',
                year: 2026,
                map_enabled: true,
                weight: 500,
            },
            {
                path: '2026/empty2',
                title: 'E2',
                year: 2026,
                map_enabled: true,
                weight: 500,
            },
            {
                path: '2026/empty3',
                title: 'E3',
                year: 2026,
                map_enabled: true,
                weight: 500,
            },
            {
                path: '2026/empty4',
                title: 'E4',
                year: 2026,
                map_enabled: true,
                weight: 500,
            },
            {
                path: '2026/empty5',
                title: 'E5',
                year: 2026,
                map_enabled: true,
                weight: 500,
            },
            {
                path: '2026/populated',
                title: 'Populated',
                year: 2026,
                map_enabled: false,
                weight: 1,
            },
        ];
        mediaRows = [
            {
                preview_key: 'preview/2026/populated/42.webp',
                etag: 'ep42',
                folder_path: '2026/populated',
                taken_at: '2026-06-05T10:00:00.000Z',
                caption: 'Found via fallback',
                views_count: 9,
                latitude: 48.8566,
                longitude: 2.3522,
                width: 400,
                height: 300,
            },
        ];
        const r4 = await (
            await fetch(`${baseUrl}/api/gallery/memories/random`)
        ).json();
        assert.equal(r4.item.key, 'preview/2026/populated/42.webp');
        assert.equal(r4.item.albumTitle, 'Populated');
        assert.equal(r4.item.latitude, null);
        assert.equal(r4.item.longitude, null);
    });

    assert.ok(executedSqls.length >= 4);
});

// =========================================================================
// Fix 3 (#385 #4 BE half): GET /api/gallery/drops exposes createdByUserId
// =========================================================================

test('Fix 3 (#385 #4 BE half): GET /api/gallery/drops exposes createdByUserId matching GET /shares', async () => {
    const res = await listDropLinksRequest({
        rawPath: '2026/wedding',
        deps: {
            listDropLinksByFolder: async (folderPath) => {
                assert.equal(folderPath, '2026/wedding');
                return [
                    {
                        id: '11111111-1111-4111-8111-111111111111',
                        folderPath: '2026/wedding',
                        label: 'Guests',
                        maxFiles: 50,
                        uploadedCount: 2,
                        remainingFiles: 48,
                        expiresAt: '2099-01-01T00:00:00.000Z',
                        createdBy: 'alice',
                        createdByUserId: 42,
                        createdAt: '2026-07-01T10:00:00.000Z',
                    },
                    {
                        id: '22222222-2222-4222-8222-222222222222',
                        folderPath: '2026/wedding',
                        label: null,
                        maxFiles: 20,
                        uploadedCount: 0,
                        remainingFiles: 20,
                        expiresAt: '2099-01-01T00:00:00.000Z',
                        createdBy: 'legacy-admin',
                        createdAt: '2026-07-01T10:00:00.000Z',
                    },
                ];
            },
        },
    });

    assert.equal(res.ok, true);
    assert.equal(res.drops.length, 2);
    assert.equal(res.drops[0].createdByUserId, 42);
    assert.equal(res.drops[1].createdByUserId, null);
    assert.equal(
        serializeDropLink({
            id: 'd1',
            folderPath: '2026/wedding',
            label: null,
            maxFiles: 10,
            uploadedCount: 0,
            remainingFiles: 10,
            expiresAt: null,
            createdBy: 'ed',
            createdByUserId: 7,
            createdAt: null,
        }).createdByUserId,
        7,
    );

    const badRes = await listDropLinksRequest({ rawPath: '../evil' });
    assert.equal(badRes.ok, false);
    assert.equal(badRes.httpStatus, 400);
});

// =========================================================================
// Fix 4 (#386 #6): Delete orphaned cover_source_key on NoSuchUpload
// =========================================================================

test('Fix 4 (#386 #6): completeMultipartSession deletes orphaned session.cover_source_key on NoSuchUpload before markFailed', async () => {
    const uploadId = '44444444-4444-4444-8444-444444444444';
    const sessionRow = {
        id: uploadId,
        user_id: '7',
        folder_path: '2026/trip',
        base_name: 'video_404',
        bare_name: '404',
        orig_ext: '.mp4',
        source_key: 'original_video/2026/trip/404.mp4',
        original_video_key: 'original_video/2026/trip/404.mp4',
        cover_source_key: 'processing/cover/2026/trip/video_404.webp',
        status_key: 'processing/2026/trip/video_404.json',
        s3_upload_id: 'expired-upload-id',
        gallery_uid: 'uid-404',
        file_size: 2048,
        part_size: 2048,
        total_parts: 1,
        uploaded_parts: { 1: 'etag1' },
        status: 'active',
    };

    const events = [];
    const deletedKeys = [];
    const res = await completeMultipartSession({
        uploadId,
        userId: 7,
        deps: {
            ensureSchema: async () => {},
            query: async (sql) => {
                if (sql.includes("SET status = 'completing'")) {
                    return {
                        rows: [{ ...sessionRow, status: 'completing' }],
                        rowCount: 1,
                    };
                }
                if (sql.includes("SET status = 'failed'")) {
                    events.push('markFailed');
                    return { rows: [], rowCount: 1 };
                }
                return { rows: [], rowCount: 0 };
            },
            completeMultipartUpload: async () => {
                const err = new Error('NoSuchUpload');
                err.Code = 'NoSuchUpload';
                throw err;
            },
            headObjectMeta: async () => ({ exists: false }),
            deleteFromS3: async (key) => {
                events.push(`delete:${key}`);
                deletedKeys.push(key);
            },
        },
    });

    assert.equal(res.ok, false);
    assert.equal(res.httpStatus, 500);
    assert.deepEqual(deletedKeys, [
        'processing/cover/2026/trip/video_404.webp',
    ]);
    assert.deepEqual(events, [
        'delete:processing/cover/2026/trip/video_404.webp',
        'markFailed',
    ]);

    // Best-effort: even if deleteFromS3 rejects, markFailed still runs cleanly
    let markedFailedAfterDeleteError = false;
    const res2 = await completeMultipartSession({
        uploadId,
        userId: 7,
        deps: {
            ensureSchema: async () => {},
            query: async (sql) => {
                if (sql.includes("SET status = 'completing'")) {
                    return {
                        rows: [{ ...sessionRow, status: 'completing' }],
                        rowCount: 1,
                    };
                }
                if (sql.includes("SET status = 'failed'")) {
                    markedFailedAfterDeleteError = true;
                    return { rows: [], rowCount: 1 };
                }
                return { rows: [], rowCount: 0 };
            },
            completeMultipartUpload: async () => {
                const err = new Error('NoSuchUpload');
                err.Code = 'NoSuchUpload';
                throw err;
            },
            headObjectMeta: async () => ({ exists: false }),
            deleteFromS3: async () => {
                throw new Error('S3 delete error');
            },
        },
    });
    assert.equal(res2.ok, false);
    assert.equal(res2.httpStatus, 500);
    assert.equal(markedFailedAfterDeleteError, true);
});

// =========================================================================
// Fix 5 (#387 #3): galleryReconcileJobProcessor respects STRIP_GPS_ON_UPLOAD=true hard floor
// =========================================================================

test('Fix 5 (#387 #3): galleryReconcileJobProcessor enforces STRIP_GPS_ON_UPLOAD=true floor on derived WebP GPS', async () => {
    const gpsJpeg = await createGpsJpegBuffer(55.7558, 37.6173);
    assert.equal(hasLocation(gpsJpeg), true);

    const prevEnv = process.env.STRIP_GPS_ON_UPLOAD;
    try {
        // Case A: .env STRIP_GPS_ON_UPLOAD=true overrides DB strip_gps_by_default=false & strip_gps_derived=false
        process.env.STRIP_GPS_ON_UPLOAD = 'true';
        const derivedWithFloor = [];
        const savedMetaFloor = [];
        await processGalleryReconcileJob(
            {
                folderPath: '2026/trip',
                statusKey: 'processing/reconcile/2026/trip/floor1.json',
            },
            {
                deps: {
                    getStripGpsByDefault: async () => false,
                    getStripGpsDerived: async () => false,
                    listAllObjects: async (prefix) =>
                        prefix.startsWith('original_photo/')
                            ? [{ Key: 'original_photo/2026/trip/71.jpg' }]
                            : [],
                    getObjectBufferFromS3: async () => gpsJpeg,
                    uploadToS3: async (buf, key) => {
                        if (key.endsWith('.webp')) {
                            derivedWithFloor.push(Buffer.from(buf));
                        }
                        return { ETag: '"rec-71"' };
                    },
                    saveDimensions: async (_e, _w, _h, meta) =>
                        savedMetaFloor.push(meta),
                    syncCardByPath: async () => {},
                },
            },
        );
        assert.equal(derivedWithFloor.length, 4);
        for (const buf of derivedWithFloor) {
            assert.equal(
                hasLocation(buf),
                false,
                'Derived WebP must NEVER contain GPS when STRIP_GPS_ON_UPLOAD=true',
            );
            assert.equal(extractLocation(buf), null);
        }
        assert.equal(savedMetaFloor.length, 1);

        // Case B: .env STRIP_GPS_ON_UPLOAD=false with both DB switches false -> derived WebPs preserve GPS
        process.env.STRIP_GPS_ON_UPLOAD = 'false';
        const derivedWithoutFloor = [];
        await processGalleryReconcileJob(
            {
                folderPath: '2026/trip',
                statusKey: 'processing/reconcile/2026/trip/floor2.json',
            },
            {
                deps: {
                    getStripGpsByDefault: async () => false,
                    getStripGpsDerived: async () => false,
                    listAllObjects: async (prefix) =>
                        prefix.startsWith('original_photo/')
                            ? [{ Key: 'original_photo/2026/trip/72.jpg' }]
                            : [],
                    getObjectBufferFromS3: async () => gpsJpeg,
                    uploadToS3: async (buf, key) => {
                        if (key.endsWith('.webp')) {
                            derivedWithoutFloor.push(Buffer.from(buf));
                        }
                        return { ETag: '"rec-72"' };
                    },
                    saveDimensions: async () => {},
                    syncCardByPath: async () => {},
                },
            },
        );
        assert.equal(derivedWithoutFloor.length, 4);
        for (const buf of derivedWithoutFloor) {
            assert.equal(hasLocation(buf), true);
        }
    } finally {
        if (prevEnv === undefined) {
            delete process.env.STRIP_GPS_ON_UPLOAD;
        } else {
            process.env.STRIP_GPS_ON_UPLOAD = prevEnv;
        }
    }
});

// =========================================================================
// Fix 6 (#387 #4): logger.js redacts ?grant=<hmac> in sanitizeOriginalUrl
// =========================================================================

test('Fix 6 (#387 #4): logger sanitizeOriginalUrl redacts ?grant=<hmac> query parameter', () => {
    const shareToken = 'ShareTokenSecret_0123456789abcdef0123456789';
    const hmacGrant = '1799999999.deadbeef0123456789abcdef0123456789';

    const sanitized = sanitizeOriginalUrl(
        `/api/share/${shareToken}/download?key=preview/2026/trip/1.webp&grant=${hmacGrant}`,
    );
    assert.equal(sanitized.includes(shareToken), false);
    assert.equal(sanitized.includes(hmacGrant), false);
    assert.match(sanitized, /^\/api\/share\/\[REDACTED\]\/download\?/);
    assert.match(sanitized, /grant=%5BREDACTED%5D/);

    const sanitizedUpper = sanitizeOriginalUrl(
        `/api/share/${shareToken}/download?GRANT=${hmacGrant}`,
    );
    assert.equal(sanitizedUpper.includes(hmacGrant), false);
    assert.match(sanitizedUpper, /GRANT=%5BREDACTED%5D/);
});

// =========================================================================
// Fix 7 (#387 #5): Orphaned gallery-drop-* temp directories swept on /tmp
// =========================================================================

test('Fix 7 (#387 #5): gallery-drop-* orphan temp dirs match upload/default sweep regexes and are swept in server.js & videoProcessor.js', async () => {
    assert.equal(UPLOAD_ORPHAN_TMP_RE.test('gallery-upload-abc123'), true);
    assert.equal(UPLOAD_ORPHAN_TMP_RE.test('gallery-drop-xyz789'), true);
    assert.equal(UPLOAD_ORPHAN_TMP_RE.test('gallery-video-abc123'), false);
    assert.equal(UPLOAD_ORPHAN_TMP_RE.test('gallery-decode-abc123'), false);
    assert.equal(UPLOAD_ORPHAN_TMP_RE.test('other-temp-dir'), false);

    // Worker sweep regex stays strictly scoped to worker-owned dirs
    assert.equal(WORKER_ORPHAN_TMP_RE.test('gallery-drop-xyz789'), false);
    assert.equal(WORKER_ORPHAN_TMP_RE.test('gallery-upload-abc123'), false);

    const serverSrc = await fs.readFile(
        path.join(backendRoot, 'server.js'),
        'utf8',
    );
    assert.match(serverSrc, /\/\^gallery-\(\?:upload\|drop\)-\//);

    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-drop-sweep-'));
    try {
        const oldDrop = path.join(tmpBase, 'gallery-drop-old');
        const oldUpload = path.join(tmpBase, 'gallery-upload-old');
        const freshDrop = path.join(tmpBase, 'gallery-drop-fresh');
        const keepOther = path.join(tmpBase, 'keep-me');
        await Promise.all([
            fs.mkdir(oldDrop),
            fs.mkdir(oldUpload),
            fs.mkdir(freshDrop),
            fs.mkdir(keepOther),
        ]);
        const nowMs = Date.now();
        const oldTime = new Date(nowMs - 2 * 60 * 60 * 1000);
        await Promise.all([
            fs.utimes(oldDrop, oldTime, oldTime),
            fs.utimes(oldUpload, oldTime, oldTime),
            fs.utimes(keepOther, oldTime, oldTime),
        ]);

        const removed = await cleanupOrphanTempDirs(60 * 60 * 1000, tmpBase, {
            pattern: UPLOAD_ORPHAN_TMP_RE,
            now: nowMs,
        });
        assert.equal(removed, 2);

        const remaining = (await fs.readdir(tmpBase)).sort();
        assert.deepEqual(remaining, ['gallery-drop-fresh', 'keep-me']);

        // Default ORPHAN_TMP_RE also sweeps gallery-drop-* when age expires
        const removedDefault = await cleanupOrphanTempDirs(0, tmpBase, {
            now: nowMs,
        });
        assert.equal(removedDefault, 1);
        assert.deepEqual(await fs.readdir(tmpBase), ['keep-me']);
    } finally {
        await fs.rm(tmpBase, { recursive: true, force: true });
    }
});

// =========================================================================
// Pass 2 Fix 1 (#406 #1): GET /api/gallery/cards suppresses map fields when mapEnabled=false
// =========================================================================

test('Pass 2 Fix 1 (#406 #1): GET /api/gallery/cards masks mapLat, mapLon, mapLabel, and geoCount when mapEnabled=false', async () => {
    const storedCards = [
        {
            id: 1,
            path: '2026/secret',
            title: 'Private Home',
            year: 2026,
            imageCount: 4,
            videoCount: 0,
            sortOrder: 3,
            previewKey: 'preview/2026/secret/1.webp',
            previewEtag: 'e-sec',
            mapEnabled: false,
            mapLat: 59.9311,
            mapLon: 30.3609,
            mapLabel: 'Home Address',
        },
        {
            id: 2,
            path: '2026/public',
            title: 'Sea Trip',
            year: 2026,
            imageCount: 10,
            videoCount: 1,
            sortOrder: 2,
            previewKey: 'preview/2026/public/1.webp',
            previewEtag: 'e-pub',
            mapEnabled: true,
            mapLat: 43.5855,
            mapLon: 39.7231,
            mapLabel: 'Sochi',
        },
        {
            id: 3,
            path: '2026/legacy',
            title: 'Legacy Album',
            year: 2026,
            imageCount: 2,
            videoCount: 0,
            sortOrder: 1,
            previewKey: 'preview/2026/legacy/1.webp',
            previewEtag: 'e-leg',
            // mapEnabled omitted -> defaults to true
            mapLat: 55.7558,
            mapLon: 37.6173,
            mapLabel: 'Moscow',
        },
    ];

    let currentRole = 'user';
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.session = {
            user: { id: 12, username: 'viewer', role: currentRole },
        };
        next();
    });
    app.use(
        '/api/gallery',
        createGalleryRouter({
            ensureSchema: async () => {},
            listCards: async () => storedCards,
            getGeoCountsByFolder: async () =>
                new Map([
                    ['2026/secret', 7],
                    ['2026/public', 5],
                    ['2026/legacy', 2],
                ]),
            getUnreadCountsForUser: async () => new Map(),
            getStableSignedUrl: async (k) => `https://s3.test/${k}`,
            logAction: () => {},
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        for (const role of ['user', 'editor']) {
            currentRole = role;
            const res = await fetch(`${baseUrl}/api/gallery/cards`);
            assert.equal(res.status, 200);
            const body = await res.json();
            const byPath = new Map(body.cards.map((c) => [c.path, c]));

            const secret = byPath.get('2026/secret');
            assert.equal(secret.mapEnabled, false, `role=${role}`);
            assert.equal(secret.mapLat, null, `role=${role}`);
            assert.equal(secret.mapLon, null, `role=${role}`);
            assert.equal(secret.mapLabel, null, `role=${role}`);
            assert.equal(secret.geoCount, 0, `role=${role}`);

            const pub = byPath.get('2026/public');
            assert.equal(pub.mapEnabled, true, `role=${role}`);
            assert.equal(pub.mapLat, 43.5855, `role=${role}`);
            assert.equal(pub.mapLon, 39.7231, `role=${role}`);
            assert.equal(pub.mapLabel, 'Sochi', `role=${role}`);
            assert.equal(pub.geoCount, 5, `role=${role}`);

            const legacy = byPath.get('2026/legacy');
            assert.equal(legacy.mapEnabled, true, `role=${role}`);
            assert.equal(legacy.mapLat, 55.7558, `role=${role}`);
            assert.equal(legacy.mapLon, 37.6173, `role=${role}`);
            assert.equal(legacy.mapLabel, 'Moscow', `role=${role}`);
            assert.equal(legacy.geoCount, 2, `role=${role}`);
        }
    });
});

// =========================================================================
// Pass 2 Fix 3 (#406 #3): loadCardDetails fails closed with mapEnabled=false
// when getCardByPath throws a transient DB error
// =========================================================================

test('Pass 2 Fix 3 (#406 #3): loadCardDetails fails closed (mapEnabled=false) on transient DB error across /previews, /original, /media, /originals, and /media-batch', async () => {
    const metaCalls = [];
    let currentRole = 'user';

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.session = {
            user: { id: 13, username: 'tester', role: currentRole },
        };
        next();
    });
    app.use(
        '/api/gallery',
        createGalleryRouter({
            ensureSchema: async () => {},
            getCardByPath: async () => {
                throw new Error('PG pool timeout');
            },
            lookupActiveCard: async (p) =>
                p === '2026/secret'
                    ? { path: '2026/secret', title: 'Private Home' }
                    : null,
            getGeoCountForFolder: async () => 9,
            getFolderPreviews: async (folder) => [
                { key: `preview/${folder}/1.webp`, etag: 'e1', size: 1200 },
            ],
            getMediaEntry: async (folder, base) =>
                folder === '2026/secret' && base === '1'
                    ? {
                          e: 'e1',
                          o: 'original_photo/2026/secret/1.jpg',
                          s: [1280],
                      }
                    : null,
            getMediaIndexEntriesBatch: async (folder, bases) => {
                const entries = new Map();
                for (const b of bases) {
                    if (folder === '2026/secret' && b === '1') {
                        entries.set(b, {
                            e: 'e1',
                            o: 'original_photo/2026/secret/1.jpg',
                            s: [1280],
                        });
                    }
                }
                return { built: true, entries };
            },
            getMediaMetadataForPreviews: async (items, opts = {}) => {
                metaCalls.push({
                    keys: items.map((i) => i.key),
                    includeLocation: opts.includeLocation,
                });
                const map = new Map();
                for (const it of items) {
                    map.set(it.key, {
                        width: 400,
                        height: 300,
                        latitude: 59.9311,
                        longitude: 30.3609,
                        viewsCount: 2,
                        caption: 'Secret',
                    });
                }
                return map;
            },
            getStableSignedUrl: async (k) => `https://s3.test/${k}`,
            getSignedUrlForKey: async (k) => `https://s3.test/${k}`,
            markAlbumViewed: async () => {},
            logAction: () => {},
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        for (const role of ['user', 'editor']) {
            currentRole = role;
            metaCalls.length = 0;

            // 1. /previews fails closed on transient getCardByPath error
            const prev = await (
                await fetch(
                    `${baseUrl}/api/gallery/previews?prefix=2026/secret/`,
                )
            ).json();
            assert.equal(
                prev.title,
                role === 'user' ? 'Private Home' : null,
                `role=${role}`,
            );
            assert.equal(prev.map.enabled, false, `role=${role}`);
            assert.equal(prev.map.lat, null, `role=${role}`);
            assert.equal(prev.map.lon, null, `role=${role}`);
            assert.equal(prev.map.label, null, `role=${role}`);
            assert.equal(prev.map.geoCount, 0, `role=${role}`);
            assert.equal(prev.items[0].latitude, null, `role=${role}`);
            assert.equal(prev.items[0].longitude, null, `role=${role}`);
            assert.equal(metaCalls.at(-1).includeLocation, false);

            // 2. /original & /media fail closed
            for (const ep of ['original', 'media']) {
                const single = await (
                    await fetch(
                        `${baseUrl}/api/gallery/${ep}?key=preview/2026/secret/1.webp`,
                    )
                ).json();
                assert.equal(single.latitude, null, `${ep} role=${role}`);
                assert.equal(single.longitude, null, `${ep} role=${role}`);
                assert.equal(metaCalls.at(-1).includeLocation, false);
            }

            // 3. /originals & /media-batch fail closed
            const key = 'preview/2026/secret/1.webp';
            const origBatch = await (
                await fetch(
                    `${baseUrl}/api/gallery/originals?keys=${encodeURIComponent(key)}`,
                )
            ).json();
            assert.equal(origBatch.items[key].latitude, null, `role=${role}`);
            assert.equal(origBatch.items[key].longitude, null, `role=${role}`);
            assert.equal(metaCalls.at(-1).includeLocation, false);

            const postBatch = await (
                await fetch(`${baseUrl}/api/gallery/media-batch`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ keys: [key] }),
                })
            ).json();
            assert.equal(postBatch.items[key].latitude, null, `role=${role}`);
            assert.equal(postBatch.items[key].longitude, null, `role=${role}`);
            assert.equal(metaCalls.at(-1).includeLocation, false);
        }
    });
});

// =========================================================================
// Pass 3 Fix 1 (#424 #1): docker-compose.yaml avoids MAP_* brace-truncation
// & empty-string opt-out override traps
// =========================================================================

test('Pass 3 Fix 1 (#424 #1): docker-compose.yaml has no MAP_* Compose brace-interpolation trap and backend relies on env_file + mapTileProxy defaults', async () => {
    const repoRoot = path.resolve(backendRoot, '..');
    const composeYaml = await fs.readFile(
        path.join(repoRoot, 'docker-compose.yaml'),
        'utf8',
    );

    // Zero active MAP_* environment overrides in docker-compose.yaml
    assert.doesNotMatch(
        composeYaml,
        /^\s*-\s*MAP_[A-Z0-9_]+\s*=/m,
        'docker-compose.yaml must not override MAP_* in backend.environment',
    );
    assert.doesNotMatch(
        composeYaml,
        /\$\{MAP_[A-Z0-9_]+/,
        'docker-compose.yaml must not interpolate ${MAP_*} defaults',
    );

    // No non-comment line may contain a literal `{` inside a `${VAR:-...}` default
    // (valid nested `${VAR:-${OTHER}}` has `$` before `{` and remains allowed).
    const activeLines = composeYaml
        .split('\n')
        .filter((line) => !/^\s*#/.test(line))
        .join('\n');
    assert.doesNotMatch(
        activeLines,
        /\$\{[A-Z0-9_]+:-[^}\r\n]*(?<!\$)\{/,
        'docker-compose.yaml must not embed literal braces inside ${VAR:-...} defaults',
    );

    // backend service loads .env via env_file so MAP_* flow straight from .env
    const backendIdx = composeYaml.indexOf('\n  backend:\n');
    const workerIdx = composeYaml.indexOf('\n  photo-worker:\n');
    assert.ok(backendIdx > 0 && workerIdx > backendIdx);
    const backendSection = composeYaml.slice(backendIdx, workerIdx);
    assert.match(backendSection, /\benv_file:\s*\n\s*-\s*\.env\b/);

    // mapTileProxy supplies safe defaults when omitted (0400a1d upgrades) and
    // preserves empty-string opt-out (MAP_EXTERNAL_LINK_TEMPLATE='')
    const upgradeCfg = getMapPublicConfig({});
    assert.equal(upgradeCfg.streetsEnabled, true);
    assert.equal(upgradeCfg.tileInvert, true);
    assert.ok(
        upgradeCfg.externalLinkTemplate?.includes('{lat}') &&
            upgradeCfg.externalLinkTemplate?.includes('{lon}'),
    );
    const optOutCfg = getMapPublicConfig({ MAP_EXTERNAL_LINK_TEMPLATE: '' });
    assert.equal(optOutCfg.externalLinkTemplate, null);
});

// =========================================================================
// Pass 3 Fix 3 (#424 #3): handleUploadError maps malformed Busboy multipart
// errors to HTTP 400 (instead of falling through to 500)
// =========================================================================

test('Pass 3 Fix 3 (#424 #3): handleUploadError returns HTTP 400 on malformed Busboy multipart errors and preserves next(err) for unknown errors', async () => {
    const createMockRes = () => {
        const out = { statusCode: null, body: null };
        const res = {
            status(code) {
                out.statusCode = code;
                return res;
            },
            json(payload) {
                out.body = payload;
                return res;
            },
        };
        return { res, out };
    };

    for (const msg of [
        'Multipart: Boundary not found',
        'Unexpected end of form',
        'Malformed part header',
        'Unexpected end of multipart data',
        'Unexpected end of file',
    ]) {
        const { res, out } = createMockRes();
        let nextCalled = false;
        handleUploadError(new Error(msg), {}, res, () => {
            nextCalled = true;
        });
        assert.equal(
            nextCalled,
            false,
            `must not delegate "${msg}" to next(err)`,
        );
        assert.equal(out.statusCode, 400, `expected HTTP 400 for "${msg}"`);
        assert.equal(out.body?.status, 'warning');
        assert.equal(
            out.body?.message,
            'Некорректный формат multipart-запроса',
        );
    }

    // Non-multipart internal errors must still pass through to next(err)
    const internalErr = new Error('Database connection lost');
    const { res: internalRes, out: internalOut } = createMockRes();
    let forwardedErr = null;
    handleUploadError(internalErr, {}, internalRes, (e) => {
        forwardedErr = e;
    });
    assert.equal(forwardedErr, internalErr);
    assert.equal(internalOut.statusCode, null);

    // Live Express + multer end-to-end verification (missing boundary & truncated multipart)
    const app = express();
    const upload = multer({ storage: multer.memoryStorage() });
    app.post('/upload', upload.any(), (_req, res) => {
        res.json({ ok: true });
    });
    app.use(handleUploadError);
    app.use((err, _req, res, _next) => {
        void _next;
        res.status(500).json({ status: 'error', message: err.message });
    });

    await withTestServer(app, async (baseUrl) => {
        const noBoundaryRes = await fetch(`${baseUrl}/upload`, {
            method: 'POST',
            headers: { 'content-type': 'multipart/form-data' },
            body: 'not-a-valid-multipart-payload',
        });
        assert.equal(noBoundaryRes.status, 400);
        const noBoundaryBody = await noBoundaryRes.json();
        assert.equal(noBoundaryBody.status, 'warning');
        assert.equal(
            noBoundaryBody.message,
            'Некорректный формат multipart-запроса',
        );

        const truncatedRes = await fetch(`${baseUrl}/upload`, {
            method: 'POST',
            headers: {
                'content-type': 'multipart/form-data; boundary=----TestBound',
            },
            body: '------TestBound\r\nContent-Disposition: form-data; name="file"; filename="a.jpg"\r\n\r\npartial-without-closing-boundary',
        });
        assert.equal(truncatedRes.status, 400);
        const truncatedBody = await truncatedRes.json();
        assert.equal(truncatedBody.status, 'warning');
        assert.equal(
            truncatedBody.message,
            'Некорректный формат multipart-запроса',
        );
    });
});

after(async () => {
    await pool.end().catch(() => {});
});
