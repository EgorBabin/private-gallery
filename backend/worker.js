import 'dotenv/config';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import {
    JOB_MAX_ATTEMPTS,
    SWEEP_LOCK_STALE_MS,
    claimNextJob,
    cleanupStaleSweepLocks,
    completeJob,
    getFoldersWithActiveJobs,
    listenForJobs,
    publishDbBackupJobSingleFlight,
    releaseJob,
    requeueJobWithDelay,
    startJobLockHeartbeat,
    touchJobLock,
} from './utils/jobQueue.js';
import pool from './db.js';
import {
    DB_BACKUP_JOB_TYPE,
    getDbBackupConfig,
    isDbBackupBlockedByMissingKey,
    isDbBackupS3Enabled,
    listS3DbBackups,
    runDbBackupToS3,
} from './utils/dbBackup.js';
import { isPermanentJobError } from './utils/jobErrors.js';
import { ensureSchema } from './utils/schema.js';
import { syncCardByPath } from './utils/galleryCardSync.js';
import { pruneAppliedRenameJobs } from './utils/mediaDimensions.js';
import { pruneExpiredShareLinks } from './utils/shareStore.js';
import { pruneExpiredDropLinks } from './utils/dropStore.js';
import { processPhotoJob } from './workers/photoJobProcessor.js';
import { startSoftDeleteSweeper } from './workers/softDeleteSweeper.js';
import { startMultipartSweeper } from './workers/multipartSweeper.js';
import { startGalleryCacheRefresher } from './workers/galleryCacheRefresher.js';
import { startPushBatchWorker } from './workers/pushBatchWorker.js';
import { startAuditLogPruner } from './utils/auditLog.js';
import {
    WORKER_ORPHAN_TMP_RE,
    cleanupOrphanTempDirs,
} from './utils/videoProcessor.js';
import {
    deleteFromS3,
    getObjectBufferFromS3,
    uploadToS3,
} from './utils/s3Client.js';
import { closeRedisClient, setJobProgress } from './utils/s3Cache.js';

const RETRY_DELAY_DEFAULT_MS = 3000;
const rawRetryDelayMs = Number(
    process.env.PHOTO_WORKER_RETRY_MS || RETRY_DELAY_DEFAULT_MS,
);
const retryDelayMs =
    Number.isFinite(rawRetryDelayMs) && rawRetryDelayMs > 0
        ? Math.floor(rawRetryDelayMs)
        : RETRY_DELAY_DEFAULT_MS;

const JOB_RETRY_BASE_DEFAULT_MS = 15000;
const rawJobRetryBaseMs = Number(
    process.env.JOB_RETRY_BASE_MS || JOB_RETRY_BASE_DEFAULT_MS,
);
const jobRetryBaseMs =
    Number.isFinite(rawJobRetryBaseMs) && rawJobRetryBaseMs > 0
        ? Math.floor(rawJobRetryBaseMs)
        : JOB_RETRY_BASE_DEFAULT_MS;

const SWEEPER_INITIAL_DELAY_DEFAULT_MS = 60 * 1000;
const rawSweeperInitialDelayMs = Number(
    process.env.WORKER_SWEEPER_INITIAL_DELAY_MS ??
        SWEEPER_INITIAL_DELAY_DEFAULT_MS,
);
const sweeperInitialDelayMs =
    Number.isFinite(rawSweeperInitialDelayMs) && rawSweeperInitialDelayMs >= 0
        ? Math.floor(rawSweeperInitialDelayMs)
        : SWEEPER_INITIAL_DELAY_DEFAULT_MS;

const DB_ACK_MAX_ATTEMPTS = 5;
const DB_ACK_BASE_DELAY_MS = 200;

// страховка на случай пропущенного NOTIFY (например, во время переподключения)
const POLL_INTERVAL_MS = 30 * 1000;
const ORPHAN_TMP_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const STARTUP_ORPHAN_TMP_MIN_AGE_MS = 5 * 60 * 1000;
const SHUTDOWN_JOB_GRACE_MS = 12 * 1000;
export const SHUTDOWN_FINALIZE_TIMEOUT_MS = 3500;
export const SHUTDOWN_CLEANUP_TIMEOUT_MS = 3500;
const DB_BACKUP_SCHEDULER_INITIAL_DELAY_MS = 2 * 60 * 1000;
const DB_BACKUP_SCHEDULER_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const SHARE_LINKS_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DB_BACKUP_ORPHAN_TMP_RE = /^gallery-db-(?:backup|restore|cli)-/;
export const DB_BACKUP_LAST_STATUS_KEY = 'db_backup_last_status';

let isShuttingDown = false;
let shutdownExitCode = 0;
let stopSoftDeleteSweeper = null;
let stopMultipartSweeper = null;
let stopGalleryCacheRefresher = null;
let stopPushBatchWorker = null;
let stopAuditLogPruner = null;
let stopDbBackupScheduler = null;
let stopShareLinksPruner = null;
let stopListening = null;
let pollTimer = null;
let orphanCleanupTimer = null;
const delayedDrainTimers = new Set();
let currentJobState = null;
let pendingClaimPromise = null;
let draining = false;
let drainRequested = false;

// Сериализация мутирующих задач очереди и softDeleteSweeper:
// свипер никогда не выполняется параллельно с активным restore/reorder/reconcile.
let workerExclusiveChain = Promise.resolve();

export function runWithWorkerMutex(fn) {
    const next = workerExclusiveChain.then(fn, fn);
    workerExclusiveChain = next.catch(() => {});
    return next;
}

function sleep(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

function hasUnsafeKeyChars(value) {
    if (!value || value.includes('..') || value.includes('\\')) {
        return true;
    }
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) {
            return true;
        }
    }
    return false;
}

function extractSafeItemCount(result) {
    if (!result || typeof result !== 'object') {
        return 0;
    }
    if (Array.isArray(result.uploadedKeys)) {
        return result.uploadedKeys.length;
    }
    if (Number.isFinite(Number(result.totalMoves))) {
        return Math.max(0, Math.floor(Number(result.totalMoves)));
    }
    if (Number.isFinite(Number(result.created))) {
        return Math.max(0, Math.floor(Number(result.created)));
    }
    if (Number.isFinite(Number(result.total))) {
        return Math.max(0, Math.floor(Number(result.total)));
    }
    return 0;
}

