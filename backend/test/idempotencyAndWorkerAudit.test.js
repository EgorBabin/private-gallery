import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import zlib from 'zlib';

import {
    pruneAppliedRenameJobs,
    renameMediaMetadataKeys,
} from '../utils/mediaDimensions.js';
import { processGalleryReorderJob } from '../workers/galleryReorderJobProcessor.js';
import { processGallerySoftDeleteJob } from '../workers/gallerySoftDeleteJobProcessor.js';
import { runAllMigrations } from '../utils/schema.js';
import { startAuditLogPruner } from '../utils/auditLog.js';
import { startMultipartSweeper } from '../workers/multipartSweeper.js';
import {
    createFatalProcessHandlers,
    formatSafeWorkerErrorSummary,
    startShareLinksPruner,
} from '../worker.js';
import {
    LOCAL_GENERATIONS_MAX_ENTRIES,
    bumpPreviewCacheGeneration,
    getLocalGenerationsSizeForTests,
    getPreviewCacheGeneration,
    resetLocalGenerationsForTests,
} from '../utils/s3Cache.js';
import {
    decryptFileAesGcm,
    downloadAndDecryptS3DbBackup,
    encryptFileAesGcm,
    parseBackupEncryptionKey,
} from '../utils/dbBackup.js';

function createTransactionalMockDb({
    mediaRows = [],
    shareRows = [],
    cardRows = [],
    appliedJobIds = [],
    failOnSqlMatch = null,
} = {}) {
    let mediaTable = new Map(
        mediaRows.map((r) => [r.preview_key, structuredClone(r)]),
    );
    let shareTable = new Map(shareRows.map((r) => [r.id, structuredClone(r)]));
    let cardTable = new Map(cardRows.map((r) => [r.id, structuredClone(r)]));
    let appliedJobs = new Set(appliedJobIds);
    const queryLog = [];
    let activeClientCount = 0;
    let maxConcurrentClients = 0;
    let failTriggered = false;

    const snapshot = () => ({
        mediaTable: new Map(
            [...mediaTable.entries()].map(([k, v]) => [k, structuredClone(v)]),
        ),
        shareTable: new Map(
            [...shareTable.entries()].map(([k, v]) => [k, structuredClone(v)]),
        ),
        cardTable: new Map(
            [...cardTable.entries()].map(([k, v]) => [k, structuredClone(v)]),
        ),
        appliedJobs: new Set(appliedJobs),
    });

    const connect = async () => {
        activeClientCount += 1;
        maxConcurrentClients = Math.max(
            maxConcurrentClients,
            activeClientCount,
        );
        let inTx = false;
        let txSnap = null;
        let released = false;

        return {
            async query(sql, params = []) {
                const normalized = String(sql).replace(/\s+/g, ' ').trim();
                queryLog.push({ sql: normalized, params: [...params] });

                if (
                    failOnSqlMatch &&
                    !failTriggered &&
                    failOnSqlMatch.test(normalized)
                ) {
                    failTriggered = true;
                    throw Object.assign(new Error('Simulated DB failure'), {
                        code: '40001',
                    });
                }

                if (normalized === 'BEGIN') {
                    inTx = true;
                    txSnap = snapshot();
                    return { rows: [], rowCount: 0 };
                }
                if (normalized === 'COMMIT') {
                    inTx = false;
                    txSnap = null;
                    return { rows: [], rowCount: 0 };
                }
                if (normalized === 'ROLLBACK') {
                    if (inTx && txSnap) {
                        mediaTable = txSnap.mediaTable;
                        shareTable = txSnap.shareTable;
                        cardTable = txSnap.cardTable;
                        appliedJobs = txSnap.appliedJobs;
                    }
                    inTx = false;
                    txSnap = null;
                    return { rows: [], rowCount: 0 };
                }

                if (
                    normalized.startsWith(
                        'INSERT INTO public.applied_rename_jobs',
                    )
                ) {
                    const jobId = params[0];
                    if (appliedJobs.has(jobId)) {
                        return { rows: [], rowCount: 0 };
                    }
                    appliedJobs.add(jobId);
                    return { rows: [{ job_id: jobId }], rowCount: 1 };
                }

                if (
                    normalized.startsWith('SELECT preview_key, folder_path') &&
                    normalized.includes('FROM public.media_metadata')
                ) {
                    const keys = params[0] || [];
                    const rows = keys
                        .map((k) => mediaTable.get(k))
                        .filter(Boolean)
                        .map((r) => structuredClone(r));
                    return { rows, rowCount: rows.length };
                }

                if (
                    normalized.startsWith('DELETE FROM public.media_metadata')
                ) {
                    const keys = params[0] || [];
                    let deleted = 0;
                    for (const key of keys) {
                        if (mediaTable.delete(key)) {
                            deleted += 1;
                        }
                    }
                    return { rows: [], rowCount: deleted };
                }

                if (
                    normalized.startsWith('INSERT INTO public.media_metadata')
                ) {
                    const row = {
                        preview_key: params[0],
                        folder_path: params[1],
                        etag: params[2],
                        duration_sec: params[3],
                        taken_at: params[4],
                        camera_model: params[5],
                        file_size: params[6],
                        content_hash: params[7],
                        created_at: params[8],
                        uploader_user_id: params[9],
                        latitude: params[10],
                        longitude: params[11],
                        views_count: params[12],
                        caption: params[13],
                        caption_updated_by: params[14],
                    };
                    mediaTable.set(row.preview_key, row);
                    return { rows: [], rowCount: 1 };
                }

                if (
                    normalized.startsWith('SELECT id, selected_items') &&
                    normalized.includes('FROM public.share_links')
                ) {
                    const folderPath = params[0];
                    const rows = [...shareTable.values()]
                        .filter(
                            (r) =>
                                r.folder_path === folderPath &&
                                r.revoked_at === null &&
                                Array.isArray(r.selected_items),
                        )
                        .map((r) => structuredClone(r));
                    return { rows, rowCount: rows.length };
                }

                if (normalized.startsWith('UPDATE public.share_links')) {
                    const row = shareTable.get(params[0]);
                    if (!row) {
                        return { rows: [], rowCount: 0 };
                    }
                    row.selected_items = [...params[1]];
                    return { rows: [], rowCount: 1 };
                }

                if (
                    normalized.startsWith('SELECT id, preview_key') &&
                    normalized.includes('FROM public.cards')
                ) {
                    const folderPath = params[0];
                    const match = [...cardTable.values()].find(
                        (c) => c.path === folderPath,
                    );
                    return {
                        rows: match ? [structuredClone(match)] : [],
                        rowCount: match ? 1 : 0,
                    };
                }

                if (normalized.startsWith('UPDATE public.cards')) {
                    const nextKey = params[0];
                    const cardId = params[1];
                    const card = cardTable.get(cardId);
                    if (!card) {
                        return { rows: [], rowCount: 0 };
                    }
                    if (card.preview_key !== nextKey) {
                        card.preview_etag = null;
                    }
                    card.preview_key = nextKey;
                    return { rows: [], rowCount: 1 };
                }

                throw new Error(`Unexpected SQL in mock DB: ${normalized}`);
            },
            release() {
                if (!released) {
                    released = true;
                    activeClientCount -= 1;
                }
            },
        };
    };

    return {
        connect,
        get mediaTable() {
            return mediaTable;
        },
        get shareTable() {
            return shareTable;
        },
        get cardTable() {
            return cardTable;
        },
        get appliedJobs() {
            return appliedJobs;
        },
        get queryLog() {
            return queryLog;
        },
        get activeClientCount() {
            return activeClientCount;
        },
        get maxConcurrentClients() {
            return maxConcurrentClients;
        },
    };
}

