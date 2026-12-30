import pool from '../db.js';
import {
    abortMultipartUpload,
    deleteFromS3,
    getObjectBufferFromS3,
    headObjectMeta,
} from '../utils/s3Client.js';

const SWEEP_INTERVAL_DEFAULT_MS = 60 * 60 * 1000; // 1 hour
const rawSweepIntervalMs = Number(
    process.env.MULTIPART_SWEEP_INTERVAL_MS || SWEEP_INTERVAL_DEFAULT_MS,
);
const SWEEP_INTERVAL_MS =
    Number.isFinite(rawSweepIntervalMs) && rawSweepIntervalMs > 0
        ? Math.floor(rawSweepIntervalMs)
        : SWEEP_INTERVAL_DEFAULT_MS;

const TERMINAL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const ACTIVE_EXPIRED_IDLE_MS = 10 * 60 * 1000; // 10 min idle buffer before aborting expired active upload
const STALE_COMPLETING_TIMEOUT_MS = 30 * 60 * 1000; // 30 min
const MAX_STATUS_JSON_BYTES = 256 * 1024;
const SWEEP_BATCH_LIMIT = 50;

/**
 * Находит просроченные / брошенные multipart-сессии в public.upload_sessions
 * (включая зависшие в 'completing' после аварийного рестарта backend),
 * атомарно переводит кандидатов в 'expiring' (FOR UPDATE SKIP LOCKED),
 * проверяет public.jobs для 'completing'-строк, прерывает брошенные загрузки в S3
 * (AbortMultipartUpload), удаляет временную обложку и переводит сессии в 'expired'.
 */