export function formatSafeWorkerErrorSummary(err) {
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

export async function saveDbBackupLastStatus(record, deps = {}) {
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const status = record?.status === 'ok' ? 'ok' : 'error';
    const at =
        typeof record?.at === 'string' && Number.isFinite(Date.parse(record.at))
            ? new Date(record.at).toISOString()
            : new Date().toISOString();
    const fileName =
        typeof record?.fileName === 'string' && record.fileName.trim()
            ? path.posix.basename(record.fileName.trim()).slice(0, 128)
            : null;
    const error =
        status === 'error'
            ? String(record?.error || 'BackupFailed')
                  .replace(/[^A-Za-z0-9_.:-]/g, '')
                  .slice(0, 120) || 'BackupFailed'
            : null;
    const normalized = { status, at, fileName, error };
    await queryFn(
        `INSERT INTO public.app_settings (key, value, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (key) DO UPDATE SET
             value = EXCLUDED.value,
             updated_at = NOW()`,
        [DB_BACKUP_LAST_STATUS_KEY, JSON.stringify(normalized)],
    );
    return normalized;
}

async function isJobStatusDoneInS3(
    statusKey,
    s3GetBuffer,
    logWarn = console.warn,
) {
    if (!statusKey || typeof s3GetBuffer !== 'function') {
        return false;
    }
    try {
        const raw = await s3GetBuffer(statusKey);
        if (!raw || raw.length === 0) {
            return false;
        }
        const parsed = JSON.parse(raw.toString('utf8'));
        return Boolean(parsed && parsed.status === 'done');
    } catch (err) {
        if (
            err?.code !== 'NoSuchKey' &&
            err?.$metadata?.httpStatusCode !== 404
        ) {
            logWarn(
                '[photo-worker] Could not inspect S3 status before cleanup:',
                formatSafeWorkerErrorSummary(err),
            );
        }
        return false;
    }
}

async function retryDbOp(
    label,
    fn,
    {
        maxAttempts = DB_ACK_MAX_ATTEMPTS,
        baseDelayMs = DB_ACK_BASE_DELAY_MS,
    } = {},
) {
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
            return await fn();
        } catch (err) {
            lastErr = err;
            if (attempt >= maxAttempts) {
                throw err;
            }
            const waitMs = baseDelayMs * 2 ** (attempt - 1);
            console.warn(
                `[photo-worker] ${label} failed (attempt ${attempt}/${maxAttempts}), retrying in ${waitMs}ms:`,
                formatSafeWorkerErrorSummary(err),
            );
            await sleep(waitMs);
        }
    }
    throw lastErr;
}

function scheduleDelayedDrain(delayMs) {
    if (isShuttingDown) {
        return;
    }
    const waitMs = Math.max(50, Math.floor(Number(delayMs) || 0) + 50);
    const timer = setTimeout(() => {
        delayedDrainTimers.delete(timer);
        if (!isShuttingDown) {
            void drainQueue();
        }
    }, waitMs);
    if (typeof timer.unref === 'function') {
        timer.unref();
    }
    delayedDrainTimers.add(timer);
}

function normalizeJobType(payload) {
    return String(payload?.jobType || payload?.type || 'photo-upload')
        .trim()
        .toLowerCase();
}

