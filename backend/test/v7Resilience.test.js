import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    stripControlAndBidi,
    truncateCodePoints,
} from '../utils/textSanitize.js';
import { createCard, normalizeMapLabel } from '../utils/cardsStore.js';
import { sanitizeShareLabel } from '../utils/shareStore.js';
import { sanitizeUploadTokenLabel } from '../utils/uploadTokenStore.js';
import { normalizeRateLimitKey, rateLimit } from '../utils/rateLimit.js';
import { createHelloRouter } from '../routes/hello.js';
import { createGalleryRouter } from '../routes/gallery.js';
import {
    batchSetMediaLocationRequest,
    clearMediaLocationRequest,
    computeServerHealth,
    createV4GalleryEditRouter,
} from '../routes/galleryEdit.js';
import { createAdminRouter } from '../routes/admin.js';
import {
    DB_BACKUP_LAST_STATUS_KEY,
    executeClaimedJob,
    formatSafeWorkerErrorSummary,
    handleDroppedJob,
    saveDbBackupLastStatus,
} from '../worker.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(BACKEND_ROOT, '..');

function hasLoneSurrogate(str) {
    for (let i = 0; i < str.length; i += 1) {
        const code = str.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
            const next = str.charCodeAt(i + 1);
            if (!(next >= 0xdc00 && next <= 0xdfff)) {
                return true;
            }
            i += 1;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
            return true;
        }
    }
    return false;
}

async function startTestServer(app) {
    return new Promise((resolve) => {
        const server = app.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve({
                server,
                baseUrl: `http://127.0.0.1:${addr.port}`,
            });
        });
    });
}

async function stopTestServer(server) {
    return new Promise((resolve) => {
        server.close(() => resolve());
    });
}

// --- 1. textSanitize.js: BiDi / C0 / C1 stripping & code-point-safe truncation ---

test('V7 textSanitize: stripControlAndBidi removes C0/C1/DEL/BiDi and normalizes whitespace while keeping emojis', () => {
    const raw =
        'Отпуск\x00\x07\x1b\x7f\x80\x85\x9f\u061c\u200e\u200f\u202a\u202e\u2066\u2069\tна\r\nморе 🌅🏖️';
    const cleaned = stripControlAndBidi(raw);
    assert.equal(cleaned, 'Отпуск на  море 🌅🏖️');
    assert.equal(hasLoneSurrogate(cleaned), false);
    assert.equal(stripControlAndBidi(null), '');
    assert.equal(stripControlAndBidi(undefined), '');
});

test('V7 textSanitize: truncateCodePoints never splits UTF-16 surrogate-pair emojis', () => {
    const emojis = '🌅'.repeat(50); // 100 UTF-16 code units, 50 code points
    const truncated = truncateCodePoints(emojis, 40);
    assert.equal(Array.from(truncated).length, 40);
    assert.equal(truncated.length, 80);
    assert.equal(hasLoneSurrogate(truncated), false);

    // Boundary case: ASCII prefix + surrogate pair right across maxCodePoints
    const mixed = `${'a'.repeat(9)}🏖${'b'.repeat(5)}`;
    const cut10 = truncateCodePoints(mixed, 10);
    assert.equal(cut10, `${'a'.repeat(9)}🏖`);
    assert.equal(hasLoneSurrogate(cut10), false);

    assert.equal(truncateCodePoints('short', 20), 'short');
    assert.equal(truncateCodePoints('abc', 0), '');
    assert.equal(truncateCodePoints('abc', -5), '');
    assert.equal(truncateCodePoints('abc', Number.NaN), '');
    assert.equal(truncateCodePoints(null, 10), '');
});

// --- 2. Store-level Unicode code-point & BiDi safety ---

