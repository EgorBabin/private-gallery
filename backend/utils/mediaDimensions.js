import path from 'path';
import pool from '../db.js';
import { ensureSchema } from './schema.js';
import {
    isValidContentFingerprint,
    sanitizeCameraModel,
} from './contentFingerprint.js';
import { parseSoftDeleteBase } from './deletionMarker.js';

// Размеры preview (width, height) хранятся в public.media_dimensions по ETag:
// одинаковые байты WebP всегда имеют одинаковые размеры.
// Атрибуты конкретного медиафайла (duration_sec, taken_at, camera_model,
// file_size, content_hash, uploader_user_id) хранятся в public.media_metadata по уникальному
// preview_key (обновляются при reorder / soft-delete / restore / sweep),
// чтобы два видео с одинаковой чёрной или кастомной обложкой никогда не
// перезаписывали метаданные и хэши друг друга.

const PREVIEW_ROOT = 'preview/';
const EPOCH_UPLOADED_AT_CUTOFF_MS = Date.UTC(1970, 0, 2);
export const MAX_MEDIA_CAPTION_LEN = 300;
const LEGACY_EPOCH_ISO = '1970-01-01T00:00:00Z';

const INLINE_VIEWABLE_IMAGE_EXTS = new Set([
    '.jpg',
    '.jpeg',
    '.png',
    '.webp',
    '.avif',
    '.gif',
]);

const ORIGINAL_FORMAT_LABELS = {
    '.jpg': 'JPEG',
    '.jpeg': 'JPEG',
    '.png': 'PNG',
    '.webp': 'WebP',
    '.avif': 'AVIF',
    '.gif': 'GIF',
    '.heic': 'HEIC',
    '.heif': 'HEIF',
    '.hif': 'HEIF',
    '.tif': 'TIFF',
    '.tiff': 'TIFF',
    '.dng': 'DNG',
    '.cr2': 'CR2',
    '.cr3': 'CR3',
    '.crw': 'CRW',
    '.nef': 'NEF',
    '.nrw': 'NRW',
    '.arw': 'ARW',
    '.srf': 'SRF',
    '.sr2': 'SR2',
    '.orf': 'ORF',
    '.rw2': 'RW2',
    '.raf': 'RAF',
    '.pef': 'PEF',
    '.srw': 'SRW',
    '.3fr': '3FR',
    '.iiq': 'IIQ',
    '.erf': 'ERF',
    '.kdc': 'KDC',
    '.dcr': 'DCR',
    '.mos': 'MOS',
    '.rwl': 'RWL',
    '.mrw': 'MRW',
    '.x3f': 'X3F',
    '.raw': 'RAW',
    '.mp4': 'MP4',
    '.mov': 'MOV',
    '.m4v': 'M4V',
    '.webm': 'WebM',
    '.mkv': 'MKV',
    '.3gp': '3GP',
};

export function formatOriginalFormat(originalKey) {
    if (!originalKey || typeof originalKey !== 'string') {
        return null;
    }
    const ext = path.posix.extname(originalKey.trim()).toLowerCase();
    if (!ext) {
        return null;
    }
    return ORIGINAL_FORMAT_LABELS[ext] || ext.slice(1).toUpperCase();
}

export function isInlineViewableImageKey(originalKey) {
    if (!originalKey || typeof originalKey !== 'string') {
        return false;
    }
    const ext = path.posix.extname(originalKey.trim()).toLowerCase();
    return INLINE_VIEWABLE_IMAGE_EXTS.has(ext);
}

export function normalizeUploadedAt(value) {
    if (!value) {
        return null;
    }
    const date = value instanceof Date ? value : new Date(value);
    const ts = date.getTime();
    if (!Number.isFinite(ts) || ts <= EPOCH_UPLOADED_AT_CUTOFF_MS) {
        return null;
    }
    return date.toISOString();
}

function normalizeUploaderUserId(value) {
    if (value === undefined || value === null || value === '') {
        return null;
    }
    const parsed =
        typeof value === 'number'
            ? value
            : typeof value === 'string' && /^\d+$/.test(value.trim())
              ? Number(value.trim())
              : NaN;
    return Number.isInteger(parsed) && parsed > 0 && parsed <= 2147483647
        ? parsed
        : null;
}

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

function parseStrictCoordValue(raw) {
    if (typeof raw === 'number') {
        return Number.isFinite(raw) ? raw : NaN;
    }
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) {
            return NaN;
        }
        const parsed = Number(trimmed);
        return Number.isFinite(parsed) ? parsed : NaN;
    }
    return NaN;
}

export function normalizeMediaCoordinates(rawLat, rawLon) {
    const lat = parseStrictCoordValue(rawLat);
    const lon = parseStrictCoordValue(rawLon);
    if (
        !Number.isFinite(lat) ||
        !Number.isFinite(lon) ||
        lat < -90 ||
        lat > 90 ||
        lon < -180 ||
        lon > 180
    ) {
        return { latitude: null, longitude: null };
    }
    if (Math.abs(lat) < 1e-6 && Math.abs(lon) < 1e-6) {
        return { latitude: null, longitude: null };
    }
    const roundedLat = Math.round(lat * 1e6) / 1e6;
    const roundedLon = Math.round(lon * 1e6) / 1e6;
    return {
        latitude: Object.is(roundedLat, -0) ? 0 : roundedLat,
        longitude: Object.is(roundedLon, -0) ? 0 : roundedLon,
    };
}