export async function handleDroppedJob(payload, jobType, deps = {}) {
    const s3Delete = deps.deleteFromS3 || deleteFromS3;
    const s3Upload = deps.uploadToS3 || uploadToS3;
    const s3GetBuffer =
        deps.getObjectBufferFromS3 !== undefined
            ? deps.getObjectBufferFromS3
            : deps.uploadToS3 || deps.deleteFromS3
              ? null
              : getObjectBufferFromS3;
    const writeProgress = deps.setJobProgress || setJobProgress;
    const persistBackupStatus =
        deps.saveDbBackupLastStatus !== undefined
            ? deps.saveDbBackupLastStatus
            : deps.query
              ? (record) =>
                    saveDbBackupLastStatus(record, { query: deps.query })
              : deps.deleteFromS3 || deps.uploadToS3
                ? null
                : saveDbBackupLastStatus;
    const logWarn = deps.warn || console.warn;
    const logError = deps.error || console.error;

    const normalizedType = String(jobType || '')
        .trim()
        .toLowerCase();
    if (normalizedType === DB_BACKUP_JOB_TYPE) {
        if (typeof persistBackupStatus === 'function') {
            try {
                await persistBackupStatus({
                    status: 'error',
                    at: new Date().toISOString(),
                    fileName: null,
                    error: 'MaxAttemptsExceeded',
                });
            } catch (statusErr) {
                logWarn(
                    '[photo-worker] Failed to persist dropped DB backup status:',
                    formatSafeWorkerErrorSummary(statusErr),
                );
            }
        }
        logWarn(
            '[photo-worker] DB backup job dropped after max attempts; no media touched',
            { jobType: normalizedType },
        );
        return { alreadyDone: false };
    }
    const isVideo = normalizedType === 'video-upload';
    const isReorder = normalizedType === 'gallery-reorder';
    const isReconcile = normalizedType === 'gallery-reconcile';
    const statusKey = String(payload?.statusKey || '').trim();

    // Если предыдущая попытка уже завершилась и записала status='done' в S3
    // (например, упало только подтверждение completeJob в БД), НЕ перетираем
    // done -> error и НЕ удаляем готовые производные файлы!
    if (await isJobStatusDoneInS3(statusKey, s3GetBuffer, logWarn)) {
        logWarn(
            '[photo-worker] Dropped job already completed in S3; preserving outputs and done status',
            { jobType: normalizedType },
        );
        return { alreadyDone: true };
    }

    if (statusKey) {
        const errPayload = {
            status: 'error',
            kind: isVideo
                ? 'video'
                : isReorder
                  ? 'reorder'
                  : isReconcile
                    ? 'reconcile'
                    : 'photo',
            stage: 'error',
            resolution: null,
            progress: 0,
            finishedAt: new Date().toISOString(),
            error: isVideo
                ? 'Превышено число попыток обработки видео'
                : isReorder
                  ? 'Превышено число попыток перестановки'
                  : isReconcile
                    ? 'Превышено число попыток восстановления'
                    : 'Превышено число попыток обработки файла',
        };
        try {
            await writeProgress(statusKey, errPayload);
        } catch (err) {
            logError(
                '[photo-worker] Failed to write dropped status to Redis:',
                err.message,
            );
        }
        try {
            await s3Upload(
                Buffer.from(JSON.stringify(errPayload)),
                statusKey,
                'application/json',
            );
        } catch (err) {
            logError(
                '[photo-worker] Failed to write dropped status to S3:',
                err.message,
            );
        }
    }

    const keysToDelete = new Set();
    const folderPath = String(payload?.folderPath || '').trim();
    const baseName = String(payload?.baseName || '').trim();

    if (isVideo) {
        const sourceKey = String(payload?.sourceKey || '').trim();
        const originalVideoKey = String(payload?.originalVideoKey || '').trim();
        const coverSourceKey = String(payload?.coverSourceKey || '').trim();
        const bareName = String(
            payload?.bareName || baseName.replace(/^video_/, ''),
        ).trim();

        // НИКОГДА не удаляем original_video/ (исходник пользователя) при сбросе задачи
        // после OOM/повторов — чистим только временные processing/source/ (с неочищенным GPS),
        // processing/cover/ и неполные производные preview/ + video_*.
        if (
            sourceKey &&
            payload?.cleanupSource &&
            sourceKey !== originalVideoKey &&
            sourceKey.startsWith('processing/source/')
        ) {
            keysToDelete.add(sourceKey);
        }
        if (coverSourceKey && coverSourceKey.startsWith('processing/cover/')) {
            keysToDelete.add(coverSourceKey);
        }
        if (folderPath && baseName) {
            keysToDelete.add(`preview/${folderPath}/${baseName}.webp`);
        }
        if (folderPath && bareName) {
            keysToDelete.add(`video_1440/${folderPath}/${bareName}.mp4`);
            keysToDelete.add(`video_1080/${folderPath}/${bareName}.mp4`);
            keysToDelete.add(`video_720/${folderPath}/${bareName}.mp4`);
        }
        logWarn(
            '[photo-worker] ALERT: Video job dropped after max attempts; original_video/ preserved for recovery',
            {
                folderPath,
                baseName,
                originalVideoKey: originalVideoKey || null,
                sourceKey: sourceKey || null,
            },
        );
    } else if (normalizedType === 'photo-upload') {
        const sourceKey = String(payload?.sourceKey || '').trim();
        const originalKey = String(payload?.originalKey || '').trim();
        if (
            sourceKey &&
            !hasUnsafeKeyChars(sourceKey) &&
            payload?.cleanupSource &&
            sourceKey !== originalKey &&
            sourceKey.startsWith('processing/source/')
        ) {
            keysToDelete.add(sourceKey);
        }
        if (
            folderPath &&
            baseName &&
            !hasUnsafeKeyChars(folderPath) &&
            !hasUnsafeKeyChars(baseName) &&
            !baseName.includes('/')
        ) {
            keysToDelete.add(`preview/${folderPath}/${baseName}.webp`);
            keysToDelete.add(`screen-1280/${folderPath}/${baseName}.webp`);
            keysToDelete.add(`screen-1920/${folderPath}/${baseName}.webp`);
            keysToDelete.add(`screen-2560/${folderPath}/${baseName}.webp`);
        }
    } else if (isReorder) {
        // НИКОГДА не удаляем processing/reorder/tmp/... при сбросе задачи:
        // при прерванной перестановке (swap 1<->2) tmp/ может содержать
        // единственную оставшуюся копию перезаписанного фото/видео.
        const reorderJobId = String(payload?.jobId || '').trim();
        const tmpPrefix =
            folderPath && reorderJobId
                ? `processing/reorder/tmp/${folderPath}/${reorderJobId}/`
                : null;
        logWarn(
            '[photo-worker] ALERT: Reorder job dropped after max attempts; retaining tmpPrefix intact in S3 for safe recovery',
            {
                folderPath: folderPath || null,
                jobId: reorderJobId || null,
                tmpPrefix,
            },
        );
    }

    let deletedPreview = false;
    for (const key of keysToDelete) {
        if (key.startsWith('preview/')) {
            deletedPreview = true;
        }
        try {
            await s3Delete(key);
        } catch (err) {
            logError(
                '[photo-worker] Failed to cleanup dropped job S3 key:',
                key,
                err.message,
            );
        }
    }

    if (deletedPreview && folderPath && !hasUnsafeKeyChars(folderPath)) {
        const syncCard =
            deps.syncCardByPath !== undefined
                ? deps.syncCardByPath
                : deps.deleteFromS3
                  ? null
                  : syncCardByPath;
        if (typeof syncCard === 'function') {
            try {
                await syncCard(folderPath);
            } catch (err) {
                logError(
                    '[photo-worker] Failed to sync card after dropped job cleanup:',
                    formatSafeWorkerErrorSummary(err),
                );
            }
        }
    }

    return { alreadyDone: false };
}

