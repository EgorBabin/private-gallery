import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import sharp from 'sharp';
import pool from '../db.js';
import { ensureSchema } from '../utils/schema.js';
import { syncCardByPath } from '../utils/galleryCardSync.js';
import {
    WORKER_ORPHAN_TMP_RE,
    cleanupOrphanTempDirs,
    isActiveTempDir,
    registerActiveTempDir,
    unregisterActiveTempDir,
} from '../utils/videoProcessor.js';
import {
    getJobProgress,
    getJobProgressBatch,
    setJobProgress,
} from '../utils/s3Cache.js';
import { getRedisClient } from '../utils/redisClient.js';
import { writeAuditLog } from '../utils/auditLog.js';
import usersRoutes from '../routes/users.js';
import {
    folderLockId,
    publishReconcileJobSingleFlight,
} from '../utils/jobQueue.js';
import {
    claimJobForWorker,
    executeClaimedJob,
    finalizeShutdownJob,
    handleDroppedJob,
    resolveJobOutcome,
    runWithWorkerMutex,
    shouldReleaseJobOnShutdown,
} from '../worker.js';
import { processVideoJob } from '../workers/videoJobProcessor.js';
import { processGalleryReconcileJob } from '../workers/galleryReconcileJobProcessor.js';
import { sweepExpiredMultipartUploads } from '../workers/multipartSweeper.js';
import {
    backfillDimensions,
    startGalleryCacheRefresher,
} from '../workers/galleryCacheRefresher.js';
import { processPhotoJob } from '../workers/photoJobProcessor.js';
import {
    processGalleryReorderJob,
    resolveRemappedPreviewKey,
} from '../workers/galleryReorderJobProcessor.js';

// --- IMPORTANT #3: publishReconcileJobSingleFlight dual locks & mutation/upload conflict check ---

test('IMPORTANT #3: publishReconcileJobSingleFlight acquires both locks in deterministic order and rejects active/backed-off folder jobs', async () => {
    const folderPath = '2026/adriatic';
    const expectedFolderLock = folderLockId(folderPath);

    // 1. Deterministic lock order + enqueue on clean folder (2-arg signature)
    {
        const calls = [];
        const fakeClient = {
            query: async (sql, params = []) => {
                calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
                if (sql.includes('INSERT INTO public.jobs')) {
                    return { rows: [{ pg_notify: '' }], rowCount: 1 };
                }
                return { rows: [], rowCount: 0 };
            },
        };
        const res = await publishReconcileJobSingleFlight(
            folderPath,
            {
                jobType: 'gallery-reconcile',
                statusKey: 'processing/reconcile/2026/adriatic/1.json',
            },
            { ensureJobsTable: async () => {}, client: fakeClient },
        );
        assert.equal(res.enqueued, true);
        assert.equal(res.alreadyQueued, false);
        assert.equal(res.conflict, false);

        assert.equal(calls[0].sql, 'SELECT pg_advisory_xact_lock($1)');
        assert.deepEqual(calls[0].params, [4281901]);
        assert.equal(calls[1].sql, 'SELECT pg_advisory_xact_lock($1, $2)');
        assert.deepEqual(calls[1].params, [42819, expectedFolderLock]);
        assert.ok(
            calls[3].params[0].includes('gallery-reorder') &&
                calls[3].params[0].includes('gallery-soft-delete') &&
                calls[3].params[0].includes('photo-upload') &&
                calls[3].params[0].includes('video-upload') &&
                calls[3].params[0].includes('gallery-reconcile'),
            'Conflict query must check all 5 job types',
        );
        // Must NOT filter out backed-off rows (available_at > NOW())
        assert.equal(
            /available_at\s*<=?/i.test(calls[3].sql),
            false,
            'Conflict query must include backed-off jobs (available_at > NOW())',
        );
    }

    // 2. Global reconcile already queued -> alreadyQueued: true (1-arg signature)
    {
        let inserted = false;
        const fakeClient = {
            query: async (sql) => {
                if (
                    sql.includes("= 'gallery-reconcile'") &&
                    sql.includes('FROM public.jobs')
                ) {
                    return {
                        rows: [
                            {
                                id: '11',
                                folder_path: '2026/other',
                                status_key: 'processing/reconcile/other.json',
                            },
                        ],
                    };
                }
                if (sql.includes('INSERT INTO public.jobs')) {
                    inserted = true;
                }
                return { rows: [] };
            },
        };
        const res = await publishReconcileJobSingleFlight(
            { jobType: 'gallery-reconcile', folderPath },
            { ensureJobsTable: async () => {}, client: fakeClient },
        );
        assert.equal(res.enqueued, false);
        assert.equal(res.alreadyQueued, true);
        assert.equal(res.conflict, false);
        assert.equal(res.activeFolderPath, '2026/other');
        assert.equal(inserted, false);
    }

    // 3. Backed-off gallery-reorder / photo-upload on same folderPath -> conflict: true
    for (const activeType of [
        'gallery-reorder',
        'gallery-soft-delete',
        'photo-upload',
        'video-upload',
    ]) {
        let inserted = false;
        const fakeClient = {
            query: async (sql) => {
                if (sql.includes('ANY($1::text[])')) {
                    return {
                        rows: [
                            {
                                id: '99',
                                job_type: activeType,
                                folder_path: folderPath,
                                status_key: 'processing/status.json',
                            },
                        ],
                    };
                }
                if (sql.includes('INSERT INTO public.jobs')) {
                    inserted = true;
                }
                return { rows: [] };
            },
        };
        const res = await publishReconcileJobSingleFlight(
            { jobType: 'gallery-reconcile', folderPath },
            { ensureJobsTable: async () => {}, client: fakeClient },
        );
        assert.equal(res.enqueued, false);
        assert.equal(res.alreadyQueued, false);
        assert.equal(res.conflict, true);
        assert.equal(res.activeJobType, activeType);
        assert.equal(inserted, false);
    }
});

// --- IMPORTANT #3 & MINOR #11: galleryReconcileJobProcessor skips delete_* originals, rethrows list errors, writes stage='retrying' ---

