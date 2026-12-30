import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import express from 'express';
import sharp from 'sharp';
import pool from '../db.js';
import { createGalleryRouter } from '../routes/gallery.js';
import { createDropRouter, DropQuotaExceededError } from '../routes/drop.js';
import * as galleryEdit from '../routes/galleryEdit.js';
import {
    createBoundedDiskStorage,
    handleUploadError,
    preUploadGuard,
} from '../routes/galleryEdit.js';
import usersRoutes, { cleanupUserUploadSessions } from '../routes/users.js';
import checkSession, {
    LUA_SET_USER_AUTH_IF_NOT_REVOKED,
    USER_AUTH_REDIS_PREFIX,
    USER_AUTH_REVOKED_TTL_SEC,
    clearUserAuthRevocation,
    getLiveUserAuth,
    markUserAuthRevoked,
    resetLocalRevokedAuthForTests,
    validateSessionRequest,
} from '../utils/checkSession.js';
import {
    CAPTION_PUSH_COOLDOWN_MS,
    MAX_CAPTION_COOLDOWN_ENTRIES,
    getCaptionCooldownSizeForTests,
    notifyMediaCaption,
    resetCaptionCooldownForTests,
} from '../utils/pushService.js';
import { rateLimit } from '../utils/rateLimit.js';
import { hasLocation, stripLocation } from '../utils/stripLocation.js';
import { downloadS3ToFile } from '../utils/s3Client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');

after(async () => {
    resetCaptionCooldownForTests();
    resetLocalRevokedAuthForTests();
    await pool.end().catch(() => {});
});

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

function generateValidPushKeys() {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
    return {
        p256dh: ecdh.getPublicKey().toString('base64url'),
        auth: crypto.randomBytes(16).toString('base64url'),
    };
}

const VALID_PUSH_KEYS = generateValidPushKeys();

function makeIsoBox(type, payload) {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(8 + payload.length, 0);
    header.write(type, 4, 'latin1');
    return Buffer.concat([header, payload]);
}

function makeFullBox(type, version, flags, payload) {
    const vf = Buffer.alloc(4);
    vf[0] = version & 0xff;
    vf[1] = (flags >> 16) & 0xff;
    vf[2] = (flags >> 8) & 0xff;
    vf[3] = flags & 0xff;
    return makeIsoBox(type, Buffer.concat([vf, payload]));
}

function makeInfeV2(itemId, itemType, contentType = '') {
    const head = Buffer.alloc(8);
    head.writeUInt16BE(itemId, 0);
    head.writeUInt16BE(0, 2); // item_protection_index
    head.write(itemType, 4, 'latin1');
    const rest =
        itemType === 'mime'
            ? Buffer.from(`\0${contentType}\0`, 'latin1')
            : Buffer.from('\0', 'latin1');
    return makeFullBox('infe', 2, 0, Buffer.concat([head, rest]));
}

function makeIinfBox(infeBoxes) {
    const cnt = Buffer.alloc(2);
    cnt.writeUInt16BE(infeBoxes.length, 0);
    return makeFullBox('iinf', 0, 0, Buffer.concat([cnt, ...infeBoxes]));
}

function wrapHeicWithMeta(metaChildren, mdatPayload = Buffer.alloc(64, 0xaa)) {
    const ftyp = makeIsoBox(
        'ftyp',
        Buffer.concat([
            Buffer.from('heic', 'latin1'),
            Buffer.alloc(4),
            Buffer.from('mif1heic', 'latin1'),
        ]),
    );
    const meta = makeFullBox('meta', 0, 0, Buffer.concat(metaChildren));
    const mdat = makeIsoBox('mdat', mdatPayload);
    return Buffer.concat([ftyp, meta, mdat]);
}

function createSimulatedRedis() {
    const store = new Map(); // key -> { value, ttlSec }
    const setCalls = [];
    const evalCalls = [];

    return {
        store,
        setCalls,
        evalCalls,
        async get(key) {
            return store.has(key) ? store.get(key).value : null;
        },
        async set(key, value, exFlag, ttlSec) {
            const ttl = exFlag === 'EX' ? Number(ttlSec) : null;
            store.set(key, { value, ttlSec: ttl });
            setCalls.push({ key, value, ttlSec: ttl });
            return 'OK';
        },
        async del(key) {
            return store.delete(key) ? 1 : 0;
        },
        async eval(script, numKeys, key, candidateRaw, ttlSec, candSv, readTs) {
            evalCalls.push({
                script,
                numKeys,
                key,
                candidateRaw,
                ttlSec: Number(ttlSec),
                candSv: Number(candSv),
                readTs: Number(readTs),
            });
            assert.equal(script, LUA_SET_USER_AUTH_IF_NOT_REVOKED);
            assert.equal(numKeys, 1);

            const existingRaw = store.has(key) ? store.get(key).value : null;
            if (existingRaw) {
                try {
                    const existing = JSON.parse(existingRaw);
                    if (existing && typeof existing === 'object') {
                        const existingRevoked =
                            existing.is_active === false ||
                            existing.isActive === false;
                        const existingSv =
                            Number(
                                existing.session_version ??
                                    existing.sessionVersion ??
                                    0,
                            ) || 0;
                        const existingRevokedAt =
                            Number(existing.revokedAt) || 0;
                        const cSv = Number(candSv) || 0;
                        const rTs = Number(readTs) || 0;
                        if (existingRevoked) {
                            if (existingSv === 0 || cSv <= existingSv) {
                                return existingRaw;
                            }
                            if (
                                existingRevokedAt > 0 &&
                                rTs <= existingRevokedAt
                            ) {
                                return existingRaw;
                            }
                        } else if (existingSv > cSv) {
                            return existingRaw;
                        }
                    }
                } catch {
                    // ignore malformed existing JSON
                }
            }
            store.set(key, { value: candidateRaw, ttlSec: Number(ttlSec) });
            return candidateRaw;
        },
    };
}

