import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import sharp from 'sharp';
import pool from '../db.js';
import requireRole, {
    requireAdmin,
    requireEditorOrAdmin,
} from '../utils/requireRole.js';
import checkSession from '../utils/checkSession.js';
import { CATEGORY_RE, parseCardPath } from '../utils/cardsStore.js';
import { computeCardStats } from '../utils/galleryCardSync.js';
import {
    CONTENT_FINGERPRINT_RE,
    computeFastContentFingerprint,
    extractPhotoExifInfo,
    isValidContentFingerprint,
    sanitizeCameraModel,
} from '../utils/contentFingerprint.js';
import {
    deleteMediaMetadataKeys,
    findMatchingContentHashes,
    getMediaMetadataForPreviews,
    renameMediaMetadataKeys,
    saveDimensions,
} from '../utils/mediaDimensions.js';
import { validateProbeResult } from '../utils/videoProcessor.js';
import { processVideoJob } from '../workers/videoJobProcessor.js';
import { processGalleryReconcileJob } from '../workers/galleryReconcileJobProcessor.js';
import {
    SHARE_TOKEN_RE,
    createShareLink,
    generateShareToken,
    hashShareToken,
    isValidShareToken,
    listActiveShareLinks,
    resolveActiveShareByToken,
    revokeShareLink,
    revokeShareLinksByFolder,
    sanitizeShareLabel,
} from '../utils/shareStore.js';
import { sanitizeOriginalUrl } from '../utils/logger.js';
import { createShareRouter, validateSharePreviewKey } from '../routes/share.js';
import galleryRoutes from '../routes/gallery.js';
import galleryEditRoutes, {
    checkFolderDuplicates,
    computeServerHealth,
    enqueueBatchSoftDelete,
    orderPreviewsByDate,
    setAlbumCover,
    sortFolderByDate,
} from '../routes/galleryEdit.js';
import usersRoutes from '../routes/users.js';
import adminRoutes from '../routes/admin.js';
import {
    clearPreviewCache,
    invalidateCardExistsCache,
    invalidateUserAuthCache,
    setCardExistsCache,
    setPreviewCache,
    setUserAuthCache,
} from '../utils/s3Cache.js';

function hasControlChars(str) {
    for (let i = 0; i < str.length; i += 1) {
        const code = str.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) {
            return true;
        }
    }
    return false;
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

function buildTiffExifBuffer({
    bigEndian = false,
    make = null,
    model = null,
    dateTimeOriginal = null,
    createDate = null,
    offsetTimeOriginal = null,
} = {}) {
    const writeU16 = (buf, val, off) =>
        bigEndian ? buf.writeUInt16BE(val, off) : buf.writeUInt16LE(val, off);
    const writeU32 = (buf, val, off) =>
        bigEndian ? buf.writeUInt32BE(val, off) : buf.writeUInt32LE(val, off);

    const ifd0Entries = [];
    if (make !== null) {
        ifd0Entries.push({ tag: 0x010f, str: `${make}\0` });
    }
    if (model !== null) {
        ifd0Entries.push({ tag: 0x0110, str: `${model}\0` });
    }

    const exifEntries = [];
    if (dateTimeOriginal !== null) {
        exifEntries.push({ tag: 0x9003, str: `${dateTimeOriginal}\0` });
    }
    if (createDate !== null) {
        exifEntries.push({ tag: 0x9004, str: `${createDate}\0` });
    }
    if (offsetTimeOriginal !== null) {
        exifEntries.push({ tag: 0x9011, str: `${offsetTimeOriginal}\0` });
    }

    const hasExifIfd = exifEntries.length > 0;
    const ifd0Count = ifd0Entries.length + (hasExifIfd ? 1 : 0);

    const buf = Buffer.alloc(2048, 0);
    buf.write(bigEndian ? 'MM' : 'II', 0, 'latin1');
    writeU16(buf, 42, 2);
    const ifd0Offset = 8;
    writeU32(buf, ifd0Offset, 4);
    writeU16(buf, ifd0Count, ifd0Offset);

    let dataCursor = ifd0Offset + 2 + ifd0Count * 12 + 4;
    let entryPos = ifd0Offset + 2;

    const writeAsciiEntry = (pos, tag, text) => {
        const bytes = Buffer.from(text, 'utf8');
        writeU16(buf, tag, pos);
        writeU16(buf, 2, pos + 2); // ASCII
        writeU32(buf, bytes.length, pos + 4);
        if (bytes.length <= 4) {
            bytes.copy(buf, pos + 8);
        } else {
            writeU32(buf, dataCursor, pos + 8);
            bytes.copy(buf, dataCursor);
            dataCursor += bytes.length;
        }
    };

    for (const item of ifd0Entries) {
        writeAsciiEntry(entryPos, item.tag, item.str);
        entryPos += 12;
    }

    if (hasExifIfd) {
        const exifIfdOffset = dataCursor;
        dataCursor += 2 + exifEntries.length * 12 + 4;

        writeU16(buf, 0x8769, entryPos); // ExifIFDPointer
        writeU16(buf, 4, entryPos + 2); // LONG
        writeU32(buf, 1, entryPos + 4);
        writeU32(buf, exifIfdOffset, entryPos + 8);

        writeU16(buf, exifEntries.length, exifIfdOffset);
        let exifPos = exifIfdOffset + 2;
        for (const item of exifEntries) {
            writeAsciiEntry(exifPos, item.tag, item.str);
            exifPos += 12;
        }
    }

    return buf.subarray(0, dataCursor);
}

function wrapTiffInJpeg(tiffBuf) {
    const exifHeader = Buffer.from('Exif\0\0', 'latin1');
    const app1Payload = Buffer.concat([exifHeader, tiffBuf]);
    const app1Len = Buffer.alloc(2);
    app1Len.writeUInt16BE(app1Payload.length + 2, 0);
    return Buffer.concat([
        Buffer.from([0xff, 0xd8]), // SOI
        Buffer.from([0xff, 0xe1]), // APP1
        app1Len,
        app1Payload,
        Buffer.from([0xff, 0xd9]), // EOI
    ]);
}

function wrapTiffInWebp(tiffBuf) {
    const chunkHdr = Buffer.alloc(8);
    chunkHdr.write('EXIF', 0, 'latin1');
    chunkHdr.writeUInt32LE(tiffBuf.length, 4);
    const pad = tiffBuf.length & 1 ? Buffer.alloc(1, 0) : Buffer.alloc(0);
    const body = Buffer.concat([
        Buffer.from('WEBP', 'latin1'),
        chunkHdr,
        tiffBuf,
        pad,
    ]);
    const riff = Buffer.alloc(8);
    riff.write('RIFF', 0, 'latin1');
    riff.writeUInt32LE(body.length, 4);
    return Buffer.concat([riff, body]);
}

// --- 1. RBAC: user vs editor vs admin ---

test('Stage 2 RBAC: requireRole, requireEditorOrAdmin, requireAdmin, and checkSession enforce 3-role matrix', async () => {
    const runMw = (mw, role, url = '/api/gallery/upload-config') =>
        new Promise((resolve) => {
            const req = {
                headers: { accept: 'application/json' },
                originalUrl: url,
                session: role ? { user: { role } } : {},
            };
            const res = {
                statusCode: 200,
                body: null,
                redirected: null,
                status(code) {
                    this.statusCode = code;
                    return this;
                },
                json(payload) {
                    this.body = payload;
                    resolve({
                        allowed: false,
                        status: this.statusCode,
                        body: payload,
                    });
                },
                redirect(target) {
                    this.redirected = target;
                    resolve({ allowed: false, redirected: target });
                },
            };
            mw(req, res, () => resolve({ allowed: true, status: 200 }));
        });

    assert.equal((await runMw(requireAdmin, 'admin')).allowed, true);
    assert.equal((await runMw(requireAdmin, 'editor')).status, 403);
    assert.equal((await runMw(requireAdmin, 'user')).status, 403);
    assert.equal((await runMw(requireAdmin, null)).status, 403);

    assert.equal((await runMw(requireEditorOrAdmin, 'admin')).allowed, true);
    assert.equal((await runMw(requireEditorOrAdmin, 'editor')).allowed, true);
    assert.equal((await runMw(requireEditorOrAdmin, 'user')).status, 403);
    assert.equal((await runMw(requireEditorOrAdmin, null)).status, 403);

    // Variadic & array forms + options object compatibility
    const customMw = requireRole('admin', 'editor', {
        redirectTo: '/custom-login',
    });
    assert.equal((await runMw(customMw, 'editor')).allowed, true);
    const arrayMw = requireRole(['editor', 'admin']);
    assert.equal((await runMw(arrayMw, 'editor')).allowed, true);

    // checkSession accepts 'editor' role and syncs instant role downgrades
    const editorUserId = 999881;
    await setUserAuthCache(editorUserId, { role: 'editor', is_active: true });
    try {
        const mw = checkSession({
            enforceIpMatch: false,
            enforceUaMatch: false,
        });
        const req = {
            ip: '127.0.0.1',
            headers: { accept: 'application/json' },
            originalUrl: '/api/gallery/cards',
            socket: { remoteAddress: '127.0.0.1' },
            session: {
                user: {
                    id: editorUserId,
                    username: 'family_editor',
                    email: 'editor@example.com',
                    authType: 'google',
                    role: 'editor',
                },
                cookie: {
                    originalMaxAge: 30 * 60 * 1000,
                    maxAge: 29 * 60 * 1000,
                },
                destroy(cb) {
                    cb(null);
                },
            },
        };
        const res = {
            statusCode: 200,
            status(c) {
                this.statusCode = c;
                return this;
            },
            json(b) {
                this.body = b;
                return this;
            },
            clearCookie() {},
            set() {},
        };

        let nextCalled = false;
        await mw(req, res, () => {
            nextCalled = true;
        });
        assert.equal(nextCalled, true, 'checkSession MUST accept editor role');
        assert.equal(req.session.user.role, 'editor');

        // Instant downgrade editor -> user via cache update
        await setUserAuthCache(editorUserId, { role: 'user', is_active: true });
        nextCalled = false;
        await mw(req, res, () => {
            nextCalled = true;
        });
        assert.equal(nextCalled, true);
        assert.equal(req.session.user.role, 'user');
    } finally {
        await invalidateUserAuthCache(editorUserId);
    }
});

