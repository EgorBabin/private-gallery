import sharp from 'sharp';
import {
    uploadToS3,
    getObjectBufferFromS3,
    deleteFromS3,
    headObjectMeta,
    DERIVED_CACHE_CONTROL,
} from '../utils/s3Client.js';
import { parseCardPath } from '../utils/cardsStore.js';
import { syncCardByPath } from '../utils/galleryCardSync.js';
import { setJobProgress } from '../utils/s3Cache.js';
import { normalizeEtag } from '../utils/folderListing.js';
import {
    buildGpsIfd3Exif,
    normalizeMediaCoordinates,
    saveDimensions,
} from '../utils/mediaDimensions.js';
import {
    computeFastContentFingerprint,
    extractPhotoExifInfo,
} from '../utils/contentFingerprint.js';
import { decodeSourceImage } from '../utils/sourceDecoder.js';
import { extractLocation, hasLocation } from '../utils/stripLocation.js';
import {
    JOB_HEARTBEAT_INTERVAL_MS,
    startJobLockHeartbeat,
    touchJobLock,
} from '../utils/jobQueue.js';
import { processGalleryReorderJob } from './galleryReorderJobProcessor.js';
import { processGallerySoftDeleteJob } from './gallerySoftDeleteJobProcessor.js';
import { processGalleryReconcileJob } from './galleryReconcileJobProcessor.js';
import { processVideoJob } from './videoJobProcessor.js';
import { enqueueAlbumUploadNotification } from '../utils/pushService.js';
import {
    isDeterministicInvalidMediaError,
    isNotFoundError,
    isPermanentJobError,
    markPermanentInvalidMedia,
    markPermanentJobError,
    markPrivacyFailClosed,
} from '../utils/jobErrors.js';

sharp.concurrency(1);
sharp.cache(false);

const PREVIEW_ROOT = 'preview/';
const SCREEN_SIZES = [
    { dir: 'preview', width: 400 },
    { dir: 'screen-1280', width: 1280 },
    { dir: 'screen-1920', width: 1920 },
    { dir: 'screen-2560', width: 2560 },
];
const VIDEO_DIRS = ['video_1440', 'video_1080', 'video_720'];
// effort 4 в 2-3 раза быстрее 6 при почти том же размере файла
const WEBP_OPTIONS = { quality: 85, effort: 4 };
const MAX_IMAGE_PIXELS = 220_000_000;
const MAX_IMAGE_DIMENSION = 25_000;
const SHARP_INPUT_OPTIONS = {
    failOn: 'truncated',
    limitInputPixels: MAX_IMAGE_PIXELS,
};
const SAFE_BASE_NAME_RE = /^(?:video_)?[A-Za-z0-9_-]{1,128}$/;
const JOB_TYPE_UPLOAD = 'photo-upload';
const JOB_TYPE_VIDEO_UPLOAD = 'video-upload';
const JOB_TYPE_REORDER = 'gallery-reorder';
const JOB_TYPE_SOFT_DELETE = 'gallery-soft-delete';
const JOB_TYPE_RECONCILE = 'gallery-reconcile';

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

function createAbortError() {
    const err = new Error('Photo job aborted');
    err.name = 'AbortError';
    return err;
}

function formatSafeLogError(err) {
    const code =
        err?.code ||
        err?.Code ||
        (err?.$metadata?.httpStatusCode
            ? `HTTP_${err.$metadata.httpStatusCode}`
            : null);
    const name =
        err && typeof err === 'object' && typeof err.name === 'string'
            ? err.name.slice(0, 64)
            : 'Error';
    return code ? `${name}:${String(code).slice(0, 64)}` : name;
}