// =========================================================================
// 1. [MEDIUM #513 #1] Caption rate limiter & album-level push cooldown
// =========================================================================

test('#513 #1: PUT /api/gallery/media-caption enforces 30 req/60s per-user/IP rate limit returning 429 with Cache-Control: no-store', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        const uidHeader = req.headers['x-test-uid'];
        if (uidHeader === 'userId-field') {
            req.session = { userId: 77 };
        } else if (uidHeader !== 'none') {
            req.session = {
                user: {
                    id: Number(uidHeader || 10),
                    username: `user${uidHeader || 10}`,
                    role: 'user',
                },
            };
        }
        next();
    });
    app.use(
        '/api/gallery',
        createGalleryRouter({
            ensureSchema: async () => {},
            lookupActiveCard: async (p) =>
                p === '2026/trip'
                    ? { path: '2026/trip', title: 'Trip', year: 2026 }
                    : null,
            setMediaCaption: async (_key, caption, by) => ({
                ok: true,
                caption,
                captionUpdatedBy: by,
                changed: true,
            }),
            logAction: () => {},
            notifyMediaCaption: null,
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        // 30 requests for user 10 succeed
        for (let i = 1; i <= 30; i += 1) {
            const res = await fetch(`${baseUrl}/api/gallery/media-caption`, {
                method: 'PUT',
                headers: {
                    'content-type': 'application/json',
                    'x-test-uid': '10',
                },
                body: JSON.stringify({
                    key: `preview/2026/trip/${i}.webp`,
                    caption: `Caption ${i}`,
                }),
            });
            assert.equal(res.status, 200, `Request ${i} should pass`);
        }

        // 31st request for user 10 hits 429 with Retry-After and Cache-Control: no-store
        const blocked = await fetch(`${baseUrl}/api/gallery/media-caption`, {
            method: 'PUT',
            headers: {
                'content-type': 'application/json',
                'x-test-uid': '10',
            },
            body: JSON.stringify({
                key: 'preview/2026/trip/31.webp',
                caption: 'Spam 31',
            }),
        });
        assert.equal(blocked.status, 429);
        assert.equal(blocked.headers.get('cache-control'), 'no-store');
        assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
        const blockedJson = await blocked.json();
        assert.equal(blockedJson.error, 'Too many requests');

        // Different user (id=11) from the SAME IP is unaffected
        const otherUser = await fetch(`${baseUrl}/api/gallery/media-caption`, {
            method: 'PUT',
            headers: {
                'content-type': 'application/json',
                'x-test-uid': '11',
            },
            body: JSON.stringify({
                key: 'preview/2026/trip/1.webp',
                caption: 'Legit from user 11',
            }),
        });
        assert.equal(otherUser.status, 200);

        // Session with req.session.userId fallback also gets its own bucket
        const userIdField = await fetch(
            `${baseUrl}/api/gallery/media-caption`,
            {
                method: 'PUT',
                headers: {
                    'content-type': 'application/json',
                    'x-test-uid': 'userId-field',
                },
                body: JSON.stringify({
                    key: 'preview/2026/trip/1.webp',
                    caption: 'Legit from userId 77',
                }),
            },
        );
        assert.equal(userIdField.status, 200);
    });
});

test('#513 #1: notifyMediaCaption enforces 60s album-level cooldown per actor across distinct photos while keeping bounded 2000-entry cap', async () => {
    resetCaptionCooldownForTests();
    try {
        let nowMs = 1_750_000_000_000;
        let dbQueries = 0;
        const delivered = [];
        const subs = [
            {
                id: 'sub-20',
                user_id: '20',
                endpoint: 'https://fcm.googleapis.com/fcm/send/u20',
                p256dh: VALID_PUSH_KEYS.p256dh,
                auth: VALID_PUSH_KEYS.auth,
            },
        ];

        const makeDeps = () => ({
            ensureSchema: async () => {},
            now: () => nowMs,
            getVapidConfig: async () => ({
                enabled: true,
                publicKey: 'pub',
                privateKey: 'priv',
                subject: 'mailto:a@example.com',
            }),
            getAppConfig: async () => ({
                appName: 'Gallery',
                language: 'en',
            }),
            query: async (_sql, params) => {
                dbQueries += 1;
                const actor = String(params[0]);
                return { rows: subs.filter((s) => s.user_id !== actor) };
            },
            sendNotification: async (sub, payloadJson) => {
                delivered.push({
                    endpoint: sub.endpoint,
                    payload: JSON.parse(payloadJson),
                });
                return { statusCode: 201 };
            },
        });

        // Photo 1 in 2026/trip -> delivers 1 push
        const r1 = await notifyMediaCaption(
            {
                actorUserId: 10,
                actorName: 'Anna',
                folderPath: '2026/trip',
                albumTitle: 'Trip',
                previewKey: 'preview/2026/trip/1.webp',
            },
            makeDeps(),
        );
        assert.equal(r1.sent, 1);
        assert.equal(r1.throttled, false);

        // Photos 2..5 in SAME album 2026/trip within 60s -> ALL throttled BEFORE DB query!
        const queriesBeforeSpam = dbQueries;
        for (let i = 2; i <= 5; i += 1) {
            nowMs += 2_000;
            const ri = await notifyMediaCaption(
                {
                    actorUserId: 10,
                    actorName: 'Anna',
                    folderPath: '2026/trip',
                    albumTitle: 'Trip',
                    previewKey: `preview/2026/trip/${i}.webp`,
                },
                makeDeps(),
            );
            assert.equal(ri.sent, 0);
            assert.equal(ri.throttled, true);
        }
        assert.equal(dbQueries, queriesBeforeSpam);
        assert.equal(delivered.length, 1);

        // Different actor in SAME album -> NOT throttled
        const rOtherActor = await notifyMediaCaption(
            {
                actorUserId: 11,
                actorName: 'Bob',
                folderPath: '2026/trip',
                albumTitle: 'Trip',
                previewKey: 'preview/2026/trip/2.webp',
            },
            makeDeps(),
        );
        assert.equal(rOtherActor.sent, 1);
        assert.equal(rOtherActor.throttled, false);

        // Same actor in DIFFERENT album -> NOT throttled
        const rOtherAlbum = await notifyMediaCaption(
            {
                actorUserId: 10,
                actorName: 'Anna',
                folderPath: '2026/winter',
                albumTitle: 'Winter',
                previewKey: 'preview/2026/winter/1.webp',
            },
            makeDeps(),
        );
        assert.equal(rOtherAlbum.sent, 1);
        assert.equal(rOtherAlbum.throttled, false);

        // After 60s cooldown passes -> actor 10 in 2026/trip delivers again
        nowMs += CAPTION_PUSH_COOLDOWN_MS;
        const rAfter = await notifyMediaCaption(
            {
                actorUserId: 10,
                actorName: 'Anna',
                folderPath: '2026/trip',
                albumTitle: 'Trip',
                previewKey: 'preview/2026/trip/9.webp',
            },
            makeDeps(),
        );
        assert.equal(rAfter.sent, 1);
        assert.equal(rAfter.throttled, false);

        // Cooldown map stays bounded at MAX_CAPTION_COOLDOWN_ENTRIES (2000)
        for (let i = 0; i < MAX_CAPTION_COOLDOWN_ENTRIES + 40; i += 1) {
            const folder = `${3000 + i}/album`;
            await notifyMediaCaption(
                {
                    actorUserId: 10,
                    actorName: 'Anna',
                    folderPath: folder,
                    albumTitle: 'Album',
                    previewKey: `preview/${folder}/1.webp`,
                },
                makeDeps(),
            );
        }
        assert.equal(
            getCaptionCooldownSizeForTests(),
            MAX_CAPTION_COOLDOWN_ENTRIES,
        );
    } finally {
        resetCaptionCooldownForTests();
    }
});

