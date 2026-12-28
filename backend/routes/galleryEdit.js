import express from 'express';
import crypto from 'crypto';
import multer from 'multer';
import sharp from 'sharp';
import fs from 'fs/promises';
import fsSync from 'fs';
import os from 'os';
import path from 'path';
import { Transform } from 'stream';
import pool from '../db.js';
import { ensureSchema } from '../utils/schema.js';
import {
    uploadToS3,
    uploadFileToS3,
    uploadFileToS3Multipart,
    deleteFromS3,
    listObjects,
    getSignedUrlForKey,
    getStableSignedUrl,
    getObjectBufferFromS3,
    headObjectMeta,
    isMultipartEtag,
    SINGLE_COPY_MAX_BYTES,
    resolveContentType,
    createMultipartUpload,
    uploadPartToS3,
    completeMultipartUpload,
    abortMultipartUpload,
    listMultipartParts,
} from '../utils/s3Client.js';
import {
    listCards,
    getCardById,
    getCardByPath,
    createCard,
    updateCard,
    deleteCard,
    parseCardPath,
    updateCardPreviewKey,
} from '../utils/cardsStore.js';
import {
    syncCardByPath,
    normalizePreviewInput,
    computeCardStats,
    resolveActiveCardPreview,
} from '../utils/galleryCardSync.js';
import {
    getFolderPreviews,
    refreshFolderPreviews,
    splitFileName,
} from '../utils/folderListing.js';
import {
    clearMediaIndex,
    clearPreviewCache,
    getJobProgressBatch,
    invalidateCardExistsCache,
    setJobProgress,
} from '../utils/s3Cache.js';
import {
    buildSoftDeletedBase,
    getSoftDeleteRetentionDays,
    parseSoftDeleteBase,
    parseNumericIndexFromBase,
} from '../utils/deletionMarker.js';
import {
    JOB_LOCK_TIMEOUT_MS,
    getActiveReconcileJob,
    getFoldersWithActiveJobs,
    publishFolderMutationJobSingleFlight,
    publishPhotoJob,
    publishReconcileJobSingleFlight,
} from '../utils/jobQueue.js';
import {
    MEDIA_FILE_RE,
    ORIGINAL_IMAGE_EXTENSIONS,
    VIDEO_EXTENSIONS,
    sourceKind,
} from '../utils/sourceDecoder.js';
import { hasLocation, stripLocation } from '../utils/stripLocation.js';
import {
    computeFastContentFingerprint,
    extractPhotoExifInfo,
    isValidContentFingerprint,
} from '../utils/contentFingerprint.js';
import {
    findMatchingContentHashes,
    getMediaMetadataForPreviews,
} from '../utils/mediaDimensions.js';
import { requireAdmin } from '../utils/requireRole.js';
import {
    SHARE_MAX_TTL_HOURS,
    SHARE_MIN_TTL_HOURS,
    createShareLink,
    isValidShareId,
    listActiveShareLinks,
    revokeShareLink,
    revokeShareLinksByFolder,
} from '../utils/shareStore.js';
import {
    UploadTokenLimitError,
    createUploadToken,
    isValidUploadTokenId,
    listActiveUploadTokensForUser,
    revokeUploadToken,
} from '../utils/uploadTokenStore.js';
import { rateLimit } from '../utils/rateLimit.js';
import {
    MAX_VIDEO_DURATION_SEC,
    MIN_TMP_FREE_BYTES,
    probeAndValidateVideo,
    validateVideoMagicBuffer,
} from '../utils/videoProcessor.js';
import { logAction, redactSecrets } from '../utils/logger.js';
import { sendError, sendSuccess } from '../utils/apiResponse.js';

const router = express.Router();

// RAW с современных камер весят 25-80 МБ
const DEFAULT_MAX_UPLOAD_MB = 100;
const rawMaxUploadMb = Number(
    process.env.MAX_UPLOAD_MB || DEFAULT_MAX_UPLOAD_MB,
);
const MAX_PHOTO_UPLOAD_MB =
    Number.isFinite(rawMaxUploadMb) && rawMaxUploadMb > 0
        ? Math.floor(rawMaxUploadMb)
        : DEFAULT_MAX_UPLOAD_MB;
const MAX_PHOTO_UPLOAD_BYTES = MAX_PHOTO_UPLOAD_MB * 1024 * 1024;

// Крупные видео до 5 ГБ по умолчанию (расширяется до 10+ ГБ через MAX_VIDEO_UPLOAD_MB)
const DEFAULT_MAX_VIDEO_UPLOAD_MB = 5120;
const rawMaxVideoUploadMb = Number(
    process.env.MAX_VIDEO_UPLOAD_MB || DEFAULT_MAX_VIDEO_UPLOAD_MB,
);
const MAX_VIDEO_UPLOAD_MB =
    Number.isFinite(rawMaxVideoUploadMb) && rawMaxVideoUploadMb > 0
        ? Math.floor(rawMaxVideoUploadMb)
        : DEFAULT_MAX_VIDEO_UPLOAD_MB;
const MAX_VIDEO_UPLOAD_BYTES = MAX_VIDEO_UPLOAD_MB * 1024 * 1024;
const MAX_UPLOAD_BYTES = Math.max(
    MAX_PHOTO_UPLOAD_BYTES,
    MAX_VIDEO_UPLOAD_BYTES,
);

function parseClampedInt(raw, fallback, min, max) {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
        return fallback;
    }
    return Math.min(max, Math.max(min, Math.floor(parsed)));
}

const VIDEO_UPLOAD_CHUNK_MB = parseClampedInt(
    process.env.VIDEO_UPLOAD_CHUNK_MB,
    16,
    5,
    64,
);
const VIDEO_UPLOAD_LARGE_CHUNK_MB = parseClampedInt(
    process.env.VIDEO_UPLOAD_LARGE_CHUNK_MB,
    32,
    5,
    64,
);
const VIDEO_CHUNK_THRESHOLD_MB = parseClampedInt(
    process.env.VIDEO_CHUNK_THRESHOLD_MB,
    64,
    5,
    512,
);
const LARGE_VIDEO_CHUNK_SWITCH_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB
const MULTIPART_MAX_PART_BYTES = 64 * 1024 * 1024; // 64 MiB
const S3_MAX_MULTIPART_PARTS = 10_000;
const UPLOAD_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const UPLOAD_SESSION_ACTIVE_WINDOW_SEC = 5 * 60;
const MULTIPART_INIT_LOCK_KEY = 732910462;
const MAX_CONCURRENT_PARTS_PER_SESSION = 3;
const MAX_CONCURRENT_PARTS_GLOBAL = 6;
const PART1_WAIT_TIMEOUT_MS = 4000;
const COVER_SHARP_MAX_PIXELS = 220_000_000;
const COVER_SHARP_MAX_DIMENSION = 25_000;
const MAX_STATUS_JSON_BYTES = 256 * 1024;
const TMP_MIDSTREAM_CHECK_INTERVAL_BYTES = 16 * 1024 * 1024;
const MAX_PENDING_DELETE_S3_PAGES = 20;
const DEFAULT_UPLOAD_TOKEN_EXPIRY_DAYS = 180;
const MAX_UPLOAD_TOKEN_EXPIRY_DAYS = 365;
const PHOTO_TMP_MIN_FREE_BYTES = 64 * 1024 * 1024;
const CHUNKED_NO_LENGTH_MIN_FREE_BYTES = 128 * 1024 * 1024;
const VIDEO_UPLOAD_TMP_MIN_FREE_BYTES = 256 * 1024 * 1024;
const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ACTIVE_FOLDER_CONFLICT_JOB_TYPES = [
    'gallery-soft-delete',
    'gallery-reorder',
    'gallery-reconcile',
    'photo-upload',
    'video-upload',
];

let activeMultipartPartsGlobal = 0;
const activeMultipartPartsBySession = new Map();
const part1ValidatedSessions = new Set();
const part1ValidationWaiters = new Map(); // sessionId -> Set<{ resolve, reject, timer }>

function safeErrorSummary(err) {
    const code = err?.code || err?.Code || err?.name || 'Error';
    return String(code)
        .replace(/[\r\n]/g, ' ')
        .slice(0, 64);
}

function logRedactedError(label, err) {
    console.error(label, redactSecrets(err?.message || err));
}

function isBidiFormatCode(code) {
    return (
        code === 0x200e ||
        code === 0x200f ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069)
    );
}

export function sanitizeUploadFilename(rawFilename) {
    const normalized = String(rawFilename || '').replace(/\\/g, '/');
    const base = path.posix.basename(normalized);
    let cleaned = '';
    for (let i = 0; i < base.length; i += 1) {
        const code = base.charCodeAt(i);
        if (code === 0 || isBidiFormatCode(code)) {
            continue;
        }
        if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
            cleaned += ' ';
        } else {
            cleaned += base[i];
        }
    }
    return cleaned.replace(/\s+/g, ' ').trim().slice(0, 255).trim();
}

export function acquireMultipartPartSlot(sessionId) {
    const id = String(sessionId || '');
    const currentForSession = activeMultipartPartsBySession.get(id) || 0;
    if (
        activeMultipartPartsGlobal >= MAX_CONCURRENT_PARTS_GLOBAL ||
        currentForSession >= MAX_CONCURRENT_PARTS_PER_SESSION
    ) {
        return null;
    }
    activeMultipartPartsGlobal += 1;
    activeMultipartPartsBySession.set(id, currentForSession + 1);
    let released = false;
    return () => {
        if (released) {
            return;
        }
        released = true;
        activeMultipartPartsGlobal = Math.max(
            0,
            activeMultipartPartsGlobal - 1,
        );
        const cur = activeMultipartPartsBySession.get(id) || 0;
        if (cur <= 1) {
            activeMultipartPartsBySession.delete(id);
        } else {
            activeMultipartPartsBySession.set(id, cur - 1);
        }
    };
}

function notifyPart1Validation(sessionId, ok, err = null) {
    const id = String(sessionId || '');
    if (ok) {
        if (part1ValidatedSessions.size >= 5000) {
            part1ValidatedSessions.clear();
        }
        part1ValidatedSessions.add(id);
    }
    const waiters = part1ValidationWaiters.get(id);
    if (!waiters) {
        return;
    }
    part1ValidationWaiters.delete(id);
    for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        if (ok) {
            waiter.resolve(true);
        } else {
            waiter.reject(
                err ||
                    new MagicBytesValidationError(
                        'Unsupported video container signature',
                    ),
            );
        }
    }
}

function waitForPart1Validation(
    sessionId,
    { timeoutMs = PART1_WAIT_TIMEOUT_MS, signal = null } = {},
) {
    const id = String(sessionId || '');
    if (part1ValidatedSessions.has(id)) {
        return Promise.resolve(true);
    }
    if (signal?.aborted) {
        const abortErr = new Error('Upload aborted');
        abortErr.name = 'AbortError';
        return Promise.reject(abortErr);
    }
    return new Promise((resolve, reject) => {
        const waiters = part1ValidationWaiters.get(id) || new Set();
        const entry = {
            resolve: (val) => {
                if (signal && onAbort) {
                    signal.removeEventListener('abort', onAbort);
                }
                resolve(val);
            },
            reject: (err) => {
                if (signal && onAbort) {
                    signal.removeEventListener('abort', onAbort);
                }
                reject(err);
            },
            timer: null,
        };
        const onAbort = () => {
            clearTimeout(entry.timer);
            waiters.delete(entry);
            if (waiters.size === 0) {
                part1ValidationWaiters.delete(id);
            }
            const abortErr = new Error('Upload aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
        };
        entry.timer = setTimeout(() => {
            waiters.delete(entry);
            if (waiters.size === 0) {
                part1ValidationWaiters.delete(id);
            }
            if (signal) {
                signal.removeEventListener('abort', onAbort);
            }
            resolve(false);
        }, timeoutMs);
        if (typeof entry.timer.unref === 'function') {
            entry.timer.unref();
        }
        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }
        waiters.add(entry);
        part1ValidationWaiters.set(id, waiters);
    });
}

const rawUploadRateLimit = Number(process.env.UPLOAD_RATE_LIMIT_PER_10M || 30);
const UPLOAD_RATE_LIMIT_MAX =
    Number.isInteger(rawUploadRateLimit) && rawUploadRateLimit > 0
        ? rawUploadRateLimit
        : 30;
const uploadRateLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    max: UPLOAD_RATE_LIMIT_MAX,
});

const rawMaxConcurrentVideoUploads = Number(
    process.env.MAX_CONCURRENT_VIDEO_UPLOADS || 2,
);
const MAX_CONCURRENT_VIDEO_UPLOADS =
    Number.isInteger(rawMaxConcurrentVideoUploads) &&
    rawMaxConcurrentVideoUploads > 0
        ? rawMaxConcurrentVideoUploads
        : 2;
let activeVideoUploads = 0;

const rawMaxConcurrentPhotoGpsStrips = Number(
    process.env.MAX_CONCURRENT_PHOTO_GPS_STRIPS || 1,
);
const MAX_CONCURRENT_PHOTO_GPS_STRIPS =
    Number.isInteger(rawMaxConcurrentPhotoGpsStrips) &&
    rawMaxConcurrentPhotoGpsStrips > 0
        ? rawMaxConcurrentPhotoGpsStrips
        : 1;

export function createAsyncSemaphore(maxConcurrency = 1) {
    const limit =
        Number.isInteger(maxConcurrency) && maxConcurrency > 0
            ? maxConcurrency
            : 1;
    let active = 0;
    const waiters = [];

    const acquire = (signal = null) => {
        if (signal?.aborted) {
            const abortErr = new Error('Upload aborted');
            abortErr.name = 'AbortError';
            return Promise.reject(abortErr);
        }
        if (active < limit) {
            active += 1;
            return Promise.resolve();
        }
        return new Promise((resolve, reject) => {
            const entry = {
                resolve: () => {
                    if (signal && entry.onAbort) {
                        signal.removeEventListener('abort', entry.onAbort);
                    }
                    resolve();
                },
                onAbort: null,
            };
            if (signal) {
                entry.onAbort = () => {
                    const idx = waiters.indexOf(entry);
                    if (idx !== -1) {
                        waiters.splice(idx, 1);
                    }
                    const abortErr = new Error('Upload aborted');
                    abortErr.name = 'AbortError';
                    reject(abortErr);
                };
                signal.addEventListener('abort', entry.onAbort, { once: true });
            }
            waiters.push(entry);
        });
    };

    const release = () => {
        const next = waiters.shift();
        if (next) {
            next.resolve();
            return;
        }
        active = Math.max(0, active - 1);
    };

    return async function withSlot(fn, signal = null) {
        await acquire(signal);
        try {
            return await fn();
        } finally {
            release();
        }
    };
}

const photoGpsStripSemaphore = createAsyncSemaphore(
    MAX_CONCURRENT_PHOTO_GPS_STRIPS,
);
const coverSharpSemaphore = createAsyncSemaphore(2);

class VideoConcurrencyLimitError extends Error {
    constructor(message) {
        super(message);
        this.name = 'VideoConcurrencyLimitError';
    }
}

class MagicBytesValidationError extends Error {
    constructor(message) {
        super(message);
        this.name = 'MagicBytesValidationError';
    }
}

export class DiskSpaceLimitError extends Error {
    constructor(
        message = 'Недостаточно свободного места на сервере для загрузки файлов',
    ) {
        super(message);
        this.name = 'DiskSpaceLimitError';
    }
}

const PHOTO_TEXT_ATTACK_PREFIXES = [
    '#extm3u',
    'ffconcat',
    '<?xml',
    '<html',
    '<!doctype',
    '<svg',
    '<script',
    '#!/',
    'http://',
    'https://',
    'rtsp://',
    'file://',
];

const TIFF_BASED_IMAGE_EXTENSIONS = new Set([
    '.tif',
    '.tiff',
    '.dng',
    '.arw',
    '.srf',
    '.sr2',
    '.nef',
    '.nrw',
    '.pef',
    '.srw',
    '.3fr',
    '.iiq',
    '.erf',
    '.kdc',
    '.dcr',
    '.mos',
    '.rwl',
    '.cr2',
    '.orf',
    '.rw2',
]);

const ISOBMFF_IMAGE_EXTENSIONS = new Set([
    '.avif',
    '.heic',
    '.heif',
    '.hif',
    '.cr3',
]);

function isTiffHeader(buf) {
    if (buf.length < 4) {
        return false;
    }
    const order = buf.toString('latin1', 0, 2);
    if (order !== 'II' && order !== 'MM') {
        return false;
    }
    const le = order === 'II';
    const magic = le ? buf.readUInt16LE(2) : buf.readUInt16BE(2);
    return [42, 43, 0x4f52, 0x5352, 0x55].includes(magic);
}

function isIsoBmffHeader(buf) {
    if (buf.length < 12) {
        return false;
    }
    const boxSize = buf.readUInt32BE(0);
    const atom = buf.toString('latin1', 4, 8);
    return atom === 'ftyp' && (boxSize === 1 || boxSize >= 8);
}

export function validatePhotoMagicBuffer(buf, ext = '') {
    if (!Buffer.isBuffer(buf) || buf.length < 12) {
        return { ok: false, reason: 'File is too small to be a valid image' };
    }

    const asciiHead = buf
        .toString('latin1', 0, Math.min(buf.length, 64))
        .trimStart()
        .toLowerCase();
    for (const bad of PHOTO_TEXT_ATTACK_PREFIXES) {
        if (asciiHead.startsWith(bad)) {
            return {
                ok: false,
                reason: 'Disallowed text or active content header',
            };
        }
    }

    const cleanExt = String(ext || '')
        .trim()
        .toLowerCase();

    const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    const isPng =
        buf[0] === 0x89 &&
        buf[1] === 0x50 &&
        buf[2] === 0x4e &&
        buf[3] === 0x47 &&
        buf[4] === 0x0d &&
        buf[5] === 0x0a &&
        buf[6] === 0x1a &&
        buf[7] === 0x0a;
    const isWebp =
        buf.toString('latin1', 0, 4) === 'RIFF' &&
        buf.toString('latin1', 8, 12) === 'WEBP';
    const isGif =
        buf.toString('latin1', 0, 6) === 'GIF87a' ||
        buf.toString('latin1', 0, 6) === 'GIF89a';
    const isIso = isIsoBmffHeader(buf);
    const isTiff = isTiffHeader(buf);
    const isRaf =
        buf.length >= 16 && buf.toString('latin1', 0, 15) === 'FUJIFILMCCD-RAW';
    const isMrw = buf[0] === 0x00 && buf.toString('latin1', 1, 4) === 'MRM';
    const crwOrder = buf.length >= 14 ? buf.toString('latin1', 0, 2) : '';
    const isCrw =
        (crwOrder === 'II' || crwOrder === 'MM') &&
        buf.toString('latin1', 6, 14) === 'HEAPCCDR';
    const isX3f = buf.toString('latin1', 0, 4) === 'FOVb';

    if (cleanExt === '.jpg' || cleanExt === '.jpeg') {
        return isJpeg
            ? { ok: true, kind: 'jpeg' }
            : { ok: false, reason: 'Unsupported image magic bytes for JPEG' };
    }
    if (cleanExt === '.png') {
        return isPng
            ? { ok: true, kind: 'png' }
            : { ok: false, reason: 'Unsupported image magic bytes for PNG' };
    }
    if (cleanExt === '.webp') {
        return isWebp
            ? { ok: true, kind: 'webp' }
            : { ok: false, reason: 'Unsupported image magic bytes for WebP' };
    }
    if (cleanExt === '.gif') {
        return isGif
            ? { ok: true, kind: 'gif' }
            : { ok: false, reason: 'Unsupported image magic bytes for GIF' };
    }
    if (ISOBMFF_IMAGE_EXTENSIONS.has(cleanExt)) {
        return isIso
            ? { ok: true, kind: 'isobmff' }
            : {
                  ok: false,
                  reason: 'Unsupported image magic bytes for HEIF/CR3',
              };
    }
    if (TIFF_BASED_IMAGE_EXTENSIONS.has(cleanExt)) {
        return isTiff
            ? { ok: true, kind: 'tiff' }
            : {
                  ok: false,
                  reason: 'Unsupported image magic bytes for TIFF/RAW',
              };
    }
    if (cleanExt === '.raf') {
        return isRaf
            ? { ok: true, kind: 'raf' }
            : { ok: false, reason: 'Unsupported image magic bytes for RAF' };
    }
    if (cleanExt === '.mrw') {
        return isMrw
            ? { ok: true, kind: 'mrw' }
            : { ok: false, reason: 'Unsupported image magic bytes for MRW' };
    }
    if (cleanExt === '.crw') {
        return isCrw
            ? { ok: true, kind: 'crw' }
            : { ok: false, reason: 'Unsupported image magic bytes for CRW' };
    }
    if (cleanExt === '.x3f') {
        return isX3f
            ? { ok: true, kind: 'x3f' }
            : { ok: false, reason: 'Unsupported image magic bytes for X3F' };
    }

    // Fallback для .raw или неопределённого расширения: принимаем только известные сигнатуры изображений
    if (
        isJpeg ||
        isPng ||
        isWebp ||
        isGif ||
        isIso ||
        isTiff ||
        isRaf ||
        isMrw ||
        isCrw ||
        isX3f
    ) {
        return { ok: true, kind: 'image' };
    }
    return { ok: false, reason: 'Unsupported image container signature' };
}

export async function sniffPhotoMagicBytes(filePath, ext = '') {
    const handle = await fs.open(filePath, 'r');
    try {
        const buf = Buffer.alloc(64);
        const { bytesRead } = await handle.read(buf, 0, 64, 0);
        return validatePhotoMagicBuffer(buf.subarray(0, bytesRead), ext);
    } finally {
        await handle.close();
    }
}

// Расширение оригинала: только из списка поддерживаемых форматов
// (sourceDecoder.js), имя от клиента не должно задавать произвольное
// расширение (например .html) ключа в S3. Для RAW браузеры часто не знают
// MIME-тип и присылают пустой или application/octet-stream, поэтому
// формат определяется по расширению, а при его отсутствии — по MIME.
const IMAGE_EXTENSION_BY_MIME = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/avif': '.avif',
    'image/gif': '.gif',
    'image/tiff': '.tif',
    'image/heic': '.heic',
    'image/heif': '.heif',
    'image/heic-sequence': '.heic',
    'image/heif-sequence': '.heif',
    'image/x-adobe-dng': '.dng',
};

const VIDEO_EXTENSION_BY_MIME = {
    'video/mp4': '.mp4',
    'video/quicktime': '.mov',
    'video/x-m4v': '.m4v',
    'video/webm': '.webm',
    'video/x-matroska': '.mkv',
    'video/3gpp': '.3gp',
};

function pickImageExtension(file) {
    const clientExt = path
        .extname(String(file?.originalname || ''))
        .toLowerCase();
    if (ORIGINAL_IMAGE_EXTENSIONS.includes(clientExt)) {
        return clientExt;
    }
    return (
        IMAGE_EXTENSION_BY_MIME[String(file?.mimetype || '').toLowerCase()] ||
        null
    );
}

function pickVideoExtension(file) {
    const clientExt = path
        .extname(String(file?.originalname || ''))
        .toLowerCase();
    if (VIDEO_EXTENSIONS.includes(clientExt)) {
        return clientExt;
    }
    return (
        VIDEO_EXTENSION_BY_MIME[String(file?.mimetype || '').toLowerCase()] ||
        null
    );
}

// STRIP_GPS_ON_UPLOAD=true: у новых оригиналов сразу затираются координаты
// (без изменения изображения, см. utils/stripLocation.js и videoProcessor.js)
const STRIP_GPS_ON_UPLOAD = process.env.STRIP_GPS_ON_UPLOAD === 'true';

