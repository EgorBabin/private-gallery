import path from 'path';
import sharp from 'sharp';
import {
    DERIVED_CACHE_CONTROL,
    getObjectBufferFromS3,
    listAllObjects,
    uploadToS3,
} from '../utils/s3Client.js';
import { parseCardPath } from '../utils/cardsStore.js';
import { syncCardByPath } from '../utils/galleryCardSync.js';
import { normalizeEtag } from '../utils/folderListing.js';
import { saveDimensions } from '../utils/mediaDimensions.js';
import {
    computeFastContentFingerprint,
    extractPhotoExifInfo,
} from '../utils/contentFingerprint.js';
import {
    ORIGINAL_IMAGE_RE,
    decodeSourceImage,
} from '../utils/sourceDecoder.js';
import {
    JOB_HEARTBEAT_INTERVAL_MS,
    startJobLockHeartbeat,
    touchJobLock,
} from '../utils/jobQueue.js';
import {
    isPermanentJobError,
    markPermanentJobError,
} from '../utils/jobErrors.js';
import { parseSoftDeleteBase } from '../utils/deletionMarker.js';

sharp.concurrency(1);
sharp.cache(false);

const ORIGINAL_ROOT = 'original_photo/';
const PREVIEW_ROOT = 'preview/';
const SCREEN_DIRS = ['screen-1280', 'screen-1920', 'screen-2560'];
const WEBP_OPTIONS = { quality: 85, effort: 4 };
const MAX_IMAGE_PIXELS = 100_000_000;
const MAX_IMAGE_DIMENSION = 20_000;
const MAX_RECONCILE_HEIGHT = 8192;
const MAX_PREVIEW_HEIGHT = 1600;
const MAX_STATUS_ERRORS = 50;
const SHARP_INPUT_OPTIONS = {
    failOn: 'truncated',
    limitInputPixels: MAX_IMAGE_PIXELS,
};

function hasUnsafeKeyChars(key) {
    if (!key || key.includes('..') || key.includes('\\')) {
        return true;
    }
    for (let i = 0; i < key.length; i += 1) {
        const code = key.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) {
            return true;
        }
    }
    return false;
}

function formatSafeStatusError(stage, err) {
    const code =
        err?.code ||
        err?.Code ||
        (err?.$metadata?.httpStatusCode
            ? `HTTP_${err.$metadata.httpStatusCode}`
            : null);
    return code ? `${stage} (${String(code).slice(0, 40)})` : stage;
}

function buildErrorsStatusFields(errors) {
    return {
        errors: errors.slice(0, MAX_STATUS_ERRORS),
        errorCount: errors.length,
    };
}

function createAbortError() {
    const err = new Error('Gallery reconcile aborted');
    err.name = 'AbortError';
    return err;
}

function sanitizeKey(value) {
    return String(value || '')
        .trim()
        .replace(/^\/+/, '');
}

function normalizeReconcileJob(rawPayload) {
    const payload =
        rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
    const rawFolderPath = String(payload.folderPath || '').trim();
    const statusKey = sanitizeKey(payload.statusKey);
    const rawLimit = Number(payload.limit ?? 0);
    const limit =
        Number.isFinite(rawLimit) && rawLimit > 0
            ? Math.min(Math.floor(rawLimit), 1000)
            : 0;

    if (!rawFolderPath) {
        throw markPermanentJobError(
            new Error('Invalid reconcile payload: folderPath is required'),
        );
    }
    const parsedFolder = parseCardPath(rawFolderPath);
    if (!parsedFolder || parsedFolder.path !== rawFolderPath.toLowerCase()) {
        throw markPermanentJobError(
            new Error('Invalid reconcile payload: folderPath is invalid'),
        );
    }
    const folderPath = parsedFolder.path;
    if (
        !statusKey ||
        hasUnsafeKeyChars(statusKey) ||
        !statusKey.startsWith(`processing/reconcile/${folderPath}/`)
    ) {
        throw markPermanentJobError(
            new Error('Invalid reconcile payload: statusKey is invalid'),
        );
    }

    return {
        folderPath,
        statusKey,
        limit,
    };
}

