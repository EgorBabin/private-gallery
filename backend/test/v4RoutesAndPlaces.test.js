import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pool from '../db.js';
import {
    computeGeoBoundingBox,
    createGalleryRouter,
    haversineMeters,
} from '../routes/gallery.js';
import { createShareRouter } from '../routes/share.js';
import {
    batchSetMediaLocationRequest,
    clearMediaLocationRequest,
    createSavedPlaceRequest,
    createV4GalleryEditRouter,
    deleteSavedPlaceRequest,
    enqueueReconcileJob,
    fetchReconcileStatus,
    sanitizeReconcileJobStatus,
    updateSavedPlaceRequest,
} from '../routes/galleryEdit.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(__dirname, '..');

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

function makeAuthApp(mountPath, router, getRole = () => 'user') {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        const role = req.headers['x-role'] || getRole();
        req.session = {
            user: {
                id: 42,
                username: `tester_${role}`,
                role,
            },
        };
        next();
    });
    app.use(mountPath, router);
    return app;
}

// =========================================================================
// 1. Saved Places: GET /places + POST/PUT/DELETE /places (RBAC & Validation)
// =========================================================================

test('Saved Places endpoints: GET allows all active roles, mutations enforce editor/admin RBAC and strict validation', async () => {
    const store = new Map([
        [
            1,
            {
                id: 1,
                name: 'Дом',
                latitude: 55.7558,
                longitude: 37.6173,
                radiusM: 500,
                icon: 'home',
                sortOrder: 10,
                createdBy: 99,
                createdAt: '2026-01-01T00:00:00.000Z',
                updatedAt: '2026-01-01T00:00:00.000Z',
            },
        ],
    ]);
    let nextId = 2;
    const auditCalls = [];

    const readRouter = createGalleryRouter({
        listSavedPlaces: async () => [...store.values()],
    });
    const editRouter = createV4GalleryEditRouter({
        createSavedPlace: async (input) => {
            if (input.name === '__LIMIT__') {
                const err = new Error('Достигнут лимит сохранённых мест (200)');
                err.status = 409;
                err.httpStatus = 409;
                throw err;
            }
            const nowIso = '2026-05-01T12:00:00.000Z';
            const place = {
                id: nextId,
                name: input.name,
                latitude: input.latitude,
                longitude: input.longitude,
                radiusM: input.radiusM,
                icon: input.icon ?? null,
                sortOrder: input.sortOrder ?? 0,
                createdBy: input.createdBy ?? null,
                createdAt: nowIso,
                updatedAt: nowIso,
            };
            nextId += 1;
            store.set(place.id, place);
            return place;
        },
        updateSavedPlace: async (id, patch) => {
            const existing = store.get(id);
            if (!existing) {
                return null;
            }
            const updated = {
                ...existing,
                ...patch,
                updatedAt: '2026-05-02T12:00:00.000Z',
            };
            store.set(id, updated);
            return updated;
        },
        deleteSavedPlace: async (id) => store.delete(id),
        logAction: (_req, action, details, opts) => {
            auditCalls.push({ action, details, opts });
        },
    });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        const role = String(req.headers['x-role'] || 'user');
        req.session = { user: { id: 7, username: `u_${role}`, role } };
        next();
    });
    app.use('/api/gallery', readRouter, editRouter);

    await withTestServer(app, async (baseUrl) => {
        // GET /places works for user, editor, admin; no-store; omits createdBy
        for (const role of ['user', 'editor', 'admin']) {
            const res = await fetch(`${baseUrl}/api/gallery/places`, {
                headers: { 'x-role': role },
            });
            assert.equal(res.status, 200);
            assert.equal(res.headers.get('cache-control'), 'no-store');
            const data = await res.json();
            assert.equal(data.places.length, 1);
            assert.equal(data.places[0].name, 'Дом');
            assert.equal(data.places[0].createdBy, undefined);
        }

        // Plain user is strictly blocked (403) from POST, PUT, DELETE
        const userPost = await fetch(`${baseUrl}/api/gallery/places`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'x-role': 'user',
            },
            body: JSON.stringify({
                name: 'Дача',
                latitude: 56.1,
                longitude: 38.2,
            }),
        });
        assert.equal(userPost.status, 403);

        const userPut = await fetch(`${baseUrl}/api/gallery/places/1`, {
            method: 'PUT',
            headers: {
                'content-type': 'application/json',
                'x-role': 'user',
            },
            body: JSON.stringify({ name: 'Hacked' }),
        });
        assert.equal(userPut.status, 403);

        const userDel = await fetch(`${baseUrl}/api/gallery/places/1`, {
            method: 'DELETE',
            headers: { 'x-role': 'user' },
        });
        assert.equal(userDel.status, 403);

        // Editor creates a saved place -> 201 with top-level place
        const createdRes = await fetch(`${baseUrl}/api/gallery/places`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'x-role': 'editor',
            },
            body: JSON.stringify({
                name: '  Котор  ',
                latitude: 42.424662,
                longitude: 18.771234,
                radiusM: 1200,
                icon: 'mountain',
            }),
        });
        assert.equal(createdRes.status, 201);
        assert.equal(createdRes.headers.get('cache-control'), 'no-store');
        const createdJson = await createdRes.json();
        assert.equal(createdJson.status, 'success');
        assert.equal(createdJson.place.id, 2);
        assert.equal(createdJson.place.name, 'Котор');
        assert.equal(createdJson.place.radiusM, 1200);
        assert.equal(createdJson.place.icon, 'mountain');
        assert.equal(createdJson.place.createdBy, undefined);

        // 409 limit propagation
        const limitRes = await fetch(`${baseUrl}/api/gallery/places`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'x-role': 'admin',
            },
            body: JSON.stringify({
                name: '__LIMIT__',
                latitude: 42.4,
                longitude: 18.7,
            }),
        });
        assert.equal(limitRes.status, 409);

        // Update existing place -> 200
        const putRes = await fetch(`${baseUrl}/api/gallery/places/2`, {
            method: 'PUT',
            headers: {
                'content-type': 'application/json',
                'x-role': 'editor',
            },
            body: JSON.stringify({ name: 'Старый Котор', radiusM: 800 }),
        });
        assert.equal(putRes.status, 200);
        const putJson = await putRes.json();
        assert.equal(putJson.place.name, 'Старый Котор');
        assert.equal(putJson.place.radiusM, 800);

        // Update missing place -> 404
        const put404 = await fetch(`${baseUrl}/api/gallery/places/999`, {
            method: 'PUT',
            headers: {
                'content-type': 'application/json',
                'x-role': 'admin',
            },
            body: JSON.stringify({ name: 'Ghost' }),
        });
        assert.equal(put404.status, 404);

        // Delete existing place -> 200 { deletedId: 2 }
        const delRes = await fetch(`${baseUrl}/api/gallery/places/2`, {
            method: 'DELETE',
            headers: { 'x-role': 'editor' },
        });
        assert.equal(delRes.status, 200);
        const delJson = await delRes.json();
        assert.equal(delJson.deletedId, 2);

        // Delete already-deleted place -> 404
        const del404 = await fetch(`${baseUrl}/api/gallery/places/2`, {
            method: 'DELETE',
            headers: { 'x-role': 'admin' },
        });
        assert.equal(del404.status, 404);
    });

    assert.equal(auditCalls.length, 3);

    // Direct validation checks on request helpers
    assert.equal(
        (
            await createSavedPlaceRequest({
                body: { name: '   ', latitude: 55.7, longitude: 37.6 },
                deps: { createSavedPlace: async () => ({}) },
            })
        ).httpStatus,
        400,
    );
    assert.equal(
        (
            await createSavedPlaceRequest({
                body: { name: 'Null Island', latitude: 0, longitude: 0 },
                deps: { createSavedPlace: async () => ({}) },
            })
        ).httpStatus,
        400,
    );
    assert.equal(
        (
            await createSavedPlaceRequest({
                body: { name: 'Bool Lat', latitude: true, longitude: 37.6 },
                deps: { createSavedPlace: async () => ({}) },
            })
        ).httpStatus,
        400,
    );
    // Audit Fix #6: whitespace string & array/object coords must NOT coerce to 0
    for (const badLat of ['   ', '\t\n', [], [0], {}]) {
        assert.equal(
            (
                await createSavedPlaceRequest({
                    body: {
                        name: 'Bad Coercion',
                        latitude: badLat,
                        longitude: 37.61,
                    },
                    deps: { createSavedPlace: async () => ({}) },
                })
            ).httpStatus,
            400,
            `Expected 400 for latitude=${JSON.stringify(badLat)}`,
        );
    }
    assert.equal(
        (
            await createSavedPlaceRequest({
                body: {
                    name: 'Bad Radius',
                    latitude: 55.7,
                    longitude: 37.6,
                    radiusM: 20,
                },
                deps: { createSavedPlace: async () => ({}) },
            })
        ).httpStatus,
        400,
    );
    assert.equal(
        (
            await createSavedPlaceRequest({
                body: {
                    name: 'Huge Icon',
                    latitude: 55.7,
                    longitude: 37.6,
                    icon: 'x'.repeat(20),
                },
                deps: { createSavedPlace: async () => ({}) },
            })
        ).httpStatus,
        400,
    );
    assert.equal(
        (
            await updateSavedPlaceRequest({
                rawId: 'bad',
                body: { name: 'Test' },
                deps: { updateSavedPlace: async () => ({}) },
            })
        ).httpStatus,
        400,
    );
    assert.equal(
        (
            await updateSavedPlaceRequest({
                rawId: '1',
                body: { latitude: 55.7 },
                deps: { updateSavedPlace: async () => ({}) },
            })
        ).httpStatus,
        400,
    );
    assert.equal(
        (
            await updateSavedPlaceRequest({
                rawId: '1',
                body: {},
                deps: { updateSavedPlace: async () => ({}) },
            })
        ).httpStatus,
        400,
    );
    assert.equal(
        (
            await deleteSavedPlaceRequest({
                rawId: '0',
                deps: { deleteSavedPlace: async () => true },
            })
        ).httpStatus,
        400,
    );
});

