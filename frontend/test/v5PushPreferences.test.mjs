import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_PUSH_PREFERENCES,
  areAllPushCategoriesMuted,
  fetchPushConfig,
  getCachedPushState,
  getPushState,
  getVisiblePushPreferenceKeys,
  normalizePushPreferences,
  subscribeToPush,
  unsubscribeFromPush,
  updatePushPreferences,
} from '../src/utils/pushNotifications.js';
import { setLanguageLocal } from '../src/i18n/index.js';
import ru from '../src/i18n/ru.js';
import en from '../src/i18n/en.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_DIR = path.resolve(__dirname, '..');

function readFrontend(relPath) {
  return fs.readFileSync(path.join(FRONTEND_DIR, relPath), 'utf8');
}

function makeValidVapidKeyBase64Url() {
  const raw = new Uint8Array(65);
  raw[0] = 0x04;
  for (let i = 1; i < 65; i += 1) {
    raw[i] = (i * 29 + 7) & 0xff;
  }
  return Buffer.from(raw).toString('base64url');
}

function installMockBrowserGlobals({
  permission = 'granted',
  requestPermissionImpl,
  subscription = null,
  subscribeImpl,
  userAgent = 'Mozilla/5.0 (Linux; Android 14)',
  standalone = false,
} = {}) {
  const saved = {
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    Notification: Object.getOwnPropertyDescriptor(globalThis, 'Notification'),
  };

  let currentPermission = permission;
  const mockPushManager = {
    async getSubscription() {
      return subscription;
    },
    async subscribe(opts) {
      if (subscribeImpl) return subscribeImpl(opts);
      return {
        endpoint: 'https://fcm.googleapis.com/fcm/send/v5-sub-1',
        toJSON() {
          return {
            endpoint: 'https://fcm.googleapis.com/fcm/send/v5-sub-1',
            keys: { p256dh: 'BTestP256dhKey', auth: 'TestAuthSecret' },
          };
        },
        async unsubscribe() {
          return true;
        },
      };
    },
  };

  const mockNotification = {
    get permission() {
      return currentPermission;
    },
    requestPermission() {
      if (requestPermissionImpl) {
        return requestPermissionImpl((next) => {
          currentPermission = next;
        });
      }
      currentPermission = 'granted';
      return Promise.resolve('granted');
    },
  };

  const mockWindow = {
    PushManager: function MockPushManager() {},
    Notification: mockNotification,
    matchMedia() {
      return { matches: standalone };
    },
  };

  const mockNavigator = {
    userAgent,
    platform: 'Linux armv8l',
    maxTouchPoints: 5,
    standalone,
    serviceWorker: {
      async getRegistration() {
        return { pushManager: mockPushManager };
      },
      ready: Promise.resolve({ pushManager: mockPushManager }),
    },
  };

  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: mockWindow,
  });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: mockNavigator,
  });
  Object.defineProperty(globalThis, 'Notification', {
    configurable: true,
    value: mockNotification,
  });

  return () => {
    for (const [key, desc] of Object.entries(saved)) {
      if (desc) {
        Object.defineProperty(globalThis, key, desc);
      } else {
        delete globalThis[key];
      }
    }
  };
}

afterEach(async () => {
  setLanguageLocal('ru');
  // Reset module-level cachedPushState cleanly via silent unsubscribe with no SW
  await unsubscribeFromPush(async () => ({ ok: true, status: 200 }), {
    silent: true,
  });
});