export async function processGalleryReconcileJob(rawPayload, context = {}) {
    const job = normalizeReconcileJob(rawPayload);
    const {
        jobId: queueJobId = null,
        lockToken = null,
        signal: externalSignal = null,
        attempt = 1,
        maxAttempts = 1,
        deps = {},
    } = context;

    const s3ListAll = deps.listAllObjects || listAllObjects;
    const s3GetBuffer = deps.getObjectBufferFromS3 || getObjectBufferFromS3;
    const s3Upload = deps.uploadToS3 || uploadToS3;
    const decodeImage = deps.decodeSourceImage || decodeSourceImage;
    const syncCard = deps.syncCardByPath || syncCardByPath;
    const saveDims = deps.saveDimensions || saveDimensions;
    const touchLock = deps.touchJobLock || touchJobLock;

    const lockGuard = startJobLockHeartbeat({
        jobId: queueJobId,
        lockToken,
        signal: externalSignal,
        touchJobLock: touchLock,
        intervalMs: deps.heartbeatIntervalMs ?? JOB_HEARTBEAT_INTERVAL_MS,
        logPrefix: '[reconcile-worker]',
    });
    const signal = lockGuard.signal;
    const throwIfAborted = () => {
        if (signal.aborted) {
            throw lockGuard.isLockLost()
                ? lockGuard.getLockLostError()
                : createAbortError();
        }
    };

    const writeStatus = async (statusPayload) => {
        if (signal.aborted) {
            return;
        }
        try {
            await s3Upload(
                Buffer.from(JSON.stringify(statusPayload)),
                job.statusKey,
                'application/json',
            );
        } catch (err) {
            console.error(
                '[reconcile-worker]',
                formatSafeStatusError('write status failed', err),
            );
        }
    };

    const startedAt = new Date().toISOString();

    try {
        throwIfAborted();

        const origPrefix = `${ORIGINAL_ROOT}${job.folderPath}/`;
        const origFiles = (await s3ListAll(origPrefix)).filter((file) => {
            if (!file?.Key || !ORIGINAL_IMAGE_RE.test(file.Key)) {
                return false;
            }
            const baseWithExt = path.posix.basename(String(file.Key));
            const ext = path.posix.extname(baseWithExt);
            const baseNoExt = ext
                ? baseWithExt.slice(0, -ext.length)
                : baseWithExt;
            return !parseSoftDeleteBase(baseNoExt);
        });

        if (signal?.aborted) {
            throw createAbortError();
        }

        if (origFiles.length === 0) {
            await writeStatus({
                status: 'done',
                reason: 'no originals',
                startedAt,
                finishedAt: new Date().toISOString(),
            });
            return {
                folderPath: job.folderPath,
                total: 0,
                processed: 0,
                created: 0,
                errors: 0,
            };
        }

        const existingKeys = new Set();
        try {
            const previewList = await s3ListAll(
                `${PREVIEW_ROOT}${job.folderPath}/`,
            );
            previewList.forEach((obj) => obj?.Key && existingKeys.add(obj.Key));
        } catch (err) {
            console.error(
                '[reconcile-worker]',
                formatSafeStatusError('list preview objects failed', err),
            );
            throw err;
        }

        for (const dir of SCREEN_DIRS) {
            if (signal?.aborted) {
                throw createAbortError();
            }
            try {
                const list = await s3ListAll(`${dir}/${job.folderPath}/`);
                list.forEach((obj) => obj?.Key && existingKeys.add(obj.Key));
            } catch (err) {
                console.error(
                    '[reconcile-worker]',
                    formatSafeStatusError(`list ${dir} objects failed`, err),
                );
                throw err;
            }
        }

        const totalToCheck = origFiles.length;
        let processed = 0;
        let created = 0;
        const errors = [];

        await writeStatus({
            status: 'running',
            total: totalToCheck,
            processed,
            created,
            startedAt,
        });

        const sizes = [
            { dir: PREVIEW_ROOT.replace(/\/$/, ''), width: 400 },
            { dir: 'screen-1280', width: 1280 },
            { dir: 'screen-1920', width: 1920 },
            { dir: 'screen-2560', width: 2560 },
        ];
        const maxWidth = Math.max(...sizes.map((size) => size.width));

        for (const fileObj of origFiles) {
            if (signal?.aborted) {
                throw createAbortError();
            }
            if (job.limit > 0 && created >= job.limit) {
                break;
            }

            const origKey = fileObj.Key;
            if (!origKey) {
                continue;
            }

            let rel = origKey.startsWith(ORIGINAL_ROOT)
                ? origKey.slice(ORIGINAL_ROOT.length)
                : origKey;
            rel = rel.replace(/^\/+/, '');
            const ext = path.posix.extname(rel);
            const baseNoExt = ext ? rel.slice(0, -ext.length) : rel;

            const expected = [
                `${PREVIEW_ROOT}${baseNoExt}.webp`,
                ...SCREEN_DIRS.map((dir) => `${dir}/${baseNoExt}.webp`),
            ];
            const missing = expected.filter((key) => !existingKeys.has(key));

            if (missing.length === 0) {
                processed += 1;
                if (processed % 5 === 0) {
                    await writeStatus({
                        status: 'running',
                        total: totalToCheck,
                        processed,
                        created,
                        startedAt,
                    });
                }
                continue;
            }

            let origBuffer;
            try {
                origBuffer = await s3GetBuffer(origKey, { signal });
                if (!origBuffer.length) {
                    throw new Error('empty original object');
                }
            } catch (err) {
                if (signal?.aborted || err?.name === 'AbortError') {
                    throw err;
                }
                console.error(
                    '[reconcile-worker]',
                    formatSafeStatusError('original download failed', err),
                );
                errors.push({
                    key: origKey,
                    error: formatSafeStatusError('download failed', err),
                });
                processed += 1;
                await writeStatus({
                    status: 'running',
                    total: totalToCheck,
                    processed,
                    created,
                    ...buildErrorsStatusFields(errors),
                    startedAt,
                });
                continue;
            }

            let rawBase = null;
            const origFileSize = origBuffer.length || null;
            const origContentHash = await computeFastContentFingerprint(
                origBuffer,
            ).catch(() => null);
            let origExif = extractPhotoExifInfo(origBuffer);

            try {
                const source = await decodeImage(origBuffer, origKey, {
                    signal,
                });
                origBuffer = null;
                if (signal?.aborted) {
                    throw createAbortError();
                }
                const sharpMeta = await sharp(source.input, SHARP_INPUT_OPTIONS)
                    .metadata()
                    .catch((metaErr) => {
                        if (signal?.aborted || metaErr?.name === 'AbortError') {
                            throw metaErr;
                        }
                        return null;
                    });
                if (
                    sharpMeta?.width &&
                    sharpMeta?.height &&
                    (sharpMeta.width > MAX_IMAGE_DIMENSION ||
                        sharpMeta.height > MAX_IMAGE_DIMENSION ||
                        sharpMeta.width * sharpMeta.height > MAX_IMAGE_PIXELS)
                ) {
                    throw new Error(
                        `Image dimensions ${sharpMeta.width}x${sharpMeta.height} exceed limit`,
                    );
                }
                if (
                    (!origExif.takenAt || !origExif.cameraModel) &&
                    sharpMeta?.exif
                ) {
                    const sharpExif = extractPhotoExifInfo(sharpMeta.exif);
                    origExif = {
                        takenAt: origExif.takenAt || sharpExif.takenAt,
                        cameraModel:
                            origExif.cameraModel || sharpExif.cameraModel,
                    };
                }
                let pipeline = sharp(source.input, SHARP_INPUT_OPTIONS);
                if (!source.oriented) {
                    pipeline = pipeline.rotate();
                }
                rawBase = await pipeline
                    .resize({
                        width: maxWidth,
                        height: MAX_RECONCILE_HEIGHT,
                        withoutEnlargement: true,
                        fit: 'inside',
                    })
                    .raw()
                    .toBuffer({ resolveWithObject: true });
                source.input = null;
            } catch (err) {
                if (signal?.aborted || err?.name === 'AbortError') {
                    throw err;
                }
                console.error(
                    '[reconcile-worker]',
                    formatSafeStatusError('decode/resize failed', err),
                );
                errors.push({
                    key: origKey,
                    error: formatSafeStatusError('decode/resize failed', err),
                });
                processed += 1;
                await writeStatus({
                    status: 'running',
                    total: totalToCheck,
                    processed,
                    created,
                    ...buildErrorsStatusFields(errors),
                    startedAt,
                });
                continue;
            }

            for (const missKey of missing) {
                if (signal?.aborted) {
                    throw createAbortError();
                }
                try {
                    let targetWidth = 400;
                    let targetHeight = MAX_PREVIEW_HEIGHT;
                    if (missKey.startsWith('screen-1280/')) {
                        targetWidth = 1280;
                        targetHeight = MAX_RECONCILE_HEIGHT;
                    } else if (missKey.startsWith('screen-1920/')) {
                        targetWidth = 1920;
                        targetHeight = MAX_RECONCILE_HEIGHT;
                    } else if (missKey.startsWith('screen-2560/')) {
                        targetWidth = 2560;
                        targetHeight = MAX_RECONCILE_HEIGHT;
                    }

                    let outPipeline = sharp(rawBase.data, {
                        raw: {
                            width: rawBase.info.width,
                            height: rawBase.info.height,
                            channels: rawBase.info.channels,
                        },
                        limitInputPixels: MAX_IMAGE_PIXELS,
                    });
                    if (
                        rawBase.info.width > targetWidth ||
                        rawBase.info.height > targetHeight
                    ) {
                        outPipeline = outPipeline.resize({
                            width: targetWidth,
                            height: targetHeight,
                            withoutEnlargement: true,
                            fit: 'inside',
                        });
                    }

                    const { data: webpBuffer, info } = await outPipeline
                        .webp(WEBP_OPTIONS)
                        .toBuffer({ resolveWithObject: true });

                    const uploadRes = await s3Upload(
                        webpBuffer,
                        missKey,
                        'image/webp',
                        {
                            cacheControl: DERIVED_CACHE_CONTROL,
                            signal,
                        },
                    );
                    existingKeys.add(missKey);
                    created += 1;

                    if (
                        missKey.startsWith(PREVIEW_ROOT) &&
                        info?.width &&
                        info?.height
                    ) {
                        const etag = normalizeEtag(uploadRes?.ETag);
                        if (etag) {
                            await saveDims(etag, info.width, info.height, {
                                previewKey: missKey,
                                folderPath: job.folderPath,
                                takenAt: origExif.takenAt,
                                cameraModel: origExif.cameraModel,
                                fileSize: origFileSize,
                                contentHash: origContentHash,
                                // Пересобранные legacy-превью не считаются «новыми загрузками»
                                createdAt: new Date(0),
                            }).catch((dimErr) => {
                                console.error(
                                    '[reconcile-worker]',
                                    formatSafeStatusError(
                                        'save preview dimensions failed',
                                        dimErr,
                                    ),
                                );
                            });
                        }
                    }
                } catch (err) {
                    if (signal?.aborted || err?.name === 'AbortError') {
                        throw err;
                    }
                    console.error(
                        '[reconcile-worker]',
                        formatSafeStatusError('create/upload failed', err),
                    );
                    errors.push({
                        key: missKey,
                        error: formatSafeStatusError(
                            'create/upload failed',
                            err,
                        ),
                    });
                }
            }
            rawBase = null;

            processed += 1;
            await writeStatus({
                status: 'running',
                total: totalToCheck,
                processed,
                created,
                ...buildErrorsStatusFields(errors),
                startedAt,
            });
        }

        throwIfAborted();
        await writeStatus({
            status: 'done',
            total: totalToCheck,
            processed,
            created,
            ...buildErrorsStatusFields(errors),
            startedAt,
            finishedAt: new Date().toISOString(),
        });

        throwIfAborted();
        try {
            await syncCard(job.folderPath);
        } catch (syncErr) {
            console.error(
                '[reconcile-worker]',
                formatSafeStatusError('sync card failed', syncErr),
            );
        }

        return {
            folderPath: job.folderPath,
            total: totalToCheck,
            processed,
            created,
            errors: errors.length,
        };
    } catch (err) {
        const lockLost = lockGuard.isLockLost();
        const aborted =
            lockLost || Boolean(signal.aborted) || err?.name === 'AbortError';
        const willRetry =
            !aborted && !isPermanentJobError(err) && attempt < maxAttempts;
        if (!aborted) {
            if (willRetry) {
                await writeStatus({
                    status: 'running',
                    stage: 'retrying',
                    attempt,
                    maxAttempts,
                    startedAt,
                    at: new Date().toISOString(),
                });
            } else {
                await writeStatus({
                    status: 'error',
                    stage: 'error',
                    attempt,
                    maxAttempts,
                    error: formatSafeStatusError('reconcile failed', err),
                    startedAt,
                    at: new Date().toISOString(),
                });
            }
        }
        if (lockLost) {
            throw lockGuard.getLockLostError();
        }
        throw err;
    } finally {
        lockGuard.stop();
    }
}
