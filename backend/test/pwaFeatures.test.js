import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import sharp from 'sharp';
import pool from '../db.js';
import checkSession from '../utils/checkSession.js';
import { requireAdmin, requireEditorOrAdmin } from '../utils/requireRole.js';
import {
    UPLOAD_TOKEN_MAX_ACTIVE,
    UPLOAD_TOKEN_RE,
    UploadTokenLimitError,
    createUploadToken,
    generateUploadToken,
    hashUploadToken,
    isValidUploadToken,
    listActiveUploadTokensForUser,
    resolveActiveUploadToken,
    revokeAllUploadTokensForUser,
    revokeUploadToken,
    sanitizeUploadTokenLabel,
} from '../utils/uploadTokenStore.js';
import {
    PUSH_BATCH_CLAIM_LIMIT,
    PUSH_BATCH_MAX_RETRIES,
    PUSH_BATCH_MAX_RETRY_AGE_MS,
    PushSsrfError,
    buildPushNotificationPayload,
    buildTestPushPayload,
    buildUploaderCompletePayload,
    classifyPushPlatform,
    createDnsPinnedLookup,
    decryptVapidPrivateKey,
    deletePushSubscription,
    enqueueAlbumUploadNotification,
    flushReadyPushBatches,
    formatUploadNotificationBody,
    formatUploaderCompleteBody,
    getPushDeviceSummaryByUser,
    getVapidConfig,
    isPrivateOrReservedIp,
    resetVapidCacheForTests,
    resolveVapidSubject,
    sendPushViaSafeHttps,
    sendTestPushForUser,
    upsertPushSubscription,
    validatePushSubscription,
} from '../utils/pushService.js';
import {
    ALLOWED_LANGUAGES,
    APP_CONFIG_CACHE_TTL_MS,
    buildWebManifest,
    getAppConfig,
    getUiLanguage,
    invalidateAppConfigCache,
    setUiLanguage,
} from '../utils/appConfig.js';
import { createAppConfigRouter } from '../routes/appConfig.js';
import {
    buildRecentUpdates,
    getUnreadCountsForUser,
    markAlbumViewed,
} from '../utils/albumViewsStore.js';
import {
    logAction,
    redactSecrets,
    resolveLogOutcome,
    sanitizeOriginalUrl,
} from '../utils/logger.js';
import { saveDimensions } from '../utils/mediaDimensions.js';
import { createMobileUploadRouter } from '../routes/mobileUpload.js';
import { createPushRouter } from '../routes/push.js';
import { createGalleryRouter } from '../routes/gallery.js';
import galleryEditRoutes, {
    completeMultipartSession,
} from '../routes/galleryEdit.js';
import usersRoutes from '../routes/users.js';
import adminRoutes, { createAdminRouter } from '../routes/admin.js';
import { startPushBatchWorker } from '../workers/pushBatchWorker.js';
import { processVideoJob } from '../workers/videoJobProcessor.js';

function generateValidPushKeys() {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
    return {
        p256dh: ecdh.getPublicKey().toString('base64url'),
        auth: crypto.randomBytes(16).toString('base64url'),
    };
}

const VALID_PUSH_KEYS = generateValidPushKeys();
const VALID_P256DH = VALID_PUSH_KEYS.p256dh;
const VALID_AUTH = VALID_PUSH_KEYS.auth;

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

/**
 * Простая in-memory имитация таблиц public.upload_tokens и public.users для
 * проверки реальной SQL-логики uploadTokenStore без живого PostgreSQL.
 */
function createMockTokenDb(initialUsers = []) {
    const users = new Map(initialUsers.map((u) => [String(u.id), { ...u }]));
    const tokens = new Map(); // id -> row

    const query = async (sql, params = []) => {
        const q = String(sql).replace(/\s+/g, ' ').trim();

        if (
            q.startsWith(
                'SELECT count(*)::int AS cnt FROM public.upload_tokens',
            )
        ) {
            const [userId] = params;
            let cnt = 0;
            const now = Date.now();
            for (const row of tokens.values()) {
                const expired =
                    row.expires_at && Date.parse(row.expires_at) <= now;
                if (
                    row.user_id === String(userId) &&
                    row.revoked_at === null &&
                    !expired
                ) {
                    cnt += 1;
                }
            }
            return { rows: [{ cnt }], rowCount: 1 };
        }

        if (q.startsWith('INSERT INTO public.upload_tokens')) {
            const [id, userId, tokenHash, label, expiresAt] = params;
            const row = {
                id,
                user_id: String(userId),
                token_hash: tokenHash,
                label,
                created_at: new Date().toISOString(),
                last_used_at: null,
                expires_at: expiresAt || null,
                revoked_at: null,
            };
            tokens.set(id, row);
            return {
                rows: [
                    {
                        id: row.id,
                        label: row.label,
                        created_at: row.created_at,
                        last_used_at: row.last_used_at,
                        expires_at: row.expires_at,
                    },
                ],
                rowCount: 1,
            };
        }

        if (
            q.startsWith(
                'SELECT id, label, created_at, last_used_at, expires_at FROM public.upload_tokens',
            )
        ) {
            const [userId] = params;
            const now = Date.now();
            const rows = [];
            for (const row of tokens.values()) {
                const expired =
                    row.expires_at && Date.parse(row.expires_at) <= now;
                if (
                    row.user_id === String(userId) &&
                    row.revoked_at === null &&
                    !expired
                ) {
                    rows.push({
                        id: row.id,
                        label: row.label,
                        created_at: row.created_at,
                        last_used_at: row.last_used_at,
                        expires_at: row.expires_at,
                    });
                }
            }
            return { rows, rowCount: rows.length };
        }

        if (
            q.startsWith(
                'UPDATE public.upload_tokens SET revoked_at = NOW() WHERE id = $1 AND user_id = $2',
            )
        ) {
            const [id, userId] = params;
            const row = tokens.get(id);
            if (
                !row ||
                row.user_id !== String(userId) ||
                row.revoked_at !== null
            ) {
                return { rows: [], rowCount: 0 };
            }
            row.revoked_at = new Date().toISOString();
            return {
                rows: [
                    {
                        id: row.id,
                        user_id: row.user_id,
                        label: row.label,
                        revoked_at: row.revoked_at,
                    },
                ],
                rowCount: 1,
            };
        }

        if (
            q.startsWith(
                'UPDATE public.upload_tokens SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL',
            )
        ) {
            const [id] = params;
            const row = tokens.get(id);
            if (!row || row.revoked_at !== null) {
                return { rows: [], rowCount: 0 };
            }
            row.revoked_at = new Date().toISOString();
            return {
                rows: [
                    {
                        id: row.id,
                        user_id: row.user_id,
                        label: row.label,
                        revoked_at: row.revoked_at,
                    },
                ],
                rowCount: 1,
            };
        }

        if (
            q.startsWith(
                'UPDATE public.upload_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL',
            )
        ) {
            const [userId] = params;
            let count = 0;
            for (const row of tokens.values()) {
                if (row.user_id === String(userId) && row.revoked_at === null) {
                    row.revoked_at = new Date().toISOString();
                    count += 1;
                }
            }
            return { rows: [], rowCount: count };
        }

        if (
            q.includes('FROM public.upload_tokens t INNER JOIN public.users u')
        ) {
            const [tokenHash] = params;
            const now = Date.now();
            for (const row of tokens.values()) {
                if (row.token_hash !== tokenHash) {
                    continue;
                }
                if (row.revoked_at !== null) {
                    continue;
                }
                if (row.expires_at && Date.parse(row.expires_at) <= now) {
                    continue;
                }
                const user = users.get(row.user_id);
                if (!user) {
                    continue;
                }
                const role = String(user.role || '')
                    .trim()
                    .toLowerCase();
                if (
                    user.is_active !== true ||
                    (role !== 'editor' && role !== 'admin')
                ) {
                    continue;
                }
                return {
                    rows: [
                        {
                            token_id: row.id,
                            user_id: row.user_id,
                            label: row.label,
                            last_used_at: row.last_used_at,
                            live_user_id: user.id,
                            username: user.username,
                            email: user.email,
                            role: user.role,
                            is_active: user.is_active,
                        },
                    ],
                    rowCount: 1,
                };
            }
            return { rows: [], rowCount: 0 };
        }

        if (
            q.startsWith('UPDATE public.upload_tokens SET last_used_at = NOW()')
        ) {
            const [id] = params;
            const row = tokens.get(id);
            if (row) {
                row.last_used_at = new Date().toISOString();
                row._touchCount = (row._touchCount || 0) + 1;
            }
            return { rows: [], rowCount: row ? 1 : 0 };
        }

        throw new Error(`Unexpected SQL in mock token DB: ${q}`);
    };

    return { users, tokens, query };
}

// --- 1. Upload Tokens: SHA-256 hashing, limits, instant invalidation on demotion/deactivation ---

test('Upload tokens: SHA-256 hashing, label sanitization, max 5 limit, instant invalidation on demotion/deactivation', async () => {
    const db = createMockTokenDb([
        {
            id: 10,
            username: 'anna',
            email: ['anna@example.com'],
            role: 'editor',
            is_active: true,
        },
        {
            id: 20,
            username: 'boss',
            email: ['boss@example.com'],
            role: 'admin',
            is_active: true,
        },
    ]);
    const deps = {
        query: db.query,
        ensureSchema: async () => {},
        awaitTouch: true,
    };

    // Format and sanitization
    const sample = generateUploadToken();
    assert.match(sample, UPLOAD_TOKEN_RE);
    assert.equal(isValidUploadToken(sample), true);
    assert.equal(isValidUploadToken('pg_up_short'), false);
    assert.equal(isValidUploadToken('not_a_token_' + 'a'.repeat(40)), false);

    const dirtyLabel = '  iPhone\u0000\n\t16   Pro  ' + 'x'.repeat(80);
    const cleanLabel = sanitizeUploadTokenLabel(dirtyLabel);
    assert.ok(cleanLabel.length <= 60);
    assert.equal(/[\r\n\t\0]/.test(cleanLabel), false);
    assert.equal(sanitizeUploadTokenLabel('   '), 'iPhone Shortcuts');

    // Create token: only SHA-256 hash stored, never raw token; token_hash never returned
    const created = await createUploadToken(
        { userId: 10, label: 'iPhone Анны' },
        deps,
    );
    assert.match(created.token, UPLOAD_TOKEN_RE);
    assert.equal(created.item.label, 'iPhone Анны');
    assert.equal('tokenHash' in created.item, false);
    assert.equal('token_hash' in created.item, false);

    const storedRow = db.tokens.get(created.item.id);
    assert.equal(storedRow.token_hash, hashUploadToken(created.token));
    assert.notEqual(storedRow.token_hash, created.token);

    // List active tokens: never exposes token_hash
    const listed = await listActiveUploadTokensForUser(10, deps);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, created.item.id);
    assert.equal('token_hash' in listed[0], false);

    // Resolve active token for editor -> works and updates last_used_at (throttled >5m)
    const now = Date.now();
    const resolved1 = await resolveActiveUploadToken(created.token, {
        ...deps,
        now: () => now,
    });
    assert.equal(resolved1?.user?.id, 10);
    assert.equal(resolved1?.user?.role, 'editor');
    assert.equal(storedRow._touchCount, 1);

    // Second call 1 minute later should NOT touch DB again (5-min throttle)
    const resolved2 = await resolveActiveUploadToken(created.token, {
        ...deps,
        now: () => now + 60 * 1000,
    });
    assert.equal(resolved2?.user?.id, 10);
    assert.equal(storedRow._touchCount, 1);

    // Call 6 minutes later SHOULD touch DB
    const resolved3 = await resolveActiveUploadToken(created.token, {
        ...deps,
        now: () => now + 6 * 60 * 1000,
    });
    assert.equal(resolved3?.user?.id, 10);
    assert.equal(storedRow._touchCount, 2);

    // Instant invalidation when demoted to 'user'
    db.users.get('10').role = 'user';
    assert.equal(await resolveActiveUploadToken(created.token, deps), null);

    // Restore editor role, then deactivate user -> instant invalidation!
    db.users.get('10').role = 'editor';
    assert.ok(await resolveActiveUploadToken(created.token, deps));
    db.users.get('10').is_active = false;
    assert.equal(await resolveActiveUploadToken(created.token, deps), null);

    // Restore active editor and test max 5 active tokens limit
    db.users.get('10').is_active = true;
    for (let i = 2; i <= UPLOAD_TOKEN_MAX_ACTIVE; i += 1) {
        await createUploadToken({ userId: 10, label: `Device ${i}` }, deps);
    }
    await assert.rejects(
        () => createUploadToken({ userId: 10, label: 'Device 6' }, deps),
        (err) => err instanceof UploadTokenLimitError,
    );

    // Ownership enforcement: editor 99 cannot revoke editor 10's token, admin 20 can
    assert.equal(
        await revokeUploadToken(
            { id: created.item.id, requesterUserId: 99, isAdmin: false },
            deps,
        ),
        null,
    );
    const adminRevoked = await revokeUploadToken(
        { id: created.item.id, requesterUserId: 20, isAdmin: true },
        deps,
    );
    assert.equal(adminRevoked?.id, created.item.id);
    assert.equal(await resolveActiveUploadToken(created.token, deps), null);

    // Revoke all remaining tokens for user 10
    const revokedAll = await revokeAllUploadTokensForUser(10, deps);
    assert.equal(revokedAll, UPLOAD_TOKEN_MAX_ACTIVE - 1);
    assert.equal((await listActiveUploadTokensForUser(10, deps)).length, 0);
});

// --- 2. Strict Scope Isolation: upload tokens work ONLY on /api/mobile/*, rejected everywhere else ---

test('Upload token strict scope isolation: accepted on /api/mobile/*, rejected on /api/users, /api/admin, /api/gallery/*, /api/push/*', async () => {
    const db = createMockTokenDb([
        {
            id: 11,
            username: 'maria',
            email: ['maria@example.com'],
            role: 'editor',
            is_active: true,
        },
    ]);
    const tokenDeps = { query: db.query, ensureSchema: async () => {} };
    const { token } = await createUploadToken(
        { userId: 11, label: 'iPhone Maria' },
        tokenDeps,
    );

    const publishedJobs = [];
    const uploadedKeys = [];

    const app = express();
    app.use(
        '/api/mobile',
        createMobileUploadRouter({
            resolveActiveUploadToken: (raw) =>
                resolveActiveUploadToken(raw, tokenDeps),
            listCards: async () => [
                {
                    id: 1,
                    path: '2025/summer',
                    title: 'Лето',
                    year: 2025,
                    lastUploadAt: '2026-01-10T10:00:00.000Z',
                },
                {
                    id: 2,
                    path: '2026/adriatic',
                    title: 'Адриатика',
                    year: 2026,
                    lastUploadAt: '2026-06-15T12:00:00.000Z',
                },
            ],
            uploadDeps: {
                getCardByPath: async (folder) =>
                    folder === '2026/adriatic'
                        ? { path: folder, title: 'Адриатика' }
                        : null,
                uploadToS3: async (_buf, key) => {
                    uploadedKeys.push(key);
                    return { ETag: '"e1"' };
                },
                uploadFileToS3: async (_filePath, key) => {
                    uploadedKeys.push(key);
                    return { ETag: '"e2"' };
                },
                deleteFromS3: async () => {},
                setJobProgress: async () => {},
                publishPhotoJob: async (job) => {
                    publishedJobs.push(job);
                },
            },
        }),
    );

    // Everything after /api/mobile uses session + checkSession (just like server.js)
    app.use(express.json());
    app.use('/api/users', checkSession(), requireAdmin, usersRoutes);
    app.use('/api/admin', checkSession(), requireAdmin, adminRoutes);
    app.use('/api/push', checkSession(), createPushRouter());
    app.use('/api/gallery', checkSession(), createGalleryRouter());
    app.use(
        '/api/gallery',
        checkSession(),
        requireEditorOrAdmin,
        galleryEditRoutes,
    );

    const tinyJpeg = await sharp({
        create: {
            width: 8,
            height: 8,
            channels: 3,
            background: { r: 20, g: 120, b: 180 },
        },
    })
        .jpeg()
        .toBuffer();

    await withTestServer(app, async (baseUrl) => {
        const authHeader = { Authorization: `Bearer ${token}` };

        // 1. Accepted on GET /api/mobile/albums with private headers & defaultAlbum = most recent upload
        const albumsRes = await fetch(`${baseUrl}/api/mobile/albums`, {
            headers: authHeader,
        });
        assert.equal(albumsRes.status, 200);
        assert.equal(albumsRes.headers.get('cache-control'), 'no-store');
        assert.equal(
            albumsRes.headers.get('x-robots-tag'),
            'noindex, nofollow, noarchive',
        );
        assert.equal(albumsRes.headers.get('referrer-policy'), 'no-referrer');
        const albumsJson = await albumsRes.json();
        assert.equal(albumsJson.status, 'success');
        assert.equal(albumsJson.defaultAlbum, '2026/adriatic');
        assert.equal(albumsJson.albums.length, 2);
        assert.deepEqual(Object.keys(albumsJson.albums[0]).sort(), [
            'path',
            'title',
            'year',
        ]);

        // 2. Query-string token MUST be rejected with 401 (never in logs/Referer)
        const queryTokenRes = await fetch(
            `${baseUrl}/api/mobile/albums?token=${encodeURIComponent(token)}`,
            { headers: authHeader },
        );
        assert.equal(queryTokenRes.status, 401);

        // 3. Unknown subpaths inside /api/mobile return terminal 404
        const unknownMobile = await fetch(`${baseUrl}/api/mobile/delete`, {
            method: 'DELETE',
            headers: authHeader,
        });
        assert.equal(unknownMobile.status, 404);

        // 4. POST /api/mobile/upload accepts 'file' field and forwards uploader + notify='false'
        const form = new FormData();
        form.append('path', '2026/adriatic');
        form.append('notify', 'false');
        form.append(
            'file',
            new Blob([tinyJpeg], { type: 'image/jpeg' }),
            'iphone.jpg',
        );
        const uploadRes = await fetch(`${baseUrl}/api/mobile/upload`, {
            method: 'POST',
            headers: authHeader,
            body: form,
        });
        assert.equal(uploadRes.status, 200);
        assert.equal(publishedJobs.length, 1);
        assert.equal(publishedJobs[0].folderPath, '2026/adriatic');
        assert.equal(publishedJobs[0].notifyFamily, false);
        assert.equal(publishedJobs[0].uploaderUserId, '11');
        assert.equal(publishedJobs[0].uploaderName, 'maria');

        // 5. POST /api/mobile/upload rejects non-existent album with 404 (never creates ghost cards)
        const ghostForm = new FormData();
        ghostForm.append('path', '2026/typoalbum');
        ghostForm.append(
            'file',
            new Blob([tinyJpeg], { type: 'image/jpeg' }),
            'iphone.jpg',
        );
        const ghostRes = await fetch(`${baseUrl}/api/mobile/upload`, {
            method: 'POST',
            headers: authHeader,
            body: ghostForm,
        });
        assert.equal(ghostRes.status, 404);

        // 6. STRICT SCOPE ISOLATION: upload token MUST fail (401) on ALL non-mobile routes!
        for (const target of [
            { method: 'GET', path: '/api/users/' },
            { method: 'GET', path: '/api/admin/stats' },
            { method: 'GET', path: '/api/gallery/cards' },
            { method: 'GET', path: '/api/gallery/cards-admin' },
            { method: 'GET', path: '/api/gallery/upload-tokens' },
            { method: 'POST', path: '/api/gallery/upload' },
            { method: 'GET', path: '/api/gallery/shares?path=2026/adriatic' },
            { method: 'GET', path: '/api/push/config' },
            { method: 'POST', path: '/api/push/test' },
        ]) {
            const res = await fetch(`${baseUrl}${target.path}`, {
                method: target.method,
                headers: {
                    ...authHeader,
                    Accept: 'application/json',
                },
            });
            assert.equal(
                res.status,
                401,
                `Expected 401 for ${target.method} ${target.path} with upload token, got ${res.status}`,
            );
        }

        // 7. Instant revocation when user is demoted to 'user'
        db.users.get('11').role = 'user';
        const afterDemote = await fetch(`${baseUrl}/api/mobile/albums`, {
            headers: authHeader,
        });
        assert.equal(afterDemote.status, 401);
    });
});

