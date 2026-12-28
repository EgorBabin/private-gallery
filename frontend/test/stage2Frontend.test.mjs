import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import {
  CATEGORY_RE,
  slugifyAlbumCategory,
} from '../src/utils/transliterate.js';
import {
  FINGERPRINT_CHUNK_BYTES,
  computeFastContentFingerprint,
  extractClientTakenAtMs,
} from '../src/utils/contentFingerprint.js';

const FINGERPRINT_RE = /^v1:\d+:[a-f0-9]{64}$/;

function nodeSha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function writeAscii(target, offset, text) {
  for (let i = 0; i < text.length; i += 1) {
    target[offset + i] = text.charCodeAt(i);
  }
}

/**
 * Создаёт минимальный валидный TIFF-блок с IFD0 -> ExifIFD (DateTimeOriginal, OffsetTimeOriginal)
 * или с IFD0 DateTime, в little-endian ('II') или big-endian ('MM').
 */
function buildSyntheticTiff({
  littleEndian = true,
  dateTimeOriginal = null,
  offsetTimeOriginal = null,
  ifd0DateTime = null,
} = {}) {
  const buf = new Uint8Array(512);
  const view = new DataView(buf.buffer);

  // TIFF header (8 bytes)
  buf[0] = littleEndian ? 0x49 : 0x4d;
  buf[1] = littleEndian ? 0x49 : 0x4d;
  view.setUint16(2, 0x002a, littleEndian);
  view.setUint32(4, 8, littleEndian); // IFD0 offset = 8

  const ifd0Entries = [];
  let cursor = 120; // область значений для строк и sub-IFD

  if (ifd0DateTime) {
    const str = `${ifd0DateTime}\0`;
    const strOffset = cursor;
    writeAscii(buf, strOffset, str);
    cursor += str.length + 2;
    ifd0Entries.push({
      tag: 0x0132,
      type: 2,
      count: str.length,
      value: strOffset,
    });
  }

  let exifIfdOffset = 0;
  if (dateTimeOriginal || offsetTimeOriginal) {
    exifIfdOffset = cursor;
    const exifEntries = [];
    let exifDataCursor = exifIfdOffset + 64;

    if (dateTimeOriginal) {
      const str = `${dateTimeOriginal}\0`;
      writeAscii(buf, exifDataCursor, str);
      exifEntries.push({
        tag: 0x9003,
        type: 2,
        count: str.length,
        value: exifDataCursor,
      });
      exifDataCursor += str.length + 2;
    }

    if (offsetTimeOriginal) {
      const str = `${offsetTimeOriginal}\0`;
      writeAscii(buf, exifDataCursor, str);
      exifEntries.push({
        tag: 0x9011,
        type: 2,
        count: str.length,
        value: exifDataCursor,
      });
      exifDataCursor += str.length + 2;
    }

    view.setUint16(exifIfdOffset, exifEntries.length, littleEndian);
    exifEntries.forEach((entry, idx) => {
      const off = exifIfdOffset + 2 + idx * 12;
      view.setUint16(off, entry.tag, littleEndian);
      view.setUint16(off + 2, entry.type, littleEndian);
      view.setUint32(off + 4, entry.count, littleEndian);
      view.setUint32(off + 8, entry.value, littleEndian);
    });
    view.setUint32(
      exifIfdOffset + 2 + exifEntries.length * 12,
      0,
      littleEndian,
    );

    ifd0Entries.push({
      tag: 0x8769,
      type: 4,
      count: 1,
      value: exifIfdOffset,
    });
  }

  // Write IFD0 at offset 8
  view.setUint16(8, ifd0Entries.length, littleEndian);
  ifd0Entries.forEach((entry, idx) => {
    const off = 10 + idx * 12;
    view.setUint16(off, entry.tag, littleEndian);
    view.setUint16(off + 2, entry.type, littleEndian);
    view.setUint32(off + 4, entry.count, littleEndian);
    view.setUint32(off + 8, entry.value, littleEndian);
  });
  view.setUint32(10 + ifd0Entries.length * 12, 0, littleEndian);

  return buf;
}

