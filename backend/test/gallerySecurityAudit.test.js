import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import express from 'express';
import pool from '../db.js';
import s3Default, {
    DERIVED_CACHE_CONTROL,
    SINGLE_COPY_MAX_BYTES,
    buildAttachmentContentDisposition,
    completeS3,
    copyObjectInS3,
    getObjectBufferFromS3,
    streamS3,
} from '../utils/s3Client.js';
import {
    addPreviewKey,
    clearMediaIndex,
    clearPreviewCache,
    closeRedisClient,
    getMediaIndexEntry,
    getMediaIndexGeneration,
    getPreviewCache,
    getPreviewCacheGeneration,
    getUserAuthCache,
    invalidateUserAuthCache,
    setMediaIndex,
    setPreviewCache,
    setUserAuthCache,
} from '../utils/s3Cache.js';
import { parseCardPath } from '../utils/cardsStore.js';
import { computeCardStats, syncCardByPath } from '../utils/galleryCardSync.js';
import { parseSoftDeleteBase } from '../utils/deletionMarker.js';
import { sortByNumericFilename } from '../utils/filename.js';
import { extractPhotoExifInfo } from '../utils/contentFingerprint.js';
import { createGalleryRouter } from '../routes/gallery.js';
import { createShareRouter } from '../routes/share.js';
import {
    DiskSpaceLimitError,
    MagicBytesValidationError,
    acquireMultipartPartSlot,
    buildNarrowPrefixesForGroupBase,
    checkFolderDuplicates,
    completeMultipartSession,
    createBoundedDiskStorage,
    enqueueGalleryReorderPlan,
    handleMediaUploadRequest,
    handleUploadError,
    isValidAlbumPreviewKeyForFolder,
    isValidReorderStatusKey,
    notifyPart1Validation,
    preUploadGuard,
    resolveMoveUid,
    sanitizeUploadErrorMessage,
    sanitizeUploadFilename,
    validatePhotoMagicBuffer,
    waitForPart1Validation,
} from '../routes/galleryEdit.js';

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