// =========================================================================
// 2. [MEDIUM #513 #3] Guest drop upload DoS protection
// =========================================================================

test('#513 #3: POST /api/drop/:token/upload enforces upload rate limit and rejects excess files in fileFilter BEFORE writing them to /tmp (409, never 500)', async () => {
    const sampleJpeg = await sharp({
        create: {
            width: 16,
            height: 16,
            channels: 3,
            background: { r: 40, g: 120, b: 200 },
        },
    })
        .jpeg()
        .toBuffer();

    const writtenFiles = [];
    const removedFiles = [];
    let reserveCalls = 0;
    const baseStorage = createBoundedDiskStorage({
        prefix: 'gallery-drop-test-',
        maxPhotoBytes: 5 * 1024 * 1024,
        maxVideoBytes: 5 * 1024 * 1024,
        maxFiles: 15,
    });
    const spyStorage = {
        _handleFile(req, file, cb) {
            writtenFiles.push(file.originalname);
            return baseStorage._handleFile(req, file, cb);
        },
        _removeFile(req, file, cb) {
            removedFiles.push(file?.originalname || file?.path);
            return baseStorage._removeFile(req, file, cb);
        },
    };

    let currentDrop = {
        id: 'drop-1',
        folderPath: '2026/party',
        cardTitle: 'Party',
        cardYear: 2026,
        label: 'Guest',
        maxFiles: 5,
        uploadedCount: 4,
        remainingFiles: 1,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    };

    const customUploadLimiter = rateLimit({
        windowMs: 10 * 60 * 1000,
        max: 3,
    });

    const app = express();
    app.use(
        '/api/drop',
        createDropRouter({
            resolveActiveDropByToken: async (tok) =>
                tok === 'valid-drop-token' ? { ...currentDrop } : null,
            reserveDropSlots: async () => {
                reserveCalls += 1;
                return null;
            },
            releaseDropSlots: async () => ({ ...currentDrop }),
            dropStorage: spyStorage,
            uploadRateLimiter: customUploadLimiter,
            maxFilesPerRequest: 4,
            uploadDeps: {
                logAction: () => {},
                getCardByPath: async () => ({ path: '2026/party' }),
                uploadToS3: async () => ({ ETag: '"e1"' }),
                deleteFromS3: async () => {},
                setJobProgress: async () => {},
                publishPhotoJob: async () => {},
            },
        }),
    );

    try {
        await withTestServer(app, async (baseUrl) => {
            // 1. remainingFiles = 1, attacker sends 3 files -> file #2 rejected in fileFilter BEFORE writing #2 or #3 to /tmp!
            const fdOver = new FormData();
            fdOver.append(
                'files',
                new Blob([sampleJpeg], { type: 'image/jpeg' }),
                'file1.jpg',
            );
            fdOver.append(
                'files',
                new Blob([sampleJpeg], { type: 'image/jpeg' }),
                'file2.jpg',
            );
            fdOver.append(
                'files',
                new Blob([sampleJpeg], { type: 'image/jpeg' }),
                'file3.jpg',
            );

            const resOver = await fetch(
                `${baseUrl}/api/drop/valid-drop-token/upload`,
                { method: 'POST', body: fdOver },
            );
            assert.equal(resOver.status, 409);
            assert.equal(resOver.headers.get('cache-control'), 'no-store');
            const overJson = await resOver.json();
            assert.equal(overJson.status, 'warning');
            assert.equal(overJson.remainingFiles, 1);
            assert.equal(overJson.uploadedCount, 4);
            assert.equal(overJson.maxFiles, 5);
            // Excess files #2 and #3 NEVER touched disk!
            assert.equal(writtenFiles.includes('file2.jpg'), false);
            assert.equal(writtenFiles.includes('file3.jpg'), false);
            assert.ok(writtenFiles.length <= 1);
            // DB reserveDropSlots was never even hit
            assert.equal(reserveCalls, 0);

            // 2. When remainingFiles > maxFilesPerRequest (4), sending 5 files hits 413 (LIMIT_FILE_COUNT), never 500
            writtenFiles.length = 0;
            currentDrop = {
                ...currentDrop,
                maxFiles: 20,
                uploadedCount: 2,
                remainingFiles: 18,
            };
            const fdTooMany = new FormData();
            for (let i = 1; i <= 5; i += 1) {
                fdTooMany.append(
                    'files',
                    new Blob([sampleJpeg], { type: 'image/jpeg' }),
                    `many${i}.jpg`,
                );
            }
            const resTooMany = await fetch(
                `${baseUrl}/api/drop/valid-drop-token/upload`,
                { method: 'POST', body: fdTooMany },
            );
            assert.equal(resTooMany.status, 413);
            assert.equal(writtenFiles.includes('many5.jpg'), false);

            // 3. 3rd request passes rate limit (even on invalid token -> 404), 4th hits 429 Too many requests!
            const res3 = await fetch(
                `${baseUrl}/api/drop/nonexistent-token/upload`,
                { method: 'POST' },
            );
            assert.equal(res3.status, 404);

            const res4 = await fetch(
                `${baseUrl}/api/drop/valid-drop-token/upload`,
                { method: 'POST' },
            );
            assert.equal(res4.status, 429);
            assert.equal(res4.headers.get('cache-control'), 'no-store');
            assert.equal(res4.headers.get('referrer-policy'), 'no-referrer');
            assert.match(res4.headers.get('x-robots-tag') || '', /noindex/);
            const limJson = await res4.json();
            assert.equal(limJson.error, 'Too many requests');
        });
    } finally {
        customUploadLimiter.stop();
    }

    // Error class contract check
    const errZero = new DropQuotaExceededError({
        remainingFiles: 0,
        uploadedCount: 5,
        maxFiles: 5,
    });
    assert.equal(errZero.httpStatus, 409);
    assert.equal(errZero.remainingFiles, 0);
});

