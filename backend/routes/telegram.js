import express from 'express';
import crypto from 'crypto';
import util from 'util';
import pool from '../db.js';
import { formatSafeError, logAction } from '../utils/logger.js';
import { recordLogin } from '../utils/userLookup.js';
import { ensureSchema } from '../utils/schema.js';
import { getExpectedOrigin } from '../utils/csrf.js';

const TG_FIELDS = [
    'id',
    'first_name',
    'last_name',
    'username',
    'photo_url',
    'auth_date',
];
const TG_NUMERIC_FIELDS = new Set(['id', 'auth_date']);
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const DIGITS_RE = /^\d+$/;

// Короткое окно 5 минут для защиты от replay перехваченных Telegram callback URL
export const MAX_AGE = 5 * 60;
const TELEGRAM_STATE_MAX_AGE_MS = 10 * 60 * 1000;
const REMEMBER_MAX_AGE_MS = 1000 * 60 * 60 * 24 * 30;

function frontendBase(env = process.env) {
    return String(env?.FRONTEND_URL || '')
        .trim()
        .replace(/\/+$/, '');
}

// ошибки входа показываем на странице логина, а не сырым JSON
function redirectToLoginError(res, code, env = process.env) {
    return res.redirect(`${frontendBase(env)}/login?error=${code}`);
}

function timingSafeStringEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') {
        return false;
    }
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) {
        return false;
    }
    return crypto.timingSafeEqual(bufA, bufB);
}

async function saveSession(req) {
    if (typeof req?.session?.save !== 'function') {
        return;
    }
    const saveAsync = util.promisify(req.session.save).bind(req.session);
    await saveAsync();
}

async function regenerateSession(req) {
    if (typeof req?.session?.regenerate !== 'function') {
        return;
    }
    const regenAsync = util.promisify(req.session.regenerate).bind(req.session);
    await regenAsync();
}

function normalizeTelegramField(
    key,
    value,
    { allowNumericTypes = false } = {},
) {
    if (value === undefined || value === null) {
        return null;
    }
    if (TG_NUMERIC_FIELDS.has(key)) {
        if (typeof value === 'string') {
            return DIGITS_RE.test(value) ? value : null;
        }
        if (
            allowNumericTypes &&
            typeof value === 'number' &&
            Number.isSafeInteger(value) &&
            value >= 0
        ) {
            return String(value);
        }
        return null;
    }
    return typeof value === 'string' && value.length > 0 ? value : null;
}

export function verifyTelegramAuth(
    query,
    botToken,
    { allowNumericTypes = false } = {},
) {
    if (typeof botToken !== 'string' || !botToken) {
        return false;
    }
    if (!query || typeof query !== 'object') {
        return false;
    }

    const hash = query.hash;
    if (typeof hash !== 'string' || !HEX_64_RE.test(hash)) {
        return false;
    }

    const data = {};
    for (const key of TG_FIELDS) {
        if (
            query[key] === undefined ||
            query[key] === null ||
            query[key] === ''
        ) {
            continue;
        }
        const normalized = normalizeTelegramField(key, query[key], {
            allowNumericTypes,
        });
        if (normalized === null) {
            return false;
        }
        data[key] = normalized;
    }

    if (!data.id || !data.auth_date) {
        return false;
    }

    const dataCheckString = Object.keys(data)
        .sort()
        .map((k) => `${k}=${data[k]}`)
        .join('\n');

    const secretKey = crypto.createHash('sha256').update(botToken).digest();
    const hmac = crypto
        .createHmac('sha256', secretKey)
        .update(dataCheckString)
        .digest('hex');
    try {
        return crypto.timingSafeEqual(
            Buffer.from(hash, 'hex'),
            Buffer.from(hmac, 'hex'),
        );
    } catch {
        return false;
    }
}

async function queryUsersByTelegramId(queryFn, tgID) {
    try {
        return await queryFn(
            `SELECT id, username, email, role, is_active, session_version
             FROM users
             WHERE telegramID = $1
             ORDER BY id ASC
             LIMIT 2`,
            [tgID],
        );
    } catch (err) {
        if (err?.code === '42703') {
            return queryFn(
                `SELECT id, username, email, role, is_active
                 FROM users
                 WHERE telegramID = $1
                 ORDER BY id ASC
                 LIMIT 2`,
                [tgID],
            );
        }
        throw err;
    }
}

