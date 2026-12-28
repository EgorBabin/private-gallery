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
import {
    parseNumericIndexFromBase,
    parseSoftDeleteBase,
} from './deletionMarker.js';

const PREVIEW_ROOT = 'preview/';
const IMAGE_FILE_RE = /\.(jpe?g|png|webp|avif|gif)$/i;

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
    return normalized.startsWith(PREVIEW_ROOT)
        ? normalized
        : `${PREVIEW_ROOT}${normalized}`;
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
        imageCount,
        videoCount,
        firstImageKey,
        firstImageEtag,
        activeKeyToEtag,
    };
}

/**
 * Подбирает валидную обложку карточки по актуальному списку активных preview.
 * Если текущая обложка удалена или переименована при reorder, переходит на
 * preferredPreviewKey или первый активный файл папки (либо null, если папка пуста).
 */
export function resolveActiveCardPreview(
    currentPreviewKey,
    preferredPreviewKey,
    stats,
) {
    const activeMap =
        stats?.activeKeyToEtag instanceof Map
            ? stats.activeKeyToEtag
            : new Map();
    const currentKey = normalizePreviewInput(currentPreviewKey);
    const preferred = normalizePreviewInput(preferredPreviewKey);

    if (currentKey && activeMap.has(currentKey)) {
        return {
            previewKey: currentKey,
            previewEtag: activeMap.get(currentKey) || null,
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

    const { previewKey: nextPreviewKey, previewEtag: nextPreviewEtag } =
        resolveActiveCardPreview(
            current.previewKey,
            preferredPreviewKey,
            stats,
        );

    const currentNormalizedKey = normalizePreviewInput(current.previewKey);
    const currentNormalizedEtag = normalizeEtag(current.previewEtag);
    const previewChanged =
        nextPreviewKey !== currentNormalizedKey ||
        nextPreviewEtag !== currentNormalizedEtag;
    const wantTouchLastUpload = Boolean(options?.touchLastUpload);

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
