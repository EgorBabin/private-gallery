import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import express from 'express';
import pool from '../db.js';
import {
    createGoogleRouter,
    isGoogleAuthoritative,
    validateIdTokenClaims,
} from '../routes/google.js';
import { createYandexRouter } from '../routes/yandex.js';
import {
    MAX_AGE as TELEGRAM_MAX_AGE,
    createTelegramRouter,
    verifyTelegramAuth,
} from '../routes/telegram.js';
import {
    findUserByEmail,
    isYandexAuthoritative,
    normalizeEmailForMatch,
} from '../utils/userLookup.js';
import checkSession, {
    SESSION_ABSOLUTE_MAX_MS,
    SESSION_IDLE_MS,
    validateSessionRequest,
} from '../utils/checkSession.js';
import { createAuthCheckRouter } from '../utils/authCheck.js';
import {
    createCsrfProtection,
    csrfTokenHandler,
    getExpectedOrigin,
} from '../utils/csrf.js';
import { normalizeRateLimitKey, rateLimit } from '../utils/rateLimit.js';
import {
    buildTelegramAlertMessage,
    formatSafeError,
    isTelegramNotifyEnabled,
    logAction,
    redactSecrets,
    sanitizeOriginalUrl,
    shouldIncludeTelegramPii,
    stripLogControlChars,
} from '../utils/logger.js';
import { cleanDetails } from '../utils/auditLog.js';
import { createPushRouter } from '../routes/push.js';
import {
    PUSH_BATCH_MAX_WAIT_SEC,
    decryptVapidPrivateKey,
    encryptVapidPrivateKey,
    flushReadyPushBatches,
    upsertPushSubscription,
} from '../utils/pushService.js';
import {
    SHARE_SIGNED_URL_MAX_TTL_SEC,
    computeShareSignedTtlSec,
    createShareRouter,
} from '../routes/share.js';
import { createMobileUploadRouter } from '../routes/mobileUpload.js';
import {
    createUploadToken,
    generateUploadToken,
} from '../utils/uploadTokenStore.js';
import { createAdminRouter } from '../routes/admin.js';
import usersRoutes from '../routes/users.js';
import { getRawRedisClient } from '../utils/redisClient.js';

const execFileAsync = promisify(execFile);

async function withTestServer(app, fn) {
    const server = await new Promise((resolve) => {
        const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
    });
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
        await fn(baseUrl);
    } finally {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
    }
}

function makeFakeSessionMiddleware(initialStore = new Map()) {
    const store = initialStore;
    const middleware = (req, res, next) => {
        const sid = String(req.headers['x-test-sid'] || 'sid-default');
        let record = store.get(sid);
        if (!record) {
            record = {
                cookie: { originalMaxAge: 1800_000, maxAge: 1800_000 },
            };
        }
        const sessionObj = {
            ...record,
            cookie: { ...(record.cookie || {}) },
            save(cb) {
                const { save, regenerate, destroy, touch, ...plain } = this;
                void save;
                void regenerate;
                void destroy;
                void touch;
                store.set(sid, plain);
                store._saves = (store._saves || 0) + 1;
                cb(null);
            },
            regenerate(cb) {
                const fresh = {
                    cookie: { originalMaxAge: 1800_000, maxAge: 1800_000 },
                };
                for (const key of Object.keys(this)) {
                    if (
                        !['save', 'regenerate', 'destroy', 'touch'].includes(
                            key,
                        )
                    ) {
                        delete this[key];
                    }
                }
                Object.assign(this, fresh);
                store.set(sid, fresh);
                store._regenerates = (store._regenerates || 0) + 1;
                cb(null);
            },
            destroy(cb) {
                store.delete(sid);
                store._destroys = (store._destroys || 0) + 1;
                cb(null);
            },
            touch() {
                store._touches = (store._touches || 0) + 1;
            },
        };
        req.sessionID = sid;
        req.session = sessionObj;
        next();
    };
    return { store, middleware };
}

function signTelegramPayload(fields, botToken) {
    const dataCheckString = Object.keys(fields)
        .filter(
            (k) =>
                fields[k] !== undefined &&
                fields[k] !== null &&
                fields[k] !== '',
        )
        .sort()
        .map((k) => `${k}=${fields[k]}`)
        .join('\n');
    const secretKey = crypto.createHash('sha256').update(botToken).digest();
    return crypto
        .createHmac('sha256', secretKey)
        .update(dataCheckString)
        .digest('hex');
}

