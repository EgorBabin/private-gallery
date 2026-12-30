import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import ru from '../src/i18n/ru.js';
import en from '../src/i18n/en.js';
import {
  isUploadableImage,
  sanitizeDisplayText,
} from '../src/utils/imageFormats.js';
import { SHELL_CACHE_NAME } from '../src/utils/offlinePreviewCache.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_ROOT = path.resolve(__dirname, '..');

function readFrontend(relPath) {
  return fs.readFileSync(path.join(FRONTEND_ROOT, relPath), 'utf8');
}

function extractPureHelpers(source, exportNames, extraSandbox = {}) {
  const startMarker = '// === PURE HELPERS START ===';
  const endMarker = '// === PURE HELPERS END ===';
  const startIdx = source.indexOf(startMarker);
  const endIdx = source.indexOf(endMarker);
  assert.ok(startIdx >= 0 && endIdx > startIdx, 'PURE HELPERS markers missing');

  const beforeBlock = source.slice(0, startIdx);
  const constLines = [];
  const constRe = /^const\s+[A-Z0-9_]+\s*=[\s\S]*?;\s*$/gm;
  let match;
  while ((match = constRe.exec(beforeBlock)) !== null) {
    const stmt = match[0];
    if (
      !stmt.includes('lazy(') &&
      !stmt.includes('import(') &&
      !stmt.includes('React')
    ) {
      constLines.push(stmt);
    }
  }

  const helperCode = source.slice(startIdx + startMarker.length, endIdx);
  const injected = {
    sanitizeDisplayText,
    isUploadableImage,
    ...extraSandbox,
  };
  const factory = new Function(
    ...Object.keys(injected),
    `
    ${constLines.join('\n')}
    ${helperCode}
    return { ${exportNames.join(', ')} };
  `,
  );
  return factory(...Object.values(injected));
}

function extractFunctionSource(source, signaturePrefix) {
  const start = source.indexOf(signaturePrefix);
  assert.ok(start >= 0, `Could not find "${signaturePrefix}"`);
  const braceStart = source.indexOf('{', start);
  assert.ok(
    braceStart >= 0,
    `Could not find opening brace for "${signaturePrefix}"`,
  );
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let escaped = false;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && (inSingle || inDouble || inTemplate)) {
      escaped = true;
      continue;
    }
    if (!inDouble && !inTemplate && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && !inTemplate && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && ch === '`') {
      inTemplate = !inTemplate;
      continue;
    }
    if (inSingle || inDouble || inTemplate) continue;
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start, i + 1);
      }
    }
  }
  throw new Error(`Unbalanced braces for "${signaturePrefix}"`);
}

