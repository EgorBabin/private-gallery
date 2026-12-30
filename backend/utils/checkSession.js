import util from 'util';
import pool from '../db.js';
import { formatSafeError, logAction } from '../utils/logger.js';
import {
    getUserAuthCache,
    invalidateUserAuthCache,
    setUserAuthCache,
} from './s3Cache.js';
import { getRedisClient } from './redisClient.js';

// Обычная сессия (без «Запомнить меня») живёт 30 минут с последнего запроса
// и не дольше 12 часов абсолютно, при этом cookie остаётся сессионной (expires=false).
export const SESSION_IDLE_MS = 1000 * 60 * 30;
export const SESSION_ABSOLUTE_MAX_MS = 1000 * 60 * 60 * 12;
export const SESSION_ACTIVITY_TOUCH_INTERVAL_MS = 1000 * 60 * 5;
export const SESSION_REFRESH_THRESHOLD_MS =
    SESSION_IDLE_MS - SESSION_ACTIVITY_TOUCH_INTERVAL_MS;
export const USER_AUTH_REDIS_PREFIX = 'gallery:user_auth:';
export const USER_AUTH_CACHE_TTL_SEC = 60;
export const USER_AUTH_REVOKED_TTL_SEC = 180;
const USER_AUTH_REVOKED_MIN_TTL_SEC = 120;
const LOCAL_REVOKED_MAX_ENTRIES = 5000;
// «Последняя активность» пишется в базу не чаще раза в 5 минут на пользователя
const LAST_SEEN_THROTTLE_MS = 1000 * 60 * 5;
const LAST_SEEN_MAX_ENTRIES = 5000;
const lastSeenWrites = new Map();
const localRevokedAuthCache = new Map();

// Атомарная запись кэша прав пользователя в Redis: никогда не перезаписывает
// активную отрицательную запись отзыва (is_active: false / isActive: false)
// или более высокую session_version устаревшим чтением из PostgreSQL.
export const LUA_SET_USER_AUTH_IF_NOT_REVOKED = `
local existingRaw = redis.call('GET', KEYS[1])
if existingRaw then
    local ok, existing = pcall(cjson.decode, existingRaw)
    if ok and type(existing) == 'table' then
        local existingRevoked = (existing.is_active == false) or (existing.isActive == false)
        local existingSv = tonumber(existing.session_version or existing.sessionVersion) or 0
        local existingRevokedAt = tonumber(existing.revokedAt) or 0
        local candSv = tonumber(ARGV[3]) or 0
        local readStartedAt = tonumber(ARGV[4]) or 0
        if existingRevoked then
            if existingSv == 0 or candSv <= existingSv then
                return existingRaw
            end
            if existingRevokedAt > 0 and readStartedAt <= existingRevokedAt then
                return existingRaw
            end
        elseif existingSv > candSv then
            return existingRaw
        end
    end
end
redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[2]))
return ARGV[1]
`;

function userAuthRedisKey(userId) {
    return `${USER_AUTH_REDIS_PREFIX}${Number(userId)}`;
}

function normalizeAuthRecord(parsed) {
    if (!parsed || typeof parsed !== 'object') {
        return null;
    }
    const isActive = parsed.is_active !== false && parsed.isActive !== false;
    const rawSv = parsed.session_version ?? parsed.sessionVersion;
    const sv = Number(rawSv);
    const record = {
        role: String(parsed.role || 'user')
            .trim()
            .toLowerCase(),
        is_active: isActive,
    };
    if (Number.isInteger(sv) && sv > 0) {
        record.session_version = sv;
    }
    const rawRevokedAt = Number(parsed.revokedAt);
    if (Number.isFinite(rawRevokedAt) && rawRevokedAt > 0) {
        record.revokedAt = rawRevokedAt;
    }
    if (!isActive) {
        record.isActive = false;
        if (record.session_version) {
            record.sessionVersion = record.session_version;
        }
    }
    return record;
}

