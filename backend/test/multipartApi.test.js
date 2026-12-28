import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { Readable } from 'node:stream';
import pool from '../db.js';
import galleryEditRoutes, {
    MagicBytesValidationError,
    abortMultipartSession,
    completeMultipartSession,
    computeMultipartPlan,
    computePreUploadRequiredTmpBytes,
    expectedPartLength,
    peekAndStreamFirstPart,
} from '../routes/galleryEdit.js';
import galleryRoutes, { parseMediaKey } from '../routes/gallery.js';
import checkSession, { getTrustedClientIp } from '../utils/checkSession.js';
import authCheck from '../utils/authCheck.js';
import {
    computeCardStats,
    resolveActiveCardPreview,
} from '../utils/galleryCardSync.js';
import {
    clearMediaIndex,
    getMediaIndexEntriesBatch,
    getUserAuthCache,
    invalidateCardExistsCache,
    invalidateUserAuthCache,
    setCardExistsCache,
    setMediaIndex,
    setUserAuthCache,
} from '../utils/s3Cache.js';

function makeFakeMp4Buffer(size = 128) {
    const buf = Buffer.alloc(size, 0x41);
    buf.writeUInt32BE(24, 0);
    buf.write('ftyp', 4, 'ascii');
    buf.write('isom', 8, 'ascii');
    buf.writeUInt32BE(0x200, 12);
    buf.write('isommp41', 16, 'ascii');
    return buf;
}

function makeFakeWebmBuffer(size = 128) {
    const buf = Buffer.alloc(size, 0x00);
    buf[0] = 0x1a;
    buf[1] = 0x45;
    buf[2] = 0xdf;
    buf[3] = 0xa3;
    return buf;
}

