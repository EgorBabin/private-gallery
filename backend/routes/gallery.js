import crypto from 'crypto';
import express from 'express';
import pool from '../db.js';
import { ensureSchema } from '../utils/schema.js';
import { getSignedUrlForKey, getStableSignedUrl } from '../utils/s3Client.js';
import {
    parseNumericIndexFromBase,
    parseSoftDeleteBase,
} from '../utils/deletionMarker.js';
import { logAction, redactSecrets } from '../utils/logger.js';
import {
    listCards,
    updateCardImageCount,
    updateCardPreviewKey,
    getCardByPath,
    getGeoCountsByFolder,
    getGeoCountForFolder,
    parseCardPath,
} from '../utils/cardsStore.js';
import path from 'path';
import {
    computeCardStats,
    resolveActiveCardPreview,
} from '../utils/galleryCardSync.js';
import {
    ORIGINAL_ROOT,
    ORIGINAL_VIDEO_ROOT,
    PREVIEW_ROOT,
    SCREEN_SIZES,
    VIDEO_SIZES,
    getFolderPreviews,
    getMediaEntry,
    splitFileName,
} from '../utils/folderListing.js';
import {
    getCardExistsCache,
    getMediaIndexEntriesBatch,
    setCardExistsCache,
} from '../utils/s3Cache.js';
import {
    formatOriginalFormat,
    getMediaMetadataForPreviews,
    incrementMediaViews,
    isInlineViewableImageKey,
    normalizeMediaCoordinates,
    normalizeUploadedAt,
    sanitizeMediaCaption,
    setMediaCaption,
} from '../utils/mediaDimensions.js';
import {
    DEFAULT_PLACE_RADIUS_M,
    MAX_PLACE_RADIUS_M,
    MIN_PLACE_RADIUS_M,
    getSavedPlaceById,
    listSavedPlaces,
} from '../utils/placesStore.js';
import {
    MAP_TILE_CACHE_CONTROL,
    MapTileError,
    getMapPublicConfig,
    getMapTile,
} from '../utils/mapTileProxy.js';
import {
    buildRecentUpdates,
    getUnreadCountsForUser,
    markAlbumViewed,
} from '../utils/albumViewsStore.js';
import { notifyMediaCaption } from '../utils/pushService.js';
import { normalizeRateLimitKey, rateLimit } from '../utils/rateLimit.js';
import { getFoldersWithActiveJobs } from '../utils/jobQueue.js';
import {
    stripControlAndBidi,
    truncateCodePoints,
} from '../utils/textSanitize.js';

const KEY_MUTATING_JOB_TYPES = ['gallery-reorder', 'gallery-reconcile'];

const RELATIVE_MEDIA_KEY_RE =
    /^\d{1,4}\/[A-Za-z]+\/(?:video_)?[A-Za-z0-9_-]+\.[A-Za-z0-9]+$/;
const CARDS_S3_CONCURRENCY = 6;
const SIGN_URL_CONCURRENCY = 32;
const DEFAULT_MAX_PREVIEWS_LIMIT = 5000;
const ORIGINAL_URL_TTL_SEC = 60 * 3;
const VIDEO_URL_TTL_SEC = 60 * 30;
const MAX_ORIGINALS_BATCH = 10;
const MAX_MEDIA_BATCH = 50;
const MAP_SIGN_LIMIT = 400;
const DAY_MS = 24 * 60 * 60 * 1000;
const ONLINE_WINDOW_MIN = 5;
const RECENT_STATS_ALBUMS_LIMIT = 6;
const ON_THIS_DAY_DEFAULT_LIMIT = 24;
const ON_THIS_DAY_MAX_LIMIT = 50;
const ON_THIS_DAY_MAX_WINDOW = 7;
const YEAR_REVIEW_TOP_ALBUMS_LIMIT = 6;
const YEAR_REVIEW_CAPTIONED_LIMIT = 12;
const YEAR_REVIEW_HIGHLIGHTS_LIMIT = 16;
const YEAR_REVIEW_MAP_POINTS_LIMIT = 50;
const EARTH_RADIUS_M = 6371000;
const PLACE_GALLERY_DEFAULT_LIMIT = 120;
const PLACE_GALLERY_MAX_LIMIT = 500;
const PLACE_GALLERY_SQL_MAX_ROWS = 5000;
const PLACE_GALLERY_MATCH_MIN_RADIUS_M = 100;
const MAX_PLACE_LABEL_LEN = 80;
const INT4_MAX = 2147483647;

export function haversineMeters(lat1, lon1, lat2, lon2) {
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const rLat1 = toRad(lat1);
    const rLat2 = toRad(lat2);
    const sinHalfLat = Math.sin(dLat / 2);
    const sinHalfLon = Math.sin(dLon / 2);
    const a =
        sinHalfLat * sinHalfLat +
        Math.cos(rLat1) * Math.cos(rLat2) * sinHalfLon * sinHalfLon;
    const clamped = Math.min(1, Math.max(0, a));
    return EARTH_RADIUS_M * 2 * Math.asin(Math.sqrt(clamped));
}

export function computeGeoBoundingBox(lat, lon, radiusM) {
    const dLat = (radiusM / EARTH_RADIUS_M) * (180 / Math.PI) * 1.01;
    const minLat = Math.max(-90, lat - dLat);
    const maxLat = Math.min(90, lat + dLat);

    if (Math.abs(lat) + dLat >= 89.9) {
        return {
            minLat,
            maxLat,
            spansAllLongitudes: true,
            wrapsAntimeridian: false,
            minLon: -180,
            maxLon: 180,
        };
    }

    const worstLatRad =
        (Math.max(Math.abs(minLat), Math.abs(maxLat)) * Math.PI) / 180;
    const cosLat = Math.cos(worstLatRad);
    if (cosLat <= 1e-6) {
        return {
            minLat,
            maxLat,
            spansAllLongitudes: true,
            wrapsAntimeridian: false,
            minLon: -180,
            maxLon: 180,
        };
    }

    const dLon = dLat / cosLat;
    if (dLon >= 180) {
        return {
            minLat,
            maxLat,
            spansAllLongitudes: true,
            wrapsAntimeridian: false,
            minLon: -180,
            maxLon: 180,
        };
    }

    const rawMinLon = lon - dLon;
    const rawMaxLon = lon + dLon;
    if (rawMinLon < -180) {
        return {
            minLat,
            maxLat,
            spansAllLongitudes: false,
            wrapsAntimeridian: true,
            westMinLon: rawMinLon + 360,
            eastMaxLon: rawMaxLon,
        };
    }
    if (rawMaxLon > 180) {
        return {
            minLat,
            maxLat,
            spansAllLongitudes: false,
            wrapsAntimeridian: true,
            westMinLon: rawMinLon,
            eastMaxLon: rawMaxLon - 360,
        };
    }

    return {
        minLat,
        maxLat,
        spansAllLongitudes: false,
        wrapsAntimeridian: false,
        minLon: rawMinLon,
        maxLon: rawMaxLon,
    };
}

function serializeSavedPlace(place) {
    return {
        id: Number(place.id),
        name: place.name,
        latitude: place.latitude,
        longitude: place.longitude,
        radiusM: Number(place.radiusM) || DEFAULT_PLACE_RADIUS_M,
        icon: place.icon ?? null,
        sortOrder: Number(place.sortOrder) || 0,
        createdAt: place.createdAt ?? null,
        updatedAt: place.updatedAt ?? null,
    };
}

function sanitizePlaceLabelParam(raw) {
    if (raw === undefined || raw === null) {
        return null;
    }
    const cleaned = stripControlAndBidi(raw).replace(/\s+/g, ' ').trim();
    const value = truncateCodePoints(cleaned, MAX_PLACE_LABEL_LEN).trim();
    return value || null;
}

function parseFiniteNumberParam(raw) {
    if (raw === undefined || raw === null) {
        return { provided: false, value: NaN };
    }
    if (typeof raw === 'number') {
        return { provided: true, value: Number.isFinite(raw) ? raw : NaN };
    }
    if (typeof raw !== 'string') {
        return { provided: true, value: NaN };
    }
    const str = raw.trim();
    if (!str) {
        return { provided: false, value: NaN };
    }
    const num = Number(str);
    return { provided: true, value: Number.isFinite(num) ? num : NaN };
}

function parseRadiusMetersParam(rawRadiusM, rawRadiusKm, defaultRadiusM) {
    const rM = parseFiniteNumberParam(rawRadiusM);
    if (rM.provided) {
        const rounded = Math.round(rM.value);
        if (
            !Number.isFinite(rM.value) ||
            rounded < MIN_PLACE_RADIUS_M ||
            rounded > MAX_PLACE_RADIUS_M
        ) {
            return {
                ok: false,
                error: `Параметр radiusM должен быть от ${MIN_PLACE_RADIUS_M} до ${MAX_PLACE_RADIUS_M}`,
            };
        }
        return { ok: true, value: rounded };
    }
    const rKm = parseFiniteNumberParam(rawRadiusKm);
    if (rKm.provided) {
        const meters = Math.round(rKm.value * 1000);
        if (
            !Number.isFinite(rKm.value) ||
            meters < MIN_PLACE_RADIUS_M ||
            meters > MAX_PLACE_RADIUS_M
        ) {
            return {
                ok: false,
                error: `Параметр radiusKm должен соответствовать радиусу от ${MIN_PLACE_RADIUS_M} до ${MAX_PLACE_RADIUS_M} м`,
            };
        }
        return { ok: true, value: meters };
    }
    const fallback = Math.min(
        MAX_PLACE_RADIUS_M,
        Math.max(
            MIN_PLACE_RADIUS_M,
            Math.round(Number(defaultRadiusM) || DEFAULT_PLACE_RADIUS_M),
        ),
    );
    return { ok: true, value: fallback };
}

export function computeYearReviewSeason(dateInput = new Date()) {
    const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
    const validDate = Number.isFinite(date.getTime()) ? date : new Date();
    const month = validDate.getUTCMonth() + 1;
    const day = validDate.getUTCDate();
    const year = validDate.getUTCFullYear();
    const isSeasonActive =
        (month === 12 && day >= 15) || (month === 1 && day <= 15);
    const seasonalYear = month === 12 ? year : year - 1;
    return { seasonalYear, isSeasonActive };
}

function parseStrictIntParam(raw) {
    if (raw === undefined || raw === null) {
        return { provided: false, value: null };
    }
    const str = String(raw).trim();
    if (!str) {
        return { provided: false, value: null };
    }
    if (!/^\d+$/.test(str)) {
        return { provided: true, value: NaN };
    }
    const parsed = Number(str);
    return {
        provided: true,
        value: Number.isSafeInteger(parsed) ? parsed : NaN,
    };
}

function maxDaysInMonthLeapYear(month) {
    return new Date(Date.UTC(2024, month, 0)).getUTCDate();
}

function buildOnThisDayWindowPairs(month, day, windowDays) {
    const refMs = Date.UTC(2024, month - 1, day);
    const distByPair = new Map();
    for (let delta = -windowDays; delta <= windowDays; delta += 1) {
        const d = new Date(refMs + delta * DAY_MS);
        const m = d.getUTCMonth() + 1;
        const dom = d.getUTCDate();
        const pairKey = `${m}-${dom}`;
        const dist = Math.abs(delta);
        const existing = distByPair.get(pairKey);
        if (!existing || dist < existing.dist) {
            distByPair.set(pairKey, { month: m, day: dom, dist });
        }
    }
    return [...distByPair.values()];
}

function parseStrictActivePreviewKey(rawKey) {
    if (typeof rawKey !== 'string') {
        return null;
    }
    const trimmed = rawKey.trim();
    if (
        !trimmed ||
        trimmed.includes('..') ||
        trimmed.includes('\\') ||
        trimmed.includes('\0')
    ) {
        return null;
    }
    const cleaned = trimmed.replace(/^\/+/, '');
    if (
        !cleaned.startsWith(PREVIEW_ROOT) ||
        !cleaned.toLowerCase().endsWith('.webp')
    ) {
        return null;
    }
    const media = parseMediaKey(cleaned);
    if (!media || media.isSoftDeleted) {
        return null;
    }
    const previewKey = `${PREVIEW_ROOT}${media.folderPath}/${media.baseNameOnly}.webp`;
    return { key: previewKey, media };
}

function safeErrorSummary(err) {
    const code = err?.code || err?.Code || err?.name || 'Error';
    return String(code)
        .replace(/[\r\n]/g, ' ')
        .slice(0, 64);
}

async function mapWithConcurrency(items, limit, mapper) {
    if (!Array.isArray(items) || items.length === 0) {
        return [];
    }

    const results = new Array(items.length);
    let cursor = 0;

    async function worker() {
        while (true) {
            const currentIndex = cursor;
            cursor += 1;

            if (currentIndex >= items.length) {
                return;
            }

            results[currentIndex] = await mapper(
                items[currentIndex],
                currentIndex,
            );
        }
    }

    const workersCount = Math.min(limit, items.length);
    const workers = Array.from({ length: workersCount }, () => worker());
    await Promise.all(workers);
    return results;
}

function normalizeCardPathForS3(cardPath) {
    return String(cardPath ?? '')
        .trim()
        .replace(/^\/+|\/+$/g, '')
        .toLowerCase();
}

const COVERS_ROOT = 'covers/';

function normalizePreviewKeyForS3(previewKey) {
    const cleaned = String(previewKey ?? '')
        .trim()
        .replace(/^\/+/, '');
    if (!cleaned) {
        return null;
    }
    if (cleaned.startsWith(PREVIEW_ROOT) || cleaned.startsWith(COVERS_ROOT)) {
        return cleaned;
    }
    return `${PREVIEW_ROOT}${cleaned}`;
}

function splitPath(cardPath) {
    const clean = normalizeCardPathForS3(cardPath);
    const parts = clean.split('/').filter(Boolean);
    return {
        year: parts[0] || '',
        category: parts.slice(1).join('/'),
    };
}

