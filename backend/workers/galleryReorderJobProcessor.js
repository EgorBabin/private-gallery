import crypto from 'crypto';
import path from 'path';
import pool from '../db.js';
import {
    copyObjectInS3,
    deleteFromS3,
    headObjectMeta,
    isMultipartEtag,
    uploadToS3,
} from '../utils/s3Client.js';
import { ensureSchema } from '../utils/schema.js';
import { syncCardByPath } from '../utils/galleryCardSync.js';
import { parseCardPath } from '../utils/cardsStore.js';
import { renameMediaMetadataKeys } from '../utils/mediaDimensions.js';
import { remapShareSelectedItems } from '../utils/shareStore.js';
import {
    JOB_HEARTBEAT_INTERVAL_MS,
    startJobLockHeartbeat,
    touchJobLock,
} from '../utils/jobQueue.js';
import {
    isPermanentJobError,
    markPermanentJobError,
} from '../utils/jobErrors.js';

const COPY_CONCURRENCY_DEFAULT = 4;
const VERIFY_CONCURRENCY_DEFAULT = 6;
const ATTEMPTS_DEFAULT = 4;
const RETRY_DELAY_DEFAULT_MS = 1200;
const METADATA_RENAME_MAX_ATTEMPTS = 3;
const LARGE_COPY_UID_THRESHOLD_BYTES = 500 * 1024 * 1024;
const SAFE_REORDER_JOB_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const ALLOWED_MEDIA_ROOTS = [
    'preview/',
    'screen-1280/',
    'screen-1920/',
    'screen-2560/',
    'original_photo/',
    'original_video/',
    'video_1440/',
    'video_1080/',
    'video_720/',
];

const rawCopyConcurrency = Number(
    process.env.GALLERY_REORDER_COPY_CONCURRENCY || COPY_CONCURRENCY_DEFAULT,
);
const COPY_CONCURRENCY =
    Number.isInteger(rawCopyConcurrency) && rawCopyConcurrency > 0
        ? rawCopyConcurrency
        : COPY_CONCURRENCY_DEFAULT;

const rawVerifyConcurrency = Number(
    process.env.GALLERY_REORDER_VERIFY_CONCURRENCY ||
        VERIFY_CONCURRENCY_DEFAULT,
);
const VERIFY_CONCURRENCY =
    Number.isInteger(rawVerifyConcurrency) && rawVerifyConcurrency > 0
        ? rawVerifyConcurrency
        : VERIFY_CONCURRENCY_DEFAULT;

const rawMaxAttempts = Number(
    process.env.GALLERY_REORDER_MAX_ATTEMPTS || ATTEMPTS_DEFAULT,
);
const MAX_ATTEMPTS =
    Number.isInteger(rawMaxAttempts) && rawMaxAttempts > 0
        ? rawMaxAttempts
        : ATTEMPTS_DEFAULT;

const rawRetryDelayMs = Number(
    process.env.GALLERY_REORDER_RETRY_MS || RETRY_DELAY_DEFAULT_MS,
);
const RETRY_DELAY_MS =
    Number.isFinite(rawRetryDelayMs) && rawRetryDelayMs > 0
        ? Math.floor(rawRetryDelayMs)
        : RETRY_DELAY_DEFAULT_MS;

function createAbortError() {
    const err = new Error('Gallery reorder aborted');
    err.name = 'AbortError';
    return err;
}

function normalizeHash(value) {
    const normalized = String(value || '')
        .trim()
        .replace(/^"+|"+$/g, '');
    return normalized || null;
}

function sanitizeKey(value) {
    return String(value || '')
        .trim()
        .replace(/^\/+/, '');
}

function hasUnsafeKeyChars(key) {
    if (!key || key.includes('..') || key.includes('\\')) {
        return true;
    }
    for (let i = 0; i < key.length; i += 1) {
        const code = key.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) {
            return true;
        }
    }
    return false;
}

function isAllowedMediaKeyForFolder(key, folderPath) {
    if (hasUnsafeKeyChars(key)) {
        return false;
    }
    for (const root of ALLOWED_MEDIA_ROOTS) {
        const prefix = `${root}${folderPath}/`;
        if (key.startsWith(prefix)) {
            const tail = key.slice(prefix.length);
            return tail.length > 0 && !tail.includes('/');
        }
    }
    return false;
}

function isAllowedPreviewKeyForFolder(key, folderPath) {
    if (hasUnsafeKeyChars(key)) {
        return false;
    }
    const prefixes = [`preview/${folderPath}/`, `${folderPath}/`];
    for (const prefix of prefixes) {
        if (key.startsWith(prefix)) {
            const tail = key.slice(prefix.length);
            return tail.length > 0 && !tail.includes('/');
        }
    }
    return false;
}

