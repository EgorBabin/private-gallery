import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import pool from '../db.js';
import {
    DB_BACKUP_ADVISORY_LOCK_KEY,
    DB_BACKUP_JOB_TYPE,
    decryptFileAesGcm,
    deleteS3DbBackup,
    downloadAndDecryptS3DbBackup,
    encryptFileAesGcm,
    getDbBackupConfig,
    isDbBackupS3Enabled,
    isValidBackupFileName,
    listS3DbBackups,
    normalizeBackupS3Prefix,
    parseBackupEncryptionKey,
    pruneS3DbBackups,
    runDbBackupToS3,
    verifyGzipFile,
} from '../utils/dbBackup.js';
import {
    DB_BACKUP_ENQUEUE_LOCK_KEY,
    getActiveDbBackupJob,
    getActiveReconcileJob,
    publishDbBackupJobSingleFlight,
} from '../utils/jobQueue.js';

const execFileAsync = promisify(execFile);
import {
    executeClaimedJob,
    handleDroppedJob,
    startDbBackupScheduler,
    startShareLinksPruner,
} from '../worker.js';

function createFakePgDumpSpawn({
    sqlContent = '-- PostgreSQL dump\nCREATE TABLE public.users (id int);\nINSERT INTO public.users VALUES (1);\n',
    exitCode = 0,
    stderrText = '',
    spawnError = null,
    onSpawn = null,
} = {}) {
    return (cmd, args, options) => {
        if (typeof onSpawn === 'function') {
            onSpawn({ cmd, args, options });
        }
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.killed = false;
        child.kill = () => {
            child.killed = true;
            child.stdout.end();
            child.stderr.end();
            process.nextTick(() => child.emit('close', null, 'SIGTERM'));
        };

        process.nextTick(() => {
            if (spawnError) {
                child.stdout.end();
                child.stderr.end();
                child.emit('error', spawnError);
                return;
            }
            if (stderrText) {
                child.stderr.write(stderrText);
            }
            child.stderr.end();
            if (sqlContent) {
                child.stdout.write(Buffer.from(sqlContent, 'utf8'));
            }
            child.stdout.end();
            process.nextTick(() => child.emit('close', exitCode, null));
        });

        return child;
    };
}

function createFakeLockPool({ lockGranted = true } = {}) {
    const queries = [];
    let released = false;
    let releasedWithDestroy = false;
    const client = {
        query: async (sql, params = []) => {
            queries.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
            if (sql.includes('pg_try_advisory_lock')) {
                return { rows: [{ locked: lockGranted }] };
            }
            if (sql.includes('pg_advisory_unlock')) {
                return { rows: [{ pg_advisory_unlock: true }] };
            }
            return { rows: [] };
        },
        release: (destroy = false) => {
            released = true;
            releasedWithDestroy = Boolean(destroy);
        },
    };
    return {
        connect: async () => client,
        queries,
        isReleased: () => released,
        wasDestroyed: () => releasedWithDestroy,
    };
}

// --- 1. AES-256-GCM encryption & decryption tests ---

