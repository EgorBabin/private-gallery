import pool from '../db.js';
import { ensureSchema } from './schema.js';
import { invalidateCardExistsCache } from './s3Cache.js';

export const CATEGORY_RE = /^[A-Za-z]+$/;
const CARD_PATH_RE = /^(\d{1,4})\/([a-zA-Z]+)$/;
const INT4_MIN = -2147483648;
const INT4_MAX = 2147483647;
const MAX_CARD_TITLE_LEN = 120;
const CARD_SORT_ORDER_LOCK_KEY = 732910461;

function isMissingColumnError(err, columnName) {
    return (
        err?.code === '42703' &&
        new RegExp(columnName, 'i').test(String(err?.message || ''))
    );
}

// Не защёлкиваем отсутствие колонок навсегда: при гонке старта с ensureSchema()
// пробуем дождаться миграции и повторяем, а при реальной старой схеме деградируем
// только на текущий запрос.
async function queryWithColumnFallback(runFn) {
    const caps = {
        includePreviewEtag: true,
        includeVideoCount: true,
        includeLastUploadAt: true,
    };
    let schemaEnsured = false;

    for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
            return await runFn({ ...caps });
        } catch (err) {
            const missingEtag =
                caps.includePreviewEtag &&
                isMissingColumnError(err, 'preview_etag');
            const missingVideo =
                caps.includeVideoCount &&
                isMissingColumnError(err, 'video_count');
            const missingLastUpload =
                caps.includeLastUploadAt &&
                isMissingColumnError(err, 'last_upload_at');
            if (!missingEtag && !missingVideo && !missingLastUpload) {
                throw err;
            }
            if (!schemaEnsured) {
                schemaEnsured = true;
                await ensureSchema().catch(() => {});
                continue;
            }
            if (missingEtag) {
                caps.includePreviewEtag = false;
            }
            if (missingVideo) {
                caps.includeVideoCount = false;
            }
            if (missingLastUpload) {
                caps.includeLastUploadAt = false;
            }
        }
    }

    return runFn({ ...caps });
}

export function normalizePreviewEtag(rawEtag) {
    if (rawEtag === undefined || rawEtag === null) {
        return null;
    }
    const cleaned = String(rawEtag)
        .trim()
        .replace(/^"+|"+$/g, '');
    return cleaned || null;
}

function mapCardRow(row) {
    if (!row) {
        return null;
    }

    return {
        id: Number(row.id),
        path: row.path,
        year: Number(row.year),
        title: row.title,
        imageCount: Number(row.image_count) || 0,
        videoCount:
            row.video_count !== undefined && row.video_count !== null
                ? Number(row.video_count)
                : null,
        sortOrder: Number(row.sort_order) || 0,
        previewKey: row.preview_key || null,
        previewEtag: normalizePreviewEtag(row.preview_etag),
        lastUploadAt: row.last_upload_at
            ? new Date(row.last_upload_at).toISOString()
            : null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}

function normalizeCardId(id) {
    const parsed = Number(id);
    if (!Number.isInteger(parsed) || parsed <= 0 || parsed > INT4_MAX) {
        throw new Error('Invalid card id');
    }
    return parsed;
}

function isBidiFormatCode(code) {
    return (
        code === 0x200e ||
        code === 0x200f ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069)
    );
}

function normalizeCardTitle(title) {
    const raw = String(title ?? '');
    let cleaned = '';
    for (let i = 0; i < raw.length; i += 1) {
        const code = raw.charCodeAt(i);
        if (code === 0 || isBidiFormatCode(code)) {
            continue;
        }
        if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
            cleaned += ' ';
        } else {
            cleaned += raw[i];
        }
    }
    const value = cleaned
        .trim()
        .replace(/\s+/g, ' ')
        .slice(0, MAX_CARD_TITLE_LEN)
        .trim();
    if (!value) {
        throw new Error('Card title is required');
    }
    return value;
}

