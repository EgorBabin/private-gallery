import sharp from 'sharp';
import { listPrefixes, getObjectBufferFromS3 } from '../utils/s3Client.js';
import {
    listFolderPreviewsFromS3,
    refreshFolderPreviews,
} from '../utils/folderListing.js';
import {
    clearMediaIndex,
    getPreviewCache,
    getPreviewCacheGeneration,
    setPreviewCache,
} from '../utils/s3Cache.js';
import { listCards } from '../utils/cardsStore.js';
import {
    getDimensionsByEtags,
    saveDimensions,
} from '../utils/mediaDimensions.js';
import { getFoldersWithActiveJobs } from '../utils/jobQueue.js';

sharp.concurrency(1);
sharp.cache(false);

const PREVIEW_ROOT = 'preview/';
const IMAGE_FILE_RE = /\.(jpe?g|png|webp|avif|gif)$/i;
const SHARP_META_OPTIONS = { limitInputPixels: 100_000_000 };
// Кэш сбрасывается при каждом изменении папки (syncCardByPath), поэтому
// периодическое обновление нужно только для правок в S3 мимо приложения.
const DEFAULT_INTERVAL_MS = Number(
    process.env.GALLERY_CACHE_REFRESH_MS || 1000 * 60 * 60,
); // 1h
// Сколько старых preview без сохранённых размеров дозаполнять за один проход.
const DIMENSIONS_BACKFILL_PER_RUN = 500;
const REFRESH_CONFLICTING_JOB_TYPES = [
    'gallery-soft-delete',
    'gallery-reorder',
    'gallery-reconcile',
    'photo-upload',
    'video-upload',
];

export async function backfillDimensions(items, budget, options = {}) {
    const isStopped =
        typeof options?.isStopped === 'function'
            ? options.isStopped
            : () => false;
    const signal = options?.signal || null;
    const deps = options?.deps || {};
    const getDims = deps.getDimensionsByEtags || getDimensionsByEtags;
    const getObjBuffer = deps.getObjectBufferFromS3 || getObjectBufferFromS3;
    const saveDims = deps.saveDimensions || saveDimensions;
    const readMeta =
        deps.readImageMetadata ||
        ((buffer) => sharp(buffer, SHARP_META_OPTIONS).metadata());

    const candidates = (items || []).filter(
        (item) => item?.etag && IMAGE_FILE_RE.test(item.key),
    );
    if (budget <= 0 || candidates.length === 0 || isStopped()) {
        return 0;
    }

    const known = await getDims(candidates.map((item) => item.etag));
    let processed = 0;
    for (const item of candidates) {
        if (isStopped() || signal?.aborted) {
            break;
        }
        if (processed >= budget) {
            break;
        }
        if (known.has(item.etag)) {
            continue;
        }
        processed += 1;
        try {
            const buffer = await getObjBuffer(item.key, { signal });
            if (isStopped() || signal?.aborted) {
                break;
            }
            const meta = await readMeta(buffer);
            if (isStopped() || signal?.aborted) {
                break;
            }
            await saveDims(item.etag, meta.width, meta.height);
            known.set(item.etag, true);
        } catch (err) {
            if (isStopped() || signal?.aborted || err?.name === 'AbortError') {
                break;
            }
            console.error(
                'Failed to backfill dimensions for',
                item.key,
                err.message,
            );
        }
    }
    return processed;
}

function previewListsDiffer(prev, next) {
    if (!Array.isArray(prev) || !Array.isArray(next)) {
        return true;
    }
    if (prev.length !== next.length) {
        return true;
    }
    const byKey = new Map();
    for (const item of prev) {
        if (item?.key) {
            byKey.set(item.key, item.etag || null);
        }
    }
    if (byKey.size !== next.length) {
        return true;
    }
    for (const item of next) {
        if (!item?.key || !byKey.has(item.key)) {
            return true;
        }
        if ((item.etag || null) !== byKey.get(item.key)) {
            return true;
        }
    }
    return false;
}