test('dbBackup AES-256-GCM: round-trips 64-hex key and passphrase, rejects tampering & wrong keys without leaking plaintext', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-db-enc-'));
    try {
        // Multi-chunk payload (>256 KB) to verify streaming encryption/decryption
        const payload = Buffer.concat([
            Buffer.from('-- SQL dump header\n', 'utf8'),
            crypto.randomBytes(300 * 1024),
        ]);
        const plainPath = path.join(tmpDir, 'plain.sql.gz');
        await fs.writeFile(plainPath, payload);

        // 1. Raw 64-char hex key mode (0x01)
        const hexKey = crypto.randomBytes(32).toString('hex');
        const parsedHex = parseBackupEncryptionKey(hexKey);
        assert.equal(parsedHex.mode, 'raw');
        assert.equal(parsedHex.modeByte, 0x01);
        assert.equal(parsedHex.key.length, 32);

        const encHexPath = path.join(tmpDir, 'hex.sql.gz.enc');
        const decHexPath = path.join(tmpDir, 'hex.dec.sql.gz');
        await encryptFileAesGcm(plainPath, encHexPath, hexKey);
        const encHexBytes = await fs.readFile(encHexPath);
        assert.equal(encHexBytes.subarray(0, 8).toString('ascii'), 'PGDBENC1');
        assert.equal(encHexBytes[8], 0x01);
        // Header (8+1+12=21) + payload + authTag (16)
        assert.equal(encHexBytes.length, 21 + payload.length + 16);

        await decryptFileAesGcm(encHexPath, decHexPath, hexKey);
        assert.deepEqual(await fs.readFile(decHexPath), payload);

        // 2. Passphrase mode (0x02) with per-file random scrypt salt
        const passphrase = 'correct-horse-battery-staple-2026';
        const parsedPass = parseBackupEncryptionKey(passphrase);
        assert.equal(parsedPass.mode, 'passphrase');
        assert.equal(parsedPass.modeByte, 0x02);

        const encPassPath1 = path.join(tmpDir, 'pass1.sql.gz.enc');
        const encPassPath2 = path.join(tmpDir, 'pass2.sql.gz.enc');
        const decPassPath = path.join(tmpDir, 'pass.dec.sql.gz');
        await encryptFileAesGcm(plainPath, encPassPath1, passphrase);
        await encryptFileAesGcm(plainPath, encPassPath2, passphrase);
        const encPassBytes1 = await fs.readFile(encPassPath1);
        const encPassBytes2 = await fs.readFile(encPassPath2);
        assert.equal(
            encPassBytes1.subarray(0, 8).toString('ascii'),
            'PGDBENC1',
        );
        assert.equal(encPassBytes1[8], 0x02);
        // Header (8+1+16+12=37) + payload + authTag (16)
        assert.equal(encPassBytes1.length, 37 + payload.length + 16);
        assert.notDeepEqual(
            encPassBytes1.subarray(9, 25),
            encPassBytes2.subarray(9, 25),
            'Each passphrase encryption must use a fresh random 16-byte salt',
        );

        await decryptFileAesGcm(encPassPath1, decPassPath, passphrase);
        assert.deepEqual(await fs.readFile(decPassPath), payload);

        // 3. Key parsing edge cases
        assert.equal(parseBackupEncryptionKey(''), null);
        assert.equal(parseBackupEncryptionKey(undefined), null);
        assert.throws(
            () => parseBackupEncryptionKey('short'),
            /at least 8 characters/,
        );

        // 4. Wrong key / wrong mode rejections (must NOT leave output file on disk)
        const wrongOut = path.join(tmpDir, 'wrong.out');
        const otherHexKey = crypto.randomBytes(32).toString('hex');
        await assert.rejects(() =>
            decryptFileAesGcm(encHexPath, wrongOut, otherHexKey),
        );
        await assert.rejects(() => fs.stat(wrongOut));

        await assert.rejects(() =>
            decryptFileAesGcm(encHexPath, wrongOut, passphrase),
        );
        await assert.rejects(() => fs.stat(wrongOut));

        await assert.rejects(() =>
            decryptFileAesGcm(encPassPath1, wrongOut, 'wrong-passphrase-1234'),
        );
        await assert.rejects(() => fs.stat(wrongOut));

        // 5. Tamper detection across header, IV, ciphertext, authTag, and truncation
        const tamperPositions = [
            { label: 'magic', index: 0 },
            { label: 'mode', index: 8 },
            { label: 'iv', index: 12 },
            { label: 'ciphertext', index: 100 },
            { label: 'authTag', index: encHexBytes.length - 1 },
        ];
        for (const { label, index } of tamperPositions) {
            const mutated = Buffer.from(encHexBytes);
            mutated[index] ^= 0xff;
            const badPath = path.join(tmpDir, `tamper-${label}.enc`);
            const badOut = path.join(tmpDir, `tamper-${label}.out`);
            await fs.writeFile(badPath, mutated);
            await assert.rejects(
                () => decryptFileAesGcm(badPath, badOut, hexKey),
                `Tampered ${label} must be rejected`,
            );
            await assert.rejects(
                () => fs.stat(badOut),
                `Unauthenticated plaintext must never exist after tampered ${label}`,
            );
        }

        // Truncated file
        const truncPath = path.join(tmpDir, 'truncated.enc');
        const truncOut = path.join(tmpDir, 'truncated.out');
        await fs.writeFile(truncPath, encHexBytes.subarray(0, 20));
        await assert.rejects(() =>
            decryptFileAesGcm(truncPath, truncOut, hexKey),
        );
        await assert.rejects(() => fs.stat(truncOut));
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
});

// --- 2. Filename & prefix validation ---

test('dbBackup validation: isValidBackupFileName rejects traversal and invalid names; normalizeBackupS3Prefix blocks media roots', () => {
    // Valid filenames
    assert.equal(
        isValidBackupFileName('gallery-2026-12-29_061500.sql.gz'),
        true,
    );
    assert.equal(
        isValidBackupFileName('gallery-2026-12-29_061500.sql.gz.enc'),
        true,
    );

    // Invalid / traversal filenames
    for (const bad of [
        '',
        null,
        undefined,
        123,
        '../gallery-2026-12-29_061500.sql.gz',
        '_backups/db/gallery-2026-12-29_061500.sql.gz',
        '..\\gallery-2026-12-29_061500.sql.gz',
        'gallery-2026-12-29_061500.sql.gz\0.txt',
        'gallery-2026-12-29_061500.sql',
        'gallery-2026-12-29_061500.sql.gz.bak',
        'gallery-2026-12-29_061500.sql.gz.enc.enc',
        'gallery-2026-12-29_06150.sql.gz',
        'other-2026-12-29_061500.sql.gz',
        'gallery-2026-12-29_061500.sql.gz ',
    ]) {
        assert.equal(
            isValidBackupFileName(bad),
            false,
            `Expected invalid filename: ${String(bad)}`,
        );
    }

    // Valid prefixes
    assert.equal(normalizeBackupS3Prefix('_backups/db'), '_backups/db');
    assert.equal(normalizeBackupS3Prefix('/_backups/db/'), '_backups/db');
    assert.equal(
        normalizeBackupS3Prefix('  /ops-backups/pg_prod/v1/  '),
        'ops-backups/pg_prod/v1',
    );

    // Rejected prefixes (empty, traversal, unsafe chars, ALL reserved media roots)
    for (const badPrefix of [
        '',
        '   ',
        '/',
        '///',
        null,
        undefined,
        '../backups',
        '_backups/../preview',
        '_backups\\db',
        '_backups/db\n',
        'a/b/c/d/e/f/g',
        'preview',
        '/preview/db',
        'PREVIEW/backups',
        'original_photo',
        'original_photo/db',
        'original_video',
        'original_video/db',
        'processing',
        'processing/db',
        'screen-1280',
        'screen-1920/db',
        'screen-2560/sub',
        'video_1080',
        'video_720/db',
        'video_1440',
    ]) {
        assert.throws(
            () => normalizeBackupS3Prefix(badPrefix),
            `Expected normalizeBackupS3Prefix to reject: ${String(badPrefix)}`,
        );
    }
});

// --- 3. Config defaults, clamping, least-privilege flag & zero secret leakage ---