test('#535 #1: POST /api/drop/:token/upload with spoofed X-Upload-Contains-Video: 1 + excess files NEVER leaks activeVideoUploads slot', async () => {
    const sampleJpeg = await sharp({
        create: {
            width: 8,
            height: 8,
            channels: 3,
            background: { r: 20, g: 40, b: 60 },
        },
    })
        .jpeg()
        .toBuffer();

    const drop = {
        id: 'drop-vid-spoof',
        folderPath: '2026/party',
        cardTitle: 'Party',
        cardYear: 2026,
        label: 'Guest',
        maxFiles: 5,
        uploadedCount: 4,
        remainingFiles: 1,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    };

    const app = express();
    app.use(
        '/api/drop',
        createDropRouter({
            resolveActiveDropByToken: async (tok) =>
                tok === 'spoof-token' ? { ...drop } : null,
            reserveDropSlots: async () => null,
            releaseDropSlots: async () => ({ ...drop }),
            uploadRateLimiter: (_req, _res, next) => next(),
        }),
    );

    // Probe route using real preUploadGuard (non-photo-only) to verify global activeVideoUploads === 0
    app.post(
        '/probe-video-slot',
        preUploadGuard,
        (req, res) => {
            const reserved = Boolean(req._reservedVideoSlot);
            if (typeof galleryEdit.releaseVideoUploadSlot === 'function') {
                galleryEdit.releaseVideoUploadSlot(req);
            }
            res.status(200).json({ reserved });
        },
        handleUploadError,
    );

    await withTestServer(app, async (baseUrl) => {
        // Send 4 over-quota drop requests spoofing X-Upload-Contains-Video: 1 (> MAX_CONCURRENT_VIDEO_UPLOADS = 2)
        for (let i = 0; i < 4; i += 1) {
            const fd = new FormData();
            fd.append(
                'files',
                new Blob([sampleJpeg], { type: 'image/jpeg' }),
                'a.jpg',
            );
            fd.append(
                'files',
                new Blob([sampleJpeg], { type: 'image/jpeg' }),
                'b.jpg',
            );
            const res = await fetch(`${baseUrl}/api/drop/spoof-token/upload`, {
                method: 'POST',
                headers: { 'X-Upload-Contains-Video': '1' },
                body: fd,
            });
            assert.equal(res.status, 409);
        }

        // Global video upload slots MUST still be 100% free (0 leaked slots!)
        const probeRes1 = await fetch(`${baseUrl}/probe-video-slot`, {
            method: 'POST',
            headers: { 'X-Upload-Contains-Video': '1' },
        });
        assert.equal(probeRes1.status, 200);
        const probeJson = await probeRes1.json();
        assert.equal(probeJson.reserved, true);
    });
});

// =========================================================================
// 3. [MEDIUM #516 #5 + LOW #513 #5] User deletion cleanup, ROLLBACK release(true), deactivation cache race
// =========================================================================

