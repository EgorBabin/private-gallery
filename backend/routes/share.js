import express from 'express';
import path from 'path';
import { getSignedUrlForKey } from '../utils/s3Client.js';
import {
    parseNumericIndexFromBase,
    parseSoftDeleteBase,
} from '../utils/deletionMarker.js';
import {
    PREVIEW_ROOT,
    SCREEN_SIZES,
    VIDEO_SIZES,
    getFolderPreviews,
    getMediaEntry,
    splitFileName,
} from '../utils/folderListing.js';
import { getMediaMetadataForPreviews } from '../utils/mediaDimensions.js';
import { resolveActiveShareByToken } from '../utils/shareStore.js';
import { formatSafeError } from '../utils/logger.js';
import { parseMediaKey } from './gallery.js';

export const SHARE_SIGNED_URL_MAX_TTL_SEC = 15 * 60; // 15 минут
const ORIGINAL_URL_TTL_SEC = 60 * 3;
const VIDEO_URL_TTL_SEC = 60 * 15;
const SHARE_PAGE_DEFAULT_LIMIT = 500;
const SHARE_PAGE_MAX_LIMIT = 500;
const SINGLE_SEGMENT_FILE_RE = /^(?:video_)?[A-Za-z0-9_-]+\.[A-Za-z0-9]+$/;

function parseNonNegativeInt(value) {
    if (typeof value === 'number') {
        return Number.isInteger(value) && value >= 0 ? value : null;
    }
    if (typeof value !== 'string') {
        return null;
    }
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) {
        return null;
    }
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Ограничивает TTL presigned S3 URL для гостевых ссылок:
 * не дольше maxTtlSec (по умолчанию 15 мин) И не дольше оставшегося
 * времени жизни самой гостевой ссылки share.expiresAt.
 */
export function computeShareSignedTtlSec(
    share,
    maxTtlSec = SHARE_SIGNED_URL_MAX_TTL_SEC,
    nowMs = Date.now(),
) {
    const cap = Math.max(1, Math.floor(Number(maxTtlSec) || 60));
    const expiresMs = Date.parse(share?.expiresAt || '');
    if (!Number.isFinite(expiresMs)) {
        return cap;
    }
    const remainingSec = Math.floor((expiresMs - nowMs) / 1000);
    return Math.max(1, Math.min(cap, remainingSec));
}

/**
 * Строгая валидация key в рамках конкретного расшаренного альбома:
 * - запрещает .., \\, null-байты и подпапки;
 * - требует строгого префикса `preview/${shareFolderPath}/`;
 * - отклоняет любые soft-deleted ключи.
 */
export function validateSharePreviewKey(rawKey, shareFolderPath) {
    if (typeof rawKey !== 'string' || !rawKey.trim()) {
        return { ok: false, reason: 'missing' };
    }
    const key = rawKey.trim();
    if (key.includes('..') || key.includes('\\') || key.includes('\0')) {
        return { ok: false, reason: 'traversal' };
    }

    const expectedPrefix = `${PREVIEW_ROOT}${shareFolderPath}/`;
    if (!key.startsWith(expectedPrefix)) {
        return { ok: false, reason: 'cross_folder' };
    }

    const fileName = key.slice(expectedPrefix.length);
    if (
        !fileName ||
        fileName.includes('/') ||
        !SINGLE_SEGMENT_FILE_RE.test(fileName)
    ) {
        return { ok: false, reason: 'invalid_name' };
    }

    const media = parseMediaKey(key);
    if (!media || media.folderPath !== shareFolderPath) {
        return { ok: false, reason: 'cross_folder' };
    }
    if (media.isSoftDeleted || parseSoftDeleteBase(media.baseNameOnly)) {
        return { ok: false, reason: 'deleted' };
    }

    return { ok: true, key, media };
}

