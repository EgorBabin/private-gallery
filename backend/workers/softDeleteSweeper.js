import path from 'path';
import { deleteFromS3, listObjects } from '../utils/s3Client.js';
import { syncCardByPath } from '../utils/galleryCardSync.js';
import { deleteMediaMetadataKeys } from '../utils/mediaDimensions.js';
import { pruneShareSelectedItems } from '../utils/shareStore.js';
import { parseSoftDeleteBase } from '../utils/deletionMarker.js';
import {
    acquireFolderSweepLock,
    getFoldersWithActiveJobs,
    releaseFolderSweepLock,
    touchJobLock,
} from '../utils/jobQueue.js';
// общий список форматов: иначе оригиналы HEIC/RAW не удалялись бы
import { MEDIA_FILE_RE } from '../utils/sourceDecoder.js';

const PREVIEW_ROOT = 'preview/';
const ORIGINAL_ROOT = 'original_photo/';
const ORIGINAL_VIDEO_ROOT = 'original_video/';
const SCREEN_DIRS = ['screen-1280', 'screen-1920', 'screen-2560'];
const VIDEO_DIRS = ['video_1440', 'video_1080', 'video_720'];
const CARD_PATH_RE = /^\d{1,4}\/[A-Za-z]+$/;

const SWEEP_INTERVAL_DEFAULT_MS = 1000 * 60 * 60;
const rawSweepIntervalMs = Number(
    process.env.GALLERY_SOFT_DELETE_SWEEP_INTERVAL_MS ||
        SWEEP_INTERVAL_DEFAULT_MS,
);
const SWEEP_INTERVAL_MS =
    Number.isFinite(rawSweepIntervalMs) && rawSweepIntervalMs > 0
        ? Math.floor(rawSweepIntervalMs)
        : SWEEP_INTERVAL_DEFAULT_MS;

const DELETE_CONCURRENCY_DEFAULT = 8;
const rawDeleteConcurrency = Number(
    process.env.GALLERY_SOFT_DELETE_DELETE_CONCURRENCY ||
        DELETE_CONCURRENCY_DEFAULT,
);
const DELETE_CONCURRENCY =
    Number.isInteger(rawDeleteConcurrency) && rawDeleteConcurrency > 0
        ? rawDeleteConcurrency
        : DELETE_CONCURRENCY_DEFAULT;

function sanitizeKey(value) {
    return String(value || '')
        .trim()
        .replace(/^\/+/, '');
}

function stripExt(name) {
    const ext = path.posix.extname(name);
    return ext ? name.slice(0, -ext.length) : name;
}

export function isFileObject(obj, prefix) {
    const key = String(obj?.Key || '');
    if (!key || key.endsWith('/')) {
        return false;
    }

    const cleanPrefix = String(prefix || '').replace(/\/+$/, '');
    if (key === cleanPrefix || key === `${cleanPrefix}/`) {
        return false;
    }

    return MEDIA_FILE_RE.test(key);
}

function extractFolderPathFromPreviewKey(key) {
    const cleanKey = sanitizeKey(key);
    if (!cleanKey.startsWith(PREVIEW_ROOT)) {
        return null;
    }

    const relative = cleanKey.slice(PREVIEW_ROOT.length);
    const parts = relative.split('/').filter(Boolean);
    if (parts.length < 3) {
        return null;
    }

    const folderPath = `${parts[0] || ''}/${parts[1] || ''}`;
    if (!CARD_PATH_RE.test(folderPath)) {
        return null;
    }
    return folderPath.toLowerCase();
}

function parseDeleteBaseFromPreviewKey(key, folderPath) {
    const cleanKey = sanitizeKey(key);
    const prefix = `${PREVIEW_ROOT}${folderPath}/`;
    if (!cleanKey.toLowerCase().startsWith(prefix.toLowerCase())) {
        return null;
    }

    const relative = cleanKey.slice(prefix.length);
    if (!relative || relative.includes('/')) {
        return null;
    }

    const baseNoExt = stripExt(relative);
    const meta = parseSoftDeleteBase(baseNoExt);
    if (!meta) {
        return null;
    }

    return {
        deleteBase: baseNoExt,
        originalBase: meta.originalBase,
        deleteAt: meta.deleteAt,
    };
}