// --- 3. Logger redaction & missing User-Agent guard (Audit #4 & #5) ---

test('Logger redactSecrets/sanitizeOriginalUrl scrub prefix_pg_up_...- tokens and logAction survives missing User-Agent', () => {
    const fakeToken = `pg_up_${'A'.repeat(42)}-`;
    assert.equal(
        redactSecrets(`Authorization: Bearer ${fakeToken}`).includes('pg_up_'),
        false,
    );
    assert.equal(
        redactSecrets(`{"authorization":"Bearer ${fakeToken}"}`).includes(
            'pg_up_',
        ),
        false,
    );
    // Audit #5: trailing hyphen and leading underscore MUST be 100% redacted
    assert.equal(redactSecrets(`tok=${fakeToken}`), 'tok=[REDACTED]');
    assert.equal(redactSecrets(`prefix_${fakeToken}`), 'prefix_[REDACTED]');
    assert.equal(
        sanitizeOriginalUrl(
            `/api/mobile/upload?upload_token=${fakeToken}&other=prefix_${fakeToken}`,
        ).includes('pg_up_'),
        false,
    );
    assert.equal(
        sanitizeOriginalUrl(`/api/mobile/${fakeToken}`).includes('pg_up_'),
        false,
    );

    // Audit #4: missing User-Agent header MUST NOT crash logAction()
    assert.doesNotThrow(() => {
        logAction(
            {
                ip: '127.0.0.1',
                headers: {},
                socket: { remoteAddress: '127.0.0.1' },
                method: 'POST',
                originalUrl: '/api/mobile/upload',
                mobileAuth: {
                    user: {
                        id: 11,
                        username: 'maria',
                        email: 'maria@example.com',
                        authType: 'upload_token',
                    },
                },
            },
            'Uploaded new file',
            '1001',
            { notify: false },
        );
    });
});

// --- 4. Web Push SSRF protection, DNS pinning, transport safety, auto-VAPID & batch coalescing ---

test('Web Push validatePushSubscription blocks Docker FQDNs, arbitrary hosts, trailing dots, and invalid P-256 curve keys (Audit #1, #6, #7)', () => {
    const validSub = {
        endpoint:
            'https://fcm.googleapis.com/fcm/send/c_example-endpoint_123456',
        keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
    };
    assert.equal(validatePushSubscription(validSub).ok, true);
    assert.equal(
        validatePushSubscription({
            endpoint: 'https://web.push.apple.com/QSomePushToken12345',
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
        }).ok,
        true,
    );
    assert.equal(
        validatePushSubscription({
            endpoint:
                'https://updates.push.services.mozilla.com/wpush/v2/gAAAAAB',
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
        }).ok,
        true,
    );
    assert.equal(
        validatePushSubscription({
            endpoint: 'https://wns2-bl2p.notify.windows.com/w/?token=abc',
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
        }).ok,
        true,
    );

    // Custom PUSH_ALLOWED_HOSTS env extends allowlist safely
    assert.equal(
        validatePushSubscription(
            {
                endpoint: 'https://relay.push.myfamily.org/send/123',
                keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
            },
            { env: { PUSH_ALLOWED_HOSTS: '.push.myfamily.org' } },
        ).ok,
        true,
    );

    const maliciousEndpoints = [
        'http://fcm.googleapis.com/fcm/send/abc', // plain HTTP
        'https://fcm.googleapis.com./fcm/send/abc', // trailing dot (Audit #7)
        'https://evilfcm.googleapis.com/fcm/send/abc', // prefix spoofing
        'https://caddy.gallery-net/push', // Docker Compose FQDN (Audit #1)
        'https://backend.gallery-net/push',
        'https://postgres.gallery-net/push',
        'https://redis.gallery-net/push',
        'https://127.0.0.1.nip.io/push', // DNS rebinding / wildcard IP domain
        'https://169.254.169.254.sslip.io/push',
        'https://localtest.me/push',
        'https://evil.attacker.com/push', // arbitrary host outside allowlist
        'https://localhost/push',
        'https://foo.localhost/push',
        'https://127.0.0.1/push',
        'https://127.0.0.1:443/push',
        'https://169.254.169.254/latest/meta-data/',
        'https://10.0.0.1/push',
        'https://172.16.0.1/push',
        'https://172.31.255.254/push',
        'https://192.168.1.1/push',
        'https://0.0.0.0/push',
        'https://[::1]/push',
        'https://[fc00::1]/push',
        'https://[fe80::1]/push',
        'https://2130706433/push', // decimal 127.0.0.1
        'https://0x7f000001/push', // hex 127.0.0.1
        'https://redis/push', // single-label internal docker service
        'https://postgres.internal/push',
        'https://printer.local/push',
        'https://user:pass@fcm.googleapis.com/fcm/send/abc', // URL creds
        'https://fcm.googleapis.com:8443/fcm/send/abc', // non-443 port
        `https://fcm.googleapis.com/${'a'.repeat(2100)}`, // >2048 chars
        'javascript:alert(1)',
    ];

    for (const endpoint of maliciousEndpoints) {
        const res = validatePushSubscription({
            endpoint,
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
        });
        assert.equal(
            res.ok,
            false,
            `Expected SSRF/invalid endpoint to be rejected: ${endpoint}`,
        );
    }

    // Audit #1: extended IPv4 & IPv6 reserved ranges in isPrivateOrReservedIp
    for (const badIp of [
        '127.0.0.1',
        '10.0.0.1',
        '172.16.0.1',
        '192.168.0.1',
        '169.254.169.254',
        '100.64.0.1',
        '192.0.0.1',
        '198.18.0.1',
        '198.19.255.254',
        '::1',
        '::',
        'fc00::1',
        'fd12::1',
        'fe80::1',
        'ff02::1',
        '64:ff9b::127.0.0.1',
        '64:ff9b::7f00:1',
        '0:0:0:0:0:ffff:7f00:1',
        '::ffff:169.254.169.254',
    ]) {
        assert.equal(
            isPrivateOrReservedIp(badIp),
            true,
            `Expected ${badIp} to be classified private/reserved`,
        );
    }
    assert.equal(isPrivateOrReservedIp('142.250.74.142'), false);
    assert.equal(isPrivateOrReservedIp('2607:f8b0:4005:80b::200e'), false);

    // Audit #6: invalid P-256 curve points & wrong byte-length keys rejected
    assert.equal(
        validatePushSubscription({
            endpoint: validSub.endpoint,
            keys: { p256dh: 'B'.repeat(87), auth: VALID_AUTH },
        }).ok,
        false,
    );
    assert.equal(
        validatePushSubscription({
            endpoint: validSub.endpoint,
            keys: { p256dh: 'A'.repeat(60), auth: VALID_AUTH },
        }).ok,
        false,
    );
    assert.equal(
        validatePushSubscription({
            endpoint: validSub.endpoint,
            keys: {
                p256dh: Buffer.concat([
                    Buffer.from([0x04]),
                    Buffer.alloc(64, 0),
                ]).toString('base64url'),
                auth: VALID_AUTH,
            },
        }).ok,
        false,
    );
    assert.equal(
        validatePushSubscription({
            endpoint: validSub.endpoint,
            keys: {
                p256dh: VALID_P256DH,
                auth: crypto.randomBytes(12).toString('base64url'),
            },
        }).ok,
        false,
    );
    assert.equal(
        validatePushSubscription({
            endpoint: validSub.endpoint,
            keys: { p256dh: VALID_P256DH, auth: 'bad+slash/key==' },
        }).ok,
        false,
    );
});

test('Web Push DNS-pinned lookup & safe HTTPS transport block DNS-rebinding SSRF, slow-drip tarpits, and oversized bodies (Audit #1 & #2)', async () => {
    // 1. DNS-pinned lookup rejects private/loopback/IPv6-mapped DNS answers even for allowlisted host
    const poisonedLookup = createDnsPinnedLookup({
        baseLookup: (_host, _opts, cb) =>
            cb(null, [
                { address: '142.250.74.142', family: 4 },
                { address: '0:0:0:0:0:ffff:7f00:1', family: 6 },
            ]),
    });
    await assert.rejects(
        () =>
            new Promise((resolve, reject) => {
                poisonedLookup('fcm.googleapis.com', {}, (err, addr) =>
                    err ? reject(err) : resolve(addr),
                );
            }),
        (err) => err instanceof PushSsrfError,
    );

    const cleanLookup = createDnsPinnedLookup({
        baseLookup: (_host, _opts, cb) =>
            cb(null, [{ address: '142.250.74.142', family: 4 }]),
    });
    const resolvedAddr = await new Promise((resolve, reject) => {
        cleanLookup('fcm.googleapis.com', {}, (err, addr) =>
            err ? reject(err) : resolve(addr),
        );
    });
    assert.equal(resolvedAddr, '142.250.74.142');

    const testVapid = await getVapidConfig({
        query: async () => ({ rows: [] }),
        ensureSchema: async () => {},
        env: { SERVER_NAME: 'gallery.family.org', WEB_PUSH_ENABLED: 'true' },
    });
    const testSub = {
        endpoint: 'https://fcm.googleapis.com/fcm/send/safe-transport-test',
        keys: generateValidPushKeys(),
    };

    // 2. Slow-drip tarpit (1 byte every 15ms) hits hard wall-clock timeout (Audit #2)
    let tarpitTimer = null;
    const tarpitRequestFn = (_opts, onResponse) => {
        const req = new EventEmitter();
        req.destroyed = false;
        req.write = () => {};
        req.end = () => {
            const res = new EventEmitter();
            res.statusCode = 201;
            res.headers = {};
            res.destroy = () => {
                if (tarpitTimer) {
                    clearInterval(tarpitTimer);
                    tarpitTimer = null;
                }
            };
            onResponse(res);
            tarpitTimer = setInterval(() => {
                res.emit('data', Buffer.from('x'));
            }, 15);
            tarpitTimer.unref?.();
        };
        req.destroy = (err) => {
            req.destroyed = true;
            if (tarpitTimer) {
                clearInterval(tarpitTimer);
                tarpitTimer = null;
            }
            if (err) {
                req.emit('error', err);
            }
        };
        return req;
    };

    await assert.rejects(
        () =>
            sendPushViaSafeHttps(testSub, JSON.stringify({ title: 'Hi' }), {
                vapidDetails: testVapid,
                timeoutMs: 60,
                requestFn: tarpitRequestFn,
            }),
        (err) => err?.code === 'PUSH_TIMEOUT',
    );
    if (tarpitTimer) {
        clearInterval(tarpitTimer);
    }

    // 3. Oversized response body (>16KB cap) destroys stream immediately (zero OOM)
    let resDestroyed = false;
    let reqDestroyed = false;
    const giantBodyRequestFn = (_opts, onResponse) => {
        const req = new EventEmitter();
        req.destroyed = false;
        req.write = () => {};
        req.end = () => {
            const res = new EventEmitter();
            res.statusCode = 201;
            res.headers = {};
            res.destroy = () => {
                resDestroyed = true;
            };
            onResponse(res);
            res.emit('data', Buffer.alloc(64 * 1024, 0x61));
        };
        req.destroy = () => {
            reqDestroyed = true;
            req.destroyed = true;
        };
        return req;
    };

    const cappedRes = await sendPushViaSafeHttps(
        testSub,
        JSON.stringify({ title: 'Hi' }),
        {
            vapidDetails: testVapid,
            maxResponseBytes: 1024,
            requestFn: giantBodyRequestFn,
        },
    );
    assert.equal(cappedRes.truncated, true);
    assert.equal(cappedRes.body.length, 1024);
    assert.equal(resDestroyed, true);
    assert.equal(reqDestroyed, true);
});