function shouldPreserveExistingAuth(existing, candidate, readStartedAt) {
    if (!existing || typeof existing !== 'object') {
        return false;
    }
    const existingRevoked =
        existing.is_active === false || existing.isActive === false;
    const existingSv = Number(
        existing.session_version ?? existing.sessionVersion ?? 0,
    );
    const existingRevokedAt = Number(existing.revokedAt || 0);
    const candSv = Number(
        candidate?.session_version ?? candidate?.sessionVersion ?? 0,
    );
    if (existingRevoked) {
        if (!Number.isInteger(existingSv) || existingSv <= 0) {
            return true;
        }
        if (!Number.isInteger(candSv) || candSv <= existingSv) {
            return true;
        }
        if (
            Number.isFinite(existingRevokedAt) &&
            existingRevokedAt > 0 &&
            readStartedAt <= existingRevokedAt
        ) {
            return true;
        }
        return false;
    }
    return (
        Number.isInteger(existingSv) &&
        existingSv > 0 &&
        (!Number.isInteger(candSv) || existingSv > candSv)
    );
}

function getLocalRevokedAuth(userId, nowMs = Date.now()) {
    const entry = localRevokedAuthCache.get(userId);
    if (!entry) {
        return null;
    }
    if (entry.expiresAt <= nowMs) {
        localRevokedAuthCache.delete(userId);
        return null;
    }
    return entry.value;
}

function setLocalRevokedAuth(userId, value, ttlMs, nowMs = Date.now()) {
    if (localRevokedAuthCache.has(userId)) {
        localRevokedAuthCache.delete(userId);
    } else if (localRevokedAuthCache.size >= LOCAL_REVOKED_MAX_ENTRIES) {
        for (const [k, v] of localRevokedAuthCache.entries()) {
            if (v.expiresAt <= nowMs) {
                localRevokedAuthCache.delete(k);
            }
        }
        while (localRevokedAuthCache.size >= LOCAL_REVOKED_MAX_ENTRIES) {
            const oldestKey = localRevokedAuthCache.keys().next().value;
            if (oldestKey === undefined) {
                break;
            }
            localRevokedAuthCache.delete(oldestKey);
        }
    }
    localRevokedAuthCache.set(userId, { value, expiresAt: nowMs + ttlMs });
}

export function clearLocalUserAuthRevocation(userId) {
    const id = Number(userId);
    if (Number.isInteger(id) && id > 0) {
        localRevokedAuthCache.delete(id);
    }
}

export function resetLocalRevokedAuthForTests() {
    localRevokedAuthCache.clear();
}

export async function markUserAuthRevoked(
    userId,
    {
        sessionVersion = null,
        role = 'user',
        ttlSec = USER_AUTH_REVOKED_TTL_SEC,
        now = Date.now,
        redisClient = undefined,
    } = {},
) {
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0) {
        return null;
    }
    const nowMs = typeof now === 'function' ? now() : Date.now();
    const effectiveTtlSec = Math.max(
        USER_AUTH_REVOKED_MIN_TTL_SEC,
        Math.floor(Number(ttlSec) || USER_AUTH_REVOKED_TTL_SEC),
    );
    const parsedSv = Number(sessionVersion);
    const hasSv = Number.isInteger(parsedSv) && parsedSv > 0;
    const revokedEntry = {
        role: String(role || 'user')
            .trim()
            .toLowerCase(),
        is_active: false,
        isActive: false,
        ...(hasSv
            ? { session_version: parsedSv, sessionVersion: parsedSv }
            : {}),
        revokedAt: nowMs,
    };

    setLocalRevokedAuth(id, revokedEntry, effectiveTtlSec * 1000, nowMs);

    const client = redisClient !== undefined ? redisClient : getRedisClient();
    const key = userAuthRedisKey(id);
    if (!client) {
        await invalidateUserAuthCache(id).catch(() => {});
        return revokedEntry;
    }

    const serialized = JSON.stringify(revokedEntry);
    for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
            await client.set(key, serialized, 'EX', effectiveTtlSec);
            return revokedEntry;
        } catch (err) {
            if (attempt < 2) {
                await new Promise((resolve) => setTimeout(resolve, 50));
                continue;
            }
            console.error(
                `[Redis] Failed to write revoked user auth entry for user ${id}:`,
                formatSafeError(err),
            );
        }
    }
    return revokedEntry;
}

export async function clearUserAuthRevocation(
    userId,
    { redisClient = undefined } = {},
) {
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0) {
        return true;
    }
    localRevokedAuthCache.delete(id);
    if (redisClient !== undefined) {
        if (!redisClient) {
            return invalidateUserAuthCache(id);
        }
        try {
            await redisClient.del(userAuthRedisKey(id));
            return true;
        } catch (err) {
            console.error(
                `[Redis] Failed to clear revoked user auth entry for user ${id}:`,
                formatSafeError(err),
            );
            return false;
        }
    }
    return invalidateUserAuthCache(id);
}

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