function makeResMock() {
    return {
        statusCode: 200,
        headers: {},
        body: null,
        writableEnded: false,
        headersSent: false,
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

// --- C-1: Bounded Multer streaming storage + DiskSpaceLimitError -> 507 ---

test('C-1: createBoundedDiskStorage enforces per-photo limit, mid-stream disk check, and unlinks partial temp files', async () => {
    // 1. Oversized photo (> maxPhotoBytes) fails with LIMIT_FILE_SIZE and cleans up disk file
    const storage = createBoundedDiskStorage({
        prefix: 'test-bound-',
        maxPhotoBytes: 1024,
        maxVideoBytes: 4096,
        maxFiles: 3,
    });
    const req1 = {};
    const bigPhoto = Readable.from([
        Buffer.alloc(700, 0xaa),
        Buffer.alloc(700, 0xbb),
    ]);

    const err1 = await new Promise((resolve) => {
        storage._handleFile(
            req1,
            {
                fieldname: 'image',
                originalname: 'photo.jpg',
                mimetype: 'image/jpeg',
                stream: bigPhoto,
            },
            (err) => resolve(err),
        );
    });
    assert.equal(err1?.code, 'LIMIT_FILE_SIZE');
    assert.ok(Array.isArray(req1._createdUploadFiles));
    assert.equal(req1._createdUploadFiles.length, 1);
    await assert.rejects(() => fs.stat(req1._createdUploadFiles[0]));
    if (req1._uploadTempDir) {
        await fs.rm(req1._uploadTempDir, { recursive: true, force: true });
    }

    // 2. Mid-stream low free disk space fails with DiskSpaceLimitError -> HTTP 507
    const lowDiskStorage = createBoundedDiskStorage({
        prefix: 'test-disk-',
        maxPhotoBytes: 10_000,
        maxVideoBytes: 10_000,
        maxFiles: 2,
        checkIntervalBytes: 256,
        checkFreeSpace: async () => ({ ok: false, freeBytes: 100 }),
    });
    const req2 = {};
    const stream2 = Readable.from([
        Buffer.alloc(300, 0x11),
        Buffer.alloc(300, 0x22),
    ]);

    const err2 = await new Promise((resolve) => {
        lowDiskStorage._handleFile(
            req2,
            {
                fieldname: 'image',
                originalname: 'photo.jpg',
                mimetype: 'image/jpeg',
                stream: stream2,
            },
            (err) => resolve(err),
        );
    });
    assert.ok(err2 instanceof DiskSpaceLimitError);
    await assert.rejects(() => fs.stat(req2._createdUploadFiles[0]));
    if (req2._uploadTempDir) {
        await fs.rm(req2._uploadTempDir, { recursive: true, force: true });
    }

    const resMock = makeResMock();
    handleUploadError(err2, req2, resMock, () => {
        assert.fail('next() must not be called for DiskSpaceLimitError');
    });
    assert.equal(resMock.statusCode, 507);
});

// --- C-2: Multipart part concurrency caps + S3 HTTP agent isolation ---

test('C-2: acquireMultipartPartSlot enforces per-session (3) and global (6) caps and releases cleanly', () => {
    const sA = `sess-a-${crypto.randomUUID()}`;
    const sB = `sess-b-${crypto.randomUUID()}`;
    const sC = `sess-c-${crypto.randomUUID()}`;
    const slots = [];
    try {
        // 3 slots for session A succeed; 4th is blocked
        for (let i = 0; i < 3; i += 1) {
            const rel = acquireMultipartPartSlot(sA);
            assert.equal(typeof rel, 'function');
            slots.push(rel);
        }
        assert.equal(acquireMultipartPartSlot(sA), null);

        // 3 more slots for session B reach global cap (6); session C is blocked
        for (let i = 0; i < 3; i += 1) {
            const rel = acquireMultipartPartSlot(sB);
            assert.equal(typeof rel, 'function');
            slots.push(rel);
        }
        assert.equal(acquireMultipartPartSlot(sC), null);

        // Releasing one slot allows session C; duplicate release is idempotent
        const released = slots.pop();
        released();
        released();
        const relC = acquireMultipartPartSlot(sC);
        assert.equal(typeof relC, 'function');
        slots.push(relC);
        assert.equal(acquireMultipartPartSlot(sC), null);
    } finally {
        while (slots.length > 0) {
            slots.pop()();
        }
    }
});

test('C-2: s3, streamS3, and completeS3 use isolated HTTP/HTTPS agents', async () => {
    const hInteractive = await s3Default.config.requestHandler.configProvider;
    const hStream = await streamS3.config.requestHandler.configProvider;
    const hComplete = await completeS3.config.requestHandler.configProvider;

    assert.ok(hInteractive?.httpsAgent);
    assert.ok(hStream?.httpsAgent);
    assert.ok(hComplete?.httpsAgent);
    assert.notEqual(hInteractive.httpsAgent, hStream.httpsAgent);
    assert.notEqual(hInteractive.httpsAgent, hComplete.httpsAgent);
    assert.notEqual(hStream.httpsAgent, hComplete.httpsAgent);
    assert.notEqual(hInteractive.httpAgent, hStream.httpAgent);
    assert.notEqual(hInteractive.httpAgent, hComplete.httpAgent);
});

// --- H-1 & H-4: /previews limit validation, no-store headers, /download Content-Disposition ---

test('H-1 & H-4: GET /previews rejects limit<=0 and sets no-store; GET /download passes downloadFilename', async () => {
    const signedCalls = [];
    const app = express();
    app.use((req, _res, next) => {
        req.session = {
            user: {
                id: 5,
                username: 'viewer',
                email: 'viewer@example.com',
                role: 'user',
            },
        };
        next();
    });
    app.use(
        '/api/gallery',
        createGalleryRouter({
            lookupActiveCard: async () => ({ id: 1, path: '2026/trip' }),
            getFolderPreviews: async () => [
                { key: 'preview/2026/trip/1.webp', etag: 'e1', size: 100 },
                { key: 'preview/2026/trip/2.webp', etag: 'e2', size: 100 },
            ],
            getMediaMetadataForPreviews: async () => new Map(),
            getMediaEntry: async (folder, base) =>
                folder === '2026/trip' && base === '1'
                    ? {
                          e: 'e1',
                          o: 'original_photo/2026/trip/1.jpg',
                          s: [1280],
                      }
                    : null,
            getStableSignedUrl: async (key) => `https://s3.example/${key}`,
            getSignedUrlForKey: async (key, ttl, opts) => {
                signedCalls.push({ key, ttl, opts });
                return `https://s3.example/${key}?dl=1`;
            },
            markAlbumViewed: async () => {},
            listCards: async () => [],
            getUnreadCountsForUser: async () => new Map(),
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        // limit=0 and negative limits MUST return 400 (not full dump or infinite loop)
        for (const badQuery of [
            'prefix=2026/trip/&limit=0',
            'prefix=2026/trip/&limit=-5',
            'prefix=2026/trip/&limit=abc',
            'prefix=2026/trip/&offset=-1',
        ]) {
            const res = await fetch(
                `${baseUrl}/api/gallery/previews?${badQuery}`,
            );
            assert.equal(res.status, 400, `Expected 400 for ${badQuery}`);
            assert.equal(res.headers.get('cache-control'), 'no-store');
            await res.text();
        }

        // Valid limit=1 returns 1 item and sets Cache-Control: no-store
        const okRes = await fetch(
            `${baseUrl}/api/gallery/previews?prefix=2026/trip/&limit=1`,
        );
        assert.equal(okRes.status, 200);
        assert.equal(okRes.headers.get('cache-control'), 'no-store');
        const okJson = await okRes.json();
        assert.equal(okJson.items.length, 1);
        assert.equal(okJson.isTruncated, true);

        // /download passes downloadFilename to getSignedUrlForKey and sets no-store
        const dlRes = await fetch(
            `${baseUrl}/api/gallery/download?key=${encodeURIComponent('original_photo/2026/trip/1.jpg')}`,
            { redirect: 'manual' },
        );
        assert.equal(dlRes.status, 302);
        assert.equal(dlRes.headers.get('cache-control'), 'no-store');
        await dlRes.text();
        assert.equal(signedCalls.length, 1);
        assert.equal(signedCalls[0].opts?.downloadFilename, '1.jpg');

        // /download rejects path traversal with 400
        const badDl = await fetch(
            `${baseUrl}/api/gallery/download?key=${encodeURIComponent('original_photo/2026/trip/../../secret.jpg')}`,
            { redirect: 'manual' },
        );
        assert.equal(badDl.status, 400);
        await badDl.text();
    });
});

// --- H-3 & H-4: Photo magic bytes + Content-Disposition + fail-closed upload ---

test('H-4: validatePhotoMagicBuffer accepts real image formats and rejects SVG/HTML/XML/polyglot text headers', () => {
    const jpeg = Buffer.from([
        0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    ]);
    const png = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const webp = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'latin1');
    const gif = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00', 'latin1');
    const heic = Buffer.from(
        '\x00\x00\x00\x18ftypheic\x00\x00\x00\x00',
        'latin1',
    );
    const tiff = Buffer.from(
        'II\x2a\x00\x08\x00\x00\x00\x00\x00\x00\x00',
        'latin1',
    );
    const raf = Buffer.from('FUJIFILMCCD-RAW 0201', 'latin1');

    assert.equal(validatePhotoMagicBuffer(jpeg, '.jpg').ok, true);
    assert.equal(validatePhotoMagicBuffer(png, '.png').ok, true);
    assert.equal(validatePhotoMagicBuffer(webp, '.webp').ok, true);
    assert.equal(validatePhotoMagicBuffer(gif, '.gif').ok, true);
    assert.equal(validatePhotoMagicBuffer(heic, '.heic').ok, true);
    assert.equal(validatePhotoMagicBuffer(tiff, '.dng').ok, true);
    assert.equal(validatePhotoMagicBuffer(raf, '.raf').ok, true);

    // Mismatched extension rejected
    assert.equal(validatePhotoMagicBuffer(png, '.jpg').ok, false);

    // Active / text payloads disguised with .jpg extension rejected
    for (const payload of [
        '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
        '<!DOCTYPE html><html><body>xss</body></html>',
        '<?xml version="1.0"?><svg></svg>',
        '#EXTM3U\n#EXT-X-VERSION:3\n',
        'ffconcat version 1.0\nfile /etc/passwd\n',
    ]) {
        assert.equal(
            validatePhotoMagicBuffer(Buffer.from(payload, 'utf8'), '.jpg').ok,
            false,
            `Expected rejection for ${payload.slice(0, 16)}`,
        );
    }
});

test('H-4: buildAttachmentContentDisposition enforces attachment and strips CRLF/quotes/BiDi/path', () => {
    const header = buildAttachmentContentDisposition(
        '../../dir/evil"\r\nX-Injected: 1;\u202Egpj.exe',
        'original_photo/2026/trip/1.jpg',
    );
    assert.ok(header.startsWith('attachment; filename="'));
    assert.equal(/[\r\n]/.test(header), false);
    assert.equal(header.includes('\u202E'), false);
    assert.equal(header.includes('..'), false);
    assert.ok(header.includes("filename*=UTF-8''"));
});

test('H-3 & H-4: handleMediaUploadRequest rejects disguised SVG before S3 upload', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gallery-sec-'));
    const fakeJpgPath = path.join(tmpDir, 'fake.jpg');
    const svgPayload = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
    );
    await fs.writeFile(fakeJpgPath, svgPayload);

    let s3Uploaded = false;
    const req = {
        body: { path: '2026/trip' },
        session: { user: { id: 1, username: 'admin', role: 'admin' } },
        files: {
            image: [
                {
                    originalname: 'innocent.jpg',
                    mimetype: 'image/jpeg',
                    path: fakeJpgPath,
                    size: svgPayload.length,
                },
            ],
        },
        _uploadTempDir: tmpDir,
    };
    const res = makeResMock();

    await handleMediaUploadRequest(req, res, {
        deps: {
            getCardByPath: async () => ({ id: 1, path: '2026/trip' }),
            uploadToS3: async () => {
                s3Uploaded = true;
            },
            uploadFileToS3: async () => {
                s3Uploaded = true;
            },
            setJobProgress: async () => {},
            publishPhotoJob: async () => {},
            stripGpsOnUpload: true,
        },
    });

    assert.equal(res.statusCode, 400);
    assert.equal(s3Uploaded, false);
});

// --- H-5 & L-1: Card previewKey scoping, parseCardPath traversal rejection ---

