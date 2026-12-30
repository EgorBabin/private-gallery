import crypto from 'crypto';
import pg from 'pg';
import pool from '../db.js';

const { Client } = pg;

// Очередь фоновых задач в PostgreSQL вместо RabbitMQ: отдельный брокер
// для пары задач в минуту стоил сотни мегабайт памяти.
// - publishPhotoJob: INSERT + NOTIFY, воркер просыпается сразу;
// - claimNextJob: FOR UPDATE SKIP LOCKED + lock_token fencing;
// - задача, захваченная упавшим воркером, через JOB_LOCK_TIMEOUT_MS
//   возвращается в очередь (как redelivery неподтверждённого сообщения).

const JOBS_CHANNEL = 'gallery_jobs';
const DEFAULT_JOB_LOCK_TIMEOUT_MS = 30 * 60 * 1000;
const rawJobLockTimeoutMs = Number(process.env.JOB_LOCK_TIMEOUT_MS);
export const JOB_LOCK_TIMEOUT_MS =
    Number.isFinite(rawJobLockTimeoutMs) && rawJobLockTimeoutMs >= 60_000
        ? Math.floor(rawJobLockTimeoutMs)
        : DEFAULT_JOB_LOCK_TIMEOUT_MS;

export function computeJobHeartbeatIntervalMs(
    lockTimeoutMs = JOB_LOCK_TIMEOUT_MS,
) {
    const timeout =
        Number.isFinite(Number(lockTimeoutMs)) && Number(lockTimeoutMs) > 0
            ? Math.floor(Number(lockTimeoutMs))
            : DEFAULT_JOB_LOCK_TIMEOUT_MS;
    return Math.min(60_000, Math.max(15_000, Math.floor(timeout / 3)));
}

export const JOB_HEARTBEAT_INTERVAL_MS =
    computeJobHeartbeatIntervalMs(JOB_LOCK_TIMEOUT_MS);

export function createJobLockLostError(jobId = null) {
    const err = new Error(
        jobId
            ? `Job lock ownership lost for job ${jobId}`
            : 'Job lock ownership lost',
    );
    err.name = 'AbortError';
    err.code = 'JOB_LOCK_LOST';
    return err;
}

const DEFAULT_VIDEO_AGE_BOOST_SEC = 10 * 60;
const rawVideoAgeBoostSec = Number(process.env.JOB_VIDEO_AGE_BOOST_SEC);
const VIDEO_AGE_BOOST_SEC =
    Number.isFinite(rawVideoAgeBoostSec) && rawVideoAgeBoostSec > 0
        ? Math.floor(rawVideoAgeBoostSec)
        : DEFAULT_VIDEO_AGE_BOOST_SEC;

const DEFAULT_JOB_MAX_ATTEMPTS = 5;
const rawJobMaxAttempts = Number(process.env.JOB_MAX_ATTEMPTS);
export const JOB_MAX_ATTEMPTS =
    Number.isInteger(rawJobMaxAttempts) && rawJobMaxAttempts >= 1
        ? rawJobMaxAttempts
        : DEFAULT_JOB_MAX_ATTEMPTS;

const RECONCILE_LOCK_KEY = 4281901;
const DB_BACKUP_JOB_TYPE = 'db-backup';
export const DB_BACKUP_ENQUEUE_LOCK_KEY = 732910481;
const FOLDER_MUTATION_LOCK_NAMESPACE = 42819;
export const SWEEP_LOCK_STALE_SEC = 10 * 60; // sweeper heartbeats every 60s
export const SWEEP_LOCK_STALE_MS = SWEEP_LOCK_STALE_SEC * 1000;
const SWEEP_LOCK_RELEASE_MAX_ATTEMPTS = 3;
const FOLDER_MUTATION_JOB_TYPES = [
    'gallery-soft-delete',
    'gallery-reorder',
    'gallery-reconcile',
];
const RECONCILE_CONFLICTING_JOB_TYPES = [
    'gallery-reorder',
    'gallery-soft-delete',
    'photo-upload',
    'video-upload',
    'gallery-reconcile',
];