test('Web Push auto-generates & persists VAPID keys idempotently and coalesces mixed batch into 1 push excluding uploader', async () => {
    resetVapidCacheForTests();
    const settings = new Map();
    const queue = new Map(); // `${folder_path}::${uploader_user_id}` -> row
    const subscriptions = new Map(); // id -> row
    const users = new Map([
        ['10', { id: 10, username: 'Анна', is_active: true }],
        ['11', { id: 11, username: 'Иван', is_active: true }],
        ['12', { id: 12, username: 'Ольга', is_active: true }],
        ['13', { id: 13, username: 'Отключённый', is_active: false }],
    ]);
    const cards = new Map([['2026/adriatic', { title: 'Адриатика' }]]);
    const activeUploadSessions = new Set();
    let seqId = 1;

    const mockQuery = async (sql, params = []) => {
        const q = String(sql).replace(/\s+/g, ' ').trim();

        if (
            q.startsWith(
                'SELECT DISTINCT folder_path FROM public.upload_sessions',
            )
        ) {
            const rows = Array.from(activeUploadSessions).map(
                (folder_path) => ({
                    folder_path,
                }),
            );
            return { rows, rowCount: rows.length };
        }

        if (q.startsWith('SELECT key, value FROM public.app_settings')) {
            const keys = params[0] || [];
            const rows = [];
            for (const k of keys) {
                if (settings.has(k)) {
                    rows.push({ key: k, value: settings.get(k) });
                }
            }
            return { rows, rowCount: rows.length };
        }

        if (q.startsWith('INSERT INTO public.app_settings')) {
            const [k1, v1, k2, v2] = params;
            if (!settings.has(k1)) {
                settings.set(k1, v1);
            }
            if (!settings.has(k2)) {
                settings.set(k2, v2);
            }
            return { rows: [], rowCount: 2 };
        }

        if (q.startsWith('INSERT INTO public.push_subscriptions')) {
            const [id, userId, endpoint, p256dh, auth, userAgent] = params;
            for (const existing of subscriptions.values()) {
                if (existing.endpoint === endpoint) {
                    existing.user_id = String(userId);
                    existing.p256dh = p256dh;
                    existing.auth = auth;
                    existing.user_agent = userAgent;
                    return {
                        rows: [{ id: existing.id, endpoint }],
                        rowCount: 1,
                    };
                }
            }
            const row = {
                id,
                user_id: String(userId),
                endpoint,
                p256dh,
                auth,
                user_agent: userAgent,
                updated_at: new Date().toISOString(),
            };
            subscriptions.set(id, row);
            return { rows: [{ id, endpoint }], rowCount: 1 };
        }

        if (
            q.startsWith(
                'DELETE FROM public.push_subscriptions WHERE user_id = $1 AND id NOT IN',
            )
        ) {
            return { rows: [], rowCount: 0 };
        }

        if (q.startsWith('INSERT INTO public.push_notifications_queue')) {
            const [
                folderPath,
                uploaderId,
                uploaderName,
                photoInc,
                videoInc,
                notifyFamily = true,
                familyPhotoInc = notifyFamily ? photoInc : 0,
                familyVideoInc = notifyFamily ? videoInc : 0,
            ] = params;
            const key = `${folderPath}::${uploaderId}`;
            const existing = queue.get(key);
            if (existing) {
                existing.uploader_name = uploaderName;
                existing.photo_count += photoInc;
                existing.video_count += videoInc;
                existing.family_photo_count += familyPhotoInc;
                existing.family_video_count += familyVideoInc;
                existing.notify_family =
                    existing.notify_family || Boolean(notifyFamily);
                existing.ready_at = new Date(Date.now() - 1000).toISOString();
            } else {
                queue.set(key, {
                    id: seqId++,
                    folder_path: folderPath,
                    uploader_user_id: String(uploaderId),
                    uploader_name: uploaderName,
                    photo_count: photoInc,
                    video_count: videoInc,
                    family_photo_count: familyPhotoInc,
                    family_video_count: familyVideoInc,
                    notify_family: notifyFamily !== false,
                    retry_count: 0,
                    lease_token: null,
                    ready_at: new Date(Date.now() - 1000).toISOString(),
                    created_at: new Date().toISOString(),
                });
            }
            return { rows: [], rowCount: 1 };
        }

        if (q.startsWith('WITH due AS')) {
            const [busyFolders, maxWaitSec = 180, , leaseToken = null] = params;
            const busySet = new Set(busyFolders || []);
            const claimed = [];
            const nowMs = Date.now();
            for (const row of queue.values()) {
                if (claimed.length >= PUSH_BATCH_CLAIM_LIMIT) {
                    break;
                }
                if (row.locked_until && Date.parse(row.locked_until) > nowMs) {
                    continue;
                }
                const ageMs = nowMs - Date.parse(row.created_at);
                if (busySet.has(row.folder_path) && ageMs < maxWaitSec * 1000) {
                    continue;
                }
                row.locked_until = new Date(nowMs + 300_000).toISOString();
                row.lease_token = leaseToken;
                claimed.push({ ...row });
            }
            return { rows: claimed, rowCount: claimed.length };
        }

        if (
            q.startsWith(
                'DELETE FROM public.push_notifications_queue WHERE id = $1',
            )
        ) {
            const [targetId, , , leaseToken] = params;
            for (const [key, row] of queue.entries()) {
                if (
                    row.id === targetId &&
                    (!leaseToken || row.lease_token === leaseToken)
                ) {
                    queue.delete(key);
                    return { rows: [], rowCount: 1 };
                }
            }
            return { rows: [], rowCount: 0 };
        }

        if (q.startsWith('SELECT path, title FROM public.cards')) {
            const paths = params[0] || [];
            const rows = paths
                .filter((p) => cards.has(p))
                .map((p) => ({ path: p, title: cards.get(p).title }));
            return { rows, rowCount: rows.length };
        }

        if (
            q.includes(
                'FROM public.push_subscriptions ps INNER JOIN public.users u',
            )
        ) {
            const uploaderFilter = q.includes(
                'WHERE ps.user_id = ANY($1::text[])',
            )
                ? new Set((params[0] || []).map(String))
                : null;
            const rows = [];
            for (const sub of subscriptions.values()) {
                const user = users.get(sub.user_id);
                if (!user || user.is_active !== true) {
                    continue;
                }
                if (uploaderFilter && !uploaderFilter.has(sub.user_id)) {
                    continue;
                }
                rows.push({ ...sub });
            }
            return { rows, rowCount: rows.length };
        }

        if (
            q.startsWith('DELETE FROM public.push_subscriptions WHERE id = $1')
        ) {
            const deleted = subscriptions.delete(params[0]) ? 1 : 0;
            return { rows: [], rowCount: deleted };
        }

        throw new Error(`Unexpected SQL in mock push DB: ${q}`);
    };

    const deps = {
        query: mockQuery,
        ensureSchema: async () => {},
        env: { SERVER_NAME: 'gallery.family.org', WEB_PUSH_ENABLED: 'true' },
    };

    // 1. Auto-VAPID generated once and reused identically
    const vapid1 = await getVapidConfig(deps);
    const vapid2 = await getVapidConfig(deps);
    assert.equal(vapid1.enabled, true);
    assert.ok(vapid1.publicKey && vapid1.privateKey);
    assert.equal(vapid1.publicKey, vapid2.publicKey);
    assert.equal(vapid1.privateKey, vapid2.privateKey);
    assert.equal(vapid1.subject, 'mailto:noreply@gallery.family.org');

    // Disabled when WEB_PUSH_ENABLED=false
    const disabled = await getVapidConfig({
        ...deps,
        env: { WEB_PUSH_ENABLED: 'false' },
    });
    assert.equal(disabled.enabled, false);

    // 2. Register subscriptions: uploader (10), recipient (11 - active), recipient (12 - expired 410), inactive user (13)
    await upsertPushSubscription(
        {
            userId: 10,
            endpoint: 'https://fcm.googleapis.com/fcm/send/uploader-10',
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
        },
        deps,
    );
    await upsertPushSubscription(
        {
            userId: 11,
            endpoint: 'https://fcm.googleapis.com/fcm/send/recipient-11',
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
        },
        deps,
    );
    const expiredSub = await upsertPushSubscription(
        {
            userId: 12,
            endpoint: 'https://fcm.googleapis.com/fcm/send/expired-12',
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
        },
        deps,
    );
    await upsertPushSubscription(
        {
            userId: 13,
            endpoint: 'https://fcm.googleapis.com/fcm/send/inactive-13',
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
        },
        deps,
    );

    // 3. Enqueue 6 photos + 2 videos from user 10 -> coalesced into 1 row!
    for (let i = 0; i < 6; i += 1) {
        await enqueueAlbumUploadNotification(
            {
                folderPath: '2026/adriatic',
                uploaderUserId: '10',
                uploaderName: 'Анна',
                kind: 'photo',
            },
            deps,
        );
    }
    for (let i = 0; i < 2; i += 1) {
        await enqueueAlbumUploadNotification(
            {
                folderPath: '2026/adriatic',
                uploaderUserId: '10',
                uploaderName: 'Анна',
                kind: 'video',
            },
            deps,
        );
    }
    assert.equal(queue.size, 1);

    // 4a. While upload jobs are still active for 2026/adriatic, flush SKIPS fresh batch!
    const delivered = [];
    const sendNotification = async (sub, payloadJson) => {
        if (sub.endpoint.includes('expired-12')) {
            const err = new Error('Gone');
            err.statusCode = 410;
            throw err;
        }
        delivered.push({
            endpoint: sub.endpoint,
            payload: JSON.parse(payloadJson),
        });
    };

    const skippedRes = await flushReadyPushBatches({
        ...deps,
        getFoldersWithActiveJobs: async () => new Set(['2026/adriatic']),
        sendNotification,
    });
    assert.equal(skippedRes.batches, 0);
    assert.equal(queue.size, 1);

    // 4b. Audit #3: While a chunked video multipart upload_session is still active
    //     for 2026/adriatic (even with 0 active jobs!), flush STILL defers so mixed batches coalesce!
    activeUploadSessions.add('2026/adriatic');
    const deferredBySession = await flushReadyPushBatches({
        ...deps,
        getFoldersWithActiveJobs: async () => new Set(),
        sendNotification,
    });
    assert.equal(deferredBySession.batches, 0);
    assert.equal(queue.size, 1);
    activeUploadSessions.clear();

    // 5. Once upload jobs & multipart sessions finish, flush delivers:
    //    - 1 coalesced family push per active non-uploader recipient (recipient-11)
    //    - 1 coalesced completion push to the active uploader (uploader-10)
    //    - NEVER delivers to inactive users (inactive-13), auto-prunes expired (410)
    const flushedRes = await flushReadyPushBatches({
        ...deps,
        getFoldersWithActiveJobs: async () => new Set(),
        sendNotification,
        appName: 'Семейная галерея',
    });
    assert.equal(flushedRes.batches, 1);
    assert.equal(flushedRes.sent, 2);
    assert.equal(flushedRes.expired, 1);
    assert.equal(delivered.length, 2);
    const familyDelivery = delivered.find((d) =>
        d.endpoint.includes('recipient-11'),
    );
    const uploaderDelivery = delivered.find((d) =>
        d.endpoint.includes('uploader-10'),
    );
    assert.ok(familyDelivery, 'Expected family recipient delivery');
    assert.ok(uploaderDelivery, 'Expected uploader completion delivery');
    assert.equal(uploaderDelivery.payload.tag, 'upload-done:2026/adriatic');
    assert.equal(
        uploaderDelivery.payload.body,
        'Готово! 2 видео и 6 фото загружены в «Адриатика»',
    );
    // Inactive user (13) NEVER receives any notification
    assert.equal(
        delivered.some((d) => d.endpoint.includes('inactive-13')),
        false,
    );
    // Expired 410 subscription was automatically deleted
    assert.equal(subscriptions.has(expiredSub.id), false);

    // Audit #6: deterministic invalid-key errors & PushSsrfError are also auto-pruned
    const badKeySub = await upsertPushSubscription(
        {
            userId: 12,
            endpoint: 'https://fcm.googleapis.com/fcm/send/bad-key-12',
            keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
        },
        deps,
    );
    await enqueueAlbumUploadNotification(
        {
            folderPath: '2026/adriatic',
            uploaderUserId: '10',
            uploaderName: 'Анна',
            kind: 'photo',
        },
        deps,
    );
    const pruneRes = await flushReadyPushBatches({
        ...deps,
        getFoldersWithActiveJobs: async () => new Set(),
        sendNotification: async (sub) => {
            if (sub.endpoint.includes('bad-key-12')) {
                const err = new Error(
                    'Public key is not valid for specified curve',
                );
                err.code = 'ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY';
                throw err;
            }
        },
    });
    assert.equal(pruneRes.expired, 1);
    assert.equal(subscriptions.has(badKeySub.id), false);

    // Payload formatting & zero private URLs/filenames
    const payload = familyDelivery.payload;
    assert.equal(payload.title, 'Семейная галерея');
    assert.equal(
        payload.body,
        'Анна добавил(а) 2 видео и 6 фото в «Адриатика»',
    );
    assert.equal(payload.url, '/2026/adriatic');
    assert.equal(payload.tag, 'album-upload:2026/adriatic');
    const serialized = JSON.stringify(payload);
    assert.equal(
        /https?:\/\/|preview\/|original_photo\/|\.webp|\.mp4/i.test(serialized),
        false,
    );

    // Verify all 3 body formatting variants
    assert.equal(
        formatUploadNotificationBody({
            uploaderName: 'Егор',
            photoCount: 8,
            videoCount: 0,
            albumTitle: 'Адриатика',
        }),
        'Егор добавил(а) 8 фото в «Адриатика»',
    );
    assert.equal(
        formatUploadNotificationBody({
            uploaderName: 'Егор',
            photoCount: 0,
            videoCount: 3,
            albumTitle: 'Адриатика',
        }),
        'Егор добавил(а) 3 видео в «Адриатика»',
    );
    assert.equal(
        buildPushNotificationPayload({
            folderPath: '2026/trip',
            albumTitle: 'Поездка',
            uploaderName: 'Анна',
            photoCount: 1,
            videoCount: 0,
            appName: '',
        }).url,
        '/2026/trip',
    );
});

test('HTTP /api/push routes enforce Cache-Control: no-store, SSRF validation, and per-user unsubscribe', async () => {
    const saved = new Map(); // userId -> Set(endpoint)

    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        req.session = {
            user: {
                id: Number(req.headers['x-test-uid'] || 42),
                username: 'tester',
                email: 'tester@example.com',
                role: 'user',
            },
        };
        next();
    });
    app.use(
        '/api/push',
        createPushRouter({
            getVapidConfig: async () => ({
                enabled: true,
                publicKey: 'BTestPublicKey12345',
                privateKey: 'priv',
                subject: 'mailto:noreply@example.com',
            }),
            listPushEndpointsForUser: async (uid) =>
                Array.from(saved.get(String(uid)) || []),
            upsertPushSubscription: async ({ userId, endpoint }) => {
                const key = String(userId);
                if (!saved.has(key)) {
                    saved.set(key, new Set());
                }
                saved.get(key).add(endpoint);
                return { id: crypto.randomUUID(), endpoint };
            },
            deletePushSubscription: async ({ userId, endpoint, all }) => {
                const set = saved.get(String(userId));
                if (!set) {
                    return 0;
                }
                if (all) {
                    const n = set.size;
                    set.clear();
                    return n;
                }
                return set.delete(endpoint) ? 1 : 0;
            },
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        // SSRF endpoint rejected with 400
        const ssrfRes = await fetch(`${baseUrl}/api/push/subscribe`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                endpoint: 'https://169.254.169.254/latest/meta-data/',
                keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
            }),
        });
        assert.equal(ssrfRes.status, 400);
        assert.equal(ssrfRes.headers.get('cache-control'), 'no-store');

        // Valid subscription saved (201)
        const endpoint = 'https://fcm.googleapis.com/fcm/send/device-42';
        const subRes = await fetch(`${baseUrl}/api/push/subscribe`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                endpoint,
                keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
            }),
        });
        assert.equal(subRes.status, 201);

        // Config returns only current user's endpoints
        const cfg42 = await (
            await fetch(`${baseUrl}/api/push/config`, {
                headers: { 'x-test-uid': '42' },
            })
        ).json();
        assert.equal(cfg42.enabled, true);
        assert.equal(cfg42.publicKey, 'BTestPublicKey12345');
        assert.deepEqual(cfg42.subscribedEndpoints, [endpoint]);

        const cfg99 = await (
            await fetch(`${baseUrl}/api/push/config`, {
                headers: { 'x-test-uid': '99' },
            })
        ).json();
        assert.deepEqual(cfg99.subscribedEndpoints, []);

        // User 99 cannot delete user 42's endpoint
        const delOther = await (
            await fetch(`${baseUrl}/api/push/subscribe`, {
                method: 'DELETE',
                headers: {
                    'content-type': 'application/json',
                    'x-test-uid': '99',
                },
                body: JSON.stringify({ endpoint }),
            })
        ).json();
        assert.equal(delOther.removed, 0);

        // User 42 deletes own endpoint (even with uppercase/explicit :443 normalization, Audit #7)
        const delOwn = await (
            await fetch(`${baseUrl}/api/push/subscribe`, {
                method: 'DELETE',
                headers: {
                    'content-type': 'application/json',
                    'x-test-uid': '42',
                },
                body: JSON.stringify({
                    endpoint:
                        'https://FCM.GOOGLEAPIS.COM:443/fcm/send/device-42',
                }),
            })
        ).json();
        assert.equal(delOwn.removed, 1);

        // Smoke-check deletePushSubscription helper directly
        let calledAllSql = '';
        await deletePushSubscription(
            { userId: 42, all: true },
            {
                ensureSchema: async () => {},
                query: async (sql) => {
                    calledAllSql = sql;
                    return { rowCount: 2 };
                },
            },
        );
        assert.match(
            calledAllSql,
            /DELETE FROM public\.push_subscriptions WHERE user_id = \$1/,
        );
    });
});

// --- 5. Album Unread Badges (+N новых) & Недавно добавлено ---

