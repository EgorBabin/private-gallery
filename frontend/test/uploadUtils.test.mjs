import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildUploadBatches,
  canPreviewInBrowser,
  canPreviewVideoInBrowser,
  clampPercent,
  formatDuration,
  formatFileSize,
  getMediaKind,
  isUploadableImage,
  isUploadableMedia,
  isUploadableVideo,
  sanitizeDisplayName,
  sanitizeDisplayText,
} from '../src/utils/imageFormats.js';
import {
  GALLERY_CARDS_CACHE_KEY,
  GALLERY_ITEMS_CACHE_KEY,
  GALLERY_ITEMS_CACHE_MAX_AGE_MS,
  GALLERY_ITEMS_CACHE_MAX_FOLDERS,
  invalidateAllGalleryCaches,
  invalidateGalleryFolderCache,
  readGalleryFolderCache,
  writeGalleryFolderCache,
} from '../src/utils/galleryCache.js';
import {
  getCsrfToken,
  invalidateCsrfToken,
  isInvalidCsrfResponse,
} from '../src/utils/csrfToken.js';
import { resolveSafeRedirect } from '../src/utils/safeRedirect.js';
import { setLanguageLocal } from '../src/i18n/index.js';

describe('imageFormats — media validation', () => {
  it('detects supported photo and video formats', () => {
    assert.equal(
      getMediaKind({ name: 'photo.JPG', type: 'image/jpeg' }),
      'image',
    );
    assert.equal(getMediaKind({ name: 'shot.ARW', type: '' }), 'image');
    assert.equal(
      getMediaKind({ name: 'clip.mp4', type: 'video/mp4' }),
      'video',
    );
    assert.equal(getMediaKind({ name: 'iphone.MOV', type: '' }), 'video');
    assert.equal(getMediaKind({ name: 'clip.mkv', type: '' }), 'video');
    assert.equal(
      getMediaKind({ name: 'clip.webm', type: 'video/webm' }),
      'video',
    );
    assert.equal(isUploadableVideo({ name: 'noext', type: 'video/mp4' }), true);
    assert.equal(
      isUploadableImage({ name: 'noext', type: 'image/webp' }),
      true,
    );
  });

  it('rejects unsupported or dangerous file types including disallowed extensions with spoofed MIME', () => {
    for (const file of [
      { name: 'evil.html', type: 'text/html' },
      { name: 'spoof.html', type: 'image/jpeg' },
      { name: 'spoof.html\u202E', type: 'image/jpeg' },
      { name: 'spoof.exe', type: 'video/mp4' },
      { name: 'xss.svg', type: 'image/svg+xml' },
      { name: 'xss.svg', type: 'image/png' },
      { name: 'playlist.m3u8', type: 'application/vnd.apple.mpegurl' },
      { name: 'playlist.m3u8', type: 'video/mp4' },
      { name: 'script.js', type: 'application/javascript' },
      { name: 'archive.zip', type: 'application/zip' },
    ]) {
      assert.equal(isUploadableMedia(file), false);
      assert.equal(isUploadableImage(file), false);
      assert.equal(isUploadableVideo(file), false);
    }
  });

  it('respects browser preview support flags including extensionless MIME fallback', () => {
    assert.equal(canPreviewInBrowser({ name: 'a.webp' }), true);
    assert.equal(canPreviewInBrowser({ name: 'a.heic' }), false);
    assert.equal(
      canPreviewInBrowser({ name: 'a.heic', type: 'image/jpeg' }),
      false,
    );
    assert.equal(canPreviewInBrowser({ name: 'a.cr3' }), false);
    assert.equal(
      canPreviewInBrowser({ name: 'noext', type: 'image/webp' }),
      true,
    );
    assert.equal(
      canPreviewInBrowser({ name: 'noext', type: 'image/jpeg' }),
      true,
    );
    assert.equal(
      canPreviewInBrowser({ name: 'noext', type: 'image/heic' }),
      false,
    );
    assert.equal(canPreviewVideoInBrowser({ name: 'v.mp4' }), true);
    assert.equal(canPreviewVideoInBrowser({ name: 'v.mkv', type: '' }), false);
    assert.equal(
      canPreviewVideoInBrowser({ name: 'v.mkv', type: 'video/mp4' }),
      false,
    );
    assert.equal(
      canPreviewVideoInBrowser({ name: 'noext', type: 'video/mp4' }),
      true,
    );
  });
});