export function startGalleryCacheRefresher(options = {}) {
    const runExclusive =
        typeof options?.runWithWorkerMutex === 'function'
            ? options.runWithWorkerMutex
            : typeof options?.runExclusive === 'function'
              ? options.runExclusive
              : (fn) => fn();
    const getActiveFolders =
        typeof options?.getFoldersWithActiveJobs === 'function'
            ? options.getFoldersWithActiveJobs
            : getFoldersWithActiveJobs;
    const intervalMs =
        Number.isFinite(Number(options?.intervalMs)) &&
        Number(options?.intervalMs) > 0
            ? Math.floor(Number(options.intervalMs))
            : DEFAULT_INTERVAL_MS;
    const initialDelayMs =
        Number.isFinite(Number(options?.initialDelayMs)) &&
        Number(options?.initialDelayMs) > 0
            ? Math.floor(Number(options.initialDelayMs))
            : 0;
    const deps = options?.deps || {};
    const listPrefixFn = deps.listPrefixes || listPrefixes;
    const customRefreshPreviews = deps.refreshFolderPreviews || null;
    const listFolderPreviewsFn =
        deps.listFolderPreviewsFromS3 || listFolderPreviewsFromS3;
    const getPreviewCacheFn = deps.getPreviewCache || getPreviewCache;
    const getPreviewGenFn =
        deps.getPreviewCacheGeneration || getPreviewCacheGeneration;
    const setPreviewCacheFn = deps.setPreviewCache || setPreviewCache;
    const clearMediaIndexFn = deps.clearMediaIndex || clearMediaIndex;
    const loadActiveCardsFn =
        deps.listCards !== undefined
            ? deps.listCards
            : deps.listPrefixes
              ? null
              : listCards;

    let timer = null;
    let startTimer = null;
    let stopped = false;
    let activeRun = null;
    const abortController = new AbortController();

    async function refreshFolderConditionally(rel) {
        if (customRefreshPreviews) {
            return customRefreshPreviews(rel);
        }
        const expectedGeneration = await getPreviewGenFn(rel).catch(() => null);
        const [cached, fresh] = await Promise.all([
            getPreviewCacheFn(rel).catch(() => null),
            listFolderPreviewsFn(rel),
        ]);
        const committed = await setPreviewCacheFn(
            rel,
            fresh,
            expectedGeneration !== null ? { expectedGeneration } : {},
        );
        // Сбрасываем индекс медиа (8 S3 ListObjects при следующем открытии)
        // ТОЛЬКО если CAS-запись кэша прошла (папка не менялась/не удалялась во время листинга)
        // и состав/ETag preview действительно изменились.
        if (committed !== false && previewListsDiffer(cached, fresh)) {
            await clearMediaIndexFn(rel);
        }
        return fresh;
    }

    function runOnce() {
        if (stopped || activeRun) {
            return activeRun;
        }
        activeRun = (async () => {
            let backfillBudget = DIMENSIONS_BACKFILL_PER_RUN;
            try {
                const rawInitialBusy = await getActiveFolders(
                    REFRESH_CONFLICTING_JOB_TYPES,
                );
                const initialBusyFolders = new Set(
                    [...(rawInitialBusy || [])].map((f) =>
                        String(f).trim().toLowerCase(),
                    ),
                );
                if (stopped) {
                    return;
                }

                let activeCardPaths = null;
                if (typeof loadActiveCardsFn === 'function') {
                    try {
                        const cards = await loadActiveCardsFn();
                        activeCardPaths = new Set(
                            (cards || [])
                                .map((c) =>
                                    String(c?.path || '')
                                        .trim()
                                        .toLowerCase(),
                                )
                                .filter(Boolean),
                        );
                    } catch {
                        activeCardPaths = null;
                    }
                }

                // list year-level prefixes under preview/
                const years = await listPrefixFn(PREVIEW_ROOT);
                for (const yearPrefix of years || []) {
                    if (stopped) {
                        return;
                    }
                    // yearPrefix like 'preview/2024/'
                    const year = String(yearPrefix || '').replace(
                        /^preview\/+|\/+$/g,
                        '',
                    );
                    if (!year) {
                        continue;
                    }
                    const categories = await listPrefixFn(
                        `${PREVIEW_ROOT}${year}/`,
                    );
                    for (const catPrefix of categories || []) {
                        if (stopped) {
                            return;
                        }
                        const rel = String(catPrefix || '')
                            .replace(/^preview\/+/, '')
                            .replace(/\/+$/, '')
                            .toLowerCase();
                        if (!rel) {
                            continue;
                        }
                        if (activeCardPaths && !activeCardPaths.has(rel)) {
                            continue;
                        }
                        if (initialBusyFolders.has(rel)) {
                            continue;
                        }

                        let discovered = null;
                        await runExclusive(async () => {
                            if (stopped) {
                                return;
                            }
                            const busyNowRaw = await getActiveFolders(
                                REFRESH_CONFLICTING_JOB_TYPES,
                            );
                            const busyNow = new Set(
                                [...(busyNowRaw || [])].map((f) =>
                                    String(f).trim().toLowerCase(),
                                ),
                            );
                            if (busyNow.has(rel)) {
                                return;
                            }
                            discovered = await refreshFolderConditionally(rel);
                        });

                        if (stopped || !discovered) {
                            continue;
                        }

                        try {
                            backfillBudget -= await backfillDimensions(
                                discovered,
                                backfillBudget,
                                {
                                    isStopped: () => stopped,
                                    signal: abortController.signal,
                                    deps,
                                },
                            );
                        } catch (err) {
                            console.error(
                                'Dimensions backfill error',
                                rel,
                                err.message,
                            );
                        }
                    }
                }
            } catch (err) {
                if (!stopped && err?.name !== 'AbortError') {
                    console.error('Gallery cache refresher error', err);
                }
            } finally {
                activeRun = null;
            }
        })();
        return activeRun;
    }

    async function start() {
        if (initialDelayMs > 0) {
            startTimer = setTimeout(() => {
                startTimer = null;
                if (!stopped) {
                    void runOnce();
                }
            }, initialDelayMs);
            if (typeof startTimer.unref === 'function') {
                startTimer.unref();
            }
        } else {
            await runOnce();
        }
        if (stopped) {
            return;
        }
        timer = setInterval(() => void runOnce(), intervalMs);
        if (typeof timer.unref === 'function') {
            timer.unref();
        }
    }

    start().catch((err) =>
        console.error('Failed to start gallery cache refresher', err),
    );

    return async function stop() {
        stopped = true;
        abortController.abort();
        if (startTimer) {
            clearTimeout(startTimer);
            startTimer = null;
        }
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
        if (activeRun) {
            await activeRun;
        }
    };
}

export { previewListsDiffer, refreshFolderPreviews };

export default startGalleryCacheRefresher;
