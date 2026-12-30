import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import pool from '../db.js';
import {
    CAPTION_PUSH_COOLDOWN_MS,
    DEFAULT_PUSH_PREFERENCES,
    MAX_CAPTION_COOLDOWN_ENTRIES,
    PUSH_PREFERENCE_KEYS,
    buildCaptionNotificationPayload,
    buildPushNotificationPayload,
    deletePushPreferencesForUser,
    flushReadyPushBatches,
    getCaptionCooldownSizeForTests,
    getPushPreferencesForUser,
    normalizePushPreferences,
    notifyMediaCaption,
    resetCaptionCooldownForTests,
    sendTestPushForUser,
    upsertPushPreferencesForUser,
    validatePushPreferencesPatch,
} from '../utils/pushService.js';
import { createPushRouter } from '../routes/push.js';
import { setMediaCaption } from '../utils/mediaDimensions.js';
import { createGalleryRouter } from '../routes/gallery.js';
import usersRoutes from '../routes/users.js';

after(async () => {
    await pool.end().catch(() => {});
});

function generateValidPushKeys() {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
    return {
        p256dh: ecdh.getPublicKey().toString('base64url'),
        auth: crypto.randomBytes(16).toString('base64url'),
    };
}

const VALID_PUSH_KEYS = generateValidPushKeys();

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

function createPrefsMockDb() {
    const rows = new Map(); // userId -> { new_media, guest_drops, own_uploads_done, captions, updated_at }
    const sqlLog = [];

    const query = async (sql, params = []) => {
        const q = String(sql).replace(/\s+/g, ' ').trim();
        sqlLog.push({ sql: q, params: [...params] });

        if (
            q.startsWith(
                'SELECT new_media, guest_drops, own_uploads_done, captions FROM public.user_push_preferences',
            )
        ) {
            const row = rows.get(String(params[0]));
            return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
        }

        if (q.startsWith('INSERT INTO public.user_push_preferences')) {
            const [userId, newMedia, guestDrops, ownUploadsDone, captions] =
                params;
            const key = String(userId);
            const prev = rows.get(key);
            const next = prev
                ? {
                      new_media: newMedia !== null ? newMedia : prev.new_media,
                      guest_drops:
                          guestDrops !== null ? guestDrops : prev.guest_drops,
                      own_uploads_done:
                          ownUploadsDone !== null
                              ? ownUploadsDone
                              : prev.own_uploads_done,
                      captions: captions !== null ? captions : prev.captions,
                      updated_at: new Date().toISOString(),
                  }
                : {
                      new_media: newMedia !== null ? newMedia : true,
                      guest_drops: guestDrops !== null ? guestDrops : true,
                      own_uploads_done:
                          ownUploadsDone !== null ? ownUploadsDone : true,
                      captions: captions !== null ? captions : false,
                      updated_at: new Date().toISOString(),
                  };
            rows.set(key, next);
            return { rows: [{ ...next }], rowCount: 1 };
        }

        if (q.startsWith('DELETE FROM public.user_push_preferences')) {
            const existed = rows.delete(String(params[0]));
            return { rows: [], rowCount: existed ? 1 : 0 };
        }

        throw new Error(`Unexpected SQL in prefs mock DB: ${q}`);
    };

    return { rows, sqlLog, query };
}

// =========================================================================
// 1. Schema DDL Parity & Advisory Lock Registry (732910460)
// =========================================================================