describe('imageFormats — sanitization and formatting', () => {
  it('strips control chars and Unicode bidi overrides (including U+202E)', () => {
    const spoofingName = 'holiday\u202Egpj.mp4\u0007\n';
    const sanitized = sanitizeDisplayName(spoofingName, 40);
    assert.equal(sanitized.includes('\u202E'), false);
    assert.equal(sanitized.includes('\u0007'), false);
    assert.equal(sanitized, 'holidaygpj.mp4');
  });

  it('truncates long filenames while preserving extension', () => {
    const longName = `${'a'.repeat(60)}.mp4`;
    const out = sanitizeDisplayName(longName, 20);
    assert.ok(out.length <= 20);
    assert.ok(out.endsWith('.mp4'));
    assert.ok(out.includes('…'));
  });

  it('sanitizes generic display text safely', () => {
    assert.equal(
      sanitizeDisplayText('Hello\u202E\t\n  world\u0000', 100),
      'Hello world',
    );
    assert.equal(sanitizeDisplayText('abcdefghij', 6), 'abcde…');
  });

  it('clamps progress percentages to finite 0..100 integers', () => {
    assert.equal(clampPercent(-10), 0);
    assert.equal(clampPercent(0), 0);
    assert.equal(clampPercent(42.6), 43);
    assert.equal(clampPercent(150), 100);
    assert.equal(clampPercent(Number.NaN), 0);
    assert.equal(clampPercent(Number.POSITIVE_INFINITY), 0);
  });

  it('formats file sizes and video durations cleanly', () => {
    assert.equal(formatFileSize(0), '0 Б');
    assert.equal(formatFileSize(512), '512 Б');
    assert.equal(formatFileSize(1536), '1.5 КБ');
    assert.equal(formatFileSize(5 * 1024 * 1024), '5.0 МБ');
    assert.equal(formatFileSize(2.5 * 1024 * 1024 * 1024), '2.50 ГБ');
    assert.equal(formatFileSize(Number.NaN), '0 Б');
    setLanguageLocal('en');
    try {
      assert.equal(formatFileSize(0), '0 B');
      assert.equal(formatFileSize(1536), '1.5 KB');
      assert.equal(formatFileSize(5 * 1024 * 1024), '5.0 MB');
    } finally {
      setLanguageLocal('ru');
    }
    assert.equal(formatDuration(5), '0:05');
    assert.equal(formatDuration(84), '1:24');
    assert.equal(formatDuration(3665), '1:01:05');
    assert.equal(formatDuration(-1), '');
    assert.equal(formatDuration(Number.NaN), '');
  });
});

describe('buildUploadBatches', () => {
  it('returns empty array when all queued files were skipped as duplicates', () => {
    assert.deepEqual(buildUploadBatches([]), []);
  });
  it('groups photos together and isolates each video with its cover size', () => {
    const items = [
      { id: '1', kind: 'image', file: { size: 1_000_000 } },
      { id: '2', kind: 'image', file: { size: 2_000_000 } },
      {
        id: '3',
        kind: 'video',
        file: { size: 50_000_000 },
        coverFile: { size: 500_000 },
      },
      { id: '4', kind: 'video', file: { size: 40_000_000 }, coverFile: null },
      { id: '5', kind: 'image', file: { size: 3_000_000 } },
    ];

    const batches = buildUploadBatches(items);
    assert.equal(batches.length, 4);
    assert.equal(batches[0].kind, 'photo');
    assert.equal(batches[0].items.length, 2);
    assert.equal(batches[0].totalBytes, 3_000_000);

    assert.equal(batches[1].kind, 'video');
    assert.equal(batches[1].items[0].id, '3');
    assert.equal(batches[1].totalBytes, 50_500_000);

    assert.equal(batches[2].kind, 'video');
    assert.equal(batches[2].items[0].id, '4');
    assert.equal(batches[2].totalBytes, 40_000_000);

    assert.equal(batches[3].kind, 'photo');
    assert.equal(batches[3].items[0].id, '5');
  });

  it('splits large photo batches when exceeding maxPhotoBatchBytes', () => {
    const items = [
      { id: '1', kind: 'image', file: { size: 60 } },
      { id: '2', kind: 'image', file: { size: 60 } },
      { id: '3', kind: 'image', file: { size: 30 } },
    ];
    const batches = buildUploadBatches(items, { maxPhotoBatchBytes: 100 });
    assert.equal(batches.length, 2);
    assert.equal(batches[0].items.length, 1);
    assert.equal(batches[1].items.length, 2);
  });

  it('caps photo batches by maxFiles count', () => {
    const items = [
      { id: '1', kind: 'image', file: { size: 10 } },
      { id: '2', kind: 'image', file: { size: 10 } },
      { id: '3', kind: 'image', file: { size: 10 } },
      { id: '4', kind: 'image', file: { size: 10 } },
      { id: '5', kind: 'image', file: { size: 10 } },
    ];
    const batches = buildUploadBatches(items, { maxFiles: 2 });
    assert.equal(batches.length, 3);
    assert.equal(batches[0].items.length, 2);
    assert.equal(batches[1].items.length, 2);
    assert.equal(batches[2].items.length, 1);
  });
});

