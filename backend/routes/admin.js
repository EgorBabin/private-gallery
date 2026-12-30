import express from 'express';
import path from 'path';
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
import {
    isValidUploadTokenId,
    revokeAllUploadTokensForUser,
    revokeUploadToken,
} from '../utils/uploadTokenStore.js';
import {
    ALLOWED_LANGUAGES,
    getAppConfig,
    getStripGpsByDefault,
    getStripGpsDerived,
    resolveDefaultStripGps,
    resolveDefaultStripGpsDerived,
    setStripGpsByDefault,
    setStripGpsDerived,
    setUiLanguage,
} from '../utils/appConfig.js';
import { listAllActiveShareLinks } from '../utils/shareStore.js';
import { listAllActiveDropLinks } from '../utils/dropStore.js';
import { parseCardPath } from '../utils/cardsStore.js';
import { parseSoftDeleteBase } from '../utils/deletionMarker.js';
import { getSignedUrlForKey, listObjects } from '../utils/s3Client.js';
import { purgePendingDeleteKeys } from '../workers/softDeleteSweeper.js';
import {
    deleteS3DbBackup,
    getDbBackupConfig,
    isValidBackupFileName,
    listS3DbBackups,
} from '../utils/dbBackup.js';
import {
    getActiveDbBackupJob,
    publishDbBackupJobSingleFlight,
} from '../utils/jobQueue.js';

const LOGS_PAGE_DEFAULT = 100;
const LOGS_PAGE_MAX = 300;
const ONLINE_WINDOW_MIN = 5;
const POSITIVE_INT_RE = /^\d+$/;
const PREVIEW_ROOT = 'preview/';
const MAX_PENDING_DELETE_S3_PAGES = 20;
const MAX_CONTROL_PENDING_DELETIONS = 500;
const PENDING_DELETE_SIGN_CONCURRENCY = 6;
const MAX_MANUAL_PURGE_KEYS = 50;
const DAY_MS = 24 * 60 * 60 * 1000;
const DB_BACKUP_LAST_STATUS_KEY = 'db_backup_last_status';

function parseDbBackupLastStatus(rawValue) {
    if (typeof rawValue !== 'string' || !rawValue.trim()) {
        return null;
    }
    try {
        const parsed = JSON.parse(rawValue);
        if (!parsed || typeof parsed !== 'object') {
            return null;
        }
        const status =
            parsed.status === 'ok' || parsed.status === 'error'
                ? parsed.status
                : null;
        if (!status) {
            return null;
        }
        const at =
            typeof parsed.at === 'string' &&
            Number.isFinite(Date.parse(parsed.at))
                ? new Date(parsed.at).toISOString()
                : null;
        const fileName =
            typeof parsed.fileName === 'string' && parsed.fileName.trim()
                ? parsed.fileName.trim().slice(0, 128)
                : null;
        const error =
            status === 'error' &&
            typeof parsed.error === 'string' &&
            parsed.error.trim()
                ? parsed.error.trim().slice(0, 120)
                : null;
        return { status, at, fileName, error };
    } catch {
        return null;
    }
}

function sanitizeS3Key(value) {
    const raw = String(value || '').trim();
    if (raw.includes('..') || raw.includes('\\') || raw.includes('\0')) {
        return '';
    }
    return raw.replace(/^\/+/, '');
}