function makeDeterministicReorderUid(jobId, moveId) {
    return `reorder-${crypto
        .createHash('sha256')
        .update(`${jobId}:${moveId}`)
        .digest('hex')
        .slice(0, 32)}`;
}

function formatSafeReorderError(err) {
    const code =
        err?.code ||
        err?.Code ||
        (err?.$metadata?.httpStatusCode
            ? `HTTP_${err.$metadata.httpStatusCode}`
            : null);
    return code
        ? `Gallery reorder failed (${String(code).slice(0, 40)})`
        : 'Gallery reorder failed';
}

function matchesHash(meta, expectedHash) {
    if (!meta || meta.exists === false || !meta.etag || !expectedHash) {
        return false;
    }
    return normalizeHash(meta.etag) === normalizeHash(expectedHash);
}

/**
 * Проверка исходного объекта перед копированием.
 */
export function matchesSourceMeta(meta, move) {
    if (!matchesHash(meta, move.expectedHash)) {
        return false;
    }
    if (move.size > 0 && Number(meta.size) !== move.size) {
        return false;
    }
    if (move.uid && meta.uid && meta.uid !== move.uid) {
        return false;
    }
    return true;
}

/**
 * Multipart-безопасная проверка объекта после CopyObject / UploadPartCopy:
 * - для single-part объекта и single-part копии сверяет точный MD5 ETag;
 * - для multipart ETag (`<md5>-<parts>`) или UploadPartCopy сверяет
 *   `destMeta.etag === copyResult.etag` и `destMeta.size === expectedSize`,
 *   а также `gallery-uid`, если он присутствовал на исходнике.
 */
export function matchesCopiedMeta(
    destMeta,
    copyResult,
    move,
    sourceUid = null,
) {
    if (!destMeta || destMeta.exists === false || !destMeta.etag) {
        return false;
    }
    const expectedSize =
        move.size > 0 ? move.size : Number(copyResult?.size) || 0;
    if (expectedSize > 0 && Number(destMeta.size) !== expectedSize) {
        return false;
    }

    const expectedUid = move.uid || sourceUid || copyResult?.uid || null;
    if (expectedUid && destMeta.uid !== expectedUid) {
        return false;
    }

    const multipartMode =
        isMultipartEtag(move.expectedHash) || Boolean(copyResult?.multipart);
    const copyEtag = normalizeHash(copyResult?.etag);

    if (multipartMode) {
        if (copyEtag && normalizeHash(destMeta.etag) !== copyEtag) {
            return false;
        }
        if (expectedSize <= 0) {
            return false;
        }
        return true;
    }

    if (!matchesHash(destMeta, move.expectedHash)) {
        return false;
    }
    if (copyEtag && normalizeHash(destMeta.etag) !== copyEtag) {
        return false;
    }
    return true;
}

/**
 * Проверка идемпотентности (повтор попытки или финальная верификация):
 * допускает совпадение по исходному ETag, по ETag выполненной копии,
 * либо (для multipart исходника) по `gallery-uid` + `size`.
 */
export function matchesExistingTarget(
    meta,
    move,
    { copiedEtag = null, sourceUid = null } = {},
) {
    if (!meta || meta.exists === false || !meta.etag) {
        return false;
    }
    const expectedSize = move.effectiveSize || move.size || 0;
    if (expectedSize > 0 && Number(meta.size) !== expectedSize) {
        return false;
    }
    const expectedUid = move.uid || sourceUid || move.sourceUid || null;
    if (expectedUid && meta.uid && meta.uid !== expectedUid) {
        return false;
    }
    if (copiedEtag && matchesHash(meta, copiedEtag)) {
        return true;
    }
    if (matchesHash(meta, move.expectedHash)) {
        return true;
    }
    const fallbackUid = move.fallbackUid || null;
    const uidForMatch = expectedUid || fallbackUid;
    if (
        (isMultipartEtag(move.expectedHash) ||
            expectedSize > LARGE_COPY_UID_THRESHOLD_BYTES) &&
        uidForMatch &&
        meta.uid === uidForMatch &&
        expectedSize > 0
    ) {
        return true;
    }
    return false;
}

function sleep(ms, signal = null) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(createAbortError());
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            reject(createAbortError());
        };
        const timer = setTimeout(() => {
            if (signal) {
                signal.removeEventListener('abort', onAbort);
            }
            resolve();
        }, ms);
        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }
    });
}

