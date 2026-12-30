import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import pool from '../db.js';
import {
    COVER_SYNC_SHARP_MAX_BYTES,
    COVER_SYNC_SHARP_MAX_PIXELS,
    COVER_SYNC_SHARP_NO_SHRINK_MAX_PIXELS,
    buildNarrowPrefixesForGroupBase,
    completeMultipartSession,
    fetchReconcileStatus,
    handleMediaUploadRequest,
    preUploadGuard,
    releaseVideoUploadSlot,
    shouldOffloadCoverToWorker,
} from '../routes/galleryEdit.js';
import {
    processGallerySoftDeleteJob,
    sortSoftDeleteMovesPreviewLast,
} from '../workers/gallerySoftDeleteJobProcessor.js';
import { sweepExpiredMultipartUploads } from '../workers/multipartSweeper.js';
import {
    MAX_IMAGE_DIMENSION,
    MAX_IMAGE_PIXELS,
    MAX_ORIGINAL_PHOTO_BYTES,
    processGalleryReconcileJob,
} from '../workers/galleryReconcileJobProcessor.js';
import {
    SHUTDOWN_CLEANUP_TIMEOUT_MS,
    SHUTDOWN_FINALIZE_TIMEOUT_MS,
    finalizeShutdownResources,
} from '../worker.js';
import {
    SWEEP_LOCK_STALE_MS,
    SWEEP_LOCK_STALE_SEC,
    acquireFolderSweepLock,
    cleanupStaleSweepLocks,
    publishDbBackupJobSingleFlight,
    publishFolderMutationJobSingleFlight,
    publishReconcileJobSingleFlight,
} from '../utils/jobQueue.js';
import {
    createCard,
    deleteCard,
    reorderCards,
    updateCard,
} from '../utils/cardsStore.js';
import { createUploadToken } from '../utils/uploadTokenStore.js';
import { renameMediaMetadataKeys } from '../utils/mediaDimensions.js';
import { remapShareSelectedItems } from '../utils/shareStore.js';
import { hasLocation } from '../utils/stripLocation.js';

function createRollbackFailureMockPool({ failOnSql, failRollback }) {
    const releaseArgs = [];
    const executedSql = [];
    return {
        releaseArgs,
        executedSql,
        pool: {
            async connect() {
                return {
                    async query(sql) {
                        const norm = String(sql).replace(/\s+/g, ' ').trim();
                        executedSql.push(norm);
                        if (failOnSql.test(norm)) {
                            throw new Error('simulated query failure');
                        }
                        if (norm === 'ROLLBACK' && failRollback) {
                            throw new Error('broken socket during ROLLBACK');
                        }
                        return { rows: [], rowCount: 0 };
                    },
                    release(destroy) {
                        releaseArgs.push(destroy);
                    },
                };
            },
        },
    };
}

// =========================================================================
// 1. HIGH #516 #1: gallerySoftDeleteJobProcessor metadata durability & preview-last order
// =========================================================================

test('#516 #1: gallerySoftDeleteJobProcessor throws on renameMetadataWithRetry exhaustion and recovers cleanly on idempotent retry', async () => {
    const previewKey = 'preview/2026/trip/1.webp';
    const deletedPreviewKey =
        'preview/2026/trip/delete_1__deleteCreated_20261229.webp';
    const origKey = 'original_photo/2026/trip/1.jpg';
    const deletedOrigKey =
        'original_photo/2026/trip/delete_1__deleteCreated_20261229.jpg';

    const s3 = new Map([
        [previewKey, { etag: 'ep1', size: 500, uid: 'up1' }],
        [origKey, { etag: 'eo1', size: 5000, uid: 'uo1' }],
    ]);

    let dbDown = true;
    let renameCalls = 0;
    const migrated = [];

    const runJob = () =>
        processGallerySoftDeleteJob(
            {
                action: 'delete',
                folderPath: '2026/trip',
                moves: [
                    {
                        sourceKey: previewKey,
                        targetKey: deletedPreviewKey,
                        hash: 'ep1',
                        size: 500,
                        uid: 'up1',
                    },
                    {
                        sourceKey: origKey,
                        targetKey: deletedOrigKey,
                        hash: 'eo1',
                        size: 5000,
                        uid: 'uo1',
                    },
                ],
            },
            {
                deps: {
                    metadataRetryDelayMs: 0,
                    headObjectMeta: async (key) => {
                        const obj = s3.get(key);
                        return obj
                            ? { exists: true, ...obj }
                            : { exists: false };
                    },
                    copyObjectInS3: async (src, dst) => {
                        const obj = s3.get(src);
                        s3.set(dst, { ...obj });
                        return { ...obj, multipart: false };
                    },
                    deleteFromS3: async (key) => {
                        s3.delete(key);
                    },
                    renameMediaMetadataKeys: async (batch) => {
                        renameCalls += 1;
                        if (dbDown) {
                            throw new Error('PG temporary blip');
                        }
                        migrated.push(...batch.map((m) => m.targetKey));
                    },
                    syncCardByPath: async () => {},
                    touchJobLock: async () => true,
                },
            },
        );

    // Attempt 1: S3 moves complete, DB fails all 3 retries -> MUST THROW (never swallow!)
    await assert.rejects(() => runJob(), /PG temporary blip/);
    assert.equal(
        renameCalls,
        3,
        'Must attempt metadata rename 3 times and NOT double-retry in catch',
    );
    assert.equal(s3.has(deletedOrigKey), true);
    assert.equal(s3.has(deletedPreviewKey), true);

    // Attempt 2: PG recovers -> S3 moves are idempotent no-ops with needsMetadataSync=true -> DB migrates!
    dbDown = false;
    const res = await runJob();
    assert.equal(res.totalMoves, 2);
    assert.equal(renameCalls, 4);
    assert.ok(migrated.includes(deletedPreviewKey));
});