/**
 * Конвертирует десятичные координаты (lat, lon) в DMS-рациональные строки
 * для sharp `.withExif({ IFD3: ... })` при сохранении GPS в производных WebP.
 */
export function buildGpsIfd3Exif(latitude, longitude) {
    const coords = normalizeMediaCoordinates(latitude, longitude);
    if (coords.latitude === null || coords.longitude === null) {
        return null;
    }
    const toDmsRational = (val) => {
        const abs = Math.abs(val);
        let deg = Math.floor(abs);
        const minFloat = (abs - deg) * 60;
        let min = Math.floor(minFloat);
        let secTenThousandths = Math.round((minFloat - min) * 60 * 10000);
        if (secTenThousandths >= 600000) {
            secTenThousandths = 0;
            min += 1;
        }
        if (min >= 60) {
            min = 0;
            deg += 1;
        }
        return `${deg}/1 ${min}/1 ${secTenThousandths}/10000`;
    };
    return {
        GPSLatitudeRef: coords.latitude >= 0 ? 'N' : 'S',
        GPSLatitude: toDmsRational(coords.latitude),
        GPSLongitudeRef: coords.longitude >= 0 ? 'E' : 'W',
        GPSLongitude: toDmsRational(coords.longitude),
    };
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

function isBidiFormatCode(code) {
    return (
        code === 0x200e ||
        code === 0x200f ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069)
    );
}

export function sanitizeMediaCaption(raw) {
    if (raw === null || raw === undefined) {
        return { ok: true, value: null };
    }
    if (typeof raw !== 'string') {
        return { ok: false, error: 'Подпись должна быть строкой' };
    }
    let cleaned = '';
    for (let i = 0; i < raw.length; i += 1) {
        const code = raw.charCodeAt(i);
        if (isBidiFormatCode(code)) {
            continue;
        }
        if (code === 0x09 || code === 0x0a || code === 0x0d) {
            cleaned += ' ';
        } else if (
            code >= 0x20 &&
            code !== 0x7f &&
            (code < 0x80 || code > 0x9f)
        ) {
            cleaned += raw[i];
        }
    }
    const trimmed = cleaned.replace(/\s+/g, ' ').trim();
    if (!trimmed) {
        return { ok: true, value: null };
    }
    if ([...trimmed].length > MAX_MEDIA_CAPTION_LEN) {
        return {
            ok: false,
            error: `Подпись не может быть длиннее ${MAX_MEDIA_CAPTION_LEN} символов`,
        };
    }
    return { ok: true, value: trimmed };
}

function isSoftDeletedPreviewKey(previewKey) {
    const clean = normalizePreviewKey(previewKey);
    if (!clean) {
        return true;
    }
    const fileName = path.posix.basename(clean);
    const ext = path.posix.extname(fileName);
    const base = ext ? fileName.slice(0, -ext.length) : fileName;
    return !base || Boolean(parseSoftDeleteBase(base));
}