function buildUnsignedJwt(payload) {
    const hdr = Buffer.from(
        JSON.stringify({ alg: 'RS256', typ: 'JWT' }),
    ).toString('base64url');
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${hdr}.${body}.sig`;
}

// --- H-1 & M-9: Yandex OAuth domain authority, PKCE, & Google id_token claims ---

test('H-1: isYandexAuthoritative blocks non-Yandex emails, accepts Yandex domains (including narod.ru) & YANDEX_ALLOWED_DOMAINS (including Punycode/.рф), skips Gmail normalization for Yandex', async () => {
    assert.equal(isYandexAuthoritative('alice@yandex.ru'), true);
    assert.equal(isYandexAuthoritative('alice@ya.ru'), true);
    assert.equal(isYandexAuthoritative('alice@yandex.com'), true);
    assert.equal(isYandexAuthoritative('alice@narod.ru'), true);
    assert.equal(isYandexAuthoritative('alice@gmail.com'), false);
    assert.equal(isYandexAuthoritative('alice@evil-yandex.ru'), false);
    assert.equal(
        isYandexAuthoritative('alice@family.org', {
            YANDEX_ALLOWED_DOMAINS: 'family.org, corp.example',
        }),
        true,
    );
    // Punycode & Unicode .рф (xn--p1ai) Yandex 360 custom domains
    assert.equal(
        isYandexAuthoritative('alice@xn--e1aon0cp.xn--p1ai', {
            YANDEX_ALLOWED_DOMAINS: 'xn--e1aon0cp.xn--p1ai',
        }),
        true,
    );
    assert.equal(
        isYandexAuthoritative('alice@семья.рф', {
            YANDEX_ALLOWED_DOMAINS: 'xn--e1aon0cp.xn--p1ai',
        }),
        true,
    );
    assert.equal(
        isYandexAuthoritative('alice@xn--e1aon0cp.xn--p1ai', {
            YANDEX_ALLOWED_DOMAINS: 'семья.рф',
        }),
        true,
    );
    assert.equal(
        isYandexAuthoritative('alice@family.xn--p1ai', {
            YANDEX_ALLOWED_DOMAINS: 'family.xn--p1ai',
        }),
        true,
    );
    // Reject invalid trailing-hyphen Punycode TLD & Docker-style hyphenated TLD
    assert.equal(
        isYandexAuthoritative('alice@bad.xn--ab-', {
            YANDEX_ALLOWED_DOMAINS: 'bad.xn--ab-',
        }),
        false,
    );
    assert.equal(
        isYandexAuthoritative('alice@caddy.gallery-net', {
            YANDEX_ALLOWED_DOMAINS: 'caddy.gallery-net',
        }),
        false,
    );
    // Unicode & Punycode .рф normalize identically for email lookup
    assert.equal(
        normalizeEmailForMatch('Alice@семья.рф', { provider: 'yandex' }),
        'alice@xn--e1aon0cp.xn--p1ai',
    );

    // Gmail normalization must NOT collapse dots/+tags when provider === 'yandex'
    assert.equal(
        normalizeEmailForMatch('a.b+1@gmail.com', { provider: 'google' }),
        'ab@gmail.com',
    );
    assert.equal(
        normalizeEmailForMatch('a.b+1@gmail.com', { provider: 'yandex' }),
        'a.b+1@gmail.com',
    );

    // Ambiguous email collision across 2 active users fails closed (returns null)
    const collided = await findUserByEmail('dup@gmail.com', {
        provider: 'google',
        query: async () => ({
            rows: [
                {
                    id: 1,
                    username: 'u1',
                    email: ['d.u.p@gmail.com'],
                    role: 'admin',
                    is_active: true,
                    session_version: 1,
                },
                {
                    id: 2,
                    username: 'u2',
                    email: ['dup+alt@gmail.com'],
                    role: 'user',
                    is_active: true,
                    session_version: 1,
                },
            ],
        }),
    });
    assert.equal(collided, null);
});

test('H-1, M-6, M-9: Yandex OAuth uses S256 PKCE, rejects external @gmail.com email, does not persist bot sessions, sets non-remember session fields', async () => {
    const env = {
        FRONTEND_URL: 'https://gallery.example.com/',
        YANDEX_CLIENT_ID: 'ya-client',
        YANDEX_CLIENT_SECRET: 'ya-secret',
        YANDEX_REDIRECT_URI: 'https://gallery.example.com/api/yandex/callback',
    };
    const tokenRequests = [];
    let infoEmail = 'victim@gmail.com';
    const { store, middleware } = makeFakeSessionMiddleware();

    const app = express();
    app.use(middleware);
    app.use(
        '/api/yandex',
        createYandexRouter({
            env,
            logAction: () => {},
            recordLogin: () => {},
            findUserByEmail: async (email) =>
                email === 'alice@yandex.ru'
                    ? {
                          id: 7,
                          username: 'alice',
                          email: ['alice@yandex.ru'],
                          role: 'editor',
                          is_active: true,
                          session_version: 3,
                      }
                    : null,
            fetch: async (url, init) => {
                if (String(url).includes('oauth.yandex.ru/token')) {
                    tokenRequests.push(init.body.toString());
                    return {
                        ok: true,
                        json: async () => ({ access_token: 'ya-tok' }),
                    };
                }
                return {
                    ok: true,
                    json: async () => ({ default_email: infoEmail }),
                };
            },
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        // 1. Bogus unauthenticated callback must NOT persist session to store
        const bogusRes = await fetch(
            `${baseUrl}/api/yandex/callback?code=abc&state=fake`,
            { headers: { 'x-test-sid': 'bot-sid' }, redirect: 'manual' },
        );
        assert.equal(bogusRes.status, 302);
        assert.equal(bogusRes.headers.get('cache-control'), 'no-store');
        assert.equal(store.has('bot-sid'), false);

        // 2. Initiate Yandex OAuth -> emits S256 PKCE code_challenge
        const initRes = await fetch(`${baseUrl}/api/yandex?remember=0`, {
            headers: { 'x-test-sid': 'user-sid-1' },
            redirect: 'manual',
        });
        assert.equal(initRes.status, 302);
        const authUrl = new URL(initRes.headers.get('location'));
        assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
        assert.ok(authUrl.searchParams.get('code_challenge'));
        const state1 = authUrl.searchParams.get('state');

        // 3. Callback returning external @gmail.com email is REJECTED (cross-provider ATO blocked!)
        infoEmail = 'victim@gmail.com';
        const atoRes = await fetch(
            `${baseUrl}/api/yandex/callback?code=validcode&state=${encodeURIComponent(state1)}`,
            { headers: { 'x-test-sid': 'user-sid-1' }, redirect: 'manual' },
        );
        assert.equal(atoRes.status, 302);
        assert.match(
            atoRes.headers.get('location') || '',
            /\/login\?error=not_found$/,
        );
        assert.equal(store.get('user-sid-1')?.user, undefined);
        // Verify PKCE code_verifier & redirect_uri were sent to Yandex token endpoint
        assert.match(tokenRequests[0], /code_verifier=/);
        assert.match(tokenRequests[0], /redirect_uri=/);

        // 4. Valid authoritative @yandex.ru login succeeds and keeps remember=false + cookie.expires=false + sessionVersion=3
        const initRes2 = await fetch(`${baseUrl}/api/yandex?remember=0`, {
            headers: { 'x-test-sid': 'user-sid-2' },
            redirect: 'manual',
        });
        const state2 = new URL(
            initRes2.headers.get('location'),
        ).searchParams.get('state');
        infoEmail = 'alice@yandex.ru';
        const okRes = await fetch(
            `${baseUrl}/api/yandex/callback?code=code2&state=${encodeURIComponent(state2)}`,
            { headers: { 'x-test-sid': 'user-sid-2' }, redirect: 'manual' },
        );
        assert.equal(okRes.status, 302);
        assert.equal(
            okRes.headers.get('location'),
            'https://gallery.example.com',
        );
        const sess = store.get('user-sid-2');
        assert.equal(sess.user.id, 7);
        assert.equal(sess.user.sessionVersion, 3);
        assert.equal(sess.remember, false);
        assert.equal(sess.cookie.expires, false);
        assert.ok(Number.isFinite(sess.createdAt));
        assert.ok(Number.isFinite(sess.lastActivityAt));
    });
});

test('M-9 & M-6: Google validateIdTokenClaims enforces azp, iat, timing-safe nonce; callback does not persist bot session', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const validClaims = {
        iss: 'https://accounts.google.com',
        aud: 'client-1',
        exp: nowSec + 600,
        iat: nowSec - 10,
        nonce: 'nonce-abc',
        email: 'user@gmail.com',
        email_verified: true,
    };
    assert.doesNotThrow(() =>
        validateIdTokenClaims(validClaims, {
            clientId: 'client-1',
            nonce: 'nonce-abc',
            nowSec,
        }),
    );

    // Multi-audience without matching azp MUST throw
    assert.throws(
        () =>
            validateIdTokenClaims(
                { ...validClaims, aud: ['client-1', 'other-client'] },
                { clientId: 'client-1', nonce: 'nonce-abc', nowSec },
            ),
        /azp mismatch/,
    );
    // Single-audience token with mismatched azp MUST also be rejected
    assert.throws(
        () =>
            validateIdTokenClaims(
                { ...validClaims, aud: 'client-1', azp: 'other-client' },
                { clientId: 'client-1', nonce: 'nonce-abc', nowSec },
            ),
        /azp mismatch/,
    );
    assert.doesNotThrow(() =>
        validateIdTokenClaims(
            { ...validClaims, aud: 'client-1', azp: 'client-1' },
            { clientId: 'client-1', nonce: 'nonce-abc', nowSec },
        ),
    );
    assert.doesNotThrow(() =>
        validateIdTokenClaims(
            {
                ...validClaims,
                aud: ['client-1', 'other-client'],
                azp: 'client-1',
            },
            { clientId: 'client-1', nonce: 'nonce-abc', nowSec },
        ),
    );

    // Missing or stale iat MUST throw
    assert.throws(
        () =>
            validateIdTokenClaims(
                { ...validClaims, iat: nowSec - 7200 },
                { clientId: 'client-1', nonce: 'nonce-abc', nowSec },
            ),
        /iat out of range/,
    );
    assert.equal(
        isGoogleAuthoritative({ email: 'a@corp.example', hd: 'corp.example' }),
        true,
    );
    assert.equal(
        isGoogleAuthoritative({ email: 'a@yandex.ru', hd: '' }),
        false,
    );

    // Full Google callback flow with mocked id_token
    const env = {
        FRONTEND_URL: 'https://gallery.example.com',
        GOOGLE_CLIENT_ID: 'client-1',
        GOOGLE_CLIENT_SECRET: 'g-secret',
        GOOGLE_REDIRECT_URI: 'https://gallery.example.com/api/google/callback',
    };
    const { store, middleware } = makeFakeSessionMiddleware();
    const app = express();
    app.use(middleware);
    app.use(
        '/api/google',
        createGoogleRouter({
            env,
            logAction: () => {},
            recordLogin: () => {},
            findUserByEmail: async () => ({
                id: 5,
                username: 'guser',
                email: ['user@gmail.com'],
                role: 'admin',
                is_active: true,
                session_version: 2,
            }),
            fetch: async () => ({
                ok: true,
                json: async () => ({
                    id_token: buildUnsignedJwt({
                        ...validClaims,
                        nonce:
                            store.get('g-sid')?.googleAuthState?.nonce || 'x',
                    }),
                }),
            }),
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        const botRes = await fetch(
            `${baseUrl}/api/google/callback?code=x&state=y`,
            { headers: { 'x-test-sid': 'g-bot' }, redirect: 'manual' },
        );
        assert.equal(botRes.status, 302);
        assert.equal(store.has('g-bot'), false);

        const initRes = await fetch(`${baseUrl}/api/google?remember=1`, {
            headers: { 'x-test-sid': 'g-sid' },
            redirect: 'manual',
        });
        assert.equal(initRes.status, 302);
        const state = new URL(initRes.headers.get('location')).searchParams.get(
            'state',
        );
        const expectedNonce = store.get('g-sid').googleAuthState.nonce;
        // Override nonce capture cleanly before state deletion
        store.get('g-sid')._nonce = expectedNonce;

        const okApp = express();
        const { store: store2, middleware: mw2 } = makeFakeSessionMiddleware();
        okApp.use(mw2);
        okApp.use(
            '/api/google',
            createGoogleRouter({
                env,
                logAction: () => {},
                recordLogin: () => {},
                findUserByEmail: async () => ({
                    id: 5,
                    username: 'guser',
                    email: ['user@gmail.com'],
                    role: 'admin',
                    is_active: true,
                    session_version: 2,
                }),
                fetch: async () => ({
                    ok: true,
                    json: async () => ({
                        id_token: buildUnsignedJwt({
                            ...validClaims,
                            nonce: capturedNonce,
                        }),
                    }),
                }),
            }),
        );
        let capturedNonce = '';
        await withTestServer(okApp, async (baseUrl2) => {
            const r1 = await fetch(`${baseUrl2}/api/google?remember=1`, {
                headers: { 'x-test-sid': 'g2' },
                redirect: 'manual',
            });
            const st2 = new URL(r1.headers.get('location')).searchParams.get(
                'state',
            );
            capturedNonce = store2.get('g2').googleAuthState.nonce;
            const r2 = await fetch(
                `${baseUrl2}/api/google/callback?code=c&state=${encodeURIComponent(st2)}`,
                { headers: { 'x-test-sid': 'g2' }, redirect: 'manual' },
            );
            assert.equal(r2.status, 302);
            assert.equal(store2.get('g2').user.sessionVersion, 2);
            assert.equal(store2.get('g2').remember, true);
            assert.ok(store2.get('g2').cookie.maxAge > SESSION_IDLE_MS);
        });
        assert.ok(state);
    });
});

// --- H-2 & Contract #1: Telegram POST /api/telegram, 300s replay window, strict 64-hex ---

test('H-2 & Contract #1: Telegram MAX_AGE=300, strict 64-hex hash, POST /api/telegram origin & replay enforcement', async () => {
    assert.equal(TELEGRAM_MAX_AGE, 300);

    const botToken = '123456:TEST_BOT_SECRET_TOKEN';
    const nowSec = Math.floor(Date.now() / 1000);
    const fields = {
        id: '99887766',
        first_name: 'Ivan',
        auth_date: String(nowSec),
    };
    const validHash = signTelegramPayload(fields, botToken);

    // Valid hash passes
    assert.equal(
        verifyTelegramAuth({ ...fields, hash: validHash }, botToken),
        true,
    );
    // Trailing non-hex garbage MUST be rejected (fixes Buffer.from(hex) leniency!)
    assert.equal(
        verifyTelegramAuth({ ...fields, hash: `${validHash}zzzz` }, botToken),
        false,
    );
    // Array parameter pollution rejected
    assert.equal(
        verifyTelegramAuth(
            { ...fields, id: ['99887766', '1'], hash: validHash },
            botToken,
        ),
        false,
    );
    // Numeric JSON fields accepted ONLY when allowNumericTypes: true
    const numericPayload = {
        id: 99887766,
        first_name: 'Ivan',
        auth_date: nowSec,
        hash: validHash,
    };
    assert.equal(verifyTelegramAuth(numericPayload, botToken), false);
    assert.equal(
        verifyTelegramAuth(numericPayload, botToken, {
            allowNumericTypes: true,
        }),
        true,
    );

    const usedAuths = new Set();
    const { store, middleware } = makeFakeSessionMiddleware();
    const app = express();
    app.use(express.json());
    app.use(middleware);
    app.use(
        '/api/telegram',
        createTelegramRouter({
            env: {
                FRONTEND_URL: 'https://gallery.example.com',
                TG_BOT_TOKEN: botToken,
            },
            ensureSchema: async () => {},
            logAction: () => {},
            recordLogin: () => {},
            query: async (sql, params) => {
                if (sql.includes('INSERT INTO public.telegram_auth_used')) {
                    const k = `${params[0]}:${params[1]}`;
                    if (usedAuths.has(k)) {
                        return { rowCount: 0, rows: [] };
                    }
                    usedAuths.add(k);
                    return { rowCount: 1, rows: [{ tg_id: params[0] }] };
                }
                if (sql.includes('DELETE FROM public.telegram_auth_used')) {
                    return { rowCount: 0, rows: [] };
                }
                if (sql.includes('FROM users')) {
                    return {
                        rows: [
                            {
                                id: 42,
                                username: 'ivan',
                                email: ['ivan@example.com'],
                                role: 'editor',
                                is_active: true,
                                session_version: 4,
                            },
                        ],
                    };
                }
                throw new Error(`Unexpected SQL: ${sql}`);
            },
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        // 1. GET /state sets Cache-Control: no-store
        const stateRes = await fetch(
            `${baseUrl}/api/telegram/state?remember=0`,
            {
                headers: { 'x-test-sid': 'tg-1' },
            },
        );
        assert.equal(stateRes.status, 200);
        assert.equal(stateRes.headers.get('cache-control'), 'no-store');
        const { state } = await stateRes.json();

        // 2. POST /api/telegram rejects cross-origin & missing Origin with 403
        const badOrigin = await fetch(`${baseUrl}/api/telegram`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                origin: 'https://evil.example',
                'x-test-sid': 'tg-1',
            },
            body: JSON.stringify({ ...numericPayload, state }),
        });
        assert.equal(badOrigin.status, 403);

        // 3. Stale auth_date (> 300s) is rejected with 401
        const oldFields = {
            id: 99887766,
            first_name: 'Ivan',
            auth_date: nowSec - 400,
        };
        const oldHash = signTelegramPayload(oldFields, botToken);
        const stStaleRes = await fetch(`${baseUrl}/api/telegram/state`, {
            headers: { 'x-test-sid': 'tg-stale' },
        });
        const { state: staleState } = await stStaleRes.json();
        const staleRes = await fetch(`${baseUrl}/api/telegram`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                origin: 'https://gallery.example.com',
                'x-test-sid': 'tg-stale',
            },
            body: JSON.stringify({
                ...oldFields,
                hash: oldHash,
                state: staleState,
            }),
        });
        assert.equal(staleRes.status, 401);

        // 4. Valid POST /api/telegram succeeds and establishes session with sessionVersion=4 & expires=false
        const okRes = await fetch(`${baseUrl}/api/telegram`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                origin: 'https://gallery.example.com',
                'x-test-sid': 'tg-1',
            },
            body: JSON.stringify({ ...numericPayload, state, remember: false }),
        });
        assert.equal(okRes.status, 200);
        assert.equal(okRes.headers.get('cache-control'), 'no-store');
        const okBody = await okRes.json();
        assert.deepEqual(okBody, { ok: true, redirectTo: '/' });
        assert.equal(store.get('tg-1').user.sessionVersion, 4);
        assert.equal(store.get('tg-1').remember, false);
        assert.equal(store.get('tg-1').cookie.expires, false);

        // 5. Replaying the same Telegram payload with a NEW attacker session & state MUST fail 401!
        const attackerStateRes = await fetch(`${baseUrl}/api/telegram/state`, {
            headers: { 'x-test-sid': 'tg-attacker' },
        });
        const { state: attackerState } = await attackerStateRes.json();
        const replayRes = await fetch(`${baseUrl}/api/telegram`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                origin: 'https://gallery.example.com',
                'x-test-sid': 'tg-attacker',
            },
            body: JSON.stringify({ ...numericPayload, state: attackerState }),
        });
        assert.equal(replayRes.status, 401);
    });
});

// --- H-3, H-5, M-1, M-10: Session lifecycle, sessionVersion, /check-session guards, zero DB writes for cookieless ---

test('H-3, H-5, M-1, M-10: non-remember cookie stays expires=false, enforces 30m idle & 12h absolute cap, sessionVersion & UA checked on /check-session, cookieless skips destroy()', async () => {
    const baseNow = 1_700_000_000_000;
    const makeReq = (overrides = {}) => ({
        ip: '198.51.100.10',
        headers: {
            accept: 'application/json',
            'user-agent': 'TestBrowser/1.0',
            ...(overrides.headers || {}),
        },
        originalUrl: '/api/gallery/cards',
        socket: { remoteAddress: '198.51.100.10' },
        session: {
            user: {
                id: 10,
                username: 'alice',
                email: 'alice@example.com',
                authType: 'google',
                role: 'admin',
                sessionVersion: 2,
            },
            remember: false,
            createdAt: baseNow,
            lastActivityAt: baseNow,
            ip: '198.51.100.10',
            ua: 'TestBrowser/1.0',
            cookie: { expires: false, originalMaxAge: null, maxAge: null },
            touch() {
                this._touched = (this._touched || 0) + 1;
            },
            ...(overrides.session || {}),
        },
    });

    const liveAuth = async () => ({
        role: 'admin',
        is_active: true,
        session_version: 2,
    });

    // 1. Non-remembered session active after 10 min -> cookie.expires stays false, lastActivityAt updated
    const reqActive = makeReq();
    const v1 = await validateSessionRequest(
        reqActive,
        {},
        {
            now: () => baseNow + 10 * 60 * 1000,
            getLiveUserAuth: liveAuth,
            updateLastSeen: false,
        },
    );
    assert.equal(v1.ok, true);
    assert.equal(reqActive.session.cookie.expires, false);
    assert.equal(reqActive.session.cookie.maxAge, null);
    assert.equal(reqActive.session.lastActivityAt, baseNow + 10 * 60 * 1000);
    assert.equal(reqActive.session._touched, 1);

    // 2. Idle > 30 min -> rejected with idle_timeout
    const vIdle = await validateSessionRequest(
        makeReq(),
        {},
        {
            now: () => baseNow + SESSION_IDLE_MS + 1000,
            getLiveUserAuth: liveAuth,
            updateLastSeen: false,
        },
    );
    assert.equal(vIdle.ok, false);
    assert.ok(vIdle.missing.includes('idle_timeout'));

    // 3. Active within 30 min, but createdAt > 12 hours -> rejected with absolute_timeout
    const reqOld = makeReq({
        session: {
            lastActivityAt: baseNow + SESSION_ABSOLUTE_MAX_MS,
        },
    });
    const vAbs = await validateSessionRequest(
        reqOld,
        {},
        {
            now: () => baseNow + SESSION_ABSOLUTE_MAX_MS + 1000,
            getLiveUserAuth: liveAuth,
            updateLastSeen: false,
        },
    );
    assert.equal(vAbs.ok, false);
    assert.ok(vAbs.missing.includes('absolute_timeout'));

    // 4. Bumped session_version in DB -> immediately rejected with session_revoked (defeats resurrection race!)
    const vRevoked = await validateSessionRequest(
        makeReq(),
        {},
        {
            now: () => baseNow + 1000,
            getLiveUserAuth: async () => ({
                role: 'admin',
                is_active: true,
                session_version: 3,
            }),
            updateLastSeen: false,
        },
    );
    assert.equal(vRevoked.ok, false);
    assert.ok(vRevoked.missing.includes('session_revoked'));

    // 4b. Pre-upgrade legacy session (sessionVersion: undefined):
    //     allowed when dbUser.session_version === 1, immediately revoked once bumped to 2!
    const makeLegacyReq = () =>
        makeReq({
            session: {
                user: {
                    id: 10,
                    username: 'alice',
                    email: 'alice@example.com',
                    authType: 'google',
                    role: 'user',
                },
                remember: true,
                createdAt: baseNow,
                lastActivityAt: baseNow,
                ua: 'TestBrowser/1.0',
                cookie: {
                    originalMaxAge: 30 * 24 * 60 * 60 * 1000,
                    maxAge: 30 * 24 * 60 * 60 * 1000,
                },
            },
        });
    const legacyReqAllowed = makeLegacyReq();
    const vLegacyOk = await validateSessionRequest(
        legacyReqAllowed,
        {},
        {
            now: () => baseNow + 1000,
            getLiveUserAuth: async () => ({
                role: 'editor',
                is_active: true,
                session_version: 1,
            }),
            updateLastSeen: false,
        },
    );
    assert.equal(vLegacyOk.ok, true);
    // Live role promotion sync works without kicking out the user
    assert.equal(legacyReqAllowed.session.user.role, 'editor');

    const vLegacyRevoked = await validateSessionRequest(
        makeLegacyReq(),
        {},
        {
            now: () => baseNow + 1000,
            getLiveUserAuth: async () => ({
                role: 'user',
                is_active: true,
                session_version: 2,
            }),
            updateLastSeen: false,
        },
    );
    assert.equal(vLegacyRevoked.ok, false);
    assert.ok(vLegacyRevoked.missing.includes('session_revoked'));

    // 4c. checkSession() suppresses Telegram alerts (notify: false) for routine idle_timeout & ua_mismatch,
    //     while keeping notify: true for explicit session_revoked
    const checkSessionLogs = [];
    const runCheckSessionWith = async (reqObj, liveUser) => {
        checkSessionLogs.length = 0;
        const middleware = checkSession({
            logAction: (_req, action, _details, opts) => {
                checkSessionLogs.push({ action, opts });
            },
            validateDeps: {
                now: () => baseNow + SESSION_IDLE_MS + 1000,
                getLiveUserAuth: async () => liveUser,
                updateLastSeen: false,
            },
        });
        let status = 200;
        await middleware(
            reqObj,
            {
                status(c) {
                    status = c;
                    return this;
                },
                json() {
                    return this;
                },
                set() {},
                clearCookie() {},
            },
            () => {},
        );
        return status;
    };

    const idleStatus = await runCheckSessionWith(makeReq(), {
        role: 'admin',
        is_active: true,
        session_version: 2,
    });
    assert.equal(idleStatus, 401);
    assert.equal(checkSessionLogs.at(-1)?.opts?.notify, false);

    const uaMismatchReq = makeReq({
        headers: { 'user-agent': 'UpdatedBrowser/2.0' },
        session: {
            user: {
                id: 10,
                username: 'alice',
                email: 'alice@example.com',
                authType: 'google',
                role: 'admin',
                sessionVersion: 2,
            },
            remember: true,
            createdAt: baseNow,
            lastActivityAt: baseNow,
            ua: 'TestBrowser/1.0',
            cookie: {
                originalMaxAge: 30 * 24 * 60 * 60 * 1000,
                maxAge: 30 * 24 * 60 * 60 * 1000,
            },
        },
    });
    const uaStatus = await runCheckSessionWith(uaMismatchReq, {
        role: 'admin',
        is_active: true,
        session_version: 2,
    });
    assert.equal(uaStatus, 401);
    assert.equal(checkSessionLogs.at(-1)?.opts?.notify, false);

    const revokedSessionReq = makeReq({
        session: {
            user: {
                id: 10,
                username: 'alice',
                email: 'alice@example.com',
                authType: 'google',
                role: 'admin',
                sessionVersion: 2,
            },
            remember: true,
            createdAt: baseNow,
            lastActivityAt: baseNow,
            ua: 'TestBrowser/1.0',
            cookie: {
                originalMaxAge: 30 * 24 * 60 * 60 * 1000,
                maxAge: 30 * 24 * 60 * 60 * 1000,
            },
        },
    });
    const revokedStatus = await runCheckSessionWith(revokedSessionReq, {
        role: 'admin',
        is_active: true,
        session_version: 3,
    });
    assert.equal(revokedStatus, 401);
    assert.equal(checkSessionLogs.at(-1)?.opts?.notify, true);

    // 5. GET /api/check-session enforces UA match & exposes remember flag
    const app = express();
    let destroyCalls = 0;
    app.use((req, res, next) => {
        req.session = {
            user: {
                id: 10,
                username: 'alice',
                email: 'alice@example.com',
                authType: 'google',
                role: 'user',
                sessionVersion: 2,
            },
            remember: false,
            createdAt: baseNow,
            lastActivityAt: baseNow,
            ua: 'OriginalBrowser/1.0',
            cookie: { expires: false },
            destroy(cb) {
                destroyCalls += 1;
                cb(null);
            },
        };
        next();
    });
    app.use(
        '/api/check-session',
        createAuthCheckRouter({
            validateDeps: {
                now: () => baseNow + 1000,
                getLiveUserAuth: liveAuth,
            },
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        // Matching UA -> authenticated: true, remember: false
        const good = await (
            await fetch(`${baseUrl}/api/check-session`, {
                headers: { 'user-agent': 'OriginalBrowser/1.0' },
            })
        ).json();
        assert.equal(good.authenticated, true);
        assert.equal(good.remember, false);

        // Mismatched UA -> authenticated: false AND destroys hijacked session
        const bad = await (
            await fetch(`${baseUrl}/api/check-session`, {
                headers: { 'user-agent': 'HijackerBrowser/9.0' },
            })
        ).json();
        assert.equal(bad.authenticated, false);
        assert.equal(destroyCalls, 1);
    });

    // 6. M-10: Cookieless anonymous request to checkSession() NEVER calls session.destroy()!
    let anonDestroyCalls = 0;
    const mw = checkSession();
    const anonReq = {
        headers: { accept: 'application/json' },
        originalUrl: '/api/gallery/cards',
        session: {
            cookie: {},
            destroy(cb) {
                anonDestroyCalls += 1;
                cb(null);
            },
        },
    };
    let anonStatus = 0;
    const anonRes = {
        status(c) {
            anonStatus = c;
            return this;
        },
        json() {
            return this;
        },
        set() {},
        clearCookie() {},
    };
    await mw(anonReq, anonRes, () => {});
    assert.equal(anonStatus, 401);
    assert.equal(anonDestroyCalls, 0);
});

// --- H-6: Rate limiter IPv6 /64 normalization & non-clearing eviction ---

test('H-6: rateLimit normalizes IPv6 to /64, maps ::ffff:IPv4 to IPv4, and evicts oldest without wiping banned IPs', () => {
    assert.equal(
        normalizeRateLimitKey('2001:db8:abcd:1234::1'),
        normalizeRateLimitKey('2001:db8:abcd:1234:ffff:ffff:ffff:ffff'),
    );
    assert.equal(normalizeRateLimitKey('::ffff:192.0.2.55'), '192.0.2.55');
    assert.equal(normalizeRateLimitKey('::ffff:c000:0237'), '192.0.2.55');

    const limiter = rateLimit({
        windowMs: 60_000,
        max: 2,
        maxTrackedKeys: 3,
    });
    const run = (ip) => {
        let code = 200;
        limiter(
            { ip, socket: { remoteAddress: ip } },
            {
                set() {},
                status(c) {
                    code = c;
                    return this;
                },
                json() {
                    return this;
                },
            },
            () => {},
        );
        return code;
    };

    try {
        // Rotating IPv6 addresses in same /64 share one bucket -> 3rd request blocked!
        assert.equal(run('2001:db8:1:2::1'), 200);
        assert.equal(run('2001:db8:1:2::2'), 200);
        assert.equal(run('2001:db8:1:2::3'), 429);

        // Fill capacity with other IPs: must evict oldest, NOT clear the map!
        assert.equal(run('198.51.100.1'), 200);
        assert.equal(run('198.51.100.2'), 200);
        assert.equal(run('198.51.100.2'), 200);
        assert.equal(run('198.51.100.2'), 429);
        // Trigger eviction of oldest (2001:db8:1:2::/64) — 198.51.100.2 MUST STILL be blocked!
        assert.equal(run('198.51.100.3'), 200);
        assert.equal(run('198.51.100.2'), 429);
    } finally {
        limiter.stop();
    }
});

// --- M-3: CSRF fail-closed on missing FRONTEND_URL, Sec-Fetch-Site: cross-site, missing sessionID ---

test('M-3: csrfProtection fails closed when FRONTEND_URL missing, blocks Sec-Fetch-Site: cross-site and missing sessionID', () => {
    const runCsrf = (env, reqOverrides = {}) => {
        const mw = createCsrfProtection({ env });
        let status = 200;
        let nextCalled = false;
        const headers = { ...(reqOverrides.headers || {}) };
        mw(
            {
                method: 'POST',
                sessionID: 'sid-123',
                session: { user: { id: 1 } },
                get(name) {
                    return headers[String(name).toLowerCase()];
                },
                ...reqOverrides,
            },
            {
                status(c) {
                    status = c;
                    return this;
                },
                json() {
                    return this;
                },
            },
            () => {
                nextCalled = true;
            },
        );
        return { status, nextCalled };
    };

    assert.equal(
        getExpectedOrigin({ FRONTEND_URL: 'https://a.test/' }),
        'https://a.test',
    );
    assert.equal(getExpectedOrigin({ FRONTEND_URL: 'not-a-url' }), null);

    // Missing FRONTEND_URL fails closed (403)
    assert.equal(runCsrf({ SESSION_SECRET: 's' }).status, 403);

    // Sec-Fetch-Site: cross-site blocked (403)
    assert.equal(
        runCsrf(
            { FRONTEND_URL: 'https://a.test', SESSION_SECRET: 's' },
            { headers: { 'sec-fetch-site': 'cross-site' } },
        ).status,
        403,
    );

    // Missing sessionID fails closed (403) even on csrfTokenHandler
    assert.equal(
        runCsrf(
            { FRONTEND_URL: 'https://a.test', SESSION_SECRET: 's' },
            { sessionID: '' },
        ).status,
        403,
    );
    let tokenStatus = 200;
    csrfTokenHandler(
        { sessionID: '' },
        {
            set() {},
            status(c) {
                tokenStatus = c;
                return this;
            },
            json() {},
        },
    );
    assert.equal(tokenStatus, 403);
});

// --- M-2, Contract #2, L-3: Push endpoint query rejection, secret redaction, CRLF log injection, circular extra ---

test('M-2, Contract #2, L-3: DELETE /api/push/subscribe rejects query endpoint; logger redacts push URLs/cookies & strips CRLF/ANSI & survives circular/BigInt', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        req.session = { user: { id: 5, username: 'u', role: 'user' } };
        next();
    });
    app.use(
        '/api/push',
        createPushRouter({
            deletePushSubscription: async () => 1,
            logAction: () => {},
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        const res = await fetch(
            `${baseUrl}/api/push/subscribe?endpoint=${encodeURIComponent('https://fcm.googleapis.com/fcm/send/secret123')}`,
            { method: 'DELETE' },
        );
        assert.equal(res.status, 400);

        // Case-insensitive query key (?ENDPOINT=...) MUST also be rejected
        const upperRes = await fetch(
            `${baseUrl}/api/push/subscribe?ENDPOINT=${encodeURIComponent('https://fcm.googleapis.com/fcm/send/secret123')}`,
            { method: 'DELETE' },
        );
        assert.equal(upperRes.status, 400);
    });

    // Logger redaction & CRLF/ANSI stripping
    const pushUrl = 'https://fcm.googleapis.com/fcm/send/SECRET_CAPABILITY_TOK';
    assert.equal(
        redactSecrets(pushUrl).includes('SECRET_CAPABILITY_TOK'),
        false,
    );
    assert.equal(
        sanitizeOriginalUrl(
            `/api/push/subscribe?endpoint=${encodeURIComponent(pushUrl)}&p256dh=abc&nonce=xyz`,
        ).includes('SECRET_CAPABILITY_TOK'),
        false,
    );
    assert.equal(
        sanitizeOriginalUrl(
            '//api/share/secretsharetoken123456789012345678/media',
        ).includes('secretsharetoken'),
        false,
    );
    assert.equal(
        stripLogControlChars('ok\r\nFAKE_LINE\x1b[31mRED\x1b[0m').includes(
            '\n',
        ),
        false,
    );
    assert.equal(
        stripLogControlChars('ok\r\nFAKE_LINE\x1b[31mRED\x1b[0m').includes(
            '\x1b',
        ),
        false,
    );
    assert.equal(
        formatSafeError(new Error(`failed ${pushUrl}\r\ninjected`)).includes(
            'SECRET_CAPABILITY_TOK',
        ),
        false,
    );

    // Circular object & BigInt must NOT throw in logAction / cleanDetails
    const circular = { a: 1 };
    circular.self = circular;
    assert.doesNotThrow(() => cleanDetails(circular));
    assert.doesNotThrow(() => cleanDetails({ big: 123n }));
    assert.doesNotThrow(() =>
        logAction(
            {
                ip: '127.0.0.1',
                headers: { 'user-agent': 'X'.repeat(4000) },
                socket: { remoteAddress: '127.0.0.1' },
                method: 'GET',
                originalUrl: '/api/hello',
            },
            'Test circular',
            circular,
            { notify: false },
        ),
    );
});

// --- M-4 & Contract #4: Share URL TTL clamp, HEAD views_count, pagination ---

test('M-4 & Contract #4: share URLs clamp TTL to share.expiresAt (<= 900s), HEAD skips views_count, and GET supports pagination', async () => {
    const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);
    // Share expiring in 120s clamps signed URL TTL to 120s
    assert.equal(
        computeShareSignedTtlSec(
            { expiresAt: new Date(nowMs + 120_000).toISOString() },
            SHARE_SIGNED_URL_MAX_TTL_SEC,
            nowMs,
        ),
        120,
    );
    // Share expiring in 24h clamps signed URL TTL to 900s
    assert.equal(
        computeShareSignedTtlSec(
            { expiresAt: new Date(nowMs + 86_400_000).toISOString() },
            SHARE_SIGNED_URL_MAX_TTL_SEC,
            nowMs,
        ),
        900,
    );

    let views = 0;
    const ttls = [];
    const signCalls = [];
    const token = 'A'.repeat(43);
    const app = express();
    app.use(
        '/api/share',
        createShareRouter({
            now: () => nowMs,
            resolveActiveShareByToken: async (_tok, { incrementViews }) => {
                if (incrementViews) {
                    views += 1;
                }
                return {
                    id: '11111111-1111-4111-8111-111111111111',
                    folderPath: '2026/trip',
                    allowDownload: true,
                    expiresAt: new Date(nowMs + 200_000).toISOString(),
                    cardTitle: 'Trip',
                    cardYear: 2026,
                };
            },
            getFolderPreviews: async () => [
                { key: 'preview/2026/trip/1.webp', etag: 'e1', size: 10 },
                { key: 'preview/2026/trip/2.webp', etag: 'e2', size: 10 },
                { key: 'preview/2026/trip/3.webp', etag: 'e3', size: 10 },
            ],
            getMediaEntry: async (_folder, base) =>
                base === 'video_2'
                    ? {
                          e: 'e2',
                          o: 'original_video/2026/trip/2.mp4',
                          v: [1080],
                      }
                    : {
                          e: 'e1',
                          o: 'original_photo/2026/trip/1.jpg',
                          s: [1280],
                      },
            getMediaMetadataForPreviews: async () => new Map(),
            getSignedUrlForKey: async (key, ttlSec, opts) => {
                ttls.push(ttlSec);
                signCalls.push({ key, ttlSec, opts });
                return `https://s3.example/${key}?ttl=${ttlSec}`;
            },
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        // HEAD does NOT increment views_count
        const headRes = await fetch(`${baseUrl}/api/share/${token}`, {
            method: 'HEAD',
        });
        assert.equal(headRes.status, 200);
        assert.equal(views, 0);

        // Paginated GET returns page 1 (limit=2) and clamped TTL (200s)
        const page1 = await (
            await fetch(`${baseUrl}/api/share/${token}?limit=2&offset=0`)
        ).json();
        assert.equal(views, 1);
        assert.equal(page1.items.length, 2);
        assert.equal(page1.total, 3);
        assert.equal(page1.hasMore, true);
        assert.equal(page1.nextOffset, 2);
        assert.ok(ttls.every((t) => t === 200));

        // GET /media signs original photo & video with downloadFilename (Content-Disposition: attachment)
        signCalls.length = 0;
        const photoMedia = await (
            await fetch(
                `${baseUrl}/api/share/${token}/media?key=${encodeURIComponent('preview/2026/trip/1.webp')}`,
            )
        ).json();
        assert.ok(photoMedia.original?.url);
        const photoOrigCall = signCalls.find(
            (c) => c.key === 'original_photo/2026/trip/1.jpg',
        );
        assert.equal(photoOrigCall?.opts?.downloadFilename, '1.jpg');

        signCalls.length = 0;
        const videoMedia = await (
            await fetch(
                `${baseUrl}/api/share/${token}/media?key=${encodeURIComponent('preview/2026/trip/video_2.webp')}`,
            )
        ).json();
        assert.ok(videoMedia.original?.url);
        const videoOrigCall = signCalls.find(
            (c) => c.key === 'original_video/2026/trip/2.mp4',
        );
        assert.equal(videoOrigCall?.opts?.downloadFilename, '2.mp4');
    });
});

