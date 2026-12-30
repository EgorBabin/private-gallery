import crypto from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import {
    DERIVED_CACHE_CONTROL,
    copyObjectInS3,
    deleteFromS3,
    downloadS3ToFile,
    getObjectBufferFromS3,
    headObjectMeta,
    uploadFileToS3Multipart,
    uploadToS3,
} from '../utils/s3Client.js';
import { setJobProgress } from '../utils/s3Cache.js';
import { syncCardByPath } from '../utils/galleryCardSync.js';
import { enqueueAlbumUploadNotification } from '../utils/pushService.js';
import { normalizeEtag } from '../utils/folderListing.js';
import {
    normalizeMediaCoordinates,
    saveDimensions,
} from '../utils/mediaDimensions.js';
import { computeFastContentFingerprint } from '../utils/contentFingerprint.js';
import { parseCardPath } from '../utils/cardsStore.js';
import { VIDEO_EXTENSIONS, decodeSourceImage } from '../utils/sourceDecoder.js';
import {
    JOB_HEARTBEAT_INTERVAL_MS,
    startJobLockHeartbeat,
    touchJobLock,
} from '../utils/jobQueue.js';
import {
    isDeterministicInvalidMediaError,
    isPermanentJobError,
    markPermanentInvalidMedia,
    markPermanentJobError,
} from '../utils/jobErrors.js';
import {
    MIN_TMP_FREE_BYTES,
    canFastPathAudio,
    canFastPathVideo,
    checkTmpDiskSpace,
    computeOutputByteCap,
    computeRequiredTmpBytes,
    extractVideoCoverFrame,
    inspectMp4LocationBoxes,
    planVideoRenditions,
    probeAndValidateVideo,
    registerActiveTempDir,
    remuxNormalizedContainer,
    remuxWebVideoRendition,
    resolveOriginalContainerFormat,
    stripVideoOriginalMetadata,
    transcodeVideoRendition,
    unregisterActiveTempDir,
} from '../utils/videoProcessor.js';

sharp.concurrency(1);
sharp.cache(false);

const PREVIEW_ROOT = 'preview/';
const WEBP_OPTIONS = { quality: 85, effort: 4 };
const MAX_COVER_PIXELS = 220_000_000;
const MAX_COVER_DIMENSION = 25_000;
const SHARP_INPUT_OPTIONS = {
    failOn: 'truncated',
    limitInputPixels: MAX_COVER_PIXELS,
};
const PREVIEW_WIDTH = 400;
const PREVIEW_MAX_HEIGHT = 1600;
const SAFE_BASE_NAME_RE = /^video_[A-Za-z0-9_-]{1,128}$/;
const SAFE_BARE_NAME_RE = /^[A-Za-z0-9_-]{1,128}$/;

