import { spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import fsPromises from 'fs/promises';
import os from 'os';
import path from 'path';
import { Readable, Writable } from 'stream';
import { pipeline } from 'stream/promises';
import zlib from 'zlib';
import pool from '../db.js';
import { markPermanentJobError } from './jobErrors.js';
import { formatSafeError, redactSecrets } from './logger.js';
import {
    deleteFromS3,
    downloadS3ToFile,
    headObjectMeta,
    listAllObjects,
    uploadFileToS3Multipart,
} from './s3Client.js';

export const DB_BACKUP_JOB_TYPE = 'db-backup';
export const DB_BACKUP_ADVISORY_LOCK_KEY = 732910480;
export const DEFAULT_BACKUP_S3_PREFIX = '_backups/db';
export const DEFAULT_BACKUP_INTERVAL_HOURS = 24;
export const MIN_BACKUP_INTERVAL_HOURS = 1;
export const MAX_BACKUP_INTERVAL_HOURS = 720;
export const DEFAULT_BACKUP_RETENTION_COUNT = 14;
export const MIN_BACKUP_RETENTION_COUNT = 1;
export const MAX_BACKUP_RETENTION_COUNT = 365;
export const BACKUP_FILE_NAME_RE =
    /^gallery-\d{4}-\d{2}-\d{2}_\d{6}\.sql\.gz(\.enc)?$/;

const ENC_MAGIC = Buffer.from('PGDBENC1', 'ascii');
const ENC_MODE_RAW = 0x01;
const ENC_MODE_PASSPHRASE = 0x02;
const ENC_SALT_BYTES = 16;
const ENC_IV_BYTES = 12;
const ENC_TAG_BYTES = 16;
const ENC_KEY_BYTES = 32;
const ENC_MIN_PASSPHRASE_LEN = 8;
const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };

const SAFE_PREFIX_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const FORBIDDEN_MEDIA_EXACT_ROOTS = new Set([
    'preview',
    'original_photo',
    'original_video',
    'processing',
]);

const DEFAULT_PG_DUMP_TIMEOUT_MS = 30 * 60 * 1000;
const KILL_GRACE_MS = 5_000;
const STDERR_CAPTURE_LIMIT = 4096;

function parseTruthyFlag(raw) {
    const value = String(raw ?? '')
        .trim()
        .toLowerCase();
    return value === 'true' || value === '1';
}

function parseClampedInt(raw, fallback, min, max) {
    const str = String(raw ?? '').trim();
    if (!str) {
        return fallback;
    }
    const parsed = Number(str);
    if (!Number.isFinite(parsed)) {
        return fallback;
    }
    return Math.min(max, Math.max(min, Math.floor(parsed)));
}

function hasControlChars(str) {
    for (let i = 0; i < str.length; i += 1) {
        const code = str.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) {
            return true;
        }
    }
    return false;
}

function createAbortError(signal, fallbackMessage = 'Database backup aborted') {
    if (signal?.reason instanceof Error) {
        return signal.reason;
    }
    const err = new Error(fallbackMessage);
    err.name = 'AbortError';
    return err;
}

export function isDbBackupAllowUnencrypted(env = process.env) {
    return (
        String(env?.DB_BACKUP_ALLOW_UNENCRYPTED ?? '')
            .trim()
            .toLowerCase() === 'true'
    );
}

export function isBackupEncryptionRequired(env = process.env) {
    return !isDbBackupAllowUnencrypted(env);
}

export function isBackupEncryptionConfigured(env = process.env) {
    const hasKey = Boolean(String(env?.DB_BACKUP_ENCRYPTION_KEY || '').trim());
    return (
        hasKey ||
        parseTruthyFlag(env?.DB_BACKUP_ENCRYPTION_CONFIGURED) ||
        parseTruthyFlag(env?.DB_BACKUP_ENCRYPTION_ENABLED)
    );
}

export function isDbBackupBlockedByMissingKey(env = process.env) {
    return (
        parseTruthyFlag(env?.DB_BACKUP_S3_ENABLED) &&
        !isBackupEncryptionConfigured(env) &&
        isBackupEncryptionRequired(env)
    );
}

export function isDbBackupS3Enabled(env = process.env) {
    if (!parseTruthyFlag(env?.DB_BACKUP_S3_ENABLED)) {
        return false;
    }
    return isBackupEncryptionConfigured(env) || isDbBackupAllowUnencrypted(env);
}