export function folderLockId(folderPath) {
    const str = String(folderPath || '')
        .trim()
        .toLowerCase();
    let hash = 2166136261;
    for (let i = 0; i < str.length; i += 1) {
        hash ^= str.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    // 32-bit signed integer для pg_advisory_xact_lock(int4, int4)
    return hash | 0;
}

const CONCURRENT_DDL_CODES = new Set(['23505', '42P07', '42701', '40P01']);

let ensureTablePromise = null;

async function createJobsTableWithRetry() {
    for (let attempt = 1; ; attempt += 1) {
        try {
            await pool.query(
                `CREATE TABLE IF NOT EXISTS public.jobs (
                    id bigserial PRIMARY KEY,
                    payload jsonb NOT NULL,
                    attempts integer NOT NULL DEFAULT 0,
                    locked_at timestamptz,
                    lock_token text,
                    available_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
                )`,
            );
            await pool.query(
                `ALTER TABLE public.jobs
                 ADD COLUMN IF NOT EXISTS available_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP`,
            );
            await pool.query(
                `ALTER TABLE public.jobs
                 ADD COLUMN IF NOT EXISTS lock_token text`,
            );
            await pool.query(
                `CREATE INDEX IF NOT EXISTS idx_jobs_unlocked
                 ON public.jobs (id)
                 WHERE locked_at IS NULL`,
            );
            return;
        } catch (err) {
            if (attempt >= 3 || !CONCURRENT_DDL_CODES.has(err.code)) {
                throw err;
            }
            await new Promise((resolve) => {
                setTimeout(resolve, 300 * attempt);
            });
        }
    }
}

export function ensureJobsTable() {
    if (!ensureTablePromise) {
        ensureTablePromise = createJobsTableWithRetry().catch((err) => {
            ensureTablePromise = null;
            throw err;
        });
    }
    return ensureTablePromise;
}

export async function publishPhotoJob(payload) {
    await ensureJobsTable();
    await pool.query(
        `WITH inserted AS (
            INSERT INTO public.jobs (payload) VALUES ($1) RETURNING id
        )
        SELECT pg_notify($2, id::text) FROM inserted`,
        [JSON.stringify(payload ?? {}), JOBS_CHANNEL],
    );
}

/** @returns {Promise<{id: string, payload: object, attempts: number, lock_token: string}|null>} */
export async function claimNextJob(deps = {}) {
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureFn = deps.ensureJobsTable || ensureJobsTable;
    await ensureFn();
    const lockToken = deps.lockToken || crypto.randomUUID();
    // Быстрые задачи (фото, сортировка, удаление) идут раньше тяжёлого
    // перекодирования видео, чтобы UI не застревал за длинным транскодом;
    // при ожидании видео дольше 10 минут включается мягкий age boost против голодания.
    // Служебные sweep-sentinel строки (internalSweep=true) пропускаются.
    const { rows } = await queryFn(
        `UPDATE public.jobs
         SET locked_at = CURRENT_TIMESTAMP,
             lock_token = $3,
             attempts = attempts + 1
         WHERE id = (
             SELECT id FROM public.jobs
             WHERE COALESCE(payload->>'internalSweep', 'false') <> 'true'
               AND (
                   (locked_at IS NULL AND available_at <= CURRENT_TIMESTAMP)
                   OR locked_at < CURRENT_TIMESTAMP - make_interval(secs => $1)
               )
             ORDER BY
                CASE
                    WHEN LOWER(COALESCE(payload->>'jobType', payload->>'type', 'photo-upload')) = 'video-upload'
                         AND created_at > CURRENT_TIMESTAMP - make_interval(secs => $2)
                    THEN 1
                    ELSE 0
                END,
                id
             FOR UPDATE SKIP LOCKED
             LIMIT 1
         )
         RETURNING id, payload, attempts, lock_token`,
        [JOB_LOCK_TIMEOUT_MS / 1000, VIDEO_AGE_BOOST_SEC, lockToken],
    );
    return rows[0] || null;
}

/** Продлить блокировку длительной задачи (heartbeat во время транскода, с fencing по lock_token). */
export async function touchJobLock(id, lockToken = null, deps = {}) {
    if (!id) {
        return false;
    }
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    if (lockToken) {
        const res = await queryFn(
            `UPDATE public.jobs
             SET locked_at = CURRENT_TIMESTAMP
             WHERE id = $1 AND lock_token = $2`,
            [id, lockToken],
        );
        return Number(res?.rowCount) > 0;
    }
    const res = await queryFn(
        'UPDATE public.jobs SET locked_at = CURRENT_TIMESTAMP WHERE id = $1',
        [id],
    );
    return Number(res?.rowCount) > 0;
}

/**
 * Запускает heartbeat продления блокировки задачи и связывает внешний AbortSignal
 * с локальным AbortController. Если touchJobLock() вернул строго `false`
 * (блокировка перехвачена другим воркером), немедленно прерывает локальный signal
 * ошибкой JOB_LOCK_LOST, чтобы обработчик остановил запись/очистку S3.
 */
export function startJobLockHeartbeat({
    jobId = null,
    lockToken = null,
    signal: externalSignal = null,
    touchJobLock: touchFn = touchJobLock,
    intervalMs = JOB_HEARTBEAT_INTERVAL_MS,
    onTick = null,
    logPrefix = '[worker]',
} = {}) {
    const controller = new AbortController();
    let lockLost = false;
    let stopped = false;
    let heartbeat = null;
    let inFlight = false;

    const onExternalAbort = () => {
        if (!controller.signal.aborted) {
            controller.abort(externalSignal.reason);
        }
    };

    if (externalSignal) {
        if (externalSignal.aborted) {
            onExternalAbort();
        } else {
            externalSignal.addEventListener('abort', onExternalAbort, {
                once: true,
            });
        }
    }

    const stop = () => {
        if (stopped) {
            return;
        }
        stopped = true;
        if (heartbeat) {
            clearInterval(heartbeat);
            heartbeat = null;
        }
        if (externalSignal) {
            externalSignal.removeEventListener('abort', onExternalAbort);
        }
    };

    if (jobId && !controller.signal.aborted) {
        const effectiveInterval =
            Number.isFinite(Number(intervalMs)) && Number(intervalMs) > 0
                ? Math.floor(Number(intervalMs))
                : JOB_HEARTBEAT_INTERVAL_MS;
        heartbeat = setInterval(() => {
            if (stopped || controller.signal.aborted || inFlight) {
                return;
            }
            inFlight = true;
            Promise.resolve()
                .then(() => touchFn(jobId, lockToken))
                .then((renewed) => {
                    if (stopped || controller.signal.aborted) {
                        return;
                    }
                    if (renewed === false) {
                        lockLost = true;
                        stop();
                        console.warn(
                            `${logPrefix} Job lock ownership lost; aborting job`,
                            { jobId },
                        );
                        controller.abort(createJobLockLostError(jobId));
                        return;
                    }
                    if (typeof onTick === 'function') {
                        Promise.resolve(onTick()).catch(() => {});
                    }
                })
                .catch((err) => {
                    console.error(
                        `${logPrefix} Heartbeat failed:`,
                        err?.message || err,
                    );
                })
                .finally(() => {
                    inFlight = false;
                });
        }, effectiveInterval);
        if (typeof heartbeat.unref === 'function') {
            heartbeat.unref();
        }
    }

    return {
        signal: controller.signal,
        isLockLost: () => lockLost,
        getLockLostError: () => createJobLockLostError(jobId),
        stop,
    };
}

export async function completeJob(id, lockToken = null, deps = {}) {
    if (!id) {
        return false;
    }
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    if (lockToken) {
        const res = await queryFn(
            'DELETE FROM public.jobs WHERE id = $1 AND lock_token = $2',
            [id, lockToken],
        );
        return Number(res?.rowCount) > 0;
    }
    const res = await queryFn('DELETE FROM public.jobs WHERE id = $1', [id]);
    return Number(res?.rowCount) > 0;
}

/** Вернуть задачу в очередь с задержкой (backoff при временных сбоях, attempts сохраняется). */
export async function requeueJobWithDelay(
    id,
    delayMs = 0,
    lockToken = null,
    deps = {},
) {
    if (!id) {
        return false;
    }
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureFn = deps.ensureJobsTable || ensureJobsTable;
    await ensureFn();
    const delaySec =
        Number.isFinite(Number(delayMs)) && Number(delayMs) > 0
            ? Number(delayMs) / 1000
            : 0;
    if (lockToken) {
        const res = await queryFn(
            `UPDATE public.jobs
             SET locked_at = NULL,
                 lock_token = NULL,
                 available_at = CURRENT_TIMESTAMP + make_interval(secs => $2)
             WHERE id = $1 AND lock_token = $3`,
            [id, delaySec, lockToken],
        );
        return Number(res?.rowCount) > 0;
    }
    const res = await queryFn(
        `UPDATE public.jobs
         SET locked_at = NULL,
             lock_token = NULL,
             available_at = CURRENT_TIMESTAMP + make_interval(secs => $2)
         WHERE id = $1`,
        [id, delaySec],
    );
    return Number(res?.rowCount) > 0;
}

/** Вернуть задачу в очередь (например, при остановке воркера посреди работы). */
export async function releaseJob(id, lockToken = null, deps = {}) {
    if (!id) {
        return false;
    }
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    if (lockToken) {
        const res = await queryFn(
            `UPDATE public.jobs
             SET locked_at = NULL,
                 lock_token = NULL,
                 available_at = CURRENT_TIMESTAMP,
                 attempts = GREATEST(attempts - 1, 0)
             WHERE id = $1 AND lock_token = $2`,
            [id, lockToken],
        );
        return Number(res?.rowCount) > 0;
    }
    const res = await queryFn(
        `UPDATE public.jobs
         SET locked_at = NULL,
             lock_token = NULL,
             available_at = CURRENT_TIMESTAMP,
             attempts = GREATEST(attempts - 1, 0)
         WHERE id = $1`,
        [id],
    );
    return Number(res?.rowCount) > 0;
}

/**
 * Атомарно захватывает межпроцессную блокировку папки для softDeleteSweeper
 * (тот же pg_advisory_xact_lock + строка в public.jobs, что и publishFolderMutationJobSingleFlight).
 * Пока строка существует, HTTP-маршруты backend (restore/delete/reorder/reconcile)
 * получают 409 Conflict вместо гонки удаления только что восстановленных файлов.
 */
export async function acquireFolderSweepLock(folderPath, deps = {}) {
    const cleanFolder = String(folderPath || '')
        .trim()
        .toLowerCase();
    if (!cleanFolder) {
        return {
            acquired: false,
            activeJobType: null,
            id: null,
            lockToken: null,
        };
    }

    const ensureFn = deps.ensureJobsTable || ensureJobsTable;
    await ensureFn();
    const lockToken = deps.lockToken || crypto.randomUUID();

    const runInClient = async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1, $2)', [
            FOLDER_MUTATION_LOCK_NAMESPACE,
            folderLockId(cleanFolder),
        ]);
        // Вычищаем зависшие sweep-sentinel строки (>10 мин без heartbeat),
        // чтобы временный сбой PG при release не заблокировал папку навсегда.
        await client.query(
            `DELETE FROM public.jobs
             WHERE COALESCE(payload->>'internalSweep', 'false') = 'true'
               AND LOWER(COALESCE(payload->>'folderPath', '')) = $1
               AND locked_at < CURRENT_TIMESTAMP - make_interval(secs => $2)`,
            [cleanFolder, SWEEP_LOCK_STALE_SEC],
        );
        const existing = await client.query(
            `SELECT id,
                    LOWER(COALESCE(payload->>'jobType', payload->>'type', '')) AS job_type
             FROM public.jobs
             WHERE LOWER(COALESCE(payload->>'jobType', payload->>'type', '')) = ANY($1::text[])
               AND LOWER(COALESCE(payload->>'folderPath', '')) = $2
             ORDER BY id ASC
             LIMIT 1`,
            [FOLDER_MUTATION_JOB_TYPES, cleanFolder],
        );
        if (existing.rows.length > 0) {
            return {
                acquired: false,
                activeJobType: existing.rows[0].job_type || null,
                id: null,
                lockToken: null,
            };
        }
        const inserted = await client.query(
            `INSERT INTO public.jobs (payload, attempts, locked_at, lock_token)
             VALUES ($1, 1, CURRENT_TIMESTAMP, $2)
             RETURNING id`,
            [
                JSON.stringify({
                    jobType: 'gallery-soft-delete',
                    internalSweep: true,
                    folderPath: cleanFolder,
                }),
                lockToken,
            ],
        );
        return {
            acquired: true,
            activeJobType: null,
            id: inserted.rows?.[0]?.id || null,
            lockToken,
        };
    };

    if (deps.client) {
        return runInClient(deps.client);
    }

    const dbPool = deps.pool || pool;
    const client = await dbPool.connect();
    let rollbackFailed = false;
    try {
        await client.query('BEGIN');
        const result = await runInClient(client);
        await client.query('COMMIT');
        return result;
    } catch (err) {
        try {
            await client.query('ROLLBACK');
        } catch {
            rollbackFailed = true;
        }
        throw err;
    } finally {
        client.release(rollbackFailed);
    }
}