function createAbortError() {
    const err = new Error('Video job aborted');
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

function sanitizeUserFacingError(err) {
    const raw = String(err?.message || '');
    if (/duration exceeds/i.test(raw)) {
        return 'Видео превышает допустимую длительность';
    }
    if (/resolution exceeds/i.test(raw)) {
        return 'Разрешение видео превышает допустимый лимит';
    }
    if (/frame rate exceeds/i.test(raw)) {
        return 'Частота кадров видео превышает допустимый лимит';
    }
    if (/disk space|ENOSPC/i.test(raw)) {
        return 'Недостаточно свободного места на сервере для обработки видео';
    }
    if (/GPS strip verification|fast-path GPS/i.test(raw)) {
        return 'Не удалось безопасно очистить геоданные из видео';
    }
    if (/unsupported|container|codec|stream|magic|playlist/i.test(raw)) {
        return 'Неподдерживаемый или повреждённый видеофайл';
    }
    if (/timed out/i.test(raw)) {
        return 'Превышено время обработки видео';
    }
    if (/aborted/i.test(raw)) {
        return 'Обработка видео была прервана, задача повторится';
    }
    return 'Не удалось обработать видео';
}

function normalizeVideoJob(rawPayload) {
    const payload =
        rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
    const rawFolderPath = String(payload.folderPath || '').trim();
    const baseName = String(payload.baseName || '').trim(); // e.g. video_1735...
    const bareName = String(
        payload.bareName || baseName.replace(/^video_/, ''),
    ).trim();
    const sourceKey = String(payload.sourceKey || '')
        .trim()
        .replace(/^\/+/, '');
    const originalVideoKey = String(payload.originalVideoKey || '')
        .trim()
        .replace(/^\/+/, '');
    const statusKey = String(payload.statusKey || '')
        .trim()
        .replace(/^\/+/, '');
    const coverSourceKey =
        String(payload.coverSourceKey || '')
            .trim()
            .replace(/^\/+/, '') || null;
    const origExt = String(payload.origExt || '.mp4')
        .trim()
        .toLowerCase();
    const galleryUid = String(payload.galleryUid || '').trim() || null;

    if (
        !rawFolderPath ||
        !baseName ||
        !bareName ||
        !sourceKey ||
        !originalVideoKey ||
        !statusKey
    ) {
        throw markPermanentJobError(new Error('Invalid video job payload'));
    }

    const parsedFolder = parseCardPath(rawFolderPath);
    if (!parsedFolder || parsedFolder.path !== rawFolderPath.toLowerCase()) {
        throw markPermanentJobError(
            new Error('Invalid video payload: folderPath is invalid'),
        );
    }
    const folderPath = parsedFolder.path;

    if (!VIDEO_EXTENSIONS.includes(origExt)) {
        throw markPermanentJobError(
            new Error('Invalid video payload: origExt is not allowed'),
        );
    }
    if (
        !SAFE_BASE_NAME_RE.test(baseName) ||
        !SAFE_BARE_NAME_RE.test(bareName)
    ) {
        throw markPermanentJobError(
            new Error('Invalid video payload: baseName/bareName is invalid'),
        );
    }
    if (
        hasUnsafeKeyChars(sourceKey) ||
        (!sourceKey.startsWith(`original_video/${folderPath}/`) &&
            !sourceKey.startsWith(`processing/source/${folderPath}/`))
    ) {
        throw markPermanentJobError(
            new Error('Invalid video payload: sourceKey is invalid'),
        );
    }
    if (
        hasUnsafeKeyChars(originalVideoKey) ||
        !originalVideoKey.startsWith(`original_video/${folderPath}/`)
    ) {
        throw markPermanentJobError(
            new Error('Invalid video payload: originalVideoKey is invalid'),
        );
    }
    if (
        hasUnsafeKeyChars(statusKey) ||
        !statusKey.startsWith(`processing/${folderPath}/`)
    ) {
        throw markPermanentJobError(
            new Error('Invalid video payload: statusKey is invalid'),
        );
    }
    if (
        coverSourceKey &&
        (hasUnsafeKeyChars(coverSourceKey) ||
            !coverSourceKey.startsWith(`processing/cover/${folderPath}/`))
    ) {
        throw markPermanentJobError(
            new Error('Invalid video payload: coverSourceKey is invalid'),
        );
    }

    const stripGps = Boolean(payload.stripGps);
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
        bareName,
        sourceKey,
        originalVideoKey,
        statusKey,
        coverSourceKey,
        origExt,
        galleryUid,
        stripGps,
        stripGpsDerived,
        saveMapCoords,
        latitude: coords.latitude,
        longitude: coords.longitude,
        cleanupSource: Boolean(payload.cleanupSource),
        notifyFamily: payload.notifyFamily !== false,
        uploaderUserId:
            payload.uploaderUserId !== undefined &&
            payload.uploaderUserId !== null
                ? String(payload.uploaderUserId).trim() || null
                : null,
        uploaderName: String(payload.uploaderName || '').trim() || null,
    };
}

async function buildCoverWebpFromBuffer(imageBuffer, fileHint, signal = null) {
    const decoded = await decodeSourceImage(imageBuffer, fileHint, { signal });
    let meta;
    try {
        meta = await sharp(decoded.input, SHARP_INPUT_OPTIONS).metadata();
    } catch (err) {
        throw markPermanentInvalidMedia(
            new Error(`Invalid video cover image: ${String(err)}`),
        );
    }
    const w = Number(meta?.width) || 0;
    const h = Number(meta?.height) || 0;
    if (
        w <= 0 ||
        h <= 0 ||
        w > MAX_COVER_DIMENSION ||
        h > MAX_COVER_DIMENSION ||
        w * h > MAX_COVER_PIXELS
    ) {
        throw markPermanentInvalidMedia(
            new Error(`Video cover dimensions exceed limit (${w}x${h})`),
        );
    }

    // Уже сжатая в WebP чистая обложка <= 400x1600 не перекодируется повторно
    if (
        String(fileHint || '')
            .toLowerCase()
            .endsWith('.webp') &&
        meta.format === 'webp' &&
        w <= PREVIEW_WIDTH &&
        h <= PREVIEW_MAX_HEIGHT &&
        !meta.exif &&
        !meta.xmp &&
        !meta.iptc &&
        (!meta.orientation || meta.orientation === 1)
    ) {
        return { buffer: decoded.input, width: w, height: h };
    }

    let pipeline = sharp(decoded.input, SHARP_INPUT_OPTIONS);
    if (!decoded.oriented) {
        pipeline = pipeline.rotate();
    }
    const { data, info } = await pipeline
        .resize({
            width: PREVIEW_WIDTH,
            height: PREVIEW_MAX_HEIGHT,
            withoutEnlargement: true,
            fit: 'inside',
        })
        .webp(WEBP_OPTIONS)
        .toBuffer({ resolveWithObject: true });

    if (!data.length || !info.width || !info.height) {
        throw new Error('Failed to encode video cover WebP');
    }
    return { buffer: data, width: info.width, height: info.height };
}