// =========================================================================
// 2. Batch Geotagging & clearMediaLocation Tombstone
// =========================================================================

test('Batch geotagging sets coords, resolves placeId, clears GPS, validates keys/bounds, and clearMediaLocation passes folderPath+etag', async () => {
    const batchCalls = [];
    const clearCalls = [];
    const savedPlace = {
        id: 5,
        name: 'Дача',
        latitude: 56.123456,
        longitude: 38.654321,
        radiusM: 500,
        icon: 'cabin',
    };
    const previewListing = [
        { key: 'preview/2026/trip/1.webp', etag: '"etag-1"' },
        { key: 'preview/2026/trip/video_2.webp', etag: 'etag-2' },
    ];
    let currentGeoCount = 2;

    const deps = {
        getCardByPath: async (p) =>
            p === '2026/trip' ? { id: 1, path: '2026/trip' } : null,
        getSavedPlaceById: async (id) => (id === 5 ? savedPlace : null),
        getFolderPreviews: async () => previewListing,
        batchSetMediaLocation: async (arg) => {
            batchCalls.push(arg);
            currentGeoCount = arg.latitude === null ? 0 : arg.entries.length;
            return { updatedCount: arg.entries.length };
        },
        getGeoCountForFolder: async () => currentGeoCount,
        clearMediaLocation: async (key, opts) => {
            clearCalls.push({ key, opts });
            return { ok: true, key, updated: true };
        },
        logAction: () => {},
    };

    const app = makeAuthApp(
        '/api/gallery',
        createV4GalleryEditRouter(deps),
        () => 'editor',
    );

    await withTestServer(app, async (baseUrl) => {
        // User blocked with 403
        const userRes = await fetch(
            `${baseUrl}/api/gallery/media-location/batch`,
            {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'x-role': 'user',
                },
                body: JSON.stringify({
                    folderPath: '2026/trip',
                    keys: ['preview/2026/trip/1.webp'],
                    latitude: 55.75,
                    longitude: 37.61,
                }),
            },
        );
        assert.equal(userRes.status, 403);

        // 1. Set explicit coords (with duplicate key deduplication & etag resolution)
        const setRes = await fetch(
            `${baseUrl}/api/gallery/media-location/batch`,
            {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'x-role': 'editor',
                },
                body: JSON.stringify({
                    folderPath: '2026/trip',
                    keys: [
                        'preview/2026/trip/1.webp',
                        'preview/2026/trip/1.webp',
                        'preview/2026/trip/video_2.webp',
                    ],
                    latitude: 55.7558,
                    longitude: 37.6173,
                }),
            },
        );
        assert.equal(setRes.status, 200);
        assert.equal(setRes.headers.get('cache-control'), 'no-store');
        const setData = await setRes.json();
        assert.equal(setData.status, 'success');
        assert.equal(setData.updatedCount, 2);
        assert.equal(setData.cleared, false);
        assert.equal(setData.latitude, 55.7558);
        assert.equal(setData.longitude, 37.6173);
        assert.equal(setData.geoCount, 2);
        assert.deepEqual(batchCalls[0], {
            folderPath: '2026/trip',
            entries: [
                { previewKey: 'preview/2026/trip/1.webp', etag: 'etag-1' },
                {
                    previewKey: 'preview/2026/trip/video_2.webp',
                    etag: 'etag-2',
                },
            ],
            latitude: 55.7558,
            longitude: 37.6173,
        });

        // 2. Set via placeId
        const placeRes = await fetch(
            `${baseUrl}/api/gallery/media-location/batch`,
            {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'x-role': 'admin',
                },
                body: JSON.stringify({
                    folderPath: '2026/trip',
                    keys: ['preview/2026/trip/1.webp'],
                    placeId: 5,
                }),
            },
        );
        assert.equal(placeRes.status, 200);
        const placeData = await placeRes.json();
        assert.equal(placeData.latitude, 56.123456);
        assert.equal(placeData.longitude, 38.654321);
        assert.equal(placeData.cleared, false);
        assert.equal(placeData.updatedCount, 1);

        // Missing placeId -> 404
        const missingPlaceRes = await fetch(
            `${baseUrl}/api/gallery/media-location/batch`,
            {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'x-role': 'editor',
                },
                body: JSON.stringify({
                    folderPath: '2026/trip',
                    keys: ['preview/2026/trip/1.webp'],
                    placeId: 999,
                }),
            },
        );
        assert.equal(missingPlaceRes.status, 404);

        // 3. Clear GPS (latitude: null, longitude: null)
        const clearRes = await fetch(
            `${baseUrl}/api/gallery/media-location/batch`,
            {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'x-role': 'editor',
                },
                body: JSON.stringify({
                    folderPath: '2026/trip',
                    keys: ['preview/2026/trip/1.webp'],
                    latitude: null,
                    longitude: null,
                }),
            },
        );
        assert.equal(clearRes.status, 200);
        const clearData = await clearRes.json();
        assert.equal(clearData.cleared, true);
        assert.equal(clearData.latitude, null);
        assert.equal(clearData.longitude, null);
        assert.equal(clearData.geoCount, 0);
        assert.equal(batchCalls[2].latitude, null);
        assert.equal(batchCalls[2].longitude, null);

        // 4. Single clear endpoint passes { folderPath, etag } tombstone options
        const singleClearUser = await fetch(
            `${baseUrl}/api/gallery/media-location/clear`,
            {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'x-role': 'user',
                },
                body: JSON.stringify({ key: 'preview/2026/trip/1.webp' }),
            },
        );
        assert.equal(singleClearUser.status, 403);

        const singleClear = await fetch(
            `${baseUrl}/api/gallery/media-location/clear`,
            {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'x-role': 'editor',
                },
                body: JSON.stringify({ key: 'preview/2026/trip/1.webp' }),
            },
        );
        assert.equal(singleClear.status, 200);
        assert.deepEqual(clearCalls[0], {
            key: 'preview/2026/trip/1.webp',
            opts: { folderPath: '2026/trip', etag: 'etag-1' },
        });
    });

    // Reject soft-deleted keys (both canonical delete_*__deleteCreated_* and delete_* prefix), wrong folder, >200 keys, missing folder, Null Island
    for (const deletedKey of [
        'preview/2026/trip/delete_1__deleteCreated_20260701.webp',
        'preview/2026/trip/delete_20260701_1.webp',
    ]) {
        assert.equal(
            (
                await batchSetMediaLocationRequest({
                    body: {
                        folderPath: '2026/trip',
                        keys: [deletedKey],
                        latitude: 55.75,
                        longitude: 37.61,
                    },
                    deps,
                })
            ).httpStatus,
            400,
            `Expected 400 for soft-deleted key ${deletedKey}`,
        );
    }
    assert.equal(
        (
            await batchSetMediaLocationRequest({
                body: {
                    folderPath: '2026/trip',
                    keys: ['preview/2026/other/1.webp'],
                    latitude: 55.75,
                    longitude: 37.61,
                },
                deps,
            })
        ).httpStatus,
        400,
    );
    assert.equal(
        (
            await batchSetMediaLocationRequest({
                body: {
                    folderPath: '2026/trip',
                    keys: Array.from(
                        { length: 201 },
                        (_, idx) => `preview/2026/trip/${idx + 1}.webp`,
                    ),
                    latitude: 55.75,
                    longitude: 37.61,
                },
                deps,
            })
        ).httpStatus,
        400,
    );
    assert.equal(
        (
            await batchSetMediaLocationRequest({
                body: {
                    folderPath: '2026/trip',
                    keys: ['preview/2026/trip/1.webp'],
                    latitude: 0,
                    longitude: 0,
                },
                deps,
            })
        ).httpStatus,
        400,
    );
    assert.equal(
        (
            await batchSetMediaLocationRequest({
                body: {
                    folderPath: '2026/trip',
                    keys: ['preview/2026/trip/1.webp'],
                },
                deps,
            })
        ).httpStatus,
        400,
    );
    assert.equal(
        (
            await batchSetMediaLocationRequest({
                body: {
                    folderPath: '2026/missing',
                    keys: ['preview/2026/missing/1.webp'],
                    latitude: 55.75,
                    longitude: 37.61,
                },
                deps,
            })
        ).httpStatus,
        404,
    );

    // Audit Fix #5: nonexistent/stale keys rejected (no phantom pins); mixed filters to active; loadPreviews errors fail closed
    const prevBatchCalls = batchCalls.length;
    const onlyMissing = await batchSetMediaLocationRequest({
        body: {
            folderPath: '2026/trip',
            keys: ['preview/2026/trip/999.webp'],
            latitude: 55.75,
            longitude: 37.61,
        },
        deps,
    });
    assert.equal(onlyMissing.httpStatus, 404);
    assert.equal(batchCalls.length, prevBatchCalls);

    const mixedActiveAndStale = await batchSetMediaLocationRequest({
        body: {
            folderPath: '2026/trip',
            keys: ['preview/2026/trip/1.webp', 'preview/2026/trip/999.webp'],
            latitude: 55.75,
            longitude: 37.61,
        },
        deps,
    });
    assert.equal(mixedActiveAndStale.ok, true);
    assert.equal(mixedActiveAndStale.updatedCount, 1);
    assert.deepEqual(batchCalls[batchCalls.length - 1].entries, [
        { previewKey: 'preview/2026/trip/1.webp', etag: 'etag-1' },
    ]);

    await assert.rejects(
        () =>
            batchSetMediaLocationRequest({
                body: {
                    folderPath: '2026/trip',
                    keys: ['preview/2026/trip/1.webp'],
                    latitude: 55.75,
                    longitude: 37.61,
                },
                deps: {
                    ...deps,
                    getFolderPreviews: async () => {
                        throw new Error('S3 unavailable');
                    },
                },
            }),
        /S3 unavailable/,
    );

    // Audit Fix #6: whitespace / array coords rejected on batch geotag
    for (const badLat of ['   ', [], {}]) {
        assert.equal(
            (
                await batchSetMediaLocationRequest({
                    body: {
                        folderPath: '2026/trip',
                        keys: ['preview/2026/trip/1.webp'],
                        latitude: badLat,
                        longitude: 37.61,
                    },
                    deps,
                })
            ).httpStatus,
            400,
        );
    }

    // Direct clearMediaLocationRequest passes folderPath + etag, returns 404 for nonexistent key, and fails closed on listing error
    const directClearCalls = [];
    const directClear = await clearMediaLocationRequest({
        rawKey: 'preview/2026/trip/video_2.webp',
        deps: {
            getFolderPreviews: async () => previewListing,
            clearMediaLocation: async (key, opts) => {
                directClearCalls.push({ key, opts });
            },
        },
    });
    assert.equal(directClear.ok, true);
    assert.deepEqual(directClearCalls[0], {
        key: 'preview/2026/trip/video_2.webp',
        opts: { folderPath: '2026/trip', etag: 'etag-2' },
    });

    const missingClear = await clearMediaLocationRequest({
        rawKey: 'preview/2026/trip/999.webp',
        deps: {
            getFolderPreviews: async () => previewListing,
            clearMediaLocation: async (key, opts) => {
                directClearCalls.push({ key, opts });
            },
        },
    });
    assert.equal(missingClear.ok, false);
    assert.equal(missingClear.httpStatus, 404);
    assert.equal(directClearCalls.length, 1);

    await assert.rejects(
        () =>
            clearMediaLocationRequest({
                rawKey: 'preview/2026/trip/1.webp',
                deps: {
                    getFolderPreviews: async () => {
                        throw new Error('Redis/S3 timeout');
                    },
                    clearMediaLocation: async () => {
                        throw new Error('Must not be called');
                    },
                },
            }),
        /Redis\/S3 timeout/,
    );
});

