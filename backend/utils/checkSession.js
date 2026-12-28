import util from 'util';
import pool from '../db.js';
import { formatSafeError, logAction } from '../utils/logger.js';
import { getUserAuthCache, setUserAuthCache } from './s3Cache.js';

// Обычная сессия (без «Запомнить меня») живёт 30 минут с последнего запроса
// и не дольше 12 часов абсолютно, при этом cookie остаётся сессионной (expires=false).
export const SESSION_IDLE_MS = 1000 * 60 * 30;
export const SESSION_ABSOLUTE_MAX_MS = 1000 * 60 * 60 * 12;
export const SESSION_ACTIVITY_TOUCH_INTERVAL_MS = 1000 * 60 * 5;
export const SESSION_REFRESH_THRESHOLD_MS =
    SESSION_IDLE_MS - SESSION_ACTIVITY_TOUCH_INTERVAL_MS;
// «Последняя активность» пишется в базу не чаще раза в 5 минут на пользователя
const LAST_SEEN_THROTTLE_MS = 1000 * 60 * 5;
const LAST_SEEN_MAX_ENTRIES = 5000;
const lastSeenWrites = new Map();

export function getTrustedClientIp(req) {
    return req?.ip || req?.socket?.remoteAddress || null;
}

export function hasSessionCookie(req, cookieName) {
    const rawCookie = String(req?.headers?.cookie || '');
    if (!rawCookie || !cookieName) {
        return false;
    }
    const target = `${cookieName}=`;
    return rawCookie.split(';').some((part) => part.trim().startsWith(target));
}

async function queryLiveUserRow(userId) {
    try {
        const { rows } = await pool.query(
            'SELECT role, is_active, session_version FROM users WHERE id = $1',
            [userId],
        );
        return rows[0] || null;
    } catch (err) {
        if (err?.code === '42703') {
            const { rows } = await pool.query(
                'SELECT role, is_active FROM users WHERE id = $1',
                [userId],
            );
            return rows[0] || null;
        }
        throw err;
    }
}

export async function getLiveUserAuth(
    userId,
    { requireSessionVersion = false } = {},
) {
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0) {
        return null;
    }

    const cached = await getUserAuthCache(id);
    if (
        cached &&
        (!requireSessionVersion ||
            Number.isInteger(Number(cached.session_version)))
    ) {
        return cached;
    }

    const dbUser = await queryLiveUserRow(id);
    if (!dbUser) {
        return null;
    }
    const parsedVersion = Number(dbUser.session_version);
    const authState = {
        role: String(dbUser.role || 'user')
            .trim()
            .toLowerCase(),
        is_active: dbUser.is_active !== false,
        session_version:
            Number.isInteger(parsedVersion) && parsedVersion > 0
                ? parsedVersion
                : 1,
    };
    await setUserAuthCache(id, authState);
    return authState;
}

function touchLastSeen(userId) {
    const id = Number(userId);
    const now = Date.now();
    if (now - (lastSeenWrites.get(id) || 0) < LAST_SEEN_THROTTLE_MS) {
        return;
    }
    if (lastSeenWrites.size >= LAST_SEEN_MAX_ENTRIES) {
        for (const [k, ts] of lastSeenWrites) {
            if (now - ts >= LAST_SEEN_THROTTLE_MS) {
                lastSeenWrites.delete(k);
            }
        }
        while (lastSeenWrites.size >= LAST_SEEN_MAX_ENTRIES) {
            const oldestKey = lastSeenWrites.keys().next().value;
            if (oldestKey === undefined) {
                break;
            }
            lastSeenWrites.delete(oldestKey);
        }
    }
    lastSeenWrites.set(id, now);
    pool.query(
        'UPDATE users SET last_seen_at = CURRENT_TIMESTAMP WHERE id = $1',
        [id],
    ).catch((err) => {
        console.error('Failed to update last_seen_at:', formatSafeError(err));
    });
}