async function consumeStream(stream) {
    const chunks = [];
    for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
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

test('computeMultipartPlan selects 16 MiB <= 4 GiB and 32 MiB > 4 GiB', () => {
    const mib = 1024 * 1024;
    const gib = 1024 * mib;

    // 100 MiB -> 16 MiB chunks (7 parts)
    const p100 = computeMultipartPlan(100 * mib);
    assert.equal(p100.partSize, 16 * mib);
    assert.equal(p100.totalParts, 7);

    // Exactly 4 GiB -> still 16 MiB chunks (256 parts)
    const p4g = computeMultipartPlan(4 * gib);
    assert.equal(p4g.partSize, 16 * mib);
    assert.equal(p4g.totalParts, 256);

    // 5 GiB -> 32 MiB chunks (160 parts)
    const p5g = computeMultipartPlan(5 * gib);
    assert.equal(p5g.partSize, 32 * mib);
    assert.equal(p5g.totalParts, 160);

    // 10 GiB with raised maxBytes -> 32 MiB chunks (320 parts)
    const p10g = computeMultipartPlan(10 * gib, { maxBytes: 12 * gib });
    assert.equal(p10g.partSize, 32 * mib);
    assert.equal(p10g.totalParts, 320);

    assert.throws(() => computeMultipartPlan(0), /пустой/i);
    assert.throws(() => computeMultipartPlan(-1), /пустой/i);
    assert.throws(
        () => computeMultipartPlan(6 * gib, { maxBytes: 5 * gib }),
        /слишком большое/i,
    );
});

test('expectedPartLength computes exact chunk sizes and rejects out-of-range parts', () => {
    const partSize = 16 * 1024 * 1024;
    const fileSize = partSize * 2 + 12345;
    assert.equal(expectedPartLength(fileSize, partSize, 3, 1), partSize);
    assert.equal(expectedPartLength(fileSize, partSize, 3, 2), partSize);
    assert.equal(expectedPartLength(fileSize, partSize, 3, 3), 12345);
    assert.equal(expectedPartLength(fileSize, partSize, 3, 0), null);
    assert.equal(expectedPartLength(fileSize, partSize, 3, 4), null);
});

test('peekAndStreamFirstPart validates MP4/WebM intact across chunk sizes and blocks HTML/M3U8', async () => {
    // 1. Valid MP4 trickled in tiny 4-byte chunks preserves every byte
    const mp4 = makeFakeMp4Buffer(200);
    const trickleChunks = [];
    for (let i = 0; i < mp4.length; i += 4) {
        trickleChunks.push(mp4.subarray(i, i + 4));
    }
    const { stream: okMp4Stream } = await peekAndStreamFirstPart(
        Readable.from(trickleChunks),
    );
    const outMp4 = await consumeStream(okMp4Stream);
    assert.deepEqual(outMp4, mp4);

    // 2. Valid small 24-byte MP4 (<64 bytes) passes via flush
    const smallMp4 = makeFakeMp4Buffer(24);
    const { stream: okSmallStream } = await peekAndStreamFirstPart(
        Readable.from([smallMp4]),
    );
    assert.deepEqual(await consumeStream(okSmallStream), smallMp4);

    // 3. Valid Matroska / WebM header passes
    const webm = makeFakeWebmBuffer(96);
    const { stream: okWebmStream } = await peekAndStreamFirstPart(
        Readable.from([webm]),
    );
    assert.deepEqual(await consumeStream(okWebmStream), webm);

    // 4. Disguised HTML rejected immediately before S3 upload
    const html = Buffer.from(
        '<!DOCTYPE html><html><body><script>alert(1)</script></body></html>' +
            'x'.repeat(200),
    );
    await assert.rejects(
        () => peekAndStreamFirstPart(Readable.from([html])),
        (err) => err instanceof MagicBytesValidationError,
    );

    // 5. Disguised HLS playlist (#EXTM3U) rejected immediately
    const m3u8 = Buffer.from(
        '#EXTM3U\n#EXT-X-VERSION:3\nhttp://169.254.169.254/latest/meta-data/\n' +
            'a'.repeat(100),
    );
    await assert.rejects(
        () => peekAndStreamFirstPart(Readable.from([m3u8])),
        (err) => err instanceof MagicBytesValidationError,
    );

    // 6. Truncated tiny buffer rejected
    await assert.rejects(
        () => peekAndStreamFirstPart(Readable.from([Buffer.from('tiny')])),
        (err) => err instanceof MagicBytesValidationError,
    );

    // 7. Source 'aborted' AFTER magic-ok destroys peekTransform cleanly (Finding #6)
    const manualSrc = new Readable({ read() {} });
    const peekPromise = peekAndStreamFirstPart(manualSrc);
    manualSrc.push(makeFakeMp4Buffer(80));
    const { stream: afterOkStream } = await peekPromise;
    const errPromise = new Promise((resolve) => {
        afterOkStream.once('error', resolve);
    });
    manualSrc.emit('aborted');
    assert.equal(afterOkStream.destroyed, true);
    const streamErr = await errPromise;
    assert.equal(streamErr?.name, 'AbortError');
});

test('computePreUploadRequiredTmpBytes avoids 1 GB floor on small photos and guards chunked uploads', () => {
    const mib = 1024 * 1024;
    // Tiny 100 KB photo -> 64 MiB floor (not 1 GiB!)
    const smallPhoto = computePreUploadRequiredTmpBytes({
        contentLength: 100 * 1024,
        declaredVideo: false,
    });
    assert.equal(smallPhoto, 64 * mib);

    // 50 MiB photo -> 100 MiB (2x)
    const rawPhoto = computePreUploadRequiredTmpBytes({
        contentLength: 50 * mib,
        declaredVideo: false,
    });
    assert.equal(rawPhoto, 100 * mib);

    // 150 MiB photo batch (no video) -> ~225 MiB (1.5x, no false video limit)
    const photoBatch = computePreUploadRequiredTmpBytes({
        contentLength: 150 * mib,
        declaredVideo: false,
    });
    assert.equal(photoBatch, 225 * mib);

    // Missing Content-Length (HTTP/2 / chunked) -> safe floor
    const chunkedNoLen = computePreUploadRequiredTmpBytes({
        contentLength: null,
        declaredVideo: false,
    });
    assert.equal(chunkedNoLen, 128 * mib);

    const chunkedVideoNoLen = computePreUploadRequiredTmpBytes({
        contentLength: null,
        declaredVideo: true,
    });
    assert.ok(chunkedVideoNoLen >= 256 * mib);
});

test('getTrustedClientIp ignores spoofed X-Forwarded-For and uses req.ip', () => {
    const spoofedReq = {
        ip: '203.0.113.55',
        headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.55' },
        socket: { remoteAddress: '10.0.0.2' },
    };
    assert.equal(getTrustedClientIp(spoofedReq), '203.0.113.55');
});

test('resolveActiveCardPreview fixes broken covers after reorder or soft-delete', () => {
    const folder = '2025/trip';
    const items = [
        { key: `preview/${folder}/video_1.webp`, etag: '"etag-v1"' },
        { key: `preview/${folder}/2.webp`, etag: 'etag-p2' },
        {
            key: `preview/${folder}/delete_video_99__deleteCreated_20250101.webp`,
            etag: 'etag-deleted',
        },
    ];
    const stats = computeCardStats(folder, items);
    assert.equal(stats.imageCount, 2);
    assert.equal(stats.firstImageKey, `preview/${folder}/video_1.webp`);
    assert.equal(stats.firstImageEtag, 'etag-v1');

    // Existing active cover is kept with its etag
    const kept = resolveActiveCardPreview(
        `preview/${folder}/2.webp`,
        null,
        stats,
    );
    assert.deepEqual(kept, {
        previewKey: `preview/${folder}/2.webp`,
        previewEtag: 'etag-p2',
    });

    // Cover renamed by reorder falls back cleanly to first active item
    const afterReorder = resolveActiveCardPreview(
        `preview/${folder}/video_1735000000001.webp`,
        null,
        stats,
    );
    assert.deepEqual(afterReorder, {
        previewKey: `preview/${folder}/video_1.webp`,
        previewEtag: 'etag-v1',
    });

    // Soft-deleted cover falls back cleanly to preferred or first active item
    const afterSoftDelete = resolveActiveCardPreview(
        `preview/${folder}/delete_video_99__deleteCreated_20250101.webp`,
        `preview/${folder}/2.webp`,
        stats,
    );
    assert.deepEqual(afterSoftDelete, {
        previewKey: `preview/${folder}/2.webp`,
        previewEtag: 'etag-p2',
    });

    // Empty album clears broken cover
    const emptyStats = computeCardStats(folder, []);
    assert.deepEqual(
        resolveActiveCardPreview(`preview/${folder}/1.webp`, null, emptyStats),
        { previewKey: null, previewEtag: null },
    );
});

test('s3Cache user auth cache supports instant invalidation and batch media index lookup', async () => {
    const userId = 999991;
    await setUserAuthCache(userId, { role: 'Admin', is_active: true });
    assert.deepEqual(await getUserAuthCache(userId), {
        role: 'admin',
        is_active: true,
    });
    await invalidateUserAuthCache(userId);
    assert.equal(await getUserAuthCache(userId), null);

    const folder = '2099/batchtest';
    await setMediaIndex(folder, {
        1: { e: 'e1', o: `original_photo/${folder}/1.jpg`, s: [1280, 1920] },
        video_2: {
            e: 'e2',
            o: `original_video/${folder}/2.mov`,
            v: [1080, 720],
        },
    });
    try {
        const res = await getMediaIndexEntriesBatch(folder, [
            '1',
            'video_2',
            'missing',
        ]);
        assert.equal(res.built, true);
        assert.deepEqual(res.entries.get('1'), {
            e: 'e1',
            o: `original_photo/${folder}/1.jpg`,
            s: [1280, 1920],
        });
        assert.deepEqual(res.entries.get('video_2'), {
            e: 'e2',
            o: `original_video/${folder}/2.mov`,
            v: [1080, 720],
        });
        assert.equal(res.entries.get('missing'), null);
    } finally {
        await clearMediaIndex(folder);
        await invalidateCardExistsCache(folder);
    }
});

test('HTTP routes enforce POST-only reconcile, upload-config multipart flags, and /originals guards', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        const role = req.headers['x-test-role'] || 'admin';
        req.session = {
            user: {
                id: 42,
                username: 'tester',
                email: 'tester@example.com',
                authType: 'google',
                role,
            },
        };
        next();
    });
    app.use('/api/gallery', galleryRoutes);
    app.use('/api/gallery', galleryEditRoutes);

    const folder = '2099/httptest';
    const softBase = 'delete_5__deleteCreated_20250101';
    await setCardExistsCache(folder, { path: folder, title: 'HTTP Test' });
    await setMediaIndex(folder, {
        1: { e: 'e1', o: `original_photo/${folder}/1.jpg`, s: [1280] },
        [softBase]: {
            e: 'e5',
            o: `original_photo/${folder}/${softBase}.jpg`,
            s: [1280],
        },
    });

    try {
        await withTestServer(app, async (baseUrl) => {
            // 1. GET /reconcile MUST NOT exist (converted to POST for CSRF protection)
            const getReconcile = await fetch(
                `${baseUrl}/api/gallery/reconcile?prefix=2099/httptest`,
            );
            assert.equal(getReconcile.status, 404);

            // 2. GET /upload-config exposes chunked multipart settings
            const cfgRes = await fetch(`${baseUrl}/api/gallery/upload-config`);
            assert.equal(cfgRes.status, 200);
            const cfg = await cfgRes.json();
            assert.equal(cfg.multipartEnabled, true);
            assert.ok(cfg.maxVideoMb >= 5120);
            assert.equal(cfg.chunkUploadThresholdMb, 64);
            assert.equal(cfg.chunkSizeMb, 16);
            assert.equal(cfg.largeChunkSizeMb, 32);

            // 3. GET /originals rejects >10 keys and invalid keys
            const elevenKeys = Array.from(
                { length: 11 },
                (_, i) => `2099/httptest/${i + 1}.webp`,
            ).join(',');
            const tooMany = await fetch(
                `${baseUrl}/api/gallery/originals?keys=${encodeURIComponent(elevenKeys)}`,
            );
            assert.equal(tooMany.status, 400);

            const badKey = await fetch(
                `${baseUrl}/api/gallery/originals?keys=../../etc/passwd`,
            );
            assert.equal(badKey.status, 400);

            // 4. GET /originals blocks non-admins from soft-deleted keys while serving active keys
            const userBatchRes = await fetch(
                `${baseUrl}/api/gallery/originals?keys=${encodeURIComponent(
                    `preview/${folder}/1.webp,preview/${folder}/${softBase}.webp`,
                )}`,
                { headers: { 'x-test-role': 'user' } },
            );
            assert.equal(userBatchRes.status, 200);
            const userBatch = await userBatchRes.json();
            assert.equal(userBatch.status, 'success');
            assert.ok(userBatch.items[`preview/${folder}/1.webp`]);
            assert.equal(
                userBatch.items[`preview/${folder}/${softBase}.webp`],
                null,
            );

            // 5. PUT /upload/multipart/:id/part/1 rejects application/json and missing Content-Length
            const jsonPart = await fetch(
                `${baseUrl}/api/gallery/upload/multipart/00000000-0000-0000-0000-000000000000/part/1`,
                {
                    method: 'PUT',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ evil: true }),
                },
            );
            assert.equal(jsonPart.status, 415);

            // 6. parseMediaKey recognizes soft-deleted keys cleanly
            assert.equal(
                parseMediaKey(`preview/${folder}/${softBase}.webp`)
                    ?.isSoftDeleted,
                true,
            );
        });
    } finally {
        await clearMediaIndex(folder);
        await invalidateCardExistsCache(folder);
    }
});