// =========================================================================
// 3. Editor Preview GPS Visibility (?includeHiddenGeo=1)
// =========================================================================

test('GET /api/gallery/previews?includeHiddenGeo=1 exposes hidden GPS ONLY for editor/admin and NEVER for user', async () => {
    const metaCalls = [];
    const secretCard = {
        id: 1,
        path: '2026/home',
        title: 'Home Album',
        year: 2026,
        mapEnabled: false,
        mapLat: 55.7558,
        mapLon: 37.6173,
        mapLabel: 'Home',
    };

    const router = createGalleryRouter({
        ensureSchema: async () => {},
        getCardByPath: async (p) => (p === '2026/home' ? secretCard : null),
        lookupActiveCard: async (p) =>
            p === '2026/home'
                ? { path: secretCard.path, title: secretCard.title }
                : null,
        getGeoCountForFolder: async () => 4,
        getFolderPreviews: async () => [
            { key: 'preview/2026/home/1.webp', etag: 'e1', size: 1000 },
        ],
        getMediaMetadataForPreviews: async (items, opts = {}) => {
            metaCalls.push({ includeLocation: opts.includeLocation });
            const map = new Map();
            for (const item of items) {
                map.set(item.key, {
                    width: 800,
                    height: 600,
                    latitude: 55.7558,
                    longitude: 37.6173,
                    viewsCount: 2,
                });
            }
            return map;
        },
        getStableSignedUrl: async (k) => `https://s3.test/${k}`,
        markAlbumViewed: async () => {},
        logAction: () => {},
    });

    const app = makeAuthApp('/api/gallery', router);

    await withTestServer(app, async (baseUrl) => {
        // 1. Plain user WITH includeHiddenGeo=1 -> STRICTLY MASKED!
        metaCalls.length = 0;
        const userBypass = await (
            await fetch(
                `${baseUrl}/api/gallery/previews?prefix=2026/home/&includeHiddenGeo=1`,
                { headers: { 'x-role': 'user' } },
            )
        ).json();
        assert.equal(metaCalls[0].includeLocation, false);
        assert.equal(userBypass.items[0].latitude, null);
        assert.equal(userBypass.items[0].longitude, null);
        assert.equal(userBypass.map.enabled, false);
        assert.equal(userBypass.map.lat, null);
        assert.equal(userBypass.map.lon, null);
        assert.equal(userBypass.map.label, null);
        assert.equal(userBypass.map.geoCount, 0);

        // 2. Editor WITHOUT includeHiddenGeo=1 -> default stays 100% MASKED!
        metaCalls.length = 0;
        const editorDefault = await (
            await fetch(`${baseUrl}/api/gallery/previews?prefix=2026/home/`, {
                headers: { 'x-role': 'editor' },
            })
        ).json();
        assert.equal(metaCalls[0].includeLocation, false);
        assert.equal(editorDefault.items[0].latitude, null);
        assert.equal(editorDefault.items[0].longitude, null);
        assert.equal(editorDefault.map.enabled, false);
        assert.equal(editorDefault.map.geoCount, 0);

        // 3. Editor & Admin WITH includeHiddenGeo=1 -> EXPOSED while keeping map.enabled=false!
        for (const role of ['editor', 'admin']) {
            metaCalls.length = 0;
            const res = await (
                await fetch(
                    `${baseUrl}/api/gallery/previews?prefix=2026/home/&includeHiddenGeo=1`,
                    { headers: { 'x-role': role } },
                )
            ).json();
            assert.equal(metaCalls[0].includeLocation, true, `role=${role}`);
            assert.equal(res.items[0].latitude, 55.7558, `role=${role}`);
            assert.equal(res.items[0].longitude, 37.6173, `role=${role}`);
            assert.equal(res.map.enabled, false, `role=${role}`);
            assert.equal(res.map.lat, 55.7558, `role=${role}`);
            assert.equal(res.map.lon, 37.6173, `role=${role}`);
            assert.equal(res.map.label, 'Home', `role=${role}`);
            assert.equal(res.map.geoCount, 4, `role=${role}`);
        }
    });
});

