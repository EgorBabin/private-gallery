import { normalizeEtag, refreshFolderPreviews } from './folderListing.js';
import path from 'path';
import {
    getCardByPath,
    createCard,
    parseCardPath,
    normalizePreviewKey,
    syncCardFields,
    updateCardImageCount,
    updateCardPreviewKey,
    touchCardLastUploadAt,
} from './cardsStore.js';
import { clearMediaIndex, clearPreviewCache } from './s3Cache.js';
import { deleteFromS3, headObjectMeta } from './s3Client.js';
import {
    parseNumericIndexFromBase,
    parseSoftDeleteBase,
} from './deletionMarker.js';

const PREVIEW_ROOT = 'preview/';
const COVERS_ROOT = 'covers/';
const IMAGE_FILE_RE = /\.(jpe?g|png|webp|avif|gif)$/i;
const CUSTOM_COVER_FILE_RE = /^[A-Za-z0-9_-]+\.webp$/;

function isImageKey(key, prefixNoSlash, prefixWithSlash) {
    if (!key) {
        return false;
    }
    if (key === prefixNoSlash || key === prefixWithSlash || key.endsWith('/')) {
        return false;
    }
    if (!IMAGE_FILE_RE.test(key)) {
        return false;
    }

    const baseWithExt = path.posix.basename(String(key));
    const ext = path.posix.extname(baseWithExt);
    const baseNoExt = ext ? baseWithExt.slice(0, -ext.length) : baseWithExt;
    return !parseSoftDeleteBase(baseNoExt);
}

export function normalizePreviewInput(rawPreviewKey) {
    const normalized = normalizePreviewKey(rawPreviewKey);
    if (!normalized) {
        return null;
    }
    if (
        normalized.startsWith(PREVIEW_ROOT) ||
        normalized.startsWith(COVERS_ROOT)
    ) {
        return normalized;
    }
    return `${PREVIEW_ROOT}${normalized}`;
}

export function isCustomCoverKeyForFolder(rawKey, folderPath) {
    const normalized = normalizePreviewInput(rawKey);
    const parsedFolder = parseCardPath(folderPath);
    if (!normalized || !parsedFolder) {
        return false;
    }
    const prefix = `${COVERS_ROOT}${parsedFolder.path}/`;
    if (!normalized.startsWith(prefix)) {
        return false;
    }
    const relative = normalized.slice(prefix.length);
    return CUSTOM_COVER_FILE_RE.test(relative);
}

function inferFolderPathFromStats(stats) {
    if (stats?.folderPath) {
        return parseCardPath(stats.folderPath)?.path || null;
    }
    const candidate =
        stats?.firstImageKey ||
        (stats?.activeKeyToEtag instanceof Map
            ? stats.activeKeyToEtag.keys().next().value
            : null);
    if (typeof candidate !== 'string' || !candidate.startsWith(PREVIEW_ROOT)) {
        return null;
    }
    const rest = candidate.slice(PREVIEW_ROOT.length);
    const parts = rest.split('/').filter(Boolean);
    if (parts.length < 3) {
        return null;
    }
    return parseCardPath(`${parts[0]}/${parts[1]}`)?.path || null;
}

function isS3NotFoundError(err) {
    if (!err) {
        return false;
    }
    const code = String(err.Code || err.code || err.name || '');
    const status = Number(
        err.$metadata?.httpStatusCode ?? err.statusCode ?? err.status,
    );
    return code === 'NoSuchKey' || code === 'NotFound' || status === 404;
}

/** Число видимых (не удалённых) медиа, число видео, первый по номеру ключ и карта активных ETag. */
export function computeCardStats(folderPath, previewItems) {
    const fullPrefix = `${PREVIEW_ROOT}${folderPath}/`;
    const prefixNoSlash = fullPrefix.replace(/\/+$/, '');

    let imageCount = 0;
    let videoCount = 0;
    let firstImageKey = null;
    let firstImageEtag = null;
    let firstImageIndex = Number.MAX_SAFE_INTEGER;
    const activeKeyToEtag = new Map();

    for (const item of previewItems || []) {
        const key = item?.key;
        if (!isImageKey(key, prefixNoSlash, fullPrefix)) {
            continue;
        }
        const etag = normalizeEtag(item?.etag);
        imageCount += 1;
        const baseWithExt = path.posix.basename(String(key));
        const ext = path.posix.extname(baseWithExt);
        const baseNoExt = ext ? baseWithExt.slice(0, -ext.length) : baseWithExt;
        if (baseWithExt.startsWith('video_')) {
            videoCount += 1;
        }
        activeKeyToEtag.set(key, etag);
        const numericIdx =
            parseNumericIndexFromBase(baseNoExt) ?? Number.MAX_SAFE_INTEGER;
        if (
            !firstImageKey ||
            numericIdx < firstImageIndex ||
            (numericIdx === firstImageIndex &&
                String(key).localeCompare(String(firstImageKey)) < 0)
        ) {
            firstImageKey = key;
            firstImageEtag = etag;
            firstImageIndex = numericIdx;
        }
    }

    return {
        folderPath,
        imageCount,
        videoCount,
        firstImageKey,
        firstImageEtag,
        activeKeyToEtag,
    };
}