// --- 1A. Soft-delete partial retry preserves all media_metadata fields ---

test('Audit #386 #1A: soft-delete partial S3 retry skips already-moved keys and renameMediaMetadataKeys never wipes existing target rows', async () => {
    const originalPreviewKey = 'preview/2026/trip/1.webp';
    const deletedPreviewKey =
        'preview/2026/trip/delete_1__deleteCreated_20261228.webp';
    const originalPhotoKey = 'original_photo/2026/trip/1.jpg';
    const deletedPhotoKey =
        'original_photo/2026/trip/delete_1__deleteCreated_20261228.jpg';

    const richMetadata = {
        preview_key: originalPreviewKey,
        folder_path: '2026/trip',
        etag: 'e-preview-1',
        duration_sec: null,
        taken_at: '2026-07-15T14:22:00.000Z',
        camera_model: 'Sony A7 IV',
        file_size: 4200000,
        content_hash: 'a'.repeat(64),
        created_at: '2026-07-16T08:00:00.000Z',
        uploader_user_id: 7,
        latitude: 55.7558,
        longitude: 37.6173,
        views_count: 14,
        caption: 'Family dinner by the lake',
        caption_updated_by: 'alice',
    };

    const originalPreviewKey2 = 'preview/2026/trip/2.webp';
    const deletedPreviewKey2 =
        'preview/2026/trip/delete_2__deleteCreated_20261228.webp';

    const db = createTransactionalMockDb({ mediaRows: [richMetadata] });
    const s3Objects = new Map([
        [originalPreviewKey, { etag: 'e-preview-1', size: 1200, uid: 'u-p1' }],
        [originalPhotoKey, { etag: 'e-orig-1', size: 4200000, uid: 'u-o1' }],
        [originalPreviewKey2, { etag: 'e-preview-2', size: 1100, uid: 'u-p2' }],
    ]);

    // 2-item batch: preview/ moves are sorted LAST, so item 1 (originalPhotoKey -> originalPreviewKey)
    // finishes cleanly while item 2 (originalPreviewKey2) fails with S3 503 on Attempt 1.
    const moves = [
        {
            sourceKey: originalPreviewKey,
            targetKey: deletedPreviewKey,
            hash: 'e-preview-1',
            size: 1200,
            uid: 'u-p1',
        },
        {
            sourceKey: originalPhotoKey,
            targetKey: deletedPhotoKey,
            hash: 'e-orig-1',
            size: 4200000,
            uid: 'u-o1',
        },
        {
            sourceKey: originalPreviewKey2,
            targetKey: deletedPreviewKey2,
            hash: 'e-preview-2',
            size: 1100,
            uid: 'u-p2',
        },
    ];

    let failSecondPreviewCopy = true;
    const renamedBatches = [];
    const runSoftDelete = () =>
        processGallerySoftDeleteJob(
            {
                action: 'delete',
                folderPath: '2026/trip',
                moves,
            },
            {
                deps: {
                    headObjectMeta: async (key) => {
                        const obj = s3Objects.get(key);
                        return obj
                            ? { exists: true, ...obj }
                            : { exists: false };
                    },
                    copyObjectInS3: async (src, dst) => {
                        if (
                            failSecondPreviewCopy &&
                            src === originalPreviewKey2
                        ) {
                            const err = new Error('S3 503 ServiceUnavailable');
                            err.$metadata = { httpStatusCode: 503 };
                            throw err;
                        }
                        const obj = s3Objects.get(src);
                        s3Objects.set(dst, { ...obj });
                        return { ...obj, multipart: false };
                    },
                    deleteFromS3: async (key) => {
                        s3Objects.delete(key);
                    },
                    renameMediaMetadataKeys: async (batch) => {
                        renamedBatches.push(batch.map((m) => m.sourceKey));
                        const client = await db.connect();
                        try {
                            await client.query('BEGIN');
                            const res = await renameMediaMetadataKeys(batch, {
                                client,
                                ensureTable: async () => {},
                            });
                            await client.query('COMMIT');
                            return res;
                        } finally {
                            client.release();
                        }
                    },
                    syncCardByPath: async () => {},
                    touchJobLock: async () => true,
                },
            },
        );

    // Attempt 1: originalPhotoKey & originalPreviewKey succeed, originalPreviewKey2 fails with S3 503
    // -> catch moves item 1's metadata to deletedPreviewKey
    await assert.rejects(() => runSoftDelete(), /S3 503/);
    assert.deepEqual(renamedBatches, [[originalPhotoKey, originalPreviewKey]]);
    assert.equal(db.mediaTable.has(originalPreviewKey), false);
    assert.equal(
        db.mediaTable.get(deletedPreviewKey)?.caption,
        'Family dinner by the lake',
    );

    // Attempt 2: item 1 takes matchesIdempotentTarget shortcut (!sourceMeta -> movedNow=false,
    // needsMetadataSync=true), item 2 succeeds (movedNow=true). Because Attempt 1 already
    // migrated item 1's DB row, renameMediaMetadataKeys is a safe 0-row no-op (zero DELETEs,
    // zero metadata loss).
    failSecondPreviewCopy = false;
    const queriesBeforeAttempt2 = db.queryLog.length;
    const res = await runSoftDelete();
    assert.equal(res.totalMoves, 3);
    assert.deepEqual(renamedBatches, [
        [originalPhotoKey, originalPreviewKey],
        [originalPhotoKey, originalPreviewKey, originalPreviewKey2],
    ]);
    const attempt2Queries = db.queryLog.slice(queriesBeforeAttempt2);
    assert.equal(
        attempt2Queries.some((q) => q.sql.startsWith('DELETE')),
        false,
        'Attempt 2 retry must execute zero DELETEs when Attempt 1 already migrated DB',
    );

    // Defense-in-depth: even calling renameMediaMetadataKeys directly again with Move 0 MUST NOT delete target!
    const queriesBefore = db.queryLog.length;
    const directClient = await db.connect();
    let directUpdated;
    try {
        directUpdated = await renameMediaMetadataKeys(
            [{ sourceKey: originalPreviewKey, targetKey: deletedPreviewKey }],
            { client: directClient, ensureTable: async () => {} },
        );
    } finally {
        directClient.release();
    }
    assert.equal(directUpdated, 0);
    const directQueries = db.queryLog.slice(queriesBefore);
    assert.equal(
        directQueries.some((q) => q.sql.startsWith('DELETE')),
        false,
        'renameMediaMetadataKeys must NEVER delete targetKey when sourceKey has no row',
    );

    const preserved = db.mediaTable.get(deletedPreviewKey);
    assert.ok(preserved, 'media_metadata row must survive soft-delete retry');
    assert.equal(preserved.caption, 'Family dinner by the lake');
    assert.equal(preserved.caption_updated_by, 'alice');
    assert.equal(preserved.views_count, 14);
    assert.equal(preserved.taken_at, '2026-07-15T14:22:00.000Z');
    assert.equal(preserved.camera_model, 'Sony A7 IV');
    assert.equal(preserved.latitude, 55.7558);
    assert.equal(preserved.longitude, 37.6173);
    assert.equal(preserved.uploader_user_id, 7);
    assert.equal(preserved.content_hash, 'a'.repeat(64));

    // Also verify mixed batch: vacated slot IS deleted (2->3 moves row, 1->2 legacy has no row -> 2 stays empty,
    // while unrelated already-migrated target 5 in [4->5] is preserved untouched)
    const mixedDb = createTransactionalMockDb({
        mediaRows: [
            { ...richMetadata, preview_key: 'preview/2026/trip/2.webp' },
            {
                ...richMetadata,
                preview_key: 'preview/2026/trip/5.webp',
                caption: 'Already migrated target',
            },
        ],
    });
    const mixedClient = await mixedDb.connect();
    try {
        const count = await renameMediaMetadataKeys(
            [
                {
                    sourceKey: 'preview/2026/trip/1.webp',
                    targetKey: 'preview/2026/trip/2.webp',
                },
                {
                    sourceKey: 'preview/2026/trip/2.webp',
                    targetKey: 'preview/2026/trip/3.webp',
                },
                {
                    sourceKey: 'preview/2026/trip/4.webp',
                    targetKey: 'preview/2026/trip/5.webp',
                },
            ],
            { client: mixedClient, ensureTable: async () => {} },
        );
        assert.equal(count, 1);
    } finally {
        mixedClient.release();
    }
    assert.equal(mixedDb.mediaTable.has('preview/2026/trip/2.webp'), false);
    assert.equal(
        mixedDb.mediaTable.get('preview/2026/trip/3.webp')?.caption,
        'Family dinner by the lake',
    );
    assert.equal(
        mixedDb.mediaTable.get('preview/2026/trip/5.webp')?.caption,
        'Already migrated target',
    );
});