export async function executeClaimedJob(job, deps = {}) {
    const maxAttempts = deps.maxAttempts ?? JOB_MAX_ATTEMPTS;
    const retryBaseMs = deps.retryBaseMs ?? jobRetryBaseMs;
    const processJob = deps.processPhotoJob || processPhotoJob;
    const ackJob = deps.completeJob || completeJob;
    const requeueJob = deps.requeueJobWithDelay || requeueJobWithDelay;
    const s3GetBuffer =
        deps.getObjectBufferFromS3 !== undefined
            ? deps.getObjectBufferFromS3
            : deps.processPhotoJob
              ? null
              : getObjectBufferFromS3;
    const persistBackupStatus =
        deps.saveDbBackupLastStatus !== undefined
            ? deps.saveDbBackupLastStatus
            : deps.query
              ? (record) =>
                    saveDbBackupLastStatus(record, { query: deps.query })
              : deps.runDbBackupToS3 || deps.processPhotoJob
                ? null
                : saveDbBackupLastStatus;
    const onDropped =
        deps.handleDroppedJob ||
        ((droppedPayload, droppedType) =>
            handleDroppedJob(droppedPayload, droppedType, {
                ...(deps.getObjectBufferFromS3 !== undefined
                    ? { getObjectBufferFromS3: deps.getObjectBufferFromS3 }
                    : {}),
                ...(deps.deleteFromS3 !== undefined
                    ? { deleteFromS3: deps.deleteFromS3 }
                    : {}),
                ...(deps.uploadToS3 !== undefined
                    ? { uploadToS3: deps.uploadToS3 }
                    : {}),
                ...(deps.setJobProgress !== undefined
                    ? { setJobProgress: deps.setJobProgress }
                    : {}),
                ...(deps.syncCardByPath !== undefined
                    ? { syncCardByPath: deps.syncCardByPath }
                    : {}),
                ...(persistBackupStatus !== undefined
                    ? { saveDbBackupLastStatus: persistBackupStatus }
                    : {}),
            }));
    const onScheduleRetry = deps.scheduleDelayedDrain || scheduleDelayedDrain;
    const checkShuttingDown = deps.isShuttingDown || (() => isShuttingDown);
    const signal = deps.signal || null;
    const dbRetryOpts = {
        maxAttempts: deps.dbAckMaxAttempts ?? DB_ACK_MAX_ATTEMPTS,
        baseDelayMs: deps.dbAckBaseDelayMs ?? DB_ACK_BASE_DELAY_MS,
    };

    const payload = job.payload || {};
    const jobType = normalizeJobType(payload);
    const lockToken = job.lock_token || null;
    const ackWithRetry = () =>
        retryDbOp(
            'completeJob',
            () => (lockToken ? ackJob(job.id, lockToken) : ackJob(job.id)),
            dbRetryOpts,
        );
    const requeueWithRetry = (delayMs) =>
        retryDbOp(
            'requeueJobWithDelay',
            () =>
                lockToken
                    ? requeueJob(job.id, delayMs, lockToken)
                    : requeueJob(job.id, delayMs),
            dbRetryOpts,
        );

    if (job.attempts > maxAttempts) {
        console.error('[photo-worker] Job exceeded attempts, dropping', {
            jobId: job.id,
            jobType,
            attempts: job.attempts,
            maxAttempts,
        });
        const dropRes = await onDropped(payload, jobType);
        let acked;
        try {
            acked = await ackWithRetry();
        } catch (ackErr) {
            console.error('[photo-worker] Failed to ack dropped job:', {
                jobId: job.id,
                jobType,
                error: formatSafeWorkerErrorSummary(ackErr),
            });
            return {
                action: 'ack_failed',
                dropped: true,
                ...(dropRes?.alreadyDone ? { alreadyDone: true } : {}),
            };
        }
        if (acked === false) {
            console.warn('[photo-worker] Job lock lost before dropped ack', {
                jobId: job.id,
                jobType,
            });
            return { action: 'lock_lost' };
        }
        return {
            action: 'dropped',
            ...(dropRes?.alreadyDone ? { alreadyDone: true } : {}),
        };
    }

    const statusKey = String(payload?.statusKey || '').trim();
    if (
        job.attempts > 1 &&
        statusKey &&
        (await isJobStatusDoneInS3(statusKey, s3GetBuffer))
    ) {
        console.warn(
            '[photo-worker] Reclaimed job already completed in S3; skipping duplicate run',
            { jobId: job.id, jobType, attempt: job.attempts },
        );
        let acked;
        try {
            acked = await ackWithRetry();
        } catch (ackErr) {
            console.error(
                '[photo-worker] Failed to ack already-completed job:',
                {
                    jobId: job.id,
                    jobType,
                    error: formatSafeWorkerErrorSummary(ackErr),
                },
            );
            return { action: 'ack_failed', alreadyDone: true };
        }
        if (acked === false) {
            console.warn(
                '[photo-worker] Job lock lost before already-done ack',
                { jobId: job.id, jobType },
            );
            return { action: 'lock_lost', alreadyDone: true };
        }
        return { action: 'completed', alreadyDone: true };
    }

    const startedAtMs = Date.now();
    let result;
    try {
        if (jobType === DB_BACKUP_JOB_TYPE) {
            const runBackup = deps.runDbBackupToS3 || runDbBackupToS3;
            const heartbeat = startJobLockHeartbeat({
                jobId: job.id,
                lockToken,
                signal,
                touchJobLock: deps.touchJobLock || touchJobLock,
                logPrefix: '[db-backup]',
            });
            try {
                result = await runBackup(
                    {
                        triggeredBy: payload?.triggeredBy || 'worker',
                    },
                    { signal: heartbeat.signal },
                );
            } catch (backupErr) {
                if (heartbeat.isLockLost()) {
                    throw heartbeat.getLockLostError();
                }
                throw backupErr;
            } finally {
                heartbeat.stop();
            }
            if (heartbeat.isLockLost()) {
                throw heartbeat.getLockLostError();
            }
        } else {
            result = await processJob(payload, {
                jobId: job.id,
                lockToken,
                signal,
                attempt: job.attempts,
                maxAttempts,
            });
        }
    } catch (err) {
        if (err?.code === 'JOB_LOCK_LOST') {
            console.warn(
                '[photo-worker] Job aborted after losing lock ownership',
                { jobId: job.id, jobType },
            );
            return { action: 'lock_lost' };
        }

        if (
            checkShuttingDown() &&
            (signal?.aborted || err?.name === 'AbortError')
        ) {
            // задача будет возвращена в очередь в gracefulShutdown
            return { action: 'shutdown-abort' };
        }

        const permanent = isPermanentJobError(err);
        if (!permanent && job.attempts < maxAttempts) {
            const delayMs = retryBaseMs * 2 ** Math.max(0, job.attempts - 1);
            console.warn(
                '[photo-worker] Transient job error, requeuing with backoff',
                {
                    jobId: job.id,
                    jobType,
                    attempt: job.attempts,
                    maxAttempts,
                    delayMs,
                    error: formatSafeWorkerErrorSummary(err),
                },
            );
            await requeueWithRetry(delayMs);
            onScheduleRetry(delayMs);
            return { action: 'requeued', delayMs };
        }

        console.error('[photo-worker] Job failed permanently:', {
            jobId: job.id,
            jobType,
            attempt: job.attempts,
            maxAttempts,
            permanent,
            error: formatSafeWorkerErrorSummary(err),
        });
        if (
            jobType === DB_BACKUP_JOB_TYPE &&
            typeof persistBackupStatus === 'function'
        ) {
            try {
                await persistBackupStatus({
                    status: 'error',
                    at: new Date().toISOString(),
                    fileName: null,
                    error: formatSafeWorkerErrorSummary(err),
                });
            } catch (statusErr) {
                console.warn(
                    '[photo-worker] Failed to persist DB backup failure status:',
                    formatSafeWorkerErrorSummary(statusErr),
                );
            }
        }
        const acked = await ackWithRetry();
        if (acked === false) {
            console.warn('[photo-worker] Job lock lost before failed job ack', {
                jobId: job.id,
                jobType,
            });
            return { action: 'lock_lost', permanent };
        }
        return { action: 'failed', permanent };
    }

    const durationMs = Math.max(0, Date.now() - startedAtMs);
    if (jobType === DB_BACKUP_JOB_TYPE) {
        if (typeof persistBackupStatus === 'function') {
            try {
                await persistBackupStatus({
                    status: 'ok',
                    at: result?.createdAt || new Date().toISOString(),
                    fileName: result?.fileName || null,
                    error: null,
                });
            } catch (statusErr) {
                console.warn(
                    '[photo-worker] Failed to persist DB backup success status:',
                    formatSafeWorkerErrorSummary(statusErr),
                );
            }
        }
        console.log('[photo-worker] DB backup job completed', {
            jobId: job.id,
            jobType,
            durationMs,
            sizeBytes: Number(result?.sizeBytes) || 0,
            encrypted: Boolean(result?.encrypted),
            prunedCount: Number(result?.prunedCount) || 0,
        });
    } else if (jobType !== 'photo-upload') {
        console.log('[photo-worker] Job completed', {
            jobId: job.id,
            jobType,
            durationMs,
            itemCount: extractSafeItemCount(result),
        });
    }

    let acked;
    try {
        acked = await ackWithRetry();
    } catch (ackErr) {
        // Обработка уже завершилась и записала готовые файлы/статус 'done'.
        // Не попадаем в ветку ошибок обработки и не перезаписываем statusKey.
        console.error(
            '[photo-worker] Job succeeded, but DB completion ack failed:',
            {
                jobId: job.id,
                jobType,
                durationMs,
                error: formatSafeWorkerErrorSummary(ackErr),
            },
        );
        return { action: 'ack_failed', result };
    }

    if (acked === false) {
        console.warn('[photo-worker] Job lock lost before completion ack', {
            jobId: job.id,
            jobType,
            durationMs,
        });
        return { action: 'lock_lost', result };
    }

    return { action: 'completed', result };
}