test('H-5 & L-1: isValidAlbumPreviewKeyForFolder and parseCardPath enforce strict album scoping', () => {
    assert.equal(
        isValidAlbumPreviewKeyForFolder(
            'preview/2026/trip/1.webp',
            '2026/trip',
        ),
        true,
    );
    assert.equal(isValidAlbumPreviewKeyForFolder(null, '2026/trip'), true);
    // Cross-album cover rejected
    assert.equal(
        isValidAlbumPreviewKeyForFolder(
            'preview/2026/other/1.webp',
            '2026/trip',
        ),
        false,
    );
    // Soft-deleted item cover rejected
    assert.equal(
        isValidAlbumPreviewKeyForFolder(
            'preview/2026/trip/delete_1__deleteCreated_20260601.webp',
            '2026/trip',
        ),
        false,
    );
    // Path traversal / backslash / null byte rejected
    assert.equal(
        isValidAlbumPreviewKeyForFolder(
            'preview/2026/trip/../other/1.webp',
            '2026/trip',
        ),
        false,
    );
    assert.equal(parseCardPath('2026/Trip')?.path, '2026/trip');
    assert.equal(parseCardPath('2026/../secret'), null);
    assert.equal(parseCardPath('2026\\trip'), null);
    assert.equal(parseCardPath('2026/trip\0'), null);
});

// --- H-6: copyObjectInS3 persists gallery-uid via REPLACE and never fabricates uid ---

test('H-6: copyObjectInS3 persists options.uid via REPLACE on <=500MiB copy and returns actual uid on COPY', async () => {
    const sentCommands = [];
    const fakeClient = {
        async send(cmd) {
            sentCommands.push(cmd);
            if (cmd.constructor.name === 'HeadObjectCommand') {
                return {
                    ContentLength: 1024,
                    ETag: '"abc123"',
                    ContentType: 'image/webp',
                    CacheControl: 'private, max-age=31536000, immutable',
                    Metadata: { custom: 'keep-me' },
                };
            }
            if (cmd.constructor.name === 'CopyObjectCommand') {
                return { CopyObjectResult: { ETag: '"abc123"' } };
            }
            throw new Error(`Unexpected command: ${cmd.constructor.name}`);
        },
    };

    // 1. With options.uid when source has no gallery-uid -> uses MetadataDirective: 'REPLACE'
    const resReplace = await copyObjectInS3(
        'preview/2026/trip/1.webp',
        'preview/2026/trip/2.webp',
        { uid: 'new-uid-123', client: fakeClient },
    );
    assert.equal(resReplace.uid, 'new-uid-123');
    const copyCmd1 = sentCommands.find(
        (c) => c.constructor.name === 'CopyObjectCommand',
    );
    assert.equal(copyCmd1.input.MetadataDirective, 'REPLACE');
    assert.equal(copyCmd1.input.Metadata['gallery-uid'], 'new-uid-123');
    assert.equal(copyCmd1.input.Metadata.custom, 'keep-me');
    assert.equal(copyCmd1.input.ContentType, 'image/webp');
    assert.equal(
        copyCmd1.input.CacheControl,
        'private, max-age=31536000, immutable',
    );

    // 2. Without options.uid when source has no gallery-uid -> uses COPY and returns uid: null
    sentCommands.length = 0;
    const resCopy = await copyObjectInS3(
        'preview/2026/trip/1.webp',
        'preview/2026/trip/3.webp',
        { client: fakeClient },
    );
    assert.equal(resCopy.uid, null);
    const copyCmd2 = sentCommands.find(
        (c) => c.constructor.name === 'CopyObjectCommand',
    );
    assert.equal(copyCmd2.input.MetadataDirective, 'COPY');

    // 3. resolveMoveUid attaches deterministic uid for legacy multipart objects lacking uid
    const uidA = resolveMoveUid(
        {
            key: 'original_video/2026/trip/1.mp4',
            hash: 'abc123-4',
            size: SINGLE_COPY_MAX_BYTES + 1,
            uid: null,
        },
        'job-1',
    );
    assert.match(uidA, /^[0-9a-f]{32}$/);
    assert.equal(
        resolveMoveUid(
            {
                key: 'preview/2026/trip/1.webp',
                hash: 'abc123',
                size: 1000,
                uid: null,
            },
            'job-1',
        ),
        null,
    );
});

// --- H-7: enqueueGalleryReorderPlan collision guard ---

test('H-7: enqueueGalleryReorderPlan returns 409 when targetKey collides with unrelated existing S3 object', async () => {
    let statusWritten = false;
    let jobPublished = false;
    const result = await enqueueGalleryReorderPlan({
        folderPath: '2026/trip',
        requestedOrder: ['preview/2026/trip/2.webp'],
        previewObjects: [
            { Key: 'preview/2026/trip/2.webp', ETag: '"e2"', Size: 100 },
        ],
        deps: {
            listAllObjectsForPrefix: async (prefix) => {
                if (prefix === 'original_photo/2026/trip/') {
                    return [
                        // Item 2's original will be renamed to 1.jpg, colliding with orphaned 1.jpg!
                        {
                            Key: 'original_photo/2026/trip/2.jpg',
                            ETag: '"o2"',
                            Size: 1000,
                        },
                        {
                            Key: 'original_photo/2026/trip/1.jpg',
                            ETag: '"orphan1"',
                            Size: 1000,
                        },
                    ];
                }
                return [];
            },
            uploadToS3: async () => {
                statusWritten = true;
            },
            publishFolderMutationJobSingleFlight: async () => {
                jobPublished = true;
                return { enqueued: true };
            },
        },
    });

    assert.equal(result.ok, false);
    assert.equal(result.httpStatus, 409);
    assert.equal(statusWritten, false);
    assert.equal(jobPublished, false);
});

// --- H-8: s3Cache generation CAS, addPreviewKey no-op, session_version ---

test('H-8: s3Cache generation CAS blocks stale writes, addPreviewKey is no-op on cold cache, session_version preserved', async () => {
    const folder = `2026/cas${crypto.randomInt(1000, 9999)}`;
    await clearPreviewCache(folder);
    await clearMediaIndex(folder);

    // 1. addPreviewKey on cold cache MUST NOT poison cache with a 1-item list
    const addedCold = await addPreviewKey(folder, {
        key: `preview/${folder}/1.webp`,
        etag: 'e1',
    });
    assert.equal(addedCold, false);
    assert.equal(await getPreviewCache(folder), null);

    // 2. Stale preview cache write rejected when clearPreviewCache bumps generation mid-scan
    const genBefore = await getPreviewCacheGeneration(folder);
    await clearPreviewCache(folder);
    const committedStale = await setPreviewCache(
        folder,
        [{ key: `preview/${folder}/stale.webp`, etag: 's' }],
        { expectedGeneration: genBefore },
    );
    assert.equal(committedStale, false);
    assert.equal(await getPreviewCache(folder), null);

    // Fresh generation commits cleanly
    const genFresh = await getPreviewCacheGeneration(folder);
    const committedFresh = await setPreviewCache(
        folder,
        [{ key: `preview/${folder}/fresh.webp`, etag: 'f' }],
        { expectedGeneration: genFresh },
    );
    assert.equal(committedFresh, true);
    const cached = await getPreviewCache(folder);
    assert.equal(cached?.length, 1);
    assert.equal(cached[0].key, `preview/${folder}/fresh.webp`);

    // 3. Stale media index write rejected when clearMediaIndex bumps generation mid-scan
    const mGenBefore = await getMediaIndexGeneration(folder);
    await clearMediaIndex(folder);
    const mStale = await setMediaIndex(
        folder,
        { 1: { e: 'stale' } },
        { expectedGeneration: mGenBefore },
    );
    assert.equal(mStale, false);
    assert.equal((await getMediaIndexEntry(folder, '1')).built, false);

    // 4. User auth cache preserves optional session_version and invalidateUserAuthCache returns boolean
    const uid = 987654;
    await setUserAuthCache(uid, {
        id: uid,
        role: 'editor',
        is_active: true,
        username: 'tester',
        email: ['t@example.com'],
        session_version: 3,
    });
    const cachedUser = await getUserAuthCache(uid);
    assert.equal(cachedUser?.session_version, 3);
    assert.equal(await invalidateUserAuthCache(uid), true);
    assert.equal(await getUserAuthCache(uid), null);

    // Cleanup
    await clearPreviewCache(folder);
    await clearMediaIndex(folder);
});