test('Pass 2 Fix 2 (#406 #2): soft-delete/restore recovers stranded media_metadata after crash or lock loss, and skips metadata sync when a different object occupies sourceKey', async () => {
    const originalPreviewKey = 'preview/2026/trip/1.webp';
    const deletedPreviewKey =
        'preview/2026/trip/delete_1__deleteCreated_20261228.webp';
    const originalVideoKey = 'original_video/2026/trip/1.mp4';
    const deletedVideoKey =
        'original_video/2026/trip/delete_1__deleteCreated_20261228.mp4';

    const richMetadata = {
        preview_key: originalPreviewKey,
        folder_path: '2026/trip',
        etag: 'e-preview-1',
        duration_sec: 12,
        taken_at: '2026-07-15T14:22:00.000Z',
        camera_model: 'Sony A7 IV',
        file_size: 8400000,
        content_hash: 'b'.repeat(64),
        created_at: '2026-07-16T08:00:00.000Z',
        uploader_user_id: 7,
        latitude: 55.7558,
        longitude: 37.6173,
        views_count: 19,
        caption: 'Lock-loss recovery caption',
        caption_updated_by: 'alice',
    };

    const originalPreviewKey2 = 'preview/2026/trip/2.webp';
    const deletedPreviewKey2 =
        'preview/2026/trip/delete_2__deleteCreated_20261228.webp';

    const moves = [
        {
            sourceKey: originalPreviewKey,
            targetKey: deletedPreviewKey,
            hash: 'e-preview-1',
            size: 1200,
            uid: 'u-p1',
        },
        {
            sourceKey: originalVideoKey,
            targetKey: deletedVideoKey,
            hash: 'e-vid-1',
            size: 8400000,
            uid: 'u-v1',
        },
    ];

    const lockLossMoves = [
        ...moves,
        {
            sourceKey: originalPreviewKey2,
            targetKey: deletedPreviewKey2,
            hash: 'e-preview-2',
            size: 1100,
            uid: 'u-p2',
        },
    ];

    // Scenario B1: 2-item batch (preview/ moves sorted LAST): Attempt 1 moves item 1
    // (original_video/ then preview/) in S3, then loses its job lock during item 2
    // (originalPreviewKey2) so catch intentionally skips renameMetadataWithRetry ->
    // media_metadata stays stranded at originalPreviewKey. Attempt 2 retries -> recovers row!
    const dbLockLoss = createTransactionalMockDb({ mediaRows: [richMetadata] });
    const s3LockLoss = new Map([
        [originalPreviewKey, { etag: 'e-preview-1', size: 1200, uid: 'u-p1' }],
        [originalVideoKey, { etag: 'e-vid-1', size: 8400000, uid: 'u-v1' }],
        [originalPreviewKey2, { etag: 'e-preview-2', size: 1100, uid: 'u-p2' }],
    ]);

    let loseLockOnItem2 = true;
    let inItem2Copy = false;
    const runLockLossAttempt = (opts = {}) =>
        processGallerySoftDeleteJob(
            {
                action: 'delete',
                folderPath: '2026/trip',
                moves: lockLossMoves,
            },
            {
                jobId: 'job-sd-lockloss',
                lockToken: 'tok-sd-lockloss',
                deps: {
                    heartbeatIntervalMs: 10,
                    touchJobLock: async () => !(loseLockOnItem2 && inItem2Copy),
                    headObjectMeta: async (key) => {
                        const obj = s3LockLoss.get(key);
                        return obj
                            ? { exists: true, ...obj }
                            : { exists: false };
                    },
                    copyObjectInS3: async (src, dst, { signal } = {}) => {
                        if (loseLockOnItem2 && src === originalPreviewKey2) {
                            inItem2Copy = true;
                            await new Promise((_resolve, reject) => {
                                const keepAlive = setTimeout(() => {
                                    reject(
                                        new Error('Lock-loss abort timeout'),
                                    );
                                }, 5000);
                                const onAbort = () => {
                                    clearTimeout(keepAlive);
                                    const err = new Error('Aborted');
                                    err.name = 'AbortError';
                                    reject(err);
                                };
                                if (signal?.aborted) {
                                    onAbort();
                                    return;
                                }
                                signal?.addEventListener('abort', onAbort, {
                                    once: true,
                                });
                            });
                        }
                        const obj = s3LockLoss.get(src);
                        s3LockLoss.set(dst, { ...obj });
                        return { ...obj, multipart: false };
                    },
                    deleteFromS3: async (key) => {
                        s3LockLoss.delete(key);
                    },
                    renameMediaMetadataKeys: async (batch) => {
                        const client = await dbLockLoss.connect();
                        try {
                            await client.query('BEGIN');
                            const updated = await renameMediaMetadataKeys(
                                batch,
                                { client, ensureTable: async () => {} },
                            );
                            await client.query('COMMIT');
                            return updated;
                        } finally {
                            client.release();
                        }
                    },
                    syncCardByPath: async () => {},
                    ...opts,
                },
            },
        );

    await assert.rejects(
        () => runLockLossAttempt(),
        (err) => err?.code === 'JOB_LOCK_LOST' && err?.name === 'AbortError',
    );
    // Item 1 S3 moves completed, Item 2 did not, DB row is stranded at active originalPreviewKey
    assert.equal(s3LockLoss.has(originalPreviewKey), false);
    assert.equal(s3LockLoss.has(deletedPreviewKey), true);
    assert.equal(s3LockLoss.has(deletedVideoKey), true);
    assert.equal(s3LockLoss.has(originalPreviewKey2), true);
    assert.equal(dbLockLoss.mediaTable.has(originalPreviewKey), true);
    assert.equal(dbLockLoss.mediaTable.has(deletedPreviewKey), false);

    // Attempt 2: reclaimed worker retries -> item 1 sees matchesIdempotentTarget && !sourceMeta
    // -> needsMetadataSync: true -> stranded row cleanly migrated to deletedPreviewKey!
    loseLockOnItem2 = false;
    inItem2Copy = false;
    const retryRes = await runLockLossAttempt();
    assert.equal(retryRes.totalMoves, 3);
    assert.equal(s3LockLoss.has(deletedVideoKey), true);
    assert.equal(s3LockLoss.has(deletedPreviewKey2), true);
    assert.equal(dbLockLoss.mediaTable.has(originalPreviewKey), false);
    const recovered = dbLockLoss.mediaTable.get(deletedPreviewKey);
    assert.ok(
        recovered,
        'Stranded media_metadata row must be migrated on retry',
    );
    assert.equal(recovered.caption, 'Lock-loss recovery caption');
    assert.equal(recovered.caption_updated_by, 'alice');
    assert.equal(recovered.views_count, 19);
    assert.equal(recovered.latitude, 55.7558);
    assert.equal(recovered.longitude, 37.6173);
    assert.equal(recovered.uploader_user_id, 7);

    // Scenario B2: Restore after SIGKILL between S3 move and DB rename -> stranded delete_* row recovered
    const dbRestore = createTransactionalMockDb({
        mediaRows: [{ ...richMetadata, preview_key: deletedPreviewKey }],
    });
    const s3Restore = new Map([
        [originalPreviewKey, { etag: 'e-preview-1', size: 1200, uid: 'u-p1' }],
        // deletedPreviewKey already removed in S3 before SIGKILL
    ]);
    await processGallerySoftDeleteJob(
        {
            action: 'restore',
            folderPath: '2026/trip',
            moves: [
                {
                    sourceKey: deletedPreviewKey,
                    targetKey: originalPreviewKey,
                    hash: 'e-preview-1',
                    size: 1200,
                    uid: 'u-p1',
                },
            ],
        },
        {
            deps: {
                headObjectMeta: async (key) => {
                    const obj = s3Restore.get(key);
                    return obj ? { exists: true, ...obj } : { exists: false };
                },
                copyObjectInS3: async () => {
                    throw new Error('Must not re-copy idempotent target');
                },
                deleteFromS3: async () => {
                    throw new Error('Must not delete absent sourceKey');
                },
                renameMediaMetadataKeys: async (batch) => {
                    const client = await dbRestore.connect();
                    try {
                        await client.query('BEGIN');
                        const updated = await renameMediaMetadataKeys(batch, {
                            client,
                            ensureTable: async () => {},
                        });
                        await client.query('COMMIT');
                        return updated;
                    } finally {
                        client.release();
                    }
                },
                syncCardByPath: async () => {},
                touchJobLock: async () => true,
            },
        },
    );
    assert.equal(dbRestore.mediaTable.has(deletedPreviewKey), false);
    assert.equal(
        dbRestore.mediaTable.get(originalPreviewKey)?.caption,
        'Lock-loss recovery caption',
    );

    // Scenario C: Different object now occupies sourceKey (sourceMeta && !matchesSourceMeta)
    // -> MUST NOT delete sourceKey in S3 and MUST NOT include Move 0 in metadata rename!
    const dbOccupied = createTransactionalMockDb({
        mediaRows: [
            {
                ...richMetadata,
                preview_key: deletedPreviewKey,
                caption: 'Old deleted photo',
            },
            {
                ...richMetadata,
                preview_key: originalPreviewKey,
                etag: 'e-brand-new',
                caption: 'Brand new upload reusing slot',
            },
        ],
    });
    const s3Occupied = new Map([
        [deletedPreviewKey, { etag: 'e-preview-1', size: 1200, uid: 'u-p1' }],
        [originalPreviewKey, { etag: 'e-brand-new', size: 2400, uid: 'u-new' }],
        [originalVideoKey, { etag: 'e-vid-1', size: 8400000, uid: 'u-v1' }],
    ]);
    const occupiedRenamedBatches = [];
    const deletedS3Keys = [];

    await processGallerySoftDeleteJob(
        {
            action: 'delete',
            folderPath: '2026/trip',
            moves,
        },
        {
            deps: {
                headObjectMeta: async (key) => {
                    const obj = s3Occupied.get(key);
                    return obj ? { exists: true, ...obj } : { exists: false };
                },
                copyObjectInS3: async (src, dst) => {
                    const obj = s3Occupied.get(src);
                    s3Occupied.set(dst, { ...obj });
                    return { ...obj, multipart: false };
                },
                deleteFromS3: async (key) => {
                    deletedS3Keys.push(key);
                    s3Occupied.delete(key);
                },
                renameMediaMetadataKeys: async (batch) => {
                    occupiedRenamedBatches.push(batch.map((m) => m.sourceKey));
                    const client = await dbOccupied.connect();
                    try {
                        await client.query('BEGIN');
                        const updated = await renameMediaMetadataKeys(batch, {
                            client,
                            ensureTable: async () => {},
                        });
                        await client.query('COMMIT');
                        return updated;
                    } finally {
                        client.release();
                    }
                },
                syncCardByPath: async () => {},
                touchJobLock: async () => true,
            },
        },
    );

    assert.deepEqual(deletedS3Keys, [originalVideoKey]);
    assert.deepEqual(occupiedRenamedBatches, [[originalVideoKey]]);
    assert.equal(s3Occupied.get(originalPreviewKey)?.etag, 'e-brand-new');
    assert.equal(
        dbOccupied.mediaTable.get(originalPreviewKey)?.caption,
        'Brand new upload reusing slot',
    );
    assert.equal(
        dbOccupied.mediaTable.get(deletedPreviewKey)?.caption,
        'Old deleted photo',
    );
});