function normalizeUploadJob(rawPayload) {
    const payload =
        rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
    const rawFolderPath = String(payload.folderPath || '').trim();
    const baseName = String(payload.baseName || '').trim();
    const sourceKey = String(payload.sourceKey || '')
        .trim()
        .replace(/^\/+/, '');
    const statusKey = String(payload.statusKey || '')
        .trim()
        .replace(/^\/+/, '');
    const originalKey =
        String(payload.originalKey || '')
            .trim()
            .replace(/^\/+/, '') || null;

    if (!rawFolderPath) {
        throw markPermanentJobError(
            new Error('Invalid queue payload: folderPath is required'),
        );
    }
    const parsedFolder = parseCardPath(rawFolderPath);
    if (!parsedFolder || parsedFolder.path !== rawFolderPath.toLowerCase()) {
        throw markPermanentJobError(
            new Error('Invalid queue payload: folderPath is invalid'),
        );
    }
    const folderPath = parsedFolder.path;
    if (!baseName || !SAFE_BASE_NAME_RE.test(baseName)) {
        throw markPermanentJobError(
            new Error('Invalid queue payload: baseName is required'),
        );
    }
    if (
        !sourceKey ||
        hasUnsafeKeyChars(sourceKey) ||
        (!sourceKey.startsWith(`original_photo/${folderPath}/`) &&
            !sourceKey.startsWith(`processing/source/${folderPath}/`))
    ) {
        throw markPermanentJobError(
            new Error('Invalid queue payload: sourceKey is invalid'),
        );
    }
    if (
        originalKey &&
        (hasUnsafeKeyChars(originalKey) ||
            !originalKey.startsWith(`original_photo/${folderPath}/`))
    ) {
        throw markPermanentJobError(
            new Error('Invalid queue payload: originalKey is invalid'),
        );
    }
    if (
        !statusKey ||
        hasUnsafeKeyChars(statusKey) ||
        !statusKey.startsWith(`processing/${folderPath}/`)
    ) {
        throw markPermanentJobError(
            new Error('Invalid queue payload: statusKey is invalid'),
        );
    }

    const stripGps =
        payload.stripGps !== undefined
            ? Boolean(payload.stripGps)
            : String(process.env.STRIP_GPS_ON_UPLOAD || '')
                  .trim()
                  .toLowerCase() === 'true';
    const stripGpsDerived =
        payload.stripGpsDerived !== undefined
            ? Boolean(payload.stripGpsDerived)
            : true;
    const saveMapCoords =
        payload.saveMapCoords !== undefined
            ? Boolean(payload.saveMapCoords)
            : !stripGps;
    const coords = saveMapCoords
        ? normalizeMediaCoordinates(payload.latitude, payload.longitude)
        : { latitude: null, longitude: null };

    return {
        folderPath,
        baseName,
        sourceKey,
        statusKey,
        originalKey,
        videoFlag: Boolean(payload.videoFlag),
        stripGps,
        stripGpsDerived,
        saveMapCoords,
        latitude: coords.latitude,
        longitude: coords.longitude,
        cleanupSource: Boolean(payload.cleanupSource),
        fileSize: Number.isSafeInteger(Number(payload.fileSize))
            ? Number(payload.fileSize)
            : null,
        contentHash: String(payload.contentHash || '').trim() || null,
        takenAt: payload.takenAt || null,
        cameraModel: payload.cameraModel || null,
        notifyFamily: payload.notifyFamily !== false,
        uploaderUserId:
            payload.uploaderUserId !== undefined &&
            payload.uploaderUserId !== null
                ? String(payload.uploaderUserId).trim() || null
                : null,
        uploaderName: String(payload.uploaderName || '').trim() || null,
    };
}

async function writeStatus(statusKey, statusPayload, s3Upload = uploadToS3) {
    await s3Upload(
        Buffer.from(JSON.stringify(statusPayload)),
        statusKey,
        'application/json',
    );
}

async function safeWriteStatus(
    statusKey,
    statusPayload,
    { writeProgress = setJobProgress, s3Upload = uploadToS3 } = {},
) {
    await writeProgress(statusKey, statusPayload);
    try {
        await writeStatus(statusKey, statusPayload, s3Upload);
    } catch (err) {
        console.error('Failed to write job status', formatSafeLogError(err));
    }
}

async function cleanupUploadedKeys(keys, s3Delete = deleteFromS3) {
    for (const key of keys) {
        try {
            await s3Delete(key);
        } catch (err) {
            console.error(
                'Failed to cleanup object after failed job',
                formatSafeLogError(err),
            );
        }
    }
}