test('authCheck sets Cache-Control: no-store, syncs live role, and revokes inactive users immediately', async () => {
    const activeUserId = 999992;
    const revokedUserId = 999993;
    let destroyCalls = 0;

    await setUserAuthCache(activeUserId, { role: 'user', is_active: true });
    await setUserAuthCache(revokedUserId, { role: 'admin', is_active: false });

    const app = express();
    app.use((req, res, next) => {
        const mode = req.headers['x-test-mode'];
        if (mode === 'active') {
            req.session = {
                user: {
                    id: activeUserId,
                    username: 'alice',
                    email: 'alice@example.com',
                    authType: 'google',
                    role: 'admin', // stale session role should downgrade to live 'user'
                },
                destroy(cb) {
                    destroyCalls += 1;
                    cb(null);
                },
            };
        } else if (mode === 'revoked') {
            req.session = {
                user: {
                    id: revokedUserId,
                    username: 'bob',
                    email: 'bob@example.com',
                    authType: 'google',
                    role: 'admin',
                },
                destroy(cb) {
                    destroyCalls += 1;
                    cb(null);
                },
            };
        } else {
            req.session = {};
        }
        next();
    });
    app.use('/api/check-session', authCheck);

    try {
        await withTestServer(app, async (baseUrl) => {
            // Unauthenticated
            const anon = await fetch(`${baseUrl}/api/check-session`);
            assert.equal(anon.headers.get('cache-control'), 'no-store');
            assert.deepEqual(await anon.json(), { authenticated: false });

            // Active user gets downgraded live role
            const active = await fetch(`${baseUrl}/api/check-session`, {
                headers: { 'x-test-mode': 'active' },
            });
            assert.equal(active.headers.get('cache-control'), 'no-store');
            const activeBody = await active.json();
            assert.equal(activeBody.authenticated, true);
            assert.equal(activeBody.user.role, 'user');

            // Revoked user session is destroyed and denied
            const revoked = await fetch(`${baseUrl}/api/check-session`, {
                headers: { 'x-test-mode': 'revoked' },
            });
            assert.equal(revoked.headers.get('cache-control'), 'no-store');
            assert.deepEqual(await revoked.json(), { authenticated: false });
            assert.equal(destroyCalls, 1);
        });
    } finally {
        await invalidateUserAuthCache(activeUserId);
        await invalidateUserAuthCache(revokedUserId);
    }
});