function parsePositiveInt(raw, fallback) {
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

const MAX_UPLOAD_FILES = parsePositiveInt(
    process.env.MAX_UPLOAD_FILES,
    parsePositiveInt(process.env.MAX_UPLOAD_IMAGES, 15),
);

export function parseBooleanDefaultTrue(value) {
    if (value === undefined || value === null || value === '') {
        return true;
    }
    if (typeof value === 'boolean') {
        return value;
    }
    const normalized = String(value).trim().toLowerCase();
    if (['false', '0', 'no', 'off'].includes(normalized)) {
        return false;
    }
    return true;
}

function ensureRequestUploadDir(req) {
    if (req._uploadTempDirPromise) {
        return req._uploadTempDirPromise;
    }
    const dir = path.join(os.tmpdir(), `gallery-upload-${crypto.randomUUID()}`);
    req._uploadTempDir = dir;
    req._uploadTempDirPromise = fs
        .mkdir(dir, { recursive: true })
        .then(() => dir);
    return req._uploadTempDirPromise;
}

async function removeDirSafe(dir) {
    if (!dir) {
        return;
    }
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
}

// Потоковый StorageEngine с жёсткими лимитами на каждый файл (фото <= MAX_PHOTO_UPLOAD_BYTES,
// видео <= MAX_VIDEO_UPLOAD_BYTES), общим лимитом на запрос и проверкой свободного /tmp каждые 16 МБ.
export function createBoundedDiskStorage({
    prefix = 'gallery-upload-',
    maxPhotoBytes = MAX_PHOTO_UPLOAD_BYTES,
    maxVideoBytes = MAX_VIDEO_UPLOAD_BYTES,
    maxFiles = MAX_UPLOAD_FILES,
    checkIntervalBytes = TMP_MIDSTREAM_CHECK_INTERVAL_BYTES,
    checkFreeSpace = checkFreeTmpBytes,
} = {}) {
    return {
        _handleFile(req, file, cb) {
            const isCover = file.fieldname === 'cover';
            const isVideo = !isCover && Boolean(pickVideoExtension(file));
            const perFileLimit = isVideo ? maxVideoBytes : maxPhotoBytes;
            const maxRequestBytes =
                req._reservedVideoSlot || isVideo
                    ? maxVideoBytes + maxPhotoBytes * maxFiles
                    : maxPhotoBytes * maxFiles;
            const minFreeRequired = isVideo
                ? VIDEO_UPLOAD_TMP_MIN_FREE_BYTES
                : PHOTO_TMP_MIN_FREE_BYTES;
            const abortSignal = req?._uploadAbortController?.signal || null;

            ensureRequestUploadDir(req)
                .then((dir) => {
                    const filename = `${prefix}${crypto.randomUUID()}`;
                    const destPath = path.join(dir, filename);
                    if (!Array.isArray(req._createdUploadFiles)) {
                        req._createdUploadFiles = [];
                    }
                    req._createdUploadFiles.push(destPath);

                    const outStream = fsSync.createWriteStream(destPath);
                    let fileBytes = 0;
                    let bytesSinceDiskCheck = 0;
                    let settled = false;

                    const cleanupAbort = () => {
                        if (abortSignal && onAbort) {
                            abortSignal.removeEventListener('abort', onAbort);
                        }
                    };

                    const limiterTransform = new Transform({
                        transform(chunk, _encoding, callback) {
                            if (settled) {
                                callback();
                                return;
                            }
                            const len = chunk.length;
                            fileBytes += len;
                            req._uploadTotalBytes =
                                (req._uploadTotalBytes || 0) + len;
                            bytesSinceDiskCheck += len;

                            if (
                                fileBytes > perFileLimit ||
                                req._uploadTotalBytes > maxRequestBytes
                            ) {
                                callback(
                                    new multer.MulterError(
                                        'LIMIT_FILE_SIZE',
                                        file.fieldname,
                                    ),
                                );
                                return;
                            }

                            if (bytesSinceDiskCheck >= checkIntervalBytes) {
                                bytesSinceDiskCheck = 0;
                                checkFreeSpace(minFreeRequired, dir).then(
                                    (disk) => {
                                        if (settled) {
                                            callback();
                                            return;
                                        }
                                        if (!disk?.ok) {
                                            callback(new DiskSpaceLimitError());
                                            return;
                                        }
                                        callback(null, chunk);
                                    },
                                    () => {
                                        if (settled) {
                                            callback();
                                            return;
                                        }
                                        callback(null, chunk);
                                    },
                                );
                                return;
                            }

                            callback(null, chunk);
                        },
                    });

                    const fail = (err) => {
                        if (settled) {
                            return;
                        }
                        settled = true;
                        cleanupAbort();
                        file.stream.unpipe?.(limiterTransform);
                        limiterTransform.unpipe?.(outStream);
                        file.stream.resume();
                        if (!limiterTransform.destroyed) {
                            limiterTransform.destroy();
                        }

                        let unlinked = false;
                        let fallbackTimer = null;
                        const finishUnlink = () => {
                            if (unlinked) {
                                return;
                            }
                            unlinked = true;
                            if (fallbackTimer) {
                                clearTimeout(fallbackTimer);
                                fallbackTimer = null;
                            }
                            fs.unlink(destPath)
                                .catch(() => {})
                                .finally(() => cb(err));
                        };

                        if (outStream.closed) {
                            finishUnlink();
                            return;
                        }
                        outStream.once('close', finishUnlink);
                        fallbackTimer = setTimeout(finishUnlink, 500);
                        if (typeof fallbackTimer.unref === 'function') {
                            fallbackTimer.unref();
                        }
                        if (!outStream.destroyed) {
                            outStream.destroy();
                        }
                    };

                    const onAbort = () => {
                        const abortErr = new Error('Upload aborted');
                        abortErr.name = 'AbortError';
                        fail(abortErr);
                    };

                    if (abortSignal) {
                        if (abortSignal.aborted) {
                            onAbort();
                            return;
                        }
                        abortSignal.addEventListener('abort', onAbort, {
                            once: true,
                        });
                    }

                    file.stream.on('error', (err) => fail(err));
                    limiterTransform.on('error', (err) => fail(err));
                    outStream.on('error', (err) => fail(err));
                    outStream.on('finish', () => {
                        if (settled) {
                            return;
                        }
                        settled = true;
                        cleanupAbort();
                        cb(null, {
                            destination: dir,
                            filename,
                            path: destPath,
                            size: fileBytes,
                        });
                    });

                    file.stream.pipe(limiterTransform).pipe(outStream);
                })
                .catch((err) => cb(err));
        },
        _removeFile(req, file, cb) {
            void req;
            const targetPath = file?.path;
            if (!targetPath) {
                cb(null);
                return;
            }
            fs.unlink(targetPath)
                .then(() => cb(null))
                .catch(() => cb(null));
        },
    };
}

// Файлы пишутся во временную папку на запрос (gallery-upload-<uuid>) и
// читаются/стримятся по одному с жёсткими лимитами фото/видео/запрос/диск.
export const upload = multer({
    storage: createBoundedDiskStorage({ prefix: 'gallery-upload-' }),
    limits: {
        fileSize: MAX_UPLOAD_BYTES,
        // до N медиафайлов + до N пользовательских обложек для видео
        files: MAX_UPLOAD_FILES * 2,
    },
    fileFilter: (req, file, cb) => {
        if (req?._uploadAbortController?.signal?.aborted) {
            const abortErr = new Error('Upload aborted');
            abortErr.name = 'AbortError';
            return cb(abortErr);
        }
        if (file.fieldname === 'cover') {
            if (!pickImageExtension(file)) {
                return cb(new Error('Unsupported file type'));
            }
            return cb(null, true);
        }
        if (
            file.fieldname === 'image' ||
            file.fieldname === 'media' ||
            file.fieldname === 'file'
        ) {
            const isImage = Boolean(pickImageExtension(file));
            const isVideo = Boolean(pickVideoExtension(file));
            if (!isImage && !isVideo) {
                return cb(new Error('Unsupported file type'));
            }
            // Единый лимит на суммарное число file + image + media до записи на диск
            req._mediaFieldCount = (req._mediaFieldCount || 0) + 1;
            if (req._mediaFieldCount > MAX_UPLOAD_FILES) {
                return cb(
                    new multer.MulterError('LIMIT_FILE_COUNT', file.fieldname),
                );
            }
            if (isVideo && !req._reservedVideoSlot) {
                if (activeVideoUploads >= MAX_CONCURRENT_VIDEO_UPLOADS) {
                    return cb(
                        new VideoConcurrencyLimitError(
                            'Сервер уже принимает максимум видео одновременно. Повторите через минуту.',
                        ),
                    );
                }
                activeVideoUploads += 1;
                req._reservedVideoSlot = true;
                req._videoSlotNeedsMultipartCheck = true;
            }
            return cb(null, true);
        }
        return cb(new Error('Unsupported file type'));
    },
});

const uploadFields = upload.fields([
    { name: 'image', maxCount: MAX_UPLOAD_FILES },
    { name: 'media', maxCount: MAX_UPLOAD_FILES },
    { name: 'cover', maxCount: MAX_UPLOAD_FILES },
]);

export const mobileUploadFields = upload.fields([
    { name: 'file', maxCount: MAX_UPLOAD_FILES },
    { name: 'image', maxCount: MAX_UPLOAD_FILES },
    { name: 'media', maxCount: MAX_UPLOAD_FILES },
]);

const uploadCoverSingle = multer({
    storage: createBoundedDiskStorage({
        prefix: 'gallery-upload-cover-',
        maxPhotoBytes: MAX_PHOTO_UPLOAD_BYTES,
        maxVideoBytes: MAX_PHOTO_UPLOAD_BYTES,
        maxFiles: 1,
    }),
    limits: {
        fileSize: MAX_PHOTO_UPLOAD_BYTES,
        files: 1,
    },
    fileFilter: (req, file, cb) => {
        void req;
        if (file.fieldname !== 'cover' || !pickImageExtension(file)) {
            return cb(new Error('Unsupported cover file type'));
        }
        return cb(null, true);
    },
}).single('cover');

function collectMulterFiles(req) {
    const out = [];
    if (req?.file) {
        out.push(req.file);
    }
    if (Array.isArray(req?.files)) {
        out.push(...req.files);
    } else if (req?.files && typeof req.files === 'object') {
        for (const list of Object.values(req.files)) {
            if (Array.isArray(list)) {
                out.push(...list);
            }
        }
    }
    return out;
}

async function unlinkMulterFiles(req) {
    const paths = new Set();
    for (const file of collectMulterFiles(req)) {
        if (file?.path) {
            paths.add(file.path);
        }
    }
    if (Array.isArray(req?._createdUploadFiles)) {
        for (const p of req._createdUploadFiles) {
            if (p) {
                paths.add(p);
            }
        }
    }
    await Promise.all(
        Array.from(paths).map((p) => fs.unlink(p).catch(() => {})),
    );
}

export async function cleanupRequestUploadTemp(
    req,
    { scheduleRetry = false } = {},
) {
    await unlinkMulterFiles(req);
    let dir = req?._uploadTempDir || null;
    if (!dir && req?._uploadTempDirPromise) {
        dir = await req._uploadTempDirPromise.catch(() => null);
    }
    if (!dir) {
        return;
    }
    await removeDirSafe(dir);
    if (scheduleRetry) {
        // При mid-stream abort Multer 2.x может ещё закрывать активный WriteStream;
        // повторная очистка удалит директорию после закрытия файлового дескриптора.
        for (const delayMs of [150, 1000]) {
            const timer = setTimeout(() => {
                void removeDirSafe(dir);
            }, delayMs);
            if (typeof timer.unref === 'function') {
                timer.unref();
            }
        }
    }
}

function releaseVideoUploadSlot(req) {
    if (req?._reservedVideoSlot) {
        req._reservedVideoSlot = false;
        activeVideoUploads = Math.max(0, activeVideoUploads - 1);
    }
}

sharp.concurrency(1);
sharp.cache(false);

const PREVIEW_ROOT = 'preview/';
const ORIGINAL_ROOT = 'original_photo/';
const ORIGINAL_VIDEO_ROOT = 'original_video/';
const SCREEN_DIRS = ['screen-1280', 'screen-1920', 'screen-2560'];
const VIDEO_DIRS = ['video_1440', 'video_1080', 'video_720'];
const PROCESSING_SOURCE_ROOT = 'processing/source/';
const PROCESSING_COVER_ROOT = 'processing/cover/';
const REORDER_STATUS_ROOT = 'processing/reorder/';
const UPLOAD_STATUS_KEY_RE =
    /^processing\/\d{1,4}\/[A-Za-z]+\/(?:video_)?\d+\.json$/;
const REORDER_STATUS_KEY_RE =
    /^processing\/reorder\/\d{1,4}\/[A-Za-z]+\/[A-Za-z0-9_-]+\.json$/;
const CARD_PREVIEW_KEY_RE =
    /^preview\/\d{1,4}\/[A-Za-z]+\/[A-Za-z0-9_-]+\.(?:webp|jpe?g|png|avif|gif)$/i;
const MAX_UPLOAD_STATUS_BATCH = 20;
const CARDS_S3_CONCURRENCY = 4;
const REORDER_S3_CONCURRENCY = 8;
const PENDING_DELETE_S3_CONCURRENCY = 6;
const SOFT_DELETE_JOB_TYPE = 'gallery-soft-delete';
const SOFT_DELETE_ACTION_DELETE = 'delete';
const SOFT_DELETE_ACTION_RESTORE = 'restore';
const SOFT_DELETE_RETENTION_DAYS = getSoftDeleteRetentionDays();
const MAX_DUPLICATE_FINGERPRINTS = 50;
const MAX_BATCH_SOFT_DELETE_KEYS = 50;
const LOW_DISK_THRESHOLD_GB = Math.max(
    2,
    Math.round((MIN_TMP_FREE_BYTES / 1024 ** 3) * 10) / 10,
);

export function isValidUploadStatusKey(value) {
    const raw = String(value || '').trim();
    if (
        !raw ||
        raw.includes('..') ||
        raw.includes('\\') ||
        raw.includes('\0')
    ) {
        return false;
    }
    return UPLOAD_STATUS_KEY_RE.test(raw);
}

export function isValidReorderStatusKey(value) {
    const raw = String(value || '').trim();
    if (
        !raw ||
        raw.includes('..') ||
        raw.includes('\\') ||
        raw.includes('\0')
    ) {
        return false;
    }
    return REORDER_STATUS_KEY_RE.test(raw);
}

export function isValidCardPreviewKey(value) {
    if (value === null || value === undefined) {
        return true;
    }
    const clean = String(value).trim();
    if (
        !clean ||
        clean.includes('..') ||
        clean.includes('\\') ||
        clean.includes('\0')
    ) {
        return false;
    }
    return CARD_PREVIEW_KEY_RE.test(clean);
}

export function sanitizeUploadErrorMessage(err, { kind = null } = {}) {
    const raw = String(err?.message || err || '');
    if (/strip GPS|GPS location/i.test(raw)) {
        return 'Не удалось безопасно очистить геоданные из изображения';
    }
    if (/duration exceeds/i.test(raw)) {
        return `Видео превышает допустимую длительность (${Math.floor(MAX_VIDEO_DURATION_SEC / 60)} мин)`;
    }
    if (/resolution exceeds/i.test(raw)) {
        return 'Разрешение видео превышает допустимый лимит';
    }
    if (/frame rate exceeds/i.test(raw)) {
        return 'Частота кадров видео превышает допустимый лимит';
    }
    if (/too many streams/i.test(raw)) {
        return 'Видеофайл содержит слишком много потоков';
    }
    if (
        /(?:больш|максимум|пустой)/i.test(raw) &&
        /[А-Яа-яЁё]/.test(raw) &&
        !/S3|bucket|ffmpeg|ffprobe|\/|\\|tmp/i.test(raw)
    ) {
        return raw;
    }
    const isImageValidationErr =
        /unsupported|input file|image|corrupt|truncated|format|magic|disallowed|pixel|vips/i.test(
            raw,
        );
    if (kind === 'cover') {
        if (
            isImageValidationErr ||
            (/cover|обложк/i.test(raw) &&
                !/S3|bucket|pg|postgres|timeout|503|econn|network/i.test(raw))
        ) {
            return 'Неподдерживаемый или повреждённый файл обложки';
        }
        return 'Не удалось обработать файл';
    }
    if (
        /cover|обложк/i.test(raw) &&
        !/S3|bucket|pg|postgres|timeout|503|econn|network/i.test(raw)
    ) {
        return 'Неподдерживаемый или повреждённый файл обложки';
    }
    if (kind === 'photo') {
        if (isImageValidationErr) {
            return 'Неподдерживаемый или повреждённый файл изображения';
        }
        return 'Не удалось обработать файл';
    }
    if (/unsupported|container|codec|stream|magic|playlist/i.test(raw)) {
        return 'Неподдерживаемый или повреждённый видеофайл';
    }
    return 'Не удалось обработать файл';
}

export function computeMultipartPlan(
    fileSizeBytes,
    {
        chunkMb = VIDEO_UPLOAD_CHUNK_MB,
        largeChunkMb = VIDEO_UPLOAD_LARGE_CHUNK_MB,
        maxBytes = MAX_VIDEO_UPLOAD_BYTES,
    } = {},
) {
    const size = Number(fileSizeBytes);
    if (!Number.isSafeInteger(size) || size <= 0) {
        throw new Error('Файл пустой');
    }
    if (size > maxBytes) {
        throw new Error(
            `Видео слишком большое. Максимум ${Math.floor(maxBytes / (1024 * 1024))} МБ`,
        );
    }

    const preferredMb =
        size > LARGE_VIDEO_CHUNK_SWITCH_BYTES ? largeChunkMb : chunkMb;
    let partSize = Math.min(
        MULTIPART_MAX_PART_BYTES,
        Math.max(5 * 1024 * 1024, Math.floor(preferredMb) * 1024 * 1024),
    );
    let totalParts = Math.ceil(size / partSize);

    if (totalParts > S3_MAX_MULTIPART_PARTS) {
        partSize = Math.min(
            MULTIPART_MAX_PART_BYTES,
            Math.ceil(size / S3_MAX_MULTIPART_PARTS),
        );
        totalParts = Math.ceil(size / partSize);
    }
    if (totalParts > S3_MAX_MULTIPART_PARTS) {
        throw new Error('Видео превышает допустимое число частей загрузки');
    }

    return { partSize, totalParts };
}

export function expectedPartLength(fileSize, partSize, totalParts, partNumber) {
    const size = Number(fileSize);
    const chunk = Number(partSize);
    const total = Number(totalParts);
    const num = Number(partNumber);
    if (
        !Number.isSafeInteger(size) ||
        size <= 0 ||
        !Number.isInteger(chunk) ||
        chunk <= 0 ||
        !Number.isInteger(total) ||
        total < 1 ||
        !Number.isInteger(num) ||
        num < 1 ||
        num > total
    ) {
        return null;
    }
    if (num < total) {
        return chunk;
    }
    const remainder = size - (total - 1) * chunk;
    return remainder > 0 && remainder <= chunk ? remainder : null;
}

export function createMagicBytePeekTransform(
    validateFn = validateVideoMagicBuffer,
) {
    let headChunks = [];
    let headLen = 0;
    let validated = false;

    return new Transform({
        transform(chunk, encoding, callback) {
            void encoding;
            if (validated) {
                this.push(chunk);
                callback();
                return;
            }
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            headChunks.push(buf);
            headLen += buf.length;
            if (headLen < 64) {
                callback();
                return;
            }
            const combined =
                headChunks.length === 1
                    ? headChunks[0]
                    : Buffer.concat(headChunks);
            headChunks = [];
            const verdict = validateFn(combined.subarray(0, 64));
            if (!verdict?.ok) {
                callback(
                    new MagicBytesValidationError(
                        verdict?.reason ||
                            'Unsupported video container signature',
                    ),
                );
                return;
            }
            validated = true;
            this.push(combined);
            this.emit('magic-ok', verdict);
            callback();
        },
        flush(callback) {
            if (validated) {
                callback();
                return;
            }
            const combined =
                headChunks.length === 0
                    ? Buffer.alloc(0)
                    : headChunks.length === 1
                      ? headChunks[0]
                      : Buffer.concat(headChunks);
            headChunks = [];
            const verdict = validateFn(
                combined.subarray(0, Math.min(64, combined.length)),
            );
            if (!verdict?.ok) {
                callback(
                    new MagicBytesValidationError(
                        verdict?.reason ||
                            'Unsupported video container signature',
                    ),
                );
                return;
            }
            validated = true;
            if (combined.length > 0) {
                this.push(combined);
            }
            this.emit('magic-ok', verdict);
            callback();
        },
    });
}

export function peekAndStreamFirstPart(
    sourceStream,
    { validateFn = validateVideoMagicBuffer, signal = null } = {},
) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            const abortErr = new Error('Upload aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
            return;
        }

        const peekTransform = createMagicBytePeekTransform(validateFn);
        let settled = false;

        const cleanup = () => {
            peekTransform.off('magic-ok', onMagicOk);
            peekTransform.off('error', onTransformError);
            sourceStream.off('error', onSourceError);
            sourceStream.off('aborted', onSourceAbort);
            if (signal) {
                signal.removeEventListener('abort', onSignalAbort);
            }
        };

        const fail = (err) => {
            if (settled) {
                return;
            }
            settled = true;
            cleanup();
            sourceStream.unpipe(peekTransform);
            peekTransform.destroy();
            reject(err);
        };

        const onMagicOk = (verdict) => {
            if (settled) {
                return;
            }
            settled = true;
            cleanup();
            sourceStream.on('error', (srcErr) => {
                if (!peekTransform.destroyed) {
                    peekTransform.destroy(srcErr);
                }
            });
            sourceStream.once('aborted', () => {
                if (!peekTransform.destroyed) {
                    const abortErr = new Error('Upload aborted');
                    abortErr.name = 'AbortError';
                    peekTransform.destroy(abortErr);
                }
            });
            resolve({ stream: peekTransform, verdict });
        };

        const onTransformError = (err) => fail(err);
        const onSourceError = (err) => fail(err);
        const onSourceAbort = () => {
            const abortErr = new Error('Upload aborted');
            abortErr.name = 'AbortError';
            fail(abortErr);
        };
        const onSignalAbort = () => {
            const abortErr = new Error('Upload aborted');
            abortErr.name = 'AbortError';
            fail(abortErr);
        };

        peekTransform.once('magic-ok', onMagicOk);
        peekTransform.once('error', onTransformError);
        sourceStream.once('error', onSourceError);
        sourceStream.once('aborted', onSourceAbort);
        if (signal) {
            signal.addEventListener('abort', onSignalAbort, { once: true });
        }

        sourceStream.pipe(peekTransform);
    });
}

export function computePreUploadRequiredTmpBytes({
    contentLength = null,
    declaredVideo = false,
} = {}) {
    const len = Number(contentLength);
    const hasContentLength = Number.isFinite(len) && len > 0;
    if (!hasContentLength) {
        return declaredVideo
            ? Math.max(VIDEO_UPLOAD_TMP_MIN_FREE_BYTES, MIN_TMP_FREE_BYTES)
            : CHUNKED_NO_LENGTH_MIN_FREE_BYTES;
    }
    if (!declaredVideo && len <= MAX_PHOTO_UPLOAD_BYTES) {
        return Math.max(PHOTO_TMP_MIN_FREE_BYTES, Math.ceil(len * 2));
    }
    if (!declaredVideo) {
        return Math.max(CHUNKED_NO_LENGTH_MIN_FREE_BYTES, Math.ceil(len * 1.5));
    }
    return Math.max(VIDEO_UPLOAD_TMP_MIN_FREE_BYTES, Math.ceil(len * 1.5));
}

async function checkFreeTmpBytes(requiredBytes, tmpDir = os.tmpdir()) {
    if (typeof fs.statfs !== 'function') {
        return { ok: true, freeBytes: null, requiredBytes };
    }
    const stat = await fs.statfs(tmpDir);
    const freeBytes = Number(stat.bavail) * Number(stat.bsize);
    return {
        ok: !Number.isFinite(freeBytes) || freeBytes >= requiredBytes,
        freeBytes,
        requiredBytes,
    };
}

function isDeclaredVideoHeader(req) {
    const raw = String(req?.headers?.['x-upload-contains-video'] || '')
        .trim()
        .toLowerCase();
    return raw === '1' || raw === 'true' || raw === 'yes';
}

export function makeNumericName(req, nowMs = Date.now()) {
    const state = req?.app?.locals || makeNumericName._fallbackState;
    let currentMs = BigInt(Math.floor(nowMs));
    if (state._uploadLastMs === undefined) {
        state._uploadLastMs = 0n;
        state._uploadSeq = 0n;
    }
    if (currentMs < state._uploadLastMs) {
        currentMs = state._uploadLastMs;
    }
    if (currentMs > state._uploadLastMs) {
        state._uploadLastMs = currentMs;
        state._uploadSeq = 0n;
    } else {
        state._uploadSeq += 1n;
        if (state._uploadSeq >= 1000n) {
            state._uploadLastMs += 1n;
            state._uploadSeq = 0n;
        }
    }
    return String(state._uploadLastMs * 1000n + state._uploadSeq);
}
makeNumericName._fallbackState = {};

async function mapWithConcurrency(items, limit, mapper) {
    if (!Array.isArray(items) || items.length === 0) {
        return [];
    }

    const results = new Array(items.length);
    let cursor = 0;

    async function worker() {
        while (true) {
            const currentIndex = cursor;
            cursor += 1;

            if (currentIndex >= items.length) {
                return;
            }

            results[currentIndex] = await mapper(
                items[currentIndex],
                currentIndex,
            );
        }
    }

    const workersCount = Math.min(limit, items.length);
    const workers = Array.from({ length: workersCount }, () => worker());
    await Promise.all(workers);
    return results;
}

function normalizeEtag(value) {
    const normalized = String(value || '')
        .trim()
        .replace(/^"+|"+$/g, '');
    return normalized || null;
}

function hasUnsafeKeyChars(value) {
    const raw = String(value || '');
    return raw.includes('..') || raw.includes('\\') || raw.includes('\0');
}

function sanitizeS3Key(value) {
    const raw = String(value || '').trim();
    if (hasUnsafeKeyChars(raw)) {
        return '';
    }
    return raw.replace(/^\/+/, '');
}

function stripExt(name) {
    const ext = path.posix.extname(name);
    return ext ? name.slice(0, -ext.length) : name;
}

function parseSortableIndexFromKey(key) {
    const baseWithExt = path.posix.basename(String(key || ''));
    const baseNoExt = stripExt(baseWithExt);
    const parsed = parseNumericIndexFromBase(baseNoExt);
    if (!Number.isFinite(parsed)) {
        return Number.MAX_SAFE_INTEGER;
    }
    return parsed;
}

function comparePreviewObjects(a, b) {
    const ai = parseSortableIndexFromKey(a?.Key || '');
    const bi = parseSortableIndexFromKey(b?.Key || '');
    if (ai !== bi) {
        return ai - bi;
    }
    return String(a?.Key || '').localeCompare(String(b?.Key || ''));
}

function isFileObject(obj, prefix) {
    const key = String(obj?.Key || '');
    if (!key || key.endsWith('/')) {
        return false;
    }
    const cleanPrefix = String(prefix || '').replace(/\/+$/, '');
    if (key === cleanPrefix || key === `${cleanPrefix}/`) {
        return false;
    }
    return MEDIA_FILE_RE.test(key);
}

async function listAllObjectsForPrefix(prefix) {
    const output = [];
    let continuationToken = null;

    do {
        const page = await listObjects(prefix, 1000, continuationToken);
        output.push(...(page.Contents || []));
        continuationToken = page.IsTruncated
            ? page.NextContinuationToken || null
            : null;
    } while (continuationToken);

    return output;
}

export function extractVariantFromKey(key, folderPath) {
    const cleanKey = sanitizeS3Key(key);
    const roots = [
        { type: 'preview', prefix: `${PREVIEW_ROOT}${folderPath}/` },
        ...SCREEN_DIRS.map((dir) => ({
            type: dir,
            prefix: `${dir}/${folderPath}/`,
        })),
        { type: 'original', prefix: `${ORIGINAL_ROOT}${folderPath}/` },
        {
            type: 'original_video',
            prefix: `${ORIGINAL_VIDEO_ROOT}${folderPath}/`,
        },
        ...VIDEO_DIRS.map((dir) => ({
            type: dir,
            prefix: `${dir}/${folderPath}/`,
        })),
    ];

    for (const root of roots) {
        if (!cleanKey.startsWith(root.prefix)) {
            continue;
        }
        const relative = cleanKey.slice(root.prefix.length);
        if (
            !relative ||
            relative.includes('/') ||
            relative === '.placeholder'
        ) {
            return null;
        }
        const ext = path.posix.extname(relative);
        if (!ext) {
            return null;
        }
        const rawBase = stripExt(relative);
        let groupBase = rawBase;
        if (
            (root.type.startsWith('video_') ||
                root.type === 'original_video') &&
            !rawBase.startsWith('video_') &&
            !rawBase.startsWith('delete_')
        ) {
            groupBase = `video_${rawBase}`;
        }
        return {
            type: root.type,
            key: cleanKey,
            ext,
            groupBase,
        };
    }

    return null;
}