async function assertReadableImage(buffer, key) {
    let meta;
    try {
        meta = await sharp(buffer, SHARP_INPUT_OPTIONS).metadata();
    } catch (err) {
        throw markPermanentInvalidMedia(
            new Error(`Invalid image in S3 key "${key}": ${String(err)}`),
        );
    }
    const w = Number(meta?.width) || 0;
    const h = Number(meta?.height) || 0;
    if (
        w <= 0 ||
        h <= 0 ||
        w > MAX_IMAGE_DIMENSION ||
        h > MAX_IMAGE_DIMENSION ||
        w * h > MAX_IMAGE_PIXELS
    ) {
        throw markPermanentInvalidMedia(
            new Error(
                `Invalid image in S3 key "${key}": image dimensions exceed limit (${w}x${h})`,
            ),
        );
    }
    return meta;
}

// Исходник декодируется один раз: EXIF-поворот (фото с телефона иначе
// лежат набок) и уменьшение до самого большого размера в raw-пиксели,
// из которых затем режутся все варианты. Ограничение height защищает от
// узких пиксельных бомб (например 2560x100000 -> 1 ГБ raw-буфер).
async function decodeOriented(source, maxWidth, maxHeight = maxWidth * 4) {
    let pipeline = sharp(source.input, SHARP_INPUT_OPTIONS);
    if (!source.oriented) {
        pipeline = pipeline.rotate();
    }
    const boundedHeight = Math.min(8192, Math.max(maxWidth, maxHeight));
    const { data, info } = await pipeline
        .resize({
            width: maxWidth,
            height: boundedHeight,
            withoutEnlargement: true,
            fit: 'inside',
        })
        .raw()
        .toBuffer({ resolveWithObject: true });

    return {
        data,
        rawInput: {
            raw: {
                width: info.width,
                height: info.height,
                channels: info.channels,
            },
        },
    };
}

async function encodeWebp(decoded, width, { gpsCoords = null } = {}) {
    const boundedHeight = Math.min(8192, width * 4);
    let pipeline = sharp(decoded.data, decoded.rawInput).resize({
        width,
        height: boundedHeight,
        withoutEnlargement: true,
        fit: 'inside',
    });
    const gpsIfd3 = gpsCoords
        ? buildGpsIfd3Exif(gpsCoords.latitude, gpsCoords.longitude)
        : null;
    if (gpsIfd3) {
        pipeline = pipeline.withExif({ IFD3: gpsIfd3 });
    }
    const { data, info } = await pipeline
        .webp(WEBP_OPTIONS)
        .toBuffer({ resolveWithObject: true });

    if (!data.length || !info.width || !info.height) {
        throw new Error(`Failed to encode WebP (${width}px)`);
    }
    return { buffer: data, width: info.width, height: info.height };
}

async function buildImageOutputs(
    source,
    folderPath,
    baseName,
    { gpsCoords = null } = {},
) {
    const maxWidth = Math.max(...SCREEN_SIZES.map((size) => size.width));
    const decoded = await decodeOriented(source, maxWidth, 8192);
    // Освобождаем исходный буфер (до 100 МБ) сразу после декодирования в raw
    source.input = null;

    const outputs = [];
    for (const size of SCREEN_SIZES) {
        const encoded = await encodeWebp(decoded, size.width, { gpsCoords });
        outputs.push({
            key: `${size.dir}/${folderPath}/${baseName}.webp`,
            cacheControl: DERIVED_CACHE_CONTROL,
            ...encoded,
        });
    }

    return outputs;
}

async function buildVideoOutputs(
    source,
    folderPath,
    baseName,
    { gpsCoords = null } = {},
) {
    const previewWidth = 400;
    const decoded = await decodeOriented(source, previewWidth, 1600);
    source.input = null;
    const encoded = await encodeWebp(decoded, previewWidth, { gpsCoords });

    const previewKey = `${PREVIEW_ROOT}${folderPath}/${baseName}.webp`;
    const outputs = [
        { key: previewKey, cacheControl: DERIVED_CACHE_CONTROL, ...encoded },
    ];
    for (const dir of VIDEO_DIRS) {
        outputs.push({
            key: `${dir}/${folderPath}/.placeholder`,
            buffer: Buffer.alloc(0),
        });
    }
    return outputs;
}

async function savePreviewDimensions(
    outputs,
    mediaMeta = {},
    saveDims = saveDimensions,
) {
    const preview = outputs.find(
        (output) => output.key.startsWith(PREVIEW_ROOT) && output.etag,
    );
    if (!preview) {
        return;
    }
    try {
        await saveDims(preview.etag, preview.width, preview.height, {
            ...mediaMeta,
            previewKey: preview.key,
        });
    } catch (err) {
        console.error(
            'Failed to save preview dimensions',
            formatSafeLogError(err),
        );
    }
}

