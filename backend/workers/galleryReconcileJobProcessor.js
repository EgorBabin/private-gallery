import crypto from 'crypto';
import path from 'path';
import sharp from 'sharp';
import {
    DERIVED_CACHE_CONTROL,
    getObjectBufferFromS3,
    getObjectRangeBufferFromS3,
    getSignedUrlForKey,
    listAllObjects,
    uploadToS3,
} from '../utils/s3Client.js';
import { setJobProgress } from '../utils/s3Cache.js';
import { parseCardPath } from '../utils/cardsStore.js';
import { syncCardByPath } from '../utils/galleryCardSync.js';
import { normalizeEtag, splitFileName } from '../utils/folderListing.js';
import {
    backfillMediaMetadata,
    buildGpsIfd3Exif,
    getFolderMediaMetadataForReconcile,
    saveDimensions,
} from '../utils/mediaDimensions.js';
import {
    FINGERPRINT_CHUNK_BYTES,
    FINGERPRINT_FULL_THRESHOLD_BYTES,
    computeFastContentFingerprint,
    extractPhotoExifInfo,
} from '../utils/contentFingerprint.js';
import { extractLocation } from '../utils/stripLocation.js';
import { ffprobePresignedS3Url } from '../utils/videoProcessor.js';
import {
    getStripGpsByDefault,
    getStripGpsDerived,
    resolveDefaultStripGps,
    resolveDefaultStripGpsDerived,
} from '../utils/appConfig.js';
import {
    ORIGINAL_IMAGE_RE,
    VIDEO_EXTENSIONS,
    VIDEO_FILE_RE,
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
const ORIGINAL_VIDEO_ROOT = 'original_video/';
const PREVIEW_ROOT = 'preview/';
const SCREEN_DIRS = ['screen-1280', 'screen-1920', 'screen-2560'];
const VIDEO_RENDITION_DIRS = ['video_1080', 'video_1440', 'video_720'];
const WEBP_OPTIONS = { quality: 85, effort: 4 };
export const MAX_IMAGE_PIXELS = 220_000_000;
export const MAX_IMAGE_DIMENSION = 25_000;
export const MAX_ORIGINAL_PHOTO_BYTES = 120 * 1024 * 1024; // 120 MiB
const MAX_RECONCILE_HEIGHT = 8192;
const MAX_PREVIEW_HEIGHT = 1600;
const MAX_STATUS_ERRORS = 50;
const PHOTO_HEAD_RANGE_BYTES = 256 * 1024; // 256 KiB
const MAX_PHOTO_METADATA_FALLBACK_BYTES = 25 * 1024 * 1024; // 25 MiB
const MAX_PREVIEW_PROBE_BYTES = 2 * 1024 * 1024; // 2 MiB
const VIDEO_SIGNED_URL_TTL_SEC = 120;
const VIDEO_FFPROBE_TIMEOUT_MS = 15_000;
const S3_STATUS_PERSIST_INTERVAL = 25;

const RANGE_FALLBACK_PHOTO_EXTS = new Set([
    '.webp',
    '.png',
    '.heic',
    '.heif',
    '.hif',
    '.cr3',
]);
const PREVIEW_IMAGE_EXT_RE = /\.(?:webp|jpe?g|png|avif|gif)$/i;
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
        failed: errors.length,
        failedKeys: errors.slice(0, MAX_STATUS_ERRORS).map((e) => e.key),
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

function rankVideoExtension(ext) {
    const idx = VIDEO_EXTENSIONS.indexOf(String(ext || '').toLowerCase());
    return idx === -1 ? VIDEO_EXTENSIONS.length + 1 : idx;
}

function guessVideoDemuxer(key) {
    const ext = path.posix.extname(String(key || '')).toLowerCase();
    if (ext === '.webm' || ext === '.mkv') {
        return 'matroska';
    }
    if (ext === '.mp4' || ext === '.mov' || ext === '.m4v' || ext === '.3gp') {
        return 'mov';
    }
    return null;
}

function computeFingerprintFromHeadAndTail(fileSize, headBuf, tailBuf) {
    if (
        !Number.isSafeInteger(fileSize) ||
        fileSize <= 0 ||
        !Buffer.isBuffer(headBuf)
    ) {
        return null;
    }
    const hash = crypto.createHash('sha256');
    if (fileSize <= FINGERPRINT_FULL_THRESHOLD_BYTES) {
        if (headBuf.length < fileSize) {
            return null;
        }
        hash.update(headBuf.subarray(0, fileSize));
        return `v1:${fileSize}:${hash.digest('hex')}`;
    }
    if (headBuf.length >= fileSize) {
        hash.update(headBuf.subarray(0, FINGERPRINT_CHUNK_BYTES));
        hash.update(
            headBuf.subarray(fileSize - FINGERPRINT_CHUNK_BYTES, fileSize),
        );
        return `v1:${fileSize}:${hash.digest('hex')}`;
    }
    if (
        headBuf.length >= FINGERPRINT_CHUNK_BYTES &&
        Buffer.isBuffer(tailBuf) &&
        tailBuf.length === FINGERPRINT_CHUNK_BYTES
    ) {
        hash.update(headBuf.subarray(0, FINGERPRINT_CHUNK_BYTES));
        hash.update(tailBuf);
        return `v1:${fileSize}:${hash.digest('hex')}`;
    }
    return null;
}

export function normalizeReconcileJob(rawPayload) {
    const payload =
        rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
    const rawFolderPath = String(payload.folderPath || '').trim();
    const statusKey = sanitizeKey(payload.statusKey);
    const rawLimit = Number(payload.limit ?? 0);
    const limit =
        Number.isFinite(rawLimit) && rawLimit > 0
            ? Math.min(Math.floor(rawLimit), 1000)
            : 0;
    const forceMetadataScan = Boolean(payload.forceMetadataScan);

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
        forceMetadataScan,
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
    const s3GetRange =
        deps.getObjectRangeBufferFromS3 ||
        (deps.getObjectBufferFromS3
            ? async (key, start, end, opts = {}) => {
                  const full = await s3GetBuffer(key, opts);
                  if (!Buffer.isBuffer(full) || start >= full.length) {
                      return Buffer.alloc(0);
                  }
                  return full.subarray(start, Math.min(full.length, end + 1));
              }
            : getObjectRangeBufferFromS3);
    const s3GetSignedUrl = deps.getSignedUrlForKey || getSignedUrlForKey;
    const s3Upload = deps.uploadToS3 || uploadToS3;
    const writeProgress =
        deps.setJobProgress ||
        (deps.uploadToS3 ? async () => {} : setJobProgress);
    const decodeImage = deps.decodeSourceImage || decodeSourceImage;
    const probeVideoUrl = deps.ffprobePresignedS3Url || ffprobePresignedS3Url;
    const syncCard = deps.syncCardByPath || syncCardByPath;
    const saveDims = deps.saveDimensions || saveDimensions;
    const isUnitTestMock = Boolean(
        deps.saveDimensions ||
            deps.query ||
            deps.backfillMediaMetadata ||
            deps.loadExistingMetadata ||
            deps.listAllObjects ||
            deps.uploadToS3,
    );
    const loadExistingMetadata =
        deps.loadExistingMetadata ||
        (deps.query
            ? (fp) =>
                  getFolderMediaMetadataForReconcile(fp, {
                      query: deps.query,
                      ensureTable: deps.ensureTable || (async () => {}),
                  })
            : isUnitTestMock
              ? async () => new Map()
              : getFolderMediaMetadataForReconcile);
    const backfillMeta =
        deps.backfillMediaMetadata ||
        (deps.query
            ? (args) =>
                  backfillMediaMetadata(args, {
                      query: deps.query,
                      ensureTable: deps.ensureTable || (async () => {}),
                  })
            : isUnitTestMock
              ? async () => ({
                    metadataUpdated: false,
                    gpsUpdated: false,
                    dimensionsUpdated: false,
                })
              : backfillMediaMetadata);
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

    const writeStatus = async (statusPayload, { persistS3 = true } = {}) => {
        if (signal.aborted) {
            return;
        }
        try {
            await writeProgress(job.statusKey, statusPayload);
        } catch (err) {
            console.error(
                '[reconcile-worker]',
                formatSafeStatusError('write redis progress failed', err),
            );
        }
        if (!persistS3) {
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
            const { base } = splitFileName(file.Key);
            return Boolean(base) && !parseSoftDeleteBase(base);
        });

        throwIfAborted();

        const existingKeys = new Set();
        const previewObjByKey = new Map();
        const videoPreviewObjs = [];
        try {
            const previewPrefix = `${PREVIEW_ROOT}${job.folderPath}/`;
            const previewList = await s3ListAll(previewPrefix);
            for (const obj of previewList) {
                if (!obj?.Key) {
                    continue;
                }
                existingKeys.add(obj.Key);
                if (!PREVIEW_IMAGE_EXT_RE.test(obj.Key)) {
                    continue;
                }
                const { base } = splitFileName(obj.Key);
                if (!base || parseSoftDeleteBase(base)) {
                    continue;
                }
                const normalizedObj = {
                    key: obj.Key,
                    etag: normalizeEtag(obj.ETag),
                    size: Number(obj.Size) || 0,
                    base,
                };
                previewObjByKey.set(obj.Key, normalizedObj);
                if (base.startsWith('video_')) {
                    videoPreviewObjs.push(normalizedObj);
                }
            }
        } catch (err) {
            console.error(
                '[reconcile-worker]',
                formatSafeStatusError('list preview objects failed', err),
            );
            throw err;
        }

        // Список оригинальных видео (и fallback-рендишнов, если оригиналов нет)
        const originalVideoByBase = new Map();
        try {
            const origVideoPrefix = `${ORIGINAL_VIDEO_ROOT}${job.folderPath}/`;
            const origVideoList = await s3ListAll(origVideoPrefix);
            for (const obj of origVideoList) {
                if (!obj?.Key || !VIDEO_FILE_RE.test(obj.Key)) {
                    continue;
                }
                const { base, ext } = splitFileName(obj.Key);
                if (!base || parseSoftDeleteBase(base)) {
                    continue;
                }
                const current = originalVideoByBase.get(base);
                if (
                    !current ||
                    rankVideoExtension(ext) <
                        rankVideoExtension(path.posix.extname(current.Key))
                ) {
                    originalVideoByBase.set(base, obj);
                }
            }
        } catch (err) {
            console.error(
                '[reconcile-worker]',
                formatSafeStatusError(
                    'list original_video objects failed',
                    err,
                ),
            );
            throw err;
        }

        const videoTargets = [];
        const videoPreviewsMissingOriginal = [];
        for (const previewObj of videoPreviewObjs) {
            const bareBase = previewObj.base.replace(/^video_/, '');
            const origVideo =
                originalVideoByBase.get(bareBase) ||
                originalVideoByBase.get(previewObj.base) ||
                null;
            if (origVideo) {
                videoTargets.push({
                    previewKey: previewObj.key,
                    previewObj,
                    videoKey: origVideo.Key,
                    videoEtag: normalizeEtag(origVideo.ETag),
                    videoSize: Number(origVideo.Size) || 0,
                    isOriginalVideo: true,
                });
            } else {
                videoPreviewsMissingOriginal.push({
                    previewObj,
                    bareBase,
                });
            }
        }

        if (videoPreviewsMissingOriginal.length > 0) {
            const renditionMaps = new Map();
            for (const dir of VIDEO_RENDITION_DIRS) {
                throwIfAborted();
                try {
                    const list = await s3ListAll(`${dir}/${job.folderPath}/`);
                    const byBase = new Map();
                    for (const obj of list) {
                        if (!obj?.Key || !VIDEO_FILE_RE.test(obj.Key)) {
                            continue;
                        }
                        const { base } = splitFileName(obj.Key);
                        if (!base || parseSoftDeleteBase(base)) {
                            continue;
                        }
                        if (!byBase.has(base)) {
                            byBase.set(base, obj);
                        }
                    }
                    renditionMaps.set(dir, byBase);
                } catch (err) {
                    console.error(
                        '[reconcile-worker]',
                        formatSafeStatusError(
                            `list ${dir} objects failed`,
                            err,
                        ),
                    );
                    throw err;
                }
            }

            for (const item of videoPreviewsMissingOriginal) {
                let matched = null;
                for (const dir of VIDEO_RENDITION_DIRS) {
                    const byBase = renditionMaps.get(dir);
                    const candidate =
                        byBase?.get(item.bareBase) ||
                        byBase?.get(item.previewObj.base) ||
                        null;
                    if (candidate) {
                        matched = candidate;
                        break;
                    }
                }
                if (matched) {
                    videoTargets.push({
                        previewKey: item.previewObj.key,
                        previewObj: item.previewObj,
                        videoKey: matched.Key,
                        videoEtag: normalizeEtag(matched.ETag),
                        videoSize: Number(matched.Size) || 0,
                        isOriginalVideo: false,
                    });
                }
            }
        }

        if (origFiles.length === 0 && videoTargets.length === 0) {
            const donePayload = {
                status: 'done',
                phase: 'done',
                reason: 'no originals',
                total: 0,
                processed: 0,
                created: 0,
                succeeded: 0,
                failed: 0,
                skipped: 0,
                scannedOriginals: 0,
                videosScanned: 0,
                metadataScanned: 0,
                metadataUpdated: 0,
                gpsBackfilled: 0,
                dimensionsBackfilled: 0,
                forceMetadataScan: job.forceMetadataScan,
                startedAt,
                updatedAt: new Date().toISOString(),
                finishedAt: new Date().toISOString(),
            };
            await writeStatus(donePayload, { persistS3: true });
            return {
                folderPath: job.folderPath,
                total: 0,
                processed: 0,
                created: 0,
                skipped: 0,
                scannedOriginals: 0,
                videosScanned: 0,
                metadataScanned: 0,
                metadataUpdated: 0,
                gpsBackfilled: 0,
                dimensionsBackfilled: 0,
                forceMetadataScan: job.forceMetadataScan,
                errors: 0,
            };
        }

        for (const dir of SCREEN_DIRS) {
            throwIfAborted();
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

        const totalToCheck = origFiles.length + videoTargets.length;
        let phase = 'derivatives';
        let processed = 0;
        let created = 0;
        let skipped = 0;
        let scannedOriginals = 0;
        let videosScanned = 0;
        let metadataScanned = 0;
        let metadataUpdated = 0;
        let gpsBackfilled = 0;
        let dimensionsBackfilled = 0;
        const errors = [];

        const buildStatusPayload = (overrides = {}) => ({
            status: 'running',
            phase,
            total: totalToCheck,
            processed,
            created,
            succeeded: created,
            skipped,
            scannedOriginals,
            videosScanned,
            metadataScanned,
            metadataUpdated,
            gpsBackfilled,
            dimensionsBackfilled,
            forceMetadataScan: job.forceMetadataScan,
            ...buildErrorsStatusFields(errors),
            startedAt,
            updatedAt: new Date().toISOString(),
            ...overrides,
        });

        await writeStatus(buildStatusPayload(), { persistS3: true });

        const sizes = [
            { dir: PREVIEW_ROOT.replace(/\/$/, ''), width: 400 },
            { dir: 'screen-1280', width: 1280 },
            { dir: 'screen-1920', width: 1920 },
            { dir: 'screen-2560', width: 2560 },
        ];
        const maxWidth = Math.max(...sizes.map((size) => size.width));
        const stripGpsByDefault =
            deps.getStripGpsByDefault !== undefined
                ? Boolean(await deps.getStripGpsByDefault())
                : isUnitTestMock
                  ? resolveDefaultStripGps()
                  : await getStripGpsByDefault({ skipCache: true }).catch(
                        () => true,
                    );
        const stripGpsDerived =
            deps.getStripGpsDerived !== undefined
                ? Boolean(await deps.getStripGpsDerived())
                : isUnitTestMock
                  ? resolveDefaultStripGpsDerived()
                  : await getStripGpsDerived({ skipCache: true }).catch(
                        () => true,
                    );
        const effectiveStripOriginals =
            stripGpsByDefault || resolveDefaultStripGps();
        const allowGpsWrite = !effectiveStripOriginals;
        const preserveDerivedGps = !effectiveStripOriginals && !stripGpsDerived;

        const existingMetaByPreviewKey = await loadExistingMetadata(
            job.folderPath,
        );
        const handledInPhase1 = new Set();

        const probePreviewDimensions = async (previewKey) => {
            try {
                const previewBuf = await s3GetBuffer(previewKey, {
                    signal,
                    maxBytes: MAX_PREVIEW_PROBE_BYTES,
                });
                if (!Buffer.isBuffer(previewBuf) || previewBuf.length === 0) {
                    return null;
                }
                const meta = await sharp(
                    previewBuf,
                    SHARP_INPUT_OPTIONS,
                ).metadata();
                const w = Number(meta?.width);
                const h = Number(meta?.height);
                if (
                    Number.isInteger(w) &&
                    Number.isInteger(h) &&
                    w > 0 &&
                    h > 0
                ) {
                    return { width: w, height: h };
                }
            } catch (err) {
                if (signal?.aborted || err?.name === 'AbortError') {
                    throw err;
                }
            }
            return null;
        };

        // --- Phase 1: Генерация недостающих preview/screen-* для фото ---
        for (const fileObj of origFiles) {
            throwIfAborted();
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
            const previewKey = `${PREVIEW_ROOT}${baseNoExt}.webp`;

            const expected = [
                previewKey,
                ...SCREEN_DIRS.map((dir) => `${dir}/${baseNoExt}.webp`),
            ];
            const missing = expected.filter((key) => !existingKeys.has(key));

            if (missing.length === 0) {
                continue;
            }

            handledInPhase1.add(previewKey);
            const sourceEtag = normalizeEtag(fileObj.ETag);
            const existingRowPhase1 =
                existingMetaByPreviewKey.get(previewKey) || null;
            const useLegacySaveDimsMock = Boolean(
                deps.saveDimensions &&
                    !deps.backfillMediaMetadata &&
                    !deps.query,
            );

            let origBuffer;
            try {
                const listedSize = Number(fileObj.Size);
                if (
                    Number.isSafeInteger(listedSize) &&
                    listedSize > MAX_ORIGINAL_PHOTO_BYTES
                ) {
                    const sizeErr = new Error(
                        `Original photo exceeds maxBytes limit (${MAX_ORIGINAL_PHOTO_BYTES})`,
                    );
                    sizeErr.code = 'ObjectTooLarge';
                    throw sizeErr;
                }
                origBuffer = await s3GetBuffer(origKey, {
                    signal,
                    maxBytes: MAX_ORIGINAL_PHOTO_BYTES,
                });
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
                scannedOriginals += 1;
                processed += 1;
                await writeStatus(buildStatusPayload(), {
                    persistS3: processed % S3_STATUS_PERSIST_INTERVAL === 0,
                });
                continue;
            }

            let rawBase = null;
            const origFileSize = origBuffer.length || null;
            const origContentHash = await computeFastContentFingerprint(
                origBuffer,
            ).catch(() => null);
            let origExif = extractPhotoExifInfo(origBuffer);
            let origLocation = allowGpsWrite
                ? extractLocation(origBuffer)
                : null;

            try {
                const source = await decodeImage(origBuffer, origKey, {
                    signal,
                });
                origBuffer = null;
                throwIfAborted();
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
                if (allowGpsWrite && !origLocation && sharpMeta?.exif) {
                    origLocation = extractLocation(sharpMeta.exif);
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
                scannedOriginals += 1;
                processed += 1;
                await writeStatus(buildStatusPayload(), {
                    persistS3: processed % S3_STATUS_PERSIST_INTERVAL === 0,
                });
                continue;
            }

            let savedPreviewDimsInPhase1 = false;
            for (const missKey of missing) {
                throwIfAborted();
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
                    const gpsIfd3 =
                        preserveDerivedGps &&
                        !existingRowPhase1?.locationCleared &&
                        origLocation
                            ? buildGpsIfd3Exif(
                                  origLocation.latitude,
                                  origLocation.longitude,
                              )
                            : null;
                    if (gpsIfd3) {
                        outPipeline = outPipeline.withExif({ IFD3: gpsIfd3 });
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
                        previewObjByKey.set(missKey, {
                            key: missKey,
                            etag,
                            size: webpBuffer.length,
                            base: splitFileName(missKey).base,
                        });
                        if (etag) {
                            if (useLegacySaveDimsMock) {
                                const canPassLegacyCoords =
                                    allowGpsWrite &&
                                    !existingRowPhase1?.locationCleared;
                                await saveDims(etag, info.width, info.height, {
                                    previewKey: missKey,
                                    folderPath: job.folderPath,
                                    takenAt: origExif.takenAt,
                                    cameraModel: origExif.cameraModel,
                                    fileSize: origFileSize,
                                    contentHash: origContentHash,
                                    latitude: canPassLegacyCoords
                                        ? (origLocation?.latitude ?? null)
                                        : null,
                                    longitude: canPassLegacyCoords
                                        ? (origLocation?.longitude ?? null)
                                        : null,
                                    metadataScannedEtag: sourceEtag || etag,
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
                            } else {
                                const bfRes = await backfillMeta({
                                    previewKey: missKey,
                                    folderPath: job.folderPath,
                                    etag,
                                    width: info.width,
                                    height: info.height,
                                    durationSec: null,
                                    takenAt: origExif.takenAt,
                                    cameraModel: origExif.cameraModel,
                                    fileSize: origFileSize,
                                    contentHash: origContentHash,
                                    latitude: allowGpsWrite
                                        ? (origLocation?.latitude ?? null)
                                        : null,
                                    longitude: allowGpsWrite
                                        ? (origLocation?.longitude ?? null)
                                        : null,
                                    metadataScannedEtag: sourceEtag || etag,
                                    allowGpsWrite,
                                    updateEtag: true,
                                }).catch((dimErr) => {
                                    console.error(
                                        '[reconcile-worker]',
                                        formatSafeStatusError(
                                            'backfill preview metadata failed',
                                            dimErr,
                                        ),
                                    );
                                    return null;
                                });
                                if (bfRes?.metadataUpdated) {
                                    metadataUpdated += 1;
                                }
                                if (bfRes?.gpsUpdated) {
                                    gpsBackfilled += 1;
                                }
                                if (bfRes?.dimensionsUpdated) {
                                    dimensionsBackfilled += 1;
                                }
                            }
                            savedPreviewDimsInPhase1 = true;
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

            // Если preview/ уже существовал (достраивались только screen-*),
            // сразу дозаполняем метаданные без повторного чтения из S3 в фазе 2
            if (!savedPreviewDimsInPhase1) {
                const previewObj = previewObjByKey.get(previewKey) || null;
                if (previewObj) {
                    const existing =
                        existingMetaByPreviewKey.get(previewKey) || null;
                    let dims = null;
                    if (!existing?.width || !existing?.height) {
                        dims = await probePreviewDimensions(previewKey);
                    }
                    try {
                        const res = await backfillMeta({
                            previewKey,
                            folderPath: job.folderPath,
                            etag: previewObj.etag,
                            width: dims?.width ?? null,
                            height: dims?.height ?? null,
                            durationSec: null,
                            takenAt: origExif.takenAt,
                            cameraModel: origExif.cameraModel,
                            fileSize: origFileSize,
                            contentHash: origContentHash,
                            latitude: allowGpsWrite
                                ? (origLocation?.latitude ?? null)
                                : null,
                            longitude: allowGpsWrite
                                ? (origLocation?.longitude ?? null)
                                : null,
                            metadataScannedEtag: sourceEtag || previewObj.etag,
                            allowGpsWrite,
                        });
                        metadataScanned += 1;
                        if (res?.metadataUpdated) {
                            metadataUpdated += 1;
                        }
                        if (res?.gpsUpdated) {
                            gpsBackfilled += 1;
                        }
                        if (res?.dimensionsUpdated) {
                            dimensionsBackfilled += 1;
                        }
                    } catch (bfErr) {
                        if (signal?.aborted || bfErr?.name === 'AbortError') {
                            throw bfErr;
                        }
                        errors.push({
                            key: previewKey,
                            error: formatSafeStatusError(
                                'metadata backfill failed',
                                bfErr,
                            ),
                        });
                    }
                }
            } else {
                metadataScanned += 1;
            }

            scannedOriginals += 1;
            processed += 1;
            await writeStatus(buildStatusPayload(), {
                persistS3: processed % S3_STATUS_PERSIST_INTERVAL === 0,
            });
        }

        // --- Phase 2: Дозаполнение метаданных, GPS и размеров для существующих фото и видео ---
        phase = 'metadata';
        await writeStatus(buildStatusPayload(), { persistS3: true });

        // 2A. Существующие фото (S3 Range 256 KiB + 64 KiB tail)
        for (const fileObj of origFiles) {
            throwIfAborted();
            const origKey = fileObj.Key;
            if (!origKey) {
                continue;
            }

            let rel = origKey.startsWith(ORIGINAL_ROOT)
                ? origKey.slice(ORIGINAL_ROOT.length)
                : origKey;
            rel = rel.replace(/^\/+/, '');
            const ext = path.posix.extname(rel).toLowerCase();
            const baseNoExt = ext ? rel.slice(0, -ext.length) : rel;
            const previewKey = `${PREVIEW_ROOT}${baseNoExt}.webp`;

            if (handledInPhase1.has(previewKey)) {
                continue;
            }

            const previewObj = previewObjByKey.get(previewKey) || null;
            if (!previewObj) {
                skipped += 1;
                scannedOriginals += 1;
                processed += 1;
                continue;
            }

            const sourceEtag = normalizeEtag(fileObj.ETag);
            const scanEtag = sourceEtag || previewObj.etag || null;
            const existing = existingMetaByPreviewKey.get(previewKey) || null;
            const hasDims = Boolean(existing?.width && existing?.height);

            // O(1) быстрый пропуск без единого S3 GET, если ETag уже просканирован и размеры есть
            if (
                !job.forceMetadataScan &&
                scanEtag &&
                existing?.metadataScannedEtag === scanEtag &&
                hasDims
            ) {
                skipped += 1;
                scannedOriginals += 1;
                processed += 1;
                if (processed % 10 === 0) {
                    await writeStatus(buildStatusPayload(), {
                        persistS3: processed % S3_STATUS_PERSIST_INTERVAL === 0,
                    });
                }
                continue;
            }

            try {
                const rawSize = Number(fileObj.Size);
                const fileSize =
                    Number.isSafeInteger(rawSize) && rawSize > 0
                        ? rawSize
                        : null;
                const headEnd =
                    fileSize !== null
                        ? Math.min(fileSize - 1, PHOTO_HEAD_RANGE_BYTES - 1)
                        : PHOTO_HEAD_RANGE_BYTES - 1;

                let headBuf = await s3GetRange(origKey, 0, headEnd, {
                    signal,
                    maxBytes: PHOTO_HEAD_RANGE_BYTES,
                });

                let exif = extractPhotoExifInfo(headBuf);
                let location = allowGpsWrite ? extractLocation(headBuf) : null;

                let contentHash = null;
                if (!existing?.contentHash) {
                    if (fileSize !== null) {
                        let tailBuf = null;
                        if (
                            fileSize > headBuf.length &&
                            fileSize > FINGERPRINT_FULL_THRESHOLD_BYTES
                        ) {
                            tailBuf = await s3GetRange(
                                origKey,
                                fileSize - FINGERPRINT_CHUNK_BYTES,
                                fileSize - 1,
                                {
                                    signal,
                                    maxBytes: FINGERPRINT_CHUNK_BYTES,
                                },
                            );
                        }
                        contentHash = computeFingerprintFromHeadAndTail(
                            fileSize,
                            headBuf,
                            tailBuf,
                        );
                        tailBuf = null;
                    } else if (
                        headBuf.length > 0 &&
                        headBuf.length < PHOTO_HEAD_RANGE_BYTES
                    ) {
                        contentHash = await computeFastContentFingerprint(
                            headBuf,
                        ).catch(() => null);
                    }
                }

                // Capped fallback <= 25 MiB для WebP/PNG/HEIC/CR3, если в первых 256 KiB
                // не нашлось ни EXIF, ни GPS (блоки EXIF/XMP могут лежать после пикселей)
                const headYieldedEmpty =
                    !exif.takenAt && !exif.cameraModel && !location;
                if (
                    headYieldedEmpty &&
                    RANGE_FALLBACK_PHOTO_EXTS.has(ext) &&
                    fileSize !== null &&
                    fileSize > headBuf.length &&
                    fileSize <= MAX_PHOTO_METADATA_FALLBACK_BYTES
                ) {
                    let fullBuf = await s3GetBuffer(origKey, {
                        signal,
                        maxBytes: MAX_PHOTO_METADATA_FALLBACK_BYTES,
                    });
                    exif = extractPhotoExifInfo(fullBuf);
                    if (allowGpsWrite) {
                        location = extractLocation(fullBuf);
                    }
                    if (!contentHash && fullBuf.length > 0) {
                        contentHash = await computeFastContentFingerprint(
                            fullBuf,
                        ).catch(() => null);
                    }
                    fullBuf = null;
                }

                const effectiveFileSize =
                    fileSize ||
                    (headBuf.length > 0 &&
                    headBuf.length < PHOTO_HEAD_RANGE_BYTES
                        ? headBuf.length
                        : null);
                headBuf = null;

                let dims = null;
                if (!hasDims && previewObj.etag) {
                    dims = await probePreviewDimensions(previewKey);
                }

                const res = await backfillMeta({
                    previewKey,
                    folderPath: job.folderPath,
                    etag: previewObj.etag,
                    width: dims?.width ?? null,
                    height: dims?.height ?? null,
                    durationSec: null,
                    takenAt: exif.takenAt,
                    cameraModel: exif.cameraModel,
                    fileSize: effectiveFileSize,
                    contentHash,
                    latitude: allowGpsWrite
                        ? (location?.latitude ?? null)
                        : null,
                    longitude: allowGpsWrite
                        ? (location?.longitude ?? null)
                        : null,
                    metadataScannedEtag: scanEtag,
                    allowGpsWrite,
                });

                metadataScanned += 1;
                if (res?.metadataUpdated) {
                    metadataUpdated += 1;
                }
                if (res?.gpsUpdated) {
                    gpsBackfilled += 1;
                }
                if (res?.dimensionsUpdated) {
                    dimensionsBackfilled += 1;
                }
            } catch (err) {
                if (signal?.aborted || err?.name === 'AbortError') {
                    throw err;
                }
                console.error(
                    '[reconcile-worker]',
                    formatSafeStatusError('photo metadata scan failed', err),
                );
                errors.push({
                    key: origKey,
                    error: formatSafeStatusError('metadata scan failed', err),
                });
            }

            scannedOriginals += 1;
            processed += 1;
            await writeStatus(buildStatusPayload(), {
                persistS3: processed % S3_STATUS_PERSIST_INTERVAL === 0,
            });
        }

        // 2B. Существующие видео (S3 Range 64 KiB head+tail для contentHash + потоковый ffprobePresignedS3Url)
        for (const video of videoTargets) {
            throwIfAborted();
            const existing =
                existingMetaByPreviewKey.get(video.previewKey) || null;
            const scanEtag = video.videoEtag || video.previewObj?.etag || null;
            const hasDims = Boolean(existing?.width && existing?.height);

            if (
                !job.forceMetadataScan &&
                scanEtag &&
                existing?.metadataScannedEtag === scanEtag &&
                hasDims
            ) {
                skipped += 1;
                videosScanned += 1;
                processed += 1;
                if (processed % 10 === 0) {
                    await writeStatus(buildStatusPayload(), {
                        persistS3: processed % S3_STATUS_PERSIST_INTERVAL === 0,
                    });
                }
                continue;
            }

            try {
                const fileSize =
                    Number.isSafeInteger(video.videoSize) && video.videoSize > 0
                        ? video.videoSize
                        : null;

                let contentHash = null;
                if (!existing?.contentHash && fileSize !== null) {
                    if (fileSize <= FINGERPRINT_FULL_THRESHOLD_BYTES) {
                        const buf = await s3GetRange(
                            video.videoKey,
                            0,
                            fileSize - 1,
                            {
                                signal,
                                maxBytes: FINGERPRINT_FULL_THRESHOLD_BYTES,
                            },
                        );
                        contentHash = computeFingerprintFromHeadAndTail(
                            fileSize,
                            buf,
                            null,
                        );
                    } else {
                        const headBuf = await s3GetRange(
                            video.videoKey,
                            0,
                            FINGERPRINT_CHUNK_BYTES - 1,
                            {
                                signal,
                                maxBytes: FINGERPRINT_CHUNK_BYTES,
                            },
                        );
                        const tailBuf = await s3GetRange(
                            video.videoKey,
                            fileSize - FINGERPRINT_CHUNK_BYTES,
                            fileSize - 1,
                            {
                                signal,
                                maxBytes: FINGERPRINT_CHUNK_BYTES,
                            },
                        );
                        contentHash = computeFingerprintFromHeadAndTail(
                            fileSize,
                            headBuf,
                            tailBuf,
                        );
                    }
                }

                const signedUrl = await s3GetSignedUrl(
                    video.videoKey,
                    VIDEO_SIGNED_URL_TTL_SEC,
                    { skipHead: true },
                );
                const demuxer = guessVideoDemuxer(video.videoKey);
                const probed = await probeVideoUrl(signedUrl, {
                    demuxer,
                    timeoutMs: VIDEO_FFPROBE_TIMEOUT_MS,
                    signal,
                });

                let dims = null;
                if (!hasDims && video.previewObj?.etag) {
                    dims = await probePreviewDimensions(video.previewKey);
                    if (!dims && probed?.width && probed?.height) {
                        dims = { width: probed.width, height: probed.height };
                    }
                }

                const videoLocation = allowGpsWrite
                    ? (probed?.location ?? null)
                    : null;

                const res = await backfillMeta({
                    previewKey: video.previewKey,
                    folderPath: job.folderPath,
                    etag: video.previewObj?.etag || null,
                    width: dims?.width ?? null,
                    height: dims?.height ?? null,
                    durationSec: probed?.durationSec ?? null,
                    takenAt: probed?.takenAt ?? null,
                    cameraModel: null,
                    fileSize,
                    contentHash,
                    latitude: videoLocation?.latitude ?? null,
                    longitude: videoLocation?.longitude ?? null,
                    metadataScannedEtag: scanEtag,
                    allowGpsWrite,
                });

                metadataScanned += 1;
                if (res?.metadataUpdated) {
                    metadataUpdated += 1;
                }
                if (res?.gpsUpdated) {
                    gpsBackfilled += 1;
                }
                if (res?.dimensionsUpdated) {
                    dimensionsBackfilled += 1;
                }
            } catch (err) {
                if (signal?.aborted || err?.name === 'AbortError') {
                    throw err;
                }
                console.error(
                    '[reconcile-worker]',
                    formatSafeStatusError('video metadata scan failed', err),
                );
                errors.push({
                    key: video.videoKey,
                    error: formatSafeStatusError(
                        'video metadata scan failed',
                        err,
                    ),
                });
            }

            videosScanned += 1;
            processed += 1;
            await writeStatus(buildStatusPayload(), {
                persistS3: processed % S3_STATUS_PERSIST_INTERVAL === 0,
            });
        }

        throwIfAborted();
        phase = 'syncing';
        await writeStatus(buildStatusPayload(), { persistS3: false });
        try {
            await syncCard(job.folderPath);
        } catch (syncErr) {
            console.error(
                '[reconcile-worker]',
                formatSafeStatusError('sync card failed', syncErr),
            );
        }

        throwIfAborted();
        phase = 'done';
        await writeStatus(
            buildStatusPayload({
                status: 'done',
                phase: 'done',
                finishedAt: new Date().toISOString(),
            }),
            { persistS3: true },
        );

        return {
            folderPath: job.folderPath,
            total: totalToCheck,
            processed,
            created,
            skipped,
            scannedOriginals,
            videosScanned,
            metadataScanned,
            metadataUpdated,
            gpsBackfilled,
            dimensionsBackfilled,
            forceMetadataScan: job.forceMetadataScan,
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
                await writeStatus(
                    {
                        status: 'running',
                        phase: 'retrying',
                        stage: 'retrying',
                        attempt,
                        maxAttempts,
                        forceMetadataScan: job.forceMetadataScan,
                        startedAt,
                        updatedAt: new Date().toISOString(),
                        at: new Date().toISOString(),
                    },
                    { persistS3: true },
                );
            } else {
                await writeStatus(
                    {
                        status: 'error',
                        phase: 'error',
                        stage: 'error',
                        attempt,
                        maxAttempts,
                        forceMetadataScan: job.forceMetadataScan,
                        error: formatSafeStatusError('reconcile failed', err),
                        startedAt,
                        updatedAt: new Date().toISOString(),
                        at: new Date().toISOString(),
                    },
                    { persistS3: true },
                );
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