export async function releaseFolderSweepLock(id, lockToken = null, deps = {}) {
    if (!id) {
        return false;
    }
    const maxAttempts = deps.maxAttempts ?? SWEEP_LOCK_RELEASE_MAX_ATTEMPTS;
    const retryDelayMs = deps.retryDelayMs ?? 150;
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
            return await completeJob(id, lockToken, deps);
        } catch (err) {
            lastErr = err;
            if (attempt >= maxAttempts) {
                throw err;
            }
            await new Promise((resolve) =>
                setTimeout(resolve, retryDelayMs * attempt),
            );
        }
    }
    throw lastErr;
}

/** Очищает зависшие sweep-sentinel блокировки (после SIGKILL/OOM воркера). */
export async function cleanupStaleSweepLocks(
    maxAgeMs = SWEEP_LOCK_STALE_MS,
    deps = {},
) {
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureFn = deps.ensureJobsTable || ensureJobsTable;
    await ensureFn();
    if (maxAgeMs > 0) {
        const res = await queryFn(
            `DELETE FROM public.jobs
             WHERE COALESCE(payload->>'internalSweep', 'false') = 'true'
               AND locked_at < CURRENT_TIMESTAMP - make_interval(secs => $1)`,
            [maxAgeMs / 1000],
        );
        return Number(res?.rowCount) || 0;
    }
    const res = await queryFn(
        `DELETE FROM public.jobs
         WHERE COALESCE(payload->>'internalSweep', 'false') = 'true'`,
    );
    return Number(res?.rowCount) || 0;
}