test('IMPORTANT #3 & MINOR #11: galleryReconcileJobProcessor skips delete_* originals, rethrows s3ListAll errors, and emits stage=retrying on transient retries', async () => {
    const sampleImg = await sharp({
        create: {
            width: 64,
            height: 48,
            channels: 3,
            background: { r: 30, g: 120, b: 220 },
        },
    })
        .jpeg()
        .toBuffer();

    // 1. Soft-deleted originals (delete_*__deleteCreated_YYYYMMDD.*) are skipped completely
    {
        const uploadedKeys = [];
        const downloadedKeys = [];
        const res = await processGalleryReconcileJob(
            {
                folderPath: '2026/trip',
                statusKey: 'processing/reconcile/2026/trip/r-skip.json',
                limit: 0,
            },
            {
                deps: {
                    listAllObjects: async (prefix) => {
                        if (prefix === 'original_photo/2026/trip/') {
                            return [
                                { Key: 'original_photo/2026/trip/1.jpg' },
                                {
                                    Key: 'original_photo/2026/trip/delete_2__deleteCreated_20261227.jpg',
                                },
                                {
                                    Key: 'original_photo/2026/trip/delete_3__deleteCreated_20260101.HEIC',
                                },
                            ];
                        }
                        return [];
                    },
                    getObjectBufferFromS3: async (key) => {
                        downloadedKeys.push(key);
                        return sampleImg;
                    },
                    uploadToS3: async (buf, key) => {
                        if (!key.endsWith('.json')) {
                            uploadedKeys.push(key);
                        }
                        return { ETag: '"e-1"' };
                    },
                    saveDimensions: async () => {},
                    syncCardByPath: async () => {},
                    touchJobLock: async () => {},
                },
            },
        );

        assert.equal(res.total, 1);
        assert.equal(res.created, 4);
        assert.deepEqual(downloadedKeys, ['original_photo/2026/trip/1.jpg']);
        assert.equal(
            uploadedKeys.some((k) => k.includes('delete_')),
            false,
            'Soft-deleted originals must never be reconciled',
        );
    }

    // 2. s3ListAll error on preview/ or screen-1280/ is rethrown (never swallowed as empty existingKeys!)
    //    AND when attempt < maxAttempts on transient error, writes stage='retrying' (not status='error')
    {
        const statuses = [];
        let downloaded = 0;
        await assert.rejects(
            () =>
                processGalleryReconcileJob(
                    {
                        folderPath: '2026/trip',
                        statusKey: 'processing/reconcile/2026/trip/r-err.json',
                    },
                    {
                        attempt: 1,
                        maxAttempts: 3,
                        deps: {
                            listAllObjects: async (prefix) => {
                                if (prefix === 'original_photo/2026/trip/') {
                                    return [
                                        {
                                            Key: 'original_photo/2026/trip/1.jpg',
                                        },
                                    ];
                                }
                                if (prefix === 'preview/2026/trip/') {
                                    const err = new Error(
                                        'S3 503 ServiceUnavailable',
                                    );
                                    err.$metadata = { httpStatusCode: 503 };
                                    throw err;
                                }
                                return [];
                            },
                            getObjectBufferFromS3: async () => {
                                downloaded += 1;
                                return sampleImg;
                            },
                            uploadToS3: async (buf, key) => {
                                if (key.endsWith('.json')) {
                                    statuses.push(
                                        JSON.parse(buf.toString('utf8')),
                                    );
                                }
                                return { ETag: '"s"' };
                            },
                            syncCardByPath: async () => {},
                        },
                    },
                ),
            /S3 503/,
        );
        assert.equal(downloaded, 0);
        assert.equal(statuses.at(-1).status, 'running');
        assert.equal(statuses.at(-1).stage, 'retrying');
    }

    // 3. Final attempt (3 of 3) writes terminal status='error' on screen-1280 list failure
    {
        const statuses = [];
        await assert.rejects(
            () =>
                processGalleryReconcileJob(
                    {
                        folderPath: '2026/trip',
                        statusKey:
                            'processing/reconcile/2026/trip/r-final.json',
                    },
                    {
                        attempt: 3,
                        maxAttempts: 3,
                        deps: {
                            listAllObjects: async (prefix) => {
                                if (prefix === 'original_photo/2026/trip/') {
                                    return [
                                        {
                                            Key: 'original_photo/2026/trip/1.jpg',
                                        },
                                    ];
                                }
                                if (prefix === 'screen-1280/2026/trip/') {
                                    throw new Error('screen list timeout');
                                }
                                return [];
                            },
                            uploadToS3: async (buf, key) => {
                                if (key.endsWith('.json')) {
                                    statuses.push(
                                        JSON.parse(buf.toString('utf8')),
                                    );
                                }
                                return { ETag: '"s"' };
                            },
                            syncCardByPath: async () => {},
                        },
                    },
                ),
            /screen list timeout/,
        );
        assert.equal(statuses.at(-1).status, 'error');
    }

    // 4. AbortError during listAllObjects is rethrown cleanly without writing error status
    {
        const statuses = [];
        const ac = new AbortController();
        await assert.rejects(
            () =>
                processGalleryReconcileJob(
                    {
                        folderPath: '2026/trip',
                        statusKey:
                            'processing/reconcile/2026/trip/r-abort.json',
                    },
                    {
                        signal: ac.signal,
                        attempt: 1,
                        maxAttempts: 3,
                        deps: {
                            listAllObjects: async (prefix) => {
                                if (prefix === 'original_photo/2026/trip/') {
                                    return [
                                        {
                                            Key: 'original_photo/2026/trip/1.jpg',
                                        },
                                    ];
                                }
                                ac.abort();
                                const err = new Error('aborted');
                                err.name = 'AbortError';
                                throw err;
                            },
                            uploadToS3: async (buf, key) => {
                                if (key.endsWith('.json')) {
                                    statuses.push(
                                        JSON.parse(buf.toString('utf8')),
                                    );
                                }
                                return { ETag: '"s"' };
                            },
                        },
                    },
                ),
            (err) => err?.name === 'AbortError',
        );
        assert.equal(statuses.length, 0);
    }
});

// --- IMPORTANT #4: multipartSweeper atomic claim + preserving cover_source_key when video-upload job exists ---