function normalizeYear(year, fallbackYear) {
    const candidate = year ?? fallbackYear;
    const parsed = Number(candidate);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 9999) {
        throw new Error('Invalid year');
    }
    return parsed;
}

function normalizeSortOrder(sortOrder, fallbackSortOrder = null) {
    if (
        sortOrder === undefined ||
        sortOrder === null ||
        String(sortOrder).trim() === ''
    ) {
        return fallbackSortOrder;
    }
    const parsed = Number(sortOrder);
    if (!Number.isInteger(parsed) || parsed < INT4_MIN || parsed > INT4_MAX) {
        throw new Error('sortOrder must be integer');
    }
    return parsed;
}

function normalizeImageCount(imageCount, fallback = 0) {
    const candidate = imageCount ?? fallback;
    const parsed = Number(candidate);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > INT4_MAX) {
        throw new Error('imageCount must be non-negative integer');
    }
    return parsed;
}

function normalizeVideoCount(videoCount, fallback = null) {
    if (videoCount === undefined) {
        return fallback;
    }
    if (videoCount === null) {
        return null;
    }
    const parsed = Number(videoCount);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > INT4_MAX) {
        throw new Error('videoCount must be non-negative integer');
    }
    return parsed;
}

export function normalizeCardPath(rawPath) {
    return String(rawPath ?? '')
        .trim()
        .replace(/^\/+|\/+$/g, '')
        .replace(/\/{2,}/g, '/');
}

export function parseCardPath(rawPath) {
    const raw = String(rawPath ?? '').trim();
    if (
        !raw ||
        raw.includes('..') ||
        raw.includes('\\') ||
        raw.includes('\0')
    ) {
        return null;
    }
    const normalizedPath = normalizeCardPath(raw);
    const match = normalizedPath.match(CARD_PATH_RE);
    if (!match) {
        return null;
    }

    const yearPart = match[1];
    const category = match[2].toLowerCase();

    return {
        path: `${yearPart}/${category}`,
        year: Number(yearPart),
        category,
    };
}

export function normalizePreviewKey(rawPreviewKey) {
    if (rawPreviewKey === undefined || rawPreviewKey === null) {
        return null;
    }

    const value = String(rawPreviewKey).trim().replace(/^\/+/, '');
    return value || null;
}

function cardColumnsSQL({
    includePreviewEtag,
    includeVideoCount,
    includeLastUploadAt = false,
}) {
    const cols = ['id', 'path', 'year', 'title', 'image_count'];
    if (includeVideoCount) {
        cols.push('video_count');
    }
    cols.push('sort_order', 'preview_key');
    if (includePreviewEtag) {
        cols.push('preview_etag');
    }
    if (includeLastUploadAt) {
        cols.push('last_upload_at');
    }
    cols.push('created_at', 'updated_at');
    return cols.join(', ');
}

function cardSelectSQL(caps) {
    return `SELECT ${cardColumnsSQL(caps)} FROM cards`;
}

export async function listCards() {
    const { rows } = await queryWithColumnFallback((caps) =>
        pool.query(
            `${cardSelectSQL(caps)} ORDER BY sort_order DESC, year DESC, id DESC`,
        ),
    );
    return rows.map(mapCardRow);
}

export async function getCardById(id) {
    const cardId = normalizeCardId(id);
    const { rows } = await queryWithColumnFallback((caps) =>
        pool.query(`${cardSelectSQL(caps)} WHERE id = $1 LIMIT 1`, [cardId]),
    );
    return mapCardRow(rows[0]);
}

export async function getCardByPath(path) {
    const parsed = parseCardPath(path);
    if (!parsed) {
        return null;
    }
    const { rows } = await queryWithColumnFallback((caps) =>
        pool.query(`${cardSelectSQL(caps)} WHERE path = $1 LIMIT 1`, [
            parsed.path,
        ]),
    );
    return mapCardRow(rows[0]);
}