/** Папки, для которых в очереди есть ожидающие или выполняемые мутирующие задачи. */
export async function getFoldersWithActiveJobs(
    jobTypes = ['gallery-soft-delete', 'gallery-reorder', 'gallery-reconcile'],
    deps = {},
) {
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureFn = deps.ensureJobsTable || ensureJobsTable;
    await ensureFn();
    const normalizedTypes = Array.isArray(jobTypes)
        ? jobTypes.map((t) => String(t).trim().toLowerCase()).filter(Boolean)
        : [];
    if (normalizedTypes.length === 0) {
        return new Set();
    }
    const { rows } = await queryFn(
        `SELECT DISTINCT payload->>'folderPath' AS folder_path
         FROM public.jobs
         WHERE LOWER(COALESCE(payload->>'jobType', payload->>'type', 'photo-upload')) = ANY($1::text[])
           AND payload->>'folderPath' IS NOT NULL
           AND NOT (
               COALESCE(payload->>'internalSweep', 'false') = 'true'
               AND locked_at < CURRENT_TIMESTAMP - make_interval(secs => $2)
           )`,
        [normalizedTypes, SWEEP_LOCK_STALE_SEC],
    );
    return new Set(
        rows
            .map((r) =>
                String(r.folder_path || '')
                    .trim()
                    .toLowerCase(),
            )
            .filter(Boolean),
    );
}

