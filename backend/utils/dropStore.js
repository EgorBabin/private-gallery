import crypto from 'crypto';
import pool from '../db.js';
import { ensureSchema } from './schema.js';
import { parseCardPath } from './cardsStore.js';

export const DROP_TOKEN_RE = /^[A-Za-z0-9_-]{32,64}$/;
export const DROP_UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const DROP_MIN_TTL_HOURS = 1;
export const DROP_MAX_TTL_HOURS = 720;
export const DROP_MIN_MAX_FILES = 1;
export const DROP_MAX_MAX_FILES = 500;
export const DROP_DEFAULT_MAX_FILES = 50;
export const DROP_MAX_LABEL_LEN = 80;
export const DROP_MAX_GUEST_NAME_LEN = 40;

function isBidiFormatCode(code) {
    return (
        code === 0x200e ||
        code === 0x200f ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069)
    );
}

export function isValidDropToken(token) {
    return typeof token === 'string' && DROP_TOKEN_RE.test(token);
}

export function isValidDropId(id) {
    return typeof id === 'string' && DROP_UUID_RE.test(id);
}

export function generateDropToken() {
    return crypto.randomBytes(32).toString('base64url');
}

export function hashDropToken(token) {
    return crypto
        .createHash('sha256')
        .update(String(token || ''))
        .digest('hex');
}

function sanitizeShortText(raw, maxLen) {
    if (raw === undefined || raw === null) {
        return null;
    }
    const str = String(raw);
    let cleaned = '';
    for (let i = 0; i < str.length; i += 1) {
        const code = str.charCodeAt(i);
        if (isBidiFormatCode(code)) {
            continue;
        }
        if (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f)) {
            cleaned += str[i];
        } else {
            cleaned += ' ';
        }
    }
    const trimmed = cleaned.replace(/\s+/g, ' ').trim();
    if (!trimmed) {
        return null;
    }
    const sliced = [...trimmed].slice(0, maxLen).join('').trim();
    return sliced || null;
}

export function sanitizeDropLabel(raw) {
    return sanitizeShortText(raw, DROP_MAX_LABEL_LEN);
}

export function sanitizeGuestName(raw) {
    return sanitizeShortText(raw, DROP_MAX_GUEST_NAME_LEN);
}

export function normalizeDropMaxFiles(rawMaxFiles) {
    if (
        rawMaxFiles === undefined ||
        rawMaxFiles === null ||
        rawMaxFiles === ''
    ) {
        return { ok: true, value: DROP_DEFAULT_MAX_FILES };
    }
    const parsed =
        typeof rawMaxFiles === 'number'
            ? rawMaxFiles
            : typeof rawMaxFiles === 'string' &&
                /^\d+$/.test(rawMaxFiles.trim())
              ? Number(rawMaxFiles.trim())
              : NaN;
    if (
        !Number.isInteger(parsed) ||
        parsed < DROP_MIN_MAX_FILES ||
        parsed > DROP_MAX_MAX_FILES
    ) {
        return {
            ok: false,
            error: `maxFiles должен быть целым числом от ${DROP_MIN_MAX_FILES} до ${DROP_MAX_MAX_FILES}`,
        };
    }
    return { ok: true, value: parsed };
}