test('#516 #1: soft-delete & restore ALWAYS move preview/ LAST (processor sort + galleryEdit prefixes)', async () => {
    // 1. Processor move sorting for BOTH delete and restore
    for (const action of ['delete', 'restore']) {
        const isDelete = action === 'delete';
        const previewSrc = isDelete
            ? 'preview/2026/trip/video_5.webp'
            : 'preview/2026/trip/delete_video_5__deleteCreated_20261229.webp';
        const previewDst = isDelete
            ? 'preview/2026/trip/delete_video_5__deleteCreated_20261229.webp'
            : 'preview/2026/trip/video_5.webp';
        const videoSrc = isDelete
            ? 'original_video/2026/trip/5.mp4'
            : 'original_video/2026/trip/delete_video_5__deleteCreated_20261229.mp4';
        const videoDst = isDelete
            ? 'original_video/2026/trip/delete_video_5__deleteCreated_20261229.mp4'
            : 'original_video/2026/trip/5.mp4';
        const rendSrc = isDelete
            ? 'video_1080/2026/trip/5.mp4'
            : 'video_1080/2026/trip/delete_video_5__deleteCreated_20261229.mp4';
        const rendDst = isDelete
            ? 'video_1080/2026/trip/delete_video_5__deleteCreated_20261229.mp4'
            : 'video_1080/2026/trip/5.mp4';

        const s3 = new Map([
            [previewSrc, { etag: 'ep5', size: 800, uid: 'up5' }],
            [videoSrc, { etag: 'ev5', size: 5000000, uid: 'uv5' }],
            [rendSrc, { etag: 'er5', size: 1000000, uid: 'ur5' }],
        ]);
        const copyOrder = [];

        await processGallerySoftDeleteJob(
            {
                action,
                folderPath: '2026/trip',
                // Deliberately place preview/ FIRST in input payload
                moves: [
                    {
                        sourceKey: previewSrc,
                        targetKey: previewDst,
                        hash: 'ep5',
                        size: 800,
                        uid: 'up5',
                    },
                    {
                        sourceKey: videoSrc,
                        targetKey: videoDst,
                        hash: 'ev5',
                        size: 5000000,
                        uid: 'uv5',
                    },
                    {
                        sourceKey: rendSrc,
                        targetKey: rendDst,
                        hash: 'er5',
                        size: 1000000,
                        uid: 'ur5',
                    },
                ],
            },
            {
                deps: {
                    headObjectMeta: async (key) => {
                        const obj = s3.get(key);
                        return obj
                            ? { exists: true, ...obj }
                            : { exists: false };
                    },
                    copyObjectInS3: async (src, dst) => {
                        copyOrder.push(src);
                        const obj = s3.get(src);
                        s3.set(dst, { ...obj });
                        return { ...obj, multipart: false };
                    },
                    deleteFromS3: async (key) => s3.delete(key),
                    renameMediaMetadataKeys: async () => {},
                    syncCardByPath: async () => {},
                    touchJobLock: async () => true,
                },
            },
        );

        assert.deepEqual(copyOrder, [videoSrc, rendSrc, previewSrc]);
    }

    // 2. Mid-job failure on original_video/ leaves preview/ untouched (no orphan video!)
    const s3Fail = new Map([
        [
            'preview/2026/trip/video_9.webp',
            { etag: 'ep9', size: 500, uid: 'p9' },
        ],
        [
            'original_video/2026/trip/9.mp4',
            { etag: 'ev9', size: 9000000, uid: 'v9' },
        ],
    ]);
    await assert.rejects(
        () =>
            processGallerySoftDeleteJob(
                {
                    action: 'delete',
                    folderPath: '2026/trip',
                    moves: [
                        {
                            sourceKey: 'preview/2026/trip/video_9.webp',
                            targetKey:
                                'preview/2026/trip/delete_video_9__deleteCreated_20261229.webp',
                            hash: 'ep9',
                            size: 500,
                            uid: 'p9',
                        },
                        {
                            sourceKey: 'original_video/2026/trip/9.mp4',
                            targetKey:
                                'original_video/2026/trip/delete_video_9__deleteCreated_20261229.mp4',
                            hash: 'ev9',
                            size: 9000000,
                            uid: 'v9',
                        },
                    ],
                },
                {
                    deps: {
                        headObjectMeta: async (key) => {
                            const obj = s3Fail.get(key);
                            return obj
                                ? { exists: true, ...obj }
                                : { exists: false };
                        },
                        copyObjectInS3: async (src) => {
                            if (src.startsWith('original_video/')) {
                                throw new Error('S3 CopyObject failed');
                            }
                            throw new Error(
                                'preview/ must not be copied first',
                            );
                        },
                        deleteFromS3: async () => {},
                        renameMediaMetadataKeys: async () => {},
                        syncCardByPath: async () => {},
                        touchJobLock: async () => true,
                    },
                },
            ),
        /S3 CopyObject failed/,
    );
    assert.equal(s3Fail.has('preview/2026/trip/video_9.webp'), true);
    assert.equal(
        s3Fail.has(
            'preview/2026/trip/delete_video_9__deleteCreated_20261229.webp',
        ),
        false,
    );

    // 3. Direct helper & galleryEdit prefixes put preview/ strictly LAST
    const sorted = sortSoftDeleteMovesPreviewLast([
        {
            sourceKey: 'preview/2026/a/1.webp',
            targetKey: 'preview/2026/a/d1.webp',
        },
        {
            sourceKey: 'original_photo/2026/a/1.jpg',
            targetKey: 'original_photo/2026/a/d1.jpg',
        },
    ]);
    assert.equal(sorted[1].sourceKey, 'preview/2026/a/1.webp');

    const photoPrefixes = buildNarrowPrefixesForGroupBase('2026/trip', '42');
    assert.equal(
        photoPrefixes[photoPrefixes.length - 1],
        'preview/2026/trip/42.',
    );
    const videoPrefixes = buildNarrowPrefixesForGroupBase(
        '2026/trip',
        'video_42',
    );
    assert.equal(
        videoPrefixes[videoPrefixes.length - 1],
        'preview/2026/trip/video_42.',
    );
});

// =========================================================================
// 2. HIGH #516 #2: Preserve live media-purge sweep locks on worker startup
// =========================================================================

test('#516 #2: cleanupStaleSweepLocks defaults to SWEEP_LOCK_STALE_MS (10 min) and worker.js passes it at startup', async () => {
    assert.equal(SWEEP_LOCK_STALE_SEC, 600);
    assert.equal(SWEEP_LOCK_STALE_MS, 600_000);

    const calls = [];
    const mockQuery = async (sql, params) => {
        calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
        return { rowCount: 1 };
    };

    const defaultCount = await cleanupStaleSweepLocks(undefined, {
        ensureJobsTable: async () => {},
        query: mockQuery,
    });
    assert.equal(defaultCount, 1);
    assert.match(calls[0].sql, /locked_at < CURRENT_TIMESTAMP - make_interval/);
    assert.deepEqual(calls[0].params, [600]);

    // Explicit 0 still works when unconditional clear is intentionally requested
    await cleanupStaleSweepLocks(0, {
        ensureJobsTable: async () => {},
        query: mockQuery,
    });
    assert.equal(calls[1].sql.includes('locked_at <'), false);

    const workerSrc = await fs.readFile(
        path.join(process.cwd(), 'worker.js'),
        'utf8',
    );
    assert.match(
        workerSrc,
        /cleanupStaleSweepLocks\(\s*SWEEP_LOCK_STALE_MS\s*\)/,
    );
});