describe('resolveSafeRedirect', () => {
  it('allows relative internal paths and blocks external/protocol-relative URLs', () => {
    assert.equal(resolveSafeRedirect('/login'), '/login');
    assert.equal(resolveSafeRedirect('/auth?error=1'), '/auth?error=1');
    assert.equal(resolveSafeRedirect('//evil.com/phish'), '/login');
    assert.equal(resolveSafeRedirect('https://evil.com/login'), '/login');
    assert.equal(resolveSafeRedirect('javascript:alert(1)'), '/login');
    assert.equal(resolveSafeRedirect('/\\evil.com/phish'), '/login');
    assert.equal(resolveSafeRedirect('/ok\t/evil'), '/login');
    assert.equal(resolveSafeRedirect('/ok\r\nSet-Cookie: x'), '/login');
    assert.equal(resolveSafeRedirect(null), '/login');
    assert.equal(resolveSafeRedirect('https://evil.com', '/auth'), '/auth');
    assert.equal(resolveSafeRedirect('', '/auth'), '/auth');
  });
});

describe('galleryCache', () => {
  it('invalidates only the modified folder and clears cards cache', () => {
    const map = new Map();
    const mockStorage = {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k),
    };

    mockStorage.setItem(
      GALLERY_ITEMS_CACHE_KEY,
      JSON.stringify({
        '2026/summer': { items: [1], updatedAt: 1 },
        '2026/winter': { items: [2], updatedAt: 1 },
      }),
    );
    mockStorage.setItem(GALLERY_CARDS_CACHE_KEY, JSON.stringify({ cards: [] }));

    invalidateGalleryFolderCache('2026/summer', mockStorage);

    const remaining = JSON.parse(mockStorage.getItem(GALLERY_ITEMS_CACHE_KEY));
    assert.equal('2026/summer' in remaining, false);
    assert.equal('2026/winter' in remaining, true);
    assert.equal(mockStorage.getItem(GALLERY_CARDS_CACHE_KEY), null);

    invalidateAllGalleryCaches(mockStorage);
    assert.equal(mockStorage.getItem(GALLERY_ITEMS_CACHE_KEY), null);
  });

  it('does not throw when localStorage getter throws SecurityError', () => {
    const prevWindow = globalThis.window;
    const prevLocalStorageDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      'localStorage',
    );

    const throwSecurity = () => {
      throw new DOMException('Blocked storage', 'SecurityError');
    };

    try {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: Object.defineProperty({}, 'localStorage', {
          configurable: true,
          get: throwSecurity,
        }),
      });
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        get: throwSecurity,
      });

      assert.doesNotThrow(() => invalidateGalleryFolderCache('2026/summer'));
      assert.doesNotThrow(() => invalidateAllGalleryCaches());
    } finally {
      if (prevWindow === undefined) {
        delete globalThis.window;
      } else {
        Object.defineProperty(globalThis, 'window', {
          configurable: true,
          writable: true,
          value: prevWindow,
        });
      }
      if (prevLocalStorageDesc) {
        Object.defineProperty(globalThis, 'localStorage', prevLocalStorageDesc);
      } else {
        delete globalThis.localStorage;
      }
    }
  });

  it('recovers from QuotaExceededError and corrupted JSON without skipping cards cache removal', () => {
    const removed = [];
    const quotaStorage = {
      getItem: () =>
        JSON.stringify({
          '2026/summer': { items: [1] },
          '2026/winter': { items: [2] },
        }),
      setItem: () => {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      },
      removeItem: (key) => removed.push(key),
    };

    assert.doesNotThrow(() =>
      invalidateGalleryFolderCache('2026/summer', quotaStorage),
    );
    assert.deepEqual(removed, [
      GALLERY_ITEMS_CACHE_KEY,
      GALLERY_CARDS_CACHE_KEY,
    ]);

    const corruptRemoved = [];
    const corruptStorage = {
      getItem: () => '{not-valid-json',
      setItem: () => {},
      removeItem: (key) => corruptRemoved.push(key),
    };

    assert.doesNotThrow(() =>
      invalidateGalleryFolderCache('2026/summer', corruptStorage),
    );
    assert.deepEqual(corruptRemoved, [
      GALLERY_ITEMS_CACHE_KEY,
      GALLERY_CARDS_CACHE_KEY,
    ]);
  });

  it('reads/writes folder cache with expiry and max-folder LRU cap', () => {
    const map = new Map();
    const mockStorage = {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k),
    };

    writeGalleryFolderCache(
      '2026/summer',
      { items: [{ key: 'a' }], title: 'Лето' },
      mockStorage,
    );
    const fresh = readGalleryFolderCache('/2026/summer/', mockStorage);
    assert.equal(fresh?.title, 'Лето');
    assert.equal(fresh?.items.length, 1);

    // Протухшая запись не возвращается
    const raw = JSON.parse(mockStorage.getItem(GALLERY_ITEMS_CACHE_KEY));
    raw['2026/summer'].updatedAt =
      Date.now() - GALLERY_ITEMS_CACHE_MAX_AGE_MS - 10_000;
    mockStorage.setItem(GALLERY_ITEMS_CACHE_KEY, JSON.stringify(raw));
    assert.equal(readGalleryFolderCache('2026/summer', mockStorage), null);

    // Ограничение числа папок в кэше (LRU)
    for (let i = 0; i < GALLERY_ITEMS_CACHE_MAX_FOLDERS + 3; i += 1) {
      writeGalleryFolderCache(
        `2026/f${i}`,
        { items: [], title: `F${i}` },
        mockStorage,
      );
    }
    const stored = JSON.parse(mockStorage.getItem(GALLERY_ITEMS_CACHE_KEY));
    assert.ok(Object.keys(stored).length <= GALLERY_ITEMS_CACHE_MAX_FOLDERS);
  });
});