test('V5 schema parity: 01-create-tables.sql and schema.js define user_push_preferences, partial captions index, and lock 732910460 with zero collisions', async () => {
    const backendRoot = process.cwd();
    const repoRoot = path.resolve(backendRoot, '..');
    const [initSql, schemaJs] = await Promise.all([
        fs.readFile(
            path.join(repoRoot, 'db', 'init', '01-create-tables.sql'),
            'utf8',
        ),
        fs.readFile(path.join(backendRoot, 'utils', 'schema.js'), 'utf8'),
    ]);

    for (const [label, src] of [
        ['01-create-tables.sql', initSql],
        ['schema.js', schemaJs],
    ]) {
        assert.match(
            src,
            /CREATE TABLE IF NOT EXISTS public\.user_push_preferences/,
            `${label} must define public.user_push_preferences`,
        );
        assert.match(
            src,
            /user_id text PRIMARY KEY/,
            `${label} must define user_id text PRIMARY KEY`,
        );
        assert.match(
            src,
            /new_media boolean NOT NULL DEFAULT true/,
            `${label} must define new_media boolean NOT NULL DEFAULT true`,
        );
        assert.match(
            src,
            /guest_drops boolean NOT NULL DEFAULT true/,
            `${label} must define guest_drops boolean NOT NULL DEFAULT true`,
        );
        assert.match(
            src,
            /own_uploads_done boolean NOT NULL DEFAULT true/,
            `${label} must define own_uploads_done boolean NOT NULL DEFAULT true`,
        );
        assert.match(
            src,
            /captions boolean NOT NULL DEFAULT false/,
            `${label} must define captions boolean NOT NULL DEFAULT false`,
        );
        assert.match(
            src,
            /updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP/,
            `${label} must define updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP`,
        );
        assert.match(
            src,
            /CREATE INDEX IF NOT EXISTS idx_user_push_prefs_captions\s+ON public\.user_push_preferences \(user_id\)\s+WHERE captions = true/,
            `${label} must define partial index idx_user_push_prefs_captions`,
        );
        assert.equal(
            /CREATE EXTENSION|ALTER ROLE|SUPERUSER/i.test(src),
            false,
            `${label} must stay non-superuser PG_APP_USER safe`,
        );
    }

    assert.match(schemaJs, /732910460 = V5 user_push_preferences/);
    assert.match(schemaJs, /pg_advisory_xact_lock\(732910460\)/);

    const lockFiles = [
        'utils/schema.js',
        'utils/placesStore.js',
        'utils/cardsStore.js',
        'utils/jobQueue.js',
        'utils/dbBackup.js',
        'utils/pushService.js',
        'routes/users.js',
        'routes/galleryEdit.js',
    ];
    const seen = new Map();
    for (const rel of lockFiles) {
        const text = await fs.readFile(path.join(backendRoot, rel), 'utf8');
        for (const m of text.matchAll(
            /(?:LOCK_(?:ID|KEY)\s*=\s*|pg_advisory_xact_lock\()(\d{7,10})\b/g,
        )) {
            const id = m[1];
            assert.equal(
                seen.has(id),
                false,
                `Advisory lock ${id} collides between ${seen.get(id)} and ${rel}`,
            );
            seen.set(id, rel);
        }
    }
    assert.equal(seen.get('732910460'), 'utils/schema.js');
});

// =========================================================================
// 2. Validation, Normalization & DB Store Helpers
// =========================================================================

test('validatePushPreferencesPatch, normalizePushPreferences, and DB store helpers enforce strict contract', async () => {
    assert.deepEqual(DEFAULT_PUSH_PREFERENCES, {
        newMedia: true,
        guestDrops: true,
        ownUploadsDone: true,
        captions: false,
    });
    assert.deepEqual(PUSH_PREFERENCE_KEYS, [
        'newMedia',
        'guestDrops',
        'ownUploadsDone',
        'captions',
    ]);

    // Normalization from null, snake_case, camelCase, and partial rows
    assert.deepEqual(normalizePushPreferences(null), DEFAULT_PUSH_PREFERENCES);
    assert.deepEqual(
        normalizePushPreferences({
            new_media: false,
            guest_drops: true,
            own_uploads_done: false,
            captions: true,
        }),
        {
            newMedia: false,
            guestDrops: true,
            ownUploadsDone: false,
            captions: true,
        },
    );
    assert.deepEqual(
        normalizePushPreferences({ newMedia: false, captions: 'yes' }),
        {
            newMedia: false,
            guestDrops: true,
            ownUploadsDone: true,
            captions: false,
        },
    );

    // Strict patch validation rejects invalid shapes, empty objects, unknown keys, non-booleans
    for (const invalid of [
        null,
        undefined,
        [],
        'newMedia',
        42,
        {},
        { unknownKey: true },
        { newMedia: true, extra: false },
        { newMedia: 'true' },
        { guestDrops: 1 },
        { ownUploadsDone: null },
        { captions: undefined },
    ]) {
        const res = validatePushPreferencesPatch(invalid);
        assert.equal(
            res.ok,
            false,
            `Expected invalid patch to fail: ${JSON.stringify(invalid)}`,
        );
    }

    assert.deepEqual(validatePushPreferencesPatch({ captions: true }), {
        ok: true,
        patch: { captions: true },
    });
    assert.deepEqual(
        validatePushPreferencesPatch({
            newMedia: false,
            guestDrops: false,
            ownUploadsDone: false,
            captions: true,
        }),
        {
            ok: true,
            patch: {
                newMedia: false,
                guestDrops: false,
                ownUploadsDone: false,
                captions: true,
            },
        },
    );

    // Store helpers: defaults, atomic partial upsert, second partial merge, delete, 42P01 resilience
    const db = createPrefsMockDb();
    const deps = { query: db.query, ensureSchema: async () => {} };

    assert.deepEqual(
        await getPushPreferencesForUser(42, deps),
        DEFAULT_PUSH_PREFERENCES,
    );

    const firstSave = await upsertPushPreferencesForUser(
        42,
        { captions: true, newMedia: false },
        deps,
    );
    assert.deepEqual(firstSave, {
        newMedia: false,
        guestDrops: true,
        ownUploadsDone: true,
        captions: true,
    });

    // Second partial upsert updates ONLY guestDrops and preserves newMedia=false & captions=true
    const secondSave = await upsertPushPreferencesForUser(
        42,
        { guestDrops: false },
        deps,
    );
    assert.deepEqual(secondSave, {
        newMedia: false,
        guestDrops: false,
        ownUploadsDone: true,
        captions: true,
    });
    assert.deepEqual(await getPushPreferencesForUser(42, deps), secondSave);

    // Invalid patch throws INVALID_PUSH_PREFERENCES (400)
    await assert.rejects(
        () => upsertPushPreferencesForUser(42, { bogus: true }, deps),
        (err) =>
            err?.code === 'INVALID_PUSH_PREFERENCES' && err?.httpStatus === 400,
    );

    // Delete removes user row and returns count
    assert.equal(await deletePushPreferencesForUser(42, deps), 1);
    assert.equal(await deletePushPreferencesForUser(42, deps), 0);
    assert.deepEqual(
        await getPushPreferencesForUser(42, deps),
        DEFAULT_PUSH_PREFERENCES,
    );

    // 42P01 table-missing resilience
    const missingTableDeps = {
        ensureSchema: async () => {},
        query: async () => {
            const err = new Error('relation does not exist');
            err.code = '42P01';
            throw err;
        },
    };
    assert.deepEqual(
        await getPushPreferencesForUser(42, missingTableDeps),
        DEFAULT_PUSH_PREFERENCES,
    );
    assert.equal(await deletePushPreferencesForUser(42, missingTableDeps), 0);
});

// =========================================================================
// 3. HTTP /api/push Routes: config, GET/PUT preferences, subscribe w/ prefs, test bypass
// =========================================================================

test('HTTP /api/push routes: config embeds preferences, GET/PUT preferences validate & audit, subscribe persists optional preferences, test bypasses all muted prefs', async () => {
    const db = createPrefsMockDb();
    const savedSubs = new Map();
    const auditLogs = [];

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.session = {
            user: {
                id: Number(req.headers['x-test-uid'] || 42),
                username: 'tester',
                email: 'tester@example.com',
                role: 'editor',
            },
        };
        next();
    });

    const deliveredTests = [];
    app.use(
        '/api/push',
        createPushRouter({
            query: db.query,
            ensureSchema: async () => {},
            getVapidConfig: async () => ({
                enabled: true,
                publicKey: 'BTestVapidKeyV5',
                privateKey: 'priv',
                subject: 'mailto:noreply@example.com',
            }),
            listPushEndpointsForUser: async (uid) =>
                Array.from(savedSubs.get(String(uid)) || []),
            upsertPushSubscription: async ({ userId, endpoint }) => {
                const k = String(userId);
                if (!savedSubs.has(k)) {
                    savedSubs.set(k, new Set());
                }
                savedSubs.get(k).add(endpoint);
                return { id: crypto.randomUUID(), endpoint };
            },
            sendTestPushForUser: async ({ userId, endpoint }) => {
                // Uses real sendTestPushForUser against mocked push_subscriptions to prove pref bypass
                return sendTestPushForUser(
                    { userId, endpoint },
                    {
                        ensureSchema: async () => {},
                        getVapidConfig: async () => ({
                            enabled: true,
                            publicKey: 'pub',
                            privateKey: 'priv',
                            subject: 'mailto:noreply@example.com',
                        }),
                        appName: 'Gallery',
                        language: 'en',
                        query: async (sql, params) => {
                            if (
                                sql.includes('FROM public.push_subscriptions')
                            ) {
                                const eps = Array.from(
                                    savedSubs.get(String(params[0])) || [],
                                );
                                return {
                                    rows: eps.map((ep, idx) => ({
                                        id: `sub-${idx}`,
                                        user_id: String(params[0]),
                                        endpoint: ep,
                                        p256dh: VALID_PUSH_KEYS.p256dh,
                                        auth: VALID_PUSH_KEYS.auth,
                                    })),
                                };
                            }
                            return { rows: [], rowCount: 0 };
                        },
                        sendNotification: async (sub, payloadJson) => {
                            deliveredTests.push({
                                endpoint: sub.endpoint,
                                payload: JSON.parse(payloadJson),
                            });
                            return { statusCode: 201 };
                        },
                    },
                );
            },
            logAction: (_req, action, details, opts) => {
                auditLogs.push({ action, details, opts });
            },
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        // GET /api/push/config embeds default preferences + Cache-Control: no-store
        const cfgRes = await fetch(`${baseUrl}/api/push/config`);
        assert.equal(cfgRes.status, 200);
        assert.equal(cfgRes.headers.get('cache-control'), 'no-store');
        const cfgJson = await cfgRes.json();
        assert.deepEqual(cfgJson.preferences, DEFAULT_PUSH_PREFERENCES);

        // GET /api/push/preferences returns defaults
        const getPrefRes = await fetch(`${baseUrl}/api/push/preferences`);
        assert.equal(getPrefRes.status, 200);
        assert.equal(getPrefRes.headers.get('cache-control'), 'no-store');
        const getPrefJson = await getPrefRes.json();
        assert.deepEqual(getPrefJson.preferences, DEFAULT_PUSH_PREFERENCES);

        // PUT /api/push/preferences strict 400 checks
        for (const badBody of [
            {},
            { bogusKey: true },
            { newMedia: 'false' },
            { captions: 1 },
            ['captions'],
        ]) {
            const badRes = await fetch(`${baseUrl}/api/push/preferences`, {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(badBody),
            });
            assert.equal(
                badRes.status,
                400,
                `Expected 400 for body ${JSON.stringify(badBody)}`,
            );
            assert.equal(badRes.headers.get('cache-control'), 'no-store');
        }

        // PUT /api/push/preferences partial update persists + logs audit with notify: false
        const putRes = await fetch(`${baseUrl}/api/push/preferences`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ newMedia: false, captions: true }),
        });
        assert.equal(putRes.status, 200);
        const putJson = await putRes.json();
        assert.deepEqual(putJson.preferences, {
            newMedia: false,
            guestDrops: true,
            ownUploadsDone: true,
            captions: true,
        });
        assert.equal(auditLogs.length, 1);
        assert.equal(auditLogs[0].opts.notify, false);
        assert.equal(auditLogs[0].opts.category, 'activity');

        // GET /api/push/config reflects updated preferences immediately
        const cfgAfter = await (
            await fetch(`${baseUrl}/api/push/config`)
        ).json();
        assert.deepEqual(cfgAfter.preferences, putJson.preferences);

        // POST /api/push/subscribe with INVALID preferences returns 400 without saving subscription
        const badSubRes = await fetch(`${baseUrl}/api/push/subscribe`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                endpoint: 'https://fcm.googleapis.com/fcm/send/should-not-save',
                keys: VALID_PUSH_KEYS,
                preferences: { unknownFlag: true },
            }),
        });
        assert.equal(badSubRes.status, 400);
        assert.equal(savedSubs.has('42'), false);

        // POST /api/push/subscribe with ALL 4 preferences muted saves subscription + preferences
        const endpoint = 'https://fcm.googleapis.com/fcm/send/dev-v5-42';
        const subRes = await fetch(`${baseUrl}/api/push/subscribe`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                endpoint,
                keys: VALID_PUSH_KEYS,
                preferences: {
                    newMedia: false,
                    guestDrops: false,
                    ownUploadsDone: false,
                    captions: false,
                },
            }),
        });
        assert.equal(subRes.status, 201);
        const subJson = await subRes.json();
        assert.equal(subJson.subscribed, true);
        assert.equal(subJson.endpoint, endpoint);
        assert.deepEqual(subJson.preferences, {
            newMedia: false,
            guestDrops: false,
            ownUploadsDone: false,
            captions: false,
        });

        // POST /api/push/test MUST bypass all muted preferences and deliver!
        const testRes = await fetch(`${baseUrl}/api/push/test`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
        });
        assert.equal(testRes.status, 200);
        const testJson = await testRes.json();
        assert.equal(testJson.sent, 1);
        assert.equal(deliveredTests.length, 1);
        assert.equal(deliveredTests[0].payload.tag, 'pg-push-test');
    });
});

