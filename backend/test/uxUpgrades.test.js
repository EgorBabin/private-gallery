import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import express from 'express';
import sharp from 'sharp';

import {
    SHARE_MAX_SELECTED_ITEMS,
    createShareLink,
    generateShareToken,
    hashShareToken,
    issueShareViewGrant,
    listActiveShareLinks,
    listAllActiveShareLinks,
    normalizeMaxViews,
    normalizeSelectedItems,
    pruneShareSelectedItems,
    remapShareSelectedItems,
    resolveActiveShareByToken,
    verifyShareViewGrant,
} from '../utils/shareStore.js';
import {
    formatOriginalFormat,
    getMediaMetadataForPreviews,
    isInlineViewableImageKey,
    normalizeUploadedAt,
    renameMediaMetadataKeys,
    saveDimensions,
} from '../utils/mediaDimensions.js';
import { reorderCards } from '../utils/cardsStore.js';
import {
    purgePendingDeleteKeys,
    sweepExpiredSoftDeletedMedia,
} from '../workers/softDeleteSweeper.js';
import { processPhotoJob } from '../workers/photoJobProcessor.js';
import { processVideoJob } from '../workers/videoJobProcessor.js';
import { processGalleryReorderJob } from '../workers/galleryReorderJobProcessor.js';
import { createShareRouter } from '../routes/share.js';
import { createGalleryRouter } from '../routes/gallery.js';
import galleryEditRoutes, {
    createShareLinkRequest,
    fetchReconcileStatus,
    handleMediaUploadRequest,
    isValidReconcileStatusKey,
    sanitizeReconcileJobStatus,
} from '../routes/galleryEdit.js';
import { createAdminRouter } from '../routes/admin.js';
import { requireEditorOrAdmin } from '../utils/requireRole.js';

async function withTestServer(app, fn) {
    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    try {
        return await fn(baseUrl);
    } finally {
        await new Promise((resolve) => server.close(() => resolve()));
    }
}

function makeResMock() {
    return {
        statusCode: 200,
        headers: {},
        body: null,
        headersSent: false,
        writableEnded: false,
        set(k, v) {
            this.headers[String(k).toLowerCase()] = v;
            return this;
        },
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            this.headersSent = true;
            this.writableEnded = true;
            return this;
        },
    };
}

// =========================================================================
// 1. Schema DDL & Idempotent Migrations
// =========================================================================

test('Schema SQL & schema.js include share_links selected_items/max_views and media_metadata uploader_user_id', async () => {
    const repoRoot = path.resolve(process.cwd(), '..');
    const [initSql, schemaJs] = await Promise.all([
        fs.readFile(
            path.join(repoRoot, 'db', 'init', '01-create-tables.sql'),
            'utf8',
        ),
        fs.readFile(
            path.join(repoRoot, 'backend', 'utils', 'schema.js'),
            'utf8',
        ),
    ]);

    for (const src of [initSql, schemaJs]) {
        assert.match(src, /selected_items text\[\]/);
        assert.match(
            src,
            /max_views integer CHECK \(max_views IS NULL OR max_views >= 1\)/,
        );
        assert.match(src, /uploader_user_id integer/);
        assert.match(src, /idx_media_metadata_uploader/);
    }

    // Idempotent ALTER TABLE statements in schema.js
    assert.match(
        schemaJs,
        /ALTER TABLE public\.share_links ADD COLUMN IF NOT EXISTS selected_items text\[\]/,
    );
    assert.match(
        schemaJs,
        /ALTER TABLE public\.share_links ADD COLUMN IF NOT EXISTS max_views integer/,
    );
    assert.match(
        schemaJs,
        /ALTER TABLE public\.media_metadata ADD COLUMN IF NOT EXISTS uploader_user_id integer/,
    );
});

// =========================================================================
// 2. Selective Sharing, max_views, Single-Photo Share & Reorder Remap
// =========================================================================

test('Selective share validation rejects cross-folder, soft-deleted, traversal, empty, >500 items, and invalid maxViews', async () => {
    // Valid deduplicated selective items
    const okSel = normalizeSelectedItems(
        [
            'preview/2026/trip/1.webp',
            'preview/2026/trip/video_2.webp',
            'preview/2026/trip/1.webp',
        ],
        '2026/Trip',
    );
    assert.equal(okSel.ok, true);
    assert.deepEqual(okSel.items, [
        'preview/2026/trip/1.webp',
        'preview/2026/trip/video_2.webp',
    ]);

    // Null / undefined -> whole album
    assert.deepEqual(normalizeSelectedItems(null, '2026/trip'), {
        ok: true,
        items: null,
    });
    assert.deepEqual(normalizeSelectedItems(undefined, '2026/trip'), {
        ok: true,
        items: null,
    });

    // Reject invalid inputs
    assert.equal(normalizeSelectedItems([], '2026/trip').ok, false);
    assert.equal(normalizeSelectedItems('not-array', '2026/trip').ok, false);
    assert.equal(
        normalizeSelectedItems(['preview/2026/other/1.webp'], '2026/trip').ok,
        false,
    );
    assert.equal(
        normalizeSelectedItems(
            ['preview/2026/trip/../other/1.webp'],
            '2026/trip',
        ).ok,
        false,
    );
    assert.equal(
        normalizeSelectedItems(
            ['preview/2026/trip/delete_1__deleteCreated_20260101.webp'],
            '2026/trip',
        ).ok,
        false,
    );
    assert.equal(
        normalizeSelectedItems(['preview/2026/trip/1.jpg'], '2026/trip').ok,
        false,
    );

    const tooMany = Array.from(
        { length: SHARE_MAX_SELECTED_ITEMS + 1 },
        (_, i) => `preview/2026/trip/${i + 1}.webp`,
    );
    assert.equal(normalizeSelectedItems(tooMany, '2026/trip').ok, false);

    // maxViews bounds
    assert.deepEqual(normalizeMaxViews(null), { ok: true, value: null });
    assert.deepEqual(normalizeMaxViews(1), { ok: true, value: 1 });
    assert.deepEqual(normalizeMaxViews('100000'), { ok: true, value: 100000 });
    assert.equal(normalizeMaxViews(0).ok, false);
    assert.equal(normalizeMaxViews(-5).ok, false);
    assert.equal(normalizeMaxViews(100001).ok, false);
    assert.equal(normalizeMaxViews(1.5).ok, false);
    assert.equal(normalizeMaxViews('10abc').ok, false);

    // createShareLinkRequest rejects bad selectedItems & maxViews with 400 before DB write
    let createdCalled = false;
    const badSelRes = await createShareLinkRequest({
        body: {
            path: '2026/trip',
            ttlHours: 24,
            selectedItems: ['preview/2026/secret/1.webp'],
        },
        user: { id: 1, username: 'admin' },
        deps: {
            getCardByPath: async () => ({ id: 1, path: '2026/trip' }),
            createShareLink: async () => {
                createdCalled = true;
                return {};
            },
        },
    });
    assert.equal(badSelRes.ok, false);
    assert.equal(badSelRes.httpStatus, 400);
    assert.equal(createdCalled, false);

    const badMaxViewsRes = await createShareLinkRequest({
        body: {
            path: '2026/trip',
            ttlHours: 24,
            maxViews: 0,
        },
        user: { id: 1, username: 'admin' },
        deps: {
            getCardByPath: async () => ({ id: 1, path: '2026/trip' }),
            createShareLink: async () => {
                createdCalled = true;
                return {};
            },
        },
    });
    assert.equal(badMaxViewsRes.ok, false);
    assert.equal(badMaxViewsRes.httpStatus, 400);
    assert.equal(createdCalled, false);

    // Single-photo share with maxViews=1 succeeds
    let capturedArgs = null;
    const singleOk = await createShareLinkRequest({
        body: {
            path: '2026/trip',
            ttlHours: 24,
            allowDownload: false,
            label: 'One photo',
            selectedItems: ['preview/2026/trip/7.webp'],
            maxViews: 1,
        },
        user: { id: 5, username: 'kate' },
        deps: {
            getCardByPath: async () => ({ id: 1, path: '2026/trip' }),
            createShareLink: async (args) => {
                capturedArgs = args;
                return {
                    token: generateShareToken(),
                    share: {
                        id: '11111111-1111-4111-8111-111111111111',
                        folderPath: '2026/trip',
                        label: 'One photo',
                        allowDownload: false,
                        expiresAt: '2099-01-01T00:00:00.000Z',
                        viewsCount: 0,
                        maxViews: 1,
                        selectedCount: 1,
                        selectedItems: ['preview/2026/trip/7.webp'],
                        createdBy: 'kate',
                        createdAt: new Date().toISOString(),
                    },
                };
            },
        },
    });
    assert.equal(singleOk.ok, true);
    assert.deepEqual(capturedArgs.selectedItems, ['preview/2026/trip/7.webp']);
    assert.equal(capturedArgs.maxViews, 1);
    assert.equal(singleOk.share.selectedCount, 1);
    assert.equal(singleOk.share.maxViews, 1);
});