describe('csrfToken — cache & invalidation', () => {
  it('caches token, invalidates explicitly and on 401, and detects 403 invalid csrf', async () => {
    invalidateCsrfToken();
    let fetchCount = 0;
    const mockFetch = async () => {
      fetchCount += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ csrfToken: `token-${fetchCount}` }),
      };
    };

    const t1 = await getCsrfToken({ fetchImpl: mockFetch });
    const t2 = await getCsrfToken({ fetchImpl: mockFetch });
    assert.equal(t1, 'token-1');
    assert.equal(t2, 'token-1');
    assert.equal(fetchCount, 1);

    invalidateCsrfToken();
    const t3 = await getCsrfToken({ fetchImpl: mockFetch });
    assert.equal(t3, 'token-2');
    assert.equal(fetchCount, 2);

    // 401 сбрасывает кэш CSRF и кэш галереи в localStorage
    const prevLocalStorageDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      'localStorage',
    );
    const store = new Map();
    const mockStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };
    mockStorage.setItem(GALLERY_CARDS_CACHE_KEY, JSON.stringify({ cards: [] }));
    mockStorage.setItem(
      GALLERY_ITEMS_CACHE_KEY,
      JSON.stringify({ '2026/private': { items: [] } }),
    );
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: mockStorage,
    });

    try {
      invalidateCsrfToken();
      await assert.rejects(() =>
        getCsrfToken({
          fetchImpl: async () => ({
            ok: false,
            status: 401,
            json: async () => ({}),
          }),
        }),
      );
      assert.equal(mockStorage.getItem(GALLERY_CARDS_CACHE_KEY), null);
      assert.equal(mockStorage.getItem(GALLERY_ITEMS_CACHE_KEY), null);
    } finally {
      if (prevLocalStorageDesc) {
        Object.defineProperty(globalThis, 'localStorage', prevLocalStorageDesc);
      } else {
        delete globalThis.localStorage;
      }
    }

    assert.equal(
      isInvalidCsrfResponse(403, { error: 'Invalid CSRF token' }),
      true,
    );
    assert.equal(isInvalidCsrfResponse(403, { error: 'Forbidden' }), false);
    assert.equal(
      isInvalidCsrfResponse(401, { error: 'Invalid CSRF token' }),
      false,
    );
    invalidateCsrfToken();
  });
});