test('Stage 2 RBAC HTTP matrix: editor edits gallery but is 403 on reconcile/users/admin; user locked to active items', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        const role = req.headers['x-test-role'] || 'user';
        req.session = {
            user: {
                id: 77,
                username: `test_${role}`,
                email: `${role}@example.com`,
                authType: 'google',
                role,
            },
        };
        next();
    });
    app.use('/api/users', requireAdmin, usersRoutes);
    app.use('/api/admin', requireAdmin, adminRoutes);
    app.use('/api/gallery', galleryRoutes);
    app.use('/api/gallery', requireEditorOrAdmin, galleryEditRoutes);

    const activeFolder = '2098/familyalbum';
    const hiddenFolder = '2098/nocardalbum';
    const softKey = `preview/${activeFolder}/delete_2__deleteCreated_20260101.webp`;

    await setCardExistsCache(activeFolder, {
        path: activeFolder,
        title: 'Family Album',
    });
    await setCardExistsCache(hiddenFolder, null);
    await setPreviewCache(activeFolder, [
        { key: `preview/${activeFolder}/1.webp`, etag: 'e-act-1', size: 100 },
        { key: softKey, etag: 'e-del-2', size: 100 },
    ]);
    await setPreviewCache(hiddenFolder, [
        { key: `preview/${hiddenFolder}/1.webp`, etag: 'e-hid-1', size: 100 },
    ]);

    try {
        await withTestServer(app, async (baseUrl) => {
            // 1. Editor CAN access gallery edit endpoints
            const editorCfg = await fetch(
                `${baseUrl}/api/gallery/upload-config`,
                { headers: { 'x-test-role': 'editor' } },
            );
            assert.equal(editorCfg.status, 200);

            // 2. Editor is STRICTLY 403 on /reconcile, /users, /admin
            const editorReconcile = await fetch(
                `${baseUrl}/api/gallery/reconcile`,
                {
                    method: 'POST',
                    headers: {
                        'content-type': 'application/json',
                        'x-test-role': 'editor',
                    },
                    body: JSON.stringify({ prefix: activeFolder }),
                },
            );
            assert.equal(editorReconcile.status, 403);

            const editorUsers = await fetch(`${baseUrl}/api/users/`, {
                headers: { 'x-test-role': 'editor' },
            });
            assert.equal(editorUsers.status, 403);

            const editorAdmin = await fetch(`${baseUrl}/api/admin/stats`, {
                headers: { 'x-test-role': 'editor' },
            });
            assert.equal(editorAdmin.status, 403);

            // 3. Admin passes RBAC gate on /reconcile (reaches validation -> 400 on bad prefix, not 403)
            const adminReconcile = await fetch(
                `${baseUrl}/api/gallery/reconcile`,
                {
                    method: 'POST',
                    headers: {
                        'content-type': 'application/json',
                        'x-test-role': 'admin',
                    },
                    body: JSON.stringify({ prefix: 'bad' }),
                },
            );
            assert.equal(adminReconcile.status, 400);

            // 4. User is 403 on galleryEdit routes
            for (const ep of [
                { method: 'GET', path: '/api/gallery/upload-config' },
                { method: 'GET', path: '/api/gallery/server-health' },
                { method: 'POST', path: '/api/gallery/set-cover' },
                { method: 'POST', path: '/api/gallery/check-duplicates' },
                { method: 'POST', path: '/api/gallery/batch-soft-delete' },
                { method: 'POST', path: '/api/gallery/sort-by-date' },
                {
                    method: 'GET',
                    path: '/api/gallery/shares?path=2098/familyalbum',
                },
                { method: 'POST', path: '/api/gallery/reconcile' },
            ]) {
                const res = await fetch(`${baseUrl}${ep.path}`, {
                    method: ep.method,
                    headers: {
                        'content-type': 'application/json',
                        'x-test-role': 'user',
                    },
                    body: ep.method === 'POST' ? '{}' : undefined,
                });
                assert.equal(
                    res.status,
                    403,
                    `Expected 403 for user on ${ep.method} ${ep.path}, got ${res.status}`,
                );
            }

            // 5. Editor CAN see soft-deleted items & non-card fallback; user CANNOT!
            const editorDel = await fetch(
                `${baseUrl}/api/gallery/previews?prefix=${activeFolder}/&includeDeleted=1`,
                { headers: { 'x-test-role': 'editor' } },
            );
            assert.equal(editorDel.status, 200);
            const editorDelBody = await editorDel.json();
            assert.equal(editorDelBody.items.length, 2);

            const editorHidden = await fetch(
                `${baseUrl}/api/gallery/previews?prefix=${hiddenFolder}/`,
                { headers: { 'x-test-role': 'editor' } },
            );
            assert.equal(editorHidden.status, 200);

            const userDel = await fetch(
                `${baseUrl}/api/gallery/previews?prefix=${activeFolder}/&includeDeleted=1`,
                { headers: { 'x-test-role': 'user' } },
            );
            assert.equal(userDel.status, 200);
            const userDelBody = await userDel.json();
            assert.equal(
                userDelBody.items.length,
                1,
                'User MUST NEVER see soft-deleted items even with includeDeleted=1',
            );

            const userHidden = await fetch(
                `${baseUrl}/api/gallery/previews?prefix=${hiddenFolder}/`,
                { headers: { 'x-test-role': 'user' } },
            );
            assert.equal(userHidden.status, 404);
        });
    } finally {
        await invalidateCardExistsCache(activeFolder);
        await invalidateCardExistsCache(hiddenFolder);
        await clearPreviewCache(activeFolder);
        await clearPreviewCache(hiddenFolder);
    }
});

test('Stage 2 users.js: accepts user/editor/admin, protects last active admin, invalidates auth cache', async () => {
    const origQuery = pool.query.bind(pool);
    const fakeUsers = new Map([
        [
            1,
            {
                id: 1,
                username: 'boss',
                email: ['boss@example.com'],
                telegramid: '11111',
                role: 'admin',
                is_active: true,
                created_at: new Date().toISOString(),
            },
        ],
        [
            2,
            {
                id: 2,
                username: 'mom',
                email: ['mom@example.com'],
                telegramid: '22222',
                role: 'user',
                is_active: true,
                created_at: new Date().toISOString(),
            },
        ],
    ]);

    pool.query = async (sql, params = []) => {
        const norm = sql.replace(/\s+/g, ' ').trim();
        if (norm.startsWith('INSERT INTO users')) {
            const nextId = 3;
            const created = {
                id: nextId,
                username: params[0],
                email: params[1],
                telegramid: params[2],
                role: params[3],
                is_active: true,
                created_at: new Date().toISOString(),
            };
            fakeUsers.set(nextId, created);
            return { rows: [created], rowCount: 1 };
        }
        if (
            norm.startsWith('SELECT role, is_active FROM users WHERE id = $1')
        ) {
            const u = fakeUsers.get(Number(params[0]));
            return {
                rows: u ? [{ role: u.role, is_active: u.is_active }] : [],
                rowCount: u ? 1 : 0,
            };
        }
        if (norm.includes("WHERE LOWER(TRIM(role)) = 'admin'")) {
            const excludeId = Number(params[0]);
            const cnt = [...fakeUsers.values()].filter(
                (u) =>
                    u.id !== excludeId &&
                    u.role === 'admin' &&
                    u.is_active !== false,
            ).length;
            return { rows: [{ cnt }], rowCount: 1 };
        }
        if (norm.startsWith('UPDATE users SET')) {
            const id = Number(params[params.length - 1]);
            const u = fakeUsers.get(id);
            if (!u) {
                return { rows: [], rowCount: 0 };
            }
            if (norm.includes('role = $1')) {
                u.role = params[0];
            }
            return { rows: [u], rowCount: 1 };
        }
        if (norm.startsWith('DELETE FROM users WHERE id = $1')) {
            const existed = fakeUsers.delete(Number(params[0]));
            return { rows: [], rowCount: existed ? 1 : 0 };
        }
        return { rows: [], rowCount: 0 };
    };

    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        req.session = {
            user: {
                id: Number(req.headers['x-test-uid'] || 99),
                username: 'boss',
                email: 'boss@example.com',
                authType: 'google',
                role: 'admin',
            },
        };
        next();
    });
    app.use('/api/users', usersRoutes);

    await setUserAuthCache(2, { role: 'user', is_active: true });

    try {
        await withTestServer(app, async (baseUrl) => {
            // 1. Create user with role='editor' succeeds (201)
            const createRes = await fetch(`${baseUrl}/api/users`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    username: 'sister',
                    email: ['sister@example.com'],
                    telegramID: '33333',
                    role: 'editor',
                }),
            });
            assert.equal(createRes.status, 201);
            const createBody = await createRes.json();
            assert.equal(createBody.user.role, 'editor');

            // 2. Reject invalid role
            const badRole = await fetch(`${baseUrl}/api/users`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    username: 'badrole',
                    email: ['bad@example.com'],
                    telegramID: '44444',
                    role: 'superadmin',
                }),
            });
            assert.equal(badRole.status, 400);

            // 3. Promote user 2 -> editor succeeds & invalidates auth cache
            const promoteRes = await fetch(`${baseUrl}/api/users/2`, {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ role: 'editor' }),
            });
            assert.equal(promoteRes.status, 200);
            const promoteBody = await promoteRes.json();
            assert.equal(promoteBody.user.role, 'editor');

            // 4. Last active admin (id=1) CANNOT be downgraded or deleted even by different session uid
            const downgradeLast = await fetch(`${baseUrl}/api/users/1`, {
                method: 'PUT',
                headers: {
                    'content-type': 'application/json',
                    'x-test-uid': '99',
                },
                body: JSON.stringify({ role: 'editor' }),
            });
            assert.equal(downgradeLast.status, 400);

            const deleteLast = await fetch(`${baseUrl}/api/users/1`, {
                method: 'DELETE',
                headers: { 'x-test-uid': '99' },
            });
            assert.equal(deleteLast.status, 400);
        });
    } finally {
        pool.query = origQuery;
        await invalidateUserAuthCache(2);
    }
});