test('dbBackup config: defaults disabled in tests, clamps bounds, supports backend encrypted flag, never leaks secrets', () => {
    assert.equal(isDbBackupS3Enabled({}), false);
    assert.equal(isDbBackupS3Enabled({ DB_BACKUP_S3_ENABLED: 'false' }), false);
    // Fail-closed: DB_BACKUP_S3_ENABLED=true without encryption key or explicit opt-in stays disabled
    assert.equal(isDbBackupS3Enabled({ DB_BACKUP_S3_ENABLED: 'true' }), false);
    assert.equal(
        isDbBackupS3Enabled({
            DB_BACKUP_S3_ENABLED: 'true',
            DB_BACKUP_ENCRYPTION_KEY: 'a'.repeat(64),
        }),
        true,
    );
    assert.equal(
        isDbBackupS3Enabled({
            DB_BACKUP_S3_ENABLED: 'true',
            DB_BACKUP_ENCRYPTION_CONFIGURED: 'true',
        }),
        true,
    );
    assert.equal(
        isDbBackupS3Enabled({
            DB_BACKUP_S3_ENABLED: 'true',
            DB_BACKUP_ALLOW_UNENCRYPTED: 'true',
        }),
        true,
    );

    const defCfg = getDbBackupConfig({});
    assert.deepEqual(defCfg, {
        enabled: false,
        prefix: '_backups/db',
        intervalHours: 24,
        retentionCount: 14,
        encrypted: false,
    });

    // Clamping bounds
    const lowCfg = getDbBackupConfig({
        DB_BACKUP_S3_ENABLED: 'true',
        DB_BACKUP_INTERVAL_HOURS: '0',
        DB_BACKUP_RETENTION_COUNT: '-5',
    });
    assert.equal(lowCfg.intervalHours, 1);
    assert.equal(lowCfg.retentionCount, 1);

    const highCfg = getDbBackupConfig({
        DB_BACKUP_S3_ENABLED: 'true',
        DB_BACKUP_INTERVAL_HOURS: '9999',
        DB_BACKUP_RETENTION_COUNT: '9999',
    });
    assert.equal(highCfg.intervalHours, 720);
    assert.equal(highCfg.retentionCount, 365);

    const badNumsCfg = getDbBackupConfig({
        DB_BACKUP_INTERVAL_HOURS: 'not-a-number',
        DB_BACKUP_RETENTION_COUNT: '',
    });
    assert.equal(badNumsCfg.intervalHours, 24);
    assert.equal(badNumsCfg.retentionCount, 14);

    // Backend least-privilege indicator (no encryption key present in backend)
    const backendCfg = getDbBackupConfig({
        DB_BACKUP_S3_ENABLED: 'true',
        DB_BACKUP_ENCRYPTION_KEY: '',
        DB_BACKUP_ENCRYPTION_CONFIGURED: 'true',
    });
    assert.equal(backendCfg.encrypted, true);

    // Never leaks secrets even when key/password are in env
    const secretKey = 'a'.repeat(64);
    const pgPass = 'super-secret-pg-password';
    const workerCfg = getDbBackupConfig({
        DB_BACKUP_S3_ENABLED: 'true',
        DB_BACKUP_ENCRYPTION_KEY: secretKey,
        PG_PASSWORD: pgPass,
    });
    assert.equal(workerCfg.encrypted, true);
    const serialized = JSON.stringify(workerCfg);
    assert.equal(serialized.includes(secretKey), false);
    assert.equal(serialized.includes(pgPass), false);
    assert.deepEqual(Object.keys(workerCfg).sort(), [
        'enabled',
        'encrypted',
        'intervalHours',
        'prefix',
        'retentionCount',
    ]);
});

// --- 4. runDbBackupToS3 pipeline, advisory lock, retention prune, & downloadAndDecrypt ---