// =========================================================================
// 3. HIGH #516 #3 + LOW #516 #10: Backend custom video cover OOM protection + preUploadGuard
// =========================================================================

test('#516 #3 & #10: shouldOffloadCoverToWorker guards >25MP, >10MB, EXIF-rotated, and large PNG/TIFF/WebP covers; POST /upload offloads rotated covers; cover route has preUploadGuard & concurrency=1', async () => {
    assert.equal(COVER_SYNC_SHARP_MAX_PIXELS, 25_000_000);
    assert.equal(COVER_SYNC_SHARP_NO_SHRINK_MAX_PIXELS, 12_000_000);
    assert.equal(COVER_SYNC_SHARP_MAX_BYTES, 10 * 1024 * 1024);

    // Safe small unrotated JPEG -> sync resize OK
    assert.equal(
        shouldOffloadCoverToWorker({
            width: 4000,
            height: 3000,
            fileSizeBytes: 2 * 1024 * 1024,
            format: 'jpeg',
            orientation: 1,
        }),
        false,
    );
    // Exactly 25 MP unrotated JPEG under 10 MB -> sync OK
    assert.equal(
        shouldOffloadCoverToWorker({
            width: 5000,
            height: 5000,
            fileSizeBytes: 5 * 1024 * 1024,
            format: 'jpeg',
            orientation: 1,
        }),
        false,
    );
    // > 25 MP JPEG -> MUST offload to photo-worker
    assert.equal(
        shouldOffloadCoverToWorker({
            width: 6000,
            height: 5000,
            fileSizeBytes: 4 * 1024 * 1024,
            format: 'jpeg',
            orientation: 1,
        }),
        true,
    );
    // > 10 MiB file -> MUST offload
    assert.equal(
        shouldOffloadCoverToWorker({
            width: 2000,
            height: 2000,
            fileSizeBytes: 11 * 1024 * 1024,
            format: 'jpeg',
            orientation: 1,
        }),
        true,
    );
    // EXIF-rotated (orientation 6 = 90° CW) -> MUST offload (defeats sequentialRead)
    assert.equal(
        shouldOffloadCoverToWorker({
            width: 1200,
            height: 800,
            fileSizeBytes: 100 * 1024,
            format: 'jpeg',
            orientation: 6,
        }),
        true,
    );
    // Large PNG/TIFF/WebP (> 12 MP, no shrink-on-load) -> MUST offload
    for (const fmt of ['png', 'tiff', 'webp']) {
        assert.equal(
            shouldOffloadCoverToWorker({
                width: 4000,
                height: 4000,
                fileSizeBytes: 3 * 1024 * 1024,
                format: fmt,
                orientation: 1,
            }),
            true,
            `${fmt} > 12MP must offload to worker`,
        );
    }

    // Live handleMediaUploadRequest: EXIF-rotated cover with GPS offloads raw .jpg (GPS stripped!)
    // while small unrotated cover resizes synchronously to .webp
    const tmpDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'pg-cover-offload-'),
    );
    try {
        const videoPath = path.join(tmpDir, 'clip.mp4');
        const mp4 = Buffer.alloc(64, 0);
        mp4.writeUInt32BE(24, 0);
        mp4.write('ftypisom', 4, 'ascii');
        await fs.writeFile(videoPath, mp4);

        const rotatedCoverPath = path.join(tmpDir, 'rot.jpg');
        const rotatedJpeg = await sharp({
            create: {
                width: 64,
                height: 48,
                channels: 3,
                background: { r: 20, g: 80, b: 140 },
            },
        })
            .withMetadata({
                orientation: 6,
                exif: {
                    IFD3: {
                        GPSLatitudeRef: 'N',
                        GPSLatitude: '55/1 45/1 0/1',
                        GPSLongitudeRef: 'E',
                        GPSLongitude: '37/1 37/1 0/1',
                    },
                },
            })
            .jpeg()
            .toBuffer();
        const rotMeta = await sharp(rotatedJpeg).metadata();
        assert.equal(rotMeta.orientation, 6);
        assert.equal(hasLocation(rotatedJpeg), true);
        await fs.writeFile(rotatedCoverPath, rotatedJpeg);

        const uploadedBuffers = new Map();
        const publishedJobs = [];
        const resMock = {
            statusCode: 200,
            status(c) {
                this.statusCode = c;
                return this;
            },
            json(body) {
                this.body = body;
                return this;
            },
        };
        const reqMock = {
            app: { locals: {} },
            body: { path: '2026/trip', coverMap: JSON.stringify({ 0: 0 }) },
            session: { user: { id: 1, username: 'admin', role: 'admin' } },
            files: {
                media: [
                    {
                        originalname: 'clip.mp4',
                        mimetype: 'video/mp4',
                        path: videoPath,
                        size: mp4.length,
                    },
                ],
                cover: [
                    {
                        originalname: 'rot.jpg',
                        mimetype: 'image/jpeg',
                        path: rotatedCoverPath,
                        size: rotatedJpeg.length,
                    },
                ],
            },
        };

        await handleMediaUploadRequest(reqMock, resMock, {
            deps: {
                getCardByPath: async () => ({ id: 1, path: '2026/trip' }),
                countActiveMultipartSessions: async () => 0,
                probeAndValidateVideo: async () => ({
                    durationSec: 5,
                    location: null,
                }),
                uploadFileToS3Multipart: async () => ({ uid: 'vid-uid-1' }),
                uploadToS3: async (buf, key) => {
                    uploadedBuffers.set(key, buf);
                    return { ETag: '"e"' };
                },
                setJobProgress: async () => {},
                publishPhotoJob: async (job) => publishedJobs.push(job),
                logAction: () => {},
                stripGpsOnUpload: true,
            },
        });

        assert.equal(resMock.statusCode, 200);
        assert.equal(publishedJobs.length, 1);
        assert.match(
            publishedJobs[0].coverSourceKey,
            /^processing\/cover\/2026\/trip\/video_\d+\.jpg$/,
            'EXIF-rotated cover must offload raw .jpg to photo-worker instead of decoding in backend',
        );
        const uploadedCoverBuf = uploadedBuffers.get(
            publishedJobs[0].coverSourceKey,
        );
        assert.ok(Buffer.isBuffer(uploadedCoverBuf));
        assert.equal(
            hasLocation(uploadedCoverBuf),
            false,
            'Offloaded raw cover must have GPS stripped when stripGpsOnUpload=true',
        );
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }

    // Static checks: coverSharpSemaphore(1) & preUploadGuard on multipart cover route
    const galleryEditSrc = await fs.readFile(
        path.join(process.cwd(), 'routes', 'galleryEdit.js'),
        'utf8',
    );
    assert.match(
        galleryEditSrc,
        /coverSharpSemaphore\s*=\s*createAsyncSemaphore\(1\)/,
    );
    assert.match(
        galleryEditSrc,
        /'\/upload\/multipart\/:uploadId\/cover',\s*uploadRateLimiter,\s*requireActiveMultipartSession,\s*markPhotoOnlyUpload,\s*preUploadGuard,\s*uploadCoverSingle,/,
    );
});

