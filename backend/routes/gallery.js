import express from 'express';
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
import { getMediaMetadataForPreviews } from '../utils/mediaDimensions.js';
import {
    buildRecentUpdates,
    getUnreadCountsForUser,
    markAlbumViewed,
} from '../utils/albumViewsStore.js';

const RELATIVE_MEDIA_KEY_RE =
    /^\d{1,4}\/[A-Za-z]+\/(?:video_)?[A-Za-z0-9_-]+\.[A-Za-z0-9]+$/;
const CARDS_S3_CONCURRENCY = 6;
const SIGN_URL_CONCURRENCY = 32;
const DEFAULT_MAX_PREVIEWS_LIMIT = 5000;
const ORIGINAL_URL_TTL_SEC = 60 * 3;
const VIDEO_URL_TTL_SEC = 60 * 30;
const MAX_ORIGINALS_BATCH = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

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

function normalizePreviewKeyForS3(previewKey) {
    const cleaned = String(previewKey ?? '')
        .trim()
        .replace(/^\/+/, '');
    if (!cleaned) {
        return null;
    }
    return cleaned.startsWith(PREVIEW_ROOT)
        ? cleaned
        : `${PREVIEW_ROOT}${cleaned}`;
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

export function createGalleryRouter(deps = {}) {
    const router = express.Router();
    const loadCards = deps.listCards || listCards;
    const loadUnreadCounts =
        deps.getUnreadCountsForUser || getUnreadCountsForUser;
    const recordAlbumViewed = deps.markAlbumViewed || markAlbumViewed;
    const loadFolderPreviews = deps.getFolderPreviews || getFolderPreviews;
    const loadMediaEntry = deps.getMediaEntry || getMediaEntry;
    const loadPreviewMetadata =
        deps.getMediaMetadataForPreviews || getMediaMetadataForPreviews;
    const signStableUrl = deps.getStableSignedUrl || getStableSignedUrl;
    const recordAction = deps.logAction || logAction;

    // GET /api/gallery/cards
    router.get('/cards', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const storedCards = await loadCards();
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
                    return res.status(404).json({ error: 'Альбом не найден' });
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
            const filterType =
                String(req.query.type || '')
                    .trim()
                    .toLowerCase() === 'video'
                    ? 'video'
                    : 'all';

            const folderItems = await loadFolderPreviews(normalizedPrefix);

            // фильтруем и сортируем весь список (дёшево), подписываем только страницу
            const entries = [];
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
                if (isVideo && !softDeleteMeta) {
                    videoTotal += 1;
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
                    : entries;
            const total = filteredEntries.length;
            const page = filteredEntries.slice(offset, offset + requestedLimit);

            const isPrefetch =
                req.query.prefetch === '1' || req.get('x-prefetch') === '1';
            const viewerId = req.session?.user?.id;

            const titlePromise =
                offset === 0
                    ? activeCard
                        ? Promise.resolve(activeCard.title || null)
                        : lookupActiveCard(normalizedPrefix)
                              .then((card) => card?.title || null)
                              .catch(() => null)
                    : Promise.resolve(null);

            const metadataPromise = loadPreviewMetadata(
                page.map((entry) => ({
                    key: entry.obj.key,
                    etag: entry.obj.etag,
                })),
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

            const [metadataByKey, signedUrls, title] = await Promise.all([
                metadataPromise,
                signedUrlsPromise,
                titlePromise,
            ]);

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
                    lastModified: obj.lastModified || null,
                    isVideo: entry.isVideo,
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
                if (filterType !== 'video') {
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

            res.json({
                items,
                title,
                total,
                allTotal,
                videoTotal,
                nextOffset,
                isTruncated: nextOffset !== null,
                nextContinuationToken:
                    nextOffset !== null ? String(nextOffset) : null,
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

    // GET /api/gallery/original?key=year/category/1.jpg  or key=original/year/..
    // Ссылки строятся по индексу медиа папки (Redis), без запросов к S3.
    router.get('/original', async (req, res) => {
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

            const payload = await buildOriginalPayload(media, entry);
            return res.json(payload);
        } catch (err) {
            console.error(
                'original error:',
                redactSecrets(err?.message || err),
            );
            res.status(500).json({ error: 'Internal error' });
            logAction(
                req,
                'Original error',
                `${safeErrorSummary(err)} #gallery.js #error`,
            );
        }
    });

    // GET /api/gallery/originals?keys=k1,k2,... (максимум 10 ключей)
    // Батч-чтение из Redis HMGET для быстрого предзагруза в Lightbox.
    router.get('/originals', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const rawParts = [];
            if (Array.isArray(req.query.keys)) {
                for (const part of req.query.keys) {
                    rawParts.push(...String(part || '').split(','));
                }
            } else if (req.query.keys !== undefined) {
                rawParts.push(...String(req.query.keys || '').split(','));
            }

            const rawKeys = [
                ...new Set(rawParts.map((k) => k.trim()).filter(Boolean)),
            ];
            if (rawKeys.length === 0 || rawKeys.length > MAX_ORIGINALS_BATCH) {
                return res.status(400).json({
                    error: `Передайте от 1 до ${MAX_ORIGINALS_BATCH} ключей в параметре keys`,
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

            const allowedFolders = new Set();
            if (!canEdit && byFolder.size > 0) {
                await Promise.all(
                    Array.from(byFolder.keys()).map(async (folderPath) => {
                        const activeCard = await lookupActiveCard(folderPath);
                        if (activeCard) {
                            allowedFolders.add(folderPath);
                        }
                    }),
                );
                if (allowedFolders.size === 0) {
                    res.set('Cache-Control', 'no-store');
                    return res.status(404).json({ error: 'Альбом не найден' });
                }
            }

            await Promise.all(
                Array.from(byFolder.entries()).map(
                    async ([folderPath, records]) => {
                        if (!canEdit && !allowedFolders.has(folderPath)) {
                            for (const record of records) {
                                items[record.rawKey] = null;
                            }
                            return;
                        }
                        const bases = records.map((r) => r.media.baseNameOnly);
                        let batch = await getMediaIndexEntriesBatch(
                            folderPath,
                            bases,
                        );

                        if (!batch.built) {
                            // Однократная сборка индекса через folderListing.js,
                            // затем батч-чтение всех ключей за один HMGET
                            await loadMediaEntry(folderPath, bases[0]);
                            batch = await getMediaIndexEntriesBatch(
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
                                items[record.rawKey] =
                                    await buildOriginalPayload(
                                        record.media,
                                        entry,
                                    );
                            }),
                        );
                    },
                ),
            );

            res.set('Cache-Control', 'no-store');
            return res.json({ status: 'success', items });
        } catch (err) {
            console.error(
                'originals batch error:',
                redactSecrets(err?.message || err),
            );
            res.status(500).json({ error: 'Internal error' });
            logAction(
                req,
                'Originals batch error',
                `${safeErrorSummary(err)} #gallery.js #originals #error`,
            );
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

async function buildOriginalPayload(media, entry) {
    if (!entry) {
        return null;
    }

    const { folderPath, baseNameOnly, isVideo } = media;
    const version = entry.e || '';
    const previewKey = `${PREVIEW_ROOT}${folderPath}/${baseNameOnly}.webp`;
    const previewUrl = await getStableSignedUrl(previewKey, version).catch(
        (e) => {
            console.error(
                'preview signed url failed',
                previewKey,
                redactSecrets(e?.message || e),
            );
            return null;
        },
    );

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
                    ? await getStableSignedUrl(videoKey, version).catch(
                          () => null,
                      )
                    : null;
                videos[size] = { key: videoKey, url };
            }),
        );

        const original = entry.o
            ? {
                  key: entry.o,
                  url: await getSignedUrlForKey(entry.o, VIDEO_URL_TTL_SEC, {
                      skipHead: true,
                  }).catch(() => null),
              }
            : null;

        return {
            isVideo: true,
            preview: { key: previewKey, url: previewUrl },
            videos,
            original: original?.url ? original : null,
        };
    }

    const original = entry.o
        ? {
              key: entry.o,
              url: await getSignedUrlForKey(entry.o, ORIGINAL_URL_TTL_SEC, {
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
                ? await getStableSignedUrl(screenKey, version).catch(() => null)
                : null;
            screens[`screen${size}`] = { key: screenKey, url };
        }),
    );

    return {
        original: original?.url ? original : null,
        preview: { key: previewKey, url: previewUrl },
        ...screens,
    };
}

export { parseMediaKey, buildOriginalPayload };
export default createGalleryRouter();