async function insertCardInTx({
    parsedPath,
    year,
    title,
    imageCount,
    videoCount,
    sortOrderInput,
    previewKey,
    previewEtag,
    caps,
}) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        let sortOrder = normalizeSortOrder(sortOrderInput, null);
        if (sortOrder === null) {
            await client.query('SELECT pg_advisory_xact_lock($1)', [
                CARD_SORT_ORDER_LOCK_KEY,
            ]);
            const { rows } = await client.query(
                'SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM cards',
            );
            sortOrder = Number(rows[0]?.next_order ?? 0);
        }

        const insertCols = ['path', 'year', 'title', 'image_count'];
        const insertVals = [parsedPath.path, year, title, imageCount];
        if (caps.includeVideoCount) {
            insertCols.push('video_count');
            insertVals.push(videoCount ?? 0);
        }
        insertCols.push('sort_order', 'preview_key');
        insertVals.push(sortOrder, previewKey);
        if (caps.includePreviewEtag) {
            insertCols.push('preview_etag');
            insertVals.push(previewEtag);
        }

        const placeholders = insertVals.map((_, i) => `$${i + 1}`).join(', ');
        const { rows } = await client.query(
            `INSERT INTO cards (${insertCols.join(', ')})
             VALUES (${placeholders})
             RETURNING ${cardColumnsSQL(caps)}`,
            insertVals,
        );

        await client.query('COMMIT');
        return mapCardRow(rows[0]);
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

export async function createCard(input = {}) {
    const parsedPath = parseCardPath(input.path);
    if (!parsedPath) {
        throw new Error('Invalid path format. Use "year/category"');
    }

    const title = normalizeCardTitle(input.title);
    const year = normalizeYear(input.year, parsedPath.year);
    if (year !== parsedPath.year) {
        throw new Error('Year must match path year');
    }

    const imageCount = normalizeImageCount(input.imageCount, 0);
    const videoCount = normalizeVideoCount(input.videoCount, 0);
    const previewKey = normalizePreviewKey(input.previewKey);
    const previewEtag = normalizePreviewEtag(input.previewEtag);

    const created = await queryWithColumnFallback((caps) =>
        insertCardInTx({
            parsedPath,
            year,
            title,
            imageCount,
            videoCount,
            sortOrderInput: input.sortOrder,
            previewKey,
            previewEtag,
            caps,
        }),
    );
    if (created?.path) {
        await invalidateCardExistsCache(created.path);
    }
    return created;
}