test('#535 #1: preUploadGuard skips video-slot reservation when req._photoOnlyUpload=true and exports releaseVideoUploadSlot', async () => {
    assert.equal(typeof releaseVideoUploadSlot, 'function');

    // Spoofing X-Upload-Contains-Video: 1 on a photo-only route must NEVER reserve or exhaust video slots
    for (let i = 0; i < 5; i += 1) {
        const req = new EventEmitter();
        req.headers = {
            'content-length': '1024',
            'x-upload-contains-video': '1',
        };
        req._photoOnlyUpload = true;
        const res = new EventEmitter();
        res.writableEnded = false;
        let nextCalled = false;
        let statusSet = null;
        res.status = (code) => {
            statusSet = code;
            return res;
        };
        res.json = () => res;

        await preUploadGuard(req, res, () => {
            nextCalled = true;
        });

        assert.equal(nextCalled, true, `photo-only request ${i + 1} must pass`);
        assert.equal(statusSet, null, 'photo-only request must not hit 429');
        assert.notEqual(
            req._reservedVideoSlot,
            true,
            'photo-only request must not reserve a video upload slot',
        );
    }

    // Defensive releaseVideoUploadSlot cleanly clears _reservedVideoSlot (idempotent)
    const fakeReq = { _reservedVideoSlot: false };
    releaseVideoUploadSlot(fakeReq);
    assert.equal(fakeReq._reservedVideoSlot, false);
});

// =========================================================================
// 4. MEDIUM #513 #2: Fail-closed GPS policy fallback on transient DB errors
// =========================================================================

test('#513 #2: galleryEdit upload paths fail CLOSED (true) on transient DB errors in all 4 locations', async () => {
    // 1. handleMediaUploadRequest fails closed when getStripGpsByDefault / getStripGpsDerived throw
    const tmpDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'pg-gps-failclosed-'),
    );
    try {
        const photoPath = path.join(tmpDir, 'gps.jpg');
        const gpsJpeg = await sharp({
            create: {
                width: 32,
                height: 32,
                channels: 3,
                background: { r: 10, g: 120, b: 60 },
            },
        })
            .withExif({
                IFD3: {
                    GPSLatitudeRef: 'N',
                    GPSLatitude: '55/1 45/1 0/1',
                    GPSLongitudeRef: 'E',
                    GPSLongitude: '37/1 37/1 0/1',
                },
            })
            .jpeg()
            .toBuffer();
        assert.equal(hasLocation(gpsJpeg), true);
        await fs.writeFile(photoPath, gpsJpeg);

        const uploaded = new Map();
        const jobs = [];
        const resMock = {
            statusCode: 200,
            status(c) {
                this.statusCode = c;
                return this;
            },
            json(body) {
                this.body = body;
                return this;
            },
        };
        await handleMediaUploadRequest(
            {
                app: { locals: {} },
                body: { path: '2026/trip' },
                session: { user: { id: 1, username: 'admin', role: 'admin' } },
                files: {
                    image: [
                        {
                            originalname: 'gps.jpg',
                            mimetype: 'image/jpeg',
                            path: photoPath,
                            size: gpsJpeg.length,
                        },
                    ],
                },
            },
            resMock,
            {
                deps: {
                    getCardByPath: async () => ({ id: 1, path: '2026/trip' }),
                    envStripGpsOnUpload: false,
                    getStripGpsByDefault: async () => {
                        throw new Error('PG ECONNREFUSED');
                    },
                    getStripGpsDerived: async () => {
                        throw new Error('PG ECONNREFUSED');
                    },
                    uploadToS3: async (buf, key) => {
                        uploaded.set(key, buf);
                        return { ETag: '"e"' };
                    },
                    setJobProgress: async () => {},
                    publishPhotoJob: async (j) => jobs.push(j),
                    logAction: () => {},
                },
            },
        );

        assert.equal(resMock.statusCode, 200);
        assert.equal(jobs.length, 1);
        assert.equal(jobs[0].stripGps, true);
        assert.equal(jobs[0].stripGpsDerived, true);
        assert.equal(jobs[0].saveMapCoords, false);
        const origUploaded = uploaded.get(jobs[0].originalKey);
        assert.ok(Buffer.isBuffer(origUploaded));
        assert.equal(
            hasLocation(origUploaded),
            false,
            'Photo GPS must be stripped on DB lookup failure',
        );
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }

    // 2. completeMultipartSession fails closed when getStripGpsDerived throws
    const uploadId = '33333333-3333-4333-8333-333333333333';
    const partSize = 16 * 1024 * 1024;
    const published = [];
    const mpRes = await completeMultipartSession({
        uploadId,
        userId: '42',
        deps: {
            ensureSchema: async () => {},
            query: async (sql) => {
                if (sql.includes("SET status = 'completing'")) {
                    return {
                        rowCount: 1,
                        rows: [
                            {
                                id: uploadId,
                                user_id: '42',
                                folder_path: '2026/trip',
                                base_name: 'video_3000',
                                bare_name: '3000',
                                orig_ext: '.mp4',
                                filename: 'v.mp4',
                                source_key: 'original_video/2026/trip/3000.mp4',
                                original_video_key:
                                    'original_video/2026/trip/3000.mp4',
                                status_key:
                                    'processing/2026/trip/video_3000.json',
                                s3_upload_id: 'up-3',
                                gallery_uid: 'uid-3',
                                file_size: 1024,
                                part_size: partSize,
                                total_parts: 1,
                                uploaded_parts: { 1: 'e1' },
                                status: 'active',
                                strip_gps: false,
                                strip_gps_derived: null,
                                save_map_coords: true,
                                expires_at: new Date(
                                    Date.now() + 60_000,
                                ).toISOString(),
                            },
                        ],
                    };
                }
                return { rowCount: 1, rows: [] };
            },
            completeMultipartUpload: async () => ({ etag: 'f1' }),
            setJobProgress: async () => {},
            uploadToS3: async () => {},
            publishPhotoJob: async (job) => published.push(job),
            getStripGpsDerived: async () => {
                throw new Error('PG down');
            },
        },
    });
    assert.equal(mpRes.ok, true);
    assert.equal(published[0].stripGpsDerived, true);

    // 3. Static verification that zero fail-open .catch(() => resolveDefaultStripGps* / envStripGps) remain
    const galleryEditSrc = await fs.readFile(
        path.join(process.cwd(), 'routes', 'galleryEdit.js'),
        'utf8',
    );
    assert.equal(
        /getStripGpsByDefault\(\)\.catch\(\(\) => (?:resolveDefaultStripGps\(\)|envStripGps|false)\)/.test(
            galleryEditSrc,
        ),
        false,
        'No fail-open getStripGpsByDefault fallback may remain in galleryEdit.js',
    );
    assert.equal(
        /getStripGpsDerived\(\)\.catch\(\(\) => (?:resolveDefaultStripGpsDerived\(\)|false)\)/.test(
            galleryEditSrc,
        ),
        false,
        'No fail-open getStripGpsDerived fallback may remain in galleryEdit.js',
    );
});