test('#516 #5: DELETE /api/users/:id cleans up user_album_views & aborts active upload_sessions (S3 multipart + cover_source_key), and failed ROLLBACK calls client.release(true)', async () => {
    resetLocalRevokedAuthForTests();

    // A. Direct unit test of cleanupUserUploadSessions (success + S3 transient failure keeps expiring)
    const abortedUploads = [];
    const deletedKeys = [];
    const finalizedIds = [];
    const resClean = await cleanupUserUploadSessions(42, {
        query: async (sql, params) => {
            const q = String(sql).replace(/\s+/g, ' ').trim();
            if (
                q.startsWith(
                    "UPDATE public.upload_sessions SET status = 'expiring'",
                )
            ) {
                assert.deepEqual(params, ['42']);
                return {
                    rows: [
                        {
                            id: 'sess-ok',
                            source_key:
                                'processing/source/2026/trip/video_1.mp4',
                            cover_source_key:
                                'processing/cover/2026/trip/video_1.jpg',
                            s3_upload_id: 's3-up-1',
                        },
                        {
                            id: 'sess-s3-fail',
                            source_key:
                                'processing/source/2026/trip/video_2.mp4',
                            cover_source_key: null,
                            s3_upload_id: 's3-up-2',
                        },
                    ],
                };
            }
            if (
                q.startsWith(
                    "UPDATE public.upload_sessions SET status = 'aborted'",
                )
            ) {
                finalizedIds.push(params[0]);
                return { rowCount: 1, rows: [] };
            }
            throw new Error(`Unexpected SQL: ${q}`);
        },
        abortMultipartUpload: async ({ key, uploadId }) => {
            abortedUploads.push({ key, uploadId });
            if (uploadId === 's3-up-2') {
                throw new Error('Transient S3 outage');
            }
        },
        deleteFromS3: async (key) => {
            deletedKeys.push(key);
        },
    });
    assert.deepEqual(resClean, { aborted: 1, failed: 1 });
    assert.deepEqual(abortedUploads, [
        {
            key: 'processing/source/2026/trip/video_1.mp4',
            uploadId: 's3-up-1',
        },
        {
            key: 'processing/source/2026/trip/video_2.mp4',
            uploadId: 's3-up-2',
        },
    ]);
    assert.deepEqual(deletedKeys, ['processing/cover/2026/trip/video_1.jpg']);
    assert.deepEqual(finalizedIds, ['sess-ok']);

    // B. HTTP DELETE /api/users/2 executes DELETE FROM public.user_album_views AND UPDATE public.upload_sessions
    const executedSql = [];
    const origQuery = pool.query;
    pool.query = async (sql, params = []) => {
        const q = String(sql).replace(/\s+/g, ' ').trim();
        executedSql.push({ sql: q, params: [...params] });
        if (q.startsWith('SELECT role, is_active FROM users WHERE id = $1')) {
            return { rows: [{ role: 'user', is_active: true }], rowCount: 1 };
        }
        if (
            q.startsWith('SELECT id, username, role FROM users WHERE id = $1')
        ) {
            return {
                rows: [{ id: 2, username: 'member', role: 'user' }],
                rowCount: 1,
            };
        }
        if (q.startsWith('DELETE FROM users WHERE id = $1')) {
            return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
    };

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.session = {
            user: {
                id: 1,
                username: 'admin',
                email: 'admin@example.com',
                role: 'admin',
            },
        };
        next();
    });
    app.use('/api/users', usersRoutes);

    try {
        await withTestServer(app, async (baseUrl) => {
            const delRes = await fetch(`${baseUrl}/api/users/2`, {
                method: 'DELETE',
            });
            assert.equal(delRes.status, 200);
        });
        assert.ok(
            executedSql.some(
                (entry) =>
                    entry.sql.includes(
                        'DELETE FROM public.user_album_views WHERE user_id = $1',
                    ) && entry.params[0] === '2',
            ),
            'DELETE /api/users/:id must delete public.user_album_views for user_id',
        );
        assert.ok(
            executedSql.some(
                (entry) =>
                    entry.sql.includes('UPDATE public.upload_sessions') &&
                    entry.params[0] === '2',
            ),
            'DELETE /api/users/:id must abort/expire active public.upload_sessions for user_id',
        );
    } finally {
        delete pool.query;
        void origQuery;
        resetLocalRevokedAuthForTests();
    }

    // C. Failed ROLLBACK in withUsersLockTx calls client.release(true)
    assert.equal(Object.prototype.hasOwnProperty.call(pool, 'query'), false);
    const releaseArgs = [];
    const origConnect = pool.connect;
    pool.connect = async () => ({
        async query(sql) {
            const q = String(sql).trim();
            if (q === 'BEGIN' || q.startsWith('SELECT pg_advisory_xact_lock')) {
                return { rows: [], rowCount: 0 };
            }
            if (q === 'ROLLBACK') {
                throw new Error('socket hang up during ROLLBACK');
            }
            throw new Error('simulated query failure');
        },
        release(destroy) {
            releaseArgs.push(destroy);
        },
    });

    const origConsoleError = console.error;
    console.error = () => {};
    try {
        await withTestServer(app, async (baseUrl) => {
            const failRes = await fetch(`${baseUrl}/api/users/99`, {
                method: 'DELETE',
            });
            assert.equal(failRes.status, 500);
        });
        assert.deepEqual(releaseArgs, [true]);
    } finally {
        console.error = origConsoleError;
        delete pool.connect;
        void origConnect;
    }
});