// =========================================================================
// 4. flushReadyPushBatches: newMedia, guestDrops, ownUploadsDone & empty-recipients clean delete
// =========================================================================

test('flushReadyPushBatches filters by newMedia, guestDrops (with guest-drop tag), ownUploadsDone, and cleanly deletes when all recipients are muted', async () => {
    const subs = [
        // Uploader (user 10): muted ownUploadsDone
        {
            id: 'sub-10',
            user_id: '10',
            endpoint: 'https://fcm.googleapis.com/fcm/send/u10',
            p256dh: VALID_PUSH_KEYS.p256dh,
            auth: VALID_PUSH_KEYS.auth,
            pref_new_media: true,
            pref_guest_drops: true,
            pref_own_uploads_done: false,
        },
        // Family member 11: muted newMedia, allows guestDrops
        {
            id: 'sub-11',
            user_id: '11',
            endpoint: 'https://fcm.googleapis.com/fcm/send/u11',
            p256dh: VALID_PUSH_KEYS.p256dh,
            auth: VALID_PUSH_KEYS.auth,
            pref_new_media: false,
            pref_guest_drops: true,
            pref_own_uploads_done: true,
        },
        // Family member 12: allows newMedia, muted guestDrops
        {
            id: 'sub-12',
            user_id: '12',
            endpoint: 'https://fcm.googleapis.com/fcm/send/u12',
            p256dh: VALID_PUSH_KEYS.p256dh,
            auth: VALID_PUSH_KEYS.auth,
            pref_new_media: true,
            pref_guest_drops: false,
            pref_own_uploads_done: true,
        },
        // Legacy mocked row without pref_* columns -> treated as allowed (!== false)
        {
            id: 'sub-13',
            user_id: '13',
            endpoint: 'https://fcm.googleapis.com/fcm/send/u13-legacy',
            p256dh: VALID_PUSH_KEYS.p256dh,
            auth: VALID_PUSH_KEYS.auth,
        },
    ];

    const runBatchScenario = async (batchRow, activeSubs) => {
        const delivered = [];
        const deletedIds = [];
        let subsSqlSeen = '';
        let retriedSqlSeen = false;

        const res = await flushReadyPushBatches({
            ensureSchema: async () => {},
            getFoldersWithActiveJobs: async () => new Set(),
            getFoldersWithActiveUploadSessions: async () => new Set(),
            getVapidConfig: async () => ({
                enabled: true,
                publicKey: 'pub',
                privateKey: 'priv',
                subject: 'mailto:noreply@example.com',
            }),
            appName: 'Family Gallery',
            language: 'en',
            query: async (sql, params = []) => {
                const q = String(sql).replace(/\s+/g, ' ').trim();
                if (q.startsWith('WITH due AS')) {
                    return {
                        rows: [{ ...batchRow, lease_token: params[3] }],
                        rowCount: 1,
                    };
                }
                if (q.startsWith('SELECT path, title FROM public.cards')) {
                    return {
                        rows: [{ path: '2026/trip', title: 'Summer Trip' }],
                        rowCount: 1,
                    };
                }
                if (q.includes('FROM public.push_subscriptions')) {
                    subsSqlSeen = q;
                    return { rows: activeSubs, rowCount: activeSubs.length };
                }
                if (
                    q.startsWith('DELETE FROM public.push_notifications_queue')
                ) {
                    deletedIds.push(params[0]);
                    return { rows: [], rowCount: 1 };
                }
                if (q.includes('SET retry_count = retry_count + 1')) {
                    retriedSqlSeen = true;
                    return { rows: [], rowCount: 1 };
                }
                throw new Error(`Unexpected SQL: ${q}`);
            },
            sendNotification: async (sub, payloadJson) => {
                delivered.push({
                    endpoint: sub.endpoint,
                    payload: JSON.parse(payloadJson),
                });
                return { statusCode: 201 };
            },
        });

        return { res, delivered, deletedIds, subsSqlSeen, retriedSqlSeen };
    };

    // Scenario A: Family upload by user 10 (who muted ownUploadsDone)
    // -> User 11 muted newMedia (SKIPPED)
    // -> User 12 + User 13 receive album-upload:2026/trip
    // -> Uploader 10 muted ownUploadsDone (SKIPPED)
    const fam = await runBatchScenario(
        {
            id: 1,
            folder_path: '2026/trip',
            uploader_user_id: '10',
            uploader_name: 'Anna',
            photo_count: 3,
            video_count: 0,
            family_photo_count: 3,
            family_video_count: 0,
            notify_family: true,
            retry_count: 0,
            created_at: new Date().toISOString(),
        },
        subs,
    );
    assert.match(
        fam.subsSqlSeen,
        /LEFT JOIN public\.user_push_preferences upp ON upp\.user_id = ps\.user_id/,
    );
    assert.match(
        fam.subsSqlSeen,
        /COALESCE\(upp\.new_media, true\) AS pref_new_media/,
    );
    assert.match(
        fam.subsSqlSeen,
        /COALESCE\(upp\.guest_drops, true\) AS pref_guest_drops/,
    );
    assert.match(
        fam.subsSqlSeen,
        /COALESCE\(upp\.own_uploads_done, true\) AS pref_own_uploads_done/,
    );
    assert.equal(fam.res.batches, 1);
    assert.equal(fam.res.sent, 2);
    assert.deepEqual(fam.delivered.map((d) => d.endpoint).sort(), [
        'https://fcm.googleapis.com/fcm/send/u12',
        'https://fcm.googleapis.com/fcm/send/u13-legacy',
    ]);
    assert.equal(fam.delivered[0].payload.tag, 'album-upload:2026/trip');
    assert.deepEqual(fam.deletedIds, [1]);

    // Scenario B: Guest drop upload ('drop:uuid-1')
    // -> User 12 muted guestDrops (SKIPPED)
    // -> Users 10, 11, 13 receive tag 'guest-drop:2026/trip'
    const drop = await runBatchScenario(
        {
            id: 2,
            folder_path: '2026/trip',
            uploader_user_id: 'drop:11111111-2222-3333-4444-555555555555',
            uploader_name: 'Uncle Bob',
            photo_count: 2,
            video_count: 0,
            family_photo_count: 2,
            family_video_count: 0,
            notify_family: true,
            retry_count: 0,
            created_at: new Date().toISOString(),
        },
        subs,
    );
    assert.equal(drop.res.batches, 1);
    assert.equal(drop.res.sent, 3);
    assert.deepEqual(drop.delivered.map((d) => d.endpoint).sort(), [
        'https://fcm.googleapis.com/fcm/send/u10',
        'https://fcm.googleapis.com/fcm/send/u11',
        'https://fcm.googleapis.com/fcm/send/u13-legacy',
    ]);
    for (const item of drop.delivered) {
        assert.equal(item.payload.tag, 'guest-drop:2026/trip');
        assert.equal(item.payload.body.includes('11111111'), false);
    }

    // Scenario C: ALL recipients muted -> 0 sends, 0 failures, 0 retries, row deleted cleanly!
    const allMuted = await runBatchScenario(
        {
            id: 3,
            folder_path: '2026/trip',
            uploader_user_id: '10',
            uploader_name: 'Anna',
            photo_count: 1,
            video_count: 0,
            family_photo_count: 1,
            family_video_count: 0,
            notify_family: true,
            retry_count: 0,
            created_at: new Date().toISOString(),
        },
        [
            {
                id: 'sub-10-muted',
                user_id: '10',
                endpoint: 'https://fcm.googleapis.com/fcm/send/u10-m',
                p256dh: VALID_PUSH_KEYS.p256dh,
                auth: VALID_PUSH_KEYS.auth,
                pref_new_media: false,
                pref_guest_drops: false,
                pref_own_uploads_done: false,
            },
            {
                id: 'sub-11-muted',
                user_id: '11',
                endpoint: 'https://fcm.googleapis.com/fcm/send/u11-m',
                p256dh: VALID_PUSH_KEYS.p256dh,
                auth: VALID_PUSH_KEYS.auth,
                pref_new_media: false,
                pref_guest_drops: false,
                pref_own_uploads_done: false,
            },
        ],
    );
    assert.equal(allMuted.res.sent, 0);
    assert.equal(allMuted.res.failed, 0);
    assert.equal(allMuted.res.retried, 0);
    assert.equal(allMuted.res.batches, 1);
    assert.equal(allMuted.retriedSqlSeen, false);
    assert.deepEqual(allMuted.deletedIds, [3]);

    // Helper check: buildPushNotificationPayload tag for guest drop vs regular upload
    assert.equal(
        buildPushNotificationPayload({
            folderPath: '2026/trip',
            albumTitle: 'Trip',
            uploaderName: 'Guest',
            photoCount: 1,
            isGuestDrop: true,
            appName: 'Gallery',
        }).tag,
        'guest-drop:2026/trip',
    );
});