export function resolveJobOutcome(action) {
    if (
        action === 'completed' ||
        action === 'dropped' ||
        action === 'lock_lost' ||
        action === 'ack_failed'
    ) {
        return 'done';
    }
    if (action === 'requeued') {
        return 'requeued';
    }
    if (action === 'failed') {
        return 'failed';
    }
    if (action === 'shutdown-abort') {
        return 'shutdown-abort';
    }
    return 'done';
}

export function shouldReleaseJobOnShutdown(outcome) {
    return outcome === 'shutdown-abort' || outcome === 'running';
}

export async function claimJobForWorker(deps = {}) {
    const checkShuttingDown = deps.isShuttingDown || (() => isShuttingDown);
    const claim = deps.claimNextJob || claimNextJob;
    const release = deps.releaseJob || releaseJob;

    if (checkShuttingDown()) {
        return null;
    }
    const job = await claim();
    if (!job) {
        return null;
    }
    if (checkShuttingDown()) {
        try {
            await (job.lock_token
                ? release(job.id, job.lock_token)
                : release(job.id));
        } catch (err) {
            console.error(
                '[photo-worker] Failed to release job claimed during shutdown:',
                err.message,
            );
        }
        return null;
    }
    return job;
}

export async function finalizeShutdownJob(activeJob, deps = {}) {
    if (!activeJob || !activeJob.id) {
        return false;
    }
    if (!shouldReleaseJobOnShutdown(activeJob.outcome)) {
        return false;
    }
    const release = deps.releaseJob || releaseJob;
    try {
        await (activeJob.lockToken
            ? release(activeJob.id, activeJob.lockToken)
            : release(activeJob.id));
        return true;
    } catch (err) {
        console.error('[photo-worker] Failed to release job:', err.message);
        return false;
    }
}

async function runJob(job) {
    const jobState = {
        id: job.id,
        lockToken: job.lock_token || null,
        abort: new AbortController(),
        outcome: 'running',
        promise: null,
    };
    const { signal } = jobState.abort;
    jobState.promise = executeClaimedJob(job, { signal }).then(
        (res) => {
            jobState.outcome = resolveJobOutcome(res?.action);
            return res;
        },
        (err) => {
            jobState.outcome = isShuttingDown ? 'shutdown-abort' : 'failed';
            throw err;
        },
    );
    currentJobState = jobState;

    try {
        await jobState.promise;
    } finally {
        if (currentJobState === jobState) {
            currentJobState = null;
        }
    }
}

// Обрабатываем задачи по одной, пока очередь не опустеет.
// Каждая задача выполняется под workerExclusiveChain, чтобы softDeleteSweeper
// и galleryCacheRefresher не могли пересечься с активной задачей.
async function drainQueue() {
    if (draining) {
        drainRequested = true;
        return;
    }
    draining = true;
    try {
        do {
            drainRequested = false;
            while (!isShuttingDown) {
                const hadJob = await runWithWorkerMutex(async () => {
                    if (isShuttingDown) {
                        return false;
                    }
                    const claimPromise = claimJobForWorker();
                    pendingClaimPromise = claimPromise;
                    let job = null;
                    try {
                        job = await claimPromise;
                    } finally {
                        if (pendingClaimPromise === claimPromise) {
                            pendingClaimPromise = null;
                        }
                    }
                    if (!job) {
                        return false;
                    }
                    await runJob(job);
                    return true;
                });
                if (!hadJob) {
                    break;
                }
            }
        } while (drainRequested && !isShuttingDown);
    } catch (err) {
        console.error('[photo-worker] Queue error:', err.message);
    } finally {
        draining = false;
    }
}