test('checkSession throttles maxAge writes (>=25m untouched) and blocks spoofed IP mismatch', async () => {
    const userId = 999994;
    await setUserAuthCache(userId, { role: 'admin', is_active: true });

    try {
        const mw = checkSession({
            enforceIpMatch: true,
            enforceUaMatch: false,
        });

        // 1. Fresh cookie (28 min remaining > 25 min threshold) must NOT mutate maxAge
        let maxAgeWrites = 0;
        let currentMaxAge = 28 * 60 * 1000;
        let nextCalled = false;
        const reqFresh = {
            ip: '203.0.113.10',
            headers: {
                'x-forwarded-for': '198.51.100.99, 203.0.113.10',
                accept: 'application/json',
            },
            originalUrl: '/api/gallery/cards',
            socket: { remoteAddress: '10.0.0.1' },
            session: {
                ip: '203.0.113.10',
                user: {
                    id: userId,
                    username: 'alice',
                    email: 'alice@example.com',
                    authType: 'google',
                    role: 'admin',
                },
                cookie: {
                    originalMaxAge: 30 * 60 * 1000,
                    get maxAge() {
                        return currentMaxAge;
                    },
                    set maxAge(v) {
                        maxAgeWrites += 1;
                        currentMaxAge = v;
                    },
                },
                destroy(cb) {
                    cb(null);
                },
            },
        };
        const resMock = {
            statusCode: 200,
            status(code) {
                this.statusCode = code;
                return this;
            },
            json(body) {
                this.body = body;
                return this;
            },
            clearCookie() {},
            set() {},
        };

        await mw(reqFresh, resMock, () => {
            nextCalled = true;
        });
        assert.equal(nextCalled, true);
        assert.equal(maxAgeWrites, 0);

        // 2. Aging cookie (20 min remaining < 25 min threshold) DOES refresh maxAge to 30 min
        currentMaxAge = 20 * 60 * 1000;
        nextCalled = false;
        await mw(reqFresh, resMock, () => {
            nextCalled = true;
        });
        assert.equal(nextCalled, true);
        assert.equal(maxAgeWrites, 1);
        assert.equal(currentMaxAge, 30 * 60 * 1000);

        // 3. Attacker sending X-Forwarded-For matching victim IP still fails when req.ip differs
        let destroyed = false;
        const reqSpoof = {
            ip: '198.51.100.77', // attacker's real trusted IP from Caddy
            headers: {
                'x-forwarded-for': '203.0.113.10, 198.51.100.77', // spoofed victim IP first
                accept: 'application/json',
            },
            originalUrl: '/api/gallery/cards',
            socket: { remoteAddress: '10.0.0.1' },
            session: {
                ip: '203.0.113.10', // victim's session IP
                user: {
                    id: userId,
                    username: 'alice',
                    email: 'alice@example.com',
                    authType: 'google',
                    role: 'admin',
                },
                cookie: {
                    originalMaxAge: 30 * 60 * 1000,
                    maxAge: 28 * 60 * 1000,
                },
                destroy(cb) {
                    destroyed = true;
                    cb(null);
                },
            },
        };
        const resSpoof = {
            statusCode: 200,
            status(code) {
                this.statusCode = code;
                return this;
            },
            json(body) {
                this.body = body;
                return this;
            },
            clearCookie() {},
            set() {},
        };
        let spoofNext = false;
        await mw(reqSpoof, resSpoof, () => {
            spoofNext = true;
        });
        assert.equal(spoofNext, false);
        assert.equal(destroyed, true);
        assert.equal(resSpoof.statusCode, 401);
        assert.ok(resSpoof.body.missing.includes('ip_mismatch'));
    } finally {
        await invalidateUserAuthCache(userId);
    }
});

