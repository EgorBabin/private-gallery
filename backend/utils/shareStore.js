import crypto from 'crypto';
import pool from '../db.js';
import { ensureSchema } from './schema.js';
import { parseCardPath } from './cardsStore.js';
import { parseSoftDeleteBase } from './deletionMarker.js';
import { stripControlAndBidi, truncateCodePoints } from './textSanitize.js';

export const SHARE_TOKEN_RE = /^[A-Za-z0-9_-]{32,64}$/;
export const SHARE_UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SHARE_MIN_TTL_HOURS = 1;
export const SHARE_MAX_TTL_HOURS = 720;
export const SHARE_MAX_LABEL_LEN = 80;
export const SHARE_MAX_SELECTED_ITEMS = 500;
export const SHARE_MIN_MAX_VIEWS = 1;
export const SHARE_MAX_MAX_VIEWS = 100000;
export const SHARE_VIEW_GRANT_MAX_TTL_SEC = 3600;

const PREVIEW_ROOT = 'preview/';
const CANONICAL_PREVIEW_FILE_RE = /^(?:video_)?[A-Za-z0-9_-]+\.webp$/;
const SHARE_VIEW_GRANT_RE =
    /^[0-9a-f]{16}\.\d{1,12}\.[0-9a-f]{16}\.[0-9a-f]{64}$/;
const SHARE_VIEW_GRANT_DOMAIN = 'share-view-grant-v1:';
const FALLBACK_VIEW_GRANT_KEY = crypto.randomBytes(32);

function deriveShareViewGrantKey(secretOverride = null) {
    const raw =
        secretOverride !== null && secretOverride !== undefined
            ? String(secretOverride).trim()
            : String(process.env.SESSION_SECRET || '').trim();
    if (!raw) {
        return FALLBACK_VIEW_GRANT_KEY;
    }
    return crypto
        .createHash('sha256')
        .update(SHARE_VIEW_GRANT_DOMAIN)
        .update(raw)
        .digest();
}

/**
 * Выпускает stateless HMAC-SHA256 grant-токен для текущего визита гостя по ссылке.
 * Формат: `${tokenHashPrefix16}.${expiresUnixSec}.${nonceHex}.${hmacHex}`.
 * TTL ограничен `min(3600s, share.expiresAt - now)`.
 */
export function issueShareViewGrant(
    token,
    share,
    { nowMs = Date.now(), secret = null } = {},
) {
    const tokenHashPrefix16 = hashShareToken(token).slice(0, 16);
    const expiresMs = Date.parse(share?.expiresAt || '');
    const remainingSec = Number.isFinite(expiresMs)
        ? Math.floor((expiresMs - nowMs) / 1000)
        : SHARE_VIEW_GRANT_MAX_TTL_SEC;
    const ttlSec = Math.max(
        1,
        Math.min(SHARE_VIEW_GRANT_MAX_TTL_SEC, remainingSec),
    );
    const expiresUnixSec = Math.floor(nowMs / 1000) + ttlSec;
    const nonceHex = crypto.randomBytes(8).toString('hex');
    const body = `${tokenHashPrefix16}.${expiresUnixSec}.${nonceHex}`;
    const hmacHex = crypto
        .createHmac('sha256', deriveShareViewGrantKey(secret))
        .update(body)
        .digest('hex');
    return `${body}.${hmacHex}`;
}

/**
 * Timing-safe проверка stateless HMAC-SHA256 grant-токена для конкретного share-токена.
 */
export function verifyShareViewGrant(
    grant,
    token,
    { nowMs = Date.now(), secret = null } = {},
) {
    if (typeof grant !== 'string' || typeof token !== 'string') {
        return false;
    }
    const trimmed = grant.trim();
    if (!SHARE_VIEW_GRANT_RE.test(trimmed)) {
        return false;
    }
    const [prefix, expStr, nonce, sigHex] = trimmed.split('.');
    const expectedPrefix = hashShareToken(token).slice(0, 16);
    const expectedBody = `${expectedPrefix}.${expStr}.${nonce}`;
    const expectedSig = crypto
        .createHmac('sha256', deriveShareViewGrantKey(secret))
        .update(expectedBody)
        .digest();
    const providedSig = Buffer.from(sigHex, 'hex');
    if (
        providedSig.length !== expectedSig.length ||
        !crypto.timingSafeEqual(providedSig, expectedSig)
    ) {
        return false;
    }
    if (prefix !== expectedPrefix) {
        return false;
    }
    const expiresUnixSec = Number(expStr);
    if (
        !Number.isSafeInteger(expiresUnixSec) ||
        expiresUnixSec <= Math.floor(nowMs / 1000)
    ) {
        return false;
    }
    return true;
}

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
    const cleaned = stripControlAndBidi(raw).replace(/\s+/g, ' ').trim();
    const trimmed = truncateCodePoints(cleaned, SHARE_MAX_LABEL_LEN).trim();
    return trimmed || null;
}