test('V7 stores: cardsStore, shareStore & uploadTokenStore preserve emoji surrogate pairs and strip BiDi/C1', async () => {
    // cardsStore.normalizeMapLabel: 80 emojis = 160 UTF-16 units but 80 code points -> accepted!
    const exact80Emoji = '🌅'.repeat(80);
    assert.equal(
        normalizeMapLabel(`\u202e\x85${exact80Emoji}\u2066`),
        exact80Emoji,
    );
    assert.throws(
        () => normalizeMapLabel('🌅'.repeat(81)),
        /mapLabel.*80|<= 80|80/i,
    );
    assert.equal(normalizeMapLabel('\u202e\x07\x9f   '), null);

    // cardsStore.createCard -> normalizeCardTitle truncates by 120 code points without lone surrogates
    const insertedParams = [];
    const mockClient = {
        query: async (sql, params) => {
            if (/INSERT INTO cards/i.test(sql)) {
                insertedParams.push(params);
                return {
                    rows: [
                        {
                            id: 77,
                            path: '2026/emoji',
                            year: 2026,
                            category: 'emoji',
                            title: params[2],
                            preview_key: null,
                            preview_etag: null,
                            sort_order: 1,
                            image_count: 0,
                            video_count: 0,
                            map_enabled: true,
                            map_lat: null,
                            map_lon: null,
                            map_label: null,
                            created_at: new Date().toISOString(),
                            updated_at: new Date().toISOString(),
                        },
                    ],
                };
            }
            if (/information_schema/i.test(sql)) {
                return {
                    rows: [
                        { column_name: 'preview_etag' },
                        { column_name: 'video_count' },
                        { column_name: 'map_enabled' },
                        { column_name: 'map_lat' },
                        { column_name: 'map_lon' },
                        { column_name: 'map_label' },
                    ],
                };
            }
            if (/SELECT COALESCE\(MAX/i.test(sql)) {
                return { rows: [{ next_order: 1 }] };
            }
            return { rows: [] };
        },
        release: () => {},
    };
    const mockPool = {
        query: mockClient.query,
        connect: async () => mockClient,
    };
    const created = await createCard(
        {
            path: '2026/emoji',
            title: `\u202e\x80${'🌅'.repeat(130)}\u2069`,
        },
        {
            pool: mockPool,
            invalidateCardExistsCache: () => {},
        },
    );
    assert.equal(Array.from(created.title).length, 120);
    assert.equal(hasLoneSurrogate(created.title), false);
    assert.equal(created.title.includes('\u202e'), false);

    // shareStore.sanitizeShareLabel: 150 emojis -> 80 well-formed code points
    const shareLabel = sanitizeShareLabel(`\u202e\x90${'🏖'.repeat(150)}\x07`);
    assert.equal(Array.from(shareLabel).length, 80);
    assert.equal(hasLoneSurrogate(shareLabel), false);
    assert.equal(sanitizeShareLabel('\u202e\u200f\x85  '), null);

    // uploadTokenStore.sanitizeUploadTokenLabel: 100 emojis -> 60 well-formed code points
    const tokenLabel = sanitizeUploadTokenLabel(
        `\u2066\x88${'📸'.repeat(100)}\u202e`,
    );
    assert.equal(Array.from(tokenLabel).length, 60);
    assert.equal(hasLoneSurrogate(tokenLabel), false);
    const fallbackLabel = sanitizeUploadTokenLabel('\u202e\x00\x9f   ');
    assert.ok(fallbackLabel && !fallbackLabel.includes('\u202e'));
});

// --- 3. Shared Wi-Fi user-keyed uploadRateLimiter + per-IP abuse cap ---

test('V7 uploadRateLimiter: isolates authenticated users on shared NAT IP while enforcing per-IP abuse cap', () => {
    // 1. Verify production source wiring in galleryEdit.js
    const galleryEditSrc = fs.readFileSync(
        path.join(BACKEND_ROOT, 'routes', 'galleryEdit.js'),
        'utf8',
    );
    assert.match(
        galleryEditSrc,
        /const UPLOAD_IP_RATE_LIMIT_MAX = Math\.max\(UPLOAD_RATE_LIMIT_MAX \* 3, 90\);/,
    );
    assert.match(galleryEditSrc, /`upload:user:\$\{String\(uid\)\.trim\(\)\}`/);
    assert.match(galleryEditSrc, /`upload:ip-cap:\$\{normalizeRateLimitKey\(/);
    assert.match(
        galleryEditSrc,
        /function uploadRateLimiter\(req, res, next\)\s*\{[\s\S]*?uploadPerUserRateLimiter\(req, res,[\s\S]*?uploadPerIpCapRateLimiter\(req, res, next\)/,
    );

    // 2. Runtime behavior of the exact composed rateLimit architecture
    const perUser = rateLimit({
        windowMs: 60_000,
        max: 2,
        keyGenerator: (req) => {
            const uid = req.session?.user?.id;
            return uid !== undefined && uid !== null
                ? `upload:user:${uid}`
                : `upload:ip:${normalizeRateLimitKey(req.ip || 'unknown')}`;
        },
    });
    const perIpCap = rateLimit({
        windowMs: 60_000,
        max: 5,
        keyGenerator: (req) =>
            `upload:ip-cap:${normalizeRateLimitKey(req.ip || 'unknown')}`,
    });

    function runComposed(req) {
        let passed = false;
        let status = 200;
        let retryAfter = null;
        const res = {
            setHeader(k, v) {
                if (String(k).toLowerCase() === 'retry-after') {
                    retryAfter = v;
                }
            },
            set(k, v) {
                this.setHeader(k, v);
            },
            status(code) {
                status = code;
                return this;
            },
            json() {
                return this;
            },
        };
        perUser(req, res, (err) => {
            if (err) {
                return;
            }
            perIpCap(req, res, (err2) => {
                if (!err2) {
                    passed = true;
                }
            });
        });
        return { passed, status, retryAfter };
    }

    try {
        const sharedIp = '198.51.100.42';
        // User 1 uses 2/2 quota -> 3rd blocked for User 1
        assert.equal(
            runComposed({ ip: sharedIp, session: { user: { id: 1 } } }).passed,
            true,
        );
        assert.equal(
            runComposed({ ip: sharedIp, session: { user: { id: 1 } } }).passed,
            true,
        );
        const u1Blocked = runComposed({
            ip: sharedIp,
            session: { user: { id: 1 } },
        });
        assert.equal(u1Blocked.passed, false);
        assert.equal(u1Blocked.status, 429);
        assert.ok(Number(u1Blocked.retryAfter) >= 1);

        // User 2 on the EXACT SAME Wi-Fi IP still succeeds!
        assert.equal(
            runComposed({ ip: sharedIp, session: { user: { id: 2 } } }).passed,
            true,
        );
        assert.equal(
            runComposed({ ip: sharedIp, session: { user: { id: 2 } } }).passed,
            true,
        );

        // User 3 on same IP gets 1 request (total IP hits = 5), then 2nd request hits IP abuse cap
        assert.equal(
            runComposed({ ip: sharedIp, session: { user: { id: 3 } } }).passed,
            true,
        );
        const ipCapHit = runComposed({
            ip: sharedIp,
            session: { user: { id: 3 } },
        });
        assert.equal(ipCapHit.passed, false);
        assert.equal(ipCapHit.status, 429);
    } finally {
        perUser.stop();
        perIpCap.stop();
    }
});

// --- 4. FOLDER_BUSY guards & machine error codes across gallery.js and galleryEdit.js ---

test('V7 FOLDER_BUSY & error codes: media-caption, media-location batch/clear, saved places quota & Retry-After', async () => {
    // 4A. PUT /api/gallery/media-caption blocks with 409 FOLDER_BUSY during reorder/reconcile & sanitizes BiDi
    const requestedJobTypes = [];
    const savedCaptions = [];
    const busySet = new Set(['2026/trip']);
    const galleryApp = express();
    galleryApp.use(express.json());
    galleryApp.use((req, _res, next) => {
        req.session = { user: { id: 5, username: 'mom', role: 'user' } };
        next();
    });
    galleryApp.use(
        '/api/gallery',
        createGalleryRouter({
            lookupActiveCard: async (folder) => ({
                id: 1,
                path: folder,
                title: 'Trip',
            }),
            getFoldersWithActiveJobs: async (types) => {
                requestedJobTypes.push(types);
                return busySet;
            },
            setMediaCaption: async (key, caption, actor) => {
                savedCaptions.push({ key, caption, actor });
                return { ok: true, caption, captionUpdatedBy: actor };
            },
            logAction: () => {},
            notifyMediaCaption: null,
        }),
    );

    const { server: gServer, baseUrl: gUrl } =
        await startTestServer(galleryApp);
    try {
        // Busy folder -> 409 FOLDER_BUSY
        const busyRes = await fetch(`${gUrl}/api/gallery/media-caption`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                key: 'preview/2026/trip/1.webp',
                caption: 'Привет 🌅',
            }),
        });
        assert.equal(busyRes.status, 409);
        const busyBody = await busyRes.json();
        assert.equal(busyBody.code, 'FOLDER_BUSY');
        assert.deepEqual(requestedJobTypes[0], [
            'gallery-reorder',
            'gallery-reconcile',
        ]);
        assert.equal(savedCaptions.length, 0);

        // Non-busy folder -> 200 and BiDi/C1 stripped
        busySet.clear();
        const okRes = await fetch(`${gUrl}/api/gallery/media-caption`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                key: 'preview/2026/trip/1.webp',
                caption: '\u202e\x85Закат у моря 🌅\u2066',
            }),
        });
        assert.equal(okRes.status, 200);
        assert.equal(savedCaptions.length, 1);
        assert.equal(savedCaptions[0].caption, 'Закат у моря 🌅');
        assert.equal(hasLoneSurrogate(savedCaptions[0].caption), false);
    } finally {
        await stopTestServer(gServer);
    }

    // 4B. batchSetMediaLocationRequest & clearMediaLocationRequest return 409 FOLDER_BUSY / 404 ALBUM_NOT_FOUND
    const locBusy = await batchSetMediaLocationRequest({
        body: {
            folderPath: '2026/trip',
            keys: ['preview/2026/trip/1.webp'],
            latitude: 43.58,
            longitude: 39.72,
        },
        deps: {
            getCardByPath: async () => ({ id: 1, path: '2026/trip' }),
            getFoldersWithActiveJobs: async () => new Set(['2026/trip']),
        },
    });
    assert.equal(locBusy.ok, false);
    assert.equal(locBusy.httpStatus, 409);
    assert.equal(locBusy.code, 'FOLDER_BUSY');

    const locNotFound = await batchSetMediaLocationRequest({
        body: {
            folderPath: '2026/missing',
            keys: ['preview/2026/missing/1.webp'],
            latitude: 43.58,
            longitude: 39.72,
        },
        deps: {
            getCardByPath: async () => null,
        },
    });
    assert.equal(locNotFound.ok, false);
    assert.equal(locNotFound.httpStatus, 404);
    assert.equal(locNotFound.code, 'ALBUM_NOT_FOUND');

    const clearBusy = await clearMediaLocationRequest({
        rawKey: 'preview/2026/trip/1.webp',
        deps: {
            getCardByPath: async () => ({ id: 1, path: '2026/trip' }),
            getFoldersWithActiveJobs: async () => new Set(['2026/trip']),
        },
    });
    assert.equal(clearBusy.ok, false);
    assert.equal(clearBusy.httpStatus, 409);
    assert.equal(clearBusy.code, 'FOLDER_BUSY');

    // 4C. createV4GalleryEditRouter HTTP propagation of FOLDER_BUSY & QUOTA_REACHED
    const v4App = express();
    v4App.use(express.json());
    v4App.use((req, _res, next) => {
        req.session = { user: { id: 1, username: 'admin', role: 'admin' } };
        next();
    });
    v4App.use(
        '/api/gallery',
        createV4GalleryEditRouter({
            getCardByPath: async () => ({ id: 1, path: '2026/trip' }),
            getFoldersWithActiveJobs: async () => new Set(['2026/trip']),
            createSavedPlace: async () => {
                const err = new Error('Достигнут лимит сохранённых мест');
                err.httpStatus = 409;
                throw err;
            },
            logAction: () => {},
        }),
    );

    const { server: v4Server, baseUrl: v4Url } = await startTestServer(v4App);
    try {
        const batchRes = await fetch(
            `${v4Url}/api/gallery/media-location/batch`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    folderPath: '2026/trip',
                    keys: ['preview/2026/trip/1.webp'],
                    latitude: 43.58,
                    longitude: 39.72,
                }),
            },
        );
        assert.equal(batchRes.status, 409);
        assert.equal((await batchRes.json()).code, 'FOLDER_BUSY');

        const clearRes = await fetch(
            `${v4Url}/api/gallery/media-location/clear`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ key: 'preview/2026/trip/1.webp' }),
            },
        );
        assert.equal(clearRes.status, 409);
        assert.equal((await clearRes.json()).code, 'FOLDER_BUSY');

        const placeQuotaRes = await fetch(`${v4Url}/api/gallery/places`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                name: 'Сочи',
                latitude: 43.58,
                longitude: 39.72,
            }),
        });
        assert.equal(placeQuotaRes.status, 409);
        assert.equal((await placeQuotaRes.json()).code, 'PLACES_LIMIT_REACHED');
    } finally {
        await stopTestServer(v4Server);
    }

    // 4D. Structural contract for Retry-After & machine error codes in galleryEdit.js
    const geSrc = fs.readFileSync(
        path.join(BACKEND_ROOT, 'routes', 'galleryEdit.js'),
        'utf8',
    );
    const retryAfter60Matches = geSrc.match(/res\.set\('Retry-After', '60'\)/g);
    assert.ok(
        (retryAfter60Matches?.length || 0) >= 4,
        'All video concurrency 429 paths must emit Retry-After: 60',
    );
    assert.match(geSrc, /res\.set\('Retry-After', '3'\)/);
    for (const code of [
        'ALBUM_NOT_FOUND',
        'DUPLICATE_PATH',
        'LOW_DISK_SPACE',
        'VIDEO_SLOTS_FULL',
        'QUOTA_REACHED',
        'FOLDER_BUSY',
    ]) {
        assert.ok(
            geSrc.includes(`'${code}'`),
            `galleryEdit.js must emit stable machine code ${code}`,
        );
    }
    // DELETE /cards-admin/:id checks ACTIVE_FOLDER_CONFLICT_JOB_TYPES before deleteCard
    assert.match(
        geSrc,
        /router\.delete\('\/cards-admin\/:id'[\s\S]*?getFoldersWithActiveJobs\(\s*ACTIVE_FOLDER_CONFLICT_JOB_TYPES[\s\S]*?code:\s*'FOLDER_BUSY'[\s\S]*?deleteCard\(req\.params\.id\)/,
    );
});

// --- 5. db_backup_last_status persistence, redaction & Admin API exposure ---

test('V7 db_backup_last_status: saveDbBackupLastStatus & worker redact secrets and admin routes expose lastStatus', async () => {
    const dbStore = new Map();
    const mockQuery = async (sql, params = []) => {
        if (/INSERT INTO public\.app_settings/i.test(sql)) {
            dbStore.set(params[0], params[1]);
            return { rows: [], rowCount: 1 };
        }
        if (/SELECT value[\s\S]*FROM public\.app_settings/i.test(sql)) {
            const val = dbStore.get(params[0]);
            return { rows: val !== undefined ? [{ value: val }] : [] };
        }
        return { rows: [], rowCount: 0 };
    };

    // 5A. saveDbBackupLastStatus sanitizes ok + path-traversal fileName
    const okSaved = await saveDbBackupLastStatus(
        {
            status: 'ok',
            at: '2026-12-30T10:00:00Z',
            fileName: '../../secret/path/gallery-2026-12-30.dump.enc',
            error: 'should-be-ignored-on-ok',
        },
        { query: mockQuery },
    );
    assert.equal(okSaved.status, 'ok');
    assert.equal(okSaved.fileName, 'gallery-2026-12-30.dump.enc');
    assert.equal(okSaved.error, null);

    // 5B. saveDbBackupLastStatus strips unsafe chars/spaces/slashes/secrets on error
    const errSaved = await saveDbBackupLastStatus(
        {
            status: 'error',
            error: 'Error:ECONNREFUSED postgres://admin:s3cr3t@10.0.0.5/db\n at /app/secret.js:12',
        },
        { query: mockQuery },
    );
    assert.equal(errSaved.status, 'error');
    assert.match(errSaved.error, /^[A-Za-z0-9_.:-]+$/);
    assert.equal(errSaved.error.includes(' '), false);
    assert.equal(errSaved.error.includes('/'), false);

    // 5C. formatSafeWorkerErrorSummary never leaks error.message credentials
    const secretErr = new Error(
        'pg_dump failed: postgres://user:TOP_SECRET_PASSWORD@db.internal:5432/gallery',
    );
    secretErr.code = 'ECONNREFUSED';
    const safeSummary = formatSafeWorkerErrorSummary(secretErr);
    assert.equal(safeSummary, 'Error:ECONNREFUSED');
    assert.equal(safeSummary.includes('TOP_SECRET_PASSWORD'), false);
    assert.equal(safeSummary.includes('db.internal'), false);

    // 5D. executeClaimedJob persists ok on db-backup completion & redacted error on permanent/dropped failure
    const workerPersisted = [];
    const okOutcome = await executeClaimedJob(
        {
            id: 901,
            payload: { jobType: 'db-backup', triggeredBy: 'admin' },
            attempts: 1,
            lock_token: 'tok-ok',
        },
        {
            runDbBackupToS3: async () => ({
                fileName: 'db-2026-12-30.dump.enc',
                sizeBytes: 4096,
            }),
            touchJobLock: async () => true,
            completeJob: async () => true,
            saveDbBackupLastStatus: async (rec) => {
                workerPersisted.push(rec);
            },
        },
    );
    assert.equal(okOutcome.action, 'completed');
    assert.equal(workerPersisted.length, 1);
    assert.equal(workerPersisted[0].status, 'ok');
    assert.equal(workerPersisted[0].fileName, 'db-2026-12-30.dump.enc');

    const permErr = new Error(
        'Fatal S3 auth error: AWS_SECRET=SUPER_PRIVATE_KEY',
    );
    permErr.code = 'AccessDenied';
    permErr.permanent = true;
    const failOutcome = await executeClaimedJob(
        {
            id: 902,
            payload: { jobType: 'db-backup', triggeredBy: 'admin' },
            attempts: 1,
            lock_token: 'tok-fail',
        },
        {
            maxAttempts: 1,
            runDbBackupToS3: async () => {
                throw permErr;
            },
            touchJobLock: async () => true,
            completeJob: async () => true,
            saveDbBackupLastStatus: async (rec) => {
                workerPersisted.push(rec);
            },
        },
    );
    assert.equal(failOutcome.action, 'failed');
    const lastFail = workerPersisted[workerPersisted.length - 1];
    assert.equal(lastFail.status, 'error');
    assert.equal(lastFail.error.includes('SUPER_PRIVATE_KEY'), false);

    // handleDroppedJob also persists status when called directly
    const droppedPersisted = [];
    await handleDroppedJob({ jobType: 'db-backup' }, 'db-backup', {
        saveDbBackupLastStatus: async (rec) => {
            droppedPersisted.push(rec);
        },
        warn: () => {},
        error: () => {},
    });
    assert.equal(droppedPersisted.length, 1);
    assert.equal(droppedPersisted[0].status, 'error');

    // 5E. Admin endpoints expose backups.lastStatus on BOTH /control-overview and /backups
    dbStore.set(
        DB_BACKUP_LAST_STATUS_KEY,
        JSON.stringify({
            status: 'error',
            at: '2026-12-30T11:00:00.000Z',
            fileName: null,
            error: 'Error:AccessDenied',
        }),
    );

    const adminApp = express();
    adminApp.use(express.json());
    adminApp.use((req, _res, next) => {
        req.session = { user: { id: 1, username: 'admin', role: 'admin' } };
        next();
    });
    adminApp.use(
        '/api/admin',
        createAdminRouter({
            query: mockQuery,
            ensureSchema: async () => {},
            listActiveShareLinks: async () => [],
            listActiveUploadTokens: async () => [],
            listPendingDeletedPreviews: async () => [],
            listCards: async () => [],
            getDbBackupConfig: () => ({
                enabled: true,
                retentionDays: 14,
                prefix: 'db-backups/',
                intervalHours: 24,
            }),
            listS3DbBackups: async () => [
                {
                    key: 'db-backups/gallery-2026.dump.enc',
                    fileName: 'gallery-2026.dump.enc',
                    sizeBytes: 2048,
                    lastModified: '2026-12-29T03:00:00.000Z',
                },
            ],
            getActiveDbBackupJob: async () => null,
            logAction: () => {},
        }),
    );

    const { server: aServer, baseUrl: aUrl } = await startTestServer(adminApp);
    try {
        const overviewRes = await fetch(`${aUrl}/api/admin/control-overview`);
        assert.equal(overviewRes.status, 200);
        const overviewJson = await overviewRes.json();
        assert.deepEqual(overviewJson.backups.lastStatus, {
            status: 'error',
            at: '2026-12-30T11:00:00.000Z',
            fileName: null,
            error: 'Error:AccessDenied',
        });

        const backupsRes = await fetch(`${aUrl}/api/admin/backups`);
        assert.equal(backupsRes.status, 200);
        const backupsJson = await backupsRes.json();
        assert.deepEqual(backupsJson.lastStatus, {
            status: 'error',
            at: '2026-12-30T11:00:00.000Z',
            fileName: null,
            error: 'Error:AccessDenied',
        });

        // Malformed JSON in app_settings gracefully degrades to null
        dbStore.set(DB_BACKUP_LAST_STATUS_KEY, '{broken-json');
        const brokenRes = await fetch(`${aUrl}/api/admin/backups`);
        assert.equal(brokenRes.status, 200);
        assert.equal((await brokenRes.json()).lastStatus, null);
    } finally {
        await stopTestServer(aServer);
    }
});

// --- 6. GET /api/hello DB health check (200 ok, 503 degraded on error & timeout) ---

test('V7 /api/hello: returns 200 when SELECT 1 succeeds, 503 degraded on DB error or timeout without leaking details', async () => {
    // 6A. Healthy DB
    const okApp = express();
    okApp.use(
        '/api',
        createHelloRouter({
            query: async (sql) => {
                assert.equal(sql, 'SELECT 1');
                return { rows: [{ '?column?': 1 }] };
            },
        }),
    );
    const { server: okServer, baseUrl: okUrl } = await startTestServer(okApp);
    try {
        const res = await fetch(`${okUrl}/api/hello`);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.deepEqual(await res.json(), {
            message: 'Hello from backend!',
            status: 'ok',
        });
    } finally {
        await stopTestServer(okServer);
    }

    // 6B. DB error -> 503 degraded, no secret leak
    const errApp = express();
    errApp.use(
        '/api',
        createHelloRouter({
            query: async () => {
                throw new Error(
                    'password authentication failed for user "pg_secret_user"',
                );
            },
        }),
    );
    const { server: errServer, baseUrl: errUrl } =
        await startTestServer(errApp);
    try {
        const res = await fetch(`${errUrl}/api/hello`);
        assert.equal(res.status, 503);
        const text = await res.text();
        assert.equal(text.includes('pg_secret_user'), false);
        assert.deepEqual(JSON.parse(text), { status: 'degraded' });
    } finally {
        await stopTestServer(errServer);
    }

    // 6C. DB hang past timeoutMs -> 503 degraded quickly
    let releaseHungQuery = null;
    const timeoutApp = express();
    timeoutApp.use(
        '/api',
        createHelloRouter({
            timeoutMs: 60,
            query: () =>
                new Promise((resolve) => {
                    releaseHungQuery = resolve;
                }),
        }),
    );
    const { server: toServer, baseUrl: toUrl } =
        await startTestServer(timeoutApp);
    try {
        const started = Date.now();
        const res = await fetch(`${toUrl}/api/hello`);
        const elapsedMs = Date.now() - started;
        assert.equal(res.status, 503);
        assert.deepEqual(await res.json(), { status: 'degraded' });
        assert.ok(
            elapsedMs < 1500,
            `Expected prompt timeout response, got ${elapsedMs}ms`,
        );
    } finally {
        if (releaseHungQuery) {
            releaseHungQuery({ rows: [] });
        }
        await stopTestServer(toServer);
    }
});

// --- 7. computeServerHealth oldestQueuedSec & Compose MIN_TMP_FREE_MB ---

test('V7 server-health & infra: oldestQueuedSec clamps cleanly, excludes internalSweep, and Compose forwards MIN_TMP_FREE_MB', async () => {
    let seenSql = '';
    const busy = await computeServerHealth({
        statfs: async () => ({ bavail: 15 * 1024 * 1024, bsize: 1024 }),
        query: async (sql) => {
            seenSql = sql;
            return {
                rows: [
                    {
                        active_jobs: 1,
                        queued_jobs: 2,
                        oldest_queued_sec: 145,
                    },
                ],
            };
        },
        countActiveMultipartSessions: async () => 0,
        activeVideoUploads: 0,
        maxConcurrentVideoUploads: 2,
    });
    assert.equal(busy.oldestQueuedSec, 145);
    assert.equal(busy.status, 'busy');
    assert.match(seenSql, /internalSweep/);

    const clamped = await computeServerHealth({
        statfs: async () => ({ bavail: 15 * 1024 * 1024, bsize: 1024 }),
        query: async () => ({
            rows: [
                {
                    active_jobs: 0,
                    queued_jobs: 0,
                    oldest_queued_sec: -42,
                },
            ],
        }),
        countActiveMultipartSessions: async () => 0,
        activeVideoUploads: 0,
        maxConcurrentVideoUploads: 2,
    });
    assert.equal(clamped.oldestQueuedSec, 0);
    assert.equal(clamped.status, 'idle');

    const composeSrc = fs.readFileSync(
        path.join(REPO_ROOT, 'docker-compose.yaml'),
        'utf8',
    );
    assert.match(
        composeSrc,
        /backend:[\s\S]*?MIN_TMP_FREE_MB=\$\{MIN_TMP_FREE_MB:-1024\}/,
    );
});