function loadCheckSessionModule({
  pathname = '/',
  fetchImpl,
  navigatorOnline = true,
  initialOfflineHint = null,
} = {}) {
  const raw = readFrontend('src/hooks/useCheckSession.jsx');
  const body = raw
    .replace(/^import[\s\S]*?;\n/gm, '')
    .replace(/\bexport function\b/g, 'function');

  const listeners = new Map();
  const replaceCalls = [];
  const clearedOfflineCalls = [];
  const storageMap = new Map();
  if (initialOfflineHint) {
    storageMap.set(
      'pg_offline_session_hint',
      JSON.stringify(initialOfflineHint),
    );
  }

  let authClearedCallback = null;
  let hookState = null;
  const stateUpdates = [];
  let effectCleanup = null;

  const mockWindow = {
    location: {
      pathname,
      replace(target) {
        replaceCalls.push(target);
      },
    },
    localStorage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k),
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(type) {
      for (const fn of listeners.get(type) || []) {
        fn({ type });
      }
    },
  };

  const mockNavigator = { onLine: navigatorOnline };

  const sandbox = {
    window: mockWindow,
    localStorage: mockWindow.localStorage,
    navigator: mockNavigator,
    fetch: (...args) => fetchImpl(...args),
    AbortController,
    Date,
    Promise,
    Set,
    String,
    Boolean,
    JSON,
    Error,
    setTimeout,
    clearTimeout,
    NETWORK_RESTORED_EVENT: 'pg:network-restored',
    OFFLINE_SESSION_HINT_KEY: 'pg_offline_session_hint',
    useState(init) {
      if (hookState === null) {
        hookState = typeof init === 'function' ? init() : init;
      }
      const setState = (updater) => {
        hookState =
          typeof updater === 'function' ? updater(hookState) : updater;
        stateUpdates.push(hookState);
      };
      return [hookState, setState];
    },
    useCallback(fn) {
      return fn;
    },
    useRef(init) {
      return { current: init };
    },
    useEffect(fn) {
      effectCleanup = fn();
    },
    invalidateCsrfToken() {},
    invalidateAllGalleryCaches() {},
    clearAllOfflineCaches(opts) {
      clearedOfflineCalls.push(opts);
      return Promise.resolve();
    },
    ensurePersistentStorageIfEnabled() {
      return Promise.resolve();
    },
    setPersistentCachingAllowed() {},
    subscribeAuthCleared(cb) {
      authClearedCallback = cb;
      return () => {
        if (authClearedCallback === cb) authClearedCallback = null;
      };
    },
  };

  const factory = new Function(
    ...Object.keys(sandbox),
    `
    ${body}
    return {
      isPublicAuthOrSharePath,
      invalidateSessionCache,
      fetchSessionDeduped,
      useCheckSession,
      readOfflineSessionHint,
      writeOfflineSessionHint,
      clearOfflineSessionHint,
      sessionSubscribers,
    };
  `,
  );

  const mod = factory(...Object.values(sandbox));
  return {
    mod,
    listeners,
    replaceCalls,
    clearedOfflineCalls,
    mockWindow,
    mockNavigator,
    triggerCrossTabAuthCleared() {
      assert.equal(
        typeof authClearedCallback,
        'function',
        'subscribeAuthCleared callback must be registered',
      );
      authClearedCallback();
    },
    getHookState: () => hookState,
    stateUpdates,
    cleanupEffect() {
      if (typeof effectCleanup === 'function') effectCleanup();
    },
  };
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Fix 1 — DropUploadPage multi-batch queue pruning & blob cleanup on Batch 2 error', () => {
  const dropSrc = readFrontend('src/pages/Drop/DropUploadPage.jsx');
  const dropHelpers = extractPureHelpers(dropSrc, [
    'chunkDropFiles',
    'parseDropUploadResponse',
    'resolveDropConflictState',
    'sanitizeGuestName',
    'pruneUploadedDropEntries',
  ]);

  it('prunes all uploaded Batch 1 entries and revokes only their blob URLs', () => {
    const entries = Array.from({ length: 16 }, (_, idx) => ({
      id: `drop-${idx + 1}`,
      file: { size: 512 * 1024, name: `photo-${idx + 1}.jpg` },
      previewUrl: `blob:https://gallery.example.com/item-${idx + 1}`,
    }));
    const batches = dropHelpers.chunkDropFiles(entries, {
      maxFilesPerRequest: 15,
      maxBatchBytes: 120 * 1024 * 1024,
    });
    assert.deepEqual(
      batches.map((b) => b.length),
      [15, 1],
    );

    const uploadedIds = new Set(batches[0].map((e) => e.id));
    const revoked = [];
    const { remaining, removedCount } = dropHelpers.pruneUploadedDropEntries(
      entries,
      uploadedIds,
      (url) => {
        if (url.endsWith('item-3')) {
          throw new Error('revoke error must not stop pruning');
        }
        revoked.push(url);
      },
    );

    assert.equal(removedCount, 15);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].id, 'drop-16');
    assert.equal(revoked.length, 14);
    assert.equal(
      revoked.includes('blob:https://gallery.example.com/item-16'),
      false,
    );

    // Empty uploadedIds keeps queue and blob URLs untouched
    const untouched = dropHelpers.pruneUploadedDropEntries(
      entries,
      new Set(),
      () => {
        throw new Error('must not revoke when nothing uploaded');
      },
    );
    assert.equal(untouched.removedCount, 0);
    assert.equal(untouched.remaining.length, 16);
  });

  it('executes handleUpload and prunes Batch 1 from queue + revokes blob URLs when Batch 2 throws network or timeout error', async () => {
    const handleUploadDecl = extractFunctionSource(
      dropSrc,
      'const handleUpload = useCallback(async () =>',
    );
    const asyncFnBody = extractFunctionSource(handleUploadDecl, 'async () =>');

    async function runBatch2FailureScenario(batch2Error) {
      let queue = Array.from({ length: 16 }, (_, idx) => ({
        id: `drop-${idx + 1}`,
        file: new Blob([`img-${idx + 1}`], { type: 'image/jpeg' }),
        previewUrl: `blob:https://gallery.example.com/p-${idx + 1}`,
      }));
      let info = {
        albumTitle: 'Wedding',
        albumYear: 2026,
        label: 'Guests',
        maxFiles: 50,
        uploadedCount: 0,
        remainingFiles: 50,
        limits: { maxPhotoBytes: 100 * 1024 * 1024, maxFilesPerRequest: 15 },
      };
      let uploadError = '';
      let noticeText = '';
      let successSummary = null;
      let uploading = false;
      const revokedUrls = [];
      let callCount = 0;

      const env = {
        uploading: false,
        info,
        queueRef: { current: queue },
        isOnline: true,
        navigator: { onLine: true },
        maxFilesPerRequest: 15,
        DEFAULT_MAX_BATCH_BYTES: 120 * 1024 * 1024,
        UPLOAD_BATCH_TIMEOUT_MS: 120_000,
        uploadAbortRef: { current: null },
        mountedRef: { current: true },
        guestName: 'Kate',
        safeToken: 'a'.repeat(32),
        lang: 'en',
        chunkDropFiles: dropHelpers.chunkDropFiles,
        sanitizeGuestName: dropHelpers.sanitizeGuestName,
        parseDropUploadResponse: dropHelpers.parseDropUploadResponse,
        resolveDropConflictState: dropHelpers.resolveDropConflictState,
        pruneUploadedDropEntries: dropHelpers.pruneUploadedDropEntries,
        sanitizeDisplayText,
        formatNumber: (n) => String(n),
        t: (key, params) => (params ? `${key}:${JSON.stringify(params)}` : key),
        setUploading: (v) => {
          uploading = v;
        },
        setUploadError: (v) => {
          uploadError = v;
        },
        setNoticeText: (v) => {
          noticeText = v;
        },
        setProgress: () => {},
        setInfo: (updater) => {
          info = typeof updater === 'function' ? updater(info) : updater;
        },
        setStatus: () => {},
        clearQueue: () => {
          queue = [];
        },
        setQueue: (updater) => {
          queue = typeof updater === 'function' ? updater(queue) : updater;
          env.queueRef.current = queue;
        },
        setSuccessSummary: (v) => {
          successSummary = v;
        },
        URL: {
          revokeObjectURL(url) {
            revokedUrls.push(url);
          },
        },
        FormData,
        AbortController,
        fetchDropWithTimeout: async () => {
          callCount += 1;
          if (callCount === 1) {
            return {
              status: 200,
              ok: true,
              async json() {
                return {
                  uploaded: 15,
                  failed: 0,
                  rejected: [],
                  uploadedCount: 15,
                  remainingFiles: 35,
                  maxFiles: 50,
                };
              },
            };
          }
          throw batch2Error;
        },
      };

      const runUpload = new Function(
        ...Object.keys(env),
        `return (${asyncFnBody});`,
      )(...Object.values(env));

      await runUpload();
      return {
        queue,
        info,
        uploadError,
        noticeText,
        successSummary,
        uploading,
        revokedUrls,
        callCount,
      };
    }

    // Batch 2 network error: Batch 1's 15 photos MUST be pruned + revoked immediately
    const netRes = await runBatch2FailureScenario(
      new TypeError('Failed to fetch'),
    );
    assert.equal(netRes.callCount, 2);
    assert.equal(netRes.queue.length, 1);
    assert.equal(netRes.queue[0].id, 'drop-16');
    assert.equal(netRes.revokedUrls.length, 15);
    assert.equal(
      netRes.revokedUrls.includes('blob:https://gallery.example.com/p-16'),
      false,
    );
    assert.equal(netRes.noticeText, 'drop.successBody:{"count":"15"}');
    assert.equal(netRes.uploadError, 'errors.noServerConnection');
    assert.equal(netRes.successSummary, null);
    assert.equal(netRes.uploading, false);

    // Batch 2 timeout error: Batch 1's 15 photos MUST also be pruned + revoked
    const timeoutErr = new Error('Request timed out');
    timeoutErr.isTimeout = true;
    const timeoutRes = await runBatch2FailureScenario(timeoutErr);
    assert.equal(timeoutRes.queue.length, 1);
    assert.equal(timeoutRes.queue[0].id, 'drop-16');
    assert.equal(timeoutRes.revokedUrls.length, 15);
    assert.equal(timeoutRes.noticeText, 'drop.successBody:{"count":"15"}');
    assert.equal(timeoutRes.uploadError, 'errors.uploadTimeout');
    assert.equal(timeoutRes.successSummary, null);

    // External AbortError (non-timeout) returns early without error banner
    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    const abortRes = await runBatch2FailureScenario(abortErr);
    assert.equal(abortRes.uploadError, '');
    assert.equal(abortRes.noticeText, '');
    assert.equal(abortRes.uploading, false);

    // Source invariant: catch calls finalizeUploadedBatches({ onError: true }) before setUploadError
    assert.match(
      dropSrc,
      /catch\s*\(err\)\s*\{[\s\S]*?controller\.signal\.aborted[\s\S]*?finalizeUploadedBatches\(\{\s*onError:\s*true\s*\}\);[\s\S]*?setUploadError/,
    );
  });

  it('updates latestRemaining synchronously before setInfo so React 18/19 deferred updaters never send a redundant Batch 2 POST', async () => {
    const handleUploadDecl = extractFunctionSource(
      dropSrc,
      'const handleUpload = useCallback(async () =>',
    );
    const asyncFnBody = extractFunctionSource(handleUploadDecl, 'async () =>');

    async function runDeferredSetInfoScenario({
      initialRemaining,
      batch1Payload,
    }) {
      let queue = Array.from({ length: 16 }, (_, idx) => ({
        id: `drop-${idx + 1}`,
        file: new Blob([`img-${idx + 1}`], { type: 'image/jpeg' }),
        previewUrl: `blob:https://gallery.example.com/d-${idx + 1}`,
      }));
      let info = {
        albumTitle: 'Wedding',
        albumYear: 2026,
        label: 'Guests',
        maxFiles: 50,
        uploadedCount: 50 - initialRemaining,
        remainingFiles: initialRemaining,
        limits: { maxPhotoBytes: 100 * 1024 * 1024, maxFilesPerRequest: 15 },
      };
      const deferredInfoUpdaters = [];
      let callCount = 0;
      const revokedUrls = [];

      const env = {
        uploading: false,
        info,
        queueRef: { current: queue },
        isOnline: true,
        navigator: { onLine: true },
        maxFilesPerRequest: 15,
        DEFAULT_MAX_BATCH_BYTES: 120 * 1024 * 1024,
        UPLOAD_BATCH_TIMEOUT_MS: 120_000,
        uploadAbortRef: { current: null },
        mountedRef: { current: true },
        guestName: 'Alex',
        safeToken: 'b'.repeat(32),
        lang: 'en',
        chunkDropFiles: dropHelpers.chunkDropFiles,
        sanitizeGuestName: dropHelpers.sanitizeGuestName,
        parseDropUploadResponse: dropHelpers.parseDropUploadResponse,
        resolveDropConflictState: dropHelpers.resolveDropConflictState,
        pruneUploadedDropEntries: dropHelpers.pruneUploadedDropEntries,
        sanitizeDisplayText,
        formatNumber: (n) => String(n),
        t: (key, params) => (params ? `${key}:${JSON.stringify(params)}` : key),
        setUploading: () => {},
        setUploadError: () => {},
        setNoticeText: () => {},
        setProgress: () => {},
        // Simulate React 18/19 automatic batching: do NOT execute updater synchronously!
        setInfo: (updater) => {
          deferredInfoUpdaters.push(updater);
        },
        setStatus: () => {},
        clearQueue: () => {
          queue = [];
        },
        setQueue: (updater) => {
          queue = typeof updater === 'function' ? updater(queue) : updater;
          env.queueRef.current = queue;
        },
        setSuccessSummary: () => {},
        URL: {
          revokeObjectURL(url) {
            revokedUrls.push(url);
          },
        },
        FormData,
        AbortController,
        fetchDropWithTimeout: async () => {
          callCount += 1;
          return {
            status: 200,
            ok: true,
            async json() {
              return batch1Payload;
            },
          };
        },
      };

      const runUpload = new Function(
        ...Object.keys(env),
        `return (${asyncFnBody});`,
      )(...Object.values(env));

      await runUpload();
      for (const updater of deferredInfoUpdaters) {
        info = typeof updater === 'function' ? updater(info) : updater;
      }
      return { callCount, queue, info, revokedUrls };
    }

    // Concurrent guest fills remaining quota during Batch 1 -> server reports remainingFiles: 0
    const concurrentQuota = await runDeferredSetInfoScenario({
      initialRemaining: 50,
      batch1Payload: {
        uploaded: 15,
        failed: 0,
        rejected: [],
        uploadedCount: 50,
        remainingFiles: 0,
        maxFiles: 50,
      },
    });
    assert.equal(
      concurrentQuota.callCount,
      1,
      'Must break synchronously after Batch 1 without sending a redundant Batch 2 POST',
    );
    assert.equal(concurrentQuota.queue.length, 1);
    assert.equal(concurrentQuota.queue[0].id, 'drop-16');
    assert.equal(concurrentQuota.revokedUrls.length, 15);
    assert.equal(concurrentQuota.info.remainingFiles, 0);
    assert.equal(concurrentQuota.info.uploadedCount, 50);

    // Fallback when server omits remainingFiles & uploadedCount -> Math.max(0, latestRemaining - parsed.uploaded)
    const fallbackQuota = await runDeferredSetInfoScenario({
      initialRemaining: 15,
      batch1Payload: { uploaded: 15, failed: 0, rejected: [] },
    });
    assert.equal(
      fallbackQuota.callCount,
      1,
      'Must also break synchronously using latestRemaining - parsed.uploaded fallback',
    );
    assert.equal(fallbackQuota.info.remainingFiles, 0);
  });
});

