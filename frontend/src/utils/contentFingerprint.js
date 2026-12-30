// Быстрый отпечаток файла (совпадает байт-в-байт с backend/utils/contentFingerprint.js)
// и лёгкий клиентский парсер EXIF DateTimeOriginal без внешних зависимостей.

export const FINGERPRINT_CHUNK_BYTES = 64 * 1024;
export const FINGERPRINT_FULL_MAX_BYTES = FINGERPRINT_CHUNK_BYTES * 2;
const EXIF_HEADER_READ_BYTES = 64 * 1024;

const EXIF_DATE_RE =
  /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?$/;
const EXIF_OFFSET_RE = /^(Z|[+-]\d{2}:\d{2})$/i;

function readBlobBytes(blob) {
  if (!blob) {
    return Promise.resolve(new Uint8Array(0));
  }
  if (typeof blob.arrayBuffer === 'function') {
    return blob.arrayBuffer().then((buf) => new Uint8Array(buf));
  }
  if (typeof FileReader !== 'undefined') {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        resolve(new Uint8Array(reader.result || new ArrayBuffer(0)));
      };
      reader.onerror = () =>
        reject(reader.error || new Error('FileReader error'));
      reader.readAsArrayBuffer(blob);
    });
  }
  return Promise.resolve(new Uint8Array(0));
}

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

// Компактный fallback SHA-256 (FIPS 180-4) на случай небезопасного HTTP-контекста
// в локальной сети, где browser crypto.subtle отсутствует.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Fallback(data) {
  const len = data.length;
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(data);
  buf[len] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 =
        ((e >>> 6) | (e << 26)) ^
        ((e >>> 11) | (e << 21)) ^
        ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 =
        ((a >>> 2) | (a << 30)) ^
        ((a >>> 13) | (a << 19)) ^
        ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

async function sha256Hex(bytes) {
  const input =
    bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  if (globalThis.crypto?.subtle?.digest) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', input);
    return bytesToHex(new Uint8Array(digest));
  }
  return bytesToHex(sha256Fallback(input));
}

async function readFingerprintSample(file) {
  if (!file) {
    return { size: 0, sample: new Uint8Array(0) };
  }

  if (file instanceof ArrayBuffer) {
    const view = new Uint8Array(file);
    return sliceBufferSample(view);
  }
  if (ArrayBuffer.isView(file)) {
    const view = new Uint8Array(file.buffer, file.byteOffset, file.byteLength);
    return sliceBufferSample(view);
  }

  const size = Math.max(0, Math.floor(Number(file.size) || 0));
  if (size <= 0) {
    return { size: 0, sample: new Uint8Array(0) };
  }
  if (size <= FINGERPRINT_FULL_MAX_BYTES) {
    const full = await readBlobBytes(file);
    return { size, sample: full };
  }

  const headSlice = file.slice(0, FINGERPRINT_CHUNK_BYTES);
  const tailSlice = file.slice(size - FINGERPRINT_CHUNK_BYTES, size);
  const [head, tail] = await Promise.all([
    readBlobBytes(headSlice),
    readBlobBytes(tailSlice),
  ]);
  const sample = new Uint8Array(head.length + tail.length);
  sample.set(head, 0);
  sample.set(tail, head.length);
  return { size, sample };
}

function sliceBufferSample(bytes) {
  const size = bytes.byteLength;
  if (size <= FINGERPRINT_FULL_MAX_BYTES) {
    return { size, sample: bytes };
  }
  const head = bytes.subarray(0, FINGERPRINT_CHUNK_BYTES);
  const tail = bytes.subarray(size - FINGERPRINT_CHUNK_BYTES, size);
  const sample = new Uint8Array(head.length + tail.length);
  sample.set(head, 0);
  sample.set(tail, head.length);
  return { size, sample };
}

/**
 * Вычисляет быстрый отпечаток файла формата `v1:<size>:<sha256hex>`.
 * Для файлов > 128 KiB читает только первые 64 KiB + последние 64 KiB,
 * поэтому даже 5 ГБ видео хэшируется за < 2 мс.
 */
export async function computeFastContentFingerprint(file) {
  const { size, sample } = await readFingerprintSample(file);
  const hex = await sha256Hex(sample);
  return `v1:${size}:${hex}`;
}