/** Проверяет, есть ли уже активная или ожидающая задача gallery-reconcile. */
export async function getActiveReconcileJob(deps = {}) {
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureFn = deps.ensureJobsTable || ensureJobsTable;
    await ensureFn();
    const { rows } = await queryFn(
        `SELECT id,
                payload->>'folderPath' AS folder_path,
                payload->>'statusKey' AS status_key,
                created_at
         FROM public.jobs
         WHERE LOWER(COALESCE(payload->>'jobType', payload->>'type', '')) = 'gallery-reconcile'
         ORDER BY id ASC
         LIMIT 1`,
    );
    return rows[0] || null;
}

/**
 * Атомарно (single-flight через advisory locks в PostgreSQL в детерминированном
 * порядке: сначала RECONCILE_LOCK_KEY, затем FOLDER_MUTATION_LOCK_NAMESPACE +
 * folderLockId(folderPath)) ставит задачу gallery-reconcile в очередь, только
 * если другой reconcile не активен и для этой папки нет ни одной активной,
 * ожидающей или отложенной (available_at > NOW()) мутирующей/загрузочной задачи.
 * Поддерживает вызовы `publishReconcileJobSingleFlight(payload, deps?)` и
 * `publishReconcileJobSingleFlight(folderPath, payload, deps?)`.
 */