test('IMPORTANT #4: multipartSweeper atomically claims rows and marks completing session completed without deleting cover when video-upload job exists', async () => {
    const aborted = [];
    const deletedCovers = [];
    const completedIds = [];
    const expiredIds = [];
    const now = new Date('2026-12-27T12:00:00.000Z');

    const query = async (sql, params) => {
        if (sql.includes("SET status = 'expiring'")) {
            assert.match(sql, /FOR UPDATE SKIP LOCKED/);
            assert.match(sql, /updated_at < \$2/);
            assert.equal(params[1], '2026-12-27T11:50:00.000Z');
            assert.equal(params[3], 50);
            return {
                rows: [
                    {
                        id: 'sess-queued-video',
                        source_key: 'original_video/2026/a/10.mp4',
                        cover_source_key:
                            'processing/cover/2026/a/video_10.webp',
                        s3_upload_id: 'up-10',
                        status_key: 'processing/2026/a/video_10.json',
                        status: 'completing',
                    },
                    {
                        id: 'sess-abandoned-completing',
                        source_key: 'original_video/2026/a/11.mp4',
                        cover_source_key:
                            'processing/cover/2026/a/video_11.webp',
                        s3_upload_id: 'up-11',
                        status_key: 'processing/2026/a/video_11.json',
                        status: 'completing',
                    },
                ],
            };
        }
        if (sql.includes('FROM public.jobs')) {
            if (params[0] === 'processing/2026/a/video_10.json') {
                return { rows: [{ id: '501' }], rowCount: 1 };
            }
            return { rows: [], rowCount: 0 };
        }
        if (sql.includes("SET status = 'completed'")) {
            assert.match(sql, /status = 'expiring'/);
            completedIds.push(params[0]);
            return { rowCount: 1 };
        }
        if (sql.includes("SET status = 'expired'")) {
            assert.match(sql, /status = 'expiring'/);
            expiredIds.push(params[0]);
            return { rowCount: 1 };
        }
        if (sql.includes('DELETE FROM public.upload_sessions')) {
            return { rowCount: 0 };
        }
        return { rows: [], rowCount: 0 };
    };

    const res = await sweepExpiredMultipartUploads(now, {
        query,
        abortMultipartUpload: async (item) => aborted.push(item),
        deleteFromS3: async (key) => deletedCovers.push(key),
    });

    assert.deepEqual(res, {
        scanned: 2,
        expired: 1,
        completed: 1,
        failed: 0,
        pruned: 0,
    });
    assert.deepEqual(completedIds, ['sess-queued-video']);
    assert.deepEqual(expiredIds, ['sess-abandoned-completing']);
    // Must NEVER abort or delete cover_source_key for the queued video-upload job!
    assert.deepEqual(aborted, [
        { key: 'original_video/2026/a/11.mp4', uploadId: 'up-11' },
    ]);
    assert.deepEqual(deletedCovers, ['processing/cover/2026/a/video_11.webp']);
});

// --- IMPORTANT #5: worker.js SIGTERM claim race & outcome-aware shutdown release ---

test('IMPORTANT #5: claimJobForWorker releases job claimed during SIGTERM and finalizeShutdownJob never clobbers requeued backoff', async () => {
    // 1. SIGTERM arrives while claimNextJob() is in flight -> immediately released, returns null
    let shuttingDown = false;
    const released = [];
    const claimed = await claimJobForWorker({
        isShuttingDown: () => shuttingDown,
        claimNextJob: async () => {
            shuttingDown = true;
            return { id: '701', payload: {}, attempts: 1 };
        },
        releaseJob: async (id) => released.push(id),
    });
    assert.equal(claimed, null);
    assert.deepEqual(released, ['701']);

    // 2. Outcome mapping & shutdown release gating
    assert.equal(resolveJobOutcome('completed'), 'done');
    assert.equal(resolveJobOutcome('dropped'), 'done');
    assert.equal(resolveJobOutcome('requeued'), 'requeued');
    assert.equal(resolveJobOutcome('failed'), 'failed');
    assert.equal(resolveJobOutcome('shutdown-abort'), 'shutdown-abort');

    assert.equal(shouldReleaseJobOnShutdown('shutdown-abort'), true);
    assert.equal(shouldReleaseJobOnShutdown('running'), true);
    assert.equal(shouldReleaseJobOnShutdown('requeued'), false);
    assert.equal(shouldReleaseJobOnShutdown('done'), false);
    assert.equal(shouldReleaseJobOnShutdown('failed'), false);

    // 3. finalizeShutdownJob releases ONLY for 'shutdown-abort' and 'running'
    const shutdownReleased = [];
    const releaseMock = async (id) => shutdownReleased.push(id);

    assert.equal(
        await finalizeShutdownJob(
            { id: '1', outcome: 'requeued' },
            { releaseJob: releaseMock },
        ),
        false,
    );
    assert.equal(
        await finalizeShutdownJob(
            { id: '2', outcome: 'done' },
            { releaseJob: releaseMock },
        ),
        false,
    );
    assert.equal(
        await finalizeShutdownJob(
            { id: '3', outcome: 'failed' },
            { releaseJob: releaseMock },
        ),
        false,
    );
    assert.equal(
        await finalizeShutdownJob(
            { id: '4', outcome: 'shutdown-abort' },
            { releaseJob: releaseMock },
        ),
        true,
    );
    assert.equal(
        await finalizeShutdownJob(
            { id: '5', outcome: 'running' },
            { releaseJob: releaseMock },
        ),
        true,
    );
    assert.deepEqual(shutdownReleased, ['4', '5']);
});

// --- IMPORTANT #6: galleryCacheRefresher skips active job folders, uses worker mutex, stops promptly ---