// =========================================================================
// 5. notifyMediaCaption & buildCaptionNotificationPayload (opt-in, actor excluded, 60s cooldown, lock-screen safe)
// =========================================================================

test('notifyMediaCaption: opt-in captions=true, actor excluded, early-return before getAppConfig, 60s cooldown & 2000 cap, lock-screen safe body', async () => {
    resetCaptionCooldownForTests();
    try {
        // Lock-screen safe payloads in RU & EN
        const ruPayload = buildCaptionNotificationPayload({
            actorName: 'Анна',
            folderPath: '2026/trip',
            albumTitle: 'Адриатика',
            appName: 'Семейная галерея',
            language: 'ru',
        });
        assert.deepEqual(ruPayload, {
            title: 'Семейная галерея',
            body: 'Анна добавил(а) подпись в «Адриатика»',
            url: '/2026/trip',
            tag: 'media-caption:2026/trip',
        });

        const enPayload = buildCaptionNotificationPayload({
            actorName: 'Anna',
            folderPath: '2026/trip',
            albumTitle: 'Adriatic',
            appName: 'Family Gallery',
            language: 'en',
        });
        assert.deepEqual(enPayload, {
            title: 'Family Gallery',
            body: 'Anna added a caption in «Adriatic»',
            url: '/2026/trip',
            tag: 'media-caption:2026/trip',
        });

        // Early-return BEFORE getAppConfig & getVapidConfig when 0 subscribers have captions=true
        let appConfigCalls = 0;
        let vapidCalls = 0;
        let captionSql = '';
        let captionParams = null;

        const emptyRes = await notifyMediaCaption(
            {
                actorUserId: 10,
                actorName: 'Anna',
                folderPath: '2026/trip',
                albumTitle: 'Adriatic',
                previewKey: 'preview/2026/trip/1.webp',
            },
            {
                ensureSchema: async () => {},
                getAppConfig: async () => {
                    appConfigCalls += 1;
                    return { appName: 'Gallery', language: 'en' };
                },
                getVapidConfig: async () => {
                    vapidCalls += 1;
                    return {
                        enabled: true,
                        publicKey: 'pub',
                        privateKey: 'priv',
                        subject: 'mailto:a@example.com',
                    };
                },
                query: async (sql, params) => {
                    captionSql = String(sql).replace(/\s+/g, ' ').trim();
                    captionParams = params;
                    return { rows: [], rowCount: 0 };
                },
            },
        );
        assert.equal(emptyRes.sent, 0);
        assert.equal(emptyRes.throttled, false);
        assert.equal(appConfigCalls, 0);
        assert.equal(vapidCalls, 0);
        assert.match(
            captionSql,
            /INNER JOIN public\.user_push_preferences upp ON upp\.user_id = ps\.user_id/,
        );
        assert.match(
            captionSql,
            /WHERE u\.is_active = true AND upp\.captions = true AND ps\.user_id <> \$1/,
        );
        assert.deepEqual(captionParams, ['10']);

        // Active subscribers with captions=true receive lock-screen safe push; actor excluded; 60s cooldown throttles rapid edits
        let nowMs = 1_700_000_000_000;
        let dbQueryCount = 0;
        const delivered = [];
        const optInSubs = [
            {
                id: 'sub-20',
                user_id: '20',
                endpoint: 'https://fcm.googleapis.com/fcm/send/u20-optin',
                p256dh: VALID_PUSH_KEYS.p256dh,
                auth: VALID_PUSH_KEYS.auth,
            },
        ];

        const makeCaptionDeps = () => ({
            ensureSchema: async () => {},
            now: () => nowMs,
            getVapidConfig: async () => ({
                enabled: true,
                publicKey: 'pub',
                privateKey: 'priv',
                subject: 'mailto:a@example.com',
            }),
            getAppConfig: async () => ({
                appName: 'Family Gallery',
                language: 'en',
            }),
            query: async (sql, params) => {
                dbQueryCount += 1;
                if (sql.includes('FROM public.push_subscriptions')) {
                    const excludedActor = String(params[0]);
                    return {
                        rows: optInSubs.filter(
                            (s) => s.user_id !== excludedActor,
                        ),
                    };
                }
                return { rows: [], rowCount: 0 };
            },
            sendNotification: async (sub, payloadJson) => {
                delivered.push({
                    endpoint: sub.endpoint,
                    payload: JSON.parse(payloadJson),
                });
                return { statusCode: 201 };
            },
        });

        const r1 = await notifyMediaCaption(
            {
                actorUserId: 10,
                actorName: 'Anna',
                folderPath: '2026/trip',
                albumTitle: 'Adriatic',
                previewKey: 'preview/2026/trip/1.webp',
            },
            makeCaptionDeps(),
        );
        assert.equal(r1.sent, 1);
        assert.equal(r1.throttled, false);
        assert.equal(delivered.length, 1);
        assert.equal(
            delivered[0].payload.body,
            'Anna added a caption in «Adriatic»',
        );
        assert.equal(delivered[0].payload.url, '/2026/trip');
        assert.equal(delivered[0].payload.tag, 'media-caption:2026/trip');
        assert.equal(
            JSON.stringify(delivered[0].payload).includes('preview/2026'),
            false,
        );

        // Rapid typo edit 10s later on SAME (actor=10, previewKey) -> throttled before DB query!
        nowMs += 10_000;
        const queriesBeforeThrottle = dbQueryCount;
        const r2 = await notifyMediaCaption(
            {
                actorUserId: 10,
                actorName: 'Anna',
                folderPath: '2026/trip',
                albumTitle: 'Adriatic',
                previewKey: 'preview/2026/trip/1.webp',
            },
            makeCaptionDeps(),
        );
        assert.equal(r2.sent, 0);
        assert.equal(r2.throttled, true);
        assert.equal(dbQueryCount, queriesBeforeThrottle);

        // Different photo in SAME album by same actor within 60s -> THROTTLED (album-level cooldown)!
        const rSameAlbumDiffPhoto = await notifyMediaCaption(
            {
                actorUserId: 10,
                actorName: 'Anna',
                folderPath: '2026/trip',
                albumTitle: 'Adriatic',
                previewKey: 'preview/2026/trip/2.webp',
            },
            makeCaptionDeps(),
        );
        assert.equal(rSameAlbumDiffPhoto.sent, 0);
        assert.equal(rSameAlbumDiffPhoto.throttled, true);

        // Different album by same actor within 60s -> NOT throttled!
        const rDiffAlbum = await notifyMediaCaption(
            {
                actorUserId: 10,
                actorName: 'Anna',
                folderPath: '2026/other',
                albumTitle: 'Other',
                previewKey: 'preview/2026/other/1.webp',
            },
            makeCaptionDeps(),
        );
        assert.equal(rDiffAlbum.sent, 1);
        assert.equal(rDiffAlbum.throttled, false);

        // After 60s cooldown passes -> original album sends again!
        nowMs += CAPTION_PUSH_COOLDOWN_MS;
        const rAfterCooldown = await notifyMediaCaption(
            {
                actorUserId: 10,
                actorName: 'Anna',
                folderPath: '2026/trip',
                albumTitle: 'Adriatic',
                previewKey: 'preview/2026/trip/1.webp',
            },
            makeCaptionDeps(),
        );
        assert.equal(rAfterCooldown.sent, 1);
        assert.equal(rAfterCooldown.throttled, false);

        // Bounded cooldown Map never exceeds MAX_CAPTION_COOLDOWN_ENTRIES (2000)
        assert.equal(MAX_CAPTION_COOLDOWN_ENTRIES, 2000);
        for (let i = 0; i < MAX_CAPTION_COOLDOWN_ENTRIES + 25; i += 1) {
            const folder = `${2000 + i}/trip`;
            await notifyMediaCaption(
                {
                    actorUserId: 10,
                    actorName: 'Anna',
                    folderPath: folder,
                    albumTitle: 'Adriatic',
                    previewKey: `preview/${folder}/1.webp`,
                },
                makeCaptionDeps(),
            );
        }
        assert.equal(
            getCaptionCooldownSizeForTests(),
            MAX_CAPTION_COOLDOWN_ENTRIES,
        );
    } finally {
        resetCaptionCooldownForTests();
    }
});