export async function sweepExpiredMultipartUploads(
    now = new Date(),
    deps = {},
) {
    const query = deps.query || ((sql, params) => pool.query(sql, params));
    const abortUpload = deps.abortMultipartUpload || abortMultipartUpload;
    const deleteKey = deps.deleteFromS3 || deleteFromS3;
    const headMeta =
        deps.headObjectMeta !== undefined
            ? deps.headObjectMeta
            : deps.query
              ? null
              : headObjectMeta;
    const getBuffer =
        deps.getObjectBufferFromS3 !== undefined
            ? deps.getObjectBufferFromS3
            : deps.query
              ? null
              : getObjectBufferFromS3;

    const activeIdleBefore = new Date(
        now.getTime() - ACTIVE_EXPIRED_IDLE_MS,
    ).toISOString();
    const staleCompletingBefore = new Date(
        now.getTime() - STALE_COMPLETING_TIMEOUT_MS,
    ).toISOString();

    let rows = [];
    try {
        const res = await query(
            `WITH candidates AS (
                 SELECT id, status AS prev_status
                 FROM public.upload_sessions
                 WHERE (status = 'active' AND expires_at < $1 AND updated_at < $2)
                    OR (status = 'completing' AND updated_at < $3)
                    OR (status = 'expiring' AND updated_at < $3)
                 ORDER BY expires_at ASC
                 FOR UPDATE SKIP LOCKED
                 LIMIT $4
             )
             UPDATE public.upload_sessions u
             SET status = 'expiring', updated_at = NOW()
             FROM candidates c
             WHERE u.id = c.id
             RETURNING u.id, u.source_key, u.cover_source_key, u.s3_upload_id, u.status_key, u.folder_path, u.base_name, u.gallery_uid, c.prev_status AS status`,
            [
                now.toISOString(),
                activeIdleBefore,
                staleCompletingBefore,
                SWEEP_BATCH_LIMIT,
            ],
        );
        rows = Array.isArray(res?.rows) ? res.rows : [];
    } catch (err) {
        if (err?.code === '42P01') {
            return {
                scanned: 0,
                expired: 0,
                completed: 0,
                failed: 0,
                pruned: 0,
            };
        }
        throw err;
    }

    let expired = 0;
    let completed = 0;
    let failed = 0;

    for (const row of rows) {
        try {
            // Если сессия застряла в 'completing' (или восстанавливается из 'expiring'),
            // проверяем public.jobs по status_key: если задача video-upload уже поставлена
            // в очередь, НЕ удаляем cover_source_key и переводим сессию в 'completed'.
            if (
                (row.status === 'completing' || row.status === 'expiring') &&
                row.status_key
            ) {
                let hasQueuedVideoJob = false;
                try {
                    const jobRes = await query(
                        `SELECT id
                         FROM public.jobs
                         WHERE LOWER(COALESCE(payload->>'jobType', payload->>'type', '')) = 'video-upload'
                           AND payload->>'statusKey' = $1
                         LIMIT 1`,
                        [row.status_key],
                    );
                    hasQueuedVideoJob =
                        Array.isArray(jobRes?.rows) && jobRes.rows.length > 0;
                } catch (jobErr) {
                    if (jobErr?.code !== '42P01') {
                        throw jobErr;
                    }
                }

                if (hasQueuedVideoJob) {
                    await query(
                        `UPDATE public.upload_sessions
                         SET status = 'completed', updated_at = NOW()
                         WHERE id = $1 AND status = 'expiring'`,
                        [row.id],
                    );
                    completed += 1;
                    continue;
                }
            }

            if (row.source_key && row.s3_upload_id) {
                await abortUpload({
                    key: row.source_key,
                    uploadId: row.s3_upload_id,
                });
            }

            // Если сессия зависла в 'completing'/'expiring' ПОСЛЕ S3 CompleteMultipartUpload,
            // но ДО публикации задачи в public.jobs, abortMultipartUpload вернёт NoSuchUpload,
            // а собранный 5–10 ГБ объект останется сиротой в S3 (в т.ч. с неочищенным GPS).
            // Выше мы уже проверили public.jobs и убедились, что активной/ожидающей задачи
            // video-upload нет. Удаляем source_key, если preview/ отсутствует и status_key либо
            // отсутствует, либо застрял в 'queued' (а для временного processing/source/
            // — также при 'error' и любом статусе, отличном от 'running'; постоянный
            // original_video/ при status === 'error' НИКОГДА не удаляется).
            if (
                (row.status === 'completing' || row.status === 'expiring') &&
                row.source_key &&
                typeof headMeta === 'function'
            ) {
                const previewKey =
                    row.folder_path && row.base_name
                        ? `preview/${row.folder_path}/${row.base_name}.webp`
                        : null;
                const previewExists = previewKey
                    ? Boolean(
                          (
                              await headMeta(previewKey, {
                                  silentNotFound: true,
                              })
                          )?.exists,
                      )
                    : false;

                if (!previewExists) {
                    const isTempProcessing = String(row.source_key).startsWith(
                        'processing/source/',
                    );
                    const statusExists = row.status_key
                        ? Boolean(
                              (
                                  await headMeta(row.status_key, {
                                      silentNotFound: true,
                                  })
                              )?.exists,
                          )
                        : false;

                    let canDeleteSource = !statusExists;
                    if (statusExists) {
                        let statusState = null;
                        if (typeof getBuffer === 'function' && row.status_key) {
                            try {
                                const rawStatus = await getBuffer(
                                    row.status_key,
                                    { maxBytes: MAX_STATUS_JSON_BYTES },
                                );
                                if (rawStatus && rawStatus.length > 0) {
                                    const parsed = JSON.parse(
                                        rawStatus.toString('utf8'),
                                    );
                                    if (parsed && typeof parsed === 'object') {
                                        statusState = String(
                                            parsed.status || '',
                                        )
                                            .trim()
                                            .toLowerCase();
                                    }
                                }
                            } catch {
                                statusState = null;
                            }
                        }
                        if (statusState === 'queued') {
                            canDeleteSource = true;
                        } else if (
                            statusState === 'error' &&
                            isTempProcessing
                        ) {
                            canDeleteSource = true;
                        } else if (
                            isTempProcessing &&
                            statusState !== 'running'
                        ) {
                            canDeleteSource = true;
                        }
                    }

                    if (canDeleteSource) {
                        const sourceObj = await headMeta(row.source_key, {
                            silentNotFound: true,
                        });
                        const uidMatches = Boolean(
                            row.gallery_uid &&
                                sourceObj?.uid &&
                                sourceObj.uid === row.gallery_uid,
                        );
                        if (
                            sourceObj?.exists &&
                            (uidMatches || isTempProcessing)
                        ) {
                            await deleteKey(row.source_key);
                        }
                    }
                }
            }

            // Не глотаем сбой удаления cover_source_key: при временной ошибке S3
            // сессия откатится для повтора вместо вечной утечки временной обложки.
            if (row.cover_source_key) {
                await deleteKey(row.cover_source_key);
            }
            await query(
                `UPDATE public.upload_sessions
                 SET status = 'expired', updated_at = NOW()
                 WHERE id = $1 AND status = 'expiring'`,
                [row.id],
            );
            expired += 1;
        } catch (err) {
            failed += 1;
            console.error(
                '[multipart-sweeper] Failed to abort expired upload session',
                row.id,
                err.message,
            );
            const revertStatus =
                row.status === 'active' ||
                row.status === 'completing' ||
                row.status === 'expiring'
                    ? row.status
                    : 'expiring';
            await query(
                `UPDATE public.upload_sessions
                 SET status = $2
                 WHERE id = $1 AND status = 'expiring'`,
                [row.id, revertStatus],
            ).catch((revertErr) => {
                console.error(
                    '[multipart-sweeper] Failed to revert expiring upload session',
                    row.id,
                    revertErr.message,
                );
            });
        }
    }

    let pruned = 0;
    try {
        const pruneBefore = new Date(
            now.getTime() - TERMINAL_RETENTION_MS,
        ).toISOString();
        const pruneRes = await query(
            `DELETE FROM public.upload_sessions
             WHERE status IN ('completed', 'aborted', 'expired', 'failed')
               AND updated_at < $1`,
            [pruneBefore],
        );
        pruned = Number(pruneRes?.rowCount) || 0;
    } catch (err) {
        if (err?.code !== '42P01') {
            console.error(
                '[multipart-sweeper] Failed to prune old upload sessions',
                err.message,
            );
        }
    }

    return {
        scanned: rows.length,
        expired,
        completed,
        failed,
        pruned,
    };
}