test('IMPORTANT #6: galleryCacheRefresher skips active job folders, serializes refresh via worker mutex, and stops promptly during backfill', async () => {
    const refreshed = [];
    const mutexEvents = [];
    let activeJobCalls = 0;

    // 1. Active job folders skipped (both initial & re-checked inside mutex) and refresh wrapped in mutex
    const stop1 = startGalleryCacheRefresher({
        runWithWorkerMutex: (fn) =>
            runWithWorkerMutex(async () => {
                mutexEvents.push('enter');
                try {
                    return await fn();
                } finally {
                    mutexEvents.push('exit');
                }
            }),
        getFoldersWithActiveJobs: async (types) => {
            activeJobCalls += 1;
            assert.ok(types.includes('gallery-reorder'));
            assert.ok(types.includes('photo-upload'));
            assert.ok(types.includes('video-upload'));
            if (activeJobCalls === 1) {
                return new Set(['2026/busyinitial']);
            }
            // Newly queued job appears before second folder enters mutex
            return new Set(['2026/busyinitial', '2026/busyinside']);
        },
        intervalMs: 60_000,
        deps: {
            listPrefixes: async (prefix) => {
                if (prefix === 'preview/') {
                    return ['preview/2026/'];
                }
                if (prefix === 'preview/2026/') {
                    return [
                        'preview/2026/busyinitial/',
                        'preview/2026/busyinside/',
                        'preview/2026/idle/',
                    ];
                }
                return [];
            },
            refreshFolderPreviews: async (rel) => {
                refreshed.push(rel);
                return [];
            },
            getDimensionsByEtags: async () => new Map(),
        },
    });

    await new Promise((r) => setTimeout(r, 30));
    await stop1();

    assert.deepEqual(refreshed, ['2026/idle']);
    assert.deepEqual(mutexEvents, ['enter', 'exit', 'enter', 'exit']);

    // 2. backfillDimensions stops immediately when stopped flips true (does not drain 500 items)
    let stopped = false;
    let downloadedCount = 0;
    const manyItems = Array.from({ length: 100 }, (_, i) => ({
        key: `preview/2026/idle/${i + 1}.webp`,
        etag: `etag-${i + 1}`,
    }));
    const processed = await backfillDimensions(manyItems, 500, {
        isStopped: () => stopped,
        deps: {
            getDimensionsByEtags: async () => new Map(),
            getObjectBufferFromS3: async () => {
                downloadedCount += 1;
                if (downloadedCount === 2) {
                    stopped = true;
                }
                return Buffer.from('img');
            },
            readImageMetadata: async () => ({ width: 400, height: 300 }),
            saveDimensions: async () => {},
        },
    });
    assert.equal(downloadedCount, 2);
    assert.equal(processed, 2);
});

// --- IMPORTANT #8: photoJobProcessor deletes original_photo/ on deterministic invalid image, preserves on transient ---

test('IMPORTANT #8: photoJobProcessor deletes original_photo/ on deterministic invalid image while preserving on transient S3/timeout error', async () => {
    const basePayload = {
        jobType: 'photo-upload',
        folderPath: '2026/trip',
        baseName: '42',
        sourceKey: 'original_photo/2026/trip/42.jpg',
        originalKey: 'original_photo/2026/trip/42.jpg',
        statusKey: 'processing/2026/trip/42.json',
        cleanupSource: false,
    };

    // 1. Corrupt / fake image -> deterministic invalid media -> deletes original_photo/42.jpg!
    {
        const deleted = [];
        const statuses = [];
        await assert.rejects(
            () =>
                processPhotoJob(basePayload, {
                    attempt: 1,
                    maxAttempts: 3,
                    deps: {
                        getObjectBufferFromS3: async () =>
                            Buffer.from('not-a-real-jpeg-at-all'),
                        deleteFromS3: async (key) => deleted.push(key),
                        uploadToS3: async (buf, key) => {
                            if (key.endsWith('.json')) {
                                statuses.push(JSON.parse(buf.toString('utf8')));
                            }
                            return { ETag: '"e"' };
                        },
                        setJobProgress: async () => {},
                    },
                }),
            /Invalid image in S3 key/,
        );
        assert.deepEqual(deleted, ['original_photo/2026/trip/42.jpg']);
        assert.equal(statuses.at(-1).status, 'error');
    }

    // 2. Transient S3 503 error -> MUST preserve original_photo/42.jpg (attempt 1/3 emits retrying, 3/3 emits error)
    {
        const deleted = [];
        const progressEvents = [];
        await assert.rejects(
            () =>
                processPhotoJob(basePayload, {
                    attempt: 1,
                    maxAttempts: 3,
                    deps: {
                        getObjectBufferFromS3: async () => {
                            const err = new Error('S3 503 ServiceUnavailable');
                            err.$metadata = { httpStatusCode: 503 };
                            throw err;
                        },
                        deleteFromS3: async (key) => deleted.push(key),
                        uploadToS3: async () => ({ ETag: '"e"' }),
                        setJobProgress: async (k, p) => progressEvents.push(p),
                    },
                }),
            /S3 503/,
        );
        assert.deepEqual(deleted, []);
        assert.equal(progressEvents.at(-1).status, 'processing');
        assert.equal(progressEvents.at(-1).stage, 'retrying');
    }

    // 3. Transient timeout on final attempt (3/3) -> STILL preserves original_photo/42.jpg
    {
        const deleted = [];
        await assert.rejects(
            () =>
                processPhotoJob(basePayload, {
                    attempt: 3,
                    maxAttempts: 3,
                    deps: {
                        getObjectBufferFromS3: async () => {
                            throw new Error('Request timed out');
                        },
                        deleteFromS3: async (key) => deleted.push(key),
                        uploadToS3: async () => ({ ETag: '"e"' }),
                        setJobProgress: async () => {},
                    },
                }),
            /timed out/,
        );
        assert.deepEqual(deleted, []);
    }
});

// --- MINOR #11 & #13: galleryReorderJobProcessor remaps custom album cover & writes stage='retrying' ---