// --- H-10: Multipart Part 1 gate & filename sanitization ---

test('H-10: waitForPart1Validation coordinates with notifyPart1Validation and sanitizeUploadFilename strips BiDi/controls', async () => {
    const okId = crypto.randomUUID();
    const waitOk = waitForPart1Validation(okId, { timeoutMs: 500 });
    notifyPart1Validation(okId, true);
    assert.equal(await waitOk, true);

    const badId = crypto.randomUUID();
    const waitBad = waitForPart1Validation(badId, { timeoutMs: 500 });
    notifyPart1Validation(
        badId,
        false,
        new MagicBytesValidationError('Bad container'),
    );
    await assert.rejects(
        () => waitBad,
        (err) => err instanceof MagicBytesValidationError,
    );

    const timeoutId = crypto.randomUUID();
    assert.equal(
        await waitForPart1Validation(timeoutId, { timeoutMs: 30 }),
        false,
    );

    // Filename sanitization strips paths, null bytes, C0/C1 controls, and BiDi overrides
    assert.equal(
        sanitizeUploadFilename('C:\\evil\\..\\clip\0\u202E\x85\r\n.mp4'),
        'clip .mp4',
    );
});

// --- M-1, M-3, M-4, M-5, M-6, M-7, M-9, L-2, L-6 ---

test('M-1, M-3, M-4: checkFolderDuplicates 404 on missing card, reorder status key regex, maxBytes S3 guard, post-assembly card recheck', async () => {
    // M-1: checkFolderDuplicates returns 404 for nonexistent card
    const dupRes = await checkFolderDuplicates({
        rawPath: '2026/ghost',
        fingerprints: [],
        deps: { getCardByPath: async () => null },
    });
    assert.equal(dupRes.ok, false);
    assert.equal(dupRes.httpStatus, 404);

    // M-3: isValidReorderStatusKey strict pattern
    assert.equal(
        isValidReorderStatusKey('processing/reorder/2026/trip/12345-abc.json'),
        true,
    );
    assert.equal(
        isValidReorderStatusKey('processing/reorder/2026/trip/../other/a.json'),
        false,
    );
    assert.equal(
        isValidReorderStatusKey('processing/reorder/2026/trip/sub/a.json'),
        false,
    );
    assert.equal(
        isValidReorderStatusKey('processing/2026/trip/123.json'),
        false,
    );

    // M-3: getObjectBufferFromS3 enforces maxBytes on ContentLength and stream size
    let destroyed = false;
    const oversizedClient = {
        async send() {
            const body = Readable.from([Buffer.alloc(200), Buffer.alloc(200)]);
            const origDestroy = body.destroy.bind(body);
            body.destroy = (...args) => {
                destroyed = true;
                return origDestroy(...args);
            };
            return { Body: body };
        },
    };
    await assert.rejects(
        () =>
            getObjectBufferFromS3('processing/reorder/2026/trip/big.json', {
                maxBytes: 256,
                client: oversizedClient,
            }),
        (err) => err?.code === 'ObjectTooLarge',
    );
    assert.equal(destroyed, true);

    // M-4 & L-6: completeMultipartSession aborts with 404 & cleans S3 if card deleted during assembly,
    // and rejects verifyAssembledInS3 when head.uid is missing while session.gallery_uid is set.
    const uploadId = '22222222-2222-4222-8222-222222222222';
    const baseSession = {
        id: uploadId,
        user_id: '7',
        folder_path: '2026/deleted',
        base_name: 'video_1',
        bare_name: '1',
        orig_ext: '.mp4',
        source_key: 'original_video/2026/deleted/1.mp4',
        original_video_key: 'original_video/2026/deleted/1.mp4',
        cover_source_key: 'processing/cover/2026/deleted/video_1.webp',
        status_key: 'processing/2026/deleted/video_1.json',
        s3_upload_id: 's3-u',
        gallery_uid: 'expected-uid',
        file_size: 1024,
        part_size: 1024,
        total_parts: 1,
        uploaded_parts: { 1: 'e1' },
        status: 'active',
    };
    let cardLookupCalls = 0;
    const deletedKeys = [];
    const postDeleteRes = await completeMultipartSession({
        uploadId,
        userId: 7,
        deps: {
            ensureSchema: async () => {},
            query: async (sql) => {
                if (sql.includes("SET status = 'completing'")) {
                    return { rows: [{ ...baseSession, status: 'completing' }] };
                }
                return { rows: [], rowCount: 1 };
            },
            getCardByPath: async () => {
                cardLookupCalls += 1;
                return cardLookupCalls === 1 ? { id: 1 } : null;
            },
            completeMultipartUpload: async () => ({ etag: 'final-1' }),
            deleteFromS3: async (k) => deletedKeys.push(k),
            publishPhotoJob: async () => {
                assert.fail('Must not publish job after card deletion');
            },
        },
    });
    assert.equal(postDeleteRes.ok, false);
    assert.equal(postDeleteRes.httpStatus, 404);
    assert.deepEqual(deletedKeys, [
        'original_video/2026/deleted/1.mp4',
        'processing/cover/2026/deleted/video_1.webp',
    ]);

    // L-6: verifyAssembledInS3 fails when head.uid is missing (does not trust size-only match)
    const missingUidRes = await completeMultipartSession({
        uploadId,
        userId: 7,
        deps: {
            ensureSchema: async () => {},
            query: async (sql) => {
                if (sql.includes("SET status = 'completing'")) {
                    return { rows: [{ ...baseSession, status: 'completing' }] };
                }
                return { rows: [], rowCount: 1 };
            },
            completeMultipartUpload: async () => {
                const err = new Error('NoSuchUpload');
                err.Code = 'NoSuchUpload';
                throw err;
            },
            headObjectMeta: async () => ({
                exists: true,
                size: 1024,
                uid: null,
            }),
        },
    });
    assert.equal(missingUidRes.ok, false);
    assert.equal(missingUidRes.httpStatus, 500);
});