// --- M-5: Mobile upload audit logging, case-insensitive query token block, per-token limit, expiresInDays ---

test('M-5: mobileUpload logs auth failures & album reads, blocks uppercase ?TOKEN=, enforces per-token rate limit, supports expiresInDays', async () => {
    const token = generateUploadToken();
    const auditLogs = [];
    const perTokenLimiter = rateLimit({
        windowMs: 60_000,
        max: 2,
        keyGenerator: (req) => `tok:${req.mobileAuth?.tokenId}`,
    });

    const app = express();
    app.use(
        '/api/mobile',
        createMobileUploadRouter({
            resolveActiveUploadToken: async (raw) =>
                raw === token
                    ? {
                          tokenId: 'tok-uuid-1',
                          label: 'iPhone',
                          user: {
                              id: 9,
                              username: 'maria',
                              email: 'maria@example.com',
                              role: 'editor',
                              authType: 'upload_token',
                          },
                      }
                    : null,
            listCards: async () => [
                { path: '2026/trip', title: 'Trip', year: 2026 },
            ],
            logAction: (_req, action, details, opts) => {
                auditLogs.push({ action, details, opts });
            },
            tokenRateLimiter: perTokenLimiter,
        }),
    );

    try {
        await withTestServer(app, async (baseUrl) => {
            // Uppercase ?TOKEN= rejected 401 and logged as auth fail
            const qRes = await fetch(
                `${baseUrl}/api/mobile/albums?TOKEN=${token}`,
                { headers: { Authorization: `Bearer ${token}` } },
            );
            assert.equal(qRes.status, 401);
            assert.equal(auditLogs.at(-1)?.opts?.category, 'auth');
            assert.equal(auditLogs.at(-1)?.opts?.outcome, 'fail');

            // Invalid Bearer logged as auth fail
            const badRes = await fetch(`${baseUrl}/api/mobile/albums`, {
                headers: { Authorization: `Bearer ${generateUploadToken()}` },
            });
            assert.equal(badRes.status, 401);
            assert.equal(auditLogs.at(-1)?.opts?.outcome, 'fail');

            // 2 valid requests succeed (and log album reads), 3rd hits per-token 429
            assert.equal(
                (
                    await fetch(`${baseUrl}/api/mobile/albums`, {
                        headers: { Authorization: `Bearer ${token}` },
                    })
                ).status,
                200,
            );
            assert.equal(auditLogs.at(-1)?.action, 'Мобильный список альбомов');
            assert.equal(
                (
                    await fetch(`${baseUrl}/api/mobile/albums`, {
                        headers: { Authorization: `Bearer ${token}` },
                    })
                ).status,
                200,
            );
            assert.equal(
                (
                    await fetch(`${baseUrl}/api/mobile/albums`, {
                        headers: { Authorization: `Bearer ${token}` },
                    })
                ).status,
                429,
            );
        });
    } finally {
        perTokenLimiter.stop();
    }

    // createUploadToken supports expiresInDays
    let storedExpiresAt = null;
    await createUploadToken(
        { userId: 9, label: 'Temp', expiresInDays: 30 },
        {
            ensureSchema: async () => {},
            query: async (sql, params) => {
                if (sql.includes('SELECT count(*)')) {
                    return { rows: [{ cnt: 0 }] };
                }
                storedExpiresAt = params[4];
                return {
                    rows: [
                        {
                            id: params[0],
                            label: params[3],
                            created_at: new Date().toISOString(),
                            last_used_at: null,
                            expires_at: params[4],
                        },
                    ],
                };
            },
        },
    );
    assert.ok(storedExpiresAt);
    const deltaDays =
        (Date.parse(storedExpiresAt) - Date.now()) / (24 * 60 * 60 * 1000);
    assert.ok(deltaDays > 29.9 && deltaDays <= 30.1);
});