test('shareStore persists selected_items/max_views, lists all active shares with card title, enforces atomic max_views SQL, and remaps/prunes selected_items', async () => {
    const shareTable = new Map();
    const token = generateShareToken();

    const created = await createShareLink(
        {
            folderPath: '2026/trip',
            createdBy: 'alice',
            createdByUserId: 10,
            ttlHours: 48,
            label: 'Selected 2',
            allowDownload: true,
            selectedItems: [
                'preview/2026/trip/1.webp',
                'preview/2026/trip/video_3.webp',
            ],
            maxViews: 1,
        },
        {
            ensureSchema: async () => {},
            generateShareToken: () => token,
            query: async (sql, params) => {
                assert.match(sql, /selected_items/);
                assert.match(sql, /max_views/);
                const row = {
                    id: params[0],
                    token_hash: params[1],
                    folder_path: params[2],
                    created_by: params[3],
                    label: params[4],
                    allow_download: params[5],
                    expires_at: params[6],
                    selected_items: params[7],
                    max_views: params[8],
                    created_by_user_id: params[9],
                    views_count: 0,
                    revoked_at: null,
                    created_at: new Date().toISOString(),
                };
                shareTable.set(row.id, row);
                return { rows: [row] };
            },
        },
    );

    assert.equal(created.share.maxViews, 1);
    assert.equal(created.share.selectedCount, 2);
    assert.equal(
        shareTable.get(created.share.id).token_hash,
        hashShareToken(token),
    );
    assert.deepEqual(created.share.selectedItems, [
        'preview/2026/trip/1.webp',
        'preview/2026/trip/video_3.webp',
    ]);

    // listAllActiveShareLinks joins cards.title and never selects token_hash
    let listAllSql = '';
    const allShares = await listAllActiveShareLinks({
        ensureSchema: async () => {},
        query: async (sql) => {
            listAllSql = sql;
            return {
                rows: [
                    {
                        ...shareTable.get(created.share.id),
                        card_title: 'Лето в горах',
                        card_year: 2026,
                    },
                ],
            };
        },
    });
    assert.equal(listAllSql.includes('token_hash'), false);
    assert.match(listAllSql, /LEFT JOIN public\.cards/);
    assert.equal(allShares.length, 1);
    assert.equal(allShares[0].cardTitle, 'Лето в горах');
    assert.equal(allShares[0].maxViews, 1);
    assert.equal(allShares[0].selectedCount, 2);

    // listActiveShareLinks exposes selectedItems, selectedCount, maxViews
    const folderShares = await listActiveShareLinks('2026/trip', {
        ensureSchema: async () => {},
        query: async () => ({ rows: [shareTable.get(created.share.id)] }),
    });
    assert.equal(folderShares[0].selectedCount, 2);
    assert.equal(folderShares[0].maxViews, 1);

    // resolveActiveShareByToken atomic max_views enforcement:
    // incrementViews:true uses views_count < max_views; incrementViews:false uses views_count <= max_views
    const resolveQuery = async (sql, params) => {
        const hash = params[0];
        const row = [...shareTable.values()].find((r) => r.token_hash === hash);
        if (!row) {
            return { rows: [] };
        }
        if (sql.includes('UPDATE public.share_links')) {
            assert.match(sql, /s\.views_count < s\.max_views/);
            if (row.max_views !== null && row.views_count >= row.max_views) {
                return { rows: [] };
            }
            row.views_count += 1;
            return { rows: [{ ...row, card_title: 'Trip', card_year: 2026 }] };
        }
        assert.match(sql, /s\.views_count <= s\.max_views/);
        if (row.max_views !== null && row.views_count > row.max_views) {
            return { rows: [] };
        }
        return { rows: [{ ...row, card_title: 'Trip', card_year: 2026 }] };
    };

    // Visit 1 (incrementViews=true): 0 -> 1 succeeds
    const visit1 = await resolveActiveShareByToken(
        token,
        { incrementViews: true },
        { ensureSchema: async () => {}, query: resolveQuery },
    );
    assert.ok(visit1);
    assert.equal(visit1.viewsCount, 1);
    assert.equal(visit1.maxViews, 1);

    // Subsequent sub-requests in same session (incrementViews=false): 1 <= 1 succeeds!
    const mediaCheck = await resolveActiveShareByToken(
        token,
        { incrementViews: false },
        { ensureSchema: async () => {}, query: resolveQuery },
    );
    assert.ok(mediaCheck);
    assert.equal(mediaCheck.viewsCount, 1);

    // Visit 2 (incrementViews=true): 1 < 1 is FALSE -> null (404)!
    const visit2 = await resolveActiveShareByToken(
        token,
        { incrementViews: true },
        { ensureSchema: async () => {}, query: resolveQuery },
    );
    assert.equal(visit2, null);

    // remapShareSelectedItems remaps cyclic swap 1.webp <-> 2.webp without leaking unselected item
    const remapped = await remapShareSelectedItems(
        '2026/trip',
        [
            {
                sourceKey: 'preview/2026/trip/1.webp',
                targetKey: 'preview/2026/trip/2.webp',
            },
            {
                sourceKey: 'preview/2026/trip/2.webp',
                targetKey: 'preview/2026/trip/1.webp',
            },
            {
                sourceKey: 'preview/2026/trip/video_3.webp',
                targetKey: 'preview/2026/trip/video_1.webp',
            },
        ],
        {
            ensureSchema: async () => {},
            query: async (sql, params) => {
                if (sql.includes('SELECT id, selected_items')) {
                    return {
                        rows: [...shareTable.values()].filter(
                            (r) => r.folder_path === params[0],
                        ),
                    };
                }
                if (sql.includes('UPDATE public.share_links')) {
                    const row = shareTable.get(params[0]);
                    row.selected_items = params[1];
                    return { rowCount: 1 };
                }
                return { rows: [] };
            },
        },
    );
    assert.equal(remapped, 1);
    assert.deepEqual(shareTable.get(created.share.id).selected_items, [
        'preview/2026/trip/2.webp',
        'preview/2026/trip/video_1.webp',
    ]);

    // pruneShareSelectedItems uses ARRAY[]::text[] fallback (NEVER NULL!)
    let pruneSql = '';
    const prunedCount = await pruneShareSelectedItems(
        ['preview/2026/trip/2.webp'],
        {
            ensureSchema: async () => {},
            query: async (sql) => {
                pruneSql = sql;
                return { rowCount: 1 };
            },
        },
    );
    assert.equal(prunedCount, 1);
    assert.match(pruneSql, /ARRAY\[\]::text\[\]/);
});

test('galleryReorderJobProcessor remaps share_links.selected_items on reorder', async () => {
    const objects = new Map([
        ['preview/2026/trip/1.webp', { etag: 'e1', size: 100, uid: 'u1' }],
        ['preview/2026/trip/2.webp', { etag: 'e2', size: 120, uid: 'u2' }],
    ]);
    const remappedCalls = [];

    await processGalleryReorderJob(
        {
            folderPath: '2026/trip',
            jobId: 're-share-1',
            statusKey: 'processing/reorder/2026/trip/re-share-1.json',
            moves: [
                {
                    sourceKey: 'preview/2026/trip/1.webp',
                    targetKey: 'preview/2026/trip/2.webp',
                    hash: 'e1',
                    size: 100,
                    uid: 'u1',
                },
                {
                    sourceKey: 'preview/2026/trip/2.webp',
                    targetKey: 'preview/2026/trip/1.webp',
                    hash: 'e2',
                    size: 120,
                    uid: 'u2',
                },
            ],
        },
        {
            deps: {
                headObjectMeta: async (key) => {
                    const obj = objects.get(key);
                    return obj ? { exists: true, ...obj } : { exists: false };
                },
                copyObjectInS3: async (src, dst) => {
                    const obj = objects.get(src);
                    objects.set(dst, { ...obj });
                    return { ...obj, multipart: false };
                },
                deleteFromS3: async (k) => objects.delete(k),
                uploadToS3: async () => ({ ETag: '"s"' }),
                renameMediaMetadataKeys: async () => {},
                remapShareSelectedItems: async (folder, moves) => {
                    remappedCalls.push({ folder, moves });
                    return 1;
                },
                syncCardByPath: async () => {},
                maxAttempts: 1,
                retryDelayMs: 1,
            },
        },
    );

    assert.equal(remappedCalls.length, 1);
    assert.equal(remappedCalls[0].folder, '2026/trip');
    assert.equal(remappedCalls[0].moves.length, 2);
});

