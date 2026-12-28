import express from 'express';
import {
    deletePushSubscription,
    getVapidConfig,
    listPushEndpointsForUser,
    normalizePushEndpoint,
    sendTestPushForUser,
    upsertPushSubscription,
    validatePushSubscription,
} from '../utils/pushService.js';
import { formatSafeError, logAction } from '../utils/logger.js';
import { sendError, sendSuccess } from '../utils/apiResponse.js';
import { rateLimit } from '../utils/rateLimit.js';

export function createPushRouter(deps = {}) {
    const router = express.Router();

    const loadVapid = deps.getVapidConfig || getVapidConfig;
    const listEndpoints =
        deps.listPushEndpointsForUser || listPushEndpointsForUser;
    const saveSubscription =
        deps.upsertPushSubscription || upsertPushSubscription;
    const removeSubscription =
        deps.deletePushSubscription || deletePushSubscription;
    const sendTestPush = deps.sendTestPushForUser || sendTestPushForUser;
    const recordAction = deps.logAction || logAction;
    const testPushRateLimiter =
        deps.testPushRateLimiter ||
        rateLimit({ windowMs: 5 * 60 * 1000, max: 5 });

    router.use((req, res, next) => {
        void req;
        res.set('Cache-Control', 'no-store');
        next();
    });

    // GET /api/push/config
    router.get('/config', async (req, res) => {
        try {
            const vapid = await loadVapid();
            const enabled = Boolean(vapid?.enabled && vapid.publicKey);
            const subscribedEndpoints = enabled
                ? await listEndpoints(req.session.user.id)
                : [];

            return sendSuccess(res, {
                message: 'Конфигурация push загружена',
                payload: {
                    enabled,
                    publicKey: enabled ? vapid.publicKey : null,
                    subscribedEndpoints,
                },
            });
        } catch (err) {
            console.error('push config error:', formatSafeError(err));
            return sendError(res, {
                httpStatus: 500,
                message: 'Не удалось получить настройки уведомлений',
            });
        }
    });

    // POST /api/push/subscribe
    router.post('/subscribe', async (req, res) => {
        try {
            const vapid = await loadVapid();
            if (!vapid?.enabled || !vapid.publicKey) {
                return sendError(res, {
                    httpStatus: 503,
                    status: 'warning',
                    message: 'Push-уведомления отключены на сервере',
                });
            }

            const check = validatePushSubscription(req.body);
            if (!check.ok) {
                return sendError(res, {
                    httpStatus: 400,
                    status: 'warning',
                    message: check.error,
                });
            }

            const saved = await saveSubscription({
                userId: req.session.user.id,
                endpoint: check.subscription.endpoint,
                keys: check.subscription.keys,
                userAgent: req.get('user-agent') || null,
            });

            recordAction(req, 'Подписка на push-уведомления', '', {
                notify: false,
                category: 'activity',
            });

            return sendSuccess(res, {
                httpStatus: 201,
                message: 'Уведомления включены',
                payload: {
                    subscribed: true,
                    endpoint: saved.endpoint,
                },
            });
        } catch (err) {
            if (err?.code === 'INVALID_PUSH_SUBSCRIPTION') {
                return sendError(res, {
                    httpStatus: err.httpStatus || 400,
                    status: 'warning',
                    message: err.message,
                });
            }
            console.error('push subscribe error:', formatSafeError(err));
            return sendError(res, {
                httpStatus: 500,
                message: 'Не удалось сохранить подписку на уведомления',
            });
        }
    });

    // DELETE /api/push/subscribe
    // Секретный endpoint принимается СТРОГО в JSON body (никогда в query string),
    // чтобы не попадать в access-логи, stdout и audit_log.path.
    router.delete('/subscribe', async (req, res) => {
        try {
            const hasQueryEndpoint = Object.entries(req.query || {}).some(
                ([key, val]) =>
                    String(key).trim().toLowerCase() === 'endpoint' &&
                    val !== undefined &&
                    String(val || '').trim() !== '',
            );
            if (hasQueryEndpoint) {
                return sendError(res, {
                    httpStatus: 400,
                    status: 'warning',
                    message:
                        'Передавайте endpoint только в теле JSON-запроса, не в URL',
                });
            }

            const body = req.body || {};
            const allFlag =
                body.all === true ||
                String(req.query?.all || '')
                    .trim()
                    .toLowerCase() === 'true';
            const rawEndpoint =
                typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
            const endpoint = normalizePushEndpoint(rawEndpoint);

            if (!allFlag && !endpoint) {
                return sendError(res, {
                    httpStatus: 400,
                    status: 'warning',
                    message: 'Укажите endpoint или all: true',
                });
            }

            const removed = await removeSubscription({
                userId: req.session.user.id,
                endpoint: allFlag ? null : endpoint,
                all: allFlag,
            });

            recordAction(req, 'Отписка от push-уведомлений', '', {
                notify: false,
                category: 'activity',
            });

            return sendSuccess(res, {
                message: 'Уведомления отключены',
                payload: {
                    unsubscribed: true,
                    removed,
                },
            });
        } catch (err) {
            console.error('push unsubscribe error:', formatSafeError(err));
            return sendError(res, {
                httpStatus: 500,
                message: 'Не удалось отключить уведомления',
            });
        }
    });

    // POST /api/push/test
    router.post('/test', testPushRateLimiter, async (req, res) => {
        try {
            const body =
                req.body && typeof req.body === 'object' ? req.body : {};
            if (
                body.endpoint !== undefined &&
                body.endpoint !== null &&
                typeof body.endpoint !== 'string'
            ) {
                return sendError(res, {
                    httpStatus: 400,
                    status: 'warning',
                    message: 'Некорректный URL push-подписки',
                });
            }

            const rawEndpoint =
                typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
            const endpoint = rawEndpoint
                ? normalizePushEndpoint(rawEndpoint)
                : null;

            const result = await sendTestPush({
                userId: req.session.user.id,
                endpoint,
            });

            if (!result?.enabled) {
                return sendError(res, {
                    httpStatus: 503,
                    status: 'warning',
                    message: 'Push-уведомления отключены на сервере',
                });
            }

            if (result.total === 0) {
                return sendError(res, {
                    httpStatus: 404,
                    status: 'warning',
                    message: 'Подписка на уведомления не найдена',
                });
            }

            if (result.sent > 0) {
                recordAction(
                    req,
                    'Тестовое push-уведомление',
                    `sent=${result.sent}/${result.total}`,
                    {
                        notify: false,
                        category: 'activity',
                        meta: {
                            sent: result.sent,
                            expired: result.expired,
                            failed: result.failed,
                            total: result.total,
                        },
                    },
                );
                return sendSuccess(res, {
                    message: 'Тестовое уведомление отправлено',
                    payload: {
                        sent: result.sent,
                        expired: result.expired,
                        failed: result.failed,
                        total: result.total,
                    },
                });
            }

            recordAction(
                req,
                'Тестовое push-уведомление',
                `failed=${result.failed}, expired=${result.expired}/${result.total}`,
                {
                    notify: false,
                    category: 'activity',
                    outcome: 'fail',
                    meta: {
                        sent: result.sent,
                        expired: result.expired,
                        failed: result.failed,
                        total: result.total,
                    },
                },
            );
            return sendError(res, {
                httpStatus: 502,
                status: 'error',
                message: 'Не удалось доставить тестовое уведомление',
                payload: {
                    sent: result.sent,
                    expired: result.expired,
                    failed: result.failed,
                    total: result.total,
                },
            });
        } catch (err) {
            console.error('push test error:', formatSafeError(err));
            return sendError(res, {
                httpStatus: 500,
                message: 'Не удалось отправить тестовое уведомление',
            });
        }
    });

    return router;
}

export default createPushRouter();