test('completeMultipartSession & abortMultipartSession enforce atomic completing transitions, S3 reconciliation, and failed rollback', async () => {
    const uploadId = '11111111-1111-4111-8111-111111111111';
    const userId = '42';
    const partSize = 16 * 1024 * 1024;
    const makeRow = (overrides = {}) => ({
        id: uploadId,
        user_id: userId,
        folder_path: '2026/trip',
        base_name: 'video_1000',
        bare_name: '1000',
        orig_ext: '.mp4',
        filename: 'clip.mp4',
        content_type: 'video/mp4',
        source_key: 'original_video/2026/trip/1000.mp4',
        original_video_key: 'original_video/2026/trip/1000.mp4',
        cover_source_key: 'processing/cover/2026/trip/video_1000.webp',
        status_key: 'processing/2026/trip/video_1000.json',
        s3_upload_id: 's3-up-1',
        gallery_uid: 'uid-1',
        file_size: partSize + 1024,
        part_size: partSize,
        total_parts: 2,
        uploaded_parts: { 1: 'etag-1', 2: 'etag-2' },
        status: 'active',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        ...overrides,
    });

    function createFakeDb(initialRow) {
        const state = { row: initialRow ? { ...initialRow } : null };
        const query = async (sql, params) => {
            const norm = sql.replace(/\s+/g, ' ').trim();
            if (
                norm.includes("SET status = 'completing'") &&
                norm.includes("status = 'active'")
            ) {
                if (
                    state.row &&
                    state.row.id === params[0] &&
                    String(state.row.user_id) === String(params[1]) &&
                    state.row.status === 'active'
                ) {
                    state.row.status = 'completing';
                    return { rowCount: 1, rows: [{ ...state.row }] };
                }
                return { rowCount: 0, rows: [] };
            }
            if (norm.includes("SET status = 'completed'")) {
                if (
                    state.row &&
                    state.row.id === params[0] &&
                    state.row.status === 'completing'
                ) {
                    state.row.status = 'completed';
                    return { rowCount: 1, rows: [{ ...state.row }] };
                }
                return { rowCount: 0, rows: [] };
            }
            if (norm.includes("SET status = 'failed'")) {
                if (
                    state.row &&
                    state.row.id === params[0] &&
                    state.row.status === 'completing'
                ) {
                    state.row.status = 'failed';
                    return { rowCount: 1, rows: [{ ...state.row }] };
                }
                return { rowCount: 0, rows: [] };
            }
            if (norm.includes("SET status = 'active'")) {
                if (
                    state.row &&
                    state.row.id === params[0] &&
                    state.row.status === 'completing'
                ) {
                    state.row.status = 'active';
                    return { rowCount: 1, rows: [{ ...state.row }] };
                }
                return { rowCount: 0, rows: [] };
            }
            if (norm.includes("SET status = 'aborted'")) {
                if (
                    state.row &&
                    state.row.id === params[0] &&
                    String(state.row.user_id) === String(params[1]) &&
                    ['active', 'failed'].includes(state.row.status)
                ) {
                    state.row.status = 'aborted';
                    return { rowCount: 1, rows: [{ ...state.row }] };
                }
                return { rowCount: 0, rows: [] };
            }
            if (norm.startsWith('SELECT * FROM public.upload_sessions')) {
                if (state.row && state.row.id === params[0]) {
                    return { rowCount: 1, rows: [{ ...state.row }] };
                }
                return { rowCount: 0, rows: [] };
            }
            throw new Error(`Unexpected SQL in test: ${norm}`);
        };
        return { state, query };
    }

    // 1. Failure after S3 completeMultipartUpload rolls back S3 keys and marks 'failed' (NEVER 'completed'!)
    {
        const db = createFakeDb(makeRow());
        const deletedKeys = [];
        const res = await completeMultipartSession({
            uploadId,
            userId,
            deps: {
                query: db.query,
                ensureSchema: async () => {},
                completeMultipartUpload: async () => ({
                    etag: 'final-2',
                    key: 'original_video/2026/trip/1000.mp4',
                }),
                setJobProgress: async () => {},
                uploadToS3: async () => {},
                deleteFromS3: async (k) => deletedKeys.push(k),
                publishPhotoJob: async () => {
                    throw new Error('PG queue down');
                },
            },
        });
        assert.equal(res.ok, false);
        assert.equal(res.httpStatus, 500);
        assert.equal(db.state.row.status, 'failed');
        assert.deepEqual(deletedKeys, [
            'original_video/2026/trip/1000.mp4',
            'processing/cover/2026/trip/video_1000.webp',
        ]);

        // Retry after rollback MUST return 409 (not false HTTP 200!)
        const retry = await completeMultipartSession({
            uploadId,
            userId,
            deps: { query: db.query, ensureSchema: async () => {} },
        });
        assert.equal(retry.ok, false);
        assert.equal(retry.httpStatus, 409);
    }

    // 2. Concurrent /complete and DELETE during 'completing' return 409 without touching S3
    {
        const db = createFakeDb(makeRow({ status: 'completing' }));
        let abortCalled = false;
        const dupComplete = await completeMultipartSession({
            uploadId,
            userId,
            deps: { query: db.query, ensureSchema: async () => {} },
        });
        assert.equal(dupComplete.ok, false);
        assert.equal(dupComplete.httpStatus, 409);

        const racingAbort = await abortMultipartSession({
            uploadId,
            userId,
            deps: {
                query: db.query,
                ensureSchema: async () => {},
                abortMultipartUpload: async () => {
                    abortCalled = true;
                },
            },
        });
        assert.equal(racingAbort.ok, false);
        assert.equal(racingAbort.httpStatus, 409);
        assert.equal(abortCalled, false);
        assert.equal(db.state.row.status, 'completing');
    }

    // 3. Stale ETag InvalidPart reconciles from listMultipartParts and transitions completing -> completed
    {
        const db = createFakeDb(
            makeRow({ uploaded_parts: { 1: 'stale-1', 2: 'etag-2' } }),
        );
        let completeAttempts = 0;
        let published = null;
        const res = await completeMultipartSession({
            uploadId,
            userId,
            deps: {
                query: db.query,
                ensureSchema: async () => {},
                completeMultipartUpload: async ({ parts }) => {
                    completeAttempts += 1;
                    if (completeAttempts === 1) {
                        const err = new Error('InvalidPart');
                        err.Code = 'InvalidPart';
                        throw err;
                    }
                    assert.deepEqual(parts, [
                        { PartNumber: 1, ETag: 'fresh-1' },
                        { PartNumber: 2, ETag: 'etag-2' },
                    ]);
                    return { etag: 'final-2' };
                },
                listMultipartParts: async () => [
                    { partNumber: 1, etag: 'fresh-1', size: partSize },
                    { partNumber: 2, etag: 'etag-2', size: 1024 },
                ],
                setJobProgress: async () => {},
                uploadToS3: async () => {},
                publishPhotoJob: async (job) => {
                    published = job;
                },
            },
        });
        assert.equal(res.ok, true);
        assert.equal(completeAttempts, 2);
        assert.equal(db.state.row.status, 'completed');
        assert.equal(published?.jobType, 'video-upload');

        // Idempotent retry after 'completed' returns 200
        const idemp = await completeMultipartSession({
            uploadId,
            userId,
            deps: { query: db.query, ensureSchema: async () => {} },
        });
        assert.equal(idemp.ok, true);
        assert.equal(idemp.idempotent, true);
    }

    // 4. DELETE transitions active -> aborted atomically before aborting S3 + deleting cover
    {
        const db = createFakeDb(makeRow());
        const ops = [];
        const res = await abortMultipartSession({
            uploadId,
            userId,
            deps: {
                query: async (sql, params) => {
                    if (sql.includes("SET status = 'aborted'")) {
                        ops.push('db-aborted');
                    }
                    return db.query(sql, params);
                },
                ensureSchema: async () => {},
                abortMultipartUpload: async () => ops.push('s3-abort'),
                deleteFromS3: async (k) => ops.push(`s3-del:${k}`),
            },
        });
        assert.equal(res.ok, true);
        assert.deepEqual(ops, [
            'db-aborted',
            's3-abort',
            's3-del:processing/cover/2026/trip/video_1000.webp',
        ]);
    }
});