export const SESSION_DEFAULTS = {
    requiredFields: ['id', 'username', 'email', 'authType', 'role'],
    sessionCookieName: process.env.SESSION || 'connect.sid',
    frontendLoginPath: '/login',
    allowedRoles: ['user', 'editor', 'admin'],
    treatEmpty: (v) =>
        v === null ||
        v === undefined ||
        (typeof v === 'string' && v.trim() === ''),
    // Привязка к IP выключена по умолчанию: телефон меняет IP при переходе
    // Wi-Fi <-> мобильная сеть, и пользователя выкидывало из галереи.
    enforceIpMatch: process.env.SESSION_BIND_IP === 'true',
    enforceUaMatch: true,
};

const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ROUTINE_SESSION_INVALID_REASONS = new Set([
    'idle_timeout',
    'absolute_timeout',
    'ua_mismatch',
]);

function isApiRequest(req) {
    return (
        req.xhr ||
        (req.headers.accept &&
            req.headers.accept.includes('application/json')) ||
        (req.headers['content-type'] &&
            req.headers['content-type'].includes('application/json')) ||
        req.originalUrl?.startsWith('/api')
    );
}

export function isSessionRemembered(sessionObj) {
    if (sessionObj?.remember === true) {
        return true;
    }
    if (sessionObj?.remember === false) {
        return false;
    }
    return Number(sessionObj?.cookie?.originalMaxAge) > SESSION_IDLE_MS;
}

/**
 * Единая проверка целостности сессии (используется и в checkSession, и в /api/check-session):
 * обязательные поля, допустимые роли, привязка UA/IP, idle/absolute TTL для обычных сессий,
 * живой статус is_active/role и session_version в БД/кэше.
 */