// =========================================================================
// 5. MEDIUM #516 #4: Multipart crash orphan prevention (publishJob before putS3 + sweeper)
// =========================================================================

test('#516 #4: completeMultipartSession publishes job BEFORE S3 status_key and multipartSweeper cleans stale queued processing/source orphans', async () => {
    const uploadId = '44444444-4444-4444-8444-444444444444';
    const partSize = 16 * 1024 * 1024;
    const makeRow = () => ({
        id: uploadId,
        user_id: '42',
        folder_path: '2026/trip',
        base_name: 'video_4000',
        bare_name: '4000',
        orig_ext: '.mp4',
        filename: 'big.mp4',
        source_key: 'processing/source/2026/trip/video_4000.mp4',
        original_video_key: 'original_video/2026/trip/4000.mp4',
        cover_source_key: 'processing/cover/2026/trip/video_4000.webp',
        status_key: 'processing/2026/trip/video_4000.json',
        s3_upload_id: 'up-4',
        gallery_uid: 'uid-4',
        file_size: 2048,
        part_size: partSize,
        total_parts: 1,
        uploaded_parts: { 1: 'e1' },
        status: 'active',
        strip_gps: true,
        strip_gps_derived: true,
        save_map_coords: false,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
    });

    // 1. Order check: publishPhotoJob runs STRICTLY BEFORE uploadToS3(status_key)
    {
        const events = [];
        const res = await completeMultipartSession({
            uploadId,
            userId: '42',
            deps: {
                ensureSchema: async () => {},
                query: async (sql) => {
                    if (sql.includes("SET status = 'completing'")) {
                        return { rowCount: 1, rows: [makeRow()] };
                    }
                    return { rowCount: 1, rows: [] };
                },
                completeMultipartUpload: async () => {
                    events.push('s3-complete');
                    return { etag: 'f1' };
                },
                setJobProgress: async () => {
                    events.push('redis-queued');
                },
                publishPhotoJob: async () => {
                    events.push('publish-job');
                },
                uploadToS3: async (_buf, key) => {
                    events.push(`s3-status:${key}`);
                },
            },
        });
        assert.equal(res.ok, true);
        assert.ok(
            events.indexOf('publish-job') <
                events.indexOf(
                    's3-status:processing/2026/trip/video_4000.json',
                ),
            `publishPhotoJob must precede putS3(status_key); got: ${events.join(' -> ')}`,
        );
    }

    // 2. Transient S3 status_key failure AFTER publishJob must NOT delete source_key or fail HTTP 200
    {
        const deleted = [];
        const res = await completeMultipartSession({
            uploadId,
            userId: '42',
            deps: {
                ensureSchema: async () => {},
                query: async (sql) => {
                    if (sql.includes("SET status = 'completing'")) {
                        return { rowCount: 1, rows: [makeRow()] };
                    }
                    return { rowCount: 1, rows: [] };
                },
                completeMultipartUpload: async () => ({ etag: 'f1' }),
                setJobProgress: async () => {},
                publishPhotoJob: async () => {},
                uploadToS3: async () => {
                    throw new Error('S3 status write 503');
                },
                deleteFromS3: async (k) => deleted.push(k),
            },
        });
        assert.equal(res.ok, true);
        assert.equal(res.httpStatus, 200);
        assert.deepEqual(deleted, []);
    }

    // 3. multipartSweeper deletes orphaned processing/source/ AND original_video/ when status_key is stale 'queued'
    //    with NO job in public.jobs & !previewExists, while preserving original_video/ when status_key is 'done'!
    const deletedKeys = [];
    const expiredIds = [];
    const completedIds = [];
    const now = new Date('2026-12-29T12:00:00.000Z');
    const resSweep = await sweepExpiredMultipartUploads(now, {
        query: async (sql, params) => {
            if (sql.includes("SET status = 'expiring'")) {
                return {
                    rows: [
                        {
                            id: 'sess-temp-queued',
                            folder_path: '2026/trip',
                            base_name: 'video_10',
                            gallery_uid: 'uid-10',
                            source_key:
                                'processing/source/2026/trip/video_10.mp4',
                            cover_source_key: null,
                            s3_upload_id: 'up-10',
                            status_key: 'processing/2026/trip/video_10.json',
                            status: 'completing',
                        },
                        {
                            id: 'sess-orig-queued',
                            folder_path: '2026/trip',
                            base_name: 'video_11',
                            gallery_uid: 'uid-11',
                            source_key: 'original_video/2026/trip/11.mp4',
                            cover_source_key: null,
                            s3_upload_id: 'up-11',
                            status_key: 'processing/2026/trip/video_11.json',
                            status: 'completing',
                        },
                        {
                            id: 'sess-orig-done',
                            folder_path: '2026/trip',
                            base_name: 'video_12',
                            gallery_uid: 'uid-12',
                            source_key: 'original_video/2026/trip/12.mp4',
                            cover_source_key: null,
                            s3_upload_id: 'up-12',
                            status_key: 'processing/2026/trip/video_12.json',
                            status: 'completing',
                        },
                        {
                            id: 'sess-active-job',
                            folder_path: '2026/trip',
                            base_name: 'video_13',
                            gallery_uid: 'uid-13',
                            source_key:
                                'processing/source/2026/trip/video_13.mp4',
                            cover_source_key:
                                'processing/cover/2026/trip/video_13.webp',
                            s3_upload_id: 'up-13',
                            status_key: 'processing/2026/trip/video_13.json',
                            status: 'completing',
                        },
                    ],
                };
            }
            if (sql.includes('FROM public.jobs')) {
                if (params[0] === 'processing/2026/trip/video_13.json') {
                    return { rows: [{ id: 99 }], rowCount: 1 };
                }
                return { rows: [], rowCount: 0 };
            }
            if (sql.includes("SET status = 'completed'")) {
                completedIds.push(params[0]);
                return { rowCount: 1 };
            }
            if (sql.includes("SET status = 'expired'")) {
                expiredIds.push(params[0]);
                return { rowCount: 1 };
            }
            return { rows: [], rowCount: 0 };
        },
        abortMultipartUpload: async () => {},
        headObjectMeta: async (key) => {
            if (key.startsWith('preview/')) {
                return { exists: false };
            }
            if (key.startsWith('processing/2026/trip/')) {
                return { exists: true };
            }
            if (key === 'processing/source/2026/trip/video_10.mp4') {
                return { exists: true, uid: 'uid-10', size: 5_000_000_000 };
            }
            if (key === 'original_video/2026/trip/11.mp4') {
                return { exists: true, uid: 'uid-11', size: 2_000_000_000 };
            }
            if (key === 'original_video/2026/trip/12.mp4') {
                return { exists: true, uid: 'uid-12', size: 2_000_000_000 };
            }
            return { exists: false };
        },
        getObjectBufferFromS3: async (key) => {
            if (key === 'processing/2026/trip/video_12.json') {
                return Buffer.from(JSON.stringify({ status: 'done' }));
            }
            return Buffer.from(JSON.stringify({ status: 'queued' }));
        },
        deleteFromS3: async (key) => {
            deletedKeys.push(key);
        },
    });

    assert.equal(resSweep.completed, 1);
    assert.equal(resSweep.expired, 3);
    assert.deepEqual(completedIds, ['sess-active-job']);
    assert.deepEqual(expiredIds, [
        'sess-temp-queued',
        'sess-orig-queued',
        'sess-orig-done',
    ]);
    assert.deepEqual(deletedKeys, [
        'processing/source/2026/trip/video_10.mp4',
        'original_video/2026/trip/11.mp4',
    ]);
});

