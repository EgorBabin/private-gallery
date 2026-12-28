import express from 'express';
import crypto from 'crypto';
import util from 'util';
import { formatSafeError, logAction } from '../utils/logger.js';
import {
    findUserByEmail,
    isGmailAddress,
    recordLogin,
} from '../utils/userLookup.js';

// Вход через Google (OpenID Connect, authorization code + PKCE).
// Приватность:
// - запрашивается только scope "openid email": без имени, фото и доступа к
//   данным аккаунта; токены Google нигде не сохраняются;
// - на странице нет скриптов Google, только переход на accounts.google.com;
// - state, nonce и PKCE защищают от подмены и повторного использования ответа.

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_ISSUERS = new Set([
    'https://accounts.google.com',
    'accounts.google.com',
]);
const OAUTH_STATE_MAX_AGE_MS = 10 * 60 * 1000;
const CLOCK_SKEW_SEC = 60;
const ID_TOKEN_MAX_IAT_AGE_SEC = 60 * 60;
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

export function decodeJwtPayload(token) {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) {
        throw new Error('Malformed id_token');
    }
    const decoded = JSON.parse(
        Buffer.from(parts[1], 'base64url').toString('utf8'),
    );
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
        throw new Error('Malformed id_token payload');
    }
    return decoded;
}

/**
 * id_token получен напрямую от Google по TLS в обмен на code, поэтому
 * подпись можно не проверять (OpenID Connect Core 3.1.3.7), но все claims
 * проверяются: издатель, получатель (и azp при множественном aud), exp/iat,
 * timing-safe nonce и подтверждённость email.
 */
export function validateIdTokenClaims(
    claims,
    { clientId, nonce, nowSec = Math.floor(Date.now() / 1000) },
) {
    if (!claims || typeof claims !== 'object' || Array.isArray(claims)) {
        throw new Error('Malformed id_token claims');
    }
    if (!GOOGLE_ISSUERS.has(claims.iss)) {
        throw new Error(`Unexpected issuer: ${claims.iss}`);
    }
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audience.includes(clientId)) {
        throw new Error('id_token audience mismatch');
    }
    if (claims.azp !== undefined && claims.azp !== clientId) {
        throw new Error('id_token azp mismatch');
    }
    if (
        Array.isArray(claims.aud) &&
        claims.aud.length > 1 &&
        claims.azp !== clientId
    ) {
        throw new Error('id_token azp mismatch');
    }
    if (!Number.isFinite(claims.exp) || claims.exp + CLOCK_SKEW_SEC < nowSec) {
        throw new Error('id_token expired');
    }
    if (
        !Number.isFinite(claims.iat) ||
        claims.iat > nowSec + CLOCK_SKEW_SEC ||
        nowSec - claims.iat > ID_TOKEN_MAX_IAT_AGE_SEC
    ) {
        throw new Error('id_token iat out of range');
    }
    if (
        typeof nonce !== 'string' ||
        !nonce ||
        !timingSafeStringEqual(claims.nonce, nonce)
    ) {
        throw new Error('id_token nonce mismatch');
    }
    if (claims.email_verified !== true || typeof claims.email !== 'string') {
        throw new Error('Google email is missing or not verified');
    }
}

/**
 * Google отвечает за адрес, только если это Gmail или домен Google Workspace
 * (claim hd). Аккаунт Google, созданный на чужую почту (например
 * name@yandex.ru), не доказывает владение этим ящиком сейчас, поэтому такой
 * вход не принимаем: для таких адресов есть вход через их почтовый сервис.
 */
export function isGoogleAuthoritative(claims) {
    const email = String(claims?.email || '')
        .trim()
        .toLowerCase();
    if (isGmailAddress(email)) {
        return true;
    }
    const hd = String(claims?.hd || '')
        .trim()
        .toLowerCase();
    const at = email.lastIndexOf('@');
    if (at < 1 || !hd) {
        return false;
    }
    return email.slice(at + 1) === hd;
}

