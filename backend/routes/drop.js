import express from 'express';
import multer from 'multer';
import path from 'path';
import {
    releaseDropSlots,
    reserveDropSlots,
    resolveActiveDropByToken,
    sanitizeGuestName,
} from '../utils/dropStore.js';
import * as galleryEdit from './galleryEdit.js';
import {
    DROP_MAX_FILES_PER_REQUEST,
    DROP_MAX_PHOTO_BYTES,
    cleanupRequestUploadTemp,
    createBoundedDiskStorage,
    handleMediaUploadRequest,
    handleUploadError,
    preUploadGuard,
} from './galleryEdit.js';
import { ORIGINAL_IMAGE_EXTENSIONS } from '../utils/sourceDecoder.js';
import { sendError } from '../utils/apiResponse.js';
import { formatSafeError } from '../utils/logger.js';
import { rateLimit } from '../utils/rateLimit.js';

const DROP_UPLOAD_RATE_WINDOW_MS = 10 * 60 * 1000;
const rawDropUploadRateLimit = Number(
    process.env.DROP_UPLOAD_RATE_LIMIT_PER_10M ||
        process.env.UPLOAD_RATE_LIMIT_PER_10M ||
        30,
);
const DROP_UPLOAD_RATE_LIMIT_MAX =
    Number.isInteger(rawDropUploadRateLimit) && rawDropUploadRateLimit > 0
        ? rawDropUploadRateLimit
        : 30;

const DROP_IMAGE_EXTENSION_BY_MIME = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/avif': '.avif',
    'image/gif': '.gif',
    'image/tiff': '.tif',
    'image/heic': '.heic',
    'image/heif': '.heif',
    'image/heic-sequence': '.heic',
    'image/heif-sequence': '.heif',
    'image/x-adobe-dng': '.dng',
};

function pickDropImageExtension(file) {
    const clientExt = path
        .extname(String(file?.originalname || ''))
        .toLowerCase();
    if (ORIGINAL_IMAGE_EXTENSIONS.includes(clientExt)) {
        return clientExt;
    }
    return (
        DROP_IMAGE_EXTENSION_BY_MIME[
            String(file?.mimetype || '').toLowerCase()
        ] || null
    );
}

export class DropQuotaExceededError extends Error {
    constructor(drop = {}) {
        const remaining = Math.max(0, Number(drop?.remainingFiles) || 0);
        super(
            remaining <= 0
                ? 'Лимит загрузок по этой ссылке исчерпан'
                : `Осталось мест для загрузки: ${remaining}`,
        );
        this.name = 'DropQuotaExceededError';
        this.code = 'DROP_QUOTA_EXCEEDED';
        this.httpStatus = 409;
        this.uploadedCount = Math.max(0, Number(drop?.uploadedCount) || 0);
        this.remainingFiles = remaining;
        this.maxFiles = Math.max(0, Number(drop?.maxFiles) || 0);
    }
}

export function createDropUploadFields({
    maxPhotoBytes = DROP_MAX_PHOTO_BYTES,
    maxFilesPerRequest = DROP_MAX_FILES_PER_REQUEST,
    storage = null,
} = {}) {
    const diskStorage =
        storage ||
        createBoundedDiskStorage({
            prefix: 'gallery-drop-',
            maxPhotoBytes,
            maxVideoBytes: maxPhotoBytes,
            maxFiles: maxFilesPerRequest,
        });

    return multer({
        storage: diskStorage,
        limits: {
            fileSize: maxPhotoBytes,
            files: maxFilesPerRequest,
        },
        fileFilter: (req, file, cb) => {
            if (req?._uploadAbortController?.signal?.aborted) {
                const abortErr = new Error('Upload aborted');
                abortErr.name = 'AbortError';
                return cb(abortErr);
            }
            if (
                file.fieldname !== 'files' &&
                file.fieldname !== 'file' &&
                file.fieldname !== 'image' &&
                file.fieldname !== 'media'
            ) {
                return cb(new Error('Unsupported drop file type'));
            }
            // Drop-ссылки строго photo-only (видео отклоняется сразу без записи на диск)
            if (!pickDropImageExtension(file)) {
                return cb(new Error('Unsupported drop file type'));
            }
            req._dropFileCount = (req._dropFileCount || 0) + 1;
            const drop = req._resolvedDrop;
            const remaining = Number(drop?.remainingFiles);
            const hasRemaining = Number.isInteger(remaining) && remaining >= 0;
            const allowedInRequest = hasRemaining
                ? Math.min(maxFilesPerRequest, remaining)
                : maxFilesPerRequest;
            if (req._dropFileCount > allowedInRequest) {
                if (hasRemaining && remaining < maxFilesPerRequest) {
                    return cb(new DropQuotaExceededError(drop));
                }
                return cb(
                    new multer.MulterError('LIMIT_FILE_COUNT', file.fieldname),
                );
            }
            return cb(null, true);
        },
    }).fields([
        { name: 'files', maxCount: maxFilesPerRequest },
        { name: 'file', maxCount: maxFilesPerRequest },
        { name: 'image', maxCount: maxFilesPerRequest },
        { name: 'media', maxCount: maxFilesPerRequest },
    ]);
}