async function subscribe() {
    while (!isShuttingDown) {
        try {
            stopListening = await listenForJobs(
                () => void drainQueue(),
                (err) => {
                    console.error(
                        '[photo-worker] Queue listener lost:',
                        err.message,
                    );
                    stopListening = null;
                    if (!isShuttingDown) {
                        void sleep(retryDelayMs).then(subscribe);
                    }
                },
            );
            console.log('[photo-worker] Listening for jobs in PostgreSQL');
            void drainQueue();
            return;
        } catch (err) {
            console.error(
                `[photo-worker] PostgreSQL unavailable. Retry in ${retryDelayMs}ms.`,
                err.message,
            );
            await sleep(retryDelayMs);
        }
    }
}

function parseBackupItemTimestampMs(item) {
    if (item?.lastModified) {
        const parsed = Date.parse(item.lastModified);
        if (Number.isFinite(parsed)) {
            return parsed;
        }
    }
    const match =
        /^gallery-(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})(\d{2})\./.exec(
            String(item?.name || ''),
        );
    if (!match) {
        return NaN;
    }
    return Date.UTC(
        Number(match[1]),
        Number(match[2]) - 1,
        Number(match[3]),
        Number(match[4]),
        Number(match[5]),
        Number(match[6]),
    );
}

/**
 * Лёгкий планировщик автоматических бэкапов БД в S3:
 * после стартовой паузы (2 мин) проверяет возраст последнего бэкапа в S3 и
 * ставит single-flight задачу db-backup не чаще раза в DB_BACKUP_INTERVAL_HOURS.
 */
export function startDbBackupScheduler(deps = {}) {
    const env = deps.env || process.env;
    const isEnabledFn =
        deps.isDbBackupS3Enabled || (() => isDbBackupS3Enabled(env));
    if (!isEnabledFn()) {
        if (!deps.isDbBackupS3Enabled && isDbBackupBlockedByMissingKey(env)) {
            const logWarn = deps.warn || console.warn;
            logWarn(
                '[db-backup] Scheduled S3 database backups skipped (encryption_key_missing): set DB_BACKUP_ENCRYPTION_KEY (e.g. openssl rand -hex 32) or explicitly opt in with DB_BACKUP_ALLOW_UNENCRYPTED=true',
            );
            const persistStatus =
                deps.saveDbBackupLastStatus !== undefined
                    ? deps.saveDbBackupLastStatus
                    : deps.query
                      ? (record) =>
                            saveDbBackupLastStatus(record, {
                                query: deps.query,
                            })
                      : saveDbBackupLastStatus;
            if (typeof persistStatus === 'function') {
                void Promise.resolve()
                    .then(() =>
                        persistStatus({
                            status: 'error',
                            at: new Date().toISOString(),
                            fileName: null,
                            error: 'encryption_key_missing',
                        }),
                    )
                    .catch((statusErr) => {
                        logWarn(
                            '[db-backup] Failed to persist encryption_key_missing status:',
                            formatSafeWorkerErrorSummary(statusErr),
                        );
                    });
            }
        }
        return async () => {};
    }

    const getConfigFn =
        deps.getDbBackupConfig || (() => getDbBackupConfig(env));
    const listBackupsFn =
        deps.listS3DbBackups || (() => listS3DbBackups({ env }));
    const enqueueFn =
        deps.publishDbBackupJobSingleFlight || publishDbBackupJobSingleFlight;
    const nowFn = deps.now || (() => Date.now());
    const initialDelayMs =
        Number.isFinite(Number(deps.initialDelayMs)) &&
        Number(deps.initialDelayMs) >= 0
            ? Math.floor(Number(deps.initialDelayMs))
            : DB_BACKUP_SCHEDULER_INITIAL_DELAY_MS;

    const config = getConfigFn();
    const intervalMs = Math.max(1, config.intervalHours) * 60 * 60 * 1000;
    const checkIntervalMs =
        Number.isFinite(Number(deps.checkIntervalMs)) &&
        Number(deps.checkIntervalMs) > 0
            ? Math.floor(Number(deps.checkIntervalMs))
            : Math.min(intervalMs, DB_BACKUP_SCHEDULER_CHECK_INTERVAL_MS);

    let startupTimer = null;
    let periodicTimer = null;
    let activeTick = null;
    let stopped = false;

    const checkAndEnqueue = async () => {
        if (stopped || activeTick) {
            return activeTick;
        }
        activeTick = (async () => {
            try {
                const backups = await listBackupsFn();
                const latestTs =
                    Array.isArray(backups) && backups.length > 0
                        ? parseBackupItemTimestampMs(backups[0])
                        : NaN;
                const ageMs = Number.isFinite(latestTs)
                    ? nowFn() - latestTs
                    : Infinity;
                if (ageMs >= intervalMs) {
                    const res = await enqueueFn({ triggeredBy: 'schedule' });
                    if (res?.enqueued) {
                        console.log(
                            '[db-backup] Enqueued scheduled S3 database backup job',
                            {
                                jobId: res.jobId,
                                intervalHours: config.intervalHours,
                            },
                        );
                    }
                }
            } catch (err) {
                if (!stopped) {
                    console.error(
                        '[db-backup] Scheduler check failed:',
                        formatSafeWorkerErrorSummary(err),
                    );
                }
            } finally {
                activeTick = null;
            }
        })();
        return activeTick;
    };

    startupTimer = setTimeout(() => {
        startupTimer = null;
        if (stopped) {
            return;
        }
        void checkAndEnqueue();
        periodicTimer = setInterval(() => {
            void checkAndEnqueue();
        }, checkIntervalMs);
        if (typeof periodicTimer.unref === 'function') {
            periodicTimer.unref();
        }
    }, initialDelayMs);
    if (typeof startupTimer.unref === 'function') {
        startupTimer.unref();
    }

    return async function stopScheduler() {
        stopped = true;
        if (startupTimer) {
            clearTimeout(startupTimer);
            startupTimer = null;
        }
        if (periodicTimer) {
            clearInterval(periodicTimer);
            periodicTimer = null;
        }
        if (activeTick) {
            await activeTick;
        }
    };
}