test('Album unread badges: legacy epoch rows ignored, recent uploads counted, real open clears badge, prefetch=1 does NOT clear', async () => {
    const views = new Map(); // `${userId}::${folderPath}` -> ms
    const userCreatedAtMs = Date.now() - 60 * 24 * 60 * 60 * 1000; // 60 days ago
    const mediaRows = [
        // Legacy pre-migration item (1970-01-01) -> MUST NOT count as new!
        {
            preview_key: 'preview/2024/legacy/1.webp',
            folder_path: '2024/legacy',
            created_at: new Date(0).toISOString(),
        },
        // Active recent items in 2026/adriatic (2 items)
        {
            preview_key: 'preview/2026/adriatic/10.webp',
            folder_path: '2026/adriatic',
            created_at: new Date(Date.now() - 10_000).toISOString(),
        },
        {
            preview_key: 'preview/2026/adriatic/11.webp',
            folder_path: '2026/adriatic',
            created_at: new Date(Date.now() - 5_000).toISOString(),
        },
        // Soft-deleted recent item -> MUST NOT count!
        {
            preview_key:
                'preview/2026/adriatic/delete_12__deleteCreated_20260601.webp',
            folder_path: '2026/adriatic',
            created_at: new Date(Date.now() - 2_000).toISOString(),
        },
        // Another recent album
        {
            preview_key: 'preview/2026/mountains/1.webp',
            folder_path: '2026/mountains',
            created_at: new Date(Date.now() - 1_000).toISOString(),
        },
    ];

    const albumDbQuery = async (sql, params = []) => {
        const q = String(sql).replace(/\s+/g, ' ').trim();
        if (q.startsWith('INSERT INTO public.user_album_views')) {
            const [uid, folder] = params;
            views.set(`${uid}::${folder}`, Date.now() + 1000);
            return { rows: [], rowCount: 1 };
        }
        if (q.startsWith('WITH user_baseline AS')) {
            const [uid, folders] = params;
            const folderSet = new Set(folders || []);
            const fourteenDaysAgo = Date.now() - 14 * 24 * 60 * 60 * 1000;
            const counts = new Map();
            for (const row of mediaRows) {
                if (!folderSet.has(row.folder_path)) {
                    continue;
                }
                if (row.preview_key.includes('/delete_')) {
                    continue;
                }
                const viewedAt = views.get(`${uid}::${row.folder_path}`);
                const cutoff =
                    viewedAt !== undefined
                        ? viewedAt
                        : Math.max(userCreatedAtMs, fourteenDaysAgo);
                if (Date.parse(row.created_at) > cutoff) {
                    counts.set(
                        row.folder_path,
                        (counts.get(row.folder_path) || 0) + 1,
                    );
                }
            }
            const rows = Array.from(counts.entries()).map(
                ([folder_path, new_count]) => ({ folder_path, new_count }),
            );
            return { rows, rowCount: rows.length };
        }
        throw new Error(`Unexpected SQL in mock album views DB: ${q}`);
    };

    const viewDeps = { query: albumDbQuery, ensureSchema: async () => {} };

    const markedLog = [];
    const cardsData = [
        {
            id: 1,
            path: '2024/legacy',
            year: 2024,
            title: 'Архив',
            imageCount: 500,
            videoCount: 0,
            sortOrder: 1,
            previewKey: 'preview/2024/legacy/1.webp',
            previewEtag: 'e-leg',
            lastUploadAt: null,
        },
        {
            id: 2,
            path: '2026/adriatic',
            year: 2026,
            title: 'Адриатика',
            imageCount: 12,
            videoCount: 2,
            sortOrder: 2,
            previewKey: 'preview/2026/adriatic/10.webp',
            previewEtag: 'e-adr',
            lastUploadAt: '2026-06-15T10:00:00.000Z',
        },
        {
            id: 3,
            path: '2026/mountains',
            year: 2026,
            title: 'Горы',
            imageCount: 5,
            videoCount: 0,
            sortOrder: 3,
            previewKey: 'preview/2026/mountains/1.webp',
            previewEtag: 'e-mnt',
            lastUploadAt: '2026-06-16T10:00:00.000Z',
        },
    ];

    const app = express();
    app.use((req, res, next) => {
        req.session = {
            user: {
                id: 77,
                username: 'family_viewer',
                email: 'viewer@example.com',
                role: 'user',
            },
        };
        next();
    });
    app.use(
        '/api/gallery',
        createGalleryRouter({
            listCards: async () => cardsData,
            getUnreadCountsForUser: (uid, paths) =>
                getUnreadCountsForUser(uid, paths, viewDeps),
            markAlbumViewed: async (uid, folder) => {
                markedLog.push({ uid, folder });
                return markAlbumViewed(uid, folder, viewDeps);
            },
            lookupActiveCard: async (folder) =>
                cardsData.find((c) => c.path === folder) || null,
            getFolderPreviews: async (folder) => [
                { key: `preview/${folder}/10.webp`, etag: 'e10', size: 100 },
            ],
            getMediaMetadataForPreviews: async () => new Map(),
            getStableSignedUrl: async (key) => `https://s3.example.com/${key}`,
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        // 1. Initial GET /api/gallery/cards -> legacy=0, adriatic=2, mountains=1, recentUpdates sorted desc
        const initial = await (
            await fetch(`${baseUrl}/api/gallery/cards`)
        ).json();
        const byPath = new Map(initial.cards.map((c) => [c.path, c]));
        assert.equal(byPath.get('2024/legacy').newCount, 0);
        assert.equal(byPath.get('2026/adriatic').newCount, 2);
        assert.equal(byPath.get('2026/mountains').newCount, 1);
        assert.equal(initial.recentUpdates.length, 2);
        assert.equal(initial.recentUpdates[0].path, '2026/mountains');
        assert.equal(initial.recentUpdates[1].path, '2026/adriatic');

        // 2. Hover prefetch (?prefetch=1 and x-prefetch: 1) MUST NOT mark album viewed
        await fetch(
            `${baseUrl}/api/gallery/previews?prefix=2026/adriatic/&prefetch=1`,
        );
        await fetch(`${baseUrl}/api/gallery/previews?prefix=2026/adriatic/`, {
            headers: { 'x-prefetch': '1' },
        });
        assert.equal(markedLog.length, 0);

        const afterPrefetch = await (
            await fetch(`${baseUrl}/api/gallery/cards`)
        ).json();
        assert.equal(
            afterPrefetch.cards.find((c) => c.path === '2026/adriatic')
                .newCount,
            2,
        );

        // 3. Pagination (offset > 0) MUST NOT mark album viewed
        await fetch(
            `${baseUrl}/api/gallery/previews?prefix=2026/adriatic/&offset=50`,
        );
        assert.equal(markedLog.length, 0);

        // 4. Real open (offset=0, no prefetch) immediately clears badge!
        const openedRes = await fetch(
            `${baseUrl}/api/gallery/previews?prefix=2026/adriatic/&offset=0`,
        );
        assert.equal(openedRes.status, 200);
        const openedJson = await openedRes.json();
        assert.equal(openedJson.items[0].etag, 'e10');
        assert.equal(markedLog.length, 1);
        assert.deepEqual(markedLog[0], { uid: 77, folder: '2026/adriatic' });

        const afterOpen = await (
            await fetch(`${baseUrl}/api/gallery/cards`)
        ).json();
        assert.equal(
            afterOpen.cards.find((c) => c.path === '2026/adriatic').newCount,
            0,
        );
        assert.equal(afterOpen.recentUpdates.length, 1);
        assert.equal(afterOpen.recentUpdates[0].path, '2026/mountains');
    });

    // buildRecentUpdates caps cleanly at 3 items
    const capped = buildRecentUpdates(
        [1, 2, 3, 4, 5].map((n) => ({
            path: `2026/a${n}`,
            title: `A${n}`,
            year: 2026,
            newCount: n,
            lastUploadAt: `2026-06-0${n}T00:00:00.000Z`,
        })),
        3,
    );
    assert.equal(capped.length, 3);
    assert.equal(capped[0].path, '2026/a5');
});

// --- 6. Worker & Multipart Plumbing + Push Batch Worker Lifecycle + Config Hygiene ---

test('Multipart complete & videoJobProcessor propagate notifyFamily/uploader and touch last_upload_at', async () => {
    // 1. completeMultipartSession forwards notifyFamily + uploader info
    const published = [];
    const sessionRow = {
        id: '11111111-1111-4111-8111-111111111111',
        user_id: '55',
        folder_path: '2026/adriatic',
        base_name: 'video_1001',
        bare_name: '1001',
        orig_ext: '.mp4',
        source_key: 'original_video/2026/adriatic/1001.mp4',
        original_video_key: 'original_video/2026/adriatic/1001.mp4',
        cover_source_key: null,
        status_key: 'processing/2026/adriatic/video_1001.json',
        s3_upload_id: 's3-up-1',
        gallery_uid: 'uid-1',
        file_size: 1024,
        part_size: 1024,
        total_parts: 1,
        uploaded_parts: { 1: 'etag-1' },
        status: 'active',
        notify_family: false,
    };

    const completeRes = await completeMultipartSession({
        uploadId: sessionRow.id,
        userId: 55,
        uploaderName: 'Егор',
        deps: {
            ensureSchema: async () => {},
            query: async (sql) => {
                if (sql.includes("SET status = 'completing'")) {
                    return { rows: [{ ...sessionRow, status: 'completing' }] };
                }
                return { rows: [], rowCount: 1 };
            },
            completeMultipartUpload: async () => {},
            uploadToS3: async () => {},
            setJobProgress: async () => {},
            publishPhotoJob: async (job) => {
                published.push(job);
            },
        },
    });
    assert.equal(completeRes.ok, true);
    assert.equal(published.length, 1);
    assert.equal(published[0].notifyFamily, false);
    assert.equal(published[0].uploaderUserId, '55');
    assert.equal(published[0].uploaderName, 'Егор');

    // 2. processVideoJob calls syncCardByPath(..., { touchLastUpload: true }) and enqueues push ONLY when notifyFamily !== false
    const syncCalls = [];
    const pushEnqueued = [];
    const tinyPng = await sharp({
        create: {
            width: 16,
            height: 16,
            channels: 3,
            background: { r: 10, g: 20, b: 30 },
        },
    })
        .png()
        .toBuffer();

    const makeVideoDeps = () => ({
        headObjectMeta: async () => ({ exists: true, size: 1024, uid: 'u1' }),
        checkTmpDiskSpace: async () => ({ ok: true, freeBytes: 1e10 }),
        downloadS3ToFile: async (_key, dest) => {
            await fs.writeFile(dest, Buffer.alloc(1024, 1));
            return { size: 1024 };
        },
        probeAndValidateVideo: async () => ({
            duration: 5,
            displayWidth: 1280,
            displayHeight: 720,
            rotation: 0,
            rotationSource: 'none',
            hasLocationMetadata: false,
            nonAvStreamCount: 0,
            containerFamily: 'isobmff',
            formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
            videoCodec: 'h264',
            audioCodec: 'aac',
            videoBitrate: 2_000_000,
            pixFmt: 'yuv420p',
        }),
        extractVideoCoverFrame: async (_in, out) => {
            await fs.writeFile(out, tinyPng);
        },
        remuxWebVideoRendition: async (_in, out) => {
            await fs.writeFile(out, Buffer.alloc(512, 2));
        },
        transcodeVideoRendition: async (_in, out) => {
            await fs.writeFile(out, Buffer.alloc(512, 2));
        },
        uploadFileToS3Multipart: async () => ({ ETag: '"mp4"' }),
        uploadToS3: async () => ({ ETag: '"cover-etag"' }),
        setJobProgress: async () => {},
        saveDimensions: async () => {},
        syncCardByPath: async (folder, previewKey, opts) => {
            syncCalls.push({ folder, previewKey, opts });
        },
        enqueueAlbumUploadNotification: async (payload) => {
            pushEnqueued.push(payload);
        },
        touchJobLock: async () => {},
    });

    // notifyFamily: true -> enqueues 1 video push with notifyFamily: true
    await processVideoJob(
        {
            folderPath: '2026/adriatic',
            baseName: 'video_1001',
            bareName: '1001',
            origExt: '.mp4',
            sourceKey: 'original_video/2026/adriatic/1001.mp4',
            originalVideoKey: 'original_video/2026/adriatic/1001.mp4',
            statusKey: 'processing/2026/adriatic/video_1001.json',
            notifyFamily: true,
            uploaderUserId: '55',
            uploaderName: 'Егор',
        },
        { deps: makeVideoDeps() },
    );
    assert.equal(syncCalls.length, 1);
    assert.equal(syncCalls[0].opts?.touchLastUpload, true);
    assert.equal(pushEnqueued.length, 1);
    assert.equal(pushEnqueued[0].kind, 'video');
    assert.equal(pushEnqueued[0].notifyFamily, true);

    // notifyFamily: false -> STILL enqueues with notifyFamily: false (for uploader completion push only)
    await processVideoJob(
        {
            folderPath: '2026/adriatic',
            baseName: 'video_1002',
            bareName: '1002',
            origExt: '.mp4',
            sourceKey: 'original_video/2026/adriatic/1002.mp4',
            originalVideoKey: 'original_video/2026/adriatic/1002.mp4',
            statusKey: 'processing/2026/adriatic/video_1002.json',
            notifyFamily: false,
            uploaderUserId: '55',
            uploaderName: 'Егор',
        },
        { deps: makeVideoDeps() },
    );
    assert.equal(pushEnqueued.length, 2);
    assert.equal(pushEnqueued[1].kind, 'video');
    assert.equal(pushEnqueued[1].notifyFamily, false);

    // 3. Push batch worker runs and stops cleanly
    let flushTicks = 0;
    const stopWorker = startPushBatchWorker({
        intervalMs: 10,
        flushReadyPushBatches: async () => {
            flushTicks += 1;
            return {
                enabled: true,
                batches: 0,
                sent: 0,
                expired: 0,
                failed: 0,
            };
        },
    });
    await new Promise((resolve) => setTimeout(resolve, 35));
    await stopWorker();
    assert.ok(flushTicks >= 1);
});

test('Schema, Caddyfile, server.js, worker.js, users.js, and .env.example enforce PWA security & SW hygiene', async () => {
    const repoRoot = path.resolve(process.cwd(), '..');
    const [
        initSql,
        schemaJs,
        caddyfile,
        caddyDockerfile,
        composeYaml,
        serverJs,
        workerJs,
        photoProcessorJs,
        usersJs,
        adminJs,
        albumViewsJs,
        reconcileJs,
        envExample,
    ] = await Promise.all([
        fs.readFile(
            path.join(repoRoot, 'db', 'init', '01-create-tables.sql'),
            'utf8',
        ),
        fs.readFile(
            path.join(repoRoot, 'backend', 'utils', 'schema.js'),
            'utf8',
        ),
        fs.readFile(path.join(repoRoot, 'caddy', 'Caddyfile'), 'utf8'),
        fs.readFile(path.join(repoRoot, 'caddy', 'Dockerfile'), 'utf8'),
        fs.readFile(path.join(repoRoot, 'docker-compose.yaml'), 'utf8'),
        fs.readFile(path.join(repoRoot, 'backend', 'server.js'), 'utf8'),
        fs.readFile(path.join(repoRoot, 'backend', 'worker.js'), 'utf8'),
        fs.readFile(
            path.join(repoRoot, 'backend', 'workers', 'photoJobProcessor.js'),
            'utf8',
        ),
        fs.readFile(
            path.join(repoRoot, 'backend', 'routes', 'users.js'),
            'utf8',
        ),
        fs.readFile(
            path.join(repoRoot, 'backend', 'routes', 'admin.js'),
            'utf8',
        ),
        fs.readFile(
            path.join(repoRoot, 'backend', 'utils', 'albumViewsStore.js'),
            'utf8',
        ),
        fs.readFile(
            path.join(
                repoRoot,
                'backend',
                'workers',
                'galleryReconcileJobProcessor.js',
            ),
            'utf8',
        ),
        fs.readFile(path.join(repoRoot, '.env.example'), 'utf8'),
    ]);

    for (const table of [
        'public.app_settings',
        'public.upload_tokens',
        'public.push_subscriptions',
        'public.push_notifications_queue',
        'public.user_album_views',
    ]) {
        assert.ok(
            initSql.includes(table),
            `Missing ${table} in 01-create-tables.sql`,
        );
        assert.ok(schemaJs.includes(table), `Missing ${table} in schema.js`);
    }
    assert.match(initSql, /notify_family boolean NOT NULL DEFAULT true/);
    assert.match(initSql, /family_photo_count integer NOT NULL DEFAULT 0/);
    assert.match(initSql, /family_video_count integer NOT NULL DEFAULT 0/);
    assert.match(initSql, /retry_count integer NOT NULL DEFAULT 0/);
    assert.match(initSql, /lease_token text/);
    assert.match(
        schemaJs,
        /ALTER TABLE public\.push_notifications_queue ADD COLUMN IF NOT EXISTS notify_family boolean NOT NULL DEFAULT true/,
    );
    assert.match(
        schemaJs,
        /ALTER TABLE public\.push_notifications_queue ADD COLUMN IF NOT EXISTS family_photo_count integer NOT NULL DEFAULT 0/,
    );
    assert.match(
        schemaJs,
        /ALTER TABLE public\.push_notifications_queue ADD COLUMN IF NOT EXISTS family_video_count integer NOT NULL DEFAULT 0/,
    );
    assert.match(
        schemaJs,
        /ALTER TABLE public\.push_notifications_queue ADD COLUMN IF NOT EXISTS retry_count integer NOT NULL DEFAULT 0/,
    );
    assert.match(
        schemaJs,
        /ALTER TABLE public\.push_notifications_queue ADD COLUMN IF NOT EXISTS lease_token text/,
    );
    assert.match(schemaJs, /last_upload_at/);
    assert.match(schemaJs, /idx_media_metadata_folder_created/);

    // Caddyfile SW no-store hygiene, dynamic /manifest.webmanifest proxy, CSP worker-src, SVG icons & mobile/push limits
    assert.match(caddyfile, /@sw path \/sw\.js\b/);
    assert.match(caddyfile, /handle \/manifest\.webmanifest\s*\{/);
    assert.match(
        caddyfile,
        /handle \/manifest\.webmanifest\s*\{[\s\S]*?Cache-Control "no-cache, no-store, must-revalidate"[\s\S]*?X-Robots-Tag "noindex, nofollow, noarchive"[\s\S]*?reverse_proxy backend:3000/,
    );
    assert.match(caddyfile, /worker-src 'self'/);
    assert.doesNotMatch(caddyfile, /@mobileUpload\b/);
    assert.match(
        caddyfile,
        /handle \/api\/mobile\/upload\s*\{[\s\S]*?CADDY_MAX_UPLOAD_BODY_SIZE:650MB[\s\S]*?reverse_proxy backend:3000/,
    );
    assert.match(
        caddyfile,
        /handle \/api\/mobile\/upload\/\s*\{[\s\S]*?CADDY_MAX_UPLOAD_BODY_SIZE:650MB[\s\S]*?reverse_proxy backend:3000/,
    );
    assert.ok(
        caddyfile.indexOf('handle /api/mobile/upload {') <
            caddyfile.indexOf('handle /api/mobile/* {'),
    );
    assert.ok(
        caddyfile.indexOf('handle /api/mobile/upload/ {') <
            caddyfile.indexOf('handle /api/mobile/* {'),
    );
    assert.match(caddyfile, /\/icon-\*\.svg/);
    assert.match(caddyfile, /handle \/api\/mobile\/\*/);
    assert.match(caddyfile, /handle \/api\/push\/\*/);

    // docker-compose.yaml & caddy/Dockerfile pass APP_NAME -> VITE_NAME / VITE_APP_NAME backwards-compatibly
    assert.match(composeYaml, /VITE_NAME:\s*\$\{APP_NAME:-\$\{VITE_NAME:-\}\}/);
    assert.match(
        composeYaml,
        /VITE_APP_NAME:\s*\$\{APP_NAME:-\$\{VITE_NAME:-\}\}/,
    );
    // Infra regression guards: disk-backed backend-tmp:/tmp (no backend RAM tmpfs), Caddy GOMEMLIMIT,
    // configurable pids_limit, safe HSTS default without forced includeSubDomains, optional APP_INIT_USERNAME
    assert.match(composeYaml, /^\s+backend-tmp:\s*$/m);
    assert.match(composeYaml, /-\s+backend-tmp:\/tmp\b/);
    assert.doesNotMatch(composeYaml, /BACKEND_TMPFS_SIZE/);
    assert.match(composeYaml, /GOMEMLIMIT=\$\{CADDY_GOMEMLIMIT:-72MiB\}/);
    assert.match(composeYaml, /pids_limit:\s*\$\{CONTAINER_PIDS_LIMIT:-256\}/);
    assert.match(
        composeYaml,
        /HSTS_HEADER=\$\{HSTS_HEADER:-max-age=31536000\}/,
    );
    assert.match(
        caddyfile,
        /Strict-Transport-Security "\{\$HSTS_HEADER:max-age=31536000\}"/,
    );
    assert.match(composeYaml, /APP_INIT_USERNAME=\$\{APP_INIT_USERNAME:-\}/);
    assert.match(
        composeYaml,
        /GALLERY_ALLOW_LEGACY_GENERIC_DELETE_MARKER=\$\{GALLERY_ALLOW_LEGACY_GENERIC_DELETE_MARKER:-\}/,
    );
    assert.match(envExample, /YANDEX_ALLOWED_DOMAINS/);
    assert.match(caddyDockerfile, /ARG VITE_APP_NAME=/);
    assert.match(caddyDockerfile, /ARG VITE_APP_SHORT_NAME=/);
    assert.match(
        caddyDockerfile,
        /VITE_APP_NAME=\$\{VITE_APP_NAME:-\$VITE_NAME\}/,
    );

    // server.js mounts appConfigRoutes & /manifest.webmanifest rate limiter + /api/mobile BEFORE session()
    const mobileMountIdx = serverJs.indexOf("'/api/mobile'");
    const manifestLimitIdx = serverJs.indexOf("'/manifest.webmanifest'");
    const appConfigMountIdx = serverJs.indexOf('app.use(appConfigRoutes)');
    const sessionMountIdx = serverJs.indexOf('session({');
    const pushMountIdx = serverJs.indexOf("'/api/push'");
    assert.ok(mobileMountIdx > 0 && mobileMountIdx < sessionMountIdx);
    assert.ok(manifestLimitIdx > 0 && manifestLimitIdx < appConfigMountIdx);
    assert.ok(appConfigMountIdx > 0 && appConfigMountIdx < sessionMountIdx);
    assert.ok(pushMountIdx > sessionMountIdx);

    // photoJobProcessor always enqueues push when uploaderUserId is set and forwards notifyFamily
    assert.match(
        photoProcessorJs,
        /notifyFamily:\s*job\.notifyFamily !== false/,
    );

    // worker.js wires startPushBatchWorker + shutdown
    assert.match(workerJs, /startPushBatchWorker/);
    assert.match(workerJs, /stopPushBatchWorker/);

    // users.js & admin.js revoke upload tokens / push subscriptions
    assert.match(usersJs, /revokeAllUploadTokensForUser/);
    assert.match(usersJs, /deletePushSubscriptionsForUser/);
    assert.match(adminJs, /deletePushSubscriptionsForUser/);
    assert.match(adminJs, /revokeAllUploadTokensForUser/);

    // 01-create-tables.sql parity with schema.js & jobQueue.js
    assert.match(initSql, /CREATE TABLE IF NOT EXISTS public\.upload_sessions/);
    assert.match(initSql, /idx_upload_sessions_status_expires/);
    assert.match(initSql, /idx_upload_sessions_user_status/);
    assert.match(initSql, /idx_audit_log_cat_out_created/);
    assert.match(
        initSql,
        /available_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP/,
    );
    assert.match(initSql, /idx_jobs_unlocked/);

    // Audit #8 & #9: escaped LIKE underscore & reconcile epoch createdAt
    assert.match(albumViewsJs, /ESCAPE/);
    assert.match(reconcileJs, /createdAt:\s*new Date\(0\)/);
    let savedCreatedAtParam = null;
    await saveDimensions(
        'rec-etag',
        400,
        300,
        {
            previewKey: 'preview/2024/old/1.webp',
            folderPath: '2024/old',
            createdAt: new Date(0),
        },
        {
            ensureTable: async () => {},
            query: async (sql, params) => {
                if (sql.includes('INSERT INTO public.media_metadata')) {
                    savedCreatedAtParam = params[8];
                }
                return { rows: [] };
            },
        },
    );
    assert.equal(savedCreatedAtParam, new Date(0).toISOString());

    // .env.example documents APP_NAME / APP_SHORT_NAME / DEFAULT_LANGUAGE, VAPID / Web Push & single-1080p transcoding
    assert.match(envExample, /APP_NAME=/);
    assert.match(envExample, /APP_SHORT_NAME=/);
    assert.match(envExample, /DEFAULT_LANGUAGE=/);
    assert.match(envExample, /WEB_PUSH_ENABLED=/);
    assert.match(envExample, /VAPID_PUBLIC_KEY=/);
    assert.match(envExample, /VAPID_PRIVATE_KEY=/);
    assert.match(envExample, /VAPID_SUBJECT=/);
    assert.match(envExample, /PUSH_ALLOWED_HOSTS=/);
    assert.match(envExample, /VIDEO_FFMPEG_CRF_1080=23/);
    assert.doesNotMatch(envExample, /^VIDEO_TARGET_RESOLUTIONS=/m);
    assert.doesNotMatch(envExample, /^VIDEO_FFMPEG_CRF_720=/m);
    assert.doesNotMatch(envExample, /^VIDEO_FASTPATH_SKIP_720_BELOW_MBPS=/m);
});

// --- 7. Runtime AppConfig, Dynamic /manifest.webmanifest, Admin Settings, Uploader Done Push, i18n & Push Visibility ---

test('appConfig: APP_NAME -> VITE_NAME -> localized default precedence, sanitization, strict language allowlist & 30s TTL cache', async () => {
    invalidateAppConfigCache();
    const dbSettings = new Map();
    let selectCount = 0;

    const query = async (sql, params = []) => {
        const q = String(sql).replace(/\s+/g, ' ').trim();
        if (q.startsWith('SELECT key, value FROM public.app_settings')) {
            selectCount += 1;
            const keys = params[0] || [];
            const rows = [];
            for (const k of keys) {
                if (dbSettings.has(k)) {
                    rows.push({ key: k, value: dbSettings.get(k) });
                }
            }
            return { rows, rowCount: rows.length };
        }
        if (q.startsWith('INSERT INTO public.app_settings')) {
            const [key, value] = params;
            dbSettings.set(key, value);
            return { rows: [], rowCount: 1 };
        }
        throw new Error(`Unexpected SQL in appConfig test: ${q}`);
    };

    const baseDeps = { query, ensureSchema: async () => {} };

    // 1. Default RU & EN localized fallbacks when no APP_NAME / VITE_NAME set
    const ruDefault = await getAppConfig({ ...baseDeps, env: {} });
    assert.deepEqual(ruDefault, {
        appName: 'Приватная галерея',
        appShortName: 'Галерея',
        language: 'ru',
    });

    const enDefault = await getAppConfig({
        ...baseDeps,
        env: { DEFAULT_LANGUAGE: 'en' },
    });
    assert.deepEqual(enDefault, {
        appName: 'Private Gallery',
        appShortName: 'Gallery',
        language: 'en',
    });

    // Invalid DEFAULT_LANGUAGE strictly falls back to 'ru'
    const invalidEnvLang = await getAppConfig({
        ...baseDeps,
        env: { DEFAULT_LANGUAGE: 'de' },
    });
    assert.equal(invalidEnvLang.language, 'ru');

    // 2. Precedence: APP_NAME > VITE_NAME > default; APP_SHORT_NAME > trimmed APP_NAME/VITE_NAME (<= 16) > default
    const fromViteOnly = await getAppConfig({
        ...baseDeps,
        env: { VITE_NAME: 'Ivanov Family Archive' },
    });
    assert.equal(fromViteOnly.appName, 'Ivanov Family Archive');
    assert.equal(fromViteOnly.appShortName, 'Ivanov Family');
    assert.ok(fromViteOnly.appShortName.length <= 16);

    const appNameWins = await getAppConfig({
        ...baseDeps,
        env: {
            APP_NAME: '  Our\r\nFamily\tPhotos\u0000\u0007  ',
            VITE_NAME: 'Legacy Name',
        },
    });
    assert.equal(appNameWins.appName, 'Our Family Photos');
    assert.equal(appNameWins.appShortName, 'Our Family');

    // Explicit APP_SHORT_NAME (up to 32 chars) & APP_NAME max 80 chars
    const explicitShort = await getAppConfig({
        ...baseDeps,
        env: {
            APP_NAME: 'X'.repeat(120),
            APP_SHORT_NAME: 'Y'.repeat(50),
        },
    });
    assert.equal(explicitShort.appName.length, 80);
    assert.equal(explicitShort.appShortName.length, 32);

    // 3. Strict language allowlist on setUiLanguage
    assert.deepEqual(Array.from(ALLOWED_LANGUAGES).sort(), ['en', 'ru']);
    for (const bad of ['fr', 'RU', 'en ', '', null, undefined, 123, ['ru']]) {
        await assert.rejects(
            () => setUiLanguage(bad, baseDeps),
            (err) =>
                err?.code === 'INVALID_LANGUAGE' && err?.httpStatus === 400,
        );
    }

    // 4. 30s TTL cache + invalidateAppConfigCache()
    let fakeNow = 1_000_000;
    selectCount = 0;
    invalidateAppConfigCache();
    const cacheDeps = {
        ...baseDeps,
        useCache: true,
        now: () => fakeNow,
        env: { DEFAULT_LANGUAGE: 'ru' },
    };

    assert.equal(await getUiLanguage(cacheDeps), 'ru');
    assert.equal(selectCount, 1);

    // Within 30s TTL -> cached, no DB query
    fakeNow += APP_CONFIG_CACHE_TTL_MS - 1000;
    assert.equal(await getUiLanguage(cacheDeps), 'ru');
    assert.equal(selectCount, 1);

    // After 30s TTL expires -> queries DB again
    dbSettings.set('ui_language', 'en');
    fakeNow += 2000;
    assert.equal(await getUiLanguage(cacheDeps), 'en');
    assert.equal(selectCount, 2);

    // setUiLanguage updates cache immediately; invalidateAppConfigCache forces fresh read
    await setUiLanguage('ru', cacheDeps);
    assert.equal(await getUiLanguage(cacheDeps), 'ru');
    assert.equal(selectCount, 2);

    dbSettings.set('ui_language', 'en');
    invalidateAppConfigCache();
    assert.equal(await getUiLanguage(cacheDeps), 'en');
    assert.equal(selectCount, 3);

    // Missing app_settings table (42P01) falls back cleanly to DEFAULT_LANGUAGE
    const missingTableLang = await getUiLanguage({
        ensureSchema: async () => {},
        env: { DEFAULT_LANGUAGE: 'en' },
        query: async () => {
            const err = new Error(
                'relation "public.app_settings" does not exist',
            );
            err.code = '42P01';
            throw err;
        },
    });
    assert.equal(missingTableLang, 'en');
    invalidateAppConfigCache();
});

test('Public GET /api/app-config and dynamic GET /manifest.webmanifest serve live config without session', async () => {
    let currentLang = 'ru';
    const env = { APP_NAME: 'Семейный альбом', APP_SHORT_NAME: 'Альбом' };
    let sessionLayerHits = 0;

    const app = express();
    app.use(
        createAppConfigRouter({
            env,
            getAppConfig: async () => ({
                appName: env.APP_NAME,
                appShortName: env.APP_SHORT_NAME,
                language: currentLang,
            }),
        }),
    );
    // Downstream sentinel mimicking session() / csrfProtection — must NEVER be reached!
    app.use((req, res) => {
        void req;
        sessionLayerHits += 1;
        res.status(500).json({ error: 'Reached session layer unexpectedly' });
    });

    const staticManifestPath = path.resolve(
        process.cwd(),
        '..',
        'frontend',
        'public',
        'manifest.webmanifest',
    );
    const staticManifest = JSON.parse(
        await fs.readFile(staticManifestPath, 'utf8'),
    );

    await withTestServer(app, async (baseUrl) => {
        // GET /api/app-config
        const cfgRes = await fetch(`${baseUrl}/api/app-config`);
        assert.equal(cfgRes.status, 200);
        assert.equal(cfgRes.headers.get('cache-control'), 'no-cache');
        assert.equal(
            cfgRes.headers.get('x-robots-tag'),
            'noindex, nofollow, noarchive',
        );
        assert.deepEqual(await cfgRes.json(), {
            appName: 'Семейный альбом',
            appShortName: 'Альбом',
            language: 'ru',
        });

        // GET /manifest.webmanifest (RU)
        const ruManifestRes = await fetch(`${baseUrl}/manifest.webmanifest`);
        assert.equal(ruManifestRes.status, 200);
        assert.equal(
            ruManifestRes.headers.get('content-type'),
            'application/manifest+json; charset=utf-8',
        );
        assert.equal(
            ruManifestRes.headers.get('cache-control'),
            'no-cache, no-store, must-revalidate',
        );
        assert.equal(
            ruManifestRes.headers.get('x-robots-tag'),
            'noindex, nofollow, noarchive',
        );
        const ruManifest = await ruManifestRes.json();
        assert.equal(ruManifest.name, 'Семейный альбом');
        assert.equal(ruManifest.short_name, 'Альбом');
        assert.equal(ruManifest.lang, 'ru');
        assert.equal(ruManifest.start_url, '/');
        assert.equal(ruManifest.scope, '/');
        assert.equal(ruManifest.display, 'standalone');
        assert.equal(ruManifest.background_color, '#0d131c');
        assert.equal(ruManifest.theme_color, '#0d131c');
        assert.ok(ruManifest.description.length > 0);
        assert.deepEqual(ruManifest.icons, staticManifest.icons);
        assert.deepEqual(ruManifest.share_target, staticManifest.share_target);

        // Toggle language to EN -> immediately reflected on /manifest.webmanifest!
        currentLang = 'en';
        const enManifestRes = await fetch(`${baseUrl}/manifest.webmanifest`);
        assert.equal(enManifestRes.status, 200);
        const enManifest = await enManifestRes.json();
        assert.equal(enManifest.lang, 'en');
        assert.notEqual(enManifest.description, ruManifest.description);

        // buildWebManifest standalone defaults check
        const directEn = buildWebManifest({ language: 'en' });
        assert.equal(directEn.name, 'Private Gallery');
        assert.equal(directEn.short_name, 'Gallery');
        assert.equal(directEn.lang, 'en');

        // Audit MINOR-1: HEAD works (200) and non-GET/HEAD return terminal 405 without reaching session()
        for (const route of ['/api/app-config', '/manifest.webmanifest']) {
            const headRes = await fetch(`${baseUrl}${route}`, {
                method: 'HEAD',
            });
            assert.equal(headRes.status, 200);

            for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
                const res = await fetch(`${baseUrl}${route}`, { method });
                assert.equal(
                    res.status,
                    405,
                    `Expected 405 for ${method} ${route}`,
                );
                assert.equal(res.headers.get('allow'), 'GET, HEAD');
                assert.equal(res.headers.get('cache-control'), 'no-store');
                assert.equal(
                    res.headers.get('x-robots-tag'),
                    'noindex, nofollow, noarchive',
                );
            }
        }
        assert.equal(sessionLayerHits, 0);
    });
});

test('Admin GET/PUT /api/admin/settings validates strict ru|en allowlist, persists, and writes audit log', async () => {
    let savedLang = 'ru';
    const auditEvents = [];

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
    app.use(
        '/api/admin',
        createAdminRouter({
            getAppConfig: async () => ({
                language: savedLang,
                appName:
                    savedLang === 'en'
                        ? 'Private Gallery'
                        : 'Приватная галерея',
                appShortName: savedLang === 'en' ? 'Gallery' : 'Галерея',
            }),
            setUiLanguage: async (lang) => {
                savedLang = lang;
                return lang;
            },
            logAction: (_req, action, details, opts) => {
                auditEvents.push({ action, details, opts });
            },
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        const getRes = await fetch(`${baseUrl}/api/admin/settings`);
        assert.equal(getRes.status, 200);
        assert.equal(getRes.headers.get('cache-control'), 'no-store');
        const getJson = await getRes.json();
        assert.equal(getJson.status, 'success');
        assert.equal(getJson.language, 'ru');
        assert.equal(getJson.appName, 'Приватная галерея');
        assert.equal(getJson.appShortName, 'Галерея');

        // Invalid languages rejected with 400 (zero audit log / state mutation)
        for (const bad of ['de', 'RU', 'en ', '', null, 42, ['en']]) {
            const badRes = await fetch(`${baseUrl}/api/admin/settings`, {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ language: bad }),
            });
            assert.equal(
                badRes.status,
                400,
                `Expected 400 for language=${JSON.stringify(bad)}`,
            );
        }
        assert.equal(savedLang, 'ru');
        assert.equal(auditEvents.length, 0);

        // Valid PUT language='en' persists and logs audit entry
        const putRes = await fetch(`${baseUrl}/api/admin/settings`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ language: 'en' }),
        });
        assert.equal(putRes.status, 200);
        const putJson = await putRes.json();
        assert.equal(putJson.status, 'success');
        assert.equal(putJson.language, 'en');
        assert.equal(putJson.appName, 'Private Gallery');
        assert.equal(putJson.appShortName, 'Gallery');
        assert.equal(savedLang, 'en');
        assert.equal(auditEvents.length, 1);
        assert.equal(auditEvents[0].opts?.category, 'admin');
        assert.deepEqual(auditEvents[0].opts?.meta, { language: 'en' });
    });
});