export function normalizeBackupS3Prefix(rawPrefix) {
    if (typeof rawPrefix !== 'string') {
        throw markPermanentJobError(
            new Error('DB_BACKUP_S3_PREFIX must be a non-empty string'),
        );
    }
    if (hasControlChars(rawPrefix)) {
        throw markPermanentJobError(
            new Error('DB_BACKUP_S3_PREFIX contains unsafe characters'),
        );
    }
    const trimmed = rawPrefix.trim();
    if (!trimmed || trimmed.includes('\\') || trimmed.includes('..')) {
        throw markPermanentJobError(
            new Error('DB_BACKUP_S3_PREFIX contains unsafe characters'),
        );
    }

    const stripped = trimmed.replace(/^\/+|\/+$/g, '');
    if (!stripped || stripped.length > 128) {
        throw markPermanentJobError(
            new Error('DB_BACKUP_S3_PREFIX must be 1..128 characters'),
        );
    }

    const segments = stripped.split('/');
    if (segments.length === 0 || segments.length > 6) {
        throw markPermanentJobError(
            new Error('DB_BACKUP_S3_PREFIX has invalid path depth'),
        );
    }

    for (const seg of segments) {
        if (
            !seg ||
            seg === '.' ||
            seg === '..' ||
            !SAFE_PREFIX_SEGMENT_RE.test(seg)
        ) {
            throw markPermanentJobError(
                new Error('DB_BACKUP_S3_PREFIX contains an invalid segment'),
            );
        }
    }

    const firstRoot = segments[0].toLowerCase();
    if (
        FORBIDDEN_MEDIA_EXACT_ROOTS.has(firstRoot) ||
        firstRoot.startsWith('screen-') ||
        firstRoot.startsWith('video_')
    ) {
        throw markPermanentJobError(
            new Error(
                `DB_BACKUP_S3_PREFIX cannot target reserved media prefix "${segments[0]}"`,
            ),
        );
    }

    return segments.join('/');
}

function resolveBackupS3Prefix(env = process.env) {
    const raw = env?.DB_BACKUP_S3_PREFIX;
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        return DEFAULT_BACKUP_S3_PREFIX;
    }
    return normalizeBackupS3Prefix(String(raw));
}

export function getDbBackupConfig(env = process.env) {
    const encrypted = isBackupEncryptionConfigured(env);
    const enabled = isDbBackupS3Enabled(env);
    const prefix = resolveBackupS3Prefix(env);
    const intervalHours = parseClampedInt(
        env?.DB_BACKUP_INTERVAL_HOURS,
        DEFAULT_BACKUP_INTERVAL_HOURS,
        MIN_BACKUP_INTERVAL_HOURS,
        MAX_BACKUP_INTERVAL_HOURS,
    );
    const retentionCount = parseClampedInt(
        env?.DB_BACKUP_RETENTION_COUNT,
        DEFAULT_BACKUP_RETENTION_COUNT,
        MIN_BACKUP_RETENTION_COUNT,
        MAX_BACKUP_RETENTION_COUNT,
    );

    return {
        enabled,
        prefix,
        intervalHours,
        retentionCount,
        encrypted,
    };
}

export function isValidBackupFileName(name) {
    return typeof name === 'string' && BACKUP_FILE_NAME_RE.test(name);
}