export function normalizeSelectedItems(rawSelectedItems, folderPath) {
    if (rawSelectedItems === undefined || rawSelectedItems === null) {
        return { ok: true, items: null };
    }
    if (!Array.isArray(rawSelectedItems)) {
        return { ok: false, error: 'selectedItems должен быть массивом' };
    }
    const parsedFolder = parseCardPath(folderPath);
    if (!parsedFolder) {
        return { ok: false, error: 'Invalid folderPath' };
    }

    const expectedPrefix = `${PREVIEW_ROOT}${parsedFolder.path}/`;
    const unique = [];
    const seen = new Set();

    for (const rawEntry of rawSelectedItems) {
        if (typeof rawEntry !== 'string') {
            return {
                ok: false,
                error: 'selectedItems содержит некорректный ключ',
            };
        }
        const key = rawEntry.trim();
        if (
            !key ||
            key.includes('..') ||
            key.includes('\\') ||
            key.includes('\0') ||
            !key.startsWith(expectedPrefix)
        ) {
            return {
                ok: false,
                error: 'Все выбранные файлы должны принадлежать выбранному альбому',
            };
        }
        const fileName = key.slice(expectedPrefix.length);
        if (
            !fileName ||
            fileName.includes('/') ||
            !CANONICAL_PREVIEW_FILE_RE.test(fileName)
        ) {
            return {
                ok: false,
                error: 'selectedItems содержит некорректный ключ превью',
            };
        }
        const baseName = fileName.slice(0, -'.webp'.length);
        if (!baseName || parseSoftDeleteBase(baseName)) {
            return {
                ok: false,
                error: 'Нельзя добавить удалённый файл в гостевую ссылку',
            };
        }
        if (!seen.has(key)) {
            seen.add(key);
            unique.push(key);
            if (unique.length > SHARE_MAX_SELECTED_ITEMS) {
                return {
                    ok: false,
                    error: `Максимум ${SHARE_MAX_SELECTED_ITEMS} файлов в одной ссылке`,
                };
            }
        }
    }

    if (unique.length === 0) {
        return {
            ok: false,
            error: 'Выберите хотя бы один файл для гостевой ссылки',
        };
    }

    return { ok: true, items: unique };
}

export function normalizeMaxViews(rawMaxViews) {
    if (
        rawMaxViews === undefined ||
        rawMaxViews === null ||
        rawMaxViews === ''
    ) {
        return { ok: true, value: null };
    }
    const parsed =
        typeof rawMaxViews === 'number'
            ? rawMaxViews
            : typeof rawMaxViews === 'string' &&
                /^\d+$/.test(rawMaxViews.trim())
              ? Number(rawMaxViews.trim())
              : NaN;
    if (
        !Number.isInteger(parsed) ||
        parsed < SHARE_MIN_MAX_VIEWS ||
        parsed > SHARE_MAX_MAX_VIEWS
    ) {
        return {
            ok: false,
            error: `maxViews должен быть целым числом от ${SHARE_MIN_MAX_VIEWS} до ${SHARE_MAX_MAX_VIEWS}`,
        };
    }
    return { ok: true, value: parsed };
}