async function listAllObjectsForPrefix(prefix, listFn = listObjects) {
    const output = [];
    let continuationToken = null;

    do {
        const page = await listFn(prefix, 1000, continuationToken);
        output.push(...(page.Contents || []));
        continuationToken = page.IsTruncated
            ? page.NextContinuationToken || null
            : null;
    } while (continuationToken);

    return output;
}

async function mapWithConcurrency(items, limit, mapper) {
    if (!Array.isArray(items) || items.length === 0) {
        return [];
    }

    const workerCount = Math.min(limit, items.length);
    const results = new Array(items.length);
    let cursor = 0;

    async function worker() {
        while (true) {
            const index = cursor;
            cursor += 1;
            if (index >= items.length) {
                return;
            }
            results[index] = await mapper(items[index], index);
        }
    }

    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return results;
}

export function dueDeleteGroupsFromPreviewObjects(previewObjects, now) {
    const dueByFolder = new Map();

    for (const obj of previewObjects) {
        const key = sanitizeKey(obj?.Key);
        if (!key || key.endsWith('/')) {
            continue;
        }

        const folderPath = extractFolderPathFromPreviewKey(key);
        if (!folderPath) {
            continue;
        }

        const parsed = parseDeleteBaseFromPreviewKey(key, folderPath);
        if (!parsed) {
            continue;
        }

        if (parsed.deleteAt.getTime() > now.getTime()) {
            continue;
        }

        const set = dueByFolder.get(folderPath) || new Set();
        set.add(parsed.deleteBase);
        dueByFolder.set(folderPath, set);
    }

    return dueByFolder;
}

/**
 * Группирует ключи для удаления по deleteBase: сначала удаляются все не-preview
 * варианты (original_video/, original_photo/, video_*, screen-*), и ТОЛЬКО если
 * все они успешно удалены — удаляется preview/ (иначе preview-маркер сохраняется,
 * чтобы следующий проход повторил очистку и не оставлял многогигабайтных сирот).
 */
async function collectKeysByBaseForFolder(
    folderPath,
    dueBaseSet,
    listFn = listObjects,
    { activePreviewKeysOut = null } = {},
) {
    const previewPrefix = `${PREVIEW_ROOT}${folderPath}/`;
    const prefixes = [
        previewPrefix,
        ...SCREEN_DIRS.map((dir) => `${dir}/${folderPath}/`),
        `${ORIGINAL_ROOT}${folderPath}/`,
        `${ORIGINAL_VIDEO_ROOT}${folderPath}/`,
        ...VIDEO_DIRS.map((dir) => `${dir}/${folderPath}/`),
    ];
    const groups = new Map();

    const listed = await Promise.all(
        prefixes.map(async (prefix) => {
            const objects = await listAllObjectsForPrefix(prefix, listFn);
            return objects.filter((obj) => isFileObject(obj, prefix));
        }),
    );

    for (const objectList of listed) {
        for (const obj of objectList) {
            const cleanKey = sanitizeKey(obj?.Key);
            if (!cleanKey) {
                continue;
            }

            const baseWithExt = path.posix.basename(cleanKey);
            const baseNoExt = stripExt(baseWithExt);
            if (
                activePreviewKeysOut &&
                cleanKey.startsWith(previewPrefix) &&
                !parseSoftDeleteBase(baseNoExt)
            ) {
                activePreviewKeysOut.add(cleanKey);
            }
            if (!dueBaseSet.has(baseNoExt)) {
                continue;
            }
            const entry = groups.get(baseNoExt) || {
                previewKeys: [],
                variantKeys: [],
            };
            if (cleanKey.startsWith(PREVIEW_ROOT)) {
                entry.previewKeys.push(cleanKey);
            } else {
                entry.variantKeys.push(cleanKey);
            }
            groups.set(baseNoExt, entry);
        }
    }

    return groups;
}

async function deleteKeysTracked(keys, deleteFn = deleteFromS3) {
    const succeeded = [];
    const failed = [];
    await mapWithConcurrency(keys, DELETE_CONCURRENCY, async (key) => {
        try {
            await deleteFn(key);
            succeeded.push(key);
        } catch (err) {
            failed.push(key);
            console.error('Failed to delete expired soft-delete key', key, err);
        }
    });
    return { succeeded, failed };
}