// --- M-8 & L-5: VAPID AES-256-GCM encryption, push endpoint anti-hijack, lease-delete & AbortSignal ---

test('M-8 & L-5: VAPID private key encrypts with VAPID_ENCRYPTION_KEY / SESSION_SECRET, push upsert blocks cross-user hijack, flush honors AbortSignal & max wait', async () => {
    const plainKey = 'TestPrivateVapidKey_1234567890';
    const enc = encryptVapidPrivateKey(plainKey, {
        VAPID_ENCRYPTION_KEY: 'vapid-master-key-32-bytes-minimum!',
    });
    assert.ok(enc.startsWith('enc:v1:'));
    assert.equal(enc.includes(plainKey), false);
    assert.equal(
        decryptVapidPrivateKey(enc, {
            VAPID_ENCRYPTION_KEY: 'vapid-master-key-32-bytes-minimum!',
        }),
        plainKey,
    );
    // Encrypt ONLY when VAPID_ENCRYPTION_KEY is set (never with SESSION_SECRET alone,
    // which photo-worker intentionally does not receive)
    assert.equal(
        encryptVapidPrivateKey(plainKey, {
            SESSION_SECRET: 'old-session-secret-32-bytes-long!!',
        }),
        plainKey,
    );
    // Legacy decrypt fallback: ciphertext previously encrypted under SESSION_SECRET
    // still decrypts when both VAPID_ENCRYPTION_KEY and SESSION_SECRET are present
    const legacyEncWithSession = encryptVapidPrivateKey(plainKey, {
        VAPID_ENCRYPTION_KEY: 'old-session-secret-32-bytes-long!!',
    });
    assert.equal(
        decryptVapidPrivateKey(legacyEncWithSession, {
            VAPID_ENCRYPTION_KEY: 'new-vapid-key-32-bytes-long!!!!!!!',
            SESSION_SECRET: 'old-session-secret-32-bytes-long!!',
        }),
        plainKey,
    );
    // Backwards-compatible legacy plaintext read
    assert.equal(decryptVapidPrivateKey(plainKey, {}), plainKey);
    // Tampered ciphertext rejected
    assert.throws(() =>
        decryptVapidPrivateKey(enc.slice(0, -4) + 'AAAA', {
            VAPID_ENCRYPTION_KEY: 'vapid-master-key-32-bytes-minimum!',
        }),
    );

    // Cross-user endpoint hijack rejected with 409 (when ON CONFLICT WHERE user_id = EXCLUDED.user_id returns 0 rows)
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
    const keys = {
        p256dh: ecdh.getPublicKey().toString('base64url'),
        auth: crypto.randomBytes(16).toString('base64url'),
    };
    await assert.rejects(
        () =>
            upsertPushSubscription(
                {
                    userId: 99,
                    endpoint: 'https://fcm.googleapis.com/fcm/send/owned-by-10',
                    keys,
                },
                {
                    ensureSchema: async () => {},
                    query: async () => ({ rows: [], rowCount: 0 }),
                },
            ),
        (err) =>
            err?.code === 'INVALID_PUSH_SUBSCRIPTION' &&
            err?.httpStatus === 409,
    );

    // flushReadyPushBatches SQL uses PUSH_BATCH_MAX_WAIT_SEC with OR created_at <= NOW() - ... AND respects AbortSignal
    let capturedClaimSql = '';
    let capturedClaimParams = null;
    const deletedQueueIds = [];
    const ac = new AbortController();
    const res = await flushReadyPushBatches({
        signal: ac.signal,
        ensureSchema: async () => {},
        getVapidConfig: async () => ({
            enabled: true,
            publicKey: 'pub',
            privateKey: 'priv',
            subject: 'mailto:a@example.com',
        }),
        getAppConfig: async () => ({
            appName: 'Gallery',
            appShortName: 'Gallery',
            language: 'en',
        }),
        getFoldersWithActiveJobs: async () => new Set(),
        getFoldersWithActiveUploadSessions: async () => new Set(),
        query: async (sql, params) => {
            if (sql.includes('WITH due AS')) {
                capturedClaimSql = sql;
                capturedClaimParams = params;
                return {
                    rows: [
                        {
                            id: 501,
                            folder_path: '2026/trip',
                            uploader_user_id: '10',
                            uploader_name: 'Alice',
                            photo_count: 1,
                            video_count: 0,
                            notify_family: false,
                            created_at: new Date().toISOString(),
                        },
                    ],
                };
            }
            if (sql.includes('FROM public.cards')) {
                return { rows: [{ path: '2026/trip', title: 'Trip' }] };
            }
            if (sql.includes('FROM public.push_subscriptions')) {
                return {
                    rows: [
                        {
                            id: 'sub-1',
                            user_id: '10',
                            endpoint: 'https://fcm.googleapis.com/fcm/send/a1',
                            p256dh: keys.p256dh,
                            auth: keys.auth,
                        },
                    ],
                };
            }
            if (sql.includes('DELETE FROM public.push_notifications_queue')) {
                deletedQueueIds.push(params[0]);
                return { rowCount: 1 };
            }
            return { rows: [] };
        },
        sendNotification: async () => {
            ac.abort();
            const err = new Error('Aborted');
            err.name = 'AbortError';
            throw err;
        },
    });
    assert.match(capturedClaimSql, /SET locked_until =/);
    assert.match(
        capturedClaimSql,
        /OR created_at <= NOW\(\) - make_interval\(secs => \$2\)/,
    );
    assert.equal(capturedClaimParams[1], PUSH_BATCH_MAX_WAIT_SEC);
    // Because sendNotification was aborted mid-delivery, queue row MUST NOT be deleted!
    assert.deepEqual(deletedQueueIds, []);
    assert.equal(res.batches, 0);

    // Concurrent upload during leased push delivery MUST NOT be lost:
    // conditional DELETE returns 0 rows -> UPDATE subtracts delivered counts & clears locked_until!
    const concurrentRow = {
        id: 777,
        folder_path: '2026/trip',
        uploader_user_id: '10',
        uploader_name: 'Alice',
        photo_count: 2,
        video_count: 1,
        notify_family: false,
        locked_until: null,
        created_at: new Date().toISOString(),
    };
    let deleteWhereCheckedCounts = false;
    let updateCalled = false;
    let updateResetsCreatedAt = false;
    const resConcurrent = await flushReadyPushBatches({
        ensureSchema: async () => {},
        getVapidConfig: async () => ({
            enabled: true,
            publicKey: 'pub',
            privateKey: 'priv',
            subject: 'mailto:a@example.com',
        }),
        getAppConfig: async () => ({
            appName: 'Gallery',
            appShortName: 'Gallery',
            language: 'en',
        }),
        getFoldersWithActiveJobs: async () => new Set(),
        getFoldersWithActiveUploadSessions: async () => new Set(),
        query: async (sql, params) => {
            if (sql.includes('WITH due AS')) {
                concurrentRow.locked_until = new Date(
                    Date.now() + 300_000,
                ).toISOString();
                return { rows: [{ ...concurrentRow }] };
            }
            if (sql.includes('FROM public.cards')) {
                return { rows: [{ path: '2026/trip', title: 'Trip' }] };
            }
            if (sql.includes('FROM public.push_subscriptions')) {
                return {
                    rows: [
                        {
                            id: 'sub-1',
                            user_id: '10',
                            endpoint: 'https://fcm.googleapis.com/fcm/send/a1',
                            p256dh: keys.p256dh,
                            auth: keys.auth,
                        },
                    ],
                };
            }
            if (sql.includes('DELETE FROM public.push_notifications_queue')) {
                deleteWhereCheckedCounts =
                    sql.includes('photo_count <= $2') &&
                    sql.includes('video_count <= $3');
                // Simulate concurrent upload that incremented photo_count from 2 -> 5
                if (
                    concurrentRow.photo_count <= params[1] &&
                    concurrentRow.video_count <= params[2]
                ) {
                    return { rowCount: 1 };
                }
                return { rowCount: 0 };
            }
            if (sql.includes('UPDATE public.push_notifications_queue')) {
                updateCalled = true;
                updateResetsCreatedAt = /created_at\s*=\s*NOW\(\)/i.test(sql);
                concurrentRow.photo_count = Math.max(
                    0,
                    concurrentRow.photo_count - params[1],
                );
                concurrentRow.video_count = Math.max(
                    0,
                    concurrentRow.video_count - params[2],
                );
                concurrentRow.locked_until = null;
                return { rowCount: 1 };
            }
            return { rows: [] };
        },
        sendNotification: async () => {
            // While push is in flight, 3 more photos arrive in the same album!
            concurrentRow.photo_count += 3;
            return { statusCode: 201 };
        },
    });
    assert.equal(resConcurrent.sent, 1);
    assert.equal(deleteWhereCheckedCounts, true);
    assert.equal(updateCalled, true);
    assert.equal(updateResetsCreatedAt, true);
    assert.equal(concurrentRow.photo_count, 3);
    assert.equal(concurrentRow.video_count, 0);
    assert.equal(concurrentRow.locked_until, null);
});