test('runDbBackupToS3: streams pg_dump -> gzip -> AES-GCM -> S3, enforces advisory lock, prunes oldest, sanitizes logs, and round-trips downloadAndDecrypt', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-db-run-'));
    const s3Objects = new Map();
    try {
        const encKey = crypto.randomBytes(32).toString('hex');
        const pgPassword = 'pg-secret-password-98765';
        const sampleSql =
            '-- Gallery SQL dump\nCREATE TABLE public.users (id integer);\nINSERT INTO public.users VALUES (42);\n';

        // Pre-seed 3 older backups + 1 unrelated non-matching file under _backups/db/
        // and 1 media file outside prefix
        s3Objects.set('_backups/db/gallery-2026-12-26_010000.sql.gz.enc', {
            body: Buffer.from('old-1'),
            lastModified: new Date('2026-12-26T01:00:00Z'),
        });
        s3Objects.set('_backups/db/gallery-2026-12-27_010000.sql.gz.enc', {
            body: Buffer.from('old-2'),
            lastModified: new Date('2026-12-27T01:00:00Z'),
        });
        s3Objects.set('_backups/db/gallery-2026-12-28_010000.sql.gz.enc', {
            body: Buffer.from('old-3'),
            lastModified: new Date('2026-12-28T01:00:00Z'),
        });
        s3Objects.set('_backups/db/README.txt', {
            body: Buffer.from('do not delete'),
            lastModified: new Date('2020-01-01T00:00:00Z'),
        });
        s3Objects.set('preview/2026/trip/1.webp', {
            body: Buffer.from('media'),
            lastModified: new Date('2020-01-01T00:00:00Z'),
        });

        let capturedSpawn = null;
        let uploadContentType = null;
        const logs = [];
        const lockPool = createFakeLockPool({ lockGranted: true });
        const fixedNow = new Date('2026-12-29T06:30:45Z');

        const env = {
            PG_HOST: 'postgres',
            PG_PORT: '5432',
            PG_USER: 'gallery_app',
            PG_PASSWORD: pgPassword,
            PG_DATABASE: 'gallery',
            DB_BACKUP_S3_ENABLED: 'true',
            DB_BACKUP_S3_PREFIX: '_backups/db',
            DB_BACKUP_RETENTION_COUNT: '2',
            DB_BACKUP_ENCRYPTION_KEY: encKey,
        };

        const listAllObjects = async (prefix) => {
            const out = [];
            for (const [key, entry] of s3Objects.entries()) {
                if (key.startsWith(prefix)) {
                    out.push({
                        Key: key,
                        Size: entry.body.length,
                        LastModified: entry.lastModified,
                    });
                }
            }
            return out;
        };

        const deleteFromS3 = async (key) => {
            s3Objects.delete(key);
        };

        const res = await runDbBackupToS3(
            { triggeredBy: 'admin' },
            {
                env,
                tmpDir,
                now: () => fixedNow,
                connect: lockPool.connect,
                spawn: createFakePgDumpSpawn({
                    sqlContent: sampleSql,
                    onSpawn: (info) => {
                        capturedSpawn = info;
                    },
                }),
                uploadFileToS3Multipart: async (filePath, key, ct) => {
                    uploadContentType = ct;
                    // Plaintext dump.sql.gz MUST already be deleted before encrypted upload
                    const siblings = await fs.readdir(path.dirname(filePath));
                    assert.equal(
                        siblings.includes('dump.sql.gz'),
                        false,
                        'Plaintext .sql.gz must be unlinked before S3 upload',
                    );
                    const data = await fs.readFile(filePath);
                    s3Objects.set(key, { body: data, lastModified: fixedNow });
                    return { etag: 'etag-1', uid: 'u-1', multipart: false };
                },
                listAllObjects,
                deleteFromS3,
                log: (...args) => logs.push(JSON.stringify(args)),
                warn: (...args) => logs.push(JSON.stringify(args)),
            },
        );

        assert.equal(res.ok, true);
        assert.equal(res.fileName, 'gallery-2026-12-29_063045.sql.gz.enc');
        assert.equal(
            res.key,
            '_backups/db/gallery-2026-12-29_063045.sql.gz.enc',
        );
        assert.equal(res.encrypted, true);
        assert.ok(res.sizeBytes > 37);
        assert.equal(res.prunedCount, 2);
        assert.equal(res.createdAt, fixedNow.toISOString());
        assert.equal(uploadContentType, 'application/octet-stream');

        // pg_dump invocation contract: password NEVER in args, key stripped from child env
        assert.equal(capturedSpawn.cmd, 'pg_dump');
        assert.deepEqual(capturedSpawn.args, [
            '--clean',
            '--if-exists',
            '--no-owner',
            '--no-privileges',
            '--exclude-table-data=public.session',
            '--exclude-table-data=public.jobs',
            '-h',
            'postgres',
            '-p',
            '5432',
            '-U',
            'gallery_app',
            'gallery',
        ]);
        assert.equal(capturedSpawn.args.includes(pgPassword), false);
        assert.equal(capturedSpawn.options.env.PGPASSWORD, pgPassword);
        assert.equal(
            capturedSpawn.options.env.DB_BACKUP_ENCRYPTION_KEY,
            undefined,
        );

        // Advisory lock acquired and released cleanly
        assert.deepEqual(lockPool.queries[0].params, [
            DB_BACKUP_ADVISORY_LOCK_KEY,
        ]);
        assert.deepEqual(lockPool.queries[1].params, [
            DB_BACKUP_ADVISORY_LOCK_KEY,
        ]);
        assert.equal(lockPool.isReleased(), true);

        // Logs never leak password, encryption key, or SQL content
        const allLogs = logs.join('\n');
        assert.equal(allLogs.includes(pgPassword), false);
        assert.equal(allLogs.includes(encKey), false);
        assert.equal(allLogs.includes('INSERT INTO public.users'), false);

        // Temp directory completely cleaned up
        const leftover = await fs.readdir(tmpDir);
        assert.deepEqual(leftover, []);

        // Retention pruning kept newest 2 backups and ignored README.txt & preview/
        assert.equal(
            s3Objects.has('_backups/db/gallery-2026-12-29_063045.sql.gz.enc'),
            true,
        );
        assert.equal(
            s3Objects.has('_backups/db/gallery-2026-12-28_010000.sql.gz.enc'),
            true,
        );
        assert.equal(
            s3Objects.has('_backups/db/gallery-2026-12-27_010000.sql.gz.enc'),
            false,
        );
        assert.equal(
            s3Objects.has('_backups/db/gallery-2026-12-26_010000.sql.gz.enc'),
            false,
        );
        assert.equal(s3Objects.has('_backups/db/README.txt'), true);
        assert.equal(s3Objects.has('preview/2026/trip/1.webp'), true);

        // listS3DbBackups returns only valid dumps sorted newest-first
        const listed = await listS3DbBackups({ env, listAllObjects });
        assert.deepEqual(
            listed.map((b) => b.name),
            [
                'gallery-2026-12-29_063045.sql.gz.enc',
                'gallery-2026-12-28_010000.sql.gz.enc',
            ],
        );
        assert.equal(listed[0].encrypted, true);

        // downloadAndDecryptS3DbBackup restores exact SQL dump
        const restoredGzPath = path.join(tmpDir, 'restored.sql.gz');
        const dlRes = await downloadAndDecryptS3DbBackup(
            res.fileName,
            restoredGzPath,
            {
                env,
                downloadS3ToFile: async (key, dest) => {
                    const obj = s3Objects.get(key);
                    assert.ok(obj, `Missing key ${key}`);
                    await fs.writeFile(dest, obj.body);
                    return { size: obj.body.length, etag: 'e' };
                },
            },
        );
        assert.equal(dlRes.encrypted, true);
        assert.ok(dlRes.sizeBytes > 0);
        const verifyRes = await verifyGzipFile(restoredGzPath);
        assert.equal(verifyRes.uncompressedBytes, Buffer.byteLength(sampleSql));
        const restoredSql = zlib
            .gunzipSync(await fs.readFile(restoredGzPath))
            .toString('utf8');
        assert.equal(restoredSql, sampleSql);

        // deleteS3DbBackup checks existence & rejects traversal
        await assert.rejects(
            () => deleteS3DbBackup('../evil.sql.gz', { env, deleteFromS3 }),
            /Invalid backup file name/,
        );
        const missingDel = await deleteS3DbBackup(
            'gallery-2026-01-01_000000.sql.gz',
            {
                env,
                headObjectMeta: async () => ({ exists: false }),
                deleteFromS3,
            },
        );
        assert.deepEqual(missingDel, {
            deleted: false,
            name: 'gallery-2026-01-01_000000.sql.gz',
        });
        const okDel = await deleteS3DbBackup(
            'gallery-2026-12-28_010000.sql.gz.enc',
            {
                env,
                headObjectMeta: async (k) => ({ exists: s3Objects.has(k) }),
                deleteFromS3,
            },
        );
        assert.deepEqual(okDel, {
            deleted: true,
            name: 'gallery-2026-12-28_010000.sql.gz.enc',
        });
        assert.equal(
            s3Objects.has('_backups/db/gallery-2026-12-28_010000.sql.gz.enc'),
            false,
        );

        // Advisory lock contention rejects concurrent run immediately
        const busyPool = createFakeLockPool({ lockGranted: false });
        await assert.rejects(
            () =>
                runDbBackupToS3(
                    { triggeredBy: 'schedule' },
                    { env, connect: busyPool.connect },
                ),
            (err) => err.code === 'DB_BACKUP_ALREADY_RUNNING',
        );
        assert.equal(busyPool.isReleased(), true);
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
});