// =========================================================================
// 6. MEDIUM #516 #6: Reconcile progress never jumps backwards when item > 15s
// =========================================================================

test('#516 #6: fetchReconcileStatus prefers newer updatedAt / higher processed when s3Rank === redisRank', async () => {
    const baseNow = Date.UTC(2026, 11, 29, 12, 0, 0);

    // 1. Redis running is >15s old (slow RAW decode) with processed=48; S3 snapshot from item 25 is older -> MUST keep 48!
    const noJumpBack = await fetchReconcileStatus({
        rawStatusKey: 'processing/reconcile/2026/trip/job1.json',
        deps: {
            now: () => baseNow,
            getJobProgress: async () => ({
                status: 'running',
                phase: 'derivatives',
                processed: 48,
                total: 100,
                updatedAt: new Date(baseNow - 20_000).toISOString(),
            }),
            getObjectBufferFromS3: async () =>
                Buffer.from(
                    JSON.stringify({
                        status: 'running',
                        phase: 'derivatives',
                        processed: 25,
                        total: 100,
                        updatedAt: new Date(baseNow - 90_000).toISOString(),
                    }),
                ),
        },
    });
    assert.equal(noJumpBack.ok, true);
    assert.equal(noJumpBack.job.status, 'running');
    assert.equal(noJumpBack.job.processed, 48);

    // 2. S3 running has newer updatedAt -> prefer S3
    const preferNewerS3 = await fetchReconcileStatus({
        rawStatusKey: 'processing/reconcile/2026/trip/job2.json',
        deps: {
            now: () => baseNow,
            getJobProgress: async () => ({
                status: 'running',
                phase: 'derivatives',
                processed: 20,
                total: 100,
                updatedAt: new Date(baseNow - 50_000).toISOString(),
            }),
            getObjectBufferFromS3: async () =>
                Buffer.from(
                    JSON.stringify({
                        status: 'running',
                        phase: 'metadata',
                        processed: 50,
                        total: 100,
                        updatedAt: new Date(baseNow - 18_000).toISOString(),
                    }),
                ),
        },
    });
    assert.equal(preferNewerS3.ok, true);
    assert.equal(preferNewerS3.job.processed, 50);
    assert.equal(preferNewerS3.job.phase, 'metadata');

    // 3. Equal timestamps -> prefer higher processed count
    const tieTs = new Date(baseNow - 20_000).toISOString();
    const preferHigherProcessed = await fetchReconcileStatus({
        rawStatusKey: 'processing/reconcile/2026/trip/job3.json',
        deps: {
            now: () => baseNow,
            getJobProgress: async () => ({
                status: 'running',
                phase: 'metadata',
                processed: 37,
                total: 100,
                updatedAt: tieTs,
            }),
            getObjectBufferFromS3: async () =>
                Buffer.from(
                    JSON.stringify({
                        status: 'running',
                        phase: 'metadata',
                        processed: 25,
                        total: 100,
                        updatedAt: tieTs,
                    }),
                ),
        },
    });
    assert.equal(preferHigherProcessed.ok, true);
    assert.equal(preferHigherProcessed.job.processed, 37);
});

// =========================================================================
// 7. MEDIUM #516 #7: Bounded gracefulShutdown timeouts in worker.js
// =========================================================================

test('#516 #7: worker finalizeShutdownResources bounds hanging finalizeShutdownJob & pool.end()', async () => {
    assert.equal(SHUTDOWN_FINALIZE_TIMEOUT_MS, 3500);
    assert.equal(SHUTDOWN_CLEANUP_TIMEOUT_MS, 3500);

    // 1. Both hang indefinitely -> bounded timeouts resolve promptly
    const started = Date.now();
    const resTimedOut = await finalizeShutdownResources(
        { id: 1, outcome: 'running' },
        {
            finalizeTimeoutMs: 40,
            cleanupTimeoutMs: 40,
            finalizeShutdownJob: () => new Promise(() => {}),
            closeRedisClient: async () => {},
            endPool: () => new Promise(() => {}),
        },
    );
    const elapsed = Date.now() - started;
    assert.equal(resTimedOut.finalizeTimedOut, true);
    assert.equal(resTimedOut.cleanupTimedOut, true);
    assert.ok(elapsed < 1000, `Expected bounded shutdown, took ${elapsed}ms`);

    // 2. Fast completion -> no timeouts
    const resFast = await finalizeShutdownResources(
        { id: 2, outcome: 'shutdown-abort' },
        {
            finalizeTimeoutMs: 500,
            cleanupTimeoutMs: 500,
            finalizeShutdownJob: async () => true,
            closeRedisClient: async () => {},
            endPool: async () => {},
        },
    );
    assert.equal(resFast.finalizeTimedOut, false);
    assert.equal(resFast.cleanupTimedOut, false);
});