async function mapWithConcurrency(items, limit, mapper) {
    if (!Array.isArray(items) || items.length === 0) {
        return [];
    }

    const workerCount = Math.min(limit, items.length);
    const results = new Array(items.length);
    let cursor = 0;

    async function worker() {
        while (true) {
            const index = cursor;
            cursor += 1;
            if (index >= items.length) {
                return;
            }
            results[index] = await mapper(items[index], index);
        }
    }

    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return results;
}

function tempKeyForMove(folderPath, jobId, index, keyHint) {
    const ext = path.posix.extname(keyHint || '').toLowerCase();
    const safeExt = ext && ext.length <= 12 ? ext : '.bin';
    return `processing/reorder/tmp/${folderPath}/${jobId}/${index}${safeExt}`;
}

function normalizePreviewKeyForMatch(rawKey) {
    const clean = sanitizeKey(rawKey);
    if (!clean) {
        return null;
    }
    return clean.startsWith('preview/') ? clean : `preview/${clean}`;
}

function extractBaseNoExt(key) {
    const clean = sanitizeKey(key);
    if (!clean) {
        return null;
    }
    const base = path.posix.basename(clean);
    const ext = path.posix.extname(base);
    return ext ? base.slice(0, -ext.length) : base;
}

/**
 * Перемаппивает текущую обложку альбома (`card.previewKey`) по списку `moves`,
 * чтобы пользовательская обложка следовала за своим фото/видео при перестановке
 * или сортировке по дате (даже когда на старый номер встал другой файл).
 */
export function resolveRemappedPreviewKey(
    currentPreviewKey,
    folderPath,
    moves,
) {
    if (sanitizeKey(currentPreviewKey).startsWith('covers/')) {
        return null;
    }
    const normalizedCurrent = normalizePreviewKeyForMatch(currentPreviewKey);
    if (!normalizedCurrent || !Array.isArray(moves) || moves.length === 0) {
        return null;
    }
    const previewPrefix = `preview/${folderPath}/`;
    const currentBase = extractBaseNoExt(normalizedCurrent);

    for (const move of moves) {
        const fromPreview = normalizePreviewKeyForMatch(
            move?.fromPreviewKey ||
                (sanitizeKey(move?.sourceKey).startsWith('preview/')
                    ? move.sourceKey
                    : ''),
        );
        const toPreview = normalizePreviewKeyForMatch(
            move?.toPreviewKey ||
                (sanitizeKey(move?.targetKey).startsWith('preview/')
                    ? move.targetKey
                    : ''),
        );
        if (fromPreview && toPreview && fromPreview === normalizedCurrent) {
            return toPreview;
        }
    }

    if (currentBase) {
        const currentIsVideo = currentBase.startsWith('video_');
        const currentBare = currentIsVideo
            ? currentBase.slice('video_'.length)
            : currentBase;
        for (const move of moves) {
            const src = sanitizeKey(move?.sourceKey);
            const dst = sanitizeKey(move?.targetKey);
            if (!src || !dst) {
                continue;
            }
            const srcBase = extractBaseNoExt(src);
            const dstBase = extractBaseNoExt(dst);
            if (!srcBase || !dstBase) {
                continue;
            }
            if (srcBase === currentBase) {
                return `${previewPrefix}${dstBase}.webp`;
            }
            if (
                currentIsVideo &&
                (src.startsWith(`video_1080/${folderPath}/`) ||
                    src.startsWith(`video_1440/${folderPath}/`) ||
                    src.startsWith(`video_720/${folderPath}/`) ||
                    src.startsWith(`original_video/${folderPath}/`)) &&
                srcBase === currentBare
            ) {
                const targetPreviewBase = dstBase.startsWith('video_')
                    ? dstBase
                    : `video_${dstBase}`;
                return `${previewPrefix}${targetPreviewBase}.webp`;
            }
        }
    }

    return null;
}