describe('Fix 2 — useCheckSession cross-tab /drop isolation, superseded race & single reconnect listener', () => {
  it('treats /drop and /drop/:token as public paths and NEVER redirects /drop/:token on cross-tab AUTH_CLEARED', () => {
    const dropEnv = loadCheckSessionModule({
      pathname: '/drop/AbCdEf0123456789AbCdEf0123456789',
      fetchImpl: async () => new Response('{}', { status: 200 }),
    });

    assert.equal(dropEnv.mod.isPublicAuthOrSharePath('/drop'), true);
    assert.equal(dropEnv.mod.isPublicAuthOrSharePath('/drop/abc'), true);
    assert.equal(dropEnv.mod.isPublicAuthOrSharePath('/DROP/Token123'), true);
    assert.equal(dropEnv.mod.isPublicAuthOrSharePath('/share/tok'), true);
    assert.equal(dropEnv.mod.isPublicAuthOrSharePath('/login'), true);
    assert.equal(dropEnv.mod.isPublicAuthOrSharePath('/auth/google'), true);
    assert.equal(dropEnv.mod.isPublicAuthOrSharePath('/dropbox'), false);
    assert.equal(dropEnv.mod.isPublicAuthOrSharePath('/'), false);
    assert.equal(dropEnv.mod.isPublicAuthOrSharePath('/2026/trip'), false);

    dropEnv.triggerCrossTabAuthCleared();
    assert.deepEqual(dropEnv.replaceCalls, []);

    // Authenticated private gallery route MUST still redirect to /login on cross-tab AUTH_CLEARED
    const privateEnv = loadCheckSessionModule({
      pathname: '/2026/adriatic',
      fetchImpl: async () => new Response('{}', { status: 200 }),
    });
    privateEnv.triggerCrossTabAuthCleared();
    assert.deepEqual(privateEnv.replaceCalls, ['/login']);
  });

  it('subscribes ONLY to pg:network-restored (NOT window online) so reconnect runs once', async () => {
    let fetchCalls = 0;
    const env = loadCheckSessionModule({
      pathname: '/',
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(
          JSON.stringify({
            authenticated: true,
            user: { username: 'alice', role: 'admin' },
            remember: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    assert.equal(
      env.listeners.get('online')?.length ?? 0,
      0,
      'useCheckSession must NOT attach a duplicate window online listener',
    );
    assert.equal(
      env.listeners.get('pg:network-restored')?.length ?? 0,
      1,
      'useCheckSession must attach exactly one pg:network-restored listener',
    );

    const updates = [];
    env.mod.sessionSubscribers.add({
      enabled: true,
      onUpdate: (res) => updates.push(res),
    });

    env.mockWindow.dispatchEvent('online');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(fetchCalls, 0);

    env.mockWindow.dispatchEvent('pg:network-restored');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(fetchCalls, 1);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].authenticated, true);
  });

  it('aborts superseded /api/check-session on invalidateSessionCache, resolves { stale: true }, and never overwrites live session', async () => {
    const calls = [];
    const env = loadCheckSessionModule({
      pathname: '/',
      fetchImpl: (_url, opts) => {
        const d = createDeferred();
        calls.push({ deferred: d, signal: opts?.signal });
        return d.promise;
      },
    });

    // Mount hook — starts gen=0 check
    const hookApi = env.mod.useCheckSession({ enabled: true });
    assert.equal(calls.length, 1);
    const gen0Call = calls[0];
    assert.equal(gen0Call.signal.aborted, false);

    // Trigger refresh (calls invalidateSessionCache() -> aborts gen=0 and starts gen=1)
    const refreshPromise = hookApi.refresh();
    assert.equal(
      gen0Call.signal.aborted,
      true,
      'invalidateSessionCache must abort the previous inflight AbortController',
    );
    assert.equal(calls.length, 2);
    const gen1Call = calls[1];
    assert.equal(gen1Call.signal.aborted, false);

    // Resolve gen=1 FIRST with live authenticated admin session
    gen1Call.deferred.resolve(
      new Response(
        JSON.stringify({
          authenticated: true,
          user: { username: 'alice', role: 'admin' },
          remember: true,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await refreshPromise;
    assert.equal(env.getHookState().authenticated, true);
    assert.equal(env.getHookState().user?.username, 'alice');
    assert.equal(env.getHookState().loading, false);

    // Now resolve superseded gen=0 LATE (even with 200 { authenticated: false }!)
    gen0Call.deferred.resolve(
      new Response(JSON.stringify({ authenticated: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await new Promise((r) => setTimeout(r, 15));

    // Live authenticated session MUST remain intact and caches MUST NOT be wiped
    assert.equal(env.getHookState().authenticated, true);
    assert.equal(env.getHookState().user?.username, 'alice');
    assert.equal(env.clearedOfflineCalls.length, 0);

    // Also verify fetchSessionDeduped() returns { stale: true } on BOTH resolve & catch races
    env.mod.invalidateSessionCache();
    const staleResolvePromise = env.mod.fetchSessionDeduped();
    const callResolve = calls[calls.length - 1];
    env.mod.invalidateSessionCache();
    callResolve.deferred.resolve(
      new Response(
        JSON.stringify({
          authenticated: true,
          user: { username: 'stale', role: 'user' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    assert.deepEqual(await staleResolvePromise, { stale: true });

    const staleCatchPromise = env.mod.fetchSessionDeduped();
    const callCatch = calls[calls.length - 1];
    env.mod.invalidateSessionCache();
    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    callCatch.deferred.reject(abortErr);
    assert.deepEqual(await staleCatchPromise, { stale: true });

    // Genuine non-superseded 401 still clears caches and resolves authenticated: false
    const unauthPromise = env.mod.fetchSessionDeduped();
    const call401 = calls[calls.length - 1];
    call401.deferred.resolve(new Response('', { status: 401 }));
    const unauthResult = await unauthPromise;
    assert.equal(unauthResult.authenticated, false);
    assert.equal(unauthResult.stale, undefined);
    assert.equal(env.clearedOfflineCalls.length, 1);

    env.cleanupEffect();
  });

  it('retries automatically on bare invalidateSessionCache() while gen=0 is in flight and settles loading: false with live gen=1 session', async () => {
    const calls = [];
    const env = loadCheckSessionModule({
      pathname: '/edit',
      fetchImpl: (_url, opts) => {
        const d = createDeferred();
        calls.push({ deferred: d, signal: opts?.signal });
        return d.promise;
      },
    });

    // 1. Mount hook (e.g. RequireRole on /edit) -> gen=0 starts, loading: true
    const hookApi = env.mod.useCheckSession({ enabled: true });
    assert.equal(calls.length, 1);
    assert.equal(env.getHookState().loading, true);
    const gen0 = calls[0];
    assert.equal(gen0.signal.aborted, false);

    // 2. External caller invokes bare invalidateSessionCache() (e.g. background XHR 401 or 403)
    env.mod.invalidateSessionCache();
    assert.equal(
      gen0.signal.aborted,
      true,
      'Bare invalidateSessionCache() must abort inflight gen=0',
    );

    // 3. Browser rejects aborted gen=0 with AbortError -> gen=0 resolves { stale: true }
    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    gen0.deferred.reject(abortErr);
    await new Promise((r) => setTimeout(r, 15));

    // Hook MUST automatically trigger/join gen=1 instead of staying stuck in loading: true
    assert.equal(
      calls.length,
      2,
      'Stale gen=0 without authClearedSeq change must automatically trigger gen=1',
    );
    const gen1 = calls[1];
    assert.equal(gen1.signal.aborted, false);

    // 4. Resolve live gen=1 session -> hook settles loading: false with live user
    gen1.deferred.resolve(
      new Response(
        JSON.stringify({
          authenticated: true,
          user: { username: 'alice', role: 'admin' },
          remember: true,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(env.getHookState().loading, false);
    assert.equal(env.getHookState().authenticated, true);
    assert.equal(env.getHookState().user?.username, 'alice');

    // 5. Same recovery works inside runCheck() / hookApi.refresh()
    const refreshPromise = hookApi.refresh();
    assert.equal(calls.length, 3);
    const gen2 = calls[2];
    env.mod.invalidateSessionCache();
    assert.equal(gen2.signal.aborted, true);
    gen2.deferred.reject(abortErr);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(calls.length, 4);
    calls[3].deferred.resolve(
      new Response(
        JSON.stringify({
          authenticated: true,
          user: { username: 'bob', role: 'editor' },
          remember: true,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await refreshPromise;
    assert.equal(env.getHookState().loading, false);
    assert.equal(env.getHookState().authenticated, true);
    assert.equal(env.getHookState().user?.username, 'bob');

    env.cleanupEffect();
  });

  it('caps stale retries at 3 and settles loading: false cleanly, and never retries after gallery:unauthorized clears auth', async () => {
    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';

    // Part A: 4 consecutive bare invalidations hit the retry cap (3) and settle loading: false
    const capCalls = [];
    const capEnv = loadCheckSessionModule({
      pathname: '/stats',
      fetchImpl: (_url, opts) => {
        const d = createDeferred();
        capCalls.push({ deferred: d, signal: opts?.signal });
        return d.promise;
      },
    });
    capEnv.mod.useCheckSession({ enabled: true });
    assert.equal(capCalls.length, 1);

    for (let i = 0; i < 4; i += 1) {
      const current = capCalls[i];
      capEnv.mod.invalidateSessionCache();
      assert.equal(current.signal.aborted, true);
      current.deferred.reject(abortErr);
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.equal(
      capCalls.length,
      4,
      'Must perform initial attempt + 3 stale retries and stop at cap (4 total fetches)',
    );
    assert.equal(
      capEnv.getHookState().loading,
      false,
      'Hook must settle loading: false once stale retry cap is exhausted',
    );
    capEnv.cleanupEffect();

    // Part B: gallery:unauthorized increments authClearedSeq -> no retry fetch, loading: false
    const unauthCalls = [];
    const unauthEnv = loadCheckSessionModule({
      pathname: '/login',
      fetchImpl: (_url, opts) => {
        const d = createDeferred();
        unauthCalls.push({ deferred: d, signal: opts?.signal });
        return d.promise;
      },
    });
    unauthEnv.mod.useCheckSession({ enabled: true });
    assert.equal(unauthCalls.length, 1);

    unauthEnv.mockWindow.dispatchEvent('gallery:unauthorized');
    assert.equal(unauthCalls[0].signal.aborted, true);
    unauthCalls[0].deferred.reject(abortErr);
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(
      unauthCalls.length,
      1,
      'Must NOT retry /api/check-session after authClearedSeq advanced',
    );
    assert.equal(unauthEnv.getHookState().loading, false);
    assert.equal(unauthEnv.getHookState().authenticated, false);
    unauthEnv.cleanupEffect();

    // Part C: GalleryList & GalleryView guard aborted fetches before invalidateSessionCache() on 401
    // and handle 403 via accessDenied without wiping session/caches
    const galleryListSrc = readFrontend('src/pages/Gallery/GalleryList.jsx');
    const galleryViewSrc = readFrontend('src/pages/Gallery/GalleryView.jsx');
    const list401Guards = galleryListSrc.match(
      /if\s*\(res\.status === 401\)\s*\{\s*if\s*\(controller\.signal\.aborted/g,
    );
    assert.equal(
      list401Guards?.length,
      2,
      'GalleryList must guard controller.signal.aborted before invalidateSessionCache() on 401 in both prefetch and loadCards',
    );
    assert.match(
      galleryListSrc,
      /if\s*\(res\.status === 403\)\s*\{\s*if\s*\(controller\.signal\.aborted[\s\S]*?setAccessDenied\(true\)/,
      'GalleryList must guard aborted signal and show accessDenied on 403 without redirecting',
    );
    assert.match(
      galleryViewSrc,
      /if\s*\(res\.status === 401\)\s*\{\s*if\s*\(signal\?\.aborted/,
      'GalleryView must guard signal?.aborted before invalidateSessionCache() on 401 in fetchPage',
    );
    assert.match(
      galleryViewSrc,
      /if\s*\(res\.status === 403\)\s*\{[\s\S]*?err\.httpStatus\s*=\s*403/,
      'GalleryView must separate 403 from 401 session wipe/redirect',
    );
  });
});

describe('Fix 3 — ShortcutSetupModal Set of AbortControllers (no cross-abort between Create and Revoke)', () => {
  const modalSrc = readFrontend(
    'src/components/ShortcutSetupModal/ShortcutSetupModal.jsx',
  );

  it('replaces shared mutationAbortRef with activeMutationsRef Set aborted only on close/unmount', () => {
    assert.doesNotMatch(
      modalSrc,
      /\bmutationAbortRef\b/,
      'Shared single mutationAbortRef must be completely removed',
    );
    assert.match(modalSrc, /const activeMutationsRef = useRef\(new Set\(\)\);/);
    assert.match(
      modalSrc,
      /activeMutationsRef\.current\.add\(controller\);[\s\S]*?activeMutationsRef\.current\.delete\(controller\);/,
    );
    assert.match(modalSrc, /abortActiveMutations\(\);/);
  });

  it('never aborts an in-flight Create Token POST when Revoke runs concurrently, and aborts all active mutations on close/unmount', async () => {
    const handleCreateSrc = extractFunctionSource(
      modalSrc,
      'const handleCreateToken = async (event) =>',
    );
    const handleRevokeSrc = extractFunctionSource(
      modalSrc,
      'const handleRevoke = async (tokenId) =>',
    );
    const abortHelperSrc = extractFunctionSource(
      modalSrc,
      'const abortActiveMutations = useCallback(() =>',
    );
    const abortBody = extractFunctionSource(abortHelperSrc, '() =>');
    const createFn = extractFunctionSource(handleCreateSrc, 'async (event) =>');
    const revokeFn = extractFunctionSource(
      handleRevokeSrc,
      'async (tokenId) =>',
    );

    const activeMutationsRef = { current: new Set() };
    const fetchCalls = [];
    let tokens = [{ id: 'old-1', label: 'Old iPhone' }];
    let createdToken = '';
    let createdTokenId = '';
    let creating = false;
    let revokingId = '';
    const notifications = [];

    const env = {
      activeMutationsRef,
      isMountedRef: { current: true },
      openRef: { current: true },
      creating: false,
      revokingId: '',
      label: 'New iPhone',
      defaultTokenLabel: 'iPhone Shortcuts',
      createdTokenId: '',
      UPLOAD_TOKENS_API: '/api/gallery/upload-tokens',
      AbortController,
      JSON,
      encodeURIComponent,
      t: (k) => k,
      setCreating: (v) => {
        creating = v;
        env.creating = v;
      },
      setRevokingId: (v) => {
        revokingId = v;
        env.revokingId = v;
      },
      setCreatedToken: (v) => {
        createdToken = v;
      },
      setCreatedTokenId: (v) => {
        createdTokenId = v;
        env.createdTokenId = v;
      },
      setShowToken: () => {},
      setTokens: (updater) => {
        tokens = typeof updater === 'function' ? updater(tokens) : updater;
      },
      loadTokens: () => {},
      normalizeTokenRow: (row) =>
        row?.id ? { id: String(row.id), label: row.label } : null,
      notify: (n) => notifications.push(n),
      notifyError: (e) => notifications.push({ status: 'error', e }),
      parseApiResponse: async (res) => ({ data: await res.json() }),
      csrfFetch: (url, opts) => {
        const d = createDeferred();
        fetchCalls.push({
          url,
          method: opts.method,
          signal: opts.signal,
          deferred: d,
        });
        return d.promise;
      },
    };

    const { handleCreateToken, handleRevoke, abortActiveMutations } =
      new Function(
        ...Object.keys(env),
        `
      const handleCreateToken = ${createFn};
      const handleRevoke = ${revokeFn};
      const abortActiveMutations = ${abortBody};
      return { handleCreateToken, handleRevoke, abortActiveMutations };
    `,
      )(...Object.values(env));

    // 1. Start Create Token POST (stays in flight)
    const createPromise = handleCreateToken({ preventDefault() {} });
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].method, 'POST');
    assert.equal(activeMutationsRef.current.size, 1);

    // 2. While Create POST is still in flight, click Revoke on old-1
    const revokePromise = handleRevoke('old-1');
    assert.equal(fetchCalls.length, 2);
    assert.equal(fetchCalls[1].method, 'DELETE');
    assert.equal(activeMutationsRef.current.size, 2);

    // CRITICAL: Revoke MUST NOT abort the in-flight Create Token POST!
    assert.equal(fetchCalls[0].signal.aborted, false);
    assert.equal(fetchCalls[1].signal.aborted, false);

    // 3. Complete Revoke DELETE first
    fetchCalls[1].deferred.resolve(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    await revokePromise;
    assert.equal(fetchCalls[0].signal.aborted, false);
    assert.equal(activeMutationsRef.current.size, 1);
    assert.equal(revokingId, '');

    // 4. Complete Create Token POST — one-time Bearer token MUST be preserved!
    fetchCalls[0].deferred.resolve(
      new Response(
        JSON.stringify({
          token: 'pg_up_one_time_secret_token',
          item: { id: 'new-2', label: 'New iPhone' },
        }),
        { status: 201 },
      ),
    );
    await createPromise;
    assert.equal(createdToken, 'pg_up_one_time_secret_token');
    assert.equal(createdTokenId, 'new-2');
    assert.deepEqual(
      tokens.map((item) => item.id),
      ['new-2'],
    );
    assert.equal(creating, false);
    assert.equal(activeMutationsRef.current.size, 0);

    // 5. Modal close / unmount aborts ALL active mutations in the Set
    const create2 = handleCreateToken({ preventDefault() {} });
    const revoke2 = handleRevoke('new-2');
    assert.equal(activeMutationsRef.current.size, 2);
    const sigA = fetchCalls[2].signal;
    const sigB = fetchCalls[3].signal;
    abortActiveMutations();
    assert.equal(sigA.aborted, true);
    assert.equal(sigB.aborted, true);
    assert.equal(activeMutationsRef.current.size, 0);

    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    fetchCalls[2].deferred.reject(abortErr);
    fetchCalls[3].deferred.reject(abortErr);
    await Promise.all([create2, revoke2]);
  });
});

describe('Fix 4 — ShareTargetPage ?error=quota handling & RU/EN shareTarget.quotaError parity', () => {
  const shareTargetSrc = readFrontend(
    'src/pages/ShareTarget/ShareTargetPage.jsx',
  );

  it('defines shareTarget.quotaError in both ru.js and en.js with identical placeholders', () => {
    assert.equal(typeof ru['shareTarget.quotaError'], 'string');
    assert.equal(typeof en['shareTarget.quotaError'], 'string');
    assert.ok(ru['shareTarget.quotaError'].trim().length > 10);
    assert.ok(en['shareTarget.quotaError'].trim().length > 10);

    const ruPlaceholders = (
      ru['shareTarget.quotaError'].match(/\{[^}]+\}/g) || []
    ).sort();
    const enPlaceholders = (
      en['shareTarget.quotaError'].match(/\{[^}]+\}/g) || []
    ).sort();
    assert.deepEqual(ruPlaceholders, enPlaceholders);
  });

  it('parses ?error=quota and ?dropped= query parameters accurately', () => {
    const parseFnSrc = extractFunctionSource(
      shareTargetSrc,
      'function parseShareTargetQuery(search)',
    );
    const parseShareTargetQuery = new Function(
      'URLSearchParams',
      'Number',
      `${parseFnSrc}\nreturn parseShareTargetQuery;`,
    )(URLSearchParams, Number);

    assert.deepEqual(parseShareTargetQuery('?received=0&error=quota'), {
      dropped: 0,
      isQuotaError: true,
    });
    assert.deepEqual(parseShareTargetQuery('?received=1&dropped=7'), {
      dropped: 7,
      isQuotaError: false,
    });
    assert.deepEqual(
      parseShareTargetQuery('?received=0&dropped=3&error=quota'),
      { dropped: 3, isQuotaError: true },
    );
    assert.deepEqual(parseShareTargetQuery('?received=0&error=other'), {
      dropped: 0,
      isQuotaError: false,
    });
    assert.deepEqual(parseShareTargetQuery(''), {
      dropped: 0,
      isQuotaError: false,
    });
  });

  it('shows warning notification and clean empty-state message before stripping ?error=quota via history.replaceState', () => {
    const quotaIdx = shareTargetSrc.indexOf('if (hasQuotaError)');
    const notifyIdx = shareTargetSrc.indexOf(
      "message: tRef.current('shareTarget.quotaError')",
      quotaIdx,
    );
    const replaceIdx = shareTargetSrc.indexOf(
      "window.history.replaceState(null, '', location.pathname)",
      quotaIdx,
    );
    assert.ok(quotaIdx > 0, 'hasQuotaError branch must exist');
    assert.ok(
      notifyIdx > quotaIdx,
      'quota warning toast must run inside hasQuotaError',
    );
    assert.ok(
      replaceIdx > notifyIdx,
      'history.replaceState must run AFTER showing the quota warning toast',
    );
    assert.match(
      shareTargetSrc,
      /if\s*\(hasQuotaError\)\s*\{[\s\S]*?setQuotaErrorNotice\(true\);[\s\S]*?notify\(\{\s*status:\s*'warning',\s*message:\s*tRef\.current\('shareTarget\.quotaError'\)/,
    );
    assert.match(
      shareTargetSrc,
      /if\s*\(shouldStripQuery\)\s*\{[\s\S]*?window\.history\.replaceState\(null,\s*'',\s*location\.pathname\)/,
    );
    assert.match(
      shareTargetSrc,
      /quotaErrorNotice\s*\?\s*t\('shareTarget\.quotaError'\)\s*:\s*t\('shareTarget\.emptyText'\)/,
    );
  });
});

describe('Pass 3 Surgical Fixes — Login/404 SW client URL, pg-shell-v2 + icon SWR, keyed GalleryView & GalleryEdit reset', () => {
  function createMockSwCaches(initial = {}) {
    const stores = new Map();
    for (const [cacheName, entries] of Object.entries(initial)) {
      stores.set(cacheName, new Map(Object.entries(entries)));
    }
    const keyOf = (req) => (typeof req === 'string' ? req : req.url);
    return {
      _stores: stores,
      async open(name) {
        if (!stores.has(name)) stores.set(name, new Map());
        const store = stores.get(name);
        return {
          async match(req) {
            const found = store.get(keyOf(req));
            return found ? found.clone() : undefined;
          },
          async put(req, res) {
            store.set(keyOf(req), res.clone());
          },
          async delete(req) {
            return store.delete(keyOf(req));
          },
          async keys() {
            return Array.from(store.keys()).map((u) => new Request(u));
          },
        };
      },
      async has(name) {
        return stores.has(name);
      },
      async keys() {
        return Array.from(stores.keys());
      },
      async delete(name) {
        return stores.delete(name);
      },
    };
  }

  function loadSwForPass3({ cachesImpl, fetchImpl } = {}) {
    const swSrc = readFrontend('public/sw.js');
    const listeners = new Map();
    const cachesObj = cachesImpl ?? createMockSwCaches();
    const fetchCalls = [];
    const selfObj = {
      location: { origin: 'https://gallery.example.com' },
      caches: cachesObj,
      clients: {
        async claim() {},
        async get() {
          return null;
        },
        async matchAll() {
          return [];
        },
        async openWindow() {},
      },
      skipWaiting: async () => {},
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
    };
    const sandbox = {
      self: selfObj,
      URL,
      URLSearchParams,
      Request,
      Response,
      Headers,
      FormData,
      Promise,
      Set,
      Map,
      Array,
      Object,
      Math,
      Number,
      String,
      Boolean,
      Date,
      JSON,
      RegExp,
      Error,
      TypeError,
      setTimeout,
      clearTimeout,
      fetch: async (input, init) => {
        fetchCalls.push({
          url: typeof input === 'string' ? input : input.url,
          init,
        });
        return fetchImpl(input, init);
      },
    };
    vm.runInNewContext(swSrc, sandbox, { filename: 'public/sw.js' });
    return {
      cachesImpl: cachesObj,
      fetchCalls,
      async dispatch(type, ev = {}) {
        const waitPromises = [];
        let responsePromise = null;
        const eventObj = {
          ...ev,
          waitUntil(p) {
            waitPromises.push(Promise.resolve(p));
          },
          respondWith(p) {
            responsePromise = Promise.resolve(p);
          },
        };
        for (const fn of listeners.get(type) || []) {
          fn(eventObj);
        }
        const res = responsePromise ? await responsePromise : undefined;
        await Promise.all(waitPromises);
        return res;
      },
    };
  }

  it('uses full-document navigation in Login.jsx and 404.jsx so Chromium WindowClient.url never stays pinned to /login or /404', () => {
    const loginSrc = readFrontend('src/pages/Login/Login.jsx');
    assert.doesNotMatch(
      loginSrc,
      /\buseNavigate\b/,
      'Login.jsx must not import or call useNavigate',
    );
    assert.doesNotMatch(
      loginSrc,
      /\bnavigate\s*\(/,
      'Login.jsx must not use SPA navigate() to leave /login',
    );
    const replaceMatches = loginSrc.match(/window\.location\.replace\('\/'\)/g);
    assert.equal(
      replaceMatches?.length,
      2,
      'Login.jsx must use window.location.replace("/") in both authenticated and state===null redirects',
    );

    const notFoundSrc = readFrontend('src/pages/404/404.jsx');
    assert.doesNotMatch(
      notFoundSrc,
      /\bfrom\s+['"]react-router-dom['"]/,
      '404.jsx must not import Link from react-router-dom',
    );
    assert.doesNotMatch(notFoundSrc, /<Link\b/);
    assert.match(
      notFoundSrc,
      /<a\s+href="\/"\s+className=\{styles\.backButton\}>/,
    );
  });

  it('bumps SHELL_CACHE to pg-shell-v2, deletes legacy pg-shell-v1 on activate, and revalidates static icons with cache: no-cache', async () => {
    assert.equal(SHELL_CACHE_NAME, 'pg-shell-v2');
    const swSrc = readFrontend('public/sw.js');
    assert.match(swSrc, /const SHELL_CACHE = 'pg-shell-v2';/);
    assert.match(
      swSrc,
      /async function handleStaleWhileRevalidateIcon[\s\S]*?fetch\(request,\s*\{\s*cache:\s*'no-cache'\s*\}\)/,
    );

    const cachesImpl = createMockSwCaches({
      'pg-shell-v1': {
        'https://gallery.example.com/icon-192.png': new Response('old-0400a1d'),
        'https://gallery.example.com/assets/index-OLD.js': new Response('old'),
      },
      'pg-shell-v2': {
        'https://gallery.example.com/index.html': new Response(
          '<html>v3</html>',
        ),
      },
      'pg-previews-v1': {},
      'pg-meta-v1': {},
    });

    const sw = loadSwForPass3({
      cachesImpl,
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input.url;
        if (url.endsWith('/sw-precache.json')) {
          return new Response('[]', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const headers = new Headers({
          'Content-Type': url.endsWith('.svg') ? 'image/svg+xml' : 'image/png',
        });
        const res = {
          ok: true,
          status: 200,
          type: 'basic',
          headers,
          clone() {
            return { ...res };
          },
          text: async () => `fresh-v3:${url}`,
        };
        return res;
      },
    });

    await sw.dispatch('activate');
    assert.equal(
      await cachesImpl.has('pg-shell-v1'),
      false,
      'activate must purge legacy pg-shell-v1 cache',
    );
    assert.equal(await cachesImpl.has('pg-shell-v2'), true);
    assert.equal(await cachesImpl.has('pg-previews-v1'), true);
    assert.equal(await cachesImpl.has('pg-meta-v1'), true);

    // Fetch a static brand icon -> must revalidate with { cache: 'no-cache' } and store into pg-shell-v2
    const iconRes = await sw.dispatch('fetch', {
      request: new Request('https://gallery.example.com/icon-192.png', {
        method: 'GET',
      }),
    });
    assert.equal(iconRes.status, 200);
    assert.equal(
      await iconRes.text(),
      'fresh-v3:https://gallery.example.com/icon-192.png',
    );

    const iconFetch = sw.fetchCalls.find((c) =>
      c.url.endsWith('/icon-192.png'),
    );
    assert.ok(iconFetch, 'Expected network fetch for /icon-192.png');
    assert.equal(
      iconFetch.init?.cache,
      'no-cache',
      'handleStaleWhileRevalidateIcon must bypass HTTP max-age via cache: no-cache',
    );
    assert.equal(
      cachesImpl._stores
        .get('pg-shell-v2')
        .has('https://gallery.example.com/icon-192.png'),
      true,
    );
    assert.equal(await cachesImpl.has('pg-shell-v1'), false);
  });

  it('keys GalleryView by year/category in App.jsx and guards deep-link + resets title/notFound on prefixChanged in GalleryView.jsx', () => {
    const appSrc = readFrontend('src/App.jsx');
    assert.match(
      appSrc,
      /function ValidatedGalleryView\(\)[\s\S]*?return <GalleryView key=\{`\$\{year\}\/\$\{category\}`\} \/>;/,
    );

    const gvSrc = readFrontend('src/pages/Gallery/GalleryView.jsx');
    assert.match(
      gvSrc,
      /const \[loadedPrefix, setLoadedPrefix\] = useState\(prefixKey\);[\s\S]*?const loadedPrefixRef = useRef\(loadedPrefix\);[\s\S]*?loadedPrefixRef\.current = loadedPrefix;/,
    );
    assert.match(
      gvSrc,
      /if \(prefixChanged\) \{[\s\S]*?const seeded = readInitialFolderCache\(prefixKey\);[\s\S]*?cardTitleRef\.current = seededTitle;[\s\S]*?setCardTitle\(seededTitle\);[\s\S]*?setNotFound\(false\);[\s\S]*?\}[\s\S]*?setLoadedPrefix\(prefixKey\);[\s\S]*?if \(browserOffline\)/,
    );
    assert.match(
      gvSrc,
      /loadedPrefix !== prefixKey \|\|\s*loadedPrefixRef\.current !== prefixKey/,
      'Deep-link effect must guard against stale prefix state before reading visibleItems/loaded/nextOffset',
    );
  });

  it('clears previous album media/trash/reorder/busy state and keys UploadPanel by targetPathFromUrl in GalleryEdit.jsx', () => {
    const editSrc = readFrontend('src/pages/Gallery/GalleryEdit.jsx');
    assert.match(
      editSrc,
      /uploadItemsRef\.current = \[\];[\s\S]*?setUploadItems\(\[\]\);[\s\S]*?galleryItemsRef\.current = \[\];[\s\S]*?setGalleryItems\(\[\]\);[\s\S]*?setGalleryPendingDeleteItems\(\[\]\);[\s\S]*?setReorderBaseOrder\(\[\]\);[\s\S]*?setMediaActionBusyKey\(''\);[\s\S]*?setSelectedKeys\(new Set\(\)\);[\s\S]*?suppressClickUntilRef\.current = 0;[\s\S]*?\}, \[targetPathFromUrl,/,
    );
    assert.doesNotMatch(editSrc, /\bsettingCoverKey\b/);
    assert.match(
      editSrc,
      /<UploadPanel\s+key=\{targetPathFromUrl\}\s+folderPath=\{targetPathFromUrl\}/,
    );
  });
});

describe('Hygiene — pure LF line endings across all owned files', () => {
  it('enforces pure LF (\\n) with zero CR bytes', () => {
    const ownedFiles = [
      'src/pages/Drop/DropUploadPage.jsx',
      'src/hooks/useCheckSession.jsx',
      'src/components/ShortcutSetupModal/ShortcutSetupModal.jsx',
      'src/pages/ShareTarget/ShareTargetPage.jsx',
      'src/pages/Login/Login.jsx',
      'src/pages/404/404.jsx',
      'public/sw.js',
      'src/utils/offlinePreviewCache.js',
      'src/utils/mapMath.js',
      'src/App.jsx',
      'src/pages/Gallery/GalleryView.jsx',
      'src/pages/Gallery/GalleryEdit.jsx',
      'src/i18n/ru.js',
      'src/i18n/en.js',
      'test/finalFeAuditFixes.test.mjs',
    ];
    for (const rel of ownedFiles) {
      const text = readFrontend(rel);
      assert.equal(
        text.includes('\r'),
        false,
        `${rel} must use pure LF (\\n) line endings`,
      );
    }
  });
});