test('pruneS3DbBackups: keeps newest N and never touches non-matching keys', async () => {
    const deleted = [];
    const mockObjects = [
        {
            Key: '_backups/db/gallery-2026-12-20_000000.sql.gz',
            Size: 100,
            LastModified: new Date('2026-12-20T00:00:00Z'),
        },
        {
            Key: '_backups/db/gallery-2026-12-22_000000.sql.gz.enc',
            Size: 120,
            LastModified: new Date('2026-12-22T00:00:00Z'),
        },
        {
            Key: '_backups/db/gallery-2026-12-21_000000.sql.gz',
            Size: 110,
            LastModified: new Date('2026-12-21T00:00:00Z'),
        },
        {
            Key: '_backups/db/manual-keep.sql.gz',
            Size: 500,
            LastModified: new Date('2020-01-01T00:00:00Z'),
        },
        {
            Key: '_backups/db/nested/gallery-2026-12-19_000000.sql.gz',
            Size: 500,
            LastModified: new Date('2020-01-01T00:00:00Z'),
        },
    ];
    const res = await pruneS3DbBackups(2, {
        env: { DB_BACKUP_S3_PREFIX: '_backups/db' },
        listAllObjects: async () => mockObjects,
        deleteFromS3: async (k) => deleted.push(k),
    });
    assert.deepEqual(res, { prunedCount: 1, keptCount: 2 });
    assert.deepEqual(deleted, ['_backups/db/gallery-2026-12-20_000000.sql.gz']);
});

// --- 5. jobQueue single-flight & worker execution / scheduler / share pruner ---

test('jobQueue: publishDbBackupJobSingleFlight uses advisory lock 732910481 and enforces single-flight; getActiveDbBackupJob returns active job', async () => {
    // 1. Enqueue when none active
    {
        const calls = [];
        const fakeClient = {
            query: async (sql, params = []) => {
                calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
                if (sql.includes('INSERT INTO public.jobs')) {
                    return { rows: [{ id: '42', pg_notify: '' }] };
                }
                return { rows: [] };
            },
        };
        const res = await publishDbBackupJobSingleFlight(
            { triggeredBy: 'admin' },
            { ensureJobsTable: async () => {}, client: fakeClient },
        );
        assert.deepEqual(res, { enqueued: true, jobId: 42 });
        assert.equal(calls[0].sql, 'SELECT pg_advisory_xact_lock($1)');
        assert.deepEqual(calls[0].params, [DB_BACKUP_ENQUEUE_LOCK_KEY]);
        const insertedPayload = JSON.parse(calls[2].params[0]);
        assert.equal(insertedPayload.type, DB_BACKUP_JOB_TYPE);
        assert.equal(insertedPayload.jobType, DB_BACKUP_JOB_TYPE);
        assert.equal(insertedPayload.triggeredBy, 'admin');
    }

    // 2. Reject duplicate when already active
    {
        let inserted = false;
        const fakeClient = {
            query: async (sql) => {
                if (sql.includes('FROM public.jobs')) {
                    return { rows: [{ id: '42' }] };
                }
                if (sql.includes('INSERT INTO public.jobs')) {
                    inserted = true;
                }
                return { rows: [] };
            },
        };
        const res = await publishDbBackupJobSingleFlight(
            { triggeredBy: 'schedule' },
            { ensureJobsTable: async () => {}, client: fakeClient },
        );
        assert.deepEqual(res, {
            enqueued: false,
            jobId: null,
            reason: 'already-active',
        });
        assert.equal(inserted, false);
    }

    // 3. getActiveDbBackupJob
    const createdAt = new Date('2026-12-29T06:00:00Z');
    const active = await getActiveDbBackupJob({
        ensureJobsTable: async () => {},
        query: async () => ({
            rows: [
                {
                    id: '77',
                    created_at: createdAt,
                    triggered_by: 'admin',
                },
            ],
        }),
    });
    assert.deepEqual(active, {
        id: 77,
        createdAt: createdAt.toISOString(),
        triggeredBy: 'admin',
    });

    const none = await getActiveDbBackupJob({
        ensureJobsTable: async () => {},
        query: async () => ({ rows: [] }),
    });
    assert.equal(none, null);

    // 4. getActiveReconcileJob selects created_at for /api/gallery/reconcile-active
    let reconcileSql = '';
    const reconcileCreatedAt = new Date('2026-12-29T06:05:00Z');
    const activeReconcile = await getActiveReconcileJob({
        ensureJobsTable: async () => {},
        query: async (sql) => {
            reconcileSql = sql;
            return {
                rows: [
                    {
                        id: '88',
                        folder_path: '2026/trip',
                        status_key: 'processing/reconcile/2026/trip/r1.json',
                        created_at: reconcileCreatedAt,
                    },
                ],
            };
        },
    });
    assert.match(reconcileSql, /\bcreated_at\b/);
    assert.equal(activeReconcile.created_at, reconcileCreatedAt);
});

