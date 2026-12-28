import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import express from 'express';
import sharp from 'sharp';
import pool from '../db.js';
import {
    executeClaimedJob,
    handleDroppedJob,
    runWithWorkerMutex,
} from '../worker.js';
import { JOB_MAX_ATTEMPTS } from '../utils/jobQueue.js';
import {
    isDeterministicInvalidMediaError,
    isPermanentJobError,
    markPermanentInvalidMedia,
    markPrivacyFailClosed,
} from '../utils/jobErrors.js';
import { downloadS3ToFile } from '../utils/s3Client.js';
import { hasLocation, stripLocation } from '../utils/stripLocation.js';
import { processVideoJob } from '../workers/videoJobProcessor.js';
import { sweepExpiredSoftDeletedMedia } from '../workers/softDeleteSweeper.js';
import { processGalleryReconcileJob } from '../workers/galleryReconcileJobProcessor.js';
import {
    completeMultipartSession,
    enqueueReconcileJob,
} from '../routes/galleryEdit.js';
import galleryRoutes from '../routes/gallery.js';
import galleryEditRoutes from '../routes/galleryEdit.js';
import adminRoutes from '../routes/admin.js';
import usersRoutes from '../routes/users.js';
import { sanitizeOriginalUrl } from '../utils/logger.js';
import {
    clearMediaIndex,
    clearPreviewCache,
    invalidateCardExistsCache,
    setCardExistsCache,
    setMediaIndex,
    setPreviewCache,
} from '../utils/s3Cache.js';

function makeTiffWithGps({ xmpXml = null } = {}) {
    const xmpBytes = xmpXml ? Buffer.from(xmpXml, 'utf8') : null;
    const entryCount = xmpBytes ? 2 : 1;
    const ifd0Offset = 8;
    const gpsIfdOffset = ifd0Offset + 2 + entryCount * 12 + 4;
    const gpsIfdSize = 2 + 12 + 4;
    const xmpOffset = gpsIfdOffset + gpsIfdSize;
    const totalLen = xmpBytes ? xmpOffset + xmpBytes.length : xmpOffset;

    const buf = Buffer.alloc(totalLen, 0);
    buf.write('II', 0, 'latin1');
    buf.writeUInt16LE(42, 2);
    buf.writeUInt32LE(ifd0Offset, 4);
    buf.writeUInt16LE(entryCount, ifd0Offset);

    let cursor = ifd0Offset + 2;
    if (xmpBytes) {
        buf.writeUInt16LE(0x02bc, cursor); // XMLPacket
        buf.writeUInt16LE(1, cursor + 2); // BYTE
        buf.writeUInt32LE(xmpBytes.length, cursor + 4);
        buf.writeUInt32LE(xmpOffset, cursor + 8);
        cursor += 12;
    }

    buf.writeUInt16LE(0x8825, cursor); // GPS IFD tag
    buf.writeUInt16LE(4, cursor + 2); // LONG
    buf.writeUInt32LE(1, cursor + 4);
    buf.writeUInt32LE(gpsIfdOffset, cursor + 8);

    // GPS IFD: 1 entry (GPSLatitudeRef = "N\0")
    buf.writeUInt16LE(1, gpsIfdOffset);
    buf.writeUInt16LE(1, gpsIfdOffset + 2);
    buf.writeUInt16LE(2, gpsIfdOffset + 4);
    buf.writeUInt32LE(2, gpsIfdOffset + 6);
    buf.write('N\0', gpsIfdOffset + 10, 'latin1');

    if (xmpBytes) {
        xmpBytes.copy(buf, xmpOffset);
    }
    return buf;
}

function makeIsoBox(type, payload) {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(8 + payload.length, 0);
    header.write(type, 4, 'latin1');
    return Buffer.concat([header, payload]);
}

function makeWebpChunk(fourcc, data) {
    const header = Buffer.alloc(8);
    header.write(fourcc, 0, 'latin1');
    header.writeUInt32LE(data.length, 4);
    const pad = data.length & 1 ? Buffer.alloc(1, 0) : Buffer.alloc(0);
    return Buffer.concat([header, data, pad]);
}

function makeWebpWithChunks(chunks) {
    const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), ...chunks]);
    const riff = Buffer.alloc(8);
    riff.write('RIFF', 0, 'latin1');
    riff.writeUInt32LE(body.length, 4);
    return Buffer.concat([riff, body]);
}

function injectPngChunkBeforeIend(pngBuf, type, data) {
    const iendOffset = pngBuf.length - 12;
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'latin1');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([
        pngBuf.subarray(0, iendOffset),
        lenBuf,
        typeBuf,
        data,
        crcBuf,
        pngBuf.subarray(iendOffset),
    ]);
}

function verifyPngCrcs(pngBuf) {
    let pos = 8;
    while (pos + 12 <= pngBuf.length) {
        const len = pngBuf.readUInt32BE(pos);
        const type = pngBuf.toString('latin1', pos + 4, pos + 8);
        const dataEnd = pos + 8 + len;
        const expected = zlib.crc32(pngBuf.subarray(pos + 4, dataEnd));
        const actual = pngBuf.readUInt32BE(dataEnd);
        assert.equal(actual, expected, `Invalid PNG CRC for chunk ${type}`);
        if (type === 'IEND') {
            break;
        }
        pos = dataEnd + 4;
    }
}

async function withTestServer(app, fn) {
    const server = await new Promise((resolve) => {
        const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
    });
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
        await fn(baseUrl);
    } finally {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
    }
}