export function formatBackupTimestamp(date = new Date()) {
    const d = date instanceof Date ? date : new Date(date);
    const yyyy = String(d.getUTCFullYear()).padStart(4, '0');
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    const hh = String(d.getUTCHours()).padStart(2, '0');
    const min = String(d.getUTCMinutes()).padStart(2, '0');
    const ss = String(d.getUTCSeconds()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}_${hh}${min}${ss}`;
}

export function parseBackupEncryptionKey(rawKey) {
    if (
        rawKey &&
        typeof rawKey === 'object' &&
        (rawKey.mode === 'raw' || rawKey.mode === 'passphrase')
    ) {
        return rawKey;
    }
    if (rawKey === undefined || rawKey === null) {
        return null;
    }
    const trimmed = String(rawKey).trim();
    if (!trimmed) {
        return null;
    }
    if (HEX_64_RE.test(trimmed)) {
        return {
            mode: 'raw',
            modeByte: ENC_MODE_RAW,
            key: Buffer.from(trimmed, 'hex'),
        };
    }
    if (trimmed.length < ENC_MIN_PASSPHRASE_LEN) {
        throw markPermanentJobError(
            new Error(
                `DB_BACKUP_ENCRYPTION_KEY must be a 64-char hex key or a passphrase of at least ${ENC_MIN_PASSPHRASE_LEN} characters`,
            ),
        );
    }
    return {
        mode: 'passphrase',
        modeByte: ENC_MODE_PASSPHRASE,
        passphrase: trimmed,
    };
}

function derivePassphraseKey(passphrase, salt) {
    return crypto.scryptSync(passphrase, salt, ENC_KEY_BYTES, SCRYPT_PARAMS);
}

async function* encryptStreamChunks(readStream, header, cipher) {
    yield header;
    for await (const chunk of readStream) {
        const encrypted = cipher.update(chunk);
        if (encrypted.length > 0) {
            yield encrypted;
        }
    }
    const finalChunk = cipher.final();
    if (finalChunk.length > 0) {
        yield finalChunk;
    }
    yield cipher.getAuthTag();
}

export async function encryptFileAesGcm(
    inputPath,
    outputPath,
    rawKey,
    { signal = null } = {},
) {
    const parsed = parseBackupEncryptionKey(rawKey);
    if (!parsed) {
        throw markPermanentJobError(
            new Error('Backup encryption key is required'),
        );
    }

    const salt =
        parsed.mode === 'passphrase'
            ? crypto.randomBytes(ENC_SALT_BYTES)
            : Buffer.alloc(0);
    const keyBuf =
        parsed.mode === 'raw'
            ? Buffer.from(parsed.key)
            : derivePassphraseKey(parsed.passphrase, salt);
    const iv = crypto.randomBytes(ENC_IV_BYTES);
    const header = Buffer.concat([
        ENC_MAGIC,
        Buffer.from([parsed.modeByte]),
        salt,
        iv,
    ]);

    const tmpOut = `${outputPath}.enc-${crypto.randomUUID()}`;
    let readStream = null;
    try {
        if (signal?.aborted) {
            throw createAbortError(signal);
        }
        const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
        cipher.setAAD(header);
        readStream = fs.createReadStream(inputPath);
        const outStream = fs.createWriteStream(tmpOut, { mode: 0o600 });
        const source = Readable.from(
            encryptStreamChunks(readStream, header, cipher),
        );
        if (signal) {
            await pipeline(source, outStream, { signal });
        } else {
            await pipeline(source, outStream);
        }
        await fsPromises.chmod(tmpOut, 0o600).catch(() => {});
        await fsPromises.rename(tmpOut, outputPath);
        const stat = await fsPromises.stat(outputPath);
        return {
            outputPath,
            sizeBytes: stat.size,
            mode: parsed.mode,
        };
    } catch (err) {
        if (readStream && typeof readStream.destroy === 'function') {
            readStream.destroy();
        }
        await fsPromises.unlink(tmpOut).catch(() => {});
        throw err;
    } finally {
        keyBuf.fill(0);
    }
}

async function* decryptStreamChunks(readStream, decipher) {
    for await (const chunk of readStream) {
        const plain = decipher.update(chunk);
        if (plain.length > 0) {
            yield plain;
        }
    }
    const finalChunk = decipher.final();
    if (finalChunk.length > 0) {
        yield finalChunk;
    }
}

export async function decryptFileAesGcm(
    inputPath,
    outputPath,
    rawKey,
    { signal = null } = {},
) {
    const parsed = parseBackupEncryptionKey(rawKey);
    if (!parsed) {
        throw markPermanentJobError(
            new Error('Backup encryption key is required to decrypt backup'),
        );
    }

    const stat = await fsPromises.stat(inputPath);
    const minRawSize = ENC_MAGIC.length + 1 + ENC_IV_BYTES + ENC_TAG_BYTES;
    if (stat.size < minRawSize) {
        throw new Error('Encrypted backup file is truncated or invalid');
    }

    let header;
    let modeByte;
    let salt = Buffer.alloc(0);
    let iv;
    let authTag;
    let headerLen;

    const fh = await fsPromises.open(inputPath, 'r');
    try {
        const prefixBuf = Buffer.alloc(ENC_MAGIC.length + 1);
        const prefixRead = await fh.read(prefixBuf, 0, prefixBuf.length, 0);
        if (prefixRead.bytesRead < prefixBuf.length) {
            throw new Error('Encrypted backup header is incomplete');
        }
        if (!prefixBuf.subarray(0, ENC_MAGIC.length).equals(ENC_MAGIC)) {
            throw new Error('Invalid encrypted backup magic header');
        }

        modeByte = prefixBuf[ENC_MAGIC.length];
        if (modeByte === ENC_MODE_RAW) {
            headerLen = ENC_MAGIC.length + 1 + ENC_IV_BYTES;
        } else if (modeByte === ENC_MODE_PASSPHRASE) {
            headerLen = ENC_MAGIC.length + 1 + ENC_SALT_BYTES + ENC_IV_BYTES;
        } else {
            throw new Error('Unsupported encrypted backup format version');
        }

        if (stat.size < headerLen + ENC_TAG_BYTES) {
            throw new Error('Encrypted backup file is truncated');
        }

        header = Buffer.alloc(headerLen);
        const headerRead = await fh.read(header, 0, headerLen, 0);
        if (headerRead.bytesRead < headerLen) {
            throw new Error('Failed to read encrypted backup header');
        }

        if (modeByte === ENC_MODE_PASSPHRASE) {
            salt = header.subarray(
                ENC_MAGIC.length + 1,
                ENC_MAGIC.length + 1 + ENC_SALT_BYTES,
            );
            iv = header.subarray(
                ENC_MAGIC.length + 1 + ENC_SALT_BYTES,
                headerLen,
            );
        } else {
            iv = header.subarray(ENC_MAGIC.length + 1, headerLen);
        }

        authTag = Buffer.alloc(ENC_TAG_BYTES);
        const tagRead = await fh.read(
            authTag,
            0,
            ENC_TAG_BYTES,
            stat.size - ENC_TAG_BYTES,
        );
        if (tagRead.bytesRead < ENC_TAG_BYTES) {
            throw new Error('Failed to read encrypted backup auth tag');
        }
    } finally {
        await fh.close();
    }

    let keyBuf;
    if (modeByte === ENC_MODE_RAW) {
        if (parsed.mode !== 'raw') {
            throw new Error(
                'Backup was encrypted with a 64-char hex key, but a passphrase was provided',
            );
        }
        keyBuf = Buffer.from(parsed.key);
    } else {
        if (parsed.mode !== 'passphrase') {
            throw new Error(
                'Backup was encrypted with a passphrase, but a 64-char hex key was provided',
            );
        }
        keyBuf = derivePassphraseKey(parsed.passphrase, salt);
    }

    const ciphertextLen = stat.size - headerLen - ENC_TAG_BYTES;
    const tmpOut = `${outputPath}.dec-${crypto.randomUUID()}`;
    let readStream = null;

    try {
        if (signal?.aborted) {
            throw createAbortError(signal);
        }
        const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv);
        decipher.setAAD(header);
        decipher.setAuthTag(authTag);

        if (ciphertextLen === 0) {
            const finalBuf = decipher.final();
            await fsPromises.writeFile(tmpOut, finalBuf, { mode: 0o600 });
        } else {
            readStream = fs.createReadStream(inputPath, {
                start: headerLen,
                end: stat.size - ENC_TAG_BYTES - 1,
            });
            const outStream = fs.createWriteStream(tmpOut, { mode: 0o600 });
            const source = Readable.from(
                decryptStreamChunks(readStream, decipher),
            );
            if (signal) {
                await pipeline(source, outStream, { signal });
            } else {
                await pipeline(source, outStream);
            }
        }

        // Rename ONLY after AES-GCM auth tag verification succeeded in decipher.final()
        await fsPromises.chmod(tmpOut, 0o600).catch(() => {});
        await fsPromises.rename(tmpOut, outputPath);
        const outStat = await fsPromises.stat(outputPath);
        return {
            outputPath,
            sizeBytes: outStat.size,
            encrypted: true,
        };
    } catch (err) {
        if (readStream && typeof readStream.destroy === 'function') {
            readStream.destroy();
        }
        await fsPromises.unlink(tmpOut).catch(() => {});
        throw err;
    } finally {
        keyBuf.fill(0);
    }
}

export async function verifyGzipFile(filePath, { signal = null } = {}) {
    const stat = await fsPromises.stat(filePath);
    if (stat.size < 18) {
        throw new Error('Gzip backup file is empty or truncated');
    }

    const magic = Buffer.alloc(2);
    const fh = await fsPromises.open(filePath, 'r');
    try {
        const readRes = await fh.read(magic, 0, 2, 0);
        if (readRes.bytesRead < 2 || magic[0] !== 0x1f || magic[1] !== 0x8b) {
            throw new Error('Backup file does not have a valid gzip header');
        }
    } finally {
        await fh.close();
    }

    let uncompressedBytes = 0;
    const sink = new Writable({
        write(chunk, _encoding, callback) {
            uncompressedBytes += chunk.length;
            callback();
        },
    });
    const gunzip = zlib.createGunzip();
    const readStream = fs.createReadStream(filePath);
    try {
        if (signal) {
            await pipeline(readStream, gunzip, sink, { signal });
        } else {
            await pipeline(readStream, gunzip, sink);
        }
    } catch (err) {
        readStream.destroy();
        throw err;
    }

    if (uncompressedBytes <= 0) {
        throw new Error('Gzip backup decompressed to zero bytes');
    }

    return {
        compressedBytes: stat.size,
        uncompressedBytes,
    };
}

function sortBackupsNewestFirst(items) {
    return items.sort((a, b) => {
        const timeA = a.lastModified ? Date.parse(a.lastModified) : NaN;
        const timeB = b.lastModified ? Date.parse(b.lastModified) : NaN;
        if (
            Number.isFinite(timeA) &&
            Number.isFinite(timeB) &&
            timeA !== timeB
        ) {
            return timeB - timeA;
        }
        return b.name.localeCompare(a.name);
    });
}

export async function listS3DbBackups(deps = {}) {
    const env = deps.env || process.env;
    const listAll = deps.listAllObjects || listAllObjects;
    const prefix = resolveBackupS3Prefix(env);
    const prefixSlash = `${prefix}/`;

    const objects = await listAll(prefixSlash);
    const backups = [];

    for (const obj of objects || []) {
        const key = String(obj?.Key || '').trim();
        if (!key.startsWith(prefixSlash)) {
            continue;
        }
        const name = key.slice(prefixSlash.length);
        if (!name || name.includes('/') || !isValidBackupFileName(name)) {
            continue;
        }
        const parsedDate = obj?.LastModified
            ? new Date(obj.LastModified)
            : null;
        const lastModified =
            parsedDate && Number.isFinite(parsedDate.getTime())
                ? parsedDate.toISOString()
                : null;
        backups.push({
            name,
            key,
            sizeBytes: Number(obj?.Size) || 0,
            lastModified,
            encrypted: name.endsWith('.enc'),
        });
    }

    return sortBackupsNewestFirst(backups);
}

export async function deleteS3DbBackup(fileName, deps = {}) {
    if (!isValidBackupFileName(fileName)) {
        const err = new Error('Invalid backup file name');
        err.code = 'INVALID_BACKUP_NAME';
        err.status = 400;
        throw err;
    }

    const env = deps.env || process.env;
    const deleteObj = deps.deleteFromS3 || deleteFromS3;
    const headObj =
        deps.headObjectMeta !== undefined
            ? deps.headObjectMeta
            : deps.deleteFromS3
              ? null
              : headObjectMeta;
    const prefix = resolveBackupS3Prefix(env);
    const key = `${prefix}/${fileName}`;

    if (typeof headObj === 'function') {
        const meta = await headObj(key, { silentNotFound: true });
        if (!meta?.exists) {
            return { deleted: false, name: fileName };
        }
    }

    await deleteObj(key);
    return { deleted: true, name: fileName };
}

export async function downloadAndDecryptS3DbBackup(
    fileName,
    destPath,
    deps = {},
) {
    if (!isValidBackupFileName(fileName)) {
        const err = new Error('Invalid backup file name');
        err.code = 'INVALID_BACKUP_NAME';
        err.status = 400;
        throw err;
    }
    const cleanDest = String(destPath || '').trim();
    if (!cleanDest) {
        throw new Error('Destination path is required');
    }

    const env = deps.env || process.env;
    const downloadFn = deps.downloadS3ToFile || downloadS3ToFile;
    const signal = deps.signal || null;
    const prefix = resolveBackupS3Prefix(env);
    const key = `${prefix}/${fileName}`;
    const encrypted = fileName.endsWith('.enc');

    const destDir = path.dirname(path.resolve(cleanDest));
    await fsPromises.mkdir(destDir, { recursive: true });

    if (encrypted) {
        const rawKey = env?.DB_BACKUP_ENCRYPTION_KEY;
        const parsedKey = parseBackupEncryptionKey(rawKey);
        if (!parsedKey) {
            throw new Error(
                'DB_BACKUP_ENCRYPTION_KEY is required to decrypt .enc backup',
            );
        }

        const tmpDir = await fsPromises.mkdtemp(
            path.join(os.tmpdir(), 'gallery-db-restore-'),
        );
        await fsPromises.chmod(tmpDir, 0o700).catch(() => {});
        const tmpEncPath = path.join(tmpDir, 'backup.sql.gz.enc');
        const tmpDecPath = path.join(tmpDir, 'backup.sql.gz');

        try {
            await downloadFn(key, tmpEncPath, { signal });
            await decryptFileAesGcm(tmpEncPath, tmpDecPath, rawKey, {
                signal,
            });
            await verifyGzipFile(tmpDecPath, { signal });
            await fsPromises.chmod(tmpDecPath, 0o600).catch(() => {});
            try {
                await fsPromises.rename(tmpDecPath, cleanDest);
            } catch (renameErr) {
                if (renameErr?.code !== 'EXDEV') {
                    throw renameErr;
                }
                await fsPromises.copyFile(tmpDecPath, cleanDest);
                await fsPromises.chmod(cleanDest, 0o600).catch(() => {});
            }
            const stat = await fsPromises.stat(cleanDest);
            return {
                sizeBytes: stat.size,
                encrypted: true,
            };
        } finally {
            await fsPromises
                .rm(tmpDir, { recursive: true, force: true })
                .catch(() => {});
        }
    }

    const tmpPlainPath = `${cleanDest}.dl-${crypto.randomUUID()}`;
    try {
        await downloadFn(key, tmpPlainPath, { signal });
        await verifyGzipFile(tmpPlainPath, { signal });
        await fsPromises.chmod(tmpPlainPath, 0o600).catch(() => {});
        await fsPromises.rename(tmpPlainPath, cleanDest);
        const stat = await fsPromises.stat(cleanDest);
        return {
            sizeBytes: stat.size,
            encrypted: false,
        };
    } catch (err) {
        await fsPromises.unlink(tmpPlainPath).catch(() => {});
        throw err;
    }
}

async function runPgDumpToGzip({
    outputPath,
    env,
    spawnFn,
    signal,
    timeoutMs,
}) {
    const host = String(env?.PG_HOST || 'postgres').trim();
    const port = String(env?.PG_PORT || '5432').trim();
    const user = String(env?.PG_USER || 'postgres').trim();
    const database = String(env?.PG_DATABASE || '').trim();
    const password = String(env?.PG_PASSWORD ?? '');

    if (!database) {
        throw markPermanentJobError(
            new Error('PG_DATABASE is required for PostgreSQL backup'),
        );
    }

    const args = [
        '--clean',
        '--if-exists',
        '--no-owner',
        '--no-privileges',
        '--exclude-table-data=public.session',
        '--exclude-table-data=public.jobs',
        '-h',
        host,
        '-p',
        port,
        '-U',
        user,
        database,
    ];

    const childEnv = { ...env };
    delete childEnv.DB_BACKUP_ENCRYPTION_KEY;
    if (password) {
        childEnv.PGPASSWORD = password;
    }

    const child = spawnFn('pg_dump', args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: childEnv,
    });

    let stderrText = '';
    if (child.stderr) {
        child.stderr.on('data', (chunk) => {
            if (stderrText.length < STDERR_CAPTURE_LIMIT) {
                stderrText += chunk
                    .toString('utf8')
                    .slice(0, STDERR_CAPTURE_LIMIT - stderrText.length);
            }
        });
    }

    let killedByTimeout = false;
    let forceKillTimer = null;
    const terminateChild = () => {
        try {
            child.kill('SIGTERM');
        } catch {
            // process already exited
        }
        forceKillTimer = setTimeout(() => {
            try {
                child.kill('SIGKILL');
            } catch {
                // process already exited
            }
        }, KILL_GRACE_MS);
        if (typeof forceKillTimer.unref === 'function') {
            forceKillTimer.unref();
        }
    };

    const onAbort = () => terminateChild();
    if (signal) {
        if (signal.aborted) {
            terminateChild();
        } else {
            signal.addEventListener('abort', onAbort, { once: true });
        }
    }

    const effectiveTimeoutMs =
        Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
            ? Math.floor(Number(timeoutMs))
            : DEFAULT_PG_DUMP_TIMEOUT_MS;
    const timeoutTimer = setTimeout(() => {
        killedByTimeout = true;
        terminateChild();
    }, effectiveTimeoutMs);
    if (typeof timeoutTimer.unref === 'function') {
        timeoutTimer.unref();
    }

    const exitPromise = new Promise((resolve, reject) => {
        child.once('error', (err) => reject(err));
        child.once('close', (code, exitSignal) =>
            resolve({ code, signal: exitSignal }),
        );
    });

    const gzip = zlib.createGzip({ level: 6 });
    const outStream = fs.createWriteStream(outputPath, { mode: 0o600 });

    try {
        const pipePromise = signal
            ? pipeline(child.stdout, gzip, outStream, { signal })
            : pipeline(child.stdout, gzip, outStream);

        const [pipeRes, exitRes] = await Promise.allSettled([
            pipePromise,
            exitPromise,
        ]);

        if (signal?.aborted) {
            throw createAbortError(signal);
        }

        if (exitRes.status === 'rejected') {
            const err = exitRes.reason;
            if (err?.code === 'ENOENT') {
                const missingErr = new Error(
                    'pg_dump binary not found (install postgresql18-client)',
                );
                missingErr.code = 'ENOENT';
                throw markPermanentJobError(missingErr);
            }
            throw err;
        }

        if (killedByTimeout) {
            const err = new Error(
                `pg_dump timed out after ${effectiveTimeoutMs}ms`,
            );
            err.code = 'ETIMEDOUT';
            throw err;
        }

        const { code, signal: exitSignal } = exitRes.value;
        if (code !== 0 || exitSignal) {
            const safeDetail = redactSecrets(stderrText)
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 240);
            const err = new Error(
                `pg_dump failed (code=${code ?? 'null'}, signal=${exitSignal ?? 'null'})${safeDetail ? `: ${safeDetail}` : ''}`,
            );
            if (exitSignal) {
                err.signal = exitSignal;
            }
            throw err;
        }

        if (pipeRes.status === 'rejected') {
            throw pipeRes.reason;
        }
    } finally {
        clearTimeout(timeoutTimer);
        if (forceKillTimer) {
            clearTimeout(forceKillTimer);
        }
        if (signal) {
            signal.removeEventListener('abort', onAbort);
        }
    }
}

export async function pruneS3DbBackups(
    retentionCount,
    {
        env = process.env,
        listAllObjects: listAll = listAllObjects,
        deleteFromS3: deleteObj = deleteFromS3,
        warn = console.warn,
    } = {},
) {
    const keep = parseClampedInt(
        retentionCount,
        DEFAULT_BACKUP_RETENTION_COUNT,
        MIN_BACKUP_RETENTION_COUNT,
        MAX_BACKUP_RETENTION_COUNT,
    );
    const prefix = resolveBackupS3Prefix(env);
    const backups = await listS3DbBackups({ env, listAllObjects: listAll });
    if (backups.length <= keep) {
        return { prunedCount: 0, keptCount: backups.length };
    }

    const toDelete = backups.slice(keep);
    let prunedCount = 0;
    for (const item of toDelete) {
        const expectedKey = `${prefix}/${item.name}`;
        if (!isValidBackupFileName(item.name) || item.key !== expectedKey) {
            continue;
        }
        try {
            await deleteObj(item.key);
            prunedCount += 1;
        } catch (err) {
            warn('[db-backup] Failed to prune old S3 backup:', {
                fileName: item.name,
                error: formatSafeError(err),
            });
        }
    }

    return {
        prunedCount,
        keptCount: backups.length - prunedCount,
    };
}

export async function runDbBackupToS3(
    { triggeredBy = 'manual', log = null, warn = null } = {},
    deps = {},
) {
    const startedAtMs = Date.now();
    const env = deps.env || process.env;
    const signal = deps.signal || null;
    const spawnFn = deps.spawn || spawn;
    const uploadFn = deps.uploadFileToS3Multipart || uploadFileToS3Multipart;
    const listAll = deps.listAllObjects || listAllObjects;
    const deleteObj = deps.deleteFromS3 || deleteFromS3;
    const connectFn = deps.connect || (() => pool.connect());
    const nowFn = deps.now || (() => new Date());
    const tmpBaseDir = deps.tmpDir || os.tmpdir();
    const logInfo = deps.log || log || console.log;
    const logWarn = deps.warn || warn || console.warn;

    const safeTriggeredBy =
        String(triggeredBy || 'manual')
            .replace(/[^A-Za-z0-9._:@-]/g, '_')
            .slice(0, 64) || 'manual';

    const config = getDbBackupConfig(env);
    const parsedKey = parseBackupEncryptionKey(env?.DB_BACKUP_ENCRYPTION_KEY);

    if (signal?.aborted) {
        throw createAbortError(signal);
    }

    if (!parsedKey && isBackupEncryptionRequired(env)) {
        logWarn(
            '[db-backup] Refusing unencrypted S3 database backup (encryption_key_missing): set DB_BACKUP_ENCRYPTION_KEY (e.g. openssl rand -hex 32) or explicitly opt in with DB_BACKUP_ALLOW_UNENCRYPTED=true',
            {
                reason: 'encryption_key_missing',
                triggeredBy: safeTriggeredBy,
            },
        );
        const err = new Error(
            'DB_BACKUP_ENCRYPTION_KEY is required for S3 database backups (encryption_key_missing)',
        );
        err.code = 'encryption_key_missing';
        throw markPermanentJobError(err);
    }

    const lockClient = await connectFn();
    let lockAcquired = false;
    let releaseWithDestroy = false;

    try {
        const lockRes = await lockClient.query(
            'SELECT pg_try_advisory_lock($1) AS locked',
            [DB_BACKUP_ADVISORY_LOCK_KEY],
        );
        lockAcquired = Boolean(lockRes?.rows?.[0]?.locked);
        if (!lockAcquired) {
            const err = new Error('Database backup is already running');
            err.code = 'DB_BACKUP_ALREADY_RUNNING';
            throw err;
        }

        const tmpWorkDir = await fsPromises.mkdtemp(
            path.join(tmpBaseDir, 'gallery-db-backup-'),
        );
        await fsPromises.chmod(tmpWorkDir, 0o700).catch(() => {});
        const plainGzPath = path.join(tmpWorkDir, 'dump.sql.gz');
        const encPath = path.join(tmpWorkDir, 'dump.sql.gz.enc');

        try {
            await runPgDumpToGzip({
                outputPath: plainGzPath,
                env,
                spawnFn,
                signal,
                timeoutMs: deps.timeoutMs,
            });

            await verifyGzipFile(plainGzPath, { signal });

            const createdDate = nowFn();
            const createdAt = createdDate.toISOString();
            const timestamp = formatBackupTimestamp(createdDate);

            let uploadPath = plainGzPath;
            let encrypted = false;
            let fileName = `gallery-${timestamp}.sql.gz`;
            let contentType = 'application/gzip';

            if (parsedKey) {
                try {
                    await encryptFileAesGcm(plainGzPath, encPath, parsedKey, {
                        signal,
                    });
                } finally {
                    await fsPromises.unlink(plainGzPath).catch(() => {});
                }
                uploadPath = encPath;
                encrypted = true;
                fileName = `gallery-${timestamp}.sql.gz.enc`;
                contentType = 'application/octet-stream';
            }

            if (!isValidBackupFileName(fileName)) {
                throw new Error('Generated backup file name is invalid');
            }

            const key = `${config.prefix}/${fileName}`;
            const uploadStat = await fsPromises.stat(uploadPath);
            if (uploadStat.size <= 0) {
                throw new Error('Backup artifact is empty before S3 upload');
            }

            await uploadFn(uploadPath, key, contentType, {
                signal,
                metadata: {
                    'backup-encrypted': encrypted ? 'true' : 'false',
                },
            });

            let prunedCount = 0;
            try {
                const pruneRes = await pruneS3DbBackups(config.retentionCount, {
                    env,
                    listAllObjects: listAll,
                    deleteFromS3: deleteObj,
                    warn: logWarn,
                });
                prunedCount = pruneRes.prunedCount;
            } catch (pruneErr) {
                logWarn('[db-backup] Retention prune step failed:', {
                    error: formatSafeError(pruneErr),
                });
            }

            const durationMs = Math.max(0, Date.now() - startedAtMs);
            logInfo('[db-backup] PostgreSQL backup uploaded to S3', {
                fileName,
                sizeBytes: uploadStat.size,
                encrypted,
                durationMs,
                prunedCount,
                triggeredBy: safeTriggeredBy,
            });

            return {
                ok: true,
                key,
                fileName,
                sizeBytes: uploadStat.size,
                encrypted,
                durationMs,
                prunedCount,
                createdAt,
            };
        } finally {
            await fsPromises.unlink(plainGzPath).catch(() => {});
            await fsPromises.unlink(encPath).catch(() => {});
            await fsPromises
                .rm(tmpWorkDir, { recursive: true, force: true })
                .catch(() => {});
        }
    } finally {
        if (lockAcquired) {
            try {
                await lockClient.query('SELECT pg_advisory_unlock($1)', [
                    DB_BACKUP_ADVISORY_LOCK_KEY,
                ]);
            } catch {
                // Force destroy pooled client so PostgreSQL drops the session lock immediately
                releaseWithDestroy = true;
            }
        }
        lockClient.release(releaseWithDestroy);
    }
}
