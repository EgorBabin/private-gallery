import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import express from 'express';

import pool from '../db.js';
import { sweepExpiredMultipartUploads } from '../workers/multipartSweeper.js';
import {
    DB_BACKUP_JOB_TYPE,
    getDbBackupConfig,
    isBackupEncryptionRequired,
    isDbBackupAllowUnencrypted,
    isDbBackupBlockedByMissingKey,
    isDbBackupS3Enabled,
    runDbBackupToS3,
} from '../utils/dbBackup.js';
import { isPermanentJobError } from '../utils/jobErrors.js';
import { executeClaimedJob, startDbBackupScheduler } from '../worker.js';
import {
    buildUploadPerUserRateLimitKey,
    createV4GalleryEditRouter,
    handleCreateUploadToken,
    handleUpdateCardAdmin,
    uploadRateLimiter,
} from '../routes/galleryEdit.js';
import { UploadTokenLimitError } from '../utils/uploadTokenStore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(BACKEND_ROOT, '..');

async function withTestServer(app, fn) {
    const server = await new Promise((resolve) => {
        const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
    });
    const { port } = server.address();
    try {
        return await fn(`http://127.0.0.1:${port}`);
    } finally {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
    }
}

function createFakePgDumpSpawn(
    sqlContent = '-- SQL dump\nSELECT 1;\n',
    onSpawn = null,
) {
    return (cmd, args, options) => {
        if (typeof onSpawn === 'function') {
            onSpawn({ cmd, args, options });
        }
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => {
            child.stdout.end();
            child.stderr.end();
            process.nextTick(() => child.emit('close', null, 'SIGTERM'));
        };
        process.nextTick(() => {
            child.stderr.end();
            child.stdout.write(Buffer.from(sqlContent, 'utf8'));
            child.stdout.end();
            process.nextTick(() => child.emit('close', 0, null));
        });
        return child;
    };
}

// =========================================================================
// 1. HIGH (#613 #1): multipartSweeper NEVER deletes permanent original_video/ on status='error'
// =========================================================================