test('MINOR #11 & #13: galleryReorderJobProcessor remaps custom album cover across reorder swaps and emits stage=retrying on queue retries', async () => {
    // 1. Direct unit check of resolveRemappedPreviewKey (swap 3 <-> 12, bare key, fromPreviewKey, video cover)
    const swapMoves = [
        {
            sourceKey: 'preview/2026/trip/3.webp',
            targetKey: 'preview/2026/trip/12.webp',
        },
        {
            sourceKey: 'preview/2026/trip/12.webp',
            targetKey: 'preview/2026/trip/3.webp',
        },
        {
            sourceKey: 'preview/2026/trip/video_5.webp',
            targetKey: 'preview/2026/trip/video_1.webp',
        },
    ];
    assert.equal(
        resolveRemappedPreviewKey(
            'preview/2026/trip/3.webp',
            '2026/trip',
            swapMoves,
        ),
        'preview/2026/trip/12.webp',
    );
    assert.equal(
        resolveRemappedPreviewKey('2026/trip/3.webp', '2026/trip', swapMoves),
        'preview/2026/trip/12.webp',
    );
    assert.equal(
        resolveRemappedPreviewKey(
            'preview/2026/trip/video_5.webp',
            '2026/trip',
            swapMoves,
        ),
        'preview/2026/trip/video_1.webp',
    );
    assert.equal(
        resolveRemappedPreviewKey('preview/2026/trip/7.webp', '2026/trip', [
            {
                fromPreviewKey: 'preview/2026/trip/7.webp',
                toPreviewKey: 'preview/2026/trip/2.webp',
            },
        ]),
        'preview/2026/trip/2.webp',
    );

    // 2. End-to-end processGalleryReorderJob updates card cover & passes preferredPreviewKey to syncCardByPath
    {
        const objects = new Map([
            [
                'preview/2026/trip/3.webp',
                { etag: 'etag-a', size: 100, uid: 'u-a' },
            ],
            [
                'preview/2026/trip/12.webp',
                { etag: 'etag-b', size: 120, uid: 'u-b' },
            ],
        ]);
        const updatedCovers = [];
        const syncedArgs = [];

        await processGalleryReorderJob(
            {
                folderPath: '2026/trip',
                jobId: 're-cover-1',
                statusKey: 'processing/reorder/2026/trip/re-cover-1.json',
                moves: [
                    {
                        sourceKey: 'preview/2026/trip/3.webp',
                        targetKey: 'preview/2026/trip/12.webp',
                        hash: 'etag-a',
                        size: 100,
                        uid: 'u-a',
                    },
                    {
                        sourceKey: 'preview/2026/trip/12.webp',
                        targetKey: 'preview/2026/trip/3.webp',
                        hash: 'etag-b',
                        size: 120,
                        uid: 'u-b',
                    },
                ],
            },
            {
                attempt: 1,
                maxAttempts: 3,
                deps: {
                    headObjectMeta: async (key) => {
                        const obj = objects.get(key);
                        return obj
                            ? { exists: true, ...obj }
                            : { exists: false };
                    },
                    copyObjectInS3: async (src, dst) => {
                        const obj = objects.get(src);
                        objects.set(dst, { ...obj });
                        return { ...obj, multipart: false };
                    },
                    deleteFromS3: async (key) => {
                        objects.delete(key);
                    },
                    uploadToS3: async () => ({ ETag: '"status"' }),
                    renameMediaMetadataKeys: async () => {},
                    getCardByPath: async () => ({
                        id: 55,
                        path: '2026/trip',
                        previewKey: 'preview/2026/trip/3.webp',
                    }),
                    updateCardPreviewKey: async (id, key) => {
                        updatedCovers.push({ id, key });
                    },
                    syncCardByPath: async (folder, preferred) => {
                        syncedArgs.push({ folder, preferred });
                    },
                    touchJobLock: async () => {},
                    maxAttempts: 1,
                    retryDelayMs: 1,
                },
            },
        );

        assert.deepEqual(updatedCovers, [
            { id: 55, key: 'preview/2026/trip/12.webp' },
        ]);
        assert.deepEqual(syncedArgs, [
            { folder: '2026/trip', preferred: 'preview/2026/trip/12.webp' },
        ]);
    }

    // 3. Transient error with worker retries remaining (attempt 1 of 3) writes stage='retrying' (NOT status='error')
    {
        const statuses = [];
        await assert.rejects(
            () =>
                processGalleryReorderJob(
                    {
                        folderPath: '2026/trip',
                        jobId: 're-retry-1',
                        statusKey:
                            'processing/reorder/2026/trip/re-retry-1.json',
                        moves: [
                            {
                                sourceKey: 'preview/2026/trip/1.webp',
                                targetKey: 'preview/2026/trip/2.webp',
                                hash: 'etag-1',
                                size: 50,
                            },
                        ],
                    },
                    {
                        attempt: 1,
                        maxAttempts: 3,
                        deps: {
                            headObjectMeta: async () => {
                                const err = new Error(
                                    'S3 503 ServiceUnavailable',
                                );
                                err.$metadata = { httpStatusCode: 503 };
                                throw err;
                            },
                            uploadToS3: async (buf, key) => {
                                if (key.endsWith('.json')) {
                                    statuses.push(
                                        JSON.parse(buf.toString('utf8')),
                                    );
                                }
                                return { ETag: '"status"' };
                            },
                            syncCardByPath: async () => {},
                            maxAttempts: 1,
                            retryDelayMs: 1,
                        },
                    },
                ),
            /S3 503/,
        );
        assert.equal(statuses.at(-1).status, 'processing');
        assert.equal(statuses.at(-1).stage, 'retrying');
    }

    // 4. Final attempt (3 of 3) writes terminal status='error'
    {
        const statuses = [];
        await assert.rejects(
            () =>
                processGalleryReorderJob(
                    {
                        folderPath: '2026/trip',
                        jobId: 're-final-1',
                        statusKey:
                            'processing/reorder/2026/trip/re-final-1.json',
                        moves: [
                            {
                                sourceKey: 'preview/2026/trip/1.webp',
                                targetKey: 'preview/2026/trip/2.webp',
                                hash: 'etag-1',
                                size: 50,
                            },
                        ],
                    },
                    {
                        attempt: 3,
                        maxAttempts: 3,
                        deps: {
                            headObjectMeta: async () => {
                                const err = new Error(
                                    'S3 503 ServiceUnavailable',
                                );
                                err.$metadata = { httpStatusCode: 503 };
                                throw err;
                            },
                            uploadToS3: async (buf, key) => {
                                if (key.endsWith('.json')) {
                                    statuses.push(
                                        JSON.parse(buf.toString('utf8')),
                                    );
                                }
                                return { ETag: '"status"' };
                            },
                            syncCardByPath: async () => {},
                            maxAttempts: 1,
                            retryDelayMs: 1,
                        },
                    },
                ),
            /S3 503/,
        );
        assert.equal(statuses.at(-1).status, 'error');
        assert.equal(statuses.at(-1).stage, 'failed');
    }
});

// --- CRITICAL #1: syncCardByPath default createIfMissing = false never resurrects deleted cards ---