test('Guest /api/share enforces selected_items whitelist (uniform 404 oracle), viewGrant max_views=1 protection (blocks Bypass A & Bypass B), type=photo + photoTotal, and hides uploaderName/uploadedAt', async () => {
    const token = generateShareToken();
    const otherToken = generateShareToken();
    const emptyWhitelistToken = generateShareToken();
    const nowMs = Date.UTC(2026, 6, 1, 12, 0, 0);
    const state = {
        viewsCount: 0,
        maxViews: 1,
        selectedItems: [
            'preview/2026/trip/1.webp',
            'preview/2026/trip/video_3.webp',
        ],
    };

    // Unit checks on issueShareViewGrant / verifyShareViewGrant
    const shortExpiringGrant = issueShareViewGrant(
        token,
        { expiresAt: new Date(nowMs + 120_000).toISOString() },
        { nowMs, secret: 'unit-test-secret' },
    );
    assert.equal(
        verifyShareViewGrant(shortExpiringGrant, token, {
            nowMs: nowMs + 60_000,
            secret: 'unit-test-secret',
        }),
        true,
    );
    assert.equal(
        verifyShareViewGrant(shortExpiringGrant, token, {
            nowMs: nowMs + 125_000,
            secret: 'unit-test-secret',
        }),
        false,
        'Expired viewGrant MUST be rejected',
    );
    assert.equal(
        verifyShareViewGrant(shortExpiringGrant, otherToken, {
            nowMs: nowMs + 10_000,
            secret: 'unit-test-secret',
        }),
        false,
        'viewGrant bound to another share token MUST be rejected',
    );
    const tamperedGrant = `${shortExpiringGrant.slice(0, -1)}${shortExpiringGrant.endsWith('0') ? '1' : '0'}`;
    assert.equal(
        verifyShareViewGrant(tamperedGrant, token, {
            nowMs: nowMs + 10_000,
            secret: 'unit-test-secret',
        }),
        false,
        'Tampered HMAC signature MUST be rejected',
    );

    const app = express();
    app.use(
        '/api/share',
        createShareRouter({
            now: () => nowMs,
            resolveActiveShareByToken: async (
                tok,
                { incrementViews, requireRemainingViews = false },
            ) => {
                if (tok === emptyWhitelistToken) {
                    return {
                        id: 'empty-1',
                        folderPath: '2026/trip',
                        allowDownload: true,
                        expiresAt: '2099-01-01T00:00:00.000Z',
                        cardTitle: 'Trip',
                        cardYear: 2026,
                        viewsCount: 0,
                        maxViews: null,
                        selectedItems: [],
                        selectedCount: 0,
                    };
                }
                if (tok !== token) {
                    return null;
                }
                if (incrementViews) {
                    if (state.viewsCount >= state.maxViews) {
                        return null;
                    }
                    state.viewsCount += 1;
                } else if (requireRemainingViews) {
                    if (state.viewsCount >= state.maxViews) {
                        return null;
                    }
                } else if (state.viewsCount > state.maxViews) {
                    return null;
                }
                return {
                    id: 'sel-1',
                    folderPath: '2026/trip',
                    allowDownload: true,
                    expiresAt: '2099-01-01T00:00:00.000Z',
                    cardTitle: 'Trip',
                    cardYear: 2026,
                    viewsCount: state.viewsCount,
                    maxViews: state.maxViews,
                    selectedItems: state.selectedItems,
                    selectedCount: state.selectedItems.length,
                };
            },
            getFolderPreviews: async () => [
                { key: 'preview/2026/trip/1.webp', etag: 'e1', size: 100 },
                // Unselected photo — MUST NOT leak anywhere!
                { key: 'preview/2026/trip/2.webp', etag: 'e2', size: 100 },
                {
                    key: 'preview/2026/trip/video_3.webp',
                    etag: 'e3',
                    size: 200,
                },
                {
                    key: 'preview/2026/trip/delete_4__deleteCreated_20260101.webp',
                    etag: 'e4',
                    size: 100,
                },
            ],
            getMediaMetadataForPreviews: async () =>
                new Map([
                    [
                        'preview/2026/trip/1.webp',
                        {
                            width: 400,
                            height: 300,
                            durationSec: null,
                            takenAt: '2026-06-01T10:00:00.000Z',
                            cameraModel: 'Sony A7',
                            fileSize: 2_000_000,
                            uploadedAt: '2026-06-02T12:00:00.000Z',
                            uploaderName: 'secret_family_member',
                        },
                    ],
                    [
                        'preview/2026/trip/video_3.webp',
                        {
                            width: 400,
                            height: 225,
                            durationSec: 18,
                            takenAt: '2026-06-01T12:00:00.000Z',
                            cameraModel: null,
                            fileSize: 25_000_000,
                            uploadedAt: '2026-06-02T12:00:00.000Z',
                            uploaderName: 'secret_family_member',
                        },
                    ],
                ]),
            getMediaEntry: async (_folder, base) => {
                if (base === '1') {
                    return {
                        e: 'e1',
                        o: 'original_photo/2026/trip/1.jpg',
                        s: [1280, 1920],
                    };
                }
                if (base === '2') {
                    return {
                        e: 'e2',
                        o: 'original_photo/2026/trip/2.jpg',
                        s: [1280],
                    };
                }
                if (base === 'video_3') {
                    return {
                        e: 'e3',
                        o: 'original_video/2026/trip/3.mov',
                        v: [1080],
                    };
                }
                return null;
            },
            getSignedUrlForKey: async (key) => `https://s3.example/${key}`,
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        // 0. Bypass B (0-view extraction BEFORE first visit): ?type=photo, ?type=video, ?offset=1, /media, /download without grant -> 404!
        for (const bypassUrl of [
            `${baseUrl}/api/share/${token}?type=photo`,
            `${baseUrl}/api/share/${token}?type=video`,
            `${baseUrl}/api/share/${token}?offset=1`,
            `${baseUrl}/api/share/${token}/media?key=${encodeURIComponent('preview/2026/trip/1.webp')}`,
            `${baseUrl}/api/share/${token}/download?key=${encodeURIComponent('preview/2026/trip/1.webp')}`,
        ]) {
            const bypassRes = await fetch(bypassUrl, { redirect: 'manual' });
            assert.equal(
                bypassRes.status,
                404,
                `0-view bypass without grant MUST return 404: ${bypassUrl}`,
            );
        }
        assert.equal(state.viewsCount, 0);

        // HEAD before exhaustion still succeeds (views_count 0 < 1)
        const headBefore = await fetch(`${baseUrl}/api/share/${token}`, {
            method: 'HEAD',
        });
        assert.equal(headBefore.status, 200);
        assert.equal(state.viewsCount, 0);

        // 1. First visit succeeds, increments viewsCount 0 -> 1, returns viewGrant, enforces whitelist & photoTotal
        const v1 = await fetch(`${baseUrl}/api/share/${token}`);
        assert.equal(v1.status, 200);
        const body1 = await v1.json();
        assert.equal(body1.viewsCount, 1);
        assert.equal(body1.maxViews, 1);
        assert.equal(body1.selectedCount, 2);
        assert.equal(body1.allTotal, 2);
        assert.equal(body1.photoTotal, 1);
        assert.equal(body1.videoTotal, 1);
        assert.equal(body1.total, 2);
        assert.equal(typeof body1.viewGrant, 'string');
        assert.ok(body1.viewGrant.length > 64);
        const grant = body1.viewGrant;
        assert.deepEqual(
            body1.items.map((i) => i.key),
            ['preview/2026/trip/1.webp', 'preview/2026/trip/video_3.webp'],
        );
        // Never leaks uploaderName or uploadedAt
        assert.equal('uploaderName' in body1.items[0], false);
        assert.equal('uploadedAt' in body1.items[0], false);

        // 1b. Reloading GET /:token WITH valid viewGrant does NOT double-increment and returns grant
        const reloadWithGrant = await fetch(`${baseUrl}/api/share/${token}`, {
            headers: { 'X-Share-Grant': grant },
        });
        assert.equal(reloadWithGrant.status, 200);
        const reloadBody = await reloadWithGrant.json();
        assert.equal(state.viewsCount, 1);
        assert.equal(reloadBody.viewGrant, grant);

        // 2. ?type=photo, ?type=video, ?offset=1, HEAD work WITH valid viewGrant in same max_views=1 session
        const photoOnly = await fetch(
            `${baseUrl}/api/share/${token}?type=photo`,
            { headers: { 'X-Share-Grant': grant } },
        );
        assert.equal(photoOnly.status, 200);
        const photoBody = await photoOnly.json();
        assert.equal(state.viewsCount, 1);
        assert.equal(photoBody.total, 1);
        assert.equal(photoBody.photoTotal, 1);
        assert.equal(photoBody.videoTotal, 1);
        assert.equal(photoBody.items[0].key, 'preview/2026/trip/1.webp');

        const page2WithGrant = await fetch(
            `${baseUrl}/api/share/${token}?limit=1&offset=1`,
            { headers: { 'X-Share-Grant': grant } },
        );
        assert.equal(page2WithGrant.status, 200);

        const headWithGrant = await fetch(`${baseUrl}/api/share/${token}`, {
            method: 'HEAD',
            headers: { 'X-Share-Grant': grant },
        });
        assert.equal(headWithGrant.status, 200);

        // 3. Whitelisted /media succeeds WITH X-Share-Grant header with rich metadata & ZERO uploaderName/uploadedAt
        const mediaOk = await fetch(
            `${baseUrl}/api/share/${token}/media?key=${encodeURIComponent('preview/2026/trip/1.webp')}`,
            { headers: { 'X-Share-Grant': grant } },
        );
        assert.equal(mediaOk.status, 200);
        const mediaBody = await mediaOk.json();
        assert.equal(mediaBody.mediaType, 'photo');
        assert.equal(mediaBody.originalFormat, 'JPEG');
        assert.equal(mediaBody.originalInlineViewable, true);
        assert.equal(mediaBody.width, 400);
        assert.equal(mediaBody.height, 300);
        assert.equal(mediaBody.fileSize, 2_000_000);
        assert.equal(mediaBody.cameraModel, 'Sony A7');
        assert.equal('uploaderName' in mediaBody, false);
        assert.equal('uploadedAt' in mediaBody, false);

        // 4. Whitelisted /download succeeds WITH ?grant= query parameter
        const dlOk = await fetch(
            `${baseUrl}/api/share/${token}/download?key=${encodeURIComponent('preview/2026/trip/1.webp')}&grant=${encodeURIComponent(grant)}`,
            { redirect: 'manual' },
        );
        assert.equal(dlOk.status, 302);

        // 5. Non-whitelisted existing photo (2.webp) returns UNIFORM 404 on BOTH /media and /download even WITH grant (zero oracle!)
        const unsharedMedia = await fetch(
            `${baseUrl}/api/share/${token}/media?key=${encodeURIComponent('preview/2026/trip/2.webp')}`,
            { headers: { 'X-Share-Grant': grant } },
        );
        const nonexistentMedia = await fetch(
            `${baseUrl}/api/share/${token}/media?key=${encodeURIComponent('preview/2026/trip/999.webp')}`,
            { headers: { 'X-Share-Grant': grant } },
        );
        assert.equal(unsharedMedia.status, 404);
        assert.equal(nonexistentMedia.status, 404);
        assert.deepEqual(
            await unsharedMedia.json(),
            await nonexistentMedia.json(),
        );

        const unsharedDl = await fetch(
            `${baseUrl}/api/share/${token}/download?key=${encodeURIComponent('preview/2026/trip/2.webp')}&grant=${encodeURIComponent(grant)}`,
            { redirect: 'manual' },
        );
        assert.equal(unsharedDl.status, 404);

        // 6. Bypass A (2nd visitor after max_views=1 exhausted, WITHOUT grant): ALL routes including filters, offset, media, download, HEAD -> 404!
        for (const [method, url] of [
            ['GET', `${baseUrl}/api/share/${token}`],
            ['HEAD', `${baseUrl}/api/share/${token}`],
            ['GET', `${baseUrl}/api/share/${token}?type=photo`],
            ['GET', `${baseUrl}/api/share/${token}?type=video`],
            ['GET', `${baseUrl}/api/share/${token}?offset=1`],
            [
                'GET',
                `${baseUrl}/api/share/${token}/media?key=${encodeURIComponent('preview/2026/trip/1.webp')}`,
            ],
            [
                'GET',
                `${baseUrl}/api/share/${token}/download?key=${encodeURIComponent('preview/2026/trip/1.webp')}`,
            ],
        ]) {
            const r = await fetch(url, { method, redirect: 'manual' });
            assert.equal(
                r.status,
                404,
                `2nd visitor without grant MUST get 404 on ${method} ${url}`,
            );
        }

        // Wrong-token grant is also rejected with 404
        const foreignGrant = issueShareViewGrant(
            otherToken,
            { expiresAt: '2099-01-01T00:00:00.000Z' },
            { nowMs },
        );
        const foreignRes = await fetch(
            `${baseUrl}/api/share/${token}?type=photo`,
            { headers: { 'X-Share-Grant': foreignGrant } },
        );
        assert.equal(foreignRes.status, 404);

        // 7. Empty whitelist [] returns 0 items (never falls back to whole album!)
        const emptyRes = await fetch(
            `${baseUrl}/api/share/${emptyWhitelistToken}`,
        );
        assert.equal(emptyRes.status, 200);
        const emptyBody = await emptyRes.json();
        assert.equal(emptyBody.items.length, 0);
        assert.equal(emptyBody.allTotal, 0);
        assert.equal(emptyBody.photoTotal, 0);
        assert.equal(emptyBody.videoTotal, 0);
    });
});

test('Audit #268/#271 regressions: remapShareSelectedItems drops soft-delete+reorder slot collisions (never NULL) & auto-sweeper prunes canonical keys', async () => {
    // 1. Soft-delete + reorder slot-collision:
    // Share A selected [1.webp, 3.webp]; Share B selected ONLY [1.webp].
    // 1.webp was soft-deleted (not in moves). Reorder moves 2.webp -> 1.webp and 3.webp -> 2.webp.
    // 1.webp MUST be dropped from BOTH shares (never exposing unselected photo #2!),
    // Share A becomes [2.webp], Share B becomes [] (empty array, NEVER null!).
    const shares = new Map([
        [
            'share-a',
            {
                id: 'share-a',
                folder_path: '2026/trip',
                selected_items: [
                    'preview/2026/trip/1.webp',
                    'preview/2026/trip/3.webp',
                ],
            },
        ],
        [
            'share-b',
            {
                id: 'share-b',
                folder_path: '2026/trip',
                selected_items: ['preview/2026/trip/1.webp'],
            },
        ],
    ]);

    const updatedCount = await remapShareSelectedItems(
        '2026/trip',
        [
            {
                sourceKey: 'preview/2026/trip/2.webp',
                targetKey: 'preview/2026/trip/1.webp',
            },
            {
                sourceKey: 'preview/2026/trip/3.webp',
                targetKey: 'preview/2026/trip/2.webp',
            },
        ],
        {
            ensureSchema: async () => {},
            query: async (sql, params) => {
                if (sql.includes('SELECT id, selected_items')) {
                    return { rows: [...shares.values()] };
                }
                if (sql.includes('UPDATE public.share_links')) {
                    shares.get(params[0]).selected_items = params[1];
                    return { rowCount: 1 };
                }
                return { rows: [] };
            },
        },
    );

    assert.equal(updatedCount, 2);
    assert.deepEqual(shares.get('share-a').selected_items, [
        'preview/2026/trip/2.webp',
    ]);
    assert.deepEqual(shares.get('share-b').selected_items, []);
    assert.notEqual(shares.get('share-b').selected_items, null);

    // 2. Auto-sweeper (sweepExpiredSoftDeletedMedia) prunes canonical originalPreviewKey when slot is empty,
    // and preserves canonical key when an active object occupies that slot!
    const now = new Date(Date.UTC(2026, 7, 1));
    const expired1 = 'delete_1__deleteCreated_20260101';
    const expired2 = 'delete_2__deleteCreated_20260101';
    const prunedKeys = [];

    const sweepRes = await sweepExpiredSoftDeletedMedia(now, {
        getFoldersWithActiveJobs: async () => new Set(),
        acquireFolderSweepLock: async () => ({
            acquired: true,
            id: 'lock-1',
            lockToken: 'tok-1',
        }),
        releaseFolderSweepLock: async () => {},
        listObjects: async (prefix) => {
            if (prefix === 'preview/') {
                return {
                    Contents: [
                        { Key: `preview/2026/trip/${expired1}.webp` },
                        { Key: `preview/2026/trip/${expired2}.webp` },
                    ],
                    IsTruncated: false,
                };
            }
            if (prefix === 'preview/2026/trip/') {
                return {
                    Contents: [
                        { Key: `preview/2026/trip/${expired1}.webp` },
                        { Key: `preview/2026/trip/${expired2}.webp` },
                        // Slot 2.webp is currently occupied by an ACTIVE file -> MUST NOT prune preview/2026/trip/2.webp!
                        { Key: 'preview/2026/trip/2.webp' },
                    ],
                    IsTruncated: false,
                };
            }
            return { Contents: [], IsTruncated: false };
        },
        deleteFromS3: async () => {},
        deleteMediaMetadataKeys: async () => 2,
        pruneShareSelectedItems: async (keys) => {
            prunedKeys.push(...keys);
            return 1;
        },
        syncCardByPath: async () => {},
    });

    assert.equal(sweepRes.deletedKeys, 2);
    assert.ok(prunedKeys.includes(`preview/2026/trip/${expired1}.webp`));
    assert.ok(prunedKeys.includes('preview/2026/trip/1.webp'));
    assert.ok(prunedKeys.includes(`preview/2026/trip/${expired2}.webp`));
    assert.equal(
        prunedKeys.includes('preview/2026/trip/2.webp'),
        false,
        'Occupied active preview/2026/trip/2.webp MUST NOT be pruned from shares',
    );
});

// =========================================================================
// 3. Photo-only Filter & Rich Media Metadata (Authenticated Routes + Workers)
// =========================================================================

test('GET /api/gallery/previews supports ?type=photo + photoTotal and logs "Открыл папку" ONLY on type=all', async () => {
    const auditActions = [];
    const app = express();
    app.use((req, _res, next) => {
        req.session = {
            user: { id: 7, username: 'olga', role: 'user' },
        };
        next();
    });
    app.use(
        '/api/gallery',
        createGalleryRouter({
            lookupActiveCard: async () => ({
                id: 1,
                path: '2026/trip',
                title: 'Trip',
            }),
            getFolderPreviews: async () => [
                { key: 'preview/2026/trip/1.webp', etag: 'e1', size: 10 },
                {
                    key: 'preview/2026/trip/video_2.webp',
                    etag: 'e2',
                    size: 20,
                },
                { key: 'preview/2026/trip/3.webp', etag: 'e3', size: 10 },
            ],
            getMediaMetadataForPreviews: async () =>
                new Map([
                    [
                        'preview/2026/trip/1.webp',
                        {
                            width: 400,
                            height: 300,
                            uploadedAt: '2026-06-01T10:00:00.000Z',
                            uploaderName: 'olga',
                        },
                    ],
                ]),
            getStableSignedUrl: async (k) => `https://s3.example/${k}`,
            markAlbumViewed: async () => true,
            logAction: (_req, action) => auditActions.push(action),
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        // ?type=photo returns only photos, reports photoTotal=2, videoTotal=1, allTotal=3, skips "Открыл папку"
        const photoRes = await (
            await fetch(
                `${baseUrl}/api/gallery/previews?prefix=2026/trip/&type=photo`,
            )
        ).json();
        assert.equal(photoRes.total, 2);
        assert.equal(photoRes.photoTotal, 2);
        assert.equal(photoRes.videoTotal, 1);
        assert.equal(photoRes.allTotal, 3);
        assert.deepEqual(
            photoRes.items.map((i) => i.key),
            ['preview/2026/trip/1.webp', 'preview/2026/trip/3.webp'],
        );
        assert.equal(photoRes.items[0].mediaType, 'photo');
        assert.equal(photoRes.items[0].uploaderName, 'olga');
        assert.equal(photoRes.items[0].uploadedAt, '2026-06-01T10:00:00.000Z');
        assert.equal(auditActions.includes('Открыл папку'), false);

        // ?type=all logs "Открыл папку"
        const allRes = await (
            await fetch(`${baseUrl}/api/gallery/previews?prefix=2026/trip/`)
        ).json();
        assert.equal(allRes.photoTotal, 2);
        assert.equal(allRes.videoTotal, 1);
        assert.equal(auditActions.includes('Открыл папку'), true);
    });
});

test('Rich media metadata: format labels, inline-viewable check, epoch uploadedAt=null, uploaderName on auth routes & worker propagation', async () => {
    assert.equal(formatOriginalFormat('original_photo/2026/a/1.jpg'), 'JPEG');
    assert.equal(formatOriginalFormat('original_photo/2026/a/1.HEIC'), 'HEIC');
    assert.equal(formatOriginalFormat('original_photo/2026/a/1.webp'), 'WebP');
    assert.equal(formatOriginalFormat('original_video/2026/a/1.mov'), 'MOV');
    assert.equal(isInlineViewableImageKey('original_photo/2026/a/1.jpg'), true);
    assert.equal(
        isInlineViewableImageKey('original_photo/2026/a/1.avif'),
        true,
    );
    assert.equal(
        isInlineViewableImageKey('original_photo/2026/a/1.heic'),
        false,
    );
    assert.equal(
        isInlineViewableImageKey('original_photo/2026/a/1.dng'),
        false,
    );
    assert.equal(normalizeUploadedAt('1970-01-01T00:00:00.000Z'), null);
    assert.equal(
        normalizeUploadedAt('2026-06-01T12:00:00.000Z'),
        '2026-06-01T12:00:00.000Z',
    );

    // mediaDimensions: saveDimensions stores uploader_user_id, renameMediaMetadataKeys preserves it, getMediaMetadataForPreviews joins users.username
    const metaStore = new Map();
    const users = new Map([[42, 'ivan']]);
    const mockQuery = async (sql, params = []) => {
        const norm = sql.replace(/\s+/g, ' ').trim();
        if (norm.startsWith('INSERT INTO public.media_dimensions')) {
            return { rows: [], rowCount: 1 };
        }
        if (norm.startsWith('INSERT INTO public.media_metadata')) {
            const hasExplicitCreated = norm.includes(
                'created_at, uploader_user_id',
            );
            metaStore.set(params[0], {
                preview_key: params[0],
                folder_path: params[1],
                etag: params[2],
                duration_sec: params[3],
                taken_at: params[4],
                camera_model: params[5],
                file_size: params[6],
                content_hash: params[7],
                created_at: hasExplicitCreated
                    ? params[8]
                    : '2026-06-10T09:00:00.000Z',
                uploader_user_id: hasExplicitCreated ? params[9] : params[8],
            });
            return { rows: [], rowCount: 1 };
        }
        if (norm.startsWith('SELECT preview_key, folder_path')) {
            return {
                rows: params[0].map((k) => metaStore.get(k)).filter(Boolean),
            };
        }
        if (norm.startsWith('DELETE FROM public.media_metadata')) {
            params[0].forEach((k) => metaStore.delete(k));
            return { rows: [], rowCount: params[0].length };
        }
        if (norm.startsWith('SELECT preview_key, etag, duration_sec')) {
            const joinUsers = norm.includes('LEFT JOIN public.users');
            return {
                rows: params[0]
                    .map((k) => metaStore.get(k))
                    .filter(Boolean)
                    .map((r) => ({
                        ...r,
                        ...(joinUsers
                            ? {
                                  uploader_name:
                                      users.get(r.uploader_user_id) || null,
                              }
                            : {}),
                    })),
            };
        }
        if (norm.startsWith('SELECT etag, width, height')) {
            return {
                rows: [{ etag: 'e1', width: 400, height: 300 }],
            };
        }
        return { rows: [] };
    };

    await saveDimensions(
        'e1',
        400,
        300,
        {
            previewKey: 'preview/2026/trip/1.webp',
            folderPath: '2026/trip',
            fileSize: 123456,
            uploaderUserId: '42',
        },
        { query: mockQuery, ensureTable: async () => {} },
    );
    assert.equal(
        metaStore.get('preview/2026/trip/1.webp').uploader_user_id,
        42,
    );

    // Rename preserves uploader_user_id
    await renameMediaMetadataKeys(
        [
            {
                sourceKey: 'preview/2026/trip/1.webp',
                targetKey: 'preview/2026/trip/9.webp',
            },
        ],
        { ensureTable: async () => {}, client: { query: mockQuery } },
    );
    assert.equal(
        metaStore.get('preview/2026/trip/9.webp').uploader_user_id,
        42,
    );

    // Auth read joins users.username; guest read (includeUploader: false) omits it
    const authMeta = await getMediaMetadataForPreviews(
        [{ key: 'preview/2026/trip/9.webp', etag: 'e1' }],
        {
            query: mockQuery,
            ensureTable: async () => {},
            includeUploader: true,
        },
    );
    assert.equal(authMeta.get('preview/2026/trip/9.webp').uploaderName, 'ivan');
    assert.equal(
        authMeta.get('preview/2026/trip/9.webp').uploadedAt,
        '2026-06-10T09:00:00.000Z',
    );

    const guestMeta = await getMediaMetadataForPreviews(
        [{ key: 'preview/2026/trip/9.webp', etag: 'e1' }],
        {
            query: mockQuery,
            ensureTable: async () => {},
            includeUploader: false,
        },
    );
    assert.equal(
        'uploaderName' in guestMeta.get('preview/2026/trip/9.webp'),
        false,
    );

    // Auth endpoints /original, /media, /originals, /media-batch return enriched metadata
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.session = { user: { id: 42, username: 'ivan', role: 'user' } };
        next();
    });
    app.use(
        '/api/gallery',
        createGalleryRouter({
            lookupActiveCard: async () => ({ id: 1, path: '2026/trip' }),
            getMediaEntry: async (_folder, base) =>
                base === '1'
                    ? {
                          e: 'e1',
                          o: 'original_photo/2026/trip/1.heic',
                          s: [1280, 2560],
                      }
                    : base === '2'
                      ? {
                            e: 'e2',
                            o: 'original_photo/2026/trip/2.jpg',
                            s: [1280],
                        }
                      : null,
            getMediaIndexEntriesBatch: async () => ({
                built: true,
                entries: new Map([
                    [
                        '1',
                        {
                            e: 'e1',
                            o: 'original_photo/2026/trip/1.heic',
                            s: [1280, 2560],
                        },
                    ],
                    [
                        '2',
                        {
                            e: 'e2',
                            o: 'original_photo/2026/trip/2.jpg',
                            s: [1280],
                        },
                    ],
                ]),
            }),
            getMediaMetadataForPreviews: async () =>
                new Map([
                    [
                        'preview/2026/trip/1.webp',
                        {
                            width: 400,
                            height: 300,
                            fileSize: 5_000_000,
                            takenAt: '2026-06-01T08:00:00.000Z',
                            cameraModel: 'iPhone 16 Pro',
                            uploadedAt: '2026-06-02T09:00:00.000Z',
                            uploaderName: 'ivan',
                        },
                    ],
                    [
                        'preview/2026/trip/2.webp',
                        {
                            width: 400,
                            height: 267,
                            fileSize: 1_500_000,
                            uploadedAt: null,
                            uploaderName: null,
                        },
                    ],
                ]),
            getStableSignedUrl: async (k) => `https://s3.example/${k}`,
            getSignedUrlForKey: async (k) => `https://s3.example/orig/${k}`,
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        const single = await (
            await fetch(
                `${baseUrl}/api/gallery/media?key=${encodeURIComponent('preview/2026/trip/1.webp')}`,
            )
        ).json();
        assert.equal(single.mediaType, 'photo');
        assert.equal(single.originalFormat, 'HEIC');
        assert.equal(single.originalInlineViewable, false);
        assert.equal(single.uploaderName, 'ivan');
        assert.equal(single.uploadedAt, '2026-06-02T09:00:00.000Z');
        assert.equal(single.fileSize, 5_000_000);
        assert.equal(single.cameraModel, 'iPhone 16 Pro');

        const batch = await (
            await fetch(`${baseUrl}/api/gallery/media-batch`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    keys: [
                        'preview/2026/trip/1.webp',
                        'preview/2026/trip/2.webp',
                    ],
                }),
            })
        ).json();
        assert.equal(batch.status, 'success');
        assert.equal(
            batch.items['preview/2026/trip/1.webp'].originalInlineViewable,
            false,
        );
        assert.equal(
            batch.items['preview/2026/trip/2.webp'].originalFormat,
            'JPEG',
        );
        assert.equal(
            batch.items['preview/2026/trip/2.webp'].originalInlineViewable,
            true,
        );
        assert.equal(batch.items['preview/2026/trip/2.webp'].uploadedAt, null);
    });

    // photoJobProcessor & videoJobProcessor propagate uploaderUserId into saveDimensions
    const savedPhotoMeta = [];
    const tinyPng = await sharp({
        create: {
            width: 32,
            height: 24,
            channels: 3,
            background: { r: 20, g: 30, b: 40 },
        },
    })
        .png()
        .toBuffer();

    await processPhotoJob(
        {
            jobType: 'photo-upload',
            folderPath: '2026/trip',
            baseName: '100',
            sourceKey: 'original_photo/2026/trip/100.png',
            originalKey: 'original_photo/2026/trip/100.png',
            statusKey: 'processing/2026/trip/100.json',
            stripGps: false,
            uploaderUserId: '77',
            uploaderName: 'anna',
        },
        {
            deps: {
                getObjectBufferFromS3: async () => tinyPng,
                uploadToS3: async () => ({ ETag: '"e-photo-100"' }),
                deleteFromS3: async () => {},
                setJobProgress: async () => {},
                saveDimensions: async (_etag, _w, _h, meta) =>
                    savedPhotoMeta.push(meta),
                syncCardByPath: async () => {},
                enqueueAlbumUploadNotification: async () => {},
            },
        },
    );
    assert.equal(savedPhotoMeta.length, 1);
    assert.equal(savedPhotoMeta[0].uploaderUserId, '77');

    const savedVideoMeta = [];
    const sampleCover = await sharp({
        create: {
            width: 64,
            height: 36,
            channels: 3,
            background: { r: 50, g: 50, b: 50 },
        },
    })
        .webp()
        .toBuffer();
    await processVideoJob(
        {
            folderPath: '2026/trip',
            baseName: 'video_101',
            bareName: '101',
            origExt: '.mp4',
            sourceKey: 'original_video/2026/trip/101.mp4',
            originalVideoKey: 'original_video/2026/trip/101.mp4',
            coverSourceKey: 'processing/cover/2026/trip/video_101.webp',
            statusKey: 'processing/2026/trip/video_101.json',
            stripGps: false,
            uploaderUserId: '88',
            uploaderName: 'boris',
        },
        {
            deps: {
                headObjectMeta: async () => ({
                    exists: true,
                    size: 1024,
                    uid: 'uid-101',
                }),
                checkTmpDiskSpace: async () => ({ ok: true }),
                downloadS3ToFile: async (_key, dest) => {
                    await fs.writeFile(dest, Buffer.alloc(1024, 1));
                    return { size: 1024, etag: 'e-src' };
                },
                probeAndValidateVideo: async () => ({
                    demuxer: 'mov',
                    containerFamily: 'isobmff',
                    videoCodec: 'h264',
                    audioCodec: 'aac',
                    hasAudio: true,
                    audioChannels: 2,
                    audioSampleRate: 48000,
                    audioBitrate: 128000,
                    pixFmt: 'yuv420p',
                    isHdrOr10Bit: false,
                    profile: 'high',
                    level: 40,
                    sar: '1:1',
                    fps: 30,
                    videoBitrate: 4_000_000,
                    width: 1280,
                    height: 720,
                    displayWidth: 1280,
                    displayHeight: 720,
                    rotation: 0,
                    rotationSource: 'none',
                    duration: 12,
                    hasLocationMetadata: false,
                    hasExtraStreams: false,
                    attachedPicCount: 0,
                    nonAvStreamCount: 0,
                }),
                remuxWebVideoRendition: async (_src, dst) => {
                    await fs.writeFile(dst, Buffer.alloc(512, 2));
                },
                uploadFileToS3Multipart: async () => ({ etag: 'e-vid' }),
                getObjectBufferFromS3: async () => sampleCover,
                uploadToS3: async () => ({ ETag: '"e-vid-prev"' }),
                deleteFromS3: async () => {},
                saveDimensions: async (_etag, _w, _h, meta) =>
                    savedVideoMeta.push(meta),
                syncCardByPath: async () => {},
                enqueueAlbumUploadNotification: async () => {},
                setJobProgress: async () => {},
            },
        },
    );
    assert.equal(savedVideoMeta.length, 1);
    assert.equal(savedVideoMeta[0].uploaderUserId, '88');

    // handleMediaUploadRequest logs uploadedPhotos & uploadedVideos in audit_log.meta
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ux-up-meta-'));
    const jpgPath = path.join(tmpDir, 'ok.jpg');
    const tinyJpg = Buffer.from([
        0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
        0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
    ]);
    await fs.writeFile(jpgPath, tinyJpg);
    const auditLogs = [];
    const resMock = makeResMock();
    await handleMediaUploadRequest(
        {
            body: { path: '2026/trip' },
            session: { user: { id: 42, username: 'ivan', role: 'editor' } },
            files: {
                image: [
                    {
                        originalname: 'ok.jpg',
                        mimetype: 'image/jpeg',
                        path: jpgPath,
                        size: tinyJpg.length,
                    },
                ],
            },
            _uploadTempDir: tmpDir,
        },
        resMock,
        {
            deps: {
                logAction: (_req, action, _d, opts) =>
                    auditLogs.push({ action, opts }),
                getCardByPath: async () => ({ id: 1, path: '2026/trip' }),
                uploadToS3: async () => ({ ETag: '"ok"' }),
                uploadFileToS3: async () => ({ ETag: '"ok"' }),
                setJobProgress: async () => {},
                publishPhotoJob: async () => {},
                stripGpsOnUpload: false,
            },
        },
    );
    const summaryLog = auditLogs.find((e) => e.action === 'Загрузка файлов');
    assert.equal(summaryLog?.opts?.meta?.uploadedPhotos, 1);
    assert.equal(summaryLog?.opts?.meta?.uploadedVideos, 0);
});