test('V8 #613-1 multipartSweeper: preserves permanent original_video/ on status=error while cleaning temp processing/source/', async () => {
    const deletedKeys = [];
    const expiredIds = [];
    const now = new Date('2026-12-30T12:00:00.000Z');

    const res = await sweepExpiredMultipartUploads(now, {
        query: async (sql, params) => {
            if (sql.includes("SET status = 'expiring'")) {
                return {
                    rows: [
                        {
                            id: 'sess-orig-error',
                            folder_path: '2026/trip',
                            base_name: 'video_101',
                            gallery_uid: 'uid-101',
                            source_key: 'original_video/2026/trip/101.mp4',
                            cover_source_key:
                                'processing/cover/2026/trip/video_101.webp',
                            s3_upload_id: 'up-101',
                            status_key: 'processing/2026/trip/video_101.json',
                            status: 'completing',
                        },
                        {
                            id: 'sess-temp-error',
                            folder_path: '2026/trip',
                            base_name: 'video_102',
                            gallery_uid: 'uid-102',
                            source_key:
                                'processing/source/2026/trip/video_102.mp4',
                            cover_source_key:
                                'processing/cover/2026/trip/video_102.webp',
                            s3_upload_id: 'up-102',
                            status_key: 'processing/2026/trip/video_102.json',
                            status: 'completing',
                        },
                        {
                            id: 'sess-orig-queued',
                            folder_path: '2026/trip',
                            base_name: 'video_103',
                            gallery_uid: 'uid-103',
                            source_key: 'original_video/2026/trip/103.mp4',
                            cover_source_key: null,
                            s3_upload_id: 'up-103',
                            status_key: 'processing/2026/trip/video_103.json',
                            status: 'completing',
                        },
                        {
                            id: 'sess-temp-running',
                            folder_path: '2026/trip',
                            base_name: 'video_104',
                            gallery_uid: 'uid-104',
                            source_key:
                                'processing/source/2026/trip/video_104.mp4',
                            cover_source_key: null,
                            s3_upload_id: 'up-104',
                            status_key: 'processing/2026/trip/video_104.json',
                            status: 'completing',
                        },
                    ],
                };
            }
            if (sql.includes('FROM public.jobs')) {
                return { rows: [], rowCount: 0 };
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
            if (key === 'original_video/2026/trip/101.mp4') {
                return { exists: true, uid: 'uid-101', size: 2_000_000_000 };
            }
            if (key === 'processing/source/2026/trip/video_102.mp4') {
                return { exists: true, uid: 'uid-102', size: 2_000_000_000 };
            }
            if (key === 'original_video/2026/trip/103.mp4') {
                return { exists: true, uid: 'uid-103', size: 1_500_000_000 };
            }
            if (key === 'processing/source/2026/trip/video_104.mp4') {
                return { exists: true, uid: 'uid-104', size: 1_000_000_000 };
            }
            return { exists: false };
        },
        getObjectBufferFromS3: async (key) => {
            if (key === 'processing/2026/trip/video_101.json') {
                return Buffer.from(JSON.stringify({ status: 'error' }));
            }
            if (key === 'processing/2026/trip/video_102.json') {
                return Buffer.from(JSON.stringify({ status: 'error' }));
            }
            if (key === 'processing/2026/trip/video_103.json') {
                return Buffer.from(JSON.stringify({ status: 'queued' }));
            }
            if (key === 'processing/2026/trip/video_104.json') {
                return Buffer.from(JSON.stringify({ status: 'running' }));
            }
            return Buffer.alloc(0);
        },
        deleteFromS3: async (key) => {
            deletedKeys.push(key);
        },
    });

    assert.equal(res.expired, 4);
    assert.deepEqual(expiredIds, [
        'sess-orig-error',
        'sess-temp-error',
        'sess-orig-queued',
        'sess-temp-running',
    ]);
    // Permanent original_video/ with status='error' MUST NEVER be deleted!
    assert.equal(
        deletedKeys.includes('original_video/2026/trip/101.mp4'),
        false,
        'original_video/ must be preserved when status_key has status=error',
    );
    // Temp processing/source/ with status='error' MUST be cleaned up!
    assert.equal(
        deletedKeys.includes('processing/source/2026/trip/video_102.mp4'),
        true,
        'processing/source/ must be deleted when status_key has status=error',
    );
    // Orphaned pre-worker queued original_video/ still cleaned up
    assert.equal(
        deletedKeys.includes('original_video/2026/trip/103.mp4'),
        true,
    );
    // Temp processing/source/ while status='running' preserved
    assert.equal(
        deletedKeys.includes('processing/source/2026/trip/video_104.mp4'),
        false,
    );
    // Temporary covers cleaned up
    assert.equal(
        deletedKeys.includes('processing/cover/2026/trip/video_101.webp'),
        true,
    );
    assert.equal(
        deletedKeys.includes('processing/cover/2026/trip/video_102.webp'),
        true,
    );
});

// =========================================================================
// 2. MEDIUM (#613 #2): Fail-closed S3 DB backup encryption + worker + Compose + docs
// =========================================================================

test('V8 #613-2 dbBackup: fails closed without DB_BACKUP_ENCRYPTION_KEY unless DB_BACKUP_ALLOW_UNENCRYPTED=true', async () => {
    // 2A. Policy helpers
    assert.equal(isDbBackupAllowUnencrypted({}), false);
    assert.equal(
        isDbBackupAllowUnencrypted({ DB_BACKUP_ALLOW_UNENCRYPTED: 'false' }),
        false,
    );
    assert.equal(
        isDbBackupAllowUnencrypted({ DB_BACKUP_ALLOW_UNENCRYPTED: '1' }),
        false,
    );
    assert.equal(
        isDbBackupAllowUnencrypted({ DB_BACKUP_ALLOW_UNENCRYPTED: 'true' }),
        true,
    );
    assert.equal(isBackupEncryptionRequired({}), true);
    assert.equal(
        isBackupEncryptionRequired({ DB_BACKUP_ALLOW_UNENCRYPTED: 'true' }),
        false,
    );

    const legacyUpgradeEnv = {
        PG_DATABASE: 'gallery',
        DB_BACKUP_S3_ENABLED: 'true',
        DB_BACKUP_ENCRYPTION_KEY: '',
        DB_BACKUP_ALLOW_UNENCRYPTED: 'false',
    };
    assert.equal(isDbBackupS3Enabled(legacyUpgradeEnv), false);
    assert.equal(isDbBackupBlockedByMissingKey(legacyUpgradeEnv), true);
    assert.equal(getDbBackupConfig(legacyUpgradeEnv).enabled, false);
    assert.equal(getDbBackupConfig(legacyUpgradeEnv).encrypted, false);

    // Explicitly disabled -> not reported as blocked by missing key
    assert.equal(
        isDbBackupBlockedByMissingKey({
            DB_BACKUP_S3_ENABLED: 'false',
            DB_BACKUP_ENCRYPTION_KEY: '',
        }),
        false,
    );

    // 2B. runDbBackupToS3 refuses to dump or upload plaintext without opt-in
    let connectCalled = false;
    let spawnCalled = false;
    let uploadCalled = false;
    const warnings = [];
    await assert.rejects(
        () =>
            runDbBackupToS3(
                { triggeredBy: 'manual' },
                {
                    env: legacyUpgradeEnv,
                    connect: async () => {
                        connectCalled = true;
                        throw new Error('should not connect');
                    },
                    spawn: () => {
                        spawnCalled = true;
                        throw new Error('should not spawn');
                    },
                    uploadFileToS3Multipart: async () => {
                        uploadCalled = true;
                        throw new Error('should not upload');
                    },
                    warn: (...args) => warnings.push(JSON.stringify(args)),
                },
            ),
        (err) =>
            err?.code === 'encryption_key_missing' && isPermanentJobError(err),
    );
    assert.equal(connectCalled, false);
    assert.equal(spawnCalled, false);
    assert.equal(uploadCalled, false);
    assert.match(warnings.join('\n'), /encryption_key_missing/);

    // 2C. executeClaimedJob does NOT retry encryption_key_missing and persists status for Admin Control
    const persistedStatuses = [];
    const jobRes = await executeClaimedJob(
        {
            id: 980,
            attempts: 1,
            lock_token: 'tok-980',
            payload: { type: DB_BACKUP_JOB_TYPE, triggeredBy: 'admin' },
        },
        {
            maxAttempts: 5,
            runDbBackupToS3: (opts, runDeps) =>
                runDbBackupToS3(opts, {
                    ...runDeps,
                    env: legacyUpgradeEnv,
                    warn: () => {},
                }),
            touchJobLock: async () => true,
            completeJob: async () => true,
            requeueJobWithDelay: async () => {
                throw new Error('Must not requeue permanent encryption error');
            },
            saveDbBackupLastStatus: async (rec) => {
                persistedStatuses.push(rec);
            },
        },
    );
    assert.equal(jobRes.action, 'failed');
    assert.equal(jobRes.permanent, true);
    assert.equal(persistedStatuses.length, 1);
    assert.equal(persistedStatuses[0].status, 'error');
    assert.match(persistedStatuses[0].error, /encryption_key_missing/);

    // 2D. startDbBackupScheduler skips scheduling & persists encryption_key_missing on legacy .env upgrade
    const schedWarnings = [];
    const schedStatuses = [];
    let schedListed = false;
    let schedEnqueued = false;
    const stopBlocked = startDbBackupScheduler({
        env: legacyUpgradeEnv,
        listS3DbBackups: async () => {
            schedListed = true;
            return [];
        },
        publishDbBackupJobSingleFlight: async () => {
            schedEnqueued = true;
            return { enqueued: true, jobId: 1 };
        },
        warn: (...args) => schedWarnings.push(args.join(' ')),
        saveDbBackupLastStatus: async (rec) => {
            schedStatuses.push(rec);
        },
        initialDelayMs: 5,
    });
    await new Promise((r) => setTimeout(r, 30));
    await stopBlocked();
    assert.equal(schedListed, false);
    assert.equal(schedEnqueued, false);
    assert.match(schedWarnings.join('\n'), /encryption_key_missing/);
    assert.equal(schedStatuses.length, 1);
    assert.equal(schedStatuses[0].status, 'error');
    assert.equal(schedStatuses[0].error, 'encryption_key_missing');

    // When DB_BACKUP_S3_ENABLED=false, scheduler stays silent (no error status written)
    const disabledStatuses = [];
    const stopDisabled = startDbBackupScheduler({
        env: { DB_BACKUP_S3_ENABLED: 'false', DB_BACKUP_ENCRYPTION_KEY: '' },
        saveDbBackupLastStatus: async (rec) => {
            disabledStatuses.push(rec);
        },
        warn: () => {
            throw new Error('Must not warn when explicitly disabled');
        },
        initialDelayMs: 5,
    });
    await new Promise((r) => setTimeout(r, 20));
    await stopDisabled();
    assert.equal(disabledStatuses.length, 0);

    // 2E. Explicit DB_BACKUP_ALLOW_UNENCRYPTED=true permits unencrypted .sql.gz upload
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'v8-plain-backup-'));
    try {
        const uploaded = [];
        const plainEnv = {
            ...legacyUpgradeEnv,
            DB_BACKUP_ALLOW_UNENCRYPTED: 'true',
        };
        assert.equal(isDbBackupS3Enabled(plainEnv), true);
        assert.equal(getDbBackupConfig(plainEnv).enabled, true);
        assert.equal(getDbBackupConfig(plainEnv).encrypted, false);

        const res = await runDbBackupToS3(
            { triggeredBy: 'manual' },
            {
                env: plainEnv,
                tmpDir,
                now: () => new Date('2026-12-30T10:11:12Z'),
                connect: async () => ({
                    query: async (sql) =>
                        sql.includes('pg_try_advisory_lock')
                            ? { rows: [{ locked: true }] }
                            : { rows: [] },
                    release: () => {},
                }),
                spawn: createFakePgDumpSpawn(),
                uploadFileToS3Multipart: async (_filePath, key, ct) => {
                    uploaded.push({ key, ct });
                    return { etag: 'e1', uid: 'u1', multipart: false };
                },
                listAllObjects: async () => [],
                deleteFromS3: async () => {},
                log: () => {},
                warn: () => {},
            },
        );
        assert.equal(res.ok, true);
        assert.equal(res.encrypted, false);
        assert.equal(res.fileName, 'gallery-2026-12-30_101112.sql.gz');
        assert.deepEqual(uploaded, [
            {
                key: '_backups/db/gallery-2026-12-30_101112.sql.gz',
                ct: 'application/gzip',
            },
        ]);
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }

    // 2F. docker-compose.yaml, .env.example & deployment docs wiring
    const [composeYaml, envExample, deployEn, deployRu] = await Promise.all([
        fs.readFile(path.join(REPO_ROOT, 'docker-compose.yaml'), 'utf8'),
        fs.readFile(path.join(REPO_ROOT, '.env.example'), 'utf8'),
        fs.readFile(path.join(REPO_ROOT, 'docs', 'DEPLOYMENT.md'), 'utf8'),
        fs.readFile(path.join(REPO_ROOT, 'docs', 'DEPLOYMENT.ru.md'), 'utf8'),
    ]);
    const backendIdx = composeYaml.indexOf('\n  backend:\n');
    const workerIdx = composeYaml.indexOf('\n  photo-worker:\n');
    const backendSection = composeYaml.slice(backendIdx, workerIdx);
    const workerSection = composeYaml.slice(workerIdx);
    assert.match(
        backendSection,
        /DB_BACKUP_ALLOW_UNENCRYPTED=\$\{DB_BACKUP_ALLOW_UNENCRYPTED:-false\}/,
    );
    assert.match(
        workerSection,
        /DB_BACKUP_ALLOW_UNENCRYPTED=\$\{DB_BACKUP_ALLOW_UNENCRYPTED:-false\}/,
    );
    assert.match(envExample, /DB_BACKUP_ALLOW_UNENCRYPTED=false/);
    assert.match(
        deployEn,
        /### Manual Update[\s\S]*?DB_BACKUP_ENCRYPTION_KEY[\s\S]*?openssl rand -hex 32/,
    );
    assert.match(
        deployRu,
        /### Ручное обновление[\s\S]*?DB_BACKUP_ENCRYPTION_KEY[\s\S]*?openssl rand -hex 32/,
    );
});