test('backupS3Cli.js: emits zero dotenv stdout banner so binary gzip & JSON stdout remain uncorrupted', async () => {
    const backendDir = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        '..',
    );
    const cliPath = path.join(backendDir, 'scripts', 'backupS3Cli.js');
    const cleanEnv = { ...process.env };
    delete cleanEnv.DOTENV_CONFIG_QUIET;

    // Running without subcommand exits 1 with usage on stderr and strictly empty stdout
    let stdout = '';
    let stderr = '';
    let exitCode = 0;
    try {
        const res = await execFileAsync(process.execPath, [cliPath], {
            cwd: backendDir,
            env: cleanEnv,
        });
        stdout = res.stdout;
        stderr = res.stderr;
    } catch (err) {
        stdout = String(err.stdout || '');
        stderr = String(err.stderr || '');
        exitCode = err.code;
    }

    assert.equal(exitCode, 1);
    assert.equal(
        stdout,
        '',
        `backupS3Cli.js must never emit dotenv or status banners to stdout (got: ${JSON.stringify(stdout)})`,
    );
    assert.equal(stdout.includes('[dotenv@'), false);
    assert.match(stderr, /Usage:/);

    const dbJs = await fs.readFile(path.join(backendDir, 'db.js'), 'utf8');
    assert.match(dbJs, /dotenv\.config\(\{\s*quiet:\s*true\s*\}\)/);
});

test('backupS3Cli.js: clears LOG_LEVEL before dotenv/s3Client so LOG_LEVEL=debug never corrupts JSON or TSV stdout', async () => {
    const backendDir = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        '..',
    );
    const cliPath = path.join(backendDir, 'scripts', 'backupS3Cli.js');
    const cliSrc = await fs.readFile(cliPath, 'utf8');

    // Static ordering check: LOG_LEVEL='' after DOTENV_CONFIG_QUIET='true',
    // before dotenv.config() and before dynamic imports that load s3Client.js
    const quietIdx = cliSrc.indexOf("process.env.DOTENV_CONFIG_QUIET = 'true'");
    const logLevelIdx = cliSrc.indexOf("process.env.LOG_LEVEL = ''");
    const dotenvIdx = cliSrc.indexOf('dotenv.config(');
    const dbBackupImportIdx = cliSrc.indexOf("import('../utils/dbBackup.js')");
    assert.ok(quietIdx >= 0, 'DOTENV_CONFIG_QUIET must be set');
    assert.ok(
        logLevelIdx > quietIdx,
        'LOG_LEVEL must be cleared after DOTENV_CONFIG_QUIET',
    );
    assert.ok(
        dotenvIdx > logLevelIdx,
        'LOG_LEVEL must be cleared before dotenv.config',
    );
    assert.ok(
        dbBackupImportIdx > dotenvIdx,
        'dynamic imports must occur after LOG_LEVEL and dotenv setup',
    );

    // Live end-to-end check against a local mock S3 HTTP server with LOG_LEVEL=debug
    // in BOTH parent env AND a .env file in cwd
    const mockXml =
        '<?xml version="1.0" encoding="UTF-8"?>' +
        '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
        '<Name>test-bucket</Name>' +
        '<Prefix>_backups/db/</Prefix>' +
        '<IsTruncated>false</IsTruncated>' +
        '<Contents>' +
        '<Key>_backups/db/gallery-2026-12-29_060000.sql.gz.enc</Key>' +
        '<LastModified>2026-12-29T06:00:00.000Z</LastModified>' +
        '<Size>4096</Size>' +
        '</Contents>' +
        '</ListBucketResult>';

    const server = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end(mockXml);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-cli-debug-'));

    try {
        await fs.writeFile(
            path.join(tmpDir, '.env'),
            'LOG_LEVEL=debug\nDB_BACKUP_S3_PREFIX=_backups/db\n',
            'utf8',
        );
        const debugEnv = {
            ...process.env,
            LOG_LEVEL: 'debug',
            S3_ENDPOINT: `http://127.0.0.1:${port}`,
            S3_BUCKET: 'test-bucket',
            S3_REGION: 'us-east-1',
            S3_FORCE_PATH_STYLE: 'true',
            S3_ACCESS_KEY_ID: 'test-access-key',
            S3_SECRET_ACCESS_KEY: 'test-secret-key',
            DB_BACKUP_S3_PREFIX: '_backups/db',
        };
        delete debugEnv.DOTENV_CONFIG_QUIET;

        const jsonRes = await execFileAsync(
            process.execPath,
            [cliPath, 'list', '--json'],
            { cwd: tmpDir, env: debugEnv },
        );
        assert.equal(jsonRes.stdout.includes('[S3]'), false);
        assert.equal(jsonRes.stdout.includes('[dotenv@'), false);
        const parsed = JSON.parse(jsonRes.stdout);
        assert.equal(parsed.length, 1);
        assert.equal(parsed[0].name, 'gallery-2026-12-29_060000.sql.gz.enc');
        assert.equal(parsed[0].sizeBytes, 4096);
        assert.equal(parsed[0].encrypted, true);

        const tsvRes = await execFileAsync(
            process.execPath,
            [cliPath, 'list'],
            { cwd: tmpDir, env: debugEnv },
        );
        assert.equal(tsvRes.stdout.includes('[S3]'), false);
        assert.equal(tsvRes.stdout.includes('[dotenv@'), false);
        assert.match(
            tsvRes.stdout,
            /^gallery-2026-12-29_060000\.sql\.gz\.enc\t4096\t2026-12-29T06:00:00\.000Z\tencrypted\r?\n$/,
        );
    } finally {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
});

