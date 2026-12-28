import express from 'express';
import crypto from 'crypto';
import util from 'util';
import { formatSafeError, logAction } from '../utils/logger.js';
import {
    findUserByEmail,
    isYandexAuthoritative,
    recordLogin,
} from '../utils/userLookup.js';

const YANDEX_AUTH_URL = 'https://oauth.yandex.ru/authorize';
const YANDEX_TOKEN_URL = 'https://oauth.yandex.ru/token';
const YANDEX_INFO_URL = 'https://login.yandex.ru/info?format=json';
const OAUTH_STATE_MAX_AGE_MS = 10 * 60 * 1000;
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

function randomToken() {
    return crypto.randomBytes(32).toString('base64url');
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

export function createYandexRouter(deps = {}) {
    const router = express.Router();
    const env = deps.env || process.env;
    const fetchFn = deps.fetch || fetch;
    const lookupUserByEmail = deps.findUserByEmail || findUserByEmail;
    const markLogin = deps.recordLogin || recordLogin;
    const recordAction = deps.logAction || logAction;

    router.use((req, res, next) => {
        void req;
        res.set('Cache-Control', 'no-store');
        next();
    });

    router.get('/', async (req, res) => {
        if (req.session.user) {
            return res.redirect(frontendBase(env) || '/');
        }
        if (
            !env.YANDEX_CLIENT_ID ||
            !env.YANDEX_CLIENT_SECRET ||
            !env.YANDEX_REDIRECT_URI
        ) {
            console.error('Yandex login is not configured (YANDEX_* env)');
            return redirectToLoginError(res, 'failed', env);
        }

        recordAction(req, '👁️‍🗨️ Yandex', '', { notify: false });
        const remember = req.query.remember === '1' ? '1' : '0';
        const state = randomToken();
        const codeVerifier = randomToken();
        const codeChallenge = crypto
            .createHash('sha256')
            .update(codeVerifier)
            .digest('base64url');

        req.session.yandexAuthState = {
            value: state,
            codeVerifier,
            remember,
            createdAt: Date.now(),
        };

        const url = new URL(YANDEX_AUTH_URL);
        url.searchParams.set('response_type', 'code');
        url.searchParams.set('client_id', env.YANDEX_CLIENT_ID);
        url.searchParams.set('redirect_uri', env.YANDEX_REDIRECT_URI);
        url.searchParams.set('scope', 'login:email');
        url.searchParams.set('state', state);
        url.searchParams.set('code_challenge', codeChallenge);
        url.searchParams.set('code_challenge_method', 'S256');

        try {
            await saveSession(req);
            return res.redirect(url.toString());
        } catch (err) {
            console.error(
                'Failed to persist yandex oauth state:',
                formatSafeError(err),
            );
            return redirectToLoginError(res, 'failed', env);
        }
    });

    router.get('/callback', async (req, res) => {
        if (req.session.user) {
            return res.redirect(frontendBase(env) || '/');
        }
        if (
            !env.YANDEX_CLIENT_ID ||
            !env.YANDEX_CLIENT_SECRET ||
            !env.YANDEX_REDIRECT_URI
        ) {
            console.error('Yandex login is not configured (YANDEX_* env)');
            return redirectToLoginError(res, 'failed', env);
        }

        const { code, state } = req.query;
        const savedState = req.session?.yandexAuthState;
        const remember = savedState?.remember === '1';

        try {
            // Удаляем state только если он действительно был сохранён (не создаём
            // пустые строки в session на бот-запросах) и сохраняем ДО сетевого fetch().
            if (savedState) {
                delete req.session.yandexAuthState;
                await saveSession(req);
            }

            const isStateValid =
                typeof state === 'string' &&
                state.length > 0 &&
                timingSafeStringEqual(state, savedState?.value) &&
                Date.now() - Number(savedState.createdAt || 0) <=
                    OAUTH_STATE_MAX_AGE_MS;

            if (typeof code !== 'string' || !code || !isStateValid) {
                recordAction(
                    req,
                    '⚠️ Невалидный OAuth callback (code/state)',
                    'Yandex',
                );
                return redirectToLoginError(res, 'failed', env);
            }

            recordAction(req, '📥 Получение данных', 'Yandex', {
                notify: false,
            });

            const tokenBody = new URLSearchParams({
                grant_type: 'authorization_code',
                code,
                client_id: env.YANDEX_CLIENT_ID,
                client_secret: env.YANDEX_CLIENT_SECRET,
                redirect_uri: env.YANDEX_REDIRECT_URI,
            });
            if (savedState.codeVerifier) {
                tokenBody.set('code_verifier', savedState.codeVerifier);
            }

            const tokenRes = await fetchFn(YANDEX_TOKEN_URL, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
                body: tokenBody,
                signal: AbortSignal.timeout(10000),
            });

            if (!tokenRes.ok) {
                throw new Error(
                    `Yandex token exchange failed: ${tokenRes.status}`,
                );
            }

            const tokenData = await tokenRes.json();
            const accessToken = tokenData.access_token;
            if (typeof accessToken !== 'string' || !accessToken) {
                throw new Error('Yandex access token is missing');
            }

            const infoRes = await fetchFn(YANDEX_INFO_URL, {
                headers: {
                    Authorization: `OAuth ${accessToken}`,
                },
                signal: AbortSignal.timeout(10000),
            });
            if (!infoRes.ok) {
                throw new Error(
                    `Yandex profile fetch failed: ${infoRes.status}`,
                );
            }
            const userInfo = await infoRes.json();

            if (
                typeof userInfo?.default_email !== 'string' ||
                !userInfo.default_email.trim()
            ) {
                throw new Error('Yandex profile email is missing');
            }
            const email = userInfo.default_email.trim().toLowerCase();

            // Защита от межпровайдерного захвата аккаунта: принимаем только
            // домены Яндекса (или явно разрешённые в YANDEX_ALLOWED_DOMAINS),
            // а не внешние адреса вида @gmail.com, привязанные к Yandex ID.
            if (!isYandexAuthoritative(email, env)) {
                recordAction(
                    req,
                    '❌ Яндекс не подтверждает этот адрес',
                    email,
                );
                return redirectToLoginError(res, 'not_found', env);
            }

            const user = await lookupUserByEmail(email, { provider: 'yandex' });
            if (!user) {
                recordAction(req, '❌ Пользователь не найден', email);
                return redirectToLoginError(res, 'not_found', env);
            }
            if (user.is_active === false) {
                recordAction(req, '❌ Пользователь отключён', email);
                return redirectToLoginError(res, 'not_found', env);
            }

            await regenerateSession(req);

            const now = Date.now();
            req.session.user = {
                id: user.id,
                username: user.username,
                email,
                authType: 'yandex',
                role: String(user.role || 'user')
                    .trim()
                    .toLowerCase(),
                sessionVersion: Number(user.session_version) || 1,
            };
            req.session.remember = remember;
            req.session.createdAt = now;
            req.session.lastActivityAt = now;
            req.session.ip = req.ip || req.socket?.remoteAddress || null;
            req.session.ua = req.headers['user-agent'];

            if (remember) {
                req.session.cookie.maxAge = REMEMBER_MAX_AGE_MS;
            } else {
                req.session.cookie.expires = false;
            }

            await saveSession(req);

            markLogin(user.id, 'yandex');
            recordAction(req, '✅ Пользователь авторизовался через Яндекс');
            return res.redirect(frontendBase(env) || '/');
        } catch (err) {
            console.error('Yandex OAuth error:', formatSafeError(err));
            recordAction(req, '❌ Ошибка авторизации через Яндекс');
            return redirectToLoginError(res, 'failed', env);
        }
    });

    return router;
}

export default createYandexRouter();