describe('pushNotifications — DEFAULT_PUSH_PREFERENCES & normalizePushPreferences', () => {
  it('exports frozen DEFAULT_PUSH_PREFERENCES matching V5 contract', () => {
    assert.deepEqual(DEFAULT_PUSH_PREFERENCES, {
      newMedia: true,
      guestDrops: true,
      ownUploadsDone: true,
      captions: false,
    });
    assert.equal(Object.isFrozen(DEFAULT_PUSH_PREFERENCES), true);
  });

  it('normalizes missing, partial, non-boolean, array, and unknown-key payloads safely', () => {
    assert.deepEqual(normalizePushPreferences(), DEFAULT_PUSH_PREFERENCES);
    assert.deepEqual(normalizePushPreferences(null), DEFAULT_PUSH_PREFERENCES);
    assert.deepEqual(
      normalizePushPreferences(['newMedia']),
      DEFAULT_PUSH_PREFERENCES,
    );
    assert.deepEqual(
      normalizePushPreferences({
        newMedia: false,
        captions: true,
        guestDrops: 'false',
        ownUploadsDone: 0,
        evilExtra: true,
      }),
      {
        newMedia: false,
        guestDrops: true,
        ownUploadsDone: true,
        captions: true,
      },
    );

    const a = normalizePushPreferences({ captions: true });
    const b = normalizePushPreferences({ captions: true });
    assert.notEqual(a, b);
  });

  it('computes visible categories and allMuted state accurately for guests and editors', () => {
    assert.deepEqual(getVisiblePushPreferenceKeys(false), [
      'newMedia',
      'guestDrops',
      'captions',
    ]);
    assert.deepEqual(getVisiblePushPreferenceKeys(true), [
      'newMedia',
      'guestDrops',
      'ownUploadsDone',
      'captions',
    ]);

    const guestAllOffButOwnOn = {
      newMedia: false,
      guestDrops: false,
      ownUploadsDone: true,
      captions: false,
    };
    assert.equal(areAllPushCategoriesMuted(guestAllOffButOwnOn, false), true);
    assert.equal(areAllPushCategoriesMuted(guestAllOffButOwnOn, true), false);

    const allOff = {
      newMedia: false,
      guestDrops: false,
      ownUploadsDone: false,
      captions: false,
    };
    assert.equal(areAllPushCategoriesMuted(allOff, true), true);
    assert.equal(areAllPushCategoriesMuted(allOff, false), true);
    assert.equal(
      areAllPushCategoriesMuted(DEFAULT_PUSH_PREFERENCES, false),
      false,
    );
  });
});

describe('pushNotifications — fetchPushConfig & getPushState preferences extraction', () => {
  it('extracts and normalizes preferences from /api/push/config and stores them in cache', async () => {
    const vapidKey = makeValidVapidKeyBase64Url();
    const cfg = await fetchPushConfig(async (url, init) => {
      assert.equal(url, '/api/push/config');
      assert.equal(init.credentials, 'include');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          enabled: true,
          publicKey: vapidKey,
          subscribedEndpoints: ['https://fcm.googleapis.com/fcm/send/ep-1'],
          preferences: {
            newMedia: false,
            guestDrops: true,
            ownUploadsDone: false,
            captions: true,
            ignoredKey: 'nope',
          },
        }),
      };
    });

    assert.equal(cfg.ok, true);
    assert.equal(cfg.enabled, true);
    assert.deepEqual(cfg.preferences, {
      newMedia: false,
      guestDrops: true,
      ownUploadsDone: false,
      captions: true,
    });
    assert.deepEqual(getCachedPushState().preferences, cfg.preferences);

    // Non-OK response falls back gracefully while preserving cached normalized preferences
    const failedCfg = await fetchPushConfig(async () => ({
      ok: false,
      status: 503,
    }));
    assert.equal(failedCfg.ok, false);
    assert.deepEqual(failedCfg.preferences, cfg.preferences);
  });

  it('returns normalized preferences from getPushState in both subscribed and SSR/unsupported paths', async () => {
    // SSR / no window path
    const ssrState = await getPushState();
    assert.equal(ssrState.supported, false);
    assert.deepEqual(ssrState.preferences, DEFAULT_PUSH_PREFERENCES);

    const vapidKey = makeValidVapidKeyBase64Url();
    const endpoint = 'https://fcm.googleapis.com/fcm/send/ep-state';
    const restore = installMockBrowserGlobals({
      permission: 'granted',
      subscription: { endpoint },
    });

    try {
      const state = await getPushState({
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            enabled: true,
            publicKey: vapidKey,
            subscribedEndpoints: [endpoint],
            preferences: {
              newMedia: true,
              guestDrops: false,
              ownUploadsDone: true,
              captions: true,
            },
          }),
        }),
      });
      assert.equal(state.subscribed, true);
      assert.deepEqual(state.preferences, {
        newMedia: true,
        guestDrops: false,
        ownUploadsDone: true,
        captions: true,
      });
    } finally {
      restore();
    }
  });
});