function parseNonNegativeInt(value) {
    const parsed = Number.parseInt(String(value ?? ''), 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function pickWeightedRandomIndex(items, getWeight) {
    if (!Array.isArray(items) || items.length === 0) {
        return -1;
    }
    let totalWeight = 0;
    for (const item of items) {
        totalWeight += Math.max(0, Math.floor(Number(getWeight(item)) || 0));
    }
    if (totalWeight <= 0) {
        return crypto.randomInt(items.length);
    }
    let target = crypto.randomInt(totalWeight);
    for (let i = 0; i < items.length; i += 1) {
        const weight = Math.max(
            0,
            Math.floor(Number(getWeight(items[i])) || 0),
        );
        if (weight <= 0) {
            continue;
        }
        if (target < weight) {
            return i;
        }
        target -= weight;
    }
    return items.length - 1;
}

export function createGalleryRouter(deps = {}) {
    const router = express.Router();
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    const loadCards = deps.listCards || listCards;
    const loadGeoCounts =
        deps.getGeoCountsByFolder ||
        (deps.query
            ? () =>
                  getGeoCountsByFolder({
                      query: queryFn,
                      ensureSchema: ensureDbSchema,
                  })
            : deps.listCards
              ? async () => new Map()
              : getGeoCountsByFolder);
    const loadGeoCountForFolder =
        deps.getGeoCountForFolder ||
        (deps.query
            ? (folderPath) =>
                  getGeoCountForFolder(folderPath, {
                      query: queryFn,
                      ensureSchema: ensureDbSchema,
                  })
            : deps.lookupActiveCard
              ? null
              : getGeoCountForFolder);
    const hasMockedCardOrDataDeps = Boolean(
        deps.lookupActiveCard ||
            deps.getFolderPreviews ||
            deps.getMediaEntry ||
            deps.getMediaIndexEntriesBatch,
    );
    const loadCardByPath =
        deps.getCardByPath || (hasMockedCardOrDataDeps ? null : getCardByPath);
    const loadMapConfig = deps.getMapPublicConfig || getMapPublicConfig;
    const fetchMapTile = deps.getMapTile || getMapTile;
    const loadSavedPlaces =
        deps.listSavedPlaces ||
        (deps.query
            ? () =>
                  listSavedPlaces({
                      query: queryFn,
                      ensureSchema: ensureDbSchema,
                  })
            : listSavedPlaces);
    const loadSavedPlaceById =
        deps.getSavedPlaceById ||
        (deps.query
            ? (id) =>
                  getSavedPlaceById(id, {
                      query: queryFn,
                      ensureSchema: ensureDbSchema,
                  })
            : getSavedPlaceById);
    const loadUnreadCounts =
        deps.getUnreadCountsForUser || getUnreadCountsForUser;
    const recordAlbumViewed = deps.markAlbumViewed || markAlbumViewed;
    const loadFolderPreviews = deps.getFolderPreviews || getFolderPreviews;
    const loadMediaEntry = deps.getMediaEntry || getMediaEntry;
    const loadMediaIndexBatch =
        deps.getMediaIndexEntriesBatch || getMediaIndexEntriesBatch;
    const loadPreviewMetadata =
        deps.getMediaMetadataForPreviews || getMediaMetadataForPreviews;
    const incMediaViews =
        deps.incrementMediaViews ||
        (deps.query
            ? (key, opts = {}) =>
                  incrementMediaViews(key, {
                      ...opts,
                      query: queryFn,
                      ensureTable: ensureDbSchema,
                  })
            : (key, opts = {}) => incrementMediaViews(key, opts));
    const updateMediaCaption =
        deps.setMediaCaption ||
        (deps.query
            ? (key, caption, updatedBy, opts = {}) =>
                  setMediaCaption(key, caption, updatedBy, {
                      ...opts,
                      query: queryFn,
                      ensureTable: ensureDbSchema,
                  })
            : (key, caption, updatedBy, opts = {}) =>
                  setMediaCaption(key, caption, updatedBy, opts));
    const verifyMediaEntry =
        deps.getMediaEntry ||
        (deps.query ||
        deps.lookupActiveCard ||
        deps.incrementMediaViews ||
        deps.setMediaCaption
            ? null
            : getMediaEntry);
    const loadActiveFolderJobs =
        deps.getFoldersWithActiveJobs ||
        (deps.query ||
        deps.lookupActiveCard ||
        deps.incrementMediaViews ||
        deps.setMediaCaption
            ? null
            : getFoldersWithActiveJobs);
    const notifyCaption =
        deps.notifyMediaCaption !== undefined
            ? deps.notifyMediaCaption
            : deps.query || deps.setMediaCaption
              ? null
              : notifyMediaCaption;
    const signStableUrl = deps.getStableSignedUrl || getStableSignedUrl;
    const signUrl = deps.getSignedUrlForKey || getSignedUrlForKey;
    const recordAction = deps.logAction || logAction;
    const nowFn = deps.now || Date.now;
    const captionRateLimiter =
        deps.captionRateLimiter ||
        rateLimit({
            windowMs: 60 * 1000,
            max: 30,
            keyGenerator: (req) => {
                const uid =
                    req.session?.user?.id ??
                    req.session?.userId ??
                    req.user?.id;
                if (
                    uid !== undefined &&
                    uid !== null &&
                    String(uid).trim() !== ''
                ) {
                    return `caption:user:${String(uid).trim()}`;
                }
                return `caption:ip:${normalizeRateLimitKey(
                    req.ip || req.socket?.remoteAddress || 'unknown',
                )}`;
            },
        });

    async function loadActiveSessionUserIds() {
        try {
            const { rows } = await queryFn(
                `SELECT DISTINCT sess->'user'->>'id' AS user_id
                 FROM "session"
                 WHERE expire > CURRENT_TIMESTAMP AND sess->'user' IS NOT NULL`,
            );
            return new Set(
                (rows || [])
                    .map((row) => Number(row.user_id))
                    .filter((id) => Number.isInteger(id) && id > 0),
            );
        } catch (err) {
            if (err?.code === '42P01') {
                return new Set();
            }
            throw err;
        }
    }

    // GET /api/gallery/stats — безопасная семейная статистика (все активные роли, 0 PII)
    router.get('/stats', async (req, res) => {
        void req;
        res.set('Cache-Control', 'no-store');
        try {
            await ensureDbSchema();
            const [usersRes, cardsRes, activeSessionIds] = await Promise.all([
                queryFn(
                    `SELECT id, username, role, last_seen_at, last_login_at
                     FROM public.users
                     WHERE is_active = true
                     ORDER BY last_seen_at DESC NULLS LAST, id ASC`,
                ),
                queryFn(
                    `SELECT path, title, year, image_count, video_count, last_upload_at
                     FROM public.cards
                     ORDER BY last_upload_at DESC NULLS LAST, sort_order DESC, id DESC`,
                ),
                loadActiveSessionUserIds(),
            ]);

            const [metaUploadsRes, auditUploadsRes, lastAlbumUploadersRes] =
                await Promise.all([
                    queryFn(
                        `SELECT uploader_user_id AS user_id,
                                count(*) FILTER (WHERE preview_key NOT LIKE '%/video\\_%' ESCAPE '\\')::int AS meta_photos,
                                count(*) FILTER (WHERE preview_key LIKE '%/video\\_%' ESCAPE '\\')::int AS meta_videos
                         FROM public.media_metadata
                         WHERE uploader_user_id IS NOT NULL
                           AND preview_key NOT LIKE '%/delete\\_%' ESCAPE '\\'
                         GROUP BY uploader_user_id`,
                    ).catch((err) => {
                        if (err?.code === '42P01' || err?.code === '42703') {
                            return { rows: [] };
                        }
                        throw err;
                    }),
                    queryFn(
                        `SELECT user_id,
                                coalesce(sum(CASE WHEN (meta->>'uploaded') ~ '^\\d{1,9}$' THEN (meta->>'uploaded')::bigint ELSE 0 END) FILTER (WHERE meta ? 'uploaded'), 0)::bigint AS audit_total,
                                coalesce(sum(CASE WHEN (meta->>'uploadedPhotos') ~ '^\\d{1,9}$' THEN (meta->>'uploadedPhotos')::bigint ELSE 0 END) FILTER (WHERE meta ? 'uploadedPhotos'), 0)::bigint AS explicit_photos,
                                coalesce(sum(CASE WHEN (meta->>'uploadedVideos') ~ '^\\d{1,9}$' THEN (meta->>'uploadedVideos')::bigint ELSE 0 END) FILTER (WHERE meta ? 'uploadedVideos'), 0)::bigint AS explicit_videos,
                                coalesce(sum(CASE WHEN (meta->>'uploaded') ~ '^\\d{1,9}$' THEN (meta->>'uploaded')::bigint ELSE 0 END) FILTER (WHERE meta ? 'uploaded' AND NOT (meta ? 'uploadedPhotos') AND NOT (meta ? 'uploadedVideos') AND COALESCE(details, '') LIKE '%multipart%'), 0)::bigint AS legacy_multipart_videos,
                                coalesce(sum(CASE WHEN (meta->>'uploaded') ~ '^\\d{1,9}$' THEN (meta->>'uploaded')::bigint ELSE 0 END) FILTER (WHERE meta ? 'uploaded' AND NOT (meta ? 'uploadedPhotos') AND NOT (meta ? 'uploadedVideos') AND COALESCE(details, '') NOT LIKE '%multipart%'), 0)::bigint AS legacy_other_uploads
                         FROM public.audit_log
                         WHERE user_id IS NOT NULL
                           AND meta ? 'uploaded'
                         GROUP BY user_id`,
                    ).catch((err) => {
                        if (err?.code === '42P01') {
                            return { rows: [] };
                        }
                        throw err;
                    }),
                    queryFn(
                        `SELECT DISTINCT ON (folder_path) folder_path, uploader_name
                         FROM (
                             SELECT m.folder_path, u.username AS uploader_name, m.created_at
                             FROM public.media_metadata m
                             INNER JOIN public.users u
                                 ON u.id = m.uploader_user_id AND u.is_active = true
                             WHERE m.preview_key NOT LIKE '%/delete\\_%' ESCAPE '\\'
                               AND m.created_at > '1970-01-02T00:00:00Z'::timestamptz
                             UNION ALL
                             SELECT a.meta->>'folder' AS folder_path, u.username AS uploader_name, a.created_at
                             FROM public.audit_log a
                             INNER JOIN public.users u
                                 ON u.id = a.user_id AND u.is_active = true
                             WHERE a.meta ? 'uploaded'
                               AND a.meta ? 'folder'
                               AND (a.meta->>'uploaded') ~ '^[1-9]\\d{0,8}$'
                         ) combined
                         WHERE folder_path IS NOT NULL AND folder_path <> ''
                         ORDER BY folder_path, created_at DESC`,
                    ).catch((err) => {
                        if (err?.code === '42P01' || err?.code === '42703') {
                            return { rows: [] };
                        }
                        throw err;
                    }),
                ]);

            const metaByUserId = new Map();
            for (const row of metaUploadsRes?.rows || []) {
                const uid = Number(row.user_id);
                if (Number.isInteger(uid) && uid > 0) {
                    metaByUserId.set(uid, {
                        photos: Math.max(0, Number(row.meta_photos) || 0),
                        videos: Math.max(0, Number(row.meta_videos) || 0),
                    });
                }
            }

            const auditByUserId = new Map();
            for (const row of auditUploadsRes?.rows || []) {
                const uid = Number(row.user_id);
                if (Number.isInteger(uid) && uid > 0) {
                    const explicitPhotos = Math.max(
                        0,
                        Number(row.explicit_photos) || 0,
                    );
                    const explicitVideos = Math.max(
                        0,
                        Number(row.explicit_videos) || 0,
                    );
                    const legacyMultipartVideos = Math.max(
                        0,
                        Number(row.legacy_multipart_videos) || 0,
                    );
                    const legacyOtherUploads = Math.max(
                        0,
                        Number(row.legacy_other_uploads) || 0,
                    );
                    const auditTotal = Math.max(
                        0,
                        Number(row.audit_total) || 0,
                    );
                    let auditVideos = explicitVideos + legacyMultipartVideos;
                    let auditPhotos = explicitPhotos + legacyOtherUploads;
                    if (auditPhotos + auditVideos === 0 && auditTotal > 0) {
                        auditPhotos = auditTotal;
                    }
                    auditByUserId.set(uid, {
                        photos: auditPhotos,
                        videos: auditVideos,
                        total: Math.max(auditTotal, auditPhotos + auditVideos),
                    });
                }
            }

            const lastUploaderByFolder = new Map();
            for (const row of lastAlbumUploadersRes?.rows || []) {
                if (row?.folder_path && row?.uploader_name) {
                    lastUploaderByFolder.set(
                        String(row.folder_path),
                        String(row.uploader_name).trim() || null,
                    );
                }
            }

            const onlineSince = nowFn() - ONLINE_WINDOW_MIN * 60 * 1000;
            const activeUsers = (usersRes?.rows || []).filter(
                (u) => u.is_active !== false,
            );
            const members = activeUsers.map((user) => {
                const uid = Number(user.id);
                const lastSeenMs = user.last_seen_at
                    ? new Date(user.last_seen_at).getTime()
                    : Number.NaN;
                const online =
                    activeSessionIds.has(uid) &&
                    Number.isFinite(lastSeenMs) &&
                    lastSeenMs >= onlineSince;
                const metaCounts = metaByUserId.get(uid) || {
                    photos: 0,
                    videos: 0,
                };
                const auditCounts = auditByUserId.get(uid) || {
                    photos: 0,
                    videos: 0,
                    total: 0,
                };
                const uploadedPhotos = Math.max(
                    metaCounts.photos,
                    auditCounts.photos,
                );
                const uploadedVideos = Math.max(
                    metaCounts.videos,
                    auditCounts.videos,
                );
                const uploadedTotal = Math.max(
                    uploadedPhotos + uploadedVideos,
                    auditCounts.total,
                );

                return {
                    id: uid,
                    username: String(user.username || ''),
                    role: String(user.role || 'user'),
                    online,
                    lastSeenAt: user.last_seen_at
                        ? new Date(user.last_seen_at).toISOString()
                        : null,
                    lastLoginAt: user.last_login_at
                        ? new Date(user.last_login_at).toISOString()
                        : null,
                    uploadedPhotos,
                    uploadedVideos,
                    uploadedTotal,
                };
            });

            const cards = cardsRes?.rows || [];
            let totalMedia = 0;
            let totalVideos = 0;
            const normalizedCards = cards.map((card) => {
                const total = Math.max(0, Number(card.image_count) || 0);
                const videoCount = Math.max(
                    0,
                    Math.min(total, Number(card.video_count) || 0),
                );
                const photoCount = Math.max(0, total - videoCount);
                totalMedia += total;
                totalVideos += videoCount;
                return {
                    folderPath: card.path,
                    title: card.title,
                    year: Number(card.year) || 0,
                    photoCount,
                    videoCount,
                    lastUploadAt: card.last_upload_at
                        ? new Date(card.last_upload_at).toISOString()
                        : null,
                    lastUploaderName:
                        lastUploaderByFolder.get(card.path) || null,
                };
            });
            const totalPhotos = Math.max(0, totalMedia - totalVideos);

            const recentAlbums = normalizedCards.slice(
                0,
                RECENT_STATS_ALBUMS_LIMIT,
            );

            return res.json({
                totals: {
                    albums: normalizedCards.length,
                    photos: totalPhotos,
                    videos: totalVideos,
                    totalMedia,
                    membersCount: members.length,
                    onlineCount: members.filter((m) => m.online).length,
                },
                members,
                recentAlbums,
            });
        } catch (err) {
            console.error(
                'family stats error:',
                redactSecrets(err?.message || err),
            );
            return res.status(500).json({ error: 'Internal error' });
        }
    });

    // GET /api/gallery/cards
    router.get('/cards', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const [storedCards, geoCounts] = await Promise.all([
                loadCards(),
                loadGeoCounts().catch((geoErr) => {
                    console.error(
                        'Failed to read album geo counts',
                        redactSecrets(geoErr?.message || geoErr),
                    );
                    return new Map();
                }),
            ]);
            const userId = req.session?.user?.id;
            const unreadMap =
                userId !== undefined && userId !== null
                    ? await loadUnreadCounts(
                          userId,
                          storedCards.map((c) => c.path),
                      ).catch((unreadErr) => {
                          console.error(
                              'Failed to read album unread counts',
                              redactSecrets(unreadErr?.message || unreadErr),
                          );
                          return new Map();
                      })
                    : new Map();

            const cards = await mapWithConcurrency(
                storedCards,
                CARDS_S3_CONCURRENCY,
                async (card) => {
                    const { year: pathYear, category } = splitPath(card.path);
                    const folderPath =
                        parseCardPath(card.path)?.path ||
                        normalizeCardPathForS3(card.path);

                    let imageCount = card.imageCount;
                    let videoCount = card.videoCount;
                    let previewKey = normalizePreviewKeyForS3(card.previewKey);
                    let previewEtag = card.previewEtag || null;

                    // Быстрый путь: если preview_key, preview_etag и video_count уже в PostgreSQL
                    // (либо альбом заведомо пустой), не читаем полный Redis JSON листинга.
                    const isKnownEmpty =
                        imageCount === 0 && videoCount === 0 && !previewKey;
                    if (
                        !isKnownEmpty &&
                        (!previewKey || !previewEtag || videoCount === null)
                    ) {
                        try {
                            const previewItems =
                                await loadFolderPreviews(folderPath);
                            const stats = computeCardStats(
                                folderPath,
                                previewItems,
                            );
                            imageCount = stats.imageCount;
                            videoCount = stats.videoCount;

                            if (
                                imageCount !== card.imageCount ||
                                videoCount !== card.videoCount
                            ) {
                                await updateCardImageCount(
                                    card.id,
                                    imageCount,
                                    videoCount,
                                );
                            }

                            const resolved = resolveActiveCardPreview(
                                previewKey,
                                null,
                                stats,
                                {
                                    folderPath,
                                    currentPreviewEtag: previewEtag,
                                },
                            );
                            previewKey = resolved.previewKey;
                            previewEtag = resolved.previewEtag;

                            if (
                                previewKey !==
                                    normalizePreviewKeyForS3(card.previewKey) ||
                                previewEtag !== (card.previewEtag || null)
                            ) {
                                await updateCardPreviewKey(
                                    card.id,
                                    previewKey,
                                    previewEtag,
                                ).catch((previewErr) => {
                                    console.error(
                                        'Failed to persist preview meta for card',
                                        card.path,
                                        redactSecrets(
                                            previewErr?.message || previewErr,
                                        ),
                                    );
                                });
                            }
                        } catch (statsErr) {
                            console.error(
                                'Failed to read card stats from S3',
                                card.path,
                                redactSecrets(statsErr?.message || statsErr),
                            );
                        }
                    }

                    let thumbnailUrl = null;
                    if (previewKey) {
                        try {
                            thumbnailUrl = await signStableUrl(
                                previewKey,
                                previewEtag || '',
                            );
                        } catch (urlErr) {
                            console.error(
                                'Failed to sign preview key',
                                previewKey,
                                redactSecrets(urlErr?.message || urlErr),
                            );
                        }
                    }

                    const resultYear = Number.isInteger(card.year)
                        ? card.year
                        : Number(pathYear) || 0;
                    const safeVideoCount = Number.isInteger(videoCount)
                        ? videoCount
                        : 0;
                    const newCount = Number(unreadMap.get(folderPath)) || 0;
                    const mapEnabled = card.mapEnabled !== false;

                    return {
                        id: card.id,
                        path: card.path,
                        year: resultYear,
                        category,
                        title: card.title,
                        prefix: `${card.path}/`,
                        thumbnailUrl,
                        imageCount,
                        videoCount: safeVideoCount,
                        sortOrder: card.sortOrder,
                        previewKey,
                        previewEtag,
                        newCount,
                        lastUploadAt: card.lastUploadAt || null,
                        mapEnabled,
                        mapLat: mapEnabled ? (card.mapLat ?? null) : null,
                        mapLon: mapEnabled ? (card.mapLon ?? null) : null,
                        mapLabel: mapEnabled ? card.mapLabel || null : null,
                        geoCount: mapEnabled
                            ? Number(geoCounts.get(folderPath)) || 0
                            : 0,
                    };
                },
            );

            const imageAllCount = cards.reduce(
                (sum, item) => sum + (Number(item.imageCount) || 0),
                0,
            );
            const videoAllCount = cards.reduce(
                (sum, item) => sum + (Number(item.videoCount) || 0),
                0,
            );
            const recentUpdates = buildRecentUpdates(cards, 3);

            res.json({ cards, imageAllCount, videoAllCount, recentUpdates });
        } catch (err) {
            console.error('cards error:', redactSecrets(err?.message || err));
            // детали (бакет, ключи S3) только в лог, клиенту общий текст
            res.status(500).json({ error: 'Internal error' });
            logAction(
                req,
                'Cards error',
                `${safeErrorSummary(err)} #gallery.js #cards #error`,
            );
        }
    });

    async function lookupActiveCard(folderPath) {
        if (deps.lookupActiveCard) {
            return deps.lookupActiveCard(folderPath);
        }
        const cached = await getCardExistsCache(folderPath);
        if (cached !== null) {
            return cached.exists
                ? { path: folderPath, title: cached.title }
                : null;
        }
        const card = await getCardByPath(folderPath);
        await setCardExistsCache(folderPath, card);
        return card;
    }

    async function loadCardDetails(folderPath, fallbackCard = null) {
        if (loadCardByPath) {
            try {
                const card = await loadCardByPath(folderPath);
                if (card !== null || !deps.lookupActiveCard) {
                    return card || fallbackCard || null;
                }
            } catch {
                // Fail closed on transient DB error so cached card metadata without mapEnabled never leaks GPS
                return fallbackCard
                    ? { ...fallbackCard, mapEnabled: false }
                    : { mapEnabled: false };
            }
        }
        if (fallbackCard) {
            return fallbackCard;
        }
        if (deps.lookupActiveCard) {
            return lookupActiveCard(folderPath).catch(() => null);
        }
        return null;
    }

    // GET /api/gallery/previews?prefix=year/category/&limit=100&offset=0
    // continuationToken поддерживается для совместимости и означает offset.
    router.get('/previews', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const prefixParam = req.query.prefix;
            if (!prefixParam) {
                return res.status(400).json({ error: 'prefix query required' });
            }

            const parsedPrefix = parseCardPath(prefixParam);
            if (!parsedPrefix) {
                return res.status(400).json({
                    error: 'Некорректный prefix. Используйте формат "year/category"',
                });
            }
            const normalizedPrefix = parsedPrefix.path;
            const canEdit = isEditorOrAdminSession(req);
            let activeCard = null;
            if (!canEdit) {
                activeCard = await lookupActiveCard(normalizedPrefix);
                if (!activeCard) {
                    return res.status(404).json({
                        error: 'Альбом не найден',
                        code: 'ALBUM_NOT_FOUND',
                    });
                }
            }

            const envDefaultLimitRaw = Number.parseInt(
                String(process.env.PREVIEWS_DEFAULT_LIMIT || '5000'),
                10,
            );
            const envDefaultLimit =
                Number.isFinite(envDefaultLimitRaw) && envDefaultLimitRaw > 0
                    ? envDefaultLimitRaw
                    : 200;
            const envMaxLimitRaw = Number.parseInt(
                String(process.env.PREVIEWS_MAX_LIMIT || '0'),
                10,
            );
            const effectiveMaxLimit =
                Number.isFinite(envMaxLimitRaw) && envMaxLimitRaw > 0
                    ? envMaxLimitRaw
                    : Math.max(DEFAULT_MAX_PREVIEWS_LIMIT, envDefaultLimit);

            // Строгая валидация limit: не допускаем 0 (обход лимита) и отрицательных значений
            const rawLimitStr =
                req.query.limit !== undefined
                    ? String(req.query.limit).trim()
                    : '';
            let requestedLimit;
            if (rawLimitStr === '') {
                requestedLimit = Math.min(envDefaultLimit, effectiveMaxLimit);
            } else {
                if (!/^\d+$/.test(rawLimitStr)) {
                    return res.status(400).json({
                        error: 'Некорректный параметр limit',
                    });
                }
                const parsedLimit = Number.parseInt(rawLimitStr, 10);
                if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1) {
                    return res.status(400).json({
                        error: 'Параметр limit должен быть положительным целым числом',
                    });
                }
                requestedLimit = Math.min(parsedLimit, effectiveMaxLimit);
            }

            const rawOffsetStr =
                req.query.offset !== undefined
                    ? String(req.query.offset).trim()
                    : '';
            if (rawOffsetStr !== '' && !/^\d+$/.test(rawOffsetStr)) {
                return res.status(400).json({
                    error: 'Некорректный параметр offset',
                });
            }
            const offset =
                parseNonNegativeInt(req.query.offset) ??
                parseNonNegativeInt(req.query.continuationToken) ??
                0;
            const includeDeletedRequested = String(
                req.query.includeDeleted || '',
            ).trim();
            const includeDeletedByRole = canEdit;
            const includeDeleted =
                includeDeletedByRole &&
                ['1', 'true', 'yes'].includes(
                    includeDeletedRequested.toLowerCase(),
                );
            const includeHiddenGeoRequested = String(
                req.query.includeHiddenGeo || '',
            ).trim();
            const includeHiddenGeo =
                canEdit &&
                ['1', 'true', 'yes'].includes(
                    includeHiddenGeoRequested.toLowerCase(),
                );
            const rawType = String(req.query.type || '')
                .trim()
                .toLowerCase();
            const filterType =
                rawType === 'video'
                    ? 'video'
                    : rawType === 'photo'
                      ? 'photo'
                      : 'all';

            const cardDetailsPromise = loadCardDetails(
                normalizedPrefix,
                activeCard,
            );
            const geoCountPromise = loadGeoCountForFolder
                ? Promise.resolve(
                      loadGeoCountForFolder(normalizedPrefix),
                  ).catch(() => null)
                : Promise.resolve(null);

            const [folderItems, cardDetails, folderGeoCountRaw] =
                await Promise.all([
                    loadFolderPreviews(normalizedPrefix),
                    cardDetailsPromise,
                    geoCountPromise,
                ]);
            const mapCard = cardDetails || activeCard || null;
            const mapEnabled = mapCard?.mapEnabled !== false;
            const exposeGeo = mapEnabled || includeHiddenGeo;

            // фильтруем и сортируем весь список (дёшево), подписываем только страницу
            const entries = [];
            let photoTotal = 0;
            let videoTotal = 0;
            for (const obj of folderItems) {
                const { base: rawBase } = splitFileName(obj.key);
                const softDeleteMeta = parseSoftDeleteBase(rawBase);
                if (softDeleteMeta && !includeDeleted) {
                    continue;
                }

                const displayBase =
                    softDeleteMeta?.originalBase || String(rawBase || '');
                const isVideo = displayBase.startsWith('video_');
                if (!softDeleteMeta) {
                    if (isVideo) {
                        videoTotal += 1;
                    } else {
                        photoTotal += 1;
                    }
                }
                entries.push({
                    obj,
                    softDeleteMeta,
                    index: parseNumericIndexFromBase(displayBase) ?? 0,
                    isVideo,
                    name: isVideo
                        ? displayBase.replace(/^video_/, '')
                        : displayBase,
                });
            }
            entries.sort(
                (a, b) =>
                    a.index - b.index || a.obj.key.localeCompare(b.obj.key),
            );

            const allTotal = entries.length;
            const filteredEntries =
                filterType === 'video'
                    ? entries.filter((entry) => entry.isVideo)
                    : filterType === 'photo'
                      ? entries.filter((entry) => !entry.isVideo)
                      : entries;
            const total = filteredEntries.length;
            const page = filteredEntries.slice(offset, offset + requestedLimit);

            const isPrefetch =
                req.query.prefetch === '1' || req.get('x-prefetch') === '1';
            const viewerId = req.session?.user?.id;

            const metadataPromise = loadPreviewMetadata(
                page.map((entry) => ({
                    key: entry.obj.key,
                    etag: entry.obj.etag,
                })),
                { includeLocation: exposeGeo },
            ).catch((err) => {
                console.error(
                    'Failed to read media dimensions',
                    redactSecrets(err?.message || err),
                );
                return new Map();
            });

            const signedUrlsPromise = mapWithConcurrency(
                page,
                SIGN_URL_CONCURRENCY,
                async (entry) =>
                    signStableUrl(entry.obj.key, entry.obj.etag).catch(
                        () => null,
                    ),
            );

            const [metadataByKey, signedUrls] = await Promise.all([
                metadataPromise,
                signedUrlsPromise,
            ]);
            const title =
                offset === 0
                    ? cardDetails?.title || activeCard?.title || null
                    : null;

            let signedCount = 0;
            const items = page.map((entry, idx) => {
                const { obj, softDeleteMeta } = entry;
                const url = signedUrls[idx] || null;
                if (url) {
                    signedCount += 1;
                }
                const size = metadataByKey.get(obj.key) || null;

                const deleteDueAt = softDeleteMeta?.deleteAt || null;
                const deleteDaysLeft = deleteDueAt
                    ? Math.max(
                          0,
                          Math.ceil(
                              (deleteDueAt.getTime() - Date.now()) / DAY_MS,
                          ),
                      )
                    : null;

                return {
                    key: obj.key,
                    url,
                    etag: obj.etag || null,
                    index: entry.index,
                    size: obj.size || 0,
                    width: size?.width || null,
                    height: size?.height || null,
                    durationSec: size?.durationSec ?? null,
                    takenAt: size?.takenAt || null,
                    cameraModel: size?.cameraModel || null,
                    fileSize: size?.fileSize ?? null,
                    uploadedAt: size?.uploadedAt || null,
                    uploaderName: size?.uploaderName || null,
                    latitude: exposeGeo ? (size?.latitude ?? null) : null,
                    longitude: exposeGeo ? (size?.longitude ?? null) : null,
                    viewsCount: size?.viewsCount ?? 0,
                    caption: size?.caption ?? null,
                    captionUpdatedBy: size?.captionUpdatedBy ?? null,
                    lastModified: obj.lastModified || null,
                    isVideo: entry.isVideo,
                    mediaType: entry.isVideo ? 'video' : 'photo',
                    name: entry.name,
                    isPendingDeletion: Boolean(softDeleteMeta),
                    deleteDueAt: deleteDueAt ? deleteDueAt.toISOString() : null,
                    deleteDaysLeft,
                };
            });

            // Отмечаем альбом просмотренным только ПОСЛЕ успешной подписи URL:
            // если в альбоме есть элементы, но ни один URL не удалось подписать,
            // счётчик новых не сбрасывается.
            const signingSucceeded = items.length === 0 || signedCount > 0;
            if (offset === 0 && !isPrefetch && signingSucceeded) {
                if (filterType === 'all') {
                    recordAction(req, 'Открыл папку', normalizedPrefix, {
                        notify: false,
                        meta: { folder: normalizedPrefix },
                    });
                }
                if (viewerId !== undefined && viewerId !== null) {
                    await Promise.resolve(
                        recordAlbumViewed(viewerId, normalizedPrefix),
                    ).catch((viewErr) => {
                        console.error(
                            'Failed to mark album viewed',
                            normalizedPrefix,
                            redactSecrets(viewErr?.message || viewErr),
                        );
                    });
                }
            }

            const nextOffset =
                offset + page.length < total ? offset + page.length : null;
            const resolvedGeoCount = !exposeGeo
                ? 0
                : folderGeoCountRaw !== null && folderGeoCountRaw !== undefined
                  ? Math.max(0, Number(folderGeoCountRaw) || 0)
                  : items.filter(
                        (item) =>
                            !item.isPendingDeletion &&
                            item.latitude !== null &&
                            item.longitude !== null,
                    ).length;

            res.json({
                items,
                title,
                total,
                allTotal,
                photoTotal,
                videoTotal,
                nextOffset,
                isTruncated: nextOffset !== null,
                nextContinuationToken:
                    nextOffset !== null ? String(nextOffset) : null,
                map: {
                    enabled: mapEnabled,
                    lat: exposeGeo ? (mapCard?.mapLat ?? null) : null,
                    lon: exposeGeo ? (mapCard?.mapLon ?? null) : null,
                    label: exposeGeo ? mapCard?.mapLabel || null : null,
                    geoCount: resolvedGeoCount,
                },
                mapConfig: loadMapConfig(),
            });
        } catch (err) {
            console.error(
                'previews error:',
                redactSecrets(err?.message || err),
            );
            // детали (бакет, ключи S3) только в лог, клиенту общий текст
            res.status(500).json({ error: 'Internal error' });
            logAction(
                req,
                'Previews error',
                `${safeErrorSummary(err)} #gallery.js #previews #error`,
            );
        }
    });

    // GET /api/gallery/download?key=... — скачать оригинал (фото или видео; для
    // старых видео без original_video — лучшее доступное качество video_*).
    // Ссылка на S3 подписывается в момент нажатия, поэтому кнопка HD работает,
    // сколько бы медиа ни было открыто (ссылки из /original живут 3 минуты).
    router.get('/download', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const media = parseMediaKey(req.query.key);
            if (!media) {
                return res.status(400).json({ error: 'Некорректный key' });
            }
            const canEdit = isEditorOrAdminSession(req);
            if (media.isSoftDeleted && !canEdit) {
                return res.status(404).json({ error: 'Файл не найден' });
            }
            if (!canEdit) {
                const activeCard = await lookupActiveCard(media.folderPath);
                if (!activeCard) {
                    return res.status(404).json({ error: 'Файл не найден' });
                }
            }

            const entry = await loadMediaEntry(
                media.folderPath,
                media.baseNameOnly,
            );
            if (!entry) {
                return res.status(404).json({ error: 'Файл не найден' });
            }

            let targetKey = null;
            if (media.isVideo) {
                if (entry.o) {
                    targetKey = entry.o;
                } else {
                    const size = VIDEO_SIZES.find((s) =>
                        (entry.v || []).includes(s),
                    );
                    const bareBase = media.baseNameOnly.replace(/^video_/, '');
                    targetKey = size
                        ? `video_${size}/${media.folderPath}/${bareBase}.mp4`
                        : null;
                }
            } else {
                targetKey = entry.o || null;
            }
            if (!targetKey) {
                return res.status(404).json({ error: 'Файл не найден' });
            }

            const downloadFilename = path.posix.basename(targetKey);
            const signDownloadUrl =
                deps.getSignedUrlForKey || getSignedUrlForKey;
            const url = await signDownloadUrl(
                targetKey,
                media.isVideo ? VIDEO_URL_TTL_SEC : ORIGINAL_URL_TTL_SEC,
                { skipHead: true, downloadFilename },
            );
            logAction(req, 'Открыл оригинал', targetKey, {
                notify: false,
                meta: { key: targetKey },
            });
            return res.redirect(url);
        } catch (err) {
            console.error(
                'download error:',
                redactSecrets(err?.message || err),
            );
            return res.status(500).json({ error: 'Internal error' });
        }
    });

    const signPayloadDeps = {
        getStableSignedUrl: signStableUrl,
        getSignedUrlForKey: signUrl,
    };

    async function handleSingleMediaRequest(req, res) {
        try {
            res.set('Cache-Control', 'no-store');
            if (!req.query.key) {
                return res.status(400).json({ error: 'key required' });
            }
            const media = parseMediaKey(req.query.key);
            if (!media) {
                return res.status(400).json({
                    error: 'Некорректный key. Используйте формат "year/category/file.ext"',
                });
            }
            const canEdit = isEditorOrAdminSession(req);
            if (media.isSoftDeleted && !canEdit) {
                return res.status(404).json({ error: 'Файл не найден' });
            }
            let activeCard = null;
            if (!canEdit) {
                activeCard = await lookupActiveCard(media.folderPath);
                if (!activeCard) {
                    return res.status(404).json({ error: 'Файл не найден' });
                }
            }

            const [entry, cardDetails] = await Promise.all([
                loadMediaEntry(media.folderPath, media.baseNameOnly),
                loadCardDetails(media.folderPath, activeCard),
            ]);
            if (!entry) {
                return res.status(404).json({ error: 'Файл не найден' });
            }

            const mapCard = cardDetails || activeCard || null;
            const includeLocation = mapCard?.mapEnabled !== false;
            const previewKey = `${PREVIEW_ROOT}${media.folderPath}/${media.baseNameOnly}.webp`;
            const metaMap = await loadPreviewMetadata(
                [{ key: previewKey, etag: entry.e || null }],
                { includeUploader: true, includeLocation },
            ).catch(() => new Map());
            const rawMeta = metaMap?.get(previewKey) || null;
            const meta =
                rawMeta && !includeLocation
                    ? { ...rawMeta, latitude: null, longitude: null }
                    : rawMeta;

            const payload = await buildOriginalPayload(
                media,
                entry,
                meta,
                signPayloadDeps,
            );
            return res.json(payload);
        } catch (err) {
            console.error(
                'original error:',
                redactSecrets(err?.message || err),
            );
            res.status(500).json({ error: 'Internal error' });
            recordAction(
                req,
                'Original error',
                `${safeErrorSummary(err)} #gallery.js #error`,
            );
        }
    }

    // GET /api/gallery/original?key=... и алиас GET /api/gallery/media?key=...
    // Ссылки строятся по индексу медиа папки (Redis), без запросов к S3.
    router.get('/original', handleSingleMediaRequest);
    router.get('/media', handleSingleMediaRequest);

    async function handleBatchMediaRequest(req, res, rawKeysSource, maxBatch) {
        res.set('Cache-Control', 'no-store');
        try {
            const rawParts = [];
            if (Array.isArray(rawKeysSource)) {
                for (const part of rawKeysSource) {
                    if (typeof part === 'string') {
                        rawParts.push(...part.split(','));
                    }
                }
            } else if (rawKeysSource !== undefined && rawKeysSource !== null) {
                rawParts.push(...String(rawKeysSource || '').split(','));
            }

            const rawKeys = [
                ...new Set(rawParts.map((k) => k.trim()).filter(Boolean)),
            ];
            if (rawKeys.length === 0 || rawKeys.length > maxBatch) {
                return res.status(400).json({
                    error: `Передайте от 1 до ${maxBatch} ключей в параметре keys`,
                });
            }

            const canEdit = isEditorOrAdminSession(req);
            const parsedList = [];
            for (const rawKey of rawKeys) {
                const media = parseMediaKey(rawKey);
                if (!media) {
                    return res.status(400).json({
                        error: 'Некорректный key. Используйте формат "year/category/file.ext"',
                    });
                }
                parsedList.push({ rawKey, media });
            }

            const items = {};
            const byFolder = new Map();
            for (const record of parsedList) {
                // Обычным пользователям скрываем soft-deleted элементы
                if (record.media.isSoftDeleted && !canEdit) {
                    items[record.rawKey] = null;
                    continue;
                }
                const list = byFolder.get(record.media.folderPath) || [];
                list.push(record);
                byFolder.set(record.media.folderPath, list);
            }

            const folderCards = new Map();
            const allowedFolders = new Set();
            if (!canEdit && byFolder.size > 0) {
                await Promise.all(
                    Array.from(byFolder.keys()).map(async (folderPath) => {
                        const activeCard = await lookupActiveCard(folderPath);
                        if (activeCard) {
                            allowedFolders.add(folderPath);
                            folderCards.set(folderPath, activeCard);
                        }
                    }),
                );
                if (allowedFolders.size === 0) {
                    res.set('Cache-Control', 'no-store');
                    return res.status(404).json({
                        error: 'Альбом не найден',
                        code: 'ALBUM_NOT_FOUND',
                    });
                }
            }

            const foldersToResolve = Array.from(byFolder.keys()).filter(
                (folderPath) => canEdit || allowedFolders.has(folderPath),
            );
            const folderMapEnabled = new Map();
            const cardDetailsPromise = Promise.all(
                foldersToResolve.map(async (folderPath) => {
                    const fallbackCard = folderCards.get(folderPath) || null;
                    const cardDetails = await loadCardDetails(
                        folderPath,
                        fallbackCard,
                    );
                    const mapCard = cardDetails || fallbackCard || null;
                    folderMapEnabled.set(
                        folderPath,
                        mapCard?.mapEnabled !== false,
                    );
                }),
            );

            const resolvedRecords = [];
            await Promise.all([
                cardDetailsPromise,
                ...Array.from(byFolder.entries()).map(
                    async ([folderPath, records]) => {
                        if (!canEdit && !allowedFolders.has(folderPath)) {
                            for (const record of records) {
                                items[record.rawKey] = null;
                            }
                            return;
                        }
                        const bases = records.map((r) => r.media.baseNameOnly);
                        let batch = await loadMediaIndexBatch(
                            folderPath,
                            bases,
                        );

                        if (!batch.built) {
                            // Однократная сборка индекса через folderListing.js,
                            // затем батч-чтение всех ключей за один HMGET
                            await loadMediaEntry(folderPath, bases[0]);
                            batch = await loadMediaIndexBatch(
                                folderPath,
                                bases,
                            );
                        }

                        await Promise.all(
                            records.map(async (record) => {
                                const entry = batch.built
                                    ? batch.entries.get(
                                          record.media.baseNameOnly,
                                      )
                                    : await loadMediaEntry(
                                          folderPath,
                                          record.media.baseNameOnly,
                                      );
                                if (!entry) {
                                    items[record.rawKey] = null;
                                    return;
                                }
                                const previewKey = `${PREVIEW_ROOT}${folderPath}/${record.media.baseNameOnly}.webp`;
                                resolvedRecords.push({
                                    record,
                                    entry,
                                    previewKey,
                                });
                            }),
                        );
                    },
                ),
            ]);

            const withLocationRecords = [];
            const withoutLocationRecords = [];
            for (const rec of resolvedRecords) {
                if (
                    folderMapEnabled.get(rec.record.media.folderPath) !== false
                ) {
                    withLocationRecords.push(rec);
                } else {
                    withoutLocationRecords.push(rec);
                }
            }

            const [withLocMetaMap, withoutLocMetaMap] = await Promise.all([
                withLocationRecords.length > 0
                    ? loadPreviewMetadata(
                          withLocationRecords.map(({ previewKey, entry }) => ({
                              key: previewKey,
                              etag: entry.e || null,
                          })),
                          { includeUploader: true, includeLocation: true },
                      ).catch(() => new Map())
                    : Promise.resolve(new Map()),
                withoutLocationRecords.length > 0
                    ? loadPreviewMetadata(
                          withoutLocationRecords.map(
                              ({ previewKey, entry }) => ({
                                  key: previewKey,
                                  etag: entry.e || null,
                              }),
                          ),
                          { includeUploader: true, includeLocation: false },
                      ).catch(() => new Map())
                    : Promise.resolve(new Map()),
            ]);

            const metaMap = new Map([...withLocMetaMap, ...withoutLocMetaMap]);

            await Promise.all(
                resolvedRecords.map(async ({ record, entry, previewKey }) => {
                    const includeLocation =
                        folderMapEnabled.get(record.media.folderPath) !== false;
                    const rawMeta = metaMap?.get(previewKey) || null;
                    const meta =
                        rawMeta && !includeLocation
                            ? { ...rawMeta, latitude: null, longitude: null }
                            : rawMeta;
                    items[record.rawKey] = await buildOriginalPayload(
                        record.media,
                        entry,
                        meta,
                        signPayloadDeps,
                    );
                }),
            );

            res.set('Cache-Control', 'no-store');
            return res.json({ status: 'success', items });
        } catch (err) {
            console.error(
                'originals batch error:',
                redactSecrets(err?.message || err),
            );
            res.status(500).json({ error: 'Internal error' });
            recordAction(
                req,
                'Originals batch error',
                `${safeErrorSummary(err)} #gallery.js #originals #error`,
            );
        }
    }

    // GET /api/gallery/originals?keys=k1,k2,... (максимум 10 ключей)
    // Батч-чтение из Redis HMGET для быстрого предзагруза в Lightbox.
    router.get('/originals', (req, res) =>
        handleBatchMediaRequest(req, res, req.query.keys, MAX_ORIGINALS_BATCH),
    );

    // POST /api/gallery/media-batch { keys: [...] } — алиас батч-чтения метаданных
    router.post('/media-batch', (req, res) =>
        handleBatchMediaRequest(
            req,
            res,
            req.body?.keys ?? req.query.keys,
            MAX_MEDIA_BATCH,
        ),
    );

    // GET /api/gallery/map?path=year/category — данные Карты воспоминаний (все роли, строго map_enabled = true)
    router.get('/map', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const rawPath = req.query.path;
            let targetFolderPath = null;
            if (rawPath !== undefined && String(rawPath).trim() !== '') {
                const parsed = parseCardPath(rawPath);
                if (!parsed) {
                    return res.status(400).json({
                        error: 'Некорректный path. Используйте формат "year/category"',
                    });
                }
                targetFolderPath = parsed.path;
            }

            await ensureDbSchema();
            const mapConfig = loadMapConfig();

            const allCards = await loadCards();
            const scopedCards = targetFolderPath
                ? allCards.filter((card) => card.path === targetFolderPath)
                : allCards;

            if (targetFolderPath && scopedCards.length === 0) {
                return res.status(404).json({
                    error: 'Альбом не найден',
                    code: 'ALBUM_NOT_FOUND',
                });
            }

            const enabledCards = scopedCards.filter(
                (card) => card.mapEnabled !== false,
            );
            if (enabledCards.length === 0) {
                return res.json({
                    items: [],
                    albumPins: [],
                    config: mapConfig,
                    totals: { geoItems: 0, albumPins: 0, mappedAlbums: 0 },
                });
            }

            const cardByPath = new Map(
                enabledCards.map((card) => [card.path, card]),
            );

            const geoSql = targetFolderPath
                ? `SELECT m.preview_key, m.etag, m.folder_path, m.taken_at, m.latitude, m.longitude
                   FROM public.media_metadata m
                   INNER JOIN public.cards c ON c.path = m.folder_path
                   WHERE c.map_enabled = true
                     AND m.folder_path = $1
                     AND m.latitude IS NOT NULL
                     AND m.longitude IS NOT NULL
                     AND m.preview_key NOT LIKE '%/delete\\_%' ESCAPE '\\'
                   ORDER BY m.taken_at DESC NULLS LAST, m.created_at DESC, m.preview_key ASC`
                : `SELECT m.preview_key, m.etag, m.folder_path, m.taken_at, m.latitude, m.longitude
                   FROM public.media_metadata m
                   INNER JOIN public.cards c ON c.path = m.folder_path
                   WHERE c.map_enabled = true
                     AND m.latitude IS NOT NULL
                     AND m.longitude IS NOT NULL
                     AND m.preview_key NOT LIKE '%/delete\\_%' ESCAPE '\\'
                   ORDER BY m.taken_at DESC NULLS LAST, m.created_at DESC, m.preview_key ASC`;

            const geoRes = await queryFn(
                geoSql,
                targetFolderPath ? [targetFolderPath] : [],
            ).catch((err) => {
                if (err?.code === '42P01' || err?.code === '42703') {
                    return { rows: [] };
                }
                throw err;
            });

            const items = [];
            const geoCountByFolder = new Map();
            for (const row of geoRes?.rows || []) {
                const key = String(row?.preview_key || '').trim();
                const folderPath = String(row?.folder_path || '').trim();
                const card = cardByPath.get(folderPath);
                if (!key || !card) {
                    continue;
                }
                const { base: rawBase } = splitFileName(key);
                if (
                    !rawBase ||
                    rawBase.startsWith('delete_') ||
                    parseSoftDeleteBase(rawBase)
                ) {
                    continue;
                }
                const coords = normalizeMediaCoordinates(
                    row.latitude,
                    row.longitude,
                );
                if (coords.latitude === null || coords.longitude === null) {
                    continue;
                }
                geoCountByFolder.set(
                    folderPath,
                    (geoCountByFolder.get(folderPath) || 0) + 1,
                );
                items.push({
                    key,
                    etag: row.etag || null,
                    folderPath,
                    albumTitle: card.title,
                    albumYear: Number(card.year) || 0,
                    isVideo: rawBase.startsWith('video_'),
                    takenAt: row.taken_at
                        ? new Date(row.taken_at).toISOString()
                        : null,
                    latitude: coords.latitude,
                    longitude: coords.longitude,
                    url: null,
                });
            }

            // Быстрая подпись на 1 vCPU: 1 представитель на ячейку ~0.01° + добор до 400 элементов
            const indicesToSign = [];
            const selectedSet = new Set();
            const seenCells = new Set();
            for (
                let i = 0;
                i < items.length && indicesToSign.length < MAP_SIGN_LIMIT;
                i += 1
            ) {
                const cell = `${Math.round(items[i].latitude * 100)},${Math.round(items[i].longitude * 100)}`;
                if (!seenCells.has(cell)) {
                    seenCells.add(cell);
                    selectedSet.add(i);
                    indicesToSign.push(i);
                }
            }
            for (
                let i = 0;
                i < items.length && indicesToSign.length < MAP_SIGN_LIMIT;
                i += 1
            ) {
                if (!selectedSet.has(i)) {
                    selectedSet.add(i);
                    indicesToSign.push(i);
                }
            }

            const pinCards = enabledCards.filter(
                (card) => card.mapLat !== null && card.mapLon !== null,
            );

            const [signedItemUrls, signedPinUrls] = await Promise.all([
                mapWithConcurrency(
                    indicesToSign,
                    SIGN_URL_CONCURRENCY,
                    async (idx) =>
                        signStableUrl(
                            items[idx].key,
                            items[idx].etag || '',
                        ).catch(() => null),
                ),
                mapWithConcurrency(
                    pinCards,
                    SIGN_URL_CONCURRENCY,
                    async (card) => {
                        const pk = normalizePreviewKeyForS3(card.previewKey);
                        if (!pk) {
                            return null;
                        }
                        return signStableUrl(pk, card.previewEtag || '').catch(
                            () => null,
                        );
                    },
                ),
            ]);

            for (let i = 0; i < indicesToSign.length; i += 1) {
                items[indicesToSign[i]].url = signedItemUrls[i] || null;
            }

            const albumPins = pinCards.map((card, idx) => {
                const totalMedia = Math.max(0, Number(card.imageCount) || 0);
                const videoCount = Math.max(
                    0,
                    Math.min(totalMedia, Number(card.videoCount) || 0),
                );
                const photoCount = Math.max(0, totalMedia - videoCount);
                const previewKey = normalizePreviewKeyForS3(card.previewKey);
                return {
                    folderPath: card.path,
                    title: card.title,
                    year: Number(card.year) || 0,
                    photoCount,
                    videoCount,
                    geoCount: geoCountByFolder.get(card.path) || 0,
                    mapLat: card.mapLat,
                    mapLon: card.mapLon,
                    mapLabel: card.mapLabel || null,
                    previewKey,
                    previewEtag: card.previewEtag || null,
                    coverUrl: signedPinUrls[idx] || null,
                };
            });

            const mappedFolders = new Set([
                ...geoCountByFolder.keys(),
                ...albumPins.map((pin) => pin.folderPath),
            ]);

            return res.json({
                items,
                albumPins,
                config: mapConfig,
                totals: {
                    geoItems: items.length,
                    albumPins: albumPins.length,
                    mappedAlbums: mappedFolders.size,
                },
            });
        } catch (err) {
            console.error(
                'gallery map error:',
                redactSecrets(err?.message || err),
            );
            return res.status(500).json({ error: 'Internal error' });
        }
    });

    // GET /api/gallery/places — сохранённые стандартные места (все активные роли)
    router.get('/places', async (req, res) => {
        void req;
        res.set('Cache-Control', 'no-store');
        try {
            const storedPlaces = await loadSavedPlaces();
            const places = (storedPlaces || []).map(serializeSavedPlace);
            return res.json({ places });
        } catch (err) {
            console.error(
                'saved places list error:',
                redactSecrets(err?.message || err),
            );
            return res.status(500).json({ error: 'Internal error' });
        }
    });

    // GET /api/gallery/map/place — галерея фотографий и видео в заданном месте/радиусе (все роли, строго map_enabled = true)
    router.get('/map/place', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const placeIdParsed = parseStrictIntParam(req.query.placeId);
            if (
                placeIdParsed.provided &&
                (!Number.isInteger(placeIdParsed.value) ||
                    placeIdParsed.value < 1 ||
                    placeIdParsed.value > INT4_MAX)
            ) {
                return res
                    .status(400)
                    .json({ error: 'Некорректный параметр placeId' });
            }

            let targetFolderPath = null;
            if (
                req.query.path !== undefined &&
                String(req.query.path).trim() !== ''
            ) {
                const parsedPath = parseCardPath(req.query.path);
                if (!parsedPath) {
                    return res.status(400).json({
                        error: 'Некорректный path. Используйте формат "year/category"',
                    });
                }
                targetFolderPath = parsedPath.path;
            }

            const rawType = String(req.query.type || '')
                .trim()
                .toLowerCase();
            if (
                rawType !== '' &&
                rawType !== 'all' &&
                rawType !== 'photo' &&
                rawType !== 'video'
            ) {
                return res.status(400).json({
                    error: 'Некорректный параметр type (all|photo|video)',
                });
            }
            const filterType =
                rawType === 'photo' || rawType === 'video' ? rawType : 'all';

            const limitParsed = parseStrictIntParam(req.query.limit);
            const limit = limitParsed.provided
                ? limitParsed.value
                : PLACE_GALLERY_DEFAULT_LIMIT;
            if (
                !Number.isInteger(limit) ||
                limit < 1 ||
                limit > PLACE_GALLERY_MAX_LIMIT
            ) {
                return res.status(400).json({
                    error: `Некорректный параметр limit (1..${PLACE_GALLERY_MAX_LIMIT})`,
                });
            }

            const offsetParsed = parseStrictIntParam(req.query.offset);
            const offset = offsetParsed.provided ? offsetParsed.value : 0;
            if (!Number.isInteger(offset) || offset < 0) {
                return res
                    .status(400)
                    .json({ error: 'Некорректный параметр offset (>= 0)' });
            }

            const sanitizedLabel = sanitizePlaceLabelParam(req.query.label);

            let savedPlace = null;
            let centerLat = null;
            let centerLon = null;
            let defaultRadiusM = DEFAULT_PLACE_RADIUS_M;

            if (placeIdParsed.provided) {
                await ensureDbSchema();
                savedPlace = await loadSavedPlaceById(placeIdParsed.value);
                if (!savedPlace) {
                    return res.status(404).json({ error: 'Место не найдено' });
                }
                const placeCoords = normalizeMediaCoordinates(
                    savedPlace.latitude,
                    savedPlace.longitude,
                );
                if (
                    placeCoords.latitude === null ||
                    placeCoords.longitude === null
                ) {
                    return res.status(404).json({ error: 'Место не найдено' });
                }
                centerLat = placeCoords.latitude;
                centerLon = placeCoords.longitude;
                defaultRadiusM = savedPlace.radiusM || DEFAULT_PLACE_RADIUS_M;
            } else {
                const latParsed = parseFiniteNumberParam(req.query.lat);
                const lonParsed = parseFiniteNumberParam(req.query.lon);
                if (!latParsed.provided || !lonParsed.provided) {
                    return res.status(400).json({
                        error: 'Укажите placeId или координаты lat и lon',
                    });
                }
                const coords = normalizeMediaCoordinates(
                    latParsed.value,
                    lonParsed.value,
                );
                if (coords.latitude === null || coords.longitude === null) {
                    return res.status(400).json({
                        error: 'Некорректные координаты lat/lon',
                    });
                }
                centerLat = coords.latitude;
                centerLon = coords.longitude;
            }

            const radiusRes = parseRadiusMetersParam(
                req.query.radiusM,
                req.query.radiusKm,
                defaultRadiusM,
            );
            if (!radiusRes.ok) {
                return res.status(400).json({ error: radiusRes.error });
            }
            const radiusM = radiusRes.value;

            if (!placeIdParsed.provided) {
                await ensureDbSchema();
            }

            const bbox = computeGeoBoundingBox(centerLat, centerLon, radiusM);
            const params = [
                centerLat,
                centerLon,
                bbox.minLat,
                bbox.maxLat,
                radiusM,
            ];

            let lonWhereSql = '';
            if (!bbox.spansAllLongitudes) {
                if (bbox.wrapsAntimeridian) {
                    params.push(bbox.westMinLon, bbox.eastMaxLon);
                    lonWhereSql = `AND (m.longitude >= $${params.length - 1} OR m.longitude <= $${params.length})`;
                } else {
                    params.push(bbox.minLon, bbox.maxLon);
                    lonWhereSql = `AND m.longitude BETWEEN $${params.length - 1} AND $${params.length}`;
                }
            }

            let folderWhereSql = '';
            if (targetFolderPath) {
                params.push(targetFolderPath);
                folderWhereSql = `AND m.folder_path = $${params.length}`;
            }

            const haversineSql = `(6371000.0 * 2.0 * ASIN(SQRT(LEAST(1.0, GREATEST(0.0,
                POWER(SIN(RADIANS(m.latitude - $1) / 2.0), 2) +
                COS(RADIANS($1)) * COS(RADIANS(m.latitude)) *
                POWER(SIN(RADIANS(m.longitude - $2) / 2.0), 2)
            )))))`;

            const queryPromise = queryFn(
                `SELECT
                     m.preview_key,
                     m.etag,
                     m.folder_path,
                     m.duration_sec,
                     m.taken_at,
                     m.camera_model,
                     m.file_size,
                     m.created_at,
                     m.latitude,
                     m.longitude,
                     m.views_count,
                     m.caption,
                     m.caption_updated_by,
                     c.title AS album_title,
                     c.year AS album_year,
                     c.map_enabled,
                     d.width,
                     d.height,
                     u.username AS uploader_name,
                     ${haversineSql} AS distance_m
                 FROM public.media_metadata m
                 INNER JOIN public.cards c ON c.path = m.folder_path
                 LEFT JOIN public.media_dimensions d ON d.etag = m.etag
                 LEFT JOIN public.users u
                     ON u.id = m.uploader_user_id AND u.is_active = true
                 WHERE c.map_enabled = true
                   AND m.latitude IS NOT NULL
                   AND m.longitude IS NOT NULL
                   AND m.preview_key NOT LIKE '%/delete\\_%' ESCAPE '\\'
                   AND m.latitude BETWEEN $3 AND $4
                   ${lonWhereSql}
                   ${folderWhereSql}
                   AND ${haversineSql} <= $5
                 ORDER BY m.taken_at DESC NULLS LAST, m.created_at DESC, m.preview_key ASC
                 LIMIT ${PLACE_GALLERY_SQL_MAX_ROWS}`,
                params,
            ).catch((err) => {
                if (err?.code === '42P01' || err?.code === '42703') {
                    return { rows: [] };
                }
                throw err;
            });

            const savedPlacesPromise = savedPlace
                ? Promise.resolve([])
                : Promise.resolve(loadSavedPlaces()).catch(() => []);

            const [geoRes, allSavedPlaces] = await Promise.all([
                queryPromise,
                savedPlacesPromise,
            ]);

            let matchedSavedPlace = null;
            if (!savedPlace && Array.isArray(allSavedPlaces)) {
                let bestDist = Infinity;
                for (const candidate of allSavedPlaces) {
                    const cCoords = normalizeMediaCoordinates(
                        candidate?.latitude,
                        candidate?.longitude,
                    );
                    if (
                        cCoords.latitude === null ||
                        cCoords.longitude === null
                    ) {
                        continue;
                    }
                    const thresholdM = Math.max(
                        Number(candidate?.radiusM) || 0,
                        PLACE_GALLERY_MATCH_MIN_RADIUS_M,
                    );
                    const dist = haversineMeters(
                        centerLat,
                        centerLon,
                        cCoords.latitude,
                        cCoords.longitude,
                    );
                    if (dist <= thresholdM && dist < bestDist) {
                        bestDist = dist;
                        matchedSavedPlace = candidate;
                    }
                }
            }

            const matchedEntries = [];
            let photoTotal = 0;
            let videoTotal = 0;

            for (const row of geoRes?.rows || []) {
                if (row?.map_enabled === false) {
                    continue;
                }
                const key = String(row?.preview_key || '').trim();
                const folderPath = String(row?.folder_path || '').trim();
                if (!key || !folderPath) {
                    continue;
                }
                if (targetFolderPath && folderPath !== targetFolderPath) {
                    continue;
                }
                const { base: rawBase } = splitFileName(key);
                if (
                    !rawBase ||
                    rawBase.startsWith('delete_') ||
                    parseSoftDeleteBase(rawBase)
                ) {
                    continue;
                }
                const coords = normalizeMediaCoordinates(
                    row.latitude,
                    row.longitude,
                );
                if (coords.latitude === null || coords.longitude === null) {
                    continue;
                }
                const distM = haversineMeters(
                    centerLat,
                    centerLon,
                    coords.latitude,
                    coords.longitude,
                );
                if (!Number.isFinite(distM) || distM > radiusM) {
                    continue;
                }

                const isVideo = rawBase.startsWith('video_');
                if (isVideo) {
                    videoTotal += 1;
                } else {
                    photoTotal += 1;
                }

                const albumTitle = row.album_title || folderPath;
                const albumYear =
                    row.album_year !== null && row.album_year !== undefined
                        ? Number(row.album_year) || 0
                        : 0;

                matchedEntries.push({
                    row,
                    key,
                    folderPath,
                    albumTitle,
                    albumYear,
                    rawBase,
                    isVideo,
                    coords,
                    distanceM: Math.round(distM),
                });
            }

            const filteredEntries =
                filterType === 'video'
                    ? matchedEntries.filter((entry) => entry.isVideo)
                    : filterType === 'photo'
                      ? matchedEntries.filter((entry) => !entry.isVideo)
                      : matchedEntries;

            const albumsMap = new Map();
            for (const entry of filteredEntries) {
                const albumEntry = albumsMap.get(entry.folderPath);
                if (albumEntry) {
                    albumEntry.count += 1;
                } else {
                    albumsMap.set(entry.folderPath, {
                        folderPath: entry.folderPath,
                        title: entry.albumTitle,
                        year: entry.albumYear,
                        count: 1,
                    });
                }
            }

            const total = filteredEntries.length;
            const page = filteredEntries.slice(offset, offset + limit);

            const signedUrls = await mapWithConcurrency(
                page,
                SIGN_URL_CONCURRENCY,
                async (entry) =>
                    signStableUrl(entry.key, entry.row.etag || '').catch(
                        () => null,
                    ),
            );

            const items = page.map((entry, idx) => {
                const { row } = entry;
                return {
                    key: entry.key,
                    url: signedUrls[idx] || null,
                    etag: row.etag || null,
                    folderPath: entry.folderPath,
                    albumTitle: entry.albumTitle,
                    albumYear: entry.albumYear,
                    width: row.width ? Number(row.width) : null,
                    height: row.height ? Number(row.height) : null,
                    durationSec:
                        row.duration_sec !== null &&
                        row.duration_sec !== undefined
                            ? Number(row.duration_sec)
                            : null,
                    takenAt: row.taken_at
                        ? new Date(row.taken_at).toISOString()
                        : null,
                    cameraModel:
                        typeof row.camera_model === 'string' &&
                        row.camera_model.trim()
                            ? row.camera_model.trim()
                            : null,
                    fileSize:
                        row.file_size !== null && row.file_size !== undefined
                            ? Number(row.file_size)
                            : null,
                    uploadedAt: normalizeUploadedAt(row.created_at),
                    uploaderName:
                        typeof row.uploader_name === 'string' &&
                        row.uploader_name.trim()
                            ? row.uploader_name.trim()
                            : null,
                    latitude: entry.coords.latitude,
                    longitude: entry.coords.longitude,
                    distanceM: entry.distanceM,
                    viewsCount: Math.max(0, Number(row.views_count) || 0),
                    caption:
                        typeof row.caption === 'string' && row.caption.trim()
                            ? row.caption
                            : null,
                    captionUpdatedBy:
                        typeof row.caption_updated_by === 'string' &&
                        row.caption_updated_by.trim()
                            ? row.caption_updated_by.trim()
                            : null,
                    isVideo: entry.isVideo,
                    mediaType: entry.isVideo ? 'video' : 'photo',
                    name: entry.isVideo
                        ? entry.rawBase.replace(/^video_/, '')
                        : entry.rawBase,
                    isPendingDeletion: false,
                };
            });

            const albums = [...albumsMap.values()].sort(
                (a, b) =>
                    b.count - a.count ||
                    b.year - a.year ||
                    a.title.localeCompare(b.title),
            );
            const nextOffset =
                offset + page.length < total ? offset + page.length : null;

            const place = savedPlace
                ? {
                      id: Number(savedPlace.id),
                      name: savedPlace.name,
                      latitude: centerLat,
                      longitude: centerLon,
                      radiusM,
                      icon: savedPlace.icon ?? null,
                      matchedPlaceName: savedPlace.name,
                  }
                : {
                      id: null,
                      name: sanitizedLabel || null,
                      latitude: centerLat,
                      longitude: centerLon,
                      radiusM,
                      icon: matchedSavedPlace?.icon ?? null,
                      matchedPlaceName: matchedSavedPlace?.name || null,
                  };

            return res.json({
                place,
                items,
                total,
                photoTotal,
                videoTotal,
                offset,
                limit,
                nextOffset,
                hasMore: nextOffset !== null,
                albums,
                mapConfig: loadMapConfig(),
            });
        } catch (err) {
            console.error(
                'gallery map place error:',
                redactSecrets(err?.message || err),
            );
            return res.status(500).json({ error: 'Internal error' });
        }
    });

    // GET /api/gallery/map-tiles/:z/:x/:y — приватный прокси уличных тайлов (все авторизованные роли)
    router.get('/map-tiles/:z/:x/:y', async (req, res) => {
        try {
            const tile = await fetchMapTile(
                req.params.z,
                req.params.x,
                req.params.y,
            );
            res.set('Content-Type', tile.contentType);
            res.set('Cache-Control', MAP_TILE_CACHE_CONTROL);
            res.set('X-Content-Type-Options', 'nosniff');
            return res.status(200).send(tile.buffer);
        } catch (err) {
            res.set('Cache-Control', 'no-store');
            if (err instanceof MapTileError) {
                const status = err.httpStatus || 502;
                const message =
                    status === 400
                        ? 'Invalid tile coordinates'
                        : status === 404
                          ? 'Map tiles unavailable'
                          : 'Failed to fetch map tile';
                return res.status(status).json({ error: message });
            }
            console.error(
                'map tile proxy error:',
                redactSecrets(err?.message || err),
            );
            return res.status(502).json({ error: 'Failed to fetch map tile' });
        }
    });

    // POST /api/gallery/media-view — атомарно увеличивает счётчик просмотров фото/видео (все активные роли)
    router.post('/media-view', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const parsed = parseStrictActivePreviewKey(req.body?.key);
            if (!parsed) {
                return res.status(400).json({
                    error: 'Некорректный key. Ожидается активный preview/{year}/{category}/{file}.webp',
                });
            }

            const activeCard = await lookupActiveCard(parsed.media.folderPath);
            if (!activeCard) {
                return res.status(404).json({ error: 'Файл не найден' });
            }

            let entry = null;
            if (verifyMediaEntry) {
                entry = await verifyMediaEntry(
                    parsed.media.folderPath,
                    parsed.media.baseNameOnly,
                );
                if (!entry) {
                    return res.status(404).json({ error: 'Файл не найден' });
                }
            }

            const result = await incMediaViews(parsed.key, {
                etag: entry?.e || null,
            });
            if (!result?.ok) {
                return res.status(400).json({ error: 'Некорректный key' });
            }

            return res.json({
                ok: true,
                key: parsed.key,
                viewsCount: result.viewsCount,
            });
        } catch (err) {
            console.error(
                'media-view error:',
                redactSecrets(err?.message || err),
            );
            return res.status(500).json({ error: 'Internal error' });
        }
    });

    // PUT /api/gallery/media-caption — добавить, изменить или очистить подпись к фото/видео (все активные роли)
    router.put(
        '/media-caption',
        (req, res, next) => {
            res.set('Cache-Control', 'no-store');
            return captionRateLimiter(req, res, next);
        },
        async (req, res) => {
            res.set('Cache-Control', 'no-store');
            try {
                const parsed = parseStrictActivePreviewKey(req.body?.key);
                if (!parsed) {
                    return res.status(400).json({
                        error: 'Некорректный key. Ожидается активный preview/{year}/{category}/{file}.webp',
                    });
                }

                const rawCaption =
                    typeof req.body?.caption === 'string'
                        ? stripControlAndBidi(req.body.caption)
                        : req.body?.caption;
                const sanitized = sanitizeMediaCaption(rawCaption);
                if (!sanitized.ok) {
                    return res.status(400).json({ error: sanitized.error });
                }

                const activeCard = await lookupActiveCard(
                    parsed.media.folderPath,
                );
                if (!activeCard) {
                    return res.status(404).json({ error: 'Файл не найден' });
                }

                if (typeof loadActiveFolderJobs === 'function') {
                    const busyFolders = await loadActiveFolderJobs(
                        KEY_MUTATING_JOB_TYPES,
                    );
                    if (
                        busyFolders &&
                        busyFolders.has(parsed.media.folderPath.toLowerCase())
                    ) {
                        return res.status(409).json({
                            code: 'FOLDER_BUSY',
                            error: 'Для этого альбома сейчас выполняется другая операция. Дождитесь завершения.',
                        });
                    }
                }

                let entry = null;
                if (verifyMediaEntry) {
                    entry = await verifyMediaEntry(
                        parsed.media.folderPath,
                        parsed.media.baseNameOnly,
                    );
                    if (!entry) {
                        return res
                            .status(404)
                            .json({ error: 'Файл не найден' });
                    }
                }

                const actorUsername =
                    String(
                        req.session?.user?.username || req.user?.username || '',
                    ).trim() || null;
                const result = await updateMediaCaption(
                    parsed.key,
                    sanitized.value,
                    actorUsername,
                    { etag: entry?.e || null },
                );
                if (!result?.ok) {
                    return res.status(400).json({
                        error: result?.error || 'Некорректная подпись',
                    });
                }

                recordAction(
                    req,
                    result.caption !== null
                        ? 'Обновлена подпись к медиа'
                        : 'Удалена подпись к медиа',
                    parsed.key,
                    {
                        notify: false,
                        category: 'activity',
                        meta: {
                            key: parsed.key,
                            folder: parsed.media.folderPath,
                            cleared: result.caption === null,
                        },
                    },
                );

                if (
                    typeof notifyCaption === 'function' &&
                    result.caption !== null &&
                    result.changed === true
                ) {
                    const actorUserId =
                        req.session?.user?.id ?? req.user?.id ?? null;
                    Promise.resolve()
                        .then(() =>
                            notifyCaption({
                                actorUserId,
                                actorName: actorUsername || '',
                                folderPath: parsed.media.folderPath,
                                albumTitle:
                                    activeCard?.title ||
                                    parsed.media.folderPath,
                                previewKey: parsed.key,
                            }),
                        )
                        .catch((pushErr) => {
                            console.error(
                                'media-caption push notify error:',
                                redactSecrets(pushErr?.message || pushErr),
                            );
                        });
                }

                return res.json({
                    ok: true,
                    key: parsed.key,
                    caption: result.caption,
                    captionUpdatedBy: result.captionUpdatedBy,
                });
            } catch (err) {
                console.error(
                    'media-caption error:',
                    redactSecrets(err?.message || err),
                );
                return res.status(500).json({ error: 'Internal error' });
            }
        },
    );

    // GET /api/gallery/memories/on-this-day?month=&day=&window=0&limit=24
    router.get('/memories/on-this-day', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const nowDate = new Date(nowFn());
            const currentYear = nowDate.getUTCFullYear();

            const monthParsed = parseStrictIntParam(req.query.month);
            const month = monthParsed.provided
                ? monthParsed.value
                : nowDate.getUTCMonth() + 1;
            if (!Number.isInteger(month) || month < 1 || month > 12) {
                return res
                    .status(400)
                    .json({ error: 'Некорректный параметр month (1..12)' });
            }

            const maxDay = maxDaysInMonthLeapYear(month);
            const dayParsed = parseStrictIntParam(req.query.day);
            const day = dayParsed.provided
                ? dayParsed.value
                : nowDate.getUTCDate();
            if (!Number.isInteger(day) || day < 1 || day > maxDay) {
                return res.status(400).json({
                    error: `Некорректный параметр day (1..${maxDay})`,
                });
            }

            const windowParsed = parseStrictIntParam(req.query.window);
            const windowDays = windowParsed.provided ? windowParsed.value : 0;
            if (
                !Number.isInteger(windowDays) ||
                windowDays < 0 ||
                windowDays > ON_THIS_DAY_MAX_WINDOW
            ) {
                return res.status(400).json({
                    error: `Некорректный параметр window (0..${ON_THIS_DAY_MAX_WINDOW})`,
                });
            }

            const limitParsed = parseStrictIntParam(req.query.limit);
            const limit = limitParsed.provided
                ? limitParsed.value
                : ON_THIS_DAY_DEFAULT_LIMIT;
            if (
                !Number.isInteger(limit) ||
                limit < 1 ||
                limit > ON_THIS_DAY_MAX_LIMIT
            ) {
                return res.status(400).json({
                    error: `Некорректный параметр limit (1..${ON_THIS_DAY_MAX_LIMIT})`,
                });
            }

            await ensureDbSchema();
            const windowPairs = buildOnThisDayWindowPairs(
                month,
                day,
                windowDays,
            );
            const distByPair = new Map(
                windowPairs.map((p) => [`${p.month}-${p.day}`, p.dist]),
            );

            const params = [currentYear];
            let dateMatchSql;
            if (windowPairs.length === 1) {
                params.push(windowPairs[0].month, windowPairs[0].day);
                dateMatchSql = `EXTRACT(MONTH FROM m.taken_at AT TIME ZONE 'UTC')::smallint = $2
                    AND EXTRACT(DAY FROM m.taken_at AT TIME ZONE 'UTC')::smallint = $3`;
            } else {
                const tupleSql = windowPairs
                    .map((p) => {
                        params.push(p.month, p.day);
                        return `($${params.length - 1}::smallint, $${params.length}::smallint)`;
                    })
                    .join(', ');
                dateMatchSql = `(
                    EXTRACT(MONTH FROM m.taken_at AT TIME ZONE 'UTC')::smallint,
                    EXTRACT(DAY FROM m.taken_at AT TIME ZONE 'UTC')::smallint
                ) IN (${tupleSql})`;
            }
            const fetchLimit =
                windowDays > 0
                    ? Math.min(ON_THIS_DAY_MAX_LIMIT * 2, limit * 2)
                    : limit;
            params.push(fetchLimit);

            const { rows } = await queryFn(
                `SELECT m.preview_key, m.etag, m.folder_path, m.taken_at,
                        m.caption, m.views_count,
                        c.title AS album_title,
                        d.width, d.height
                 FROM public.media_metadata m
                 INNER JOIN public.cards c ON c.path = m.folder_path
                 LEFT JOIN public.media_dimensions d ON d.etag = m.etag
                 WHERE m.taken_at IS NOT NULL
                   AND EXTRACT(YEAR FROM m.taken_at AT TIME ZONE 'UTC')::int < $1
                   AND ${dateMatchSql}
                   AND m.preview_key NOT LIKE '%/delete\\_%' ESCAPE '\\'
                 ORDER BY m.views_count DESC, (m.caption IS NOT NULL) DESC, m.taken_at DESC
                 LIMIT $${params.length}`,
                params,
            ).catch((err) => {
                if (err?.code === '42P01' || err?.code === '42703') {
                    return { rows: [] };
                }
                throw err;
            });

            const activeRows = [];
            for (const row of rows || []) {
                const key = String(row?.preview_key || '').trim();
                const { base: rawBase } = splitFileName(key);
                if (!key || !rawBase || parseSoftDeleteBase(rawBase)) {
                    continue;
                }
                const takenDate = row.taken_at ? new Date(row.taken_at) : null;
                if (!takenDate || !Number.isFinite(takenDate.getTime())) {
                    continue;
                }
                const rowYear = takenDate.getUTCFullYear();
                if (rowYear >= currentYear) {
                    continue;
                }
                const rowMonth = takenDate.getUTCMonth() + 1;
                const rowDay = takenDate.getUTCDate();
                const dist = distByPair.get(`${rowMonth}-${rowDay}`) ?? 0;
                activeRows.push({
                    row,
                    key,
                    isVideo: rawBase.startsWith('video_'),
                    takenAt: takenDate.toISOString(),
                    year: rowYear,
                    dist,
                    viewsCount: Math.max(0, Number(row.views_count) || 0),
                    hasCaption: Boolean(
                        typeof row.caption === 'string' && row.caption.trim(),
                    ),
                    takenMs: takenDate.getTime(),
                });
            }

            activeRows.sort(
                (a, b) =>
                    a.dist - b.dist ||
                    b.viewsCount - a.viewsCount ||
                    Number(b.hasCaption) - Number(a.hasCaption) ||
                    b.takenMs - a.takenMs,
            );
            const selected = activeRows.slice(0, limit);

            const signedUrls = await mapWithConcurrency(
                selected,
                SIGN_URL_CONCURRENCY,
                async (entry) =>
                    signStableUrl(entry.key, entry.row.etag || '').catch(
                        () => null,
                    ),
            );

            const groupsMap = new Map();
            for (let i = 0; i < selected.length; i += 1) {
                const entry = selected[i];
                const { row } = entry;
                const item = {
                    key: entry.key,
                    etag: row.etag || null,
                    folderPath: String(row.folder_path || ''),
                    albumTitle:
                        row.album_title || String(row.folder_path || ''),
                    url: signedUrls[i] || null,
                    width: row.width ? Number(row.width) : null,
                    height: row.height ? Number(row.height) : null,
                    isVideo: entry.isVideo,
                    takenAt: entry.takenAt,
                    caption:
                        typeof row.caption === 'string' && row.caption.trim()
                            ? row.caption
                            : null,
                    viewsCount: entry.viewsCount,
                };
                if (!groupsMap.has(entry.year)) {
                    groupsMap.set(entry.year, {
                        year: entry.year,
                        yearsAgo: currentYear - entry.year,
                        items: [],
                    });
                }
                groupsMap.get(entry.year).items.push(item);
            }

            const groups = [...groupsMap.values()].sort(
                (a, b) => b.year - a.year,
            );

            return res.json({
                month,
                day,
                total: selected.length,
                groups,
            });
        } catch (err) {
            console.error(
                'memories on-this-day error:',
                redactSecrets(err?.message || err),
            );
            return res.status(500).json({ error: 'Internal error' });
        }
    });

    // GET /api/gallery/memories/random?excludeKey=
    router.get('/memories/random', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            await ensureDbSchema();
            const rawExclude =
                typeof req.query.excludeKey === 'string'
                    ? req.query.excludeKey.trim().replace(/^\/+/, '')
                    : '';
            const excludeKey =
                rawExclude &&
                !rawExclude.includes('..') &&
                !rawExclude.includes('\\') &&
                !rawExclude.includes('\0') &&
                rawExclude.startsWith(PREVIEW_ROOT)
                    ? rawExclude
                    : null;
            const safeQuery = (sql, params) =>
                queryFn(sql, params).catch((err) => {
                    if (err?.code === '42P01' || err?.code === '42703') {
                        return { rows: [] };
                    }
                    throw err;
                });

            // Индексный двухэтапный выбор без O(N) полного скана и хеширования строк:
            // 1) выбираем альбом взвешенно по image_count из компактной таблицы cards;
            // 2) делаем индексный COUNT/OFFSET строго внутри одного folder_path
            //    (idx_media_metadata_folder_created), а LEFT JOIN media_dimensions — только для 1 строки.
            const cardsRes = await safeQuery(
                `SELECT path, title, year, map_enabled,
                        GREATEST(COALESCE(image_count, 0), 0)::int AS weight
                 FROM public.cards`,
                [],
            );
            const allCards = (cardsRes?.rows || []).filter(
                (c) => typeof c?.path === 'string' && c.path.trim() !== '',
            );

            let row = null;
            if (allCards.length > 0) {
                const excludeFolder = excludeKey
                    ? parseMediaKey(excludeKey)?.folderPath || null
                    : null;
                const poolCards = allCards.map((card) => {
                    const rawWeight = Math.max(0, Number(card.weight) || 0);
                    const adjustedWeight =
                        excludeFolder && card.path === excludeFolder
                            ? Math.max(0, rawWeight - 1)
                            : rawWeight;
                    return { card, adjustedWeight };
                });

                const preferred = poolCards.filter(
                    (entry) => entry.adjustedWeight > 0,
                );
                const zeroWeight = poolCards.filter(
                    (entry) => entry.adjustedWeight === 0,
                );

                const MAX_ALBUM_PROBES = 5;
                let probes = 0;
                while (
                    !row &&
                    probes < MAX_ALBUM_PROBES &&
                    (preferred.length > 0 || zeroWeight.length > 0)
                ) {
                    probes += 1;
                    const activePool =
                        preferred.length > 0 ? preferred : zeroWeight;
                    const pickedIdx = pickWeightedRandomIndex(
                        activePool,
                        (entry) => entry.adjustedWeight,
                    );
                    const [{ card }] = activePool.splice(pickedIdx, 1);

                    const countRes = await safeQuery(
                        `SELECT COUNT(*)::int AS cnt
                         FROM public.media_metadata
                         WHERE folder_path = $1
                           AND preview_key NOT LIKE '%/delete\\_%' ESCAPE '\\'
                           AND ($2::text IS NULL OR preview_key <> $2)`,
                        [card.path, excludeKey],
                    );
                    const cnt = Math.max(
                        0,
                        Number(countRes?.rows?.[0]?.cnt) || 0,
                    );
                    if (cnt === 0) {
                        continue;
                    }

                    const offset = crypto.randomInt(cnt);
                    const fetchOneFromAlbum = (rowOffset) =>
                        safeQuery(
                            `SELECT m.preview_key, m.etag, m.folder_path, m.taken_at,
                                    m.caption, m.views_count, m.latitude, m.longitude,
                                    d.width, d.height
                             FROM (
                                 SELECT preview_key, etag, folder_path, taken_at,
                                        caption, views_count, latitude, longitude
                                 FROM public.media_metadata
                                 WHERE folder_path = $1
                                   AND preview_key NOT LIKE '%/delete\\_%' ESCAPE '\\'
                                   AND ($2::text IS NULL OR preview_key <> $2)
                                 ORDER BY created_at DESC, preview_key ASC
                                 OFFSET $3
                                 LIMIT 1
                             ) m
                             LEFT JOIN public.media_dimensions d ON d.etag = m.etag`,
                            [card.path, excludeKey, rowOffset],
                        );

                    let itemRes = await fetchOneFromAlbum(offset);
                    if (!itemRes?.rows?.[0] && offset > 0) {
                        itemRes = await fetchOneFromAlbum(0);
                    }
                    const pickedRow = itemRes?.rows?.[0] || null;
                    if (pickedRow) {
                        row = {
                            ...pickedRow,
                            album_title:
                                pickedRow.album_title ??
                                card.title ??
                                card.path,
                            album_year: pickedRow.album_year ?? card.year,
                            map_enabled:
                                pickedRow.map_enabled !== undefined
                                    ? pickedRow.map_enabled
                                    : card.map_enabled,
                        };
                    }
                }

                // Fallback только если первые 5 альбомов не содержат строк в media_metadata
                // (например, устаревший image_count на старых альбомах), а непроверенные альбомы ещё остались.
                if (!row && (preferred.length > 0 || zeroWeight.length > 0)) {
                    const fallbackCountRes = await safeQuery(
                        `SELECT COUNT(*)::int AS cnt
                         FROM public.media_metadata m
                         INNER JOIN public.cards c ON c.path = m.folder_path
                         WHERE m.preview_key NOT LIKE '%/delete\\_%' ESCAPE '\\'
                           AND ($1::text IS NULL OR m.preview_key <> $1)`,
                        [excludeKey],
                    );
                    const totalCnt = Math.max(
                        0,
                        Number(fallbackCountRes?.rows?.[0]?.cnt) || 0,
                    );
                    if (totalCnt > 0) {
                        const fallbackOffset = crypto.randomInt(totalCnt);
                        const fetchFallback = (rowOffset) =>
                            safeQuery(
                                `SELECT m.preview_key, m.etag, m.folder_path, m.taken_at,
                                        m.caption, m.views_count, m.latitude, m.longitude,
                                        c.title AS album_title, c.year AS album_year, c.map_enabled,
                                        d.width, d.height
                                 FROM (
                                     SELECT m.preview_key, m.etag, m.folder_path, m.taken_at,
                                            m.caption, m.views_count, m.latitude, m.longitude
                                     FROM public.media_metadata m
                                     INNER JOIN public.cards c ON c.path = m.folder_path
                                     WHERE m.preview_key NOT LIKE '%/delete\\_%' ESCAPE '\\'
                                       AND ($1::text IS NULL OR m.preview_key <> $1)
                                     ORDER BY m.preview_key ASC
                                     OFFSET $2
                                     LIMIT 1
                                 ) m
                                 INNER JOIN public.cards c ON c.path = m.folder_path
                                 LEFT JOIN public.media_dimensions d ON d.etag = m.etag`,
                                [excludeKey, rowOffset],
                            );
                        let fbRes = await fetchFallback(fallbackOffset);
                        if (!fbRes?.rows?.[0] && fallbackOffset > 0) {
                            fbRes = await fetchFallback(0);
                        }
                        row = fbRes?.rows?.[0] || null;
                    }
                }
            }

            if (!row) {
                return res.json({ item: null });
            }

            const key = String(row.preview_key || '').trim();
            const folderPath = String(row.folder_path || '').trim();
            const { base: rawBase } = splitFileName(key);
            if (!key || !rawBase || parseSoftDeleteBase(rawBase)) {
                return res.json({ item: null });
            }

            const isVideo = rawBase.startsWith('video_');
            const etag = row.etag || null;
            const screenKey = !isVideo
                ? `screen-1280/${folderPath}/${rawBase}.webp`
                : null;
            const [url, screenUrl] = await Promise.all([
                signStableUrl(key, etag || '').catch(() => null),
                screenKey
                    ? signStableUrl(screenKey, etag || '').catch(() => null)
                    : Promise.resolve(null),
            ]);

            const mapEnabled = row.map_enabled !== false;
            const coords = mapEnabled
                ? normalizeMediaCoordinates(row.latitude, row.longitude)
                : { latitude: null, longitude: null };

            return res.json({
                item: {
                    key,
                    etag,
                    folderPath,
                    albumTitle: row.album_title || folderPath,
                    albumYear:
                        row.album_year !== null && row.album_year !== undefined
                            ? Number(row.album_year)
                            : 0,
                    url,
                    screenUrl,
                    width: row.width ? Number(row.width) : null,
                    height: row.height ? Number(row.height) : null,
                    isVideo,
                    takenAt: row.taken_at
                        ? new Date(row.taken_at).toISOString()
                        : null,
                    caption:
                        typeof row.caption === 'string' && row.caption.trim()
                            ? row.caption
                            : null,
                    viewsCount: Math.max(0, Number(row.views_count) || 0),
                    latitude: coords.latitude,
                    longitude: coords.longitude,
                },
            });
        } catch (err) {
            console.error(
                'memories random error:',
                redactSecrets(err?.message || err),
            );
            return res.status(500).json({ error: 'Internal error' });
        }
    });

    // GET /api/gallery/memories/years
    router.get('/memories/years', async (req, res) => {
        void req;
        res.set('Cache-Control', 'no-store');
        try {
            await ensureDbSchema();
            const { seasonalYear, isSeasonActive } = computeYearReviewSeason(
                new Date(nowFn()),
            );
            const { rows } = await queryFn(
                `SELECT DISTINCT EXTRACT(YEAR FROM m.taken_at AT TIME ZONE 'UTC')::int AS year
                 FROM public.media_metadata m
                 INNER JOIN public.cards c ON c.path = m.folder_path
                 WHERE m.taken_at IS NOT NULL
                   AND m.preview_key NOT LIKE '%/delete\\_%' ESCAPE '\\'
                 ORDER BY year DESC`,
                [],
            ).catch((err) => {
                if (err?.code === '42P01' || err?.code === '42703') {
                    return { rows: [] };
                }
                throw err;
            });

            const years = (rows || [])
                .map((r) => Number(r.year))
                .filter((y) => Number.isInteger(y) && y >= 1970 && y <= 2100);

            return res.json({
                years,
                seasonalYear,
                isSeasonActive,
            });
        } catch (err) {
            console.error(
                'memories years error:',
                redactSecrets(err?.message || err),
            );
            return res.status(500).json({ error: 'Internal error' });
        }
    });

    // GET /api/gallery/memories/year-review?year=YYYY
    router.get('/memories/year-review', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const { seasonalYear, isSeasonActive } = computeYearReviewSeason(
                new Date(nowFn()),
            );
            const yearParsed = parseStrictIntParam(req.query.year);
            const year = yearParsed.provided ? yearParsed.value : seasonalYear;
            if (!Number.isInteger(year) || year < 1970 || year > 2100) {
                return res
                    .status(400)
                    .json({ error: 'Некорректный параметр year (1970..2100)' });
            }

            await ensureDbSchema();
            const startIso = new Date(Date.UTC(year, 0, 1)).toISOString();
            const endIso = new Date(Date.UTC(year + 1, 0, 1)).toISOString();
            const rangeParams = [startIso, endIso];
            const safeCatch = (err) => {
                if (err?.code === '42P01' || err?.code === '42703') {
                    return { rows: [] };
                }
                throw err;
            };

            const [totalsRes, topMonthRes, topAlbumsRes] = await Promise.all([
                queryFn(
                    `SELECT
                         count(*) FILTER (WHERE m.preview_key NOT LIKE '%/video\\_%' ESCAPE '\\')::int AS photos,
                         count(*) FILTER (WHERE m.preview_key LIKE '%/video\\_%' ESCAPE '\\')::int AS videos,
                         count(DISTINCT m.folder_path)::int AS albums,
                         coalesce(sum(m.views_count), 0)::bigint AS total_views,
                         count(*) FILTER (WHERE c.map_enabled = true AND m.latitude IS NOT NULL AND m.longitude IS NOT NULL)::int AS mapped_places,
                         count(*) FILTER (WHERE m.caption IS NOT NULL)::int AS captioned_count
                     FROM public.media_metadata m
                     INNER JOIN public.cards c ON c.path = m.folder_path
                     WHERE m.taken_at >= $1 AND m.taken_at < $2
                       AND m.preview_key NOT LIKE '%/delete\\_%' ESCAPE '\\'`,
                    rangeParams,
                ).catch(safeCatch),
                queryFn(
                    `SELECT EXTRACT(MONTH FROM m.taken_at AT TIME ZONE 'UTC')::int AS month,
                            count(*)::int AS count
                     FROM public.media_metadata m
                     INNER JOIN public.cards c ON c.path = m.folder_path
                     WHERE m.taken_at >= $1 AND m.taken_at < $2
                       AND m.preview_key NOT LIKE '%/delete\\_%' ESCAPE '\\'
                     GROUP BY 1
                     ORDER BY count DESC, month ASC
                     LIMIT 1`,
                    rangeParams,
                ).catch(safeCatch),
                queryFn(
                    `SELECT m.folder_path, c.title, c.year, c.preview_key, c.preview_etag,
                            count(*)::int AS count
                     FROM public.media_metadata m
                     INNER JOIN public.cards c ON c.path = m.folder_path
                     WHERE m.taken_at >= $1 AND m.taken_at < $2
                       AND m.preview_key NOT LIKE '%/delete\\_%' ESCAPE '\\'
                     GROUP BY m.folder_path, c.title, c.year, c.preview_key, c.preview_etag
                     ORDER BY count DESC, m.folder_path ASC
                     LIMIT ${YEAR_REVIEW_TOP_ALBUMS_LIMIT}`,
                    rangeParams,
                ).catch(safeCatch),
            ]);

            const [captionedRes, highlightsRes, mapPointsRes] =
                await Promise.all([
                    queryFn(
                        `SELECT m.preview_key, m.etag, m.folder_path, m.taken_at,
                                m.caption, m.caption_updated_by, m.views_count,
                                c.title AS album_title, d.width, d.height
                         FROM public.media_metadata m
                         INNER JOIN public.cards c ON c.path = m.folder_path
                         LEFT JOIN public.media_dimensions d ON d.etag = m.etag
                         WHERE m.taken_at >= $1 AND m.taken_at < $2
                           AND m.caption IS NOT NULL
                           AND m.preview_key NOT LIKE '%/delete\\_%' ESCAPE '\\'
                         ORDER BY m.views_count DESC, m.taken_at DESC
                         LIMIT ${YEAR_REVIEW_CAPTIONED_LIMIT}`,
                        rangeParams,
                    ).catch(safeCatch),
                    queryFn(
                        `SELECT m.preview_key, m.etag, m.folder_path, m.taken_at,
                                m.caption, m.views_count,
                                c.title AS album_title, d.width, d.height
                         FROM public.media_metadata m
                         INNER JOIN public.cards c ON c.path = m.folder_path
                         LEFT JOIN public.media_dimensions d ON d.etag = m.etag
                         WHERE m.taken_at >= $1 AND m.taken_at < $2
                           AND m.preview_key NOT LIKE '%/delete\\_%' ESCAPE '\\'
                         ORDER BY (m.caption IS NOT NULL) DESC, m.views_count DESC, m.taken_at ASC
                         LIMIT ${YEAR_REVIEW_HIGHLIGHTS_LIMIT}`,
                        rangeParams,
                    ).catch(safeCatch),
                    queryFn(
                        `SELECT m.preview_key, m.etag, m.folder_path, m.latitude, m.longitude,
                                c.title AS album_title, c.map_label
                         FROM public.media_metadata m
                         INNER JOIN public.cards c ON c.path = m.folder_path
                         WHERE m.taken_at >= $1 AND m.taken_at < $2
                           AND c.map_enabled = true
                           AND m.latitude IS NOT NULL
                           AND m.longitude IS NOT NULL
                           AND m.preview_key NOT LIKE '%/delete\\_%' ESCAPE '\\'
                         ORDER BY m.views_count DESC, m.taken_at DESC
                         LIMIT ${YEAR_REVIEW_MAP_POINTS_LIMIT}`,
                        rangeParams,
                    ).catch(safeCatch),
                ]);

            // Собираем уникальные preview_key для дедуплицированной подписи URL
            const signMap = new Map();
            const registerKeyForSign = (rawKey, etag) => {
                const pk = normalizePreviewKeyForS3(rawKey);
                if (pk && !signMap.has(pk)) {
                    signMap.set(pk, etag || '');
                }
                return pk;
            };

            const rawTopAlbums = (topAlbumsRes?.rows || []).map((row) => ({
                row,
                previewKey: registerKeyForSign(
                    row.preview_key,
                    row.preview_etag,
                ),
            }));
            const rawCaptioned = (captionedRes?.rows || [])
                .map((row) => {
                    const key = String(row?.preview_key || '').trim();
                    const { base: rawBase } = splitFileName(key);
                    if (!key || !rawBase || parseSoftDeleteBase(rawBase)) {
                        return null;
                    }
                    registerKeyForSign(key, row.etag);
                    return { row, key };
                })
                .filter(Boolean);
            const rawHighlights = (highlightsRes?.rows || [])
                .map((row) => {
                    const key = String(row?.preview_key || '').trim();
                    const { base: rawBase } = splitFileName(key);
                    if (!key || !rawBase || parseSoftDeleteBase(rawBase)) {
                        return null;
                    }
                    registerKeyForSign(key, row.etag);
                    return { row, key, isVideo: rawBase.startsWith('video_') };
                })
                .filter(Boolean);
            const rawMapPoints = (mapPointsRes?.rows || [])
                .map((row) => {
                    const key = String(row?.preview_key || '').trim();
                    const { base: rawBase } = splitFileName(key);
                    if (!key || !rawBase || parseSoftDeleteBase(rawBase)) {
                        return null;
                    }
                    const coords = normalizeMediaCoordinates(
                        row.latitude,
                        row.longitude,
                    );
                    if (coords.latitude === null || coords.longitude === null) {
                        return null;
                    }
                    registerKeyForSign(key, row.etag);
                    return { row, key, coords };
                })
                .filter(Boolean);

            const uniqueKeysToSign = [...signMap.entries()];
            const signedValues = await mapWithConcurrency(
                uniqueKeysToSign,
                SIGN_URL_CONCURRENCY,
                async ([pk, etag]) => signStableUrl(pk, etag).catch(() => null),
            );
            const urlByKey = new Map();
            for (let i = 0; i < uniqueKeysToSign.length; i += 1) {
                urlByKey.set(uniqueKeysToSign[i][0], signedValues[i] || null);
            }

            const t = totalsRes?.rows?.[0] || {};
            const photos = Math.max(0, Number(t.photos) || 0);
            const videos = Math.max(0, Number(t.videos) || 0);
            const topMonthRow = topMonthRes?.rows?.[0] || null;
            const topMonth =
                topMonthRow && Number(topMonthRow.count) > 0
                    ? {
                          month: Number(topMonthRow.month),
                          count: Number(topMonthRow.count),
                      }
                    : null;

            const topAlbums = rawTopAlbums.map(({ row, previewKey }) => ({
                folderPath: String(row.folder_path || ''),
                title: row.title || String(row.folder_path || ''),
                year: Number(row.year) || 0,
                count: Math.max(0, Number(row.count) || 0),
                coverUrl: previewKey ? urlByKey.get(previewKey) || null : null,
                previewKey: previewKey || null,
                previewEtag: row.preview_etag || null,
            }));

            const captionedMoments = rawCaptioned.map(({ row, key }) => ({
                key,
                etag: row.etag || null,
                folderPath: String(row.folder_path || ''),
                albumTitle: row.album_title || String(row.folder_path || ''),
                url: urlByKey.get(key) || null,
                width: row.width ? Number(row.width) : null,
                height: row.height ? Number(row.height) : null,
                takenAt: row.taken_at
                    ? new Date(row.taken_at).toISOString()
                    : null,
                caption:
                    typeof row.caption === 'string' && row.caption.trim()
                        ? row.caption
                        : null,
                captionUpdatedBy:
                    typeof row.caption_updated_by === 'string' &&
                    row.caption_updated_by.trim()
                        ? row.caption_updated_by.trim()
                        : null,
                viewsCount: Math.max(0, Number(row.views_count) || 0),
            }));

            const highlights = rawHighlights.map(({ row, key, isVideo }) => ({
                key,
                etag: row.etag || null,
                folderPath: String(row.folder_path || ''),
                albumTitle: row.album_title || String(row.folder_path || ''),
                url: urlByKey.get(key) || null,
                width: row.width ? Number(row.width) : null,
                height: row.height ? Number(row.height) : null,
                isVideo,
                takenAt: row.taken_at
                    ? new Date(row.taken_at).toISOString()
                    : null,
                caption:
                    typeof row.caption === 'string' && row.caption.trim()
                        ? row.caption
                        : null,
                viewsCount: Math.max(0, Number(row.views_count) || 0),
            }));

            const mapPoints = rawMapPoints.map(({ row, key, coords }) => ({
                key,
                etag: row.etag || null,
                folderPath: String(row.folder_path || ''),
                albumTitle: row.album_title || String(row.folder_path || ''),
                latitude: coords.latitude,
                longitude: coords.longitude,
                url: urlByKey.get(key) || null,
                label: row.map_label || row.album_title || null,
            }));

            return res.json({
                year,
                isSeasonActive,
                totals: {
                    photos,
                    videos,
                    totalMedia: photos + videos,
                    albums: Math.max(0, Number(t.albums) || 0),
                    totalViews: Math.max(0, Number(t.total_views) || 0),
                    mappedPlaces: Math.max(0, Number(t.mapped_places) || 0),
                    captionedCount: Math.max(0, Number(t.captioned_count) || 0),
                },
                topMonth,
                topAlbums,
                captionedMoments,
                highlights,
                mapPoints,
            });
        } catch (err) {
            console.error(
                'memories year-review error:',
                redactSecrets(err?.message || err),
            );
            return res.status(500).json({ error: 'Internal error' });
        }
    });

    return router;
}