export function createGoogleRouter(deps = {}) {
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
            !env.GOOGLE_CLIENT_ID ||
            !env.GOOGLE_CLIENT_SECRET ||
            !env.GOOGLE_REDIRECT_URI
        ) {
            console.error('Google login is not configured (GOOGLE_* env)');
            return redirectToLoginError(res, 'failed', env);
        }

        recordAction(req, '👁️‍🗨️ Google', '', { notify: false });
        const state = randomToken();
        const nonce = randomToken();
        const codeVerifier = randomToken();
        const codeChallenge = crypto
            .createHash('sha256')
            .update(codeVerifier)
            .digest('base64url');

        req.session.googleAuthState = {
            value: state,
            nonce,
            codeVerifier,
            remember: req.query.remember === '1' ? '1' : '0',
            createdAt: Date.now(),
        };

        const url = new URL(GOOGLE_AUTH_URL);
        url.searchParams.set('client_id', env.GOOGLE_CLIENT_ID);
        url.searchParams.set('redirect_uri', env.GOOGLE_REDIRECT_URI);
        url.searchParams.set('response_type', 'code');
        url.searchParams.set('scope', 'openid email');
        url.searchParams.set('state', state);
        url.searchParams.set('nonce', nonce);
        url.searchParams.set('code_challenge', codeChallenge);
        url.searchParams.set('code_challenge_method', 'S256');
        url.searchParams.set('prompt', 'select_account');

        try {
            await saveSession(req);
            return res.redirect(url.toString());
        } catch (err) {
            console.error(
                'Failed to persist google oauth state:',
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
            !env.GOOGLE_CLIENT_ID ||
            !env.GOOGLE_CLIENT_SECRET ||
            !env.GOOGLE_REDIRECT_URI
        ) {
            console.error('Google login is not configured (GOOGLE_* env)');
            return redirectToLoginError(res, 'failed', env);
        }

        const { code, state } = req.query;
        const saved = req.session?.googleAuthState;

        try {
            // Удаляем state только если он действительно был в сессии (не создаём
            // пустые строки в таблице session для ботов) и сохраняем ДО сетевого fetch(),
            // чтобы исключить гонку параллельных callback-запросов с тем же state.
            if (saved) {
                delete req.session.googleAuthState;
                await saveSession(req);
            }

            const isStateValid =
                typeof state === 'string' &&
                state.length > 0 &&
                timingSafeStringEqual(state, saved?.value) &&
                Date.now() - Number(saved.createdAt || 0) <=
                    OAUTH_STATE_MAX_AGE_MS;

            // ?error=access_denied — пользователь отменил вход на стороне Google
            if (typeof code !== 'string' || !code || !isStateValid) {
                recordAction(
                    req,
                    '⚠️ Невалидный OAuth callback (code/state)',
                    'Google',
                );
                return redirectToLoginError(res, 'failed', env);
            }

            const tokenRes = await fetchFn(GOOGLE_TOKEN_URL, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
                body: new URLSearchParams({
                    grant_type: 'authorization_code',
                    code,
                    client_id: env.GOOGLE_CLIENT_ID,
                    client_secret: env.GOOGLE_CLIENT_SECRET,
                    redirect_uri: env.GOOGLE_REDIRECT_URI,
                    code_verifier: saved.codeVerifier,
                }),
                signal: AbortSignal.timeout(10000),
            });
            if (!tokenRes.ok) {
                throw new Error(
                    `Google token exchange failed: ${tokenRes.status}`,
                );
            }

            const tokenData = await tokenRes.json();
            const claims = decodeJwtPayload(tokenData.id_token);
            validateIdTokenClaims(claims, {
                clientId: env.GOOGLE_CLIENT_ID,
                nonce: saved.nonce,
            });

            const email = claims.email.trim().toLowerCase();
            if (!isGoogleAuthoritative(claims)) {
                recordAction(
                    req,
                    '❌ Google не подтверждает этот адрес',
                    email,
                );
                return redirectToLoginError(res, 'not_found', env);
            }

            const user = await lookupUserByEmail(email, { provider: 'google' });
            if (!user) {
                recordAction(req, '❌ Пользователь не найден', email);
                return redirectToLoginError(res, 'not_found', env);
            }
            if (user.is_active === false) {
                recordAction(req, '❌ Пользователь отключён', email);
                return redirectToLoginError(res, 'not_found', env);
            }

            await regenerateSession(req);

            const remember = saved.remember === '1';
            const now = Date.now();
            req.session.user = {
                id: user.id,
                username: user.username,
                email,
                authType: 'google',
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

            markLogin(user.id, 'google');
            recordAction(req, '✅ Пользователь авторизовался через Google');
            return res.redirect(frontendBase(env) || '/');
        } catch (err) {
            console.error('Google OAuth error:', formatSafeError(err));
            recordAction(req, '❌ Ошибка авторизации через Google');
            return redirectToLoginError(res, 'failed', env);
        }
    });

    return router;
}

export default createGoogleRouter();