export async function processVideoJob(rawPayload, context = {}) {
    const job = normalizeVideoJob(rawPayload);
    const {
        jobId = null,
        lockToken = null,
        signal: externalSignal = null,
        attempt = 1,
        maxAttempts = 1,
        deps = {},
    } = context;

    const s3Copy = deps.copyObjectInS3 || copyObjectInS3;
    const s3Delete = deps.deleteFromS3 || deleteFromS3;
    const s3Download = deps.downloadS3ToFile || downloadS3ToFile;
    const s3GetBuffer = deps.getObjectBufferFromS3 || getObjectBufferFromS3;
    const s3Head = deps.headObjectMeta || headObjectMeta;
    const s3UploadMultipart =
        deps.uploadFileToS3Multipart || uploadFileToS3Multipart;
    const s3Upload = deps.uploadToS3 || uploadToS3;
    const writeJobProgress = deps.setJobProgress || setJobProgress;
    const syncCard = deps.syncCardByPath || syncCardByPath;
    const enqueuePush =
        deps.enqueueAlbumUploadNotification || enqueueAlbumUploadNotification;
    const saveDims = deps.saveDimensions || saveDimensions;
    const touchLock = deps.touchJobLock || touchJobLock;
    const checkDisk = deps.checkTmpDiskSpace || checkTmpDiskSpace;
    const probeVideo = deps.probeAndValidateVideo || probeAndValidateVideo;
    const inspectBoxes =
        deps.inspectMp4LocationBoxes || inspectMp4LocationBoxes;
    const stripOriginal =
        deps.stripVideoOriginalMetadata || stripVideoOriginalMetadata;
    const remuxContainer =
        deps.remuxNormalizedContainer || remuxNormalizedContainer;
    const extractCover = deps.extractVideoCoverFrame || extractVideoCoverFrame;
    const remuxWeb = deps.remuxWebVideoRendition || remuxWebVideoRendition;
    const transcodeRendition =
        deps.transcodeVideoRendition || transcodeVideoRendition;

    const writeProgressLocal = async (
        statusKey,
        payload,
        { persistToS3 = false } = {},
    ) => {
        await writeJobProgress(statusKey, payload);
        if (persistToS3) {
            try {
                await s3Upload(
                    Buffer.from(JSON.stringify(payload)),
                    statusKey,
                    'application/json',
                );
            } catch (err) {
                console.error(
                    'Failed to write video job status to S3',
                    formatSafeLogError(err),
                );
            }
        }
    };

    const cleanupKeysLocal = async (keys) => {
        for (const key of keys) {
            try {
                await s3Delete(key);
            } catch (err) {
                console.error(
                    'Failed to cleanup S3 key after video failure',
                    formatSafeLogError(err),
                );
            }
        }
    };

    const startedAt = new Date().toISOString();
    const jobDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gallery-video-'));
    registerActiveTempDir(jobDir);
    const uploadedKeys = [];
    const lockGuard = startJobLockHeartbeat({
        jobId,
        lockToken,
        signal: externalSignal,
        touchJobLock: touchLock,
        intervalMs: deps.heartbeatIntervalMs ?? JOB_HEARTBEAT_INTERVAL_MS,
        onTick: () => {
            const now = new Date();
            return fs.utimes(jobDir, now, now).catch(() => {});
        },
        logPrefix: '[video-worker]',
    });
    const signal = lockGuard.signal;
    const throwIfAborted = () => {
        if (signal.aborted) {
            throw lockGuard.isLockLost()
                ? lockGuard.getLockLostError()
                : createAbortError();
        }
    };
    // Если контейнер был нормализован (.3gp -> .mp4), старый sourceKey в original_video/
    // удаляется ТОЛЬКО после успешной записи нового нормализованного оригинала и веб-версий.
    let shouldCleanupNormalizedSource = false;
    let sourceDeleted = false;
    let succeeded = false;
    let willRetry = false;
    let effectiveOriginalVideoKey = job.originalVideoKey;

    const report = (patch, persistToS3 = false) => {
        if (signal.aborted) {
            return Promise.resolve();
        }
        return writeProgressLocal(
            job.statusKey,
            {
                status: 'processing',
                kind: 'video',
                stage: 'validating',
                resolution: null,
                progress: 0,
                startedAt,
                finishedAt: null,
                error: null,
                ...patch,
            },
            { persistToS3 },
        );
    };

    const previewKey = `${PREVIEW_ROOT}${job.folderPath}/${job.baseName}.webp`;

    try {
        throwIfAborted();
        await report({ stage: 'validating', progress: 2 }, true);

        // 0. Проверяем размер исходника и свободное место ДО скачивания из S3,
        // чтобы крупное видео не заполнило корневой диск и не уронило Postgres.
        const sourceHead = await s3Head(job.sourceKey, {
            silentNotFound: true,
            signal,
        });
        if (!sourceHead?.exists) {
            // При повторе после сбоя ackJob проверяем, не была ли задача уже завершена
            if (attempt > 1) {
                const existingPreview = await s3Head(previewKey, {
                    silentNotFound: true,
                    signal,
                }).catch(() => null);
                if (existingPreview?.exists) {
                    succeeded = true;
                    return {
                        uploadedKeys: [previewKey],
                        alreadyCompleted: true,
                    };
                }
            }
            const notFoundErr = new Error(
                `Video source object not found: ${job.sourceKey}`,
            );
            notFoundErr.code = 'NoSuchKey';
            throw notFoundErr;
        }
        const expectedSourceSize = Number(sourceHead.size) || 0;
        const galleryUid =
            job.galleryUid || sourceHead.uid || crypto.randomUUID();
        const estimatedRenditionPre = Math.min(
            expectedSourceSize,
            1024 * 1024 * 1024,
        );
        const preDiskCheck = await checkDisk(
            computeRequiredTmpBytes(expectedSourceSize, {
                needsRemux: job.stripGps,
                estimatedRenditionBytes: estimatedRenditionPre,
            }),
            jobDir,
        );
        if (!preDiskCheck.ok) {
            throw new Error('Insufficient disk space for video processing');
        }

        const rawInputPath = path.join(jobDir, `input${job.origExt}`);
        const downloaded = await s3Download(job.sourceKey, rawInputPath, {
            signal,
        });

        // Считаем быстрый отпечаток сырого исходника ДО очистки GPS и ремукса,
        // чтобы клиентская проверка дублей совпадала с оригиналом пользователя.
        const rawFileSize =
            Number(downloaded?.size) || expectedSourceSize || null;
        const contentHash = await computeFastContentFingerprint(
            rawInputPath,
        ).catch(() => null);

        // Повторная полная проверка (defense-in-depth)
        const meta = await probeVideo(rawInputPath, { signal });
        const durationSec =
            Number.isFinite(Number(meta?.duration)) &&
            Number(meta.duration) >= 0
                ? Math.round(Number(meta.duration))
                : null;
        const takenAt = meta?.takenAt || null;
        let latitude = null;
        let longitude = null;
        if (job.saveMapCoords) {
            const resolvedCoords = normalizeMediaCoordinates(
                job.latitude ?? meta?.location?.latitude,
                job.longitude ?? meta?.location?.longitude,
            );
            latitude = resolvedCoords.latitude;
            longitude = resolvedCoords.longitude;
        }
        const container = resolveOriginalContainerFormat(meta, job.origExt);
        const effectiveExt = container.ext;
        if (
            container.normalized &&
            job.originalVideoKey.toLowerCase().endsWith(job.origExt)
        ) {
            effectiveOriginalVideoKey = `${job.originalVideoKey.slice(0, -job.origExt.length)}${effectiveExt}`;
        }

        // Проверяем возможность безопасного clean-file пропуска GPS-ремукса
        // (только ISO BMFF + чистый ffprobe + без доп. потоков/attached_pic + чистый box-walker;
        // для H.264/HEVC пропуск отключён, т.к. SEI user_data_unregistered телеметрия внутри mdat
        // невидима для ffprobe/box-walker и требует -c copy с filter_units).
        const codecHasSeiChannel =
            meta.videoCodec === 'h264' || meta.videoCodec === 'hevc';
        let canSkipGpsRemux = false;
        if (
            job.stripGps &&
            !codecHasSeiChannel &&
            !container.normalized &&
            !meta.hasLocationMetadata &&
            !meta.hasExtraStreams &&
            (meta.attachedPicCount || 0) === 0 &&
            (meta.nonAvStreamCount || 0) === 0 &&
            meta.containerFamily === 'isobmff'
        ) {
            const boxCheck = await inspectBoxes(rawInputPath);
            canSkipGpsRemux = Boolean(boxCheck.safeToSkipRemux);
        }

        const needsLocalRemux =
            (job.stripGps && !canSkipGpsRemux) ||
            (!job.stripGps && container.normalized);

        const renditions = planVideoRenditions(
            meta.displayWidth,
            meta.displayHeight,
        );
        const largestRenditionMaxrate = renditions[0]?.maxrateBps || 5_000_000;
        const singleRenditionWillFastPath =
            renditions.length === 1 &&
            canFastPathVideo(meta, renditions[0].size);
        // При перекодировании не ограничиваем оценку сверху размером сжатого исходника
        // (HEVC/AV1 -> H.264 или MP4 с алиасингом stco может быть крупнее исходника).
        const estimatedRenditionBytes = singleRenditionWillFastPath
            ? Math.ceil(downloaded.size * 1.15)
            : Math.min(
                  computeOutputByteCap(meta.duration, largestRenditionMaxrate),
                  Math.ceil(
                      ((meta.duration * largestRenditionMaxrate) / 8) * 1.25,
                  ),
              );
        // Исходник уже лежит на диске, проверяем пиковый запас под ремукс / транскод
        const postDownloadNeeded =
            Math.max(
                needsLocalRemux ? Math.ceil(downloaded.size * 1.05) : 0,
                estimatedRenditionBytes,
            ) + MIN_TMP_FREE_BYTES;
        const postDiskCheck = await checkDisk(postDownloadNeeded, jobDir);
        if (!postDiskCheck.ok) {
            throw new Error('Insufficient disk space for video processing');
        }

        // Если оригинал с GPS — веб-совместимый 1080p H.264/AAC MP4, один ремукс
        // с +faststart и серверное копирование S3 избавляют от двойного ремукса и повторной загрузки.
        const singleRemuxFastPathEligible =
            job.stripGps &&
            !canSkipGpsRemux &&
            !container.normalized &&
            effectiveExt === '.mp4' &&
            renditions.length === 1 &&
            canFastPathVideo(meta, renditions[0].size) &&
            canFastPathAudio(meta);
        let originalAlreadyWebFaststart = false;
        let cleanOriginalSize = 0;

        // 1. Подготовка и загрузка оригинала видео
        let workingVideoPath = rawInputPath;
        let workingMeta = meta;
        if (job.stripGps && canSkipGpsRemux) {
            await report({ stage: 'preparing_original', progress: 8 });
            if (job.sourceKey !== effectiveOriginalVideoKey) {
                await s3Copy(job.sourceKey, effectiveOriginalVideoKey, {
                    size: downloaded.size,
                    uid: galleryUid,
                    signal,
                });
                uploadedKeys.push(effectiveOriginalVideoKey);
            }
        } else if (job.stripGps) {
            await report({ stage: 'preparing_original', progress: 8 });
            const cleanOriginalPath = path.join(
                jobDir,
                `original_clean${effectiveExt}`,
            );
            await stripOriginal(rawInputPath, cleanOriginalPath, meta, {
                signal,
                outputFormat: container.outputFormat,
                fileSizeBytes: downloaded.size,
                faststart: singleRemuxFastPathEligible,
            });
            const cleanStat = await fs.stat(cleanOriginalPath);
            cleanOriginalSize = cleanStat.size;
            await s3UploadMultipart(
                cleanOriginalPath,
                effectiveOriginalVideoKey,
                null,
                { uid: galleryUid, signal },
            );
            if (effectiveOriginalVideoKey !== job.sourceKey) {
                uploadedKeys.push(effectiveOriginalVideoKey);
            }
            originalAlreadyWebFaststart = singleRemuxFastPathEligible;
            // Дальше работаем с очищенным оригиналом и сразу удаляем сырой файл с диска
            await fs.unlink(rawInputPath).catch(() => {});
            workingVideoPath = cleanOriginalPath;
            workingMeta = {
                ...meta,
                rotationSource: meta.rotation !== 0 ? 'displaymatrix' : 'none',
                hasLocationMetadata: false,
                hasExtraStreams: false,
                attachedPicCount: 0,
                nonAvStreamCount: 0,
            };
        } else if (container.normalized) {
            // Контейнер/расширение не совпадали (.3gp HEVC -> .mp4, Matroska .mp4/.webm -> .mkv/.webm)
            await report({ stage: 'preparing_original', progress: 8 });
            const normalizedPath = path.join(
                jobDir,
                `original_normalized${effectiveExt}`,
            );
            await remuxContainer(rawInputPath, normalizedPath, meta, {
                signal,
                outputFormat: container.outputFormat,
                fileSizeBytes: downloaded.size,
            });
            await s3UploadMultipart(
                normalizedPath,
                effectiveOriginalVideoKey,
                null,
                { uid: galleryUid, signal },
            );
            if (effectiveOriginalVideoKey !== job.sourceKey) {
                uploadedKeys.push(effectiveOriginalVideoKey);
            }
            await fs.unlink(rawInputPath).catch(() => {});
            workingVideoPath = normalizedPath;
            workingMeta = {
                ...meta,
                rotationSource: meta.rotation !== 0 ? 'displaymatrix' : 'none',
            };
            shouldCleanupNormalizedSource =
                job.sourceKey !== effectiveOriginalVideoKey;
        } else if (job.sourceKey !== effectiveOriginalVideoKey) {
            await report({ stage: 'preparing_original', progress: 8 });
            await s3Copy(job.sourceKey, effectiveOriginalVideoKey, {
                size: downloaded.size,
                uid: galleryUid,
                signal,
            });
            uploadedKeys.push(effectiveOriginalVideoKey);
        }

        // 2. Обложка: генерируем WebP в память (~30 КБ), но загружаем в S3
        // только ПОСЛЕ готовности всех MP4-версий, чтобы в галерее не появлялось
        // невоспроизводимое видео с пустым индексом video_*
        await report({ stage: 'generating_cover', progress: 14 });
        let coverWebp;
        if (job.coverSourceKey) {
            const coverBuf = await s3GetBuffer(job.coverSourceKey, {
                signal,
            });
            if (!coverBuf.length) {
                throw new Error('Custom cover file is empty');
            }
            coverWebp = await buildCoverWebpFromBuffer(
                coverBuf,
                job.coverSourceKey,
                signal,
            );
        } else {
            const framePngPath = path.join(jobDir, 'cover.png');
            await extractCover(workingVideoPath, framePngPath, workingMeta, {
                signal,
            });
            const frameBuf = await fs.readFile(framePngPath);
            await fs.unlink(framePngPath).catch(() => {});
            coverWebp = await buildCoverWebpFromBuffer(
                frameBuf,
                'cover.png',
                signal,
            );
        }

        // 3. Smart Fast-Path или перекодирование единой веб-версии (<=1080p, без апскейла)
        // Производные веб-версии очищаются по умолчанию; сохраняют GPS только когда
        // явно отключены ОБА флага (stripGps === false && stripGpsDerived === false).
        const stripDerivedMetadata = job.stripGps || job.stripGpsDerived;
        const workingStat = await fs.stat(workingVideoPath);
        const progressStart = 18;
        const progressSpan = 76; // 18..94%
        const perRenditionSpan = progressSpan / renditions.length;

        for (let idx = 0; idx < renditions.length; idx += 1) {
            const rendition = renditions[idx];
            const outPath = path.join(jobDir, `out_${rendition.size}.mp4`);
            const basePct = progressStart + idx * perRenditionSpan;
            const useFastPath = canFastPathVideo(workingMeta, rendition.size);
            const videoKey = `video_${rendition.size}/${job.folderPath}/${job.bareName}.mp4`;

            // Если очищенный оригинал уже является faststart MP4 нужного формата —
            // копируем его серверно в S3 без повторного ремукса и повторной загрузки.
            if (originalAlreadyWebFaststart && useFastPath && idx === 0) {
                await report({
                    stage: 'uploading',
                    resolution: rendition.size,
                    progress: Math.min(
                        95,
                        Math.round(basePct + perRenditionSpan * 0.85),
                    ),
                });
                let copiedInS3 = false;
                try {
                    await s3Copy(effectiveOriginalVideoKey, videoKey, {
                        size: cleanOriginalSize || workingStat.size,
                        uid: crypto.randomUUID(),
                        cacheControl: DERIVED_CACHE_CONTROL,
                        signal,
                    });
                    uploadedKeys.push(videoKey);
                    copiedInS3 = true;
                } catch (copyErr) {
                    if (signal?.aborted || copyErr?.name === 'AbortError') {
                        throw copyErr;
                    }
                    console.warn(
                        '[video-worker] Single-remux S3 copy failed, falling back to local upload:',
                        formatSafeLogError(copyErr),
                    );
                }
                if (copiedInS3) {
                    if (idx === renditions.length - 1) {
                        await fs.unlink(workingVideoPath).catch(() => {});
                    }
                    continue;
                }
            }

            const runTranscode = async () => {
                await report({
                    stage: 'transcoding',
                    resolution: rendition.size,
                    progress: Math.round(basePct),
                });

                await transcodeRendition(
                    workingVideoPath,
                    outPath,
                    workingMeta,
                    rendition,
                    {
                        signal,
                        stripMetadata: stripDerivedMetadata,
                        onProgress: async (renditionPct) => {
                            const overall = Math.min(
                                94,
                                Math.round(
                                    basePct +
                                        (renditionPct / 100) *
                                            (perRenditionSpan * 0.9),
                                ),
                            );
                            await report({
                                stage: 'transcoding',
                                resolution: rendition.size,
                                progress: overall,
                            });
                        },
                    },
                );
            };

            if (useFastPath) {
                await report({
                    stage: 'fast_remuxing',
                    resolution: rendition.size,
                    progress: Math.round(basePct),
                });

                try {
                    await remuxWeb(workingVideoPath, outPath, workingMeta, {
                        signal,
                        fileSizeBytes: workingStat.size,
                        stripMetadata: stripDerivedMetadata,
                        stripSei: stripDerivedMetadata,
                    });
                } catch (fastErr) {
                    const msg = String(fastErr?.message || '');
                    const isPrivacyOrAbort =
                        Boolean(signal?.aborted) ||
                        fastErr?.name === 'AbortError' ||
                        /aborted|GPS|location|rotation preservation/i.test(msg);
                    if (isPrivacyOrAbort) {
                        throw fastErr;
                    }
                    // Нефатальная ошибка muxer'а (например нестандартные таймстемпы MKV H.264) —
                    // удаляем битый временный файл и безопасно откатываемся на transcode.
                    console.warn(
                        `[video-worker] Fast-path remux failed (${rendition.size}p), falling back to transcode:`,
                        formatSafeLogError(fastErr),
                    );
                    await fs.unlink(outPath).catch(() => {});
                    await runTranscode();
                }
            } else {
                await runTranscode();
            }

            // После последнего варианта исходник на диске больше не нужен —
            // освобождаем место сразу до загрузки готового MP4 в S3.
            if (idx === renditions.length - 1) {
                await fs.unlink(workingVideoPath).catch(() => {});
            }

            await report({
                stage: 'uploading',
                resolution: rendition.size,
                progress: Math.min(
                    95,
                    Math.round(basePct + perRenditionSpan * 0.92),
                ),
            });

            await s3UploadMultipart(outPath, videoKey, 'video/mp4', {
                cacheControl: DERIVED_CACHE_CONTROL,
                uid: crypto.randomUUID(),
                signal,
            });
            uploadedKeys.push(videoKey);

            // Удаляем готовый mp4 сразу после загрузки в S3, экономя место на диске
            await fs.unlink(outPath).catch(() => {});
        }

        // 4. Загружаем обложку в preview/ и сохраняем размеры только после всех MP4
        throwIfAborted();
        const previewRes = await s3Upload(
            coverWebp.buffer,
            previewKey,
            'image/webp',
            { cacheControl: DERIVED_CACHE_CONTROL, signal },
        );
        uploadedKeys.push(previewKey);
        const previewEtag = normalizeEtag(previewRes?.ETag);
        if (previewEtag) {
            await saveDims(previewEtag, coverWebp.width, coverWebp.height, {
                previewKey,
                folderPath: job.folderPath,
                durationSec,
                takenAt,
                fileSize: rawFileSize,
                contentHash,
                uploaderUserId: job.uploaderUserId,
                latitude,
                longitude,
            }).catch((err) => {
                console.error(
                    'Failed to save video preview dimensions',
                    formatSafeLogError(err),
                );
            });
        }

        throwIfAborted();
        try {
            await syncCard(job.folderPath, previewKey, {
                touchLastUpload: true,
            });
        } catch (syncErr) {
            console.error(
                'Failed to sync card after video processing',
                formatSafeLogError(syncErr),
            );
        }

        throwIfAborted();
        if (job.uploaderUserId) {
            await enqueuePush({
                folderPath: job.folderPath,
                uploaderUserId: job.uploaderUserId,
                uploaderName: job.uploaderName,
                kind: 'video',
                notifyFamily: job.notifyFamily !== false,
            }).catch((pushErr) => {
                console.error(
                    'Failed to enqueue video upload push notification',
                    formatSafeLogError(pushErr),
                );
            });
        }

        throwIfAborted();
        await report(
            {
                status: 'done',
                stage: 'done',
                resolution: null,
                progress: 100,
                finishedAt: new Date().toISOString(),
            },
            true,
        );

        succeeded = true;
        return { uploadedKeys };
    } catch (err) {
        const lockLost = lockGuard.isLockLost();
        const aborted =
            lockLost || Boolean(signal.aborted) || err?.name === 'AbortError';
        const deterministicRejection = isDeterministicInvalidMediaError(err);
        willRetry =
            !aborted && !isPermanentJobError(err) && attempt < maxAttempts;

        // При потере блокировки другой воркер уже мог забрать задачу —
        // немедленно прекращаем любые записи/удаления в S3, чтобы не удалить чужие файлы.
        if (!lockLost) {
            await cleanupKeysLocal(uploadedKeys);
        }

        // Удаляем original_video/ (когда sourceKey === originalVideoKey) ТОЛЬКО при
        // детерминированной ошибке валидации/безопасности/приватности (magic bytes,
        // ffprobe, запрещённый кодек/бомба, fail-closed GPS). При временных ошибках
        // (S3 5xx, сеть, /tmp ENOSPC, таймаут, неожиданный сбой) оригинал сохраняется!
        if (
            !aborted &&
            deterministicRejection &&
            job.sourceKey === job.originalVideoKey
        ) {
            await cleanupKeysLocal([job.sourceKey]);
            sourceDeleted = true;
        }

        if (!aborted) {
            if (willRetry) {
                await writeProgressLocal(
                    job.statusKey,
                    {
                        status: 'processing',
                        kind: 'video',
                        stage: 'retrying',
                        resolution: null,
                        progress: 0,
                        startedAt,
                        finishedAt: null,
                        error: null,
                    },
                    { persistToS3: false },
                );
            } else {
                const safeMessage = sanitizeUserFacingError(err);
                await writeProgressLocal(
                    job.statusKey,
                    {
                        status: 'error',
                        kind: 'video',
                        stage: 'error',
                        resolution: null,
                        progress: 0,
                        startedAt,
                        finishedAt: new Date().toISOString(),
                        error: safeMessage,
                    },
                    { persistToS3: true },
                );
            }
        }
        if (lockLost) {
            throw lockGuard.getLockLostError();
        }
        throw err;
    } finally {
        lockGuard.stop();
        try {
            await fs
                .rm(jobDir, { recursive: true, force: true })
                .catch(() => {});
        } finally {
            unregisterActiveTempDir(jobDir);
        }

        // При SIGTERM abort, потере блокировки или временной ошибке с предстоящим повтором сохраняем
        // временные исходники и обложку в S3, чтобы повторная попытка могла их прочитать.
        if (!signal.aborted && (succeeded || !willRetry)) {
            const shouldRemoveTempSource =
                !sourceDeleted &&
                ((job.cleanupSource &&
                    job.sourceKey !== job.originalVideoKey) ||
                    (succeeded &&
                        shouldCleanupNormalizedSource &&
                        job.sourceKey !== effectiveOriginalVideoKey));
            if (shouldRemoveTempSource) {
                await s3Delete(job.sourceKey).catch((err) => {
                    console.error(
                        'Failed to cleanup temporary video source',
                        formatSafeLogError(err),
                    );
                });
            }
            if (job.coverSourceKey) {
                await s3Delete(job.coverSourceKey).catch((err) => {
                    console.error(
                        'Failed to cleanup temporary video cover',
                        formatSafeLogError(err),
                    );
                });
            }
        }
    }
}