// --- CRITICAL #1: handleDroppedJob NEVER deletes processing/reorder/tmp/... ---

test('CRITICAL #1: handleDroppedJob preserves processing/reorder/tmp/ intact and logs recovery alert', async () => {
    const deletedKeys = [];
    const uploadedStatuses = [];
    const warnings = [];

    await handleDroppedJob(
        {
            folderPath: '2026/trip',
            jobId: 'reorder-swap-42',
            statusKey: 'processing/reorder/2026/trip/reorder-swap-42.json',
        },
        'gallery-reorder',
        {
            deleteFromS3: async (key) => deletedKeys.push(key),
            uploadToS3: async (buf, key) =>
                uploadedStatuses.push({
                    key,
                    body: JSON.parse(buf.toString('utf8')),
                }),
            setJobProgress: async () => {},
            warn: (...args) => warnings.push(args),
            error: () => {},
        },
    );

    assert.equal(
        deletedKeys.length,
        0,
        'handleDroppedJob MUST NOT delete processing/reorder/tmp/ or any media on dropped reorder',
    );
    assert.equal(uploadedStatuses.length, 1);
    assert.equal(uploadedStatuses[0].body.status, 'error');
    assert.equal(uploadedStatuses[0].body.kind, 'reorder');
    assert.equal(warnings.length, 1);
    assert.match(String(warnings[0][0]), /ALERT/i);
    assert.equal(warnings[0][1].folderPath, '2026/trip');
    assert.equal(warnings[0][1].jobId, 'reorder-swap-42');
    assert.equal(
        warnings[0][1].tmpPrefix,
        'processing/reorder/tmp/2026/trip/reorder-swap-42/',
    );
});

// --- CRITICAL #2: handleDroppedJob NEVER deletes original_video/ ---

test('CRITICAL #2: handleDroppedJob preserves original_video/ while cleaning temp processing/source, cover, and partial outputs', async () => {
    // Case A: STRIP_GPS_ON_UPLOAD=false (sourceKey === originalVideoKey)
    const deletedA = [];
    const warningsA = [];
    await handleDroppedJob(
        {
            folderPath: '2026/trip',
            baseName: 'video_500',
            bareName: '500',
            sourceKey: 'original_video/2026/trip/500.mov',
            originalVideoKey: 'original_video/2026/trip/500.mov',
            coverSourceKey: 'processing/cover/2026/trip/video_500.webp',
            statusKey: 'processing/2026/trip/video_500.json',
            cleanupSource: false,
        },
        'video-upload',
        {
            deleteFromS3: async (k) => deletedA.push(k),
            uploadToS3: async () => {},
            setJobProgress: async () => {},
            warn: (...args) => warningsA.push(args),
            error: () => {},
        },
    );

    assert.equal(
        deletedA.some((k) => k.startsWith('original_video/')),
        false,
        'handleDroppedJob MUST NEVER delete original_video/',
    );
    assert.ok(deletedA.includes('processing/cover/2026/trip/video_500.webp'));
    assert.ok(deletedA.includes('preview/2026/trip/video_500.webp'));
    assert.ok(deletedA.includes('video_1080/2026/trip/500.mp4'));
    assert.ok(deletedA.includes('video_720/2026/trip/500.mp4'));
    assert.equal(warningsA.length, 1);

    // Case B: STRIP_GPS_ON_UPLOAD=true (temporary processing/source/ IS deleted, original_video/ NEVER deleted)
    const deletedB = [];
    await handleDroppedJob(
        {
            folderPath: '2026/trip',
            baseName: 'video_501',
            bareName: '501',
            sourceKey: 'processing/source/2026/trip/video_501.mov',
            originalVideoKey: 'original_video/2026/trip/501.mov',
            coverSourceKey: 'processing/cover/2026/trip/video_501.webp',
            statusKey: 'processing/2026/trip/video_501.json',
            cleanupSource: true,
        },
        'video-upload',
        {
            deleteFromS3: async (k) => deletedB.push(k),
            uploadToS3: async () => {},
            setJobProgress: async () => {},
            warn: () => {},
            error: () => {},
        },
    );

    assert.ok(deletedB.includes('processing/source/2026/trip/video_501.mov'));
    assert.ok(deletedB.includes('processing/cover/2026/trip/video_501.webp'));
    assert.equal(
        deletedB.some((k) => k.startsWith('original_video/')),
        false,
    );
});

// --- CRITICAL #2 & #3: downloadS3ToFile retry loop + worker transient retry backoff ---