test('Uploader completion push: notify_family=false sends ONLY uploader push, notify_family=true sends BOTH, and RU/EN pluralization is exact', async () => {
    // 1. RU & EN pluralized body formatting for both family & uploader pushes
    assert.equal(
        formatUploadNotificationBody({
            uploaderName: 'Анна',
            photoCount: 5,
            videoCount: 0,
            albumTitle: 'Альбом',
            language: 'ru',
        }),
        'Анна добавил(а) 5 фото в «Альбом»',
    );
    assert.equal(
        formatUploadNotificationBody({
            uploaderName: 'Анна',
            photoCount: 5,
            videoCount: 2,
            albumTitle: 'Альбом',
            language: 'ru',
        }),
        'Анна добавил(а) 2 видео и 5 фото в «Альбом»',
    );
    assert.equal(
        formatUploadNotificationBody({
            uploaderName: 'Anna',
            photoCount: 1,
            videoCount: 0,
            albumTitle: 'Album',
            language: 'en',
        }),
        'Anna added 1 photo to «Album»',
    );
    assert.equal(
        formatUploadNotificationBody({
            uploaderName: 'Anna',
            photoCount: 5,
            videoCount: 0,
            albumTitle: 'Album',
            language: 'en',
        }),
        'Anna added 5 photos to «Album»',
    );
    assert.equal(
        formatUploadNotificationBody({
            uploaderName: 'Anna',
            photoCount: 5,
            videoCount: 2,
            albumTitle: 'Album',
            language: 'en',
        }),
        'Anna added 2 videos and 5 photos to «Album»',
    );
    assert.equal(
        formatUploadNotificationBody({
            uploaderName: 'Anna',
            photoCount: 0,
            videoCount: 1,
            albumTitle: 'Album',
            language: 'en',
        }),
        'Anna added 1 video to «Album»',
    );

    assert.equal(
        formatUploaderCompleteBody({
            photoCount: 5,
            videoCount: 0,
            albumTitle: 'Альбом',
            language: 'ru',
        }),
        'Готово! 5 фото загружены в «Альбом»',
    );
    assert.equal(
        formatUploaderCompleteBody({
            photoCount: 1,
            videoCount: 0,
            albumTitle: 'Альбом',
            language: 'ru',
        }),
        'Готово! 1 фото загружено в «Альбом»',
    );
    assert.equal(
        formatUploaderCompleteBody({
            photoCount: 0,
            videoCount: 1,
            albumTitle: 'Альбом',
            language: 'ru',
        }),
        'Готово! 1 видео загружено в «Альбом»',
    );
    assert.equal(
        formatUploaderCompleteBody({
            photoCount: 5,
            videoCount: 2,
            albumTitle: 'Альбом',
            language: 'ru',
        }),
        'Готово! 2 видео и 5 фото загружены в «Альбом»',
    );
    assert.equal(
        formatUploaderCompleteBody({
            photoCount: 1,
            videoCount: 0,
            albumTitle: 'Album',
            language: 'en',
        }),
        'Done! 1 photo is ready in «Album»',
    );
    assert.equal(
        formatUploaderCompleteBody({
            photoCount: 5,
            videoCount: 0,
            albumTitle: 'Album',
            language: 'en',
        }),
        'Done! 5 photos are ready in «Album»',
    );
    assert.equal(
        formatUploaderCompleteBody({
            photoCount: 0,
            videoCount: 1,
            albumTitle: 'Album',
            language: 'en',
        }),
        'Done! 1 video is ready in «Album»',
    );
    assert.equal(
        formatUploaderCompleteBody({
            photoCount: 5,
            videoCount: 2,
            albumTitle: 'Album',
            language: 'en',
        }),
        'Done! 2 videos and 5 photos are ready in «Album»',
    );

    const donePayload = buildUploaderCompletePayload({
        folderPath: '2026/rome',
        albumTitle: 'Rome',
        photoCount: 5,
        videoCount: 2,
        appName: 'Family Gallery',
        language: 'en',
    });
    assert.deepEqual(donePayload, {
        title: 'Family Gallery',
        body: 'Done! 2 videos and 5 photos are ready in «Rome»',
        url: '/2026/rome',
        tag: 'upload-done:2026/rome',
    });

    // 2. End-to-end flushReadyPushBatches for notify_family=false vs notify_family=true + EN app_settings
    const settings = new Map([['ui_language', 'en']]);
    const queue = new Map();
    const subs = new Map([
        [
            'sub-uploader',
            {
                id: 'sub-uploader',
                user_id: '10',
                endpoint: 'https://fcm.googleapis.com/fcm/send/u10-iphone',
                p256dh: VALID_P256DH,
                auth: VALID_AUTH,
            },
        ],
        [
            'sub-family',
            {
                id: 'sub-family',
                user_id: '11',
                endpoint: 'https://fcm.googleapis.com/fcm/send/u11-android',
                p256dh: VALID_P256DH,
                auth: VALID_AUTH,
            },
        ],
    ]);
    const users = new Map([
        ['10', { id: 10, is_active: true }],
        ['11', { id: 11, is_active: true }],
    ]);
    let seqId = 1;
    let familyQueriesCount = 0;

    const query = async (sql, params = []) => {
        const q = String(sql).replace(/\s+/g, ' ').trim();
        if (
            q.startsWith(
                'SELECT DISTINCT folder_path FROM public.upload_sessions',
            )
        ) {
            return { rows: [], rowCount: 0 };
        }
        if (q.startsWith('SELECT key, value FROM public.app_settings')) {
            const keys = params[0] || [];
            const rows = keys
                .filter((k) => settings.has(k))
                .map((k) => ({ key: k, value: settings.get(k) }));
            return { rows, rowCount: rows.length };
        }
        if (q.startsWith('INSERT INTO public.push_notifications_queue')) {
            const [
                folder,
                uid,
                name,
                pInc,
                vInc,
                notifyFamily,
                fPhotoInc = notifyFamily ? pInc : 0,
                fVideoInc = notifyFamily ? vInc : 0,
            ] = params;
            const key = `${folder}::${uid}`;
            const existing = queue.get(key);
            if (existing) {
                existing.photo_count += pInc;
                existing.video_count += vInc;
                existing.family_photo_count += fPhotoInc;
                existing.family_video_count += fVideoInc;
                existing.notify_family =
                    existing.notify_family || Boolean(notifyFamily);
            } else {
                queue.set(key, {
                    id: seqId++,
                    folder_path: folder,
                    uploader_user_id: String(uid),
                    uploader_name: name,
                    photo_count: pInc,
                    video_count: vInc,
                    family_photo_count: fPhotoInc,
                    family_video_count: fVideoInc,
                    notify_family: notifyFamily !== false,
                    retry_count: 0,
                    lease_token: null,
                    created_at: new Date().toISOString(),
                });
            }
            return { rows: [], rowCount: 1 };
        }
        if (q.startsWith('WITH due AS')) {
            const nowMs = Date.now();
            const leaseToken = params[3] || null;
            const claimed = [];
            for (const row of queue.values()) {
                if (claimed.length >= PUSH_BATCH_CLAIM_LIMIT) {
                    break;
                }
                if (row.locked_until && Date.parse(row.locked_until) > nowMs) {
                    continue;
                }
                row.locked_until = new Date(nowMs + 300_000).toISOString();
                row.lease_token = leaseToken;
                claimed.push({ ...row });
            }
            return { rows: claimed, rowCount: claimed.length };
        }
        if (
            q.startsWith(
                'DELETE FROM public.push_notifications_queue WHERE id = $1',
            )
        ) {
            const [targetId, , , leaseToken] = params;
            for (const [key, row] of queue.entries()) {
                if (
                    row.id === targetId &&
                    (!leaseToken || row.lease_token === leaseToken)
                ) {
                    queue.delete(key);
                    return { rows: [], rowCount: 1 };
                }
            }
            return { rows: [], rowCount: 0 };
        }
        if (q.startsWith('SELECT path, title FROM public.cards')) {
            const paths = params[0] || [];
            const rows = paths.map((p) => ({ path: p, title: 'Rome' }));
            return { rows, rowCount: rows.length };
        }
        if (
            q.includes(
                'FROM public.push_subscriptions ps INNER JOIN public.users u',
            )
        ) {
            const isUploaderOnly = q.includes(
                'WHERE ps.user_id = ANY($1::text[])',
            );
            if (!isUploaderOnly) {
                familyQueriesCount += 1;
            }
            const uploaderSet = isUploaderOnly
                ? new Set((params[0] || []).map(String))
                : null;
            const rows = Array.from(subs.values()).filter((s) => {
                const u = users.get(s.user_id);
                if (u?.is_active !== true) {
                    return false;
                }
                if (uploaderSet && !uploaderSet.has(s.user_id)) {
                    return false;
                }
                return true;
            });
            return { rows, rowCount: rows.length };
        }
        if (
            q.startsWith('DELETE FROM public.push_subscriptions WHERE id = $1')
        ) {
            subs.delete(params[0]);
            return { rows: [], rowCount: 1 };
        }
        throw new Error(`Unexpected SQL: ${q}`);
    };

    const pushDeps = {
        query,
        ensureSchema: async () => {},
        getFoldersWithActiveJobs: async () => new Set(),
        getVapidConfig: async () => ({
            enabled: true,
            publicKey: 'pub',
            privateKey: 'priv',
            subject: 'mailto:noreply@example.com',
        }),
        env: { APP_NAME: 'Smith Family' },
    };

    // Case A: notify_family=false -> ZERO family pushes, ONLY uploader completion push!
    await enqueueAlbumUploadNotification(
        {
            folderPath: '2026/rome',
            uploaderUserId: '10',
            uploaderName: 'Anna',
            kind: 'photo',
            notifyFamily: false,
        },
        pushDeps,
    );
    const deliveredSilent = [];
    const silentRes = await flushReadyPushBatches({
        ...pushDeps,
        sendNotification: async (sub, payloadJson) => {
            deliveredSilent.push({
                endpoint: sub.endpoint,
                payload: JSON.parse(payloadJson),
            });
        },
    });
    assert.equal(familyQueriesCount, 0);
    assert.equal(silentRes.sent, 1);
    assert.equal(deliveredSilent.length, 1);
    assert.equal(
        deliveredSilent[0].endpoint,
        'https://fcm.googleapis.com/fcm/send/u10-iphone',
    );
    assert.deepEqual(deliveredSilent[0].payload, {
        title: 'Smith Family',
        body: 'Done! 1 photo is ready in «Rome»',
        url: '/2026/rome',
        tag: 'upload-done:2026/rome',
    });

    // Case B (Review #13 privacy): mixed silent photo + notified video ->
    // family MUST hear ONLY about the notified video, while uploader hears about BOTH!
    await enqueueAlbumUploadNotification(
        {
            folderPath: '2026/rome',
            uploaderUserId: '10',
            uploaderName: 'Anna',
            kind: 'photo',
            notifyFamily: false,
        },
        pushDeps,
    );
    await enqueueAlbumUploadNotification(
        {
            folderPath: '2026/rome',
            uploaderUserId: '10',
            uploaderName: 'Anna',
            kind: 'video',
            notifyFamily: true,
        },
        pushDeps,
    );
    const deliveredBoth = [];
    const bothRes = await flushReadyPushBatches({
        ...pushDeps,
        sendNotification: async (sub, payloadJson) => {
            deliveredBoth.push({
                endpoint: sub.endpoint,
                payload: JSON.parse(payloadJson),
            });
        },
    });
    assert.equal(familyQueriesCount, 1);
    assert.equal(bothRes.sent, 2);
    assert.equal(deliveredBoth.length, 2);
    const fam = deliveredBoth.find((d) => d.endpoint.includes('u11-android'));
    const up = deliveredBoth.find((d) => d.endpoint.includes('u10-iphone'));
    assert.equal(fam.payload.tag, 'album-upload:2026/rome');
    assert.equal(fam.payload.body, 'Anna added 1 video to «Rome»');
    assert.equal(up.payload.tag, 'upload-done:2026/rome');
    assert.equal(
        up.payload.body,
        'Done! 1 video and 1 photo are ready in «Rome»',
    );

    // Case B2 (Review #13 reverse order): notified photo + silent video ->
    // family MUST hear ONLY about the notified photo, uploader hears about BOTH!
    await enqueueAlbumUploadNotification(
        {
            folderPath: '2026/rome',
            uploaderUserId: '10',
            uploaderName: 'Anna',
            kind: 'photo',
            notifyFamily: true,
        },
        pushDeps,
    );
    await enqueueAlbumUploadNotification(
        {
            folderPath: '2026/rome',
            uploaderUserId: '10',
            uploaderName: 'Anna',
            kind: 'video',
            notifyFamily: false,
        },
        pushDeps,
    );
    const deliveredReverse = [];
    await flushReadyPushBatches({
        ...pushDeps,
        sendNotification: async (sub, payloadJson) => {
            deliveredReverse.push({
                endpoint: sub.endpoint,
                payload: JSON.parse(payloadJson),
            });
        },
    });
    const famRev = deliveredReverse.find((d) =>
        d.endpoint.includes('u11-android'),
    );
    const upRev = deliveredReverse.find((d) =>
        d.endpoint.includes('u10-iphone'),
    );
    assert.equal(famRev.payload.body, 'Anna added 1 photo to «Rome»');
    assert.equal(
        upRev.payload.body,
        'Done! 1 video and 1 photo are ready in «Rome»',
    );

    // Case B3 (Review #13 legacy pre-migration fallback): notify_family=true with family_*_count=0
    queue.set('2026/rome::10', {
        id: seqId++,
        folder_path: '2026/rome',
        uploader_user_id: '10',
        uploader_name: 'Anna',
        photo_count: 2,
        video_count: 0,
        family_photo_count: 0,
        family_video_count: 0,
        notify_family: true,
        retry_count: 0,
        lease_token: null,
        created_at: new Date().toISOString(),
    });
    const deliveredLegacy = [];
    await flushReadyPushBatches({
        ...pushDeps,
        sendNotification: async (sub, payloadJson) => {
            deliveredLegacy.push({
                endpoint: sub.endpoint,
                payload: JSON.parse(payloadJson),
            });
        },
    });
    const famLegacy = deliveredLegacy.find((d) =>
        d.endpoint.includes('u11-android'),
    );
    assert.equal(famLegacy.payload.body, 'Anna added 2 photos to «Rome»');

    // Case C: Security parity — SSRF/410 on uploader subscription is auto-pruned too!
    await enqueueAlbumUploadNotification(
        {
            folderPath: '2026/rome',
            uploaderUserId: '10',
            uploaderName: 'Anna',
            kind: 'photo',
            notifyFamily: false,
        },
        pushDeps,
    );
    const pruneUploaderRes = await flushReadyPushBatches({
        ...pushDeps,
        sendNotification: async () => {
            throw new PushSsrfError('Blocked');
        },
    });
    assert.equal(pruneUploaderRes.expired, 1);
    assert.equal(subs.has('sub-uploader'), false);

    // Case D (Audit MINOR-2): when WEB_PUSH_ENABLED=false, enqueueAlbumUploadNotification is a no-op (zero DB queries)
    let touchedDbWhenDisabled = false;
    for (const flag of ['false', 'FALSE']) {
        const res = await enqueueAlbumUploadNotification(
            {
                folderPath: '2026/rome',
                uploaderUserId: '10',
                uploaderName: 'Anna',
                kind: 'photo',
                notifyFamily: true,
            },
            {
                env: { WEB_PUSH_ENABLED: flag },
                ensureSchema: async () => {
                    touchedDbWhenDisabled = true;
                },
                query: async () => {
                    touchedDbWhenDisabled = true;
                    return { rows: [], rowCount: 0 };
                },
            },
        );
        assert.equal(res, false);
    }
    assert.equal(touchedDbWhenDisabled, false);
});

