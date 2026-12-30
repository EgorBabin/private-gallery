import 'dotenv/config';
import express from 'express';
import session from 'express-session';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

import helmet from 'helmet';

import {
    csrfProtection,
    csrfTokenHandler,
    getExpectedOrigin,
} from './utils/csrf.js';
import { rateLimit } from './utils/rateLimit.js';

import pgSession from 'connect-pg-simple';
import pool from './db.js';
import cors from 'cors';

import checkWork from './routes/hello.js';
import usersRoutes from './routes/users.js';
import telegramRoutes from './routes/telegram.js';
import yandexRoutes from './routes/yandex.js';
import googleRoutes from './routes/google.js';
import adminRoutes from './routes/admin.js';
import { formatSafeError, logAction } from './utils/logger.js';
import { ensureSchema } from './utils/schema.js';
import { closeRedisClient } from './utils/s3Cache.js';
import { deletePushSubscription } from './utils/pushService.js';
import authCheck from './utils/authCheck.js';
import { requireAdmin, requireEditorOrAdmin } from './utils/requireRole.js';

import checkSession from './utils/checkSession.js';

import galleryRoutes from './routes/gallery.js';
import galleryEditRoutes from './routes/galleryEdit.js';
import shareRoutes from './routes/share.js';
import dropRoutes from './routes/drop.js';
import mobileUploadRoutes from './routes/mobileUpload.js';
import pushRoutes from './routes/push.js';
import appConfigRoutes from './routes/appConfig.js';

const WEAK_SESSION_SECRETS = new Set([
    'change_me_to_long_random_secret',
    'changeme',
    'secret',
    'session_secret',
    'replace_me',
]);
const MIN_SESSION_SECRET_LEN = 32;
const DEFAULT_REQUEST_TIMEOUT_MS = 2 * 60 * 1000; // 2 мин для обычных API-запросов
const REQUEST_TIMEOUT_SOCKET_GRACE_MS = 2000;
const SESSION_IDLE_TTL_SEC = 30 * 60;

export function validateStartupEnv(env = process.env) {
    const isTest = String(env?.NODE_ENV || '').toLowerCase() === 'test';
    const sessionSecret = String(env?.SESSION_SECRET || '').trim();
    if (!sessionSecret) {
        throw new Error('SESSION_SECRET is required');
    }
    if (!isTest) {
        if (
            sessionSecret.length < MIN_SESSION_SECRET_LEN ||
            WEAK_SESSION_SECRETS.has(sessionSecret.toLowerCase())
        ) {
            throw new Error(
                `SESSION_SECRET must be a strong random string of at least ${MIN_SESSION_SECRET_LEN} characters`,
            );
        }
    }

    const frontendOrigin = getExpectedOrigin(env);
    if (!isTest && !frontendOrigin) {
        throw new Error(
            'FRONTEND_URL must be a valid http(s) URL (e.g. https://example.com)',
        );
    }

    return { sessionSecret, frontendOrigin };
}

function resolveTrustProxy(raw = process.env.TRUST_PROXY) {
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        return 1;
    }
    const clean = String(raw).trim();
    if (/^\d+$/.test(clean)) {
        return Number.parseInt(clean, 10);
    }
    if (clean.toLowerCase() === 'true') {
        return true;
    }
    if (clean.toLowerCase() === 'false') {
        return false;
    }
    return clean;
}

const { sessionSecret, frontendOrigin } = validateStartupEnv(process.env);

const app = express();
const RATE_LIMIT_PER_MINUTE =
    Number.parseInt(process.env.RATE_LIMIT_PER_MINUTE || '', 10) || 600;
const SHARE_RATE_LIMIT_PER_MINUTE =
    Number.parseInt(process.env.SHARE_RATE_LIMIT_PER_MINUTE || '', 10) || 120;
const DROP_RATE_LIMIT_PER_MINUTE =
    Number.parseInt(process.env.DROP_RATE_LIMIT_PER_MINUTE || '', 10) || 30;