test('worker.js: dispatches db-backup job, never deletes media on drop, schedules periodic backups & share link pruning', async () => {
    // 1. executeClaimedJob handles payload.type === 'db-backup'
    let ranTriggeredBy = null;
    const completedIds = [];
    const execRes = await executeClaimedJob(
        {
            id: '501',
            attempts: 1,
            lock_token: 'tok-1',
            payload: { type: DB_BACKUP_JOB_TYPE, triggeredBy: 'schedule' },
        },
        {
            runDbBackupToS3: async ({ triggeredBy }) => {
                ranTriggeredBy = triggeredBy;
                return {
                    ok: true,
                    key: '_backups/db/gallery-2026-12-29_060000.sql.gz.enc',
                    fileName: 'gallery-2026-12-29_060000.sql.gz.enc',
                    sizeBytes: 2048,
                    encrypted: true,
                    durationMs: 120,
                    prunedCount: 0,
                    createdAt: '2026-12-29T06:00:00.000Z',
                };
            },
            completeJob: async (id) => {
                completedIds.push(id);
                return true;
            },
            touchJobLock: async () => true,
            isShuttingDown: () => false,
        },
    );
    assert.equal(execRes.action, 'completed');
    assert.equal(ranTriggeredBy, 'schedule');
    assert.deepEqual(completedIds, ['501']);

    // 2. handleDroppedJob for db-backup NEVER deletes any S3 keys or writes media statuses
    const deletedKeys = [];
    const uploadedKeys = [];
    await handleDroppedJob(
        {
            type: DB_BACKUP_JOB_TYPE,
            folderPath: '2026/trip',
            baseName: '1',
            statusKey: 'processing/2026/trip/1.json',
        },
        DB_BACKUP_JOB_TYPE,
        {
            deleteFromS3: async (k) => deletedKeys.push(k),
            uploadToS3: async (_b, k) => uploadedKeys.push(k),
            setJobProgress: async () => {},
            warn: () => {},
            error: () => {},
        },
    );
    assert.deepEqual(deletedKeys, []);
    assert.deepEqual(uploadedKeys, []);

    // 3. startDbBackupScheduler: disabled -> no-op
    let listedWhenDisabled = 0;
    const stopDisabled = startDbBackupScheduler({
        isDbBackupS3Enabled: () => false,
        listS3DbBackups: async () => {
            listedWhenDisabled += 1;
            return [];
        },
        initialDelayMs: 5,
    });
    await new Promise((r) => setTimeout(r, 25));
    await stopDisabled();
    assert.equal(listedWhenDisabled, 0);

    // 4. startDbBackupScheduler: stale backup -> enqueues single-flight job
    const enqueuedCalls = [];
    const nowMs = Date.parse('2026-12-29T12:00:00Z');
    const stopStale = startDbBackupScheduler({
        isDbBackupS3Enabled: () => true,
        getDbBackupConfig: () => ({ intervalHours: 24 }),
        listS3DbBackups: async () => [
            {
                name: 'gallery-2026-12-27_100000.sql.gz.enc',
                lastModified: '2026-12-27T10:00:00.000Z',
            },
        ],
        publishDbBackupJobSingleFlight: async (arg) => {
            enqueuedCalls.push(arg);
            return { enqueued: true, jobId: 99 };
        },
        now: () => nowMs,
        initialDelayMs: 5,
        checkIntervalMs: 60_000,
    });
    await new Promise((r) => setTimeout(r, 40));
    await stopStale();
    assert.deepEqual(enqueuedCalls, [{ triggeredBy: 'schedule' }]);

    // 5. startDbBackupScheduler: fresh backup -> does NOT enqueue
    const freshCalls = [];
    const stopFresh = startDbBackupScheduler({
        isDbBackupS3Enabled: () => true,
        getDbBackupConfig: () => ({ intervalHours: 24 }),
        listS3DbBackups: async () => [
            {
                name: 'gallery-2026-12-29_100000.sql.gz.enc',
                lastModified: '2026-12-29T10:00:00.000Z',
            },
        ],
        publishDbBackupJobSingleFlight: async (arg) => {
            freshCalls.push(arg);
            return { enqueued: true, jobId: 100 };
        },
        now: () => nowMs,
        initialDelayMs: 5,
        checkIntervalMs: 60_000,
    });
    await new Promise((r) => setTimeout(r, 40));
    await stopFresh();
    assert.deepEqual(freshCalls, []);

    // 6. startShareLinksPruner invokes pruneExpiredShareLinks cleanly
    let pruneRuns = 0;
    const stopPruner = startShareLinksPruner({
        pruneExpiredShareLinks: async () => {
            pruneRuns += 1;
            return 3;
        },
        initialDelayMs: 5,
        intervalMs: 60_000,
    });
    await new Promise((r) => setTimeout(r, 40));
    await stopPruner();
    assert.ok(pruneRuns >= 1);
});