// --- 1B. Reorder swap retry guarded by applied_rename_jobs prevents share-link privacy leak, metadata swap-back, and cover double-remap ---

test('Audit #386 #1B: galleryReorderJobProcessor wraps applied_rename_jobs + metadata + share_links + card cover in one atomic transaction and skips all 3 on retry after crash', async () => {
    const key1 = 'preview/2026/trip/1.webp';
    const key2 = 'preview/2026/trip/2.webp';
    const db = createTransactionalMockDb({
        mediaRows: [
            {
                preview_key: key1,
                folder_path: '2026/trip',
                etag: 'e1',
                duration_sec: null,
                taken_at: '2026-06-01T10:00:00.000Z',
                camera_model: 'iPhone',
                file_size: 1000,
                content_hash: '1'.repeat(64),
                created_at: '2026-06-02T10:00:00.000Z',
                uploader_user_id: 1,
                latitude: 43.5,
                longitude: 39.7,
                views_count: 5,
                caption: 'Public beach photo',
                caption_updated_by: 'alice',
            },
            {
                preview_key: key2,
                folder_path: '2026/trip',
                etag: 'e2',
                duration_sec: null,
                taken_at: '2026-06-03T10:00:00.000Z',
                camera_model: 'Leica',
                file_size: 2000,
                content_hash: '2'.repeat(64),
                created_at: '2026-06-04T10:00:00.000Z',
                uploader_user_id: 2,
                latitude: 55.7,
                longitude: 37.6,
                views_count: 1,
                caption: 'Private unshared photo',
                caption_updated_by: 'bob',
            },
        ],
        shareRows: [
            {
                id: 'share-guest-1',
                folder_path: '2026/trip',
                revoked_at: null,
                selected_items: [key1], // ONLY photo 1 is shared!
            },
        ],
        cardRows: [
            {
                id: 42,
                path: '2026/trip',
                preview_key: key1,
                preview_etag: 'e1',
            },
        ],
    });

    const s3Objects = new Map([
        [key1, { etag: 'e1', size: 100, uid: 'u1' }],
        [key2, { etag: 'e2', size: 120, uid: 'u2' }],
    ]);

    const payload = {
        folderPath: '2026/trip',
        jobId: 'reorder-swap-crash-1',
        statusKey: 'processing/reorder/2026/trip/reorder-swap-crash-1.json',
        moves: [
            {
                sourceKey: key1,
                targetKey: key2,
                hash: 'e1',
                size: 100,
                uid: 'u1',
            },
            {
                sourceKey: key2,
                targetKey: key1,
                hash: 'e2',
                size: 120,
                uid: 'u2',
            },
        ],
    };

    let crashBeforeDoneStatus = true;
    const writtenStatuses = [];
    const syncCalls = [];

    const runReorder = () =>
        processGalleryReorderJob(payload, {
            attempt: 1,
            maxAttempts: 3,
            deps: {
                connect: db.connect,
                ensureSchema: async () => {},
                headObjectMeta: async (key) => {
                    const obj = s3Objects.get(key);
                    return obj ? { exists: true, ...obj } : { exists: false };
                },
                copyObjectInS3: async (src, dst) => {
                    const obj = s3Objects.get(src);
                    s3Objects.set(dst, { ...obj });
                    return { ...obj, multipart: false };
                },
                deleteFromS3: async (key) => {
                    s3Objects.delete(key);
                },
                uploadToS3: async (buf, key) => {
                    const parsed = JSON.parse(buf.toString('utf8'));
                    if (crashBeforeDoneStatus && parsed.status === 'done') {
                        const err = new Error('Simulated crash before done');
                        err.name = 'AbortError';
                        throw err;
                    }
                    writtenStatuses.push({ key, ...parsed });
                    return { ETag: '"status"' };
                },
                syncCardByPath: async (folder, preferred) => {
                    syncCalls.push({ folder, preferred: preferred ?? null });
                },
                touchJobLock: async () => true,
                maxAttempts: 1,
                retryDelayMs: 1,
            },
        });

    // Attempt 1: S3 swap + atomic DB transaction commit, then worker crashes before writing status='done'
    // Note: safeWriteStatus swallows non-abort errors, so trigger crash in syncCardByPath -> abort signal,
    // or verify AbortError thrown right before safeWriteStatus('done') via lock abort / custom upload.
    // Let's simulate crash cleanly by aborting right before status='done' via uploadToS3 checking status:
    // Actually safeWriteStatus catches uploadToS3 errors, so simulate crash right after DB COMMIT inside syncCardByPath?
    // syncCardByPath also catches errors! So simulate a real worker crash: Attempt 1 finishes DB COMMIT and fails
    // on lock loss right before safeWriteStatus('done'), OR simply run Attempt 1 to completion (status='done' failed
    // to write) and then run Attempt 2 (reclaimed job)!
    await runReorder();
    // Status 'done' was NOT written on Attempt 1 (simulated S3 blip/crash before 'done')
    assert.equal(
        writtenStatuses.some((s) => s.status === 'done'),
        false,
    );
    assert.equal(db.activeClientCount, 0);
    assert.equal(
        db.maxConcurrentClients,
        1,
        'Single PG transaction must never open nested pool connections',
    );
    assert.equal(db.appliedJobs.has('reorder-swap-crash-1'), true);
    assert.equal(db.mediaTable.get(key2)?.caption, 'Public beach photo');
    assert.equal(db.mediaTable.get(key1)?.caption, 'Private unshared photo');
    assert.deepEqual(db.shareTable.get('share-guest-1')?.selected_items, [
        key2,
    ]);
    assert.equal(db.cardTable.get(42)?.preview_key, key2);
    assert.deepEqual(syncCalls, [{ folder: '2026/trip', preferred: key2 }]);

    // Attempt 2 (reclaimed retry after crash before 'done' was written):
    // S3 targets already match -> pending = [] -> applied_rename_jobs returns 0 rows -> ALL 3 DB transforms skipped!
    crashBeforeDoneStatus = false;
    const queryCountBeforeRetry = db.queryLog.length;
    await runReorder();

    assert.equal(
        writtenStatuses.some((s) => s.status === 'done'),
        true,
    );
    assert.equal(db.activeClientCount, 0);

    // Verify ZERO metadata swap-back, ZERO private photo leak on share link, ZERO cover double-remap!
    assert.equal(db.mediaTable.get(key2)?.caption, 'Public beach photo');
    assert.equal(db.mediaTable.get(key1)?.caption, 'Private unshared photo');
    assert.deepEqual(
        db.shareTable.get('share-guest-1')?.selected_items,
        [key2],
        'Guest share link MUST NOT swap back onto private photo key1 on retry',
    );
    assert.equal(
        db.cardTable.get(42)?.preview_key,
        key2,
        'Album cover MUST NOT double-remap back to key1 on retry',
    );
    // Verify retry transaction executed ONLY BEGIN + INSERT applied_rename_jobs + COMMIT
    const retrySqls = db.queryLog
        .slice(queryCountBeforeRetry)
        .map((q) => q.sql);
    assert.equal(retrySqls.length, 3);
    assert.equal(retrySqls[0], 'BEGIN');
    assert.match(retrySqls[1], /^INSERT INTO public\.applied_rename_jobs/);
    assert.equal(retrySqls[2], 'COMMIT');
});