/**
 * Подбирает валидную обложку карточки по актуальному списку активных preview.
 * Пользовательский коллаж `covers/<folder>/<name>.webp` сохраняется, пока в альбоме
 * есть хотя бы один активный файл (imageCount > 0).
 * Если текущая обложка удалена или переименована при reorder, переходит на
 * preferredPreviewKey или первый активный файл папки (либо null, если папка пуста).
 */
export function resolveActiveCardPreview(
    currentPreviewKey,
    preferredPreviewKey,
    stats,
    options = {},
) {
    const activeMap =
        stats?.activeKeyToEtag instanceof Map
            ? stats.activeKeyToEtag
            : new Map();
    const currentKey = normalizePreviewInput(currentPreviewKey);
    const preferred = normalizePreviewInput(preferredPreviewKey);
    const imageCount = Number.isFinite(Number(stats?.imageCount))
        ? Number(stats.imageCount)
        : activeMap.size;
    const resolvedFolderPath =
        parseCardPath(options?.folderPath)?.path ||
        inferFolderPathFromStats(stats);

    if (
        imageCount > 0 &&
        currentKey &&
        resolvedFolderPath &&
        isCustomCoverKeyForFolder(currentKey, resolvedFolderPath)
    ) {
        return {
            previewKey: currentKey,
            previewEtag: normalizeEtag(options?.currentPreviewEtag) || null,
        };
    }

    if (currentKey && activeMap.has(currentKey)) {
        return {
            previewKey: currentKey,
            previewEtag: activeMap.get(currentKey) || null,
        };
    }

    if (
        imageCount > 0 &&
        preferred &&
        resolvedFolderPath &&
        isCustomCoverKeyForFolder(preferred, resolvedFolderPath)
    ) {
        return {
            previewKey: preferred,
            previewEtag: normalizeEtag(options?.preferredPreviewEtag) || null,
        };
    }

    if (preferred && activeMap.has(preferred)) {
        return {
            previewKey: preferred,
            previewEtag: activeMap.get(preferred) || null,
        };
    }
    if (stats?.firstImageKey) {
        return {
            previewKey: stats.firstImageKey,
            previewEtag:
                stats.firstImageEtag ||
                activeMap.get(stats.firstImageKey) ||
                null,
        };
    }
    return { previewKey: null, previewEtag: null };
}

// Вызывается после любого изменения папки (через syncCardByPath),
// поэтому заодно обновляет кэш листинга и сбрасывает индекс медиа.
export async function loadCardStatsFromS3(cardPath) {
    const parsedPath = parseCardPath(cardPath);
    if (!parsedPath) {
        throw new Error('Invalid path format. Use "year/category"');
    }

    const items = await refreshFolderPreviews(parsedPath.path);
    return computeCardStats(parsedPath.path, items);
}

export async function ensureCardExists(rawPath) {
    const parsedPath = parseCardPath(rawPath);
    if (!parsedPath) {
        throw new Error('Invalid path format. Use "year/category"');
    }

    const existing = await getCardByPath(parsedPath.path);
    if (existing) {
        return existing;
    }

    try {
        return await createCard({
            path: parsedPath.path,
            year: parsedPath.year,
            title: parsedPath.category,
        });
    } catch (err) {
        if (err?.code === '23505') {
            const racedCard = await getCardByPath(parsedPath.path);
            if (racedCard) {
                return racedCard;
            }
        }
        throw err;
    }
}