export async function validateSessionRequest(req, opts = {}, deps = {}) {
    const cfg = { ...SESSION_DEFAULTS, ...opts };
    const now = typeof deps.now === 'function' ? deps.now() : Date.now();
    const loadLiveAuth = deps.getLiveUserAuth || getLiveUserAuth;
    const recordSeen = deps.touchLastSeen || touchLastSeen;

    const user = req.session?.user;
    if (!user || typeof user !== 'object') {
        return { ok: false, missing: ['user'], remembered: false };
    }

    const missing = [];
    for (const f of cfg.requiredFields) {
        const v = user[f];
        if (cfg.treatEmpty(v)) {
            missing.push(f);
        }
    }

    if (!missing.includes('id')) {
        const idVal = Number(user.id);
        if (!Number.isInteger(idVal) || idVal <= 0) {
            missing.push('id(not-number)');
        }
    }
    if (!missing.includes('email')) {
        const emailVal = user.email;
        if (!emailRe.test(String(emailVal || ''))) {
            missing.push('email(bad-format)');
        }
    }
    if (!missing.includes('role')) {
        const roleVal = String(user.role || '')
            .trim()
            .toLowerCase();
        if (!cfg.allowedRoles.includes(roleVal)) {
            missing.push('role(invalid)');
        }
    }

    // IP/UA (req.ip использует trust proxy — клиентский X-Forwarded-For не подменяет IP)
    if (cfg.enforceIpMatch) {
        const currentIp = getTrustedClientIp(req);
        if (req.session.ip && req.session.ip !== currentIp) {
            missing.push('ip_mismatch');
        }
    }
    if (cfg.enforceUaMatch) {
        const currentUa = req.headers?.['user-agent'];
        if (req.session.ua && req.session.ua !== currentUa) {
            missing.push('ua_mismatch');
        }
    }

    const remembered = isSessionRemembered(req.session);
    if (!remembered) {
        const lastActivityAt = Number(req.session.lastActivityAt);
        if (
            Number.isFinite(lastActivityAt) &&
            lastActivityAt > 0 &&
            now - lastActivityAt > SESSION_IDLE_MS
        ) {
            missing.push('idle_timeout');
        }
        const createdAt = Number(req.session.createdAt);
        if (
            Number.isFinite(createdAt) &&
            createdAt > 0 &&
            now - createdAt > SESSION_ABSOLUTE_MAX_MS
        ) {
            missing.push('absolute_timeout');
        }
    }

    // Сессия сверяется с базой (через 60с Redis-кэш с мгновенной
    // инвалидацией при правках/отключении): удалённый или отключённый
    // пользователь теряет доступ сразу, снятая роль и отозванная session_version тоже.
    if (missing.length === 0) {
        const hasSessionVersion =
            user.sessionVersion !== undefined && user.sessionVersion !== null;
        const dbUser = await loadLiveAuth(user.id, {
            requireSessionVersion: hasSessionVersion,
        });
        if (!dbUser || dbUser.is_active === false) {
            missing.push('user_revoked');
        } else {
            const dbRole = String(dbUser.role || 'user')
                .trim()
                .toLowerCase();
            if (!cfg.allowedRoles.includes(dbRole)) {
                missing.push('role(invalid)');
            } else if (dbRole !== String(user.role).trim().toLowerCase()) {
                req.session.user.role = dbRole;
            }
            if (
                dbUser.session_version !== undefined &&
                dbUser.session_version !== null &&
                Number(user.sessionVersion ?? 1) !==
                    Number(dbUser.session_version)
            ) {
                missing.push('session_revoked');
            }
            if (missing.length === 0 && deps.updateLastSeen !== false) {
                recordSeen(user.id);
            }
        }
    }

    if (missing.length > 0) {
        return { ok: false, missing, remembered };
    }

    // Для обычных сессий (без «Запомнить меня») cookie остаётся сессионной
    // (expires=false — НЕ перезаписываем cookie.maxAge!), а скользящий 30-мин
    // таймаут и TTL строки в PostgreSQL продлеваем серверным lastActivityAt + touch()
    // не чаще раза в 5 минут.
    if (!remembered) {
        if (req.session.remember === false && req.session.cookie) {
            req.session.cookie.expires = false;
        } else if (
            req.session.remember === undefined &&
            req.session.cookie &&
            typeof req.session.cookie.originalMaxAge === 'number' &&
            req.session.cookie.originalMaxAge > 0 &&
            req.session.cookie.originalMaxAge <= SESSION_IDLE_MS
        ) {
            const currentMaxAge = req.session.cookie.maxAge;
            if (
                typeof currentMaxAge === 'number' &&
                Number.isFinite(currentMaxAge) &&
                currentMaxAge < SESSION_REFRESH_THRESHOLD_MS
            ) {
                // Совместимость со старыми сессиями с конечным maxAge <= 30 мин:
                // обновляем maxAge не чаще раза в 5 мин (< 25 мин до истечения).
                req.session.cookie.maxAge = SESSION_IDLE_MS;
            }
        }
        const lastActivityAt = Number(req.session.lastActivityAt);
        if (
            !Number.isFinite(lastActivityAt) ||
            now - lastActivityAt >= SESSION_ACTIVITY_TOUCH_INTERVAL_MS
        ) {
            if (
                req.session.remember === false ||
                Number.isFinite(lastActivityAt)
            ) {
                req.session.lastActivityAt = now;
                if (typeof req.session.touch === 'function') {
                    req.session.touch();
                }
            }
        }
    }

    return { ok: true, missing: [], remembered };
}

export function clearSessionCookie(res, cookieName) {
    res.clearCookie(cookieName, {
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        path: '/',
    });
}