const MOBILE_RATE_LIMIT_PER_MINUTE =
    Number.parseInt(process.env.MOBILE_RATE_LIMIT_PER_MINUTE || '', 10) || 60;
const rawUploadPartRateLimit = Number(
    process.env.UPLOAD_PART_RATE_LIMIT_PER_MIN || 600,
);
const UPLOAD_PART_RATE_LIMIT_MAX =
    Number.isInteger(rawUploadPartRateLimit) && rawUploadPartRateLimit > 0
        ? rawUploadPartRateLimit
        : 600;
const MULTIPART_PART_PUT_RE =
    /^\/gallery\/upload\/multipart\/[^/]+\/part\/\d+$/i;

const rawRequestTimeoutMs = Number(
    process.env.UPLOAD_REQUEST_TIMEOUT_MS || 30 * 60 * 1000,
);
const uploadRequestTimeoutMs =
    Number.isFinite(rawRequestTimeoutMs) && rawRequestTimeoutMs > 0
        ? Math.floor(rawRequestTimeoutMs)
        : 30 * 60 * 1000;

const UPLOAD_TMP_PREFIX_RE = /^gallery-(?:upload|drop)-/;

async function cleanupOrphanUploadTempDirs(
    maxAgeMs = 60 * 60 * 1000,
    tmpDir = os.tmpdir(),
) {
    let removed = 0;
    try {
        const entries = await fs.readdir(tmpDir);
        const now = Date.now();
        for (const name of entries) {
            if (!UPLOAD_TMP_PREFIX_RE.test(name)) {
                continue;
            }
            const fullPath = path.join(tmpDir, name);
            try {
                const stat = await fs.stat(fullPath);
                if (now - stat.mtimeMs >= maxAgeMs) {
                    await fs.rm(fullPath, { recursive: true, force: true });
                    removed += 1;
                }
            } catch {
                // директория могла уже исчезнуть
            }
        }
    } catch {
        // не критично
    }
    return removed;
}

function isLoopbackIp(rawIp) {
    const ip = String(rawIp || '')
        .trim()
        .toLowerCase();
    return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

const DROP_UPLOAD_PATH_RE = /^\/api\/drop\/[^/]+\/upload\/?$/i;

function isUploadRoutePath(rawPath) {
    const lower = String(rawPath || '').toLowerCase();
    return (
        lower === '/api/gallery/upload' ||
        lower.startsWith('/api/gallery/upload/') ||
        lower === '/api/mobile/upload' ||
        lower.startsWith('/api/mobile/upload/') ||
        DROP_UPLOAD_PATH_RE.test(lower)
    );
}

function enforceDefaultRequestTimeout(req, res, next) {
    if (isUploadRoutePath(req.path)) {
        if (typeof req.setTimeout === 'function') {
            req.setTimeout(uploadRequestTimeoutMs);
        }
        return next();
    }
    if (typeof req.setTimeout === 'function') {
        req.setTimeout(DEFAULT_REQUEST_TIMEOUT_MS);
    }
    let socketGraceTimer = null;
    const destroySocket = () => {
        if (socketGraceTimer) {
            clearTimeout(socketGraceTimer);
            socketGraceTimer = null;
        }
        if (req.socket && !req.socket.destroyed) {
            req.socket.destroy();
        }
    };
    const timer = setTimeout(() => {
        if (res.writableEnded) {
            return;
        }
        if (!res.headersSent) {
            res.set('Connection', 'close');
            res.once('finish', destroySocket);
            socketGraceTimer = setTimeout(
                destroySocket,
                REQUEST_TIMEOUT_SOCKET_GRACE_MS,
            );
            if (typeof socketGraceTimer.unref === 'function') {
                socketGraceTimer.unref();
            }
            res.status(408).json({ error: 'Request timeout' });
            return;
        }
        destroySocket();
    }, DEFAULT_REQUEST_TIMEOUT_MS);
    if (typeof timer.unref === 'function') {
        timer.unref();
    }
    const clear = () => {
        clearTimeout(timer);
        if (socketGraceTimer) {
            clearTimeout(socketGraceTimer);
            socketGraceTimer = null;
        }
    };
    res.on('finish', clear);
    res.on('close', clear);
    return next();
}

app.set('trust proxy', resolveTrustProxy());

app.use(helmet());
app.use(enforceDefaultRequestTimeout);

// общий лимит на API и отдельный лимит на чанки multipart ДО session(),
// чтобы неавторизованный флуд не нагружал PostgreSQL проверками сессий
const apiRateLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: RATE_LIMIT_PER_MINUTE,
});
const uploadPartRateLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: UPLOAD_PART_RATE_LIMIT_MAX,
});
const shareRateLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: SHARE_RATE_LIMIT_PER_MINUTE,
});
const dropRateLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: DROP_RATE_LIMIT_PER_MINUTE,
});
const mobileRateLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: MOBILE_RATE_LIMIT_PER_MINUTE,
});
app.use('/api/', (req, res, next) => {
    const lowerPath = String(req.path || '').toLowerCase();
    if (
        lowerPath === '/hello' &&
        (req.method === 'GET' || req.method === 'HEAD') &&
        isLoopbackIp(req.socket?.remoteAddress) &&
        !req.headers['x-forwarded-for']
    ) {
        return next();
    }
    if (
        lowerPath === '/share' ||
        lowerPath.startsWith('/share/') ||
        lowerPath === '/drop' ||
        lowerPath.startsWith('/drop/') ||
        lowerPath === '/mobile' ||
        lowerPath.startsWith('/mobile/')
    ) {
        return next();
    }
    if (req.method === 'PUT' && MULTIPART_PART_PUT_RE.test(req.path)) {
        return uploadPartRateLimiter(req, res, next);
    }
    return apiRateLimiter(req, res, next);
});
app.use(
    ['/api/google', '/api/telegram', '/api/yandex'],
    rateLimit({ windowMs: 10 * 60 * 1000, max: 30 }),
);