test('M-6, M-7, M-9, L-2, L-6: narrow soft-delete prefixes, numeric card cover selection, atomic card sync, BiDi EXIF strip, deletionMarker & filename tie-break', async () => {
    // M-6: narrow single-item prefixes
    const photoPrefixes = buildNarrowPrefixesForGroupBase('2026/trip', '42');
    assert.equal(photoPrefixes.length, 5);
    assert.ok(photoPrefixes.includes('preview/2026/trip/42.'));
    assert.ok(photoPrefixes.includes('original_photo/2026/trip/42.'));

    const videoPrefixes = buildNarrowPrefixesForGroupBase(
        '2026/trip',
        'video_42',
    );
    assert.ok(videoPrefixes.includes('original_video/2026/trip/42.'));
    assert.ok(videoPrefixes.includes('video_1080/2026/trip/42.'));

    // M-7: computeCardStats selects firstImageKey numerically (2.webp before 10.webp)
    const stats = computeCardStats('2026/trip', [
        { key: 'preview/2026/trip/10.webp', etag: 'e10' },
        { key: 'preview/2026/trip/2.webp', etag: 'e2' },
        { key: 'preview/2026/trip/video_1.webp', etag: 'ev1' },
    ]);
    assert.equal(stats.firstImageKey, 'preview/2026/trip/video_1.webp');
    assert.equal(stats.imageCount, 3);
    assert.equal(stats.videoCount, 1);

    const statsPhotos = computeCardStats('2026/trip', [
        { key: 'preview/2026/trip/10.webp', etag: 'e10' },
        { key: 'preview/2026/trip/2.webp', etag: 'e2' },
    ]);
    assert.equal(statsPhotos.firstImageKey, 'preview/2026/trip/2.webp');

    // M-7: syncCardByPath performs a single atomic syncCardFields call when not using legacy mocks
    let syncFieldsCalls = 0;
    const synced = await syncCardByPath('2026/trip', null, {
        deps: {
            getCardByPath: async () => ({
                id: 9,
                path: '2026/trip',
                imageCount: 0,
                videoCount: 0,
                previewKey: null,
                previewEtag: null,
            }),
            loadCardStatsFromS3: async () => ({
                imageCount: 1,
                videoCount: 0,
                firstImageKey: 'preview/2026/trip/2.webp',
                firstImageEtag: 'e2',
                activeKeyToEtag: new Map([['preview/2026/trip/2.webp', 'e2']]),
            }),
            syncCardFields: async (id, patch) => {
                syncFieldsCalls += 1;
                assert.equal(id, 9);
                assert.equal(patch.imageCount, 1);
                assert.equal(patch.videoCount, 0);
                assert.equal(patch.previewKey, 'preview/2026/trip/2.webp');
                return { id, path: '2026/trip', ...patch };
            },
            clearPreviewCache: async () => {},
            clearMediaIndex: async () => {},
        },
    });
    assert.equal(syncFieldsCalls, 1);
    assert.equal(synced.previewKey, 'preview/2026/trip/2.webp');

    // L-2: deletionMarker rejects bare delete_1 unless legacy env enabled
    assert.equal(parseSoftDeleteBase('delete_1'), null);
    assert.equal(parseSoftDeleteBase('delete_1_20260701'), null);
    assert.ok(parseSoftDeleteBase('delete_1__deleteCreated_20260601'));
    assert.ok(parseSoftDeleteBase('delete_1__deleteAt_20260701'));

    // L-6: sortByNumericFilename deterministic tie-break
    const sortedA = sortByNumericFilename([
        '1.webp',
        '01.webp',
        '10.webp',
        '2.webp',
    ]);
    const sortedB = sortByNumericFilename([
        '01.webp',
        '10.webp',
        '1.webp',
        '2.webp',
    ]);
    assert.deepEqual(sortedA, ['01.webp', '1.webp', '2.webp', '10.webp']);
    assert.deepEqual(sortedA, sortedB);

    // M-5: malformed PNG chunk length doesn't hang extractPhotoExifInfo
    const badPng = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.alloc(32, 0),
    ]);
    assert.deepEqual(extractPhotoExifInfo(badPng), {
        takenAt: null,
        cameraModel: null,
    });
});

test('H-9 & M-11: static regression checks for signed URL min window and index-friendly albumViewsStore query', async () => {
    const [s3ClientSrc, albumViewsSrc, galleryEditSrc] = await Promise.all([
        fs.readFile(path.join(process.cwd(), 'utils', 's3Client.js'), 'utf8'),
        fs.readFile(
            path.join(process.cwd(), 'utils', 'albumViewsStore.js'),
            'utf8',
        ),
        fs.readFile(
            path.join(process.cwd(), 'routes', 'galleryEdit.js'),
            'utf8',
        ),
    ]);
    assert.match(s3ClientSrc, /SIGNED_URL_WINDOW_MIN_SEC\s*=\s*300/);
    assert.match(s3ClientSrc, /SIGNING_CLOCK_SKEW_SEC/);
    assert.doesNotMatch(albumViewsSrc, /WHERE\s+id::text\s*=\s*\$1/i);
    // Review #55 item 2: Part 2..3 timeout returns retryable 503 with Retry-After: 2
    assert.match(galleryEditSrc, /res\.set\('Retry-After',\s*'2'\)/);
    assert.match(galleryEditSrc, /httpStatus:\s*503/);
});

test('Review #55/#57: createBoundedDiskStorage gating Transform enforces async disk check backpressure and deterministic temp-file unlink', async () => {
    const slowLowDiskStorage = createBoundedDiskStorage({
        prefix: 'test-backpressure-',
        maxPhotoBytes: 10_000,
        maxVideoBytes: 10_000,
        maxFiles: 2,
        checkIntervalBytes: 128,
        checkFreeSpace: async () => {
            await new Promise((r) => setTimeout(r, 40));
            return { ok: false, freeBytes: 0 };
        },
    });
    const req = {};
    // Single chunk: without a gating Transform, outStream could emit 'finish' before checkFreeSpace resolves!
    const singleChunkStream = Readable.from([Buffer.alloc(256, 0x33)]);

    const err = await new Promise((resolve) => {
        slowLowDiskStorage._handleFile(
            req,
            {
                fieldname: 'image',
                originalname: 'photo.jpg',
                mimetype: 'image/jpeg',
                stream: singleChunkStream,
            },
            (cbErr) => resolve(cbErr),
        );
    });
    assert.ok(err instanceof DiskSpaceLimitError);
    // Temp file MUST already be closed and unlinked by the time cb fires (no EBUSY/EPERM race on Windows)
    await assert.rejects(() => fs.stat(req._createdUploadFiles[0]));
    if (req._uploadTempDir) {
        await fs.rm(req._uploadTempDir, { recursive: true, force: true });
    }
});

test('Review #55/#57: cover error classification returns 500-class generic msg for S3/PG outages, preUploadGuard skips slot on early disconnect, and photo-upload includes stripGps', async () => {
    // 1. Cover transient S3/PG errors MUST NOT be misclassified as corrupt cover (400)
    assert.equal(
        sanitizeUploadErrorMessage(new Error('S3 503 Service Unavailable'), {
            kind: 'cover',
        }),
        'Не удалось обработать файл',
    );
    assert.equal(
        sanitizeUploadErrorMessage(new Error('PG connection reset'), {
            kind: 'cover',
        }),
        'Не удалось обработать файл',
    );
    assert.equal(
        sanitizeUploadErrorMessage(
            new Error('Input file contains unsupported image format'),
            { kind: 'cover' },
        ),
        'Неподдерживаемый или повреждённый файл обложки',
    );
    assert.equal(
        sanitizeUploadErrorMessage(
            new Error('Failed to strip GPS location metadata from cover image'),
            { kind: 'cover' },
        ),
        'Не удалось безопасно очистить геоданные из изображения',
    );

    // 2. preUploadGuard aborts early without calling next() or leaking video slot when client disconnects mid-guard
    const req = new EventEmitter();
    req.headers = {
        'content-length': '1024',
        'x-upload-contains-video': '1',
    };
    req.aborted = false;
    req.destroyed = false;
    const res = new EventEmitter();
    res.writableEnded = false;
    res.status = () => res;
    res.json = () => res;

    let nextCalled = false;
    const guardPromise = preUploadGuard(req, res, () => {
        nextCalled = true;
    });
    req.aborted = true;
    req.emit('aborted');
    await guardPromise;
    assert.equal(nextCalled, false);
    assert.equal(Boolean(req._reservedVideoSlot), false);

    // 3. handleMediaUploadRequest passes stripGps: true in photo-upload job payload
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gallery-gpsjob-'));
    const validJpgPath = path.join(tmpDir, 'ok.jpg');
    const tinyJpg = Buffer.from([
        0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
        0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
    ]);
    await fs.writeFile(validJpgPath, tinyJpg);

    const publishedJobs = [];
    const uploadReq = {
        body: { path: '2026/trip' },
        session: { user: { id: 1, username: 'admin', role: 'admin' } },
        files: {
            image: [
                {
                    originalname: 'ok.jpg',
                    mimetype: 'image/jpeg',
                    path: validJpgPath,
                    size: tinyJpg.length,
                },
            ],
        },
        _uploadTempDir: tmpDir,
    };
    const uploadRes = makeResMock();
    await handleMediaUploadRequest(uploadReq, uploadRes, {
        deps: {
            getCardByPath: async () => ({ id: 1, path: '2026/trip' }),
            uploadToS3: async () => ({ ETag: '"ok"' }),
            setJobProgress: async () => {},
            publishPhotoJob: async (job) => {
                publishedJobs.push(job);
            },
            stripGpsOnUpload: true,
        },
    });
    assert.equal(uploadRes.statusCode, 200);
    assert.equal(publishedJobs.length, 1);
    assert.equal(publishedJobs[0].jobType, 'photo-upload');
    assert.equal(publishedJobs[0].stripGps, true);
});