export function createTelegramRouter(deps = {}) {
    const router = express.Router();
    const env = deps.env || process.env;
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    const markLogin = deps.recordLogin || recordLogin;
    const recordAction = deps.logAction || logAction;
    const nowMsFn = deps.now || Date.now;

    router.use((req, res, next) => {
        void req;
        res.set('Cache-Control', 'no-store');
        next();
    });

    async function completeTelegramAuth(
        req,
        payload,
        { allowNumericTypes = false } = {},
    ) {
        recordAction(req, '📥 Telegram callback', '', { notify: false });

        const callbackState =
            typeof payload?.state === 'string' ? payload.state : '';
        const savedState = req.session?.telegramAuthState;
        const rememberFromPayload =
            payload?.remember === true || payload?.remember === '1'
                ? true
                : payload?.remember === false || payload?.remember === '0'
                  ? false
                  : null;
        const remember =
            rememberFromPayload !== null
                ? rememberFromPayload
                : savedState?.remember === '1';

        if (savedState) {
            delete req.session.telegramAuthState;
            await saveSession(req);
        }

        const nowMs = nowMsFn();
        const isStateValid =
            callbackState.length > 0 &&
            timingSafeStringEqual(callbackState, savedState?.value) &&
            nowMs - Number(savedState.createdAt || 0) <=
                TELEGRAM_STATE_MAX_AGE_MS;
        if (!isStateValid) {
            recordAction(req, '❌ Невалидный state в Telegram callback');
            return {
                ok: false,
                httpStatus: 400,
                code: 'failed',
                error: 'Invalid or expired auth state',
            };
        }

        const botToken = env.TG_BOT_TOKEN;
        const valid = verifyTelegramAuth(payload, botToken, {
            allowNumericTypes,
        });
        if (!valid) {
            recordAction(req, '❌ Невалидный hash в Telegram callback');
            return {
                ok: false,
                httpStatus: 401,
                code: 'failed',
                error: 'Invalid Telegram signature',
            };
        }

        const tgID = normalizeTelegramField('id', payload.id, {
            allowNumericTypes,
        });
        const authDateStr = normalizeTelegramField(
            'auth_date',
            payload.auth_date,
            { allowNumericTypes },
        );
        const authDate = Number(authDateStr);
        const nowSec = Math.floor(nowMs / 1000);
        if (
            !tgID ||
            !Number.isFinite(authDate) ||
            authDate <= 0 ||
            nowSec - authDate > MAX_AGE ||
            authDate > nowSec + 60
        ) {
            recordAction(req, '⚠️ Устаревший auth_date в Telegram callback');
            return {
                ok: false,
                httpStatus: 401,
                code: 'failed',
                error: 'Telegram auth expired',
            };
        }

        await ensureDbSchema();

        const insertRes = await queryFn(
            `INSERT INTO public.telegram_auth_used(tg_id, auth_date)
             VALUES($1, $2)
             ON CONFLICT DO NOTHING
             RETURNING tg_id`,
            [tgID, authDate],
        );
        if (insertRes.rowCount === 0) {
            recordAction(
                req,
                '⚠️ Попытка повторного использования Telegram ссылки',
                tgID,
            );
            return {
                ok: false,
                httpStatus: 401,
                code: 'failed',
                error: 'Telegram auth already used',
            };
        }

        // записи старше MAX_AGE уже не пройдут проверку auth_date, хранить их незачем
        Promise.resolve()
            .then(() =>
                queryFn(
                    `DELETE FROM public.telegram_auth_used WHERE auth_date < $1`,
                    [nowSec - MAX_AGE],
                ),
            )
            .catch((err) => {
                console.error(
                    'Failed to prune telegram_auth_used:',
                    formatSafeError(err),
                );
            });

        const { rows } = await queryUsersByTelegramId(queryFn, tgID);
        if (!rows || rows.length === 0) {
            recordAction(req, '❌ Пользователь не найден (по ID)', tgID);
            return {
                ok: false,
                httpStatus: 403,
                code: 'not_found',
                error: 'User not found',
            };
        }
        const activeMatches = rows.filter((r) => r.is_active !== false);
        if (activeMatches.length > 1) {
            console.error(
                '[auth] Ambiguous telegramID collision across multiple active users — refusing login',
            );
            return {
                ok: false,
                httpStatus: 403,
                code: 'not_found',
                error: 'User not found',
            };
        }

        const user = activeMatches.length === 1 ? activeMatches[0] : rows[0];
        if (user.is_active === false) {
            recordAction(req, '❌ Пользователь отключён', tgID);
            return {
                ok: false,
                httpStatus: 403,
                code: 'not_found',
                error: 'User not found',
            };
        }
        const primaryEmail = Array.isArray(user.email)
            ? user.email[0]
            : user.email;
        if (typeof primaryEmail !== 'string' || !primaryEmail.trim()) {
            recordAction(req, '❌ У пользователя отсутствует email', tgID);
            return {
                ok: false,
                httpStatus: 403,
                code: 'not_found',
                error: 'User email missing',
            };
        }

        await regenerateSession(req);

        req.session.user = {
            id: user.id,
            username: user.username,
            email: primaryEmail.trim().toLowerCase(),
            authType: 'telegram',
            role: String(user.role || 'user')
                .trim()
                .toLowerCase(),
            sessionVersion: Number(user.session_version) || 1,
        };
        req.session.remember = remember;
        req.session.createdAt = nowMs;
        req.session.lastActivityAt = nowMs;
        req.session.ip = req.ip || req.socket?.remoteAddress || null;
        req.session.ua = req.headers['user-agent'];

        if (remember) {
            req.session.cookie.maxAge = REMEMBER_MAX_AGE_MS;
        } else {
            req.session.cookie.expires = false;
        }

        await saveSession(req);

        markLogin(user.id, 'telegram');
        recordAction(
            req,
            '✅ Пользователь авторизовался через Telegram',
            `@${tgID}`,
        );
        return { ok: true, redirectTo: '/' };
    }

    // POST /api/telegram — предпочтительный безопасный вход через JSON body
    // (hash/state/PII никогда не попадают в query string, access-логи и Referer).
    router.post('/', async (req, res) => {
        if (req.session.user) {
            return res.json({ ok: true, redirectTo: '/' });
        }

        const fetchSite = String(req.get('sec-fetch-site') || '')
            .trim()
            .toLowerCase();
        if (fetchSite === 'cross-site') {
            return res.status(403).json({
                ok: false,
                code: 'failed',
                error: 'Cross-site request blocked',
            });
        }

        const allowedOrigin = getExpectedOrigin(env);
        const origin = req.get('origin');
        if (!allowedOrigin || !origin || origin !== allowedOrigin) {
            return res.status(403).json({
                ok: false,
                code: 'failed',
                error: 'Invalid origin',
            });
        }

        const body = req.body;
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return res.status(400).json({
                ok: false,
                code: 'failed',
                error: 'Invalid request body',
            });
        }

        try {
            const result = await completeTelegramAuth(req, body, {
                allowNumericTypes: true,
            });
            if (!result.ok) {
                return res.status(result.httpStatus).json({
                    ok: false,
                    code: result.code,
                    error: result.error,
                });
            }
            return res.json({ ok: true, redirectTo: result.redirectTo });
        } catch (err) {
            console.error('Telegram POST auth error:', formatSafeError(err));
            recordAction(req, '❌ Ошибка авторизации через Telegram');
            return res.status(500).json({
                ok: false,
                code: 'failed',
                error: 'Authentication failed',
            });
        }
    });

    // GET /api/telegram — обратная совместимость для callback-редиректов
    router.get('/', async (req, res) => {
        if (req.session.user) {
            return res.redirect(frontendBase(env) || '/');
        }

        if (
            typeof req.query.hash === 'string' &&
            typeof req.query.id === 'string' &&
            typeof req.query.auth_date === 'string'
        ) {
            try {
                const result = await completeTelegramAuth(req, req.query, {
                    allowNumericTypes: false,
                });
                if (!result.ok) {
                    return redirectToLoginError(res, result.code, env);
                }
                return res.redirect(frontendBase(env) || '/');
            } catch (err) {
                console.error('Telegram GET auth error:', formatSafeError(err));
                recordAction(req, '❌ Ошибка авторизации через Telegram');
                return redirectToLoginError(res, 'failed', env);
            }
        }
        return res.redirect(frontendBase(env) || '/');
    });

    router.get('/state', async (req, res) => {
        if (req.session.user) {
            return res.json({ state: null });
        }

        const remember = req.query.remember === '1' ? '1' : '0';
        const state = crypto.randomBytes(24).toString('hex');

        req.session.telegramAuthState = {
            value: state,
            remember,
            createdAt: nowMsFn(),
        };

        try {
            await saveSession(req);
            // id бота публичный (первая часть токена), нужен для входа без виджета
            const botId = String(env.TG_BOT_TOKEN || '').split(':')[0];
            return res.json({
                state,
                botId: /^[0-9]+$/.test(botId) ? botId : null,
            });
        } catch (err) {
            console.error(
                'Failed to persist telegram auth state:',
                formatSafeError(err),
            );
            return res.status(500).json({ error: 'Session error' });
        }
    });

    return router;
}

export default createTelegramRouter();