test('classifyPushPlatform & Admin push visibility on GET /api/users and GET /api/admin/stats (zero secret/UA leaks)', async () => {
    const ALLOWED_PLATFORMS = new Set([
        'iPhone',
        'iPad',
        'Android',
        'Desktop',
        'Device',
    ]);
    const cases = [
        [
            'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1',
            'iPhone',
        ],
        [
            'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1',
            'iPad',
        ],
        [
            'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36',
            'Android',
        ],
        [
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
            'Desktop',
        ],
        [
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
            'Desktop',
        ],
        [
            'Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0',
            'Desktop',
        ],
        ['CustomSecretClient/9.9 (internal-build-token)', 'Device'],
        ['', 'Device'],
        [null, 'Device'],
        [undefined, 'Device'],
    ];
    for (const [ua, expected] of cases) {
        const result = classifyPushPlatform(ua);
        assert.equal(result, expected);
        assert.ok(ALLOWED_PLATFORMS.has(result));
    }

    // Missing push_subscriptions table (42P01) handled cleanly
    const emptySummary = await getPushDeviceSummaryByUser({
        query: async () => {
            const err = new Error('missing table');
            err.code = '42P01';
            throw err;
        },
    });
    assert.equal(emptySummary.size, 0);

    const secretEndpoint =
        'https://fcm.googleapis.com/fcm/send/SECRET_ENDPOINT_TOKEN';
    const secretP256dh = 'SECRET_P256DH_KEY_VALUE';
    const secretAuth = 'SECRET_AUTH_VALUE';
    const rawIphoneUa =
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) Mobile/15E148 UNIQUE_RAW_UA_1';
    const rawDesktopUa =
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15 UNIQUE_RAW_UA_2';
    const rawAndroidUa =
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/126.0.0.0 Mobile UNIQUE_RAW_UA_3';

    const u1OlderTs = '2026-06-01T10:00:00.000Z';
    const u1LatestTs = '2026-06-18T14:25:00.000Z';
    const u1MiddleTs = '2026-06-10T08:15:00.000Z';
    const u2DateObj = new Date('2026-06-12T09:30:00.000Z');

    const pushRows = [
        {
            user_id: '1',
            user_agent: rawIphoneUa,
            updated_at: u1OlderTs,
            endpoint: secretEndpoint,
            p256dh: secretP256dh,
            auth: secretAuth,
        },
        {
            user_id: '1',
            user_agent: rawDesktopUa,
            updated_at: u1LatestTs,
            endpoint: secretEndpoint,
            p256dh: secretP256dh,
            auth: secretAuth,
        },
        {
            user_id: '1',
            user_agent: rawIphoneUa,
            updated_at: u1MiddleTs,
            endpoint: secretEndpoint,
            p256dh: secretP256dh,
            auth: secretAuth,
        },
        {
            user_id: '2',
            user_agent: rawAndroidUa,
            updated_at: u2DateObj,
            endpoint: secretEndpoint,
            p256dh: secretP256dh,
            auth: secretAuth,
        },
    ];

    // Direct check of getPushDeviceSummaryByUser: latest updated_at wins & null updated_at stays null
    const directSummary = await getPushDeviceSummaryByUser({
        query: async (sql) => {
            assert.match(sql, /SELECT user_id, user_agent, updated_at/i);
            assert.equal(/endpoint|p256dh|\bauth\b/i.test(sql), false);
            return {
                rows: [
                    ...pushRows.map(({ user_id, user_agent, updated_at }) => ({
                        user_id,
                        user_agent,
                        updated_at,
                    })),
                    {
                        user_id: '9',
                        user_agent: rawIphoneUa,
                        updated_at: null,
                    },
                ],
            };
        },
    });
    assert.deepEqual(directSummary.get('1'), {
        pushDevices: 3,
        pushPlatforms: ['Desktop', 'iPhone'],
        lastPushAt: u1LatestTs,
    });
    assert.deepEqual(directSummary.get('2'), {
        pushDevices: 1,
        pushPlatforms: ['Android'],
        lastPushAt: u2DateObj.toISOString(),
    });
    assert.deepEqual(directSummary.get('9'), {
        pushDevices: 1,
        pushPlatforms: ['iPhone'],
        lastPushAt: null,
    });

    // Verify GET /api/users & GET /api/admin/stats attach pushDevices, pushPlatforms, lastPushAt, and totals
    const origPoolQuery = pool.query.bind(pool);
    const mockDbQuery = async (sql) => {
        const q = String(sql).replace(/\s+/g, ' ').trim();
        if (q.includes('FROM public.push_subscriptions')) {
            // Confirm query never even selects secret columns
            assert.equal(/endpoint|p256dh|\bauth\b/i.test(q), false);
            assert.match(q, /updated_at/i);
            return {
                rows: pushRows.map(({ user_id, user_agent, updated_at }) => ({
                    user_id,
                    user_agent,
                    updated_at,
                })),
            };
        }
        if (q.includes('FROM users ORDER BY id ASC')) {
            return {
                rows: [
                    {
                        id: 1,
                        username: 'boss',
                        email: ['boss@example.com'],
                        telegramid: '1111',
                        role: 'admin',
                        created_at: '2026-01-01T00:00:00.000Z',
                        is_active: true,
                    },
                    {
                        id: 2,
                        username: 'anna',
                        email: ['anna@example.com'],
                        telegramid: '2222',
                        role: 'editor',
                        created_at: '2026-01-02T00:00:00.000Z',
                        is_active: true,
                    },
                    {
                        id: 3,
                        username: 'guest',
                        email: ['guest@example.com'],
                        telegramid: '3333',
                        role: 'user',
                        created_at: '2026-01-03T00:00:00.000Z',
                        is_active: true,
                    },
                ],
            };
        }
        if (q.includes('FROM users ORDER BY is_active DESC')) {
            return {
                rows: [
                    {
                        id: 1,
                        username: 'boss',
                        role: 'admin',
                        is_active: true,
                        email: ['boss@example.com'],
                        created_at: '2026-01-01T00:00:00.000Z',
                        last_login_at: null,
                        last_login_method: null,
                        last_seen_at: null,
                    },
                    {
                        id: 2,
                        username: 'anna',
                        role: 'editor',
                        is_active: true,
                        email: ['anna@example.com'],
                        created_at: '2026-01-02T00:00:00.000Z',
                        last_login_at: null,
                        last_login_method: null,
                        last_seen_at: null,
                    },
                    {
                        id: 3,
                        username: 'guest',
                        role: 'user',
                        is_active: true,
                        email: ['guest@example.com'],
                        created_at: '2026-01-03T00:00:00.000Z',
                        last_login_at: null,
                        last_login_method: null,
                        last_seen_at: null,
                    },
                ],
            };
        }
        if (
            q.includes('FROM public.audit_log') ||
            q.includes('FROM "session"')
        ) {
            return { rows: [] };
        }
        if (q.includes('FROM public.cards')) {
            return {
                rows: [
                    {
                        folders: 2,
                        media: 40,
                        logins7d: 5,
                        failedlogins7d: 0,
                        uploads30d: 12,
                    },
                ],
            };
        }
        throw new Error(`Unexpected SQL in admin push visibility test: ${q}`);
    };

    pool.query = mockDbQuery;
    try {
        const app = express();
        app.use('/api/users', usersRoutes);
        app.use(
            '/api/admin',
            createAdminRouter({
                query: mockDbQuery,
                ensureSchema: async () => {},
            }),
        );

        await withTestServer(app, async (baseUrl) => {
            // GET /api/users
            const usersRes = await fetch(`${baseUrl}/api/users`);
            assert.equal(usersRes.status, 200);
            const usersRaw = await usersRes.text();
            for (const secret of [
                secretEndpoint,
                secretP256dh,
                secretAuth,
                'UNIQUE_RAW_UA_1',
                'UNIQUE_RAW_UA_2',
                'UNIQUE_RAW_UA_3',
            ]) {
                assert.equal(
                    usersRaw.includes(secret),
                    false,
                    `GET /api/users leaked sensitive push data: ${secret}`,
                );
            }
            const usersJson = JSON.parse(usersRaw);
            const usersById = new Map(usersJson.users.map((u) => [u.id, u]));
            assert.equal(usersById.get(1).pushDevices, 3);
            assert.deepEqual(usersById.get(1).pushPlatforms, [
                'Desktop',
                'iPhone',
            ]);
            assert.equal(usersById.get(1).lastPushAt, u1LatestTs);
            assert.equal(usersById.get(2).pushDevices, 1);
            assert.deepEqual(usersById.get(2).pushPlatforms, ['Android']);
            assert.equal(usersById.get(2).lastPushAt, u2DateObj.toISOString());
            assert.equal(usersById.get(3).pushDevices, 0);
            assert.deepEqual(usersById.get(3).pushPlatforms, []);
            assert.equal(usersById.get(3).lastPushAt, null);

            // GET /api/admin/stats
            const statsRes = await fetch(`${baseUrl}/api/admin/stats`);
            assert.equal(statsRes.status, 200);
            const statsRaw = await statsRes.text();
            for (const secret of [
                secretEndpoint,
                secretP256dh,
                secretAuth,
                'UNIQUE_RAW_UA_1',
                'UNIQUE_RAW_UA_2',
                'UNIQUE_RAW_UA_3',
            ]) {
                assert.equal(
                    statsRaw.includes(secret),
                    false,
                    `GET /api/admin/stats leaked sensitive push data: ${secret}`,
                );
            }
            const statsJson = JSON.parse(statsRaw);
            const statsById = new Map(statsJson.users.map((u) => [u.id, u]));
            assert.equal(statsById.get(1).pushDevices, 3);
            assert.deepEqual(statsById.get(1).pushPlatforms, [
                'Desktop',
                'iPhone',
            ]);
            assert.equal(statsById.get(1).lastPushAt, u1LatestTs);
            assert.equal(statsById.get(2).pushDevices, 1);
            assert.deepEqual(statsById.get(2).pushPlatforms, ['Android']);
            assert.equal(statsById.get(2).lastPushAt, u2DateObj.toISOString());
            assert.equal(statsById.get(3).pushDevices, 0);
            assert.deepEqual(statsById.get(3).pushPlatforms, []);
            assert.equal(statsById.get(3).lastPushAt, null);
            assert.equal(statsJson.totals.pushUsers, 2);
            assert.equal(statsJson.totals.pushDevices, 4);
        });
    } finally {
        pool.query = origPoolQuery;
    }
});