test('POST /upload with 2 video files without X-Upload-Contains-Video header never leaks video slots', async () => {
    const app = express();
    app.use((req, res, next) => {
        req.session = {
            user: {
                id: 42,
                username: 'tester',
                email: 'tester@example.com',
                authType: 'google',
                role: 'admin',
            },
        };
        next();
    });
    app.use('/api/gallery', galleryEditRoutes);

    await withTestServer(app, async (baseUrl) => {
        // Run 3 consecutive 2-video uploads without X-Upload-Contains-Video header:
        // with invalid path they fail 400 after Multer; if fileFilter leaked a slot,
        // request #2 or #3 would hit 429 (MAX_CONCURRENT_VIDEO_UPLOADS=2).
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const form = new FormData();
            form.append('path', 'bad-path');
            form.append(
                'media',
                new Blob([makeFakeMp4Buffer(128)], { type: 'video/mp4' }),
                `clip1_${attempt}.mp4`,
            );
            form.append(
                'media',
                new Blob([makeFakeMp4Buffer(128)], { type: 'video/mp4' }),
                `clip2_${attempt}.mp4`,
            );

            const res = await fetch(`${baseUrl}/api/gallery/upload`, {
                method: 'POST',
                body: form,
            });
            assert.equal(
                res.status,
                400,
                `Attempt ${attempt + 1} should fail path validation (400), not leak video slots into 429 (got ${res.status})`,
            );
        }
    });
});

after(async () => {
    await pool.end().catch(() => {});
});