export function buildTargetKeyForVariant(variant, folderPath, targetBase) {
    const ext = String(variant.ext || '').toLowerCase() || '.webp';
    if (variant.type === 'preview') {
        return `${PREVIEW_ROOT}${folderPath}/${targetBase}${ext}`;
    }
    if (variant.type === 'original') {
        return `${ORIGINAL_ROOT}${folderPath}/${targetBase}${ext}`;
    }
    if (variant.type === 'original_video') {
        const bareBase = targetBase.replace(/^video_/, '');
        return `${ORIGINAL_VIDEO_ROOT}${folderPath}/${bareBase}${ext}`;
    }
    if (SCREEN_DIRS.includes(variant.type)) {
        return `${variant.type}/${folderPath}/${targetBase}${ext}`;
    }
    if (VIDEO_DIRS.includes(variant.type)) {
        const bareBase = targetBase.replace(/^video_/, '');
        return `${variant.type}/${folderPath}/${bareBase}${ext}`;
    }
    throw new Error(`Unknown variant type: ${variant.type}`);
}

function parsePreviewBaseFromKey(key, folderPath) {
    const clean = sanitizeS3Key(key);
    const prefix = `${PREVIEW_ROOT}${folderPath}/`;
    if (!clean.startsWith(prefix)) {
        return null;
    }
    const relative = clean.slice(prefix.length);
    if (!relative || relative.includes('/')) {
        return null;
    }
    return stripExt(relative);
}

function parsePendingDeletePreviewMeta(previewKey) {
    const key = sanitizeS3Key(previewKey);
    if (!key.startsWith(PREVIEW_ROOT)) {
        return null;
    }

    const relative = key.slice(PREVIEW_ROOT.length);
    const parts = relative.split('/').filter(Boolean);
    if (parts.length !== 3) {
        return null;
    }

    const folderPathCandidate = `${parts[0] || ''}/${parts[1] || ''}`;
    const parsedFolderPath = parseCardPath(folderPathCandidate);
    if (!parsedFolderPath) {
        return null;
    }

    const fileName = parts[2] || '';
    const ext = path.posix.extname(fileName);
    if (!ext) {
        return null;
    }

    const rawBase = stripExt(fileName);
    const softDeleteMeta = parseSoftDeleteBase(rawBase);
    if (!softDeleteMeta) {
        return null;
    }

    const displayBase = softDeleteMeta.originalBase;
    const isVideo = displayBase.startsWith('video_');
    const name = isVideo ? displayBase.replace(/^video_/, '') : displayBase;
    const deleteDueAt = softDeleteMeta.deleteAt;
    const deleteCreatedAt = softDeleteMeta.deleteCreatedAt || null;
    const deleteDaysLeft = Math.max(
        0,
        Math.ceil((deleteDueAt.getTime() - Date.now()) / (24 * 60 * 60 * 1000)),
    );

    return {
        key,
        folderPath: parsedFolderPath.path,
        name,
        isVideo,
        deleteDueAt: deleteDueAt.toISOString(),
        deleteCreatedAt: deleteCreatedAt ? deleteCreatedAt.toISOString() : null,
        deleteDaysLeft,
    };
}

function isSoftDeletedPreviewKey(key, folderPath) {
    const base = parsePreviewBaseFromKey(key, folderPath);
    if (!base) {
        return false;
    }
    return Boolean(parseSoftDeleteBase(base));
}

function normalizeSoftDeleteAction(value) {
    const action = String(value || '')
        .trim()
        .toLowerCase();
    if (action === SOFT_DELETE_ACTION_DELETE) {
        return SOFT_DELETE_ACTION_DELETE;
    }
    if (action === SOFT_DELETE_ACTION_RESTORE) {
        return SOFT_DELETE_ACTION_RESTORE;
    }
    return null;
}

function makeSoftDeleteJobId() {
    return `sd-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function makeReorderJobId() {
    return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function parseOrderKeyEntry(entry) {
    if (typeof entry === 'string') {
        return sanitizeS3Key(entry);
    }
    if (entry && typeof entry === 'object' && typeof entry.key === 'string') {
        return sanitizeS3Key(entry.key);
    }
    return '';
}

function toCardResponse(card, extra = {}) {
    const parsedPath = parseCardPath(card.path);
    return {
        id: card.id,
        path: card.path,
        year: card.year,
        category: parsedPath?.category || '',
        title: card.title,
        imageCount: card.imageCount,
        videoCount: Number.isInteger(card.videoCount) ? card.videoCount : 0,
        sortOrder: card.sortOrder,
        previewKey: card.previewKey,
        thumbnailUrl: extra.thumbnailUrl || null,
        createdAt: card.createdAt,
        updatedAt: card.updatedAt,
    };
}

function isValidationError(err) {
    const message = String(err?.message || '');
    return (
        message.includes('Invalid') ||
        message.includes('required') ||
        message.includes('must')
    );
}

function resolveValidationMessage(
    err,
    fallback = 'Некорректные данные запроса',
) {
    const message = String(err?.message || '').trim();
    if (!message) {
        return fallback;
    }
    return /[А-Яа-яЁё]/.test(message) ? message : fallback;
}

async function signPreviewUrl(previewKey) {
    const normalizedPreviewKey = normalizePreviewInput(previewKey);
    if (!normalizedPreviewKey) {
        return null;
    }
    try {
        return await getSignedUrlForKey(normalizedPreviewKey, 60 * 5, {
            skipHead: true,
        });
    } catch (err) {
        logRedactedError(
            `Failed to sign card preview key ${normalizedPreviewKey}:`,
            err,
        );
        return null;
    }
}

export function isValidAlbumPreviewKeyForFolder(previewKey, folderPath) {
    if (previewKey === null || previewKey === undefined) {
        return true;
    }
    const clean = String(previewKey).trim();
    if (
        !clean ||
        !isValidCardPreviewKey(clean) ||
        !clean.startsWith(`${PREVIEW_ROOT}${folderPath}/`) ||
        !parsePreviewBaseFromKey(clean, folderPath) ||
        isSoftDeletedPreviewKey(clean, folderPath)
    ) {
        return false;
    }
    return true;
}

router.get('/cards-admin', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store');
        const forceRefresh = ['1', 'true', 'yes'].includes(
            String(req.query.refresh || '')
                .trim()
                .toLowerCase(),
        );
        const storedCards = await listCards();
        const rawCards = await mapWithConcurrency(
            storedCards,
            CARDS_S3_CONCURRENCY,
            async (card) => {
                if (forceRefresh) {
                    try {
                        const synced = await syncCardByPath(card.path);
                        if (!synced) {
                            return null;
                        }
                        const thumbnailUrl = synced.previewKey
                            ? await getStableSignedUrl(
                                  normalizePreviewInput(synced.previewKey),
                                  synced.previewEtag || '',
                              ).catch(() => signPreviewUrl(synced.previewKey))
                            : null;
                        return toCardResponse(synced, { thumbnailUrl });
                    } catch (err) {
                        logRedactedError(
                            'Failed to force-refresh card for admin list:',
                            err,
                        );
                        const thumbnailUrl = await signPreviewUrl(
                            card.previewKey,
                        );
                        return toCardResponse(card, { thumbnailUrl });
                    }
                }

                // По умолчанию читаем PG + Redis-кэш без S3 ListObjects и сброса индекса медиа
                let imageCount = card.imageCount;
                let videoCount = card.videoCount;
                let previewKey = normalizePreviewInput(card.previewKey);
                let previewEtag = card.previewEtag || null;
                const isKnownEmpty =
                    imageCount === 0 && videoCount === 0 && !previewKey;

                if (
                    !isKnownEmpty &&
                    (!previewKey || !previewEtag || videoCount === null)
                ) {
                    try {
                        const previewItems = await getFolderPreviews(card.path);
                        const stats = computeCardStats(card.path, previewItems);
                        imageCount = stats.imageCount;
                        videoCount = stats.videoCount;
                        const resolved = resolveActiveCardPreview(
                            previewKey,
                            null,
                            stats,
                        );
                        previewKey = resolved.previewKey;
                        previewEtag = resolved.previewEtag;
                    } catch (cacheErr) {
                        logRedactedError(
                            `Failed to read cached previews for admin card ${card.path}:`,
                            cacheErr,
                        );
                    }
                }

                let thumbnailUrl = null;
                if (previewKey) {
                    thumbnailUrl = await getStableSignedUrl(
                        previewKey,
                        previewEtag || '',
                    ).catch(() => signPreviewUrl(previewKey));
                }

                return toCardResponse(
                    {
                        ...card,
                        imageCount,
                        videoCount: Number.isInteger(videoCount)
                            ? videoCount
                            : 0,
                        previewKey,
                    },
                    { thumbnailUrl },
                );
            },
        );
        const cards = rawCards.filter(Boolean);

        sendSuccess(res, {
            message: 'Карточки загружены',
            payload: { cards },
        });
    } catch (err) {
        logRedactedError('cards-admin error:', err);
        sendError(res, {
            httpStatus: 500,
            message: 'Не удалось загрузить карточки',
        });
        logAction(
            req,
            'cards-admin error',
            `${safeErrorSummary(err)} #galleryEdit.js #cards-admin #error`,
        );
    }
});

router.post('/cards-admin', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store');
        const body = req.body || {};
        const pathFromBody =
            body.path ||
            `${String(body.year || '').trim()}/${String(body.category || '').trim()}`;
        const parsedPath = parseCardPath(pathFromBody);
        if (!parsedPath) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message:
                    'Некорректный path. Используйте формат "year/category"',
            });
        }

        const title = String(body.title ?? parsedPath.category).trim();
        if (!title) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'Название карточки обязательно',
            });
        }

        if (
            body.previewKey !== undefined &&
            body.previewKey !== null &&
            hasUnsafeKeyChars(body.previewKey)
        ) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'Некорректный previewKey',
            });
        }
        const previewKey = normalizePreviewInput(body.previewKey);
        if (!isValidAlbumPreviewKeyForFolder(previewKey, parsedPath.path)) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'Некорректный previewKey',
            });
        }
        const created = await createCard({
            path: parsedPath.path,
            year: body.year ?? parsedPath.year,
            title,
            sortOrder: body.sortOrder,
            previewKey,
            imageCount: 0,
        });

        // Отзываем любые устаревшие сиротские гостевые ссылки для этого пути
        await revokeShareLinksByFolder(created.path).catch((shareErr) => {
            console.error(
                'Failed to revoke stale shares on card create',
                created.path,
                redactSecrets(shareErr?.message || shareErr),
            );
        });

        const synced =
            (await syncCardByPath(created.path, previewKey)) || created;
        const thumbnailUrl = await signPreviewUrl(synced.previewKey);

        sendSuccess(res, {
            httpStatus: 201,
            message: 'Карточка создана',
            payload: {
                card: toCardResponse(synced, { thumbnailUrl }),
            },
        });
        logAction(
            req,
            'Created card',
            `${synced.path}
            #galleryEdit.js #cards-admin #create`,
        );
    } catch (err) {
        if (err?.code === '23505') {
            return sendError(res, {
                httpStatus: 409,
                status: 'warning',
                message: 'Карточка с таким путём уже есть',
            });
        }
        if (isValidationError(err)) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: resolveValidationMessage(err),
            });
        }
        logRedactedError('create card error:', err);
        sendError(res, {
            httpStatus: 500,
            message: 'Не удалось создать карточку',
        });
    }
});

router.put('/cards-admin/:id', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store');
        const body = req.body || {};
        // Строгий allowlist изменяемых полей: previewEtag/imageCount/videoCount
        // вычисляются только сервером из S3 и никогда не принимаются от клиента.
        const patch = {};
        if (body.path !== undefined) {
            patch.path = body.path;
        }
        if (body.year !== undefined) {
            patch.year = body.year;
        }
        if (body.category !== undefined) {
            patch.category = body.category;
        }
        if (body.title !== undefined) {
            patch.title = body.title;
        }
        if (body.sortOrder !== undefined) {
            patch.sortOrder = body.sortOrder;
        }
        if (body.previewKey !== undefined) {
            patch.previewKey = body.previewKey;
        }

        if (patch.path === undefined && patch.year && patch.category) {
            patch.path = `${String(patch.year).trim()}/${String(
                patch.category,
            ).trim()}`;
        }
        delete patch.category;

        if (patch.path !== undefined) {
            const parsedPath = parseCardPath(patch.path);
            if (!parsedPath) {
                return sendError(res, {
                    httpStatus: 400,
                    status: 'warning',
                    message:
                        'Некорректный path. Используйте формат "year/category"',
                });
            }
            patch.path = parsedPath.path;
            if (
                patch.year === undefined ||
                patch.year === null ||
                patch.year === ''
            ) {
                patch.year = parsedPath.year;
            }
        }

        const previousCard = await getCardById(req.params.id);
        if (!previousCard) {
            return sendError(res, {
                httpStatus: 404,
                status: 'warning',
                message: 'Карточка не найдена',
            });
        }

        const targetFolderPath = patch.path || previousCard.path;
        if (patch.previewKey !== undefined) {
            if (
                patch.previewKey !== null &&
                hasUnsafeKeyChars(patch.previewKey)
            ) {
                return sendError(res, {
                    httpStatus: 400,
                    status: 'warning',
                    message: 'Некорректный previewKey',
                });
            }
            patch.previewKey = normalizePreviewInput(patch.previewKey);
            if (
                !isValidAlbumPreviewKeyForFolder(
                    patch.previewKey,
                    targetFolderPath,
                )
            ) {
                return sendError(res, {
                    httpStatus: 400,
                    status: 'warning',
                    message: 'Некорректный previewKey',
                });
            }
        }

        const updated = await updateCard(req.params.id, patch);
        if (!updated) {
            return sendError(res, {
                httpStatus: 404,
                status: 'warning',
                message: 'Карточка не найдена',
            });
        }

        if (updated.path !== previousCard.path) {
            const cleanupResults = await Promise.allSettled([
                revokeShareLinksByFolder(previousCard.path),
                revokeShareLinksByFolder(updated.path),
                abortActiveUploadSessionsForFolder(previousCard.path),
                deletePendingPushQueueForFolder(previousCard.path),
                clearPreviewCache(previousCard.path),
                clearMediaIndex(previousCard.path),
            ]);
            for (const item of cleanupResults) {
                if (item.status === 'rejected') {
                    console.error(
                        'Failed to clean up resources on card path change',
                        previousCard.path,
                        updated.path,
                        redactSecrets(item.reason?.message || item.reason),
                    );
                }
            }
        }

        const synced =
            (await syncCardByPath(updated.path, patch.previewKey)) || updated;
        const thumbnailUrl = await signPreviewUrl(synced.previewKey);

        sendSuccess(res, {
            message: 'Карточка обновлена',
            payload: { card: toCardResponse(synced, { thumbnailUrl }) },
        });
        logAction(
            req,
            'Updated card',
            `${synced.path}
            #galleryEdit.js #cards-admin #update`,
        );
    } catch (err) {
        if (err?.code === '23505') {
            return sendError(res, {
                httpStatus: 409,
                status: 'warning',
                message: 'Карточка с таким путём уже есть',
            });
        }
        if (isValidationError(err)) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: resolveValidationMessage(err),
            });
        }
        logRedactedError('update card error:', err);
        sendError(res, {
            httpStatus: 500,
            message: 'Не удалось обновить карточку',
        });
    }
});

export async function abortActiveUploadSessionsForFolder(
    folderPath,
    deps = {},
) {
    const query = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    const abortUpload = deps.abortMultipartUpload || abortMultipartUpload;
    const delS3 = deps.deleteFromS3 || deleteFromS3;

    await ensureDbSchema();
    const { rows } = await query(
        `UPDATE public.upload_sessions
         SET status = 'aborted', updated_at = NOW()
         WHERE folder_path = $1
           AND status IN ('active', 'failed', 'completing')
         RETURNING id, source_key, s3_upload_id, cover_source_key`,
        [folderPath],
    );

    await Promise.all(
        (rows || []).map(async (session) => {
            part1ValidatedSessions.delete(String(session.id));
            await abortUpload({
                key: session.source_key,
                uploadId: session.s3_upload_id,
            }).catch((abortErr) => {
                console.error(
                    'Failed to abort S3 multipart upload on card delete:',
                    session.source_key,
                    redactSecrets(abortErr?.message || abortErr),
                );
            });
            if (session.cover_source_key) {
                await delS3(session.cover_source_key).catch(() => {});
            }
        }),
    );

    return (rows || []).length;
}

export async function deletePendingPushQueueForFolder(folderPath, deps = {}) {
    const query = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    await ensureDbSchema();
    const { rowCount } = await query(
        `DELETE FROM public.push_notifications_queue
         WHERE folder_path = $1`,
        [folderPath],
    );
    return Number(rowCount) || 0;
}

router.delete('/cards-admin/:id', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store');
        const deleted = await deleteCard(req.params.id);
        if (!deleted) {
            return sendError(res, {
                httpStatus: 404,
                status: 'warning',
                message: 'Карточка не найдена',
            });
        }
        await Promise.all([
            revokeShareLinksByFolder(deleted.path).catch((shareErr) => {
                console.error(
                    'Failed to revoke shares on card delete',
                    deleted.path,
                    redactSecrets(shareErr?.message || shareErr),
                );
            }),
            abortActiveUploadSessionsForFolder(deleted.path).catch(
                (uploadErr) => {
                    console.error(
                        'Failed to abort active upload sessions on card delete',
                        deleted.path,
                        redactSecrets(uploadErr?.message || uploadErr),
                    );
                },
            ),
            deletePendingPushQueueForFolder(deleted.path).catch((pushErr) => {
                console.error(
                    'Failed to delete pending push queue on card delete',
                    deleted.path,
                    redactSecrets(pushErr?.message || pushErr),
                );
            }),
            clearPreviewCache(deleted.path).catch(() => {}),
            clearMediaIndex(deleted.path).catch(() => {}),
        ]);
        sendSuccess(res, {
            message: 'Карточка удалена',
            payload: { card: toCardResponse(deleted) },
        });
        logAction(
            req,
            'Deleted card',
            `${deleted.path}
            #galleryEdit.js #cards-admin #delete`,
        );
    } catch (err) {
        if (isValidationError(err)) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: resolveValidationMessage(err),
            });
        }
        logRedactedError('delete card error:', err);
        sendError(res, {
            httpStatus: 500,
            message: 'Не удалось удалить карточку',
        });
    }
});

router.get('/upload-config', (req, res) => {
    void req;
    return sendSuccess(res, {
        message: 'OK',
        payload: {
            maxPhotoMb: MAX_PHOTO_UPLOAD_MB,
            maxVideoMb: MAX_VIDEO_UPLOAD_MB,
            maxFiles: MAX_UPLOAD_FILES,
            maxVideoDurationSec: MAX_VIDEO_DURATION_SEC,
            chunkUploadThresholdMb: VIDEO_CHUNK_THRESHOLD_MB,
            chunkSizeMb: VIDEO_UPLOAD_CHUNK_MB,
            largeChunkSizeMb: VIDEO_UPLOAD_LARGE_CHUNK_MB,
            multipartEnabled: true,
            imageExtensions: ORIGINAL_IMAGE_EXTENSIONS,
            videoExtensions: VIDEO_EXTENSIONS,
        },
    });
});

function parseCoverMap(rawCoverMap, mediaCount, coverCount) {
    if (
        rawCoverMap === undefined ||
        rawCoverMap === null ||
        rawCoverMap === ''
    ) {
        return new Map();
    }
    let parsed;
    try {
        parsed =
            typeof rawCoverMap === 'string'
                ? JSON.parse(rawCoverMap)
                : rawCoverMap;
    } catch {
        throw new Error('Некорректный coverMap');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Некорректный coverMap');
    }
    const map = new Map();
    for (const [k, v] of Object.entries(parsed)) {
        const mediaIdx = Number(k);
        const coverIdx = Number(v);
        if (
            !Number.isInteger(mediaIdx) ||
            mediaIdx < 0 ||
            mediaIdx >= mediaCount ||
            !Number.isInteger(coverIdx) ||
            coverIdx < 0 ||
            coverIdx >= coverCount
        ) {
            throw new Error('Некорректный индекс в coverMap');
        }
        map.set(mediaIdx, coverIdx);
    }
    return map;
}

function sanitizeJobStatusResponse(raw) {
    if (!raw || typeof raw !== 'object') {
        return null;
    }
    const status = String(raw.status || 'queued');
    const kind = raw.kind === 'video' ? 'video' : 'photo';
    const progressNum = Number(raw.progress);
    const progress = Number.isFinite(progressNum)
        ? Math.max(0, Math.min(100, Math.round(progressNum)))
        : status === 'done'
          ? 100
          : 0;
    const resolutionNum = Number(raw.resolution);
    const resolution =
        Number.isInteger(resolutionNum) && resolutionNum > 0
            ? resolutionNum
            : null;
    const rawError = raw.error ? String(raw.error).trim() : null;
    const safeError = rawError
        ? /[А-Яа-яЁё]/.test(rawError) &&
          !/S3|bucket|ffmpeg|ffprobe|\//i.test(rawError)
            ? rawError
            : 'Ошибка обработки файла'
        : null;

    return {
        status,
        kind,
        stage: String(raw.stage || status),
        resolution,
        progress,
        startedAt: raw.startedAt || raw.queuedAt || null,
        finishedAt: raw.finishedAt || null,
        error: safeError,
    };
}

router.get('/upload-status', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store');
        const rawList = [];
        if (req.query.statusKey) {
            rawList.push(String(req.query.statusKey));
        }
        if (req.query.statusKeys) {
            const parts = Array.isArray(req.query.statusKeys)
                ? req.query.statusKeys
                : String(req.query.statusKeys).split(',');
            rawList.push(...parts);
        }

        const trimmedRaw = rawList
            .map((k) => String(k || '').trim())
            .filter(Boolean);
        for (const rawKey of trimmedRaw) {
            if (hasUnsafeKeyChars(rawKey)) {
                return sendError(res, {
                    httpStatus: 400,
                    status: 'warning',
                    message: 'Некорректный statusKey',
                });
            }
        }
        const keys = [
            ...new Set(trimmedRaw.map((k) => sanitizeS3Key(k)).filter(Boolean)),
        ];
        if (keys.length === 0 || keys.length > MAX_UPLOAD_STATUS_BATCH) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'Передайте от 1 до 20 корректных statusKeys',
            });
        }

        for (const key of keys) {
            if (!isValidUploadStatusKey(key)) {
                return sendError(res, {
                    httpStatus: 400,
                    status: 'warning',
                    message: 'Некорректный statusKey',
                });
            }
        }

        const redisJobs = await getJobProgressBatch(keys);
        const jobs = {};

        await Promise.all(
            keys.map(async (key) => {
                const cached = redisJobs.get(key);
                if (cached) {
                    jobs[key] = sanitizeJobStatusResponse(cached);
                    return;
                }
                try {
                    const raw = await getObjectBufferFromS3(key, {
                        maxBytes: MAX_STATUS_JSON_BYTES,
                    });
                    if (raw.length > 0) {
                        jobs[key] = sanitizeJobStatusResponse(
                            JSON.parse(raw.toString('utf8')),
                        );
                    } else {
                        jobs[key] = null;
                    }
                } catch (err) {
                    if (
                        err?.code === 'NoSuchKey' ||
                        err?.name === 'NoSuchKey' ||
                        err?.$metadata?.httpStatusCode === 404
                    ) {
                        jobs[key] = null;
                        return;
                    }
                    throw err;
                }
            }),
        );

        return sendSuccess(res, {
            message: 'Статус обработки загружен',
            payload: { jobs },
        });
    } catch (err) {
        logRedactedError('upload-status route error:', err);
        return sendError(res, {
            httpStatus: 500,
            message: 'Не удалось получить статус обработки',
        });
    }
});

async function countActiveMultipartSessions(client = pool) {
    await ensureSchema();
    const { rows } = await client.query(
        `SELECT count(*)::int AS cnt
         FROM public.upload_sessions
         WHERE status = 'active'
           AND expires_at > NOW()
           AND updated_at > NOW() - make_interval(secs => $1)`,
        [UPLOAD_SESSION_ACTIVE_WINDOW_SEC],
    );
    return Number(rows[0]?.cnt) || 0;
}

async function getOwnedUploadSession(uploadId, userId) {
    if (!UUID_RE.test(String(uploadId || ''))) {
        return { error: 'invalid_id', session: null };
    }
    await ensureSchema();
    const { rows } = await pool.query(
        `SELECT *
         FROM public.upload_sessions
         WHERE id = $1
         LIMIT 1`,
        [uploadId],
    );
    const session = rows[0] || null;
    if (!session || String(session.user_id) !== String(userId)) {
        return { error: 'not_found', session: null };
    }
    return { error: null, session };
}

function parseUploadedPartsMap(raw) {
    const out = new Map();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return out;
    }
    for (const [key, val] of Object.entries(raw)) {
        const partNum = Number.parseInt(key, 10);
        const etag = normalizeEtag(val);
        if (Number.isInteger(partNum) && partNum >= 1 && etag) {
            out.set(partNum, etag);
        }
    }
    return out;
}

function isSessionExpired(session) {
    const ts = Date.parse(session?.expires_at || '');
    return Number.isFinite(ts) && ts <= Date.now();
}

