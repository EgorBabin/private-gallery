import pool from '../db.js';
import { ensureSchema } from './schema.js';
import {
    isValidContentFingerprint,
    sanitizeCameraModel,
} from './contentFingerprint.js';

// Размеры preview (width, height) хранятся в public.media_dimensions по ETag:
// одинаковые байты WebP всегда имеют одинаковые размеры.
// Атрибуты конкретного медиафайла (duration_sec, taken_at, camera_model,
// file_size, content_hash) хранятся в public.media_metadata по уникальному
// preview_key (обновляются при reorder / soft-delete / restore / sweep),
// чтобы два видео с одинаковой чёрной или кастомной обложкой никогда не
// перезаписывали метаданные и хэши друг друга.

const PREVIEW_ROOT = 'preview/';

function ensureTable() {
    return ensureSchema();
}

function normalizeDurationSec(value) {
    if (value === undefined || value === null || value === '') {
        return null;
    }
    const num = Number(value);
    if (!Number.isFinite(num) || num < 0) {
        return null;
    }
    return Math.round(num);
}

function normalizeTakenAt(value) {
    if (!value) {
        return null;
    }
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isFinite(date.getTime())) {
        return null;
    }
    const year = date.getUTCFullYear();
    if (year < 1970 || year > 2100) {
        return null;
    }
    return date.toISOString();
}

function normalizeFileSize(value) {
    if (value === undefined || value === null || value === '') {
        return null;
    }
    const num = Number(value);
    if (!Number.isSafeInteger(num) || num <= 0) {
        return null;
    }
    return num;
}

function normalizeContentHash(value) {
    const clean = String(value || '').trim();
    return isValidContentFingerprint(clean) ? clean : null;
}

function normalizePreviewKey(value) {
    const clean = String(value || '')
        .trim()
        .replace(/^\/+/, '');
    return clean.startsWith(PREVIEW_ROOT) ? clean : null;
}

export function extractFolderPathFromPreviewKey(previewKey) {
    const clean = normalizePreviewKey(previewKey);
    if (!clean) {
        return null;
    }
    const parts = clean.slice(PREVIEW_ROOT.length).split('/').filter(Boolean);
    if (parts.length !== 3) {
        return null;
    }
    return `${parts[0]}/${parts[1].toLowerCase()}`;
}

function mapRichMetaRow(row) {
    return {
        durationSec:
            row.duration_sec !== null && row.duration_sec !== undefined
                ? Number(row.duration_sec)
                : null,
        takenAt: row.taken_at ? new Date(row.taken_at).toISOString() : null,
        cameraModel: row.camera_model || null,
        fileSize:
            row.file_size !== null && row.file_size !== undefined
                ? Number(row.file_size)
                : null,
        contentHash: row.content_hash || null,
    };
}

/**
 * @returns {Promise<Map<string, {
 *   width: number,
 *   height: number,
 *   durationSec: number | null,
 *   takenAt: string | null,
 *   cameraModel: string | null,
 *   fileSize: number | null,
 *   contentHash: string | null
 * }>>}
 */
export async function getDimensionsByEtags(etags, deps = {}) {
    const unique = [...new Set((etags || []).filter(Boolean))];
    const result = new Map();
    if (unique.length === 0) {
        return result;
    }

    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureFn = deps.ensureTable || ensureTable;
    await ensureFn();

    const { rows } = await queryFn(
        `SELECT etag, width, height, duration_sec, taken_at, camera_model, file_size, content_hash
         FROM public.media_dimensions
         WHERE etag = ANY($1)`,
        [unique],
    );
    for (const row of rows || []) {
        result.set(row.etag, {
            width: row.width,
            height: row.height,
            ...mapRichMetaRow(row),
        });
    }
    return result;
}

/**
 * Читает размеры (по ETag) и per-asset метаданные (по preview_key с fallback на legacy media_dimensions)
 * за один параллельный батч-запрос в PostgreSQL без лишних вызовов S3.
 * @param {Array<{key: string, etag?: string|null}>} previewItems
 * @returns {Promise<Map<string, {
 *   width: number|null,
 *   height: number|null,
 *   durationSec: number|null,
 *   takenAt: string|null,
 *   cameraModel: string|null,
 *   fileSize: number|null,
 *   contentHash: string|null
 * }>>}
 */