function wrapTiffInJpeg(tiffBytes) {
  const segLen = 2 + 6 + tiffBytes.length;
  const out = new Uint8Array(2 + 2 + segLen + 2);
  const view = new DataView(out.buffer);
  // SOI
  out[0] = 0xff;
  out[1] = 0xd8;
  // APP1
  out[2] = 0xff;
  out[3] = 0xe1;
  view.setUint16(4, segLen, false);
  // "Exif\0\0"
  writeAscii(out, 6, 'Exif');
  out[10] = 0x00;
  out[11] = 0x00;
  out.set(tiffBytes, 12);
  // EOI
  out[out.length - 2] = 0xff;
  out[out.length - 1] = 0xd9;
  return out;
}

function makeBlobFile(bytes, { name = 'photo.jpg', lastModified = 0 } = {}) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return {
    name,
    size: data.byteLength,
    lastModified,
    slice(start, end) {
      const sub = data.slice(start, end);
      return {
        size: sub.byteLength,
        arrayBuffer: async () =>
          sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength),
      };
    },
    arrayBuffer: async () =>
      data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
  };
}

function sortByTakenAtStable(items, takenAtById) {
  return items
    .map((item, originalIndex) => {
      const raw = takenAtById[item.id];
      const takenAtMs = Number.isFinite(raw) && raw > 0 ? Number(raw) : null;
      return { item, originalIndex, takenAtMs };
    })
    .sort((a, b) => {
      if (a.takenAtMs !== null && b.takenAtMs !== null) {
        if (a.takenAtMs !== b.takenAtMs) return a.takenAtMs - b.takenAtMs;
        return a.originalIndex - b.originalIndex;
      }
      if (a.takenAtMs !== null) return -1;
      if (b.takenAtMs !== null) return 1;
      return a.originalIndex - b.originalIndex;
    })
    .map((entry) => entry.item);
}

describe('transliterate — slugifyAlbumCategory', () => {
  it('transliterates Cyrillic and mixed titles into strict CATEGORY_RE slugs', () => {
    const cases = [
      ['Адриатика 2026', 'adriatika'],
      ['Лето, да!', 'letoda'],
      ['Щука и ёжик — 2025', 'shchukaiezhik'],
      ['Ярославль & Суздаль', 'yaroslavlsuzdal'],
      ['Zürich / Łódź / Straße', 'zurichlodzstrasse'],
      ['  Крым   осень 2024  ', 'krymosen'],
    ];

    for (const [title, expected] of cases) {
      const slug = slugifyAlbumCategory(title);
      assert.equal(slug, expected);
      assert.equal(CATEGORY_RE.test(slug), true);
    }
  });

  it('returns empty string for blank or non-letter inputs and caps max length', () => {
    assert.equal(slugifyAlbumCategory(''), '');
    assert.equal(slugifyAlbumCategory('   '), '');
    assert.equal(slugifyAlbumCategory('2026 !!! — 123'), '');
    assert.equal(slugifyAlbumCategory(null), '');

    const longSlug = slugifyAlbumCategory('а'.repeat(120));
    assert.equal(longSlug.length, 48);
    assert.equal(CATEGORY_RE.test(longSlug), true);
  });
});