// 1. POST /api/gallery/upload/multipart/init
router.post('/upload/multipart/init', uploadRateLimiter, async (req, res) => {
    let createdS3Upload = null;
    try {
        await ensureSchema();
        const body = req.body || {};
        const parsedFolderPath = parseCardPath(body.path);
        if (!parsedFolderPath) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message:
                    'Некорректный path. Используйте формат "year/category"',
            });
        }

        const rawFilename = String(body.filename || '').trim();
        const safeFilename = sanitizeUploadFilename(rawFilename);
        const videoExt = pickVideoExtension({
            originalname: safeFilename,
            mimetype: body.contentType,
        });
        if (!safeFilename || !videoExt) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message:
                    'Неподдерживаемый формат видео. Разрешены MP4, MOV, M4V, WEBM, MKV, 3GP',
            });
        }

        const fileSize = Number(body.fileSize);
        if (!Number.isSafeInteger(fileSize) || fileSize <= 0) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'Файл пустой',
            });
        }
        if (fileSize > MAX_VIDEO_UPLOAD_BYTES) {
            return sendError(res, {
                httpStatus: 413,
                status: 'warning',
                message: `Видео слишком большое. Максимум ${MAX_VIDEO_UPLOAD_MB} МБ`,
            });
        }

        const activeMultipart = await countActiveMultipartSessions();
        if (
            activeMultipart + activeVideoUploads >=
            MAX_CONCURRENT_VIDEO_UPLOADS
        ) {
            return sendError(res, {
                httpStatus: 429,
                status: 'warning',
                message:
                    'Сервер уже принимает максимум видео одновременно. Повторите через минуту.',
            });
        }

        const { partSize, totalParts } = computeMultipartPlan(fileSize);
        const folderPath = parsedFolderPath.path;
        const activeCard = await getCardByPath(folderPath);
        if (!activeCard) {
            return sendError(res, {
                httpStatus: 404,
                status: 'warning',
                message: 'Альбом не найден',
            });
        }

        const bareName = makeNumericName(req);
        const baseName = `video_${bareName}`;
        const originalVideoKey = `${ORIGINAL_VIDEO_ROOT}${folderPath}/${bareName}${videoExt}`;
        const sourceKey = STRIP_GPS_ON_UPLOAD
            ? `${PROCESSING_SOURCE_ROOT}${folderPath}/${baseName}${videoExt}`
            : originalVideoKey;
        const statusKey = `processing/${folderPath}/${baseName}.json`;
        const contentType = resolveContentType(sourceKey);

        const s3Init = await createMultipartUpload(sourceKey, contentType);
        createdS3Upload = { key: sourceKey, uploadId: s3Init.uploadId };

        const sessionId = crypto.randomUUID();
        const expiresAt = new Date(Date.now() + UPLOAD_SESSION_TTL_MS);
        const userId = String(req.session.user.id);
        const notifyFamily = parseBooleanDefaultTrue(body.notifyFamily);

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            await client.query('SELECT pg_advisory_xact_lock($1)', [
                MULTIPART_INIT_LOCK_KEY,
            ]);
            const lockedActiveMultipart =
                await countActiveMultipartSessions(client);
            if (
                lockedActiveMultipart + activeVideoUploads >=
                MAX_CONCURRENT_VIDEO_UPLOADS
            ) {
                await client.query('ROLLBACK');
                const toAbort = createdS3Upload;
                createdS3Upload = null;
                await abortMultipartUpload(toAbort).catch(() => {});
                return sendError(res, {
                    httpStatus: 429,
                    status: 'warning',
                    message:
                        'Сервер уже принимает максимум видео одновременно. Повторите через минуту.',
                });
            }

            await client.query(
                `INSERT INTO public.upload_sessions (
                    id, user_id, folder_path, base_name, bare_name, orig_ext,
                    filename, content_type, source_key, original_video_key,
                    status_key, s3_upload_id, gallery_uid, file_size,
                    part_size, total_parts, uploaded_parts, status, expires_at,
                    notify_family
                ) VALUES (
                    $1, $2, $3, $4, $5, $6,
                    $7, $8, $9, $10,
                    $11, $12, $13, $14,
                    $15, $16, '{}'::jsonb, 'active', $17,
                    $18
                )`,
                [
                    sessionId,
                    userId,
                    folderPath,
                    baseName,
                    bareName,
                    videoExt,
                    safeFilename,
                    contentType,
                    sourceKey,
                    originalVideoKey,
                    statusKey,
                    s3Init.uploadId,
                    s3Init.uid,
                    fileSize,
                    partSize,
                    totalParts,
                    expiresAt.toISOString(),
                    notifyFamily,
                ],
            );
            await client.query('COMMIT');
            createdS3Upload = null;
        } catch (txErr) {
            await client.query('ROLLBACK').catch(() => {});
            throw txErr;
        } finally {
            client.release();
        }

        logAction(
            req,
            'Init multipart video upload',
            `${folderPath}/${baseName} (${Math.round(fileSize / (1024 * 1024))} MB, ${totalParts} parts)`,
            { notify: false },
        );

        return sendSuccess(res, {
            httpStatus: 201,
            message: 'Сессия загрузки создана',
            payload: {
                uploadId: sessionId,
                partSize,
                chunkSizeBytes: partSize,
                totalParts,
                baseName,
                statusKey,
                expiresAt: expiresAt.toISOString(),
            },
        });
    } catch (err) {
        if (createdS3Upload) {
            await abortMultipartUpload(createdS3Upload).catch(() => {});
        }
        logRedactedError('multipart init error:', err);
        return sendError(res, {
            httpStatus: 500,
            message: 'Не удалось инициализировать загрузку видео',
        });
    }
});

// 2. GET /api/gallery/upload/multipart/:uploadId
router.get('/upload/multipart/:uploadId', async (req, res) => {
    try {
        const { error, session } = await getOwnedUploadSession(
            req.params.uploadId,
            req.session.user.id,
        );
        if (error === 'invalid_id') {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'Некорректный uploadId',
            });
        }
        if (!session) {
            return sendError(res, {
                httpStatus: 404,
                status: 'warning',
                message: 'Сессия загрузки не найдена',
            });
        }

        const effectiveStatus =
            session.status === 'active' && isSessionExpired(session)
                ? 'expired'
                : session.status;
        const partsMap = parseUploadedPartsMap(session.uploaded_parts);
        const uploadedParts = [...partsMap.keys()].sort((a, b) => a - b);

        res.set('Cache-Control', 'no-store');
        return sendSuccess(res, {
            message: 'Состояние сессии загрузки получено',
            payload: {
                uploadId: session.id,
                sessionStatus: effectiveStatus,
                partSize: Number(session.part_size),
                totalParts: Number(session.total_parts),
                fileSize: Number(session.file_size),
                baseName: session.base_name,
                statusKey: session.status_key,
                hasCustomCover: Boolean(session.cover_source_key),
                uploadedParts,
                expiresAt: session.expires_at,
            },
        });
    } catch (err) {
        logRedactedError('multipart get session error:', err);
        return sendError(res, {
            httpStatus: 500,
            message: 'Не удалось получить состояние сессии загрузки',
        });
    }
});

// 3. PUT /api/gallery/upload/multipart/:uploadId/part/:partNumber
// Лимит скорости чанков уже применён в server.js до session().
router.put('/upload/multipart/:uploadId/part/:partNumber', async (req, res) => {
    if (req.readableEnded || req.is('application/json')) {
        return sendError(res, {
            httpStatus: 415,
            status: 'warning',
            message:
                'Для загрузки части файла используйте Content-Type: application/octet-stream',
        });
    }

    const rawPartNumber = String(req.params.partNumber || '').trim();
    if (!/^\d+$/.test(rawPartNumber)) {
        return sendError(res, {
            httpStatus: 400,
            status: 'warning',
            message: 'Некорректный номер части файла',
        });
    }
    const partNumber = Number.parseInt(rawPartNumber, 10);

    const rawContentLength = String(req.headers['content-length'] || '').trim();
    if (!/^\d+$/.test(rawContentLength)) {
        return sendError(res, {
            httpStatus: 411,
            status: 'warning',
            message: 'Заголовок Content-Length обязателен для части файла',
        });
    }
    const contentLength = Number.parseInt(rawContentLength, 10);
    if (!Number.isSafeInteger(contentLength) || contentLength <= 0) {
        return sendError(res, {
            httpStatus: 400,
            status: 'warning',
            message: 'Пустая часть файла',
        });
    }
    if (contentLength > MULTIPART_MAX_PART_BYTES) {
        return sendError(res, {
            httpStatus: 413,
            status: 'warning',
            message: 'Размер части превышает допустимый лимит',
        });
    }

    const abortController = new AbortController();
    const onClientDisconnect = () => {
        if (!res.writableEnded) {
            abortController.abort(new Error('Client disconnected'));
        }
    };
    req.on('aborted', onClientDisconnect);
    res.on('close', onClientDisconnect);

    let releasePartSlot = null;
    let peekStream = null;
    try {
        const { error, session } = await getOwnedUploadSession(
            req.params.uploadId,
            req.session.user.id,
        );
        if (error === 'invalid_id') {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'Некорректный uploadId',
            });
        }
        if (!session) {
            return sendError(res, {
                httpStatus: 404,
                status: 'warning',
                message: 'Сессия загрузки не найдена',
            });
        }
        if (session.status !== 'active' || isSessionExpired(session)) {
            return sendError(res, {
                httpStatus: 409,
                status: 'warning',
                message: 'Сессия загрузки неактивна или истекла',
            });
        }

        const expectedLen = expectedPartLength(
            Number(session.file_size),
            Number(session.part_size),
            Number(session.total_parts),
            partNumber,
        );
        if (!expectedLen) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'Номер части выходит за пределы файла',
            });
        }
        if (contentLength !== expectedLen) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'Размер части не соответствует ожидаемому',
            });
        }

        releasePartSlot = acquireMultipartPartSlot(session.id);
        if (!releasePartSlot) {
            req.resume();
            return sendError(res, {
                httpStatus: 429,
                status: 'warning',
                message:
                    'Слишком много одновременных частей загрузки. Повторите попытку.',
            });
        }

        // Части > 1 не отправляются в S3 до проверки magic bytes в части 1.
        // Параллельные воркеры браузера (части 1 и 2 одновременно) кратко ждут
        // завершения peek первых 64 байт части 1 (~несколько мс).
        const isPart1Validated =
            Boolean(session.part1_validated) ||
            parseUploadedPartsMap(session.uploaded_parts).has(1) ||
            part1ValidatedSessions.has(String(session.id));
        if (partNumber > 1 && !isPart1Validated) {
            if (partNumber > MAX_CONCURRENT_PARTS_PER_SESSION) {
                req.resume();
                return sendError(res, {
                    httpStatus: 400,
                    status: 'warning',
                    message:
                        'Сначала необходимо загрузить и проверить первую часть видеофайла',
                });
            }
            const validated = await waitForPart1Validation(session.id, {
                timeoutMs: PART1_WAIT_TIMEOUT_MS,
                signal: abortController.signal,
            });
            if (!validated) {
                req.resume();
                res.set('Retry-After', '2');
                return sendError(res, {
                    httpStatus: 503,
                    status: 'warning',
                    message:
                        'Ожидаем проверку первой части видеофайла. Повторите попытку.',
                });
            }
        }

        // Потоковая передача части прямо в S3 (0 байт на /tmp).
        // На части 1 проверяем magic bytes в первых 64 байтах до отправки в S3.
        let bodyStream = req;
        if (partNumber === 1) {
            try {
                const peeked = await peekAndStreamFirstPart(req, {
                    validateFn: validateVideoMagicBuffer,
                    signal: abortController.signal,
                });
                notifyPart1Validation(session.id, true);
                peekStream = peeked.stream;
                bodyStream = peeked.stream;
            } catch (peekErr) {
                if (peekErr instanceof MagicBytesValidationError) {
                    notifyPart1Validation(session.id, false, peekErr);
                    req.resume();
                }
                throw peekErr;
            }
        }

        const partResult = await uploadPartToS3({
            key: session.source_key,
            uploadId: session.s3_upload_id,
            partNumber,
            body: bodyStream,
            contentLength,
            signal: abortController.signal,
        });

        const cleanEtag = normalizeEtag(partResult.etag);
        const patchJson = JSON.stringify({
            [String(partNumber)]: cleanEtag,
        });
        let updateRes;
        try {
            updateRes = await pool.query(
                `UPDATE public.upload_sessions
                 SET uploaded_parts = uploaded_parts || $1::jsonb,
                     part1_validated = part1_validated OR $4,
                     updated_at = NOW(),
                     expires_at = LEAST(
                         created_at + INTERVAL '72 hours',
                         GREATEST(expires_at, NOW() + INTERVAL '24 hours')
                     )
                 WHERE id = $2 AND user_id = $3 AND status = 'active'
                 RETURNING id`,
                [
                    patchJson,
                    session.id,
                    String(req.session.user.id),
                    partNumber === 1,
                ],
            );
        } catch (colErr) {
            if (colErr?.code !== '42703') {
                throw colErr;
            }
            updateRes = await pool.query(
                `UPDATE public.upload_sessions
                 SET uploaded_parts = uploaded_parts || $1::jsonb,
                     updated_at = NOW(),
                     expires_at = LEAST(
                         created_at + INTERVAL '72 hours',
                         GREATEST(expires_at, NOW() + INTERVAL '24 hours')
                     )
                 WHERE id = $2 AND user_id = $3 AND status = 'active'
                 RETURNING id`,
                [patchJson, session.id, String(req.session.user.id)],
            );
        }

        if (updateRes.rowCount === 0) {
            return sendError(res, {
                httpStatus: 409,
                status: 'warning',
                message: 'Сессия загрузки была прервана',
            });
        }

        return sendSuccess(res, {
            message: 'Часть загружена',
            payload: {
                partNumber,
                etag: cleanEtag,
            },
        });
    } catch (err) {
        if (err instanceof MagicBytesValidationError) {
            req.resume();
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: sanitizeUploadErrorMessage(err, { kind: 'video' }),
            });
        }
        if (abortController.signal.aborted || err?.name === 'AbortError') {
            return;
        }
        logRedactedError('multipart upload part error:', err);
        if (!res.headersSent) {
            return sendError(res, {
                httpStatus: 500,
                message: 'Не удалось загрузить часть файла',
            });
        }
    } finally {
        if (peekStream) {
            req.unpipe?.(peekStream);
            if (!peekStream.destroyed) {
                peekStream.destroy();
            }
        }
        if (releasePartSlot) {
            releasePartSlot();
        }
        req.off('aborted', onClientDisconnect);
        res.off('close', onClientDisconnect);
    }
});

async function requireActiveMultipartSession(req, res, next) {
    try {
        const { error, session } = await getOwnedUploadSession(
            req.params.uploadId,
            req.session.user.id,
        );
        if (error === 'invalid_id') {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'Некорректный uploadId',
            });
        }
        if (!session) {
            return sendError(res, {
                httpStatus: 404,
                status: 'warning',
                message: 'Сессия загрузки не найдена',
            });
        }
        if (session.status !== 'active' || isSessionExpired(session)) {
            return sendError(res, {
                httpStatus: 409,
                status: 'warning',
                message: 'Сессия загрузки неактивна или истекла',
            });
        }
        req._uploadSession = session;
        return next();
    } catch (err) {
        return next(err);
    }
}

// 4. POST /api/gallery/upload/multipart/:uploadId/cover
router.post(
    '/upload/multipart/:uploadId/cover',
    uploadRateLimiter,
    requireActiveMultipartSession,
    uploadCoverSingle,
    async (req, res) => {
        try {
            const session = req._uploadSession;

            const coverFile = req.file;
            if (!coverFile) {
                return sendError(res, {
                    httpStatus: 400,
                    status: 'warning',
                    message: 'Файл обложки не загружен',
                });
            }
            if (!(Number(coverFile.size) > 0)) {
                return sendError(res, {
                    httpStatus: 400,
                    status: 'warning',
                    message: 'Файл обложки пустой',
                });
            }
            if (Number(coverFile.size) > MAX_PHOTO_UPLOAD_BYTES) {
                return sendError(res, {
                    httpStatus: 413,
                    status: 'warning',
                    message: `Обложка слишком большая. Максимум ${MAX_PHOTO_UPLOAD_MB} МБ`,
                });
            }

            const origCoverExt = pickImageExtension(coverFile);
            if (!origCoverExt) {
                return sendError(res, {
                    httpStatus: 400,
                    status: 'warning',
                    message: 'Неподдерживаемый или повреждённый файл обложки',
                });
            }

            const coverMagic = await sniffPhotoMagicBytes(
                coverFile.path,
                origCoverExt,
            );
            if (!coverMagic.ok) {
                return sendError(res, {
                    httpStatus: 400,
                    status: 'warning',
                    message: 'Неподдерживаемый или повреждённый файл обложки',
                });
            }

            let coverSourceKey;
            if (sourceKind(`cover${origCoverExt}`) === 'image') {
                const coverWebpBuffer = await coverSharpSemaphore(async () => {
                    const srcMeta = await sharp(coverFile.path, {
                        failOn: 'truncated',
                        limitInputPixels: COVER_SHARP_MAX_PIXELS,
                    }).metadata();
                    const cw = Number(srcMeta?.width) || 0;
                    const ch = Number(srcMeta?.height) || 0;
                    if (
                        cw <= 0 ||
                        ch <= 0 ||
                        cw > COVER_SHARP_MAX_DIMENSION ||
                        ch > COVER_SHARP_MAX_DIMENSION ||
                        cw * ch > COVER_SHARP_MAX_PIXELS
                    ) {
                        throw new Error(
                            `Video cover dimensions exceed limit (${cw}x${ch})`,
                        );
                    }
                    const buf = await sharp(coverFile.path, {
                        failOn: 'truncated',
                        limitInputPixels: COVER_SHARP_MAX_PIXELS,
                        sequentialRead: true,
                    })
                        .rotate()
                        .resize({
                            width: 400,
                            height: 400,
                            withoutEnlargement: true,
                            fit: 'inside',
                        })
                        .webp({ quality: 85, effort: 4 })
                        .toBuffer();
                    await sharp(buf, {
                        failOn: 'truncated',
                        limitInputPixels: COVER_SHARP_MAX_PIXELS,
                    }).metadata();
                    return buf;
                });
                coverSourceKey = `${PROCESSING_COVER_ROOT}${session.folder_path}/${session.base_name}.webp`;
                await uploadToS3(coverWebpBuffer, coverSourceKey, 'image/webp');
            } else {
                coverSourceKey = `${PROCESSING_COVER_ROOT}${session.folder_path}/${session.base_name}${origCoverExt}`;
                if (STRIP_GPS_ON_UPLOAD) {
                    await photoGpsStripSemaphore(async () => {
                        const rawCover = await fs.readFile(coverFile.path);
                        const stripResult = stripLocation(rawCover, {
                            inPlace: true,
                        });
                        if (
                            stripResult.unstrippedWarning ||
                            hasLocation(stripResult.buffer)
                        ) {
                            throw new Error(
                                'Failed to strip GPS location metadata from cover image',
                            );
                        }
                        await uploadToS3(stripResult.buffer, coverSourceKey);
                    });
                } else {
                    await uploadFileToS3(coverFile.path, coverSourceKey);
                }
            }

            const oldCoverKey = session.cover_source_key;
            const updateRes = await pool.query(
                `UPDATE public.upload_sessions
                 SET cover_source_key = $1, updated_at = NOW()
                 WHERE id = $2 AND user_id = $3 AND status = 'active' AND expires_at > NOW()
                 RETURNING id`,
                [coverSourceKey, session.id, String(req.session.user.id)],
            );
            if (updateRes.rowCount === 0) {
                await deleteFromS3(coverSourceKey).catch(() => {});
                return sendError(res, {
                    httpStatus: 409,
                    status: 'warning',
                    message: 'Сессия загрузки уже завершена или отменена',
                });
            }
            if (oldCoverKey && oldCoverKey !== coverSourceKey) {
                await deleteFromS3(oldCoverKey).catch(() => {});
            }

            return sendSuccess(res, {
                message: 'Обложка загружена',
                payload: {
                    uploadId: session.id,
                    coverSourceKey,
                },
            });
        } catch (err) {
            logRedactedError('multipart upload cover error:', err);
            const safeMsg = sanitizeUploadErrorMessage(err, { kind: 'cover' });
            const isValidation =
                err instanceof MagicBytesValidationError ||
                /strip GPS|GPS location/i.test(String(err?.message || '')) ||
                safeMsg === 'Неподдерживаемый или повреждённый файл обложки';
            return sendError(res, {
                httpStatus: isValidation ? 400 : 500,
                status: isValidation ? 'warning' : 'error',
                message: isValidation
                    ? safeMsg
                    : 'Не удалось загрузить обложку',
            });
        } finally {
            await cleanupRequestUploadTemp(req);
        }
    },
);

function isS3InvalidPartError(err) {
    const code = String(err?.Code || err?.code || err?.name || '');
    return code === 'InvalidPart' || code === 'InvalidPartOrder';
}

function isS3NoSuchUploadError(err) {
    const code = String(err?.Code || err?.code || err?.name || '');
    return code === 'NoSuchUpload' || err?.$metadata?.httpStatusCode === 404;
}

function isS3TimeoutOrNetworkError(err) {
    if (!err) {
        return false;
    }
    const code = String(err?.Code || err?.code || err?.name || '');
    const msg = String(err?.message || '');
    const status = Number(err?.$metadata?.httpStatusCode ?? err?.statusCode);
    if (status === 408 || status === 502 || status === 503 || status === 504) {
        return true;
    }
    return (
        code === 'TimeoutError' ||
        code === 'NetworkingError' ||
        code === 'ETIMEDOUT' ||
        code === 'ECONNRESET' ||
        code === 'EPIPE' ||
        /timeout|timed out|socket hang up|econnreset|etimedout/i.test(msg)
    );
}

function buildOrderedPartsFromMap(partsMap, totalParts) {
    const missingParts = [];
    const parts = [];
    for (let num = 1; num <= totalParts; num += 1) {
        const etag = partsMap.get(num);
        if (!etag) {
            missingParts.push(num);
        } else {
            parts.push({ PartNumber: num, ETag: etag });
        }
    }
    return { missingParts, parts };
}

function buildCanonicalPartsMapFromS3(s3Parts, fileSize, partSize, totalParts) {
    const map = new Map();
    for (const item of s3Parts || []) {
        const expectedLen = expectedPartLength(
            fileSize,
            partSize,
            totalParts,
            item.partNumber,
        );
        const cleanEtag = normalizeEtag(item.etag);
        if (expectedLen && item.size === expectedLen && cleanEtag) {
            map.set(item.partNumber, cleanEtag);
        }
    }
    return map;
}

function makeCompletedFilePayload(session) {
    return {
        success: true,
        kind: 'video',
        filename: session.base_name,
        statusKey: session.status_key,
        hasCustomCover: Boolean(session.cover_source_key),
    };
}