export default function checkSession(opts = {}) {
    const cfg = { ...SESSION_DEFAULTS, ...opts };
    const logFn =
        typeof opts.logAction === 'function' ? opts.logAction : logAction;
    const validateDeps = opts.validateDeps || {};

    return async (req, res, next) => {
        try {
            if (!req.session) {
                try {
                    logFn(req, 'Нет server-side сессии', '', {
                        notify: false,
                    });
                } catch (err) {
                    console.debug('logAction failed (no session):', err);
                }
                if (hasSessionCookie(req, cfg.sessionCookieName)) {
                    try {
                        clearSessionCookie(res, cfg.sessionCookieName);
                    } catch (err) {
                        console.debug('clearCookie failed (no session):', err);
                    }
                }
                if (isApiRequest(req)) {
                    return res.status(401).json({ error: 'no_session' });
                }
                return res.redirect(cfg.frontendLoginPath);
            }

            const user = req.session.user;
            if (!user) {
                try {
                    logFn(req, 'req.session.user отсутствует', '', {
                        notify: false,
                    });
                } catch (err) {
                    console.debug('logAction failed (no user):', err);
                }

                // Не бьём в PostgreSQL (DELETE FROM "session") на каждый анонимный
                // запрос без cookie: чистим сессию в БД только если клиент прислал cookie
                // или в сессии уже были сохранённые данные.
                const hasPersistedKeys = Object.entries(req.session).some(
                    ([k, v]) =>
                        k !== 'cookie' && k !== 'id' && typeof v !== 'function',
                );
                const cookiePresent = hasSessionCookie(
                    req,
                    cfg.sessionCookieName,
                );
                if (
                    (cookiePresent || hasPersistedKeys) &&
                    typeof req.session.destroy === 'function'
                ) {
                    const destroyAsync = util
                        .promisify(req.session.destroy)
                        .bind(req.session);
                    try {
                        await destroyAsync();
                    } catch (err) {
                        console.debug('session.destroy failed (no user):', err);
                    }
                }
                if (cookiePresent) {
                    try {
                        clearSessionCookie(res, cfg.sessionCookieName);
                    } catch (err) {
                        console.debug('clearCookie failed (no user):', err);
                    }
                }
                res.set('X-Redirect', cfg.frontendLoginPath);
                if (isApiRequest(req)) {
                    return res.status(401).json({
                        error: 'invalid_session',
                        redirect: cfg.frontendLoginPath,
                    });
                }
                return res.redirect(cfg.frontendLoginPath);
            }

            const verdict = await validateSessionRequest(
                req,
                cfg,
                validateDeps,
            );
            if (!verdict.ok) {
                const isRoutineExpiry =
                    verdict.missing.length > 0 &&
                    verdict.missing.every((reason) =>
                        ROUTINE_SESSION_INVALID_REASONS.has(reason),
                    );
                try {
                    logFn(
                        req,
                        `⚠️ Сессия некорректна, удаляем. missing: ${verdict.missing.join(',')}`,
                        '',
                        {
                            category: 'security',
                            notify: !isRoutineExpiry,
                        },
                    );
                } catch (err) {
                    console.debug('logAction failed (invalid session):', err);
                }

                if (typeof req.session.destroy === 'function') {
                    const destroyAsync = util
                        .promisify(req.session.destroy)
                        .bind(req.session);
                    try {
                        await destroyAsync();
                    } catch (err) {
                        console.debug(
                            'session.destroy failed (invalid session):',
                            err,
                        );
                    }
                }

                try {
                    clearSessionCookie(res, cfg.sessionCookieName);
                } catch (err) {
                    console.debug('clearCookie failed (invalid session):', err);
                }
                if (isApiRequest(req)) {
                    return res.status(401).json({
                        error: 'invalid_session',
                        missing: verdict.missing,
                    });
                }
                return res.redirect(cfg.frontendLoginPath);
            }

            return next();
        } catch (err) {
            console.error('checkSession error:', formatSafeError(err));
            try {
                logAction(
                    req,
                    `Ошибка проверки сессии: ${formatSafeError(err)}`,
                );
            } catch (logErr) {
                console.debug('logAction failed (exception):', logErr);
            }
            if (isApiRequest(req)) {
                return res.status(500).json({ error: 'internal' });
            }
            return res.redirect(cfg.frontendLoginPath);
        }
    };
}