export async function updateCard(id, patch = {}) {
    const cardId = normalizeCardId(id);

    const txResult = await queryWithColumnFallback(async (caps) => {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const currentRes = await client.query(
                `${cardSelectSQL(caps)} WHERE id = $1 FOR UPDATE`,
                [cardId],
            );
            const current = mapCardRow(currentRes.rows[0]);
            if (!current) {
                await client.query('ROLLBACK');
                return null;
            }

            const sets = [];
            const params = [];
            const addSet = (col, val) => {
                params.push(val);
                sets.push(`${col} = $${params.length}`);
            };

            const hasPath = patch.path !== undefined;
            const hasYear = patch.year !== undefined;
            if (hasPath || hasYear) {
                const nextPathRaw = hasPath ? patch.path : current.path;
                const parsedPath = parseCardPath(nextPathRaw);
                if (!parsedPath) {
                    throw new Error('Invalid path format. Use "year/category"');
                }
                const year = normalizeYear(
                    hasYear ? patch.year : current.year,
                    parsedPath.year,
                );
                if (year !== parsedPath.year) {
                    throw new Error('Year must match path year');
                }
                if (hasPath) {
                    addSet('path', parsedPath.path);
                }
                if (hasYear || year !== current.year) {
                    addSet('year', year);
                }
            }

            if (patch.title !== undefined) {
                addSet('title', normalizeCardTitle(patch.title));
            }
            if (patch.sortOrder !== undefined) {
                addSet(
                    'sort_order',
                    normalizeSortOrder(
                        patch.sortOrder,
                        Number(current.sortOrder),
                    ),
                );
            }
            if (patch.imageCount !== undefined) {
                addSet(
                    'image_count',
                    normalizeImageCount(patch.imageCount, current.imageCount),
                );
            }
            if (patch.videoCount !== undefined && caps.includeVideoCount) {
                addSet(
                    'video_count',
                    normalizeVideoCount(patch.videoCount, current.videoCount),
                );
            }

            if (patch.previewKey !== undefined) {
                const nextPreviewKey = normalizePreviewKey(patch.previewKey);
                addSet('preview_key', nextPreviewKey);
                if (caps.includePreviewEtag) {
                    if (patch.previewEtag !== undefined) {
                        addSet(
                            'preview_etag',
                            normalizePreviewEtag(patch.previewEtag),
                        );
                    } else if (nextPreviewKey !== current.previewKey) {
                        addSet('preview_etag', null);
                    }
                }
            } else if (
                patch.previewEtag !== undefined &&
                caps.includePreviewEtag
            ) {
                addSet('preview_etag', normalizePreviewEtag(patch.previewEtag));
            }

            sets.push('updated_at = CURRENT_TIMESTAMP');
            params.push(cardId);
            const { rows } = await client.query(
                `UPDATE cards
                 SET ${sets.join(', ')}
                 WHERE id = $${params.length}
                 RETURNING ${cardColumnsSQL(caps)}`,
                params,
            );
            await client.query('COMMIT');
            return { current, updated: mapCardRow(rows[0]) };
        } catch (err) {
            await client.query('ROLLBACK').catch(() => {});
            throw err;
        } finally {
            client.release();
        }
    });

    if (!txResult || !txResult.updated) {
        return null;
    }
    const { current, updated } = txResult;
    await invalidateCardExistsCache(current.path);
    if (updated.path !== current.path) {
        await invalidateCardExistsCache(updated.path);
    }
    return updated;
}

export async function deleteCard(id) {
    const cardId = normalizeCardId(id);
    const { rows } = await queryWithColumnFallback((caps) =>
        pool.query(
            `DELETE FROM cards
             WHERE id = $1
             RETURNING ${cardColumnsSQL(caps)}`,
            [cardId],
        ),
    );
    const deleted = mapCardRow(rows[0]);
    if (deleted?.path) {
        await invalidateCardExistsCache(deleted.path);
    }
    return deleted;
}

export async function updateCardImageCount(
    id,
    imageCount,
    videoCount = undefined,
) {
    const cardId = normalizeCardId(id);
    const normalizedImageCount = normalizeImageCount(imageCount);
    const hasVideoCount = videoCount !== undefined;
    const normalizedVideoCount = hasVideoCount
        ? normalizeVideoCount(videoCount, 0)
        : null;

    const { rows } = await queryWithColumnFallback((caps) => {
        if (hasVideoCount && caps.includeVideoCount) {
            return pool.query(
                `UPDATE cards
                 SET image_count = $1,
                     video_count = $2,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $3
                 RETURNING ${cardColumnsSQL(caps)}`,
                [normalizedImageCount, normalizedVideoCount, cardId],
            );
        }
        return pool.query(
            `UPDATE cards
             SET image_count = $1, updated_at = CURRENT_TIMESTAMP
             WHERE id = $2
             RETURNING ${cardColumnsSQL(caps)}`,
            [normalizedImageCount, cardId],
        );
    });
    return mapCardRow(rows[0]);
}