export async function getMediaMetadataForPreviews(previewItems, deps = {}) {
    const items = Array.isArray(previewItems) ? previewItems : [];
    const result = new Map();
    if (items.length === 0) {
        return result;
    }

    const keys = [
        ...new Set(
            items.map((item) => normalizePreviewKey(item?.key)).filter(Boolean),
        ),
    ];
    const etags = [...new Set(items.map((item) => item?.etag).filter(Boolean))];

    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureFn = deps.ensureTable || ensureTable;
    await ensureFn();

    const [metaRes, dimMap] = await Promise.all([
        keys.length > 0
            ? queryFn(
                  `SELECT preview_key, etag, duration_sec, taken_at, camera_model, file_size, content_hash
                   FROM public.media_metadata
                   WHERE preview_key = ANY($1::text[])`,
                  [keys],
              )
            : Promise.resolve({ rows: [] }),
        getDimensionsByEtags(etags, {
            query: queryFn,
            ensureTable: async () => {},
        }),
    ]);

    const byKey = new Map();
    for (const row of metaRes?.rows || []) {
        if (row?.preview_key) {
            byKey.set(row.preview_key, mapRichMetaRow(row));
        }
    }

    for (const item of items) {
        const key = normalizePreviewKey(item?.key);
        if (!key) {
            continue;
        }
        const dim = item?.etag ? dimMap.get(item.etag) : null;
        const perKey = byKey.get(key) || null;
        if (!dim && !perKey) {
            continue;
        }
        result.set(key, {
            width: dim?.width ?? null,
            height: dim?.height ?? null,
            durationSec: perKey
                ? perKey.durationSec
                : (dim?.durationSec ?? null),
            takenAt: perKey ? perKey.takenAt : (dim?.takenAt ?? null),
            cameraModel: perKey
                ? perKey.cameraModel
                : (dim?.cameraModel ?? null),
            fileSize: perKey ? perKey.fileSize : (dim?.fileSize ?? null),
            contentHash: perKey
                ? perKey.contentHash
                : (dim?.contentHash ?? null),
        });
    }

    return result;
}