test('CRITICAL #2: downloadS3ToFile retries transient mid-stream errors up to 3 attempts, unlinking partial files', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-dl-retry-'));
    const dest = path.join(dir, 'video.mp4');
    try {
        let attempts = 0;
        const mockClient = {
            send: async () => {
                attempts += 1;
                if (attempts === 1) {
                    const err = new Error('ServiceUnavailable');
                    err.$metadata = { httpStatusCode: 503 };
                    throw err;
                }
                if (attempts === 2) {
                    // Emit partial bytes then fail mid-stream
                    let pushed = false;
                    const broken = new Readable({
                        read() {
                            if (!pushed) {
                                pushed = true;
                                this.push(Buffer.from('partial-corrupt-bytes'));
                            } else {
                                this.destroy(new Error('ECONNRESET'));
                            }
                        },
                    });
                    return { Body: broken, ETag: '"e2"' };
                }
                return {
                    Body: Readable.from([Buffer.from('complete-valid-video')]),
                    ETag: '"ok-etag"',
                };
            },
        };

        const res = await downloadS3ToFile('original_video/a.mp4', dest, {
            client: mockClient,
            maxAttempts: 3,
            baseBackoffMs: 1,
        });
        assert.equal(attempts, 3);
        assert.equal(res.etag, 'ok-etag');
        assert.equal(await fs.readFile(dest, 'utf8'), 'complete-valid-video');

        // Deterministic 404 NoSuchKey fails immediately on attempt 1 without retry
        let attempts404 = 0;
        const notFoundClient = {
            send: async () => {
                attempts404 += 1;
                const err = new Error('NoSuchKey');
                err.Code = 'NoSuchKey';
                err.$metadata = { httpStatusCode: 404 };
                throw err;
            },
        };
        const dest404 = path.join(dir, 'missing.mp4');
        await assert.rejects(
            () =>
                downloadS3ToFile('missing.mp4', dest404, {
                    client: notFoundClient,
                    maxAttempts: 3,
                    baseBackoffMs: 1,
                }),
            /NoSuchKey/,
        );
        assert.equal(attempts404, 1);
        await assert.rejects(() => fs.stat(dest404));
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('CRITICAL #2 & #3: executeClaimedJob retries transient errors with backoff (JOB_MAX_ATTEMPTS=3) and skips retry on permanent errors', async () => {
    assert.ok(JOB_MAX_ATTEMPTS >= 3, 'JOB_MAX_ATTEMPTS default must be >= 3');

    // 1. Transient S3 503 on photo-upload attempt 1 -> requeued with backoff (NOT completed)
    const requeued = [];
    const completed = [];
    const scheduled = [];
    const r1 = await executeClaimedJob(
        {
            id: '101',
            attempts: 1,
            payload: { jobType: 'photo-upload', folderPath: '2026/a' },
        },
        {
            maxAttempts: 3,
            retryBaseMs: 100,
            processPhotoJob: async () => {
                const err = new Error('S3 503 Service Unavailable');
                err.$metadata = { httpStatusCode: 503 };
                throw err;
            },
            requeueJobWithDelay: async (id, delayMs) =>
                requeued.push({ id, delayMs }),
            completeJob: async (id) => completed.push(id),
            scheduleDelayedDrain: (ms) => scheduled.push(ms),
            isShuttingDown: () => false,
        },
    );
    assert.equal(r1.action, 'requeued');
    assert.deepEqual(requeued, [{ id: '101', delayMs: 100 }]);
    assert.deepEqual(scheduled, [100]);
    assert.deepEqual(completed, []);

    // 2. Attempt 2 transient -> exponential backoff (200ms)
    requeued.length = 0;
    const r2 = await executeClaimedJob(
        {
            id: '101',
            attempts: 2,
            payload: { jobType: 'photo-upload', folderPath: '2026/a' },
        },
        {
            maxAttempts: 3,
            retryBaseMs: 100,
            processPhotoJob: async () => {
                throw new Error('Insufficient disk space for video processing');
            },
            requeueJobWithDelay: async (id, delayMs) =>
                requeued.push({ id, delayMs }),
            completeJob: async (id) => completed.push(id),
            scheduleDelayedDrain: () => {},
            isShuttingDown: () => false,
        },
    );
    assert.equal(r2.action, 'requeued');
    assert.deepEqual(requeued, [{ id: '101', delayMs: 200 }]);
    assert.deepEqual(completed, []);

    // 3. Attempt 3 transient -> retries exhausted -> completeJob (no infinite loop)
    requeued.length = 0;
    const r3 = await executeClaimedJob(
        {
            id: '101',
            attempts: 3,
            payload: { jobType: 'photo-upload', folderPath: '2026/a' },
        },
        {
            maxAttempts: 3,
            retryBaseMs: 100,
            processPhotoJob: async () => {
                throw new Error('ffmpeg timed out after 1800000ms');
            },
            requeueJobWithDelay: async (id, delayMs) =>
                requeued.push({ id, delayMs }),
            completeJob: async (id) => completed.push(id),
            scheduleDelayedDrain: () => {},
            isShuttingDown: () => false,
        },
    );
    assert.equal(r3.action, 'failed');
    assert.deepEqual(requeued, []);
    assert.deepEqual(completed, ['101']);

    // 4. Permanent invalid media error on attempt 1 -> immediately failed, 0 retries
    completed.length = 0;
    const rPerm = await executeClaimedJob(
        {
            id: '102',
            attempts: 1,
            payload: { jobType: 'video-upload', folderPath: '2026/a' },
        },
        {
            maxAttempts: 3,
            retryBaseMs: 100,
            processPhotoJob: async () => {
                throw markPermanentInvalidMedia(
                    new Error('Unsupported video codec: flv1'),
                );
            },
            requeueJobWithDelay: async (id, delayMs) =>
                requeued.push({ id, delayMs }),
            completeJob: async (id) => completed.push(id),
            scheduleDelayedDrain: () => {},
            isShuttingDown: () => false,
        },
    );
    assert.equal(rPerm.action, 'failed');
    assert.equal(rPerm.permanent, true);
    assert.deepEqual(requeued, []);
    assert.deepEqual(completed, ['102']);
});

test('CRITICAL #2: processVideoJob keeps original_video & temp source/cover on retryable errors, only deletes original_video on invalid media or GPS fail-closed', async () => {
    const basePayload = {
        folderPath: '2026/trip',
        baseName: 'video_777',
        bareName: '777',
        origExt: '.mp4',
        sourceKey: 'original_video/2026/trip/777.mp4',
        originalVideoKey: 'original_video/2026/trip/777.mp4',
        coverSourceKey: 'processing/cover/2026/trip/video_777.webp',
        statusKey: 'processing/2026/trip/video_777.json',
        stripGps: false,
        cleanupSource: false,
    };

    // 1. Transient S3 503 with retries remaining (attempt 1 of 3):
    //    preserves original_video AND coverSourceKey, emits stage='retrying' (not status='error')
    {
        const deleted = [];
        const statuses = [];
        await assert.rejects(
            () =>
                processVideoJob(basePayload, {
                    attempt: 1,
                    maxAttempts: 3,
                    deps: {
                        headObjectMeta: async () => ({
                            exists: true,
                            size: 1024,
                            uid: 'u',
                        }),
                        checkTmpDiskSpace: async () => ({ ok: true }),
                        downloadS3ToFile: async () => {
                            const err = new Error('S3 503');
                            err.$metadata = { httpStatusCode: 503 };
                            throw err;
                        },
                        deleteFromS3: async (k) => deleted.push(k),
                        uploadToS3: async () => {},
                        setJobProgress: async (k, p) => statuses.push(p),
                    },
                }),
            /S3 503/,
        );
        assert.deepEqual(deleted, []);
        assert.equal(statuses.at(-1).status, 'processing');
        assert.equal(statuses.at(-1).stage, 'retrying');
    }

    // 2. Transient ffmpeg timeout on final attempt (3 of 3):
    //    STILL preserves original_video/, cleans up coverSourceKey, writes status='error'
    {
        const deleted = [];
        const statuses = [];
        await assert.rejects(
            () =>
                processVideoJob(basePayload, {
                    attempt: 3,
                    maxAttempts: 3,
                    deps: {
                        headObjectMeta: async () => ({
                            exists: true,
                            size: 1024,
                            uid: 'u',
                        }),
                        checkTmpDiskSpace: async () => ({ ok: true }),
                        downloadS3ToFile: async () => {
                            throw new Error('ffmpeg timed out after 1800000ms');
                        },
                        deleteFromS3: async (k) => deleted.push(k),
                        uploadToS3: async () => {},
                        setJobProgress: async (k, p) => statuses.push(p),
                    },
                }),
            /timed out/,
        );
        assert.equal(
            deleted.includes('original_video/2026/trip/777.mp4'),
            false,
        );
        assert.ok(
            deleted.includes('processing/cover/2026/trip/video_777.webp'),
        );
        assert.equal(statuses.at(-1).status, 'error');
    }

    // 3. Privacy fail-closed GPS verification error DOES delete original_video/
    {
        const deleted = [];
        await assert.rejects(
            () =>
                processVideoJob(basePayload, {
                    attempt: 1,
                    maxAttempts: 3,
                    deps: {
                        headObjectMeta: async () => ({
                            exists: true,
                            size: 1024,
                            uid: 'u',
                        }),
                        checkTmpDiskSpace: async () => ({ ok: true }),
                        downloadS3ToFile: async (key, dest) => {
                            await fs.writeFile(dest, Buffer.alloc(64, 1));
                            return { size: 64, etag: 'e' };
                        },
                        probeAndValidateVideo: async () => {
                            throw markPrivacyFailClosed(
                                new Error(
                                    'Fail-closed GPS strip verification failed',
                                ),
                            );
                        },
                        deleteFromS3: async (k) => deleted.push(k),
                        uploadToS3: async () => {},
                        setJobProgress: async () => {},
                    },
                }),
            /Fail-closed GPS/,
        );
        assert.ok(deleted.includes('original_video/2026/trip/777.mp4'));
    }

    // Sanity check classifier directly
    assert.equal(
        isDeterministicInvalidMediaError(new Error('Insufficient disk space')),
        false,
    );
    assert.equal(
        isPermanentJobError(new Error('Insufficient disk space')),
        false,
    );
    assert.equal(
        isPermanentJobError(
            markPrivacyFailClosed(new Error('GPS leak detected')),
        ),
        true,
    );
});

// --- IMPORTANT #5: stripLocation raw-TIFF WebP/HEIC EXIF + non-JPEG in-place XMP ---

test('IMPORTANT #5: stripLocation wipes raw-TIFF WebP EXIF & WebP XMP (double/single quotes & elements) preserving exact byte length', () => {
    const rawTiffGps = makeTiffWithGps();
    const xmpXml =
        '<x:xmpmeta xmlns:x="adobe:ns:meta/">' +
        '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
        '<rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:exifEX="http://cipa.jp/exif/1.0/" ' +
        'exif:GPSLatitude=\'55,45.12N\' exifEX:GPSLongitude="37,37.04E" xmp:CreatorTool="TestCam">' +
        '<exif:GPSAltitude>123/1</exif:GPSAltitude>' +
        '<exifEX:GPSAreaInformation>Москва</exifEX:GPSAreaInformation>' +
        '</rdf:Description></rdf:RDF></x:xmpmeta>';

    const webp = makeWebpWithChunks([
        makeWebpChunk('VP8 ', Buffer.alloc(16, 0x77)),
        makeWebpChunk('EXIF', rawTiffGps), // NO "Exif\0\0" prefix!
        makeWebpChunk('XMP ', Buffer.from(xmpXml, 'utf8')),
    ]);

    assert.equal(hasLocation(webp), true);
    const res = stripLocation(webp);
    assert.equal(res.changed, true);
    assert.equal(res.xmpRewritten, false);
    assert.equal(
        res.buffer.length,
        webp.length,
        'WebP byte length MUST remain identical',
    );
    assert.equal(hasLocation(res.buffer), false);

    // Non-GPS metadata & RIFF chunk sizes remain intact
    const outStr = res.buffer.toString('utf8');
    assert.ok(outStr.includes('xmp:CreatorTool="TestCam"'));
    assert.equal(outStr.includes('55,45.12N'), false);
    assert.equal(outStr.includes('37,37.04E'), false);
    assert.equal(outStr.includes('123/1'), false);
    assert.equal(outStr.includes('Москва'), false);
    assert.equal(res.buffer.readUInt32LE(4), webp.readUInt32LE(4));
});

test('IMPORTANT #5: stripLocation wipes PNG iTXt XMP GPS in-place with valid PNG CRC & sharp readability', async () => {
    const basePng = await sharp({
        create: {
            width: 16,
            height: 16,
            channels: 3,
            background: { r: 10, g: 80, b: 140 },
        },
    })
        .png()
        .toBuffer();

    const xmpXml =
        '<x:xmpmeta><rdf:RDF><rdf:Description ' +
        "exif:GPSLatitude='48,51.40N' exif:Make='Sony'>" +
        '<exif:GPSLongitude>2,21.13E</exif:GPSLongitude>' +
        '</rdf:Description></rdf:RDF></x:xmpmeta>';
    const itxtData = Buffer.concat([
        Buffer.from('XML:com.adobe.xmp\0', 'latin1'),
        Buffer.from([0, 0]), // uncompressed iTXt
        Buffer.from('\0\0', 'latin1'), // empty lang & translated keyword
        Buffer.from(xmpXml, 'utf8'),
    ]);
    const pngWithXmp = injectPngChunkBeforeIend(basePng, 'iTXt', itxtData);

    assert.equal(hasLocation(pngWithXmp), true);
    const res = stripLocation(pngWithXmp);
    assert.equal(res.changed, true);
    assert.equal(res.buffer.length, pngWithXmp.length);
    assert.equal(hasLocation(res.buffer), false);
    verifyPngCrcs(res.buffer);

    const meta = await sharp(res.buffer).metadata();
    assert.equal(meta.width, 16);
    assert.equal(meta.height, 16);
    assert.ok(res.buffer.toString('utf8').includes("exif:Make='Sony'"));
    assert.equal(res.buffer.toString('utf8').includes('48,51.40N'), false);
    assert.equal(res.buffer.toString('utf8').includes('2,21.13E'), false);
});

test('IMPORTANT #5: stripLocation wipes TIFF/DNG XMP tag 0x02BC and HEIC/AVIF raw-TIFF Exif (offset=0) + XMP in-place', () => {
    // 1. TIFF/DNG with GPS IFD + tag 0x02BC XMP (single-quoted + element)
    const dngXmp =
        "<x:xmpmeta><rdf:Description exif:GPSLatitude='35,41.37N' tiff:Model='Leica'>" +
        '<exifEX:GPSLongitude>139,41.50E</exifEX:GPSLongitude></rdf:Description></x:xmpmeta>';
    const tiffDng = makeTiffWithGps({ xmpXml: dngXmp });
    assert.equal(hasLocation(tiffDng), true);
    const tiffRes = stripLocation(tiffDng);
    assert.equal(tiffRes.changed, true);
    assert.equal(tiffRes.buffer.length, tiffDng.length);
    assert.equal(hasLocation(tiffRes.buffer), false);
    assert.ok(tiffRes.buffer.toString('utf8').includes("tiff:Model='Leica'"));
    assert.equal(tiffRes.buffer.toString('utf8').includes('35,41.37N'), false);
    assert.equal(tiffRes.buffer.toString('utf8').includes('139,41.50E'), false);

    // 2. HEIC/AVIF ISO BMFF with Exif box (exif_tiff_header_offset = 0, no Exif\0\0) + uuid XMP box
    const ftyp = makeIsoBox(
        'ftyp',
        Buffer.from('heic\0\0\0\0heicmif1', 'latin1'),
    );
    const rawTiff = makeTiffWithGps();
    const exifOffsetZero = Buffer.alloc(4, 0); // exif_tiff_header_offset = 0!
    const exifBox = makeIsoBox(
        'Exif',
        Buffer.concat([exifOffsetZero, rawTiff]),
    );

    const xmpUuid = Buffer.from('be7acfcb97a942e89c71999491e3afac', 'hex');
    const heicXmp =
        "<x:xmpmeta><rdf:Description exif:GPSLatitude='51,30.44N' exif:Model='iPhone'>" +
        '<exif:GPSLongitude>0,7.67W</exif:GPSLongitude></rdf:Description></x:xmpmeta>';
    const uuidXmpBox = makeIsoBox(
        'uuid',
        Buffer.concat([xmpUuid, Buffer.from(heicXmp, 'utf8')]),
    );
    const heicBuf = Buffer.concat([ftyp, exifBox, uuidXmpBox]);

    assert.equal(hasLocation(heicBuf), true);
    const heicRes = stripLocation(heicBuf);
    assert.equal(heicRes.changed, true);
    assert.equal(heicRes.buffer.length, heicBuf.length);
    assert.equal(hasLocation(heicRes.buffer), false);
    assert.ok(heicRes.buffer.toString('utf8').includes("exif:Model='iPhone'"));
    assert.equal(heicRes.buffer.toString('utf8').includes('51,30.44N'), false);
    assert.equal(heicRes.buffer.toString('utf8').includes('0,7.67W'), false);
});

// --- IMPORTANT #6: softDeleteSweeper/restore race guard + reconcile in worker queue ---

test('IMPORTANT #6: softDeleteSweeper skips folders with active restore/reorder jobs and runWithWorkerMutex serializes execution', async () => {
    const deleted = [];
    const synced = [];
    const now = new Date(Date.UTC(2026, 6, 1));
    const expiredBase = 'delete_10__deleteCreated_20260101';

    const listObjects = async (prefix) => {
        if (prefix === 'preview/') {
            return {
                Contents: [
                    { Key: `preview/2026/busy/${expiredBase}.webp` },
                    { Key: `preview/2026/idle/${expiredBase}.webp` },
                ],
                IsTruncated: false,
            };
        }
        if (prefix === 'preview/2026/idle/') {
            return {
                Contents: [{ Key: `preview/2026/idle/${expiredBase}.webp` }],
                IsTruncated: false,
            };
        }
        if (prefix === 'original_photo/2026/idle/') {
            return {
                Contents: [
                    { Key: `original_photo/2026/idle/${expiredBase}.jpg` },
                ],
                IsTruncated: false,
            };
        }
        return { Contents: [], IsTruncated: false };
    };

    const res = await sweepExpiredSoftDeletedMedia(now, {
        listObjects,
        deleteFromS3: async (k) => deleted.push(k),
        syncCardByPath: async (folder) => synced.push(folder),
        getFoldersWithActiveJobs: async () => new Set(['2026/busy']),
    });

    assert.equal(res.skippedFolders, 1);
    assert.equal(res.deletedKeys, 2);
    assert.deepEqual(synced, ['2026/idle']);
    assert.equal(
        deleted.some((k) => k.includes('2026/busy')),
        false,
    );

    // Verify runWithWorkerMutex strictly serializes overlapping async tasks
    const timeline = [];
    const p1 = runWithWorkerMutex(async () => {
        timeline.push('job-start');
        await new Promise((r) => setTimeout(r, 25));
        timeline.push('job-end');
    });
    const p2 = runWithWorkerMutex(async () => {
        timeline.push('sweep-start');
        timeline.push('sweep-end');
    });
    await Promise.all([p1, p2]);
    assert.deepEqual(timeline, [
        'job-start',
        'job-end',
        'sweep-start',
        'sweep-end',
    ]);
});

test('IMPORTANT #6: enqueueReconcileJob enqueues gallery-reconcile single-flight and processGalleryReconcileJob builds missing WebPs with AbortSignal', async () => {
    const queuedJobs = [];
    const uploadedStatuses = [];
    const deletedStatuses = [];

    // 1. Accepted -> enqueues gallery-reconcile job (202)
    const okRes = await enqueueReconcileJob({
        rawPrefix: '2026/trip',
        rawLimit: 10,
        deps: {
            getCardByPath: async () => ({ id: 1, path: '2026/trip' }),
            getActiveReconcileJob: async () => null,
            uploadToS3: async (buf, key) => uploadedStatuses.push(key),
            deleteFromS3: async (key) => deletedStatuses.push(key),
            publishReconcileJobSingleFlight: async (payload) => {
                queuedJobs.push(payload);
                return { enqueued: true };
            },
        },
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.httpStatus, 202);
    assert.equal(queuedJobs.length, 1);
    assert.equal(queuedJobs[0].jobType, 'gallery-reconcile');
    assert.equal(queuedJobs[0].folderPath, '2026/trip');
    assert.equal(queuedJobs[0].limit, 10);

    // 2. Concurrent single-flight collision -> 409 and cleans up unused statusKey
    const conflictRes = await enqueueReconcileJob({
        rawPrefix: '2026/trip',
        deps: {
            getCardByPath: async () => ({ id: 1, path: '2026/trip' }),
            getActiveReconcileJob: async () => null,
            uploadToS3: async (buf, key) => uploadedStatuses.push(key),
            deleteFromS3: async (key) => deletedStatuses.push(key),
            publishReconcileJobSingleFlight: async () => ({
                enqueued: false,
                activeFolderPath: '2026/other',
            }),
        },
    });
    assert.equal(conflictRes.ok, false);
    assert.equal(conflictRes.httpStatus, 409);
    assert.equal(deletedStatuses.length, 1);

    // 3. Worker processor generates missing preview + screen-* and saves dimensions
    const sampleImg = await sharp({
        create: {
            width: 80,
            height: 60,
            channels: 3,
            background: { r: 200, g: 100, b: 50 },
        },
    })
        .jpeg()
        .toBuffer();

    const uploadedMedia = [];
    const savedDims = [];
    let syncedFolder = null;

    const procRes = await processGalleryReconcileJob(
        {
            folderPath: '2026/trip',
            statusKey: 'processing/reconcile/2026/trip/r1.json',
            limit: 0,
        },
        {
            deps: {
                listAllObjects: async (prefix) => {
                    if (prefix === 'original_photo/2026/trip/') {
                        return [{ Key: 'original_photo/2026/trip/1.jpg' }];
                    }
                    return [];
                },
                getObjectBufferFromS3: async () => sampleImg,
                uploadToS3: async (buf, key) => {
                    if (!key.endsWith('.json')) {
                        uploadedMedia.push(key);
                    }
                    return { ETag: '"prev-etag-1"' };
                },
                saveDimensions: async (etag, w, h) =>
                    savedDims.push({ etag, w, h }),
                syncCardByPath: async (folder) => {
                    syncedFolder = folder;
                },
                touchJobLock: async () => {},
            },
        },
    );

    assert.equal(procRes.created, 4);
    assert.deepEqual(uploadedMedia.sort(), [
        'preview/2026/trip/1.webp',
        'screen-1280/2026/trip/1.webp',
        'screen-1920/2026/trip/1.webp',
        'screen-2560/2026/trip/1.webp',
    ]);
    assert.deepEqual(savedDims, [{ etag: 'prev-etag-1', w: 80, h: 60 }]);
    assert.equal(syncedFolder, '2026/trip');
});

// --- IMPORTANT #7: completeMultipartSession NoSuchUpload HeadObject recovery & post-publishJob protection ---

test('IMPORTANT #7: completeMultipartSession recovers via HeadObject after NoSuchUpload/timeout and NEVER deletes source_key after publishPhotoJob succeeds', async () => {
    const uploadId = '22222222-2222-4222-8222-222222222222';
    const userId = '42';
    const partSize = 16 * 1024 * 1024;
    const fileSize = partSize + 2048;

    const makeSessionRow = () => ({
        id: uploadId,
        user_id: userId,
        folder_path: '2026/trip',
        base_name: 'video_2000',
        bare_name: '2000',
        orig_ext: '.mp4',
        filename: 'big.mp4',
        content_type: 'video/mp4',
        source_key: 'original_video/2026/trip/2000.mp4',
        original_video_key: 'original_video/2026/trip/2000.mp4',
        cover_source_key: 'processing/cover/2026/trip/video_2000.webp',
        status_key: 'processing/2026/trip/video_2000.json',
        s3_upload_id: 's3-up-big',
        gallery_uid: 'uid-big-1',
        file_size: fileSize,
        part_size: partSize,
        total_parts: 2,
        uploaded_parts: { 1: 'e1', 2: 'e2' },
        status: 'active',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
    });

    // 1. S3 CompleteMultipartUpload throws NoSuchUpload after timeout,
    //    but HeadObject confirms assembled object with exact size & gallery_uid -> succeeds!
    {
        const row = makeSessionRow();
        let published = null;
        const res = await completeMultipartSession({
            uploadId,
            userId,
            deps: {
                ensureSchema: async () => {},
                query: async (sql) => {
                    if (sql.includes("SET status = 'completing'")) {
                        row.status = 'completing';
                        return { rowCount: 1, rows: [{ ...row }] };
                    }
                    if (sql.includes("SET status = 'completed'")) {
                        row.status = 'completed';
                        return { rowCount: 1, rows: [{ ...row }] };
                    }
                    return { rowCount: 0, rows: [] };
                },
                completeMultipartUpload: async () => {
                    const err = new Error('NoSuchUpload');
                    err.Code = 'NoSuchUpload';
                    err.$metadata = { httpStatusCode: 404 };
                    throw err;
                },
                headObjectMeta: async () => ({
                    exists: true,
                    size: fileSize,
                    uid: 'uid-big-1',
                }),
                setJobProgress: async () => {},
                uploadToS3: async () => {},
                publishPhotoJob: async (job) => {
                    published = job;
                },
            },
        });
        assert.equal(res.ok, true);
        assert.equal(res.httpStatus, 200);
        assert.equal(row.status, 'completed');
        assert.equal(published?.sourceKey, 'original_video/2026/trip/2000.mp4');
    }

    // 2. publishPhotoJob succeeds, then PG UPDATE status='completed' fails ->
    //    MUST NOT delete source_key or cover_source_key and MUST return 200!
    {
        const row = makeSessionRow();
        const deleted = [];
        const res = await completeMultipartSession({
            uploadId,
            userId,
            deps: {
                ensureSchema: async () => {},
                query: async (sql) => {
                    if (sql.includes("SET status = 'completing'")) {
                        row.status = 'completing';
                        return { rowCount: 1, rows: [{ ...row }] };
                    }
                    if (sql.includes("SET status = 'completed'")) {
                        throw new Error('PG connection reset');
                    }
                    return { rowCount: 0, rows: [] };
                },
                completeMultipartUpload: async () => ({ etag: 'final-2' }),
                setJobProgress: async () => {},
                uploadToS3: async () => {},
                deleteFromS3: async (k) => deleted.push(k),
                publishPhotoJob: async () => {},
            },
        });
        assert.equal(res.ok, true);
        assert.equal(res.httpStatus, 200);
        assert.deepEqual(
            deleted,
            [],
            'MUST NEVER delete source_key/cover after publishPhotoJob succeeded',
        );
    }
});

// --- IMPORTANT #9 & Minor fixes: Card existence gate, Cache-Control: no-store, Logger PII redaction, Config limits ---

test('IMPORTANT #9 & Minor: non-admin card existence gate returns 404 on missing cards and Cache-Control: no-store is enforced', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        const role = req.headers['x-test-role'] || 'user';
        req.session = {
            user: {
                id: 7,
                username: 'guest',
                email: 'guest@example.com',
                authType: 'google',
                role,
            },
        };
        next();
    });
    app.use('/api/admin', adminRoutes);
    app.use('/api/users', usersRoutes);
    app.use('/api/gallery', galleryRoutes);
    app.use('/api/gallery', galleryEditRoutes);

    const deletedFolder = '2099/deletedalbum';
    const activeFolder = '2099/activealbum';
    await setCardExistsCache(deletedFolder, null);
    await setCardExistsCache(activeFolder, {
        path: activeFolder,
        title: 'Active Album',
    });
    await setPreviewCache(deletedFolder, [
        { key: `preview/${deletedFolder}/1.webp`, etag: 'e1', size: 100 },
    ]);
    await setMediaIndex(deletedFolder, {
        1: { e: 'e1', o: `original_photo/${deletedFolder}/1.jpg`, s: [1280] },
    });
    await setMediaIndex(activeFolder, {
        1: { e: 'e1', o: `original_photo/${activeFolder}/1.jpg`, s: [1280] },
    });

    try {
        await withTestServer(app, async (baseUrl) => {
            // Non-admin receives 404 on deleted/nonexistent card across all 4 endpoints
            for (const url of [
                `/api/gallery/previews?prefix=${deletedFolder}/`,
                `/api/gallery/original?key=${deletedFolder}/1.jpg`,
                `/api/gallery/originals?keys=${deletedFolder}/1.jpg`,
                `/api/gallery/download?key=${deletedFolder}/1.jpg`,
            ]) {
                const r = await fetch(`${baseUrl}${url}`, {
                    headers: { 'x-test-role': 'user' },
                });
                assert.equal(
                    r.status,
                    404,
                    `Expected 404 for non-admin on ${url}, got ${r.status}`,
                );
            }

            // Admin can still access deleted folder previews & original
            const adminPrev = await fetch(
                `${baseUrl}/api/gallery/previews?prefix=${deletedFolder}/`,
                { headers: { 'x-test-role': 'admin' } },
            );
            assert.equal(adminPrev.status, 200);

            // Non-admin CAN access active album original AND gets Cache-Control: no-store
            const origRes = await fetch(
                `${baseUrl}/api/gallery/original?key=${activeFolder}/1.jpg`,
                { headers: { 'x-test-role': 'user' } },
            );
            assert.equal(origRes.status, 200);
            assert.equal(origRes.headers.get('cache-control'), 'no-store');

            // Cache-Control: no-store on /upload-status (even on 400), /admin/*, /users/*
            const statusRes = await fetch(
                `${baseUrl}/api/gallery/upload-status`,
                { headers: { 'x-test-role': 'admin' } },
            );
            assert.equal(statusRes.headers.get('cache-control'), 'no-store');

            const adminRes = await fetch(
                `${baseUrl}/api/admin/users/bad/revoke-sessions`,
                { method: 'POST', headers: { 'x-test-role': 'admin' } },
            );
            assert.equal(adminRes.headers.get('cache-control'), 'no-store');

            const userRes = await fetch(`${baseUrl}/api/users/bad`, {
                method: 'DELETE',
                headers: { 'x-test-role': 'admin' },
            });
            assert.equal(userRes.headers.get('cache-control'), 'no-store');
        });
    } finally {
        await invalidateCardExistsCache(deletedFolder);
        await invalidateCardExistsCache(activeFolder);
        await clearPreviewCache(deletedFolder);
        await clearMediaIndex(deletedFolder);
        await clearMediaIndex(activeFolder);
    }
});