test('Test Push: buildTestPushPayload, sendTestPushForUser (isolation, endpoint filter, auto-prune, RU/EN), and POST /api/push/test (503/404/200/502/429)', async () => {
    // 1. RU & EN payload construction + appName sanitization
    assert.deepEqual(
        buildTestPushPayload({
            appName: '  Семейная\r\nгалерея\u0000  ',
            language: 'ru',
        }),
        {
            title: 'Семейная галерея',
            body: 'Уведомления работают на этом устройстве!',
            url: '/',
            tag: 'pg-push-test',
        },
    );
    assert.deepEqual(
        buildTestPushPayload({
            appName: 'Family Gallery',
            language: 'en',
        }),
        {
            title: 'Family Gallery',
            body: 'Notifications are working on this device!',
            url: '/',
            tag: 'pg-push-test',
        },
    );
    assert.deepEqual(buildTestPushPayload({ appName: '', language: 'en' }), {
        title: 'Private Gallery',
        body: 'Notifications are working on this device!',
        url: '/',
        tag: 'pg-push-test',
    });

    // 2. sendTestPushForUser unit & security tests
    const users = new Map([
        ['10', { id: 10, is_active: true }],
        ['11', { id: 11, is_active: true }],
        ['13', { id: 13, is_active: false }],
    ]);
    const subs = new Map([
        [
            'sub-10-a',
            {
                id: 'sub-10-a',
                user_id: '10',
                endpoint: 'https://fcm.googleapis.com/fcm/send/u10-dev-a',
                p256dh: VALID_P256DH,
                auth: VALID_AUTH,
            },
        ],
        [
            'sub-10-b',
            {
                id: 'sub-10-b',
                user_id: '10',
                endpoint: 'https://fcm.googleapis.com/fcm/send/u10-dev-b',
                p256dh: VALID_P256DH,
                auth: VALID_AUTH,
            },
        ],
        [
            'sub-10-expired',
            {
                id: 'sub-10-expired',
                user_id: '10',
                endpoint: 'https://fcm.googleapis.com/fcm/send/u10-expired',
                p256dh: VALID_P256DH,
                auth: VALID_AUTH,
            },
        ],
        [
            'sub-11-victim',
            {
                id: 'sub-11-victim',
                user_id: '11',
                endpoint: 'https://fcm.googleapis.com/fcm/send/u11-victim',
                p256dh: VALID_P256DH,
                auth: VALID_AUTH,
            },
        ],
        [
            'sub-13-inactive',
            {
                id: 'sub-13-inactive',
                user_id: '13',
                endpoint: 'https://fcm.googleapis.com/fcm/send/u13-inactive',
                p256dh: VALID_P256DH,
                auth: VALID_AUTH,
            },
        ],
    ]);

    let dbQueries = 0;
    const mockQuery = async (sql, params = []) => {
        dbQueries += 1;
        const q = String(sql).replace(/\s+/g, ' ').trim();
        if (
            q.includes(
                'FROM public.push_subscriptions ps INNER JOIN public.users u ON u.id::text = ps.user_id',
            )
        ) {
            const [userId, endpointFilter] = params;
            const rows = Array.from(subs.values()).filter((s) => {
                const u = users.get(s.user_id);
                if (!u || u.is_active !== true) {
                    return false;
                }
                if (s.user_id !== String(userId)) {
                    return false;
                }
                if (endpointFilter && s.endpoint !== endpointFilter) {
                    return false;
                }
                return true;
            });
            return { rows, rowCount: rows.length };
        }
        if (
            q.startsWith('DELETE FROM public.push_subscriptions WHERE id = $1')
        ) {
            const deleted = subs.delete(params[0]) ? 1 : 0;
            return { rows: [], rowCount: deleted };
        }
        throw new Error(`Unexpected SQL in test push DB: ${q}`);
    };

    const delivered = [];
    const basePushDeps = {
        query: mockQuery,
        ensureSchema: async () => {},
        getVapidConfig: async () => ({
            enabled: true,
            publicKey: 'pub-test',
            privateKey: 'priv-test',
            subject: 'mailto:noreply@example.com',
        }),
        getAppConfig: async () => ({
            appName: 'Family Gallery',
            appShortName: 'Gallery',
            language: 'en',
        }),
        sendNotification: async (sub, payloadJson) => {
            if (sub.endpoint.includes('u10-expired')) {
                const err = new Error('Gone');
                err.statusCode = 410;
                throw err;
            }
            delivered.push({
                endpoint: sub.endpoint,
                payload: JSON.parse(payloadJson),
            });
        },
    };

    // A. Disabled VAPID returns enabled: false without touching DB
    dbQueries = 0;
    const disabledRes = await sendTestPushForUser(
        { userId: 10 },
        {
            ...basePushDeps,
            getVapidConfig: async () => ({
                enabled: false,
                publicKey: null,
                privateKey: null,
                subject: null,
            }),
        },
    );
    assert.deepEqual(disabledRes, {
        enabled: false,
        sent: 0,
        expired: 0,
        failed: 0,
        total: 0,
    });
    assert.equal(dbQueries, 0);

    // B. Strict user isolation: user 10 CANNOT target user 11's subscription endpoint!
    const crossUserRes = await sendTestPushForUser(
        {
            userId: 10,
            endpoint: 'https://fcm.googleapis.com/fcm/send/u11-victim',
        },
        basePushDeps,
    );
    assert.deepEqual(crossUserRes, {
        enabled: true,
        sent: 0,
        expired: 0,
        failed: 0,
        total: 0,
    });
    assert.equal(delivered.length, 0);

    // C. Inactive user (13) gets total: 0 and zero pushes
    const inactiveRes = await sendTestPushForUser({ userId: 13 }, basePushDeps);
    assert.deepEqual(inactiveRes, {
        enabled: true,
        sent: 0,
        expired: 0,
        failed: 0,
        total: 0,
    });
    assert.equal(delivered.length, 0);

    // D. Optional endpoint filter (with URL normalization) sends strictly to that 1 device in EN
    const filteredRes = await sendTestPushForUser(
        {
            userId: 10,
            endpoint: 'https://FCM.GOOGLEAPIS.COM:443/fcm/send/u10-dev-a',
        },
        basePushDeps,
    );
    assert.deepEqual(filteredRes, {
        enabled: true,
        sent: 1,
        expired: 0,
        failed: 0,
        total: 1,
    });
    assert.equal(delivered.length, 1);
    assert.equal(
        delivered[0].endpoint,
        'https://fcm.googleapis.com/fcm/send/u10-dev-a',
    );
    assert.deepEqual(delivered[0].payload, {
        title: 'Family Gallery',
        body: 'Notifications are working on this device!',
        url: '/',
        tag: 'pg-push-test',
    });

    // E. Without endpoint filter: sends to all user 10 devices in RU and auto-prunes expired 410!
    delivered.length = 0;
    const allDevicesRes = await sendTestPushForUser(
        { userId: 10 },
        {
            ...basePushDeps,
            getAppConfig: async () => ({
                appName: 'Семейная галерея',
                appShortName: 'Галерея',
                language: 'ru',
            }),
        },
    );
    assert.deepEqual(allDevicesRes, {
        enabled: true,
        sent: 2,
        expired: 1,
        failed: 0,
        total: 3,
    });
    assert.equal(subs.has('sub-10-expired'), false);
    assert.equal(delivered.length, 2);
    assert.equal(
        delivered[0].payload.body,
        'Уведомления работают на этом устройстве!',
    );
    assert.equal(
        delivered.some((d) => d.endpoint.includes('u11-victim')),
        false,
    );

    // 3. HTTP POST /api/push/test statuses (503, 404, 400, 200, 502) & 5-per-5m rate limit (429)
    let mode = 'ok';
    const loggedActions = [];
    const seenCalls = [];

    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        req.session = {
            user: {
                id: 42,
                username: 'tester',
                email: 'tester@example.com',
                role: 'user',
            },
        };
        next();
    });
    app.use(
        '/api/push',
        createPushRouter({
            logAction: (_req, action, details, opts) => {
                loggedActions.push({ action, details, opts });
            },
            sendTestPushForUser: async (args) => {
                seenCalls.push(args);
                if (mode === 'disabled') {
                    return {
                        enabled: false,
                        sent: 0,
                        expired: 0,
                        failed: 0,
                        total: 0,
                    };
                }
                if (mode === 'missing') {
                    return {
                        enabled: true,
                        sent: 0,
                        expired: 0,
                        failed: 0,
                        total: 0,
                    };
                }
                if (mode === 'failed') {
                    return {
                        enabled: true,
                        sent: 0,
                        expired: 1,
                        failed: 1,
                        total: 2,
                    };
                }
                return {
                    enabled: true,
                    sent: 1,
                    expired: 0,
                    failed: 0,
                    total: 1,
                };
            },
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        // Request 1: disabled -> 503
        mode = 'disabled';
        const r503 = await fetch(`${baseUrl}/api/push/test`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
        });
        assert.equal(r503.status, 503);
        assert.equal(r503.headers.get('cache-control'), 'no-store');

        // Request 2: missing subscription -> 404 with exact localized message
        mode = 'missing';
        const r404 = await fetch(`${baseUrl}/api/push/test`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
        });
        assert.equal(r404.status, 404);
        const r404Json = await r404.json();
        assert.equal(r404Json.message, 'Подписка на уведомления не найдена');

        // Request 3: non-string endpoint -> 400
        mode = 'ok';
        const r400 = await fetch(`${baseUrl}/api/push/test`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ endpoint: 12345 }),
        });
        assert.equal(r400.status, 400);

        // Request 4: delivered -> 200 + endpoint normalized + audit logged (no endpoint leaked!)
        mode = 'ok';
        const r200 = await fetch(`${baseUrl}/api/push/test`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                endpoint: 'https://FCM.GOOGLEAPIS.COM:443/fcm/send/dev-42',
            }),
        });
        assert.equal(r200.status, 200);
        const r200Json = await r200.json();
        assert.equal(r200Json.status, 'success');
        assert.equal(r200Json.sent, 1);
        assert.equal(r200Json.expired, 0);
        assert.equal(r200Json.failed, 0);
        assert.equal(r200Json.total, 1);
        assert.deepEqual(seenCalls.at(-1), {
            userId: 42,
            endpoint: 'https://fcm.googleapis.com/fcm/send/dev-42',
        });
        assert.equal(loggedActions.length, 1);
        assert.equal(loggedActions[0].action, 'Тестовое push-уведомление');
        assert.equal(loggedActions[0].opts.notify, false);
        assert.equal(loggedActions[0].opts.category, 'activity');
        assert.equal(
            JSON.stringify(loggedActions[0]).includes('dev-42'),
            false,
        );

        // Request 5: delivery failed -> 502 with exact localized message
        mode = 'failed';
        const r502 = await fetch(`${baseUrl}/api/push/test`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
        });
        assert.equal(r502.status, 502);
        const r502Json = await r502.json();
        assert.equal(
            r502Json.message,
            'Не удалось доставить тестовое уведомление',
        );
        assert.equal(r502Json.expired, 1);
        assert.equal(r502Json.failed, 1);
        assert.equal(r502Json.total, 2);

        // Request 6: exceeds dedicated 5 req / 5 min rate limiter -> 429 + Retry-After + no-store
        mode = 'ok';
        const r429 = await fetch(`${baseUrl}/api/push/test`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
        });
        assert.equal(r429.status, 429);
        assert.ok(Number(r429.headers.get('retry-after')) > 0);
        assert.equal(r429.headers.get('cache-control'), 'no-store');
    });

    // 4. resolveLogOutcome honors explicit 'ok' / 'fail' overrides and falls back to outcomeOf()
    assert.equal(
        resolveLogOutcome('Тестовое push-уведомление', 'fail'),
        'fail',
    );
    assert.equal(resolveLogOutcome('Тестовое push-уведомление', 'ok'), 'ok');
    assert.equal(resolveLogOutcome('Тестовое push-уведомление'), null);
    assert.equal(resolveLogOutcome('Тестовое push-уведомление', 'bogus'), null);
    assert.equal(resolveLogOutcome('✅ Успешный вход'), 'ok');
    assert.equal(resolveLogOutcome('❌ Ошибка входа'), 'fail');
});