test('#513 #5: Deactivation writes negative revoked Redis entry (TTL >= 120s) and in-flight stale PG read NEVER overwrites it or writes back session', async () => {
    resetLocalRevokedAuthForTests();
    const simRedis = createSimulatedRedis();
    const userId = 55;
    const redisKey = `${USER_AUTH_REDIS_PREFIX}${userId}`;
    let nowMs = 1_800_000_000_000;

    // Deferred PG query to reproduce the exact in-flight race from #513 #5
    let resolveStalePg;
    const stalePgPromise = new Promise((resolve) => {
        resolveStalePg = resolve;
    });

    // 1. In-flight request R1 misses Redis cache at T0 and starts querying PG
    const r1AuthPromise = getLiveUserAuth(userId, {
        requireSessionVersion: true,
        redisClient: simRedis,
        now: () => nowMs,
        query: async () => stalePgPromise,
    });

    // Give R1 a microtask to miss Redis and enter PG query
    await new Promise((r) => setTimeout(r, 10));

    // 2. At T1, admin deactivates user 55 (is_active: false, session_version bumped 1 -> 2)
    nowMs += 50;
    const revokedRecord = await markUserAuthRevoked(userId, {
        sessionVersion: 2,
        role: 'editor',
        now: () => nowMs,
        redisClient: simRedis,
    });
    assert.equal(revokedRecord.isActive, false);
    assert.equal(revokedRecord.is_active, false);
    assert.equal(revokedRecord.sessionVersion, 2);
    assert.equal(revokedRecord.revokedAt, nowMs);
    assert.ok(USER_AUTH_REVOKED_TTL_SEC >= 120);
    assert.equal(simRedis.store.has(redisKey), true);
    assert.ok(simRedis.store.get(redisKey).ttlSec >= 120);

    // Clear ONLY local cache to prove Redis Lua alone prevents stale overwrite across processes!
    resetLocalRevokedAuthForTests();

    // 3. At T2, R1's stale PG query resolves with OLD active state (is_active: true, session_version: 1)
    nowMs += 50;
    resolveStalePg({
        rows: [{ role: 'editor', is_active: true, session_version: 1 }],
    });

    const r1Result = await r1AuthPromise;
    assert.equal(r1Result.is_active, false);
    assert.equal(r1Result.isActive, false);
    assert.equal(r1Result.session_version, 2);
    assert.equal(simRedis.evalCalls.length, 1);

    // 4. Redis entry MUST still be the negative revoked entry (NOT overwritten with active state!)
    const storedAfterRace = JSON.parse(simRedis.store.get(redisKey).value);
    assert.equal(storedAfterRace.isActive, false);
    assert.equal(storedAfterRace.is_active, false);
    assert.equal(storedAfterRace.sessionVersion, 2);
    assert.ok(storedAfterRace.revokedAt > 0);

    // 5. validateSessionRequest & checkSession reject R1 immediately WITHOUT mutating session or writing back!
    let touched = 0;
    let destroyed = 0;
    const initialLastActivity = nowMs - 10 * 60 * 1000;
    const fakeReq = {
        ip: '198.51.100.55',
        originalUrl: '/api/gallery/cards',
        headers: {
            accept: 'application/json',
            'user-agent': 'RaceBrowser/1.0',
        },
        socket: { remoteAddress: '198.51.100.55' },
        session: {
            user: {
                id: userId,
                username: 'raceuser',
                email: 'race@example.com',
                authType: 'google',
                role: 'editor',
                sessionVersion: 1,
            },
            remember: false,
            createdAt: nowMs - 15 * 60 * 1000,
            lastActivityAt: initialLastActivity,
            ua: 'RaceBrowser/1.0',
            cookie: { expires: false, originalMaxAge: null, maxAge: null },
            touch() {
                touched += 1;
            },
            destroy(cb) {
                destroyed += 1;
                cb(null);
            },
        },
    };

    const verdict = await validateSessionRequest(
        fakeReq,
        {},
        {
            now: () => nowMs,
            updateLastSeen: false,
            getLiveUserAuth: (uid, opts) =>
                getLiveUserAuth(uid, {
                    ...opts,
                    redisClient: simRedis,
                    now: () => nowMs,
                    query: async () => {
                        assert.fail(
                            'Must NOT hit PostgreSQL while negative revoked Redis entry is present',
                        );
                    },
                }),
        },
    );
    assert.equal(verdict.ok, false);
    assert.deepEqual(verdict.missing, ['user_revoked']);
    assert.equal(fakeReq.session.lastActivityAt, initialLastActivity);
    assert.equal(touched, 0);

    // Full checkSession middleware destroys session, clears cookie, returns 401
    let statusCode = 0;
    let jsonPayload = null;
    const clearedCookies = [];
    const mw = checkSession({
        logAction: () => {},
        validateDeps: {
            now: () => nowMs,
            updateLastSeen: false,
            getLiveUserAuth: (uid, opts) =>
                getLiveUserAuth(uid, {
                    ...opts,
                    redisClient: simRedis,
                    now: () => nowMs,
                }),
        },
    });
    await mw(
        fakeReq,
        {
            clearCookie(name) {
                clearedCookies.push(name);
            },
            status(code) {
                statusCode = code;
                return this;
            },
            json(payload) {
                jsonPayload = payload;
                return this;
            },
        },
        () => {
            assert.fail('checkSession must not call next() for revoked user');
        },
    );
    assert.equal(statusCode, 401);
    assert.equal(jsonPayload.error, 'invalid_session');
    assert.deepEqual(jsonPayload.missing, ['user_revoked']);
    assert.equal(destroyed, 1);
    assert.equal(clearedCookies.length, 1);
    assert.equal(touched, 0);

    // 6. Reactivation clears negative revoked entry so active PG read succeeds immediately
    await clearUserAuthRevocation(userId, { redisClient: simRedis });
    assert.equal(simRedis.store.has(redisKey), false);
    const reactivated = await getLiveUserAuth(userId, {
        requireSessionVersion: true,
        redisClient: simRedis,
        now: () => nowMs + 1000,
        query: async () => ({
            rows: [{ role: 'editor', is_active: true, session_version: 2 }],
        }),
    });
    assert.equal(reactivated.is_active, true);
    assert.equal(reactivated.session_version, 2);

    // 7. Redis-down local-fallback race: stale PG read also refuses to overwrite local revocation
    let resolveLocalRace;
    const localRacePromise = getLiveUserAuth(userId, {
        requireSessionVersion: true,
        redisClient: null,
        now: () => nowMs + 2000,
        getCached: async () => null,
        setCached: async () => {
            assert.fail('Must not write stale active state to local cache');
        },
        query: async () =>
            new Promise((resolve) => {
                resolveLocalRace = resolve;
            }),
    });
    await new Promise((r) => setTimeout(r, 10));
    await markUserAuthRevoked(userId, {
        sessionVersion: 3,
        role: 'editor',
        now: () => nowMs + 2050,
        redisClient: null,
    });
    resolveLocalRace({
        rows: [{ role: 'editor', is_active: true, session_version: 2 }],
    });
    const localRaceRes = await localRacePromise;
    assert.equal(localRaceRes.is_active, false);
    assert.equal(localRaceRes.session_version, 3);
    resetLocalRevokedAuthForTests();
});

// =========================================================================
// 4. [LOW #513 #4] Fail-closed HEIC/AVIF iloc parser (stripLocation.js)
// =========================================================================