function mapDropRow(row) {
    if (!row) {
        return null;
    }
    const maxFiles = Math.max(
        DROP_MIN_MAX_FILES,
        Number(row.max_files) || DROP_DEFAULT_MAX_FILES,
    );
    const uploadedCount = Math.max(0, Number(row.uploaded_count) || 0);
    const remainingFiles = Math.max(0, maxFiles - uploadedCount);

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
        maxFiles,
        uploadedCount,
        remainingFiles,
        expiresAt: row.expires_at
            ? new Date(row.expires_at).toISOString()
            : null,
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

export async function createDropLink(
    {
        folderPath,
        createdBy,
        createdByUserId = null,
        ttlHours,
        maxFiles = DROP_DEFAULT_MAX_FILES,
        label = null,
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
        ttl < DROP_MIN_TTL_HOURS ||
        ttl > DROP_MAX_TTL_HOURS
    ) {
        throw new Error(
            `ttlHours must be integer between ${DROP_MIN_TTL_HOURS} and ${DROP_MAX_TTL_HOURS}`,
        );
    }

    const maxFilesResult = normalizeDropMaxFiles(maxFiles);
    if (!maxFilesResult.ok) {
        throw new Error(maxFilesResult.error);
    }

    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    const makeToken = deps.generateDropToken || generateDropToken;
    const makeId = deps.randomUUID || (() => crypto.randomUUID());

    await ensureDbSchema();

    const id = makeId();
    const token = makeToken();
    const tokenHash = hashDropToken(token);
    const safeLabel = sanitizeDropLabel(label);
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

    const { rows } = await queryFn(
        `INSERT INTO public.drop_links (
             id, token_hash, folder_path, created_by, created_by_user_id,
             label, max_files, expires_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id, folder_path, created_by, created_by_user_id,
                   label, max_files, uploaded_count, expires_at, created_at`,
        [
            id,
            tokenHash,
            parsed.path,
            safeCreatedBy,
            ownerUserId,
            safeLabel,
            maxFilesResult.value,
            expiresAt.toISOString(),
        ],
    );

    const drop = mapDropRow(rows[0]);
    return { drop, token };
}

export async function listDropLinksByFolder(folderPath, deps = {}) {
    const parsed = parseCardPath(folderPath);
    if (!parsed) {
        return [];
    }

    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    await ensureDbSchema();

    // token_hash намеренно никогда не выбирается и не возвращается клиенту
    const { rows } = await queryFn(
        `SELECT id, folder_path, created_by, created_by_user_id,
                label, max_files, uploaded_count, expires_at, created_at
         FROM public.drop_links
         WHERE folder_path = $1
           AND revoked_at IS NULL
           AND expires_at > NOW()
         ORDER BY created_at DESC`,
        [parsed.path],
    );

    return (rows || []).map(mapDropRow);
}

export const listActiveDropLinks = listDropLinksByFolder;

export async function listAllActiveDropLinks(deps = {}) {
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    await ensureDbSchema();

    // token_hash намеренно никогда не выбирается и не возвращается клиенту
    const { rows } = await queryFn(
        `SELECT d.id, d.folder_path, d.created_by, d.created_by_user_id,
                d.label, d.max_files, d.uploaded_count, d.expires_at,
                d.created_at,
                c.title AS card_title, c.year AS card_year
         FROM public.drop_links d
         LEFT JOIN public.cards c ON c.path = d.folder_path
         WHERE d.revoked_at IS NULL
           AND d.expires_at > NOW()
         ORDER BY d.created_at DESC`,
        [],
    );

    return (rows || []).map(mapDropRow);
}

export async function revokeDropLink(
    id,
    deps = {},
    { requesterUserId = null, isAdmin = true } = {},
) {
    if (!isValidDropId(id)) {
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
              `UPDATE public.drop_links
               SET revoked_at = NOW()
               WHERE id = $1
                 AND revoked_at IS NULL
                 AND (created_by_user_id IS NULL OR created_by_user_id = $2)
               RETURNING id, folder_path, revoked_at`,
              [id, parsedOwner],
          )
        : await queryFn(
              `UPDATE public.drop_links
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
 * Отзывает все активные drop-ссылки для альбома folderPath
 * (при удалении, создании или смене пути карточки).
 */
export async function revokeDropLinksByFolder(folderPath, deps = {}) {
    const parsed = parseCardPath(folderPath);
    if (!parsed) {
        return 0;
    }

    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    await ensureDbSchema();

    const { rowCount } = await queryFn(
        `UPDATE public.drop_links
         SET revoked_at = NOW()
         WHERE folder_path = $1 AND revoked_at IS NULL`,
        [parsed.path],
    );
    return Number(rowCount) || 0;
}

/** Удаляет устаревшие и отозванные drop-ссылки старше retentionDays дней. */
export async function pruneExpiredDropLinks(retentionDays = 30, deps = {}) {
    const days =
        Number.isInteger(Number(retentionDays)) && Number(retentionDays) > 0
            ? Number(retentionDays)
            : 30;
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    try {
        await ensureDbSchema();
        const { rowCount } = await queryFn(
            `DELETE FROM public.drop_links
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
 * Fail-closed поиск активной drop-ссылки по токену:
 * проверяет формат токена, sha256(token), revoked_at IS NULL, expires_at > NOW()
 * И существование активной карточки в public.cards (INNER JOIN).
 */
export async function resolveActiveDropByToken(token, deps = {}) {
    if (!isValidDropToken(token)) {
        return null;
    }

    const tokenHash = hashDropToken(token);
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    await ensureDbSchema();

    const { rows } = await queryFn(
        `SELECT d.id, d.folder_path, d.created_by, d.created_by_user_id,
                d.label, d.max_files, d.uploaded_count, d.expires_at,
                d.created_at,
                c.title AS card_title, c.year AS card_year
         FROM public.drop_links d
         INNER JOIN public.cards c ON c.path = d.folder_path
         WHERE d.token_hash = $1
           AND d.revoked_at IS NULL
           AND d.expires_at > NOW()
         LIMIT 1`,
        [tokenHash],
    );
    return mapDropRow(rows?.[0] || null);
}

/**
 * Атомарно резервирует count слотов загрузки в drop_links с проверкой
 * активности ссылки, существования карточки и uploaded_count + count <= max_files.
 */
export async function reserveDropSlots(id, count, deps = {}) {
    const n = Number(count);
    if (!isValidDropId(id) || !Number.isInteger(n) || n < 1) {
        return null;
    }

    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    await ensureDbSchema();

    const { rows } = await queryFn(
        `UPDATE public.drop_links d
         SET uploaded_count = d.uploaded_count + $2
         FROM public.cards c
         WHERE d.id = $1
           AND d.revoked_at IS NULL
           AND d.expires_at > NOW()
           AND d.uploaded_count + $2 <= d.max_files
           AND c.path = d.folder_path
         RETURNING d.id, d.folder_path, d.created_by, d.created_by_user_id,
                   d.label, d.max_files, d.uploaded_count, d.expires_at,
                   d.created_at,
                   c.title AS card_title, c.year AS card_year`,
        [id, n],
    );
    return mapDropRow(rows?.[0] || null);
}

/**
 * Возвращает неиспользованные слоты при отклонении/ошибке части или всех файлов.
 */
export async function releaseDropSlots(id, failedCount, deps = {}) {
    const n = Number(failedCount);
    if (!isValidDropId(id) || !Number.isInteger(n) || n < 1) {
        return null;
    }

    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    await ensureDbSchema();

    const { rows } = await queryFn(
        `UPDATE public.drop_links
         SET uploaded_count = GREATEST(0, uploaded_count - $2)
         WHERE id = $1
         RETURNING id, folder_path, created_by, created_by_user_id,
                   label, max_files, uploaded_count, expires_at, created_at`,
        [id, n],
    );
    return mapDropRow(rows?.[0] || null);
}