export async function publishReconcileJobSingleFlight(
    folderPathOrPayload,
    maybePayload,
    maybeDeps = {},
) {
    let payload;
    let folderPath;
    let deps;
    if (typeof folderPathOrPayload === 'string') {
        folderPath = folderPathOrPayload.trim();
        payload =
            maybePayload && typeof maybePayload === 'object'
                ? {
                      ...maybePayload,
                      folderPath: maybePayload.folderPath || folderPath,
                  }
                : { folderPath };
        deps = maybeDeps || {};
    } else {
        payload =
            folderPathOrPayload && typeof folderPathOrPayload === 'object'
                ? folderPathOrPayload
                : {};
        folderPath = String(payload.folderPath || '').trim();
        deps =
            maybePayload && typeof maybePayload === 'object'
                ? maybePayload
                : {};
    }

    if (!folderPath) {
        throw new Error('folderPath is required for reconcile job');
    }

    const normalizedPayload = {
        ...payload,
        folderPath,
        forceMetadataScan: Boolean(payload.forceMetadataScan),
    };

    const ensureFn = deps.ensureJobsTable || ensureJobsTable;
    await ensureFn();

    const runInClient = async (client) => {
        // Детерминированный порядок блокировок (глобальный reconcile -> папка),
        // исключающий взаимоблокировки с publishFolderMutationJobSingleFlight.
        await client.query('SELECT pg_advisory_xact_lock($1)', [
            RECONCILE_LOCK_KEY,
        ]);
        await client.query('SELECT pg_advisory_xact_lock($1, $2)', [
            FOLDER_MUTATION_LOCK_NAMESPACE,
            folderLockId(folderPath),
        ]);

        const existingReconcile = await client.query(
            `SELECT id,
                    payload->>'folderPath' AS folder_path,
                    payload->>'statusKey' AS status_key
             FROM public.jobs
             WHERE LOWER(COALESCE(payload->>'jobType', payload->>'type', '')) = 'gallery-reconcile'
             ORDER BY id ASC
             LIMIT 1`,
        );
        if (existingReconcile.rows.length > 0) {
            return {
                enqueued: false,
                alreadyQueued: true,
                conflict: false,
                activeJobType: 'gallery-reconcile',
                activeFolderPath: existingReconcile.rows[0].folder_path || null,
                activeStatusKey: existingReconcile.rows[0].status_key || null,
            };
        }

        // Проверяем любые активные, ожидающие или находящиеся в backoff (available_at > NOW())
        // задачи мутации или загрузки для данной папки (игнорируя протухшие sweep-sentinel >10 мин).
        const conflicting = await client.query(
            `SELECT id,
                    LOWER(COALESCE(payload->>'jobType', payload->>'type', 'photo-upload')) AS job_type,
                    payload->>'folderPath' AS folder_path,
                    payload->>'statusKey' AS status_key
             FROM public.jobs
             WHERE LOWER(COALESCE(payload->>'jobType', payload->>'type', 'photo-upload')) = ANY($1::text[])
               AND LOWER(COALESCE(payload->>'folderPath', '')) = LOWER($2)
               AND NOT (
                   COALESCE(payload->>'internalSweep', 'false') = 'true'
                   AND locked_at < CURRENT_TIMESTAMP - make_interval(secs => $3)
               )
             ORDER BY id ASC
             LIMIT 1`,
            [RECONCILE_CONFLICTING_JOB_TYPES, folderPath, SWEEP_LOCK_STALE_SEC],
        );
        if (conflicting.rows.length > 0) {
            return {
                enqueued: false,
                alreadyQueued: false,
                conflict: true,
                activeJobType: conflicting.rows[0].job_type || null,
                activeFolderPath: conflicting.rows[0].folder_path || folderPath,
                activeStatusKey: conflicting.rows[0].status_key || null,
            };
        }

        await client.query(
            `WITH inserted AS (
                INSERT INTO public.jobs (payload) VALUES ($1) RETURNING id
            )
            SELECT pg_notify($2, id::text) FROM inserted`,
            [JSON.stringify(normalizedPayload), JOBS_CHANNEL],
        );
        return {
            enqueued: true,
            alreadyQueued: false,
            conflict: false,
            activeJobType: null,
            activeFolderPath: null,
            activeStatusKey: null,
        };
    };

    if (deps.client) {
        return runInClient(deps.client);
    }

    const dbPool = deps.pool || pool;
    const client = await dbPool.connect();
    let rollbackFailed = false;
    try {
        await client.query('BEGIN');
        const result = await runInClient(client);
        await client.query('COMMIT');
        return result;
    } catch (err) {
        try {
            await client.query('ROLLBACK');
        } catch {
            rollbackFailed = true;
        }
        throw err;
    } finally {
        client.release(rollbackFailed);
    }
}