// =========================================================================
// 4. Place Gallery Endpoint (GET /api/gallery/map/place)
// =========================================================================

test('GET /api/gallery/map/place: ad-hoc lat/lon, placeId, saved place auto-match, privacy & delete_% exclusion, antimeridian, poles, pagination & albums summary', async () => {
    const executedQueries = [];
    const savedPlaces = [
        {
            id: 10,
            name: 'Котор',
            latitude: 42.4247,
            longitude: 18.7712,
            radiusM: 1000,
            icon: 'mountain',
            sortOrder: 5,
        },
        {
            id: 11,
            name: 'Фиджи',
            latitude: -16.8,
            longitude: 179.995,
            radiusM: 2500,
            icon: 'beach',
            sortOrder: 1,
        },
    ];

    const allMockRows = [
        // Inside Kotor (album A, photo)
        {
            preview_key: 'preview/2026/montenegro/1.webp',
            etag: 'e-k1',
            folder_path: '2026/montenegro',
            duration_sec: null,
            taken_at: '2026-06-10T10:00:00.000Z',
            camera_model: 'iPhone 15 Pro',
            file_size: 4200000,
            created_at: '2026-06-11T08:00:00.000Z',
            latitude: 42.425,
            longitude: 18.7715,
            views_count: 7,
            caption: 'Старый город',
            caption_updated_by: 'alice',
            album_title: 'Черногория',
            album_year: 2026,
            map_enabled: true,
            width: 1600,
            height: 1200,
            uploader_name: 'alice',
        },
        // Inside Kotor (album A, video, legacy epoch created_at -> uploadedAt: null)
        {
            preview_key: 'preview/2026/montenegro/video_2.webp',
            etag: 'e-k2',
            folder_path: '2026/montenegro',
            duration_sec: 45,
            taken_at: '2026-06-09T14:00:00.000Z',
            camera_model: null,
            file_size: 85000000,
            created_at: '1970-01-01T00:00:00.000Z',
            latitude: 42.4245,
            longitude: 18.771,
            views_count: 3,
            caption: null,
            caption_updated_by: null,
            album_title: 'Черногория',
            album_year: 2026,
            map_enabled: true,
            width: 1920,
            height: 1080,
            uploader_name: null,
        },
        // Inside Kotor (album B, photo)
        {
            preview_key: 'preview/2025/summer/5.webp',
            etag: 'e-k3',
            folder_path: '2025/summer',
            duration_sec: null,
            taken_at: '2025-07-01T09:00:00.000Z',
            camera_model: 'Sony A7',
            file_size: 12000000,
            created_at: '2025-07-02T09:00:00.000Z',
            latitude: 42.426,
            longitude: 18.772,
            views_count: 1,
            caption: 'Залив',
            caption_updated_by: 'bob',
            album_title: 'Лето 2025',
            album_year: 2025,
            map_enabled: true,
            width: 1600,
            height: 1066,
            uploader_name: 'bob',
        },
        // Defense-in-depth: map_enabled=false MUST be excluded
        {
            preview_key: 'preview/2026/private/9.webp',
            etag: 'e-priv',
            folder_path: '2026/private',
            taken_at: '2026-06-10T11:00:00.000Z',
            created_at: '2026-06-10T11:00:00.000Z',
            latitude: 42.4247,
            longitude: 18.7712,
            album_title: 'Private',
            album_year: 2026,
            map_enabled: false,
        },
        // Defense-in-depth: soft-deleted delete_% (canonical & prefix) MUST be excluded
        {
            preview_key:
                'preview/2026/montenegro/delete_99__deleteCreated_20260701.webp',
            etag: 'e-del',
            folder_path: '2026/montenegro',
            taken_at: '2026-06-10T12:00:00.000Z',
            created_at: '2026-06-10T12:00:00.000Z',
            latitude: 42.4247,
            longitude: 18.7712,
            album_title: 'Черногория',
            album_year: 2026,
            map_enabled: true,
        },
        {
            preview_key: 'preview/2026/montenegro/delete_20260701_98.webp',
            etag: 'e-del2',
            folder_path: '2026/montenegro',
            taken_at: '2026-06-10T12:01:00.000Z',
            created_at: '2026-06-10T12:01:00.000Z',
            latitude: 42.4247,
            longitude: 18.7712,
            album_title: 'Черногория',
            album_year: 2026,
            map_enabled: true,
        },
        // Outside radius (Belgrade, ~300km away)
        {
            preview_key: 'preview/2026/serbia/1.webp',
            etag: 'e-bg',
            folder_path: '2026/serbia',
            taken_at: '2026-06-05T10:00:00.000Z',
            created_at: '2026-06-05T10:00:00.000Z',
            latitude: 44.7866,
            longitude: 20.4489,
            album_title: 'Сербия',
            album_year: 2026,
            map_enabled: true,
        },
        // Antimeridian photo on the -179.995 side (within ~1.06 km of +179.995)
        {
            preview_key: 'preview/2026/fiji/1.webp',
            etag: 'e-fj1',
            folder_path: '2026/fiji',
            taken_at: '2026-04-01T10:00:00.000Z',
            created_at: '2026-04-01T10:00:00.000Z',
            latitude: -16.8,
            longitude: -179.995,
            album_title: 'Фиджи',
            album_year: 2026,
            map_enabled: true,
            width: 1200,
            height: 800,
        },
        // North pole photo at opposite meridian (-170° vs +10°, ~11 km across pole)
        {
            preview_key: 'preview/2026/arctic/1.webp',
            etag: 'e-arc1',
            folder_path: '2026/arctic',
            taken_at: '2026-03-01T10:00:00.000Z',
            created_at: '2026-03-01T10:00:00.000Z',
            latitude: 89.95,
            longitude: -170,
            album_title: 'Арктика',
            album_year: 2026,
            map_enabled: true,
            width: 1200,
            height: 800,
        },
    ];

    const signedKeys = [];
    const mockMapConfig = {
        streetsEnabled: true,
        invertTiles: false,
        externalLinkTemplate: 'https://maps.example/?q={lat},{lon}',
    };
    const router = createGalleryRouter({
        ensureSchema: async () => {},
        listSavedPlaces: async () => savedPlaces,
        getSavedPlaceById: async (id) =>
            savedPlaces.find((p) => p.id === id) || null,
        getMapPublicConfig: () => mockMapConfig,
        query: async (sql, params) => {
            executedQueries.push({ sql, params });
            return { rows: allMockRows };
        },
        getStableSignedUrl: async (key, etag) => {
            signedKeys.push({ key, etag });
            return `https://signed.test/${key}?v=${etag}`;
        },
    });

    const app = makeAuthApp('/api/gallery', router);
    // Also verify share router does NOT mount /places or /map/place
    const shareApp = express();
    shareApp.use('/api/share', createShareRouter({}));

    await withTestServer(app, async (baseUrl) => {
        // 1. Ad-hoc lat/lon with auto-matching saved place + pagination + albums summary
        signedKeys.length = 0;
        const page1Res = await fetch(
            `${baseUrl}/api/gallery/map/place?lat=42.4248&lon=18.7713&radiusM=1000&limit=2&offset=0`,
            { headers: { 'x-role': 'user' } },
        );
        assert.equal(page1Res.status, 200);
        assert.equal(page1Res.headers.get('cache-control'), 'no-store');
        const page1 = await page1Res.json();

        assert.equal(page1.place.id, null);
        assert.equal(page1.place.matchedPlaceName, 'Котор');
        assert.equal(page1.place.icon, 'mountain');
        assert.equal(page1.place.radiusM, 1000);
        assert.equal(page1.total, 3);
        assert.equal(page1.photoTotal, 2);
        assert.equal(page1.videoTotal, 1);
        assert.equal(page1.offset, 0);
        assert.equal(page1.limit, 2);
        assert.equal(page1.nextOffset, 2);
        assert.equal(page1.hasMore, true);
        assert.equal(page1.items.length, 2);
        // Only the 2 paged items were signed!
        assert.equal(signedKeys.length, 2);

        // Verify exact item shape for photo & video
        assert.equal(page1.items[0].key, 'preview/2026/montenegro/1.webp');
        assert.equal(page1.items[0].mediaType, 'photo');
        assert.equal(page1.items[0].isVideo, false);
        assert.equal(page1.items[0].isPendingDeletion, false);
        assert.equal(page1.items[0].albumTitle, 'Черногория');
        assert.equal(page1.items[0].albumYear, 2026);
        assert.equal(page1.items[0].width, 1600);
        assert.equal(page1.items[0].height, 1200);
        assert.equal(page1.items[0].caption, 'Старый город');
        assert.equal(page1.items[0].captionUpdatedBy, 'alice');
        assert.equal(page1.items[0].uploaderName, 'alice');
        assert.equal(page1.items[0].viewsCount, 7);
        assert.ok(page1.items[0].distanceM <= 100);

        assert.equal(
            page1.items[1].key,
            'preview/2026/montenegro/video_2.webp',
        );
        assert.equal(page1.items[1].isVideo, true);
        assert.equal(page1.items[1].mediaType, 'video');
        assert.equal(page1.items[1].name, '2');
        assert.equal(page1.items[1].durationSec, 45);
        assert.equal(page1.items[1].uploadedAt, null); // legacy epoch normalized

        // Albums summary covers ALL 3 matched items across both albums (not just page 1!)
        assert.deepEqual(page1.albums, [
            {
                folderPath: '2026/montenegro',
                title: 'Черногория',
                year: 2026,
                count: 2,
            },
            {
                folderPath: '2025/summer',
                title: 'Лето 2025',
                year: 2025,
                count: 1,
            },
        ]);

        // Verify SQL enforces map_enabled=true, delete_% exclusion, and LIMIT 5000 ceiling (Audit Fix #11)
        const firstSql = executedQueries[0].sql;
        assert.match(firstSql, /c\.map_enabled\s*=\s*true/i);
        assert.match(firstSql, /NOT LIKE '%\/delete\\_%' ESCAPE '\\'/i);
        assert.match(firstSql, /m\.longitude BETWEEN \$6 AND \$7/i);
        assert.match(firstSql, /LIMIT\s+5000\b/i);
        // Audit Fix #7: mapConfig included in response
        assert.deepEqual(page1.mapConfig, mockMapConfig);

        // 2. Page 2 (offset=2, limit=2) -> last item, hasMore=false
        const page2 = await (
            await fetch(
                `${baseUrl}/api/gallery/map/place?lat=42.4248&lon=18.7713&radiusKm=1&limit=2&offset=2`,
            )
        ).json();
        assert.equal(page2.items.length, 1);
        assert.equal(page2.items[0].key, 'preview/2025/summer/5.webp');
        assert.equal(page2.nextOffset, null);
        assert.equal(page2.hasMore, false);

        // 3. By placeId + type=video filter (Audit Fix #11: albums respects active type filter)
        const byPlace = await (
            await fetch(
                `${baseUrl}/api/gallery/map/place?placeId=10&type=video`,
            )
        ).json();
        assert.equal(byPlace.place.id, 10);
        assert.equal(byPlace.place.name, 'Котор');
        assert.equal(byPlace.total, 1);
        assert.equal(byPlace.photoTotal, 2);
        assert.equal(byPlace.videoTotal, 1);
        assert.equal(byPlace.items.length, 1);
        assert.equal(byPlace.items[0].isVideo, true);
        assert.deepEqual(byPlace.albums, [
            {
                folderPath: '2026/montenegro',
                title: 'Черногория',
                year: 2026,
                count: 1,
            },
        ]);
        assert.deepEqual(byPlace.mapConfig, mockMapConfig);

        // Missing placeId -> 404
        const missingPlace = await fetch(
            `${baseUrl}/api/gallery/map/place?placeId=999`,
        );
        assert.equal(missingPlace.status, 404);

        // 4. Antimeridian wrap (lon = +179.995 finds photo at lon = -179.995)
        executedQueries.length = 0;
        const fiji = await (
            await fetch(`${baseUrl}/api/gallery/map/place?placeId=11`)
        ).json();
        assert.equal(fiji.total, 1);
        assert.equal(fiji.items[0].key, 'preview/2026/fiji/1.webp');
        assert.ok(
            fiji.items[0].distanceM > 900 && fiji.items[0].distanceM < 1300,
        );
        assert.match(
            executedQueries[0].sql,
            /\(m\.longitude >= \$6 OR m\.longitude <= \$7\)/,
        );

        // 5. Pole handling (lat = 89.95, radiusM = 15000 finds photo at -170°)
        executedQueries.length = 0;
        const arctic = await (
            await fetch(
                `${baseUrl}/api/gallery/map/place?lat=89.95&lon=10&radiusM=15000&label=North+Pole`,
            )
        ).json();
        assert.equal(arctic.place.name, 'North Pole');
        assert.equal(arctic.total, 1);
        assert.equal(arctic.items[0].key, 'preview/2026/arctic/1.webp');
        assert.equal(
            /m\.longitude\s+(?:BETWEEN|>=)/i.test(executedQueries[0].sql),
            false,
        );

        // 6. Path filter scopes items to single album
        const scoped = await (
            await fetch(
                `${baseUrl}/api/gallery/map/place?placeId=10&path=2025/summer`,
            )
        ).json();
        assert.equal(scoped.total, 1);
        assert.equal(scoped.items[0].folderPath, '2025/summer');

        // 7. Validation errors (400)
        for (const badQuery of [
            '',
            'lat=0&lon=0',
            'lat=55.7&lat=56.0&lon=37.6',
            'lat=55.7&lon=37.6&radiusM=10',
            'lat=55.7&lon=37.6&radiusM=999999',
            'lat=55.7&lon=37.6&limit=0',
            'lat=55.7&lon=37.6&limit=501',
            'lat=55.7&lon=37.6&type=audio',
            'lat=55.7&lon=37.6&path=../bad',
            'placeId=abc',
        ]) {
            const badRes = await fetch(
                `${baseUrl}/api/gallery/map/place${badQuery ? `?${badQuery}` : ''}`,
            );
            assert.equal(
                badRes.status,
                400,
                `Expected 400 for query: "${badQuery}"`,
            );
        }
    });

    // Verify /api/share NEVER mounts /places or /map/place
    await withTestServer(shareApp, async (shareBase) => {
        const s1 = await fetch(`${shareBase}/api/share/places`);
        const s2 = await fetch(
            `${shareBase}/api/share/map/place?lat=42.4247&lon=18.7712`,
        );
        assert.equal(s1.status, 404);
        assert.equal(s2.status, 404);
    });

    // Geometry unit sanity
    const antimeridianBox = computeGeoBoundingBox(-16.8, 179.995, 2500);
    assert.equal(antimeridianBox.wrapsAntimeridian, true);
    const poleBox = computeGeoBoundingBox(89.95, 10, 15000);
    assert.equal(poleBox.spansAllLongitudes, true);
    assert.ok(haversineMeters(-16.8, 179.995, -16.8, -179.995) < 1200);
});