function stripExt(name) {
    const ext = path.posix.extname(name);
    return ext ? name.slice(0, -ext.length) : name;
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
    const parsedFolderPath = parseCardPath(`${parts[0]}/${parts[1]}`);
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
        Math.ceil((deleteDueAt.getTime() - Date.now()) / DAY_MS),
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

async function mapWithConcurrency(items, limit, mapper) {
    if (!Array.isArray(items) || items.length === 0) {
        return [];
    }
    const results = new Array(items.length);
    let cursor = 0;
    async function worker() {
        while (true) {
            const idx = cursor;
            cursor += 1;
            if (idx >= items.length) {
                return;
            }
            results[idx] = await mapper(items[idx], idx);
        }
    }
    const count = Math.min(limit, items.length);
    await Promise.all(Array.from({ length: count }, () => worker()));
    return results;
}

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
    const loadStripGpsByDefault =
        deps.getStripGpsOriginals ||
        deps.getStripGpsByDefault ||
        (deps.query
            ? () =>
                  getStripGpsByDefault({
                      query: queryFn,
                      ensureSchema: ensureDbSchema,
                  })
            : deps.getAppConfig
              ? async () => resolveDefaultStripGps()
              : getStripGpsByDefault);
    const saveStripGpsByDefault =
        deps.setStripGpsOriginals ||
        deps.setStripGpsByDefault ||
        (deps.query
            ? (val) =>
                  setStripGpsByDefault(val, {
                      query: queryFn,
                      ensureSchema: ensureDbSchema,
                  })
            : setStripGpsByDefault);
    const loadStripGpsDerived =
        deps.getStripGpsDerived ||
        (deps.query
            ? () =>
                  getStripGpsDerived({
                      query: queryFn,
                      ensureSchema: ensureDbSchema,
                  })
            : deps.getAppConfig
              ? async () => resolveDefaultStripGpsDerived()
              : getStripGpsDerived);
    const saveStripGpsDerived =
        deps.setStripGpsDerived ||
        (deps.query
            ? (val) =>
                  setStripGpsDerived(val, {
                      query: queryFn,
                      ensureSchema: ensureDbSchema,
                  })
            : setStripGpsDerived);
    const loadPushSummary =
        deps.getPushDeviceSummaryByUser ||
        (() => getPushDeviceSummaryByUser({ query: queryFn }));
    const deletePushForUser =
        deps.deletePushSubscriptionsForUser || deletePushSubscriptionsForUser;
    const revokeUploadTokensForUser =
        deps.revokeAllUploadTokensForUser || revokeAllUploadTokensForUser;
    const revokeSingleUploadToken =
        deps.revokeUploadToken ||
        ((opts) =>
            revokeUploadToken(opts, {
                query: queryFn,
                ensureSchema: ensureDbSchema,
            }));
    const loadAllActiveShares =
        deps.listAllActiveShareLinks ||
        (() =>
            listAllActiveShareLinks({
                query: queryFn,
                ensureSchema: async () => {},
            }));
    const loadAllActiveDrops =
        deps.listAllActiveDropLinks ||
        (() =>
            listAllActiveDropLinks({
                query: queryFn,
                ensureSchema: async () => {},
            }));
    const listS3Objects = deps.listObjects || listObjects;
    const signUrl = deps.getSignedUrlForKey || getSignedUrlForKey;
    const purgeKeys = deps.purgePendingDeleteKeys || purgePendingDeleteKeys;
    const getBackupConfig = deps.getDbBackupConfig || getDbBackupConfig;
    const listBackups = deps.listS3DbBackups || listS3DbBackups;
    const deleteBackup = deps.deleteS3DbBackup || deleteS3DbBackup;
    const checkBackupFileName =
        deps.isValidBackupFileName || isValidBackupFileName;
    const publishBackupJob =
        deps.publishDbBackupJobSingleFlight || publishDbBackupJobSingleFlight;
    const loadActiveBackupJob =
        deps.getActiveDbBackupJob || getActiveDbBackupJob;
    async function loadDbBackupLastStatus() {
        if (typeof deps.getDbBackupLastStatus === 'function') {
            return deps.getDbBackupLastStatus();
        }
        try {
            const { rows } = await queryFn(
                `SELECT value
                 FROM public.app_settings
                 WHERE key = $1
                 LIMIT 1`,
                [DB_BACKUP_LAST_STATUS_KEY],
            );
            return parseDbBackupLastStatus(rows?.[0]?.value);
        } catch (err) {
            if (err?.code === '42P01') {
                return null;
            }
            throw err;
        }
    }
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

    // GET /api/admin/settings — глобальные настройки приложения (язык, имя из .env и 2-переключательная политика GPS)
    router.get('/settings', async (req, res) => {
        void req;
        try {
            const [config, stripGpsOriginals, stripGpsDerived] =
                await Promise.all([
                    loadAppConfig(),
                    loadStripGpsByDefault(),
                    loadStripGpsDerived(),
                ]);
            const resolvedOriginals = Boolean(stripGpsOriginals);
            const resolvedDerived = Boolean(stripGpsDerived);
            return sendSuccess(res, {
                message: 'Настройки приложения загружены',
                payload: {
                    language: config.language,
                    appName: config.appName,
                    appShortName: config.appShortName,
                    stripGpsOriginals: resolvedOriginals,
                    stripGpsDerived: resolvedDerived,
                    stripGpsByDefault: resolvedOriginals,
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

    // PUT /api/admin/settings — обновление языка интерфейса ('ru' | 'en') и/или политики GPS (оригиналы + производные)
    router.put('/settings', async (req, res) => {
        const hasLanguage = req.body?.language !== undefined;
        const hasStripGpsOriginals = req.body?.stripGpsOriginals !== undefined;
        const hasStripGpsAlias = req.body?.stripGpsByDefault !== undefined;
        const hasStripGpsDerived = req.body?.stripGpsDerived !== undefined;
        const hasAnyOriginals = hasStripGpsOriginals || hasStripGpsAlias;
        if (!hasLanguage && !hasAnyOriginals && !hasStripGpsDerived) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'Передайте хотя бы один параметр настроек',
            });
        }

        const rawLanguage = req.body?.language;
        if (
            hasLanguage &&
            (typeof rawLanguage !== 'string' ||
                !ALLOWED_LANGUAGES.has(rawLanguage))
        ) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'Недопустимый язык интерфейса (разрешены ru или en)',
            });
        }

        const rawStripGpsOriginals = req.body?.stripGpsOriginals;
        if (hasStripGpsOriginals && typeof rawStripGpsOriginals !== 'boolean') {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message:
                    'Параметр stripGpsOriginals должен быть true или false',
            });
        }

        const rawStripGpsAlias = req.body?.stripGpsByDefault;
        if (hasStripGpsAlias && typeof rawStripGpsAlias !== 'boolean') {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message:
                    'Параметр stripGpsByDefault должен быть true или false',
            });
        }

        if (
            hasStripGpsOriginals &&
            hasStripGpsAlias &&
            rawStripGpsOriginals !== rawStripGpsAlias
        ) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message:
                    'Параметры stripGpsOriginals и stripGpsByDefault не могут противоречить друг другу',
            });
        }

        const rawStripGpsDerived = req.body?.stripGpsDerived;
        if (hasStripGpsDerived && typeof rawStripGpsDerived !== 'boolean') {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'Параметр stripGpsDerived должен быть true или false',
            });
        }

        const nextStripGpsOriginals = hasStripGpsOriginals
            ? rawStripGpsOriginals
            : rawStripGpsAlias;

        try {
            if (hasLanguage) {
                await saveUiLanguage(rawLanguage);
            }
            if (hasAnyOriginals) {
                await saveStripGpsByDefault(nextStripGpsOriginals);
            }
            if (hasStripGpsDerived) {
                await saveStripGpsDerived(rawStripGpsDerived);
            }
            const [config, stripGpsOriginals, stripGpsDerived] =
                await Promise.all([
                    loadAppConfig(),
                    loadStripGpsByDefault(),
                    loadStripGpsDerived(),
                ]);
            const resolvedOriginals = Boolean(stripGpsOriginals);
            const resolvedDerived = Boolean(stripGpsDerived);
            const isLegacyOnlyOriginalsUpdate =
                !hasLanguage &&
                !hasStripGpsOriginals &&
                !hasStripGpsDerived &&
                hasStripGpsAlias;

            if (isLegacyOnlyOriginalsUpdate) {
                recordAction(
                    req,
                    'Изменена политика GPS по умолчанию',
                    `stripGpsByDefault=${resolvedOriginals}`,
                    {
                        category: 'admin',
                        meta: { stripGpsByDefault: resolvedOriginals },
                    },
                );
            } else if (hasLanguage && !hasAnyOriginals && !hasStripGpsDerived) {
                recordAction(
                    req,
                    'Изменён язык интерфейса',
                    `language=${config.language}`,
                    {
                        category: 'admin',
                        meta: { language: config.language },
                    },
                );
            } else if (!hasLanguage) {
                recordAction(
                    req,
                    'Изменена политика GPS по умолчанию',
                    `stripGpsOriginals=${resolvedOriginals}, stripGpsDerived=${resolvedDerived}`,
                    {
                        category: 'admin',
                        meta: {
                            stripGpsOriginals: resolvedOriginals,
                            stripGpsDerived: resolvedDerived,
                            stripGpsByDefault: resolvedOriginals,
                        },
                    },
                );
            } else {
                recordAction(
                    req,
                    'Обновлены настройки приложения',
                    `language=${config.language}, stripGpsOriginals=${resolvedOriginals}, stripGpsDerived=${resolvedDerived}`,
                    {
                        category: 'admin',
                        meta: {
                            language: config.language,
                            stripGpsOriginals: resolvedOriginals,
                            stripGpsDerived: resolvedDerived,
                            stripGpsByDefault: resolvedOriginals,
                        },
                    },
                );
            }
            return sendSuccess(res, {
                message: 'Настройки приложения сохранены',
                payload: {
                    language: config.language,
                    appName: config.appName,
                    appShortName: config.appShortName,
                    stripGpsOriginals: resolvedOriginals,
                    stripGpsDerived: resolvedDerived,
                    stripGpsByDefault: resolvedOriginals,
                },
            });
        } catch (err) {
            if (
                err?.code === 'INVALID_LANGUAGE' ||
                err?.code === 'INVALID_STRIP_GPS'
            ) {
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

    async function loadPendingDeletionsOverview(cardTitleByPath) {
        const rawItems = [];
        let nextToken = undefined;
        let isTruncated = false;

        for (
            let pageNum = 0;
            pageNum < MAX_PENDING_DELETE_S3_PAGES;
            pageNum += 1
        ) {
            const page = await listS3Objects(PREVIEW_ROOT, 1000, nextToken);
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
                    PENDING_DELETE_SIGN_CONCURRENCY,
                    async ({ obj, key, parsed }) => {
                        const url = await signUrl(key, 60 * 5, {
                            skipHead: true,
                        }).catch(() => null);
                        return {
                            ...parsed,
                            albumTitle:
                                cardTitleByPath.get(parsed.folderPath) ||
                                parsed.folderPath,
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
            if (
                !isTruncated ||
                !nextToken ||
                rawItems.length >= MAX_CONTROL_PENDING_DELETIONS
            ) {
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

        return { items, isTruncated };
    }

    // GET /api/admin/control-overview — единая панель контроля (корзина, ссылки, токены, бэкапы)
    router.get('/control-overview', async (req, res) => {
        void req;
        try {
            await ensureDbSchema();

            const [cardsRes, activeSharesRaw, activeDropsRaw, tokensRes] =
                await Promise.all([
                    queryFn('SELECT path, title FROM public.cards').catch(
                        () => ({
                            rows: [],
                        }),
                    ),
                    loadAllActiveShares().catch((err) => {
                        console.error(
                            'control-overview shares error:',
                            formatSafeError(err),
                        );
                        return [];
                    }),
                    loadAllActiveDrops().catch((err) => {
                        console.error(
                            'control-overview drops error:',
                            formatSafeError(err),
                        );
                        return [];
                    }),
                    queryFn(
                        `SELECT t.id, t.user_id, t.label, t.created_at, t.last_used_at, t.expires_at,
                            u.username
                     FROM public.upload_tokens t
                     LEFT JOIN public.users u ON u.id::text = t.user_id
                     WHERE t.revoked_at IS NULL
                       AND (t.expires_at IS NULL OR t.expires_at > NOW())
                     ORDER BY t.created_at DESC`,
                    ).catch((err) => {
                        if (err?.code === '42P01') {
                            return { rows: [] };
                        }
                        console.error(
                            'control-overview upload tokens error:',
                            formatSafeError(err),
                        );
                        return { rows: [] };
                    }),
                ]);

            const cardTitleByPath = new Map(
                (cardsRes?.rows || []).map((row) => [
                    String(row.path || ''),
                    String(row.title || row.path || ''),
                ]),
            );

            let backupConfig = null;
            try {
                backupConfig = getBackupConfig();
            } catch (cfgErr) {
                console.error(
                    'control-overview backup config error:',
                    formatSafeError(cfgErr),
                );
                backupConfig = {
                    enabled: false,
                    prefix: '_backups/db',
                    intervalHours: 24,
                    retentionCount: 14,
                    encrypted: false,
                };
            }

            const [
                pendingDeletions,
                backupItems,
                activeBackupJob,
                backupLastStatus,
            ] = await Promise.all([
                loadPendingDeletionsOverview(cardTitleByPath).catch((err) => {
                    console.error(
                        'control-overview pending deletions error:',
                        formatSafeError(err),
                    );
                    return { items: [], isTruncated: false };
                }),
                Promise.resolve()
                    .then(() => listBackups())
                    .catch((err) => {
                        console.error(
                            'control-overview backup list error:',
                            formatSafeError(err),
                        );
                        return [];
                    }),
                Promise.resolve()
                    .then(() => loadActiveBackupJob())
                    .catch((err) => {
                        console.error(
                            'control-overview active backup job error:',
                            formatSafeError(err),
                        );
                        return null;
                    }),
                Promise.resolve()
                    .then(() => loadDbBackupLastStatus())
                    .catch((err) => {
                        console.error(
                            'control-overview backup lastStatus error:',
                            formatSafeError(err),
                        );
                        return null;
                    }),
            ]);

            const activeShares = (activeSharesRaw || []).map((share) => ({
                id: share.id,
                folderPath: share.folderPath,
                albumTitle:
                    share.cardTitle ||
                    cardTitleByPath.get(share.folderPath) ||
                    share.folderPath,
                label: share.label,
                selectedCount: share.selectedCount,
                allowDownload: share.allowDownload,
                viewsCount: share.viewsCount,
                maxViews: share.maxViews,
                expiresAt: share.expiresAt,
                createdBy: share.createdBy,
                createdAt: share.createdAt,
            }));

            const activeDrops = (activeDropsRaw || []).map((drop) => ({
                id: drop.id,
                folderPath: drop.folderPath,
                albumTitle:
                    drop.cardTitle ||
                    cardTitleByPath.get(drop.folderPath) ||
                    drop.folderPath,
                label: drop.label,
                maxFiles: drop.maxFiles,
                uploadedCount: drop.uploadedCount,
                remainingFiles: drop.remainingFiles,
                expiresAt: drop.expiresAt,
                createdBy: drop.createdBy,
                createdAt: drop.createdAt,
            }));

            const uploadTokens = (tokensRes?.rows || []).map((row) => ({
                id: row.id,
                userId: row.user_id,
                username: row.username || null,
                label: row.label,
                createdAt: row.created_at
                    ? new Date(row.created_at).toISOString()
                    : null,
                lastUsedAt: row.last_used_at
                    ? new Date(row.last_used_at).toISOString()
                    : null,
                expiresAt: row.expires_at
                    ? new Date(row.expires_at).toISOString()
                    : null,
            }));

            return sendSuccess(res, {
                message: 'Обзор управления загружен',
                payload: {
                    pendingDeletions,
                    activeShares,
                    activeDrops,
                    uploadTokens,
                    backups: {
                        config: backupConfig,
                        items: Array.isArray(backupItems) ? backupItems : [],
                        activeJob: activeBackupJob || null,
                        lastStatus: backupLastStatus || null,
                    },
                },
            });
        } catch (err) {
            console.error(
                'admin control-overview error:',
                formatSafeError(err),
            );
            return sendError(res, {
                httpStatus: 500,
                message: 'Не удалось загрузить обзор управления',
            });
        }
    });

    // POST /api/admin/media-purge — принудительная безвозвратная очистка элементов корзины
    router.post('/media-purge', async (req, res) => {
        try {
            const rawKeys = req.body?.keys;
            if (
                !Array.isArray(rawKeys) ||
                rawKeys.length === 0 ||
                rawKeys.length > MAX_MANUAL_PURGE_KEYS
            ) {
                return sendError(res, {
                    httpStatus: 400,
                    status: 'warning',
                    message: `Передайте от 1 до ${MAX_MANUAL_PURGE_KEYS} ключей корзины в поле keys[]`,
                });
            }

            const validatedKeys = [];
            const seen = new Set();
            for (const rawKey of rawKeys) {
                if (typeof rawKey !== 'string') {
                    return sendError(res, {
                        httpStatus: 400,
                        status: 'warning',
                        message: 'Некорректный ключ в keys[]',
                    });
                }
                const parsed = parsePendingDeletePreviewMeta(rawKey);
                if (!parsed) {
                    return sendError(res, {
                        httpStatus: 400,
                        status: 'warning',
                        message:
                            'Все ключи должны указывать на файлы в корзине (pending deletion)',
                    });
                }
                if (!seen.has(parsed.key)) {
                    seen.add(parsed.key);
                    validatedKeys.push(parsed.key);
                }
            }

            const result = await purgeKeys(validatedKeys);
            const purged = Array.isArray(result?.purged) ? result.purged : [];
            const failed = Array.isArray(result?.failed) ? result.failed : [];

            recordAction(
                req,
                'Принудительное удаление из корзины',
                `purged=${purged.length}, failed=${failed.length}`,
                {
                    category: 'admin',
                    meta: {
                        purged: purged.length,
                        failed: failed.length,
                    },
                },
            );

            return sendSuccess(res, {
                message:
                    failed.length > 0
                        ? `Удалено навсегда: ${purged.length}, ошибок: ${failed.length}`
                        : `Удалено навсегда: ${purged.length}`,
                payload: { purged, failed },
            });
        } catch (err) {
            console.error('admin media-purge error:', formatSafeError(err));
            return sendError(res, {
                httpStatus: 500,
                message: 'Не удалось очистить выбранные файлы из корзины',
            });
        }
    });

    // DELETE /api/admin/upload-tokens/:id — отозвать любой персональный токен загрузки
    router.delete('/upload-tokens/:id', async (req, res) => {
        try {
            const id = String(req.params.id || '').trim();
            if (!isValidUploadTokenId(id)) {
                return sendError(res, {
                    httpStatus: 400,
                    status: 'warning',
                    message: 'Некорректный id токена',
                });
            }

            const revoked = await revokeSingleUploadToken({
                id,
                requesterUserId: String(req.session?.user?.id || 'admin'),
                isAdmin: true,
            });
            if (!revoked) {
                return sendError(res, {
                    httpStatus: 404,
                    status: 'warning',
                    message: 'Токен загрузки не найден',
                });
            }

            recordAction(
                req,
                'Отозван токен загрузки',
                `${revoked.label} (${revoked.id})`,
                {
                    category: 'security',
                    meta: {
                        tokenId: revoked.id,
                        targetUserId: revoked.userId,
                    },
                },
            );

            return sendSuccess(res, {
                message: 'Токен загрузки отозван',
                payload: { ok: true, id: revoked.id },
            });
        } catch (err) {
            console.error(
                'admin revoke upload token error:',
                formatSafeError(err),
            );
            return sendError(res, {
                httpStatus: 500,
                message: 'Не удалось отозвать токен загрузки',
            });
        }
    });

    // GET /api/admin/backups — конфигурация, список S3-бэкапов БД и активная задача
    router.get('/backups', async (req, res) => {
        void req;
        try {
            const config = getBackupConfig();
            const [items, activeJob, lastStatus] = await Promise.all([
                listBackups(),
                loadActiveBackupJob().catch(() => null),
                loadDbBackupLastStatus().catch(() => null),
            ]);
            return sendSuccess(res, {
                message: 'Список бэкапов загружен',
                payload: {
                    config,
                    items: Array.isArray(items) ? items : [],
                    activeJob: activeJob || null,
                    lastStatus: lastStatus || null,
                },
            });
        } catch (err) {
            console.error('admin backups list error:', formatSafeError(err));
            return sendError(res, {
                httpStatus: 500,
                message: 'Не удалось загрузить список бэкапов БД',
            });
        }
    });

    // POST /api/admin/backups — запустить создание бэкапа БД в S3 (single-flight)
    router.post('/backups', async (req, res) => {
        try {
            const triggeredBy = String(
                req.session?.user?.username || req.session?.user?.id || 'admin',
            );
            const result = await publishBackupJob({ triggeredBy });
            if (!result?.enqueued) {
                return sendError(res, {
                    httpStatus: 409,
                    status: 'warning',
                    message: 'Создание бэкапа БД уже выполняется',
                });
            }

            recordAction(
                req,
                'Запущен бэкап БД в S3',
                `jobId=${result.jobId ?? ''}`,
                {
                    category: 'admin',
                    meta: { jobId: result.jobId ?? null },
                },
            );

            return sendSuccess(res, {
                httpStatus: 202,
                status: 'accepted',
                message: 'Задача создания бэкапа БД поставлена в очередь',
                payload: {
                    enqueued: true,
                    jobId: result.jobId ?? null,
                },
            });
        } catch (err) {
            console.error('admin backups trigger error:', formatSafeError(err));
            return sendError(res, {
                httpStatus: 500,
                message: 'Не удалось запустить создание бэкапа БД',
            });
        }
    });

    // DELETE /api/admin/backups/:name — удалить файл бэкапа БД из S3
    router.delete('/backups/:name', async (req, res) => {
        try {
            const name = String(req.params.name || '').trim();
            if (!checkBackupFileName(name)) {
                return sendError(res, {
                    httpStatus: 400,
                    status: 'warning',
                    message: 'Некорректное имя файла бэкапа',
                });
            }

            const result = await deleteBackup(name);
            if (!result?.deleted) {
                return sendError(res, {
                    httpStatus: 404,
                    status: 'warning',
                    message: 'Файл бэкапа не найден',
                });
            }

            recordAction(req, 'Удалён бэкап БД из S3', name, {
                category: 'admin',
                meta: { fileName: name },
            });

            return sendSuccess(res, {
                message: 'Бэкап удалён',
                payload: { ok: true, deleted: true, name },
            });
        } catch (err) {
            if (err?.code === 'INVALID_BACKUP_NAME' || err?.status === 400) {
                return sendError(res, {
                    httpStatus: 400,
                    status: 'warning',
                    message: 'Некорректное имя файла бэкапа',
                });
            }
            console.error('admin backups delete error:', formatSafeError(err));
            return sendError(res, {
                httpStatus: 500,
                message: 'Не удалось удалить файл бэкапа',
            });
        }
    });

    return router;
}

export default createAdminRouter();