/**
 * Атомарно (через pg_advisory_xact_lock по хэшу папки) ставит мутирующую задачу
 * (gallery-reorder / gallery-soft-delete) в очередь, если для этой папки нет
 * другой активной или ожидающей мутирующей задачи (reorder/soft-delete/reconcile).
 */
export async function publishFolderMutationJobSingleFlight(payload, deps = {}) {
    const folderPath = String(payload?.folderPath || '').trim();
    if (!folderPath) {
        throw new Error('folderPath is required for folder mutation job');
    }

    const ensureFn = deps.ensureJobsTable || ensureJobsTable;
    await ensureFn();

    const runInClient = async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1, $2)', [
            FOLDER_MUTATION_LOCK_NAMESPACE,
            folderLockId(folderPath),
        ]);
        await client.query(
            `DELETE FROM public.jobs
             WHERE COALESCE(payload->>'internalSweep', 'false') = 'true'
               AND LOWER(COALESCE(payload->>'folderPath', '')) = LOWER($1)
               AND locked_at < CURRENT_TIMESTAMP - make_interval(secs => $2)`,
            [folderPath, SWEEP_LOCK_STALE_SEC],
        );
        const existing = await client.query(
            `SELECT id,
                    LOWER(COALESCE(payload->>'jobType', payload->>'type', '')) AS job_type
             FROM public.jobs
             WHERE LOWER(COALESCE(payload->>'jobType', payload->>'type', '')) = ANY($1::text[])
               AND LOWER(COALESCE(payload->>'folderPath', '')) = LOWER($2)
             ORDER BY id ASC
             LIMIT 1`,
            [FOLDER_MUTATION_JOB_TYPES, folderPath],
        );
        if (existing.rows.length > 0) {
            return {
                enqueued: false,
                activeJobType: existing.rows[0].job_type || null,
            };
        }
        await client.query(
            `WITH inserted AS (
                INSERT INTO public.jobs (payload) VALUES ($1) RETURNING id
            )
            SELECT pg_notify($2, id::text) FROM inserted`,
            [JSON.stringify(payload ?? {}), JOBS_CHANNEL],
        );
        return { enqueued: true, activeJobType: null };
    };

    if (deps.client) {
        return runInClient(deps.client);
    }

    const dbPool = deps.pool || pool;
    const client = await dbPool.connect();
    let rollbackFailed = false;
    try {
        await client.query('BEGIN');
        const result = await runInClient(client);
        await client.query('COMMIT');
        return result;
    } catch (err) {
        try {
            await client.query('ROLLBACK');
        } catch {
            rollbackFailed = true;
        }
        throw err;
    } finally {
        client.release(rollbackFailed);
    }
}

/** Проверяет, есть ли уже активная или ожидающая задача db-backup. */
export async function getActiveDbBackupJob(deps = {}) {
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureFn = deps.ensureJobsTable || ensureJobsTable;
    await ensureFn();
    const { rows } = await queryFn(
        `SELECT id,
                created_at,
                payload->>'triggeredBy' AS triggered_by
         FROM public.jobs
         WHERE LOWER(COALESCE(payload->>'jobType', payload->>'type', '')) = $1
         ORDER BY id ASC
         LIMIT 1`,
        [DB_BACKUP_JOB_TYPE],
    );
    const row = rows?.[0];
    if (!row) {
        return null;
    }
    const parsedId = Number(row.id);
    return {
        id: Number.isFinite(parsedId) ? parsedId : row.id,
        createdAt: row.created_at
            ? new Date(row.created_at).toISOString()
            : null,
        triggeredBy: row.triggered_by || null,
    };
}