test('Review #53/#57: copyObjectInS3 honors options.cacheControl via REPLACE on single copy and preserves it on multipart copy', async () => {
    const sent = [];
    const fakeClient = {
        async send(cmd) {
            sent.push(cmd);
            if (cmd.constructor.name === 'HeadObjectCommand') {
                return {
                    ContentLength: 2048,
                    ETag: '"orig-etag"',
                    ContentType: 'video/mp4',
                    CacheControl: undefined,
                    Metadata: { 'gallery-uid': 'orig-uid' },
                };
            }
            if (cmd.constructor.name === 'CopyObjectCommand') {
                return { CopyObjectResult: { ETag: '"orig-etag"' } };
            }
            if (cmd.constructor.name === 'CreateMultipartUploadCommand') {
                return { UploadId: 'mp-copy-1' };
            }
            if (cmd.constructor.name === 'UploadPartCopyCommand') {
                return { CopyPartResult: { ETag: '"part-1"' } };
            }
            if (cmd.constructor.name === 'CompleteMultipartUploadCommand') {
                return { ETag: '"mp-final-1"' };
            }
            throw new Error(`Unexpected command: ${cmd.constructor.name}`);
        },
    };

    // 1. Single copy (<= 500 MiB) with options.cacheControl triggers REPLACE even when uid unchanged
    const res1 = await copyObjectInS3(
        'original_video/2026/trip/1.mp4',
        'video_1080/2026/trip/1.mp4',
        {
            uid: 'orig-uid',
            cacheControl: DERIVED_CACHE_CONTROL,
            client: fakeClient,
        },
    );
    assert.equal(res1.uid, 'orig-uid');
    const copyCmd = sent.find(
        (c) => c.constructor.name === 'CopyObjectCommand',
    );
    assert.equal(copyCmd.input.MetadataDirective, 'REPLACE');
    assert.equal(copyCmd.input.CacheControl, DERIVED_CACHE_CONTROL);
    assert.equal(copyCmd.input.ContentType, 'video/mp4');
    assert.equal(copyCmd.input.Metadata['gallery-uid'], 'orig-uid');

    // 2. Multipart UploadPartCopy (> singleCopyMaxBytes) sets requested CacheControl on CreateMultipartUpload
    sent.length = 0;
    const res2 = await copyObjectInS3(
        'original_video/2026/trip/1.mp4',
        'video_1080/2026/trip/1.mp4',
        {
            size: 2048,
            singleCopyMaxBytes: 1024,
            partSize: 1024,
            uid: 'mp-uid',
            cacheControl: DERIVED_CACHE_CONTROL,
            client: fakeClient,
        },
    );
    assert.equal(res2.multipart, true);
    assert.equal(res2.uid, 'mp-uid');
    const createCmd = sent.find(
        (c) => c.constructor.name === 'CreateMultipartUploadCommand',
    );
    assert.equal(createCmd.input.CacheControl, DERIVED_CACHE_CONTROL);
    assert.equal(createCmd.input.Metadata['gallery-uid'], 'mp-uid');
});

test('Audit #212/#215: share pagination (offset > 0) does not increment views_count, .crw accepts MM/II magic, handleUploadError swallows AbortError, and 220MP Sharp limits are aligned', async () => {
    // 1. share.js: increment views_count ONLY when offset === 0 and method !== HEAD
    const incrementCalls = [];
    let viewsCount = 0;
    const shareApp = express();
    shareApp.use(
        '/api/share',
        createShareRouter({
            resolveActiveShareByToken: async (_tok, opts = {}) => {
                incrementCalls.push(Boolean(opts.incrementViews));
                if (opts.incrementViews) {
                    viewsCount += 1;
                }
                return {
                    id: 'share-1',
                    folderPath: '2026/trip',
                    cardTitle: 'Trip',
                    cardYear: 2026,
                    allowDownload: false,
                    expiresAt: '2099-01-01T00:00:00.000Z',
                };
            },
            getFolderPreviews: async () => [
                { key: 'preview/2026/trip/1.webp', etag: 'e1', size: 10 },
                { key: 'preview/2026/trip/2.webp', etag: 'e2', size: 10 },
            ],
            getMediaMetadataForPreviews: async () => new Map(),
            getSignedUrlForKey: async (k) => `https://s3.example/${k}`,
        }),
    );

    await withTestServer(shareApp, async (baseUrl) => {
        const r0 = await fetch(`${baseUrl}/api/share/validtoken123?limit=1`);
        assert.equal(r0.status, 200);
        await r0.json();
        assert.equal(viewsCount, 1);

        const rPage2 = await fetch(
            `${baseUrl}/api/share/validtoken123?limit=1&offset=1`,
        );
        assert.equal(rPage2.status, 200);
        const page2Body = await rPage2.json();
        assert.equal(page2Body.items.length, 1);
        assert.equal(
            viewsCount,
            1,
            'Pagination request with offset > 0 MUST NOT increment views_count',
        );

        const rHead = await fetch(`${baseUrl}/api/share/validtoken123`, {
            method: 'HEAD',
        });
        assert.equal(rHead.status, 200);
        assert.equal(viewsCount, 1);
    });
    assert.deepEqual(incrementCalls, [true, false, false]);

    // 2. validatePhotoMagicBuffer accepts both little-endian 'II' and big-endian 'MM' Canon CIFF (.crw)
    const crwLe = Buffer.from('II\x1a\x00\x00\x00HEAPCCDR', 'latin1');
    const crwBe = Buffer.from('MM\x00\x00\x00\x1aHEAPCCDR', 'latin1');
    const crwBad = Buffer.from('XX\x00\x00\x00\x1aHEAPCCDR', 'latin1');
    assert.equal(validatePhotoMagicBuffer(crwLe, '.crw').ok, true);
    assert.equal(validatePhotoMagicBuffer(crwBe, '.crw').ok, true);
    assert.equal(validatePhotoMagicBuffer(crwBad, '.crw').ok, false);

    // 3. handleUploadError cleanly swallows AbortError without calling next(err)
    const abortErr = new Error('Upload aborted');
    abortErr.name = 'AbortError';
    let nextCalled = false;
    let ended = false;
    const abortRes = {
        ...makeResMock(),
        end() {
            ended = true;
            this.writableEnded = true;
            return this;
        },
    };
    handleUploadError(abortErr, {}, abortRes, () => {
        nextCalled = true;
    });
    assert.equal(nextCalled, false);
    assert.equal(ended, true);
    assert.equal(abortRes.statusCode, 499);

    // 4. Static regression check: Sharp pixel & dimension caps aligned at 220_000_000 / 25_000 across photos & covers
    const [galleryEditSrc, photoWorkerSrc, videoWorkerSrc] = await Promise.all([
        fs.readFile(
            path.join(process.cwd(), 'routes', 'galleryEdit.js'),
            'utf8',
        ),
        fs.readFile(
            path.join(process.cwd(), 'workers', 'photoJobProcessor.js'),
            'utf8',
        ),
        fs.readFile(
            path.join(process.cwd(), 'workers', 'videoJobProcessor.js'),
            'utf8',
        ),
    ]);
    assert.match(galleryEditSrc, /COVER_SHARP_MAX_PIXELS\s*=\s*220_000_000/);
    assert.match(galleryEditSrc, /COVER_SHARP_MAX_DIMENSION\s*=\s*25_000/);
    assert.match(photoWorkerSrc, /MAX_IMAGE_PIXELS\s*=\s*220_000_000/);
    assert.match(photoWorkerSrc, /MAX_IMAGE_DIMENSION\s*=\s*25_000/);
    assert.match(videoWorkerSrc, /MAX_COVER_PIXELS\s*=\s*220_000_000/);
    assert.match(videoWorkerSrc, /MAX_COVER_DIMENSION\s*=\s*25_000/);
});

