import path from 'path';
import { listAllObjects } from './s3Client.js';
import {
    bumpPreviewCacheGeneration,
    clearMediaIndex,
    getMediaIndexEntry,
    getMediaIndexGeneration,
    getPreviewCache,
    getPreviewCacheGeneration,
    setMediaIndex,
    setPreviewCache,
} from './s3Cache.js';
import {
    ORIGINAL_IMAGE_EXTENSIONS,
    VIDEO_EXTENSIONS,
} from './sourceDecoder.js';
import { parseSoftDeleteBase } from './deletionMarker.js';

// Единая точка чтения содержимого папок: preview-листинг и индекс
// существующих оригиналов/размеров/видео. Всё кэшируется в Redis и
// сбрасывается через refreshFolderPreviews после любого изменения папки.

export const PREVIEW_ROOT = 'preview/';
export const ORIGINAL_ROOT = 'original_photo/';
export const ORIGINAL_VIDEO_ROOT = 'original_video/';
export const SCREEN_SIZES = [1280, 1920, 2560];
export const VIDEO_SIZES = [1440, 1080, 720];
// порядок = приоритет, если у одного медиа нашлось несколько оригиналов
const ORIGINAL_EXTENSIONS = ORIGINAL_IMAGE_EXTENSIONS;
const PREVIEW_IMAGE_EXT_RE = /\.(?:webp|jpe?g|png|avif|gif)$/i;

const previewListBuilds = new Map();
const mediaIndexBuilds = new Map();

export function normalizeEtag(value) {
    const etag = String(value || '').trim();
    if (!etag) {
        return null;
    }
    return etag.replace(/^"+|"+$/g, '') || null;
}

export function splitFileName(key) {
    const baseWithExt = path.posix.basename(String(key || ''));
    const ext = path.posix.extname(baseWithExt);
    const base = ext ? baseWithExt.slice(0, -ext.length) : baseWithExt;
    return { base, ext };
}

function isFileKey(key, prefix) {
    if (!key || key.endsWith('/')) {
        return false;
    }
    const prefixNoSlash = prefix.replace(/\/+$/, '');
    if (key === prefix || key === prefixNoSlash || !key.startsWith(prefix)) {
        return false;
    }
    const relative = key.slice(prefix.length);
    if (!relative || relative.includes('/') || relative === '.placeholder') {
        return false;
    }
    return true;
}

function isPreviewFileKey(key, prefix) {
    return isFileKey(key, prefix) && PREVIEW_IMAGE_EXT_RE.test(key);
}

function rankExtension(ext, list) {
    const knownIndex = list.indexOf(String(ext).toLowerCase());
    return knownIndex === -1 ? list.length + 1 : knownIndex;
}

function rankOriginalExtension(ext) {
    return rankExtension(ext, ORIGINAL_EXTENSIONS);
}

function rankVideoExtension(ext) {
    return rankExtension(ext, VIDEO_EXTENSIONS);
}

async function listFileNames(root, folderPath) {
    const prefix = `${root}${folderPath}/`;
    const objects = await listAllObjects(prefix);
    return objects
        .map((obj) => obj?.Key)
        .filter((key) => isFileKey(key, prefix))
        .map((key) => key.slice(prefix.length));
}

export async function listFolderPreviewsFromS3(folderPath) {
    const prefix = `${PREVIEW_ROOT}${folderPath}/`;
    const objects = await listAllObjects(prefix);
    return objects
        .filter((obj) => isPreviewFileKey(obj?.Key, prefix))
        .map((obj) => ({
            key: obj.Key,
            size: Number(obj.Size) || 0,
            lastModified: obj.LastModified
                ? new Date(obj.LastModified).toISOString()
                : null,
            etag: normalizeEtag(obj.ETag),
        }));
}

/** Перечитать папку из S3, обновить кэш и сбросить индекс медиа. */
export async function refreshFolderPreviews(folderPath) {
    const gen = await bumpPreviewCacheGeneration(folderPath);
    const items = await listFolderPreviewsFromS3(folderPath);
    await setPreviewCache(folderPath, items, { expectedGeneration: gen });
    await clearMediaIndex(folderPath);
    return items;
}

/** Листинг preview папки: из кэша, а при промахе из S3 (с single-flight защитой). */
export async function getFolderPreviews(folderPath) {
    const cached = await getPreviewCache(folderPath);
    if (Array.isArray(cached)) {
        return cached;
    }

    const buildKey = String(folderPath || '')
        .trim()
        .toLowerCase();
    let build = previewListBuilds.get(buildKey);
    if (!build) {
        build = (async () => {
            const gen = await getPreviewCacheGeneration(folderPath);
            const items = await listFolderPreviewsFromS3(folderPath);
            await setPreviewCache(folderPath, items, {
                expectedGeneration: gen,
            });
            return items;
        })().finally(() => {
            previewListBuilds.delete(buildKey);
        });
        previewListBuilds.set(buildKey, build);
    }
    return build;
}