export async function syncCardByPath(
    rawPath,
    preferredPreviewKey = null,
    options = {},
) {
    const parsedPath = parseCardPath(rawPath);
    if (!parsedPath) {
        throw new Error('Invalid path format. Use "year/category"');
    }

    const createIfMissing = Boolean(options?.createIfMissing);
    const deps = options?.deps || {};
    const loadCard = deps.getCardByPath || getCardByPath;
    const ensureCard = deps.ensureCardExists || ensureCardExists;
    const clearPreviews = deps.clearPreviewCache || clearPreviewCache;
    const clearMedia = deps.clearMediaIndex || clearMediaIndex;
    const loadStats = deps.loadCardStatsFromS3 || loadCardStatsFromS3;
    const hasCustomPerStepUpdates = Boolean(
        deps.updateCardImageCount ||
            deps.updateCardPreviewKey ||
            deps.touchCardLastUploadAt,
    );
    const updateCount = deps.updateCardImageCount || updateCardImageCount;
    const updatePreview = deps.updateCardPreviewKey || updateCardPreviewKey;
    const touchLastUpload = deps.touchCardLastUploadAt || touchCardLastUploadAt;
    const syncFields = deps.syncCardFields || syncCardFields;
    const headObject = deps.headObjectMeta || headObjectMeta;
    const deleteKey = deps.deleteFromS3 || deleteFromS3;
    const forceRefresh = Boolean(options?.forceRefresh);

    let card = await loadCard(parsedPath.path);
    if (!card) {
        if (!createIfMissing) {
            // Удалённый альбом никогда не воскрешаем из фоновой синхронизации:
            // сбрасываем только кэши в Redis и выходим.
            await Promise.all([
                clearPreviews(parsedPath.path),
                clearMedia(parsedPath.path),
            ]);
            return null;
        }
        card = await ensureCard(parsedPath.path);
    }

    let current = card;

    const stats = await loadStats(card.path);
    const countsChanged =
        stats.imageCount !== current.imageCount ||
        stats.videoCount !== current.videoCount;

    let { previewKey: nextPreviewKey, previewEtag: nextPreviewEtag } =
        resolveActiveCardPreview(
            current.previewKey,
            preferredPreviewKey,
            stats,
            {
                folderPath: current.path,
                currentPreviewEtag: current.previewEtag,
            },
        );

    if (
        forceRefresh &&
        nextPreviewKey &&
        isCustomCoverKeyForFolder(nextPreviewKey, current.path)
    ) {
        try {
            const meta = await headObject(nextPreviewKey, {
                silentNotFound: true,
            });
            if (meta && meta.exists === false) {
                const fallback = resolveActiveCardPreview(null, null, stats, {
                    folderPath: current.path,
                });
                nextPreviewKey = fallback.previewKey;
                nextPreviewEtag = fallback.previewEtag;
            } else if (meta && normalizeEtag(meta.etag)) {
                nextPreviewEtag = normalizeEtag(meta.etag);
            }
        } catch (headErr) {
            if (isS3NotFoundError(headErr)) {
                const fallback = resolveActiveCardPreview(null, null, stats, {
                    folderPath: current.path,
                });
                nextPreviewKey = fallback.previewKey;
                nextPreviewEtag = fallback.previewEtag;
            }
            // При временной ошибке S3 (5xx/сеть) не сбрасываем кастомный коллаж.
        }
    }

    const currentNormalizedKey = normalizePreviewInput(current.previewKey);
    const currentNormalizedEtag = normalizeEtag(current.previewEtag);
    const previewChanged =
        nextPreviewKey !== currentNormalizedKey ||
        nextPreviewEtag !== currentNormalizedEtag;
    const wantTouchLastUpload = Boolean(options?.touchLastUpload);
    const orphanedCustomCoverKey =
        stats.imageCount === 0 &&
        !nextPreviewKey &&
        currentNormalizedKey &&
        isCustomCoverKeyForFolder(currentNormalizedKey, current.path)
            ? currentNormalizedKey
            : null;

    const cleanupOrphanedCustomCover = () => {
        if (!orphanedCustomCoverKey || typeof deleteKey !== 'function') {
            return;
        }
        try {
            Promise.resolve(deleteKey(orphanedCustomCoverKey)).catch(() => {});
        } catch {
            // best-effort S3 cleanup must never fail syncCardByPath
        }
    };

    if (!hasCustomPerStepUpdates) {
        if (countsChanged || previewChanged || wantTouchLastUpload) {
            const patch = {};
            if (countsChanged) {
                patch.imageCount = stats.imageCount;
                patch.videoCount = stats.videoCount;
            }
            if (previewChanged) {
                patch.previewKey = nextPreviewKey;
                patch.previewEtag = nextPreviewEtag;
            }
            if (wantTouchLastUpload) {
                patch.touchLastUpload = true;
            }
            const synced = await syncFields(current.id, patch);
            if (synced) {
                current = synced;
            } else if (previewChanged) {
                current = {
                    ...current,
                    previewKey: nextPreviewKey,
                    previewEtag: nextPreviewEtag,
                };
            }
            cleanupOrphanedCustomCover();
        }
        return current;
    }

    if (countsChanged) {
        const updatedCountCard = await updateCount(
            current.id,
            stats.imageCount,
            stats.videoCount,
        );
        if (updatedCountCard) {
            current = updatedCountCard;
        }
    }

    if (previewChanged) {
        const updatedPreviewCard = await updatePreview(
            current.id,
            nextPreviewKey,
            nextPreviewEtag,
        );
        if (updatedPreviewCard) {
            current = updatedPreviewCard;
        } else {
            current = {
                ...current,
                previewKey: nextPreviewKey,
                previewEtag: nextPreviewEtag,
            };
        }
        cleanupOrphanedCustomCover();
    }

    if (wantTouchLastUpload) {
        await touchLastUpload(current.path).catch((touchErr) => {
            console.error(
                'Failed to update last_upload_at for card',
                current.path,
                touchErr.message,
            );
        });
    }

    return current;
}