function mapShareRow(row) {
    if (!row) {
        return null;
    }
    const selectedItems = Array.isArray(row.selected_items)
        ? row.selected_items.map((item) => String(item))
        : null;
    const selectedCount = selectedItems !== null ? selectedItems.length : null;
    const maxViews =
        row.max_views !== null && row.max_views !== undefined
            ? Number(row.max_views)
            : null;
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
        maxViews:
            maxViews !== null && Number.isInteger(maxViews) && maxViews >= 1
                ? maxViews
                : null,
        selectedCount,
        selectedItems,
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
        selectedItems = null,
        maxViews = null,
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

    const selResult = normalizeSelectedItems(selectedItems, parsed.path);
    if (!selResult.ok) {
        throw new Error(selResult.error);
    }
    const maxViewsResult = normalizeMaxViews(maxViews);
    if (!maxViewsResult.ok) {
        throw new Error(maxViewsResult.error);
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
                       id, token_hash, folder_path, created_by, label, allow_download, expires_at,
                       selected_items, max_views, created_by_user_id
                   )
                   VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
                   RETURNING id, folder_path, created_by, created_by_user_id, label, allow_download,
                             selected_items, max_views, expires_at, views_count, created_at`,
                  [
                      id,
                      tokenHash,
                      parsed.path,
                      safeCreatedBy,
                      safeLabel,
                      Boolean(allowDownload),
                      expiresAt.toISOString(),
                      selResult.items,
                      maxViewsResult.value,
                      ownerUserId,
                  ],
              )
            : await queryFn(
                  `INSERT INTO public.share_links (
                       id, token_hash, folder_path, created_by, label, allow_download, expires_at,
                       selected_items, max_views
                   )
                   VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                   RETURNING id, folder_path, created_by, created_by_user_id, label, allow_download,
                             selected_items, max_views, expires_at, views_count, created_at`,
                  [
                      id,
                      tokenHash,
                      parsed.path,
                      safeCreatedBy,
                      safeLabel,
                      Boolean(allowDownload),
                      expiresAt.toISOString(),
                      selResult.items,
                      maxViewsResult.value,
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
        `SELECT id, folder_path, created_by, created_by_user_id, label, allow_download,
                selected_items, max_views, expires_at, views_count, created_at
         FROM public.share_links
         WHERE folder_path = $1
           AND revoked_at IS NULL
           AND expires_at > NOW()
         ORDER BY created_at DESC`,
        [parsed.path],
    );

    return (rows || []).map(mapShareRow);
}

export async function listAllActiveShareLinks(deps = {}) {
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    await ensureDbSchema();

    // token_hash намеренно никогда не выбирается и не возвращается клиенту
    const { rows } = await queryFn(
        `SELECT s.id, s.folder_path, s.created_by, s.created_by_user_id, s.label,
                s.allow_download, s.selected_items, s.max_views, s.expires_at,
                s.views_count, s.created_at,
                c.title AS card_title, c.year AS card_year
         FROM public.share_links s
         LEFT JOIN public.cards c ON c.path = s.folder_path
         WHERE s.revoked_at IS NULL
           AND s.expires_at > NOW()
         ORDER BY s.created_at DESC`,
        [],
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
 * Перемаппивает share_links.selected_items для активных ссылок папки после reorder / sort-by-date,
 * чтобы переименование файлов (1.webp <-> 2.webp) никогда не подменяло расшаренное фото другим!
 * @param {string} folderPath
 * @param {Array<{sourceKey?: string, targetKey?: string, fromPreviewKey?: string, toPreviewKey?: string}>} moves
 */
export async function remapShareSelectedItems(folderPath, moves, deps = {}) {
    const parsed = parseCardPath(folderPath);
    if (!parsed || !Array.isArray(moves) || moves.length === 0) {
        return 0;
    }

    const previewPrefix = `${PREVIEW_ROOT}${parsed.path}/`;
    const previewMoveMap = new Map();
    const targetKeySet = new Set();
    for (const move of moves) {
        const src = String(move?.fromPreviewKey || move?.sourceKey || '')
            .trim()
            .replace(/^\/+/, '');
        const dst = String(move?.toPreviewKey || move?.targetKey || '')
            .trim()
            .replace(/^\/+/, '');
        if (
            src &&
            dst &&
            src !== dst &&
            src.startsWith(previewPrefix) &&
            dst.startsWith(previewPrefix)
        ) {
            previewMoveMap.set(src, dst);
            targetKeySet.add(dst);
        }
    }
    if (previewMoveMap.size === 0) {
        return 0;
    }

    const ensureDbSchema =
        deps.ensureSchema || (deps.client ? async () => {} : ensureSchema);
    await ensureDbSchema();

    const runInClient = async (client) => {
        const { rows } = await client.query(
            `SELECT id, selected_items
             FROM public.share_links
             WHERE folder_path = $1
               AND revoked_at IS NULL
               AND expires_at > NOW()
               AND selected_items IS NOT NULL
             FOR UPDATE`,
            [parsed.path],
        );

        let updatedCount = 0;
        for (const row of rows || []) {
            if (!Array.isArray(row.selected_items)) {
                continue;
            }
            let changed = false;
            const nextItems = [];
            const seen = new Set();
            for (const rawKey of row.selected_items) {
                const key = String(rawKey || '').trim();
                if (!previewMoveMap.has(key) && targetKeySet.has(key)) {
                    // Слот занят другим переименованным файлом (например после soft-delete + reorder):
                    // удаляем коллидирующий ключ из whitelist, чтобы не открыть чужое фото!
                    changed = true;
                    continue;
                }
                const remapped = previewMoveMap.get(key) || key;
                if (remapped !== key) {
                    changed = true;
                }
                if (remapped && !seen.has(remapped)) {
                    seen.add(remapped);
                    nextItems.push(remapped);
                }
            }
            if (!changed) {
                continue;
            }
            // ВАЖНО: пустой nextItems записывается как ARRAY[]::text[], НИКОГДА как NULL!
            await client.query(
                `UPDATE public.share_links
                 SET selected_items = $2::text[]
                 WHERE id = $1`,
                [row.id, nextItems],
            );
            updatedCount += 1;
        }
        return updatedCount;
    };

    if (deps.client) {
        return runInClient(deps.client);
    }
    if (deps.query) {
        return runInClient({ query: deps.query });
    }

    const dbPool = deps.pool || pool;
    const client = await dbPool.connect();
    let rollbackFailed = false;
    try {
        await client.query('BEGIN');
        const updated = await runInClient(client);
        await client.query('COMMIT');
        return updated;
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
 * Удаляет безвозвратно очищенные ключи из share_links.selected_items.
 * ВАЖНО: опустевший whitelist остаётся пустым массивом ARRAY[]::text[] (0 файлов),
 * НИКОГДА не превращается в NULL (что означало бы «весь альбом»)!
 * @param {string[]} purgedPreviewKeys
 */
export async function pruneShareSelectedItems(purgedPreviewKeys, deps = {}) {
    const keys = [
        ...new Set(
            (purgedPreviewKeys || [])
                .map((k) =>
                    String(k || '')
                        .trim()
                        .replace(/^\/+/, ''),
                )
                .filter((k) => k.startsWith(PREVIEW_ROOT)),
        ),
    ];
    if (keys.length === 0) {
        return 0;
    }

    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    await ensureDbSchema();

    const { rowCount } = await queryFn(
        `UPDATE public.share_links
         SET selected_items = COALESCE(
             (
                 SELECT array_agg(elem)
                 FROM unnest(selected_items) AS elem
                 WHERE NOT (elem = ANY($1::text[]))
             ),
             ARRAY[]::text[]
         )
         WHERE selected_items IS NOT NULL
           AND selected_items && $1::text[]`,
        [keys],
    );
    return Number(rowCount) || 0;
}

/**
 * Fail-closed поиск активной гостевой ссылки по токену:
 * проверяет формат токена, sha256(token), revoked_at IS NULL, expires_at > NOW(),
 * атомарный лимит max_views И существование активной карточки в public.cards.
 */
export async function resolveActiveShareByToken(
    token,
    { incrementViews = false, requireRemainingViews = false } = {},
    deps = {},
) {
    if (!isValidShareToken(token)) {
        return null;
    }

    const tokenHash = hashShareToken(token);
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    await ensureDbSchema();

    const viewCondition = requireRemainingViews
        ? '(s.max_views IS NULL OR s.views_count < s.max_views)'
        : '(s.max_views IS NULL OR s.views_count <= s.max_views)';

    const sql = incrementViews
        ? `UPDATE public.share_links s
           SET views_count = s.views_count + 1
           FROM public.cards c
           WHERE s.token_hash = $1
             AND s.revoked_at IS NULL
             AND s.expires_at > NOW()
             AND (s.max_views IS NULL OR s.views_count < s.max_views)
             AND c.path = s.folder_path
           RETURNING s.id, s.folder_path, s.label, s.allow_download,
                     s.selected_items, s.max_views, s.expires_at,
                     s.views_count, s.created_at,
                     c.title AS card_title, c.year AS card_year`
        : `SELECT s.id, s.folder_path, s.label, s.allow_download,
                  s.selected_items, s.max_views, s.expires_at,
                  s.views_count, s.created_at,
                  c.title AS card_title, c.year AS card_year
           FROM public.share_links s
           INNER JOIN public.cards c ON c.path = s.folder_path
           WHERE s.token_hash = $1
             AND s.revoked_at IS NULL
             AND s.expires_at > NOW()
             AND ${viewCondition}
           LIMIT 1`;

    const { rows } = await queryFn(sql, [tokenHash]);
    return mapShareRow(rows?.[0] || null);
}