export function buildMediaIndexEntries({
    folderPath,
    previews,
    originals,
    originalVideos,
    screenNamesBySize,
    videoNamesBySize,
}) {
    const originalByBase = new Map();
    for (const name of originals) {
        const { base, ext } = splitFileName(name);
        const current = originalByBase.get(base);
        if (
            !current ||
            rankOriginalExtension(ext) <
                rankOriginalExtension(path.posix.extname(current))
        ) {
            originalByBase.set(base, name);
        }
    }

    const originalVideoByBase = new Map();
    for (const name of originalVideos) {
        const { base, ext } = splitFileName(name);
        const current = originalVideoByBase.get(base);
        if (
            !current ||
            rankVideoExtension(ext) <
                rankVideoExtension(path.posix.extname(current))
        ) {
            originalVideoByBase.set(base, name);
        }
    }

    const toSet = (names) => new Set(names);
    const screenSets = screenNamesBySize.map(toSet);
    const videoSets = videoNamesBySize.map(toSet);

    const entries = {};
    for (const item of previews) {
        const { base } = splitFileName(item.key);
        if (!base) {
            continue;
        }
        const softDeleteMeta = parseSoftDeleteBase(base);
        const isVideo = (softDeleteMeta?.originalBase || base).startsWith(
            'video_',
        );
        if (isVideo) {
            const videoBase = softDeleteMeta
                ? base
                : base.replace(/^video_/, '');
            const originalVideoName = originalVideoByBase.get(videoBase);
            entries[base] = {
                e: item.etag || null,
                o: originalVideoName
                    ? `${ORIGINAL_VIDEO_ROOT}${folderPath}/${originalVideoName}`
                    : null,
                v: VIDEO_SIZES.filter((size, i) =>
                    videoSets[i].has(`${videoBase}.mp4`),
                ),
            };
            continue;
        }
        const originalName = originalByBase.get(base);
        entries[base] = {
            e: item.etag || null,
            o: originalName
                ? `${ORIGINAL_ROOT}${folderPath}/${originalName}`
                : null,
            s: SCREEN_SIZES.filter((size, i) =>
                screenSets[i].has(`${base}.webp`),
            ),
        };
    }

    return entries;
}

async function buildMediaIndex(folderPath) {
    const mediaGen = await getMediaIndexGeneration(folderPath);
    const previews = await getFolderPreviews(folderPath);

    let hasPhotos = false;
    let hasVideos = false;
    for (const item of previews) {
        const { base } = splitFileName(item?.key);
        if (!base) {
            continue;
        }
        const softDeleteMeta = parseSoftDeleteBase(base);
        const isVideo = (softDeleteMeta?.originalBase || base).startsWith(
            'video_',
        );
        if (isVideo) {
            hasVideos = true;
        } else {
            hasPhotos = true;
        }
        if (hasPhotos && hasVideos) {
            break;
        }
    }

    const [originals, originalVideos, screenNamesBySize, videoNamesBySize] =
        await Promise.all([
            hasPhotos
                ? listFileNames(ORIGINAL_ROOT, folderPath)
                : Promise.resolve([]),
            hasVideos
                ? listFileNames(ORIGINAL_VIDEO_ROOT, folderPath)
                : Promise.resolve([]),
            hasPhotos
                ? Promise.all(
                      SCREEN_SIZES.map((size) =>
                          listFileNames(`screen-${size}/`, folderPath),
                      ),
                  )
                : Promise.resolve(SCREEN_SIZES.map(() => [])),
            hasVideos
                ? Promise.all(
                      VIDEO_SIZES.map((size) =>
                          listFileNames(`video_${size}/`, folderPath),
                      ),
                  )
                : Promise.resolve(VIDEO_SIZES.map(() => [])),
        ]);

    const entries = buildMediaIndexEntries({
        folderPath,
        previews,
        originals,
        originalVideos,
        screenNamesBySize,
        videoNamesBySize,
    });

    await setMediaIndex(folderPath, entries, { expectedGeneration: mediaGen });
    return entries;
}

/**
 * Что существует для медиа `base` в папке:
 * фото { e: etag preview, o: ключ оригинала|null, s: [размеры screen-*] },
 * видео { e, o: ключ оригинала видео|null, v: [размеры video_*] }, либо null.
 */
export async function getMediaEntry(folderPath, base) {
    const hit = await getMediaIndexEntry(folderPath, base);
    if (hit.built) {
        return hit.entry;
    }

    // один построитель индекса на папку, даже при параллельных запросах
    const buildKey = String(folderPath || '')
        .trim()
        .toLowerCase();
    let build = mediaIndexBuilds.get(buildKey);
    if (!build) {
        build = buildMediaIndex(folderPath).finally(() => {
            mediaIndexBuilds.delete(buildKey);
        });
        mediaIndexBuilds.set(buildKey, build);
    }
    const entries = await build;
    return entries[base] || null;
}