/** Периодическая очистка просроченных/отозванных гостевых share/drop ссылок и журнала applied_rename_jobs (раз в 6 ч). */
export function startShareLinksPruner(deps = {}) {
    const pruneFn = deps.pruneExpiredShareLinks || pruneExpiredShareLinks;
    const pruneDropsFn =
        deps.pruneExpiredDropLinks !== undefined
            ? deps.pruneExpiredDropLinks
            : deps.pruneExpiredShareLinks
              ? null
              : pruneExpiredDropLinks;
    const pruneRenameJobsFn =
        deps.pruneAppliedRenameJobs !== undefined
            ? deps.pruneAppliedRenameJobs
            : deps.pruneExpiredShareLinks
              ? null
              : pruneAppliedRenameJobs;
    const initialDelayMs =
        Number.isFinite(Number(deps.initialDelayMs)) &&
        Number(deps.initialDelayMs) >= 0
            ? Math.floor(Number(deps.initialDelayMs))
            : sweeperInitialDelayMs;
    const intervalMs =
        Number.isFinite(Number(deps.intervalMs)) && Number(deps.intervalMs) > 0
            ? Math.floor(Number(deps.intervalMs))
            : SHARE_LINKS_PRUNE_INTERVAL_MS;

    let startupTimer = null;
    let periodicTimer = null;
    let activeRun = null;
    let stopped = false;

    const runOnce = async () => {
        if (stopped || activeRun) {
            return activeRun;
        }
        activeRun = (async () => {
            try {
                const pruned = await pruneFn();
                if (pruned > 0) {
                    console.log(
                        `[share-pruner] Pruned ${pruned} expired/revoked share links`,
                    );
                }
            } catch (err) {
                if (!stopped) {
                    console.error(
                        '[share-pruner] Prune failed:',
                        formatSafeWorkerErrorSummary(err),
                    );
                }
            }
            if (typeof pruneDropsFn === 'function' && !stopped) {
                try {
                    const prunedDrops = await pruneDropsFn();
                    if (prunedDrops > 0) {
                        console.log(
                            `[share-pruner] Pruned ${prunedDrops} expired/revoked drop links`,
                        );
                    }
                } catch (err) {
                    if (!stopped) {
                        console.error(
                            '[share-pruner] Drop links prune failed:',
                            formatSafeWorkerErrorSummary(err),
                        );
                    }
                }
            }
            if (typeof pruneRenameJobsFn === 'function' && !stopped) {
                try {
                    const prunedRenameJobs = await pruneRenameJobsFn();
                    if (prunedRenameJobs > 0) {
                        console.log(
                            `[share-pruner] Pruned ${prunedRenameJobs} old applied_rename_jobs entries`,
                        );
                    }
                } catch (err) {
                    if (!stopped) {
                        console.error(
                            '[share-pruner] applied_rename_jobs prune failed:',
                            formatSafeWorkerErrorSummary(err),
                        );
                    }
                }
            }
            activeRun = null;
        })();
        return activeRun;
    };

    startupTimer = setTimeout(() => {
        startupTimer = null;
        if (stopped) {
            return;
        }
        void runOnce();
        periodicTimer = setInterval(() => {
            void runOnce();
        }, intervalMs);
        if (typeof periodicTimer.unref === 'function') {
            periodicTimer.unref();
        }
    }, initialDelayMs);
    if (typeof startupTimer.unref === 'function') {
        startupTimer.unref();
    }

    return async function stopPruner() {
        stopped = true;
        if (startupTimer) {
            clearTimeout(startupTimer);
            startupTimer = null;
        }
        if (periodicTimer) {
            clearInterval(periodicTimer);
            periodicTimer = null;
        }
        if (activeRun) {
            await activeRun;
        }
    };
}

export async function raceWithTimeout(promise, timeoutMs, label = null) {
    let timer = null;
    try {
        return await Promise.race([
            Promise.resolve(promise),
            new Promise((resolve) => {
                timer = setTimeout(() => {
                    if (label) {
                        console.warn(
                            `[photo-worker] Shutdown step timed out after ${timeoutMs}ms: ${label}`,
                        );
                    }
                    resolve('timeout');
                }, timeoutMs);
            }),
        ]);
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
    }
}

export async function finalizeShutdownResources(activeJob, deps = {}) {
    const finalizeJob =
        deps.finalizeShutdownJob || ((job) => finalizeShutdownJob(job));
    const closeRedis = deps.closeRedisClient || closeRedisClient;
    const endPool = deps.endPool || (() => pool.end());
    const finalizeTimeoutMs =
        deps.finalizeTimeoutMs ?? SHUTDOWN_FINALIZE_TIMEOUT_MS;
    const cleanupTimeoutMs =
        deps.cleanupTimeoutMs ?? SHUTDOWN_CLEANUP_TIMEOUT_MS;

    const finalizeResult = await raceWithTimeout(
        Promise.resolve()
            .then(() => finalizeJob(activeJob))
            .catch(() => false),
        finalizeTimeoutMs,
        'finalizeShutdownJob',
    );
    const cleanupResult = await raceWithTimeout(
        Promise.allSettled([
            Promise.resolve()
                .then(() => closeRedis())
                .catch(() => {}),
            Promise.resolve()
                .then(() => endPool())
                .catch(() => {}),
        ]),
        cleanupTimeoutMs,
        'closeRedisAndPool',
    );
    return {
        finalizeTimedOut: finalizeResult === 'timeout',
        cleanupTimedOut: cleanupResult === 'timeout',
    };
}

