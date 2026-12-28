import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import {
    abortMultipartUpload,
    completeMultipartUpload,
    copyObjectInS3,
    createMultipartUpload,
    headObjectMeta,
    isMultipartEtag,
    isRetryableS3Error,
    listMultipartParts,
    uploadFileToS3Multipart,
    uploadPartToS3,
    uploadStreamWithRetry,
} from '../utils/s3Client.js';
import { stripLocation, hasLocation } from '../utils/stripLocation.js';
import { processGalleryReorderJob } from '../workers/galleryReorderJobProcessor.js';
import { processGallerySoftDeleteJob } from '../workers/gallerySoftDeleteJobProcessor.js';
import { processVideoJob } from '../workers/videoJobProcessor.js';
import { sweepExpiredMultipartUploads } from '../workers/multipartSweeper.js';

function createMockS3Client() {
    const objects = new Map();
    const uploads = new Map();
    const calls = [];
    let uploadSeq = 0;

    const send = async (cmd) => {
        const name = cmd.constructor.name;
        const input = cmd.input;
        calls.push({ name, input });

        if (name === 'HeadObjectCommand') {
            const obj = objects.get(input.Key);
            if (!obj) {
                const err = new Error('NotFound');
                err.Code = 'NotFound';
                err.$metadata = { httpStatusCode: 404 };
                throw err;
            }
            return {
                ETag: `"${obj.etag}"`,
                ContentLength: obj.size,
                ContentType: obj.contentType || 'application/octet-stream',
                CacheControl: obj.cacheControl,
                Metadata: obj.metadata || {},
                LastModified: new Date(),
            };
        }

        if (name === 'PutObjectCommand') {
            let size = 0;
            if (Buffer.isBuffer(input.Body)) {
                size = input.Body.length;
            } else if (
                input.Body &&
                typeof input.Body[Symbol.asyncIterator] === 'function'
            ) {
                for await (const chunk of input.Body) {
                    size += chunk.length;
                }
            }
            const etag = `single-${input.Key.replace(/[^a-z0-9]/gi, '').slice(-8)}-${size}`;
            objects.set(input.Key, {
                etag,
                size,
                contentType: input.ContentType,
                cacheControl: input.CacheControl,
                metadata: input.Metadata || {},
            });
            return { ETag: `"${etag}"` };
        }

        if (name === 'CopyObjectCommand') {
            const rawSource = decodeURIComponent(
                String(input.CopySource || '').replace(/^[^/]*\//, ''),
            );
            const src = objects.get(rawSource);
            if (!src) {
                const err = new Error('NoSuchKey');
                err.Code = 'NoSuchKey';
                err.$metadata = { httpStatusCode: 404 };
                throw err;
            }
            // Simulate S3 single-part CopyObject stripping multipart -N suffix
            const baseEtag = src.etag.replace(/-\d+$/, '');
            const destEtag = isMultipartEtag(src.etag)
                ? `copiedsingle${baseEtag.slice(0, 12)}`
                : src.etag;
            objects.set(input.Key, {
                etag: destEtag,
                size: src.size,
                contentType: src.contentType,
                cacheControl: src.cacheControl,
                metadata: { ...(src.metadata || {}) },
            });
            return { CopyObjectResult: { ETag: `"${destEtag}"` } };
        }

        if (name === 'CreateMultipartUploadCommand') {
            uploadSeq += 1;
            const uploadId = `up-${uploadSeq}`;
            uploads.set(uploadId, {
                key: input.Key,
                contentType: input.ContentType,
                cacheControl: input.CacheControl,
                metadata: { ...(input.Metadata || {}) },
                parts: new Map(),
            });
            return { UploadId: uploadId };
        }

        if (name === 'UploadPartCommand') {
            const up = uploads.get(input.UploadId);
            if (!up) {
                const err = new Error('NoSuchUpload');
                err.Code = 'NoSuchUpload';
                err.$metadata = { httpStatusCode: 404 };
                throw err;
            }
            let size = 0;
            if (Buffer.isBuffer(input.Body)) {
                size = input.Body.length;
            } else {
                for await (const chunk of input.Body) {
                    size += chunk.length;
                }
            }
            const etag = `partetag${input.PartNumber}len${size}`;
            up.parts.set(input.PartNumber, { etag, size });
            return { ETag: `"${etag}"` };
        }

        if (name === 'UploadPartCopyCommand') {
            const up = uploads.get(input.UploadId);
            if (!up) {
                const err = new Error('NoSuchUpload');
                err.Code = 'NoSuchUpload';
                err.$metadata = { httpStatusCode: 404 };
                throw err;
            }
            const m = String(input.CopySourceRange || '').match(
                /^bytes=(\d+)-(\d+)$/,
            );
            const size = m ? Number(m[2]) - Number(m[1]) + 1 : 0;
            const etag = `copypart${input.PartNumber}len${size}`;
            up.parts.set(input.PartNumber, { etag, size });
            return { CopyPartResult: { ETag: `"${etag}"` } };
        }

        if (name === 'ListPartsCommand') {
            const up = uploads.get(input.UploadId);
            const parts = [...(up?.parts.entries() || [])]
                .sort((a, b) => a[0] - b[0])
                .map(([partNumber, info]) => ({
                    PartNumber: partNumber,
                    ETag: `"${info.etag}"`,
                    Size: info.size,
                }));
            return { Parts: parts, IsTruncated: false };
        }

        if (name === 'CompleteMultipartUploadCommand') {
            const up = uploads.get(input.UploadId);
            const totalSize = [...up.parts.values()].reduce(
                (acc, p) => acc + p.size,
                0,
            );
            const finalEtag = `mpcomplete${input.MultipartUpload.Parts.length}-${input.MultipartUpload.Parts.length}`;
            objects.set(up.key, {
                etag: finalEtag,
                size: totalSize,
                contentType: up.contentType,
                cacheControl: up.cacheControl,
                metadata: { ...(up.metadata || {}) },
            });
            uploads.delete(input.UploadId);
            return { ETag: `"${finalEtag}"` };
        }

        if (name === 'AbortMultipartUploadCommand') {
            uploads.delete(input.UploadId);
            return {};
        }

        throw new Error(`Unexpected S3 command: ${name}`);
    };

    return { client: { send }, objects, uploads, calls };
}

test('isRetryableS3Error & uploadStreamWithRetry skip deterministic 4xx but retry 408/429/5xx', async () => {
    const mkErr = (status) => {
        const err = new Error(`HTTP ${status}`);
        err.$metadata = { httpStatusCode: status };
        return err;
    };

    assert.equal(isRetryableS3Error(mkErr(400)), false);
    assert.equal(isRetryableS3Error(mkErr(403)), false);
    assert.equal(isRetryableS3Error(mkErr(404)), false);
    assert.equal(isRetryableS3Error(mkErr(413)), false);
    assert.equal(isRetryableS3Error(mkErr(408)), true);
    assert.equal(isRetryableS3Error(mkErr(429)), true);
    assert.equal(isRetryableS3Error(mkErr(500)), true);
    assert.equal(isRetryableS3Error(mkErr(503)), true);

    // 403 fails on attempt 1 without retry
    let attempts403 = 0;
    await assert.rejects(
        () =>
            uploadStreamWithRetry({
                maxAttempts: 3,
                baseBackoffMs: 1,
                createStream: () => Readable.from(['x']),
                send: async () => {
                    attempts403 += 1;
                    throw mkErr(403);
                },
            }),
        /HTTP 403/,
    );
    assert.equal(attempts403, 1);

    // 429 retries and succeeds
    let attempts429 = 0;
    const ok = await uploadStreamWithRetry({
        maxAttempts: 3,
        baseBackoffMs: 1,
        createStream: () => Readable.from(['x']),
        send: async () => {
            attempts429 += 1;
            if (attempts429 < 2) {
                throw mkErr(429);
            }
            return { ok: true };
        },
    });
    assert.deepEqual(ok, { ok: true });
    assert.equal(attempts429, 2);
});

test('s3Client multipart API: create -> uploadPart -> listParts -> complete (sorted) & headObjectMeta returns uid/exists', async () => {
    const mock = createMockS3Client();

    const missing = await headObjectMeta('no/such/key.mp4', {
        client: mock.client,
    });
    assert.equal(missing.exists, false);
    assert.equal(missing.uid, null);

    const created = await createMultipartUpload(
        'original_video/2025/trip/1.mp4',
        'video/mp4',
        { client: mock.client, cacheControl: 'private, max-age=3600' },
    );
    assert.ok(created.uploadId);
    assert.ok(created.uid);

    // Upload parts out of order to verify sorting on complete
    const p2 = await uploadPartToS3({
        key: 'original_video/2025/trip/1.mp4',
        uploadId: created.uploadId,
        partNumber: 2,
        body: Buffer.alloc(1024, 2),
        contentLength: 1024,
        client: mock.client,
    });
    const p1 = await uploadPartToS3({
        key: 'original_video/2025/trip/1.mp4',
        uploadId: created.uploadId,
        partNumber: 1,
        body: Buffer.alloc(2048, 1),
        contentLength: 2048,
        client: mock.client,
    });

    const listed = await listMultipartParts({
        key: 'original_video/2025/trip/1.mp4',
        uploadId: created.uploadId,
        client: mock.client,
    });
    assert.deepEqual(
        listed.map((p) => [p.partNumber, p.size]),
        [
            [1, 2048],
            [2, 1024],
        ],
    );

    const completed = await completeMultipartUpload({
        key: 'original_video/2025/trip/1.mp4',
        uploadId: created.uploadId,
        parts: [p2, p1],
        client: mock.client,
    });
    assert.ok(isMultipartEtag(completed.etag));
    const completeCall = mock.calls.find(
        (c) => c.name === 'CompleteMultipartUploadCommand',
    );
    assert.deepEqual(
        completeCall.input.MultipartUpload.Parts.map((p) => p.PartNumber),
        [1, 2],
    );

    const head = await headObjectMeta('original_video/2025/trip/1.mp4', {
        client: mock.client,
    });
    assert.equal(head.exists, true);
    assert.equal(head.size, 3072);
    assert.equal(head.uid, created.uid);
    assert.equal(head.metadata['gallery-uid'], created.uid);
});

test('uploadFileToS3Multipart uses single PutObject <= threshold, multipart slices > threshold, and aborts on failure', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-mp-file-'));
    try {
        const smallFile = path.join(dir, 'small.mp4');
        const bigFile = path.join(dir, 'big.mp4');
        await fs.writeFile(smallFile, Buffer.alloc(1024, 0xaa));
        await fs.writeFile(bigFile, Buffer.alloc(10_000, 0xbb));

        const mock = createMockS3Client();

        const smallRes = await uploadFileToS3Multipart(
            smallFile,
            'original_video/2025/a/1.mp4',
            'video/mp4',
            {
                multipartThresholdBytes: 4096,
                client: mock.client,
                streamClient: mock.client,
            },
        );
        assert.equal(smallRes.multipart, false);
        assert.ok(smallRes.uid);

        const bigRes = await uploadFileToS3Multipart(
            bigFile,
            'original_video/2025/a/2.mp4',
            'video/mp4',
            {
                multipartThresholdBytes: 4096,
                partSize: 4096,
                client: mock.client,
                streamClient: mock.client,
            },
        );
        assert.equal(bigRes.multipart, true);
        assert.ok(isMultipartEtag(bigRes.etag));
        const head = await headObjectMeta('original_video/2025/a/2.mp4', {
            client: mock.client,
        });
        assert.equal(head.size, 10_000);
        assert.equal(head.uid, bigRes.uid);

        // Failure on part 2 MUST call AbortMultipartUpload so zero orphan parts remain
        const failMock = createMockS3Client();
        const failingStreamClient = {
            send: async (cmd) => {
                if (
                    cmd.constructor.name === 'UploadPartCommand' &&
                    cmd.input.PartNumber === 2
                ) {
                    const err = new Error('Forbidden');
                    err.$metadata = { httpStatusCode: 403 };
                    throw err;
                }
                return failMock.client.send(cmd);
            },
        };
        await assert.rejects(
            () =>
                uploadFileToS3Multipart(
                    bigFile,
                    'original_video/2025/a/3.mp4',
                    'video/mp4',
                    {
                        multipartThresholdBytes: 4096,
                        partSize: 4096,
                        client: failMock.client,
                        streamClient: failingStreamClient,
                    },
                ),
            /Forbidden/,
        );
        assert.equal(failMock.uploads.size, 0);
        assert.ok(
            failMock.calls.some(
                (c) => c.name === 'AbortMultipartUploadCommand',
            ),
        );
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('copyObjectInS3 uses UploadPartCopy above threshold (supports >5 GiB), preserves metadata/uid, and aborts on error', async () => {
    const mock = createMockS3Client();
    const uid = '11111111-2222-3333-4444-555555555555';
    const bigSize = 6 * 1024 * 1024 * 1024; // 6 GiB!
    mock.objects.set('original_video/2025/trip/big.mov', {
        etag: 'abcdef1234567890-192',
        size: bigSize,
        contentType: 'video/quicktime',
        cacheControl: 'private, max-age=3600',
        metadata: { 'gallery-uid': uid },
    });

    // Simulate >500 MiB UploadPartCopy with 2 GiB parts (3 parts for 6 GiB)
    const copied = await copyObjectInS3(
        'original_video/2025/trip/big.mov',
        'original_video/2025/trip/big_moved.mov',
        {
            client: mock.client,
            singleCopyMaxBytes: 500 * 1024 * 1024,
            partSize: 2 * 1024 * 1024 * 1024,
            concurrency: 2,
        },
    );

    assert.equal(copied.multipart, true);
    assert.equal(copied.size, bigSize);
    assert.equal(copied.uid, uid);
    assert.ok(isMultipartEtag(copied.etag));

    const partCopyCalls = mock.calls.filter(
        (c) => c.name === 'UploadPartCopyCommand',
    );
    assert.equal(partCopyCalls.length, 3);
    assert.equal(
        partCopyCalls[0].input.CopySourceRange,
        `bytes=0-${2 * 1024 * 1024 * 1024 - 1}`,
    );
    assert.equal(
        partCopyCalls[2].input.CopySourceRange,
        `bytes=${4 * 1024 * 1024 * 1024}-${bigSize - 1}`,
    );

    const destHead = await headObjectMeta(
        'original_video/2025/trip/big_moved.mov',
        { client: mock.client },
    );
    assert.equal(destHead.exists, true);
    assert.equal(destHead.size, bigSize);
    assert.equal(destHead.uid, uid);
    assert.equal(destHead.contentType, 'video/quicktime');

    // Error during UploadPartCopy aborts multipart cleanly
    const failMock = createMockS3Client();
    failMock.objects.set('src.mov', {
        etag: 'abc-10',
        size: 1000,
        contentType: 'video/quicktime',
        metadata: { 'gallery-uid': uid },
    });
    const failingClient = {
        send: async (cmd) => {
            if (
                cmd.constructor.name === 'UploadPartCopyCommand' &&
                cmd.input.PartNumber === 2
            ) {
                throw new Error('copy part failed');
            }
            return failMock.client.send(cmd);
        },
    };
    await assert.rejects(
        () =>
            copyObjectInS3('src.mov', 'dst.mov', {
                client: failingClient,
                singleCopyMaxBytes: 100,
                partSize: 400,
            }),
        /copy part failed/,
    );
    assert.equal(failMock.uploads.size, 0);
    assert.ok(
        failMock.calls.some((c) => c.name === 'AbortMultipartUploadCommand'),
    );
});

test('galleryReorderJobProcessor & gallerySoftDeleteJobProcessor handle multipart ETags, UploadPartCopy, and rollback corrupt copies', async () => {
    const mock = createMockS3Client();
    const uid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const fileSize = 2 * 1024 * 1024 * 1024; // 2 GiB multipart object

    mock.objects.set('original_video/2025/trip/10.mp4', {
        etag: '0123456789abcdef0123456789abcdef-128',
        size: fileSize,
        contentType: 'video/mp4',
        metadata: { 'gallery-uid': uid },
    });

    const deps = {
        copyObjectInS3: (src, dst, opts) =>
            copyObjectInS3(src, dst, {
                ...opts,
                client: mock.client,
                singleCopyMaxBytes: 500 * 1024 * 1024,
                partSize: 1024 * 1024 * 1024,
            }),
        deleteFromS3: async (key) => {
            mock.objects.delete(key);
        },
        headObjectMeta: (key, opts) =>
            headObjectMeta(key, { ...opts, client: mock.client }),
        uploadToS3: async () => ({ ETag: '"status"' }),
        syncCardByPath: async () => {},
        touchJobLock: async () => {},
        maxAttempts: 2,
        retryDelayMs: 1,
    };

    // 1. Reorder 2 GiB multipart video (10.mp4 -> 1.mp4) via UploadPartCopy
    const reorderRes = await processGalleryReorderJob(
        {
            folderPath: '2025/trip',
            jobId: 'reorder-1',
            statusKey: 'processing/reorder/2025/trip/reorder-1.json',
            moves: [
                {
                    sourceKey: 'original_video/2025/trip/10.mp4',
                    targetKey: 'original_video/2025/trip/1.mp4',
                    hash: '0123456789abcdef0123456789abcdef-128',
                    size: fileSize,
                },
            ],
        },
        { jobId: 'q1', deps },
    );
    assert.equal(reorderRes.total, 1);
    assert.equal(mock.objects.has('original_video/2025/trip/10.mp4'), false);
    const movedObj = mock.objects.get('original_video/2025/trip/1.mp4');
    assert.ok(movedObj);
    assert.equal(movedObj.size, fileSize);
    assert.equal(movedObj.metadata['gallery-uid'], uid);

    // 2. Soft-delete single-part copy of a 100 MiB multipart-uploaded object (ETag loses -N suffix!)
    const size100M = 100 * 1024 * 1024;
    mock.objects.set('original_video/2025/trip/2.mp4', {
        etag: 'fedcba9876543210fedcba9876543210-12',
        size: size100M,
        contentType: 'video/mp4',
        metadata: { 'gallery-uid': uid },
    });
    const sdRes = await processGallerySoftDeleteJob(
        {
            action: 'delete',
            folderPath: '2025/trip',
            moves: [
                {
                    sourceKey: 'original_video/2025/trip/2.mp4',
                    targetKey:
                        'original_video/2025/trip/delete_video_2__deleteCreated_20261227.mp4',
                    hash: 'fedcba9876543210fedcba9876543210-12',
                    size: size100M,
                },
            ],
        },
        { jobId: 'q2', deps },
    );
    assert.equal(sdRes.totalMoves, 1);
    assert.equal(mock.objects.has('original_video/2025/trip/2.mp4'), false);
    assert.equal(
        mock.objects.has(
            'original_video/2025/trip/delete_video_2__deleteCreated_20261227.mp4',
        ),
        true,
    );

    // 3. Soft-delete verification failure MUST roll back targetKey (no orphan delete_* duplicate!)
    mock.objects.set('original_video/2025/trip/3.mp4', {
        etag: 'plainmd5etag',
        size: 5000,
        contentType: 'video/mp4',
        metadata: {},
    });
    const corruptDeps = {
        ...deps,
        copyObjectInS3: async (src, dst) => {
            mock.objects.set(dst, {
                etag: 'corruptedetag',
                size: 4999,
                contentType: 'video/mp4',
                metadata: {},
            });
            return {
                etag: 'corruptedetag',
                size: 5000,
                uid: null,
                multipart: false,
            };
        },
    };
    await assert.rejects(
        () =>
            processGallerySoftDeleteJob(
                {
                    action: 'delete',
                    folderPath: '2025/trip',
                    moves: [
                        {
                            sourceKey: 'original_video/2025/trip/3.mp4',
                            targetKey:
                                'original_video/2025/trip/delete_video_3__deleteCreated_20261227.mp4',
                            hash: 'plainmd5etag',
                            size: 5000,
                        },
                    ],
                },
                { jobId: 'q3', deps: corruptDeps },
            ),
        /Hash mismatch after rename/,
    );
    // Source preserved AND corrupt target rolled back!
    assert.equal(mock.objects.has('original_video/2025/trip/3.mp4'), true);
    assert.equal(
        mock.objects.has(
            'original_video/2025/trip/delete_video_3__deleteCreated_20261227.mp4',
        ),
        false,
    );
});

test('sweepExpiredMultipartUploads atomically claims expired active & stale completing S3 uploads, preserves active video-upload covers, deletes orphaned covers, prunes old rows, and reverts transient failures', async () => {
    const aborted = [];
    const deletedCovers = [];
    const expiredIds = [];
    const reverted = [];
    const seenSql = [];
    const now = new Date('2026-12-27T10:00:00.000Z');

    const query = async (sql, params) => {
        seenSql.push({ sql, params });
        if (sql.includes("SET status = 'expiring'")) {
            assert.match(
                sql,
                /status = 'active' AND expires_at < \$1 AND updated_at < \$2/,
            );
            assert.match(sql, /status = 'completing' AND updated_at < \$3/);
            assert.match(sql, /FOR UPDATE SKIP LOCKED/);
            assert.equal(params[0], now.toISOString());
            assert.equal(params[1], '2026-12-27T09:50:00.000Z');
            assert.equal(params[2], '2026-12-27T09:30:00.000Z');
            assert.equal(params[3], 50);
            return {
                rows: [
                    {
                        id: 'sess-1',
                        source_key: 'processing/source/2025/a/video_1.mp4',
                        cover_source_key:
                            'processing/cover/2025/a/video_1.webp',
                        s3_upload_id: 'up-expired-1',
                        status_key: 'processing/2025/a/video_1.json',
                        status: 'active',
                    },
                    {
                        id: 'sess-stale-completing',
                        source_key: 'processing/source/2025/a/video_3.mp4',
                        cover_source_key:
                            'processing/cover/2025/a/video_3.webp',
                        s3_upload_id: 'up-completing-3',
                        status_key: 'processing/2025/a/video_3.json',
                        status: 'completing',
                    },
                    {
                        id: 'sess-2',
                        source_key: 'processing/source/2025/a/video_2.mp4',
                        cover_source_key: null,
                        s3_upload_id: 'up-transient-fail',
                        status_key: 'processing/2025/a/video_2.json',
                        status: 'active',
                    },
                ],
            };
        }
        if (sql.includes('FROM public.jobs')) {
            return { rows: [], rowCount: 0 };
        }
        if (sql.includes("SET status = 'expired'")) {
            assert.match(sql, /status = 'expiring'/);
            expiredIds.push(params[0]);
            return { rowCount: 1 };
        }
        if (sql.includes('SET status = $2')) {
            reverted.push({ id: params[0], status: params[1] });
            return { rowCount: 1 };
        }
        if (sql.includes('DELETE FROM public.upload_sessions')) {
            assert.match(
                sql,
                /status IN \('completed', 'aborted', 'expired', 'failed'\)/,
            );
            return { rowCount: 4 };
        }
        return { rows: [], rowCount: 0 };
    };

    const res = await sweepExpiredMultipartUploads(now, {
        query,
        abortMultipartUpload: async ({ key, uploadId }) => {
            if (uploadId === 'up-transient-fail') {
                throw new Error('temporary S3 outage');
            }
            aborted.push({ key, uploadId });
        },
        deleteFromS3: async (key) => {
            deletedCovers.push(key);
        },
    });

    assert.deepEqual(res, {
        scanned: 3,
        expired: 2,
        completed: 0,
        failed: 1,
        pruned: 4,
    });
    assert.deepEqual(aborted, [
        {
            key: 'processing/source/2025/a/video_1.mp4',
            uploadId: 'up-expired-1',
        },
        {
            key: 'processing/source/2025/a/video_3.mp4',
            uploadId: 'up-completing-3',
        },
    ]);
    assert.deepEqual(deletedCovers, [
        'processing/cover/2025/a/video_1.webp',
        'processing/cover/2025/a/video_3.webp',
    ]);
    assert.deepEqual(expiredIds, ['sess-1', 'sess-stale-completing']);
    assert.deepEqual(reverted, [{ id: 'sess-2', status: 'active' }]);

    // Also verify abortMultipartUpload ignores NoSuchUpload (idempotent)
    const mock = createMockS3Client();
    await abortMultipartUpload({
        key: 'nonexistent.mp4',
        uploadId: 'missing-upload',
        client: mock.client,
    });
});

test('stripLocation supports inPlace=true (2-arg and 3-arg) without doubling RAM and preserves input when inPlace=false', () => {
    // Minimal Little-Endian TIFF with IFD0 -> GPS IFD (tag 0x8825 -> offset 26)
    // GPS IFD: 1 entry (tag 0x0001 GPSLatitudeRef, ASCII, count 2, inline "N\0\0\0")
    const makeTiffWithGps = () => {
        const buf = Buffer.alloc(64, 0);
        buf.write('II', 0, 'latin1');
        buf.writeUInt16LE(42, 2);
        buf.writeUInt32LE(8, 4); // IFD0 at 8
        buf.writeUInt16LE(1, 8); // 1 entry in IFD0
        buf.writeUInt16LE(0x8825, 10); // GPS IFD tag
        buf.writeUInt16LE(4, 12); // LONG
        buf.writeUInt32LE(1, 14); // count 1
        buf.writeUInt32LE(26, 18); // GPS IFD at 26
        buf.writeUInt16LE(1, 26); // 1 entry in GPS IFD
        buf.writeUInt16LE(1, 28); // GPSLatitudeRef
        buf.writeUInt16LE(2, 30); // ASCII
        buf.writeUInt32LE(2, 32); // count 2
        buf.write('N\0', 36, 'latin1');
        return buf;
    };

    // Default (inPlace: false): original buffer untouched
    const orig1 = makeTiffWithGps();
    assert.equal(hasLocation(orig1), true);
    const copyRes = stripLocation(orig1);
    assert.equal(copyRes.changed, true);
    assert.notEqual(copyRes.buffer, orig1);
    assert.equal(hasLocation(orig1), true);
    assert.equal(hasLocation(copyRes.buffer), false);

    // 2-arg inPlace: true -> mutates buffer in place, zero extra copy
    const orig2 = makeTiffWithGps();
    const inPlaceRes = stripLocation(orig2, { inPlace: true });
    assert.equal(inPlaceRes.changed, true);
    assert.equal(inPlaceRes.buffer, orig2);
    assert.equal(hasLocation(orig2), false);

    // 3-arg compatibility: stripLocation(buf, '.tif', { inPlace: true })
    const orig3 = makeTiffWithGps();
    const compatRes = stripLocation(orig3, '.tif', { inPlace: true });
    assert.equal(compatRes.changed, true);
    assert.equal(compatRes.buffer, orig3);
    assert.equal(hasLocation(orig3), false);
});

test('processVideoJob deletes original_video sourceKey ONLY on deterministic invalid media/privacy errors, preserving it on transient disk-full and SIGTERM abort', async () => {
    const deleted = [];
    const basePayload = {
        folderPath: '2025/trip',
        baseName: 'video_1001',
        bareName: '1001',
        origExt: '.mp4',
        sourceKey: 'original_video/2025/trip/1001.mp4',
        originalVideoKey: 'original_video/2025/trip/1001.mp4',
        statusKey: 'processing/2025/trip/video_1001.json',
        stripGps: false,
        cleanupSource: false,
    };

    const makeDeps = (overrides = {}) => ({
        headObjectMeta: async () => ({
            exists: true,
            size: 1024 * 1024,
            uid: 'u1',
        }),
        checkTmpDiskSpace: async () => ({ ok: true }),
        downloadS3ToFile: async (key, dest) => {
            await fs.writeFile(dest, Buffer.from('garbage-parts-2-to-N'));
            return { size: 20, etag: 'e1' };
        },
        probeAndValidateVideo: async () => {
            throw new Error('Unsupported video codec: flv1');
        },
        deleteFromS3: async (key) => {
            deleted.push(key);
        },
        uploadToS3: async () => ({ ETag: '"status"' }),
        setJobProgress: async () => {},
        syncCardByPath: async () => {},
        ...overrides,
    });

    // 1. Validation failure (bad codec / corrupted parts 2..N) MUST delete original_video source
    await assert.rejects(
        () => processVideoJob(basePayload, { deps: makeDeps() }),
        /Unsupported video codec/,
    );
    assert.ok(
        deleted.includes('original_video/2025/trip/1001.mp4'),
        'Expected orphaned original_video sourceKey to be deleted on validation failure',
    );

    // 2. Transient pre-download disk-full failure MUST PRESERVE original_video source for retry
    deleted.length = 0;
    await assert.rejects(
        () =>
            processVideoJob(basePayload, {
                deps: makeDeps({
                    checkTmpDiskSpace: async () => ({ ok: false }),
                }),
            }),
        /Insufficient disk space/,
    );
    assert.equal(
        deleted.includes('original_video/2025/trip/1001.mp4'),
        false,
        'Transient disk space failure must NEVER destroy uploaded original_video',
    );

    // 3. SIGTERM abort MUST NOT delete original_video source (job re-queues)
    deleted.length = 0;
    const ac = new AbortController();
    await assert.rejects(
        () =>
            processVideoJob(basePayload, {
                signal: ac.signal,
                deps: makeDeps({
                    downloadS3ToFile: async () => {
                        ac.abort();
                        const err = new Error('S3 transfer aborted');
                        err.name = 'AbortError';
                        throw err;
                    },
                }),
            }),
        /aborted/i,
    );
    assert.equal(deleted.length, 0);
});

test('processVideoJob falls back from Fast-Path mux error to transcode, but never swallows GPS verification errors (Finding #8)', async () => {
    const tinyPng = await sharp({
        create: {
            width: 32,
            height: 32,
            channels: 3,
            background: { r: 40, g: 120, b: 200 },
        },
    })
        .png()
        .toBuffer();

    const fastPathMeta = {
        demuxer: 'matroska',
        containerFamily: 'matroska',
        duration: 10,
        width: 1280,
        height: 720,
        sar: '1:1',
        displayWidth: 1280,
        displayHeight: 720,
        rotation: 0,
        rotationSource: 'none',
        videoCodec: 'h264',
        pixFmt: 'yuv420p',
        profile: 'High',
        level: 41,
        isHdrOr10Bit: false,
        videoBitrate: 2_000_000,
        hasAudio: true,
        audioCodec: 'aac',
        audioBitrate: 128_000,
        audioChannels: 2,
        audioSampleRate: 48_000,
        fps: 30,
        hasLocationMetadata: false,
        nonAvStreamCount: 0,
    };

    const payload = {
        folderPath: '2025/trip',
        baseName: 'video_2002',
        bareName: '2002',
        origExt: '.mkv',
        sourceKey: 'original_video/2025/trip/2002.mkv',
        originalVideoKey: 'original_video/2025/trip/2002.mkv',
        statusKey: 'processing/2025/trip/video_2002.json',
        stripGps: false,
        cleanupSource: false,
    };

    let transcodeCalled = 0;
    const stages = [];
    const uploaded = [];

    const baseDeps = {
        headObjectMeta: async () => ({ exists: true, size: 1024, uid: 'u2' }),
        checkTmpDiskSpace: async () => ({ ok: true }),
        downloadS3ToFile: async (key, dest) => {
            await fs.writeFile(dest, Buffer.alloc(1024, 1));
            return { size: 1024, etag: 'e2' };
        },
        probeAndValidateVideo: async () => fastPathMeta,
        extractVideoCoverFrame: async (inPath, outPng) => {
            await fs.writeFile(outPng, tinyPng);
            return outPng;
        },
        remuxWebVideoRendition: async (inPath, outPath) => {
            await fs.writeFile(outPath, Buffer.from('partial-corrupt'));
            throw new Error(
                'ffmpeg exited with code 1: non monotonically increasing dts',
            );
        },
        transcodeVideoRendition: async (inPath, outPath) => {
            transcodeCalled += 1;
            // Verify partial corrupt output from failed fast-path was cleaned before fallback
            await assert.rejects(() => fs.stat(outPath));
            await fs.writeFile(outPath, Buffer.alloc(512, 2));
            return { size: 512 };
        },
        uploadFileToS3Multipart: async (filePath, key) => {
            uploaded.push(key);
            return { etag: 'mp1', uid: 'u', multipart: false };
        },
        uploadToS3: async (buf, key) => {
            if (!key.endsWith('.json')) {
                uploaded.push(key);
            }
            return { ETag: '"prev-etag"' };
        },
        deleteFromS3: async () => {},
        setJobProgress: async (key, state) => {
            stages.push(state.stage);
        },
        saveDimensions: async () => {},
        syncCardByPath: async () => {},
    };

    // 1. Non-privacy FFmpeg mux error falls back cleanly to transcode and completes in single video_1080/ slot
    const res = await processVideoJob(payload, { deps: baseDeps });
    assert.equal(transcodeCalled, 1);
    assert.ok(stages.includes('fast_remuxing'));
    assert.ok(stages.includes('transcoding'));
    assert.ok(res.uploadedKeys.includes('video_1080/2025/trip/2002.mp4'));
    assert.equal(
        res.uploadedKeys.some((k) => k.startsWith('video_720/')),
        false,
    );
    assert.ok(res.uploadedKeys.includes('preview/2025/trip/video_2002.webp'));

    // 2. Fail-closed GPS verification error is NEVER swallowed by transcode fallback
    transcodeCalled = 0;
    await assert.rejects(
        () =>
            processVideoJob(payload, {
                deps: {
                    ...baseDeps,
                    remuxWebVideoRendition: async () => {
                        throw new Error(
                            'Fail-closed fast-path GPS verification failed (initial)',
                        );
                    },
                },
            }),
        /Fail-closed fast-path GPS verification failed/,
    );
    assert.equal(transcodeCalled, 0);
});