export function startMultipartSweeper(options = {}) {
    const initialDelayMs =
        Number.isFinite(Number(options?.initialDelayMs)) &&
        Number(options?.initialDelayMs) > 0
            ? Math.floor(Number(options.initialDelayMs))
            : 0;
    const intervalMs =
        Number.isFinite(Number(options?.intervalMs)) &&
        Number(options?.intervalMs) > 0
            ? Math.floor(Number(options.intervalMs))
            : SWEEP_INTERVAL_MS;
    const sweepFn =
        options?.sweepExpiredMultipartUploads || sweepExpiredMultipartUploads;

    let startTimer = null;
    let timer = null;
    let activeRun = null;
    let stopped = false;

    const runOnce = async () => {
        if (stopped || activeRun) {
            return activeRun;
        }

        activeRun = (async () => {
            try {
                const result = await sweepFn(new Date());
                if (
                    result.scanned > 0 ||
                    result.pruned > 0 ||
                    result.failed > 0
                ) {
                    console.log('[multipart-sweeper] scan result', result);
                }
            } catch (err) {
                if (!stopped) {
                    console.error(
                        '[multipart-sweeper] cleanup iteration failed',
                        err,
                    );
                }
            } finally {
                activeRun = null;
            }
        })();

        return activeRun;
    };

    const schedulePeriodic = () => {
        if (stopped) {
            return;
        }
        timer = setInterval(() => {
            void runOnce();
        }, intervalMs);
        if (typeof timer.unref === 'function') {
            timer.unref();
        }
    };

    if (initialDelayMs > 0) {
        startTimer = setTimeout(() => {
            startTimer = null;
            if (stopped) {
                return;
            }
            void runOnce();
            schedulePeriodic();
        }, initialDelayMs);
        if (typeof startTimer.unref === 'function') {
            startTimer.unref();
        }
    } else {
        void runOnce();
        schedulePeriodic();
    }

    return async function stopSweeper() {
        stopped = true;
        if (startTimer) {
            clearTimeout(startTimer);
            startTimer = null;
        }
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
        if (activeRun) {
            await activeRun;
        }
    };
}