describe('pushNotifications — updatePushPreferences PUT, validation & rollback', () => {
  it('sends PUT /api/push/preferences with validated boolean patch and updates cached state', async () => {
    let calledUrl = null;
    let calledInit = null;

    const res = await updatePushPreferences(
      async (url, init) => {
        calledUrl = url;
        calledInit = init;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: 'success',
            preferences: {
              newMedia: true,
              guestDrops: false,
              ownUploadsDone: true,
              captions: true,
            },
          }),
        };
      },
      { guestDrops: false, captions: true },
    );

    assert.equal(calledUrl, '/api/push/preferences');
    assert.equal(calledInit.method, 'PUT');
    assert.deepEqual(JSON.parse(calledInit.body), {
      guestDrops: false,
      captions: true,
    });
    assert.equal(res.ok, true);
    assert.equal(res.error, null);
    assert.deepEqual(res.preferences, {
      newMedia: true,
      guestDrops: false,
      ownUploadsDone: true,
      captions: true,
    });
    assert.deepEqual(getCachedPushState().preferences, res.preferences);
  });

  it('rejects invalid patches locally without network call and keeps cached state unchanged', async () => {
    let calls = 0;
    const csrfFetch = async () => {
      calls += 1;
      return { ok: true, status: 200, json: async () => ({}) };
    };

    const invalidPatches = [
      null,
      undefined,
      [],
      {},
      { unknownKey: true },
      { newMedia: 'true' },
      { captions: 1 },
      { newMedia: true, extra: false },
    ];

    for (const badPatch of invalidPatches) {
      const res = await updatePushPreferences(csrfFetch, badPatch);
      assert.equal(res.ok, false);
      assert.ok(typeof res.error === 'string' && res.error.length > 0);
      assert.deepEqual(res.preferences, DEFAULT_PUSH_PREFERENCES);
    }
    assert.equal(calls, 0);
  });

  it('preserves cached preferences on HTTP/network errors and localizes errors cleanly in EN', async () => {
    // Seed non-default cached preferences first
    await updatePushPreferences(
      async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          preferences: {
            newMedia: false,
            guestDrops: true,
            ownUploadsDone: true,
            captions: true,
          },
        }),
      }),
      { newMedia: false, captions: true },
    );
    const before = getCachedPushState().preferences;

    setLanguageLocal('en');
    const res500 = await updatePushPreferences(
      async () => ({
        ok: false,
        status: 500,
        json: async () => ({ message: 'Ошибка сервера' }),
      }),
      { newMedia: true },
    );
    assert.equal(res500.ok, false);
    assert.deepEqual(res500.preferences, before);
    assert.deepEqual(getCachedPushState().preferences, before);
    assert.doesNotMatch(res500.error, /[А-Яа-яЁё]/);

    const res429 = await updatePushPreferences(
      async () => ({ ok: false, status: 429, json: async () => ({}) }),
      { captions: false },
    );
    assert.equal(res429.ok, false);
    assert.deepEqual(res429.preferences, before);
    assert.doesNotMatch(res429.error, /[А-Яа-яЁё]/);

    const resNet = await updatePushPreferences(
      async () => {
        throw new TypeError('Failed to fetch');
      },
      { guestDrops: false },
    );
    assert.equal(resNet.ok, false);
    assert.deepEqual(resNet.preferences, before);
    assert.deepEqual(getCachedPushState().preferences, before);
    assert.doesNotMatch(resNet.error, /[А-Яа-яЁё]/);
  });
});

describe('pushNotifications — subscribeToPush gesture preservation & preferences forwarding', () => {
  it('calls Notification.requestPermission() synchronously before any await/fetch and forwards validated preferences', async () => {
    const vapidKey = makeValidVapidKeyBase64Url();
    const events = [];
    let subscribeRequestBody = null;

    const restore = installMockBrowserGlobals({
      permission: 'default',
      requestPermissionImpl(setPerm) {
        events.push('requestPermission_called_sync');
        setPerm('granted');
        return Promise.resolve('granted');
      },
    });

    try {
      const fetchImpl = async (url) => {
        events.push(`fetch:${url}`);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            enabled: true,
            publicKey: vapidKey,
            subscribedEndpoints: [],
            preferences: DEFAULT_PUSH_PREFERENCES,
          }),
        };
      };

      const csrfFetch = async (url, init) => {
        events.push(`csrfFetch:${url}`);
        subscribeRequestBody = JSON.parse(init.body);
        return {
          ok: true,
          status: 201,
          json: async () => ({
            subscribed: true,
            preferences: {
              newMedia: true,
              guestDrops: false,
              ownUploadsDone: true,
              captions: true,
            },
          }),
        };
      };

      const promise = subscribeToPush(csrfFetch, {
        fetchImpl,
        preferences: {
          newMedia: true,
          guestDrops: false,
          ownUploadsDone: true,
          captions: true,
          unknownKey: 'should-be-stripped',
        },
      });
      // Must ALREADY have fired synchronously before the first microtask!
      events.push('after_sync_call');

      const result = await promise;
      assert.equal(events[0], 'requestPermission_called_sync');
      assert.equal(events[1], 'after_sync_call');
      assert.equal(result.ok, true);
      assert.equal(result.subscribed, true);
      assert.deepEqual(subscribeRequestBody.preferences, {
        newMedia: true,
        guestDrops: false,
        ownUploadsDone: true,
        captions: true,
      });
      assert.equal('unknownKey' in subscribeRequestBody.preferences, false);
      assert.deepEqual(result.preferences, {
        newMedia: true,
        guestDrops: false,
        ownUploadsDone: true,
        captions: true,
      });
      assert.deepEqual(getCachedPushState().preferences, result.preferences);
    } finally {
      restore();
    }
  });

  it('omits preferences field in POST /api/push/subscribe when preferences option is not provided', async () => {
    const vapidKey = makeValidVapidKeyBase64Url();
    let body = null;
    const restore = installMockBrowserGlobals({ permission: 'granted' });

    try {
      const result = await subscribeToPush(
        async (_url, init) => {
          body = JSON.parse(init.body);
          return { ok: true, status: 201, json: async () => ({}) };
        },
        {
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            json: async () => ({
              enabled: true,
              publicKey: vapidKey,
              subscribedEndpoints: [],
            }),
          }),
        },
      );
      assert.equal(result.ok, true);
      assert.equal('preferences' in body, false);
    } finally {
      restore();
    }
  });
});