/**
 * Атомарно (single-flight через pg_advisory_xact_lock 732910481) ставит задачу
 * db-backup в очередь, если в public.jobs ещё нет активной или ожидающей
 * задачи db-backup.
 */
export async function publishDbBackupJobSingleFlight(
    { triggeredBy = 'manual' } = {},
    deps = {},
) {
    const safeTriggeredBy =
        String(triggeredBy || 'manual')
            .trim()
            .slice(0, 64) || 'manual';

    const ensureFn = deps.ensureJobsTable || ensureJobsTable;
    await ensureFn();

    const runInClient = async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1)', [
            DB_BACKUP_ENQUEUE_LOCK_KEY,
        ]);

        const existing = await client.query(
            `SELECT id
             FROM public.jobs
             WHERE LOWER(COALESCE(payload->>'jobType', payload->>'type', '')) = $1
             ORDER BY id ASC
             LIMIT 1`,
            [DB_BACKUP_JOB_TYPE],
        );
        if (existing.rows.length > 0) {
            return {
                enqueued: false,
                jobId: null,
                reason: 'already-active',
            };
        }

        const payload = {
            type: DB_BACKUP_JOB_TYPE,
            jobType: DB_BACKUP_JOB_TYPE,
            triggeredBy: safeTriggeredBy,
            requestedAt: new Date().toISOString(),
        };
        const inserted = await client.query(
            `WITH inserted AS (
                INSERT INTO public.jobs (payload) VALUES ($1) RETURNING id
            )
            SELECT id, pg_notify($2, id::text) FROM inserted`,
            [JSON.stringify(payload), JOBS_CHANNEL],
        );
        const rawId = inserted.rows?.[0]?.id;
        const parsedId = Number(rawId);
        return {
            enqueued: true,
            jobId: Number.isFinite(parsedId) ? parsedId : null,
        };
    };

    if (deps.client) {
        return runInClient(deps.client);
    }

    const dbPool = deps.pool || pool;
    const client = await dbPool.connect();
    let rollbackFailed = false;
    try {
        await client.query('BEGIN');
        const result = await runInClient(client);
        await client.query('COMMIT');
        return result;
    } catch (err) {
        try {
            await client.query('ROLLBACK');
        } catch {
            rollbackFailed = true;
        }
        throw err;
    } finally {
        client.release(rollbackFailed);
    }
}

/**
 * Подписка на новые задачи через выделенный pg.Client с TCP keepAlive
 * (не занимает слот из ограниченного пула worker.js и быстро обнаруживает
 * тихие сетевые обрывы). Возвращает функцию отписки.
 */
export async function listenForJobs(onJob, onError) {
    await ensureJobsTable();
    const client = new Client({
        user: process.env.PG_USER,
        password: process.env.PG_PASSWORD,
        host: process.env.PG_HOST,
        port: process.env.PG_PORT ? Number(process.env.PG_PORT) : undefined,
        database: process.env.PG_DATABASE,
        keepAlive: true,
        keepAliveInitialDelayMillis: 10_000,
        connectionTimeoutMillis: 5_000,
    });
    let closed = false;

    const closeClient = async () => {
        if (closed) {
            return;
        }
        closed = true;
        client.removeAllListeners('notification');
        client.removeAllListeners('error');
        client.removeAllListeners('end');
        await client.end().catch(() => {});
    };

    const handleDisconnect = (err) => {
        if (closed) {
            return;
        }
        void closeClient();
        onError(err || new Error('PostgreSQL LISTEN connection ended'));
    };

    client.on('notification', () => onJob());
    client.on('error', (err) => handleDisconnect(err));
    client.on('end', () => handleDisconnect(null));

    try {
        await client.connect();
        await client.query(`LISTEN ${JOBS_CHANNEL}`);
    } catch (err) {
        await closeClient();
        throw err;
    }

    return async () => {
        if (closed) {
            return;
        }
        try {
            await client.query(`UNLISTEN ${JOBS_CHANNEL}`);
        } catch {
            // соединение уже закрыто
        }
        await closeClient();
    };
}