// =========================================================================
// 5. Enhanced Reconcile API (/reconcile & /reconcile-status + Redis live)
// =========================================================================

test('Enhanced Reconcile API: forceMetadataScan, folderPath alias, V4 status fields, and Redis live progress with S3 fallback', async () => {
    const publishedJobs = [];
    const s3Store = new Map();
    const redisStore = new Map();

    const deps = {
        getCardByPath: async (p) =>
            p === '2026/trip' ? { id: 1, path: '2026/trip' } : null,
        getActiveReconcileJob: async () => null,
        uploadToS3: async (buf, key) => {
            s3Store.set(key, Buffer.from(buf));
        },
        deleteFromS3: async (key) => {
            s3Store.delete(key);
        },
        getObjectBufferFromS3: async (key) => {
            if (!s3Store.has(key)) {
                const err = new Error('NoSuchKey');
                err.code = 'NoSuchKey';
                throw err;
            }
            return s3Store.get(key);
        },
        setJobProgress: async (key, payload) => {
            redisStore.set(key, payload);
        },
        getJobProgress: async (key) => redisStore.get(key) || null,
        publishReconcileJobSingleFlight: async (payload) => {
            publishedJobs.push(payload);
            return { enqueued: true };
        },
        logAction: () => {},
    };

    const app = makeAuthApp('/api/gallery', createV4GalleryEditRouter(deps));

    await withTestServer(app, async (baseUrl) => {
        // RBAC: user & editor blocked (403)
        for (const role of ['user', 'editor']) {
            const denied = await fetch(`${baseUrl}/api/gallery/reconcile`, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'x-role': role,
                },
                body: JSON.stringify({
                    folderPath: '2026/trip',
                    forceMetadataScan: true,
                }),
            });
            assert.equal(denied.status, 403);
        }

        // Invalid forceMetadataScan -> 400
        const badFlag = await fetch(`${baseUrl}/api/gallery/reconcile`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'x-role': 'admin',
            },
            body: JSON.stringify({
                folderPath: '2026/trip',
                forceMetadataScan: 'invalid',
            }),
        });
        assert.equal(badFlag.status, 400);

        // Admin enqueues with folderPath + forceMetadataScan: true -> 202
        const okRes = await fetch(`${baseUrl}/api/gallery/reconcile`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'x-role': 'admin',
            },
            body: JSON.stringify({
                folderPath: '2026/trip',
                limit: 50,
                forceMetadataScan: true,
            }),
        });
        assert.equal(okRes.status, 202);
        const okData = await okRes.json();
        assert.equal(okData.forceMetadataScan, true);
        assert.equal(publishedJobs.length, 1);
        assert.equal(publishedJobs[0].folderPath, '2026/trip');
        assert.equal(publishedJobs[0].forceMetadataScan, true);
        assert.equal(publishedJobs[0].limit, 50);

        const { statusKey, jobId } = okData;

        // Simulate worker writing fresh live running progress to Redis (rich V4 counters)
        redisStore.set(statusKey, {
            status: 'running',
            phase: 'metadata',
            total: 20,
            processed: 10,
            succeeded: 8,
            failed: 1,
            skipped: 1,
            scannedOriginals: 10,
            videosScanned: 2,
            metadataScanned: 9,
            metadataUpdated: 6,
            gpsBackfilled: 4,
            dimensionsBackfilled: 3,
            forceMetadataScan: true,
            updatedAt: new Date().toISOString(),
            message: 'Scanning EXIF & GPS',
            failedKeys: ['original_photo/2026/trip/bad.jpg'],
            internalSecret: 'MUST_BE_STRIPPED',
        });

        // Query via ?folder=...&jobId=... reads live Redis directly
        const liveRes = await fetch(
            `${baseUrl}/api/gallery/reconcile-status?folder=2026/trip&jobId=${encodeURIComponent(jobId)}`,
            { headers: { 'x-role': 'admin' } },
        );
        assert.equal(liveRes.status, 200);
        const liveData = await liveRes.json();
        assert.equal(liveData.statusKey, statusKey);
        assert.equal(liveData.job.status, 'running');
        assert.equal(liveData.job.phase, 'metadata');
        assert.equal(liveData.job.progress, 50);
        assert.equal(liveData.job.scannedOriginals, 10);
        assert.equal(liveData.job.videosScanned, 2);
        assert.equal(liveData.job.metadataScanned, 9);
        assert.equal(liveData.job.metadataUpdated, 6);
        assert.equal(liveData.job.gpsBackfilled, 4);
        assert.equal(liveData.job.dimensionsBackfilled, 3);
        assert.equal(liveData.job.forceMetadataScan, true);
        assert.deepEqual(liveData.job.failedKeys, [
            'original_photo/2026/trip/bad.jpg',
        ]);
        assert.equal(liveData.job.internalSecret, undefined);

        // Redis expires -> falls back cleanly to S3 final status JSON
        redisStore.delete(statusKey);
        s3Store.set(
            statusKey,
            Buffer.from(
                JSON.stringify({
                    status: 'done',
                    phase: 'done',
                    total: 20,
                    processed: 20,
                    created: 5,
                    scannedOriginals: 20,
                    videosScanned: 4,
                    metadataScanned: 20,
                    metadataUpdated: 15,
                    gpsBackfilled: 11,
                    dimensionsBackfilled: 7,
                    forceMetadataScan: true,
                    finishedAt: '2026-06-01T10:10:00.000Z',
                }),
            ),
        );

        const s3Fallback = await fetch(
            `${baseUrl}/api/gallery/reconcile-status?statusKey=${encodeURIComponent(statusKey)}`,
            { headers: { 'x-role': 'admin' } },
        );
        assert.equal(s3Fallback.status, 200);
        const fbData = await s3Fallback.json();
        assert.equal(fbData.job.status, 'done');
        assert.equal(fbData.job.progress, 100);
        assert.equal(fbData.job.gpsBackfilled, 11);
        assert.equal(fbData.job.dimensionsBackfilled, 7);
    });

    // Audit Fix #8: Redis freshness guard prevents 24h stall on stale 'running' when S3 already has 'done'
    const baseNow = Date.UTC(2026, 5, 1, 10, 10, 0);
    let freshS3Reads = 0;
    const freshRunning = await fetchReconcileStatus({
        rawStatusKey: 'processing/reconcile/2026/trip/job-fresh.json',
        deps: {
            now: () => baseNow,
            getJobProgress: async () => ({
                status: 'running',
                phase: 'metadata',
                processed: 5,
                total: 10,
                updatedAt: new Date(baseNow - 5_000).toISOString(),
            }),
            getObjectBufferFromS3: async () => {
                freshS3Reads += 1;
                return Buffer.from(JSON.stringify({ status: 'queued' }));
            },
        },
    });
    assert.equal(freshRunning.ok, true);
    assert.equal(freshRunning.job.status, 'running');
    assert.equal(freshS3Reads, 0);

    let staleS3Reads = 0;
    const staleRunningMergedDone = await fetchReconcileStatus({
        rawStatusKey: 'processing/reconcile/2026/trip/job-stale.json',
        deps: {
            now: () => baseNow,
            getJobProgress: async () => ({
                status: 'running',
                phase: 'metadata',
                processed: 9,
                total: 10,
                updatedAt: new Date(baseNow - 20_000).toISOString(),
            }),
            getObjectBufferFromS3: async () => {
                staleS3Reads += 1;
                return Buffer.from(
                    JSON.stringify({
                        status: 'done',
                        phase: 'done',
                        processed: 10,
                        total: 10,
                        metadataUpdated: 7,
                    }),
                );
            },
        },
    });
    assert.equal(staleRunningMergedDone.ok, true);
    assert.equal(staleS3Reads, 1);
    assert.equal(staleRunningMergedDone.job.status, 'done');
    assert.equal(staleRunningMergedDone.job.progress, 100);
    assert.equal(staleRunningMergedDone.job.metadataUpdated, 7);

    // Stale Redis 'running' still beats S3 'queued' (worker running, S3 not finished yet)
    const staleRunningVsQueued = await fetchReconcileStatus({
        rawStatusKey: 'processing/reconcile/2026/trip/job-stale-q.json',
        deps: {
            now: () => baseNow,
            getJobProgress: async () => ({
                status: 'running',
                phase: 'metadata',
                processed: 4,
                total: 10,
                updatedAt: new Date(baseNow - 25_000).toISOString(),
            }),
            getObjectBufferFromS3: async () =>
                Buffer.from(
                    JSON.stringify({
                        status: 'queued',
                        phase: 'queued',
                        forceMetadataScan: true,
                    }),
                ),
        },
    });
    assert.equal(staleRunningVsQueued.ok, true);
    assert.equal(staleRunningVsQueued.job.status, 'running');
    assert.equal(staleRunningVsQueued.job.processed, 4);
    assert.equal(staleRunningVsQueued.job.forceMetadataScan, true);

    // Terminal Redis 'done' short-circuits even when older than 15s
    let terminalS3Reads = 0;
    const terminalRedis = await fetchReconcileStatus({
        rawStatusKey: 'processing/reconcile/2026/trip/job-done.json',
        deps: {
            now: () => baseNow,
            getJobProgress: async () => ({
                status: 'done',
                phase: 'done',
                updatedAt: new Date(baseNow - 120_000).toISOString(),
            }),
            getObjectBufferFromS3: async () => {
                terminalS3Reads += 1;
                return Buffer.from(JSON.stringify({ status: 'queued' }));
            },
        },
    });
    assert.equal(terminalRedis.ok, true);
    assert.equal(terminalRedis.job.status, 'done');
    assert.equal(terminalS3Reads, 0);

    // Direct helper tests: stale Redis 'queued' merges cleanly with S3 'done'
    const mergedRes = await fetchReconcileStatus({
        rawStatusKey: 'processing/reconcile/2026/trip/job-merge.json',
        deps: {
            getJobProgress: async () => ({
                status: 'queued',
                phase: 'queued',
                forceMetadataScan: true,
            }),
            getObjectBufferFromS3: async () =>
                Buffer.from(
                    JSON.stringify({
                        status: 'done',
                        phase: 'done',
                        metadataUpdated: 8,
                        gpsBackfilled: 5,
                    }),
                ),
        },
    });
    assert.equal(mergedRes.ok, true);
    assert.equal(mergedRes.job.status, 'done');
    assert.equal(mergedRes.job.forceMetadataScan, true);
    assert.equal(mergedRes.job.metadataUpdated, 8);
    assert.equal(mergedRes.job.gpsBackfilled, 5);

    // Direct enqueueReconcileJob default forceMetadataScan=false
    const defaultEnq = await enqueueReconcileJob({
        rawPrefix: '2026/trip',
        deps,
    });
    assert.equal(defaultEnq.ok, true);
    assert.equal(defaultEnq.payload.forceMetadataScan, false);

    // Sanitizer strips secret fields and redacts error text
    const sanitized = sanitizeReconcileJobStatus({
        status: 'error',
        phase: 'metadata',
        scannedOriginals: 3,
        videosScanned: 1,
        metadataScanned: 3,
        metadataUpdated: 2,
        gpsBackfilled: 1,
        dimensionsBackfilled: 1,
        forceMetadataScan: true,
        error: 'Raw S3 secret bucket error',
        secretField: 'nope',
    });
    assert.equal(sanitized.phase, 'metadata');
    assert.equal(sanitized.gpsBackfilled, 1);
    assert.equal(sanitized.secretField, undefined);
    assert.equal(sanitized.error.includes('secret bucket'), false);
});

// =========================================================================
// 6. Pure LF Line Endings & Share Route Isolation
// =========================================================================

test('Owned V4 route & test files use pure LF and share.js never mounts places/map endpoints', async () => {
    const ownedFiles = [
        'routes/gallery.js',
        'routes/galleryEdit.js',
        'test/v4RoutesAndPlaces.test.js',
    ];
    for (const rel of ownedFiles) {
        const text = await fs.readFile(path.join(backendRoot, rel), 'utf8');
        assert.equal(
            text.includes('\r'),
            false,
            `${rel} must use pure LF line endings`,
        );
    }

    const shareSrc = await fs.readFile(
        path.join(backendRoot, 'routes', 'share.js'),
        'utf8',
    );
    assert.equal(/\/places\b/.test(shareSrc), false);
    assert.equal(/\/map\/place\b/.test(shareSrc), false);
});

after(async () => {
    await pool.end().catch(() => {});
});