function normalizeMove(move, index, folderPath, jobId) {
    const sourceKey = sanitizeKey(move?.sourceKey);
    const targetKey = sanitizeKey(move?.targetKey);
    const fromPreviewKey = move?.fromPreviewKey
        ? sanitizeKey(move.fromPreviewKey)
        : null;
    const toPreviewKey = move?.toPreviewKey
        ? sanitizeKey(move.toPreviewKey)
        : null;
    const expectedHash = normalizeHash(move?.hash);
    const size = Number(move?.size) || 0;
    const uid = String(move?.uid || '').trim() || null;

    if (!sourceKey || !isAllowedMediaKeyForFolder(sourceKey, folderPath)) {
        throw markPermanentJobError(
            new Error(`Invalid reorder payload: moves[${index}].sourceKey`),
        );
    }
    if (!targetKey || !isAllowedMediaKeyForFolder(targetKey, folderPath)) {
        throw markPermanentJobError(
            new Error(`Invalid reorder payload: moves[${index}].targetKey`),
        );
    }
    if (
        fromPreviewKey &&
        !isAllowedPreviewKeyForFolder(fromPreviewKey, folderPath)
    ) {
        throw markPermanentJobError(
            new Error(
                `Invalid reorder payload: moves[${index}].fromPreviewKey`,
            ),
        );
    }
    if (
        toPreviewKey &&
        !isAllowedPreviewKeyForFolder(toPreviewKey, folderPath)
    ) {
        throw markPermanentJobError(
            new Error(`Invalid reorder payload: moves[${index}].toPreviewKey`),
        );
    }
    if (!expectedHash) {
        throw markPermanentJobError(
            new Error(`Invalid reorder payload: moves[${index}].hash`),
        );
    }

    const moveId = `${index}`;
    return {
        id: moveId,
        sourceKey,
        targetKey,
        fromPreviewKey,
        toPreviewKey,
        expectedHash,
        size,
        effectiveSize: size,
        uid,
        sourceUid: uid,
        fallbackUid: makeDeterministicReorderUid(jobId, moveId),
        tempEtag: null,
        tempMultipart: false,
        targetEtag: null,
        tempKey: tempKeyForMove(folderPath, jobId, index, targetKey),
    };
}

function normalizeJob(rawPayload) {
    const payload =
        rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
    const rawFolderPath = String(payload.folderPath || '').trim();
    const jobId = String(payload.jobId || '').trim();
    const statusKey = sanitizeKey(payload.statusKey);
    const rawMoves = Array.isArray(payload.moves) ? payload.moves : [];

    if (!rawFolderPath) {
        throw markPermanentJobError(
            new Error('Invalid reorder payload: folderPath is required'),
        );
    }
    const parsedFolder = parseCardPath(rawFolderPath);
    if (!parsedFolder || parsedFolder.path !== rawFolderPath.toLowerCase()) {
        throw markPermanentJobError(
            new Error('Invalid reorder payload: folderPath is invalid'),
        );
    }
    const folderPath = parsedFolder.path;
    if (!jobId || !SAFE_REORDER_JOB_ID_RE.test(jobId)) {
        throw markPermanentJobError(
            new Error('Invalid reorder payload: jobId is invalid'),
        );
    }
    if (
        !statusKey ||
        hasUnsafeKeyChars(statusKey) ||
        !statusKey.startsWith(`processing/reorder/${folderPath}/`)
    ) {
        throw markPermanentJobError(
            new Error('Invalid reorder payload: statusKey is invalid'),
        );
    }
    if (rawMoves.length === 0) {
        throw markPermanentJobError(
            new Error('Invalid reorder payload: moves must be non-empty'),
        );
    }

    const moves = rawMoves.map((move, index) =>
        normalizeMove(move, index, folderPath, jobId),
    );

    return {
        folderPath,
        jobId,
        statusKey,
        moves,
    };
}