// =========================================================================
// 3. LOW (#613 #3): uploadRateLimiter uses req.mobileAuth?.user?.id on shared Wi-Fi
// =========================================================================

test('V8 #613-3 uploadRateLimiter: isolates mobile Shortcuts users via req.mobileAuth.user.id on shared IP', () => {
    assert.equal(
        buildUploadPerUserRateLimitKey({
            ip: '198.51.100.77',
            mobileAuth: { user: { id: 42 } },
        }),
        'upload:user:42',
    );
    assert.equal(
        buildUploadPerUserRateLimitKey({
            ip: '198.51.100.77',
            session: { user: { id: 7 } },
            mobileAuth: { user: { id: 42 } },
        }),
        'upload:user:7',
    );
    assert.equal(
        buildUploadPerUserRateLimitKey({ ip: '198.51.100.77' }),
        'upload:ip:198.51.100.77',
    );

    // Live check on the actual exported uploadRateLimiter middleware
    function invokeUploadLimiter(req) {
        let passed = false;
        let statusCode = 200;
        const res = {
            setHeader() {},
            set() {},
            status(code) {
                statusCode = code;
                return this;
            },
            json() {
                return this;
            },
        };
        uploadRateLimiter(req, res, (err) => {
            if (!err) {
                passed = true;
            }
        });
        return { passed, statusCode };
    }

    const sharedWifiIp = '198.51.100.77';
    // Mobile user A consumes full 30-request per-user bucket on shared home Wi-Fi
    for (let i = 0; i < 30; i += 1) {
        assert.equal(
            invokeUploadLimiter({
                ip: sharedWifiIp,
                mobileAuth: { user: { id: 'v8-mobile-a' } },
            }).passed,
            true,
        );
    }
    const userABlocked = invokeUploadLimiter({
        ip: sharedWifiIp,
        mobileAuth: { user: { id: 'v8-mobile-a' } },
    });
    assert.equal(userABlocked.passed, false);
    assert.equal(userABlocked.statusCode, 429);

    // Mobile user B on the EXACT SAME Wi-Fi IP has an independent bucket and succeeds!
    const userBAllowed = invokeUploadLimiter({
        ip: sharedWifiIp,
        mobileAuth: { user: { id: 'v8-mobile-b' } },
    });
    assert.equal(userBAllowed.passed, true);
    assert.equal(userBAllowed.statusCode, 200);
});