function readAscii(bytes, offset, length) {
  if (offset < 0 || length <= 0 || offset + length > bytes.length) {
    return '';
  }
  let out = '';
  for (let i = 0; i < length; i += 1) {
    const code = bytes[offset + i];
    if (code === 0) break;
    out += String.fromCharCode(code);
  }
  return out.trim();
}

function parseExifDateString(rawDate, rawOffset = '') {
  const match = String(rawDate || '')
    .trim()
    .match(EXIF_DATE_RE);
  if (!match) {
    return null;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);

  if (
    year < 1970 ||
    year > 2100 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }

  // Строгая проверка календарной даты до применения часового смещения
  // (отсеивает несуществующие даты вроде 2025:02:29 или 2026:04:31).
  const calendarCheck = new Date(
    Date.UTC(year, month - 1, day, hour, minute, second),
  );
  if (
    !Number.isFinite(calendarCheck.getTime()) ||
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    return null;
  }

  const offset = String(rawOffset || '').trim();
  if (offset && EXIF_OFFSET_RE.test(offset)) {
    if (offset.toUpperCase() !== 'Z') {
      const offHour = Number(offset.slice(1, 3));
      const offMin = Number(offset.slice(4, 6));
      if (offHour > 23 || offMin > 59) {
        return null;
      }
    }
    const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}${offset}`;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : null;
  }

  const date = new Date(year, month - 1, day, hour, minute, second);
  const ms = date.getTime();
  return Number.isFinite(ms) ? ms : null;
}

function readIfdEntries(view, bytes, tiffStart, ifdRelOffset, littleEndian) {
  const ifdAbs = tiffStart + ifdRelOffset;
  if (ifdRelOffset < 0 || ifdAbs + 2 > bytes.length) {
    return [];
  }
  const count = view.getUint16(ifdAbs, littleEndian);
  const safeCount = Math.min(count, 256);
  const entries = [];
  for (let i = 0; i < safeCount; i += 1) {
    const entryOffset = ifdAbs + 2 + i * 12;
    if (entryOffset + 12 > bytes.length) {
      break;
    }
    const tag = view.getUint16(entryOffset, littleEndian);
    const type = view.getUint16(entryOffset + 2, littleEndian);
    const numValues = view.getUint32(entryOffset + 4, littleEndian);
    const valueOffsetRaw = entryOffset + 8;
    entries.push({ tag, type, numValues, valueOffsetRaw });
  }
  return entries;
}

function readIfdAsciiValue(view, bytes, tiffStart, entry, littleEndian) {
  // type 2 = ASCII
  if (entry.type !== 2 || entry.numValues === 0 || entry.numValues > 64) {
    return '';
  }
  if (entry.numValues <= 4) {
    return readAscii(bytes, entry.valueOffsetRaw, entry.numValues);
  }
  const relOffset = view.getUint32(entry.valueOffsetRaw, littleEndian);
  const absOffset = tiffStart + relOffset;
  if (absOffset < tiffStart || absOffset + entry.numValues > bytes.length) {
    return '';
  }
  return readAscii(bytes, absOffset, entry.numValues);
}

function parseTiffTakenAtMs(bytes, tiffStart) {
  if (tiffStart < 0 || tiffStart + 8 > bytes.length) {
    return null;
  }

  const b0 = bytes[tiffStart];
  const b1 = bytes[tiffStart + 1];
  let littleEndian;
  if (b0 === 0x49 && b1 === 0x49) {
    littleEndian = true; // II
  } else if (b0 === 0x4d && b1 === 0x4d) {
    littleEndian = false; // MM
  } else {
    return null;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint16(tiffStart + 2, littleEndian) !== 0x002a) {
    return null;
  }

  const ifd0Offset = view.getUint32(tiffStart + 4, littleEndian);
  const ifd0Entries = readIfdEntries(
    view,
    bytes,
    tiffStart,
    ifd0Offset,
    littleEndian,
  );

  let exifIfdOffset = null;
  let ifd0DateTime = '';

  for (const entry of ifd0Entries) {
    if (entry.tag === 0x8769 && (entry.type === 4 || entry.type === 3)) {
      exifIfdOffset =
        entry.type === 3
          ? view.getUint16(entry.valueOffsetRaw, littleEndian)
          : view.getUint32(entry.valueOffsetRaw, littleEndian);
    } else if (entry.tag === 0x0132) {
      ifd0DateTime = readIfdAsciiValue(
        view,
        bytes,
        tiffStart,
        entry,
        littleEndian,
      );
    }
  }

  let dateTimeOriginal = '';
  let dateTimeDigitized = '';
  let offsetTimeOriginal = '';

  if (exifIfdOffset !== null && exifIfdOffset > 0) {
    const exifEntries = readIfdEntries(
      view,
      bytes,
      tiffStart,
      exifIfdOffset,
      littleEndian,
    );
    for (const entry of exifEntries) {
      if (entry.tag === 0x9003) {
        dateTimeOriginal = readIfdAsciiValue(
          view,
          bytes,
          tiffStart,
          entry,
          littleEndian,
        );
      } else if (entry.tag === 0x9004) {
        dateTimeDigitized = readIfdAsciiValue(
          view,
          bytes,
          tiffStart,
          entry,
          littleEndian,
        );
      } else if (entry.tag === 0x9011) {
        offsetTimeOriginal = readIfdAsciiValue(
          view,
          bytes,
          tiffStart,
          entry,
          littleEndian,
        );
      }
    }
  }

  return (
    parseExifDateString(dateTimeOriginal, offsetTimeOriginal) ??
    parseExifDateString(dateTimeDigitized, offsetTimeOriginal) ??
    parseExifDateString(ifd0DateTime)
  );
}

function parseExifTakenAtFromBytes(bytes) {
  if (!bytes || bytes.length < 12) {
    return null;
  }

  // Raw TIFF / DNG / CR2 / NEF / ARW
  if (
    (bytes[0] === 0x49 && bytes[1] === 0x49) ||
    (bytes[0] === 0x4d && bytes[1] === 0x4d)
  ) {
    return parseTiffTakenAtMs(bytes, 0);
  }

  // JPEG (SOI: 0xFF 0xD8)
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return null;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 2;

  while (pos + 4 <= bytes.length) {
    if (bytes[pos] !== 0xff) {
      break;
    }
    while (pos < bytes.length && bytes[pos] === 0xff) {
      pos += 1;
    }
    if (pos >= bytes.length) {
      break;
    }
    const marker = bytes[pos];
    pos += 1;

    // EOI или SOS — метаданных дальше нет
    if (marker === 0xd9 || marker === 0xda) {
      break;
    }
    // Маркеры без длины (RST0..RST7, TEM)
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue;
    }
    if (pos + 2 > bytes.length) {
      break;
    }
    const segLen = view.getUint16(pos, false);
    if (segLen < 2) {
      break;
    }
    const payloadStart = pos + 2;
    const payloadEnd = Math.min(bytes.length, pos + segLen);

    if (
      marker === 0xe1 &&
      payloadStart + 6 <= payloadEnd &&
      bytes[payloadStart] === 0x45 &&
      bytes[payloadStart + 1] === 0x78 &&
      bytes[payloadStart + 2] === 0x69 &&
      bytes[payloadStart + 3] === 0x66 &&
      bytes[payloadStart + 4] === 0x00 &&
      bytes[payloadStart + 5] === 0x00
    ) {
      const parsed = parseTiffTakenAtMs(bytes, payloadStart + 6);
      if (parsed !== null) {
        return parsed;
      }
    }

    pos += segLen;
  }

  return null;
}

function fallbackLastModifiedMs(file) {
  const lm = Number(file?.lastModified);
  return Number.isFinite(lm) && lm > 0 ? lm : null;
}

/**
 * Извлекает время съёмки из первых 64 KiB JPEG/TIFF (EXIF DateTimeOriginal)
 * в миллисекундах epoch. Никогда не бросает исключений; при отсутствии EXIF
 * возвращает file.lastModified или null.
 */
export async function extractClientTakenAtMs(file) {
  if (!file) {
    return null;
  }

  try {
    let bytes;
    if (file instanceof ArrayBuffer) {
      bytes = new Uint8Array(
        file,
        0,
        Math.min(file.byteLength, EXIF_HEADER_READ_BYTES),
      );
    } else if (ArrayBuffer.isView(file)) {
      bytes = new Uint8Array(
        file.buffer,
        file.byteOffset,
        Math.min(file.byteLength, EXIF_HEADER_READ_BYTES),
      );
    } else if (typeof file.slice === 'function') {
      const size = Math.max(0, Number(file.size) || 0);
      const head = file.slice(0, Math.min(size, EXIF_HEADER_READ_BYTES));
      bytes = await readBlobBytes(head);
    } else {
      return fallbackLastModifiedMs(file);
    }

    const exifMs = parseExifTakenAtFromBytes(bytes);
    if (exifMs !== null) {
      return exifMs;
    }
  } catch {
    // Битый файл / ошибка чтения — тихо падаем в lastModified
  }

  return fallbackLastModifiedMs(file);
}

function readLookupValue(collection, key) {
  if (!collection || key === undefined || key === null) {
    return undefined;
  }
  if (collection instanceof Map) {
    return collection.get(key);
  }
  if (typeof collection === 'object') {
    return Object.prototype.hasOwnProperty.call(collection, key)
      ? collection[key]
      : undefined;
  }
  return undefined;
}

/**
 * Ограничивает параллелизм асинхронной обработки очереди (например, EXIF / хэш
 * для 80–150 файлов на мобильных устройствах), сохраняя порядок результатов.
 */
export async function runWithConcurrency(items, concurrency, worker) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) {
    return [];
  }
  const limit = Math.max(
    1,
    Math.min(list.length, Math.floor(Number(concurrency) || 1)),
  );
  const results = new Array(list.length);
  let cursor = 0;

  async function runWorker() {
    while (cursor < list.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(list[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

/**
 * Находит:
 * 1) Точные дубли внутри самой очереди загрузки (одинаковый непустой отпечаток
 *    fingerprintById[id] у 2+ файлов -> все копии после первой попадают в localDuplicateIds).
 * 2) Серии быстрых кадров (burst) среди не-видео файлов с валидным takenAt > 0,
 *    снятых подряд в пределах burstWindowMs (по умолчанию 4000 мс).
 */
export function detectBurstAndDuplicateGroups(
  items,
  takenAtById,
  fingerprintById,
  { burstWindowMs = 4000 } = {},
) {
  const localDuplicateIds = new Set();
  const burstGroups = [];
  const burstById = new Map();

  if (!Array.isArray(items) || items.length === 0) {
    return {
      localDuplicateIds,
      burstGroups,
      burstById,
      burstPhotoCount: 0,
    };
  }

  const parsedWindow = Number(burstWindowMs);
  const windowMs =
    Number.isFinite(parsedWindow) && parsedWindow >= 0 ? parsedWindow : 4000;

  // 1. Внутриочередные точные дубли по отпечатку (первый экземпляр оставляем)
  const seenFingerprints = new Set();
  for (const item of items) {
    if (!item || item.id === undefined || item.id === null) continue;
    const rawFp = readLookupValue(fingerprintById, item.id);
    const fp = typeof rawFp === 'string' ? rawFp.trim() : '';
    if (!fp) continue;
    if (seenFingerprints.has(fp)) {
      localDuplicateIds.add(item.id);
    } else {
      seenFingerprints.add(fp);
    }
  }

  // 2. Серии быстрых кадров (burst) среди уникальных фото с валидной датой съёмки
  const photoEntries = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item || item.id === undefined || item.id === null) continue;
    if (item.kind === 'video') continue;
    if (localDuplicateIds.has(item.id)) continue;
    const rawMs = readLookupValue(takenAtById, item.id);
    const takenAt = Number(rawMs);
    if (!Number.isFinite(takenAt) || takenAt <= 0) continue;
    photoEntries.push({
      id: item.id,
      takenAt,
      originalIndex: i,
    });
  }

  photoEntries.sort(
    (a, b) => a.takenAt - b.takenAt || a.originalIndex - b.originalIndex,
  );

  const flushRun = (run) => {
    if (run.length < 2) return;
    const groupIndex = burstGroups.length + 1;
    const itemIds = run.map((entry) => entry.id);
    burstGroups.push({ groupIndex, itemIds });
    for (const id of itemIds) {
      burstById.set(id, { groupIndex, groupSize: itemIds.length });
    }
  };

  if (photoEntries.length >= 2) {
    let currentRun = [photoEntries[0]];
    for (let i = 1; i < photoEntries.length; i += 1) {
      const prev = photoEntries[i - 1];
      const curr = photoEntries[i];
      if (curr.takenAt - prev.takenAt <= windowMs) {
        currentRun.push(curr);
      } else {
        flushRun(currentRun);
        currentRun = [curr];
      }
    }
    flushRun(currentRun);
  }

  return {
    localDuplicateIds,
    burstGroups,
    burstById,
    burstPhotoCount: burstById.size,
  };
}