export async function completeMultipartSession({
    uploadId,
    userId,
    uploaderName = null,
    notifyFamily = undefined,
    deps = {},
}) {
    const query = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    const loadCardByPath =
        deps.getCardByPath !== undefined
            ? deps.getCardByPath
            : deps.query
              ? null
              : getCardByPath;
    const listParts = deps.listMultipartParts || listMultipartParts;
    const completeUpload =
        deps.completeMultipartUpload || completeMultipartUpload;
    const abortUpload = deps.abortMultipartUpload || abortMultipartUpload;
    const headObject = deps.headObjectMeta || headObjectMeta;
    const putS3 = deps.uploadToS3 || uploadToS3;
    const delS3 = deps.deleteFromS3 || deleteFromS3;
    const setProgress = deps.setJobProgress || setJobProgress;
    const publishJob = deps.publishPhotoJob || publishPhotoJob;
    const stripGps =
        deps.stripGps !== undefined
            ? Boolean(deps.stripGps)
            : STRIP_GPS_ON_UPLOAD;

    if (!UUID_RE.test(String(uploadId || ''))) {
        return {
            ok: false,
            httpStatus: 400,
            status: 'warning',
            message: 'Некорректный uploadId',
        };
    }

    await ensureDbSchema();
    const ownerId = String(userId);

    // Атомарно захватываем сессию в статус 'completing' ДО вызова S3 CompleteMultipartUpload,
    // исключая гонки параллельных /complete, /cover и DELETE.
    const claimRes = await query(
        `UPDATE public.upload_sessions
         SET status = 'completing', updated_at = NOW()
         WHERE id = $1 AND user_id = $2 AND status = 'active' AND expires_at > NOW()
         RETURNING *`,
        [uploadId, ownerId],
    );
    const session = claimRes?.rows?.[0] || null;

    if (!session) {
        const existingRes = await query(
            `SELECT * FROM public.upload_sessions WHERE id = $1 LIMIT 1`,
            [uploadId],
        );
        const existing = existingRes?.rows?.[0] || null;
        if (!existing || String(existing.user_id) !== ownerId) {
            return {
                ok: false,
                httpStatus: 404,
                status: 'warning',
                message: 'Сессия загрузки не найдена',
            };
        }
        if (existing.status === 'completed') {
            return {
                ok: true,
                httpStatus: 200,
                message: 'Видео загружено и поставлено в обработку',
                session: existing,
                idempotent: true,
                payload: { file: makeCompletedFilePayload(existing) },
            };
        }
        if (existing.status === 'completing') {
            return {
                ok: false,
                httpStatus: 409,
                status: 'warning',
                message: 'Завершение загрузки уже выполняется',
            };
        }
        return {
            ok: false,
            httpStatus: 409,
            status: 'warning',
            message: 'Сессия загрузки неактивна или истекла',
        };
    }

    const revertToActive = async () => {
        await query(
            `UPDATE public.upload_sessions
             SET status = 'active', updated_at = NOW()
             WHERE id = $1 AND status = 'completing'`,
            [session.id],
        ).catch(() => {});
    };

    const markFailed = async () => {
        await query(
            `UPDATE public.upload_sessions
             SET status = 'failed', updated_at = NOW()
             WHERE id = $1 AND status = 'completing'`,
            [session.id],
        ).catch(() => {});
    };

    let completedInS3 = false;
    let jobPublished = false;
    try {
        if (loadCardByPath) {
            const activeCard = await loadCardByPath(session.folder_path);
            if (!activeCard) {
                await query(
                    `UPDATE public.upload_sessions
                     SET status = 'aborted', updated_at = NOW()
                     WHERE id = $1 AND status = 'completing'`,
                    [session.id],
                ).catch(() => {});
                await abortUpload({
                    key: session.source_key,
                    uploadId: session.s3_upload_id,
                }).catch(() => {});
                if (session.cover_source_key) {
                    await delS3(session.cover_source_key).catch(() => {});
                }
                return {
                    ok: false,
                    httpStatus: 404,
                    status: 'warning',
                    message: 'Альбом не найден',
                };
            }
        }

        const totalParts = Number(session.total_parts);
        const fileSize = Number(session.file_size);
        const partSize = Number(session.part_size);
        let partsMap = parseUploadedPartsMap(session.uploaded_parts);

        const verifyAssembledInS3 = async () => {
            try {
                const head = await headObject(session.source_key, {
                    silentNotFound: true,
                });
                if (!head?.exists) {
                    return false;
                }
                if (Number(head.size) !== fileSize) {
                    return false;
                }
                if (session.gallery_uid && head.uid !== session.gallery_uid) {
                    return false;
                }
                return true;
            } catch {
                return false;
            }
        };

        // Если часть могла записаться в S3, но не попала в БД — сверяем с ListParts
        if (partsMap.size < totalParts) {
            try {
                const s3Parts = await listParts({
                    key: session.source_key,
                    uploadId: session.s3_upload_id,
                });
                const canonical = buildCanonicalPartsMapFromS3(
                    s3Parts,
                    fileSize,
                    partSize,
                    totalParts,
                );
                for (const [num, etag] of canonical.entries()) {
                    partsMap.set(num, etag);
                }
            } catch (listErr) {
                // Если предыдущая попытка /complete уже собрала объект в S3,
                // но оборвалась до возврата ответа (при неполной карте частей в PG),
                // ListParts вернёт NoSuchUpload — проверяем HeadObject до провала.
                if (
                    isS3NoSuchUploadError(listErr) &&
                    (await verifyAssembledInS3())
                ) {
                    console.warn(
                        '[multipart-complete] Object verified in S3 after ListParts NoSuchUpload; treating S3 completion as succeeded:',
                        session.source_key,
                    );
                    completedInS3 = true;
                } else {
                    throw listErr;
                }
            }
        }

        if (!completedInS3) {
            const { missingParts, parts } = buildOrderedPartsFromMap(
                partsMap,
                totalParts,
            );
            if (missingParts.length > 0) {
                await revertToActive();
                return {
                    ok: false,
                    httpStatus: 400,
                    status: 'warning',
                    message: 'Загружены не все части файла',
                    payload: { missingParts: missingParts.slice(0, 50) },
                };
            }

            try {
                try {
                    await completeUpload({
                        key: session.source_key,
                        uploadId: session.s3_upload_id,
                        parts,
                    });
                } catch (completeErr) {
                    // При конкурентном ретрае одной и той же части в БД мог остаться устаревший ETag:
                    // сверяем канонические ETag через ListParts и повторяем CompleteMultipartUpload один раз.
                    if (!isS3InvalidPartError(completeErr)) {
                        throw completeErr;
                    }
                    const s3Parts = await listParts({
                        key: session.source_key,
                        uploadId: session.s3_upload_id,
                    });
                    partsMap = buildCanonicalPartsMapFromS3(
                        s3Parts,
                        fileSize,
                        partSize,
                        totalParts,
                    );
                    const reconciled = buildOrderedPartsFromMap(
                        partsMap,
                        totalParts,
                    );
                    if (reconciled.missingParts.length > 0) {
                        await revertToActive();
                        return {
                            ok: false,
                            httpStatus: 400,
                            status: 'warning',
                            message: 'Загружены не все части файла',
                            payload: {
                                missingParts: reconciled.missingParts.slice(
                                    0,
                                    50,
                                ),
                            },
                        };
                    }
                    await completeUpload({
                        key: session.source_key,
                        uploadId: session.s3_upload_id,
                        parts: reconciled.parts,
                    });
                }
            } catch (finalCompleteErr) {
                // Если CompleteMultipartUpload успел собрать 5–10 ГБ объект в S3,
                // но ответ оборвался по таймауту (и повтор SDK получил NoSuchUpload),
                // проверяем HeadObject по размеру и uid — не осирочиваем 10 ГБ файл!
                if (
                    (isS3NoSuchUploadError(finalCompleteErr) ||
                        isS3TimeoutOrNetworkError(finalCompleteErr)) &&
                    (await verifyAssembledInS3())
                ) {
                    console.warn(
                        '[multipart-complete] Object verified in S3 after complete error; treating S3 completion as succeeded:',
                        session.source_key,
                    );
                } else {
                    throw finalCompleteErr;
                }
            }
            completedInS3 = true;
        }

        // Повторная проверка существования альбома после длительной сборки объекта в S3:
        // если карточку удалили за время CompleteMultipartUpload, не ставим задачу-призрак.
        if (loadCardByPath) {
            const cardAfterComplete = await loadCardByPath(session.folder_path);
            if (!cardAfterComplete) {
                part1ValidatedSessions.delete(String(session.id));
                await delS3(session.source_key).catch(() => {});
                if (session.cover_source_key) {
                    await delS3(session.cover_source_key).catch(() => {});
                }
                await query(
                    `UPDATE public.upload_sessions
                     SET status = 'aborted', updated_at = NOW()
                     WHERE id = $1 AND status = 'completing'`,
                    [session.id],
                ).catch(() => {});
                return {
                    ok: false,
                    httpStatus: 404,
                    status: 'warning',
                    message: 'Альбом не найден',
                };
            }
        }

        const queuedPayload = {
            status: 'queued',
            kind: 'video',
            stage: 'queued',
            resolution: null,
            progress: 0,
            queuedAt: new Date().toISOString(),
            startedAt: null,
            finishedAt: null,
            error: null,
        };
        await setProgress(session.status_key, queuedPayload);
        await putS3(
            Buffer.from(JSON.stringify(queuedPayload)),
            session.status_key,
            'application/json',
        );

        const effectiveNotifyFamily =
            notifyFamily !== undefined
                ? Boolean(notifyFamily)
                : session.notify_family !== false;
        const effectiveUploaderName = String(uploaderName || '').trim() || null;

        await publishJob({
            jobType: 'video-upload',
            folderPath: session.folder_path,
            baseName: session.base_name,
            bareName: session.bare_name,
            origExt: session.orig_ext,
            sourceKey: session.source_key,
            originalVideoKey: session.original_video_key,
            coverSourceKey: session.cover_source_key || null,
            statusKey: session.status_key,
            stripGps,
            cleanupSource: stripGps,
            galleryUid: session.gallery_uid,
            notifyFamily: effectiveNotifyFamily,
            uploaderUserId: ownerId,
            uploaderName: effectiveUploaderName,
        });
        jobPublished = true;

        // Переводим в 'completed' после публикации задачи; если этот UPDATE упадёт,
        // задача УЖЕ в очереди и обрабатывается воркером — ни в коем случае не удаляем
        // source_key / cover_source_key!
        try {
            await query(
                `UPDATE public.upload_sessions
                 SET status = 'completed', updated_at = NOW()
                 WHERE id = $1 AND status = 'completing'`,
                [session.id],
            );
        } catch (markErr) {
            logRedactedError(
                `multipart complete: job published, retrying status=completed update (${session.id}):`,
                markErr,
            );
            await query(
                `UPDATE public.upload_sessions
                 SET status = 'completed', updated_at = NOW()
                 WHERE id = $1 AND status = 'completing'`,
                [session.id],
            ).catch((retryErr) => {
                logRedactedError(
                    `multipart complete: failed to persist completed status after publishJob (${session.id}):`,
                    retryErr,
                );
            });
        }

        part1ValidatedSessions.delete(String(session.id));
        return {
            ok: true,
            httpStatus: 200,
            message: 'Видео загружено и поставлено в обработку',
            session,
            idempotent: false,
            payload: { file: makeCompletedFilePayload(session) },
        };
    } catch (err) {
        part1ValidatedSessions.delete(String(session.id));
        logRedactedError('multipart complete error:', err);
        if (completedInS3 && !jobPublished) {
            await delS3(session.source_key).catch(() => {});
            if (session.cover_source_key) {
                await delS3(session.cover_source_key).catch(() => {});
            }
            const errPayload = {
                status: 'error',
                kind: 'video',
                stage: 'error',
                progress: 0,
                error: 'Не удалось поставить видео в обработку',
                finishedAt: new Date().toISOString(),
            };
            await setProgress(session.status_key, errPayload).catch(() => {});
            await putS3(
                Buffer.from(JSON.stringify(errPayload)),
                session.status_key,
                'application/json',
            ).catch(() => {});
            await markFailed();
        } else if (!completedInS3 && isS3NoSuchUploadError(err)) {
            await markFailed();
        } else if (!jobPublished) {
            await revertToActive();
        }
        return {
            ok: false,
            httpStatus: 500,
            status: 'error',
            message: 'Не удалось завершить загрузку видео',
        };
    }
}

export async function abortMultipartSession({ uploadId, userId, deps = {} }) {
    const query = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    const abortUpload = deps.abortMultipartUpload || abortMultipartUpload;
    const delS3 = deps.deleteFromS3 || deleteFromS3;

    if (!UUID_RE.test(String(uploadId || ''))) {
        return {
            ok: false,
            httpStatus: 400,
            status: 'warning',
            message: 'Некорректный uploadId',
        };
    }

    await ensureDbSchema();
    const ownerId = String(userId);

    // Атомарно переводим в 'aborted' ДО удаления обложки и вызова AbortMultipartUpload,
    // чтобы не гоняться с уже запущенным /complete (статус 'completing').
    const claimRes = await query(
        `UPDATE public.upload_sessions
         SET status = 'aborted', updated_at = NOW()
         WHERE id = $1 AND user_id = $2 AND status IN ('active', 'failed')
         RETURNING *`,
        [uploadId, ownerId],
    );
    const session = claimRes?.rows?.[0] || null;

    if (!session) {
        const existingRes = await query(
            `SELECT * FROM public.upload_sessions WHERE id = $1 LIMIT 1`,
            [uploadId],
        );
        const existing = existingRes?.rows?.[0] || null;
        if (!existing || String(existing.user_id) !== ownerId) {
            return {
                ok: false,
                httpStatus: 404,
                status: 'warning',
                message: 'Сессия загрузки не найдена',
            };
        }
        if (existing.status === 'aborted' || existing.status === 'expired') {
            return {
                ok: true,
                httpStatus: 200,
                message: 'Загрузка отменена',
                payload: { aborted: true },
            };
        }
        if (existing.status === 'completing') {
            return {
                ok: false,
                httpStatus: 409,
                status: 'warning',
                message: 'Загрузка сейчас завершается',
            };
        }
        return {
            ok: false,
            httpStatus: 409,
            status: 'warning',
            message: 'Загрузка уже завершена',
        };
    }

    part1ValidatedSessions.delete(String(session.id));
    await abortUpload({
        key: session.source_key,
        uploadId: session.s3_upload_id,
    }).catch((abortErr) => {
        logRedactedError(
            `Failed to abort S3 multipart upload ${session.source_key}:`,
            abortErr,
        );
    });

    if (session.cover_source_key) {
        await delS3(session.cover_source_key).catch(() => {});
    }

    return {
        ok: true,
        httpStatus: 200,
        message: 'Загрузка отменена',
        payload: { aborted: true },
    };
}

// 5. POST /api/gallery/upload/multipart/:uploadId/complete
router.post('/upload/multipart/:uploadId/complete', async (req, res) => {
    try {
        const bodyNotify = req.body?.notifyFamily;
        const result = await completeMultipartSession({
            uploadId: req.params.uploadId,
            userId: req.session.user.id,
            uploaderName: req.session.user.username || null,
            notifyFamily:
                bodyNotify !== undefined
                    ? parseBooleanDefaultTrue(bodyNotify)
                    : undefined,
        });
        if (!result.ok) {
            return sendError(res, {
                httpStatus: result.httpStatus,
                status: result.status,
                message: result.message,
                payload: result.payload || {},
            });
        }
        if (!result.idempotent && result.session) {
            logAction(
                req,
                'Загрузка файлов',
                `1/1 → ${result.session.folder_path} (${result.session.base_name}, multipart)`,
                { meta: { uploaded: 1, folder: result.session.folder_path } },
            );
        }
        return sendSuccess(res, {
            httpStatus: result.httpStatus,
            status: 'success',
            message: result.message,
            payload: result.payload,
        });
    } catch (err) {
        logRedactedError('multipart complete route error:', err);
        return sendError(res, {
            httpStatus: 500,
            message: 'Не удалось завершить загрузку видео',
        });
    }
});

// 6. DELETE /api/gallery/upload/multipart/:uploadId
router.delete('/upload/multipart/:uploadId', async (req, res) => {
    try {
        const result = await abortMultipartSession({
            uploadId: req.params.uploadId,
            userId: req.session.user.id,
        });
        if (!result.ok) {
            return sendError(res, {
                httpStatus: result.httpStatus,
                status: result.status,
                message: result.message,
            });
        }
        return sendSuccess(res, {
            httpStatus: result.httpStatus,
            message: result.message,
            payload: result.payload,
        });
    } catch (err) {
        logRedactedError('multipart abort error:', err);
        return sendError(res, {
            httpStatus: 500,
            message: 'Не удалось отменить загрузку видео',
        });
    }
});

export async function preUploadGuard(req, res, next) {
    const abortController = new AbortController();
    req._uploadAbortController = abortController;
    req._uploadHandlerActive = false;

    // Очистка временной папки запроса и слота при разрыве соединения клиентом.
    // Если обработчик /upload уже стартовал, очистку и освобождение слота делает
    // исключительно его блок finally после остановки ffprobe/S3-стримов.
    const onAbort = () => {
        if (!res.writableEnded) {
            abortController.abort(new Error('Client disconnected'));
            if (!req._uploadHandlerActive) {
                releaseVideoUploadSlot(req);
                void cleanupRequestUploadTemp(req, { scheduleRetry: true });
            }
        }
    };
    req.on('aborted', onAbort);
    res.on('close', onAbort);

    try {
        const contentLength = Number(req.headers['content-length']);
        const hasContentLength =
            Number.isFinite(contentLength) && contentLength > 0;
        const declaredVideo = isDeclaredVideoHeader(req);

        // Для мелких фото не требуем 1 ГБ свободного места; при отсутствии
        // Content-Length (HTTP/2 / chunked) проверяем минимальный порог диска.
        const requiredBytes = computePreUploadRequiredTmpBytes({
            contentLength: hasContentLength ? contentLength : null,
            declaredVideo,
        });
        const disk = await checkFreeTmpBytes(requiredBytes);
        if (abortController.signal.aborted || req.aborted || req.destroyed) {
            return;
        }
        if (!disk.ok) {
            return sendError(res, {
                httpStatus: 507,
                status: 'error',
                message:
                    'Недостаточно свободного места на сервере для загрузки файлов',
            });
        }

        // Резервируем видео-слот только если клиент явно объявил видео
        // (иначе слот проверяется в Multer fileFilter при первом видеофайле,
        // поэтому пакет фото >100 МБ никогда не получит ложный 429).
        if (declaredVideo) {
            const activeMultipart = await countActiveMultipartSessions().catch(
                () => 0,
            );
            if (
                abortController.signal.aborted ||
                req.aborted ||
                req.destroyed
            ) {
                return;
            }
            if (
                activeVideoUploads + activeMultipart >=
                MAX_CONCURRENT_VIDEO_UPLOADS
            ) {
                return sendError(res, {
                    httpStatus: 429,
                    status: 'warning',
                    message:
                        'Сервер уже принимает максимум видео одновременно. Повторите через минуту.',
                });
            }
            activeVideoUploads += 1;
            req._reservedVideoSlot = true;
        }
        return next();
    } catch (err) {
        releaseVideoUploadSlot(req);
        return next(err);
    }
}

export async function handleMediaUploadRequest(req, res, options = {}) {
    req._uploadHandlerActive = true;
    const uploadSignal = req._uploadAbortController?.signal || null;
    const deps = options.deps || {};
    const requireExistingCard = Boolean(options.requireExistingCard);
    const allowFileField = Boolean(options.allowFileField);
    const acceptNotifyAlias = Boolean(options.acceptNotifyAlias);

    const loadCardByPath = deps.getCardByPath || getCardByPath;
    const putS3 = deps.uploadToS3 || uploadToS3;
    const putFileS3 = deps.uploadFileToS3 || uploadFileToS3;
    const putFileS3Multipart =
        deps.uploadFileToS3Multipart || uploadFileToS3Multipart;
    const delS3 = deps.deleteFromS3 || deleteFromS3;
    const writeProgress = deps.setJobProgress || setJobProgress;
    const publishJob = deps.publishPhotoJob || publishPhotoJob;
    const probeVideo = deps.probeAndValidateVideo || probeAndValidateVideo;
    const countActiveMultipart =
        deps.countActiveMultipartSessions || countActiveMultipartSessions;
    const stripGpsOnUpload =
        deps.stripGpsOnUpload !== undefined
            ? Boolean(deps.stripGpsOnUpload)
            : STRIP_GPS_ON_UPLOAD;
    const runWithGpsStripSlot =
        deps.withPhotoGpsStripSlot || photoGpsStripSemaphore;
    const recordAction = deps.logAction || logAction;

    const actor = req.session?.user || req.mobileAuth?.user || null;
    const uploaderUserId =
        actor?.id !== undefined && actor?.id !== null ? String(actor.id) : null;
    const uploaderName = String(actor?.username || '').trim() || null;
    const rawNotify = acceptNotifyAlias
        ? req.body?.notify !== undefined
            ? req.body.notify
            : req.body?.notifyFamily
        : req.body?.notifyFamily;
    const notifyFamily = parseBooleanDefaultTrue(rawNotify);

    try {
        if (uploadSignal?.aborted) {
            return;
        }

        const parsedFolderPath = parseCardPath(req.body?.path);
        if (!parsedFolderPath) {
            recordAction(
                req,
                'Missing path',
                '#galleryEdit.js #upload #error',
                {
                    outcome: 'fail',
                },
            );
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message:
                    'Некорректный path. Используйте формат "year/category"',
            });
        }

        const folderPath = parsedFolderPath.path;
        const fieldMap =
            req.files && !Array.isArray(req.files) ? req.files : {};
        const fileFieldFiles =
            allowFileField && Array.isArray(fieldMap.file) ? fieldMap.file : [];
        const imageFieldFiles = Array.isArray(fieldMap.image)
            ? fieldMap.image
            : [];
        const mediaFieldFiles = Array.isArray(fieldMap.media)
            ? fieldMap.media
            : [];
        const coverFiles = Array.isArray(fieldMap.cover) ? fieldMap.cover : [];
        const files = [
            ...fileFieldFiles,
            ...imageFieldFiles,
            ...mediaFieldFiles,
        ];

        if (files.length === 0) {
            recordAction(
                req,
                'No file uploaded',
                '#galleryEdit.js #upload #error',
                { outcome: 'fail' },
            );
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'Файл не загружен',
            });
        }

        if (files.length > MAX_UPLOAD_FILES) {
            return sendError(res, {
                httpStatus: 413,
                status: 'warning',
                message: `Слишком много файлов. Максимум ${MAX_UPLOAD_FILES}`,
            });
        }

        let coverMap;
        try {
            coverMap = parseCoverMap(
                req.body?.coverMap,
                files.length,
                coverFiles.length,
            );
        } catch (mapErr) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: mapErr.message,
            });
        }

        const hasAnyVideo = files.some((f) => Boolean(pickVideoExtension(f)));
        if (hasAnyVideo) {
            const activeMultipart = await countActiveMultipart().catch(() => 0);
            if (req._reservedVideoSlot) {
                if (
                    req._videoSlotNeedsMultipartCheck &&
                    activeVideoUploads + activeMultipart >
                        MAX_CONCURRENT_VIDEO_UPLOADS
                ) {
                    return sendError(res, {
                        httpStatus: 429,
                        status: 'warning',
                        message:
                            'Сервер уже принимает максимум видео одновременно. Повторите через минуту.',
                    });
                }
                req._videoSlotNeedsMultipartCheck = false;
            } else {
                if (
                    activeVideoUploads + activeMultipart >=
                    MAX_CONCURRENT_VIDEO_UPLOADS
                ) {
                    return sendError(res, {
                        httpStatus: 429,
                        status: 'warning',
                        message:
                            'Сервер уже принимает максимум видео одновременно. Повторите через минуту.',
                    });
                }
                activeVideoUploads += 1;
                req._reservedVideoSlot = true;
            }

            const totalVideoBytes = files.reduce(
                (sum, f) =>
                    pickVideoExtension(f) ? sum + (Number(f.size) || 0) : sum,
                0,
            );
            const disk = await checkFreeTmpBytes(
                Math.max(
                    VIDEO_UPLOAD_TMP_MIN_FREE_BYTES,
                    Math.ceil(totalVideoBytes * 1.25),
                ),
            );
            if (!disk.ok) {
                return sendError(res, {
                    httpStatus: 507,
                    status: 'error',
                    message:
                        'Недостаточно свободного места на сервере для загрузки видео',
                });
            }
        } else {
            // Если запрос оказался пакетом фото без видео,
            // сразу освобождаем слот после записи Multer.
            releaseVideoUploadSlot(req);
        }

        const activeCard = await loadCardByPath(folderPath);
        if (!activeCard) {
            return sendError(res, {
                httpStatus: 404,
                status: 'warning',
                message: 'Альбом не найден',
            });
        }

        const legacyVideoFlag =
            !requireExistingCard &&
            String(req.body?.video || '').toLowerCase() === 'true';

        const results = [];

        for (let index = 0; index < files.length; index += 1) {
            if (uploadSignal?.aborted) {
                break;
            }
            const file = files[index];
            const videoExt = pickVideoExtension(file);
            const isActualVideo = Boolean(videoExt);
            let currentErrorKind = isActualVideo ? 'video' : 'photo';
            let statusKey = null;
            let uploadedSourceKey = null;
            let uploadedCoverKey = null;
            let uploadedStatusKey = null;
            let jobPublished = false;

            try {
                if (!(Number(file.size) > 0)) {
                    throw new Error('Файл пустой');
                }

                if (isActualVideo) {
                    if (Number(file.size) > MAX_VIDEO_UPLOAD_BYTES) {
                        throw new Error(
                            `Видео слишком большое. Максимум ${MAX_VIDEO_UPLOAD_MB} МБ`,
                        );
                    }

                    // Проверяем пользовательскую обложку без тяжёлого синхронного RAW/HEIC
                    // декодирования в HTTP-процессе (защита от OOM)
                    const coverIdx = coverMap.has(index)
                        ? coverMap.get(index)
                        : null;
                    let coverFile = null;
                    let coverExt = null;
                    let coverWebpBuffer = null;
                    let streamRawCoverToWorker = false;
                    if (coverIdx !== null) {
                        currentErrorKind = 'cover';
                        coverFile = coverFiles[coverIdx];
                        coverExt = pickImageExtension(coverFile);
                        if (!coverExt) {
                            throw new Error('Неподдерживаемый формат обложки');
                        }
                        if (!(Number(coverFile.size) > 0)) {
                            throw new Error('Файл обложки пустой');
                        }
                        if (Number(coverFile.size) > MAX_PHOTO_UPLOAD_BYTES) {
                            throw new Error(
                                `Обложка слишком большая. Максимум ${MAX_PHOTO_UPLOAD_MB} МБ`,
                            );
                        }
                        const coverMagic = await sniffPhotoMagicBytes(
                            coverFile.path,
                            coverExt,
                        );
                        if (!coverMagic.ok) {
                            throw new Error(
                                coverMagic.reason ||
                                    'Unsupported cover file type',
                            );
                        }
                        if (sourceKind(`cover${coverExt}`) === 'image') {
                            coverWebpBuffer = await coverSharpSemaphore(
                                async () => {
                                    const srcMeta = await sharp(
                                        coverFile.path,
                                        {
                                            failOn: 'truncated',
                                            limitInputPixels:
                                                COVER_SHARP_MAX_PIXELS,
                                        },
                                    ).metadata();
                                    const cw = Number(srcMeta?.width) || 0;
                                    const ch = Number(srcMeta?.height) || 0;
                                    if (
                                        cw <= 0 ||
                                        ch <= 0 ||
                                        cw > COVER_SHARP_MAX_DIMENSION ||
                                        ch > COVER_SHARP_MAX_DIMENSION ||
                                        cw * ch > COVER_SHARP_MAX_PIXELS
                                    ) {
                                        throw new Error(
                                            `Video cover dimensions exceed limit (${cw}x${ch})`,
                                        );
                                    }
                                    const buf = await sharp(coverFile.path, {
                                        failOn: 'truncated',
                                        limitInputPixels:
                                            COVER_SHARP_MAX_PIXELS,
                                        sequentialRead: true,
                                    })
                                        .rotate()
                                        .resize({
                                            width: 400,
                                            height: 400,
                                            withoutEnlargement: true,
                                            fit: 'inside',
                                        })
                                        .webp({ quality: 85, effort: 4 })
                                        .toBuffer();
                                    await sharp(buf, {
                                        failOn: 'truncated',
                                        limitInputPixels:
                                            COVER_SHARP_MAX_PIXELS,
                                    }).metadata();
                                    return buf;
                                },
                                uploadSignal,
                            );
                            coverExt = '.webp';
                        } else {
                            // HEIC/RAW декодируется один раз в фоновом photo-worker
                            streamRawCoverToWorker = true;
                        }
                        currentErrorKind = 'video';
                    }

                    // Строгая проверка magic bytes + ffprobe ДО загрузки в S3
                    await probeVideo(file.path, {
                        signal: uploadSignal,
                    });
                    if (uploadSignal?.aborted) {
                        const abortErr = new Error('Upload aborted');
                        abortErr.name = 'AbortError';
                        throw abortErr;
                    }

                    // Передаём исходное расширение videoExt (как в multipart), чтобы
                    // videoJobProcessor корректно выполнил нормализацию контейнера (.3gp/.mp4).
                    const bareName = makeNumericName(req);
                    const baseName = `video_${bareName}`;
                    const originalVideoKey = `${ORIGINAL_VIDEO_ROOT}${folderPath}/${bareName}${videoExt}`;
                    const sourceKey = stripGpsOnUpload
                        ? `${PROCESSING_SOURCE_ROOT}${folderPath}/${baseName}${videoExt}`
                        : originalVideoKey;
                    statusKey = `processing/${folderPath}/${baseName}.json`;

                    // Потоковая загрузка в S3 без буферизации в RAM (с gallery-uid)
                    uploadedSourceKey = sourceKey;
                    const uploadRes = await putFileS3Multipart(
                        file.path,
                        sourceKey,
                        null,
                        { signal: uploadSignal },
                    );

                    if (coverWebpBuffer && coverExt) {
                        uploadedCoverKey = `${PROCESSING_COVER_ROOT}${folderPath}/${baseName}${coverExt}`;
                        await putS3(
                            coverWebpBuffer,
                            uploadedCoverKey,
                            'image/webp',
                            { signal: uploadSignal },
                        );
                    } else if (
                        streamRawCoverToWorker &&
                        coverFile &&
                        coverExt
                    ) {
                        uploadedCoverKey = `${PROCESSING_COVER_ROOT}${folderPath}/${baseName}${coverExt}`;
                        if (stripGpsOnUpload) {
                            await runWithGpsStripSlot(async () => {
                                if (uploadSignal?.aborted) {
                                    const abortErr = new Error(
                                        'Upload aborted',
                                    );
                                    abortErr.name = 'AbortError';
                                    throw abortErr;
                                }
                                const rawCover = await fs.readFile(
                                    coverFile.path,
                                );
                                const stripResult = stripLocation(rawCover, {
                                    inPlace: true,
                                });
                                if (
                                    stripResult.unstrippedWarning ||
                                    hasLocation(stripResult.buffer)
                                ) {
                                    throw new Error(
                                        'Failed to strip GPS location metadata from cover image',
                                    );
                                }
                                await putS3(
                                    stripResult.buffer,
                                    uploadedCoverKey,
                                    null,
                                    { signal: uploadSignal },
                                );
                            }, uploadSignal);
                        } else {
                            await putFileS3(
                                coverFile.path,
                                uploadedCoverKey,
                                null,
                                { signal: uploadSignal },
                            );
                        }
                    }

                    if (uploadSignal?.aborted) {
                        const abortErr = new Error('Upload aborted');
                        abortErr.name = 'AbortError';
                        throw abortErr;
                    }

                    const queuedPayload = {
                        status: 'queued',
                        kind: 'video',
                        stage: 'queued',
                        resolution: null,
                        progress: 0,
                        queuedAt: new Date().toISOString(),
                        startedAt: null,
                        finishedAt: null,
                        error: null,
                    };
                    await writeProgress(statusKey, queuedPayload);
                    uploadedStatusKey = statusKey;
                    await putS3(
                        Buffer.from(JSON.stringify(queuedPayload)),
                        statusKey,
                        'application/json',
                        { signal: uploadSignal },
                    );

                    await publishJob({
                        jobType: 'video-upload',
                        folderPath,
                        baseName,
                        bareName,
                        origExt: videoExt,
                        sourceKey,
                        originalVideoKey,
                        coverSourceKey: uploadedCoverKey,
                        statusKey,
                        stripGps: stripGpsOnUpload,
                        cleanupSource: stripGpsOnUpload,
                        galleryUid: uploadRes?.uid || null,
                        notifyFamily,
                        uploaderUserId,
                        uploaderName,
                    });
                    jobPublished = true;

                    results.push({
                        index,
                        success: true,
                        kind: 'video',
                        filename: baseName,
                        statusKey,
                        hasCustomCover: Boolean(uploadedCoverKey),
                    });

                    recordAction(
                        req,
                        'Uploaded new video',
                        `${baseName}
            #galleryEdit.js #upload`,
                        { notify: false },
                    );
                    continue;
                }

                // Фото (включая обратную совместимость с legacy video=true cover-only)
                currentErrorKind = 'photo';
                const origExt = pickImageExtension(file);
                if (!origExt) {
                    throw new Error('Unsupported file type');
                }
                if (Number(file.size) > MAX_PHOTO_UPLOAD_BYTES) {
                    throw new Error(
                        `Файл слишком большой. Максимум ${MAX_PHOTO_UPLOAD_MB} МБ`,
                    );
                }

                const photoMagic = await sniffPhotoMagicBytes(
                    file.path,
                    origExt,
                );
                if (!photoMagic.ok) {
                    throw new Error(
                        photoMagic.reason || 'Unsupported file type',
                    );
                }

                let baseName = makeNumericName(req);
                if (legacyVideoFlag) {
                    baseName = `video_${baseName}`;
                }

                const originalKey = `${ORIGINAL_ROOT}${folderPath}/${baseName}${origExt}`;
                const sourceKey = legacyVideoFlag
                    ? `${PROCESSING_SOURCE_ROOT}${folderPath}/${baseName}${origExt}`
                    : originalKey;
                statusKey = `processing/${folderPath}/${baseName}.json`;

                // Считаем быстрый отпечаток и EXIF сырого исходника ДО очистки GPS,
                // чтобы отпечаток совпадал с исходным файлом пользователя на клиенте.
                const photoFileSize = Number(file.size) || null;
                let photoContentHash = null;
                let photoExif = { takenAt: null, cameraModel: null };

                if (stripGpsOnUpload) {
                    // Семафор ограничивает число одновременных in-memory буферов RAW/JPEG,
                    // чтобы backend в лимите 384 МБ RAM не уходил в OOM при параллельных загрузках.
                    await runWithGpsStripSlot(async () => {
                        if (uploadSignal?.aborted) {
                            const abortErr = new Error('Upload aborted');
                            abortErr.name = 'AbortError';
                            throw abortErr;
                        }
                        const uploaded = await fs.readFile(file.path);
                        photoContentHash = await computeFastContentFingerprint(
                            uploaded,
                        ).catch(() => null);
                        photoExif = extractPhotoExifInfo(uploaded);
                        const stripResult = stripLocation(uploaded, {
                            inPlace: true,
                        });
                        if (
                            stripResult.unstrippedWarning ||
                            hasLocation(stripResult.buffer)
                        ) {
                            throw new Error(
                                'Failed to strip GPS location metadata from image',
                            );
                        }
                        uploadedSourceKey = sourceKey;
                        await putS3(stripResult.buffer, sourceKey, null, {
                            signal: uploadSignal,
                        });
                    }, uploadSignal);
                } else {
                    photoContentHash = await computeFastContentFingerprint(
                        file.path,
                    ).catch(() => null);
                    uploadedSourceKey = sourceKey;
                    await putFileS3(file.path, sourceKey, null, {
                        signal: uploadSignal,
                    });
                }

                if (uploadSignal?.aborted) {
                    const abortErr = new Error('Upload aborted');
                    abortErr.name = 'AbortError';
                    throw abortErr;
                }

                const queuedPayload = {
                    status: 'queued',
                    kind: 'photo',
                    stage: 'queued',
                    progress: 0,
                    queuedAt: new Date().toISOString(),
                    startedAt: null,
                    finishedAt: null,
                    error: null,
                };
                await writeProgress(statusKey, queuedPayload);
                uploadedStatusKey = statusKey;
                await putS3(
                    Buffer.from(JSON.stringify(queuedPayload)),
                    statusKey,
                    'application/json',
                    { signal: uploadSignal },
                );

                await publishJob({
                    jobType: 'photo-upload',
                    folderPath,
                    baseName,
                    sourceKey,
                    originalKey: legacyVideoFlag ? null : originalKey,
                    statusKey,
                    videoFlag: legacyVideoFlag,
                    stripGps: stripGpsOnUpload,
                    cleanupSource: legacyVideoFlag,
                    fileSize: photoFileSize,
                    contentHash: photoContentHash,
                    takenAt: photoExif.takenAt,
                    cameraModel: photoExif.cameraModel,
                    notifyFamily,
                    uploaderUserId,
                    uploaderName,
                });
                jobPublished = true;

                results.push({
                    index,
                    success: true,
                    kind: 'photo',
                    filename: baseName,
                    statusKey,
                    hasCustomCover: false,
                });

                recordAction(
                    req,
                    'Uploaded new file',
                    `${baseName}
            #galleryEdit.js #upload`,
                    { notify: false },
                );
            } catch (fileErr) {
                // Если публикация задачи не удалась или запрос оборвался — убираем сироты
                if (!jobPublished) {
                    if (uploadedSourceKey) {
                        await delS3(uploadedSourceKey).catch(() => {});
                    }
                    if (uploadedCoverKey) {
                        await delS3(uploadedCoverKey).catch(() => {});
                    }
                }

                if (uploadSignal?.aborted || fileErr?.name === 'AbortError') {
                    if (!jobPublished && uploadedStatusKey) {
                        await delS3(uploadedStatusKey).catch(() => {});
                    }
                    break;
                }

                logRedactedError('Upload file error:', fileErr);
                const safeError = sanitizeUploadErrorMessage(fileErr, {
                    kind: currentErrorKind,
                });
                if (statusKey) {
                    const errPayload = {
                        status: 'error',
                        kind: isActualVideo ? 'video' : 'photo',
                        stage: 'error',
                        progress: 0,
                        error: safeError,
                        finishedAt: new Date().toISOString(),
                    };
                    await writeProgress(statusKey, errPayload);
                    await putS3(
                        Buffer.from(JSON.stringify(errPayload)),
                        statusKey,
                        'application/json',
                    ).catch(() => {});
                }
                results.push({
                    index,
                    success: false,
                    kind: isActualVideo ? 'video' : 'photo',
                    error: safeError,
                    statusKey,
                });
            }
        }

        if (uploadSignal?.aborted || res.writableEnded) {
            return;
        }

        const uploadedCount = results.filter((r) => r.success).length;
        const allFilesRejected = uploadedCount === 0 && results.length > 0;
        recordAction(
            req,
            'Загрузка файлов',
            `${uploadedCount}/${files.length} → ${folderPath}`,
            {
                ...(allFilesRejected ? { outcome: 'fail' } : {}),
                meta: {
                    uploaded: uploadedCount,
                    total: files.length,
                    failed: results.length - uploadedCount,
                    folder: folderPath,
                },
            },
        );

        if (allFilesRejected) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: results[0]?.error || 'Не удалось загрузить файлы',
                payload: { files: results },
            });
        }

        return sendSuccess(res, {
            httpStatus: 200,
            status: 'success',
            message:
                uploadedCount < results.length
                    ? `Загружено ${uploadedCount} из ${results.length} файлов`
                    : 'Файлы загружены и поставлены в обработку',
            payload: {
                files: results,
            },
        });
    } catch (err) {
        if (uploadSignal?.aborted || err?.name === 'AbortError') {
            return;
        }
        logRedactedError('Upload route error:', err);
        if (!res.headersSent) {
            sendError(res, {
                httpStatus: 500,
                message: 'Не удалось загрузить файл',
            });
            recordAction(
                req,
                'Upload failed',
                `${safeErrorSummary(err)}
                #galleryEdit.js #upload #error`,
                { outcome: 'fail' },
            );
        }
    } finally {
        releaseVideoUploadSlot(req);
        await cleanupRequestUploadTemp(req);
    }
}