// =========================================================================
// 6. setMediaCaption changed flag + PUT /api/gallery/media-caption push trigger
// =========================================================================

test('setMediaCaption returns accurate changed flag and PUT /api/gallery/media-caption notifies ONLY on non-empty changed caption without leaking caption text', async () => {
    const captionsStore = new Map(); // preview_key -> { caption, caption_updated_by }
    const mockQuery = async (sql, params = []) => {
        const q = String(sql).replace(/\s+/g, ' ').trim();
        if (q.startsWith('INSERT INTO public.media_metadata')) {
            const [key, , , caption, updatedBy] = params;
            const prev = captionsStore.get(key) || null;
            const prevCaption = prev ? prev.caption : null;
            captionsStore.set(key, {
                caption,
                caption_updated_by: updatedBy,
            });
            return {
                rows: [
                    {
                        caption,
                        caption_updated_by: updatedBy,
                        prev_caption: prevCaption,
                    },
                ],
                rowCount: 1,
            };
        }
        throw new Error(`Unexpected SQL: ${q}`);
    };

    // Direct setMediaCaption unit checks for changed flag
    const s1 = await setMediaCaption(
        'preview/2026/trip/1.webp',
        'Secret diary note',
        'alice',
        { query: mockQuery, ensureTable: async () => {} },
    );
    assert.equal(s1.ok, true);
    assert.equal(s1.caption, 'Secret diary note');
    assert.equal(s1.changed, true);

    // Identical re-save -> changed: false
    const sSame = await setMediaCaption(
        'preview/2026/trip/1.webp',
        '  Secret diary note  ',
        'alice',
        { query: mockQuery, ensureTable: async () => {} },
    );
    assert.equal(sSame.ok, true);
    assert.equal(sSame.changed, false);

    // Edit to different text -> changed: true
    const sEdit = await setMediaCaption(
        'preview/2026/trip/1.webp',
        'Edited note',
        'alice',
        { query: mockQuery, ensureTable: async () => {} },
    );
    assert.equal(sEdit.ok, true);
    assert.equal(sEdit.changed, true);

    // Clear -> changed: true, caption: null
    const sClear = await setMediaCaption(
        'preview/2026/trip/1.webp',
        '   ',
        'alice',
        { query: mockQuery, ensureTable: async () => {} },
    );
    assert.equal(sClear.ok, true);
    assert.equal(sClear.caption, null);
    assert.equal(sClear.changed, true);

    // Clear when already null -> changed: false
    const sClearAgain = await setMediaCaption(
        'preview/2026/trip/1.webp',
        '',
        'alice',
        { query: mockQuery, ensureTable: async () => {} },
    );
    assert.equal(sClearAgain.ok, true);
    assert.equal(sClearAgain.caption, null);
    assert.equal(sClearAgain.changed, false);

    // HTTP PUT /api/gallery/media-caption integration
    const notifyCalls = [];
    let shouldRejectNotify = false;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.session = {
            user: { id: 7, username: 'alice', role: 'user' },
        };
        next();
    });
    app.use(
        '/api/gallery',
        createGalleryRouter({
            ensureSchema: async () => {},
            query: mockQuery,
            lookupActiveCard: async (p) =>
                p === '2026/trip'
                    ? { path: '2026/trip', title: 'Summer Trip', year: 2026 }
                    : null,
            logAction: () => {},
            notifyMediaCaption: async (payload) => {
                notifyCalls.push(payload);
                if (shouldRejectNotify) {
                    throw new Error('simulated push failure');
                }
            },
        }),
    );

    const flushMicrotasks = () => new Promise((r) => setTimeout(r, 15));

    await withTestServer(app, async (baseUrl) => {
        // 1. New caption -> fires notifyMediaCaption WITHOUT caption text
        const r1 = await fetch(`${baseUrl}/api/gallery/media-caption`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                key: 'preview/2026/trip/5.webp',
                caption: 'Private birthday surprise',
            }),
        });
        assert.equal(r1.status, 200);
        await flushMicrotasks();
        assert.equal(notifyCalls.length, 1);
        assert.deepEqual(notifyCalls[0], {
            actorUserId: 7,
            actorName: 'alice',
            folderPath: '2026/trip',
            albumTitle: 'Summer Trip',
            previewKey: 'preview/2026/trip/5.webp',
        });
        assert.equal(
            JSON.stringify(notifyCalls[0]).includes('birthday'),
            false,
        );

        // 2. Unchanged re-save -> does NOT fire notifyMediaCaption
        const r2 = await fetch(`${baseUrl}/api/gallery/media-caption`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                key: 'preview/2026/trip/5.webp',
                caption: '  Private birthday surprise  ',
            }),
        });
        assert.equal(r2.status, 200);
        await flushMicrotasks();
        assert.equal(notifyCalls.length, 1);

        // 3. Clearing caption -> does NOT fire notifyMediaCaption
        const r3 = await fetch(`${baseUrl}/api/gallery/media-caption`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                key: 'preview/2026/trip/5.webp',
                caption: '',
            }),
        });
        assert.equal(r3.status, 200);
        await flushMicrotasks();
        assert.equal(notifyCalls.length, 1);

        // 4. Fire-and-forget: notifyMediaCaption rejection never breaks HTTP 200 response
        shouldRejectNotify = true;
        const origConsoleError = console.error;
        console.error = () => {};
        try {
            const r4 = await fetch(`${baseUrl}/api/gallery/media-caption`, {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    key: 'preview/2026/trip/5.webp',
                    caption: 'New caption after failure',
                }),
            });
            assert.equal(r4.status, 200);
            await flushMicrotasks();
            assert.equal(notifyCalls.length, 2);
        } finally {
            console.error = origConsoleError;
        }
    });
});