// --- H-4, M-7, L-1: users.js email/telegram uniqueness & admin.js strict int parsing ---

test('M-7 & L-1: users.js rejects duplicate normalized Gmail/telegramID (409) & admin.js rejects malformed non-integer IDs (400)', async () => {
    const origQuery = pool.query.bind(pool);
    pool.query = async (sql) => {
        if (sql.includes('SELECT id, email, telegramID FROM users')) {
            return {
                rows: [
                    {
                        id: 1,
                        email: ['john.doe@gmail.com'],
                        telegramid: '55555',
                    },
                ],
            };
        }
        return { rows: [], rowCount: 0 };
    };

    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        req.session = {
            user: {
                id: 1,
                username: 'boss',
                email: 'john.doe@gmail.com',
                role: 'admin',
            },
        };
        next();
    });
    app.use('/api/users', usersRoutes);
    app.use(
        '/api/admin',
        createAdminRouter({ query: async () => ({ rows: [] }) }),
    );

    try {
        await withTestServer(app, async (baseUrl) => {
            // Gmail dot/+tag duplicate rejected with 409
            const dupEmail = await fetch(`${baseUrl}/api/users`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    username: 'seconduser',
                    email: ['johndoe+gallery@gmail.com'],
                    telegramID: '99999',
                    role: 'user',
                }),
            });
            assert.equal(dupEmail.status, 409);

            // Duplicate telegramID rejected with 409
            const dupTg = await fetch(`${baseUrl}/api/users`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    username: 'thirduser',
                    email: ['unique@example.com'],
                    telegramID: '55555',
                    role: 'user',
                }),
            });
            assert.equal(dupTg.status, 409);

            // Admin revoke-sessions rejects '12abc' with 400 (strict integer validation)
            const badAdminId = await fetch(
                `${baseUrl}/api/admin/users/12abc/revoke-sessions`,
                { method: 'POST' },
            );
            assert.equal(badAdminId.status, 400);
        });
    } finally {
        delete pool.query;
        void origQuery;
    }
});

