import crypto from 'crypto';

// Защита от CSRF вместо заброшенного csurf:
// - токен = HMAC(SESSION_SECRET, id сессии): ничего не хранится, отдельная
//   cookie не нужна, после входа (regenerate) токен автоматически меняется;
// - для изменяющих запросов дополнительно проверяются Sec-Fetch-Site и Origin
//   (fail-closed при отсутствии/некорректности FRONTEND_URL или sessionID).

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function getExpectedOrigin(env = process.env) {
    const raw = String(env?.FRONTEND_URL || '').trim();
    if (!raw) {
        return null;
    }
    try {
        const parsed = new URL(raw);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return null;
        }
        return parsed.origin;
    } catch {
        return null;
    }
}

function tokenForSession(sessionId, secret = process.env.SESSION_SECRET) {
    return crypto
        .createHmac('sha256', String(secret || ''))
        .update(`csrf:${sessionId}`)
        .digest('base64url');
}

function safeEqual(a, b) {
    const left = Buffer.from(String(a || ''));
    const right = Buffer.from(String(b || ''));
    return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function csrfTokenHandler(req, res) {
    res.set('Cache-Control', 'no-store');
    if (typeof req.sessionID !== 'string' || !req.sessionID.trim()) {
        return res.status(403).json({ error: 'Invalid session' });
    }
    return res.json({ csrfToken: tokenForSession(req.sessionID) });
}

export function createCsrfProtection({ env = process.env } = {}) {
    return function csrfProtectionMiddleware(req, res, next) {
        if (SAFE_METHODS.has(req.method)) {
            return next();
        }

        const fetchSite = String(req.get('sec-fetch-site') || '')
            .trim()
            .toLowerCase();
        if (fetchSite === 'cross-site') {
            return res
                .status(403)
                .json({ error: 'Cross-site request blocked' });
        }

        const allowedOrigin = getExpectedOrigin(env);
        if (!allowedOrigin) {
            return res
                .status(403)
                .json({ error: 'Server origin is not configured' });
        }

        const origin = req.get('origin');
        if (origin && origin !== allowedOrigin) {
            return res.status(403).json({ error: 'Invalid origin' });
        }

        // Без пользователя в сессии изменить ничего нельзя: такие запросы дальше
        // получат 401 от checkSession, и фронтенд отправит на страницу входа.
        if (!req.session?.user) {
            return next();
        }

        if (typeof req.sessionID !== 'string' || !req.sessionID.trim()) {
            return res.status(403).json({ error: 'Invalid CSRF token' });
        }

        if (
            !safeEqual(
                req.get('x-csrf-token'),
                tokenForSession(req.sessionID, env?.SESSION_SECRET),
            )
        ) {
            return res.status(403).json({ error: 'Invalid CSRF token' });
        }
        return next();
    };
}

export const csrfProtection = createCsrfProtection();