test('CRITICAL #1: syncCardByPath defaults to createIfMissing=false, clearing caches without resurrecting deleted cards', async () => {
    // 1. Default (createIfMissing omitted -> false): missing card is NOT recreated; caches ARE cleared
    {
        let ensureCalled = 0;
        let loadStatsCalled = 0;
        const clearedPreviews = [];
        const clearedMedia = [];

        const result = await syncCardByPath(
            '2026/deletedalbum',
            'preview/2026/deletedalbum/1.webp',
            {
                deps: {
                    getCardByPath: async () => null,
                    ensureCardExists: async () => {
                        ensureCalled += 1;
                        return { id: 99, path: '2026/deletedalbum' };
                    },
                    loadCardStatsFromS3: async () => {
                        loadStatsCalled += 1;
                        return {
                            imageCount: 1,
                            videoCount: 0,
                            firstImageKey: 'preview/2026/deletedalbum/1.webp',
                            firstImageEtag: 'e1',
                            activeKeyToEtag: new Map(),
                        };
                    },
                    clearPreviewCache: async (p) => clearedPreviews.push(p),
                    clearMediaIndex: async (p) => clearedMedia.push(p),
                },
            },
        );

        assert.equal(result, null);
        assert.equal(ensureCalled, 0);
        assert.equal(loadStatsCalled, 0);
        assert.deepEqual(clearedPreviews, ['2026/deletedalbum']);
        assert.deepEqual(clearedMedia, ['2026/deletedalbum']);
    }

    // 2. Explicit createIfMissing=true DOES call ensureCardExists and syncs stats
    {
        let ensureCalled = 0;
        let updatedPreview = null;
        const result = await syncCardByPath(
            '2026/newalbum',
            'preview/2026/newalbum/1.webp',
            {
                createIfMissing: true,
                deps: {
                    getCardByPath: async () => null,
                    ensureCardExists: async (p) => {
                        ensureCalled += 1;
                        return {
                            id: 101,
                            path: p,
                            imageCount: 0,
                            videoCount: 0,
                            previewKey: null,
                            previewEtag: null,
                        };
                    },
                    loadCardStatsFromS3: async () => ({
                        imageCount: 1,
                        videoCount: 0,
                        firstImageKey: 'preview/2026/newalbum/1.webp',
                        firstImageEtag: 'etag-1',
                        activeKeyToEtag: new Map([
                            ['preview/2026/newalbum/1.webp', 'etag-1'],
                        ]),
                    }),
                    updateCardImageCount: async (id, imgCnt, vidCnt) => ({
                        id,
                        path: '2026/newalbum',
                        imageCount: imgCnt,
                        videoCount: vidCnt,
                        previewKey: null,
                        previewEtag: null,
                    }),
                    updateCardPreviewKey: async (id, key, etag) => {
                        updatedPreview = { id, key, etag };
                        return {
                            id,
                            path: '2026/newalbum',
                            imageCount: 1,
                            videoCount: 0,
                            previewKey: key,
                            previewEtag: etag,
                        };
                    },
                },
            },
        );

        assert.equal(ensureCalled, 1);
        assert.equal(result.id, 101);
        assert.deepEqual(updatedPreview, {
            id: 101,
            key: 'preview/2026/newalbum/1.webp',
            etag: 'etag-1',
        });
    }
});

// --- MINOR #15: PUT /api/users/:id rejects empty email array ---

test('MINOR #15: PUT /api/users/:id rejects email: [] and blank email arrays while allowing updates without email', async () => {
    const origQuery = pool.query.bind(pool);
    let updateCalls = 0;

    pool.query = async (sql, params = []) => {
        const norm = sql.replace(/\s+/g, ' ').trim();
        if (norm.startsWith('UPDATE users SET')) {
            updateCalls += 1;
            return {
                rows: [
                    {
                        id: Number(params[params.length - 1]),
                        username: params[0] || 'member',
                        email: ['member@example.com'],
                        telegramid: null,
                        role: 'user',
                        is_active: true,
                    },
                ],
                rowCount: 1,
            };
        }
        return { rows: [], rowCount: 0 };
    };

    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        req.session = {
            user: {
                id: 1,
                username: 'boss',
                email: 'boss@example.com',
                authType: 'google',
                role: 'admin',
            },
        };
        next();
    });
    app.use('/api/users', usersRoutes);

    const server = await new Promise((resolve) => {
        const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
    });
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
        const emptyRes = await fetch(`${baseUrl}/api/users/2`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ email: [] }),
        });
        assert.equal(emptyRes.status, 400);
        assert.equal(updateCalls, 0);

        const blankRes = await fetch(`${baseUrl}/api/users/2`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ email: ['   ', ''] }),
        });
        assert.equal(blankRes.status, 400);
        assert.equal(updateCalls, 0);

        const okRes = await fetch(`${baseUrl}/api/users/2`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username: 'renamed_member' }),
        });
        assert.equal(okRes.status, 200);
        assert.equal(updateCalls, 1);
    } finally {
        pool.query = origQuery;
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
    }
});

// --- MINOR #16: auditLog.js maps null/empty/zero/boolean userId to SQL null ---

test('MINOR #16: writeAuditLog stores NULL (never 0) for null, empty, zero, negative, or boolean userId', async () => {
    const origQuery = pool.query.bind(pool);
    const insertedUserIds = [];

    pool.query = async (sql, params = []) => {
        if (String(sql).includes('INSERT INTO public.audit_log')) {
            insertedUserIds.push(params[5]);
        }
        return { rows: [], rowCount: 1 };
    };

    try {
        const cases = [
            { userId: null, expected: null },
            { userId: undefined, expected: null },
            { userId: '', expected: null },
            { userId: 0, expected: null },
            { userId: -3, expected: null },
            { userId: false, expected: null },
            { userId: true, expected: null },
            { userId: 'not-a-number', expected: null },
            { userId: 42, expected: 42 },
            { userId: '7', expected: 7 },
        ];

        for (const c of cases) {
            writeAuditLog({
                category: 'auth',
                outcome: 'ok',
                action: 'test-audit-userid',
                details: null,
                meta: null,
                userId: c.userId,
                email: null,
                ip: '127.0.0.1',
                device: null,
                method: 'GET',
                path: '/api/check-session',
            });
        }

        // Wait for async ensureSchema().then(...) microtasks to flush
        await new Promise((resolve) => setTimeout(resolve, 40));

        assert.deepEqual(
            insertedUserIds,
            cases.map((c) => c.expected),
        );
    } finally {
        pool.query = origQuery;
    }
});

// --- MINOR #12: s3Cache bypasses process-local memoryCache for job progress when Redis is unavailable ---