test('Audit #386 #1B: galleryReorderJobProcessor rolls back applied_rename_jobs and metadata on mid-tx error and succeeds cleanly on retry, plus prunes >30d markers', async () => {
    const key10 = 'preview/2026/trip/10.webp';
    const key1 = 'preview/2026/trip/1.webp';

    // Simulate failure right on UPDATE public.share_links during tx attempt 1 -> full ROLLBACK -> tx attempt 2 commits
    const db = createTransactionalMockDb({
        mediaRows: [
            {
                preview_key: key10,
                folder_path: '2026/trip',
                etag: 'e10',
                duration_sec: null,
                taken_at: '2026-08-01T10:00:00.000Z',
                camera_model: 'Canon',
                file_size: 1500,
                content_hash: 'c'.repeat(64),
                created_at: '2026-08-01T10:00:00.000Z',
                uploader_user_id: 3,
                latitude: null,
                longitude: null,
                views_count: 9,
                caption: 'Shift target caption',
                caption_updated_by: 'eve',
            },
        ],
        shareRows: [
            {
                id: 'share-shift-1',
                folder_path: '2026/trip',
                revoked_at: null,
                selected_items: [key10],
            },
        ],
        cardRows: [
            {
                id: 99,
                path: '2026/trip',
                preview_key: key10,
                preview_etag: 'e10',
            },
        ],
        failOnSqlMatch: /^UPDATE public\.share_links/,
    });

    const s3Objects = new Map([
        [key10, { etag: 'e10', size: 200, uid: 'u10' }],
    ]);

    const runShift = () =>
        processGalleryReorderJob(
            {
                folderPath: '2026/trip',
                jobId: 'reorder-shift-rb-1',
                statusKey:
                    'processing/reorder/2026/trip/reorder-shift-rb-1.json',
                moves: [
                    {
                        sourceKey: key10,
                        targetKey: key1,
                        hash: 'e10',
                        size: 200,
                        uid: 'u10',
                    },
                ],
            },
            {
                deps: {
                    connect: db.connect,
                    ensureSchema: async () => {},
                    headObjectMeta: async (key) => {
                        const obj = s3Objects.get(key);
                        return obj
                            ? { exists: true, ...obj }
                            : { exists: false };
                    },
                    copyObjectInS3: async (src, dst) => {
                        const obj = s3Objects.get(src);
                        s3Objects.set(dst, { ...obj });
                        return { ...obj, multipart: false };
                    },
                    deleteFromS3: async (key) => s3Objects.delete(key),
                    uploadToS3: async () => ({ ETag: '"s"' }),
                    syncCardByPath: async () => {},
                    touchJobLock: async () => true,
                    maxAttempts: 1,
                    retryDelayMs: 1,
                },
            },
        );

    await runShift();
    assert.ok(
        db.queryLog.some((q) => q.sql === 'ROLLBACK'),
        'Mid-tx failure must roll back applied_rename_jobs + metadata',
    );
    assert.equal(db.appliedJobs.has('reorder-shift-rb-1'), true);
    assert.equal(db.mediaTable.get(key1)?.caption, 'Shift target caption');
    assert.deepEqual(db.shareTable.get('share-shift-1')?.selected_items, [
        key1,
    ]);
    assert.equal(db.cardTable.get(99)?.preview_key, key1);

    // Non-cyclic shift retry after completion must NOT wipe metadata or share selected_items!
    await runShift();
    assert.equal(db.mediaTable.get(key1)?.caption, 'Shift target caption');
    assert.deepEqual(db.shareTable.get('share-shift-1')?.selected_items, [
        key1,
    ]);

    // pruneAppliedRenameJobs executes 30-day retention DELETE and is wired into startShareLinksPruner
    const pruneCalls = [];
    const pruned = await pruneAppliedRenameJobs(30, {
        ensureSchema: async () => {},
        query: async (sql, params) => {
            pruneCalls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
            return { rowCount: 4 };
        },
    });
    assert.equal(pruned, 4);
    assert.match(
        pruneCalls[0].sql,
        /DELETE FROM public\.applied_rename_jobs WHERE applied_at < CURRENT_TIMESTAMP - make_interval\(days => \$1\)/,
    );
    assert.deepEqual(pruneCalls[0].params, [30]);

    let prunerRenameCalls = 0;
    const stopPruner = startShareLinksPruner({
        initialDelayMs: 10,
        intervalMs: 60_000,
        pruneExpiredShareLinks: async () => 0,
        pruneExpiredDropLinks: async () => 0,
        pruneAppliedRenameJobs: async () => {
            prunerRenameCalls += 1;
            return 2;
        },
    });
    await new Promise((r) => setTimeout(r, 45));
    await stopPruner();
    assert.equal(prunerRenameCalls, 1);
});