export async function saveDimensions(
    etag,
    width,
    height,
    meta = {},
    deps = {},
) {
    const w = Number(width);
    const h = Number(height);
    if (
        !etag ||
        !Number.isInteger(w) ||
        !Number.isInteger(h) ||
        w <= 0 ||
        h <= 0
    ) {
        return;
    }

    const durationSec = normalizeDurationSec(meta?.durationSec);
    const takenAt = normalizeTakenAt(meta?.takenAt);
    const cameraModel = meta?.cameraModel
        ? sanitizeCameraModel(null, meta.cameraModel)
        : null;
    const fileSize = normalizeFileSize(meta?.fileSize);
    const contentHash = normalizeContentHash(meta?.contentHash);
    const previewKey = normalizePreviewKey(meta?.previewKey);
    const explicitCreatedAt =
        meta?.createdAt !== undefined && meta?.createdAt !== null
            ? (() => {
                  const d =
                      meta.createdAt instanceof Date
                          ? meta.createdAt
                          : new Date(meta.createdAt);
                  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
              })()
            : null;
    const folderPath =
        String(meta?.folderPath || '').trim() ||
        extractFolderPathFromPreviewKey(previewKey);

    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureFn = deps.ensureTable || ensureTable;
    await ensureFn();

    if (previewKey && folderPath) {
        // В media_dimensions пишем только общие размеры (width, height) по ETag,
        // а per-asset метаданные (duration_sec, taken_at, camera_model, file_size,
        // content_hash) изолируем по уникальному preview_key в media_metadata.
        await queryFn(
            `INSERT INTO public.media_dimensions (etag, width, height)
             VALUES ($1, $2, $3)
             ON CONFLICT (etag) DO UPDATE SET
                 width = EXCLUDED.width,
                 height = EXCLUDED.height`,
            [etag, w, h],
        );
        if (explicitCreatedAt) {
            await queryFn(
                `INSERT INTO public.media_metadata (
                     preview_key, folder_path, etag, duration_sec, taken_at, camera_model, file_size, content_hash, created_at
                 )
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                 ON CONFLICT (preview_key) DO UPDATE SET
                     folder_path = EXCLUDED.folder_path,
                     etag = COALESCE(EXCLUDED.etag, public.media_metadata.etag),
                     duration_sec = CASE
                         WHEN public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.duration_sec
                         ELSE COALESCE(EXCLUDED.duration_sec, public.media_metadata.duration_sec)
                     END,
                     taken_at = CASE
                         WHEN public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.taken_at
                         ELSE COALESCE(EXCLUDED.taken_at, public.media_metadata.taken_at)
                     END,
                     camera_model = CASE
                         WHEN public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.camera_model
                         ELSE COALESCE(EXCLUDED.camera_model, public.media_metadata.camera_model)
                     END,
                     file_size = CASE
                         WHEN public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.file_size
                         ELSE COALESCE(EXCLUDED.file_size, public.media_metadata.file_size)
                     END,
                     content_hash = CASE
                         WHEN public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.content_hash
                         ELSE COALESCE(EXCLUDED.content_hash, public.media_metadata.content_hash)
                     END`,
                [
                    previewKey,
                    folderPath,
                    etag,
                    durationSec,
                    takenAt,
                    cameraModel,
                    fileSize,
                    contentHash,
                    explicitCreatedAt,
                ],
            );
        } else {
            await queryFn(
                `INSERT INTO public.media_metadata (
                     preview_key, folder_path, etag, duration_sec, taken_at, camera_model, file_size, content_hash
                 )
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                 ON CONFLICT (preview_key) DO UPDATE SET
                     folder_path = EXCLUDED.folder_path,
                     etag = COALESCE(EXCLUDED.etag, public.media_metadata.etag),
                     duration_sec = CASE
                         WHEN public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.duration_sec
                         ELSE COALESCE(EXCLUDED.duration_sec, public.media_metadata.duration_sec)
                     END,
                     taken_at = CASE
                         WHEN public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.taken_at
                         ELSE COALESCE(EXCLUDED.taken_at, public.media_metadata.taken_at)
                     END,
                     camera_model = CASE
                         WHEN public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.camera_model
                         ELSE COALESCE(EXCLUDED.camera_model, public.media_metadata.camera_model)
                     END,
                     file_size = CASE
                         WHEN public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.file_size
                         ELSE COALESCE(EXCLUDED.file_size, public.media_metadata.file_size)
                     END,
                     content_hash = CASE
                         WHEN public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.content_hash
                         ELSE COALESCE(EXCLUDED.content_hash, public.media_metadata.content_hash)
                     END,
                     created_at = CASE
                         WHEN public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN CURRENT_TIMESTAMP
                         ELSE public.media_metadata.created_at
                     END`,
                [
                    previewKey,
                    folderPath,
                    etag,
                    durationSec,
                    takenAt,
                    cameraModel,
                    fileSize,
                    contentHash,
                ],
            );
        }
        return;
    }

    // Обратная совместимость для вызовов без previewKey
    await queryFn(
        `INSERT INTO public.media_dimensions (
             etag, width, height, duration_sec, taken_at, camera_model, file_size, content_hash
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (etag) DO UPDATE SET
             width = EXCLUDED.width,
             height = EXCLUDED.height,
             duration_sec = COALESCE(EXCLUDED.duration_sec, public.media_dimensions.duration_sec),
             taken_at = COALESCE(EXCLUDED.taken_at, public.media_dimensions.taken_at),
             camera_model = COALESCE(EXCLUDED.camera_model, public.media_dimensions.camera_model),
             file_size = COALESCE(EXCLUDED.file_size, public.media_dimensions.file_size),
             content_hash = COALESCE(EXCLUDED.content_hash, public.media_dimensions.content_hash)`,
        [etag, w, h, durationSec, takenAt, cameraModel, fileSize, contentHash],
    );
}

/**
 * Атомарно переименовывает строки в public.media_metadata после reorder / soft-delete / restore.
 * Безопасно поддерживает циклические перестановки и swap (1.webp <-> 2.webp) внутри одной транзакции.
 * @param {Array<{sourceKey: string, targetKey: string}>} moves
 */