describe('contentFingerprint — computeFastContentFingerprint', () => {
  it('hashes small files (<= 128 KiB) in full and matches Node SHA-256 byte-for-byte', async () => {
    const bytes = crypto.randomBytes(12_345);
    const file = makeBlobFile(bytes, { name: 'small.jpg' });

    const fpFromFile = await computeFastContentFingerprint(file);
    const fpFromBuffer = await computeFastContentFingerprint(bytes);
    const expected = `v1:${bytes.length}:${nodeSha256Hex(bytes)}`;

    assert.equal(fpFromFile, expected);
    assert.equal(fpFromBuffer, expected);
    assert.equal(FINGERPRINT_RE.test(fpFromFile), true);
  });

  it('hashes only first 64 KiB + last 64 KiB on large files (even simulated 5 GiB video)', async () => {
    const fiveGib = 5 * 1024 * 1024 * 1024;
    const headBytes = crypto.randomBytes(FINGERPRINT_CHUNK_BYTES);
    const tailBytes = crypto.randomBytes(FINGERPRINT_CHUNK_BYTES);
    const sliceCalls = [];

    const hugeVirtualVideo = {
      name: 'vacation_4k.mp4',
      size: fiveGib,
      slice(start, end) {
        sliceCalls.push([start, end]);
        const payload = start === 0 ? headBytes : tailBytes;
        return {
          size: payload.byteLength,
          arrayBuffer: async () =>
            payload.buffer.slice(
              payload.byteOffset,
              payload.byteOffset + payload.byteLength,
            ),
        };
      },
    };

    const fp = await computeFastContentFingerprint(hugeVirtualVideo);
    const combined = new Uint8Array(headBytes.length + tailBytes.length);
    combined.set(headBytes, 0);
    combined.set(tailBytes, headBytes.length);
    const expected = `v1:${fiveGib}:${nodeSha256Hex(combined)}`;

    assert.equal(fp, expected);
    assert.equal(FINGERPRINT_RE.test(fp), true);
    assert.deepEqual(sliceCalls, [
      [0, FINGERPRINT_CHUNK_BYTES],
      [fiveGib - FINGERPRINT_CHUNK_BYTES, fiveGib],
    ]);
  });

  it('matches Node SHA-256 even when crypto.subtle is unavailable (pure-JS fallback)', async () => {
    const prevCryptoDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      'crypto',
    );
    const bytes = crypto.randomBytes(1024);
    const expected = `v1:${bytes.length}:${nodeSha256Hex(bytes)}`;

    try {
      Object.defineProperty(globalThis, 'crypto', {
        configurable: true,
        writable: true,
        value: {},
      });
      const fp = await computeFastContentFingerprint(bytes);
      assert.equal(fp, expected);
    } finally {
      if (prevCryptoDesc) {
        Object.defineProperty(globalThis, 'crypto', prevCryptoDesc);
      } else {
        delete globalThis.crypto;
      }
    }
  });
});

describe('contentFingerprint — extractClientTakenAtMs (EXIF)', () => {
  it('extracts EXIF DateTimeOriginal + OffsetTimeOriginal from little-endian JPEG', async () => {
    const tiff = buildSyntheticTiff({
      littleEndian: true,
      dateTimeOriginal: '2025:07:14 18:32:10',
      offsetTimeOriginal: '+03:00',
    });
    const jpeg = wrapTiffInJpeg(tiff);
    const file = makeBlobFile(jpeg, {
      name: 'sunset.jpg',
      lastModified: Date.parse('2026-01-01T00:00:00Z'),
    });

    const takenAtMs = await extractClientTakenAtMs(file);
    assert.equal(takenAtMs, Date.parse('2025-07-14T18:32:10+03:00'));
  });

  it('extracts EXIF DateTimeOriginal from big-endian TIFF/RAW header', async () => {
    const tiff = buildSyntheticTiff({
      littleEndian: false,
      dateTimeOriginal: '2024:11:02 09:15:44',
    });
    const file = makeBlobFile(tiff, { name: 'camera.dng' });

    const takenAtMs = await extractClientTakenAtMs(file);
    const expected = new Date(2024, 10, 2, 9, 15, 44).getTime();
    assert.equal(takenAtMs, expected);
  });

  it('falls back to IFD0 DateTime, then file.lastModified, and never throws on corrupt files', async () => {
    const tiffIfd0Only = buildSyntheticTiff({
      littleEndian: true,
      ifd0DateTime: '2023:05:20 12:00:00',
    });
    const jpegIfd0Only = wrapTiffInJpeg(tiffIfd0Only);
    const msIfd0 = await extractClientTakenAtMs(makeBlobFile(jpegIfd0Only));
    assert.equal(msIfd0, new Date(2023, 4, 20, 12, 0, 0).getTime());

    const corrupt = makeBlobFile(
      new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, 4]),
      {
        name: 'broken.jpg',
        lastModified: 1_700_000_000_000,
      },
    );
    assert.equal(await extractClientTakenAtMs(corrupt), 1_700_000_000_000);

    const noDate = makeBlobFile(
      new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]),
      {
        name: 'clip.mp4',
        lastModified: 0,
      },
    );
    assert.equal(await extractClientTakenAtMs(noDate), null);
    assert.equal(await extractClientTakenAtMs(null), null);
  });
});