app.use(
    cors({
        origin: frontendOrigin || false,
        credentials: true,
    }),
);

// Публичная конфигурация приложения (/api/app-config — уже под apiRateLimiter),
// healthcheck (/api/hello) и динамический /manifest.webmanifest ДО session(),
// чтобы не создавать нагрузку на PostgreSQL.
app.use('/manifest.webmanifest', apiRateLimiter);
app.use(appConfigRoutes);
app.use('/api', checkWork);

// Приватные заголовки на ВСЕ ответы /api/share/*, включая 429 от rateLimit
function shareSecurityHeaders(req, res, next) {
    void req;
    res.set('Cache-Control', 'no-store');
    res.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
    res.set('Referrer-Policy', 'no-referrer');
    next();
}

// Публичные read-only гостевые ссылки ДО session() и checkSession(),
// чтобы гости не создавали нагрузку на таблицу session в PostgreSQL.
app.use('/api/share', shareSecurityHeaders, shareRateLimiter, shareRoutes);

// Приватные заголовки на ВСЕ ответы /api/mobile/*, включая 429 от rateLimit
function mobileSecurityHeaders(req, res, next) {
    void req;
    res.set('Cache-Control', 'no-store');
    res.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
    res.set('Referrer-Policy', 'no-referrer');
    next();
}

// Scoped Bearer upload API (iPhone / Apple Shortcuts) ДО session() и csrfProtection:
// не создаёт сессий в PostgreSQL и изолирован строго до GET /albums и POST /upload.
app.use(
    '/api/mobile',
    mobileSecurityHeaders,
    mobileRateLimiter,
    mobileUploadRoutes,
);

// Приватные заголовки на ВСЕ ответы /api/drop/*, включая 429 от rateLimit
function dropSecurityHeaders(req, res, next) {
    void req;
    res.set('Cache-Control', 'no-store');
    res.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
    res.set('Referrer-Policy', 'no-referrer');
    next();
}

// Публичные write-only гостевые drop-ссылки ДО express.json(), session() и csrfProtection:
// гости не имеют доступа к чтению альбомов и не нагружают таблицу session в PostgreSQL.
app.use('/api/drop', dropSecurityHeaders, dropRateLimiter, dropRoutes);