// --- 6. Static infrastructure assertions ---

test('Infrastructure static checks: Dockerfile, docker-compose.yaml, .env.example, and gallery-deploy.sh', async () => {
    const repoRoot = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        '..',
        '..',
    );
    const [dockerfile, composeYaml, envExample, deploySh] = await Promise.all([
        fs.readFile(path.join(repoRoot, 'backend', 'Dockerfile'), 'utf8'),
        fs.readFile(path.join(repoRoot, 'docker-compose.yaml'), 'utf8'),
        fs.readFile(path.join(repoRoot, '.env.example'), 'utf8'),
        fs.readFile(
            path.join(repoRoot, 'scripts', 'gallery-deploy.sh'),
            'utf8',
        ),
    ]);

    // Pure LF line endings
    for (const [label, content] of [
        ['backend/Dockerfile', dockerfile],
        ['docker-compose.yaml', composeYaml],
        ['.env.example', envExample],
        ['scripts/gallery-deploy.sh', deploySh],
    ]) {
        assert.equal(
            content.includes('\r\n'),
            false,
            `${label} must use pure LF line endings`,
        );
    }

    // Dockerfile: Alpine 3.23 + postgresql18-client + build-time pg_dump 18 check
    assert.match(dockerfile, /^FROM node:24-alpine3\.23$/m);
    assert.match(
        dockerfile,
        /apk add --no-cache libheif-tools libraw-tools ffmpeg postgresql18-client/,
    );
    assert.match(dockerfile, /pg_dump --version/);

    // docker-compose.yaml: least-privilege split between backend and photo-worker
    const backendIdx = composeYaml.indexOf('\n  backend:\n');
    const workerIdx = composeYaml.indexOf('\n  photo-worker:\n');
    assert.ok(backendIdx > 0 && workerIdx > backendIdx);
    const backendSection = composeYaml.slice(backendIdx, workerIdx);
    const workerSection = composeYaml.slice(workerIdx);

    for (const varName of [
        'DB_BACKUP_S3_ENABLED',
        'DB_BACKUP_S3_PREFIX',
        'DB_BACKUP_INTERVAL_HOURS',
        'DB_BACKUP_RETENTION_COUNT',
    ]) {
        assert.match(
            backendSection,
            new RegExp(`${varName}=\\$\\{${varName}:-`),
            `backend must receive ${varName}`,
        );
        assert.match(
            workerSection,
            new RegExp(`${varName}=\\$\\{${varName}:-`),
            `photo-worker must receive ${varName}`,
        );
    }

    // Backend explicitly clears DB_BACKUP_ENCRYPTION_KEY and only gets boolean flag
    assert.match(backendSection, /^\s+-\s+DB_BACKUP_ENCRYPTION_KEY=\s*$/m);
    assert.match(
        backendSection,
        /DB_BACKUP_ENCRYPTION_CONFIGURED=\$\{DB_BACKUP_ENCRYPTION_KEY:\+true\}/,
    );
    // Worker receives the actual key
    assert.match(
        workerSection,
        /DB_BACKUP_ENCRYPTION_KEY=\$\{DB_BACKUP_ENCRYPTION_KEY:-\}/,
    );

    // .env.example documents all DB_BACKUP_* vars with expected defaults
    assert.match(envExample, /^DB_BACKUP_S3_ENABLED=true$/m);
    assert.match(envExample, /^DB_BACKUP_S3_PREFIX=_backups\/db$/m);
    assert.match(envExample, /^DB_BACKUP_INTERVAL_HOURS=24$/m);
    assert.match(envExample, /^DB_BACKUP_RETENTION_COUNT=14$/m);
    assert.match(envExample, /^DB_BACKUP_ENCRYPTION_KEY=$/m);

    // gallery-deploy.sh: generates DB_BACKUP_ENCRYPTION_KEY + backup-s3 & restore-s3 commands
    assert.match(
        deploySh,
        /ensure_env_secret "\$env_file" "DB_BACKUP_ENCRYPTION_KEY"/,
    );
    assert.match(deploySh, /cmd_backup_s3\(\)/);
    assert.match(deploySh, /cmd_restore_s3\(\)/);
    assert.match(deploySh, /backup-s3\)\s+cmd_backup_s3/);
    assert.match(deploySh, /restore-s3\)\s+cmd_restore_s3/);
    assert.match(
        deploySh,
        /-e DOTENV_CONFIG_QUIET=true -e LOG_LEVEL= photo-worker node scripts\/backupS3Cli\.js run/,
    );
    assert.match(
        deploySh,
        /-e DOTENV_CONFIG_QUIET=true -e LOG_LEVEL= photo-worker node scripts\/backupS3Cli\.js list/,
    );
    assert.match(
        deploySh,
        /-e DOTENV_CONFIG_QUIET=true -e LOG_LEVEL= photo-worker node scripts\/backupS3Cli\.js download/,
    );
    assert.match(deploySh, /cmd_restore "\$tmp_restore"/);
});

after(async () => {
    await pool.end().catch(() => {});
});