test('Minor fixes: logger redacts Telegram OAuth PII query params and Caddy/Docker configs use 115MB + VITE_S3_PUBLIC_ORIGIN', async () => {
    const rawUrl =
        '/api/telegram/?id=987654321&first_name=Ivan&last_name=Petrov&username=ivan_p&photo_url=https%3A%2F%2Ft.me%2Fi.jpg&auth_date=1735000000&hash=deadbeef&state=secretstate';
    const sanitized = sanitizeOriginalUrl(rawUrl);

    for (const leaked of [
        '987654321',
        'Ivan',
        'Petrov',
        'ivan_p',
        't.me',
        '1735000000',
        'deadbeef',
        'secretstate',
    ]) {
        assert.equal(
            sanitized.includes(leaked),
            false,
            `Expected Telegram PII "${leaked}" to be redacted in ${sanitized}`,
        );
    }

    const repoRoot = path.resolve(process.cwd(), '..');
    const [caddyfile, caddyDockerfile, composeYaml, envExample] =
        await Promise.all([
            fs.readFile(path.join(repoRoot, 'caddy', 'Caddyfile'), 'utf8'),
            fs.readFile(path.join(repoRoot, 'caddy', 'Dockerfile'), 'utf8'),
            fs.readFile(path.join(repoRoot, 'docker-compose.yaml'), 'utf8'),
            fs.readFile(path.join(repoRoot, '.env.example'), 'utf8'),
        ]);

    assert.match(caddyfile, /CADDY_MAX_CHUNK_BODY_SIZE:115MB/);
    assert.match(composeYaml, /CADDY_MAX_CHUNK_BODY_SIZE:-115MB/);
    assert.match(envExample, /CADDY_MAX_CHUNK_BODY_SIZE=115MB/);
    assert.match(caddyDockerfile, /ARG VITE_S3_PUBLIC_ORIGIN=/);
    assert.match(
        caddyDockerfile,
        /VITE_S3_PUBLIC_ORIGIN=\$VITE_S3_PUBLIC_ORIGIN/,
    );
});

after(async () => {
    await pool.end().catch(() => {});
});