// =========================================================================
// 7. User Lifecycle: Permanent Delete removes push prefs, Deactivation preserves them
// =========================================================================

test('users.js deletes user_push_preferences on permanent DELETE /:id, but preserves them on deactivation PUT /:id', async () => {
    const fakeUsers = new Map([
        [
            1,
            {
                id: 1,
                username: 'boss',
                email: ['boss@example.com'],
                telegramid: '11111',
                role: 'admin',
                is_active: true,
                created_at: new Date().toISOString(),
            },
        ],
        [
            2,
            {
                id: 2,
                username: 'member',
                email: ['member@example.com'],
                telegramid: '22222',
                role: 'user',
                is_active: true,
                created_at: new Date().toISOString(),
            },
        ],
    ]);
    const deletedPrefUserIds = [];
    const deletedSubUserIds = [];

    const origQuery = pool.query;
    pool.query = async (sql, params = []) => {
        const q = String(sql).replace(/\s+/g, ' ').trim();
        if (q.startsWith('SELECT role, is_active FROM users WHERE id = $1')) {
            const u = fakeUsers.get(Number(params[0]));
            return {
                rows: u ? [{ role: u.role, is_active: u.is_active }] : [],
                rowCount: u ? 1 : 0,
            };
        }
        if (
            q.startsWith(
                'SELECT id, username, email, telegramID, role, is_active FROM users WHERE id = $1',
            )
        ) {
            const u = fakeUsers.get(Number(params[0]));
            return { rows: u ? [u] : [], rowCount: u ? 1 : 0 };
        }
        if (
            q.startsWith('SELECT id, username, role FROM users WHERE id = $1')
        ) {
            const u = fakeUsers.get(Number(params[0]));
            return { rows: u ? [u] : [], rowCount: u ? 1 : 0 };
        }
        if (q.startsWith('UPDATE users SET')) {
            const id = Number(params[params.length - 1]);
            const u = fakeUsers.get(id);
            if (!u) {
                return { rows: [], rowCount: 0 };
            }
            if (q.includes('is_active = $1')) {
                u.is_active = params[0];
            }
            return { rows: [u], rowCount: 1 };
        }
        if (q.startsWith('DELETE FROM users WHERE id = $1')) {
            const existed = fakeUsers.delete(Number(params[0]));
            return { rows: [], rowCount: existed ? 1 : 0 };
        }
        if (q.startsWith('DELETE FROM public.push_subscriptions')) {
            deletedSubUserIds.push(String(params[0]));
            return { rows: [], rowCount: 1 };
        }
        if (q.startsWith('DELETE FROM public.user_push_preferences')) {
            deletedPrefUserIds.push(String(params[0]));
            return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
    };

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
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
            // 1. Deactivating user 2 removes push subscriptions, NOT push preferences
            const deactRes = await fetch(`${baseUrl}/api/users/2`, {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ is_active: false }),
            });
            assert.equal(deactRes.status, 200);
            assert.deepEqual(deletedSubUserIds, ['2']);
            assert.deepEqual(deletedPrefUserIds, []);

            // 2. Permanently deleting user 2 removes BOTH push subscriptions AND push preferences
            const delRes = await fetch(`${baseUrl}/api/users/2`, {
                method: 'DELETE',
            });
            assert.equal(delRes.status, 200);
            assert.deepEqual(deletedSubUserIds, ['2', '2']);
            assert.deepEqual(deletedPrefUserIds, ['2']);
        });
    } finally {
        pool.query = origQuery;
    }
});