test('Role promotion does NOT bump session_version or delete sessions, while role demotion DOES bump session_version and delete sessions', async () => {
    assert.equal(Object.prototype.hasOwnProperty.call(pool, 'query'), false);

    const executedSql = [];
    const usersById = new Map([
        [
            2,
            {
                id: 2,
                username: 'anna',
                email: ['anna@example.com'],
                telegramid: '22222',
                role: 'user',
                is_active: true,
                created_at: '2026-01-01T00:00:00.000Z',
            },
        ],
        [
            3,
            {
                id: 3,
                username: 'otheradmin',
                email: ['otheradmin@example.com'],
                telegramid: '33333',
                role: 'admin',
                is_active: true,
                created_at: '2026-01-01T00:00:00.000Z',
            },
        ],
    ]);

    const runMockSql = (sql, params = []) => {
        const q = String(sql).replace(/\s+/g, ' ').trim();
        executedSql.push(q);
        if (
            q === 'BEGIN' ||
            q === 'COMMIT' ||
            q === 'ROLLBACK' ||
            q.startsWith('SELECT pg_advisory_xact_lock')
        ) {
            return { rows: [], rowCount: 0 };
        }
        if (q.startsWith('SELECT role, is_active FROM users WHERE id =')) {
            const u = usersById.get(Number(params[0]));
            return { rows: u ? [u] : [], rowCount: u ? 1 : 0 };
        }
        if (q.startsWith('SELECT count(*)::int AS cnt FROM users')) {
            return { rows: [{ cnt: 1 }], rowCount: 1 };
        }
        if (
            q.startsWith(
                'SELECT id, username, email, telegramID, role, is_active FROM users WHERE id =',
            )
        ) {
            const u = usersById.get(Number(params[0]));
            return { rows: u ? [u] : [], rowCount: u ? 1 : 0 };
        }
        if (q.startsWith('UPDATE users SET')) {
            const id = Number(params[params.length - 1]);
            const u = usersById.get(id);
            if (!u) {
                return { rows: [], rowCount: 0 };
            }
            u.role = params[0];
            return { rows: [{ ...u }], rowCount: 1 };
        }
        if (q.startsWith('DELETE FROM "session"')) {
            return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
    };

    const mockClient = {
        once() {},
        removeListener() {},
        query(sql, params = [], cb = undefined) {
            let actualParams = params;
            let callback = cb;
            if (typeof params === 'function') {
                callback = params;
                actualParams = [];
            }
            const res = runMockSql(sql, actualParams);
            if (typeof callback === 'function') {
                callback(null, res);
                return undefined;
            }
            return Promise.resolve(res);
        },
        release() {},
    };

    pool.connect = (cb) => {
        if (typeof cb === 'function') {
            cb(null, mockClient, () => {});
            return undefined;
        }
        return Promise.resolve(mockClient);
    };
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        req.session = {
            user: {
                id: 1,
                username: 'boss',
                email: 'boss@example.com',
                role: 'admin',
            },
        };
        next();
    });
    app.use('/api/users', usersRoutes);

    try {
        await withTestServer(app, async (baseUrl) => {
            // 1. Promotion user -> editor MUST NOT bump session_version or delete sessions
            executedSql.length = 0;
            const promoRes = await fetch(`${baseUrl}/api/users/2`, {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ role: 'editor' }),
            });
            assert.equal(promoRes.status, 200);
            const promoUpdate = executedSql.find((q) =>
                q.startsWith('UPDATE users SET'),
            );
            assert.ok(promoUpdate);
            assert.equal(promoUpdate.includes('session_version'), false);
            assert.equal(
                executedSql.some((q) => q.startsWith('DELETE FROM "session"')),
                false,
            );

            // 2. Demotion admin -> editor MUST bump session_version AND delete sessions
            executedSql.length = 0;
            const demoRes = await fetch(`${baseUrl}/api/users/3`, {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ role: 'editor' }),
            });
            assert.equal(demoRes.status, 200);
            const demoUpdate = executedSql.find((q) =>
                q.startsWith('UPDATE users SET'),
            );
            assert.ok(demoUpdate);
            assert.equal(demoUpdate.includes('session_version'), true);
            assert.equal(
                executedSql.some((q) => q.startsWith('DELETE FROM "session"')),
                true,
            );
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
        delete pool.connect;
    }
});