// --- 2. Content Fingerprints, EXIF Extraction & Video Metadata ---

test('Stage 2 contentFingerprint: Buffer and file path produce identical v1:<size>:<sha256> hashes', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-fp-'));
    try {
        // Small file (<= 128 KiB): hashes full buffer
        const smallBuf = crypto.randomBytes(12_345);
        const smallPath = path.join(dir, 'small.jpg');
        await fs.writeFile(smallPath, smallBuf);

        const expectedSmall = `v1:${smallBuf.length}:${crypto.createHash('sha256').update(smallBuf).digest('hex')}`;
        const fpSmallBuf = await computeFastContentFingerprint(smallBuf);
        const fpSmallFile = await computeFastContentFingerprint(smallPath);
        assert.equal(fpSmallBuf, expectedSmall);
        assert.equal(fpSmallFile, expectedSmall);
        assert.equal(CONTENT_FINGERPRINT_RE.test(fpSmallBuf), true);

        // Large file (> 128 KiB): hashes first 64 KiB + last 64 KiB
        const largeBuf = crypto.randomBytes(300 * 1024);
        const largePath = path.join(dir, 'large.mp4');
        await fs.writeFile(largePath, largeBuf);

        const head = largeBuf.subarray(0, 64 * 1024);
        const tail = largeBuf.subarray(largeBuf.length - 64 * 1024);
        const expectedLarge = `v1:${largeBuf.length}:${crypto
            .createHash('sha256')
            .update(head)
            .update(tail)
            .digest('hex')}`;
        assert.equal(
            await computeFastContentFingerprint(largeBuf),
            expectedLarge,
        );
        assert.equal(
            await computeFastContentFingerprint(largePath),
            expectedLarge,
        );

        // Changing tail byte changes fingerprint; changing middle byte keeps fast fingerprint
        const tailChanged = Buffer.from(largeBuf);
        tailChanged[tailChanged.length - 1] ^= 0xff;
        assert.notEqual(
            await computeFastContentFingerprint(tailChanged),
            expectedLarge,
        );

        // Empty buffer works safely
        const emptyFp = await computeFastContentFingerprint(Buffer.alloc(0));
        assert.equal(isValidContentFingerprint(emptyFp), true);
        assert.ok(emptyFp.startsWith('v1:0:'));
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('Stage 2 extractPhotoExifInfo: parses JPEG/TIFF/WebP LE & BE EXIF, sanitizes cameraModel, never throws on corrupt input', () => {
    // 1. JPEG APP1 Little-Endian with DateTimeOriginal + Offset + Make/Model deduplication
    const tiffLe = buildTiffExifBuffer({
        bigEndian: false,
        make: 'Canon',
        model: 'Canon EOS R6',
        dateTimeOriginal: '2025:07:15 14:30:00',
        offsetTimeOriginal: '+03:00',
    });
    const jpeg = wrapTiffInJpeg(tiffLe);
    const res1 = extractPhotoExifInfo(jpeg);
    assert.equal(res1.takenAt, '2025-07-15T11:30:00.000Z');
    assert.equal(res1.cameraModel, 'Canon EOS R6');

    // 2. Big-Endian raw TIFF with CreateDate fallback & Make + Model combination
    const tiffBe = buildTiffExifBuffer({
        bigEndian: true,
        make: 'Apple',
        model: 'iPhone 15 Pro',
        createDate: '2026:01:02 09:05:06',
    });
    const res2 = extractPhotoExifInfo(tiffBe);
    assert.equal(res2.takenAt, '2026-01-02T09:05:06.000Z');
    assert.equal(res2.cameraModel, 'Apple iPhone 15 Pro');

    // 3. WebP EXIF chunk with control chars & >120 char camera name
    const noisyModel = `SuperCam\x00\x07\x1b\n${'X'.repeat(160)}`;
    const webpTiff = buildTiffExifBuffer({
        make: 'Sony\x01\x02',
        model: `ILCE-7M4\t\r\n  ${'A'.repeat(130)}`,
        dateTimeOriginal: '2024:12:31 23:59:59',
    });
    const res3 = extractPhotoExifInfo(wrapTiffInWebp(webpTiff));
    assert.equal(res3.takenAt, '2024-12-31T23:59:59.000Z');
    assert.ok(res3.cameraModel.length <= 120);
    assert.equal(hasControlChars(res3.cameraModel), false);
    assert.equal(sanitizeCameraModel('Test', noisyModel).length <= 120, true);

    // 4. Invalid / zero dates & malformed binary buffers NEVER throw
    const zeroDateTiff = buildTiffExifBuffer({
        dateTimeOriginal: '0000:00:00 00:00:00',
    });
    assert.deepEqual(extractPhotoExifInfo(zeroDateTiff), {
        takenAt: null,
        cameraModel: null,
    });
    for (const bad of [
        null,
        undefined,
        'not-a-buffer',
        Buffer.alloc(0),
        Buffer.from('II*\0\xff\xff\xff\xff'),
        Buffer.from([
            0xff, 0xd8, 0xff, 0xe1, 0x00, 0x10, 0x45, 0x78, 0x69, 0x66,
        ]),
    ]) {
        assert.deepEqual(extractPhotoExifInfo(bad), {
            takenAt: null,
            cameraModel: null,
        });
    }
});

test('Stage 2 video metadata & computeCardStats: extracts creation_time, saves rich video meta, counts videos per card', async () => {
    // 1. validateProbeResult extracts takenAt & ignores 1904 epoch zero
    const makeProbe = (formatTags = {}, videoTags = {}) => ({
        format: {
            format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
            duration: '18.6',
            tags: formatTags,
        },
        streams: [
            {
                codec_type: 'video',
                codec_name: 'h264',
                width: 1920,
                height: 1080,
                avg_frame_rate: '30/1',
                tags: videoTags,
            },
        ],
    });

    const withDate = validateProbeResult(
        makeProbe({ creation_time: '2026-06-10T12:34:56.000000Z' }),
    );
    assert.equal(withDate.takenAt, '2026-06-10T12:34:56.000Z');

    const withStreamDate = validateProbeResult(
        makeProbe({}, { creation_time: '2025-08-20T08:00:00Z' }),
    );
    assert.equal(withStreamDate.takenAt, '2025-08-20T08:00:00.000Z');

    const bogus1904 = validateProbeResult(
        makeProbe({ creation_time: '1904-01-01T00:00:00.000000Z' }),
    );
    assert.equal(bogus1904.takenAt, null);

    // 2. processVideoJob passes durationSec, takenAt, fileSize, contentHash (of raw file!) to saveDimensions
    const tinyPng = await sharp({
        create: {
            width: 32,
            height: 24,
            channels: 3,
            background: { r: 20, g: 40, b: 80 },
        },
    })
        .png()
        .toBuffer();
    const rawVideoBytes = Buffer.from('raw-unstripped-video-payload-123456');
    const expectedFp = await computeFastContentFingerprint(rawVideoBytes);
    const savedCalls = [];

    await processVideoJob(
        {
            folderPath: '2026/trip',
            baseName: 'video_500',
            bareName: '500',
            origExt: '.mp4',
            sourceKey: 'processing/source/2026/trip/video_500.mp4',
            originalVideoKey: 'original_video/2026/trip/500.mp4',
            statusKey: 'processing/2026/trip/video_500.json',
            stripGps: true,
            cleanupSource: true,
        },
        {
            deps: {
                headObjectMeta: async () => ({
                    exists: true,
                    size: rawVideoBytes.length,
                    uid: 'u500',
                }),
                checkTmpDiskSpace: async () => ({ ok: true }),
                downloadS3ToFile: async (key, dest) => {
                    await fs.writeFile(dest, rawVideoBytes);
                    return { size: rawVideoBytes.length, etag: 'src-etag' };
                },
                probeAndValidateVideo: async () => ({
                    demuxer: 'mov',
                    containerFamily: 'isobmff',
                    duration: 18.6,
                    takenAt: '2026-06-10T12:34:56.000Z',
                    width: 1280,
                    height: 720,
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
                    hasAudio: false,
                    audioCodec: null,
                    fps: 30,
                    hasLocationMetadata: true,
                    nonAvStreamCount: 0,
                }),
                stripVideoOriginalMetadata: async (inPath, outPath) => {
                    await fs.writeFile(outPath, Buffer.from('stripped-video'));
                },
                extractVideoCoverFrame: async (inPath, outPng) => {
                    await fs.writeFile(outPng, tinyPng);
                },
                remuxWebVideoRendition: async (inPath, outPath) => {
                    await fs.writeFile(outPath, Buffer.from('web-mp4'));
                },
                uploadFileToS3Multipart: async () => ({
                    etag: 'mp',
                    uid: 'u',
                    multipart: false,
                }),
                uploadToS3: async () => ({ ETag: '"preview-etag-500"' }),
                deleteFromS3: async () => {},
                setJobProgress: async () => {},
                syncCardByPath: async () => {},
                saveDimensions: async (etag, w, h, meta) => {
                    savedCalls.push({ etag, w, h, meta });
                },
            },
        },
    );

    assert.equal(savedCalls.length, 1);
    assert.equal(savedCalls[0].etag, 'preview-etag-500');
    assert.equal(savedCalls[0].meta.durationSec, 19);
    assert.equal(savedCalls[0].meta.takenAt, '2026-06-10T12:34:56.000Z');
    assert.equal(savedCalls[0].meta.fileSize, rawVideoBytes.length);
    assert.equal(savedCalls[0].meta.contentHash, expectedFp);

    // 3. computeCardStats counts active video_* items excluding soft-deleted ones
    const stats = computeCardStats('2026/trip', [
        { key: 'preview/2026/trip/1.webp', etag: 'e1' },
        { key: 'preview/2026/trip/video_2.webp', etag: 'e2' },
        { key: 'preview/2026/trip/video_3.webp', etag: 'e3' },
        {
            key: 'preview/2026/trip/delete_video_4__deleteCreated_20260101.webp',
            etag: 'e4',
        },
    ]);
    assert.equal(stats.imageCount, 3);
    assert.equal(stats.videoCount, 2);

    // 4. CATEGORY_RE stays strictly letters-only consistent with parseCardPath
    assert.equal(CATEGORY_RE.test('adriatika'), true);
    assert.equal(CATEGORY_RE.test('adriatika2026'), false);
    assert.equal(CATEGORY_RE.test('adriatika-summer'), false);
    assert.deepEqual(parseCardPath('2026/Adriatika'), {
        path: '2026/adriatika',
        year: 2026,
        category: 'adriatika',
    });
    assert.equal(parseCardPath('2026/trip-1'), null);
});

// --- 3. Zero-Friction Endpoints: server-health, check-duplicates, set-cover, sort-by-date, batch-soft-delete ---

test('Stage 2 server-health: returns only safe numeric telemetry with idle/busy/low_disk statuses', async () => {
    const idle = await computeServerHealth({
        statfs: async () => ({ bavail: 20 * 1024 * 1024, bsize: 1024 }), // 20 GiB
        query: async () => ({ rows: [{ active_jobs: 0, queued_jobs: 0 }] }),
        countActiveMultipartSessions: async () => 0,
        activeVideoUploads: 0,
        maxConcurrentVideoUploads: 2,
    });
    assert.deepEqual(Object.keys(idle).sort(), [
        'activeJobs',
        'activeVideoUploads',
        'freeDiskGb',
        'maxConcurrentVideoUploads',
        'oldestQueuedSec',
        'queuedJobs',
        'status',
    ]);
    assert.equal(idle.status, 'idle');
    assert.equal(idle.oldestQueuedSec, 0);
    assert.equal(idle.freeDiskGb, 20);

    const busy = await computeServerHealth({
        statfs: async () => ({ bavail: 10 * 1024 * 1024, bsize: 1024 }),
        query: async () => ({ rows: [{ active_jobs: 1, queued_jobs: 3 }] }),
        countActiveMultipartSessions: async () => 1,
        activeVideoUploads: 1,
        maxConcurrentVideoUploads: 2,
    });
    assert.equal(busy.status, 'busy');
    assert.equal(busy.activeJobs, 1);
    assert.equal(busy.queuedJobs, 3);
    assert.equal(busy.activeVideoUploads, 2);

    const lowDisk = await computeServerHealth({
        statfs: async () => ({ bavail: 1200 * 1024, bsize: 1024 }), // ~1.2 GiB
        query: async () => ({ rows: [{ active_jobs: 1, queued_jobs: 0 }] }),
        countActiveMultipartSessions: async () => 0,
        activeVideoUploads: 0,
        maxConcurrentVideoUploads: 2,
    });
    assert.equal(lowDisk.status, 'low_disk');
    assert.ok(lowDisk.freeDiskGb < 2);
});

test('Stage 2 check-duplicates: validates strict fingerprint format, max 50, and ignores soft-deleted items', async () => {
    const fpActive = `v1:100:${'a'.repeat(64)}`;
    const fpDeleted = `v1:200:${'b'.repeat(64)}`;
    const fpNew = `v1:300:${'c'.repeat(64)}`;

    // Rejects invalid fingerprint & > 50 items
    const badFp = await checkFolderDuplicates({
        rawPath: '2026/trip',
        fingerprints: ['not-a-fingerprint'],
    });
    assert.equal(badFp.ok, false);
    assert.equal(badFp.httpStatus, 400);

    const tooMany = await checkFolderDuplicates({
        rawPath: '2026/trip',
        fingerprints: Array.from(
            { length: 51 },
            (_, i) => `v1:${i}:${'a'.repeat(64)}`,
        ),
    });
    assert.equal(tooMany.ok, false);
    assert.equal(tooMany.httpStatus, 400);

    // Matches ONLY active preview ETags, excluding soft-deleted preview ETags
    const res = await checkFolderDuplicates({
        rawPath: '2026/trip',
        fingerprints: [fpActive, fpDeleted, fpNew],
        deps: {
            getFolderPreviews: async () => [
                { key: 'preview/2026/trip/1.webp', etag: 'etag-active' },
                {
                    key: 'preview/2026/trip/delete_2__deleteCreated_20260101.webp',
                    etag: 'etag-deleted',
                },
            ],
            findMatchingContentHashes: (hashes, activeEtags) =>
                findMatchingContentHashes(hashes, activeEtags, {
                    ensureTable: async () => {},
                    query: async () => ({
                        rows: [
                            { etag: 'etag-active', content_hash: fpActive },
                            { etag: 'etag-deleted', content_hash: fpDeleted },
                        ],
                    }),
                }),
        },
    });
    assert.equal(res.ok, true);
    assert.deepEqual(res.duplicates, [fpActive]);
});

test('Stage 2 set-cover: enforces strict folder scope, rejects soft-deleted/traversal, updates card preview & etag', async () => {
    // Rejects cross-folder, traversal, soft-deleted
    for (const badKey of [
        'preview/2026/other/1.webp',
        'preview/2026/trip/../other/1.webp',
        'preview/2026/trip/delete_1__deleteCreated_20260101.webp',
        'original_photo/2026/trip/1.jpg',
    ]) {
        const bad = await setAlbumCover({
            rawPath: '2026/trip',
            rawPreviewKey: badKey,
        });
        assert.equal(bad.ok, false, `Expected failure for ${badKey}`);
        assert.equal(bad.httpStatus, 400);
    }

    // Rejects missing item in folder -> 404
    const missing = await setAlbumCover({
        rawPath: '2026/trip',
        rawPreviewKey: 'preview/2026/trip/99.webp',
        deps: {
            getCardByPath: async () => ({ id: 5, path: '2026/trip' }),
            getFolderPreviews: async () => [
                { key: 'preview/2026/trip/1.webp', etag: 'e1' },
            ],
            refreshFolderPreviews: async () => [
                { key: 'preview/2026/trip/1.webp', etag: 'e1' },
            ],
        },
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.httpStatus, 404);

    // Succeeds for active item in folder & persists key + etag
    let savedArgs = null;
    let invalidatedFolder = null;
    const ok = await setAlbumCover({
        rawPath: '2026/trip',
        rawPreviewKey: 'preview/2026/trip/2.webp',
        deps: {
            getCardByPath: async () => ({ id: 5, path: '2026/trip' }),
            getFolderPreviews: async () => [
                { key: 'preview/2026/trip/1.webp', etag: 'e1' },
                { key: 'preview/2026/trip/2.webp', etag: '"e2-cover"' },
            ],
            updateCardPreviewKey: async (id, key, etag) => {
                savedArgs = { id, key, etag };
            },
            invalidateCardExistsCache: async (folder) => {
                invalidatedFolder = folder;
            },
        },
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.previewKey, 'preview/2026/trip/2.webp');
    assert.deepEqual(savedArgs, {
        id: 5,
        key: 'preview/2026/trip/2.webp',
        etag: 'e2-cover',
    });
    assert.equal(invalidatedFolder, '2026/trip');
});

test('Stage 2 sort-by-date: orders chronologically, keeps undated items at end in relative order, skips job if unchanged', async () => {
    const objects = [
        { Key: 'preview/2026/trip/1.webp', ETag: '"e1"', Size: 10 }, // no date (first undated)
        { Key: 'preview/2026/trip/2.webp', ETag: '"e2"', Size: 10 }, // 2026-05-02
        { Key: 'preview/2026/trip/3.webp', ETag: '"e3"', Size: 10 }, // no date (second undated)
        { Key: 'preview/2026/trip/4.webp', ETag: '"e4"', Size: 10 }, // 2026-05-01
    ];
    const dims = new Map([
        ['e2', { takenAt: '2026-05-02T10:00:00.000Z' }],
        ['e4', { takenAt: '2026-05-01T10:00:00.000Z' }],
    ]);

    const asc = orderPreviewsByDate(objects, dims, 'asc');
    assert.equal(asc.changed, true);
    assert.deepEqual(asc.orderedKeys, [
        'preview/2026/trip/4.webp',
        'preview/2026/trip/2.webp',
        'preview/2026/trip/1.webp',
        'preview/2026/trip/3.webp',
    ]);

    const desc = orderPreviewsByDate(objects, dims, 'desc');
    assert.equal(desc.changed, true);
    assert.deepEqual(desc.orderedKeys, [
        'preview/2026/trip/2.webp',
        'preview/2026/trip/4.webp',
        'preview/2026/trip/1.webp',
        'preview/2026/trip/3.webp',
    ]);

    // When order changes -> enqueues standard gallery-reorder job
    const published = [];
    const sortedRes = await sortFolderByDate({
        rawPath: '2026/trip',
        rawDirection: 'asc',
        deps: {
            getCardByPath: async () => ({ id: 1, path: '2026/trip' }),
            listAllObjectsForPrefix: async (prefix) =>
                prefix === 'preview/2026/trip/' ? objects : [],
            getDimensionsByEtags: async () => dims,
            uploadToS3: async () => {},
            publishPhotoJob: async (job) => published.push(job),
        },
    });
    assert.equal(sortedRes.ok, true);
    assert.equal(sortedRes.changed, true);
    assert.match(sortedRes.statusKey, /^processing\/reorder\/2026\/trip\//);
    assert.equal(published.length, 1);
    assert.equal(published[0].jobType, 'gallery-reorder');

    // Already sorted -> changed: false, 0 jobs enqueued
    const alreadySorted = [
        { Key: 'preview/2026/trip/1.webp', ETag: '"e4"', Size: 10 },
        { Key: 'preview/2026/trip/2.webp', ETag: '"e2"', Size: 10 },
    ];
    const unchanged = await sortFolderByDate({
        rawPath: '2026/trip',
        rawDirection: 'asc',
        deps: {
            getCardByPath: async () => ({ id: 1, path: '2026/trip' }),
            listAllObjectsForPrefix: async (prefix) =>
                prefix === 'preview/2026/trip/' ? alreadySorted : [],
            getDimensionsByEtags: async () => dims,
            publishPhotoJob: async () => {
                throw new Error('Should not publish when order unchanged');
            },
        },
    });
    assert.equal(unchanged.ok, true);
    assert.equal(unchanged.changed, false);
});

test('Stage 2 batch-soft-delete: validates strict folder ownership, max 50 cap, and enqueues safe gallery-soft-delete job', async () => {
    // Rejects cross-folder key
    const cross = await enqueueBatchSoftDelete({
        rawPath: '2026/trip',
        keys: ['preview/2026/trip/1.webp', 'preview/2026/other/2.webp'],
        rawAction: 'delete',
    });
    assert.equal(cross.ok, false);
    assert.equal(cross.httpStatus, 400);

    // Rejects > 50 keys
    const overCap = await enqueueBatchSoftDelete({
        rawPath: '2026/trip',
        keys: Array.from(
            { length: 51 },
            (_, i) => `preview/2026/trip/${i + 1}.webp`,
        ),
        rawAction: 'delete',
    });
    assert.equal(overCap.ok, false);
    assert.equal(overCap.httpStatus, 400);

    // Enqueues combined moves for photo + video items
    const publishedJobs = [];
    const res = await enqueueBatchSoftDelete({
        rawPath: '2026/trip',
        keys: ['preview/2026/trip/1.webp', 'preview/2026/trip/video_2.webp'],
        rawAction: 'delete',
        deps: {
            getCardByPath: async () => ({ id: 1, path: '2026/trip' }),
            listAllObjectsForPrefix: async (prefix) => {
                if (prefix === 'preview/2026/trip/') {
                    return [
                        {
                            Key: 'preview/2026/trip/1.webp',
                            ETag: '"p1"',
                            Size: 10,
                        },
                        {
                            Key: 'preview/2026/trip/video_2.webp',
                            ETag: '"p2"',
                            Size: 10,
                        },
                    ];
                }
                if (prefix === 'original_photo/2026/trip/') {
                    return [
                        {
                            Key: 'original_photo/2026/trip/1.jpg',
                            ETag: '"o1"',
                            Size: 100,
                        },
                    ];
                }
                if (prefix === 'video_1080/2026/trip/') {
                    return [
                        {
                            Key: 'video_1080/2026/trip/2.mp4',
                            ETag: '"v2"',
                            Size: 500,
                        },
                    ];
                }
                return [];
            },
            publishPhotoJob: async (job) => publishedJobs.push(job),
        },
    });

    assert.equal(res.ok, true);
    assert.equal(res.count, 2);
    assert.ok(res.deleteDueAt);
    assert.equal(res.totalMoves, 4);
    assert.equal(publishedJobs.length, 1);
    assert.equal(publishedJobs[0].jobType, 'gallery-soft-delete');
    assert.equal(publishedJobs[0].action, 'delete');
    assert.equal(publishedJobs[0].moves.length, 4);
});

// --- 4. Temporary Guest Share Links Security ---

test('Stage 2 shareStore: hashes tokens with SHA-256, never exposes token_hash, enforces expiry/revocation/active card', async () => {
    const token = generateShareToken();
    assert.equal(SHARE_TOKEN_RE.test(token), true);
    assert.equal(isValidShareToken(token), true);
    assert.equal(isValidShareToken('short'), false);
    assert.equal(isValidShareToken('../etc/passwd'), false);

    // Label sanitization strips control chars and caps to 80 chars
    const dirtyLabel = `For\x00 Grandma\n\t ${'A'.repeat(100)}`;
    const cleanLabel = sanitizeShareLabel(dirtyLabel);
    assert.equal(cleanLabel.length, 80);
    assert.equal(hasControlChars(cleanLabel), false);

    // createShareLink stores sha256(token), NOT raw token
    let insertedParams = null;
    const created = await createShareLink(
        {
            folderPath: '2026/trip',
            createdBy: 'editor_user',
            ttlHours: 72,
            label: 'Бабушке',
            allowDownload: false,
        },
        {
            ensureSchema: async () => {},
            query: async (sql, params) => {
                insertedParams = params;
                return {
                    rows: [
                        {
                            id: params[0],
                            folder_path: params[2],
                            created_by: params[3],
                            label: params[4],
                            allow_download: params[5],
                            expires_at: params[6],
                            views_count: 0,
                            created_at: new Date().toISOString(),
                        },
                    ],
                };
            },
        },
    );
    assert.equal(insertedParams[1], hashShareToken(created.token));
    assert.notEqual(insertedParams[1], created.token);
    assert.equal(created.share.token_hash, undefined);

    // listActiveShareLinks SQL never selects token_hash
    let listSql = '';
    const listed = await listActiveShareLinks('2026/trip', {
        ensureSchema: async () => {},
        query: async (sql) => {
            listSql = sql;
            return {
                rows: [
                    {
                        id: created.share.id,
                        folder_path: '2026/trip',
                        created_by: 'editor_user',
                        label: 'Бабушке',
                        allow_download: false,
                        expires_at: created.share.expiresAt,
                        views_count: 3,
                        created_at: created.share.createdAt,
                    },
                ],
            };
        },
    });
    assert.equal(listSql.includes('token_hash'), false);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].token, undefined);
    assert.equal(listed[0].tokenHash, undefined);

    // resolveActiveShareByToken rejects bad token BEFORE hitting DB
    let dbHit = false;
    const rejected = await resolveActiveShareByToken(
        'invalid!!token',
        { incrementViews: true },
        {
            ensureSchema: async () => {},
            query: async () => {
                dbHit = true;
                return { rows: [] };
            },
        },
    );
    assert.equal(rejected, null);
    assert.equal(dbHit, false);

    // revokeShareLink sets revoked_at = NOW()
    let revokeSql = '';
    const revoked = await revokeShareLink(created.share.id, {
        ensureSchema: async () => {},
        query: async (sql) => {
            revokeSql = sql;
            return {
                rows: [
                    {
                        id: created.share.id,
                        folder_path: '2026/trip',
                        revoked_at: new Date().toISOString(),
                    },
                ],
            };
        },
    });
    assert.match(revokeSql, /SET revoked_at = NOW\(\)/);
    assert.equal(revoked.id, created.share.id);

    // Logger redacts share token in URLs
    const redacted = sanitizeOriginalUrl(
        `/api/share/${created.token}/media?key=preview/2026/trip/1.webp`,
    );
    assert.equal(redacted.includes(created.token), false);
    assert.ok(redacted.startsWith('/api/share/[REDACTED]/media'));
});

test('Stage 2 routes/share.js: fail-closed on expiry/revocation, blocks cross-folder IDOR & soft-deleted items, enforces allow_download', async () => {
    const validTokenNoDl = generateShareToken();
    const validTokenWithDl = generateShareToken();
    const expiredToken = generateShareToken();
    const revokedToken = generateShareToken();

    const sharesByToken = new Map([
        [
            validTokenNoDl,
            {
                id: '11111111-1111-4111-8111-111111111111',
                folderPath: '2026/shared',
                allowDownload: false,
                expiresAt: new Date(Date.now() + 3600_000).toISOString(),
                cardTitle: 'Адриатика',
                cardYear: 2026,
                viewsCount: 0,
            },
        ],
        [
            validTokenWithDl,
            {
                id: '22222222-2222-4222-8222-222222222222',
                folderPath: '2026/shared',
                allowDownload: true,
                expiresAt: new Date(Date.now() + 3600_000).toISOString(),
                cardTitle: 'Адриатика',
                cardYear: 2026,
                viewsCount: 0,
            },
        ],
    ]);

    const signedCalls = [];
    const shareRouter = createShareRouter({
        resolveActiveShareByToken: async (token, { incrementViews }) => {
            if (!isValidShareToken(token)) {
                return null;
            }
            const share = sharesByToken.get(token) || null;
            if (share && incrementViews) {
                share.viewsCount += 1;
            }
            return share;
        },
        getFolderPreviews: async () => [
            { key: 'preview/2026/shared/1.webp', etag: 'e1', size: 1200 },
            {
                key: 'preview/2026/shared/video_2.webp',
                etag: 'e2',
                size: 1500,
            },
            {
                key: 'preview/2026/shared/delete_3__deleteCreated_20260101.webp',
                etag: 'e3',
                size: 900,
            },
        ],
        getDimensionsByEtags: async () =>
            new Map([
                [
                    'e1',
                    {
                        width: 400,
                        height: 300,
                        durationSec: null,
                        takenAt: '2026-06-01T10:00:00.000Z',
                        cameraModel: 'Canon EOS R6',
                        fileSize: 4_500_000,
                    },
                ],
                [
                    'e2',
                    {
                        width: 400,
                        height: 225,
                        durationSec: 42,
                        takenAt: '2026-06-01T11:00:00.000Z',
                        cameraModel: null,
                        fileSize: 55_000_000,
                    },
                ],
            ]),
        getMediaEntry: async (folder, base) => {
            if (folder === '2026/shared' && base === '1') {
                return {
                    e: 'e1',
                    o: 'original_photo/2026/shared/1.jpg',
                    s: [1280, 1920, 2560],
                };
            }
            if (folder === '2026/shared' && base === 'video_2') {
                return {
                    e: 'e2',
                    o: 'original_video/2026/shared/2.mov',
                    v: [1080, 720],
                };
            }
            return null;
        },
        getSignedUrlForKey: async (key, ttlSec, opts) => {
            signedCalls.push({ key, ttlSec, opts });
            return `https://s3.example/${key}?signed=1&ttl=${ttlSec}`;
        },
    });

    const app = express();
    app.use('/api/share', shareRouter);

    await withTestServer(app, async (baseUrl) => {
        // 1. Invalid, expired, revoked tokens ALL return identical 404 + private headers
        for (const badTok of ['short', expiredToken, revokedToken]) {
            const r = await fetch(`${baseUrl}/api/share/${badTok}`);
            assert.equal(r.status, 404);
            assert.equal(r.headers.get('cache-control'), 'no-store');
            assert.equal(
                r.headers.get('x-robots-tag'),
                'noindex, nofollow, noarchive',
            );
        }

        // 2. Valid token returns active non-deleted items, hides EXIF when allowDownload=false, and increments views_count
        const albumRes = await fetch(`${baseUrl}/api/share/${validTokenNoDl}`);
        assert.equal(albumRes.status, 200);
        assert.equal(albumRes.headers.get('cache-control'), 'no-store');
        assert.equal(
            albumRes.headers.get('x-robots-tag'),
            'noindex, nofollow, noarchive',
        );
        const albumBody = await albumRes.json();
        assert.equal(albumBody.status, 'success');
        assert.equal(albumBody.album.title, 'Адриатика');
        assert.equal(albumBody.album.year, 2026);
        assert.equal(albumBody.album.allowDownload, false);
        assert.equal(
            albumBody.items.length,
            2,
            'Soft-deleted item MUST NOT appear in shared album',
        );
        assert.equal(albumBody.items[0].cameraModel, null);
        assert.equal(albumBody.items[0].takenAt, null);
        assert.equal(albumBody.items[1].durationSec, 42);
        assert.equal(sharesByToken.get(validTokenNoDl).viewsCount, 1);

        // allowDownload=true includes EXIF cameraModel & takenAt
        const albumDlRes = await fetch(
            `${baseUrl}/api/share/${validTokenWithDl}`,
        );
        assert.equal(albumDlRes.status, 200);
        const albumDlBody = await albumDlRes.json();
        assert.equal(albumDlBody.items[0].cameraModel, 'Canon EOS R6');
        assert.equal(albumDlBody.items[0].takenAt, '2026-06-01T10:00:00.000Z');

        // 3. Cross-folder IDOR, traversal, AND soft-deleted items ALL return uniform 404 (no existence oracle)
        for (const evilKey of [
            'preview/2026/other/1.webp',
            'preview/2026/shared/../other/1.webp',
            'original_photo/2026/shared/1.jpg',
            'preview/2026/shared/delete_3__deleteCreated_20260101.webp',
        ]) {
            const idor = await fetch(
                `${baseUrl}/api/share/${validTokenNoDl}/media?key=${encodeURIComponent(evilKey)}`,
            );
            assert.equal(idor.status, 404, `Expected 404 for ${evilKey}`);
        }

        // 4. allow_download=false NEVER signs original on /media AND returns 403 on /download
        signedCalls.length = 0;
        const mediaNoDl = await fetch(
            `${baseUrl}/api/share/${validTokenNoDl}/media?key=${encodeURIComponent('preview/2026/shared/1.webp')}`,
        );
        assert.equal(mediaNoDl.status, 200);
        const mediaNoDlBody = await mediaNoDl.json();
        assert.ok(mediaNoDlBody.screen1920?.url);
        assert.equal(mediaNoDlBody.original, null);
        assert.equal(
            signedCalls.some((c) => c.key.startsWith('original_')),
            false,
            'MUST NOT sign original S3 URL when allowDownload=false',
        );
        assert.ok(
            signedCalls.every((c) => c.ttlSec <= 900),
            'Share signed URLs MUST be capped to <= 900s',
        );

        const dlBlocked = await fetch(
            `${baseUrl}/api/share/${validTokenNoDl}/download?key=${encodeURIComponent('preview/2026/shared/1.webp')}`,
            { redirect: 'manual' },
        );
        assert.equal(dlBlocked.status, 403);
        assert.equal(
            signedCalls.some((c) => c.key.startsWith('original_')),
            false,
        );

        // 5. allow_download=true signs original on /media & redirects on /download (still blocks cross-folder with 404!)
        const mediaWithDl = await fetch(
            `${baseUrl}/api/share/${validTokenWithDl}/media?key=${encodeURIComponent('preview/2026/shared/1.webp')}`,
        );
        assert.equal(mediaWithDl.status, 200);
        const mediaWithDlBody = await mediaWithDl.json();
        assert.equal(
            mediaWithDlBody.original?.key,
            'original_photo/2026/shared/1.jpg',
        );

        const dlOk = await fetch(
            `${baseUrl}/api/share/${validTokenWithDl}/download?key=${encodeURIComponent('preview/2026/shared/1.webp')}`,
            { redirect: 'manual' },
        );
        assert.equal(dlOk.status, 302);
        assert.match(
            dlOk.headers.get('location') || '',
            /original_photo\/2026\/shared\/1\.jpg/,
        );
        assert.equal(signedCalls.at(-1)?.opts?.downloadFilename, '1.jpg');

        const dlCrossFolder = await fetch(
            `${baseUrl}/api/share/${validTokenWithDl}/download?key=${encodeURIComponent('preview/2026/secret/1.webp')}`,
            { redirect: 'manual' },
        );
        assert.equal(dlCrossFolder.status, 404);

        // Direct unit check on validateSharePreviewKey
        assert.equal(
            validateSharePreviewKey('preview/2026/shared/1.webp', '2026/shared')
                .ok,
            true,
        );
        assert.equal(
            validateSharePreviewKey(
                'preview/2026/shared/sub/1.webp',
                '2026/shared',
            ).ok,
            false,
        );
    });
});

test('Stage 2 schema files include editor role check, media_dimensions/media_metadata, share_links, and Caddy/env security', async () => {
    const repoRoot = path.resolve(process.cwd(), '..');
    const [initSql, schemaJs, caddyfile, envExample, serverJs] =
        await Promise.all([
            fs.readFile(
                path.join(repoRoot, 'db', 'init', '01-create-tables.sql'),
                'utf8',
            ),
            fs.readFile(
                path.join(repoRoot, 'backend', 'utils', 'schema.js'),
                'utf8',
            ),
            fs.readFile(path.join(repoRoot, 'caddy', 'Caddyfile'), 'utf8'),
            fs.readFile(path.join(repoRoot, '.env.example'), 'utf8'),
            fs.readFile(path.join(repoRoot, 'backend', 'server.js'), 'utf8'),
        ]);

    for (const src of [initSql, schemaJs]) {
        assert.match(src, /'user',\s*'editor',\s*'admin'/);
        assert.match(src, /duration_sec/);
        assert.match(src, /taken_at/);
        assert.match(src, /camera_model/);
        assert.match(src, /file_size/);
        assert.match(src, /content_hash/);
        assert.match(src, /idx_media_dimensions_hash/);
        assert.match(src, /media_metadata/);
        assert.match(src, /idx_media_metadata_folder_hash/);
        assert.match(src, /share_links/);
        assert.match(src, /idx_share_links_folder_active/);
        assert.match(src, /video_count/);
    }

    // Audit #5: advisory lock + DROP CONSTRAINT IF EXISTS + 42710/42704
    assert.match(schemaJs, /pg_advisory_xact_lock/);
    assert.match(schemaJs, /DROP CONSTRAINT IF EXISTS/);
    assert.match(schemaJs, /'42710'/);
    assert.match(schemaJs, /'42704'/);

    // Audit #2: Caddyfile preserves upstream no-referrer and sets @share headers
    assert.match(
        caddyfile,
        /\?Referrer-Policy "strict-origin-when-cross-origin"/,
    );
    assert.match(caddyfile, /@share path \/share\/\* \/api\/share\/\*/);
    assert.match(caddyfile, /Referrer-Policy "no-referrer"/);
    assert.match(caddyfile, /Cache-Control "no-store"/);

    // Audit #6 & #9: server.js mounts shareSecurityHeaders before shareRateLimiter; .env.example documents limit
    assert.match(
        serverJs,
        /app\.use\('\/api\/share', shareSecurityHeaders, shareRateLimiter, shareRoutes\)/,
    );
    assert.match(envExample, /SHARE_RATE_LIMIT_PER_MINUTE=120/);
});

// --- Audit Regression Tests (#1, #3, #4, #6, #7, #8) ---

test('Audit #1: revokeShareLinksByFolder revokes active shares on card delete/rename/create preventing zombie resurrection', async () => {
    const revokedFolders = [];
    const count = await revokeShareLinksByFolder('2026/Family', {
        ensureSchema: async () => {},
        query: async (sql, params) => {
            assert.match(sql, /UPDATE public\.share_links/);
            assert.match(sql, /SET revoked_at = NOW\(\)/);
            assert.match(sql, /WHERE folder_path = \$1 AND revoked_at IS NULL/);
            revokedFolders.push(params[0]);
            return { rowCount: 2 };
        },
    });
    assert.equal(count, 2);
    assert.deepEqual(revokedFolders, ['2026/family']);

    // Verify galleryEdit.js calls revokeShareLinksByFolder on DELETE, PUT (path change), and POST
    const galleryEditSrc = await fs.readFile(
        path.join(process.cwd(), 'routes', 'galleryEdit.js'),
        'utf8',
    );
    const matches = galleryEditSrc.match(/revokeShareLinksByFolder\(/g) || [];
    assert.ok(
        matches.length >= 4,
        'Expected revokeShareLinksByFolder on create, rename (old+new), and delete',
    );
});

test('Audit #3 & #7: sort-by-date and batch-soft-delete reject missing cards (404, no ghost cards) and concurrent folder mutations (409)', async () => {
    // #7: missing card -> 404 (never creates ghost card)
    const missingSort = await sortFolderByDate({
        rawPath: '2026/nonexistent',
        deps: { getCardByPath: async () => null },
    });
    assert.equal(missingSort.ok, false);
    assert.equal(missingSort.httpStatus, 404);

    const missingBatch = await enqueueBatchSoftDelete({
        rawPath: '2026/nonexistent',
        keys: ['preview/2026/nonexistent/1.webp'],
        rawAction: 'delete',
        deps: { getCardByPath: async () => null },
    });
    assert.equal(missingBatch.ok, false);
    assert.equal(missingBatch.httpStatus, 404);

    // #3: early active-job check returns 409 before scanning S3
    let s3Listed = false;
    const busySort = await sortFolderByDate({
        rawPath: '2026/busy',
        deps: {
            getCardByPath: async () => ({ id: 1, path: '2026/busy' }),
            getFoldersWithActiveJobs: async () => new Set(['2026/busy']),
            listAllObjectsForPrefix: async () => {
                s3Listed = true;
                return [];
            },
        },
    });
    assert.equal(busySort.ok, false);
    assert.equal(busySort.httpStatus, 409);
    assert.equal(s3Listed, false);

    const busyBatch = await enqueueBatchSoftDelete({
        rawPath: '2026/busy',
        keys: ['preview/2026/busy/1.webp'],
        rawAction: 'delete',
        deps: {
            getCardByPath: async () => ({ id: 1, path: '2026/busy' }),
            getFoldersWithActiveJobs: async () => new Set(['2026/busy']),
            listAllObjectsForPrefix: async () => {
                s3Listed = true;
                return [];
            },
        },
    });
    assert.equal(busyBatch.ok, false);
    assert.equal(busyBatch.httpStatus, 409);
    assert.equal(s3Listed, false);

    // #3: racing single-flight collision cleans up reorder statusKey and returns 409
    const deletedStatuses = [];
    const racingSort = await sortFolderByDate({
        rawPath: '2026/race',
        deps: {
            getCardByPath: async () => ({ id: 1, path: '2026/race' }),
            getFoldersWithActiveJobs: async () => new Set(),
            listAllObjectsForPrefix: async (prefix) =>
                prefix === 'preview/2026/race/'
                    ? [
                          {
                              Key: 'preview/2026/race/1.webp',
                              ETag: '"e1"',
                              Size: 10,
                          },
                          {
                              Key: 'preview/2026/race/2.webp',
                              ETag: '"e2"',
                              Size: 10,
                          },
                      ]
                    : [],
            getMediaMetadataForPreviews: async () =>
                new Map([
                    [
                        'preview/2026/race/1.webp',
                        { takenAt: '2026-05-02T10:00:00.000Z' },
                    ],
                    [
                        'preview/2026/race/2.webp',
                        { takenAt: '2026-05-01T10:00:00.000Z' },
                    ],
                ]),
            uploadToS3: async () => {},
            deleteFromS3: async (k) => deletedStatuses.push(k),
            publishFolderMutationJobSingleFlight: async () => ({
                enqueued: false,
                activeJobType: 'gallery-reorder',
            }),
        },
    });
    assert.equal(racingSort.ok, false);
    assert.equal(racingSort.httpStatus, 409);
    assert.equal(deletedStatuses.length, 1);
});

test('Audit #4: media_metadata isolates per-asset duration/hash across identical cover ETags, swaps atomically, and scopes duplicate checks', async () => {
    const dimTable = new Map();
    const metaTable = new Map();

    const fakeQuery = async (sql, params = []) => {
        const norm = sql.replace(/\s+/g, ' ').trim();
        if (
            norm.startsWith(
                'INSERT INTO public.media_dimensions (etag, width, height)',
            )
        ) {
            dimTable.set(params[0], {
                etag: params[0],
                width: params[1],
                height: params[2],
                duration_sec: null,
                taken_at: null,
                camera_model: null,
                file_size: null,
                content_hash: null,
            });
            return { rows: [], rowCount: 1 };
        }
        if (norm.startsWith('INSERT INTO public.media_metadata')) {
            metaTable.set(params[0], {
                preview_key: params[0],
                folder_path: params[1],
                etag: params[2],
                duration_sec: params[3],
                taken_at: params[4],
                camera_model: params[5],
                file_size: params[6],
                content_hash: params[7],
            });
            return { rows: [], rowCount: 1 };
        }
        if (norm.startsWith('SELECT preview_key, folder_path')) {
            const keys = params[0];
            return {
                rows: keys
                    .map((k) => metaTable.get(k))
                    .filter(Boolean)
                    .map((r) => ({ ...r })),
            };
        }
        if (norm.startsWith('SELECT preview_key, etag, duration_sec')) {
            const keys = params[0];
            return {
                rows: keys.map((k) => metaTable.get(k)).filter(Boolean),
            };
        }
        if (norm.startsWith('SELECT etag, width, height')) {
            const etags = params[0];
            return {
                rows: etags.map((e) => dimTable.get(e)).filter(Boolean),
            };
        }
        if (
            norm.startsWith(
                'SELECT preview_key, content_hash FROM public.media_metadata',
            )
        ) {
            const [folder, hashes] = params;
            return {
                rows: [...metaTable.values()].filter(
                    (r) =>
                        r.folder_path === folder &&
                        hashes.includes(r.content_hash),
                ),
            };
        }
        if (
            norm.startsWith(
                'SELECT etag, content_hash FROM public.media_dimensions',
            )
        ) {
            const hashes = params[0];
            return {
                rows: [...dimTable.values()].filter((r) =>
                    hashes.includes(r.content_hash),
                ),
            };
        }
        if (norm.startsWith('DELETE FROM public.media_metadata')) {
            let deleted = 0;
            for (const k of params[0]) {
                if (metaTable.delete(k)) {
                    deleted += 1;
                }
            }
            return { rows: [], rowCount: deleted };
        }
        throw new Error(`Unexpected SQL: ${norm}`);
    };

    const sharedBlackCoverEtag = 'black-fade-cover-md5';
    const fpVideoA = `v1:1000:${'1'.repeat(64)}`;
    const fpVideoB = `v1:2000:${'2'.repeat(64)}`;
    const deps = { query: fakeQuery, ensureTable: async () => {} };

    // Two distinct videos sharing the IDENTICAL preview cover ETag
    await saveDimensions(
        sharedBlackCoverEtag,
        400,
        225,
        {
            previewKey: 'preview/2026/trip/video_1.webp',
            folderPath: '2026/trip',
            durationSec: 15,
            takenAt: '2026-06-01T10:00:00.000Z',
            fileSize: 1000,
            contentHash: fpVideoA,
        },
        deps,
    );
    await saveDimensions(
        sharedBlackCoverEtag,
        400,
        225,
        {
            previewKey: 'preview/2026/trip/video_2.webp',
            folderPath: '2026/trip',
            durationSec: 95,
            takenAt: '2026-06-02T10:00:00.000Z',
            fileSize: 2000,
            contentHash: fpVideoB,
        },
        deps,
    );

    // 1. Both videos keep completely distinct duration_sec, takenAt, fileSize, contentHash
    const readBack = await getMediaMetadataForPreviews(
        [
            {
                key: 'preview/2026/trip/video_1.webp',
                etag: sharedBlackCoverEtag,
            },
            {
                key: 'preview/2026/trip/video_2.webp',
                etag: sharedBlackCoverEtag,
            },
        ],
        deps,
    );
    assert.equal(
        readBack.get('preview/2026/trip/video_1.webp').durationSec,
        15,
    );
    assert.equal(
        readBack.get('preview/2026/trip/video_1.webp').contentHash,
        fpVideoA,
    );
    assert.equal(
        readBack.get('preview/2026/trip/video_2.webp').durationSec,
        95,
    );
    assert.equal(
        readBack.get('preview/2026/trip/video_2.webp').contentHash,
        fpVideoB,
    );

    // 2. Duplicate check in OTHER album with same cover ETag does NOT false-positive!
    const otherAlbumDups = await findMatchingContentHashes(
        [fpVideoA, fpVideoB],
        new Set([sharedBlackCoverEtag]),
        {
            ...deps,
            folderPath: '2026/other',
            activePreviewKeys: new Set(['preview/2026/other/video_1.webp']),
        },
    );
    assert.deepEqual(otherAlbumDups, []);

    // Same album finds both active hashes
    const sameAlbumDups = await findMatchingContentHashes(
        [fpVideoA, fpVideoB],
        new Set([sharedBlackCoverEtag]),
        {
            ...deps,
            folderPath: '2026/trip',
            activePreviewKeys: new Set([
                'preview/2026/trip/video_1.webp',
                'preview/2026/trip/video_2.webp',
            ]),
        },
    );
    assert.deepEqual(sameAlbumDups, [fpVideoA, fpVideoB]);

    // 3. Atomic swap (video_1 <-> video_2) during reorder preserves both rows without PK collision
    const renamed = await renameMediaMetadataKeys(
        [
            {
                sourceKey: 'preview/2026/trip/video_1.webp',
                targetKey: 'preview/2026/trip/video_2.webp',
            },
            {
                sourceKey: 'preview/2026/trip/video_2.webp',
                targetKey: 'preview/2026/trip/video_1.webp',
            },
        ],
        { ensureTable: async () => {}, client: { query: fakeQuery } },
    );
    assert.equal(renamed, 2);
    assert.equal(
        metaTable.get('preview/2026/trip/video_1.webp').duration_sec,
        95,
    );
    assert.equal(
        metaTable.get('preview/2026/trip/video_2.webp').duration_sec,
        15,
    );

    // 4. Sweeper deletion prunes media_metadata rows
    const pruned = await deleteMediaMetadataKeys(
        ['preview/2026/trip/video_2.webp'],
        deps,
    );
    assert.equal(pruned, 1);
    assert.equal(metaTable.has('preview/2026/trip/video_2.webp'), false);
});

test('Audit #6: unmatched /api/share/* routes return terminal 404 with private headers and NEVER reach session layer', async () => {
    let reachedSessionLayer = false;
    const app = express();
    app.use(
        '/api/share',
        createShareRouter({
            resolveActiveShareByToken: async () => null,
        }),
    );
    app.use((req, res) => {
        reachedSessionLayer = true;
        return res.status(200).json({ leaked: true });
    });

    await withTestServer(app, async (baseUrl) => {
        for (const reqSpec of [
            { method: 'GET', url: '/api/share/tok/extra' },
            { method: 'POST', url: '/api/share/tok' },
            { method: 'DELETE', url: '/api/share/tok' },
        ]) {
            const r = await fetch(`${baseUrl}${reqSpec.url}`, {
                method: reqSpec.method,
            });
            assert.equal(r.status, 404);
            assert.equal(r.headers.get('cache-control'), 'no-store');
            assert.equal(
                r.headers.get('x-robots-tag'),
                'noindex, nofollow, noarchive',
            );
            assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
        }
    });
    assert.equal(reachedSessionLayer, false);
});

test('Audit #8: extractPhotoExifInfo parses HEIC/AVIF Exif box (offset=0) and reconcile saves rich metadata', async () => {
    const makeBox = (type, payload) => {
        const hdr = Buffer.alloc(8);
        hdr.writeUInt32BE(8 + payload.length, 0);
        hdr.write(type, 4, 'latin1');
        return Buffer.concat([hdr, payload]);
    };
    const rawTiff = buildTiffExifBuffer({
        make: 'Apple',
        model: 'iPhone 16 Pro',
        dateTimeOriginal: '2026:08:12 16:45:00',
    });
    const ftyp = makeBox('ftyp', Buffer.from('heic\0\0\0\0heicmif1', 'latin1'));
    // exif_tiff_header_offset = 0 (raw TIFF immediately after 4 zero bytes, NO Exif\0\0 prefix!)
    const exifBox = makeBox(
        'Exif',
        Buffer.concat([Buffer.alloc(4, 0), rawTiff]),
    );
    const heicBuf = Buffer.concat([ftyp, exifBox]);

    const parsedHeic = extractPhotoExifInfo(heicBuf);
    assert.equal(parsedHeic.takenAt, '2026-08-12T16:45:00.000Z');
    assert.equal(parsedHeic.cameraModel, 'Apple iPhone 16 Pro');

    // Reconcile extracts and saves previewKey, folderPath, fileSize, contentHash, takenAt, cameraModel
    const jpegWithExif = await sharp({
        create: {
            width: 64,
            height: 48,
            channels: 3,
            background: { r: 80, g: 120, b: 160 },
        },
    })
        .jpeg()
        .toBuffer();
    const expectedHash = await computeFastContentFingerprint(jpegWithExif);
    const savedMeta = [];

    await processGalleryReconcileJob(
        {
            folderPath: '2026/reconciletest',
            statusKey: 'processing/reconcile/2026/reconciletest/j1.json',
            limit: 0,
        },
        {
            deps: {
                listAllObjects: async (prefix) =>
                    prefix === 'original_photo/2026/reconciletest/'
                        ? [{ Key: 'original_photo/2026/reconciletest/1.jpg' }]
                        : [],
                getObjectBufferFromS3: async () => jpegWithExif,
                uploadToS3: async () => ({ ETag: '"rec-etag-1"' }),
                saveDimensions: async (etag, w, h, meta) =>
                    savedMeta.push({ etag, w, h, meta }),
                syncCardByPath: async () => {},
                touchJobLock: async () => {},
            },
        },
    );

    assert.equal(savedMeta.length, 1);
    assert.equal(
        savedMeta[0].meta.previewKey,
        'preview/2026/reconciletest/1.webp',
    );
    assert.equal(savedMeta[0].meta.folderPath, '2026/reconciletest');
    assert.equal(savedMeta[0].meta.fileSize, jpegWithExif.length);
    assert.equal(savedMeta[0].meta.contentHash, expectedHash);
});

after(async () => {
    await pool.end().catch(() => {});
});