export async function sweepExpiredSoftDeletedMedia(
    now = new Date(),
    deps = {},
) {
    const listFn = deps.listObjects || listObjects;
    const deleteFn = deps.deleteFromS3 || deleteFromS3;
    const syncFn = deps.syncCardByPath || syncCardByPath;
    const deleteMetadata =
        deps.deleteMediaMetadataKeys || deleteMediaMetadataKeys;
    const pruneShares =
        deps.pruneShareSelectedItems !== undefined
            ? deps.pruneShareSelectedItems
            : !deps.listObjects
              ? pruneShareSelectedItems
              : null;
    const getBusyFolders =
        deps.getFoldersWithActiveJobs || getFoldersWithActiveJobs;
    const runExclusive =
        typeof deps.runExclusive === 'function'
            ? deps.runExclusive
            : (fn) => fn();
    const isStopped =
        typeof deps.isStopped === 'function' ? deps.isStopped : () => false;
    const signal = deps.signal || null;
    const useDbSweepLock =
        deps.acquireFolderSweepLock !== undefined || !deps.listObjects;
    const acquireLock = deps.acquireFolderSweepLock || acquireFolderSweepLock;
    const releaseLock = deps.releaseFolderSweepLock || releaseFolderSweepLock;
    const touchLock = deps.touchJobLock || touchJobLock;

    // Сканируем preview/ ВНЕ глобального мьютекса воркера, чтобы не блокировать очередь загрузок
    const previewObjects = await listAllObjectsForPrefix(PREVIEW_ROOT, listFn);
    if (isStopped() || signal?.aborted) {
        return {
            scannedPreviewObjects: previewObjects.length,
            foldersWithDueGroups: 0,
            dueGroups: 0,
            deletedKeys: 0,
            failedDeletes: 0,
            syncedFolders: 0,
            skippedFolders: 0,
        };
    }

    const dueByFolder = dueDeleteGroupsFromPreviewObjects(previewObjects, now);

    let dueGroups = 0;
    let deletedKeys = 0;
    let failedDeletes = 0;
    let syncedFolders = 0;
    let skippedFolders = 0;

    if (dueByFolder.size === 0) {
        return {
            scannedPreviewObjects: previewObjects.length,
            foldersWithDueGroups: 0,
            dueGroups: 0,
            deletedKeys: 0,
            failedDeletes: 0,
            syncedFolders: 0,
            skippedFolders: 0,
        };
    }

    const rawBusyInitial = await getBusyFolders();
    const busyFolders = new Set(
        [...(rawBusyInitial || [])].map((f) => String(f).trim().toLowerCase()),
    );

    for (const [folderPath, dueBaseSet] of dueByFolder.entries()) {
        if (isStopped() || signal?.aborted) {
            break;
        }
        dueGroups += dueBaseSet.size;

        if (busyFolders.has(folderPath)) {
            skippedFolders += 1;
            console.warn(
                '[soft-delete-sweeper] Skipping folder with active queue job:',
                folderPath,
            );
            continue;
        }

        await runExclusive(async () => {
            if (isStopped() || signal?.aborted) {
                return;
            }

            // Атомарная межпроцессная блокировка (общий PG advisory lock + строка в public.jobs):
            // исключает TOCTOU-гонку между sweeper в photo-worker и HTTP restore в backend.
            let sweepLock = null;
            let lockHeartbeat = null;
            if (useDbSweepLock) {
                sweepLock = await acquireLock(folderPath);
                if (!sweepLock?.acquired) {
                    skippedFolders += 1;
                    console.warn(
                        '[soft-delete-sweeper] Deferring deletion; folder locked by active job:',
                        folderPath,
                        sweepLock?.activeJobType || '',
                    );
                    return;
                }
                if (sweepLock.id) {
                    lockHeartbeat = setInterval(() => {
                        touchLock(sweepLock.id, sweepLock.lockToken).catch(
                            () => {},
                        );
                    }, 60 * 1000);
                    if (typeof lockHeartbeat.unref === 'function') {
                        lockHeartbeat.unref();
                    }
                }
            }

            try {
                const activePreviewKeys = new Set();
                const groups = await collectKeysByBaseForFolder(
                    folderPath,
                    dueBaseSet,
                    listFn,
                    { activePreviewKeysOut: activePreviewKeys },
                );
                if (groups.size === 0) {
                    return;
                }

                // Повторная проверка при мокированных тестах без DB-блокировки
                if (!useDbSweepLock) {
                    const busyNowRaw = await getBusyFolders();
                    const busyNow = new Set(
                        [...(busyNowRaw || [])].map((f) =>
                            String(f).trim().toLowerCase(),
                        ),
                    );
                    if (busyNow.has(folderPath)) {
                        skippedFolders += 1;
                        console.warn(
                            '[soft-delete-sweeper] Deferring deletion for folder with newly queued job:',
                            folderPath,
                        );
                        return;
                    }
                }

                // Фаза 1: удаляем все не-preview варианты по каждой группе
                const previewKeysReadyToDelete = [];
                let folderDeleted = 0;

                for (const [, group] of groups.entries()) {
                    if (isStopped() || signal?.aborted) {
                        break;
                    }
                    if (group.variantKeys.length > 0) {
                        const res = await deleteKeysTracked(
                            group.variantKeys,
                            deleteFn,
                        );
                        folderDeleted += res.succeeded.length;
                        failedDeletes += res.failed.length;
                        if (res.failed.length > 0) {
                            // Варианты удалились не полностью — оставляем preview/,
                            // чтобы следующий проход повторил очистку без сирот!
                            continue;
                        }
                    }
                    previewKeysReadyToDelete.push(...group.previewKeys);
                }

                // Фаза 2: удаляем preview/ только для полностью очищенных групп
                let deletedPreviewKeys = [];
                if (previewKeysReadyToDelete.length > 0) {
                    const prevRes = await deleteKeysTracked(
                        previewKeysReadyToDelete,
                        deleteFn,
                    );
                    folderDeleted += prevRes.succeeded.length;
                    failedDeletes += prevRes.failed.length;
                    deletedPreviewKeys = prevRes.succeeded;
                }

                deletedKeys += folderDeleted;

                if (deletedPreviewKeys.length > 0) {
                    try {
                        await deleteMetadata(deletedPreviewKeys);
                    } catch (metaErr) {
                        console.error(
                            'Failed to prune media_metadata after expired media cleanup',
                            folderPath,
                            metaErr.message,
                        );
                    }
                    if (typeof pruneShares === 'function') {
                        const sharePruneKeys = [];
                        for (const delPreviewKey of deletedPreviewKeys) {
                            sharePruneKeys.push(delPreviewKey);
                            const parsedDel = parseDeleteBaseFromPreviewKey(
                                delPreviewKey,
                                folderPath,
                            );
                            if (parsedDel?.originalBase) {
                                const canonicalKey = `${PREVIEW_ROOT}${folderPath}/${parsedDel.originalBase}.webp`;
                                if (!activePreviewKeys.has(canonicalKey)) {
                                    sharePruneKeys.push(canonicalKey);
                                }
                            }
                        }
                        try {
                            await pruneShares(sharePruneKeys);
                        } catch (shareErr) {
                            console.error(
                                'Failed to prune share_links selected_items after expired media cleanup',
                                folderPath,
                                shareErr.message,
                            );
                        }
                    }
                }

                if (folderDeleted > 0) {
                    try {
                        await syncFn(folderPath);
                        syncedFolders += 1;
                    } catch (syncErr) {
                        console.error(
                            'Failed to sync card after expired media cleanup',
                            folderPath,
                            syncErr,
                        );
                    }
                }
            } finally {
                if (lockHeartbeat) {
                    clearInterval(lockHeartbeat);
                }
                if (sweepLock?.id) {
                    const releaseAttempts = 3;
                    for (
                        let relAttempt = 1;
                        relAttempt <= releaseAttempts;
                        relAttempt += 1
                    ) {
                        try {
                            await releaseLock(
                                sweepLock.id,
                                sweepLock.lockToken,
                            );
                            break;
                        } catch (relErr) {
                            if (relAttempt >= releaseAttempts) {
                                console.error(
                                    '[soft-delete-sweeper] Failed to release folder sweep lock after retries:',
                                    folderPath,
                                    relErr.message,
                                );
                            } else {
                                await new Promise((resolve) =>
                                    setTimeout(resolve, 150 * relAttempt),
                                );
                            }
                        }
                    }
                }
            }
        });
    }

    return {
        scannedPreviewObjects: previewObjects.length,
        foldersWithDueGroups: dueByFolder.size,
        dueGroups,
        deletedKeys,
        failedDeletes,
        syncedFolders,
        skippedFolders,
    };
}