// =========================================================================
// 8. LOW #516 #8, #9, #11 + user_album_views card cleanup
// =========================================================================

test('#516 #8: schema.js adds idempotent DO $$ CHECK (>= 0) constraints for duration_sec & file_size on media_dimensions and media_metadata', async () => {
    const schemaSrc = await fs.readFile(
        path.join(process.cwd(), 'utils', 'schema.js'),
        'utf8',
    );
    assert.match(schemaSrc, /pg_advisory_xact_lock\(732910464\)/);
    for (const constraintName of [
        'media_dimensions_duration_sec_check',
        'media_dimensions_file_size_check',
        'media_metadata_duration_sec_check',
        'media_metadata_file_size_check',
    ]) {
        assert.ok(
            schemaSrc.includes(constraintName),
            `schema.js must enforce ${constraintName} for upgraded DBs`,
        );
    }
});

test('#516 #9: ROLLBACK failure calls client.release(true) across jobQueue, cardsStore, uploadTokenStore, mediaDimensions, shareStore, and galleryEdit', async () => {
    const cases = [
        {
            name: 'jobQueue.acquireFolderSweepLock',
            run: (mockPool) =>
                acquireFolderSweepLock('2026/trip', {
                    ensureJobsTable: async () => {},
                    pool: mockPool,
                }),
            failOnSql: /pg_advisory_xact_lock/,
        },
        {
            name: 'jobQueue.publishReconcileJobSingleFlight',
            run: (mockPool) =>
                publishReconcileJobSingleFlight(
                    { folderPath: '2026/trip' },
                    { ensureJobsTable: async () => {}, pool: mockPool },
                ),
            failOnSql: /pg_advisory_xact_lock/,
        },
        {
            name: 'jobQueue.publishFolderMutationJobSingleFlight',
            run: (mockPool) =>
                publishFolderMutationJobSingleFlight(
                    { folderPath: '2026/trip' },
                    { ensureJobsTable: async () => {}, pool: mockPool },
                ),
            failOnSql: /pg_advisory_xact_lock/,
        },
        {
            name: 'jobQueue.publishDbBackupJobSingleFlight',
            run: (mockPool) =>
                publishDbBackupJobSingleFlight(
                    { triggeredBy: 'manual' },
                    { ensureJobsTable: async () => {}, pool: mockPool },
                ),
            failOnSql: /pg_advisory_xact_lock/,
        },
        {
            name: 'cardsStore.createCard',
            run: (mockPool) =>
                createCard(
                    { path: '2026/trip', title: 'Trip', sortOrder: 1 },
                    {
                        pool: mockPool,
                        invalidateCardExistsCache: async () => {},
                    },
                ),
            failOnSql: /INSERT INTO cards/,
        },
        {
            name: 'cardsStore.updateCard',
            run: (mockPool) =>
                updateCard(
                    1,
                    { title: 'Updated' },
                    {
                        pool: mockPool,
                        invalidateCardExistsCache: async () => {},
                    },
                ),
            failOnSql: /FOR UPDATE/,
        },
        {
            name: 'cardsStore.reorderCards',
            run: (mockPool) => reorderCards([1], { pool: mockPool }),
            failOnSql: /pg_advisory_xact_lock/,
        },
        {
            name: 'cardsStore.deleteCard',
            run: (mockPool) =>
                deleteCard(1, {
                    pool: mockPool,
                    invalidateCardExistsCache: async () => {},
                }),
            failOnSql: /DELETE FROM cards/,
        },
        {
            name: 'uploadTokenStore.createUploadToken',
            run: (mockPool) =>
                createUploadToken(
                    { userId: '7', label: 'Shortcut' },
                    { ensureSchema: async () => {}, pool: mockPool },
                ),
            failOnSql: /pg_advisory_xact_lock/,
        },
        {
            name: 'mediaDimensions.renameMediaMetadataKeys',
            run: (mockPool) =>
                renameMediaMetadataKeys(
                    [
                        {
                            sourceKey: 'preview/2026/trip/1.webp',
                            targetKey: 'preview/2026/trip/2.webp',
                        },
                    ],
                    { ensureTable: async () => {}, pool: mockPool },
                ),
            failOnSql: /FROM public\.media_metadata/,
        },
        {
            name: 'shareStore.remapShareSelectedItems',
            run: (mockPool) =>
                remapShareSelectedItems(
                    '2026/trip',
                    [
                        {
                            sourceKey: 'preview/2026/trip/1.webp',
                            targetKey: 'preview/2026/trip/2.webp',
                        },
                    ],
                    { ensureSchema: async () => {}, pool: mockPool },
                ),
            failOnSql: /FROM public\.share_links/,
        },
    ];

    for (const c of cases) {
        const failRb = createRollbackFailureMockPool({
            failOnSql: c.failOnSql,
            failRollback: true,
        });
        await assert.rejects(
            () => c.run(failRb.pool),
            /simulated query failure/,
        );
        assert.deepEqual(
            failRb.releaseArgs,
            [true],
            `${c.name} MUST call client.release(true) when ROLLBACK fails`,
        );

        const okRb = createRollbackFailureMockPool({
            failOnSql: c.failOnSql,
            failRollback: false,
        });
        await assert.rejects(() => c.run(okRb.pool), /simulated query failure/);
        assert.deepEqual(
            okRb.releaseArgs,
            [false],
            `${c.name} MUST call client.release(false) when ROLLBACK succeeds`,
        );
    }

    // Static check for galleryEdit.js multipart init TX
    const galleryEditSrc = await fs.readFile(
        path.join(process.cwd(), 'routes', 'galleryEdit.js'),
        'utf8',
    );
    assert.match(
        galleryEditSrc,
        /let rollbackFailed = false;[\s\S]*?rollbackFailed = true;[\s\S]*?client\.release\(rollbackFailed\);/,
    );
});