app.use(express.json());

const PgSession = pgSession(session);
const sessionStore = new PgSession({
    pool,
    tableName: 'session',
    createTableIfMissing: true,
    ttl: SESSION_IDLE_TTL_SEC,
});
app.use(
    session({
        store: sessionStore,
        secret: sessionSecret,
        resave: false,
        saveUninitialized: false,
        rolling: false,
        cookie: {
            httpOnly: true,
            secure: true,
            sameSite: 'lax',
            maxAge: 1000 * 60 * 30, // 30 минут по умолчанию
        },
        name: process.env.SESSION,
    }),
);

app.use(csrfProtection);

app.get('/api/csrf-token', csrfTokenHandler);

// выход: удаляем сессию на сервере, опционально чистим push-подписку текущего
// устройства и сбрасываем cookie в браузере
app.post('/api/logout', async (req, res) => {
    const finish = () => {
        res.clearCookie(process.env.SESSION || 'connect.sid', {
            httpOnly: true,
            secure: true,
            sameSite: 'lax',
            path: '/',
        });
        res.json({ ok: true });
    };
    if (!req.session) {
        return finish();
    }
    const userId = req.session.user?.id;
    const rawPushEndpoint =
        typeof req.body?.pushEndpoint === 'string'
            ? req.body.pushEndpoint.trim()
            : '';
    if (userId && rawPushEndpoint) {
        await deletePushSubscription({
            userId,
            endpoint: rawPushEndpoint,
            all: false,
        }).catch((pushErr) => {
            console.error(
                'Failed to delete push subscription on logout:',
                formatSafeError(pushErr),
            );
        });
    }
    if (req.session.user) {
        logAction(req, '🚪 Выход из аккаунта', '', {
            notify: false,
            category: 'auth',
        });
    }
    req.session.destroy((err) => {
        if (err) {
            console.error('Logout failed:', formatSafeError(err));
            return res.status(500).json({ error: 'Internal error' });
        }
        return finish();
    });
});

// Подключаем роуты
app.use('/api/telegram/', telegramRoutes);
app.use('/api/yandex/', yandexRoutes);
app.use('/api/google/', googleRoutes);
app.use('/api/check-session', authCheck);

app.use('/api/users/', checkSession(), requireAdmin, usersRoutes);
app.use('/api/admin/', checkSession(), requireAdmin, adminRoutes);
app.use('/api/push', checkSession(), pushRoutes);
app.use(
    '/api/gallery',
    checkSession(),
    galleryRoutes,
    requireEditorOrAdmin,
    galleryEditRoutes,
);

app.use((err, req, res, next) => {
    if (res.headersSent) {
        return next(err);
    }
    if (
        err?.type === 'entity.parse.failed' ||
        (err instanceof SyntaxError && err.status === 400)
    ) {
        return res.status(400).json({ error: 'Invalid JSON body' });
    }
    console.error('Express unhandled error:', formatSafeError(err));
    return res.status(500).json({ error: 'Internal Server Error' });
});

const ORPHAN_TMP_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const SHUTDOWN_GRACE_MS = 15000;

let httpServer = null;
let orphanCleanupTimer = null;
let shuttingDown = false;