describe('PushConsentModal & AccountMenu — V5 dual-mode UI, canEdit gating & zero-clutter contract', () => {
  it('implements PushConsentModal consent & settings modes with 3-4 switches, canEdit gating & sync confirm', () => {
    const jsx = readFrontend(
      'src/components/PushConsentModal/PushConsentModal.jsx',
    );
    const css = readFrontend(
      'src/components/PushConsentModal/PushConsentModal.module.css',
    );

    // Exact props contract
    assert.match(jsx, /mode\s*=\s*'consent'/);
    assert.match(jsx, /canEdit\s*=\s*false/);
    assert.match(jsx, /preferences,/);
    assert.match(jsx, /busy\s*=\s*false/);
    assert.match(jsx, /savingKey\s*=\s*null/);
    assert.match(jsx, /onConfirm,/);
    assert.match(jsx, /onTogglePreference,/);
    assert.match(jsx, /onClose,/);

    // All 4 categories + editorOnly gating for ownUploadsDone
    assert.match(jsx, /key:\s*'newMedia'/);
    assert.match(jsx, /push\.catNewMediaTitle/);
    assert.match(jsx, /push\.catNewMediaDesc/);
    assert.match(jsx, /key:\s*'guestDrops'/);
    assert.match(jsx, /push\.catGuestDropsTitle/);
    assert.match(jsx, /push\.catGuestDropsDesc/);
    assert.match(jsx, /key:\s*'ownUploadsDone'/);
    assert.match(jsx, /push\.catOwnUploadsTitle/);
    assert.match(jsx, /push\.catOwnUploadsDesc/);
    assert.match(jsx, /editorOnly:\s*true/);
    assert.match(jsx, /!cat\.editorOnly \|\| canEdit/);
    assert.match(jsx, /key:\s*'captions'/);
    assert.match(jsx, /push\.catCaptionsTitle/);
    assert.match(jsx, /push\.catCaptionsDesc/);

    // Accessible switches & loading state
    assert.match(jsx, /role="switch"/);
    assert.match(jsx, /aria-checked=\{checked\}/);
    assert.match(jsx, /aria-busy=\{isSaving \|\| undefined\}/);

    // Settings mode specific strings & single Done button
    assert.match(jsx, /push\.settingsTitle/);
    assert.match(jsx, /push\.settingsSubtitle/);
    assert.match(jsx, /push\.chooseHint/);
    assert.match(jsx, /push\.allMutedHint/);
    assert.match(jsx, /push\.syncNote/);
    assert.match(jsx, /push\.doneBtn/);

    // Synchronous onConfirm(draft) call (no async keyword on handleConfirm)
    assert.match(jsx, /const handleConfirm = \(\) => \{/);
    assert.match(jsx, /onConfirm\?\.\(\{\s*\.\.\.draft\s*\}\)/);

    // Motion safety in CSS
    assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  });

  it('keeps AccountMenu zero-clutter with single Bell toggle, Customize inlineClearBtn, allMutedHint & optimistic rollback', () => {
    const jsx = readFrontend('src/components/AccountMenu/AccountMenu.jsx');
    const css = readFrontend(
      'src/components/AccountMenu/AccountMenu.module.css',
    );

    // Customize button alongside Send test inside .pushSubRow
    assert.match(jsx, /SlidersHorizontal/);
    assert.match(jsx, /push\.customizeBtn/);
    assert.match(jsx, /handleOpenPushSettings/);
    assert.match(jsx, /setPushModalMode\('settings'\)/);

    // All-muted subtext under master Bell switch
    assert.match(jsx, /areAllPushCategoriesMuted/);
    assert.match(jsx, /push\.allMutedHint/);

    // Optimistic toggle with rollback & error toast
    assert.match(jsx, /handleTogglePushPreference/);
    assert.match(jsx, /updatePushPreferences\(csrfFetch/);
    assert.match(jsx, /push\.prefSaveError/);
    assert.match(jsx, /\[key\]: prevVal/);

    // Synchronous subscribeToPush call with draft preferences
    assert.match(
      jsx,
      /const handleConfirmPushConsent = \(draftPreferences\) => \{/,
    );
    assert.match(jsx, /subscribeToPush\(\s*csrfFetch,/);
    assert.match(jsx, /preferences:\s*normalizedDraft/);

    // Dual-mode PushConsentModal wired
    assert.match(jsx, /mode=\{pushModalMode \|\| 'consent'\}/);
    assert.match(jsx, /preferences=\{pushState\.preferences\}/);
    assert.match(jsx, /savingKey=\{savingPushPrefKey\}/);
    assert.match(jsx, /onTogglePreference=\{handleTogglePushPreference\}/);

    // Inline icon styling in AccountMenu CSS
    assert.match(css, /\.inlineBtnIcon/);
  });
});

describe('V5 Push Preferences — Pure LF, 0 rem, 0 backdrop-filter & i18n parity', () => {
  const CSS_FILES = [
    'src/components/PushConsentModal/PushConsentModal.module.css',
    'src/components/AccountMenu/AccountMenu.module.css',
  ];

  const OWNED_FILES = [
    'src/utils/pushNotifications.js',
    'src/components/PushConsentModal/PushConsentModal.jsx',
    'src/components/PushConsentModal/PushConsentModal.module.css',
    'src/components/AccountMenu/AccountMenu.jsx',
    'src/components/AccountMenu/AccountMenu.module.css',
    'src/i18n/ru.js',
    'src/i18n/en.js',
    'test/i18n.test.mjs',
    'test/v5PushPreferences.test.mjs',
  ];

  it('has pure LF line endings (zero CR) across all owned files', () => {
    for (const rel of OWNED_FILES) {
      const content = readFrontend(rel);
      assert.equal(content.includes('\r'), false, `Found CR/CRLF in ${rel}`);
    }
  });

  it('uses zero rem units and zero backdrop-filter in owned CSS modules', () => {
    for (const rel of CSS_FILES) {
      const stripped = readFrontend(rel).replace(/\/\*[\s\S]*?\*\//g, '');
      assert.doesNotMatch(
        stripped,
        /\b\d*\.?\d+rem\b/i,
        `Forbidden rem unit in ${rel}`,
      );
      assert.doesNotMatch(
        stripped,
        /backdrop-filter\s*:/i,
        `Forbidden backdrop-filter in ${rel}`,
      );
    }
  });

  it('contains all 16 V5 push.* keys in both ru.js and en.js and resolves every t() call in owned files', () => {
    const v5Keys = [
      'push.customizeBtn',
      'push.settingsTitle',
      'push.settingsSubtitle',
      'push.chooseHint',
      'push.catNewMediaTitle',
      'push.catNewMediaDesc',
      'push.catGuestDropsTitle',
      'push.catGuestDropsDesc',
      'push.catOwnUploadsTitle',
      'push.catOwnUploadsDesc',
      'push.catCaptionsTitle',
      'push.catCaptionsDesc',
      'push.syncNote',
      'push.allMutedHint',
      'push.prefSaveError',
      'push.doneBtn',
    ];
    assert.equal(v5Keys.length, 16);
    for (const key of v5Keys) {
      assert.ok(key in ru, `Missing ${key} in ru.js`);
      assert.ok(key in en, `Missing ${key} in en.js`);
      assert.ok(ru[key].trim().length > 0);
      assert.ok(en[key].trim().length > 0);
    }

    const codeFiles = [
      'src/utils/pushNotifications.js',
      'src/components/PushConsentModal/PushConsentModal.jsx',
      'src/components/AccountMenu/AccountMenu.jsx',
    ];
    const keyRe = /\bt\(\s*'([a-zA-Z0-9_.-]+)'/g;
    for (const rel of codeFiles) {
      const src = readFrontend(rel);
      let m;
      while ((m = keyRe.exec(src)) !== null) {
        assert.ok(m[1] in ru, `Missing '${m[1]}' in ru.js (from ${rel})`);
        assert.ok(m[1] in en, `Missing '${m[1]}' in en.js (from ${rel})`);
      }
    }
  });
});
