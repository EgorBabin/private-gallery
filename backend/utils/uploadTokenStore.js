import crypto from 'crypto';
import pool from '../db.js';
import { ensureSchema } from './schema.js';

export const UPLOAD_TOKEN_PREFIX = 'pg_up_';
export const UPLOAD_TOKEN_RE = /^pg_up_[A-Za-z0-9_-]{32,64}$/;
export const UPLOAD_TOKEN_UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const UPLOAD_TOKEN_MAX_ACTIVE = 5;
export const UPLOAD_TOKEN_MAX_LABEL_LEN = 60;
export const UPLOAD_TOKEN_DEFAULT_LABEL = 'iPhone Shortcuts';
export const UPLOAD_TOKEN_LAST_USED_THROTTLE_MS = 5 * 60 * 1000;
export const UPLOAD_TOKEN_MAX_TTL_DAYS = 365;

const CREATE_LOCK_NAMESPACE = 732910;

function userLockId(userId) {
    const str = String(userId || '').trim();
    let hash = 2166136261;
    for (let i = 0; i < str.length; i += 1) {
        hash ^= str.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return hash | 0;
}

export class UploadTokenLimitError extends Error {
    constructor(
        message = `Достигнут лимит активных токенов (максимум ${UPLOAD_TOKEN_MAX_ACTIVE}). Отзовите старый токен.`,
    ) {
        super(message);
        this.name = 'UploadTokenLimitError';
        this.code = 'TOKEN_LIMIT_REACHED';
        this.httpStatus = 409;
    }
}

export function generateUploadToken() {
    return `${UPLOAD_TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
}

export function hashUploadToken(rawToken) {
    return crypto
        .createHash('sha256')
        .update(String(rawToken || ''))
        .digest('hex');
}

export function isValidUploadToken(token) {
    return typeof token === 'string' && UPLOAD_TOKEN_RE.test(token);
}

export function isValidUploadTokenId(id) {
    return typeof id === 'string' && UPLOAD_TOKEN_UUID_RE.test(id);
}

export function sanitizeUploadTokenLabel(raw) {
    if (raw === undefined || raw === null) {
        return UPLOAD_TOKEN_DEFAULT_LABEL;
    }
    const str = String(raw);
    let cleaned = '';
    for (let i = 0; i < str.length; i += 1) {
        const code = str.charCodeAt(i);
        if (code >= 0x20 && code !== 0x7f) {
            cleaned += str[i];
        } else {
            cleaned += ' ';
        }
    }
    const trimmed = cleaned
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, UPLOAD_TOKEN_MAX_LABEL_LEN)
        .trim();
    return trimmed || UPLOAD_TOKEN_DEFAULT_LABEL;
}

function normalizeUserId(userId) {
    const value = String(userId ?? '').trim();
    if (!value) {
        throw new Error('userId is required');
    }
    return value;
}

function mapUploadTokenRow(row) {
    if (!row) {
        return null;
    }
    return {
        id: row.id,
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
    };
}

export async function createUploadToken(
    {
        userId,
        label = UPLOAD_TOKEN_DEFAULT_LABEL,
        expiresAt = null,
        expiresInDays = null,
    },
    deps = {},
) {
    const ownerId = normalizeUserId(userId);
    const safeLabel = sanitizeUploadTokenLabel(label);
    let normalizedExpiresAt = null;
    if (expiresAt !== null && expiresAt !== undefined && expiresAt !== '') {
        const parsedDate =
            expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
        if (
            !Number.isFinite(parsedDate.getTime()) ||
            parsedDate.getTime() <= Date.now()
        ) {
            throw new Error('Invalid expiresAt');
        }
        normalizedExpiresAt = parsedDate.toISOString();
    } else if (
        expiresInDays !== null &&
        expiresInDays !== undefined &&
        expiresInDays !== ''
    ) {
        const days = Number(expiresInDays);
        if (
            !Number.isInteger(days) ||
            days < 1 ||
            days > UPLOAD_TOKEN_MAX_TTL_DAYS
        ) {
            throw new Error(
                `expiresInDays must be integer between 1 and ${UPLOAD_TOKEN_MAX_TTL_DAYS}`,
            );
        }
        normalizedExpiresAt = new Date(
            Date.now() + days * 24 * 60 * 60 * 1000,
        ).toISOString();
    }

    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    const makeToken = deps.generateUploadToken || generateUploadToken;
    const makeId = deps.randomUUID || (() => crypto.randomUUID());

    await ensureDbSchema();

    const id = makeId();
    const token = makeToken();
    const tokenHash = hashUploadToken(token);

    const runCreate = async (queryFn) => {
        const countRes = await queryFn(
            `SELECT count(*)::int AS cnt
             FROM public.upload_tokens
             WHERE user_id = $1
               AND revoked_at IS NULL
               AND (expires_at IS NULL OR expires_at > NOW())`,
            [ownerId],
        );
        const activeCount = Number(countRes?.rows?.[0]?.cnt) || 0;
        if (activeCount >= UPLOAD_TOKEN_MAX_ACTIVE) {
            throw new UploadTokenLimitError();
        }

        const { rows } = await queryFn(
            `INSERT INTO public.upload_tokens (
                 id, user_id, token_hash, label, expires_at
             )
             VALUES ($1, $2, $3, $4, $5)
             RETURNING id, label, created_at, last_used_at, expires_at`,
            [id, ownerId, tokenHash, safeLabel, normalizedExpiresAt],
        );

        return {
            token,
            item: mapUploadTokenRow(rows?.[0] || null),
        };
    };

    if (deps.query) {
        return runCreate(deps.query);
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1, $2)', [
            CREATE_LOCK_NAMESPACE,
            userLockId(ownerId),
        ]);
        const result = await runCreate((sql, params) =>
            client.query(sql, params),
        );
        await client.query('COMMIT');
        return result;
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

export async function listActiveUploadTokensForUser(userId, deps = {}) {
    const ownerId = normalizeUserId(userId);
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;

    await ensureDbSchema();

    // token_hash намеренно никогда не выбирается и не возвращается клиенту
    const { rows } = await queryFn(
        `SELECT id, label, created_at, last_used_at, expires_at
         FROM public.upload_tokens
         WHERE user_id = $1
           AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > NOW())
         ORDER BY created_at DESC`,
        [ownerId],
    );

    return (rows || []).map(mapUploadTokenRow);
}

export async function revokeUploadToken(
    { id, requesterUserId, isAdmin = false },
    deps = {},
) {
    if (!isValidUploadTokenId(id)) {
        return null;
    }
    const ownerId = normalizeUserId(requesterUserId);
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;

    await ensureDbSchema();

    const { rows } = isAdmin
        ? await queryFn(
              `UPDATE public.upload_tokens
               SET revoked_at = NOW()
               WHERE id = $1 AND revoked_at IS NULL
               RETURNING id, user_id, label, revoked_at`,
              [id],
          )
        : await queryFn(
              `UPDATE public.upload_tokens
               SET revoked_at = NOW()
               WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
               RETURNING id, user_id, label, revoked_at`,
              [id, ownerId],
          );

    const row = rows?.[0];
    if (!row) {
        return null;
    }
    return {
        id: row.id,
        userId: row.user_id,
        label: row.label,
        revokedAt: row.revoked_at
            ? new Date(row.revoked_at).toISOString()
            : null,
    };
}

export async function revokeAllUploadTokensForUser(userId, deps = {}) {
    const ownerId = normalizeUserId(userId);
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;

    try {
        await ensureDbSchema();
        const { rowCount } = await queryFn(
            `UPDATE public.upload_tokens
             SET revoked_at = NOW()
             WHERE user_id = $1 AND revoked_at IS NULL`,
            [ownerId],
        );
        return Number(rowCount) || 0;
    } catch (err) {
        if (err?.code === '42P01') {
            return 0;
        }
        throw err;
    }
}

/**
 * Fail-closed проверка персонального upload-токена:
 * - строгий формат pg_up_<base64url>
 * - поиск по sha256(token) с JOIN public.users
 * - требует revoked_at IS NULL, не истёк, u.is_active = true и u.role IN ('editor', 'admin')
 *   (деактивация или понижение пользователя до 'user' МГНОВЕННО аннулируют токен)
 * - троттлинг обновления last_used_at (не чаще раза в 5 минут)
 */
export async function resolveActiveUploadToken(rawToken, deps = {}) {
    if (!isValidUploadToken(rawToken)) {
        return null;
    }

    const tokenHash = hashUploadToken(rawToken);
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    const nowMs = typeof deps.now === 'function' ? deps.now() : Date.now();

    await ensureDbSchema();

    const { rows } = await queryFn(
        `SELECT t.id AS token_id,
                t.user_id,
                t.label,
                t.last_used_at,
                u.id AS live_user_id,
                u.username,
                u.email,
                u.role,
                u.is_active
         FROM public.upload_tokens t
         INNER JOIN public.users u ON u.id::text = t.user_id
         WHERE t.token_hash = $1
           AND t.revoked_at IS NULL
           AND (t.expires_at IS NULL OR t.expires_at > NOW())
           AND u.is_active = true
           AND LOWER(TRIM(u.role)) IN ('editor', 'admin')
         LIMIT 1`,
        [tokenHash],
    );

    const row = rows?.[0];
    if (!row) {
        return null;
    }

    // Двойная защита на уровне JS (особенно для unit-тестов с mock query)
    const normalizedRole = String(row.role || '')
        .trim()
        .toLowerCase();
    if (
        row.is_active !== true ||
        (normalizedRole !== 'editor' && normalizedRole !== 'admin')
    ) {
        return null;
    }

    const lastUsedMs = row.last_used_at ? Date.parse(row.last_used_at) : NaN;
    const needsTouch =
        !Number.isFinite(lastUsedMs) ||
        nowMs - lastUsedMs >= UPLOAD_TOKEN_LAST_USED_THROTTLE_MS;

    if (needsTouch) {
        const touchPromise = Promise.resolve()
            .then(() =>
                queryFn(
                    `UPDATE public.upload_tokens
                     SET last_used_at = NOW()
                     WHERE id = $1
                       AND (last_used_at IS NULL OR last_used_at < NOW() - INTERVAL '5 minutes')`,
                    [row.token_id],
                ),
            )
            .catch((err) => {
                console.error(
                    'Failed to update upload token last_used_at:',
                    err?.message || err,
                );
            });
        if (deps.awaitTouch) {
            await touchPromise;
        }
    }

    const primaryEmail = Array.isArray(row.email)
        ? row.email[0] || null
        : row.email || null;

    return {
        tokenId: row.token_id,
        label: row.label,
        user: {
            id: Number(row.live_user_id),
            username: String(row.username || '').trim() || 'user',
            email: primaryEmail,
            role: normalizedRole,
            authType: 'upload_token',
        },
    };
}