async function gracefulShutdown(signal, exitCode = 0) {
    if (shuttingDown) {
        return;
    }
    shuttingDown = true;
    console.log(`[server] Received ${signal}, shutting down gracefully...`);

    if (orphanCleanupTimer) {
        clearInterval(orphanCleanupTimer);
        orphanCleanupTimer = null;
    }

    if (typeof sessionStore?.close === 'function') {
        try {
            sessionStore.close();
        } catch {
            // ignore
        }
    }

    let graceTimer = null;
    const closeServerPromise = httpServer
        ? new Promise((resolve) => {
              httpServer.close((err) => {
                  if (err && err.code !== 'ERR_SERVER_NOT_RUNNING') {
                      console.error(
                          '[server] Error closing HTTP server:',
                          formatSafeError(err),
                      );
                  }
                  resolve();
              });
              httpServer.closeIdleConnections?.();
          })
        : Promise.resolve();

    const graceTimeoutPromise = new Promise((resolve) => {
        graceTimer = setTimeout(() => {
            console.warn(
                `[server] Shutdown grace timeout (${SHUTDOWN_GRACE_MS}ms) reached, forcing remaining connections closed`,
            );
            httpServer?.closeAllConnections?.();
            resolve();
        }, SHUTDOWN_GRACE_MS);
        if (typeof graceTimer.unref === 'function') {
            graceTimer.unref();
        }
    });

    await Promise.race([closeServerPromise, graceTimeoutPromise]);
    if (graceTimer) {
        clearTimeout(graceTimer);
    }

    let cleanupTimer = null;
    await Promise.race([
        Promise.allSettled([
            closeRedisClient().catch((err) => {
                console.error(
                    '[server] Failed to close Redis client:',
                    formatSafeError(err),
                );
            }),
            pool.end().catch((err) => {
                console.error(
                    '[server] Failed to close PostgreSQL pool:',
                    formatSafeError(err),
                );
            }),
        ]),
        new Promise((resolve) => {
            cleanupTimer = setTimeout(resolve, 3000);
            if (typeof cleanupTimer.unref === 'function') {
                cleanupTimer.unref();
            }
        }),
    ]);
    if (cleanupTimer) {
        clearTimeout(cleanupTimer);
    }

    process.exit(exitCode);
}

process.on('SIGTERM', () => {
    void gracefulShutdown('SIGTERM', 0);
});
process.on('SIGINT', () => {
    void gracefulShutdown('SIGINT', 0);
});
process.on('unhandledRejection', (reason) => {
    console.error(
        '[server] Unhandled promise rejection:',
        formatSafeError(reason),
    );
    void gracefulShutdown('unhandledRejection', 1);
});
process.on('uncaughtException', (err) => {
    console.error('[server] Uncaught exception:', formatSafeError(err));
    void gracefulShutdown('uncaughtException', 1);
});

async function ensureSchemaWithStartupRetry(maxAttempts = 3) {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
            await ensureSchema();
            return;
        } catch (err) {
            console.error(
                `[server] Schema migration attempt ${attempt}/${maxAttempts} failed:`,
                formatSafeError(err),
            );
            if (attempt >= maxAttempts) {
                throw err;
            }
            await new Promise((resolve) => {
                setTimeout(resolve, 2000 * attempt);
            });
        }
    }
}

async function startServer() {
    // новые таблицы и колонки для уже существующей базы (журнал, статистика)
    await ensureSchemaWithStartupRetry(3);

    if (shuttingDown) {
        return;
    }

    // Чистим только gallery-upload-* и gallery-drop-* (не затрагивая
    // gallery-video-* / gallery-decode-* воркера при общем /tmp вне Docker).
    await cleanupOrphanUploadTempDirs(0).catch(() => {});

    if (shuttingDown) {
        return;
    }

    orphanCleanupTimer = setInterval(() => {
        cleanupOrphanUploadTempDirs(ORPHAN_TMP_CLEANUP_INTERVAL_MS).catch(
            () => {},
        );
    }, ORPHAN_TMP_CLEANUP_INTERVAL_MS);
    if (typeof orphanCleanupTimer.unref === 'function') {
        orphanCleanupTimer.unref();
    }

    httpServer = app.listen(3000, () => {
        console.log('HTTP сервер запущен на http://localhost:3000');
    });
    // На уровне httpServer держим uploadRequestTimeoutMs (30 мин), чтобы Node 24
    // не обрывал долгие загрузки 408-м; остальные маршруты ограничены 2-мин
    // wall-clock таймером в middleware enforceDefaultRequestTimeout().
    httpServer.requestTimeout = uploadRequestTimeoutMs;
    httpServer.headersTimeout = 60 * 1000;
    httpServer.keepAliveTimeout = 65 * 1000;
}

startServer().catch((err) => {
    console.error('Failed to start HTTP server:', formatSafeError(err));
    process.exit(1);
});