test('#513 #4: parseIsoIlocAndPlan fails closed (unstrippedWarning=true) on iloc version > 2, unsupported constructionMethod, dataRefIndex != 0, out-of-bounds extent, and oversized multi-extent Exif/XMP', () => {
    // 1. iloc version = 3 (> 2) -> fail-closed
    const ilocV3 = makeFullBox(
        'iloc',
        3,
        0,
        Buffer.from([0x44, 0x00, 0, 0, 0, 0]),
    );
    const heicV3 = wrapHeicWithMeta([
        makeIinfBox([makeInfeV2(1, 'Exif')]),
        ilocV3,
    ]);
    const resV3 = stripLocation(heicV3);
    assert.equal(resV3.unstrippedWarning, true);
    assert.equal(hasLocation(heicV3), true);

    // 2. Exif item with constructionMethod = 2 (item-offset) in iloc v1 -> fail-closed
    // iloc v1: offsetSize=4, lengthSize=4, baseOffsetSize=0, indexSize=0, itemCount=1
    // itemId=1 (2B), constructionMethod=2 (2B), dataRefIndex=0 (2B), extentCount=1 (2B), extOff=0 (4B), extLen=16 (4B)
    const cm2Payload = Buffer.alloc(2 + 2 + 2 + 2 + 2 + 2 + 4 + 4);
    cm2Payload[0] = 0x44; // offsetSize=4, lengthSize=4
    cm2Payload[1] = 0x00; // baseOffsetSize=0, indexSize=0
    cm2Payload.writeUInt16BE(1, 2); // itemCount=1
    cm2Payload.writeUInt16BE(1, 4); // itemId=1 (Exif)
    cm2Payload.writeUInt16BE(2, 6); // constructionMethod=2
    cm2Payload.writeUInt16BE(0, 8); // dataRefIndex=0
    cm2Payload.writeUInt16BE(1, 10); // extentCount=1
    cm2Payload.writeUInt32BE(0, 12); // extentOffset
    cm2Payload.writeUInt32BE(16, 16); // extentLength
    const heicCm2 = wrapHeicWithMeta([
        makeIinfBox([makeInfeV2(1, 'Exif')]),
        makeFullBox('iloc', 1, 0, cm2Payload),
    ]);
    const resCm2 = stripLocation(heicCm2);
    assert.equal(resCm2.unstrippedWarning, true);
    assert.equal(hasLocation(heicCm2), true);

    // 3. XMP mime item with dataRefIndex = 1 (!== 0) -> fail-closed
    const drefPayload = Buffer.alloc(2 + 2 + 2 + 2 + 2 + 4 + 4);
    drefPayload[0] = 0x44;
    drefPayload[1] = 0x00;
    drefPayload.writeUInt16BE(1, 2); // itemCount=1
    drefPayload.writeUInt16BE(2, 4); // itemId=2 (XMP)
    drefPayload.writeUInt16BE(1, 6); // dataRefIndex=1 (external)
    drefPayload.writeUInt16BE(1, 8); // extentCount=1
    drefPayload.writeUInt32BE(0, 10);
    drefPayload.writeUInt32BE(32, 14);
    const heicDref = wrapHeicWithMeta([
        makeIinfBox([makeInfeV2(2, 'mime', 'application/rdf+xml')]),
        makeFullBox('iloc', 0, 0, drefPayload),
    ]);
    const resDref = stripLocation(heicDref);
    assert.equal(resDref.unstrippedWarning, true);
    assert.equal(hasLocation(heicDref), true);

    // 4. Exif item with out-of-bounds extent -> fail-closed
    const oobPayload = Buffer.alloc(2 + 2 + 2 + 2 + 2 + 4 + 4);
    oobPayload[0] = 0x44;
    oobPayload[1] = 0x00;
    oobPayload.writeUInt16BE(1, 2);
    oobPayload.writeUInt16BE(1, 4);
    oobPayload.writeUInt16BE(0, 6);
    oobPayload.writeUInt16BE(1, 8);
    oobPayload.writeUInt32BE(999_999, 10); // way past buf.length
    oobPayload.writeUInt32BE(64, 14);
    const heicOob = wrapHeicWithMeta([
        makeIinfBox([makeInfeV2(1, 'Exif')]),
        makeFullBox('iloc', 0, 0, oobPayload),
    ]);
    const resOob = stripLocation(heicOob);
    assert.equal(resOob.unstrippedWarning, true);
    assert.equal(hasLocation(heicOob), true);

    // 5. Multi-extent Exif item with totalLen > MAX_TIFF_XMP_BYTES (32 MiB) via overlapping extents -> fail-closed
    const extCount = 900; // 900 * 40000 = 36,000,000 > 33,554,432 (32 MiB)
    const bigMultiParts = [Buffer.alloc(10)];
    bigMultiParts[0][0] = 0x44;
    bigMultiParts[0][1] = 0x00;
    bigMultiParts[0].writeUInt16BE(1, 2); // itemCount=1
    bigMultiParts[0].writeUInt16BE(1, 4); // itemId=1 (Exif)
    bigMultiParts[0].writeUInt16BE(0, 6); // dataRefIndex=0
    bigMultiParts[0].writeUInt16BE(extCount, 8);
    for (let i = 0; i < extCount; i += 1) {
        const ext = Buffer.alloc(8);
        ext.writeUInt32BE(0, 0);
        ext.writeUInt32BE(40_000, 4);
        bigMultiParts.push(ext);
    }
    const heicBigMulti = wrapHeicWithMeta(
        [
            makeIinfBox([makeInfeV2(1, 'Exif')]),
            makeFullBox('iloc', 0, 0, Buffer.concat(bigMultiParts)),
        ],
        Buffer.alloc(41_000, 0x00),
    );
    const resBigMulti = stripLocation(heicBigMulti);
    assert.equal(resBigMulti.unstrippedWarning, true);
    assert.equal(hasLocation(heicBigMulti), true);

    // 6. Exif item with lengthSize === 0 (ISO/IEC 14496-12 §8.11.3 rest-of-resource extent) -> fail-closed
    // iloc v0: offsetSize=4, lengthSize=0, baseOffsetSize=0, itemCount=1, itemId=1, dataRefIndex=0, extentCount=1, extentOffset=0
    const len0Payload = Buffer.alloc(2 + 2 + 2 + 2 + 2 + 4);
    len0Payload[0] = 0x40; // offsetSize=4, lengthSize=0
    len0Payload[1] = 0x00; // baseOffsetSize=0
    len0Payload.writeUInt16BE(1, 2); // itemCount=1
    len0Payload.writeUInt16BE(1, 4); // itemId=1 (Exif)
    len0Payload.writeUInt16BE(0, 6); // dataRefIndex=0
    len0Payload.writeUInt16BE(1, 8); // extentCount=1
    len0Payload.writeUInt32BE(0, 10); // extentOffset=0
    const heicLen0 = wrapHeicWithMeta([
        makeIinfBox([makeInfeV2(1, 'Exif')]),
        makeFullBox('iloc', 0, 0, len0Payload),
    ]);
    const resLen0 = stripLocation(heicLen0);
    assert.equal(resLen0.unstrippedWarning, true);
    assert.equal(hasLocation(heicLen0), true);

    // 7. XMP item with lengthSize=4 and extentLength === 0 (rest-of-resource extent) -> fail-closed
    const extLen0Payload = Buffer.alloc(2 + 2 + 2 + 2 + 2 + 4 + 4);
    extLen0Payload[0] = 0x44; // offsetSize=4, lengthSize=4
    extLen0Payload[1] = 0x00;
    extLen0Payload.writeUInt16BE(1, 2);
    extLen0Payload.writeUInt16BE(2, 4); // itemId=2 (XMP)
    extLen0Payload.writeUInt16BE(0, 6);
    extLen0Payload.writeUInt16BE(1, 8);
    extLen0Payload.writeUInt32BE(0, 10);
    extLen0Payload.writeUInt32BE(0, 14); // extentLength=0
    const heicExtLen0 = wrapHeicWithMeta([
        makeIinfBox([makeInfeV2(2, 'mime', 'application/rdf+xml')]),
        makeFullBox('iloc', 0, 0, extLen0Payload),
    ]);
    const resExtLen0 = stripLocation(heicExtLen0);
    assert.equal(resExtLen0.unstrippedWarning, true);
    assert.equal(hasLocation(heicExtLen0), true);

    // 8. Control: non-metadata item (hvc1) with constructionMethod = 2 or lengthSize = 0 does NOT trigger false positive
    const heicCleanHvc1 = wrapHeicWithMeta([
        makeIinfBox([makeInfeV2(1, 'hvc1')]),
        makeFullBox('iloc', 1, 0, cm2Payload),
    ]);
    const resClean = stripLocation(heicCleanHvc1);
    assert.equal(resClean.unstrippedWarning, false);
    assert.equal(hasLocation(heicCleanHvc1), false);

    const heicCleanLen0 = wrapHeicWithMeta([
        makeIinfBox([makeInfeV2(1, 'hvc1')]),
        makeFullBox('iloc', 0, 0, len0Payload),
    ]);
    const resCleanLen0 = stripLocation(heicCleanLen0);
    assert.equal(resCleanLen0.unstrippedWarning, false);
    assert.equal(hasLocation(heicCleanLen0), false);
});