async function gracefulShutdown(signal, exitCode = 0) {
    if (exitCode !== 0) {
        shutdownExitCode = exitCode;
    }
    if (isShuttingDown) {
        return;
    }
    isShuttingDown = true;
    console.log(`[photo-worker] Received ${signal}, shutting down...`);

    try {
        if (pollTimer) {
            clearInterval(pollTimer);
        }
        if (orphanCleanupTimer) {
            clearInterval(orphanCleanupTimer);
        }
        for (const timer of delayedDrainTimers) {
            clearTimeout(timer);
        }
        delayedDrainTimers.clear();

        // Немедленно прерываем активный ffmpeg / S3-стрим параллельно с остановкой фоновых задач,
        // чтобы успеть освободить задачу в БД до истечения Docker stop_grace_period.
        const activeJob = currentJobState;
        if (activeJob?.abort) {
            activeJob.abort.abort();
        }

        const stopTasksPromise = Promise.allSettled(
            [
                stopSoftDeleteSweeper,
                stopMultipartSweeper,
                stopGalleryCacheRefresher,
                stopPushBatchWorker,
                stopAuditLogPruner,
                stopDbBackupScheduler,
                stopShareLinksPruner,
                stopListening,
            ]
                .filter(Boolean)
                .map((stop) =>
                    Promise.resolve()
                        .then(() => stop())
                        .catch((err) => {
                            console.error(
                                '[photo-worker] Failed to stop background task:',
                                err,
                            );
                        }),
                ),
        );

        const waitJobPromise = activeJob?.promise
            ? activeJob.promise.catch(() => {})
            : Promise.resolve();
        const waitClaimPromise = pendingClaimPromise
            ? pendingClaimPromise.catch(() => {})
            : Promise.resolve();

        await Promise.race([
            Promise.all([stopTasksPromise, waitJobPromise, waitClaimPromise]),
            sleep(SHUTDOWN_JOB_GRACE_MS),
        ]);

        // Возвращаем задачу в очередь ТОЛЬКО если она реально прервалась из-за shutdown
        // или всё ещё выполняется после grace timeout — не перетираем backoff requeueJobWithDelay.
        // Ограничиваем финализацию и закрытие Redis/PG тайм-аутами, чтобы воркер
        // гарантированно завершился до Docker SIGKILL (stop_grace_period: 20s).
        await finalizeShutdownResources(activeJob);
    } finally {
        process.exit(shutdownExitCode);
    }
}

export function createFatalProcessHandlers(
    shutdownFn = gracefulShutdown,
    logError = console.error,
) {
    return {
        onUnhandledRejection(reason) {
            logError(
                '[photo-worker] Unhandled promise rejection:',
                formatSafeWorkerErrorSummary(reason),
            );
            void shutdownFn('unhandledRejection', 1);
        },
        onUncaughtException(err) {
            logError(
                '[photo-worker] Uncaught exception:',
                formatSafeWorkerErrorSummary(err),
            );
            void shutdownFn('uncaughtException', 1);
        },
    };
}

const fatalProcessHandlers = createFatalProcessHandlers(gracefulShutdown);

process.on('SIGINT', () => {
    void gracefulShutdown('SIGINT', 0);
});
process.on('SIGTERM', () => {
    void gracefulShutdown('SIGTERM', 0);
});
process.on('unhandledRejection', fatalProcessHandlers.onUnhandledRejection);
process.on('uncaughtException', fatalProcessHandlers.onUncaughtException);

async function main() {
    try {
        await ensureSchema();
    } catch (err) {
        console.error('[photo-worker] Schema migration failed:', err.message);
    }

    try {
        const cleanedLocks = await cleanupStaleSweepLocks(SWEEP_LOCK_STALE_MS);
        if (cleanedLocks > 0) {
            console.log(
                `[photo-worker] Cleaned ${cleanedLocks} stale soft-delete sweep locks`,
            );
        }
    } catch (err) {
        console.error(
            '[photo-worker] Failed to cleanup stale sweep locks:',
            err.message,
        );
    }

    // Чистим только директории воркера (gallery-video- / gallery-decode-),
    // чтобы при общем /tmp с HTTP backend не задеть активные gallery-upload-,
    // а при старте дополнительного воркера не удалить активный транскод другого процесса.
    const cleaned = await cleanupOrphanTempDirs(
        STARTUP_ORPHAN_TMP_MIN_AGE_MS,
        os.tmpdir(),
        {
            pattern: WORKER_ORPHAN_TMP_RE,
        },
    );
    const cleanedBackupTmp = await cleanupOrphanTempDirs(
        STARTUP_ORPHAN_TMP_MIN_AGE_MS,
        os.tmpdir(),
        {
            pattern: DB_BACKUP_ORPHAN_TMP_RE,
        },
    );
    if (cleaned + cleanedBackupTmp > 0) {
        console.log(
            `[photo-worker] Cleaned ${cleaned + cleanedBackupTmp} orphaned temp directories`,
        );
    }
    orphanCleanupTimer = setInterval(() => {
        cleanupOrphanTempDirs(60 * 60 * 1000, os.tmpdir(), {
            pattern: WORKER_ORPHAN_TMP_RE,
        }).catch(() => {});
        cleanupOrphanTempDirs(60 * 60 * 1000, os.tmpdir(), {
            pattern: DB_BACKUP_ORPHAN_TMP_RE,
        }).catch(() => {});
    }, ORPHAN_TMP_CLEANUP_INTERVAL_MS);
    if (typeof orphanCleanupTimer.unref === 'function') {
        orphanCleanupTimer.unref();
    }
    stopSoftDeleteSweeper = startSoftDeleteSweeper({
        runExclusive: runWithWorkerMutex,
        initialDelayMs: sweeperInitialDelayMs,
    });
    stopMultipartSweeper = startMultipartSweeper({
        initialDelayMs: sweeperInitialDelayMs,
    });
    stopGalleryCacheRefresher = startGalleryCacheRefresher({
        runWithWorkerMutex,
        getFoldersWithActiveJobs,
        initialDelayMs: sweeperInitialDelayMs,
    });
    stopPushBatchWorker = startPushBatchWorker();
    // журнал хранится AUDIT_LOG_RETENTION_DAYS дней
    stopAuditLogPruner = startAuditLogPruner({
        initialDelayMs: sweeperInitialDelayMs,
    });
    stopDbBackupScheduler = startDbBackupScheduler();
    stopShareLinksPruner = startShareLinksPruner();
    pollTimer = setInterval(() => void drainQueue(), POLL_INTERVAL_MS);
    await subscribe();
}

const isDirectEntry =
    process.argv[1] &&
    path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
    main().catch((err) => {
        console.error('[photo-worker] Fatal worker loop error:', err);
        process.exit(1);
    });
}