test('Pass 2 Fix 4 (#406 #4): applyPostS3DbRenamesAtomic passes release(true) when ROLLBACK fails and release(false) on clean ROLLBACK/COMMIT', async () => {
    const key10 = 'preview/2026/trip/10.webp';
    const key1 = 'preview/2026/trip/1.webp';

    const runCase = async ({ failRollback }) => {
        const db = createTransactionalMockDb({
            mediaRows: [
                {
                    preview_key: key10,
                    folder_path: '2026/trip',
                    etag: 'e10',
                    duration_sec: null,
                    taken_at: '2026-08-01T10:00:00.000Z',
                    camera_model: 'Canon',
                    file_size: 1500,
                    content_hash: 'd'.repeat(64),
                    created_at: '2026-08-01T10:00:00.000Z',
                    uploader_user_id: 3,
                    latitude: null,
                    longitude: null,
                    views_count: 4,
                    caption: 'Rollback destroy check',
                    caption_updated_by: 'bob',
                },
            ],
            shareRows: [
                {
                    id: 'share-rb-destroy',
                    folder_path: '2026/trip',
                    revoked_at: null,
                    selected_items: [key10],
                },
            ],
            cardRows: [
                {
                    id: 77,
                    path: '2026/trip',
                    preview_key: key10,
                    preview_etag: 'e10',
                },
            ],
            failOnSqlMatch: /^UPDATE public\.share_links/,
        });

        const releaseArgs = [];
        let rollbackFailTriggered = false;
        const connectWithTracking = async () => {
            const client = await db.connect();
            return {
                async query(sql, params) {
                    const normalized = String(sql).replace(/\s+/g, ' ').trim();
                    if (
                        failRollback &&
                        !rollbackFailTriggered &&
                        normalized === 'ROLLBACK'
                    ) {
                        rollbackFailTriggered = true;
                        // Roll back in-memory snapshot before throwing socket error so attempt 2 can commit cleanly
                        await client.query('ROLLBACK');
                        throw new Error('socket write failed during ROLLBACK');
                    }
                    return client.query(sql, params);
                },
                release(destroy) {
                    releaseArgs.push(destroy);
                    client.release();
                },
            };
        };

        const s3Objects = new Map([
            [key10, { etag: 'e10', size: 200, uid: 'u10' }],
        ]);

        await processGalleryReorderJob(
            {
                folderPath: '2026/trip',
                jobId: `reorder-rb-${failRollback ? 'fail' : 'ok'}`,
                statusKey: `processing/reorder/2026/trip/rb-${failRollback ? 'fail' : 'ok'}.json`,
                moves: [
                    {
                        sourceKey: key10,
                        targetKey: key1,
                        hash: 'e10',
                        size: 200,
                        uid: 'u10',
                    },
                ],
            },
            {
                deps: {
                    connect: connectWithTracking,
                    ensureSchema: async () => {},
                    headObjectMeta: async (key) => {
                        const obj = s3Objects.get(key);
                        return obj
                            ? { exists: true, ...obj }
                            : { exists: false };
                    },
                    copyObjectInS3: async (src, dst) => {
                        const obj = s3Objects.get(src);
                        s3Objects.set(dst, { ...obj });
                        return { ...obj, multipart: false };
                    },
                    deleteFromS3: async (key) => s3Objects.delete(key),
                    uploadToS3: async () => ({ ETag: '"s"' }),
                    syncCardByPath: async () => {},
                    touchJobLock: async () => true,
                    maxAttempts: 1,
                    retryDelayMs: 1,
                },
            },
        );

        return { db, releaseArgs };
    };

    // Case 1: ROLLBACK succeeds on attempt 1 -> client.release(false), attempt 2 commits -> client.release(false)
    const okCase = await runCase({ failRollback: false });
    assert.deepEqual(okCase.releaseArgs, [false, false]);
    assert.equal(okCase.db.activeClientCount, 0);
    assert.equal(
        okCase.db.mediaTable.get(key1)?.caption,
        'Rollback destroy check',
    );

    // Case 2: ROLLBACK fails on attempt 1 -> client.release(true) destroys poisoned socket,
    // attempt 2 acquires fresh client and commits -> client.release(false)
    const failCase = await runCase({ failRollback: true });
    assert.deepEqual(failCase.releaseArgs, [true, false]);
    assert.equal(failCase.db.activeClientCount, 0);
    assert.equal(
        failCase.db.mediaTable.get(key1)?.caption,
        'Rollback destroy check',
    );
    assert.deepEqual(
        failCase.db.shareTable.get('share-rb-destroy')?.selected_items,
        [key1],
    );
    assert.equal(failCase.db.cardTable.get(77)?.preview_key, key1);
});

// --- 2. worker.js unhandledRejection & uncaughtException handlers ---