/**
 * Принудительно (по запросу администратора) безвозвратно удаляет указанные
 * soft-deleted preview-ключи и все их варианты в S3, используя те же гарантии,
 * что и автоматический sweeper:
 * - межпроцессная блокировка папки `acquireFolderSweepLock`;
 * - удаление всех не-preview вариантов строго ДО `preview/`;
 * - очистка `public.media_metadata` и удаление ключей из `share_links.selected_items`;
 * - пересчёт карточки `syncCardByPath`.
 *
 * @param {string[]} keys
 * @param {object} deps
 * @returns {Promise<{ purged: string[], failed: Array<{ key: string, reason: string }> }>}
 */
export async function purgePendingDeleteKeys(keys, deps = {}) {
    const listFn = deps.listObjects || listObjects;
    const deleteFn = deps.deleteFromS3 || deleteFromS3;
    const syncFn = deps.syncCardByPath || syncCardByPath;
    const deleteMetadata =
        deps.deleteMediaMetadataKeys || deleteMediaMetadataKeys;
    const pruneShares =
        deps.pruneShareSelectedItems !== undefined
            ? deps.pruneShareSelectedItems
            : pruneShareSelectedItems;
    const acquireLock = deps.acquireFolderSweepLock || acquireFolderSweepLock;
    const releaseLock = deps.releaseFolderSweepLock || releaseFolderSweepLock;
    const touchLock = deps.touchJobLock || touchJobLock;

    const purged = [];
    const failed = [];
    const byFolder = new Map();
    const seenKeys = new Set();

    for (const rawKey of Array.isArray(keys) ? keys : []) {
        const rawStr = typeof rawKey === 'string' ? rawKey.trim() : '';
        if (
            !rawStr ||
            rawStr.includes('..') ||
            rawStr.includes('\\') ||
            rawStr.includes('\0')
        ) {
            failed.push({ key: String(rawKey || ''), reason: 'invalid_key' });
            continue;
        }
        const cleanKey = sanitizeKey(rawStr);
        if (seenKeys.has(cleanKey)) {
            continue;
        }
        seenKeys.add(cleanKey);

        const folderPath = extractFolderPathFromPreviewKey(cleanKey);
        if (!folderPath) {
            failed.push({ key: cleanKey, reason: 'invalid_key' });
            continue;
        }
        const parsed = parseDeleteBaseFromPreviewKey(cleanKey, folderPath);
        if (!parsed) {
            failed.push({ key: cleanKey, reason: 'not_pending_delete' });
            continue;
        }

        const list = byFolder.get(folderPath) || [];
        list.push({
            key: cleanKey,
            deleteBase: parsed.deleteBase,
            originalBase: parsed.originalBase,
        });
        byFolder.set(folderPath, list);
    }

    for (const [folderPath, items] of byFolder.entries()) {
        const sweepLock = await acquireLock(folderPath);
        if (!sweepLock?.acquired) {
            for (const item of items) {
                failed.push({ key: item.key, reason: 'folder_busy' });
            }
            continue;
        }

        let lockHeartbeat = null;
        if (sweepLock.id) {
            lockHeartbeat = setInterval(() => {
                touchLock(sweepLock.id, sweepLock.lockToken).catch(() => {});
            }, 60 * 1000);
            if (typeof lockHeartbeat.unref === 'function') {
                lockHeartbeat.unref();
            }
        }

        try {
            const dueBaseSet = new Set(items.map((item) => item.deleteBase));
            const activePreviewKeys = new Set();
            const groups = await collectKeysByBaseForFolder(
                folderPath,
                dueBaseSet,
                listFn,
                { activePreviewKeysOut: activePreviewKeys },
            );

            const deletedPreviewKeys = [];
            const sharePruneKeys = [];
            let folderDeletedAny = false;

            for (const item of items) {
                const group = groups.get(item.deleteBase);
                if (
                    !group ||
                    (group.previewKeys.length === 0 &&
                        group.variantKeys.length === 0)
                ) {
                    failed.push({ key: item.key, reason: 'not_found' });
                    continue;
                }

                // Фаза 1: удаляем все не-preview варианты ДО preview/
                if (group.variantKeys.length > 0) {
                    const variantRes = await deleteKeysTracked(
                        group.variantKeys,
                        deleteFn,
                    );
                    if (variantRes.succeeded.length > 0) {
                        folderDeletedAny = true;
                    }
                    if (variantRes.failed.length > 0) {
                        failed.push({
                            key: item.key,
                            reason: 'variant_delete_failed',
                        });
                        continue;
                    }
                }

                // Фаза 2: удаляем preview/ только если все варианты очищены
                if (group.previewKeys.length > 0) {
                    const previewRes = await deleteKeysTracked(
                        group.previewKeys,
                        deleteFn,
                    );
                    if (previewRes.succeeded.length > 0) {
                        folderDeletedAny = true;
                    }
                    if (previewRes.failed.length > 0) {
                        failed.push({
                            key: item.key,
                            reason: 'preview_delete_failed',
                        });
                        continue;
                    }
                    deletedPreviewKeys.push(...previewRes.succeeded);
                    sharePruneKeys.push(...previewRes.succeeded);
                }

                const originalPreviewKey = `${PREVIEW_ROOT}${folderPath}/${item.originalBase}.webp`;
                if (!activePreviewKeys.has(originalPreviewKey)) {
                    sharePruneKeys.push(originalPreviewKey);
                }
                purged.push(item.key);
            }

            if (deletedPreviewKeys.length > 0) {
                try {
                    await deleteMetadata(deletedPreviewKeys);
                } catch (metaErr) {
                    console.error(
                        'Failed to prune media_metadata after manual purge',
                        folderPath,
                        metaErr?.message || metaErr,
                    );
                }
                if (
                    typeof pruneShares === 'function' &&
                    sharePruneKeys.length > 0
                ) {
                    try {
                        await pruneShares(sharePruneKeys);
                    } catch (shareErr) {
                        console.error(
                            'Failed to prune share_links selected_items after manual purge',
                            folderPath,
                            shareErr?.message || shareErr,
                        );
                    }
                }
            }

            if (folderDeletedAny) {
                try {
                    await syncFn(folderPath);
                } catch (syncErr) {
                    console.error(
                        'Failed to sync card after manual purge',
                        folderPath,
                        syncErr,
                    );
                }
            }
        } finally {
            if (lockHeartbeat) {
                clearInterval(lockHeartbeat);
            }
            if (sweepLock?.id) {
                const releaseAttempts = 3;
                for (
                    let relAttempt = 1;
                    relAttempt <= releaseAttempts;
                    relAttempt += 1
                ) {
                    try {
                        await releaseLock(sweepLock.id, sweepLock.lockToken);
                        break;
                    } catch (relErr) {
                        if (relAttempt >= releaseAttempts) {
                            console.error(
                                '[soft-delete-sweeper] Failed to release folder sweep lock after manual purge:',
                                folderPath,
                                relErr?.message || relErr,
                            );
                        } else {
                            await new Promise((resolve) =>
                                setTimeout(resolve, 150 * relAttempt),
                            );
                        }
                    }
                }
            }
        }
    }

    return { purged, failed };
}