router.post(
    '/upload',
    uploadRateLimiter,
    preUploadGuard,
    uploadFields,
    (req, res) => handleMediaUploadRequest(req, res),
);

export function buildNarrowPrefixesForGroupBase(folderPath, groupBase) {
    const photoRoots = [
        `${PREVIEW_ROOT}${folderPath}/`,
        ...SCREEN_DIRS.map((dir) => `${dir}/${folderPath}/`),
        `${ORIGINAL_ROOT}${folderPath}/`,
    ];
    const videoRoots = [
        `${ORIGINAL_VIDEO_ROOT}${folderPath}/`,
        ...VIDEO_DIRS.map((dir) => `${dir}/${folderPath}/`),
    ];
    const prefixes = photoRoots.map((root) => `${root}${groupBase}.`);
    const isVideoBase =
        groupBase.startsWith('video_') ||
        Boolean(
            parseSoftDeleteBase(groupBase)?.originalBase?.startsWith('video_'),
        );
    if (isVideoBase) {
        const bareBase = groupBase.replace(/^video_/, '');
        for (const root of videoRoots) {
            prefixes.push(`${root}${bareBase}.`);
            if (bareBase !== groupBase) {
                prefixes.push(`${root}${groupBase}.`);
            }
        }
    }
    return prefixes;
}

export function resolveMoveUid(variant, jobId) {
    if (variant?.uid) {
        return variant.uid;
    }
    if (
        isMultipartEtag(variant?.hash) ||
        Number(variant?.size) > SINGLE_COPY_MAX_BYTES
    ) {
        return crypto
            .createHash('sha256')
            .update(`${jobId}:${variant?.key || ''}`)
            .digest('hex')
            .slice(0, 32);
    }
    return null;
}

router.post('/media-soft-delete', async (req, res) => {
    try {
        const body = req.body || {};
        const parsedFolderPath = parseCardPath(body.path || body.prefix || '');
        if (!parsedFolderPath) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message:
                    'Некорректный path. Используйте формат "year/category"',
            });
        }

        const folderPath = parsedFolderPath.path;
        const action = normalizeSoftDeleteAction(body.action);
        if (!action) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message:
                    'Некорректное действие. Используйте delete или restore',
            });
        }

        const rawPreviewKey = String(body.key || body.previewKey || '').trim();
        if (!rawPreviewKey || hasUnsafeKeyChars(rawPreviewKey)) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'Некорректный preview key',
            });
        }

        const previewKey = sanitizeS3Key(rawPreviewKey);
        const expectedPreviewPrefix = `${PREVIEW_ROOT}${folderPath}/`;
        if (!previewKey.startsWith(expectedPreviewPrefix)) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message:
                    'Ключ изображения должен относиться к текущей папке preview',
            });
        }

        const sourceGroupBase = parsePreviewBaseFromKey(previewKey, folderPath);
        if (!sourceGroupBase) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'Некорректный preview key',
            });
        }

        const sourceDeleteMeta = parseSoftDeleteBase(sourceGroupBase);
        if (action === SOFT_DELETE_ACTION_DELETE && sourceDeleteMeta) {
            return sendError(res, {
                httpStatus: 409,
                status: 'warning',
                message: 'Изображение уже помечено на удаление',
            });
        }
        if (action === SOFT_DELETE_ACTION_RESTORE && !sourceDeleteMeta) {
            return sendError(res, {
                httpStatus: 409,
                status: 'warning',
                message: 'Изображение не находится в статусе удаления',
            });
        }

        const activeCard = await getCardByPath(folderPath);
        if (!activeCard) {
            return sendError(res, {
                httpStatus: 404,
                status: 'warning',
                message: 'Альбом не найден',
            });
        }

        const busyFolders = await getFoldersWithActiveJobs(
            ACTIVE_FOLDER_CONFLICT_JOB_TYPES,
        );
        if (busyFolders.has(folderPath)) {
            return sendError(res, {
                httpStatus: 409,
                status: 'warning',
                message:
                    'Для этого альбома уже выполняется другая операция. Дождитесь завершения.',
            });
        }

        let targetGroupBase = sourceGroupBase;
        if (action === SOFT_DELETE_ACTION_DELETE) {
            targetGroupBase = buildSoftDeletedBase(sourceGroupBase, {
                retentionDays: SOFT_DELETE_RETENTION_DAYS,
            });
        } else if (sourceDeleteMeta) {
            targetGroupBase = sourceDeleteMeta.originalBase;
        }

        const sourcePrefixes = buildNarrowPrefixesForGroupBase(
            folderPath,
            sourceGroupBase,
        );

        const listed = await Promise.all(
            sourcePrefixes.map(async (prefix) => {
                const objects = await listAllObjectsForPrefix(prefix);
                return objects.filter((obj) =>
                    MEDIA_FILE_RE.test(String(obj?.Key || '')),
                );
            }),
        );

        const dedupedObjects = [];
        const seenObjKeys = new Set();
        for (const obj of listed.flat()) {
            const k = sanitizeS3Key(obj?.Key);
            if (!k || seenObjKeys.has(k)) {
                continue;
            }
            seenObjKeys.add(k);
            dedupedObjects.push(obj);
        }

        const jobId = makeSoftDeleteJobId();

        const sourceVariants = (
            await mapWithConcurrency(
                dedupedObjects,
                REORDER_S3_CONCURRENCY,
                async (obj) => {
                    const variant = extractVariantFromKey(obj?.Key, folderPath);
                    if (!variant || variant.groupBase !== sourceGroupBase) {
                        return null;
                    }

                    let hash = normalizeEtag(obj?.ETag);
                    let size = Number(obj?.Size) || 0;
                    let uid = null;
                    if (
                        !hash ||
                        isMultipartEtag(hash) ||
                        size > SINGLE_COPY_MAX_BYTES
                    ) {
                        const meta = await headObjectMeta(variant.key, {
                            silentNotFound: true,
                        });
                        if (meta?.exists !== false) {
                            hash = normalizeEtag(meta?.etag) || hash;
                            size = Number(meta?.size) || size;
                            uid = meta?.uid || null;
                        }
                    }
                    if (!hash) {
                        throw new Error(
                            `Не удалось получить hash для объекта ${variant.key}`,
                        );
                    }

                    return {
                        ...variant,
                        hash,
                        size,
                        uid,
                    };
                },
            )
        ).filter(Boolean);

        if (sourceVariants.length === 0) {
            return sendError(res, {
                httpStatus: 404,
                status: 'warning',
                message:
                    'Не удалось найти файлы изображения для переименования',
            });
        }

        const sourceKeySet = new Set(sourceVariants.map((item) => item.key));

        const listCandidateExistingKeys = async (candidateBase) => {
            const candidatePrefixes = buildNarrowPrefixesForGroupBase(
                folderPath,
                candidateBase,
            );
            const lists = await Promise.all(
                candidatePrefixes.map((prefix) =>
                    listAllObjectsForPrefix(prefix),
                ),
            );
            const set = new Set();
            for (const obj of lists.flat()) {
                const key = sanitizeS3Key(obj?.Key);
                if (key && MEDIA_FILE_RE.test(key)) {
                    set.add(key);
                }
            }
            return set;
        };

        const buildMovesForTarget = async (candidateBase) => {
            const existingKeySet =
                await listCandidateExistingKeys(candidateBase);
            const targetKeySet = new Set();
            const builtMoves = [];
            let collided = false;

            for (const variant of sourceVariants) {
                const targetKey = sanitizeS3Key(
                    buildTargetKeyForVariant(
                        variant,
                        folderPath,
                        candidateBase,
                    ),
                );
                if (!targetKey) {
                    continue;
                }
                if (targetKeySet.has(targetKey)) {
                    throw new Error(
                        `duplicate target key generated: ${targetKey}`,
                    );
                }
                targetKeySet.add(targetKey);

                if (
                    targetKey !== variant.key &&
                    !sourceKeySet.has(targetKey) &&
                    existingKeySet.has(targetKey)
                ) {
                    collided = true;
                    break;
                }

                builtMoves.push({
                    sourceKey: variant.key,
                    targetKey,
                    hash: variant.hash,
                    size: variant.size,
                    uid: resolveMoveUid(variant, jobId),
                });
            }

            return { collided, moves: builtMoves };
        };

        let restoredToNewIndex = false;
        let movePlan = await buildMovesForTarget(targetGroupBase);

        // Если при восстановлении исходный номер уже занят после reorder —
        // назначаем свежий монотонный номер вместо постоянного 409.
        if (movePlan.collided && action === SOFT_DELETE_ACTION_RESTORE) {
            const isVideo = targetGroupBase.startsWith('video_');
            const freshNum = makeNumericName(req);
            targetGroupBase = isVideo ? `video_${freshNum}` : freshNum;
            restoredToNewIndex = true;
            movePlan = await buildMovesForTarget(targetGroupBase);
        } else if (movePlan.collided && action === SOFT_DELETE_ACTION_DELETE) {
            // Если в тот же UTC-день после reorder уже удалялся файл с тем же номером —
            // дисамбигуируем имя в корзине свежим монотонным номером вместо 409.
            const isVideo = sourceGroupBase.startsWith('video_');
            const freshNum = makeNumericName(req);
            targetGroupBase = buildSoftDeletedBase(
                isVideo ? `video_${freshNum}` : freshNum,
                { retentionDays: SOFT_DELETE_RETENTION_DAYS },
            );
            movePlan = await buildMovesForTarget(targetGroupBase);
        }

        if (movePlan.collided) {
            return sendError(res, {
                httpStatus: 409,
                status: 'warning',
                message:
                    'Целевое имя уже занято. Обновите список и повторите действие.',
            });
        }

        const moves = movePlan.moves;

        if (moves.length === 0) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'Не найдено файлов для переименования',
            });
        }

        const queuedAt = new Date().toISOString();
        const deleteMeta =
            action === SOFT_DELETE_ACTION_DELETE
                ? parseSoftDeleteBase(targetGroupBase)
                : null;
        const previewMove = moves.find((m) =>
            String(m.targetKey || '').startsWith(PREVIEW_ROOT),
        );

        const publishRes = await publishFolderMutationJobSingleFlight({
            jobType: SOFT_DELETE_JOB_TYPE,
            action,
            jobId,
            queuedAt,
            folderPath,
            sourceGroupBase,
            targetGroupBase,
            moves,
        });
        if (!publishRes?.enqueued) {
            return sendError(res, {
                httpStatus: 409,
                status: 'warning',
                message:
                    'Для этого альбома уже выполняется другая операция. Дождитесь завершения.',
            });
        }

        const restoreMessage = restoredToNewIndex
            ? 'Удаление отменено. Исходный номер занят, файл восстановлен под новым номером.'
            : 'Удаление отменено. Возвращаем исходное имя.';

        sendSuccess(res, {
            httpStatus: 202,
            status: 'accepted',
            message:
                action === SOFT_DELETE_ACTION_DELETE
                    ? `Изображение помечено на удаление. Автоудаление через ${SOFT_DELETE_RETENTION_DAYS} дней.`
                    : restoreMessage,
            payload: {
                action,
                jobId,
                queuedAt,
                totalMoves: moves.length,
                targetPreviewKey: previewMove?.targetKey || null,
                restoredToNewIndex,
                restoredBase: restoredToNewIndex ? targetGroupBase : null,
                deleteDueAt: deleteMeta?.deleteAt?.toISOString() || null,
                deleteDueDateToken: deleteMeta?.deleteAtToken || null,
            },
        });
        logAction(
            req,
            'accepted media soft-delete action',
            `${action} ${folderPath} ${previewKey}
            #galleryEdit.js #media-soft-delete`,
        );
    } catch (err) {
        logRedactedError('media-soft-delete route error:', err);
        sendError(res, {
            httpStatus: 500,
            message: 'Не удалось отправить задачу удаления изображения',
        });
    }
});

router.get('/pending-deletions', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store');
        const parsedLimit = Number.parseInt(req.query.limit || '500', 10);
        const limit =
            Number.isInteger(parsedLimit) && parsedLimit > 0
                ? Math.min(parsedLimit, 1000)
                : 500;
        const continuationToken = String(
            req.query.continuationToken || '',
        ).trim();

        const rawItems = [];
        let nextToken = continuationToken || undefined;
        let isTruncated = false;

        for (
            let pageNum = 0;
            pageNum < MAX_PENDING_DELETE_S3_PAGES;
            pageNum += 1
        ) {
            const page = await listObjects(PREVIEW_ROOT, 1000, nextToken);
            const contents = Array.isArray(page?.Contents) ? page.Contents : [];
            const pendingOnPage = [];
            for (const obj of contents) {
                const key = sanitizeS3Key(obj?.Key);
                if (!key || key.endsWith('/')) {
                    continue;
                }
                const parsed = parsePendingDeletePreviewMeta(key);
                if (!parsed) {
                    continue;
                }
                pendingOnPage.push({ obj, key, parsed });
            }

            if (pendingOnPage.length > 0) {
                const signed = await mapWithConcurrency(
                    pendingOnPage,
                    PENDING_DELETE_S3_CONCURRENCY,
                    async ({ obj, key, parsed }) => {
                        const url = await getSignedUrlForKey(key, 60 * 5, {
                            skipHead: true,
                        });
                        return {
                            ...parsed,
                            url,
                            size: Number(obj?.Size) || 0,
                            lastModified: obj?.LastModified || null,
                        };
                    },
                );
                rawItems.push(...signed);
            }

            isTruncated = Boolean(page?.IsTruncated);
            nextToken = isTruncated
                ? page?.NextContinuationToken || null
                : null;
            if (!isTruncated || !nextToken || rawItems.length >= limit) {
                break;
            }
        }

        const items = rawItems.sort((a, b) => {
            const dueA = Date.parse(a.deleteDueAt || '');
            const dueB = Date.parse(b.deleteDueAt || '');
            if (
                Number.isFinite(dueA) &&
                Number.isFinite(dueB) &&
                dueA !== dueB
            ) {
                return dueA - dueB;
            }
            return String(a.key || '').localeCompare(String(b.key || ''));
        });

        sendSuccess(res, {
            message: 'Список фото под удалением загружен',
            payload: {
                items,
                isTruncated,
                nextContinuationToken: nextToken,
            },
        });
    } catch (err) {
        const errCode = String(err?.Code || err?.code || err?.name || '');
        if (
            errCode === 'InvalidArgument' ||
            err?.$metadata?.httpStatusCode === 400
        ) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'Некорректный continuationToken',
            });
        }
        logRedactedError('pending-deletions route error:', err);
        sendError(res, {
            httpStatus: 500,
            message: 'Не удалось загрузить список фото под удалением',
        });
    }
});