// =========================================================================
// 4. Drag-Drop Batch Album Reorder (cardsStore & galleryEdit)
// =========================================================================

test('reorderCards locks advisory 732910461, validates complete unique IDs, and assigns descending sort_order N..1', async () => {
    const cards = new Map([
        [
            10,
            {
                id: 10,
                path: '2024/a',
                year: 2024,
                title: 'A',
                image_count: 5,
                video_count: 1,
                sort_order: 1,
            },
        ],
        [
            20,
            {
                id: 20,
                path: '2025/b',
                year: 2025,
                title: 'B',
                image_count: 8,
                video_count: 0,
                sort_order: 2,
            },
        ],
        [
            30,
            {
                id: 30,
                path: '2026/c',
                year: 2026,
                title: 'C',
                image_count: 3,
                video_count: 2,
                sort_order: 3,
            },
        ],
    ]);
    const lockKeys = [];
    const fakeClient = {
        async query(sql, params = []) {
            if (sql.includes('pg_advisory_xact_lock')) {
                lockKeys.push(params[0]);
                return { rows: [] };
            }
            if (sql.startsWith('SELECT id FROM cards')) {
                return {
                    rows: [...cards.values()].map((c) => ({ id: c.id })),
                };
            }
            if (sql.includes('UPDATE cards AS c')) {
                const [ids, total] = params;
                ids.forEach((id, idx) => {
                    cards.get(id).sort_order = total - idx;
                });
                return { rowCount: ids.length };
            }
            if (sql.includes('ORDER BY sort_order DESC')) {
                return {
                    rows: [...cards.values()].sort(
                        (a, b) => b.sort_order - a.sort_order,
                    ),
                };
            }
            return { rows: [] };
        },
    };

    // Valid batch reorder: [20, 30, 10] -> sort_order 3, 2, 1
    const result = await reorderCards([20, 30, 10], { client: fakeClient });
    assert.deepEqual(lockKeys, [732910461]);
    assert.deepEqual(
        result.map((c) => ({ id: c.id, sortOrder: c.sortOrder })),
        [
            { id: 20, sortOrder: 3 },
            { id: 30, sortOrder: 2 },
            { id: 10, sortOrder: 1 },
        ],
    );

    // Reject missing card ID, duplicate ID, unknown ID, empty array
    await assert.rejects(
        () => reorderCards([20, 30], { client: fakeClient }),
        /every existing card id/,
    );
    await assert.rejects(
        () => reorderCards([20, 20, 10], { client: fakeClient }),
        /duplicate card id/,
    );
    await assert.rejects(
        () => reorderCards([20, 30, 999], { client: fakeClient }),
        /every existing card id/,
    );
    await assert.rejects(
        () => reorderCards([], { client: fakeClient }),
        /non-empty/,
    );

    // Static route order check: /cards-admin/reorder MUST be registered before /cards-admin/:id
    const galleryEditSrc = await fs.readFile(
        path.join(process.cwd(), 'routes', 'galleryEdit.js'),
        'utf8',
    );
    const reorderIdx = galleryEditSrc.indexOf(
        "router.put('/cards-admin/reorder'",
    );
    const byIdIdx = galleryEditSrc.indexOf("router.put('/cards-admin/:id'");
    assert.ok(reorderIdx > 0 && byIdIdx > 0 && reorderIdx < byIdIdx);
});