function mapRichMetaRow(
    row,
    {
        includeUploader = true,
        includeLocation = true,
        includeCaption = includeUploader,
        includeViews = includeUploader,
    } = {},
) {
    const base = {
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
        uploadedAt: normalizeUploadedAt(row.created_at),
    };
    if (includeUploader) {
        base.uploaderUserId = normalizeUploaderUserId(row.uploader_user_id);
        base.uploaderName =
            typeof row.uploader_name === 'string' && row.uploader_name.trim()
                ? row.uploader_name.trim()
                : null;
    }
    if (includeLocation) {
        const coords = normalizeMediaCoordinates(row.latitude, row.longitude);
        base.latitude = coords.latitude;
        base.longitude = coords.longitude;
    }
    if (includeViews) {
        base.viewsCount = Math.max(0, Number(row.views_count) || 0);
    }
    if (includeCaption) {
        base.caption =
            typeof row.caption === 'string' && row.caption.trim()
                ? row.caption
                : null;
        if (includeUploader) {
            base.captionUpdatedBy =
                base.caption &&
                typeof row.caption_updated_by === 'string' &&
                row.caption_updated_by.trim()
                    ? row.caption_updated_by.trim()
                    : null;
        }
    }
    return base;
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

    const includeUploader = deps.includeUploader !== false;
    const includeLocation = deps.includeLocation !== false;
    const includeCaption =
        deps.includeCaption !== undefined
            ? Boolean(deps.includeCaption)
            : includeUploader;
    const includeViews =
        deps.includeViews !== undefined
            ? Boolean(deps.includeViews)
            : includeUploader;
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureFn = deps.ensureTable || ensureTable;
    await ensureFn();

    const extraCols = [];
    if (includeLocation) {
        extraCols.push(
            'public.media_metadata.latitude',
            'public.media_metadata.longitude',
        );
    }
    if (includeViews) {
        extraCols.push('public.media_metadata.views_count');
    }
    if (includeCaption) {
        extraCols.push('public.media_metadata.caption');
        if (includeUploader) {
            extraCols.push('public.media_metadata.caption_updated_by');
        }
    }
    const extraColsSql =
        extraCols.length > 0 ? `, ${extraCols.join(', ')}` : '';
    const simpleExtraCols = [];
    if (includeLocation) {
        simpleExtraCols.push('latitude', 'longitude');
    }
    if (includeViews) {
        simpleExtraCols.push('views_count');
    }
    if (includeCaption) {
        simpleExtraCols.push('caption');
    }
    const simpleExtraColsSql =
        simpleExtraCols.length > 0 ? `, ${simpleExtraCols.join(', ')}` : '';

    const metaQuerySql = includeUploader
        ? `SELECT preview_key, etag, duration_sec, taken_at, camera_model, file_size, content_hash,
                  public.media_metadata.created_at, public.media_metadata.uploader_user_id,
                  u.username AS uploader_name${extraColsSql}
           FROM public.media_metadata
           LEFT JOIN public.users u ON u.id = public.media_metadata.uploader_user_id
           WHERE preview_key = ANY($1::text[])`
        : `SELECT preview_key, etag, duration_sec, taken_at, camera_model, file_size, content_hash,
                  created_at${simpleExtraColsSql}
           FROM public.media_metadata
           WHERE preview_key = ANY($1::text[])`;

    const [metaRes, dimMap] = await Promise.all([
        keys.length > 0
            ? queryFn(metaQuerySql, [keys])
            : Promise.resolve({ rows: [] }),
        getDimensionsByEtags(etags, {
            query: queryFn,
            ensureTable: async () => {},
        }),
    ]);

    const byKey = new Map();
    for (const row of metaRes?.rows || []) {
        if (row?.preview_key) {
            byKey.set(
                row.preview_key,
                mapRichMetaRow(row, {
                    includeUploader,
                    includeLocation,
                    includeCaption,
                    includeViews,
                }),
            );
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
            uploadedAt: perKey ? perKey.uploadedAt : null,
            ...(includeUploader
                ? {
                      uploaderUserId: perKey ? perKey.uploaderUserId : null,
                      uploaderName: perKey ? perKey.uploaderName : null,
                  }
                : {}),
            ...(includeLocation
                ? {
                      latitude: perKey ? perKey.latitude : null,
                      longitude: perKey ? perKey.longitude : null,
                  }
                : {}),
            ...(includeViews
                ? {
                      viewsCount: perKey ? perKey.viewsCount : 0,
                  }
                : {}),
            ...(includeCaption
                ? {
                      caption: perKey ? perKey.caption : null,
                      ...(includeUploader
                          ? {
                                captionUpdatedBy: perKey
                                    ? perKey.captionUpdatedBy
                                    : null,
                            }
                          : {}),
                  }
                : {}),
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
    const uploaderUserId = normalizeUploaderUserId(meta?.uploaderUserId);
    const { latitude, longitude } = normalizeMediaCoordinates(
        meta?.latitude,
        meta?.longitude,
    );
    const metadataScannedEtag = normalizeOptionalEtag(
        meta?.metadataScannedEtag,
    );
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
        // content_hash, uploader_user_id) изолируем по уникальному preview_key в media_metadata.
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
                     preview_key, folder_path, etag, duration_sec, taken_at, camera_model, file_size, content_hash, created_at, uploader_user_id, latitude, longitude, metadata_scanned_etag
                 )
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
                 ON CONFLICT (preview_key) DO UPDATE SET
                     folder_path = EXCLUDED.folder_path,
                     etag = COALESCE(EXCLUDED.etag, public.media_metadata.etag),
                     duration_sec = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.duration_sec
                         ELSE COALESCE(EXCLUDED.duration_sec, public.media_metadata.duration_sec)
                     END,
                     taken_at = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.taken_at
                         ELSE COALESCE(EXCLUDED.taken_at, public.media_metadata.taken_at)
                     END,
                     camera_model = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.camera_model
                         ELSE COALESCE(EXCLUDED.camera_model, public.media_metadata.camera_model)
                     END,
                     file_size = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.file_size
                         ELSE COALESCE(EXCLUDED.file_size, public.media_metadata.file_size)
                     END,
                     content_hash = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.content_hash
                         ELSE COALESCE(EXCLUDED.content_hash, public.media_metadata.content_hash)
                     END,
                     uploader_user_id = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.uploader_user_id
                         ELSE COALESCE(EXCLUDED.uploader_user_id, public.media_metadata.uploader_user_id)
                     END,
                     latitude = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.latitude
                         WHEN public.media_metadata.location_cleared = true THEN NULL
                         WHEN EXCLUDED.latitude IS NOT NULL AND EXCLUDED.longitude IS NOT NULL THEN EXCLUDED.latitude
                         ELSE public.media_metadata.latitude
                     END,
                     longitude = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.longitude
                         WHEN public.media_metadata.location_cleared = true THEN NULL
                         WHEN EXCLUDED.latitude IS NOT NULL AND EXCLUDED.longitude IS NOT NULL THEN EXCLUDED.longitude
                         ELSE public.media_metadata.longitude
                     END,
                     views_count = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN 0
                         ELSE public.media_metadata.views_count
                     END,
                     caption = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN NULL
                         ELSE public.media_metadata.caption
                     END,
                     caption_updated_by = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN NULL
                         ELSE public.media_metadata.caption_updated_by
                     END,
                     metadata_scanned_etag = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.metadata_scanned_etag
                         ELSE COALESCE(EXCLUDED.metadata_scanned_etag, public.media_metadata.metadata_scanned_etag)
                     END,
                     location_cleared = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN false
                         ELSE public.media_metadata.location_cleared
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
                    uploaderUserId,
                    latitude,
                    longitude,
                    metadataScannedEtag,
                ],
            );
        } else {
            await queryFn(
                `INSERT INTO public.media_metadata (
                     preview_key, folder_path, etag, duration_sec, taken_at, camera_model, file_size, content_hash, uploader_user_id, latitude, longitude, metadata_scanned_etag
                 )
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
                 ON CONFLICT (preview_key) DO UPDATE SET
                     folder_path = EXCLUDED.folder_path,
                     etag = COALESCE(EXCLUDED.etag, public.media_metadata.etag),
                     duration_sec = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.duration_sec
                         ELSE COALESCE(EXCLUDED.duration_sec, public.media_metadata.duration_sec)
                     END,
                     taken_at = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.taken_at
                         ELSE COALESCE(EXCLUDED.taken_at, public.media_metadata.taken_at)
                     END,
                     camera_model = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.camera_model
                         ELSE COALESCE(EXCLUDED.camera_model, public.media_metadata.camera_model)
                     END,
                     file_size = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.file_size
                         ELSE COALESCE(EXCLUDED.file_size, public.media_metadata.file_size)
                     END,
                     content_hash = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.content_hash
                         ELSE COALESCE(EXCLUDED.content_hash, public.media_metadata.content_hash)
                     END,
                     uploader_user_id = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.uploader_user_id
                         ELSE COALESCE(EXCLUDED.uploader_user_id, public.media_metadata.uploader_user_id)
                     END,
                     latitude = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.latitude
                         WHEN public.media_metadata.location_cleared = true THEN NULL
                         WHEN EXCLUDED.latitude IS NOT NULL AND EXCLUDED.longitude IS NOT NULL THEN EXCLUDED.latitude
                         ELSE public.media_metadata.latitude
                     END,
                     longitude = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.longitude
                         WHEN public.media_metadata.location_cleared = true THEN NULL
                         WHEN EXCLUDED.latitude IS NOT NULL AND EXCLUDED.longitude IS NOT NULL THEN EXCLUDED.longitude
                         ELSE public.media_metadata.longitude
                     END,
                     views_count = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN 0
                         ELSE public.media_metadata.views_count
                     END,
                     caption = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN NULL
                         ELSE public.media_metadata.caption
                     END,
                     caption_updated_by = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN NULL
                         ELSE public.media_metadata.caption_updated_by
                     END,
                     metadata_scanned_etag = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN EXCLUDED.metadata_scanned_etag
                         ELSE COALESCE(EXCLUDED.metadata_scanned_etag, public.media_metadata.metadata_scanned_etag)
                     END,
                     location_cleared = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN false
                         ELSE public.media_metadata.location_cleared
                     END,
                     created_at = CASE
                         WHEN public.media_metadata.etag IS NOT NULL AND public.media_metadata.etag IS DISTINCT FROM EXCLUDED.etag THEN CURRENT_TIMESTAMP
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
                    uploaderUserId,
                    latitude,
                    longitude,
                    metadataScannedEtag,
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

export const saveMediaMetadata = saveDimensions;

/**
 * Атомарно переименовывает строки в public.media_metadata после reorder / soft-delete / restore.
 * Безопасно поддерживает циклические перестановки и swap (1.webp <-> 2.webp) внутри одной транзакции.
 * Принимает опциональный внешний PG `deps.client` для участия в общей транзакции без вложенного соединения.
 * Никогда не удаляет существующую строку на `targetKey`, если для `sourceKey` нет строки в `media_metadata`
 * и ни один другой move с существующей строкой не нацелен на этот `targetKey` (идемпотентность при ретраях).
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

    const ensureFn =
        deps.ensureTable || (deps.client ? async () => {} : ensureTable);
    await ensureFn();

    const runInClient = async (client) => {
        const sourceKeys = [...new Set(previewMoves.map((m) => m.sourceKey))];
        const { rows } = await client.query(
            `SELECT preview_key, folder_path, etag, duration_sec, taken_at, camera_model, file_size, content_hash, created_at, uploader_user_id, latitude, longitude, views_count, caption, caption_updated_by, metadata_scanned_etag, location_cleared
             FROM public.media_metadata
             WHERE preview_key = ANY($1::text[])`,
            [sourceKeys],
        );

        if (!rows || rows.length === 0) {
            return 0;
        }

        const rowBySource = new Map(rows.map((r) => [r.preview_key, r]));
        const keysToDeleteSet = new Set();
        for (const move of previewMoves) {
            if (!rowBySource.has(move.sourceKey)) {
                continue;
            }
            // Удаляем ТОЛЬКО реально освобождаемые sourceKey и заменяемые ими targetKey:
            // если sourceKey уже пуст (например при ретрае), существующая строка на targetKey сохраняется.
            keysToDeleteSet.add(move.sourceKey);
            keysToDeleteSet.add(move.targetKey);
        }

        const keysToDelete = [...keysToDeleteSet];
        if (keysToDelete.length === 0) {
            return 0;
        }

        await client.query(
            `DELETE FROM public.media_metadata WHERE preview_key = ANY($1::text[])`,
            [keysToDelete],
        );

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
            const preservedUploaderId = normalizeUploaderUserId(
                row.uploader_user_id,
            );
            const preservedCoords = normalizeMediaCoordinates(
                row.latitude,
                row.longitude,
            );
            const preservedViewsCount = Math.max(
                0,
                Number(row.views_count) || 0,
            );
            const preservedCaption =
                typeof row.caption === 'string' && row.caption.trim()
                    ? row.caption
                    : null;
            const preservedCaptionUpdatedBy =
                preservedCaption &&
                typeof row.caption_updated_by === 'string' &&
                row.caption_updated_by.trim()
                    ? row.caption_updated_by.trim()
                    : null;
            const preservedScannedEtag = normalizeOptionalEtag(
                row.metadata_scanned_etag,
            );
            const preservedLocationCleared = Boolean(row.location_cleared);
            await client.query(
                `INSERT INTO public.media_metadata (
                     preview_key, folder_path, etag, duration_sec, taken_at, camera_model, file_size, content_hash, created_at, uploader_user_id, latitude, longitude, views_count, caption, caption_updated_by, metadata_scanned_etag, location_cleared
                 )
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
                 ON CONFLICT (preview_key) DO UPDATE SET
                     folder_path = EXCLUDED.folder_path,
                     etag = EXCLUDED.etag,
                     duration_sec = EXCLUDED.duration_sec,
                     taken_at = EXCLUDED.taken_at,
                     camera_model = EXCLUDED.camera_model,
                     file_size = EXCLUDED.file_size,
                     content_hash = EXCLUDED.content_hash,
                     created_at = EXCLUDED.created_at,
                     uploader_user_id = EXCLUDED.uploader_user_id,
                     latitude = EXCLUDED.latitude,
                     longitude = EXCLUDED.longitude,
                     views_count = EXCLUDED.views_count,
                     caption = EXCLUDED.caption,
                     caption_updated_by = EXCLUDED.caption_updated_by,
                     metadata_scanned_etag = EXCLUDED.metadata_scanned_etag,
                     location_cleared = EXCLUDED.location_cleared`,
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
                    preservedUploaderId,
                    preservedCoords.latitude,
                    preservedCoords.longitude,
                    preservedViewsCount,
                    preservedCaption,
                    preservedCaptionUpdatedBy,
                    preservedScannedEtag,
                    preservedLocationCleared,
                ],
            );
            updated += 1;
        }
        return updated;
    };

    if (deps.client) {
        return runInClient(deps.client);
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
 * Удаляет старые записи идемпотентности из public.applied_rename_jobs старше retentionDays дней.
 */
export async function pruneAppliedRenameJobs(retentionDays = 30, deps = {}) {
    const days =
        Number.isInteger(Number(retentionDays)) && Number(retentionDays) > 0
            ? Number(retentionDays)
            : 30;
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureTable;
    try {
        await ensureDbSchema();
        const { rowCount } = await queryFn(
            `DELETE FROM public.applied_rename_jobs
             WHERE applied_at < CURRENT_TIMESTAMP - make_interval(days => $1)`,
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

export async function clearMediaLocation(previewKey, opts = {}) {
    const key = normalizePreviewKey(previewKey);
    if (!key) {
        return { ok: false, key: null, updated: false };
    }
    const queryFn = opts.client
        ? (sql, params) => opts.client.query(sql, params)
        : opts.query || ((sql, params) => pool.query(sql, params));
    const ensureFn =
        opts.ensureTable || (opts.client ? async () => {} : ensureTable);
    await ensureFn();

    const rawFolderPath = String(opts.folderPath || '')
        .trim()
        .toLowerCase();
    if (rawFolderPath) {
        const etag = normalizeOptionalEtag(opts.etag);
        const { rowCount } = await queryFn(
            `INSERT INTO public.media_metadata (
                 preview_key, folder_path, etag, latitude, longitude, location_cleared, created_at
             )
             VALUES ($1, $2, $3, NULL, NULL, true, $4)
             ON CONFLICT (preview_key) DO UPDATE SET
                 etag = COALESCE(public.media_metadata.etag, EXCLUDED.etag),
                 latitude = NULL,
                 longitude = NULL,
                 location_cleared = true`,
            [key, rawFolderPath, etag, LEGACY_EPOCH_ISO],
        );
        return {
            ok: true,
            key,
            updated: (Number(rowCount) || 0) > 0,
        };
    }

    const { rowCount } = await queryFn(
        `UPDATE public.media_metadata
         SET latitude = NULL, longitude = NULL, location_cleared = true
         WHERE preview_key = $1`,
        [key],
    );
    return {
        ok: true,
        key,
        updated: (Number(rowCount) || 0) > 0,
    };
}

function createBatchLocationError(message, status = 400) {
    const err = new Error(message);
    err.status = status;
    err.httpStatus = status;
    return err;
}

/**
 * Пакетно устанавливает или очищает координаты GPS для выбранных элементов альбома
 * одним SQL-запросом через unnest(...) UPSERT.
 * Для legacy-файлов вставляет created_at = '1970-01-01T00:00:00Z' (без ложных «+N новых»);
 * для существующих строк сохраняет created_at, views_count, caption, taken_at,
 * camera_model, uploader_user_id и metadata_scanned_etag.
 */
export async function batchSetMediaLocation(
    { folderPath, entries, latitude, longitude } = {},
    deps = {},
) {
    const cleanFolderPath = String(folderPath || '')
        .trim()
        .toLowerCase();
    if (!cleanFolderPath) {
        throw createBatchLocationError('folderPath is required', 400);
    }

    const isClear = latitude === null && longitude === null;
    let targetLat = null;
    let targetLon = null;
    let locationCleared = true;

    if (!isClear) {
        if (typeof latitude !== 'number' || typeof longitude !== 'number') {
            throw createBatchLocationError(
                'Некорректные координаты: ожидаются числа или null',
                400,
            );
        }
        const normalized = normalizeMediaCoordinates(latitude, longitude);
        if (normalized.latitude === null || normalized.longitude === null) {
            throw createBatchLocationError(
                'Некорректные координаты (вне диапазона или Null Island)',
                400,
            );
        }
        targetLat = normalized.latitude;
        targetLon = normalized.longitude;
        locationCleared = false;
    }

    const deduped = new Map();
    for (const rawEntry of Array.isArray(entries) ? entries : []) {
        const rawKey =
            typeof rawEntry === 'string'
                ? rawEntry
                : (rawEntry?.previewKey ?? rawEntry?.key);
        const key = normalizePreviewKey(rawKey);
        if (!key || isSoftDeletedPreviewKey(key)) {
            continue;
        }
        const keyFolder = extractFolderPathFromPreviewKey(key);
        if (keyFolder !== cleanFolderPath) {
            continue;
        }
        const etag =
            typeof rawEntry === 'object' && rawEntry !== null
                ? normalizeOptionalEtag(rawEntry.etag)
                : null;
        if (!deduped.has(key) || (etag && !deduped.get(key))) {
            deduped.set(key, etag);
        }
    }

    if (deduped.size === 0) {
        return { updatedCount: 0 };
    }

    const previewKeys = [];
    const etags = [];
    for (const [key, etag] of deduped.entries()) {
        previewKeys.push(key);
        etags.push(etag || '');
    }

    const queryFn = deps.client
        ? (sql, params) => deps.client.query(sql, params)
        : deps.query || ((sql, params) => pool.query(sql, params));
    const ensureFn =
        deps.ensureTable || (deps.client ? async () => {} : ensureTable);
    await ensureFn();

    const { rowCount } = await queryFn(
        `INSERT INTO public.media_metadata (
             preview_key,
             folder_path,
             etag,
             latitude,
             longitude,
             location_cleared,
             created_at
         )
         SELECT
             u.preview_key,
             $1::text,
             NULLIF(u.etag, ''),
             $2::double precision,
             $3::double precision,
             $4::boolean,
             $5::timestamptz
         FROM unnest($6::text[], $7::text[]) AS u(preview_key, etag)
         ON CONFLICT (preview_key) DO UPDATE SET
             etag = COALESCE(public.media_metadata.etag, EXCLUDED.etag),
             latitude = EXCLUDED.latitude,
             longitude = EXCLUDED.longitude,
             location_cleared = EXCLUDED.location_cleared`,
        [
            cleanFolderPath,
            targetLat,
            targetLon,
            locationCleared,
            LEGACY_EPOCH_ISO,
            previewKeys,
            etags,
        ],
    );

    return {
        updatedCount: Number(rowCount) || 0,
    };
}

/**
 * Безопасное дозаполнение отсутствующих метаданных и размеров из reconcile-воркера.
 * - Пишет отсутствующие размеры в public.media_dimensions (COALESCE существующих значений).
 * - Вставляет/обновляет public.media_metadata с created_at = '1970-01-01T00:00:00Z' на INSERT,
 *   заполняя ТОЛЬКО NULL-поля через COALESCE, никогда не перезаписывая views_count/caption/created_at.
 * - Координаты latitude/longitude пишутся СТРОГО ТОЛЬКО при
 *   allowGpsWrite === true AND location_cleared = false AND latitude IS NULL AND longitude IS NULL.
 */
export async function backfillMediaMetadata(
    {
        previewKey,
        folderPath,
        etag,
        width,
        height,
        durationSec,
        takenAt,
        cameraModel,
        fileSize,
        contentHash,
        latitude,
        longitude,
        metadataScannedEtag,
        allowGpsWrite = false,
        updateEtag = false,
    } = {},
    deps = {},
) {
    const key = normalizePreviewKey(previewKey);
    const cleanFolder =
        String(folderPath || '')
            .trim()
            .toLowerCase() || extractFolderPathFromPreviewKey(key);
    if (!key || !cleanFolder) {
        return {
            metadataUpdated: false,
            gpsUpdated: false,
            dimensionsUpdated: false,
        };
    }

    const cleanEtag = normalizeOptionalEtag(etag);
    const cleanScannedEtag = normalizeOptionalEtag(metadataScannedEtag);
    const w = Number(width);
    const h = Number(height);
    const hasDims = Boolean(
        cleanEtag &&
            Number.isInteger(w) &&
            Number.isInteger(h) &&
            w > 0 &&
            h > 0,
    );

    const normDuration = normalizeDurationSec(durationSec);
    const normTakenAt = normalizeTakenAt(takenAt);
    const normCamera = cameraModel
        ? sanitizeCameraModel(null, cameraModel)
        : null;
    const normFileSize = normalizeFileSize(fileSize);
    const normContentHash = normalizeContentHash(contentHash);
    const canWriteGps = allowGpsWrite === true;
    const coords = canWriteGps
        ? normalizeMediaCoordinates(latitude, longitude)
        : { latitude: null, longitude: null };

    const queryFn = deps.client
        ? (sql, params) => deps.client.query(sql, params)
        : deps.query || ((sql, params) => pool.query(sql, params));
    const ensureFn =
        deps.ensureTable || (deps.client ? async () => {} : ensureTable);
    await ensureFn();

    let dimensionsUpdated = false;
    if (hasDims) {
        const dimRes = await queryFn(
            `WITH prev AS (
                 SELECT width, height
                 FROM public.media_dimensions
                 WHERE etag = $1
             ),
             upserted AS (
                 INSERT INTO public.media_dimensions (etag, width, height)
                 VALUES ($1, $2, $3)
                 ON CONFLICT (etag) DO UPDATE SET
                     width = COALESCE(public.media_dimensions.width, EXCLUDED.width),
                     height = COALESCE(public.media_dimensions.height, EXCLUDED.height)
                 RETURNING width, height
             )
             SELECT (prev.width IS NULL OR prev.height IS NULL) AS dimensions_updated
             FROM upserted
             LEFT JOIN prev ON true`,
            [cleanEtag, w, h],
        );
        dimensionsUpdated = Boolean(dimRes?.rows?.[0]?.dimensions_updated);
    }

    const { rows } = await queryFn(
        `WITH prev AS (
             SELECT
                 duration_sec,
                 taken_at,
                 camera_model,
                 file_size,
                 content_hash,
                 latitude,
                 longitude
             FROM public.media_metadata
             WHERE preview_key = $1
         ),
         upserted AS (
             INSERT INTO public.media_metadata (
                 preview_key,
                 folder_path,
                 etag,
                 duration_sec,
                 taken_at,
                 camera_model,
                 file_size,
                 content_hash,
                 latitude,
                 longitude,
                 metadata_scanned_etag,
                 location_cleared,
                 created_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, false, $12)
             ON CONFLICT (preview_key) DO UPDATE SET
                 etag = CASE
                     WHEN $14::boolean AND EXCLUDED.etag IS NOT NULL THEN EXCLUDED.etag
                     ELSE COALESCE(public.media_metadata.etag, EXCLUDED.etag)
                 END,
                 duration_sec = COALESCE(public.media_metadata.duration_sec, EXCLUDED.duration_sec),
                 taken_at = COALESCE(public.media_metadata.taken_at, EXCLUDED.taken_at),
                 camera_model = COALESCE(public.media_metadata.camera_model, EXCLUDED.camera_model),
                 file_size = COALESCE(public.media_metadata.file_size, EXCLUDED.file_size),
                 content_hash = COALESCE(public.media_metadata.content_hash, EXCLUDED.content_hash),
                 metadata_scanned_etag = COALESCE(
                     EXCLUDED.metadata_scanned_etag,
                     public.media_metadata.metadata_scanned_etag
                 ),
                 latitude = CASE
                     WHEN $13::boolean
                         AND public.media_metadata.location_cleared = false
                         AND public.media_metadata.latitude IS NULL
                         AND public.media_metadata.longitude IS NULL
                         AND EXCLUDED.latitude IS NOT NULL
                         AND EXCLUDED.longitude IS NOT NULL
                     THEN EXCLUDED.latitude
                     ELSE public.media_metadata.latitude
                 END,
                 longitude = CASE
                     WHEN $13::boolean
                         AND public.media_metadata.location_cleared = false
                         AND public.media_metadata.latitude IS NULL
                         AND public.media_metadata.longitude IS NULL
                         AND EXCLUDED.latitude IS NOT NULL
                         AND EXCLUDED.longitude IS NOT NULL
                     THEN EXCLUDED.longitude
                     ELSE public.media_metadata.longitude
                 END
             RETURNING
                 duration_sec,
                 taken_at,
                 camera_model,
                 file_size,
                 content_hash,
                 latitude,
                 longitude
         )
         SELECT
             (
                 (prev.duration_sec IS NULL AND upserted.duration_sec IS NOT NULL)
                 OR (prev.taken_at IS NULL AND upserted.taken_at IS NOT NULL)
                 OR (prev.camera_model IS NULL AND upserted.camera_model IS NOT NULL)
                 OR (prev.file_size IS NULL AND upserted.file_size IS NOT NULL)
                 OR (prev.content_hash IS NULL AND upserted.content_hash IS NOT NULL)
             ) AS metadata_updated,
             (
                 prev.latitude IS NULL
                 AND prev.longitude IS NULL
                 AND upserted.latitude IS NOT NULL
                 AND upserted.longitude IS NOT NULL
             ) AS gps_updated
         FROM upserted
         LEFT JOIN prev ON true`,
        [
            key,
            cleanFolder,
            cleanEtag,
            normDuration,
            normTakenAt,
            normCamera,
            normFileSize,
            normContentHash,
            coords.latitude,
            coords.longitude,
            cleanScannedEtag,
            LEGACY_EPOCH_ISO,
            canWriteGps,
            Boolean(updateEtag),
        ],
    );

    const row = rows?.[0];
    const gpsUpdated = Boolean(row?.gps_updated);
    const metadataUpdated = Boolean(row?.metadata_updated) || gpsUpdated;
    return {
        metadataUpdated,
        gpsUpdated,
        dimensionsUpdated,
    };
}

/**
 * Загружает существующие строки media_metadata + media_dimensions для папки
 * одним SQL-запросом (используется reconcile-воркером для O(1) пропуска
 * уже просканированных файлов по metadata_scanned_etag).
 */
export async function getFolderMediaMetadataForReconcile(
    folderPath,
    deps = {},
) {
    const cleanFolder = String(folderPath || '')
        .trim()
        .toLowerCase();
    const result = new Map();
    if (!cleanFolder) {
        return result;
    }

    const queryFn = deps.client
        ? (sql, params) => deps.client.query(sql, params)
        : deps.query || ((sql, params) => pool.query(sql, params));
    const ensureFn =
        deps.ensureTable || (deps.client ? async () => {} : ensureTable);
    await ensureFn();

    const { rows } = await queryFn(
        `SELECT
             m.preview_key,
             m.etag,
             m.duration_sec,
             m.taken_at,
             m.camera_model,
             m.file_size,
             m.content_hash,
             m.latitude,
             m.longitude,
             m.metadata_scanned_etag,
             m.location_cleared,
             d.width,
             d.height
         FROM public.media_metadata m
         LEFT JOIN public.media_dimensions d ON d.etag = m.etag
         WHERE m.folder_path = $1`,
        [cleanFolder],
    );

    for (const row of rows || []) {
        if (!row?.preview_key) {
            continue;
        }
        const coords = normalizeMediaCoordinates(row.latitude, row.longitude);
        result.set(row.preview_key, {
            previewKey: row.preview_key,
            etag: normalizeOptionalEtag(row.etag),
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
            latitude: coords.latitude,
            longitude: coords.longitude,
            metadataScannedEtag: normalizeOptionalEtag(
                row.metadata_scanned_etag,
            ),
            locationCleared: Boolean(row.location_cleared),
            width:
                row.width !== null && row.width !== undefined
                    ? Number(row.width)
                    : null,
            height:
                row.height !== null && row.height !== undefined
                    ? Number(row.height)
                    : null,
        });
    }

    return result;
}

function normalizeOptionalEtag(raw) {
    if (typeof raw !== 'string') {
        return null;
    }
    const clean = raw.trim().replace(/^"+|"+$/g, '');
    return clean || null;
}

/**
 * Атомарно увеличивает views_count для активного preview_key.
 * Для legacy-фото без строки в media_metadata вставляет строку с created_at = '1970-01-01T00:00:00Z',
 * чтобы никогда не вызывать ложные бейджи "+N новых".
 */
export async function incrementMediaViews(previewKey, deps = {}) {
    const key = normalizePreviewKey(previewKey);
    const folderPath = extractFolderPathFromPreviewKey(key);
    if (!key || !folderPath || isSoftDeletedPreviewKey(key)) {
        return { ok: false, key: null, viewsCount: 0 };
    }

    const etag = normalizeOptionalEtag(deps.etag);
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureFn = deps.ensureTable || ensureTable;
    await ensureFn();

    const { rows } = await queryFn(
        `INSERT INTO public.media_metadata (
             preview_key, folder_path, etag, views_count, created_at
         )
         VALUES ($1, $2, $3, 1, $4)
         ON CONFLICT (preview_key) DO UPDATE SET
             etag = COALESCE(public.media_metadata.etag, EXCLUDED.etag),
             views_count = public.media_metadata.views_count + 1
         RETURNING views_count`,
        [key, folderPath, etag, LEGACY_EPOCH_ISO],
    );
    const viewsCount = Math.max(1, Number(rows?.[0]?.views_count) || 1);
    return {
        ok: true,
        key,
        viewsCount,
    };
}

/**
 * Устанавливает или очищает короткую подпись к фото/видео (<= 300 символов).
 * Для legacy-фото вставляет строку с created_at = '1970-01-01T00:00:00Z',
 * чтобы не вызывать ложные бейджи "+N новых".
 */
export async function setMediaCaption(
    previewKey,
    rawCaption,
    updatedBy = null,
    deps = {},
) {
    const key = normalizePreviewKey(previewKey);
    const folderPath = extractFolderPathFromPreviewKey(key);
    if (!key || !folderPath || isSoftDeletedPreviewKey(key)) {
        return {
            ok: false,
            error: 'Некорректный ключ медиафайла',
            key: null,
            caption: null,
            captionUpdatedBy: null,
            changed: false,
        };
    }

    const sanitized = sanitizeMediaCaption(rawCaption);
    if (!sanitized.ok) {
        return {
            ok: false,
            error: sanitized.error,
            key,
            caption: null,
            captionUpdatedBy: null,
            changed: false,
        };
    }

    const caption = sanitized.value;
    const captionUpdatedBy =
        caption !== null
            ? String(updatedBy || '')
                  .trim()
                  .slice(0, 128) || null
            : null;
    const etag = normalizeOptionalEtag(deps.etag);

    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureFn = deps.ensureTable || ensureTable;
    await ensureFn();

    // Подзапрос в RETURNING выполняется в MVCC-снимке до начала текущей команды
    // и возвращает прежнюю подпись (или NULL при вставке) за один атомарный запрос.
    const { rows } = await queryFn(
        `INSERT INTO public.media_metadata (
             preview_key, folder_path, etag, caption, caption_updated_by, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (preview_key) DO UPDATE SET
             etag = COALESCE(public.media_metadata.etag, EXCLUDED.etag),
             caption = EXCLUDED.caption,
             caption_updated_by = EXCLUDED.caption_updated_by
         RETURNING
             caption,
             caption_updated_by,
             (
                 SELECT prev.caption
                 FROM public.media_metadata prev
                 WHERE prev.preview_key = $1
             ) AS prev_caption`,
        [key, folderPath, etag, caption, captionUpdatedBy, LEGACY_EPOCH_ISO],
    );
    const row = rows?.[0];
    const nextCaption = row !== undefined ? row.caption || null : caption;
    const hasPrevCaption =
        row !== undefined &&
        Object.prototype.hasOwnProperty.call(row, 'prev_caption');
    const previousCaption = hasPrevCaption ? row.prev_caption || null : null;
    const changed = hasPrevCaption
        ? previousCaption !== nextCaption
        : nextCaption !== null;
    return {
        ok: true,
        key,
        caption: nextCaption,
        captionUpdatedBy:
            row !== undefined
                ? row.caption_updated_by || null
                : captionUpdatedBy,
        changed,
    };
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