test('POST /api/admin/users/:id/revoke-sessions revokes sessions, bumps session_version, clears auth cache, and revokes push/upload tokens (including when session table is missing)', async () => {
    const bumpedVersionUserIds = [];
    const revokedSessionUserIds = [];
    const invalidatedCacheUserIds = [];
    const revokedPushUserIds = [];
    const revokedTokenUserIds = [];
    const auditEvents = [];
    let simulateMissingSessionTable = false;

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
    app.use(
        '/api/admin',
        createAdminRouter({
            query: async (sql, params) => {
                if (sql.includes('SET session_version')) {
                    bumpedVersionUserIds.push(params[0]);
                    return { rowCount: 1 };
                }
                if (sql.includes('DELETE FROM "session"')) {
                    if (simulateMissingSessionTable) {
                        const err = new Error(
                            'relation "session" does not exist',
                        );
                        err.code = '42P01';
                        throw err;
                    }
                    revokedSessionUserIds.push(params[0]);
                    return { rowCount: 3 };
                }
                throw new Error(`Unexpected SQL: ${sql}`);
            },
            invalidateUserAuthCache: async (uid) => {
                invalidatedCacheUserIds.push(uid);
            },
            deletePushSubscriptionsForUser: async (uid) => {
                revokedPushUserIds.push(uid);
                return 2;
            },
            revokeAllUploadTokensForUser: async (uid) => {
                revokedTokenUserIds.push(uid);
                return 1;
            },
            logAction: (_req, action, details, opts) => {
                auditEvents.push({ action, details, opts });
            },
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        // Normal path: bumps session_version, revokes sessions + auth cache + push + upload tokens
        const res = await fetch(
            `${baseUrl}/api/admin/users/42/revoke-sessions`,
            {
                method: 'POST',
            },
        );
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.status, 'success');
        assert.equal(body.revoked, 3);
        assert.deepEqual(bumpedVersionUserIds, [42]);
        assert.deepEqual(revokedSessionUserIds, ['42']);
        assert.deepEqual(invalidatedCacheUserIds, [42]);
        assert.deepEqual(revokedPushUserIds, [42]);
        assert.deepEqual(revokedTokenUserIds, [42]);
        assert.equal(auditEvents.length, 1);
        assert.equal(auditEvents[0].opts.category, 'security');

        // Fresh DB without "session" table (42P01): STILL bumps version, clears cache, revokes push/tokens, AND writes audit log!
        simulateMissingSessionTable = true;
        const res42p01 = await fetch(
            `${baseUrl}/api/admin/users/77/revoke-sessions`,
            { method: 'POST' },
        );
        assert.equal(res42p01.status, 200);
        const body42p01 = await res42p01.json();
        assert.equal(body42p01.revoked, 0);
        assert.deepEqual(bumpedVersionUserIds, [42, 77]);
        assert.deepEqual(invalidatedCacheUserIds, [42, 77]);
        assert.deepEqual(revokedPushUserIds, [42, 77]);
        assert.deepEqual(revokedTokenUserIds, [42, 77]);
        assert.equal(auditEvents.length, 2);
    });
});

test('Plaintext vapid_private_key auto-migrates to enc:v1: when VAPID_ENCRYPTION_KEY is configured, survives UPDATE errors, and Punycode .рф works in VAPID subject / PUSH_ALLOWED_HOSTS', async () => {
    resetVapidCacheForTests();
    const encKey = 'a'.repeat(64);
    const legacyPlainPrivate = 'LegacyPlainVapidPrivateKey_987654321';
    const settings = new Map([
        ['vapid_public_key', 'LegacyPublicVapidKey_123456'],
        ['vapid_private_key', legacyPlainPrivate],
    ]);
    let updateCalls = 0;

    const migrated = await getVapidConfig({
        ensureSchema: async () => {},
        env: {
            WEB_PUSH_ENABLED: 'true',
            SERVER_NAME: 'галерея.рф',
            VAPID_ENCRYPTION_KEY: encKey,
        },
        query: async (sql, params = []) => {
            const q = String(sql).replace(/\s+/g, ' ').trim();
            if (q.startsWith('SELECT key, value FROM public.app_settings')) {
                return {
                    rows: Array.from(settings.entries()).map(
                        ([key, value]) => ({ key, value }),
                    ),
                };
            }
            if (q.startsWith('UPDATE public.app_settings')) {
                updateCalls += 1;
                const [key, nextVal, expectedPrev] = params;
                if (settings.get(key) === expectedPrev) {
                    settings.set(key, nextVal);
                    return { rowCount: 1 };
                }
                return { rowCount: 0 };
            }
            throw new Error(`Unexpected SQL: ${q}`);
        },
    });

    assert.equal(migrated.enabled, true);
    assert.equal(migrated.publicKey, 'LegacyPublicVapidKey_123456');
    assert.equal(migrated.privateKey, legacyPlainPrivate);
    assert.equal(migrated.subject, 'mailto:noreply@xn--80afha2a5a3h.xn--p1ai');
    assert.equal(updateCalls, 1);

    const storedAfter = settings.get('vapid_private_key');
    assert.ok(storedAfter.startsWith('enc:v1:'));
    assert.equal(storedAfter.includes(legacyPlainPrivate), false);
    assert.equal(
        decryptVapidPrivateKey(storedAfter, { VAPID_ENCRYPTION_KEY: encKey }),
        legacyPlainPrivate,
    );

    // Subsequent load sees enc:v1: and does NOT re-run UPDATE
    const secondLoad = await getVapidConfig({
        ensureSchema: async () => {},
        env: {
            WEB_PUSH_ENABLED: 'true',
            SERVER_NAME: 'xn--80afha2a5a3h.xn--p1ai',
            VAPID_ENCRYPTION_KEY: encKey,
        },
        query: async (sql) => {
            const q = String(sql).replace(/\s+/g, ' ').trim();
            if (q.startsWith('SELECT key, value FROM public.app_settings')) {
                return {
                    rows: Array.from(settings.entries()).map(
                        ([key, value]) => ({ key, value }),
                    ),
                };
            }
            throw new Error(`Should not UPDATE already encrypted key: ${q}`);
        },
    });
    assert.equal(secondLoad.privateKey, legacyPlainPrivate);

    // Best-effort fallback: if UPDATE fails (e.g. read-only DB role), loading still succeeds!
    const fallbackLoaded = await getVapidConfig({
        ensureSchema: async () => {},
        env: {
            WEB_PUSH_ENABLED: 'true',
            SERVER_NAME: 'gallery.example.org',
            VAPID_ENCRYPTION_KEY: encKey,
        },
        query: async (sql) => {
            const q = String(sql).replace(/\s+/g, ' ').trim();
            if (q.startsWith('SELECT key, value FROM public.app_settings')) {
                return {
                    rows: [
                        { key: 'vapid_public_key', value: 'PubFallback' },
                        {
                            key: 'vapid_private_key',
                            value: legacyPlainPrivate,
                        },
                    ],
                };
            }
            throw new Error('permission denied for table app_settings');
        },
    });
    assert.equal(fallbackLoaded.enabled, true);
    assert.equal(fallbackLoaded.privateKey, legacyPlainPrivate);

    // Punycode .рф support in resolveVapidSubject & PUSH_ALLOWED_HOSTS
    assert.equal(
        resolveVapidSubject({ SERVER_NAME: 'xn--e1aon0cp.xn--p1ai' }),
        'mailto:noreply@xn--e1aon0cp.xn--p1ai',
    );
    assert.equal(
        validatePushSubscription(
            {
                endpoint: 'https://relay.push.xn--p1ai/send/123',
                keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
            },
            { env: { PUSH_ALLOWED_HOSTS: '.push.xn--p1ai' } },
        ).ok,
        true,
    );
});

test('Review #15 & #16: push flush retries transient 503 blips (up to 3 retries / 15m), enforces LIMIT 5 and lease_token fencing against stale workers', async () => {
    const nowBase = Date.parse('2026-12-28T12:00:00.000Z');
    const subs = [
        {
            id: 'sub-fam',
            user_id: '11',
            endpoint: 'https://fcm.googleapis.com/fcm/send/fam-11',
            p256dh: VALID_P256DH,
            auth: VALID_AUTH,
        },
        {
            id: 'sub-up',
            user_id: '10',
            endpoint: 'https://fcm.googleapis.com/fcm/send/up-10',
            p256dh: VALID_P256DH,
            auth: VALID_AUTH,
        },
    ];

    const makeBaseDeps = (queryFn, extra = {}) => ({
        query: queryFn,
        ensureSchema: async () => {},
        getFoldersWithActiveJobs: async () => new Set(),
        getFoldersWithActiveUploadSessions: async () => new Set(),
        getVapidConfig: async () => ({
            enabled: true,
            publicKey: 'pub',
            privateKey: 'priv',
            subject: 'mailto:noreply@example.com',
        }),
        appName: 'Gallery',
        language: 'en',
        now: () => nowBase,
        ...extra,
    });

    // 1. #15 Transient 503 with retry_count < 3 and age < 15 min -> keeps row with retry_count+1, ready_at + 60s, clears lease
    {
        let claimSql = '';
        let retrySql = '';
        let retryParams = null;
        let deleteCalled = false;
        const row = {
            id: 901,
            folder_path: '2026/trip',
            uploader_user_id: '10',
            uploader_name: 'Anna',
            photo_count: 1,
            video_count: 0,
            family_photo_count: 1,
            family_video_count: 0,
            notify_family: true,
            retry_count: 0,
            lease_token: null,
            created_at: new Date(nowBase - 60_000).toISOString(),
        };

        const res = await flushReadyPushBatches(
            makeBaseDeps(
                async (sql, params = []) => {
                    if (sql.includes('WITH due AS')) {
                        claimSql = sql;
                        row.lease_token = params[3];
                        return { rows: [{ ...row }] };
                    }
                    if (sql.includes('FROM public.cards')) {
                        return { rows: [{ path: '2026/trip', title: 'Trip' }] };
                    }
                    if (sql.includes('FROM public.push_subscriptions')) {
                        return { rows: [subs[0]] };
                    }
                    if (
                        sql.includes(
                            'DELETE FROM public.push_notifications_queue',
                        )
                    ) {
                        deleteCalled = true;
                        return { rowCount: 1 };
                    }
                    if (sql.includes('SET retry_count = retry_count + 1')) {
                        retrySql = sql;
                        retryParams = params;
                        row.retry_count += 1;
                        row.locked_until = null;
                        row.lease_token = null;
                        return { rowCount: 1 };
                    }
                    throw new Error(`Unexpected SQL: ${sql}`);
                },
                {
                    leaseToken: 'lease-worker-a',
                    sendNotification: async () => {
                        const err = new Error('Service Unavailable');
                        err.statusCode = 503;
                        throw err;
                    },
                },
            ),
        );

        assert.match(claimSql, /\bLIMIT\s+5\b/);
        assert.match(claimSql, /lease_token\s*=\s*\$4/);
        assert.match(claimSql, /retry_count\s*=\s*0/);
        assert.equal(deleteCalled, false);
        assert.match(
            retrySql,
            /ready_at\s*=\s*NOW\(\)\s*\+\s*INTERVAL\s*'60 seconds'/i,
        );
        assert.match(retrySql, /locked_until\s*=\s*NULL/i);
        assert.match(retrySql, /lease_token\s*=\s*NULL/i);
        assert.match(retrySql, /AND\s+lease_token\s*=\s*\$2/i);
        assert.deepEqual(retryParams, [901, 'lease-worker-a']);
        assert.equal(res.failed, 1);
        assert.equal(res.sent, 0);
        assert.equal(res.retried, 1);
        assert.equal(res.batches, 0);
        assert.equal(row.retry_count, 1);
    }

    // 2. #15 Exhausted retries (retry_count >= 3) OR expired age (>= 15 min) OR partial success -> deletes row (no infinite retry / no dupes)
    for (const scenario of [
        {
            label: 'retry_count exhausted',
            retry_count: PUSH_BATCH_MAX_RETRIES,
            ageMs: 60_000,
            recipients: [subs[0]],
            failEndpoints: new Set(['fam-11']),
        },
        {
            label: 'row older than 15 minutes',
            retry_count: 0,
            ageMs: PUSH_BATCH_MAX_RETRY_AGE_MS + 1000,
            recipients: [subs[0]],
            failEndpoints: new Set(['fam-11']),
        },
        {
            label: 'partial success (1 sent, 1 failed)',
            retry_count: 0,
            ageMs: 60_000,
            recipients: subs,
            failEndpoints: new Set(['fam-11']),
        },
    ]) {
        let deleted = false;
        let retryUpdated = false;
        await flushReadyPushBatches(
            makeBaseDeps(
                async (sql, params = []) => {
                    if (sql.includes('WITH due AS')) {
                        return {
                            rows: [
                                {
                                    id: 902,
                                    folder_path: '2026/trip',
                                    uploader_user_id: '10',
                                    uploader_name: 'Anna',
                                    photo_count: 1,
                                    video_count: 0,
                                    family_photo_count: 1,
                                    family_video_count: 0,
                                    notify_family: true,
                                    retry_count: scenario.retry_count,
                                    lease_token: params[3],
                                    created_at: new Date(
                                        nowBase - scenario.ageMs,
                                    ).toISOString(),
                                },
                            ],
                        };
                    }
                    if (sql.includes('FROM public.cards')) {
                        return { rows: [{ path: '2026/trip', title: 'Trip' }] };
                    }
                    if (sql.includes('FROM public.push_subscriptions')) {
                        return { rows: scenario.recipients };
                    }
                    if (sql.includes('SET retry_count = retry_count + 1')) {
                        retryUpdated = true;
                        return { rowCount: 1 };
                    }
                    if (
                        sql.includes(
                            'DELETE FROM public.push_notifications_queue',
                        )
                    ) {
                        deleted = true;
                        return { rowCount: 1 };
                    }
                    throw new Error(
                        `Unexpected SQL in ${scenario.label}: ${sql}`,
                    );
                },
                {
                    leaseToken: 'lease-final',
                    sendNotification: async (sub) => {
                        for (const marker of scenario.failEndpoints) {
                            if (sub.endpoint.includes(marker)) {
                                const err = new Error('503');
                                err.statusCode = 503;
                                throw err;
                            }
                        }
                    },
                },
            ),
        );
        assert.equal(
            retryUpdated,
            false,
            `Should not retry for: ${scenario.label}`,
        );
        assert.equal(deleted, true, `Should delete row for: ${scenario.label}`);
    }

    // 3. #16 Stale worker whose lease was reclaimed by Worker B CANNOT delete or overwrite Worker B's row!
    {
        const sharedRow = {
            id: 903,
            folder_path: '2026/trip',
            uploader_user_id: '10',
            uploader_name: 'Anna',
            photo_count: 2,
            video_count: 0,
            family_photo_count: 2,
            family_video_count: 0,
            notify_family: true,
            retry_count: 0,
            lease_token: 'lease-worker-a',
            locked_until: new Date(nowBase + 300_000).toISOString(),
            created_at: new Date(nowBase - 30_000).toISOString(),
        };
        let rowDeleted = false;
        let rowUpdated = false;
        let deleteLeaseCheckSeen = false;
        let updateLeaseCheckSeen = false;

        const staleRes = await flushReadyPushBatches(
            makeBaseDeps(
                async (sql, params = []) => {
                    if (sql.includes('WITH due AS')) {
                        return { rows: [{ ...sharedRow }] };
                    }
                    if (sql.includes('FROM public.cards')) {
                        return { rows: [{ path: '2026/trip', title: 'Trip' }] };
                    }
                    if (sql.includes('FROM public.push_subscriptions')) {
                        return { rows: [subs[1]] };
                    }
                    if (
                        sql.includes(
                            'DELETE FROM public.push_notifications_queue',
                        )
                    ) {
                        deleteLeaseCheckSeen =
                            /AND\s+lease_token\s*=\s*\$4/i.test(sql);
                        if (sharedRow.lease_token === params[3]) {
                            rowDeleted = true;
                            return { rowCount: 1 };
                        }
                        return { rowCount: 0 };
                    }
                    if (
                        sql.includes('UPDATE public.push_notifications_queue')
                    ) {
                        updateLeaseCheckSeen =
                            /AND\s+lease_token\s*=\s*\$6/i.test(sql);
                        if (sharedRow.lease_token === params[5]) {
                            rowUpdated = true;
                            return { rowCount: 1 };
                        }
                        return { rowCount: 0 };
                    }
                    throw new Error(`Unexpected SQL: ${sql}`);
                },
                {
                    leaseToken: 'lease-worker-a',
                    sendNotification: async () => {
                        // Simulate lease expiry + Worker B reclaiming row & new upload arriving
                        sharedRow.lease_token = 'lease-worker-b';
                        sharedRow.photo_count = 3;
                    },
                },
            ),
        );

        assert.equal(deleteLeaseCheckSeen, true);
        assert.equal(updateLeaseCheckSeen, true);
        assert.equal(
            rowDeleted,
            false,
            'Stale Worker A must NOT delete Worker B row',
        );
        assert.equal(
            rowUpdated,
            false,
            'Stale Worker A must NOT decrement Worker B row',
        );
        assert.equal(sharedRow.photo_count, 3);
        assert.equal(sharedRow.lease_token, 'lease-worker-b');
        assert.equal(staleRes.batches, 0);
    }
});

after(async () => {
    await pool.end().catch(() => {});
});