// =========================================================================
// 5. Admin-Only Reconcile Status & Active Job
// =========================================================================

test('Reconcile status validation, sanitization, and admin-only RBAC enforcement', async () => {
    assert.equal(
        isValidReconcileStatusKey(
            'processing/reconcile/2026/trip/173500000-12345.json',
        ),
        true,
    );
    assert.equal(
        isValidReconcileStatusKey('processing/reorder/2026/trip/123.json'),
        false,
    );
    assert.equal(
        isValidReconcileStatusKey(
            'processing/reconcile/2026/../secret/123.json',
        ),
        false,
    );
    assert.equal(
        isValidReconcileStatusKey('processing/reconcile/2026/trip/bad.txt'),
        false,
    );

    // fetchReconcileStatus sanitizes errors and computes progress
    const okRes = await fetchReconcileStatus({
        rawStatusKey: 'processing/reconcile/2026/trip/job-1.json',
        deps: {
            getObjectBufferFromS3: async () =>
                Buffer.from(
                    JSON.stringify({
                        status: 'running',
                        total: 20,
                        processed: 5,
                        created: 3,
                        errorCount: 1,
                        error: 'S3 AccessDenied internal-bucket-name',
                        secretStack: 'should-be-stripped',
                    }),
                ),
        },
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.job.progress, 25);
    assert.equal(okRes.job.processed, 5);
    assert.equal(okRes.job.total, 20);
    assert.equal(okRes.job.created, 3);
    assert.equal(okRes.job.secretStack, undefined);
    assert.equal(okRes.job.error.includes('internal-bucket-name'), false);

    // Not found -> 404
    const notFoundRes = await fetchReconcileStatus({
        rawStatusKey: 'processing/reconcile/2026/trip/missing.json',
        deps: {
            getObjectBufferFromS3: async () => {
                const err = new Error('NoSuchKey');
                err.code = 'NoSuchKey';
                throw err;
            },
        },
    });
    assert.equal(notFoundRes.ok, false);
    assert.equal(notFoundRes.httpStatus, 404);

    // Sanitizer handles done status with no total
    assert.equal(sanitizeReconcileJobStatus({ status: 'done' }).progress, 100);

    // RBAC HTTP check: editor & user get 403 on reconcile-status and reconcile-active; admin passes RBAC
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.session = {
            user: {
                id: 1,
                username: 'tester',
                role: req.headers['x-role'] || 'user',
            },
        };
        next();
    });
    app.use('/api/gallery', requireEditorOrAdmin, galleryEditRoutes);

    await withTestServer(app, async (baseUrl) => {
        for (const role of ['user', 'editor']) {
            const st = await fetch(
                `${baseUrl}/api/gallery/reconcile-status?statusKey=processing/reconcile/2026/trip/j1.json`,
                { headers: { 'x-role': role } },
            );
            assert.equal(
                st.status,
                403,
                `Expected 403 on reconcile-status for ${role}`,
            );

            const act = await fetch(`${baseUrl}/api/gallery/reconcile-active`, {
                headers: { 'x-role': role },
            });
            assert.equal(
                act.status,
                403,
                `Expected 403 on reconcile-active for ${role}`,
            );
        }

        // Admin gets 400 (passed requireAdmin) on invalid statusKey
        const adminBad = await fetch(
            `${baseUrl}/api/gallery/reconcile-status?statusKey=../evil.json`,
            { headers: { 'x-role': 'admin' } },
        );
        assert.equal(adminBad.status, 400);
    });
});