// --- Contract #5, #6, #7: redisClient, schema.js, db.js, server.js startup env fail-fast ---

test('Contracts #5, #6, #7: getRawRedisClient exported, schema.js/db.js/server.js security invariants & startup fail-fast', async () => {
    assert.equal(typeof getRawRedisClient, 'function');

    const backendRoot = process.cwd();
    const [schemaSrc, dbSrc, serverSrc, helloSrc, adminSrc] = await Promise.all(
        [
            fs.readFile(path.join(backendRoot, 'utils', 'schema.js'), 'utf8'),
            fs.readFile(path.join(backendRoot, 'db.js'), 'utf8'),
            fs.readFile(path.join(backendRoot, 'server.js'), 'utf8'),
            fs.readFile(path.join(backendRoot, 'routes', 'hello.js'), 'utf8'),
            fs.readFile(path.join(backendRoot, 'routes', 'admin.js'), 'utf8'),
        ],
    );

    for (const token of [
        'pg_advisory_lock',
        'session_version integer NOT NULL DEFAULT 1',
        'public.telegram_auth_used',
        'idx_telegram_auth_used_auth_date',
        'idx_session_user_id',
        'part1_validated boolean NOT NULL DEFAULT false',
        'lock_token text',
        'locked_until timestamptz',
        'created_by_user_id integer',
        'idx_audit_log_cat_out_user_created',
        'idx_audit_log_uploaded_meta',
    ]) {
        assert.ok(schemaSrc.includes(token), `schema.js missing: ${token}`);
    }

    assert.match(dbSrc, /connectionTimeoutMillis/);
    assert.match(dbSrc, /statement_timeout/);
    assert.match(dbSrc, /keepAlive:\s*true/);

    // /api/hello mounted before session(), zero logAction spam, loopback bypasses apiRateLimiter
    assert.ok(
        serverSrc.indexOf("app.use('/api', checkWork)") <
            serverSrc.indexOf('session({'),
    );
    assert.doesNotMatch(helloSrc, /logAction/);
    assert.match(serverSrc, /isLoopbackIp/);
    // httpServer.requestTimeout allows long uploads while middleware enforces 120s on non-upload routes
    assert.match(
        serverSrc,
        /httpServer\.requestTimeout\s*=\s*uploadRequestTimeoutMs/,
    );
    assert.match(serverSrc, /enforceDefaultRequestTimeout/);
    assert.match(serverSrc, /res\.once\('finish',\s*destroySocket\)/);
    assert.match(serverSrc, /REQUEST_TIMEOUT_SOCKET_GRACE_MS/);
    assert.match(serverSrc, /ttl:\s*SESSION_IDLE_TTL_SEC/);
    assert.match(serverSrc, /res\.headersSent/);
    assert.match(serverSrc, /unhandledRejection/);
    // admin.js guards uploaded JSONB cast with ^\d{1,9}$ and ::bigint
    assert.match(adminSrc, /\\d\{1,9\}\$/);
    assert.match(adminSrc, /::bigint/);

    // Subprocess check: server.js refuses placeholder SESSION_SECRET in production mode
    await assert.rejects(
        () =>
            execFileAsync(
                process.execPath,
                [path.join(backendRoot, 'server.js')],
                {
                    env: {
                        ...process.env,
                        NODE_ENV: 'production',
                        SESSION_SECRET: 'change_me_to_long_random_secret',
                        FRONTEND_URL: 'https://gallery.example.com',
                    },
                    timeout: 5000,
                },
            ),
        (err) =>
            err.code !== 0 &&
            /SESSION_SECRET must be a strong random string/i.test(
                `${err.stderr || ''}${err.message || ''}`,
            ),
    );

    // Subprocess check: server.js refuses invalid FRONTEND_URL in production mode
    await assert.rejects(
        () =>
            execFileAsync(
                process.execPath,
                [path.join(backendRoot, 'server.js')],
                {
                    env: {
                        ...process.env,
                        NODE_ENV: 'production',
                        SESSION_SECRET: 'a'.repeat(48),
                        FRONTEND_URL: 'not-a-valid-url',
                    },
                    timeout: 5000,
                },
            ),
        (err) =>
            err.code !== 0 &&
            /FRONTEND_URL must be a valid http\(s\) URL/i.test(
                `${err.stderr || ''}${err.message || ''}`,
            ),
    );
});