test('Review #23 & #25: GET /api/gallery/previews supports ?type=video pagination, videoTotal/allTotal, and defers markAlbumViewed until signing succeeds', async () => {
    const events = [];
    let failAllSigning = false;
    const folderItems = [
        { key: 'preview/2026/trip/1.webp', etag: 'e1', size: 10 },
        { key: 'preview/2026/trip/video_2.webp', etag: 'ev2', size: 20 },
        { key: 'preview/2026/trip/3.webp', etag: 'e3', size: 10 },
        { key: 'preview/2026/trip/4.webp', etag: 'e4', size: 10 },
        { key: 'preview/2026/trip/video_5.webp', etag: 'ev5', size: 20 },
        { key: 'preview/2026/trip/video_6.webp', etag: 'ev6', size: 20 },
        // Soft-deleted video must NOT be counted in active videoTotal
        {
            key: 'preview/2026/trip/delete_video_7__deleteCreated_20260601.webp',
            etag: 'ed7',
            size: 20,
        },
    ];

    const app = express();
    app.use((req, _res, next) => {
        req.session = {
            user: {
                id: 42,
                username: 'viewer',
                email: 'viewer@example.com',
                role: 'editor',
            },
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
            getFolderPreviews: async () => folderItems,
            getMediaMetadataForPreviews: async () => new Map(),
            getStableSignedUrl: async (key) => {
                events.push(`sign:${key}`);
                if (failAllSigning) {
                    throw new Error('S3 signing outage');
                }
                return `https://s3.example/${key}`;
            },
            markAlbumViewed: async (uid, folder) => {
                events.push(`viewed:${uid}:${folder}`);
                return true;
            },
            logAction: () => {},
            listCards: async () => [],
            getUnreadCountsForUser: async () => new Map(),
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        // 1. Default unfiltered page 1 (limit=1) still reports full videoTotal=3 & allTotal=6
        events.length = 0;
        const page1Res = await fetch(
            `${baseUrl}/api/gallery/previews?prefix=2026/trip/&limit=1&offset=0`,
        );
        assert.equal(page1Res.status, 200);
        const page1 = await page1Res.json();
        assert.equal(page1.items.length, 1);
        assert.equal(page1.items[0].isVideo, false);
        assert.equal(page1.total, 6);
        assert.equal(page1.allTotal, 6);
        assert.equal(page1.videoTotal, 3);
        assert.equal(page1.nextOffset, 1);
        assert.equal(page1.isTruncated, true);
        // Review #25: markAlbumViewed MUST run AFTER signStableUrl completes!
        assert.deepEqual(events, [
            'sign:preview/2026/trip/1.webp',
            'viewed:42:2026/trip',
        ]);

        // 2. ?type=video filters BEFORE slicing offset/limit (only video keys signed!)
        events.length = 0;
        const vidPage1 = await (
            await fetch(
                `${baseUrl}/api/gallery/previews?prefix=2026/trip/&type=video&limit=2&offset=0`,
            )
        ).json();
        assert.equal(vidPage1.total, 3);
        assert.equal(vidPage1.videoTotal, 3);
        assert.equal(vidPage1.allTotal, 6);
        assert.equal(vidPage1.items.length, 2);
        assert.deepEqual(
            vidPage1.items.map((i) => i.key),
            [
                'preview/2026/trip/video_2.webp',
                'preview/2026/trip/video_5.webp',
            ],
        );
        assert.equal(vidPage1.nextOffset, 2);
        assert.equal(vidPage1.isTruncated, true);

        const vidPage2 = await (
            await fetch(
                `${baseUrl}/api/gallery/previews?prefix=2026/trip/&type=video&limit=2&offset=2`,
            )
        ).json();
        assert.equal(vidPage2.total, 3);
        assert.equal(vidPage2.videoTotal, 3);
        assert.equal(vidPage2.allTotal, 6);
        assert.equal(vidPage2.items.length, 1);
        assert.equal(vidPage2.items[0].key, 'preview/2026/trip/video_6.webp');
        assert.equal(vidPage2.nextOffset, null);
        assert.equal(vidPage2.isTruncated, false);

        // 3. Review #25: When ALL signed URLs fail for a non-empty page, skip markAlbumViewed!
        events.length = 0;
        failAllSigning = true;
        const failedSignRes = await fetch(
            `${baseUrl}/api/gallery/previews?prefix=2026/trip/&limit=2&offset=0`,
        );
        assert.equal(failedSignRes.status, 200);
        const failedSignBody = await failedSignRes.json();
        assert.equal(failedSignBody.items.length, 2);
        assert.equal(
            failedSignBody.items.every((i) => i.url === null),
            true,
        );
        assert.equal(
            events.some((e) => e.startsWith('viewed:')),
            false,
            'markAlbumViewed must NOT be called when every signed URL fails',
        );

        // 4. Prefetch still skips markAlbumViewed even when signing succeeds
        events.length = 0;
        failAllSigning = false;
        const prefetchRes = await fetch(
            `${baseUrl}/api/gallery/previews?prefix=2026/trip/&limit=1&offset=0&prefetch=1`,
        );
        assert.equal(prefetchRes.status, 200);
        await prefetchRes.json();
        assert.equal(
            events.some((e) => e.startsWith('viewed:')),
            false,
        );
    });
});

test('Review #23: GET /api/share/:token supports ?type=video pagination, videoTotal/allTotal, and skips views_count on type=video', async () => {
    let viewsCount = 0;
    const signedKeys = [];
    const shareApp = express();
    shareApp.use(
        '/api/share',
        createShareRouter({
            resolveActiveShareByToken: async (_tok, opts = {}) => {
                if (opts.incrementViews) {
                    viewsCount += 1;
                }
                return {
                    id: 'share-video-1',
                    folderPath: '2026/trip',
                    cardTitle: 'Trip',
                    cardYear: 2026,
                    allowDownload: false,
                    expiresAt: '2099-01-01T00:00:00.000Z',
                };
            },
            getFolderPreviews: async () => [
                { key: 'preview/2026/trip/1.webp', etag: 'e1', size: 10 },
                { key: 'preview/2026/trip/2.webp', etag: 'e2', size: 10 },
                {
                    key: 'preview/2026/trip/video_3.webp',
                    etag: 'ev3',
                    size: 20,
                },
                { key: 'preview/2026/trip/4.webp', etag: 'e4', size: 10 },
                {
                    key: 'preview/2026/trip/video_5.webp',
                    etag: 'ev5',
                    size: 20,
                },
            ],
            getMediaMetadataForPreviews: async () => new Map(),
            getSignedUrlForKey: async (key) => {
                signedKeys.push(key);
                return `https://s3.example/${key}`;
            },
        }),
    );

    await withTestServer(shareApp, async (baseUrl) => {
        // 1. Default page 1 (limit=2) contains only photos, yet exposes videoTotal=2 & allTotal=5
        const r1 = await (
            await fetch(`${baseUrl}/api/share/tokenvid123?limit=2&offset=0`)
        ).json();
        assert.equal(viewsCount, 1);
        assert.equal(r1.items.length, 2);
        assert.equal(r1.total, 5);
        assert.equal(r1.allTotal, 5);
        assert.equal(r1.videoTotal, 2);
        assert.equal(r1.hasMore, true);
        assert.equal(r1.nextOffset, 2);

        // 2. ?type=video&limit=1&offset=0 returns only video_3, does NOT inflate viewsCount, and signs only video_3
        signedKeys.length = 0;
        const rv1 = await (
            await fetch(
                `${baseUrl}/api/share/tokenvid123?type=video&limit=1&offset=0`,
            )
        ).json();
        assert.equal(viewsCount, 1);
        assert.equal(rv1.total, 2);
        assert.equal(rv1.videoTotal, 2);
        assert.equal(rv1.allTotal, 5);
        assert.equal(rv1.items.length, 1);
        assert.equal(rv1.items[0].key, 'preview/2026/trip/video_3.webp');
        assert.equal(rv1.hasMore, true);
        assert.equal(rv1.nextOffset, 1);
        assert.deepEqual(signedKeys, ['preview/2026/trip/video_3.webp']);

        // 3. ?type=video&limit=1&offset=1 returns video_5 and ends pagination cleanly
        const rv2 = await (
            await fetch(
                `${baseUrl}/api/share/tokenvid123?type=video&limit=1&offset=1`,
            )
        ).json();
        assert.equal(rv2.items.length, 1);
        assert.equal(rv2.items[0].key, 'preview/2026/trip/video_5.webp');
        assert.equal(rv2.hasMore, false);
        assert.equal(rv2.nextOffset, null);
    });
});

test('Review #32: handleMediaUploadRequest records explicit outcome: "fail" on Missing path, No file uploaded, and 0-accepted-files upload rejections', async () => {
    const logged = [];
    const mockLogAction = (_req, action, extra, opts = {}) => {
        logged.push({ action, extra, opts });
    };

    // 1. Missing path -> 400 with explicit outcome: 'fail'
    const resMissingPath = makeResMock();
    await handleMediaUploadRequest(
        {
            body: { path: '../invalid' },
            session: { user: { id: 1, username: 'admin', role: 'admin' } },
            files: {},
        },
        resMissingPath,
        { deps: { logAction: mockLogAction } },
    );
    assert.equal(resMissingPath.statusCode, 400);
    assert.equal(logged.at(-1)?.action, 'Missing path');
    assert.equal(logged.at(-1)?.opts?.outcome, 'fail');

    // 2. No file uploaded -> 400 with explicit outcome: 'fail'
    const resNoFile = makeResMock();
    await handleMediaUploadRequest(
        {
            body: { path: '2026/trip' },
            session: { user: { id: 1, username: 'admin', role: 'admin' } },
            files: { image: [] },
        },
        resNoFile,
        { deps: { logAction: mockLogAction } },
    );
    assert.equal(resNoFile.statusCode, 400);
    assert.equal(logged.at(-1)?.action, 'No file uploaded');
    assert.equal(logged.at(-1)?.opts?.outcome, 'fail');

    // 3. 0-accepted-files rejection -> 400 with explicit outcome: 'fail'
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gallery-fail-'));
    const badFilePath = path.join(tmpDir, 'bad.jpg');
    await fs.writeFile(badFilePath, Buffer.from('<svg></svg>', 'utf8'));
    const resZeroAccepted = makeResMock();
    await handleMediaUploadRequest(
        {
            body: { path: '2026/trip' },
            session: { user: { id: 1, username: 'admin', role: 'admin' } },
            files: {
                image: [
                    {
                        originalname: 'bad.jpg',
                        mimetype: 'image/jpeg',
                        path: badFilePath,
                        size: 11,
                    },
                ],
            },
            _uploadTempDir: tmpDir,
        },
        resZeroAccepted,
        {
            deps: {
                logAction: mockLogAction,
                getCardByPath: async () => ({ id: 1, path: '2026/trip' }),
                uploadToS3: async () => {},
                uploadFileToS3: async () => {},
                setJobProgress: async () => {},
                publishPhotoJob: async () => {},
            },
        },
    );
    assert.equal(resZeroAccepted.statusCode, 400);
    const zeroEntry = logged.at(-1);
    assert.equal(zeroEntry?.action, 'Загрузка файлов');
    assert.equal(zeroEntry?.opts?.outcome, 'fail');
    assert.equal(zeroEntry?.opts?.meta?.uploaded, 0);

    // 4. Successful upload MUST NOT set outcome: 'fail'
    const tmpOkDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gallery-ok-'));
    const okFilePath = path.join(tmpOkDir, 'ok.jpg');
    const tinyJpg = Buffer.from([
        0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
        0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
    ]);
    await fs.writeFile(okFilePath, tinyJpg);
    const resOk = makeResMock();
    await handleMediaUploadRequest(
        {
            body: { path: '2026/trip' },
            session: { user: { id: 1, username: 'admin', role: 'admin' } },
            files: {
                image: [
                    {
                        originalname: 'ok.jpg',
                        mimetype: 'image/jpeg',
                        path: okFilePath,
                        size: tinyJpg.length,
                    },
                ],
            },
            _uploadTempDir: tmpOkDir,
        },
        resOk,
        {
            deps: {
                logAction: mockLogAction,
                getCardByPath: async () => ({ id: 1, path: '2026/trip' }),
                uploadToS3: async () => ({ ETag: '"ok"' }),
                uploadFileToS3: async () => ({ ETag: '"ok"' }),
                setJobProgress: async () => {},
                publishPhotoJob: async () => {},
                stripGpsOnUpload: false,
            },
        },
    );
    assert.equal(resOk.statusCode, 200);
    const okEntry = logged.at(-1);
    assert.equal(okEntry?.action, 'Загрузка файлов');
    assert.notEqual(okEntry?.opts?.outcome, 'fail');
    assert.equal(okEntry?.opts?.meta?.uploaded, 1);
});

after(async () => {
    await closeRedisClient().catch(() => {});
    await pool.end().catch(() => {});
});