export function createShareRouter(deps = {}) {
    const router = express.Router();

    const resolveShare =
        deps.resolveActiveShareByToken || resolveActiveShareByToken;
    const loadPreviews = deps.getFolderPreviews || getFolderPreviews;
    const loadMediaEntry = deps.getMediaEntry || getMediaEntry;
    const loadPreviewMetadata = deps.getMediaMetadataForPreviews || null;
    const loadDimensionsLegacy = deps.getDimensionsByEtags || null;
    const signUrl = deps.getSignedUrlForKey || getSignedUrlForKey;
    const nowFn = deps.now || Date.now;

    // Строгие приватные заголовки на КАЖДЫЙ ответ (включая 404/403/400/500)
    router.use((req, res, next) => {
        res.set('Cache-Control', 'no-store');
        res.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
        res.set('Referrer-Policy', 'no-referrer');
        next();
    });

    async function signShareAssetUrl(key, share, maxTtlSec, extraOpts = {}) {
        const ttlSec = computeShareSignedTtlSec(share, maxTtlSec, nowFn());
        return signUrl(key, ttlSec, { skipHead: true, ...extraOpts }).catch(
            () => null,
        );
    }

    async function buildShareMediaPayload(media, entry, share) {
        if (!entry) {
            return null;
        }

        const allowDownload = Boolean(share.allowDownload);
        const { folderPath, baseNameOnly, isVideo } = media;
        const previewKey = `${PREVIEW_ROOT}${folderPath}/${baseNameOnly}.webp`;
        const previewUrl = await signShareAssetUrl(
            previewKey,
            share,
            SHARE_SIGNED_URL_MAX_TTL_SEC,
        );

        if (isVideo) {
            const bareBase = baseNameOnly.replace(/^video_/, '');
            const available = new Set(entry.v || []);
            const videos = {};
            await Promise.all(
                VIDEO_SIZES.map(async (size) => {
                    const videoKey = `video_${size}/${folderPath}/${bareBase}.mp4`;
                    const url = available.has(size)
                        ? await signShareAssetUrl(
                              videoKey,
                              share,
                              VIDEO_URL_TTL_SEC,
                          )
                        : null;
                    videos[size] = { key: videoKey, url };
                }),
            );

            // Оригинал НИКОГДА не подписывается, если allowDownload !== true
            let original = null;
            if (allowDownload && entry.o) {
                const origUrl = await signShareAssetUrl(
                    entry.o,
                    share,
                    VIDEO_URL_TTL_SEC,
                    { downloadFilename: path.posix.basename(entry.o) },
                );
                if (origUrl) {
                    original = { key: entry.o, url: origUrl };
                }
            }

            return {
                isVideo: true,
                preview: { key: previewKey, url: previewUrl },
                videos,
                original,
            };
        }

        let original = null;
        if (allowDownload && entry.o) {
            const origUrl = await signShareAssetUrl(
                entry.o,
                share,
                ORIGINAL_URL_TTL_SEC,
                { downloadFilename: path.posix.basename(entry.o) },
            );
            if (origUrl) {
                original = { key: entry.o, url: origUrl };
            }
        }

        const availableScreens = new Set(entry.s || []);
        const screens = {};
        await Promise.all(
            SCREEN_SIZES.map(async (size) => {
                const screenKey = `screen-${size}/${folderPath}/${baseNameOnly}.webp`;
                const url = availableScreens.has(size)
                    ? await signShareAssetUrl(
                          screenKey,
                          share,
                          SHARE_SIGNED_URL_MAX_TTL_SEC,
                      )
                    : null;
                screens[`screen${size}`] = { key: screenKey, url };
            }),
        );

        return {
            original,
            preview: { key: previewKey, url: previewUrl },
            ...screens,
        };
    }

    // GET /api/share/:token?limit=...&offset=...&type=video
    router.get('/:token', async (req, res) => {
        try {
            const requestedLimit = parseNonNegativeInt(req.query.limit);
            const limit =
                requestedLimit !== null && requestedLimit > 0
                    ? Math.min(requestedLimit, SHARE_PAGE_MAX_LIMIT)
                    : SHARE_PAGE_DEFAULT_LIMIT;
            const offset = parseNonNegativeInt(req.query.offset) ?? 0;
            const filterType =
                String(req.query.type || '')
                    .trim()
                    .toLowerCase() === 'video'
                    ? 'video'
                    : 'all';

            const shouldIncrementViews =
                req.method !== 'HEAD' && offset === 0 && filterType !== 'video';
            const share = await resolveShare(req.params.token, {
                incrementViews: shouldIncrementViews,
            });
            if (!share) {
                return res
                    .status(404)
                    .json({ error: 'Ссылка недействительна или истекла' });
            }

            const folderItems = await loadPreviews(share.folderPath);
            const entries = [];
            let videoTotal = 0;
            for (const obj of folderItems || []) {
                const { base: rawBase } = splitFileName(obj.key);
                if (!rawBase || parseSoftDeleteBase(rawBase)) {
                    continue;
                }
                const isVideo = rawBase.startsWith('video_');
                if (isVideo) {
                    videoTotal += 1;
                }
                entries.push({
                    obj,
                    index: parseNumericIndexFromBase(rawBase) ?? 0,
                    isVideo,
                    name: isVideo ? rawBase.replace(/^video_/, '') : rawBase,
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
                    : entries;
            const total = filteredEntries.length;
            const pageEntries = filteredEntries.slice(offset, offset + limit);
            const nextOffset =
                offset + pageEntries.length < total
                    ? offset + pageEntries.length
                    : null;
            const hasMore = nextOffset !== null;

            let metadataMap = new Map();
            let keyedByPreview = true;
            if (loadPreviewMetadata) {
                metadataMap = await loadPreviewMetadata(
                    pageEntries.map((entry) => ({
                        key: entry.obj.key,
                        etag: entry.obj.etag,
                    })),
                ).catch(() => new Map());
            } else if (loadDimensionsLegacy) {
                keyedByPreview = false;
                metadataMap = await loadDimensionsLegacy(
                    pageEntries.map((entry) => entry.obj.etag),
                ).catch(() => new Map());
            } else {
                metadataMap = await getMediaMetadataForPreviews(
                    pageEntries.map((entry) => ({
                        key: entry.obj.key,
                        etag: entry.obj.etag,
                    })),
                ).catch(() => new Map());
            }

            const allowDownload = Boolean(share.allowDownload);
            const items = await Promise.all(
                pageEntries.map(async (entry) => {
                    const { obj } = entry;
                    const url = await signShareAssetUrl(
                        obj.key,
                        share,
                        SHARE_SIGNED_URL_MAX_TTL_SEC,
                    );
                    const meta = keyedByPreview
                        ? metadataMap.get(obj.key)
                        : obj.etag
                          ? metadataMap.get(obj.etag)
                          : null;
                    return {
                        key: obj.key,
                        url,
                        index: entry.index,
                        size: obj.size || 0,
                        width: meta?.width || null,
                        height: meta?.height || null,
                        durationSec: meta?.durationSec ?? null,
                        // Для view-only гостевых ссылок скрываем EXIF дату и модель камеры
                        takenAt: allowDownload ? meta?.takenAt || null : null,
                        cameraModel: allowDownload
                            ? meta?.cameraModel || null
                            : null,
                        fileSize: meta?.fileSize ?? null,
                        isVideo: entry.isVideo,
                        name: entry.name,
                    };
                }),
            );

            return res.json({
                status: 'success',
                album: {
                    title: share.cardTitle || share.folderPath,
                    year: share.cardYear,
                    allowDownload,
                    expiresAt: share.expiresAt,
                },
                items,
                total,
                allTotal,
                videoTotal,
                hasMore,
                nextOffset,
            });
        } catch (err) {
            console.error('share album error:', formatSafeError(err));
            return res.status(500).json({ error: 'Internal error' });
        }
    });

    // GET /api/share/:token/media?key=...
    router.get('/:token/media', async (req, res) => {
        try {
            const share = await resolveShare(req.params.token, {
                incrementViews: false,
            });
            if (!share) {
                return res
                    .status(404)
                    .json({ error: 'Ссылка недействительна или истекла' });
            }

            if (typeof req.query.key !== 'string' || !req.query.key.trim()) {
                return res.status(400).json({ error: 'key required' });
            }

            const check = validateSharePreviewKey(
                req.query.key,
                share.folderPath,
            );
            if (!check.ok) {
                // Единообразный 404 без оракула существования soft-deleted файлов
                return res.status(404).json({ error: 'Файл не найден' });
            }

            const entry = await loadMediaEntry(
                share.folderPath,
                check.media.baseNameOnly,
            );
            if (!entry) {
                return res.status(404).json({ error: 'Файл не найден' });
            }

            const payload = await buildShareMediaPayload(
                check.media,
                entry,
                share,
            );
            return res.json(payload);
        } catch (err) {
            console.error('share media error:', formatSafeError(err));
            return res.status(500).json({ error: 'Internal error' });
        }
    });

    // GET /api/share/:token/download?key=...
    router.get('/:token/download', async (req, res) => {
        try {
            const share = await resolveShare(req.params.token, {
                incrementViews: false,
            });
            if (!share) {
                return res
                    .status(404)
                    .json({ error: 'Ссылка недействительна или истекла' });
            }

            if (!share.allowDownload) {
                return res.status(403).json({
                    error: 'Скачивание оригиналов запрещено для этой ссылки',
                });
            }

            if (typeof req.query.key !== 'string' || !req.query.key.trim()) {
                return res.status(400).json({ error: 'key required' });
            }

            const check = validateSharePreviewKey(
                req.query.key,
                share.folderPath,
            );
            if (!check.ok) {
                return res.status(404).json({ error: 'Файл не найден' });
            }

            const entry = await loadMediaEntry(
                share.folderPath,
                check.media.baseNameOnly,
            );
            if (!entry) {
                return res.status(404).json({ error: 'Файл не найден' });
            }

            let targetKey = null;
            if (check.media.isVideo) {
                if (entry.o) {
                    targetKey = entry.o;
                } else {
                    const size = VIDEO_SIZES.find((s) =>
                        (entry.v || []).includes(s),
                    );
                    const bareBase = check.media.baseNameOnly.replace(
                        /^video_/,
                        '',
                    );
                    targetKey = size
                        ? `video_${size}/${share.folderPath}/${bareBase}.mp4`
                        : null;
                }
            } else {
                targetKey = entry.o || null;
            }

            if (!targetKey) {
                return res.status(404).json({ error: 'Файл не найден' });
            }

            const ttlSec = computeShareSignedTtlSec(
                share,
                check.media.isVideo ? VIDEO_URL_TTL_SEC : ORIGINAL_URL_TTL_SEC,
                nowFn(),
            );
            const downloadFilename = path.posix.basename(targetKey);
            const url = await signUrl(targetKey, ttlSec, {
                skipHead: true,
                downloadFilename,
            });
            return res.redirect(url);
        } catch (err) {
            console.error('share download error:', formatSafeError(err));
            return res.status(500).json({ error: 'Internal error' });
        }
    });

    // Терминальный 404 внутри /api/share: неизвестные подпути/методы никогда не
    // проваливаются дальше в session() / PostgreSQL / csrfProtection.
    router.use((req, res) => {
        void req;
        return res.status(404).json({ error: 'Not found' });
    });

    return router;
}

export default createShareRouter();