// =========================================================================
// 4. LOW (#613 #4): PUT /api/gallery/cards-admin/:id returns 409 FOLDER_BUSY on path rename
// =========================================================================

test('V8 #613-4 PUT /cards-admin/:id: returns 409 FOLDER_BUSY when renaming path while old or new folder has active jobs', async () => {
    let busyFolders = new Set();
    let seenJobTypes = null;
    let updateCalls = 0;
    let abortCalls = 0;
    let currentCard = {
        id: 10,
        path: '2026/summertrip',
        year: 2026,
        title: 'Summer Trip',
        sortOrder: 1,
        previewKey: null,
        imageCount: 5,
        videoCount: 0,
        mapEnabled: true,
        mapLat: null,
        mapLon: null,
        mapLabel: null,
    };

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.session = { user: { id: 1, username: 'admin', role: 'admin' } };
        next();
    });
    app.put('/api/gallery/cards-admin/:id', (req, res) =>
        handleUpdateCardAdmin(req, res, {
            getCardById: async (id) =>
                String(id) === '10' ? { ...currentCard } : null,
            getFoldersWithActiveJobs: async (types) => {
                seenJobTypes = types;
                return busyFolders;
            },
            updateCard: async (_id, patch) => {
                updateCalls += 1;
                return { ...currentCard, ...patch };
            },
            revokeShareLinksByFolder: async () => {},
            revokeDropLinksByFolder: async () => {},
            abortActiveUploadSessionsForFolder: async () => {
                abortCalls += 1;
            },
            deletePendingPushQueueForFolder: async () => {},
            clearPreviewCache: async () => {},
            clearMediaIndex: async () => {},
            syncCardByPath: async () => null,
            getGeoCountForFolder: async () => 0,
            signPreviewUrl: async () => null,
            logAction: () => {},
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        // 4A. Previous path busy -> 409 FOLDER_BUSY, no DB mutation or upload abort
        busyFolders = new Set(['2026/summertrip']);
        const oldBusyRes = await fetch(
            `${baseUrl}/api/gallery/cards-admin/10`,
            {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ path: '2026/autumn' }),
            },
        );
        assert.equal(oldBusyRes.status, 409);
        const oldBusyJson = await oldBusyRes.json();
        assert.equal(oldBusyJson.code, 'FOLDER_BUSY');
        assert.equal(updateCalls, 0);
        assert.equal(abortCalls, 0);
        assert.deepEqual(seenJobTypes, [
            'gallery-soft-delete',
            'gallery-reorder',
            'gallery-reconcile',
            'photo-upload',
            'video-upload',
        ]);

        // 4B. Target path busy (case-insensitive normalized) -> 409 FOLDER_BUSY, no DB mutation
        busyFolders = new Set(['2026/autumn']);
        const newBusyRes = await fetch(
            `${baseUrl}/api/gallery/cards-admin/10`,
            {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ path: '2026/Autumn' }),
            },
        );
        assert.equal(newBusyRes.status, 409);
        assert.equal((await newBusyRes.json()).code, 'FOLDER_BUSY');
        assert.equal(updateCalls, 0);

        // 4C. Title-only edit while previous folder is busy -> 200 (not a path rename)
        busyFolders = new Set(['2026/summertrip']);
        const titleEditRes = await fetch(
            `${baseUrl}/api/gallery/cards-admin/10`,
            {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ title: 'Updated Title' }),
            },
        );
        assert.equal(titleEditRes.status, 200);
        assert.equal(updateCalls, 1);

        // 4D. Same path sent (even mixed-case) while busy -> 200 (no actual rename)
        const samePathRes = await fetch(
            `${baseUrl}/api/gallery/cards-admin/10`,
            {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    path: '2026/SummerTrip',
                    title: 'Same',
                }),
            },
        );
        assert.equal(samePathRes.status, 200);
        assert.equal(updateCalls, 2);

        // 4E. Rename when neither path is busy -> 200, executes rename & cleanup
        busyFolders = new Set(['2026/unrelated']);
        const renameOkRes = await fetch(
            `${baseUrl}/api/gallery/cards-admin/10`,
            {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ path: '2026/autumn' }),
            },
        );
        assert.equal(renameOkRes.status, 200);
        assert.equal(updateCalls, 3);
        assert.equal(abortCalls, 1);
    });
});