export async function processGalleryReorderJob(rawPayload, context = {}) {
    const job = normalizeJob(rawPayload);
    const {
        jobId: queueJobId = null,
        lockToken = null,
        signal: externalSignal = null,
        attempt: queueAttempt = 1,
        maxAttempts: queueMaxAttempts = 1,
        deps = {},
    } = context;

    const s3Copy = deps.copyObjectInS3 || copyObjectInS3;
    const s3Delete = deps.deleteFromS3 || deleteFromS3;
    const s3Head = deps.headObjectMeta || headObjectMeta;
    const s3Upload = deps.uploadToS3 || uploadToS3;
    const syncCard = deps.syncCardByPath || syncCardByPath;
    const hasExplicitDb =
        typeof deps.connect === 'function' ||
        (deps.pool && typeof deps.pool.connect === 'function');
    const connectDb =
        typeof deps.connect === 'function'
            ? deps.connect
            : deps.pool && typeof deps.pool.connect === 'function'
              ? () => deps.pool.connect()
              : deps.syncCardByPath
                ? null
                : () => pool.connect();
    const ensureDbSchema =
        deps.ensureSchema || (hasExplicitDb ? async () => {} : ensureSchema);
    const getCard =
        deps.getCardByPath !== undefined ? deps.getCardByPath : null;
    const updateCardPreview =
        deps.updateCardPreviewKey !== undefined
            ? deps.updateCardPreviewKey
            : null;
    const renameMetadata =
        deps.renameMediaMetadataKeys || renameMediaMetadataKeys;
    const remapShares =
        deps.remapShareSelectedItems !== undefined
            ? deps.remapShareSelectedItems
            : deps.syncCardByPath && !hasExplicitDb
              ? null
              : remapShareSelectedItems;
    const touchLock = deps.touchJobLock || touchJobLock;
    const maxAttempts = deps.maxAttempts || MAX_ATTEMPTS;
    const retryDelayMs = deps.retryDelayMs ?? RETRY_DELAY_MS;

    const lockGuard = startJobLockHeartbeat({
        jobId: queueJobId,
        lockToken,
        signal: externalSignal,
        touchJobLock: touchLock,
        intervalMs: deps.heartbeatIntervalMs ?? JOB_HEARTBEAT_INTERVAL_MS,
        logPrefix: '[reorder-worker]',
    });
    const signal = lockGuard.signal;
    const throwIfAborted = () => {
        if (signal.aborted) {
            throw lockGuard.isLockLost()
                ? lockGuard.getLockLostError()
                : createAbortError();
        }
    };

    const safeWriteStatus = async (statusKey, payload) => {
        if (signal.aborted) {
            return;
        }
        try {
            await s3Upload(
                Buffer.from(JSON.stringify(payload)),
                statusKey,
                'application/json',
            );
        } catch (err) {
            console.error(
                'Failed to write reorder status',
                formatSafeReorderError(err),
            );
        }
    };

    const readMetaSafe = async (key) => {
        try {
            const meta = await s3Head(key, { silentNotFound: true, signal });
            if (!meta || meta.exists === false) {
                return null;
            }
            return meta;
        } catch (err) {
            if (err?.code === 'NoSuchKey') {
                return null;
            }
            throw err;
        }
    };

    const collectPendingMoves = async (moves) => {
        const checks = await mapWithConcurrency(
            moves,
            VERIFY_CONCURRENCY,
            async (move) => {
                if (signal?.aborted) {
                    throw createAbortError();
                }
                const meta = await readMetaSafe(move.targetKey);
                return {
                    move,
                    ready: matchesExistingTarget(meta, move, {
                        copiedEtag: move.targetEtag,
                        sourceUid: move.sourceUid,
                    }),
                };
            },
        );

        const ready = checks.filter((entry) => entry.ready).length;
        const pending = checks
            .filter((entry) => !entry.ready)
            .map((entry) => entry.move);

        return { ready, pending };
    };

    const resolveSource = async (move) => {
        const candidates = [
            move.sourceKey,
            move.tempKey,
            move.targetKey,
        ].filter(Boolean);

        const seen = new Set();
        for (const key of candidates) {
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);
            const meta = await readMetaSafe(key);
            if (!meta) {
                continue;
            }
            if (matchesSourceMeta(meta, move)) {
                return { key, meta };
            }
            if (
                key === move.tempKey &&
                matchesExistingTarget(meta, move, {
                    copiedEtag: move.tempEtag,
                    sourceUid: move.sourceUid,
                })
            ) {
                return { key, meta };
            }
            if (
                key === move.targetKey &&
                matchesExistingTarget(meta, move, {
                    copiedEtag: move.targetEtag,
                    sourceUid: move.sourceUid,
                })
            ) {
                return { key, meta };
            }
        }
        return null;
    };

    const stageTemps = async (pendingMoves) => {
        await mapWithConcurrency(
            pendingMoves,
            COPY_CONCURRENCY,
            async (move) => {
                if (signal?.aborted) {
                    throw createAbortError();
                }
                const found = await resolveSource(move);
                if (!found) {
                    throw new Error(
                        `Source object not found for move ${move.id}: ${move.sourceKey} -> ${move.targetKey}`,
                    );
                }

                move.sourceUid = move.sourceUid || found.meta.uid || null;
                if (!(move.effectiveSize > 0) && found.meta.size > 0) {
                    move.effectiveSize = found.meta.size;
                }
                const needsFallbackUid =
                    !move.sourceUid &&
                    (isMultipartEtag(move.expectedHash) ||
                        move.effectiveSize > LARGE_COPY_UID_THRESHOLD_BYTES);
                const requestedUid =
                    move.sourceUid ||
                    (needsFallbackUid ? move.fallbackUid : null);

                if (found.key !== move.tempKey) {
                    const copyResult = await s3Copy(found.key, move.tempKey, {
                        size: move.effectiveSize,
                        uid: requestedUid,
                        signal,
                    });
                    const tempMeta = await readMetaSafe(move.tempKey);
                    const verifyUid = move.sourceUid || copyResult?.uid || null;
                    if (
                        !matchesCopiedMeta(
                            tempMeta,
                            copyResult,
                            { ...move, size: move.effectiveSize },
                            verifyUid,
                        )
                    ) {
                        await s3Delete(move.tempKey).catch(() => {});
                        throw new Error(
                            `Hash mismatch after temp stage for move ${move.id}: ${move.tempKey}`,
                        );
                    }
                    if (!move.sourceUid && tempMeta.uid) {
                        move.sourceUid = tempMeta.uid;
                    }
                    move.tempEtag = tempMeta.etag;
                    move.tempMultipart = Boolean(copyResult?.multipart);
                } else {
                    move.tempEtag = found.meta.etag;
                }
            },
        );
    };

    const writeTargets = async (pendingMoves) => {
        await mapWithConcurrency(
            pendingMoves,
            COPY_CONCURRENCY,
            async (move) => {
                if (signal?.aborted) {
                    throw createAbortError();
                }
                const requestedUid =
                    move.sourceUid ||
                    (isMultipartEtag(move.expectedHash) ||
                    move.effectiveSize > LARGE_COPY_UID_THRESHOLD_BYTES
                        ? move.fallbackUid
                        : null);
                const copyResult = await s3Copy(move.tempKey, move.targetKey, {
                    size: move.effectiveSize,
                    uid: requestedUid,
                    signal,
                });
                const targetMeta = await readMetaSafe(move.targetKey);
                const verifyMove = {
                    ...move,
                    size: move.effectiveSize,
                    expectedHash:
                        isMultipartEtag(move.expectedHash) || move.tempMultipart
                            ? move.expectedHash
                            : move.tempEtag || move.expectedHash,
                };
                const verifyUid = move.sourceUid || copyResult?.uid || null;
                if (
                    !matchesCopiedMeta(
                        targetMeta,
                        copyResult,
                        verifyMove,
                        verifyUid,
                    )
                ) {
                    await s3Delete(move.targetKey).catch(() => {});
                    throw new Error(
                        `Hash mismatch after write stage for move ${move.id}: ${move.targetKey}`,
                    );
                }
                if (!move.sourceUid && targetMeta.uid) {
                    move.sourceUid = targetMeta.uid;
                }
                move.targetEtag = targetMeta.etag;
            },
        );
    };

    const verifyTargets = async (moves) => {
        const validation = await mapWithConcurrency(
            moves,
            VERIFY_CONCURRENCY,
            async (move) => {
                if (signal?.aborted) {
                    throw createAbortError();
                }
                const meta = await readMetaSafe(move.targetKey);
                return matchesExistingTarget(meta, move, {
                    copiedEtag: move.targetEtag,
                    sourceUid: move.sourceUid,
                });
            },
        );
        return validation.every(Boolean);
    };

    const cleanupAfterSuccess = async (moves) => {
        throwIfAborted();
        const targetKeys = new Set(moves.map((move) => move.targetKey));
        const cleanupKeys = new Set();

        for (const move of moves) {
            cleanupKeys.add(move.tempKey);
            if (
                move.sourceKey !== move.targetKey &&
                !targetKeys.has(move.sourceKey)
            ) {
                cleanupKeys.add(move.sourceKey);
            }
        }

        const keys = Array.from(cleanupKeys.values());
        await mapWithConcurrency(keys, COPY_CONCURRENCY, async (key) => {
            throwIfAborted();
            try {
                await s3Delete(key);
            } catch (err) {
                console.error(
                    'Failed to cleanup reorder key',
                    formatSafeReorderError(err),
                );
            }
        });
    };

    const applyPostS3DbRenamesAtomic = async () => {
        await ensureDbSchema();

        for (
            let dbAttempt = 1;
            dbAttempt <= METADATA_RENAME_MAX_ATTEMPTS;
            dbAttempt += 1
        ) {
            throwIfAborted();
            const client = await connectDb();
            let preferredPreviewKey = null;
            let releaseWithDestroy = false;
            try {
                await client.query('BEGIN');
                const markerRes = await client.query(
                    `INSERT INTO public.applied_rename_jobs (job_id)
                     VALUES ($1)
                     ON CONFLICT (job_id) DO NOTHING
                     RETURNING job_id`,
                    [job.jobId],
                );
                if (!markerRes?.rows || markerRes.rows.length === 0) {
                    // DB-переименования уже были зафиксированы в предыдущей попытке до сбоя:
                    // пропускаем все 3 DB-мутации (исключает потерю метаданных, обратный swap,
                    // утечку нерасшаренного фото в гостевой ссылке и повторный ремап обложки).
                    await client.query('COMMIT');
                    return { skipped: true, preferredPreviewKey: null };
                }

                await renameMetadata(job.moves, {
                    client,
                    ensureTable: async () => {},
                });

                if (typeof remapShares === 'function') {
                    await remapShares(job.folderPath, job.moves, {
                        client,
                        ensureSchema: async () => {},
                    });
                }

                if (typeof getCard === 'function') {
                    const existingCard = await getCard(job.folderPath, {
                        client,
                    });
                    if (existingCard?.previewKey) {
                        const remapped = resolveRemappedPreviewKey(
                            existingCard.previewKey,
                            job.folderPath,
                            job.moves,
                        );
                        const currentNorm = normalizePreviewKeyForMatch(
                            existingCard.previewKey,
                        );
                        if (remapped && remapped !== currentNorm) {
                            preferredPreviewKey = remapped;
                            if (
                                typeof updateCardPreview === 'function' &&
                                existingCard.id
                            ) {
                                await updateCardPreview(
                                    existingCard.id,
                                    remapped,
                                    { client },
                                );
                            }
                        }
                    }
                } else {
                    const cardRes = await client.query(
                        `SELECT id, preview_key
                         FROM public.cards
                         WHERE path = $1
                         FOR UPDATE`,
                        [job.folderPath],
                    );
                    const existingCard = cardRes?.rows?.[0] || null;
                    if (existingCard?.preview_key) {
                        const remapped = resolveRemappedPreviewKey(
                            existingCard.preview_key,
                            job.folderPath,
                            job.moves,
                        );
                        const currentNorm = normalizePreviewKeyForMatch(
                            existingCard.preview_key,
                        );
                        if (remapped && remapped !== currentNorm) {
                            preferredPreviewKey = remapped;
                            if (existingCard.id) {
                                await client.query(
                                    `UPDATE public.cards
                                     SET preview_etag = CASE
                                             WHEN preview_key IS DISTINCT FROM $1 THEN NULL
                                             ELSE preview_etag
                                         END,
                                         preview_key = $1,
                                         updated_at = CURRENT_TIMESTAMP
                                     WHERE id = $2`,
                                    [remapped, existingCard.id],
                                );
                            }
                        }
                    }
                }

                await client.query('COMMIT');
                return { skipped: false, preferredPreviewKey };
            } catch (dbErr) {
                try {
                    await client.query('ROLLBACK');
                } catch {
                    releaseWithDestroy = true;
                }
                if (
                    lockGuard.isLockLost() ||
                    signal.aborted ||
                    dbErr?.name === 'AbortError'
                ) {
                    throw dbErr;
                }
                if (dbAttempt >= METADATA_RENAME_MAX_ATTEMPTS) {
                    console.error(
                        'Failed to apply atomic post-S3 DB renames after reorder',
                        formatSafeReorderError(dbErr),
                    );
                    throw dbErr;
                }
                await sleep(150 * dbAttempt, signal);
            } finally {
                client.release(releaseWithDestroy);
            }
        }

        return { skipped: false, preferredPreviewKey: null };
    };

    const renameMetadataWithRetry = async (moves) => {
        for (
            let metaAttempt = 1;
            metaAttempt <= METADATA_RENAME_MAX_ATTEMPTS;
            metaAttempt += 1
        ) {
            try {
                await renameMetadata(moves);
                return;
            } catch (metaErr) {
                if (metaAttempt >= METADATA_RENAME_MAX_ATTEMPTS) {
                    console.error(
                        'Failed to rename media_metadata keys after reorder',
                        formatSafeReorderError(metaErr),
                    );
                    return;
                }
                await sleep(150 * metaAttempt, signal).catch(() => {});
            }
        }
    };

    const remapSharesWithRetry = async (folderPath, moves) => {
        if (typeof remapShares !== 'function') {
            return;
        }
        for (
            let shareAttempt = 1;
            shareAttempt <= METADATA_RENAME_MAX_ATTEMPTS;
            shareAttempt += 1
        ) {
            try {
                await remapShares(folderPath, moves);
                return;
            } catch (shareErr) {
                if (shareAttempt >= METADATA_RENAME_MAX_ATTEMPTS) {
                    console.error(
                        'Failed to remap share_links selected_items after reorder',
                        formatSafeReorderError(shareErr),
                    );
                    return;
                }
                await sleep(150 * shareAttempt, signal).catch(() => {});
            }
        }
    };

    const startedAt = new Date().toISOString();
    let lastError = null;

    try {
        await safeWriteStatus(job.statusKey, {
            status: 'processing',
            stage: 'starting',
            startedAt,
            attempt: 0,
            maxAttempts,
            total: job.moves.length,
        });

        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
            if (signal?.aborted) {
                throw createAbortError();
            }
            try {
                const { ready, pending } = await collectPendingMoves(job.moves);

                await safeWriteStatus(job.statusKey, {
                    status: 'processing',
                    stage: 'staging-temp',
                    startedAt,
                    attempt,
                    maxAttempts,
                    total: job.moves.length,
                    ready,
                    pending: pending.length,
                });

                if (pending.length > 0) {
                    await stageTemps(pending);

                    await safeWriteStatus(job.statusKey, {
                        status: 'processing',
                        stage: 'writing-targets',
                        startedAt,
                        attempt,
                        maxAttempts,
                        total: job.moves.length,
                        ready,
                        pending: pending.length,
                    });

                    await writeTargets(pending);
                }

                const allValid = await verifyTargets(job.moves);
                if (!allValid) {
                    throw new Error('Target hash verification failed');
                }

                throwIfAborted();
                await cleanupAfterSuccess(job.moves);

                let preferredPreviewKey = null;
                if (typeof connectDb === 'function') {
                    throwIfAborted();
                    const dbRenameResult = await applyPostS3DbRenamesAtomic();
                    preferredPreviewKey =
                        dbRenameResult?.preferredPreviewKey || null;
                } else {
                    throwIfAborted();
                    await renameMetadataWithRetry(job.moves);

                    throwIfAborted();
                    await remapSharesWithRetry(job.folderPath, job.moves);

                    if (typeof getCard === 'function') {
                        try {
                            const existingCard = await getCard(job.folderPath);
                            if (existingCard?.previewKey) {
                                const remapped = resolveRemappedPreviewKey(
                                    existingCard.previewKey,
                                    job.folderPath,
                                    job.moves,
                                );
                                const currentNorm = normalizePreviewKeyForMatch(
                                    existingCard.previewKey,
                                );
                                if (remapped && remapped !== currentNorm) {
                                    preferredPreviewKey = remapped;
                                    if (
                                        typeof updateCardPreview ===
                                            'function' &&
                                        existingCard.id
                                    ) {
                                        await updateCardPreview(
                                            existingCard.id,
                                            remapped,
                                        );
                                    }
                                }
                            }
                        } catch (coverErr) {
                            console.error(
                                'Failed to remap custom card cover after reorder',
                                formatSafeReorderError(coverErr),
                            );
                        }
                    }
                }

                throwIfAborted();
                try {
                    if (preferredPreviewKey) {
                        await syncCard(job.folderPath, preferredPreviewKey);
                    } else {
                        await syncCard(job.folderPath);
                    }
                } catch (syncErr) {
                    console.error(
                        'Failed to sync card after reorder',
                        formatSafeReorderError(syncErr),
                    );
                }

                throwIfAborted();
                await safeWriteStatus(job.statusKey, {
                    status: 'done',
                    stage: 'completed',
                    startedAt,
                    finishedAt: new Date().toISOString(),
                    attempt,
                    total: job.moves.length,
                });

                return {
                    folderPath: job.folderPath,
                    total: job.moves.length,
                    attempts: attempt,
                };
            } catch (err) {
                lastError = err;
                if (lockGuard.isLockLost()) {
                    throw lockGuard.getLockLostError();
                }
                if (signal.aborted || err?.name === 'AbortError') {
                    throw err;
                }
                console.error('Reorder attempt failed', {
                    jobId: job.jobId,
                    attempt,
                    maxAttempts,
                    error: formatSafeReorderError(err),
                });
                if (isPermanentJobError(err)) {
                    break;
                }

                if (attempt < maxAttempts) {
                    await safeWriteStatus(job.statusKey, {
                        status: 'processing',
                        stage: 'retrying',
                        startedAt,
                        attempt,
                        maxAttempts,
                        retryInMs: retryDelayMs,
                        error: formatSafeReorderError(err),
                    });
                    await sleep(retryDelayMs, signal);
                }
            }
        }

        const errToThrow = lockGuard.isLockLost()
            ? lockGuard.getLockLostError()
            : lastError || new Error('Gallery reorder failed');
        const aborted =
            lockGuard.isLockLost() ||
            Boolean(signal.aborted) ||
            errToThrow?.name === 'AbortError';
        const willRetry =
            !aborted &&
            !isPermanentJobError(errToThrow) &&
            queueAttempt < queueMaxAttempts;
        const message = formatSafeReorderError(errToThrow);

        if (!aborted) {
            if (willRetry) {
                await safeWriteStatus(job.statusKey, {
                    status: 'processing',
                    stage: 'retrying',
                    startedAt,
                    attempt: queueAttempt,
                    maxAttempts: queueMaxAttempts,
                    error: message,
                });
            } else {
                await safeWriteStatus(job.statusKey, {
                    status: 'error',
                    stage: 'failed',
                    startedAt,
                    finishedAt: new Date().toISOString(),
                    attempt: maxAttempts,
                    maxAttempts,
                    error: message,
                });
            }
        }

        throw errToThrow;
    } finally {
        lockGuard.stop();
    }
}