/**
 * key вида year/category/1.jpg, preview/..., original_photo/... или original_video/...
 * @returns {{baseNoExt: string, folderPath: string, baseNameOnly: string, isVideo: boolean, isSoftDeleted: boolean}|null}
 */
function parseMediaKey(rawKey) {
    if (typeof rawKey !== 'string') {
        return null;
    }
    const trimmed = rawKey.trim();
    if (
        !trimmed ||
        trimmed.includes('..') ||
        trimmed.includes('\\') ||
        trimmed.includes('\0')
    ) {
        return null;
    }
    const key = trimmed.replace(/^\/+/, '');
    let relative = key;
    let fromVideoOrigin = false;
    if (key.startsWith(ORIGINAL_ROOT)) {
        relative = key.slice(ORIGINAL_ROOT.length);
    } else if (key.startsWith(ORIGINAL_VIDEO_ROOT)) {
        relative = key.slice(ORIGINAL_VIDEO_ROOT.length);
        fromVideoOrigin = true;
    } else if (key.startsWith(PREVIEW_ROOT)) {
        relative = key.slice(PREVIEW_ROOT.length);
    }

    relative = relative.replace(/^\/+/, '');
    if (!RELATIVE_MEDIA_KEY_RE.test(relative)) {
        return null;
    }

    const ext = path.posix.extname(relative);
    const baseNoExt = ext ? relative.slice(0, -ext.length) : relative;
    const rawBaseNameOnly = path.posix.basename(baseNoExt); // e.g. "video_12345" or "12345"
    const softDeleteMeta = parseSoftDeleteBase(rawBaseNameOnly);
    const baseNameOnly =
        fromVideoOrigin &&
        !rawBaseNameOnly.startsWith('video_') &&
        !softDeleteMeta
            ? `video_${rawBaseNameOnly}`
            : rawBaseNameOnly;
    const parsedFolder = parseCardPath(path.posix.dirname(baseNoExt));
    if (!parsedFolder) {
        return null;
    }

    const displayBase = softDeleteMeta?.originalBase || baseNameOnly;
    return {
        baseNoExt,
        folderPath: parsedFolder.path, // e.g. "2024/event" (category lowercased)
        baseNameOnly,
        isVideo: displayBase.startsWith('video_'),
        isSoftDeleted: Boolean(softDeleteMeta),
    };
}

