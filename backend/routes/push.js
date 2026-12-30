import express from 'express';
import {
    DEFAULT_PUSH_PREFERENCES,
    deletePushSubscription,
    getPushPreferencesForUser,
    getVapidConfig,
    listPushEndpointsForUser,
    normalizePushEndpoint,
    normalizePushPreferences,
    sendTestPushForUser,
    upsertPushPreferencesForUser,
    upsertPushSubscription,
    validatePushPreferencesPatch,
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
    const hasMockedPushDeps = Boolean(
        deps.getVapidConfig ||
            deps.listPushEndpointsForUser ||
            deps.upsertPushSubscription ||
            deps.deletePushSubscription ||
            deps.sendTestPushForUser,
    );
    const loadPreferences =
        deps.getPushPreferencesForUser ||
        (deps.query
            ? (userId) =>
                  getPushPreferencesForUser(userId, {
                      query: deps.query,
                      ensureSchema: deps.ensureSchema || (async () => {}),
                  })
            : hasMockedPushDeps
              ? async () => ({ ...DEFAULT_PUSH_PREFERENCES })
              : getPushPreferencesForUser);
    const savePreferences =
        deps.upsertPushPreferencesForUser ||
        (deps.query
            ? (userId, patch) =>
                  upsertPushPreferencesForUser(userId, patch, {
                      query: deps.query,
                      ensureSchema: deps.ensureSchema || (async () => {}),
                  })
            : hasMockedPushDeps
              ? async (_userId, patch) => normalizePushPreferences(patch)
              : upsertPushPreferencesForUser);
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
            const [subscribedEndpoints, preferences] = await Promise.all([
                enabled ? listEndpoints(req.session.user.id) : [],
                loadPreferences(req.session.user.id),
            ]);

            return sendSuccess(res, {
                message: 'Конфигурация push загружена',
                payload: {
                    enabled,
                    publicKey: enabled ? vapid.publicKey : null,
                    subscribedEndpoints,
                    preferences: normalizePushPreferences(preferences),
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

    // GET /api/push/preferences
    router.get('/preferences', async (req, res) => {
        try {
            const preferences = await loadPreferences(req.session.user.id);
            return sendSuccess(res, {
                message: 'Настройки уведомлений загружены',
                payload: {
                    preferences: normalizePushPreferences(preferences),
                },
            });
        } catch (err) {
            console.error('push preferences get error:', formatSafeError(err));
            return sendError(res, {
                httpStatus: 500,
                message: 'Не удалось получить настройки уведомлений',
            });
        }
    });

    // PUT /api/push/preferences
    router.put('/preferences', async (req, res) => {
        try {
            const check = validatePushPreferencesPatch(req.body);
            if (!check.ok) {
                return sendError(res, {
                    httpStatus: 400,
                    status: 'warning',
                    message: check.error,
                });
            }

            const preferences = normalizePushPreferences(
                await savePreferences(req.session.user.id, check.patch),
            );

            recordAction(
                req,
                'Обновлены настройки push-уведомлений',
                Object.entries(check.patch)
                    .map(([k, v]) => `${k}=${v}`)
                    .join(', '),
                {
                    notify: false,
                    category: 'activity',
                    meta: { preferences },
                },
            );

            return sendSuccess(res, {
                message: 'Настройки уведомлений сохранены',
                payload: {
                    preferences,
                },
            });
        } catch (err) {
            if (err?.code === 'INVALID_PUSH_PREFERENCES') {
                return sendError(res, {
                    httpStatus: err.httpStatus || 400,
                    status: 'warning',
                    message: err.message,
                });
            }
            console.error('push preferences put error:', formatSafeError(err));
            return sendError(res, {
                httpStatus: 500,
                message: 'Не удалось сохранить настройки уведомлений',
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

            const body =
                req.body && typeof req.body === 'object' ? req.body : {};
            const subInput =
                body.endpoint !== undefined
                    ? body
                    : body.subscription && typeof body.subscription === 'object'
                      ? body.subscription
                      : body;
            const check = validatePushSubscription(subInput);
            if (!check.ok) {
                return sendError(res, {
                    httpStatus: 400,
                    status: 'warning',
                    message: check.error,
                });
            }

            let validatedPrefs = null;
            if (body.preferences !== undefined) {
                const prefCheck = validatePushPreferencesPatch(
                    body.preferences,
                );
                if (!prefCheck.ok) {
                    return sendError(res, {
                        httpStatus: 400,
                        status: 'warning',
                        message: prefCheck.error,
                    });
                }
                validatedPrefs = prefCheck.patch;
            }

            const saved = await saveSubscription({
                userId: req.session.user.id,
                endpoint: check.subscription.endpoint,
                keys: check.subscription.keys,
                userAgent: req.get('user-agent') || null,
            });

            const preferences = normalizePushPreferences(
                validatedPrefs
                    ? await savePreferences(req.session.user.id, validatedPrefs)
                    : await loadPreferences(req.session.user.id),
            );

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
                    preferences,
                },
            });
        } catch (err) {
            if (
                err?.code === 'INVALID_PUSH_SUBSCRIPTION' ||
                err?.code === 'INVALID_PUSH_PREFERENCES'
            ) {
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
