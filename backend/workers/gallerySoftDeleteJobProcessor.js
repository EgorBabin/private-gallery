import crypto from 'crypto';
import {
    copyObjectInS3,
    deleteFromS3,
    headObjectMeta,
    isMultipartEtag,
} from '../utils/s3Client.js';
import { parseCardPath } from '../utils/cardsStore.js';
import { syncCardByPath } from '../utils/galleryCardSync.js';
import { renameMediaMetadataKeys } from '../utils/mediaDimensions.js';
import {
    JOB_HEARTBEAT_INTERVAL_MS,
    startJobLockHeartbeat,
    touchJobLock,
} from '../utils/jobQueue.js';
import { markPermanentJobError } from '../utils/jobErrors.js';

const SOFT_DELETE_ACTIONS = new Set(['delete', 'restore']);
const METADATA_RENAME_MAX_ATTEMPTS = 3;
const LARGE_COPY_UID_THRESHOLD_BYTES = 500 * 1024 * 1024;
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

function createAbortError() {
    const err = new Error('Gallery soft-delete aborted');
    err.name = 'AbortError';
    return err;
}

function formatSafeLogError(err) {
    const code =
        err?.code ||
        err?.Code ||
        (err?.$metadata?.httpStatusCode
            ? `HTTP_${err.$metadata.httpStatusCode}`
            : null);
    const name =
        err && typeof err === 'object' && typeof err.name === 'string'
            ? err.name.slice(0, 64)
            : 'Error';
    return code ? `${name}:${String(code).slice(0, 64)}` : name;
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

function makeDeterministicSoftDeleteUid(
    action,
    folderPath,
    sourceKey,
    targetKey,
) {
    return `softdel-${crypto
        .createHash('sha256')
        .update(`${action}:${folderPath}:${sourceKey}->${targetKey}`)
        .digest('hex')
        .slice(0, 32)}`;
}

function matchesHash(meta, expectedHash) {
    if (!meta || meta.exists === false || !meta.etag || !expectedHash) {
        return false;
    }
    return normalizeHash(meta.etag) === normalizeHash(expectedHash);
}

function matchesSourceMeta(meta, move) {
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

function matchesCopiedMeta(destMeta, copyResult, move, sourceUid = null) {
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

function matchesIdempotentTarget(meta, move, sourceUid = null) {
    if (!meta || meta.exists === false || !meta.etag) {
        return false;
    }
    if (move.size > 0 && Number(meta.size) !== move.size) {
        return false;
    }
    const expectedUid = move.uid || sourceUid || null;
    if (expectedUid && meta.uid && meta.uid !== expectedUid) {
        return false;
    }
    if (matchesHash(meta, move.expectedHash)) {
        return true;
    }
    const uidForMatch = expectedUid || move.fallbackUid || null;
    const expectedSize = move.size || Number(meta.size) || 0;
    if (
        (isMultipartEtag(move.expectedHash) ||
            expectedSize > LARGE_COPY_UID_THRESHOLD_BYTES) &&
        uidForMatch &&
        meta.uid === uidForMatch &&
        move.size > 0
    ) {
        return true;
    }
    return false;
}

function normalizeMove(move, index, action, folderPath) {
    const sourceKey = sanitizeKey(move?.sourceKey);
    const targetKey = sanitizeKey(move?.targetKey);
    const expectedHash = normalizeHash(move?.hash);
    const uid = String(move?.uid || '').trim() || null;

    if (!sourceKey || !isAllowedMediaKeyForFolder(sourceKey, folderPath)) {
        throw markPermanentJobError(
            new Error(`Invalid soft-delete payload: moves[${index}].sourceKey`),
        );
    }
    if (!targetKey || !isAllowedMediaKeyForFolder(targetKey, folderPath)) {
        throw markPermanentJobError(
            new Error(`Invalid soft-delete payload: moves[${index}].targetKey`),
        );
    }
    if (!expectedHash) {
        throw markPermanentJobError(
            new Error(`Invalid soft-delete payload: moves[${index}].hash`),
        );
    }

    return {
        sourceKey,
        targetKey,
        expectedHash,
        size: Number(move?.size) || 0,
        uid,
        fallbackUid: makeDeterministicSoftDeleteUid(
            action,
            folderPath,
            sourceKey,
            targetKey,
        ),
    };
}

function isPreviewMove(move) {
    return (
        String(move?.sourceKey || '').startsWith('preview/') ||
        String(move?.targetKey || '').startsWith('preview/')
    );
}

/**
 * Упорядочивает операции переноса так, чтобы ключи preview/ ВСЕГДА переносились
 * последними (как при soft-delete, так и при restore): при сбое переноса
 * original_video/ / original_photo/ / video_* / screen-* маркер preview/ остаётся
 * на прежнем месте, предотвращая многогигабайтных сирот и «воскрешения» фото.
 */
export function sortSoftDeleteMovesPreviewLast(moves) {
    if (!Array.isArray(moves) || moves.length <= 1) {
        return Array.isArray(moves) ? [...moves] : [];
    }
    const nonPreview = [];
    const preview = [];
    for (const move of moves) {
        if (isPreviewMove(move)) {
            preview.push(move);
        } else {
            nonPreview.push(move);
        }
    }
    return [...nonPreview, ...preview];
}

function normalizeJob(rawPayload) {
    const payload =
        rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
    const action = String(payload.action || '')
        .trim()
        .toLowerCase();
    const rawFolderPath = String(payload.folderPath || '').trim();
    const moves = Array.isArray(payload.moves) ? payload.moves : [];

    if (!SOFT_DELETE_ACTIONS.has(action)) {
        throw markPermanentJobError(
            new Error('Invalid soft-delete payload: action is required'),
        );
    }
    if (!rawFolderPath) {
        throw markPermanentJobError(
            new Error('Invalid soft-delete payload: folderPath is required'),
        );
    }
    const parsedFolder = parseCardPath(rawFolderPath);
    if (!parsedFolder || parsedFolder.path !== rawFolderPath.toLowerCase()) {
        throw markPermanentJobError(
            new Error('Invalid soft-delete payload: folderPath is invalid'),
        );
    }
    const folderPath = parsedFolder.path;
    if (moves.length === 0) {
        throw markPermanentJobError(
            new Error('Invalid soft-delete payload: moves must be non-empty'),
        );
    }

    return {
        action,
        folderPath,
        moves: sortSoftDeleteMovesPreviewLast(
            moves.map((move, index) =>
                normalizeMove(move, index, action, folderPath),
            ),
        ),
    };
}

export async function processGallerySoftDeleteJob(rawPayload, context = {}) {
    const job = normalizeJob(rawPayload);
    const {
        jobId: queueJobId = null,
        lockToken = null,
        signal: externalSignal = null,
        deps = {},
    } = context;

    const s3Copy = deps.copyObjectInS3 || copyObjectInS3;
    const s3Delete = deps.deleteFromS3 || deleteFromS3;
    const s3Head = deps.headObjectMeta || headObjectMeta;
    const syncCard = deps.syncCardByPath || syncCardByPath;
    const renameMetadata =
        deps.renameMediaMetadataKeys || renameMediaMetadataKeys;
    const touchLock = deps.touchJobLock || touchJobLock;

    const lockGuard = startJobLockHeartbeat({
        jobId: queueJobId,
        lockToken,
        signal: externalSignal,
        touchJobLock: touchLock,
        intervalMs: deps.heartbeatIntervalMs ?? JOB_HEARTBEAT_INTERVAL_MS,
        logPrefix: '[soft-delete-worker]',
    });
    const signal = lockGuard.signal;
    const throwIfAborted = () => {
        if (signal.aborted) {
            throw lockGuard.isLockLost()
                ? lockGuard.getLockLostError()
                : createAbortError();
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

    const applyMove = async (move) => {
        throwIfAborted();
        if (move.sourceKey === move.targetKey) {
            const meta = await readMetaSafe(move.sourceKey);
            if (!matchesSourceMeta(meta, move)) {
                throw new Error(
                    `Source hash mismatch for key ${move.sourceKey} when source and target are equal`,
                );
            }
            return { movedNow: false, needsMetadataSync: false };
        }

        const sourceMeta = await readMetaSafe(move.sourceKey);
        const sourceUid = move.uid || sourceMeta?.uid || null;
        const targetMetaBefore = await readMetaSafe(move.targetKey);
        if (matchesIdempotentTarget(targetMetaBefore, move, sourceUid)) {
            if (sourceMeta && matchesSourceMeta(sourceMeta, move)) {
                throwIfAborted();
                await s3Delete(move.sourceKey);
                return { movedNow: true, needsMetadataSync: true };
            }
            if (!sourceMeta) {
                // No object occupies sourceKey in S3: keep move eligible for metadata sync
                // so a crash or lock loss after S3 move and before DB migration still recovers
                // stranded media_metadata rows (non-destructive 0-row no-op if DB already migrated).
                return { movedNow: false, needsMetadataSync: true };
            }
            // A different object now occupies sourceKey: never touch S3 or migrate its DB row.
            return { movedNow: false, needsMetadataSync: false };
        }

        if (!matchesSourceMeta(sourceMeta, move)) {
            throw new Error(
                `Source object is missing or hash mismatch: ${move.sourceKey}`,
            );
        }

        const effectiveSize = move.size > 0 ? move.size : sourceMeta.size;
        const needsFallbackUid =
            !sourceUid &&
            (isMultipartEtag(move.expectedHash) ||
                effectiveSize > LARGE_COPY_UID_THRESHOLD_BYTES);
        const requestedUid =
            sourceUid || (needsFallbackUid ? move.fallbackUid : null);
        throwIfAborted();
        const copyResult = await s3Copy(move.sourceKey, move.targetKey, {
            size: effectiveSize,
            uid: requestedUid,
            signal,
        });

        const targetMetaAfter = await readMetaSafe(move.targetKey);
        const verifyUid = sourceUid || copyResult?.uid || null;
        if (
            !matchesCopiedMeta(
                targetMetaAfter,
                copyResult,
                { ...move, size: effectiveSize },
                verifyUid,
            )
        ) {
            if (!lockGuard.isLockLost()) {
                // Откатываем целевую копию, чтобы в S3 не оставался осиротевший дубликат delete_*
                await s3Delete(move.targetKey).catch(() => {});
            }
            throw new Error(
                `Hash mismatch after rename: ${move.sourceKey} -> ${move.targetKey}`,
            );
        }

        throwIfAborted();
        await s3Delete(move.sourceKey);
        return { movedNow: true, needsMetadataSync: true };
    };

    const metadataRetryDelayMs =
        Number.isFinite(Number(deps.metadataRetryDelayMs)) &&
        Number(deps.metadataRetryDelayMs) >= 0
            ? Math.floor(Number(deps.metadataRetryDelayMs))
            : 150;

    const renameMetadataWithRetry = async (moves) => {
        if (!Array.isArray(moves) || moves.length === 0) {
            return;
        }
        for (
            let attempt = 1;
            attempt <= METADATA_RENAME_MAX_ATTEMPTS;
            attempt += 1
        ) {
            throwIfAborted();
            try {
                await renameMetadata(moves);
                return;
            } catch (metaErr) {
                if (attempt >= METADATA_RENAME_MAX_ATTEMPTS) {
                    console.error(
                        'Failed to rename media_metadata keys after soft-delete action',
                        formatSafeLogError(metaErr),
                    );
                    throw metaErr;
                }
                await new Promise((resolve) =>
                    setTimeout(resolve, metadataRetryDelayMs * attempt),
                );
            }
        }
    };

    const completedMoves = [];
    let processedMoves = 0;
    let metadataPhaseStarted = false;
    try {
        for (const move of job.moves) {
            const { movedNow, needsMetadataSync } = await applyMove(move);
            processedMoves += 1;
            if (movedNow || needsMetadataSync) {
                completedMoves.push(move);
            }
        }

        throwIfAborted();
        metadataPhaseStarted = true;
        await renameMetadataWithRetry(completedMoves);

        throwIfAborted();
        try {
            await syncCard(job.folderPath);
        } catch (syncErr) {
            console.error(
                'Failed to sync card after soft-delete action',
                formatSafeLogError(syncErr),
            );
        }

        return {
            action: job.action,
            folderPath: job.folderPath,
            totalMoves: processedMoves,
        };
    } catch (err) {
        if (
            !metadataPhaseStarted &&
            !lockGuard.isLockLost() &&
            completedMoves.length > 0
        ) {
            await renameMetadataWithRetry(completedMoves).catch((metaErr) => {
                console.error(
                    'Failed to rename partial media_metadata keys after soft-delete error',
                    formatSafeLogError(metaErr),
                );
            });
            await syncCard(job.folderPath).catch((syncErr) => {
                console.error(
                    'Failed to sync card after partial soft-delete action',
                    formatSafeLogError(syncErr),
                );
            });
        }
        if (lockGuard.isLockLost()) {
            throw lockGuard.getLockLostError();
        }
        throw err;
    } finally {
        lockGuard.stop();
    }
}