export function createDropRouter(deps = {}) {
    const router = express.Router();

    const resolveDrop =
        deps.resolveActiveDropByToken || resolveActiveDropByToken;
    const reserveSlots = deps.reserveDropSlots || reserveDropSlots;
    const releaseSlots = deps.releaseDropSlots || releaseDropSlots;
    const uploadGuard = deps.preUploadGuard || preUploadGuard;
    const uploadHandler = deps.handleUpload || handleMediaUploadRequest;
    const maxPhotoBytes =
        Number(deps.maxPhotoBytes) > 0
            ? Number(deps.maxPhotoBytes)
            : DROP_MAX_PHOTO_BYTES;
    const maxFilesPerRequest =
        Number.isInteger(Number(deps.maxFilesPerRequest)) &&
        Number(deps.maxFilesPerRequest) > 0
            ? Number(deps.maxFilesPerRequest)
            : DROP_MAX_FILES_PER_REQUEST;
    const uploadMulter =
        deps.dropUploadFields ||
        createDropUploadFields({
            maxPhotoBytes,
            maxFilesPerRequest,
            storage: deps.dropStorage || null,
        });
    const dropUploadRateLimiter =
        deps.uploadRateLimiter ||
        rateLimit({
            windowMs: DROP_UPLOAD_RATE_WINDOW_MS,
            max: DROP_UPLOAD_RATE_LIMIT_MAX,
        });

    // Строгие приватные заголовки на КАЖДЫЙ ответ /api/drop/* (включая 404/409/400/500)
    router.use((req, res, next) => {
        void req;
        res.set('Cache-Control', 'no-store');
        res.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
        res.set('Referrer-Policy', 'no-referrer');
        next();
    });

    // GET /api/drop/:token — публичные метаданные drop-ссылки (ZERO folderPath, ZERO медиа, ZERO signed URLs!)
    router.get('/:token', async (req, res) => {
        try {
            const drop = await resolveDrop(req.params.token);
            if (!drop) {
                return res
                    .status(404)
                    .json({ error: 'Ссылка недействительна или истекла' });
            }
            return res.json({
                albumTitle: drop.cardTitle || 'Альбом',
                albumYear: drop.cardYear ?? null,
                label: drop.label || null,
                maxFiles: drop.maxFiles,
                uploadedCount: drop.uploadedCount,
                remainingFiles: drop.remainingFiles,
                expiresAt: drop.expiresAt,
                limits: {
                    maxPhotoBytes,
                    maxFilesPerRequest,
                },
            });
        } catch (err) {
            console.error('drop metadata error:', formatSafeError(err));
            return res.status(500).json({ error: 'Internal error' });
        }
    });

    // Пре-проверка токена и квоты ДО записи файлов на диск Multer
    async function resolveDropForUpload(req, res, next) {
        try {
            const drop = await resolveDrop(req.params.token);
            if (!drop) {
                return res
                    .status(404)
                    .json({ error: 'Ссылка недействительна или истекла' });
            }
            if (drop.remainingFiles <= 0) {
                return res.status(409).json({
                    error: 'Лимит загрузок по этой ссылке исчерпан',
                    uploadedCount: drop.uploadedCount,
                    remainingFiles: 0,
                    maxFiles: drop.maxFiles,
                });
            }
            req._resolvedDrop = drop;
            req._dropFileCount = 0;
            req._photoOnlyUpload = true;
            return next();
        } catch (err) {
            console.error('drop upload precheck error:', formatSafeError(err));
            return res.status(500).json({ error: 'Internal error' });
        }
    }

    // POST /api/drop/:token/upload — гостевая фото-загрузка с rate limit, пре-дисковой квотой и жёсткой очисткой GPS
    router.post(
        '/:token/upload',
        dropUploadRateLimiter,
        resolveDropForUpload,
        uploadGuard,
        uploadMulter,
        async (req, res) => {
            const drop = req._resolvedDrop;
            let reservedDrop = drop;
            const guestName = sanitizeGuestName(req.body?.guestName);
            const displayGuestName = guestName || drop.label || 'Гость';

            return uploadHandler(req, res, {
                fixedFolderPath: drop.folderPath,
                requireExistingCard: true,
                forceStripGps: true,
                allowVideos: false,
                disableLegacyVideoFlag: true,
                disableCoverUpload: true,
                allowFileField: true,
                allowFilesField: true,
                maxFilesPerRequest,
                redactInternalKeys: true,
                actorOverride: {
                    uploaderUserId: `drop:${drop.id}`,
                    uploaderName: displayGuestName,
                },
                deps: deps.uploadDeps || {},
                beforeProcessFiles: async (files) => {
                    const reserved = await reserveSlots(drop.id, files.length);
                    if (!reserved) {
                        const latest = await resolveDrop(
                            req.params.token,
                        ).catch(() => null);
                        if (!latest) {
                            return {
                                ok: false,
                                httpStatus: 404,
                                status: 'warning',
                                message: 'Ссылка недействительна или истекла',
                            };
                        }
                        return {
                            ok: false,
                            httpStatus: 409,
                            status: 'warning',
                            message:
                                latest.remainingFiles <= 0
                                    ? 'Лимит загрузок по этой ссылке исчерпан'
                                    : `Осталось мест для загрузки: ${latest.remainingFiles}`,
                            payload: {
                                uploadedCount: latest.uploadedCount,
                                remainingFiles: latest.remainingFiles,
                                maxFiles: latest.maxFiles,
                            },
                        };
                    }
                    reservedDrop = reserved;
                    return { ok: true };
                },
                afterProcessFiles: async ({ files, uploadedCount }) => {
                    const refundCount = Math.max(
                        0,
                        files.length - uploadedCount,
                    );
                    if (refundCount > 0) {
                        const refunded = await releaseSlots(
                            drop.id,
                            refundCount,
                        ).catch(() => null);
                        if (refunded) {
                            reservedDrop = refunded;
                        } else {
                            const nextUploaded = Math.max(
                                0,
                                reservedDrop.uploadedCount - refundCount,
                            );
                            reservedDrop = {
                                ...reservedDrop,
                                uploadedCount: nextUploaded,
                                remainingFiles: Math.max(
                                    0,
                                    reservedDrop.maxFiles - nextUploaded,
                                ),
                            };
                        }
                    }
                },
                formatResponse: ({
                    results,
                    uploadedCount,
                    failedCount,
                    allFilesRejected,
                    res: response,
                }) => {
                    const rejected = results
                        .filter((r) => !r.success)
                        .map((r) => ({
                            index: r.index,
                            error: r.error || 'Не удалось обработать файл',
                        }));
                    const body = {
                        uploaded: uploadedCount,
                        failed: failedCount,
                        uploadedCount: reservedDrop.uploadedCount,
                        remainingFiles: reservedDrop.remainingFiles,
                        maxFiles: reservedDrop.maxFiles,
                        rejected,
                    };
                    if (allFilesRejected) {
                        return response.status(400).json({
                            error:
                                rejected[0]?.error ||
                                'Не удалось загрузить файлы',
                            ...body,
                        });
                    }
                    return response.status(200).json(body);
                },
            });
        },
    );

    router.use((err, req, res, next) => {
        if (err instanceof DropQuotaExceededError) {
            if (typeof galleryEdit.releaseVideoUploadSlot === 'function') {
                galleryEdit.releaseVideoUploadSlot(req);
            }
            void cleanupRequestUploadTemp(req, { scheduleRetry: true });
            return sendError(res, {
                httpStatus: 409,
                status: 'warning',
                message: err.message,
                payload: {
                    uploadedCount: err.uploadedCount,
                    remainingFiles: err.remainingFiles,
                    maxFiles: err.maxFiles,
                },
            });
        }
        return next(err);
    });

    router.use(handleUploadError);

    // Терминальный 404 внутри /api/drop: неизвестные подпути/методы никогда не
    // проваливаются дальше в session() / PostgreSQL / csrfProtection.
    router.use((req, res) => {
        void req;
        return res.status(404).json({ error: 'Not found' });
    });

    return router;
}

export default createDropRouter();