test('MINOR #12: s3Cache skips memoryCache for setJobProgress/getJobProgress/getJobProgressBatch when Redis is down', async () => {
    assert.equal(
        getRedisClient(),
        null,
        'Test expects Redis client unavailable in unit test environment',
    );

    const statusKey = 'processing/2026/trip/no_mem_cache_test.json';
    await setJobProgress(statusKey, {
        status: 'queued',
        kind: 'photo',
        stage: 'queued',
        progress: 0,
    });

    const single = await getJobProgress(statusKey);
    assert.equal(single, null);

    const batch = await getJobProgressBatch([statusKey]);
    assert.equal(batch.size, 0);
    assert.equal(batch.has(statusKey), false);
});

// --- Review #17 (BLOCKER): Separate processing from DB completeJob() ack & preserve done jobs ---

test('Review #17: completed job survives DB completeJob() failure without overwriting done->error or deleting derived media', async () => {
    const s3Objects = new Map();
    const deletedKeys = [];
    const progressWrites = [];
    let pushCalls = 0;

    const payload = {
        jobType: 'video-upload',
        folderPath: '2026/trip',
        baseName: 'video_500',
        bareName: '500',
        sourceKey: 'original_video/2026/trip/500.mp4',
        originalVideoKey: 'original_video/2026/trip/500.mp4',
        statusKey: 'processing/2026/trip/video_500.json',
    };

    const s3Deps = {
        getObjectBufferFromS3: async (key) => {
            if (!s3Objects.has(key)) {
                const err = new Error('NoSuchKey');
                err.code = 'NoSuchKey';
                throw err;
            }
            return s3Objects.get(key);
        },
        uploadToS3: async (buf, key) => {
            s3Objects.set(key, Buffer.from(buf));
            return { ETag: '"e"' };
        },
        deleteFromS3: async (key) => {
            deletedKeys.push(key);
            s3Objects.delete(key);
        },
        setJobProgress: async (key, data) => {
            progressWrites.push({ key, data });
        },
        syncCardByPath: async () => {},
    };

    // 1. Attempt 5 of 5: processing succeeds & writes status='done' + derived files, but DB completeJob() fails!
    const ackFailRes = await executeClaimedJob(
        { id: '9001', attempts: 5, lock_token: 'tok-5', payload },
        {
            ...s3Deps,
            maxAttempts: 5,
            dbAckMaxAttempts: 1,
            dbAckBaseDelayMs: 1,
            processPhotoJob: async () => {
                s3Objects.set(
                    'video_1080/2026/trip/500.mp4',
                    Buffer.from('mp4-bytes'),
                );
                s3Objects.set(
                    'preview/2026/trip/video_500.webp',
                    Buffer.from('webp-bytes'),
                );
                s3Objects.set(
                    payload.statusKey,
                    Buffer.from(
                        JSON.stringify({ status: 'done', progress: 100 }),
                    ),
                );
                pushCalls += 1;
                return {
                    uploadedKeys: [
                        'video_1080/2026/trip/500.mp4',
                        'preview/2026/trip/video_500.webp',
                    ],
                };
            },
            completeJob: async () => {
                throw new Error('PG connection lost during completeJob');
            },
            requeueJobWithDelay: async () => {
                throw new Error('Must NOT requeue already-completed job');
            },
            isShuttingDown: () => false,
        },
    );
    assert.equal(ackFailRes.action, 'ack_failed');
    assert.equal(resolveJobOutcome(ackFailRes.action), 'done');
    assert.equal(
        JSON.parse(s3Objects.get(payload.statusKey).toString('utf8')).status,
        'done',
    );
    assert.equal(deletedKeys.length, 0);

    // 2. Subsequent reclaim with attempts=6 (> maxAttempts=5) -> handleDroppedJob sees status='done',
    //    preserves status='done' AND derived video/preview objects, and completes cleanly!
    let ackedDropped = 0;
    const droppedRes = await executeClaimedJob(
        { id: '9001', attempts: 6, lock_token: 'tok-6', payload },
        {
            ...s3Deps,
            maxAttempts: 5,
            dbAckMaxAttempts: 1,
            completeJob: async () => {
                ackedDropped += 1;
                return true;
            },
            isShuttingDown: () => false,
        },
    );
    assert.equal(droppedRes.action, 'dropped');
    assert.equal(droppedRes.alreadyDone, true);
    assert.equal(ackedDropped, 1);
    assert.equal(deletedKeys.length, 0);
    assert.equal(progressWrites.length, 0);
    assert.equal(
        JSON.parse(s3Objects.get(payload.statusKey).toString('utf8')).status,
        'done',
    );
    assert.ok(s3Objects.has('video_1080/2026/trip/500.mp4'));
    assert.ok(s3Objects.has('preview/2026/trip/video_500.webp'));

    // 3. Reclaim with attempts=2 (<= maxAttempts=5) after prior attempt succeeded -> skips duplicate run/push!
    let duplicateProcessCalls = 0;
    const reclaimedRes = await executeClaimedJob(
        { id: '9001', attempts: 2, lock_token: 'tok-2', payload },
        {
            ...s3Deps,
            maxAttempts: 5,
            dbAckMaxAttempts: 1,
            processPhotoJob: async () => {
                duplicateProcessCalls += 1;
                return { uploadedKeys: [] };
            },
            completeJob: async () => true,
            isShuttingDown: () => false,
        },
    );
    assert.equal(reclaimedRes.action, 'completed');
    assert.equal(reclaimedRes.alreadyDone, true);
    assert.equal(duplicateProcessCalls, 0);
    assert.equal(pushCalls, 1);

    // 4. Contrast: genuinely unfinished job (status='processing' in S3) IS still marked error & cleaned up
    s3Objects.set(
        payload.statusKey,
        Buffer.from(JSON.stringify({ status: 'processing', progress: 40 })),
    );
    const unfinishedRes = await handleDroppedJob(payload, 'video-upload', {
        ...s3Deps,
        warn: () => {},
        error: () => {},
    });
    assert.equal(unfinishedRes.alreadyDone, false);
    assert.equal(
        JSON.parse(s3Objects.get(payload.statusKey).toString('utf8')).status,
        'error',
    );
    assert.ok(deletedKeys.includes('video_1080/2026/trip/500.mp4'));
    assert.ok(deletedKeys.includes('preview/2026/trip/video_500.webp'));
    assert.equal(
        deletedKeys.includes('original_video/2026/trip/500.mp4'),
        false,
    );
});

// --- Review #18 (HIGH): Active gallery-video-* temp dir protected from cleanupOrphanTempDirs ---