export async function updateCardPreviewKey(
    id,
    previewKey,
    previewEtag = undefined,
) {
    const cardId = normalizeCardId(id);
    const normalizedPreviewKey = normalizePreviewKey(previewKey);
    const hasExplicitEtag = previewEtag !== undefined;
    const normalizedPreviewEtag = hasExplicitEtag
        ? normalizePreviewEtag(previewEtag)
        : null;

    const { rows } = await queryWithColumnFallback((caps) => {
        if (caps.includePreviewEtag) {
            if (hasExplicitEtag) {
                return pool.query(
                    `UPDATE cards
                     SET preview_key = $1,
                         preview_etag = $2,
                         updated_at = CURRENT_TIMESTAMP
                     WHERE id = $3
                     RETURNING ${cardColumnsSQL(caps)}`,
                    [normalizedPreviewKey, normalizedPreviewEtag, cardId],
                );
            }
            return pool.query(
                `UPDATE cards
                 SET preview_etag = CASE
                         WHEN preview_key IS DISTINCT FROM $1 THEN NULL
                         ELSE preview_etag
                     END,
                     preview_key = $1,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $2
                 RETURNING ${cardColumnsSQL(caps)}`,
                [normalizedPreviewKey, cardId],
            );
        }
        return pool.query(
            `UPDATE cards
             SET preview_key = $1, updated_at = CURRENT_TIMESTAMP
             WHERE id = $2
             RETURNING ${cardColumnsSQL(caps)}`,
            [normalizedPreviewKey, cardId],
        );
    });
    return mapCardRow(rows[0]);
}

export async function syncCardFields(
    id,
    {
        imageCount = undefined,
        videoCount = undefined,
        previewKey = undefined,
        previewEtag = undefined,
        touchLastUpload = false,
    } = {},
) {
    const cardId = normalizeCardId(id);
    const hasImageCount = imageCount !== undefined;
    const hasVideoCount = videoCount !== undefined;
    const hasPreviewKey = previewKey !== undefined;
    const hasPreviewEtag = previewEtag !== undefined;
    const normalizedImageCount = hasImageCount
        ? normalizeImageCount(imageCount)
        : null;
    const normalizedVideoCount = hasVideoCount
        ? normalizeVideoCount(videoCount, 0)
        : null;
    const normalizedPreviewKey = hasPreviewKey
        ? normalizePreviewKey(previewKey)
        : null;
    const normalizedPreviewEtag = hasPreviewEtag
        ? normalizePreviewEtag(previewEtag)
        : null;

    if (
        !hasImageCount &&
        !hasVideoCount &&
        !hasPreviewKey &&
        !touchLastUpload
    ) {
        return getCardById(cardId);
    }

    const { rows } = await queryWithColumnFallback((caps) => {
        const sets = [];
        const params = [];
        const addSet = (col, val) => {
            params.push(val);
            sets.push(`${col} = $${params.length}`);
        };

        if (hasImageCount) {
            addSet('image_count', normalizedImageCount);
        }
        if (hasVideoCount && caps.includeVideoCount) {
            addSet('video_count', normalizedVideoCount);
        }
        if (hasPreviewKey) {
            addSet('preview_key', normalizedPreviewKey);
            if (caps.includePreviewEtag) {
                addSet('preview_etag', normalizedPreviewEtag);
            }
        }
        if (touchLastUpload && caps.includeLastUploadAt) {
            sets.push('last_upload_at = NOW()');
        }
        sets.push('updated_at = CURRENT_TIMESTAMP');
        params.push(cardId);

        return pool.query(
            `UPDATE cards
             SET ${sets.join(', ')}
             WHERE id = $${params.length}
             RETURNING ${cardColumnsSQL(caps)}`,
            params,
        );
    });

    return mapCardRow(rows[0]);
}

export async function touchCardLastUploadAt(rawPath, deps = {}) {
    const parsed = parseCardPath(rawPath);
    if (!parsed) {
        return null;
    }
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    try {
        await queryFn(
            `UPDATE public.cards
             SET last_upload_at = NOW(), updated_at = CURRENT_TIMESTAMP
             WHERE path = $1`,
            [parsed.path],
        );
        return parsed.path;
    } catch (err) {
        if (isMissingColumnError(err, 'last_upload_at')) {
            await ensureDbSchema().catch(() => {});
            await queryFn(
                `UPDATE public.cards
                 SET last_upload_at = NOW(), updated_at = CURRENT_TIMESTAMP
                 WHERE path = $1`,
                [parsed.path],
            ).catch(() => {});
            return parsed.path;
        }
        throw err;
    }
}