test('Review #34: GET /api/admin/stats excludes disabled and 0-session users from online and onlineUsers', async () => {
    const nowIso = new Date().toISOString();
    const oldIso = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    const app = express();
    app.use((req, _res, next) => {
        req.session = {
            user: {
                id: 1,
                username: 'admin',
                email: 'admin@example.com',
                role: 'admin',
            },
        };
        next();
    });
    app.use(
        '/api/admin',
        createAdminRouter({
            ensureSchema: async () => {},
            getPushDeviceSummaryByUser: async () => new Map(),
            query: async (sql) => {
                if (sql.includes('FROM users')) {
                    return {
                        rows: [
                            {
                                id: 1,
                                username: 'active_online',
                                role: 'admin',
                                is_active: true,
                                email: ['a@example.com'],
                                created_at: oldIso,
                                last_login_at: nowIso,
                                last_login_method: 'google',
                                last_seen_at: nowIso,
                            },
                            {
                                id: 2,
                                username: 'disabled_recent',
                                role: 'user',
                                is_active: false,
                                email: ['d@example.com'],
                                created_at: oldIso,
                                last_login_at: nowIso,
                                last_login_method: 'google',
                                last_seen_at: nowIso,
                            },
                            {
                                id: 3,
                                username: 'logged_out_recent',
                                role: 'editor',
                                is_active: true,
                                email: ['lo@example.com'],
                                created_at: oldIso,
                                last_login_at: nowIso,
                                last_login_method: 'yandex',
                                last_seen_at: nowIso,
                            },
                            {
                                id: 4,
                                username: 'active_stale',
                                role: 'user',
                                is_active: true,
                                email: ['s@example.com'],
                                created_at: oldIso,
                                last_login_at: oldIso,
                                last_login_method: 'telegram',
                                last_seen_at: oldIso,
                            },
                        ],
                    };
                }
                if (sql.includes('FROM "session"')) {
                    // User 1, 2, 4 have sessions; User 3 has 0 sessions
                    return {
                        rows: [
                            { user_id: '1', sessions: 2 },
                            { user_id: '2', sessions: 1 },
                            { user_id: '4', sessions: 1 },
                        ],
                    };
                }
                if (sql.includes('FROM public.cards')) {
                    return {
                        rows: [
                            {
                                folders: 3,
                                media: 10,
                                logins7d: 5,
                                failedlogins7d: 1,
                                uploads30d: 4,
                            },
                        ],
                    };
                }
                return { rows: [] };
            },
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/admin/stats`);
        assert.equal(res.status, 200);
        const body = await res.json();
        const byId = new Map(body.users.map((u) => [u.id, u]));
        assert.equal(byId.get(1).online, true);
        assert.equal(byId.get(2).online, false);
        assert.equal(byId.get(3).online, false);
        assert.equal(byId.get(4).online, false);
        assert.equal(body.totals.activeUsers, 3);
        assert.equal(body.totals.onlineUsers, 1);
    });
});

test('Review #33: logger.js gates Telegram alerts on TG_CHAT_ID/TG_NOTIFY_ENABLED and strips email/IP/path when TG_LOG_INCLUDE_PII is not true', () => {
    // 1. Gating: TG_BOT_TOKEN alone never enables Telegram alerts; TG_NOTIFY_ENABLED=false pauses them
    assert.equal(
        isTelegramNotifyEnabled({ TG_BOT_TOKEN: '123:abc', TG_CHAT_ID: '' }),
        false,
    );
    assert.equal(isTelegramNotifyEnabled({ TG_BOT_TOKEN: '123:abc' }), false);
    assert.equal(
        isTelegramNotifyEnabled({
            TG_BOT_TOKEN: '123:abc',
            TG_CHAT_ID: '-100123',
            TG_NOTIFY_ENABLED: 'false',
        }),
        false,
    );
    assert.equal(
        isTelegramNotifyEnabled({
            TG_BOT_TOKEN: '123:abc',
            TG_CHAT_ID: '-100123',
        }),
        true,
    );
    assert.equal(shouldIncludeTelegramPii({}), false);
    assert.equal(
        shouldIncludeTelegramPii({ TG_LOG_INCLUDE_PII: 'false' }),
        false,
    );
    assert.equal(
        shouldIncludeTelegramPii({ TG_LOG_INCLUDE_PII: 'true' }),
        true,
    );

    // 2. Default privacy mode (TG_LOG_INCLUDE_PII unset / false): strips raw email, IP, URL, and album path
    const sentDefault = [];
    const auditEntries = [];
    const fakeReq = {
        ip: '203.0.113.42',
        method: 'POST',
        originalUrl: '/api/gallery/upload?path=2026/family_secret',
        headers: { 'user-agent': 'Mozilla/5.0 Chrome/120' },
        socket: { remoteAddress: '203.0.113.42' },
        session: {
            user: {
                id: 7,
                username: 'elena',
                email: 'elena.private@example.com',
                role: 'editor',
                authType: 'google',
            },
        },
    };
    logAction(fakeReq, 'Загрузка файлов', '2/2 → 2026/family_secret', {
        notify: true,
        env: {
            TG_BOT_TOKEN: '123:abc',
            TG_CHAT_ID: '-100123',
            FRONTEND_URL: 'https://gallery.example.com',
        },
        telegramSend: (msg) => sentDefault.push(msg),
        auditLog: (entry) => auditEntries.push(entry),
    });
    assert.equal(sentDefault.length, 1);
    const defaultMsg = sentDefault[0];
    assert.ok(defaultMsg.includes('Загрузка файлов'));
    assert.ok(defaultMsg.includes('elena (editor)'));
    assert.ok(defaultMsg.includes('<b>Time:</b>'));
    assert.equal(defaultMsg.includes('elena.private@example.com'), false);
    assert.equal(defaultMsg.includes('203.0.113.42'), false);
    assert.equal(defaultMsg.includes('2026/family_secret'), false);
    assert.equal(defaultMsg.includes('/api/gallery/upload'), false);
    // DB audit_log still preserves full fields for Admin UI
    assert.equal(auditEntries.length, 1);
    assert.equal(auditEntries[0].email, 'elena.private@example.com');
    assert.equal(auditEntries[0].ip, '203.0.113.42');
    assert.ok(auditEntries[0].details.includes('2026/family_secret'));

    // 3. Even if an action string embeds an email, IP, or album path, redactPiiForTelegram strips it
    const strippedMsg = buildTelegramAlertMessage(
        {
            safeAction:
                'Login fail for bob@example.org from 198.51.100.7 on 2026/summer_trip',
            user: { username: 'bob@example.org', role: 'user' },
            timestamp: '28.12.2026, 12:34:56',
        },
        { TG_LOG_INCLUDE_PII: 'false' },
    );
    assert.equal(strippedMsg.includes('bob@example.org'), false);
    assert.equal(strippedMsg.includes('198.51.100.7'), false);
    assert.equal(strippedMsg.includes('2026/summer_trip'), false);
    assert.ok(strippedMsg.includes('12:34:56'));

    // 4. Opt-in verbose mode (TG_LOG_INCLUDE_PII=true) preserves detailed fields
    const sentVerbose = [];
    logAction(fakeReq, 'Загрузка файлов', '2/2 → 2026/family_secret', {
        notify: true,
        env: {
            TG_BOT_TOKEN: '123:abc',
            TG_CHAT_ID: '-100123',
            TG_LOG_INCLUDE_PII: 'true',
            FRONTEND_URL: 'https://gallery.example.com',
        },
        telegramSend: (msg) => sentVerbose.push(msg),
        auditLog: () => {},
    });
    assert.equal(sentVerbose.length, 1);
    assert.ok(sentVerbose[0].includes('elena.private@example.com'));
    assert.ok(sentVerbose[0].includes('203.0.113.42'));
    assert.ok(sentVerbose[0].includes('2026/family_secret'));

    // 5. Disabled via TG_NOTIFY_ENABLED=false sends zero Telegram messages
    const sentPaused = [];
    logAction(fakeReq, 'Загрузка файлов', '1/1 → 2026/trip', {
        notify: true,
        env: {
            TG_BOT_TOKEN: '123:abc',
            TG_CHAT_ID: '-100123',
            TG_NOTIFY_ENABLED: 'false',
        },
        telegramSend: (msg) => sentPaused.push(msg),
        auditLog: () => {},
    });
    assert.equal(sentPaused.length, 0);
});

test('Review #5, #6, #7, #8, #9, #29, #30, #33: static regression checks for Compose, .env.example, .gitignore, and gallery-deploy.sh', async () => {
    const repoRoot = path.resolve(process.cwd(), '..');
    const [composeYaml, envExample, gitignore, deploySh] = await Promise.all([
        fs.readFile(path.join(repoRoot, 'docker-compose.yaml'), 'utf8'),
        fs.readFile(path.join(repoRoot, '.env.example'), 'utf8'),
        fs.readFile(path.join(repoRoot, '.gitignore'), 'utf8'),
        fs.readFile(
            path.join(repoRoot, 'scripts', 'gallery-deploy.sh'),
            'utf8',
        ),
    ]);

    // #5 & #29: configurable Redis pids_limit, aligned S3_FORCE_PATH_STYLE default, 7 worker vars forwarded
    assert.match(composeYaml, /pids_limit:\s*\$\{REDIS_PIDS_LIMIT:-64\}/);
    assert.match(
        composeYaml,
        /S3_FORCE_PATH_STYLE=\$\{S3_FORCE_PATH_STYLE:-false\}/,
    );
    for (const varName of [
        'PG_CONNECTION_TIMEOUT_MS',
        'PG_STATEMENT_TIMEOUT_MS',
        'WORKER_SWEEPER_INITIAL_DELAY_MS',
        'GALLERY_REORDER_COPY_CONCURRENCY',
        'GALLERY_REORDER_VERIFY_CONCURRENCY',
        'GALLERY_REORDER_MAX_ATTEMPTS',
        'GALLERY_REORDER_RETRY_MS',
    ]) {
        assert.match(
            composeYaml,
            new RegExp(`${varName}=\\$\\{${varName}:-`),
            `docker-compose.yaml must forward ${varName} to photo-worker`,
        );
    }

    // #30: .gitignore allows /db/init/*.sql after *.sql
    const sqlIdx = gitignore.indexOf('*.sql');
    const initAllowIdx = gitignore.indexOf('!/db/init/*.sql');
    assert.ok(sqlIdx >= 0 && initAllowIdx > sqlIdx);

    // #33: TG_CHAT_ID commented out by default, TG_NOTIFY_ENABLED & TG_LOG_INCLUDE_PII documented
    assert.doesNotMatch(envExample, /^\s*TG_CHAT_ID=/m);
    assert.match(envExample, /^#\s*TG_CHAT_ID=/m);
    assert.match(envExample, /TG_NOTIFY_ENABLED/);
    assert.match(envExample, /TG_LOG_INCLUDE_PII/);

    // #6, #7, #8, #9: gallery-deploy.sh staging restore, swap/rollback, PIPESTATUS, flock, resolve_abs_path, jobs notice
    assert.match(deploySh, /resolve_abs_path/);
    assert.match(deploySh, /flock -x/);
    assert.match(deploySh, /\.backup\.lock/);
    assert.match(deploySh, /\.tmp-gallery-XXXXXX/);
    assert.match(deploySh, /mv -n --/);
    assert.match(deploySh, /SELECT count\(\*\) FROM public\.jobs/);
    assert.match(deploySh, /_restore_tmp/);
    assert.match(deploySh, /_prev_bak/);
    assert.match(deploySh, /PIPESTATUS/);
    assert.match(deploySh, /to_regclass\('public\.users'\)/);
    assert.match(deploySh, /to_regclass\('public\.cards'\)/);
});

after(async () => {
    await pool.end().catch(() => {});
});