// =========================================================================
// 5. MEDIUM (#614 #3): Specific PLACES_LIMIT_REACHED and TOKENS_LIMIT_REACHED codes
// =========================================================================

test('V8 #614-3 error codes: /places emits PLACES_LIMIT_REACHED and /upload-tokens emits TOKENS_LIMIT_REACHED', async () => {
    let placeErrMode = 'limit';

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.session = { user: { id: 1, username: 'admin', role: 'admin' } };
        next();
    });
    app.use(
        '/api/gallery',
        createV4GalleryEditRouter({
            createSavedPlace: async () => {
                if (placeErrMode === 'duplicate') {
                    const err = new Error('duplicate');
                    err.code = '23505';
                    throw err;
                }
                const err = new Error('Достигнут лимит сохранённых мест (200)');
                err.httpStatus = 409;
                throw err;
            },
            logAction: () => {},
        }),
    );
    app.post('/api/gallery/upload-tokens', (req, res) =>
        handleCreateUploadToken(req, res, {
            createUploadToken: async () => {
                throw new UploadTokenLimitError(
                    'Достигнут лимит активных токенов (максимум 5). Отзовите старый токен.',
                );
            },
            logAction: () => {},
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        // 5A. POST /api/gallery/places -> 409 PLACES_LIMIT_REACHED (NOT QUOTA_REACHED)
        const placeRes = await fetch(`${baseUrl}/api/gallery/places`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                name: 'Сочи',
                latitude: 43.58,
                longitude: 39.72,
            }),
        });
        assert.equal(placeRes.status, 409);
        const placeJson = await placeRes.json();
        assert.equal(placeJson.code, 'PLACES_LIMIT_REACHED');
        assert.notEqual(placeJson.code, 'QUOTA_REACHED');
        assert.match(placeJson.message, /сохранённых мест/);

        // Unique conflict 23505 does not falsely claim PLACES_LIMIT_REACHED
        placeErrMode = 'duplicate';
        const dupRes = await fetch(`${baseUrl}/api/gallery/places`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                name: 'Сочи',
                latitude: 43.58,
                longitude: 39.72,
            }),
        });
        assert.equal(dupRes.status, 409);
        assert.equal((await dupRes.json()).code, undefined);

        // 5B. POST /api/gallery/upload-tokens -> 409 TOKENS_LIMIT_REACHED (NOT QUOTA_REACHED)
        const tokenRes = await fetch(`${baseUrl}/api/gallery/upload-tokens`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ label: 'iPhone 16' }),
        });
        assert.equal(tokenRes.status, 409);
        const tokenJson = await tokenRes.json();
        assert.equal(tokenJson.code, 'TOKENS_LIMIT_REACHED');
        assert.notEqual(tokenJson.code, 'QUOTA_REACHED');
        assert.match(tokenJson.message, /максимум 5/);
    });
});

after(async () => {
    uploadRateLimiter.stop();
    await pool.end().catch(() => {});
});