export function startSoftDeleteSweeper(options = {}) {
    const runExclusive =
        typeof options?.runExclusive === 'function'
            ? options.runExclusive
            : (fn) => fn();
    const initialDelayMs =
        Number.isFinite(Number(options?.initialDelayMs)) &&
        Number(options?.initialDelayMs) > 0
            ? Math.floor(Number(options.initialDelayMs))
            : 0;
    const deps = options?.deps || {};
    let timer = null;
    let startTimer = null;
    let activeRun = null;
    let stopped = false;
    const abortController = new AbortController();

    const runOnce = async () => {
        if (stopped || activeRun) {
            return activeRun;
        }

        activeRun = (async () => {
            try {
                const result = await sweepExpiredSoftDeletedMedia(new Date(), {
                    ...deps,
                    runExclusive,
                    isStopped: () => stopped,
                    signal: abortController.signal,
                });
                console.log('[soft-delete-sweeper] scan result', result);
            } catch (err) {
                if (!stopped && err?.name !== 'AbortError') {
                    console.error(
                        '[soft-delete-sweeper] cleanup iteration failed',
                        err,
                    );
                }
            } finally {
                activeRun = null;
            }
        })();

        return activeRun;
    };

    timer = setInterval(() => {
        void runOnce();
    }, SWEEP_INTERVAL_MS);
    if (typeof timer.unref === 'function') {
        timer.unref();
    }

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
        void runOnce();
    }

    return async function stopSweeper() {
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
