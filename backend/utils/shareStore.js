import crypto from 'crypto';
import pool from '../db.js';
import { ensureSchema } from './schema.js';
import { parseCardPath } from './cardsStore.js';

export const SHARE_TOKEN_RE = /^[A-Za-z0-9_-]{32,64}$/;
export const SHARE_UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SHARE_MIN_TTL_HOURS = 1;
export const SHARE_MAX_TTL_HOURS = 720;
export const SHARE_MAX_LABEL_LEN = 80;

export function isValidShareToken(token) {
    return typeof token === 'string' && SHARE_TOKEN_RE.test(token);
}

export function isValidShareId(id) {
    return typeof id === 'string' && SHARE_UUID_RE.test(id);
}

export function generateShareToken() {
    return crypto.randomBytes(32).toString('base64url');
}

export function hashShareToken(token) {
    return crypto
        .createHash('sha256')
        .update(String(token || ''))
        .digest('hex');
}

export function sanitizeShareLabel(raw) {
    if (raw === undefined || raw === null) {
        return null;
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
        .slice(0, SHARE_MAX_LABEL_LEN)
        .trim();
    return trimmed || null;
}

function mapShareRow(row) {
    if (!row) {
        return null;
    }
    return {
        id: row.id,
        folderPath: row.folder_path,
        createdBy: row.created_by || null,
        createdByUserId:
            row.created_by_user_id !== null &&
            row.created_by_user_id !== undefined
                ? Number(row.created_by_user_id)
                : null,
        label: row.label || null,
        allowDownload: Boolean(row.allow_download),
        expiresAt: row.expires_at
            ? new Date(row.expires_at).toISOString()
            : null,
        viewsCount: Number(row.views_count) || 0,
        createdAt: row.created_at
            ? new Date(row.created_at).toISOString()
            : null,
        ...(row.card_title !== undefined
            ? {
                  cardTitle: row.card_title || null,
                  cardYear:
                      row.card_year !== null && row.card_year !== undefined
                          ? Number(row.card_year)
                          : null,
              }
            : {}),
    };
}

export async function createShareLink(
    {
        folderPath,
        createdBy,
        createdByUserId = null,
        ttlHours,
        label = null,
        allowDownload = false,
    },
    deps = {},
) {
    const parsed = parseCardPath(folderPath);
    if (!parsed) {
        throw new Error('Invalid folderPath');
    }

    const ttl = Number(ttlHours);
    if (
        !Number.isInteger(ttl) ||
        ttl < SHARE_MIN_TTL_HOURS ||
        ttl > SHARE_MAX_TTL_HOURS
    ) {
        throw new Error(
            `ttlHours must be integer between ${SHARE_MIN_TTL_HOURS} and ${SHARE_MAX_TTL_HOURS}`,
        );
    }

    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    const makeToken = deps.generateShareToken || generateShareToken;
    const makeId = deps.randomUUID || (() => crypto.randomUUID());

    await ensureDbSchema();

    const id = makeId();
    const token = makeToken();
    const tokenHash = hashShareToken(token);
    const safeLabel = sanitizeShareLabel(label);
    const safeCreatedBy =
        String(createdBy || 'unknown')
            .trim()
            .slice(0, 128) || 'unknown';
    const parsedOwnerId = Number(createdByUserId);
    const ownerUserId =
        Number.isInteger(parsedOwnerId) && parsedOwnerId > 0
            ? parsedOwnerId
            : null;
    const expiresAt = new Date(Date.now() + ttl * 60 * 60 * 1000);

    const { rows } =
        ownerUserId !== null
            ? await queryFn(
                  `INSERT INTO public.share_links (
                       id, token_hash, folder_path, created_by, label, allow_download, expires_at, created_by_user_id
                   )
                   VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                   RETURNING id, folder_path, created_by, created_by_user_id, label, allow_download, expires_at, views_count, created_at`,
                  [
                      id,
                      tokenHash,
                      parsed.path,
                      safeCreatedBy,
                      safeLabel,
                      Boolean(allowDownload),
                      expiresAt.toISOString(),
                      ownerUserId,
                  ],
              )
            : await queryFn(
                  `INSERT INTO public.share_links (
                       id, token_hash, folder_path, created_by, label, allow_download, expires_at
                   )
                   VALUES ($1, $2, $3, $4, $5, $6, $7)
                   RETURNING id, folder_path, created_by, label, allow_download, expires_at, views_count, created_at`,
                  [
                      id,
                      tokenHash,
                      parsed.path,
                      safeCreatedBy,
                      safeLabel,
                      Boolean(allowDownload),
                      expiresAt.toISOString(),
                  ],
              );

    const share = mapShareRow(rows[0]);
    return { share, token };
}

export async function listActiveShareLinks(folderPath, deps = {}) {
    const parsed = parseCardPath(folderPath);
    if (!parsed) {
        return [];
    }

    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    await ensureDbSchema();

    // token_hash намеренно никогда не выбирается и не возвращается клиенту
    const { rows } = await queryFn(
        `SELECT id, folder_path, created_by, created_by_user_id, label, allow_download, expires_at, views_count, created_at
         FROM public.share_links
         WHERE folder_path = $1
           AND revoked_at IS NULL
           AND expires_at > NOW()
         ORDER BY created_at DESC`,
        [parsed.path],
    );

    return (rows || []).map(mapShareRow);
}

export async function revokeShareLink(
    id,
    deps = {},
    { requesterUserId = null, isAdmin = true } = {},
) {
    if (!isValidShareId(id)) {
        return null;
    }

    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    await ensureDbSchema();

    const parsedOwner = Number(requesterUserId);
    const hasOwnerScope =
        !isAdmin && Number.isInteger(parsedOwner) && parsedOwner > 0;

    const { rows } = hasOwnerScope
        ? await queryFn(
              `UPDATE public.share_links
               SET revoked_at = NOW()
               WHERE id = $1
                 AND revoked_at IS NULL
                 AND (created_by_user_id IS NULL OR created_by_user_id = $2)
               RETURNING id, folder_path, revoked_at`,
              [id, parsedOwner],
          )
        : await queryFn(
              `UPDATE public.share_links
               SET revoked_at = NOW()
               WHERE id = $1 AND revoked_at IS NULL
               RETURNING id, folder_path, revoked_at`,
              [id],
          );

    const row = rows?.[0];
    if (!row) {
        return null;
    }
    return {
        id: row.id,
        folderPath: row.folder_path,
        revokedAt: row.revoked_at
            ? new Date(row.revoked_at).toISOString()
            : null,
    };
}

/**
 * Отзывает все активные гостевые ссылки для альбома folderPath.
 * Вызывается при удалении карточки, смене пути карточки и создании новой карточки
 * по тому же пути (исключает «воскрешение» старых токенов).
 */
export async function revokeShareLinksByFolder(folderPath, deps = {}) {
    const parsed = parseCardPath(folderPath);
    if (!parsed) {
        return 0;
    }

    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    await ensureDbSchema();

    const { rowCount } = await queryFn(
        `UPDATE public.share_links
         SET revoked_at = NOW()
         WHERE folder_path = $1 AND revoked_at IS NULL`,
        [parsed.path],
    );
    return Number(rowCount) || 0;
}

/** Удаляет устаревшие и отозванные гостевые ссылки старше retentionDays дней. */
export async function pruneExpiredShareLinks(retentionDays = 30, deps = {}) {
    const days =
        Number.isInteger(Number(retentionDays)) && Number(retentionDays) > 0
            ? Number(retentionDays)
            : 30;
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    try {
        await ensureDbSchema();
        const { rowCount } = await queryFn(
            `DELETE FROM public.share_links
             WHERE (revoked_at IS NOT NULL AND revoked_at < NOW() - make_interval(days => $1))
                OR expires_at < NOW() - make_interval(days => $1)`,
            [days],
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
 * Fail-closed поиск активной гостевой ссылки по токену:
 * проверяет формат токена, sha256(token), revoked_at IS NULL, expires_at > NOW()
 * И существование активной карточки в public.cards.
 */
export async function resolveActiveShareByToken(
    token,
    { incrementViews = false } = {},
    deps = {},
) {
    if (!isValidShareToken(token)) {
        return null;
    }

    const tokenHash = hashShareToken(token);
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    await ensureDbSchema();

    const sql = incrementViews
        ? `UPDATE public.share_links s
           SET views_count = s.views_count + 1
           FROM public.cards c
           WHERE s.token_hash = $1
             AND s.revoked_at IS NULL
             AND s.expires_at > NOW()
             AND c.path = s.folder_path
           RETURNING s.id, s.folder_path, s.label, s.allow_download, s.expires_at,
                     s.views_count, s.created_at, c.title AS card_title, c.year AS card_year`
        : `SELECT s.id, s.folder_path, s.label, s.allow_download, s.expires_at,
                  s.views_count, s.created_at, c.title AS card_title, c.year AS card_year
           FROM public.share_links s
           INNER JOIN public.cards c ON c.path = s.folder_path
           WHERE s.token_hash = $1
             AND s.revoked_at IS NULL
             AND s.expires_at > NOW()
           LIMIT 1`;

    const { rows } = await queryFn(sql, [tokenHash]);
    return mapShareRow(rows?.[0] || null);
}