function isEditorOrAdminSession(req) {
    const role = String(req.session?.user?.role || '')
        .trim()
        .toLowerCase();
    return role === 'admin' || role === 'editor';
}

async function buildOriginalPayload(media, entry, meta = null, deps = {}) {
    if (!entry) {
        return null;
    }

    const signStable = deps.getStableSignedUrl || getStableSignedUrl;
    const signDirect = deps.getSignedUrlForKey || getSignedUrlForKey;
    const { folderPath, baseNameOnly, isVideo } = media;
    const version = entry.e || '';
    const previewKey = `${PREVIEW_ROOT}${folderPath}/${baseNameOnly}.webp`;
    const previewUrl = await signStable(previewKey, version).catch((e) => {
        console.error(
            'preview signed url failed',
            previewKey,
            redactSecrets(e?.message || e),
        );
        return null;
    });

    const mediaType = isVideo ? 'video' : 'photo';
    const originalFormat = formatOriginalFormat(entry.o);
    const originalInlineViewable =
        !isVideo && Boolean(entry.o) && isInlineViewableImageKey(entry.o);
    const fallbackEntrySize =
        Number(entry.size) > 0 ? Number(entry.size) : null;
    const richMeta = {
        mediaType,
        originalFormat,
        originalInlineViewable,
        width: meta?.width ?? null,
        height: meta?.height ?? null,
        durationSec: meta?.durationSec ?? null,
        takenAt: meta?.takenAt || null,
        cameraModel: meta?.cameraModel || null,
        fileSize: meta?.fileSize ?? fallbackEntrySize,
        uploadedAt: meta?.uploadedAt || null,
        uploaderName: meta?.uploaderName || null,
        latitude: meta?.latitude ?? null,
        longitude: meta?.longitude ?? null,
        viewsCount: meta?.viewsCount ?? 0,
        caption: meta?.caption ?? null,
        captionUpdatedBy: meta?.captionUpdatedBy ?? null,
    };

    if (isVideo) {
        // preview оставляем с video_ в названии,
        // а ключи к .mp4 строим без префикса video_
        const bareBase = baseNameOnly.replace(/^video_/, '');
        const available = new Set(entry.v || []);

        const videos = {};
        await Promise.all(
            VIDEO_SIZES.map(async (size) => {
                const videoKey = `video_${size}/${folderPath}/${bareBase}.mp4`;
                const url = available.has(size)
                    ? await signStable(videoKey, version).catch(() => null)
                    : null;
                videos[size] = { key: videoKey, url };
            }),
        );

        const original = entry.o
            ? {
                  key: entry.o,
                  url: await signDirect(entry.o, VIDEO_URL_TTL_SEC, {
                      skipHead: true,
                  }).catch(() => null),
              }
            : null;

        return {
            isVideo: true,
            preview: { key: previewKey, url: previewUrl },
            videos,
            original: original?.url ? original : null,
            ...richMeta,
        };
    }

    const original = entry.o
        ? {
              key: entry.o,
              url: await signDirect(entry.o, ORIGINAL_URL_TTL_SEC, {
                  skipHead: true,
              }).catch(() => null),
          }
        : null;

    const availableScreens = new Set(entry.s || []);
    const screens = {};
    await Promise.all(
        SCREEN_SIZES.map(async (size) => {
            const screenKey = `screen-${size}/${folderPath}/${baseNameOnly}.webp`;
            const url = availableScreens.has(size)
                ? await signStable(screenKey, version).catch(() => null)
                : null;
            screens[`screen${size}`] = { key: screenKey, url };
        }),
    );

    return {
        original: original?.url ? original : null,
        preview: { key: previewKey, url: previewUrl },
        ...screens,
        ...richMeta,
    };
}

export { parseMediaKey, buildOriginalPayload };
export default createGalleryRouter();
