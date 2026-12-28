import express from 'express';
import { listCards } from '../utils/cardsStore.js';
import {
    isValidUploadToken,
    resolveActiveUploadToken,
} from '../utils/uploadTokenStore.js';
import {
    handleMediaUploadRequest,
    handleUploadError,
    mobileUploadFields,
    preUploadGuard,
    uploadRateLimiter,
} from './galleryEdit.js';
import { sendError, sendSuccess } from '../utils/apiResponse.js';
import { formatSafeError, logAction } from '../utils/logger.js';
import { rateLimit } from '../utils/rateLimit.js';

const FORBIDDEN_QUERY_TOKEN_KEYS = new Set([
    'token',
    'access_token',
    'upload_token',
    'bearer',
    'authorization',
]);

const MOBILE_TOKEN_RATE_LIMIT_PER_MINUTE =
    Number.parseInt(process.env.MOBILE_TOKEN_RATE_LIMIT_PER_MINUTE || '', 10) ||
    60;

function extractBearerToken(req) {
    const rawHeader = req.get('authorization');
    if (typeof rawHeader !== 'string') {
        return null;
    }
    const match = rawHeader.trim().match(/^Bearer\s+(\S+)$/i);
    if (!match) {
        return null;
    }
    const candidate = match[1];
    return isValidUploadToken(candidate) ? candidate : null;
}

function hasQueryToken(req) {
    const query = req.query || {};
    return Object.entries(query).some(
        ([key, val]) =>
            FORBIDDEN_QUERY_TOKEN_KEYS.has(String(key).trim().toLowerCase()) &&
            val !== undefined &&
            String(val || '').trim() !== '',
    );
}

function pickDefaultAlbumPath(cards) {
    if (!Array.isArray(cards) || cards.length === 0) {
        return null;
    }
    let bestPath = null;
    let bestTs = -1;
    for (const card of cards) {
        const ts = Date.parse(card?.lastUploadAt || '');
        if (Number.isFinite(ts) && ts > bestTs) {
            bestTs = ts;
            bestPath = card.path;
        }
    }
    return bestPath || cards[0]?.path || null;
}

export function createMobileUploadRouter(deps = {}) {
    const router = express.Router();

    const resolveToken =
        deps.resolveActiveUploadToken || resolveActiveUploadToken;
    const loadCards = deps.listCards || listCards;
    const uploadLimiter = deps.uploadRateLimiter || uploadRateLimiter;
    const uploadGuard = deps.preUploadGuard || preUploadGuard;
    const uploadMulter = deps.mobileUploadFields || mobileUploadFields;
    const uploadHandler = deps.handleUpload || handleMediaUploadRequest;
    const recordAction = deps.logAction || logAction;
    const tokenRateLimiter =
        deps.tokenRateLimiter ||
        rateLimit({
            windowMs: 60 * 1000,
            max: MOBILE_TOKEN_RATE_LIMIT_PER_MINUTE,
            keyGenerator: (req) =>
                `tok:${req.mobileAuth?.tokenId || req.ip || 'unknown'}`,
        });

    // Строгие приватные заголовки на КАЖДЫЙ ответ /api/mobile/*
    router.use((req, res, next) => {
        void req;
        res.set('Cache-Control', 'no-store');
        res.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
        res.set('Referrer-Policy', 'no-referrer');
        next();
    });

    // Строго Authorization: Bearer <pg_up_...>; query-string токены запрещены!
    router.use(async (req, res, next) => {
        try {
            if (hasQueryToken(req)) {
                recordAction(
                    req,
                    '❌ Мобильный токен передан в query-string',
                    '',
                    {
                        notify: false,
                        category: 'auth',
                        outcome: 'fail',
                    },
                );
                return sendError(res, {
                    httpStatus: 401,
                    status: 'warning',
                    message:
                        'Передавайте токен только в заголовке Authorization: Bearer',
                });
            }

            const rawToken = extractBearerToken(req);
            if (!rawToken) {
                recordAction(
                    req,
                    '❌ Отсутствует или некорректен мобильный токен',
                    '',
                    {
                        notify: false,
                        category: 'auth',
                        outcome: 'fail',
                    },
                );
                return sendError(res, {
                    httpStatus: 401,
                    status: 'warning',
                    message: 'Требуется действующий токен загрузки',
                });
            }

            const resolved = await resolveToken(rawToken);
            if (!resolved || !resolved.user) {
                recordAction(
                    req,
                    '❌ Недействительный или отозванный мобильный токен',
                    '',
                    {
                        notify: false,
                        category: 'auth',
                        outcome: 'fail',
                    },
                );
                return sendError(res, {
                    httpStatus: 401,
                    status: 'warning',
                    message: 'Токен загрузки недействителен или отозван',
                });
            }

            req.mobileAuth = resolved;
            return next();
        } catch (err) {
            console.error('mobile auth error:', formatSafeError(err));
            return sendError(res, {
                httpStatus: 500,
                message: 'Ошибка авторизации',
            });
        }
    });

    router.use(tokenRateLimiter);

    // 1. GET /api/mobile/albums — список активных альбомов (минимальный payload)
    router.get('/albums', async (req, res) => {
        try {
            const cards = await loadCards();
            const albums = (cards || []).map((card) => ({
                path: card.path,
                title: card.title,
                year: card.year,
            }));
            const defaultAlbum = pickDefaultAlbumPath(cards);

            recordAction(
                req,
                'Мобильный список альбомов',
                `count=${albums.length}`,
                {
                    notify: false,
                    category: 'activity',
                    meta: {
                        tokenId: req.mobileAuth?.tokenId || null,
                        albums: albums.length,
                    },
                },
            );

            return sendSuccess(res, {
                message: 'Альбомы загружены',
                payload: {
                    defaultAlbum,
                    albums,
                },
            });
        } catch (err) {
            console.error('mobile albums error:', formatSafeError(err));
            return sendError(res, {
                httpStatus: 500,
                message: 'Не удалось загрузить список альбомов',
            });
        }
    });

    // 2. POST /api/mobile/upload — загрузка фото/видео через единый безопасный pipeline
    router.post(
        '/upload',
        uploadLimiter,
        uploadGuard,
        uploadMulter,
        (req, res) =>
            uploadHandler(req, res, {
                requireExistingCard: true,
                allowFileField: true,
                acceptNotifyAlias: true,
                deps: deps.uploadDeps || {},
            }),
    );

    router.use(handleUploadError);

    // Терминальный 404 внутри /api/mobile: неизвестные маршруты НИКОГДА
    // не проваливаются дальше в session() / PostgreSQL / csrfProtection.
    router.use((req, res) => {
        void req;
        return res.status(404).json({ error: 'Not found' });
    });

    return router;
}

export default createMobileUploadRouter();
