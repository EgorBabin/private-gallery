import pool from '../db.js';
import { ensureSchema } from './schema.js';
import { formatSafeError } from './logger.js';

// Журнал действий в PostgreSQL (страница «Журнал» в админке).
// Пишется всё, что делают вошедшие пользователи, и все попытки входа.
// Запросы ботов без сессии (они только стучатся в API) не пишутся.

const RETENTION_DEFAULT_DAYS = 180;
const rawRetentionDays = Number(
    process.env.AUDIT_LOG_RETENTION_DAYS || RETENTION_DEFAULT_DAYS,
);
const RETENTION_DAYS =
    Number.isInteger(rawRetentionDays) && rawRetentionDays > 0
        ? rawRetentionDays
        : RETENTION_DEFAULT_DAYS;
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export const AUDIT_CATEGORIES = [
    'auth',
    'admin',
    'activity',
    'security',
    'error',
];

const AUTH_PATH_RE = /^\/api\/(?:google|telegram|yandex|logout)(?:\/|$)/;
const ADMIN_PATH_RE =
    /^\/api\/(?:users|admin|mobile|gallery\/(?:upload|upload-tokens|reorder|media-soft-delete|batch-soft-delete|set-cover|cover-collage|sort-by-date|shares|check-duplicates|server-health|cards-admin|reconcile|pending-deletions))(?:\/|$)/;
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

function stripControls(str) {
    let out = '';
    const cleaned = String(str ?? '').replace(ANSI_ESCAPE_RE, '');
    for (let i = 0; i < cleaned.length; i += 1) {
        const code = cleaned.charCodeAt(i);
        if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
            out += ' ';
        } else {
            out += cleaned[i];
        }
    }
    return out;
}

function truncate(value, max) {
    const text = stripControls(value);
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function safeJsonStringify(value) {
    try {
        return JSON.stringify(value);
    } catch {
        return '[Unserializable]';
    }
}

/** ✅ — успех, ❌/⚠️ и ошибки маршрутов — неудача, иначе без оценки. */
export function outcomeOf(action) {
    const text = String(action || '');
    if (text.startsWith('✅')) {
        return 'ok';
    }
    if (
        /^(❌|⚠️)/.test(text) ||
        /\b(error|failed)\b/i.test(text) ||
        /не удалось|ошибка/i.test(text)
    ) {
        return 'fail';
    }
    return null;
}

export function categoryOf(path, action) {
    if (AUTH_PATH_RE.test(path)) {
        return 'auth';
    }
    if (outcomeOf(action) === 'fail') {
        return 'error';
    }
    if (ADMIN_PATH_RE.test(path)) {
        return 'admin';
    }
    return 'activity';
}

/** Убирает служебные хэштеги вида "#gallery.js #upload" и управляющие символы из описания. */
export function cleanDetails(extra) {
    if (extra === undefined || extra === null || extra === '') {
        return null;
    }
    const text = typeof extra === 'string' ? extra : safeJsonStringify(extra);
    const cleaned = stripControls(text)
        .replace(/#[\w.-]+/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    return cleaned ? truncate(cleaned, 1000) : null;
}

export function writeAuditLog(entry) {
    ensureSchema()
        .then(() =>
            pool.query(
                `INSERT INTO public.audit_log
                    (category, outcome, action, details, meta, user_id, email, ip, device, method, path)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
                [
                    entry.category,
                    entry.outcome,
                    truncate(entry.action, 300),
                    entry.details,
                    entry.meta ? safeJsonStringify(entry.meta) : null,
                    entry.userId !== null &&
                    entry.userId !== undefined &&
                    entry.userId !== '' &&
                    typeof entry.userId !== 'boolean' &&
                    Number.isInteger(Number(entry.userId)) &&
                    Number(entry.userId) > 0
                        ? Number(entry.userId)
                        : null,
                    entry.email ? truncate(entry.email, 254) : null,
                    entry.ip ? truncate(entry.ip, 64) : null,
                    entry.device ? truncate(entry.device, 120) : null,
                    entry.method ? truncate(entry.method, 10) : null,
                    entry.path ? truncate(entry.path, 300) : null,
                ],
            ),
        )
        .catch((err) => {
            console.error('Failed to write audit log:', formatSafeError(err));
        });
}

/** Удаляет записи старше AUDIT_LOG_RETENTION_DAYS, раз в сутки (в worker). */
export function startAuditLogPruner(options = {}) {
    const initialDelayMs =
        Number.isFinite(Number(options?.initialDelayMs)) &&
        Number(options?.initialDelayMs) > 0
            ? Math.floor(Number(options.initialDelayMs))
            : 0;
    const intervalMs =
        Number.isFinite(Number(options?.intervalMs)) &&
        Number(options?.intervalMs) > 0
            ? Math.floor(Number(options.intervalMs))
            : PRUNE_INTERVAL_MS;
    const ensureDbSchema = options?.ensureSchema || ensureSchema;
    const queryFn =
        options?.query || ((sql, params) => pool.query(sql, params));
    const retentionDays =
        Number.isInteger(Number(options?.retentionDays)) &&
        Number(options?.retentionDays) > 0
            ? Number(options.retentionDays)
            : RETENTION_DAYS;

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
                await ensureDbSchema();
                if (stopped) {
                    return;
                }
                const result = await queryFn(
                    `DELETE FROM public.audit_log
                     WHERE created_at < CURRENT_TIMESTAMP - make_interval(days => $1)`,
                    [retentionDays],
                );
                if (result?.rowCount > 0) {
                    console.log(
                        `[audit-log] Pruned ${result.rowCount} old entries`,
                    );
                }
            } catch (err) {
                if (!stopped) {
                    console.error(
                        '[audit-log] Prune failed:',
                        formatSafeError(err),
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

    return async function stopAuditLogPruner() {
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