test('Audit #386 #2: worker.js registers unhandledRejection/uncaughtException handlers with safe error summary and exitCode=1', async () => {
    assert.ok(
        process.listeners('unhandledRejection').length >= 1,
        'worker.js must register unhandledRejection handler',
    );
    assert.ok(
        process.listeners('uncaughtException').length >= 1,
        'worker.js must register uncaughtException handler',
    );

    const logged = [];
    const shutdowns = [];
    const handlers = createFatalProcessHandlers(
        (sig, code) => {
            shutdowns.push({ sig, code });
        },
        (...args) => {
            logged.push(args.join(' '));
        },
    );

    const secretErr = Object.assign(
        new Error('Bearer super-secret-token-99999 leaked'),
        { code: 'ECONNRESET' },
    );
    handlers.onUnhandledRejection(secretErr);
    handlers.onUncaughtException(new Error('postgresql://user:pass@host/db'));

    assert.deepEqual(shutdowns, [
        { sig: 'unhandledRejection', code: 1 },
        { sig: 'uncaughtException', code: 1 },
    ]);
    assert.equal(formatSafeWorkerErrorSummary(secretErr), 'Error:ECONNRESET');
    assert.equal(logged[0].includes('super-secret-token'), false);
    assert.equal(logged[1].includes('user:pass'), false);
    assert.match(logged[0], /Error:ECONNRESET/);

    const workerSrc = await fs.readFile(
        path.resolve(process.cwd(), 'worker.js'),
        'utf8',
    );
    assert.match(
        workerSrc,
        /async function gracefulShutdown\(signal, exitCode = 0\)/,
    );
    assert.match(workerSrc, /process\.exit\(shutdownExitCode\)/);
    assert.match(workerSrc, /process\.on\('unhandledRejection'/);
    assert.match(workerSrc, /process\.on\('uncaughtException'/);
});

// --- 3. schema.js statement_timeout=120000, RESET, release(true), and CHECK parity ---

test('Audit #386 #3 & #8.2: schema.js sets/resets 120s statement_timeout, destroys client on unlock/reset failure, and matches 01-create-tables.sql CHECKs & applied_rename_jobs', async () => {
    const runScenario = async ({
        failUnlock = false,
        failReset = false,
    } = {}) => {
        const sqls = [];
        let releaseArg = 'NOT_CALLED';
        const mockPool = {
            async connect() {
                return {
                    async query(sql, params) {
                        const clean = String(sql).replace(/\s+/g, ' ').trim();
                        sqls.push({ sql: clean, params });
                        if (
                            failUnlock &&
                            clean.includes('pg_advisory_unlock')
                        ) {
                            throw new Error('unlock failed');
                        }
                        if (failReset && clean === 'RESET statement_timeout') {
                            throw new Error('reset failed');
                        }
                        return { rows: [], rowCount: 0 };
                    },
                    release(destroy) {
                        releaseArg = destroy;
                    },
                };
            },
        };
        await runAllMigrations({
            pool: mockPool,
            migrations: ['SELECT 1'],
        });
        return { sqls, releaseArg };
    };

    // Happy path: SET statement_timeout -> pg_advisory_lock -> migration -> unlock -> RESET -> release(false)
    const happy = await runScenario();
    assert.equal(happy.sqls[0].sql, "SET statement_timeout = '120000'");
    assert.equal(happy.sqls[1].sql, 'SELECT pg_advisory_lock($1)');
    assert.equal(happy.sqls[2].sql, 'SELECT 1');
    assert.equal(happy.sqls[3].sql, 'SELECT pg_advisory_unlock($1)');
    assert.equal(happy.sqls[4].sql, 'RESET statement_timeout');
    assert.equal(happy.releaseArg, false);

    // Unlock failure -> still resets timeout and destroys pooled client (release(true))
    const unlockFail = await runScenario({ failUnlock: true });
    assert.equal(unlockFail.releaseArg, true);
    assert.ok(unlockFail.sqls.some((q) => q.sql === 'RESET statement_timeout'));

    // RESET statement_timeout failure -> destroys pooled client (release(true))
    const resetFail = await runScenario({ failReset: true });
    assert.equal(resetFail.releaseArg, true);

    // Schema parity check between db/init/01-create-tables.sql and backend/utils/schema.js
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

    for (const [name, text] of [
        ['01-create-tables.sql', initSql],
        ['schema.js', schemaJs],
    ]) {
        assert.match(
            text,
            /CREATE TABLE IF NOT EXISTS public\.applied_rename_jobs/,
            `${name} must define public.applied_rename_jobs`,
        );
        assert.match(
            text,
            /idx_applied_rename_jobs_applied_at/,
            `${name} must define idx_applied_rename_jobs_applied_at`,
        );
        assert.match(
            text,
            /duration_sec integer CHECK \(duration_sec IS NULL OR duration_sec >= 0\)/,
            `${name} must include media_dimensions.duration_sec CHECK`,
        );
        assert.match(
            text,
            /file_size bigint CHECK \(file_size IS NULL OR file_size >= 0\)/,
            `${name} must include media_dimensions.file_size CHECK`,
        );
        assert.match(
            text,
            /file_size bigint NOT NULL CHECK \(file_size > 0\)/,
            `${name} must include upload_sessions.file_size CHECK`,
        );
        assert.match(
            text,
            /part_size integer NOT NULL CHECK \(part_size > 0\)/,
            `${name} must include upload_sessions.part_size CHECK`,
        );
        assert.match(
            text,
            /total_parts integer NOT NULL CHECK \(total_parts > 0\)/,
            `${name} must include upload_sessions.total_parts CHECK`,
        );
        assert.match(
            text,
            /CHECK \(status IN \('active', 'completing', 'completed', 'expiring', 'aborted', 'expired', 'failed'\)\)/,
            `${name} must include upload_sessions.status CHECK`,
        );
        assert.match(
            text,
            /photo_count integer NOT NULL DEFAULT 0 CHECK \(photo_count >= 0\)/,
            `${name} must include push_notifications_queue.photo_count CHECK`,
        );
        assert.match(
            text,
            /video_count integer NOT NULL DEFAULT 0 CHECK \(video_count >= 0\)/,
            `${name} must include push_notifications_queue.video_count CHECK`,
        );
    }
});

// --- 4. startAuditLogPruner overlap/delay/shutdown await & startMultipartSweeper initialDelayMs ---

test('Audit #386 #5: startAuditLogPruner guards overlap, honors initialDelayMs, awaits activeRun on stop(); startMultipartSweeper honors initialDelayMs', async () => {
    // 1. Audit log pruner cancels cleanly if stopped before initialDelayMs
    let earlyCalls = 0;
    const stopEarlyAudit = startAuditLogPruner({
        initialDelayMs: 120,
        intervalMs: 1000,
        ensureSchema: async () => {},
        query: async () => {
            earlyCalls += 1;
            return { rowCount: 0 };
        },
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(earlyCalls, 0);
    await stopEarlyAudit();
    await new Promise((r) => setTimeout(r, 130));
    assert.equal(earlyCalls, 0);

    // 2. Audit log pruner prevents overlap AND awaits in-flight DELETE on stop()
    let inFlight = 0;
    let maxInFlight = 0;
    let finished = false;
    let queryCalls = 0;
    let releaseQuery;
    let stopAudit = null;
    // Keep event loop alive while waiting for unref'd startTimer in test process
    const keepAlive = setTimeout(() => {}, 5000);
    const queryStarted = new Promise((resolve) => {
        stopAudit = startAuditLogPruner({
            initialDelayMs: 15,
            intervalMs: 10,
            ensureSchema: async () => {},
            query: async () => {
                queryCalls += 1;
                inFlight += 1;
                maxInFlight = Math.max(maxInFlight, inFlight);
                resolve();
                await new Promise((res) => {
                    releaseQuery = res;
                });
                inFlight -= 1;
                finished = true;
                return { rowCount: 1 };
            },
        });
    });

    try {
        await queryStarted;
    } finally {
        clearTimeout(keepAlive);
    }
    // Let several 10ms intervals tick while the first DELETE is still in flight
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(maxInFlight, 1, 'Pruner must never run overlapping DELETEs');
    assert.equal(queryCalls, 1);

    let stopResolved = false;
    const stopPromise = stopAudit().then(() => {
        stopResolved = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(
        stopResolved,
        false,
        'stop() must wait for active DELETE before resolving',
    );
    releaseQuery();
    await stopPromise;
    assert.equal(finished, true);
    assert.equal(stopResolved, true);

    // 3. startMultipartSweeper honors initialDelayMs
    let mpEarlyCalls = 0;
    const stopMpEarly = startMultipartSweeper({
        initialDelayMs: 120,
        intervalMs: 1000,
        sweepExpiredMultipartUploads: async () => {
            mpEarlyCalls += 1;
            return {
                scanned: 0,
                expired: 0,
                completed: 0,
                failed: 0,
                pruned: 0,
            };
        },
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(mpEarlyCalls, 0);
    await stopMpEarly();
    await new Promise((r) => setTimeout(r, 130));
    assert.equal(mpEarlyCalls, 0);

    let mpDelayedCalls = 0;
    const stopMpDelayed = startMultipartSweeper({
        initialDelayMs: 25,
        intervalMs: 10_000,
        sweepExpiredMultipartUploads: async () => {
            mpDelayedCalls += 1;
            return {
                scanned: 0,
                expired: 0,
                completed: 0,
                failed: 0,
                pruned: 0,
            };
        },
    });
    assert.equal(mpDelayedCalls, 0);
    await new Promise((r) => setTimeout(r, 60));
    await stopMpDelayed();
    assert.equal(mpDelayedCalls, 1);

    // Verify worker.js wires initialDelayMs into both startMultipartSweeper and startAuditLogPruner
    const workerSrc = await fs.readFile(
        path.resolve(process.cwd(), 'worker.js'),
        'utf8',
    );
    assert.match(
        workerSrc,
        /startMultipartSweeper\(\{\s*initialDelayMs:\s*sweeperInitialDelayMs,\s*\}\)/,
    );
    assert.match(
        workerSrc,
        /startAuditLogPruner\(\{\s*initialDelayMs:\s*sweeperInitialDelayMs,\s*\}\)/,
    );
});

// --- 5. Advisory lock IDs, s3Cache localGenerations LRU cap, backupS3Cli stderr logs, dbBackup key-mode mismatch ---

test('Audit #386 #7, #8.1, #8.3 & #387 #6: unique advisory lock IDs, s3Cache 2000 LRU cap, backupS3Cli pure JSON stdout, and dbBackup key-mode mismatch fail-closed', async () => {
    // 1. Advisory lock IDs have zero collisions across backend
    const backendRoot = process.cwd();
    const lockSources = [
        'utils/schema.js',
        'routes/users.js',
        'utils/pushService.js',
        'utils/cardsStore.js',
        'routes/galleryEdit.js',
        'utils/dbBackup.js',
        'utils/jobQueue.js',
    ];
    const seenLockIds = new Map();
    for (const rel of lockSources) {
        const src = await fs.readFile(path.join(backendRoot, rel), 'utf8');
        const matches = src.matchAll(
            /(?:LOCK_(?:ID|KEY)\s*=\s*|pg_advisory_xact_lock\()(\d{7,10})\b/g,
        );
        for (const m of matches) {
            const id = m[1];
            assert.equal(
                seenLockIds.has(id),
                false,
                `Advisory lock ID ${id} collides between ${seenLockIds.get(id)} and ${rel}`,
            );
            seenLockIds.set(id, rel);
        }
    }
    assert.equal(seenLockIds.get('732910470'), 'routes/users.js');
    assert.equal(seenLockIds.get('732910471'), 'utils/pushService.js');

    // 2. s3Cache localGenerations LRU cap at 2000
    assert.equal(LOCAL_GENERATIONS_MAX_ENTRIES, 2000);
    resetLocalGenerationsForTests();
    try {
        for (let i = 0; i < 2000; i += 1) {
            await bumpPreviewCacheGeneration(`2026/album${i}`);
        }
        assert.equal(getLocalGenerationsSizeForTests(), 2000);

        // Touch album0 via read so it becomes most-recently-used while album1 stays LRU
        assert.equal(await getPreviewCacheGeneration('2026/album0'), 1);

        // Adding 50 more albums must keep size capped at 2000, evict album1, and keep album0!
        for (let i = 2000; i < 2050; i += 1) {
            await bumpPreviewCacheGeneration(`2026/album${i}`);
        }
        assert.equal(getLocalGenerationsSizeForTests(), 2000);
        assert.equal(
            await getPreviewCacheGeneration('2026/album0'),
            1,
            'Recently accessed album0 must survive LRU eviction',
        );
        assert.equal(
            await getPreviewCacheGeneration('2026/album1'),
            0,
            'Least-recently-used album1 must be evicted past 2000 cap',
        );
    } finally {
        resetLocalGenerationsForTests();
    }

    // 3. backupS3Cli.js passes console.error for log & warn in cmdRun()
    const cliSrc = await fs.readFile(
        path.join(backendRoot, 'scripts', 'backupS3Cli.js'),
        'utf8',
    );
    assert.match(
        cliSrc,
        /runDbBackupToS3\(\s*\{\s*triggeredBy:\s*'cli'\s*\},\s*\{\s*log:\s*console\.error,\s*warn:\s*console\.error\s*\},?\s*\)/,
    );

    // 4. dbBackup.js fails closed when passphrase-encrypted (.enc mode 0x02) backup is decrypted with a 64-char hex key
    const tmpDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'pg-dbbackup-mode-mismatch-'),
    );
    try {
        const plainGz = path.join(tmpDir, 'dump.sql.gz');
        const encNormalPass = path.join(tmpDir, 'pass.sql.gz.enc');
        const encObjStrPass = path.join(tmpDir, 'objstr.sql.gz.enc');
        const decOut = path.join(tmpDir, 'out.sql.gz');

        await fs.writeFile(
            plainGz,
            zlib.gzipSync(
                Buffer.from('-- PostgreSQL database dump\nSELECT 1;\n'),
            ),
        );
        await encryptFileAesGcm(
            plainGz,
            encNormalPass,
            'my-strong-passphrase-2026',
        );
        // Adversarial test: even a file encrypted with literal passphrase "[object Object]" MUST reject a hex key!
        await encryptFileAesGcm(plainGz, encObjStrPass, '[object Object]');

        const hexKey = crypto.randomBytes(32).toString('hex');
        const parsedHex = parseBackupEncryptionKey(hexKey);

        await assert.rejects(
            () => decryptFileAesGcm(encNormalPass, decOut, hexKey),
            /encrypted with a passphrase, but a 64-char hex key was provided/,
        );
        await assert.rejects(() => fs.stat(decOut));

        await assert.rejects(
            () => decryptFileAesGcm(encObjStrPass, decOut, parsedHex),
            /encrypted with a passphrase, but a 64-char hex key was provided/,
        );
        await assert.rejects(() => fs.stat(decOut));

        const encObjBytes = await fs.readFile(encObjStrPass);
        await assert.rejects(
            () =>
                downloadAndDecryptS3DbBackup(
                    'gallery-2026-12-29_120000.sql.gz.enc',
                    decOut,
                    {
                        env: { DB_BACKUP_ENCRYPTION_KEY: hexKey },
                        downloadS3ToFile: async (_key, dest) => {
                            await fs.writeFile(dest, encObjBytes);
                        },
                    },
                ),
            /encrypted with a passphrase, but a 64-char hex key was provided/,
        );
        await assert.rejects(() => fs.stat(decOut));
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
});