// =========================================================================
// 5. [LOW #513 #7] downloadS3ToFile creates temp file with mode 0o600
// =========================================================================

test('#513 #7: downloadS3ToFile opens destination stream with explicit { mode: 0o600 }', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-s3-mode-'));
    const dest = path.join(tmpDir, 'backup.sql.gz.dl-test');
    const capturedStreamOpts = [];
    const origCreateWriteStream = fsSync.createWriteStream;

    fsSync.createWriteStream = function patchedCreateWriteStream(
        targetPath,
        options,
    ) {
        if (targetPath === dest) {
            capturedStreamOpts.push(options);
        }
        return origCreateWriteStream.call(this, targetPath, options);
    };

    try {
        const fakeClient = {
            async send() {
                return {
                    ETag: '"abc123"',
                    Body: Readable.from([Buffer.from('secret-db-dump-bytes')]),
                };
            },
        };

        const res = await downloadS3ToFile('_backups/db/test.sql.gz', dest, {
            client: fakeClient,
            maxAttempts: 1,
        });
        assert.equal(res.size, Buffer.byteLength('secret-db-dump-bytes'));
        assert.equal(res.etag, 'abc123');
        assert.equal(capturedStreamOpts.length, 1);
        assert.equal(capturedStreamOpts[0]?.mode, 0o600);
        if (process.platform !== 'win32') {
            const st = await fs.stat(dest);
            assert.equal(st.mode & 0o777, 0o600);
        }
    } finally {
        fsSync.createWriteStream = origCreateWriteStream;
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
});

// =========================================================================
// 6. [LOW #513 #6] Shell scripts pass PG_APP_PASSWORD via env + \getenv (never CLI -v)
// =========================================================================

test('#513 #6: db/init/02-insert-initial-user.sh and scripts/gallery-deploy.sh read PG_APP_PASSWORD via \\getenv instead of psql -v argv and use pure LF', async () => {
    const scriptPaths = [
        path.join(repoRoot, 'db', 'init', '02-insert-initial-user.sh'),
        path.join(repoRoot, 'scripts', 'gallery-deploy.sh'),
    ];

    for (const fullPath of scriptPaths) {
        const src = await fs.readFile(fullPath, 'utf8');
        assert.equal(
            src.includes('\r'),
            false,
            `${path.basename(fullPath)} must use pure LF`,
        );
        assert.equal(
            /-v\s+app_password=/.test(src),
            false,
            `${path.basename(fullPath)} must NEVER pass app_password via psql -v CLI argv`,
        );
        assert.match(
            src,
            /\\getenv\s+app_password\s+PG_APP_PASSWORD/,
            `${path.basename(fullPath)} must load app_password via \\getenv app_password PG_APP_PASSWORD`,
        );
    }
});
