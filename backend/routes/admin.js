import express from 'express';
import pool from '../db.js';
import { formatSafeError, logAction } from '../utils/logger.js';
import { AUDIT_CATEGORIES } from '../utils/auditLog.js';
import { ensureSchema } from '../utils/schema.js';
import { sendError, sendSuccess } from '../utils/apiResponse.js';
import { invalidateUserAuthCache } from '../utils/s3Cache.js';
import {
    deletePushSubscriptionsForUser,
    getPushDeviceSummaryByUser,
} from '../utils/pushService.js';
import { revokeAllUploadTokensForUser } from '../utils/uploadTokenStore.js';
import {
    ALLOWED_LANGUAGES,
    getAppConfig,
    setUiLanguage,
} from '../utils/appConfig.js';

const LOGS_PAGE_DEFAULT = 100;
const LOGS_PAGE_MAX = 300;
const ONLINE_WINDOW_MIN = 5;
const POSITIVE_INT_RE = /^\d+$/;

function parseStrictPositiveInt(raw) {
    if (typeof raw === 'number') {
        return Number.isInteger(raw) && raw > 0 ? raw : null;
    }
    if (typeof raw !== 'string') {
        return null;
    }
    const trimmed = raw.trim();
    if (!POSITIVE_INT_RE.test(trimmed)) {
        return null;
    }
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

// Только для админа (server.js: checkSession + requireRole('admin')).
export function createAdminRouter(deps = {}) {
    const router = express.Router();
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    const loadAppConfig = deps.getAppConfig || getAppConfig;
    const saveUiLanguage = deps.setUiLanguage || setUiLanguage;
    const loadPushSummary =
        deps.getPushDeviceSummaryByUser ||
        (() => getPushDeviceSummaryByUser({ query: queryFn }));
    const deletePushForUser =
        deps.deletePushSubscriptionsForUser || deletePushSubscriptionsForUser;
    const revokeUploadTokensForUser =
        deps.revokeAllUploadTokensForUser || revokeAllUploadTokensForUser;
    const clearUserAuthCache =
        deps.invalidateUserAuthCache || invalidateUserAuthCache;
    const recordAction = deps.logAction || logAction;

    router.use((req, res, next) => {
        void req;
        res.set('Cache-Control', 'no-store');
        next();
    });

    // Таблица сессий connect-pg-simple создаётся при первом входе, поэтому её
    // отсутствие на свежей базе — не ошибка.
    async function activeSessionsByUser() {
        try {
            const { rows } = await queryFn(
                `SELECT sess->'user'->>'id' AS user_id, count(*)::int AS sessions
                 FROM "session"
                 WHERE expire > CURRENT_TIMESTAMP AND sess->'user' IS NOT NULL
                 GROUP BY 1`,
            );
            return new Map(
                rows.map((row) => [Number(row.user_id), row.sessions]),
            );
        } catch (err) {
            if (err.code === '42P01') {
                return new Map();
            }
            throw err;
        }
    }

    // GET /api/admin/settings — глобальные настройки приложения (язык и имя из .env)
    router.get('/settings', async (req, res) => {
        void req;
        try {
            const config = await loadAppConfig();
            return sendSuccess(res, {
                message: 'Настройки приложения загружены',
                payload: {
                    language: config.language,
                    appName: config.appName,
                    appShortName: config.appShortName,
                },
            });
        } catch (err) {
            console.error('admin settings get error:', formatSafeError(err));
            return sendError(res, {
                httpStatus: 500,
                message: 'Не удалось загрузить настройки приложения',
            });
        }
    });

    // PUT /api/admin/settings — обновление языка интерфейса галереи ('ru' | 'en')
    router.put('/settings', async (req, res) => {
        const rawLanguage = req.body?.language;
        if (
            typeof rawLanguage !== 'string' ||
            !ALLOWED_LANGUAGES.has(rawLanguage)
        ) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'Недопустимый язык интерфейса (разрешены ru или en)',
            });
        }
        try {
            await saveUiLanguage(rawLanguage);
            const config = await loadAppConfig();
            recordAction(
                req,
                'Изменён язык интерфейса',
                `language=${config.language}`,
                {
                    category: 'admin',
                    meta: { language: config.language },
                },
            );
            return sendSuccess(res, {
                message: 'Настройки приложения сохранены',
                payload: {
                    language: config.language,
                    appName: config.appName,
                    appShortName: config.appShortName,
                },
            });
        } catch (err) {
            if (err?.code === 'INVALID_LANGUAGE') {
                return sendError(res, {
                    httpStatus: 400,
                    status: 'warning',
                    message: err.message,
                });
            }
            console.error('admin settings update error:', formatSafeError(err));
            return sendError(res, {
                httpStatus: 500,
                message: 'Не удалось сохранить настройки приложения',
            });
        }
    });

    // GET /api/admin/stats — пользователи, их активность и общие цифры
    // Выполняем в 2 батча по 3 запроса (вместо 6 одновременно), чтобы один вызов
    // /stats не забирал 100% пула подключений PostgreSQL.
    router.get('/stats', async (req, res) => {
        void req;
        try {
            await ensureDbSchema();
            const [users, activity, lastLogins] = await Promise.all([
                queryFn(
                    `SELECT id, username, role, is_active, email, created_at,
                            last_login_at, last_login_method, last_seen_at
                     FROM users
                     ORDER BY is_active DESC, last_seen_at DESC NULLS LAST, id`,
                ),
                queryFn(
                    `SELECT user_id,
                        count(*) FILTER (WHERE category = 'auth' AND outcome = 'ok')::int AS logins,
                        coalesce(sum(CASE WHEN (meta->>'uploaded') ~ '^\\d{1,9}$' THEN (meta->>'uploaded')::bigint ELSE 0 END) FILTER (WHERE meta ? 'uploaded'), 0)::bigint AS uploaded,
                        count(*) FILTER (WHERE action = 'Открыл папку')::int AS folder_views,
                        count(DISTINCT meta->>'folder') FILTER (WHERE action = 'Открыл папку')::int AS folders_seen
                     FROM public.audit_log
                     WHERE user_id IS NOT NULL
                     GROUP BY user_id`,
                ),
                // откуда был последний вход: IP и устройство
                queryFn(
                    `SELECT DISTINCT ON (user_id) user_id, ip, device, created_at
                     FROM public.audit_log
                     WHERE category = 'auth' AND outcome = 'ok' AND user_id IS NOT NULL
                     ORDER BY user_id, created_at DESC`,
                ),
            ]);

            const [totals, sessions, pushByUser] = await Promise.all([
                queryFn(
                    `SELECT
                        c.folders,
                        c.media,
                        (SELECT count(*) FROM public.audit_log
                            WHERE category = 'auth' AND outcome = 'ok'
                              AND created_at > CURRENT_TIMESTAMP - interval '7 days')::int AS logins7d,
                        (SELECT count(*) FROM public.audit_log
                            WHERE category = 'auth' AND outcome = 'fail'
                              AND created_at > CURRENT_TIMESTAMP - interval '7 days')::int AS failedLogins7d,
                        (SELECT coalesce(sum(CASE WHEN (meta->>'uploaded') ~ '^\\d{1,9}$' THEN (meta->>'uploaded')::bigint ELSE 0 END), 0)
                            FROM public.audit_log
                            WHERE meta ? 'uploaded'
                              AND created_at > CURRENT_TIMESTAMP - interval '30 days')::bigint AS uploads30d
                     FROM (
                        SELECT count(*)::int AS folders,
                               coalesce(sum(image_count), 0)::int AS media
                        FROM public.cards
                     ) c`,
                ),
                activeSessionsByUser(),
                loadPushSummary(),
            ]);

            const activityById = new Map(
                activity.rows.map((row) => [row.user_id, row]),
            );
            const lastLoginById = new Map(
                lastLogins.rows.map((row) => [row.user_id, row]),
            );
            const onlineSince = Date.now() - ONLINE_WINDOW_MIN * 60 * 1000;

            const list = users.rows.map((user) => {
                const stats = activityById.get(user.id) || {};
                const lastLogin = lastLoginById.get(user.id) || null;
                const push = pushByUser.get(String(user.id)) || {
                    pushDevices: 0,
                    pushPlatforms: [],
                    lastPushAt: null,
                };
                const isActive = user.is_active !== false;
                const activeSessions = sessions.get(Number(user.id)) || 0;
                const lastSeenMs = user.last_seen_at
                    ? new Date(user.last_seen_at).getTime()
                    : Number.NaN;
                return {
                    id: user.id,
                    username: user.username,
                    role: user.role,
                    isActive,
                    email: user.email || [],
                    createdAt: user.created_at,
                    lastLoginAt: user.last_login_at,
                    lastLoginMethod: user.last_login_method,
                    lastLoginIp: lastLogin?.ip || null,
                    lastLoginDevice: lastLogin?.device || null,
                    lastSeenAt: user.last_seen_at,
                    online:
                        isActive &&
                        activeSessions > 0 &&
                        Number.isFinite(lastSeenMs) &&
                        lastSeenMs >= onlineSince,
                    activeSessions,
                    logins: stats.logins || 0,
                    uploaded: Number(stats.uploaded) || 0,
                    folderViews: stats.folder_views || 0,
                    foldersSeen: stats.folders_seen || 0,
                    pushDevices: push.pushDevices,
                    pushPlatforms: push.pushPlatforms,
                    lastPushAt: push.lastPushAt || null,
                };
            });

            const t = totals.rows[0] || {};
            return sendSuccess(res, {
                message: 'Статистика загружена',
                payload: {
                    users: list,
                    totals: {
                        users: list.length,
                        activeUsers: list.filter((u) => u.isActive).length,
                        onlineUsers: list.filter((u) => u.online).length,
                        pushUsers: list.filter((u) => u.pushDevices > 0).length,
                        pushDevices: list.reduce(
                            (sum, u) => sum + u.pushDevices,
                            0,
                        ),
                        folders: t.folders || 0,
                        media: t.media || 0,
                        logins7d: t.logins7d || 0,
                        failedLogins7d: t.failedlogins7d || 0,
                        uploads30d: Number(t.uploads30d) || 0,
                    },
                },
            });
        } catch (err) {
            console.error('admin stats error:', formatSafeError(err));
            return sendError(res, {
                httpStatus: 500,
                message: 'Не удалось загрузить статистику',
            });
        }
    });

    // GET /api/admin/logs?limit=100&before=<id>&after=<id>&q=&category=&userId=&order=desc
    router.get('/logs', async (req, res) => {
        try {
            await ensureDbSchema();
            const parsedLimit = parseStrictPositiveInt(req.query.limit);
            const limit = Math.min(
                parsedLimit || LOGS_PAGE_DEFAULT,
                LOGS_PAGE_MAX,
            );
            const ascending = req.query.order === 'asc';
            const where = [];
            const params = [];
            const param = (value) => {
                params.push(value);
                return `$${params.length}`;
            };

            const cursor = parseStrictPositiveInt(
                ascending ? req.query.after : req.query.before,
            );
            if (cursor !== null) {
                where.push(`id ${ascending ? '>' : '<'} ${param(cursor)}`);
            }

            const category = String(req.query.category || '');
            if (AUDIT_CATEGORIES.includes(category)) {
                where.push(`category = ${param(category)}`);
            }
            if (req.query.outcome === 'fail' || req.query.outcome === 'ok') {
                where.push(`outcome = ${param(req.query.outcome)}`);
            }

            const userId = parseStrictPositiveInt(req.query.userId);
            if (userId !== null) {
                where.push(`user_id = ${param(userId)}`);
            }

            const q = String(req.query.q || '')
                .trim()
                .slice(0, 100);
            if (q) {
                const like = param(
                    `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`,
                );
                where.push(
                    `(action ILIKE ${like} OR details ILIKE ${like} OR email ILIKE ${like} OR ip ILIKE ${like} OR path ILIKE ${like} OR device ILIKE ${like})`,
                );
            }

            const { rows } = await queryFn(
                `SELECT id, created_at, category, outcome, action, details, meta,
                        user_id, email, ip, device, method, path
                 FROM public.audit_log
                 ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                 ORDER BY id ${ascending ? 'ASC' : 'DESC'}
                 LIMIT ${param(limit + 1)}`,
                params,
            );

            const hasMore = rows.length > limit;
            const items = hasMore ? rows.slice(0, limit) : rows;
            const nextCursor = hasMore ? items[items.length - 1].id : null;

            return sendSuccess(res, {
                message: 'Журнал загружен',
                payload: {
                    items: items.map((row) => ({
                        id: Number(row.id),
                        createdAt: row.created_at,
                        category: row.category,
                        outcome: row.outcome,
                        action: row.action,
                        details: row.details,
                        meta: row.meta,
                        userId: row.user_id,
                        email: row.email,
                        ip: row.ip,
                        device: row.device,
                        method: row.method,
                        path: row.path,
                    })),
                    nextCursor: nextCursor ? Number(nextCursor) : null,
                },
            });
        } catch (err) {
            console.error('admin logs error:', formatSafeError(err));
            return sendError(res, {
                httpStatus: 500,
                message: 'Не удалось загрузить журнал',
            });
        }
    });

    // POST /api/admin/users/:id/revoke-sessions — выйти на всех устройствах
    router.post('/users/:id/revoke-sessions', async (req, res) => {
        const id = parseStrictPositiveInt(req.params.id);
        if (id === null) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'Некорректный id пользователя',
            });
        }
        try {
            // Инкрементируем session_version ДО удаления строк из "session", чтобы
            // ни один in-flight запрос целевого пользователя не мог «воскресить» сессию.
            try {
                await queryFn(
                    `UPDATE users
                     SET session_version = COALESCE(session_version, 1) + 1
                     WHERE id = $1`,
                    [id],
                );
            } catch (verErr) {
                if (verErr?.code !== '42703') {
                    throw verErr;
                }
            }

            let rowCount = 0;
            let missingSessionTable = false;
            try {
                const delRes = await queryFn(
                    `DELETE FROM "session" WHERE sess->'user'->>'id' = $1`,
                    [String(id)],
                );
                rowCount = delRes.rowCount || 0;
            } catch (err) {
                if (err.code === '42P01') {
                    missingSessionTable = true;
                } else {
                    throw err;
                }
            }
            await Promise.all([
                clearUserAuthCache(id).catch((cacheErr) => {
                    console.error(
                        'Failed to invalidate auth cache on session revoke:',
                        formatSafeError(cacheErr),
                    );
                }),
                deletePushForUser(id).catch((pushErr) => {
                    console.error(
                        'Failed to delete push subscriptions on session revoke:',
                        formatSafeError(pushErr),
                    );
                }),
                revokeUploadTokensForUser(id).catch((tokenErr) => {
                    console.error(
                        'Failed to revoke upload tokens on session revoke:',
                        formatSafeError(tokenErr),
                    );
                }),
            ]);
            recordAction(
                req,
                'Завершены сессии пользователя',
                `id ${id}: ${rowCount}`,
                {
                    category: 'security',
                    meta: {
                        targetUserId: id,
                        sessions: rowCount,
                        missingSessionTable,
                    },
                },
            );
            if (missingSessionTable) {
                return sendSuccess(res, {
                    message: 'Активных сессий нет',
                    payload: { revoked: 0 },
                });
            }
            return sendSuccess(res, {
                message: `Завершено сессий: ${rowCount}`,
                payload: { revoked: rowCount },
            });
        } catch (err) {
            console.error('revoke sessions error:', formatSafeError(err));
            return sendError(res, {
                httpStatus: 500,
                message: 'Не удалось завершить сессии',
            });
        }
    });

    return router;
}

export default createAdminRouter();