async function queryLiveUserRow(userId, queryFn = null) {
    const runQuery = queryFn || ((sql, params) => pool.query(sql, params));
    try {
        const { rows } = await runQuery(
            'SELECT role, is_active, session_version FROM users WHERE id = $1',
            [userId],
        );
        return rows[0] || null;
    } catch (err) {
        if (err?.code === '42703') {
            const { rows } = await runQuery(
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
    {
        requireSessionVersion = false,
        redisClient = undefined,
        query = null,
        now = Date.now,
        getCached = getUserAuthCache,
        setCached = setUserAuthCache,
    } = {},
) {
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0) {
        return null;
    }

    const nowFn = typeof now === 'function' ? now : Date.now;
    const client = redisClient !== undefined ? redisClient : getRedisClient();
    const key = userAuthRedisKey(id);

    const localRevoked = getLocalRevokedAuth(id, nowFn());
    if (localRevoked) {
        return localRevoked;
    }

    let cached = null;
    if (client) {
        try {
            const raw = await client.get(key);
            if (raw) {
                cached = normalizeAuthRecord(JSON.parse(raw));
            }
        } catch {
            cached = normalizeAuthRecord(await getCached(id));
        }
    } else {
        cached = normalizeAuthRecord(await getCached(id));
    }

    if (cached) {
        if (cached.is_active === false || cached.isActive === false) {
            return cached;
        }
        if (
            !requireSessionVersion ||
            Number.isInteger(Number(cached.session_version))
        ) {
            return cached;
        }
    }

    const readStartedAt = nowFn();
    const dbUser = await queryLiveUserRow(id, query);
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

    const localRevokedAfter = getLocalRevokedAuth(id, nowFn());
    if (
        shouldPreserveExistingAuth(localRevokedAfter, authState, readStartedAt)
    ) {
        return localRevokedAfter;
    }

    if (client) {
        const serialized = JSON.stringify(authState);
        try {
            if (typeof client.eval === 'function') {
                const effectiveRaw = await client.eval(
                    LUA_SET_USER_AUTH_IF_NOT_REVOKED,
                    1,
                    key,
                    serialized,
                    String(USER_AUTH_CACHE_TTL_SEC),
                    String(authState.session_version),
                    String(readStartedAt),
                );
                if (typeof effectiveRaw === 'string' && effectiveRaw) {
                    const effective = normalizeAuthRecord(
                        JSON.parse(effectiveRaw),
                    );
                    if (effective) {
                        return effective;
                    }
                }
            } else {
                const currentRaw = await client.get(key);
                if (currentRaw) {
                    const current = normalizeAuthRecord(JSON.parse(currentRaw));
                    if (
                        shouldPreserveExistingAuth(
                            current,
                            authState,
                            readStartedAt,
                        )
                    ) {
                        return current;
                    }
                }
                await client.set(
                    key,
                    serialized,
                    'EX',
                    USER_AUTH_CACHE_TTL_SEC,
                );
            }
        } catch {
            // При сбое Redis не перезаписываем локальную запись отзыва
            const latestLocalRevoked = getLocalRevokedAuth(id, nowFn());
            if (
                shouldPreserveExistingAuth(
                    latestLocalRevoked,
                    authState,
                    readStartedAt,
                )
            ) {
                return latestLocalRevoked;
            }
        }
        return authState;
    }

    await setCached(id, authState);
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
        if (
            !dbUser ||
            dbUser.is_active === false ||
            dbUser.isActive === false
        ) {
            missing.push('user_revoked');
        } else {
            const dbRole = String(dbUser.role || 'user')
                .trim()
                .toLowerCase();
            if (!cfg.allowedRoles.includes(dbRole)) {
                missing.push('role(invalid)');
            }
            const liveSessionVersion =
                dbUser.session_version ?? dbUser.sessionVersion;
            if (
                liveSessionVersion !== undefined &&
                liveSessionVersion !== null &&
                Number(user.sessionVersion ?? 1) !== Number(liveSessionVersion)
            ) {
                missing.push('session_revoked');
            }
            if (missing.length === 0) {
                if (dbRole !== String(user.role).trim().toLowerCase()) {
                    req.session.user.role = dbRole;
                }
                if (deps.updateLastSeen !== false) {
                    recordSeen(user.id);
                }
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