export async function enqueueGalleryReorderPlan({
    folderPath,
    requestedOrder,
    previewObjects,
    deps = {},
}) {
    const listAll = deps.listAllObjectsForPrefix || listAllObjectsForPrefix;
    const headMeta = deps.headObjectMeta || headObjectMeta;
    const putS3 = deps.uploadToS3 || uploadToS3;
    const delS3 = deps.deleteFromS3 || deleteFromS3;
    const publishSingleFlight =
        deps.publishFolderMutationJobSingleFlight ||
        (deps.publishPhotoJob
            ? async (payload) => {
                  await deps.publishPhotoJob(payload);
                  return { enqueued: true };
              }
            : publishFolderMutationJobSingleFlight);

    const otherPrefixes = [
        ...SCREEN_DIRS.map((dir) => `${dir}/${folderPath}/`),
        `${ORIGINAL_ROOT}${folderPath}/`,
        `${ORIGINAL_VIDEO_ROOT}${folderPath}/`,
        ...VIDEO_DIRS.map((dir) => `${dir}/${folderPath}/`),
    ];

    const otherLists = await Promise.all(
        otherPrefixes.map(async (prefix) => {
            const listed = await listAll(prefix);
            return listed.filter((obj) => isFileObject(obj, prefix));
        }),
    );

    const allVariantObjects = [...previewObjects, ...otherLists.flat()].filter(
        Boolean,
    );

    const preparedVariants = await mapWithConcurrency(
        allVariantObjects,
        REORDER_S3_CONCURRENCY,
        async (obj) => {
            const variant = extractVariantFromKey(obj?.Key, folderPath);
            if (!variant) {
                return null;
            }

            let hash = normalizeEtag(obj?.ETag);
            let size = Number(obj?.Size) || 0;
            let uid = null;
            if (
                !hash ||
                isMultipartEtag(hash) ||
                size > SINGLE_COPY_MAX_BYTES
            ) {
                const meta = await headMeta(variant.key, {
                    silentNotFound: true,
                });
                if (meta?.exists !== false) {
                    hash = normalizeEtag(meta?.etag) || hash;
                    size = Number(meta?.size) || size;
                    uid = meta?.uid || null;
                }
            }
            if (!hash) {
                throw new Error(
                    `Не удалось получить hash для объекта ${variant.key}`,
                );
            }

            return {
                ...variant,
                hash,
                size,
                uid,
            };
        },
    );

    const variantsByBase = new Map();
    const seenVariantKeys = new Set();
    const existingKeySet = new Set();
    for (const obj of allVariantObjects) {
        const key = sanitizeS3Key(obj?.Key);
        if (key) {
            existingKeySet.add(key);
        }
    }
    for (const entry of preparedVariants) {
        if (!entry || seenVariantKeys.has(entry.key)) {
            continue;
        }
        seenVariantKeys.add(entry.key);
        const list = variantsByBase.get(entry.groupBase) || [];
        list.push(entry);
        variantsByBase.set(entry.groupBase, list);
    }

    const jobId = makeReorderJobId();
    const plannedItems = [];
    const sourceKeySet = new Set();
    for (let idx = 0; idx < requestedOrder.length; idx += 1) {
        const sourcePreviewKey = requestedOrder[idx];
        const sourceBase = parsePreviewBaseFromKey(
            sourcePreviewKey,
            folderPath,
        );
        if (!sourceBase) {
            return {
                ok: false,
                httpStatus: 400,
                status: 'warning',
                message: `Некорректный preview key: ${sourcePreviewKey}`,
            };
        }

        const sourceVariants = variantsByBase.get(sourceBase) || [];
        if (sourceVariants.length === 0) {
            return {
                ok: false,
                httpStatus: 409,
                status: 'warning',
                message:
                    'Не удалось собрать копии файлов для сортировки. Обновите страницу и попробуйте снова.',
            };
        }

        for (const variant of sourceVariants) {
            sourceKeySet.add(variant.key);
        }

        const targetIndex = idx + 1;
        const targetBase = sourceBase.startsWith('video_')
            ? `video_${targetIndex}`
            : String(targetIndex);
        plannedItems.push({ sourceVariants, targetBase });
    }

    const moves = [];
    const targetKeySet = new Set();
    for (const { sourceVariants, targetBase } of plannedItems) {
        for (const variant of sourceVariants) {
            const targetKey = sanitizeS3Key(
                buildTargetKeyForVariant(variant, folderPath, targetBase),
            );
            if (!targetKey) {
                continue;
            }
            const collidesWithUnrelatedExisting =
                targetKey !== variant.key &&
                !sourceKeySet.has(targetKey) &&
                existingKeySet.has(targetKey);
            if (targetKeySet.has(targetKey) || collidesWithUnrelatedExisting) {
                return {
                    ok: false,
                    httpStatus: 409,
                    status: 'warning',
                    message:
                        'Обнаружен конфликт имён файлов в альбоме. Обновите страницу и попробуйте снова.',
                };
            }
            targetKeySet.add(targetKey);

            moves.push({
                sourceKey: variant.key,
                targetKey,
                hash: variant.hash,
                size: variant.size,
                uid: resolveMoveUid(variant, jobId),
            });
        }
    }

    if (moves.length === 0) {
        return {
            ok: false,
            httpStatus: 400,
            status: 'warning',
            message: 'Не найдено файлов для переименования',
        };
    }

    const queuedAt = new Date().toISOString();
    const statusKey = `${REORDER_STATUS_ROOT}${folderPath}/${jobId}.json`;

    try {
        await putS3(
            Buffer.from(
                JSON.stringify({
                    status: 'queued',
                    stage: 'queued',
                    queuedAt,
                    jobId,
                    folderPath,
                    totalItems: requestedOrder.length,
                    totalMoves: moves.length,
                }),
            ),
            statusKey,
            'application/json',
        );

        const publishRes = await publishSingleFlight({
            jobType: 'gallery-reorder',
            jobId,
            folderPath,
            statusKey,
            queuedAt,
            totalItems: requestedOrder.length,
            moves,
        });
        if (!publishRes?.enqueued) {
            await delS3(statusKey).catch(() => {});
            return {
                ok: false,
                httpStatus: 409,
                status: 'warning',
                message:
                    'Для этого альбома уже выполняется другая операция. Дождитесь завершения.',
            };
        }
    } catch (err) {
        await putS3(
            Buffer.from(
                JSON.stringify({
                    status: 'error',
                    stage: 'failed-to-queue',
                    error: 'Не удалось поставить задачу переименования в очередь',
                    at: new Date().toISOString(),
                }),
            ),
            statusKey,
            'application/json',
        ).catch((statusErr) => {
            logRedactedError(
                'Failed to write reorder queue error status:',
                statusErr,
            );
        });
        throw err;
    }

    return {
        ok: true,
        statusKey,
        jobId,
        totalItems: requestedOrder.length,
        totalMoves: moves.length,
    };
}

router.post('/reorder', async (req, res) => {
    try {
        const body = req.body || {};
        const parsedFolderPath = parseCardPath(body.path || body.prefix || '');
        if (!parsedFolderPath) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message:
                    'Некорректный path. Используйте формат "year/category"',
            });
        }

        const folderPath = parsedFolderPath.path;
        const rawOrder = Array.isArray(body.order) ? body.order : [];
        if (rawOrder.length === 0) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'Передайте порядок фотографий в поле order[]',
            });
        }

        const requestedOrder = rawOrder.map(parseOrderKeyEntry);
        if (requestedOrder.some((key) => !key)) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'Некорректные ключи в order[]',
            });
        }

        const requestedOrderSet = new Set(requestedOrder);
        if (requestedOrderSet.size !== requestedOrder.length) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'В order[] есть дубли',
            });
        }

        const activeCard = await getCardByPath(folderPath);
        if (!activeCard) {
            return sendError(res, {
                httpStatus: 404,
                status: 'warning',
                message: 'Альбом не найден',
            });
        }

        const busyFolders = await getFoldersWithActiveJobs(
            ACTIVE_FOLDER_CONFLICT_JOB_TYPES,
        );
        if (busyFolders.has(folderPath)) {
            return sendError(res, {
                httpStatus: 409,
                status: 'warning',
                message:
                    'Для этого альбома уже выполняется другая операция. Дождитесь завершения.',
            });
        }

        const previewPrefix = `${PREVIEW_ROOT}${folderPath}/`;
        const previewObjects = (
            await listAllObjectsForPrefix(previewPrefix)
        ).filter(
            (obj) =>
                isFileObject(obj, previewPrefix) &&
                !isSoftDeletedPreviewKey(obj?.Key, folderPath),
        );
        if (previewObjects.length === 0) {
            return sendError(res, {
                httpStatus: 404,
                status: 'warning',
                message: 'В папке нет фотографий для сортировки',
            });
        }

        previewObjects.sort(comparePreviewObjects);
        const existingPreviewKeys = previewObjects.map((obj) =>
            sanitizeS3Key(obj.Key),
        );
        const existingPreviewSet = new Set(existingPreviewKeys);

        if (requestedOrder.length !== existingPreviewKeys.length) {
            return sendError(res, {
                httpStatus: 409,
                status: 'warning',
                message:
                    'Порядок не совпадает с текущим составом галереи. Обновите страницу и попробуйте снова.',
            });
        }

        const expectedPreviewPrefix = `${PREVIEW_ROOT}${folderPath}/`;
        for (const key of requestedOrder) {
            if (!key.startsWith(expectedPreviewPrefix)) {
                return sendError(res, {
                    httpStatus: 400,
                    status: 'warning',
                    message: 'order[] содержит ключи из другой папки',
                });
            }
            if (!existingPreviewSet.has(key)) {
                return sendError(res, {
                    httpStatus: 409,
                    status: 'warning',
                    message:
                        'Список фотографий устарел. Обновите страницу и повторите действие.',
                });
            }
        }

        const plan = await enqueueGalleryReorderPlan({
            folderPath,
            requestedOrder,
            previewObjects,
        });
        if (!plan.ok) {
            return sendError(res, {
                httpStatus: plan.httpStatus,
                status: plan.status,
                message: plan.message,
            });
        }

        sendSuccess(res, {
            httpStatus: 202,
            status: 'accepted',
            message:
                'Перестановка принята в обработку. Идёт переименование и проверка hash.',
            payload: {
                statusKey: plan.statusKey,
                jobId: plan.jobId,
                totalItems: plan.totalItems,
                totalMoves: plan.totalMoves,
            },
        });
        logAction(
            req,
            'accepted gallery reorder',
            `${folderPath}
            #galleryEdit.js #reorder`,
        );
    } catch (err) {
        logRedactedError('reorder route error:', err);
        if (!res.headersSent) {
            sendError(res, {
                httpStatus: 500,
                message: 'Не удалось запустить перестановку фотографий',
            });
        }
    }
});

const ALLOWED_REORDER_JOB_FIELDS = [
    'status',
    'kind',
    'stage',
    'jobId',
    'folderPath',
    'queuedAt',
    'startedAt',
    'finishedAt',
    'updatedAt',
    'at',
    'totalItems',
    'totalMoves',
    'completedMoves',
    'processedMoves',
    'copiedToTemp',
    'copiedToTarget',
    'deletedSource',
    'deletedTemp',
    'progress',
];

function sanitizeReorderJobStatus(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return {};
    }
    const clean = {};
    for (const field of ALLOWED_REORDER_JOB_FIELDS) {
        if (raw[field] !== undefined) {
            const val = raw[field];
            if (
                val === null ||
                typeof val === 'string' ||
                typeof val === 'number' ||
                typeof val === 'boolean'
            ) {
                clean[field] = val;
            }
        }
    }
    if (raw.error) {
        clean.error = 'Ошибка переименования фотографий';
    }
    return clean;
}

router.get('/reorder-status', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store');
        const rawStatusKey = String(req.query.statusKey || '').trim();
        if (!isValidReorderStatusKey(rawStatusKey)) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'Некорректный statusKey',
            });
        }
        const statusKey = sanitizeS3Key(rawStatusKey);

        let payload = {};
        try {
            const raw = await getObjectBufferFromS3(statusKey, {
                maxBytes: MAX_STATUS_JSON_BYTES,
            });
            if (raw.length > 0) {
                payload = JSON.parse(raw.toString('utf8'));
            }
        } catch (err) {
            if (
                err?.code === 'NoSuchKey' ||
                err?.name === 'NoSuchKey' ||
                err?.$metadata?.httpStatusCode === 404
            ) {
                return sendError(res, {
                    httpStatus: 404,
                    status: 'warning',
                    message: 'Статус задачи не найден',
                });
            }
            throw err;
        }

        sendSuccess(res, {
            message: 'Статус задачи загружен',
            payload: {
                statusKey,
                job: sanitizeReorderJobStatus(payload),
            },
        });
    } catch (err) {
        logRedactedError('reorder-status route error:', err);
        sendError(res, {
            httpStatus: 500,
            message: 'Не удалось получить статус задачи',
        });
    }
});

export async function enqueueReconcileJob({
    rawPrefix,
    rawLimit = 0,
    deps = {},
}) {
    const getCard = deps.getCardByPath || getCardByPath;
    const getActive = deps.getActiveReconcileJob || getActiveReconcileJob;
    const publishSingleFlight =
        deps.publishReconcileJobSingleFlight || publishReconcileJobSingleFlight;
    const putS3 = deps.uploadToS3 || uploadToS3;
    const delS3 = deps.deleteFromS3 || deleteFromS3;

    const limitNum = Number(rawLimit ?? 0);
    const limit =
        Number.isFinite(limitNum) && limitNum > 0
            ? Math.min(Math.floor(limitNum), 1000)
            : 0;
    const parsedPrefix = parseCardPath(String(rawPrefix || '').trim());

    if (!parsedPrefix) {
        return {
            ok: false,
            httpStatus: 400,
            status: 'warning',
            message: 'Некорректный prefix. Используйте формат "year/category"',
            invalidPrefix: true,
        };
    }

    const prefix = parsedPrefix.path;
    const existingCard = await getCard(prefix);
    if (!existingCard) {
        return {
            ok: false,
            httpStatus: 404,
            status: 'warning',
            message: 'Карточка для указанного пути не найдена',
        };
    }

    const activeJob = await getActive();
    if (activeJob) {
        const activeFolder = activeJob.folder_path || prefix;
        return {
            ok: false,
            httpStatus: 409,
            status: 'warning',
            message: `Восстановление уже выполняется (${activeFolder}). Дождитесь завершения.`,
        };
    }

    const jobId = `${Date.now()}-${Math.floor(Math.random() * 100000)}`;
    const queuedAt = new Date().toISOString();
    const statusKey = `processing/reconcile/${prefix}/${jobId}.json`;

    await putS3(
        Buffer.from(
            JSON.stringify({
                status: 'queued',
                startedAt: queuedAt,
            }),
        ),
        statusKey,
        'application/json',
    );

    let publishRes;
    try {
        publishRes = await publishSingleFlight({
            jobType: 'gallery-reconcile',
            jobId,
            folderPath: prefix,
            limit,
            statusKey,
            queuedAt,
        });
    } catch (err) {
        await delS3(statusKey).catch(() => {});
        throw err;
    }

    if (!publishRes?.enqueued) {
        await delS3(statusKey).catch(() => {});
        const activeFolder = publishRes?.activeFolderPath || prefix;
        return {
            ok: false,
            httpStatus: 409,
            status: 'warning',
            message: `Восстановление уже выполняется (${activeFolder}). Дождитесь завершения.`,
        };
    }

    return {
        ok: true,
        httpStatus: 202,
        status: 'accepted',
        message: 'Задача на восстановление принята',
        payload: { statusKey, jobId },
    };
}

// --- Stage 2: Zero-Friction Upload, Album Management & Guest Share Links ---

export async function computeServerHealth(deps = {}) {
    const statfsFn = deps.statfs || fs.statfs;
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const countMultipart =
        deps.countActiveMultipartSessions || countActiveMultipartSessions;
    const inFlightVideoUploads =
        deps.activeVideoUploads !== undefined
            ? Number(deps.activeVideoUploads) || 0
            : activeVideoUploads;
    const maxVideoUploads =
        deps.maxConcurrentVideoUploads !== undefined
            ? Number(deps.maxConcurrentVideoUploads)
            : MAX_CONCURRENT_VIDEO_UPLOADS;

    let freeDiskGb = null;
    try {
        if (typeof statfsFn === 'function') {
            const stat = await statfsFn(os.tmpdir());
            const freeBytes = Number(stat?.bavail) * Number(stat?.bsize);
            if (Number.isFinite(freeBytes) && freeBytes >= 0) {
                freeDiskGb = Math.round((freeBytes / 1024 ** 3) * 10) / 10;
            }
        }
    } catch {
        freeDiskGb = null;
    }

    let activeJobs = 0;
    let queuedJobs = 0;
    try {
        const { rows } = await queryFn(
            `SELECT
                 count(*) FILTER (
                     WHERE locked_at IS NOT NULL
                       AND locked_at >= CURRENT_TIMESTAMP - make_interval(secs => $1)
                 )::int AS active_jobs,
                 count(*) FILTER (
                     WHERE locked_at IS NULL
                        OR locked_at < CURRENT_TIMESTAMP - make_interval(secs => $1)
                 )::int AS queued_jobs
             FROM public.jobs`,
            [JOB_LOCK_TIMEOUT_MS / 1000],
        );
        activeJobs = Number(rows?.[0]?.active_jobs) || 0;
        queuedJobs = Number(rows?.[0]?.queued_jobs) || 0;
    } catch (err) {
        if (err?.code !== '42P01') {
            activeJobs = 0;
            queuedJobs = 0;
        }
    }

    const activeMultipart = await countMultipart().catch(() => 0);
    const totalActiveVideoUploads =
        inFlightVideoUploads + (Number(activeMultipart) || 0);

    let status = 'idle';
    if (freeDiskGb !== null && freeDiskGb < LOW_DISK_THRESHOLD_GB) {
        status = 'low_disk';
    } else if (
        activeJobs > 0 ||
        queuedJobs > 0 ||
        totalActiveVideoUploads > 0
    ) {
        status = 'busy';
    }

    return {
        status,
        activeJobs,
        queuedJobs,
        activeVideoUploads: totalActiveVideoUploads,
        maxConcurrentVideoUploads: maxVideoUploads,
        freeDiskGb,
    };
}

// GET /api/gallery/server-health — только безопасные числа (без путей, хостов и ошибок)
router.get('/server-health', async (req, res) => {
    void req;
    res.set('Cache-Control', 'no-store');
    try {
        const health = await computeServerHealth();
        return res.json(health);
    } catch {
        return res.status(500).json({ error: 'Internal error' });
    }
});

export async function checkFolderDuplicates({
    rawPath,
    fingerprints,
    deps = {},
}) {
    const parsedFolder = parseCardPath(rawPath);
    if (!parsedFolder) {
        return {
            ok: false,
            httpStatus: 400,
            status: 'warning',
            message: 'Некорректный path. Используйте формат "year/category"',
        };
    }

    if (!Array.isArray(fingerprints)) {
        return {
            ok: false,
            httpStatus: 400,
            status: 'warning',
            message: 'Поле fingerprints должно быть массивом',
        };
    }

    if (fingerprints.length > MAX_DUPLICATE_FINGERPRINTS) {
        return {
            ok: false,
            httpStatus: 400,
            status: 'warning',
            message: `Максимум ${MAX_DUPLICATE_FINGERPRINTS} отпечатков за один запрос`,
        };
    }

    const normalized = [];
    for (const fp of fingerprints) {
        if (typeof fp !== 'string' || !isValidContentFingerprint(fp)) {
            return {
                ok: false,
                httpStatus: 400,
                status: 'warning',
                message: 'Некорректный формат отпечатка файла',
            };
        }
        normalized.push(fp.trim());
    }

    const loadCardByPath =
        deps.getCardByPath !== undefined
            ? deps.getCardByPath
            : deps.getFolderPreviews
              ? null
              : getCardByPath;
    if (loadCardByPath) {
        const activeCard = await loadCardByPath(parsedFolder.path);
        if (!activeCard) {
            return {
                ok: false,
                httpStatus: 404,
                status: 'warning',
                message: 'Альбом не найден',
            };
        }
    }

    if (normalized.length === 0) {
        return { ok: true, duplicates: [] };
    }

    const loadPreviews = deps.getFolderPreviews || getFolderPreviews;
    const matchHashes =
        deps.findMatchingContentHashes || findMatchingContentHashes;

    const folderPath = parsedFolder.path;
    const expectedPrefix = `${PREVIEW_ROOT}${folderPath}/`;
    const folderItems = await loadPreviews(folderPath);
    const activePreviewKeys = new Set();
    const activeEtags = new Set();

    for (const item of folderItems || []) {
        const key = sanitizeS3Key(item?.key);
        if (!key.startsWith(expectedPrefix)) {
            continue;
        }
        const { base } = splitFileName(key);
        if (!base || parseSoftDeleteBase(base)) {
            continue;
        }
        activePreviewKeys.add(key);
        const etag = normalizeEtag(item?.etag);
        if (etag) {
            activeEtags.add(etag);
        }
    }

    const duplicates = await matchHashes(normalized, activeEtags, {
        folderPath,
        activePreviewKeys,
    });
    return { ok: true, duplicates };
}

// POST /api/gallery/check-duplicates
router.post('/check-duplicates', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const body = req.body || {};
        const result = await checkFolderDuplicates({
            rawPath: body.path,
            fingerprints: body.fingerprints,
        });
        if (!result.ok) {
            return sendError(res, {
                httpStatus: result.httpStatus,
                status: result.status,
                message: result.message,
            });
        }
        return sendSuccess(res, {
            message: 'Проверка дублей выполнена',
            payload: { duplicates: result.duplicates },
        });
    } catch (err) {
        logRedactedError('check-duplicates route error:', err);
        return sendError(res, {
            httpStatus: 500,
            message: 'Не удалось проверить дубликаты',
        });
    }
});

export async function setAlbumCover({ rawPath, rawPreviewKey, deps = {} }) {
    const parsedFolder = parseCardPath(rawPath);
    if (!parsedFolder) {
        return {
            ok: false,
            httpStatus: 400,
            status: 'warning',
            message: 'Некорректный path. Используйте формат "year/category"',
        };
    }

    const rawKeyStr = String(rawPreviewKey ?? '').trim();
    if (!rawKeyStr || rawKeyStr.includes('..') || rawKeyStr.includes('\\')) {
        return {
            ok: false,
            httpStatus: 400,
            status: 'warning',
            message: 'Некорректный previewKey',
        };
    }

    const folderPath = parsedFolder.path;
    const previewKey = normalizePreviewInput(rawKeyStr);
    if (
        !previewKey ||
        !isValidCardPreviewKey(previewKey) ||
        !previewKey.startsWith(`${PREVIEW_ROOT}${folderPath}/`) ||
        !parsePreviewBaseFromKey(previewKey, folderPath)
    ) {
        return {
            ok: false,
            httpStatus: 400,
            status: 'warning',
            message: 'Обложка должна принадлежать выбранному альбому',
        };
    }

    if (isSoftDeletedPreviewKey(previewKey, folderPath)) {
        return {
            ok: false,
            httpStatus: 400,
            status: 'warning',
            message: 'Нельзя установить удалённый файл в качестве обложки',
        };
    }

    const getCard = deps.getCardByPath || getCardByPath;
    const loadPreviews = deps.getFolderPreviews || getFolderPreviews;
    const reloadPreviews = deps.refreshFolderPreviews || refreshFolderPreviews;
    const saveCover = deps.updateCardPreviewKey || updateCardPreviewKey;
    const invalidateCard =
        deps.invalidateCardExistsCache || invalidateCardExistsCache;

    const card = await getCard(folderPath);
    if (!card) {
        return {
            ok: false,
            httpStatus: 404,
            status: 'warning',
            message: 'Альбом не найден',
        };
    }

    let previews = await loadPreviews(folderPath);
    let matched = (previews || []).find(
        (item) => sanitizeS3Key(item?.key) === previewKey,
    );
    if (!matched && typeof reloadPreviews === 'function') {
        previews = await reloadPreviews(folderPath);
        matched = (previews || []).find(
            (item) => sanitizeS3Key(item?.key) === previewKey,
        );
    }

    if (!matched) {
        return {
            ok: false,
            httpStatus: 404,
            status: 'warning',
            message: 'Выбранное изображение не найдено в альбоме',
        };
    }

    const previewEtag = normalizeEtag(matched.etag);
    await saveCover(card.id, previewKey, previewEtag);
    await invalidateCard(folderPath);

    return { ok: true, folderPath, previewKey, previewEtag };
}

// POST /api/gallery/set-cover
router.post('/set-cover', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const body = req.body || {};
        const result = await setAlbumCover({
            rawPath: body.path,
            rawPreviewKey: body.previewKey,
        });
        if (!result.ok) {
            return sendError(res, {
                httpStatus: result.httpStatus,
                status: result.status,
                message: result.message,
            });
        }

        logAction(
            req,
            'Обновлена обложка альбома',
            `${result.folderPath} → ${result.previewKey}`,
            { meta: { folder: result.folderPath } },
        );
        return sendSuccess(res, {
            message: 'Обложка альбома обновлена',
            payload: { previewKey: result.previewKey },
        });
    } catch (err) {
        logRedactedError('set-cover route error:', err);
        return sendError(res, {
            httpStatus: 500,
            message: 'Не удалось обновить обложку альбома',
        });
    }
});

export function orderPreviewsByDate(
    previewObjects,
    metadataMap,
    direction = 'asc',
) {
    const dir = direction === 'desc' ? 'desc' : 'asc';
    const annotated = (previewObjects || []).map((obj, originalIndex) => {
        const key = sanitizeS3Key(obj?.Key ?? obj?.key);
        const etag = normalizeEtag(obj?.ETag ?? obj?.etag);
        const dim = metadataMap
            ? metadataMap.get(key) || (etag ? metadataMap.get(etag) : null)
            : null;
        const parsedMs = dim?.takenAt ? Date.parse(dim.takenAt) : NaN;
        return {
            obj,
            key,
            etag,
            originalIndex,
            takenAtMs: Number.isFinite(parsedMs) ? parsedMs : null,
        };
    });

    const sorted = annotated.slice().sort((a, b) => {
        const aHas = a.takenAtMs !== null;
        const bHas = b.takenAtMs !== null;
        if (aHas && !bHas) {
            return -1;
        }
        if (!aHas && bHas) {
            return 1;
        }
        if (aHas && bHas && a.takenAtMs !== b.takenAtMs) {
            return dir === 'desc'
                ? b.takenAtMs - a.takenAtMs
                : a.takenAtMs - b.takenAtMs;
        }
        return a.originalIndex - b.originalIndex;
    });

    const orderedKeys = sorted.map((entry) => entry.key);
    const changed = sorted.some(
        (entry, idx) => entry.key !== annotated[idx].key,
    );
    return { orderedKeys, changed };
}

export async function sortFolderByDate({
    rawPath,
    rawDirection = 'asc',
    deps = {},
}) {
    const parsedFolder = parseCardPath(rawPath);
    if (!parsedFolder) {
        return {
            ok: false,
            httpStatus: 400,
            status: 'warning',
            message: 'Некорректный path. Используйте формат "year/category"',
        };
    }

    const dirRaw =
        rawDirection === undefined ||
        rawDirection === null ||
        String(rawDirection).trim() === ''
            ? 'asc'
            : String(rawDirection).trim().toLowerCase();
    if (dirRaw !== 'asc' && dirRaw !== 'desc') {
        return {
            ok: false,
            httpStatus: 400,
            status: 'warning',
            message: 'direction должен быть asc или desc',
        };
    }

    const getCard = deps.getCardByPath || getCardByPath;
    const getBusyFolders =
        deps.getFoldersWithActiveJobs ||
        (deps.publishPhotoJob
            ? async () => new Set()
            : getFoldersWithActiveJobs);
    const listAll = deps.listAllObjectsForPrefix || listAllObjectsForPrefix;

    const folderPath = parsedFolder.path;
    const card = await getCard(folderPath);
    if (!card) {
        return {
            ok: false,
            httpStatus: 404,
            status: 'warning',
            message: 'Альбом не найден',
        };
    }

    const busyFolders = await getBusyFolders(ACTIVE_FOLDER_CONFLICT_JOB_TYPES);
    if (busyFolders.has(folderPath)) {
        return {
            ok: false,
            httpStatus: 409,
            status: 'warning',
            message:
                'Для этого альбома уже выполняется другая операция. Дождитесь завершения.',
        };
    }

    const previewPrefix = `${PREVIEW_ROOT}${folderPath}/`;
    const previewObjects = (await listAll(previewPrefix)).filter(
        (obj) =>
            isFileObject(obj, previewPrefix) &&
            !isSoftDeletedPreviewKey(obj?.Key, folderPath),
    );
    if (previewObjects.length <= 1) {
        return { ok: true, changed: false, folderPath };
    }

    previewObjects.sort(comparePreviewObjects);
    let metadataMap;
    if (deps.getMediaMetadataForPreviews) {
        metadataMap = await deps.getMediaMetadataForPreviews(
            previewObjects.map((obj) => ({
                key: sanitizeS3Key(obj?.Key),
                etag: normalizeEtag(obj?.ETag),
            })),
        );
    } else if (deps.getDimensionsByEtags) {
        const etags = previewObjects
            .map((obj) => normalizeEtag(obj?.ETag))
            .filter(Boolean);
        metadataMap = await deps.getDimensionsByEtags(etags);
    } else {
        metadataMap = await getMediaMetadataForPreviews(
            previewObjects.map((obj) => ({
                key: sanitizeS3Key(obj?.Key),
                etag: normalizeEtag(obj?.ETag),
            })),
        );
    }

    const { orderedKeys, changed } = orderPreviewsByDate(
        previewObjects,
        metadataMap,
        dirRaw,
    );
    if (!changed) {
        return { ok: true, changed: false, folderPath };
    }

    const plan = await enqueueGalleryReorderPlan({
        folderPath,
        requestedOrder: orderedKeys,
        previewObjects,
        deps,
    });
    if (!plan.ok) {
        return plan;
    }

    return {
        ok: true,
        changed: true,
        folderPath,
        statusKey: plan.statusKey,
        jobId: plan.jobId,
        totalItems: plan.totalItems,
        totalMoves: plan.totalMoves,
    };
}