test('Review #18: cleanupOrphanTempDirs protects activeTempDirs & dirs with recently written files, and processVideoJob registers/unregisters jobDir', async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'test-r18-'));
    try {
        const activeDir = path.join(tmpBase, 'gallery-video-active');
        const activeFileDir = path.join(tmpBase, 'gallery-video-writing');
        const orphanDir = path.join(tmpBase, 'gallery-video-orphan');
        await Promise.all([
            fs.mkdir(activeDir),
            fs.mkdir(activeFileDir),
            fs.mkdir(orphanDir),
        ]);

        const nowMs = Date.now();
        const twoHoursAgo = new Date(nowMs - 2 * 60 * 60 * 1000);
        const tenSecondsAgo = new Date(nowMs - 10 * 1000);

        // Write files inside dirs, then backdate directory inodes to 2 hours ago
        const activeOutFile = path.join(activeFileDir, 'out_1080.mp4');
        const orphanOutFile = path.join(orphanDir, 'out_1080.mp4');
        await fs.writeFile(activeOutFile, Buffer.from('encoding-frame'));
        await fs.writeFile(orphanOutFile, Buffer.from('abandoned'));
        await fs.utimes(activeOutFile, tenSecondsAgo, tenSecondsAgo);
        await fs.utimes(orphanOutFile, twoHoursAgo, twoHoursAgo);
        await fs.utimes(activeDir, twoHoursAgo, twoHoursAgo);
        await fs.utimes(activeFileDir, twoHoursAgo, twoHoursAgo);
        await fs.utimes(orphanDir, twoHoursAgo, twoHoursAgo);

        registerActiveTempDir(activeDir);
        assert.equal(isActiveTempDir(activeDir), true);

        // 1. Hourly cleanup (1h threshold): skips activeDir (in Set) AND activeFileDir (recent file mtime), deletes orphanDir!
        const removed1 = await cleanupOrphanTempDirs(60 * 60 * 1000, tmpBase, {
            pattern: WORKER_ORPHAN_TMP_RE,
            now: nowMs,
        });
        assert.equal(removed1, 1);
        assert.ok(await fs.stat(activeDir));
        assert.ok(await fs.stat(activeFileDir));
        await assert.rejects(() => fs.stat(orphanDir));

        // 2. Even maxAgeMs=0 MUST NOT remove registered activeDir!
        const removedZero = await cleanupOrphanTempDirs(0, tmpBase, {
            pattern: WORKER_ORPHAN_TMP_RE,
            now: nowMs,
        });
        assert.equal(removedZero, 1); // only unregistered activeFileDir removed when maxAgeMs=0
        assert.ok(await fs.stat(activeDir));

        // 3. After unregistering, stale activeDir IS cleaned!
        unregisterActiveTempDir(activeDir);
        assert.equal(isActiveTempDir(activeDir), false);
        const removedAfter = await cleanupOrphanTempDirs(
            60 * 60 * 1000,
            tmpBase,
            { pattern: WORKER_ORPHAN_TMP_RE, now: nowMs },
        );
        assert.equal(removedAfter, 1);
        await assert.rejects(() => fs.stat(activeDir));

        // 4. processVideoJob registers its jobDir during execution and unregisters in finally
        let capturedJobDir = null;
        let wasActiveDuringDownload = false;
        await assert.rejects(
            () =>
                processVideoJob(
                    {
                        folderPath: '2026/trip',
                        baseName: 'video_18',
                        bareName: '18',
                        origExt: '.mp4',
                        sourceKey: 'original_video/2026/trip/18.mp4',
                        originalVideoKey: 'original_video/2026/trip/18.mp4',
                        statusKey: 'processing/2026/trip/video_18.json',
                    },
                    {
                        deps: {
                            headObjectMeta: async () => ({
                                exists: true,
                                size: 1024,
                                uid: 'u18',
                            }),
                            checkTmpDiskSpace: async () => ({ ok: true }),
                            downloadS3ToFile: async (_key, dest) => {
                                capturedJobDir = path.dirname(dest);
                                wasActiveDuringDownload =
                                    isActiveTempDir(capturedJobDir);
                                throw new Error('Simulated download stop');
                            },
                            setJobProgress: async () => {},
                            uploadToS3: async () => ({ ETag: '"s"' }),
                            deleteFromS3: async () => {},
                        },
                    },
                ),
            /Simulated download stop/,
        );
        assert.ok(capturedJobDir);
        assert.equal(wasActiveDuringDownload, true);
        assert.equal(isActiveTempDir(capturedJobDir), false);
    } finally {
        await fs.rm(tmpBase, { recursive: true, force: true });
    }
});

// --- Review #45 (MEDIUM): schema.js normalizes users & enforces NOT NULL + session_version >= 1 ---

test('Review #45: schema.js idempotently normalizes users.role/is_active/session_version and enforces NOT NULL + users_session_version_check matching 01-create-tables.sql', async () => {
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

    assert.match(initSql, /is_active boolean NOT NULL DEFAULT true/);
    assert.match(initSql, /role text NOT NULL DEFAULT 'user'/);
    assert.match(
        initSql,
        /session_version integer NOT NULL DEFAULT 1 CHECK \(session_version >= 1\)/,
    );

    const executedSql = [];
    const origQuery = pool.query;
    pool.query = async (sql) => {
        executedSql.push(String(sql));
        return { rows: [], rowCount: 0 };
    };
    try {
        await ensureSchema();
    } finally {
        pool.query = origQuery;
    }

    const joined = `${schemaJs}\n${executedSql.join('\n')}`;
    assert.match(joined, /SET role = 'user'\s+WHERE role IS NULL/i);
    assert.match(joined, /SET is_active = true\s+WHERE is_active IS NULL/i);
    assert.match(
        joined,
        /SET session_version = 1\s+WHERE session_version IS NULL OR session_version < 1/i,
    );
    assert.match(joined, /ALTER COLUMN role SET NOT NULL/i);
    assert.match(joined, /ALTER COLUMN is_active SET NOT NULL/i);
    assert.match(joined, /ALTER COLUMN session_version SET NOT NULL/i);
    assert.match(
        joined,
        /ADD CONSTRAINT users_session_version_check\s+CHECK \(session_version >= 1\)/i,
    );
});

after(async () => {
    await pool.end().catch(() => {});
});