test('#516 #5 (cardsStore): deleteCard cleans public.user_album_views and updateCard remaps folder_path on path rename (with 42P01 savepoint resilience)', async () => {
    // 1. deleteCard cleans user_album_views in same TX
    const deleteSqls = [];
    const deletePool = {
        async connect() {
            return {
                async query(sql, params = []) {
                    const norm = String(sql).replace(/\s+/g, ' ').trim();
                    deleteSqls.push({ sql: norm, params });
                    if (norm.startsWith('DELETE FROM cards')) {
                        return {
                            rows: [
                                {
                                    id: 5,
                                    path: '2026/trip',
                                    year: 2026,
                                    title: 'Trip',
                                    image_count: 2,
                                    video_count: 0,
                                    sort_order: 1,
                                    preview_key: null,
                                },
                            ],
                        };
                    }
                    return { rows: [], rowCount: 1 };
                },
                release() {},
            };
        },
    };
    const deleted = await deleteCard(5, {
        pool: deletePool,
        invalidateCardExistsCache: async () => {},
    });
    assert.equal(deleted?.path, '2026/trip');
    const delViewCall = deleteSqls.find((q) =>
        q.sql.includes('DELETE FROM public.user_album_views'),
    );
    assert.ok(
        delViewCall,
        'deleteCard must delete public.user_album_views rows',
    );
    assert.deepEqual(delViewCall.params, ['2026/trip']);

    // 2. updateCard remaps user_album_views atomically when path changes
    const updateSqls = [];
    const updatePool = {
        async connect() {
            return {
                async query(sql, params = []) {
                    const norm = String(sql).replace(/\s+/g, ' ').trim();
                    updateSqls.push({ sql: norm, params });
                    if (norm.includes('FOR UPDATE')) {
                        return {
                            rows: [
                                {
                                    id: 5,
                                    path: '2025/old',
                                    year: 2025,
                                    title: 'Old',
                                    image_count: 2,
                                    video_count: 0,
                                    sort_order: 1,
                                    preview_key: null,
                                    map_enabled: true,
                                },
                            ],
                        };
                    }
                    if (norm.startsWith('UPDATE cards')) {
                        return {
                            rows: [
                                {
                                    id: 5,
                                    path: '2026/new',
                                    year: 2026,
                                    title: 'Old',
                                    image_count: 2,
                                    video_count: 0,
                                    sort_order: 1,
                                    preview_key: null,
                                    map_enabled: true,
                                },
                            ],
                        };
                    }
                    return { rows: [], rowCount: 1 };
                },
                release() {},
            };
        },
    };
    const updated = await updateCard(
        5,
        { path: '2026/new', year: 2026 },
        {
            pool: updatePool,
            invalidateCardExistsCache: async () => {},
        },
    );
    assert.equal(updated?.path, '2026/new');
    const remapInsert = updateSqls.find((q) =>
        q.sql.includes('INSERT INTO public.user_album_views'),
    );
    const remapDelete = updateSqls.find((q) =>
        q.sql.includes('DELETE FROM public.user_album_views'),
    );
    assert.ok(remapInsert);
    assert.deepEqual(remapInsert.params, ['2025/old', '2026/new']);
    assert.ok(remapDelete);
    assert.deepEqual(remapDelete.params, ['2025/old']);

    // 3. Missing table (42P01) rolls back to savepoint and still commits card deletion
    let committed = false;
    const legacyPool = {
        async connect() {
            return {
                async query(sql) {
                    const norm = String(sql).replace(/\s+/g, ' ').trim();
                    if (norm.startsWith('DELETE FROM cards')) {
                        return {
                            rows: [
                                {
                                    id: 6,
                                    path: '2026/legacy',
                                    year: 2026,
                                    title: 'Legacy',
                                    image_count: 0,
                                    video_count: 0,
                                    sort_order: 0,
                                    preview_key: null,
                                },
                            ],
                        };
                    }
                    if (norm.includes('public.user_album_views')) {
                        const err = new Error('relation does not exist');
                        err.code = '42P01';
                        throw err;
                    }
                    if (norm === 'COMMIT') {
                        committed = true;
                    }
                    return { rows: [], rowCount: 0 };
                },
                release() {},
            };
        },
    };
    const legacyDeleted = await deleteCard(6, {
        pool: legacyPool,
        invalidateCardExistsCache: async () => {},
    });
    assert.equal(legacyDeleted?.path, '2026/legacy');
    assert.equal(committed, true);
});

test('#516 #11: galleryReconcileJobProcessor aligns Phase 1 ceiling to 220 MP / 25k and enforces 120 MiB maxBytes cap on s3GetBuffer(origKey)', async () => {
    assert.equal(MAX_IMAGE_PIXELS, 220_000_000);
    assert.equal(MAX_IMAGE_DIMENSION, 25_000);
    assert.equal(MAX_ORIGINAL_PHOTO_BYTES, 120 * 1024 * 1024);

    const smallJpeg = await sharp({
        create: {
            width: 32,
            height: 24,
            channels: 3,
            background: { r: 90, g: 130, b: 200 },
        },
    })
        .jpeg()
        .toBuffer();

    const getBufferCalls = [];
    const uploadedKeys = [];
    const res = await processGalleryReconcileJob(
        {
            folderPath: '2026/trip',
            statusKey: 'processing/reconcile/2026/trip/cap-check.json',
        },
        {
            deps: {
                listAllObjects: async (prefix) => {
                    if (prefix === 'original_photo/2026/trip/') {
                        return [
                            {
                                Key: 'original_photo/2026/trip/1.jpg',
                                ETag: '"e1"',
                                Size: smallJpeg.length,
                            },
                            {
                                Key: 'original_photo/2026/trip/huge.jpg',
                                ETag: '"ehuge"',
                                Size: 200 * 1024 * 1024, // 200 MiB > 120 MiB cap!
                            },
                        ];
                    }
                    return [];
                },
                getObjectBufferFromS3: async (key, opts) => {
                    getBufferCalls.push({ key, maxBytes: opts?.maxBytes });
                    if (key === 'original_photo/2026/trip/1.jpg') {
                        return smallJpeg;
                    }
                    throw new Error(
                        'Must reject >120 MiB object before download',
                    );
                },
                uploadToS3: async (_buf, key) => {
                    uploadedKeys.push(key);
                    return { ETag: '"out"' };
                },
                setJobProgress: async () => {},
                syncCardByPath: async () => {},
                backfillMediaMetadata: async () => ({
                    metadataUpdated: true,
                    gpsUpdated: false,
                    dimensionsUpdated: true,
                }),
                loadExistingMetadata: async () => new Map(),
                touchJobLock: async () => true,
            },
        },
    );

    assert.equal(
        res.errors,
        1,
        'Oversized 200 MiB original must be recorded as error',
    );
    assert.ok(uploadedKeys.includes('preview/2026/trip/1.webp'));
    assert.deepEqual(getBufferCalls, [
        {
            key: 'original_photo/2026/trip/1.jpg',
            maxBytes: MAX_ORIGINAL_PHOTO_BYTES,
        },
    ]);
});

after(async () => {
    await pool.end().catch(() => {});
});