// POST /api/gallery/sort-by-date
router.post('/sort-by-date', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const body = req.body || {};
        const result = await sortFolderByDate({
            rawPath: body.path || body.prefix || '',
            rawDirection: body.direction,
        });
        if (!result.ok) {
            return sendError(res, {
                httpStatus: result.httpStatus,
                status: result.status,
                message: result.message,
            });
        }

        if (!result.changed) {
            return sendSuccess(res, {
                httpStatus: 200,
                status: 'success',
                message: 'Порядок уже соответствует дате съёмки',
                payload: { changed: false },
            });
        }

        logAction(
            req,
            'Сортировка по дате съёмки',
            `${result.folderPath} (${body.direction || 'asc'})`,
            { meta: { folder: result.folderPath } },
        );
        return sendSuccess(res, {
            httpStatus: 202,
            status: 'success',
            message: 'Сортировка по дате съёмки запущена',
            payload: {
                changed: true,
                statusKey: result.statusKey,
                jobId: result.jobId,
                totalItems: result.totalItems,
                totalMoves: result.totalMoves,
            },
        });
    } catch (err) {
        logRedactedError('sort-by-date route error:', err);
        return sendError(res, {
            httpStatus: 500,
            message: 'Не удалось отсортировать альбом по дате съёмки',
        });
    }
});

export async function enqueueBatchSoftDelete({
    rawPath,
    keys,
    rawAction,
    req = null,
    deps = {},
}) {
    const parsedFolder = parseCardPath(rawPath);
    if (!parsedFolder) {
        return {
            ok: false,
            httpStatus: 400,
            status: 'warning',
            message: 'Некорректный path. Используйте формат "year/category"',
        };
    }

    const action = normalizeSoftDeleteAction(rawAction);
    if (!action) {
        return {
            ok: false,
            httpStatus: 400,
            status: 'warning',
            message: 'Некорректное действие. Используйте delete или restore',
        };
    }

    if (
        !Array.isArray(keys) ||
        keys.length === 0 ||
        keys.length > MAX_BATCH_SOFT_DELETE_KEYS
    ) {
        return {
            ok: false,
            httpStatus: 400,
            status: 'warning',
            message: `Передайте от 1 до ${MAX_BATCH_SOFT_DELETE_KEYS} ключей в поле keys[]`,
        };
    }

    const folderPath = parsedFolder.path;
    const expectedPreviewPrefix = `${PREVIEW_ROOT}${folderPath}/`;
    const uniqueBases = [];
    const seenBases = new Set();

    for (const rawKey of keys) {
        if (typeof rawKey !== 'string') {
            return {
                ok: false,
                httpStatus: 400,
                status: 'warning',
                message: 'Некорректный элемент в keys[]',
            };
        }
        const trimmed = rawKey.trim();
        if (
            !trimmed ||
            hasUnsafeKeyChars(trimmed) ||
            !trimmed.startsWith(expectedPreviewPrefix)
        ) {
            return {
                ok: false,
                httpStatus: 400,
                status: 'warning',
                message: 'Все ключи должны относиться к текущей папке preview',
            };
        }
        const sourceBase = parsePreviewBaseFromKey(trimmed, folderPath);
        if (!sourceBase) {
            return {
                ok: false,
                httpStatus: 400,
                status: 'warning',
                message: 'Некорректный preview key',
            };
        }

        const deleteMeta = parseSoftDeleteBase(sourceBase);
        if (action === SOFT_DELETE_ACTION_DELETE && deleteMeta) {
            return {
                ok: false,
                httpStatus: 409,
                status: 'warning',
                message: 'Некоторые файлы уже помечены на удаление',
            };
        }
        if (action === SOFT_DELETE_ACTION_RESTORE && !deleteMeta) {
            return {
                ok: false,
                httpStatus: 409,
                status: 'warning',
                message: 'Некоторые файлы не находятся в статусе удаления',
            };
        }

        if (!seenBases.has(sourceBase)) {
            seenBases.add(sourceBase);
            uniqueBases.push({ sourceBase, deleteMeta });
        }
    }

    const getCard = deps.getCardByPath || getCardByPath;
    const getBusyFolders =
        deps.getFoldersWithActiveJobs ||
        (deps.publishPhotoJob
            ? async () => new Set()
            : getFoldersWithActiveJobs);
    const listAll = deps.listAllObjectsForPrefix || listAllObjectsForPrefix;
    const headMeta = deps.headObjectMeta || headObjectMeta;
    const publishSingleFlight =
        deps.publishFolderMutationJobSingleFlight ||
        (deps.publishPhotoJob
            ? async (payload) => {
                  await deps.publishPhotoJob(payload);
                  return { enqueued: true };
              }
            : publishFolderMutationJobSingleFlight);

    const card = await getCard(folderPath);
    if (!card) {
        return {
            ok: false,
            httpStatus: 404,
            status: 'warning',
            message: 'Альбом не найден',
        };
    }

    const busyFolders = await getBusyFolders(ACTIVE_FOLDER_CONFLICT_JOB_TYPES);
    if (busyFolders.has(folderPath)) {
        return {
            ok: false,
            httpStatus: 409,
            status: 'warning',
            message:
                'Для этого альбома уже выполняется другая операция. Дождитесь завершения.',
        };
    }

    const prefixes = [
        `${PREVIEW_ROOT}${folderPath}/`,
        ...SCREEN_DIRS.map((dir) => `${dir}/${folderPath}/`),
        `${ORIGINAL_ROOT}${folderPath}/`,
        `${ORIGINAL_VIDEO_ROOT}${folderPath}/`,
        ...VIDEO_DIRS.map((dir) => `${dir}/${folderPath}/`),
    ];

    const listed = await Promise.all(
        prefixes.map(async (prefix) => {
            const objects = await listAll(prefix);
            return objects.filter((obj) => isFileObject(obj, prefix));
        }),
    );

    const allObjects = listed.flat().filter(Boolean);
    const existingKeySet = new Set(
        allObjects.map((obj) => sanitizeS3Key(obj?.Key)),
    );

    const requestedBaseSet = new Set(
        uniqueBases.map((item) => item.sourceBase),
    );
    const variantsByBase = new Map();

    const matchedVariants = (
        await mapWithConcurrency(
            allObjects,
            REORDER_S3_CONCURRENCY,
            async (obj) => {
                const variant = extractVariantFromKey(obj?.Key, folderPath);
                if (!variant || !requestedBaseSet.has(variant.groupBase)) {
                    return null;
                }

                let hash = normalizeEtag(obj?.ETag);
                let size = Number(obj?.Size) || 0;
                let uid = null;
                if (
                    !hash ||
                    isMultipartEtag(hash) ||
                    size > SINGLE_COPY_MAX_BYTES
                ) {
                    const meta = await headMeta(variant.key, {
                        silentNotFound: true,
                    });
                    if (meta?.exists !== false) {
                        hash = normalizeEtag(meta?.etag) || hash;
                        size = Number(meta?.size) || size;
                        uid = meta?.uid || null;
                    }
                }
                if (!hash) {
                    throw new Error(
                        `Не удалось получить hash для объекта ${variant.key}`,
                    );
                }

                return { ...variant, hash, size, uid };
            },
        )
    ).filter(Boolean);

    for (const variant of matchedVariants) {
        const list = variantsByBase.get(variant.groupBase) || [];
        list.push(variant);
        variantsByBase.set(variant.groupBase, list);
    }

    const allSourceKeys = new Set(matchedVariants.map((item) => item.key));
    const plannedTargetKeys = new Set();
    const moves = [];
    const targetPreviewKeys = [];
    const jobId = makeSoftDeleteJobId();
    let matchedItemsCount = 0;
    let deleteDueAt = null;
    let firstSourceBase = null;
    let firstTargetBase = null;

    for (const { sourceBase, deleteMeta } of uniqueBases) {
        const sourceVariants = variantsByBase.get(sourceBase) || [];
        if (sourceVariants.length === 0) {
            continue;
        }

        let targetBase =
            action === SOFT_DELETE_ACTION_DELETE
                ? buildSoftDeletedBase(sourceBase, {
                      retentionDays: SOFT_DELETE_RETENTION_DAYS,
                  })
                : deleteMeta.originalBase;

        const planMovesForBase = (candidateBase) => {
            const localTargets = new Set();
            const built = [];
            for (const variant of sourceVariants) {
                const targetKey = sanitizeS3Key(
                    buildTargetKeyForVariant(
                        variant,
                        folderPath,
                        candidateBase,
                    ),
                );
                if (!targetKey) {
                    continue;
                }
                if (localTargets.has(targetKey)) {
                    throw new Error(
                        `duplicate target key generated: ${targetKey}`,
                    );
                }
                localTargets.add(targetKey);

                const collidesExisting =
                    targetKey !== variant.key &&
                    !allSourceKeys.has(targetKey) &&
                    existingKeySet.has(targetKey);
                if (collidesExisting || plannedTargetKeys.has(targetKey)) {
                    return { collided: true, built: [] };
                }

                built.push({
                    type: variant.type,
                    sourceKey: variant.key,
                    targetKey,
                    hash: variant.hash,
                    size: variant.size,
                    uid: resolveMoveUid(variant, jobId),
                });
            }
            return { collided: false, built };
        };

        let plan = planMovesForBase(targetBase);
        if (plan.collided && action === SOFT_DELETE_ACTION_RESTORE) {
            const isVideo = targetBase.startsWith('video_');
            const freshNum = makeNumericName(req);
            targetBase = isVideo ? `video_${freshNum}` : freshNum;
            plan = planMovesForBase(targetBase);
        } else if (plan.collided && action === SOFT_DELETE_ACTION_DELETE) {
            const isVideo = sourceBase.startsWith('video_');
            const freshNum = makeNumericName(req);
            targetBase = buildSoftDeletedBase(
                isVideo ? `video_${freshNum}` : freshNum,
                { retentionDays: SOFT_DELETE_RETENTION_DAYS },
            );
            plan = planMovesForBase(targetBase);
        }

        if (plan.collided) {
            return {
                ok: false,
                httpStatus: 409,
                status: 'warning',
                message:
                    'Целевое имя уже занято. Обновите список и повторите действие.',
            };
        }

        for (const move of plan.built) {
            plannedTargetKeys.add(move.targetKey);
            if (move.type === 'preview') {
                targetPreviewKeys.push(move.targetKey);
            }
            moves.push({
                sourceKey: move.sourceKey,
                targetKey: move.targetKey,
                hash: move.hash,
                size: move.size,
                uid: move.uid,
            });
        }

        if (!firstSourceBase) {
            firstSourceBase = sourceBase;
            firstTargetBase = targetBase;
        }
        if (action === SOFT_DELETE_ACTION_DELETE && !deleteDueAt) {
            const targetMeta = parseSoftDeleteBase(targetBase);
            deleteDueAt = targetMeta?.deleteAt?.toISOString() || null;
        }
        matchedItemsCount += 1;
    }

    if (matchedItemsCount === 0 || moves.length === 0) {
        return {
            ok: false,
            httpStatus: 404,
            status: 'warning',
            message: 'Не удалось найти выбранные файлы в альбоме',
        };
    }

    const queuedAt = new Date().toISOString();

    const publishRes = await publishSingleFlight({
        jobType: SOFT_DELETE_JOB_TYPE,
        action,
        jobId,
        queuedAt,
        folderPath,
        sourceGroupBase: firstSourceBase,
        targetGroupBase: firstTargetBase,
        moves,
    });
    if (!publishRes?.enqueued) {
        return {
            ok: false,
            httpStatus: 409,
            status: 'warning',
            message:
                'Для этого альбома уже выполняется другая операция. Дождитесь завершения.',
        };
    }

    return {
        ok: true,
        folderPath,
        action,
        count: matchedItemsCount,
        deleteDueAt,
        jobId,
        queuedAt,
        totalMoves: moves.length,
        targetPreviewKeys,
    };
}

// POST /api/gallery/batch-soft-delete
router.post('/batch-soft-delete', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const body = req.body || {};
        const result = await enqueueBatchSoftDelete({
            rawPath: body.path || body.prefix || '',
            keys: body.keys,
            rawAction: body.action,
            req,
        });
        if (!result.ok) {
            return sendError(res, {
                httpStatus: result.httpStatus,
                status: result.status,
                message: result.message,
            });
        }

        logAction(
            req,
            'Пакетное изменение корзины',
            `${result.action} ${result.count} шт. в ${result.folderPath}`,
            { meta: { folder: result.folderPath, count: result.count } },
        );
        return sendSuccess(res, {
            httpStatus: 202,
            status: 'success',
            message:
                result.action === SOFT_DELETE_ACTION_DELETE
                    ? `Перемещено в корзину: ${result.count}`
                    : `Восстановлено из корзины: ${result.count}`,
            payload: {
                count: result.count,
                deleteDueAt: result.deleteDueAt,
                jobId: result.jobId,
                totalMoves: result.totalMoves,
                targetPreviewKeys: result.targetPreviewKeys,
            },
        });
    } catch (err) {
        logRedactedError('batch-soft-delete route error:', err);
        return sendError(res, {
            httpStatus: 500,
            message: 'Не удалось выполнить пакетное действие',
        });
    }
});

// GET /api/gallery/shares?path=...
router.get('/shares', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const parsedFolder = parseCardPath(req.query.path);
        if (!parsedFolder) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message:
                    'Некорректный path. Используйте формат "year/category"',
            });
        }

        const shares = await listActiveShareLinks(parsedFolder.path);
        return sendSuccess(res, {
            message: 'Гостевые ссылки загружены',
            payload: { shares },
        });
    } catch (err) {
        logRedactedError('list shares error:', err);
        return sendError(res, {
            httpStatus: 500,
            message: 'Не удалось загрузить гостевые ссылки',
        });
    }
});

// POST /api/gallery/shares
router.post('/shares', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const body = req.body || {};
        const parsedFolder = parseCardPath(body.path);
        if (!parsedFolder) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message:
                    'Некорректный path. Используйте формат "year/category"',
            });
        }

        const rawTtl = body.ttlHours;
        const ttlHours =
            typeof rawTtl === 'number'
                ? rawTtl
                : typeof rawTtl === 'string' && /^\d+$/.test(rawTtl.trim())
                  ? Number(rawTtl.trim())
                  : NaN;
        if (
            !Number.isInteger(ttlHours) ||
            ttlHours < SHARE_MIN_TTL_HOURS ||
            ttlHours > SHARE_MAX_TTL_HOURS
        ) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: `ttlHours должен быть целым числом от ${SHARE_MIN_TTL_HOURS} до ${SHARE_MAX_TTL_HOURS}`,
            });
        }

        if (
            body.allowDownload !== undefined &&
            typeof body.allowDownload !== 'boolean'
        ) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'allowDownload должен быть true или false',
            });
        }

        if (
            body.label !== undefined &&
            body.label !== null &&
            typeof body.label !== 'string'
        ) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'label должен быть строкой',
            });
        }

        const card = await getCardByPath(parsedFolder.path);
        if (!card) {
            return sendError(res, {
                httpStatus: 404,
                status: 'warning',
                message: 'Альбом не найден',
            });
        }

        const createdBy = String(
            req.session?.user?.username || req.session?.user?.id || 'unknown',
        );
        const { share, token } = await createShareLink({
            folderPath: parsedFolder.path,
            createdBy,
            createdByUserId: req.session?.user?.id ?? null,
            ttlHours,
            label: body.label ?? null,
            allowDownload: Boolean(body.allowDownload),
        });

        // Токен НИКОГДА не пишется в журнал или Telegram!
        logAction(
            req,
            'Создана гостевая ссылка',
            `${parsedFolder.path} (${ttlHours}ч, download=${share.allowDownload})`,
            {
                category: 'admin',
                meta: {
                    folder: parsedFolder.path,
                    shareId: share.id,
                    ttlHours,
                    allowDownload: share.allowDownload,
                },
            },
        );

        return sendSuccess(res, {
            httpStatus: 201,
            status: 'success',
            message: 'Гостевая ссылка создана',
            payload: {
                share: {
                    id: share.id,
                    label: share.label,
                    allowDownload: share.allowDownload,
                    expiresAt: share.expiresAt,
                    createdAt: share.createdAt,
                    viewsCount: share.viewsCount,
                },
                token,
                sharePath: `/share/${token}`,
            },
        });
    } catch (err) {
        logRedactedError('create share error:', err);
        return sendError(res, {
            httpStatus: 500,
            message: 'Не удалось создать гостевую ссылку',
        });
    }
});

// DELETE /api/gallery/shares/:id
router.delete('/shares/:id', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const id = String(req.params.id || '').trim();
        if (!isValidShareId(id)) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'Некорректный id ссылки',
            });
        }

        const isAdmin =
            String(req.session?.user?.role || '')
                .trim()
                .toLowerCase() === 'admin';
        const revoked = await revokeShareLink(
            id,
            {},
            {
                requesterUserId: req.session?.user?.id ?? null,
                isAdmin,
            },
        );
        if (!revoked) {
            return sendError(res, {
                httpStatus: 404,
                status: 'warning',
                message: 'Гостевая ссылка не найдена',
            });
        }

        logAction(
            req,
            'Отозвана гостевая ссылка',
            `${revoked.folderPath} (${revoked.id})`,
            { category: 'admin', meta: { folder: revoked.folderPath } },
        );

        return sendSuccess(res, {
            message: 'Гостевая ссылка отозвана',
            payload: { id: revoked.id },
        });
    } catch (err) {
        logRedactedError('revoke share error:', err);
        return sendError(res, {
            httpStatus: 500,
            message: 'Не удалось отозвать гостевую ссылку',
        });
    }
});

// POST /api/gallery/reconcile — ставит задачу gallery-reconcile в очередь public.jobs
// (выполняется последовательно в photo-worker, без гонок с reorder/soft-delete и риска OOM в backend).
// Строго только для администратора (requireAdmin).
router.post('/reconcile', requireAdmin, async (req, res) => {
    try {
        const result = await enqueueReconcileJob({
            rawPrefix: req.body?.prefix || req.query.prefix || '',
            rawLimit: req.body?.limit ?? req.query.limit ?? 0,
        });

        if (!result.ok) {
            if (result.invalidPrefix) {
                logAction(
                    req,
                    'Prefix required',
                    '#galleryEdit.js #reconcile #error',
                );
            }
            return sendError(res, {
                httpStatus: result.httpStatus,
                status: result.status,
                message: result.message,
            });
        }

        sendSuccess(res, {
            httpStatus: result.httpStatus,
            status: result.status,
            message: result.message,
            payload: result.payload,
        });
        logAction(
            req,
            'accepted',
            `${result.payload.statusKey}
            #galleryEdit.js #reconcile`,
        );
    } catch (err) {
        logRedactedError('reconcile route error:', err);
        if (!res.headersSent) {
            sendError(res, {
                httpStatus: 500,
                message: 'Внутренняя ошибка',
            });
        }
    }
});

// GET /api/gallery/upload-tokens — активные персональные upload-токены текущего пользователя
router.get('/upload-tokens', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const tokens = await listActiveUploadTokensForUser(req.session.user.id);
        return sendSuccess(res, {
            message: 'Токены загрузки получены',
            payload: { tokens },
        });
    } catch (err) {
        logRedactedError('list upload tokens error:', err);
        return sendError(res, {
            httpStatus: 500,
            message: 'Не удалось загрузить токены загрузки',
        });
    }
});

// POST /api/gallery/upload-tokens — создать персональный upload-токен для iPhone / Apple Shortcuts
router.post('/upload-tokens', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const body = req.body || {};
        if (
            body.label !== undefined &&
            body.label !== null &&
            typeof body.label !== 'string'
        ) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'label должен быть строкой',
            });
        }

        let expiresInDays = DEFAULT_UPLOAD_TOKEN_EXPIRY_DAYS;
        if (
            body.expiresInDays !== undefined &&
            body.expiresInDays !== null &&
            String(body.expiresInDays).trim() !== ''
        ) {
            const rawDays =
                typeof body.expiresInDays === 'number'
                    ? body.expiresInDays
                    : typeof body.expiresInDays === 'string' &&
                        /^\d+$/.test(body.expiresInDays.trim())
                      ? Number(body.expiresInDays.trim())
                      : NaN;
            if (
                !Number.isInteger(rawDays) ||
                rawDays < 1 ||
                rawDays > MAX_UPLOAD_TOKEN_EXPIRY_DAYS
            ) {
                return sendError(res, {
                    httpStatus: 400,
                    status: 'warning',
                    message: `expiresInDays должен быть целым числом от 1 до ${MAX_UPLOAD_TOKEN_EXPIRY_DAYS}`,
                });
            }
            expiresInDays = rawDays;
        }

        const { token, item } = await createUploadToken({
            userId: req.session.user.id,
            label: body.label,
            expiresInDays,
        });

        // Сырой токен НИКОГДА не пишется в журнал или Telegram!
        logAction(req, 'Создан токен загрузки', `${item.label} (${item.id})`, {
            category: 'admin',
            meta: { tokenId: item.id },
        });

        return sendSuccess(res, {
            httpStatus: 201,
            status: 'success',
            message: 'Токен загрузки создан',
            payload: { token, item },
        });
    } catch (err) {
        if (err instanceof UploadTokenLimitError) {
            return sendError(res, {
                httpStatus: err.httpStatus || 409,
                status: 'warning',
                message: err.message,
            });
        }
        logRedactedError('create upload token error:', err);
        return sendError(res, {
            httpStatus: 500,
            message: 'Не удалось создать токен загрузки',
        });
    }
});

// DELETE /api/gallery/upload-tokens/:id — отозвать токен (свой или любой для admin)
router.delete('/upload-tokens/:id', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const id = String(req.params.id || '').trim();
        if (!isValidUploadTokenId(id)) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'Некорректный id токена',
            });
        }

        const isAdmin =
            String(req.session?.user?.role || '')
                .trim()
                .toLowerCase() === 'admin';
        const revoked = await revokeUploadToken({
            id,
            requesterUserId: req.session.user.id,
            isAdmin,
        });
        if (!revoked) {
            return sendError(res, {
                httpStatus: 404,
                status: 'warning',
                message: 'Токен загрузки не найден',
            });
        }

        logAction(
            req,
            'Отозван токен загрузки',
            `${revoked.label} (${revoked.id})`,
            {
                category: 'admin',
                meta: { tokenId: revoked.id },
            },
        );

        return sendSuccess(res, {
            message: 'Токен загрузки отозван',
            payload: { revoked: true, id: revoked.id },
        });
    } catch (err) {
        logRedactedError('revoke upload token error:', err);
        return sendError(res, {
            httpStatus: 500,
            message: 'Не удалось отозвать токен загрузки',
        });
    }
});

export function handleUploadError(err, req, res, next) {
    releaseVideoUploadSlot(req);
    void cleanupRequestUploadTemp(req, { scheduleRetry: true });
    if (err?.name === 'AbortError') {
        if (
            !res?.headersSent &&
            !res?.writableEnded &&
            typeof res?.end === 'function'
        ) {
            if (typeof res.status === 'function') {
                res.status(499);
            }
            res.end();
        }
        return undefined;
    }
    if (err instanceof DiskSpaceLimitError) {
        return sendError(res, {
            httpStatus: 507,
            status: 'error',
            message: err.message,
        });
    }
    if (err instanceof VideoConcurrencyLimitError) {
        return sendError(res, {
            httpStatus: 429,
            status: 'warning',
            message: err.message,
        });
    }
    if (err instanceof MagicBytesValidationError) {
        return sendError(res, {
            httpStatus: 400,
            status: 'warning',
            message: sanitizeUploadErrorMessage(err, { kind: 'video' }),
        });
    }
    if (err?.message === 'Unsupported cover file type') {
        return sendError(res, {
            httpStatus: 400,
            status: 'warning',
            message: 'Неподдерживаемый или повреждённый файл обложки',
        });
    }
    if (
        !(err instanceof multer.MulterError) &&
        err?.message !== 'Unsupported file type'
    ) {
        return next(err);
    }

    if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
            return sendError(res, {
                httpStatus: 413,
                status: 'warning',
                message: `Файл слишком большой. Максимум ${MAX_PHOTO_UPLOAD_MB} МБ для фото и ${MAX_VIDEO_UPLOAD_MB} МБ для видео`,
            });
        }
        if (
            err.code === 'LIMIT_FILE_COUNT' ||
            err.code === 'LIMIT_UNEXPECTED_FILE'
        ) {
            return sendError(res, {
                httpStatus: 413,
                status: 'warning',
                message: `Слишком много файлов. Максимум ${MAX_UPLOAD_FILES}`,
            });
        }
        return sendError(res, {
            httpStatus: 400,
            status: 'warning',
            message: 'Ошибка загрузки файла',
        });
    }

    return sendError(res, {
        httpStatus: 400,
        status: 'warning',
        message:
            'Неподдерживаемый тип файла. Разрешены фото (JPEG, PNG, WEBP, AVIF, GIF, TIFF, HEIC/HEIF, RAW) и видео (MP4, MOV, M4V, WEBM, MKV, 3GP)',
    });
}

router.use(handleUploadError);

export {
    MagicBytesValidationError,
    VideoConcurrencyLimitError,
    notifyPart1Validation,
    waitForPart1Validation,
    uploadRateLimiter,
};
export default router;