export async function renameMediaMetadataKeys(moves, deps = {}) {
    const previewMoves = [];
    for (const move of moves || []) {
        const src = normalizePreviewKey(move?.sourceKey);
        const dst = normalizePreviewKey(move?.targetKey);
        if (src && dst && src !== dst) {
            previewMoves.push({ sourceKey: src, targetKey: dst });
        }
    }
    if (previewMoves.length === 0) {
        return 0;
    }

    const ensureFn = deps.ensureTable || ensureTable;
    await ensureFn();

    const runInClient = async (client) => {
        const sourceKeys = [...new Set(previewMoves.map((m) => m.sourceKey))];
        const allInvolvedKeys = [
            ...new Set([
                ...sourceKeys,
                ...previewMoves.map((m) => m.targetKey),
            ]),
        ];
        const { rows } = await client.query(
            `SELECT preview_key, folder_path, etag, duration_sec, taken_at, camera_model, file_size, content_hash, created_at
             FROM public.media_metadata
             WHERE preview_key = ANY($1::text[])`,
            [sourceKeys],
        );

        // Всегда очищаем все задействованные sourceKeys + targetKeys, чтобы legacy-файл
        // без строки в media_metadata никогда не унаследовал чужую устаревшую строку на targetKey.
        await client.query(
            `DELETE FROM public.media_metadata WHERE preview_key = ANY($1::text[])`,
            [allInvolvedKeys],
        );

        if (!rows || rows.length === 0) {
            return 0;
        }

        const rowBySource = new Map(rows.map((r) => [r.preview_key, r]));

        let updated = 0;
        for (const move of previewMoves) {
            const row = rowBySource.get(move.sourceKey);
            if (!row) {
                continue;
            }
            const nextFolder =
                extractFolderPathFromPreviewKey(move.targetKey) ||
                row.folder_path;
            const preservedCreatedAt = row.created_at
                ? new Date(row.created_at).toISOString()
                : new Date(0).toISOString();
            await client.query(
                `INSERT INTO public.media_metadata (
                     preview_key, folder_path, etag, duration_sec, taken_at, camera_model, file_size, content_hash, created_at
                 )
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                 ON CONFLICT (preview_key) DO UPDATE SET
                     folder_path = EXCLUDED.folder_path,
                     etag = EXCLUDED.etag,
                     duration_sec = EXCLUDED.duration_sec,
                     taken_at = EXCLUDED.taken_at,
                     camera_model = EXCLUDED.camera_model,
                     file_size = EXCLUDED.file_size,
                     content_hash = EXCLUDED.content_hash,
                     created_at = EXCLUDED.created_at`,
                [
                    move.targetKey,
                    nextFolder,
                    row.etag,
                    row.duration_sec,
                    row.taken_at,
                    row.camera_model,
                    row.file_size,
                    row.content_hash,
                    preservedCreatedAt,
                ],
            );
            updated += 1;
        }
        return updated;
    };

    if (deps.client) {
        return runInClient(deps.client);
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const updated = await runInClient(client);
        await client.query('COMMIT');
        return updated;
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

export async function deleteMediaMetadataKeys(previewKeys, deps = {}) {
    const keys = [
        ...new Set(
            (previewKeys || []).map(normalizePreviewKey).filter(Boolean),
        ),
    ];
    if (keys.length === 0) {
        return 0;
    }
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureFn = deps.ensureTable || ensureTable;
    await ensureFn();
    const { rowCount } = await queryFn(
        `DELETE FROM public.media_metadata WHERE preview_key = ANY($1::text[])`,
        [keys],
    );
    return Number(rowCount) || 0;
}

/**
 * Ищет среди переданных content_hash совпадения по активным элементам папки
 * (сначала по изолированной таблице public.media_metadata по folder_path + preview_key,
 * с безопасным fallback на legacy-строки public.media_dimensions по activeEtags).
 */
export async function findMatchingContentHashes(
    fingerprints,
    activeEtags,
    deps = {},
) {
    const uniqueHashes = [
        ...new Set((fingerprints || []).filter(isValidContentFingerprint)),
    ];
    const activeEtagSet =
        activeEtags instanceof Set
            ? activeEtags
            : new Set((activeEtags || []).filter(Boolean));
    const activeKeySet =
        deps.activePreviewKeys instanceof Set
            ? deps.activePreviewKeys
            : new Set(
                  (deps.activePreviewKeys || [])
                      .map(normalizePreviewKey)
                      .filter(Boolean),
              );
    const folderPath = String(deps.folderPath || '').trim() || null;

    if (
        uniqueHashes.length === 0 ||
        (activeEtagSet.size === 0 && activeKeySet.size === 0)
    ) {
        return [];
    }

    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureFn = deps.ensureTable || ensureTable;
    await ensureFn();

    const matched = new Set();

    if (folderPath && activeKeySet.size > 0) {
        const metaRes = await queryFn(
            `SELECT preview_key, content_hash
             FROM public.media_metadata
             WHERE folder_path = $1
               AND content_hash = ANY($2::text[])`,
            [folderPath, uniqueHashes],
        );
        for (const row of metaRes?.rows || []) {
            if (
                row?.preview_key &&
                row?.content_hash &&
                activeKeySet.has(row.preview_key)
            ) {
                matched.add(row.content_hash);
            }
        }
    }

    const remaining = uniqueHashes.filter((fp) => !matched.has(fp));
    if (remaining.length > 0 && activeEtagSet.size > 0) {
        const dimRes = await queryFn(
            `SELECT etag, content_hash
             FROM public.media_dimensions
             WHERE content_hash = ANY($1::text[])`,
            [remaining],
        );
        for (const row of dimRes?.rows || []) {
            if (row?.etag && row?.content_hash && activeEtagSet.has(row.etag)) {
                matched.add(row.content_hash);
            }
        }
    }

    return uniqueHashes.filter((fp) => matched.has(fp));
}