async function uploadOutputsAtomically(
    outputs,
    {
        signal = null,
        isLockLost = () => false,
        s3Upload = uploadToS3,
        s3Delete = deleteFromS3,
    } = {},
) {
    const uploadedKeys = [];
    const results = await Promise.allSettled(
        outputs.map(async (output) => {
            const result = await s3Upload(output.buffer, output.key, null, {
                cacheControl: output.cacheControl,
                signal,
            });
            output.etag = normalizeEtag(result?.ETag);
            uploadedKeys.push(output.key);
            return output.key;
        }),
    );

    const failed = results.find((r) => r.status === 'rejected');
    if (failed) {
        if (!isLockLost()) {
            await cleanupUploadedKeys(uploadedKeys, s3Delete);
        }
        throw failed.reason;
    }
    return uploadedKeys;
}

async function processUploadJob(rawPayload, context = {}) {
    const job = normalizeUploadJob(rawPayload);
    const {
        jobId = null,
        lockToken = null,
        signal: externalSignal = null,
        attempt = 1,
        maxAttempts = 1,
        deps = {},
    } = context;
    const s3GetBuffer = deps.getObjectBufferFromS3 || getObjectBufferFromS3;
    const s3Upload = deps.uploadToS3 || uploadToS3;
    const s3Delete = deps.deleteFromS3 || deleteFromS3;
    const s3Head =
        deps.headObjectMeta !== undefined
            ? deps.headObjectMeta
            : deps.getObjectBufferFromS3
              ? null
              : headObjectMeta;
    const decodeImage = deps.decodeSourceImage || decodeSourceImage;
    const writeProgress = deps.setJobProgress || setJobProgress;
    const syncCard = deps.syncCardByPath || syncCardByPath;
    const saveDims = deps.saveDimensions || saveDimensions;
    const touchLock = deps.touchJobLock || touchJobLock;
    const checkHasLocation = deps.hasLocation || hasLocation;
    const statusDeps = { writeProgress, s3Upload };
    const startedAt = new Date().toISOString();

    const lockGuard = startJobLockHeartbeat({
        jobId,
        lockToken,
        signal: externalSignal,
        touchJobLock: touchLock,
        intervalMs: deps.heartbeatIntervalMs ?? JOB_HEARTBEAT_INTERVAL_MS,
        logPrefix: '[photo-worker]',
    });
    const signal = lockGuard.signal;
    const throwIfAborted = () => {
        if (signal.aborted) {
            throw lockGuard.isLockLost()
                ? lockGuard.getLockLostError()
                : createAbortError();
        }
    };

    let uploadedKeys = [];
    let succeeded = false;
    let willRetry = false;
    let sourceDeleted = false;

    try {
        throwIfAborted();
        await safeWriteStatus(
            job.statusKey,
            {
                status: 'processing',
                kind: 'photo',
                stage: 'processing',
                progress: 25,
                startedAt,
                finishedAt: null,
                error: null,
            },
            statusDeps,
        );
        throwIfAborted();
        let sourceBuffer;
        try {
            sourceBuffer = await s3GetBuffer(job.sourceKey, {
                signal,
            });
        } catch (dlErr) {
            // Если повтор запустился после сбоя ackJob, но исходник уже удалён и preview готов —
            // не перезаписываем статус 'done' ошибкой.
            if (attempt > 1 && isNotFoundError(dlErr) && s3Head) {
                const existingPreviewKey = `${PREVIEW_ROOT}${job.folderPath}/${job.baseName}.webp`;
                const prevHead = await s3Head(existingPreviewKey, {
                    silentNotFound: true,
                    signal,
                }).catch(() => null);
                if (prevHead?.exists) {
                    succeeded = true;
                    return {
                        uploadedKeys: [existingPreviewKey],
                        alreadyCompleted: true,
                    };
                }
            }
            throw dlErr;
        }
        if (!sourceBuffer.length) {
            throw markPermanentInvalidMedia(
                new Error(`Source file is empty: ${job.sourceKey}`),
            );
        }

        // Defense-in-depth: fail-closed проверка GPS при включённой очистке
        if (job.stripGps && checkHasLocation(sourceBuffer)) {
            throw markPrivacyFailClosed(
                new Error(
                    `Fail-closed GPS strip verification failed for photo: ${job.sourceKey}`,
                ),
            );
        }

        const fileSize = job.fileSize || sourceBuffer.length || null;
        const contentHash =
            job.contentHash ||
            (await computeFastContentFingerprint(sourceBuffer).catch(
                () => null,
            ));
        let takenAt = job.takenAt || null;
        let cameraModel = job.cameraModel || null;
        if (!takenAt || !cameraModel) {
            const exifInfo = extractPhotoExifInfo(sourceBuffer);
            if (!takenAt) {
                takenAt = exifInfo.takenAt;
            }
            if (!cameraModel) {
                cameraModel = exifInfo.cameraModel;
            }
        }

        // Если stripGpsOriginals=true — оригинал без GPS, производные НИКОГДА не получают координаты;
        // GPS в производных WebP сохраняется ТОЛЬКО при !stripGps && !stripGpsDerived.
        const preserveDerivedGps = !job.stripGps && !job.stripGpsDerived;
        let extractedSourceLoc = null;
        if (
            preserveDerivedGps ||
            (job.saveMapCoords &&
                (job.latitude === null || job.longitude === null))
        ) {
            extractedSourceLoc = extractLocation(sourceBuffer);
        }

        let latitude = job.saveMapCoords ? job.latitude : null;
        let longitude = job.saveMapCoords ? job.longitude : null;
        if (
            job.saveMapCoords &&
            (latitude === null || longitude === null) &&
            extractedSourceLoc
        ) {
            latitude = extractedSourceLoc.latitude;
            longitude = extractedSourceLoc.longitude;
        }
        let derivedGpsCoords = preserveDerivedGps ? extractedSourceLoc : null;

        // HEIC (iPhone) и RAW камер переводятся в формат, понятный sharp;
        // сразу освобождаем ссылку на исходный буфер (до 100 МБ), чтобы снизить пик RAM.
        const source = await decodeImage(sourceBuffer, job.sourceKey, {
            signal,
        });
        sourceBuffer = null;

        throwIfAborted();
        const sharpMeta = await assertReadableImage(
            source.input,
            job.sourceKey,
        );
        if ((!takenAt || !cameraModel) && sharpMeta?.exif) {
            const sharpExif = extractPhotoExifInfo(sharpMeta.exif);
            if (!takenAt) {
                takenAt = sharpExif.takenAt;
            }
            if (!cameraModel) {
                cameraModel = sharpExif.cameraModel;
            }
        }
        if (
            sharpMeta?.exif &&
            ((job.saveMapCoords && (latitude === null || longitude === null)) ||
                (preserveDerivedGps && !derivedGpsCoords))
        ) {
            const sharpLoc = extractLocation(sharpMeta.exif);
            if (sharpLoc) {
                if (
                    job.saveMapCoords &&
                    (latitude === null || longitude === null)
                ) {
                    latitude = sharpLoc.latitude;
                    longitude = sharpLoc.longitude;
                }
                if (preserveDerivedGps && !derivedGpsCoords) {
                    derivedGpsCoords = sharpLoc;
                }
            }
        }

        const outputs = job.videoFlag
            ? await buildVideoOutputs(source, job.folderPath, job.baseName, {
                  gpsCoords: derivedGpsCoords,
              })
            : await buildImageOutputs(source, job.folderPath, job.baseName, {
                  gpsCoords: derivedGpsCoords,
              });

        throwIfAborted();
        await writeProgress(job.statusKey, {
            status: 'processing',
            kind: 'photo',
            stage: 'uploading',
            progress: 75,
            startedAt,
            finishedAt: null,
            error: null,
        });

        uploadedKeys = await uploadOutputsAtomically(outputs, {
            signal,
            isLockLost: lockGuard.isLockLost,
            s3Upload,
            s3Delete,
        });
        throwIfAborted();
        await savePreviewDimensions(
            outputs,
            {
                folderPath: job.folderPath,
                takenAt,
                cameraModel,
                fileSize,
                contentHash,
                uploaderUserId: job.uploaderUserId,
                latitude,
                longitude,
            },
            saveDims,
        );

        throwIfAborted();
        const previewKey =
            uploadedKeys.find((key) => key.startsWith(PREVIEW_ROOT)) || null;
        try {
            // заодно обновляет кэш листинга папки в Redis и last_upload_at карточки
            await syncCard(job.folderPath, previewKey, {
                touchLastUpload: true,
            });
        } catch (syncErr) {
            console.error(
                'Failed to sync card after image processing',
                formatSafeLogError(syncErr),
            );
        }

        throwIfAborted();
        if (job.uploaderUserId) {
            const enqueuePush =
                deps.enqueueAlbumUploadNotification ||
                enqueueAlbumUploadNotification;
            await enqueuePush({
                folderPath: job.folderPath,
                uploaderUserId: job.uploaderUserId,
                uploaderName: job.uploaderName,
                kind: job.videoFlag ? 'video' : 'photo',
                notifyFamily: job.notifyFamily !== false,
            }).catch((pushErr) => {
                console.error(
                    'Failed to enqueue album upload push notification',
                    formatSafeLogError(pushErr),
                );
            });
        }

        // статус "done" только после обновления кэша, чтобы клиент сразу видел файл
        throwIfAborted();
        await safeWriteStatus(
            job.statusKey,
            {
                status: 'done',
                kind: 'photo',
                stage: 'done',
                progress: 100,
                startedAt,
                finishedAt: new Date().toISOString(),
                error: null,
            },
            statusDeps,
        );
        succeeded = true;
    } catch (err) {
        const lockLost = lockGuard.isLockLost();
        const aborted =
            lockLost || Boolean(signal.aborted) || err?.name === 'AbortError';
        const deterministicRejection = isDeterministicInvalidMediaError(err);
        willRetry =
            !aborted && !isPermanentJobError(err) && attempt < maxAttempts;

        // Удаляем original_photo/ (когда sourceKey === originalKey) ТОЛЬКО при
        // детерминированной ошибке валидации/повреждённого файла или fail-closed GPS.
        // При временных ошибках (S3 5xx, сеть, таймаут, OOM) оригинал сохраняется!
        if (
            !aborted &&
            deterministicRejection &&
            job.sourceKey === job.originalKey
        ) {
            try {
                await s3Delete(job.sourceKey);
                sourceDeleted = true;
            } catch (cleanupErr) {
                console.error(
                    'Failed to cleanup invalid original photo object',
                    formatSafeLogError(cleanupErr),
                );
            }
        }

        if (!aborted) {
            if (willRetry) {
                await writeProgress(job.statusKey, {
                    status: 'processing',
                    kind: 'photo',
                    stage: 'retrying',
                    progress: 0,
                    startedAt,
                    finishedAt: null,
                    error: null,
                });
            } else {
                await safeWriteStatus(
                    job.statusKey,
                    {
                        status: 'error',
                        kind: 'photo',
                        stage: 'error',
                        progress: 0,
                        startedAt,
                        finishedAt: new Date().toISOString(),
                        error: 'Не удалось обработать изображение',
                    },
                    statusDeps,
                );
            }
        }
        if (lockLost) {
            throw lockGuard.getLockLostError();
        }
        throw err;
    } finally {
        lockGuard.stop();
        if (
            !signal.aborted &&
            !sourceDeleted &&
            (succeeded || !willRetry) &&
            job.cleanupSource &&
            job.sourceKey !== job.originalKey
        ) {
            try {
                await s3Delete(job.sourceKey);
            } catch (cleanupErr) {
                console.error(
                    'Failed to cleanup temporary source object',
                    formatSafeLogError(cleanupErr),
                );
            }
        }
    }

    return { uploadedKeys };
}

export async function processPhotoJob(rawPayload, context = {}) {
    const payload =
        rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
    const rawJobType = String(
        payload.jobType || payload.type || JOB_TYPE_UPLOAD,
    )
        .trim()
        .toLowerCase();

    if (rawJobType === JOB_TYPE_VIDEO_UPLOAD) {
        return processVideoJob(payload, context);
    }
    if (rawJobType === JOB_TYPE_REORDER) {
        return processGalleryReorderJob(payload, context);
    }
    if (rawJobType === JOB_TYPE_SOFT_DELETE) {
        return processGallerySoftDeleteJob(payload, context);
    }
    if (rawJobType === JOB_TYPE_RECONCILE) {
        return processGalleryReconcileJob(payload, context);
    }

    return processUploadJob(payload, context);
}