describe('Stage 2 upload queue — duplicate marking and EXIF chronological sorting', () => {
  it('flags server duplicates, auto-skips them by default, and allows explicit override', async () => {
    const imgA = makeBlobFile(crypto.randomBytes(2048), { name: 'a.jpg' });
    const imgB = makeBlobFile(crypto.randomBytes(2048), { name: 'b.jpg' });
    const imgC = makeBlobFile(crypto.randomBytes(2048), { name: 'c.jpg' });
    const items = [
      { id: 'item-a', file: imgA },
      { id: 'item-b', file: imgB },
      { id: 'item-c', file: imgC },
    ];

    const fpEntries = await Promise.all(
      items.map(async (it) => [
        it.id,
        await computeFastContentFingerprint(it.file),
      ]),
    );
    const fpById = Object.fromEntries(fpEntries);

    // Сервер сообщает, что imgB уже есть в альбоме
    const serverDuplicates = new Set([fpById['item-b']]);
    const duplicateIds = new Set(
      items
        .filter((it) => serverDuplicates.has(fpById[it.id]))
        .map((it) => it.id),
    );
    assert.deepEqual([...duplicateIds], ['item-b']);

    // По умолчанию дубли пропускаются автоматически
    const keptDuplicateIds = new Set();
    const readyDefault = items.filter(
      (it) => !duplicateIds.has(it.id) || keptDuplicateIds.has(it.id),
    );
    assert.deepEqual(
      readyDefault.map((it) => it.id),
      ['item-a', 'item-c'],
    );

    // При явном выборе «Загрузить» дубль возвращается в отправку
    keptDuplicateIds.add('item-b');
    const readyOverride = items.filter(
      (it) => !duplicateIds.has(it.id) || keptDuplicateIds.has(it.id),
    );
    assert.deepEqual(
      readyOverride.map((it) => it.id),
      ['item-a', 'item-b', 'item-c'],
    );
  });

  it('orders mixed EXIF photos + fallback timestamps chronologically with nulls last', async () => {
    const lateJpeg = wrapTiffInJpeg(
      buildSyntheticTiff({
        dateTimeOriginal: '2026:06:10 19:00:00',
        offsetTimeOriginal: '+00:00',
      }),
    );
    const earlyJpeg = wrapTiffInJpeg(
      buildSyntheticTiff({
        dateTimeOriginal: '2026:06:10 08:30:00',
        offsetTimeOriginal: '+00:00',
      }),
    );
    const midFallback = new Uint8Array([1, 2, 3, 4]);
    const unknownFile = new Uint8Array([5, 6, 7, 8]);

    const queued = [
      { id: 'late', file: makeBlobFile(lateJpeg, { name: 'IMG_3.jpg' }) },
      {
        id: 'unknown',
        file: makeBlobFile(unknownFile, { name: 'CLIP.mp4', lastModified: 0 }),
      },
      {
        id: 'mid',
        file: makeBlobFile(midFallback, {
          name: 'IMG_2.png',
          lastModified: Date.parse('2026-06-10T12:15:00Z'),
        }),
      },
      { id: 'early', file: makeBlobFile(earlyJpeg, { name: 'IMG_1.jpg' }) },
    ];

    const takenAtEntries = await Promise.all(
      queued.map(async (it) => [it.id, await extractClientTakenAtMs(it.file)]),
    );
    const takenAtById = Object.fromEntries(takenAtEntries);

    const sorted = sortByTakenAtStable(queued, takenAtById);
    assert.deepEqual(
      sorted.map((it) => it.id),
      ['early', 'mid', 'late', 'unknown'],
    );
  });

  it('does not poison checked hashes when duplicate check is aborted or fails with 502', async () => {
    const completedHashes = new Set();
    const inflightHashes = new Map();
    const duplicateHashes = new Set();
    const fp1 = await computeFastContentFingerprint(
      makeBlobFile(crypto.randomBytes(512), { name: 'dup.jpg' }),
    );
    const fp2 = await computeFastContentFingerprint(
      makeBlobFile(crypto.randomBytes(512), { name: 'fresh.jpg' }),
    );

    const runDuplicateCheck = async (hashes, fetchImpl, signal) => {
      const unchecked = hashes.filter(
        (fp) => !completedHashes.has(fp) && !inflightHashes.has(fp),
      );
      if (unchecked.length === 0) return [];
      const reqToken = Symbol('req');
      for (const fp of unchecked) inflightHashes.set(fp, reqToken);

      try {
        const res = await fetchImpl(unchecked, signal);
        if (signal?.aborted || !res.ok) return [];
        const data = await res.json();
        if (signal?.aborted || !Array.isArray(data?.duplicates)) return [];
        for (const fp of unchecked) completedHashes.add(fp);
        for (const dup of data.duplicates) duplicateHashes.add(dup);
        return data.duplicates;
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) return [];
        return [];
      } finally {
        for (const fp of unchecked) {
          if (inflightHashes.get(fp) === reqToken) {
            inflightHashes.delete(fp);
          }
        }
      }
    };

    // 1) Aborted in-flight request (e.g. StrictMode double-effect) must NOT poison completedHashes
    const abortCtrl = new AbortController();
    const abortedPromise = runDuplicateCheck(
      [fp1, fp2],
      async (_hashes, signal) => {
        abortCtrl.abort();
        if (signal.aborted) {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          throw err;
        }
        return { ok: true, json: async () => ({ duplicates: [fp1] }) };
      },
      abortCtrl.signal,
    );
    await abortedPromise;
    assert.equal(completedHashes.size, 0);
    assert.equal(inflightHashes.size, 0);

    // 2) Transient 502 error must NOT poison completedHashes
    await runDuplicateCheck([fp1, fp2], async () => ({
      ok: false,
      status: 502,
      json: async () => ({ error: 'Bad gateway' }),
    }));
    assert.equal(completedHashes.size, 0);
    assert.equal(inflightHashes.size, 0);

    // 3) Subsequent healthy 200 response completes and marks fp1 as duplicate
    let calls = 0;
    await runDuplicateCheck([fp1, fp2], async () => {
      calls += 1;
      return { ok: true, json: async () => ({ duplicates: [fp1] }) };
    });
    assert.equal(calls, 1);
    assert.equal(completedHashes.has(fp1), true);
    assert.equal(completedHashes.has(fp2), true);
    assert.equal(duplicateHashes.has(fp1), true);
    assert.equal(duplicateHashes.has(fp2), false);

    // 4) Re-running with already-completed hashes performs zero extra requests
    await runDuplicateCheck([fp1, fp2], async () => {
      calls += 1;
      return { ok: true, json: async () => ({ duplicates: [] }) };
    });
    assert.equal(calls, 1);
  });
});