// =========================================================================
// 6. User-Visible Safe Family Stats (Zero-PII + Hybrid Attribution)
// =========================================================================

test('GET /api/gallery/stats works for all active roles, enforces zero-PII, excludes inactive users, and combines media_metadata + audit_log', async () => {
    const nowMs = Date.UTC(2026, 6, 1, 12, 0, 0);
    const recentIso = new Date(nowMs - 60_000).toISOString();
    const oldIso = new Date(nowMs - 60 * 60_000).toISOString();

    const app = express();
    app.use((req, _res, next) => {
        req.session = {
            user: {
                id: 2,
                username: 'grandma',
                role: req.headers['x-role'] || 'user',
            },
        };
        next();
    });
    app.use(
        '/api/gallery',
        createGalleryRouter({
            now: () => nowMs,
            ensureSchema: async () => {},
            query: async (sql) => {
                if (
                    sql.includes('FROM public.users') &&
                    !sql.includes('UNION')
                ) {
                    assert.match(sql, /WHERE is_active = true/);
                    return {
                        rows: [
                            {
                                id: 1,
                                username: 'papa',
                                role: 'admin',
                                is_active: true,
                                last_seen_at: recentIso,
                                last_login_at: recentIso,
                                // Extra PII fields if ever accidentally present MUST NOT leak
                                email: ['papa@secret.example'],
                                telegramid: '123456',
                            },
                            {
                                id: 2,
                                username: 'grandma',
                                role: 'user',
                                is_active: true,
                                last_seen_at: oldIso,
                                last_login_at: oldIso,
                            },
                            {
                                id: 3,
                                username: 'disabled_user',
                                role: 'user',
                                is_active: false,
                                last_seen_at: recentIso,
                                last_login_at: recentIso,
                            },
                        ],
                    };
                }
                if (sql.includes('FROM public.cards')) {
                    return {
                        rows: [
                            {
                                path: '2026/summer',
                                title: 'Лето 2026',
                                year: 2026,
                                image_count: 15,
                                video_count: 3,
                                last_upload_at: recentIso,
                            },
                            {
                                path: '2025/winter',
                                title: 'Зима 2025',
                                year: 2025,
                                image_count: 10,
                                video_count: 0,
                                last_upload_at: oldIso,
                            },
                        ],
                    };
                }
                if (sql.includes('FROM "session"')) {
                    return { rows: [{ user_id: '1' }, { user_id: '2' }] };
                }
                if (sql.includes('meta_photos')) {
                    return {
                        rows: [{ user_id: 1, meta_photos: 8, meta_videos: 2 }],
                    };
                }
                if (sql.includes('audit_total')) {
                    // User 1 has 12 historical photos + 3 videos in audit_log (includes the 8+2 new ones — NO double counting!)
                    return {
                        rows: [
                            {
                                user_id: 1,
                                audit_total: '15',
                                explicit_photos: '8',
                                explicit_videos: '2',
                                legacy_multipart_videos: '1',
                                legacy_other_uploads: '4',
                            },
                        ],
                    };
                }
                if (sql.includes('DISTINCT ON (folder_path)')) {
                    return {
                        rows: [
                            {
                                folder_path: '2026/summer',
                                uploader_name: 'papa',
                            },
                        ],
                    };
                }
                return { rows: [] };
            },
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/gallery/stats`, {
            headers: { 'x-role': 'user' },
        });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        const body = await res.json();

        assert.deepEqual(body.totals, {
            albums: 2,
            photos: 22,
            videos: 3,
            totalMedia: 25,
            membersCount: 2,
            onlineCount: 1,
        });

        // Inactive user strictly excluded
        assert.equal(body.members.length, 2);
        assert.equal(
            body.members.some((m) => m.username === 'disabled_user'),
            false,
        );

        const papa = body.members.find((m) => m.id === 1);
        assert.equal(papa.online, true);
        assert.equal(papa.uploadedPhotos, 12);
        assert.equal(papa.uploadedVideos, 3);
        assert.equal(papa.uploadedTotal, 15);

        // Strict zero-PII allowlist check on member objects
        const allowedMemberKeys = [
            'id',
            'lastLoginAt',
            'lastSeenAt',
            'online',
            'role',
            'uploadedPhotos',
            'uploadedTotal',
            'uploadedVideos',
            'username',
        ];
        for (const m of body.members) {
            assert.deepEqual(Object.keys(m).sort(), allowedMemberKeys);
        }
        const rawJson = JSON.stringify(body);
        assert.equal(rawJson.includes('papa@secret.example'), false);
        assert.equal(rawJson.includes('123456'), false);

        assert.deepEqual(body.recentAlbums[0], {
            folderPath: '2026/summer',
            title: 'Лето 2026',
            year: 2026,
            photoCount: 12,
            videoCount: 3,
            lastUploadAt: recentIso,
            lastUploaderName: 'papa',
        });
    });
});

// =========================================================================
// 7. Manual Purge & Unified Admin Control Panel + Backups API
// =========================================================================

test('purgePendingDeleteKeys enforces sweep lock, variant-before-preview order, metadata + share prune, and card sync', async () => {
    const delBase1 = 'delete_10__deleteCreated_20260601';
    const delBase2 = 'delete_20__deleteCreated_20260601';
    const deletedOrder = [];
    const metaDeleted = [];
    const sharePruned = [];
    const syncedFolders = [];
    const releasedLocks = [];

    const res = await purgePendingDeleteKeys(
        [
            `preview/2026/ok/${delBase1}.webp`,
            `preview/2026/partial/${delBase2}.webp`,
            `preview/2026/busy/${delBase1}.webp`,
            'preview/2026/ok/active_photo.webp',
        ],
        {
            acquireFolderSweepLock: async (folder) => {
                if (folder === '2026/busy') {
                    return {
                        acquired: false,
                        activeJobType: 'gallery-reorder',
                        id: null,
                        lockToken: null,
                    };
                }
                return {
                    acquired: true,
                    id: `lock-${folder}`,
                    lockToken: `tok-${folder}`,
                };
            },
            releaseFolderSweepLock: async (id, tok) =>
                releasedLocks.push({ id, tok }),
            listObjects: async (prefix) => {
                if (prefix === 'preview/2026/ok/') {
                    return {
                        Contents: [
                            { Key: `preview/2026/ok/${delBase1}.webp` },
                            // Note: preview/2026/ok/10.webp does NOT exist as active -> safe to prune from shares
                        ],
                        IsTruncated: false,
                    };
                }
                if (prefix === 'original_photo/2026/ok/') {
                    return {
                        Contents: [
                            { Key: `original_photo/2026/ok/${delBase1}.jpg` },
                        ],
                        IsTruncated: false,
                    };
                }
                if (prefix === 'preview/2026/partial/') {
                    return {
                        Contents: [
                            { Key: `preview/2026/partial/${delBase2}.webp` },
                        ],
                        IsTruncated: false,
                    };
                }
                if (prefix === 'original_photo/2026/partial/') {
                    return {
                        Contents: [
                            {
                                Key: `original_photo/2026/partial/${delBase2}.jpg`,
                            },
                        ],
                        IsTruncated: false,
                    };
                }
                return { Contents: [], IsTruncated: false };
            },
            deleteFromS3: async (key) => {
                if (key === `original_photo/2026/partial/${delBase2}.jpg`) {
                    throw new Error('S3 503');
                }
                deletedOrder.push(key);
            },
            deleteMediaMetadataKeys: async (keys) => metaDeleted.push(...keys),
            pruneShareSelectedItems: async (keys) => sharePruned.push(...keys),
            syncCardByPath: async (f) => syncedFolders.push(f),
        },
    );

    assert.deepEqual(res.purged, [`preview/2026/ok/${delBase1}.webp`]);
    assert.deepEqual(res.failed, [
        {
            key: 'preview/2026/ok/active_photo.webp',
            reason: 'not_pending_delete',
        },
        {
            key: `preview/2026/partial/${delBase2}.webp`,
            reason: 'variant_delete_failed',
        },
        { key: `preview/2026/busy/${delBase1}.webp`, reason: 'folder_busy' },
    ]);
    // Variant deleted strictly BEFORE preview; partial folder kept its preview!
    assert.deepEqual(deletedOrder, [
        `original_photo/2026/ok/${delBase1}.jpg`,
        `preview/2026/ok/${delBase1}.webp`,
    ]);
    assert.deepEqual(metaDeleted, [`preview/2026/ok/${delBase1}.webp`]);
    assert.ok(sharePruned.includes(`preview/2026/ok/${delBase1}.webp`));
    assert.ok(sharePruned.includes('preview/2026/ok/10.webp'));
    assert.deepEqual(syncedFolders, ['2026/ok']);
    assert.equal(releasedLocks.length, 2);
});

test('Admin Control Panel routes: control-overview (resilient to S3 backup error), media-purge, upload-tokens revoke, and backups CRUD', async () => {
    const auditLogs = [];
    let backupListShouldFail = true;
    let backupEnqueued = false;
    const deletedBackups = [];
    const revokedTokens = [];

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.session = {
            user: { id: 1, username: 'admin', role: 'admin' },
        };
        next();
    });
    app.use(
        '/api/admin',
        createAdminRouter({
            ensureSchema: async () => {},
            query: async (sql) => {
                if (sql.includes('FROM public.cards')) {
                    return {
                        rows: [{ path: '2026/trip', title: 'Поездка 2026' }],
                    };
                }
                if (sql.includes('FROM public.upload_tokens')) {
                    assert.equal(sql.includes('token_hash'), false);
                    return {
                        rows: [
                            {
                                id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                                user_id: '5',
                                username: 'kate',
                                label: 'iPhone 16',
                                created_at: '2026-06-01T10:00:00.000Z',
                                last_used_at: null,
                                expires_at: '2026-12-01T10:00:00.000Z',
                            },
                        ],
                    };
                }
                return { rows: [] };
            },
            listAllActiveShareLinks: async () => [
                {
                    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
                    folderPath: '2026/trip',
                    cardTitle: 'Поездка 2026',
                    label: 'Бабушке',
                    selectedCount: 3,
                    allowDownload: false,
                    viewsCount: 1,
                    maxViews: 5,
                    expiresAt: '2099-01-01T00:00:00.000Z',
                    createdBy: 'admin',
                    createdAt: '2026-06-01T10:00:00.000Z',
                },
            ],
            listObjects: async () => ({
                Contents: [
                    {
                        Key: 'preview/2026/trip/delete_5__deleteCreated_20260601.webp',
                        Size: 1200,
                        LastModified: '2026-06-01T10:00:00.000Z',
                    },
                ],
                IsTruncated: false,
            }),
            getSignedUrlForKey: async (k) => `https://s3.example/${k}`,
            purgePendingDeleteKeys: async (keys) => ({
                purged: keys,
                failed: [],
            }),
            revokeUploadToken: async ({ id, isAdmin }) => {
                assert.equal(isAdmin, true);
                if (id === 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') {
                    revokedTokens.push(id);
                    return {
                        id,
                        userId: '5',
                        label: 'iPhone 16',
                        revokedAt: new Date().toISOString(),
                    };
                }
                return null;
            },
            getDbBackupConfig: () => ({
                enabled: true,
                prefix: '_backups/db',
                intervalHours: 24,
                retentionCount: 14,
                encrypted: true,
            }),
            listS3DbBackups: async () => {
                if (backupListShouldFail) {
                    throw new Error('S3 temporary outage');
                }
                return [
                    {
                        name: 'gallery-2026-06-01_120000.sql.gz.enc',
                        key: '_backups/db/gallery-2026-06-01_120000.sql.gz.enc',
                        sizeBytes: 4096,
                        lastModified: '2026-06-01T12:00:00.000Z',
                        encrypted: true,
                    },
                ];
            },
            getActiveDbBackupJob: async () => null,
            publishDbBackupJobSingleFlight: async () => {
                if (backupEnqueued) {
                    return {
                        enqueued: false,
                        jobId: null,
                        reason: 'already-active',
                    };
                }
                backupEnqueued = true;
                return { enqueued: true, jobId: 77 };
            },
            deleteS3DbBackup: async (name) => {
                if (name === 'gallery-2026-06-01_120000.sql.gz.enc') {
                    deletedBackups.push(name);
                    return { deleted: true, name };
                }
                return { deleted: false, name };
            },
            logAction: (_req, action, details, opts) =>
                auditLogs.push({ action, details, opts }),
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        // 1. GET /control-overview gracefully handles S3 backup list error without crashing overview
        const ovRes = await fetch(`${baseUrl}/api/admin/control-overview`);
        assert.equal(ovRes.status, 200);
        const ov = await ovRes.json();
        assert.equal(ov.pendingDeletions.items.length, 1);
        assert.equal(ov.pendingDeletions.items[0].albumTitle, 'Поездка 2026');
        assert.equal(ov.activeShares.length, 1);
        assert.equal(ov.activeShares[0].albumTitle, 'Поездка 2026');
        assert.equal(ov.activeShares[0].selectedCount, 3);
        assert.equal(ov.activeShares[0].maxViews, 5);
        assert.equal(ov.uploadTokens.length, 1);
        assert.equal(ov.uploadTokens[0].username, 'kate');
        assert.equal(ov.backups.config.encrypted, true);
        assert.deepEqual(ov.backups.items, []);

        // 2. POST /media-purge rejects active non-trash keys with 400 and purges valid trash keys
        const badPurge = await fetch(`${baseUrl}/api/admin/media-purge`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ keys: ['preview/2026/trip/1.webp'] }),
        });
        assert.equal(badPurge.status, 400);

        const okPurge = await fetch(`${baseUrl}/api/admin/media-purge`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                keys: [
                    'preview/2026/trip/delete_5__deleteCreated_20260601.webp',
                ],
            }),
        });
        assert.equal(okPurge.status, 200);
        const purgeBody = await okPurge.json();
        assert.deepEqual(purgeBody.purged, [
            'preview/2026/trip/delete_5__deleteCreated_20260601.webp',
        ]);
        assert.deepEqual(purgeBody.failed, []);

        // 3. DELETE /upload-tokens/:id validates UUID, revokes token, 404 on unknown
        const badTok = await fetch(
            `${baseUrl}/api/admin/upload-tokens/not-a-uuid`,
            { method: 'DELETE' },
        );
        assert.equal(badTok.status, 400);

        const okTok = await fetch(
            `${baseUrl}/api/admin/upload-tokens/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`,
            { method: 'DELETE' },
        );
        assert.equal(okTok.status, 200);
        const okTokBody = await okTok.json();
        assert.equal(okTokBody.ok, true);
        assert.deepEqual(revokedTokens, [
            'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        ]);

        const missingTok = await fetch(
            `${baseUrl}/api/admin/upload-tokens/cccccccc-cccc-4ccc-8ccc-cccccccccccc`,
            { method: 'DELETE' },
        );
        assert.equal(missingTok.status, 404);

        // 4. GET/POST/DELETE /api/admin/backups
        backupListShouldFail = false;
        const bList = await (
            await fetch(`${baseUrl}/api/admin/backups`)
        ).json();
        assert.equal(bList.items.length, 1);
        assert.equal(bList.config.prefix, '_backups/db');

        const bTrigger1 = await fetch(`${baseUrl}/api/admin/backups`, {
            method: 'POST',
        });
        assert.equal(bTrigger1.status, 202);
        const bTrigger1Body = await bTrigger1.json();
        assert.equal(bTrigger1Body.enqueued, true);
        assert.equal(bTrigger1Body.jobId, 77);

        // Single-flight duplicate returns 409
        const bTrigger2 = await fetch(`${baseUrl}/api/admin/backups`, {
            method: 'POST',
        });
        assert.equal(bTrigger2.status, 409);

        // Path traversal / invalid backup name rejected with 400
        const bDelBad = await fetch(
            `${baseUrl}/api/admin/backups/..%2Fsecret.sql.gz`,
            { method: 'DELETE' },
        );
        assert.equal(bDelBad.status, 400);

        // Valid backup delete returns 200
        const bDelOk = await fetch(
            `${baseUrl}/api/admin/backups/gallery-2026-06-01_120000.sql.gz.enc`,
            { method: 'DELETE' },
        );
        assert.equal(bDelOk.status, 200);
        assert.deepEqual(deletedBackups, [
            'gallery-2026-06-01_120000.sql.gz.enc',
        ]);

        // Missing backup returns 404
        const bDelMissing = await fetch(
            `${baseUrl}/api/admin/backups/gallery-2026-06-02_120000.sql.gz.enc`,
            { method: 'DELETE' },
        );
        assert.equal(bDelMissing.status, 404);

        assert.ok(auditLogs.length >= 4);
    });
});
