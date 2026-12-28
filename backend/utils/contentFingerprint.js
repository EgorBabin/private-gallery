import crypto from 'crypto';
import fs from 'fs/promises';

export const FINGERPRINT_CHUNK_BYTES = 64 * 1024; // 64 KiB
export const FINGERPRINT_FULL_THRESHOLD_BYTES = FINGERPRINT_CHUNK_BYTES * 2; // 128 KiB
export const CONTENT_FINGERPRINT_RE = /^v1:\d+:[a-f0-9]{64}$/;

const MAX_CAMERA_MODEL_LEN = 120;
const EXIF_HEADER = Buffer.from('Exif\0\0', 'latin1');
const PNG_SIGNATURE = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

// TIFF / EXIF tags
const TAG_MAKE = 0x010f;
const TAG_MODEL = 0x0110;
const TAG_DATE_TIME = 0x0132;
const TAG_EXIF_IFD = 0x8769;
const TAG_DATE_TIME_ORIGINAL = 0x9003;
const TAG_CREATE_DATE = 0x9004;
const TAG_OFFSET_TIME = 0x9010;
const TAG_OFFSET_TIME_ORIGINAL = 0x9011;
const TAG_OFFSET_TIME_DIGITIZED = 0x9012;

const EXIF_DATE_RE =
    /^(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?/;
const OFFSET_RE = /^([+-])(\d{2}):?(\d{2})$/;

export function isValidContentFingerprint(value) {
    return (
        typeof value === 'string' && CONTENT_FINGERPRINT_RE.test(value.trim())
    );
}

async function readExactBytes(handle, length, position) {
    if (length <= 0) {
        return Buffer.alloc(0);
    }
    const buf = Buffer.alloc(length);
    let totalRead = 0;
    while (totalRead < length) {
        const { bytesRead } = await handle.read(
            buf,
            totalRead,
            length - totalRead,
            position + totalRead,
        );
        if (bytesRead <= 0) {
            return buf.subarray(0, totalRead);
        }
        totalRead += bytesRead;
    }
    return buf;
}

/**
 * Быстрый отпечаток содержимого, идентичный клиентскому:
 * `v1:${size}:${sha256(first64KiB + last64KiB)}` (или полный буфер при size <= 128 KiB).
 * Работает за < 2 мс даже для видео 5-10 ГБ (читает максимум 128 KiB).
 */
export async function computeFastContentFingerprint(filePathOrBuffer) {
    const hash = crypto.createHash('sha256');

    if (
        Buffer.isBuffer(filePathOrBuffer) ||
        filePathOrBuffer instanceof Uint8Array
    ) {
        const buf = Buffer.isBuffer(filePathOrBuffer)
            ? filePathOrBuffer
            : Buffer.from(
                  filePathOrBuffer.buffer,
                  filePathOrBuffer.byteOffset,
                  filePathOrBuffer.byteLength,
              );
        const size = buf.length;
        if (size <= FINGERPRINT_FULL_THRESHOLD_BYTES) {
            hash.update(buf);
        } else {
            hash.update(buf.subarray(0, FINGERPRINT_CHUNK_BYTES));
            hash.update(buf.subarray(size - FINGERPRINT_CHUNK_BYTES, size));
        }
        return `v1:${size}:${hash.digest('hex')}`;
    }

    if (typeof filePathOrBuffer !== 'string' || !filePathOrBuffer.trim()) {
        throw new Error('filePathOrBuffer must be a file path or Buffer');
    }

    const handle = await fs.open(filePathOrBuffer, 'r');
    try {
        const stat = await handle.stat();
        const size = Number(stat.size) || 0;
        if (size <= FINGERPRINT_FULL_THRESHOLD_BYTES) {
            if (size > 0) {
                const full = await readExactBytes(handle, size, 0);
                hash.update(full);
            }
        } else {
            const head = await readExactBytes(
                handle,
                FINGERPRINT_CHUNK_BYTES,
                0,
            );
            const tail = await readExactBytes(
                handle,
                FINGERPRINT_CHUNK_BYTES,
                size - FINGERPRINT_CHUNK_BYTES,
            );
            hash.update(head);
            hash.update(tail);
        }
        return `v1:${size}:${hash.digest('hex')}`;
    } finally {
        await handle.close().catch(() => {});
    }
}

function isBidiFormatCode(code) {
    return (
        code === 0x200e ||
        code === 0x200f ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069)
    );
}

function cleanTextField(raw) {
    if (raw === undefined || raw === null) {
        return '';
    }
    const nul = String(raw).indexOf('\0');
    const sliced = nul >= 0 ? String(raw).slice(0, nul) : String(raw);
    let out = '';
    for (let i = 0; i < sliced.length; i += 1) {
        const code = sliced.charCodeAt(i);
        if (isBidiFormatCode(code)) {
            continue;
        }
        if (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f)) {
            out += sliced[i];
        } else {
            out += ' ';
        }
    }
    return out.replace(/\s+/g, ' ').trim();
}

export function sanitizeCameraModel(makeRaw, modelRaw) {
    const make = cleanTextField(makeRaw);
    const model = cleanTextField(modelRaw);

    let combined = '';
    if (make && model) {
        const makeLower = make.toLowerCase();
        const modelLower = model.toLowerCase();
        const makeFirstWord = makeLower.split(' ')[0];
        if (
            modelLower.startsWith(makeLower) ||
            (makeFirstWord.length >= 3 && modelLower.startsWith(makeFirstWord))
        ) {
            combined = model;
        } else {
            combined = `${make} ${model}`;
        }
    } else {
        combined = model || make;
    }

    const trimmed = combined.slice(0, MAX_CAMERA_MODEL_LEN).trim();
    return trimmed || null;
}

function parseExifDateToIso(rawDate, rawOffset = null) {
    const text = cleanTextField(rawDate);
    if (!text) {
        return null;
    }
    const match = text.match(EXIF_DATE_RE);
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

    // Проверка на реальную календарную дату (отсекаем 2024-02-30 и 0000:00:00)
    const checkDate = new Date(
        Date.UTC(year, month - 1, day, hour, minute, second),
    );
    if (
        checkDate.getUTCFullYear() !== year ||
        checkDate.getUTCMonth() !== month - 1 ||
        checkDate.getUTCDate() !== day
    ) {
        return null;
    }

    let tzSuffix = 'Z';
    const offsetClean = cleanTextField(rawOffset);
    if (offsetClean === 'Z' || offsetClean === 'z') {
        tzSuffix = 'Z';
    } else if (offsetClean) {
        const offMatch = offsetClean.match(OFFSET_RE);
        if (offMatch) {
            const offH = Number(offMatch[2]);
            const offM = Number(offMatch[3]);
            if (offH <= 14 && offM <= 59) {
                tzSuffix = `${offMatch[1]}${offMatch[2]}:${offMatch[3]}`;
            }
        }
    }

    const isoCandidate =
        `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` +
        `T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}${tzSuffix}`;
    const parsed = new Date(isoCandidate);
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

function createTiffReader(buf, tiffStart, limit) {
    if (tiffStart < 0 || tiffStart + 8 > limit || limit > buf.length) {
        return null;
    }
    const order = buf.toString('latin1', tiffStart, tiffStart + 2);
    if (order !== 'II' && order !== 'MM') {
        return null;
    }
    const le = order === 'II';
    const u16 = (pos) => (le ? buf.readUInt16LE(pos) : buf.readUInt16BE(pos));
    const u32 = (pos) => (le ? buf.readUInt32LE(pos) : buf.readUInt32BE(pos));
    const magic = u16(tiffStart + 2);
    if (![42, 0x4f52, 0x5352, 0x55].includes(magic)) {
        return null;
    }
    const inside = (offset, size) =>
        offset >= 0 && size >= 0 && tiffStart + offset + size <= limit;
    return { u16, u32, inside };
}

function readAsciiTagValue(buf, tiffStart, entryPos, reader) {
    const type = reader.u16(entryPos + 2);
    // 2 = ASCII, 7 = UNDEFINED (некоторые камеры пишут offset в UNDEFINED), 1 = BYTE
    if (type !== 2 && type !== 7 && type !== 1) {
        return null;
    }
    const count = reader.u32(entryPos + 4);
    if (count === 0 || count > 512) {
        return null;
    }
    let slice;
    if (count <= 4) {
        slice = buf.subarray(entryPos + 8, entryPos + 8 + count);
    } else {
        const valueOffset = reader.u32(entryPos + 8);
        if (!reader.inside(valueOffset, count)) {
            return null;
        }
        slice = buf.subarray(
            tiffStart + valueOffset,
            tiffStart + valueOffset + count,
        );
    }
    return slice.toString('utf8');
}

function parseExifFromTiff(buf, tiffStart, limit) {
    const reader = createTiffReader(buf, tiffStart, limit);
    if (!reader) {
        return null;
    }
    const { u16, u32, inside } = reader;
    const ifd0Offset = u32(tiffStart + 4);
    if (!inside(ifd0Offset, 2)) {
        return null;
    }
    const ifd0Count = u16(tiffStart + ifd0Offset);
    if (
        ifd0Count === 0 ||
        ifd0Count > 1000 ||
        !inside(ifd0Offset, 2 + ifd0Count * 12)
    ) {
        return null;
    }

    let make = null;
    let model = null;
    let dateTime = null;
    let exifIfdOffset = null;

    for (let i = 0; i < ifd0Count; i += 1) {
        const entry = tiffStart + ifd0Offset + 2 + i * 12;
        const tag = u16(entry);
        if (tag === TAG_MAKE) {
            make = readAsciiTagValue(buf, tiffStart, entry, reader);
        } else if (tag === TAG_MODEL) {
            model = readAsciiTagValue(buf, tiffStart, entry, reader);
        } else if (tag === TAG_DATE_TIME) {
            dateTime = readAsciiTagValue(buf, tiffStart, entry, reader);
        } else if (tag === TAG_EXIF_IFD) {
            const type = u16(entry + 2);
            if ((type === 4 || type === 13) && u32(entry + 4) === 1) {
                exifIfdOffset = u32(entry + 8);
            }
        }
    }

    let dateTimeOriginal = null;
    let createDate = null;
    let offsetTimeOriginal = null;
    let offsetTimeDigitized = null;
    let offsetTime = null;

    if (exifIfdOffset !== null && inside(exifIfdOffset, 2)) {
        const exifCount = u16(tiffStart + exifIfdOffset);
        if (
            exifCount > 0 &&
            exifCount <= 1000 &&
            inside(exifIfdOffset, 2 + exifCount * 12)
        ) {
            for (let i = 0; i < exifCount; i += 1) {
                const entry = tiffStart + exifIfdOffset + 2 + i * 12;
                const tag = u16(entry);
                if (tag === TAG_DATE_TIME_ORIGINAL) {
                    dateTimeOriginal = readAsciiTagValue(
                        buf,
                        tiffStart,
                        entry,
                        reader,
                    );
                } else if (tag === TAG_CREATE_DATE) {
                    createDate = readAsciiTagValue(
                        buf,
                        tiffStart,
                        entry,
                        reader,
                    );
                } else if (tag === TAG_OFFSET_TIME_ORIGINAL) {
                    offsetTimeOriginal = readAsciiTagValue(
                        buf,
                        tiffStart,
                        entry,
                        reader,
                    );
                } else if (tag === TAG_OFFSET_TIME_DIGITIZED) {
                    offsetTimeDigitized = readAsciiTagValue(
                        buf,
                        tiffStart,
                        entry,
                        reader,
                    );
                } else if (tag === TAG_OFFSET_TIME) {
                    offsetTime = readAsciiTagValue(
                        buf,
                        tiffStart,
                        entry,
                        reader,
                    );
                }
            }
        }
    }

    const takenAt =
        parseExifDateToIso(dateTimeOriginal, offsetTimeOriginal) ||
        parseExifDateToIso(createDate, offsetTimeDigitized) ||
        parseExifDateToIso(dateTime, offsetTime) ||
        null;
    const cameraModel = sanitizeCameraModel(make, model);

    return { takenAt, cameraModel };
}

function findJpegExifTiffRange(buf) {
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
        return null;
    }
    let pos = 2;
    let segments = 0;
    while (pos + 4 <= buf.length && segments < 256) {
        segments += 1;
        if (buf[pos] !== 0xff) {
            break;
        }
        while (pos < buf.length && buf[pos] === 0xff) {
            pos += 1;
        }
        if (pos >= buf.length) {
            break;
        }
        const marker = buf[pos];
        pos += 1;
        if (marker === 0xda || marker === 0xd9) {
            break; // SOS or EOI
        }
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
            continue;
        }
        if (pos + 2 > buf.length) {
            break;
        }
        const segLen = buf.readUInt16BE(pos);
        if (segLen < 2 || pos + segLen > buf.length) {
            break;
        }
        const payloadStart = pos + 2;
        const payloadEnd = pos + segLen;
        if (
            marker === 0xe1 &&
            payloadEnd - payloadStart >= EXIF_HEADER.length + 8 &&
            buf
                .subarray(payloadStart, payloadStart + EXIF_HEADER.length)
                .equals(EXIF_HEADER)
        ) {
            return {
                start: payloadStart + EXIF_HEADER.length,
                end: payloadEnd,
            };
        }
        pos = payloadEnd;
    }
    return null;
}

function findWebpExifTiffRange(buf) {
    if (
        buf.length < 12 ||
        buf.toString('latin1', 0, 4) !== 'RIFF' ||
        buf.toString('latin1', 8, 12) !== 'WEBP'
    ) {
        return null;
    }
    let pos = 12;
    let chunks = 0;
    while (pos + 8 <= buf.length && chunks < 1024) {
        chunks += 1;
        const type = buf.toString('latin1', pos, pos + 4);
        const chunkSize = buf.readUInt32LE(pos + 4);
        const dataStart = pos + 8;
        const dataEnd = dataStart + chunkSize;
        if (dataEnd > buf.length) {
            break;
        }
        if (type === 'EXIF') {
            if (
                chunkSize >= EXIF_HEADER.length + 8 &&
                buf
                    .subarray(dataStart, dataStart + EXIF_HEADER.length)
                    .equals(EXIF_HEADER)
            ) {
                return { start: dataStart + EXIF_HEADER.length, end: dataEnd };
            }
            return { start: dataStart, end: dataEnd };
        }
        pos = dataEnd + (chunkSize & 1);
    }
    return null;
}

function findPngExifTiffRange(buf) {
    if (
        buf.length < 20 ||
        !buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
    ) {
        return null;
    }
    let pos = 8;
    let chunks = 0;
    while (pos + 12 <= buf.length && chunks < 1024) {
        chunks += 1;
        const len = buf.readUInt32BE(pos);
        const type = buf.toString('latin1', pos + 4, pos + 8);
        const dataStart = pos + 8;
        const dataEnd = dataStart + len;
        if (dataEnd + 4 > buf.length) {
            break;
        }
        if (type === 'eXIf') {
            return { start: dataStart, end: dataEnd };
        }
        if (type === 'IEND') {
            break;
        }
        pos = dataEnd + 4;
    }
    return null;
}

function findIsoBmffExifTiffRange(buf) {
    if (buf.length < 16) {
        return null;
    }
    const firstSize = buf.readUInt32BE(0);
    if (
        buf.toString('latin1', 4, 8) !== 'ftyp' ||
        (firstSize !== 1 && firstSize < 8)
    ) {
        return null;
    }

    const readBox = (pos, end) => {
        if (pos + 8 > end) {
            return null;
        }
        const size32 = buf.readUInt32BE(pos);
        const type = buf.toString('latin1', pos + 4, pos + 8);
        let headerSize = 8;
        let boxSize = size32;
        if (size32 === 1) {
            if (pos + 16 > end) {
                return null;
            }
            const size64 = buf.readBigUInt64BE(pos + 8);
            if (size64 > BigInt(Number.MAX_SAFE_INTEGER)) {
                return null;
            }
            headerSize = 16;
            boxSize = Number(size64);
        } else if (size32 === 0) {
            boxSize = end - pos;
        }
        if (boxSize < headerSize || pos + boxSize > end) {
            return null;
        }
        return { type, payloadStart: pos + headerSize, end: pos + boxSize };
    };

    const resolveExifBox = (start, end) => {
        if (end - start < 12) {
            return null;
        }
        // Стандартный HEIF/AVIF: 4-байтный BE exif_tiff_header_offset (может быть 0 — без "Exif\0\0"!)
        const tiffHeaderOffset = buf.readUInt32BE(start);
        const tiffStart = start + 4 + tiffHeaderOffset;
        if (tiffStart + 8 <= end && createTiffReader(buf, tiffStart, end)) {
            return { start: tiffStart, end };
        }
        if (createTiffReader(buf, start, end)) {
            return { start, end };
        }
        return null;
    };

    let pos = 0;
    let boxes = 0;
    while (pos < buf.length && boxes < 256) {
        boxes += 1;
        const box = readBox(pos, buf.length);
        if (!box) {
            break;
        }
        pos = box.end;
        if (box.type === 'Exif') {
            const found = resolveExifBox(box.payloadStart, box.end);
            if (found) {
                return found;
            }
        } else if (box.type === 'meta' && box.payloadStart + 4 < box.end) {
            let mPos = box.payloadStart + 4;
            let subCount = 0;
            while (mPos < box.end && subCount < 256) {
                subCount += 1;
                const sub = readBox(mPos, box.end);
                if (!sub) {
                    break;
                }
                mPos = sub.end;
                if (sub.type === 'Exif') {
                    const found = resolveExifBox(sub.payloadStart, sub.end);
                    if (found) {
                        return found;
                    }
                }
            }
        }
    }
    return null;
}

/**
 * Безопасный zero-deps парсер EXIF (DateTimeOriginal / CreateDate + Make/Model)
 * для JPEG, TIFF/RAW, WebP, PNG, HEIC/AVIF и сырого EXIF-буфера sharp.
 * Никогда не выбрасывает исключений на битых метаданных.
 * @returns {{ takenAt: string | null, cameraModel: string | null }}
 */
export function extractPhotoExifInfo(buffer) {
    const empty = { takenAt: null, cameraModel: null };
    try {
        if (
            !buffer ||
            !(Buffer.isBuffer(buffer) || buffer instanceof Uint8Array)
        ) {
            return empty;
        }
        const buf = Buffer.isBuffer(buffer)
            ? buffer
            : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
        if (buf.length < 8) {
            return empty;
        }

        // 1. Сырой TIFF/RAW (в т.ч. буфер metadata.exif из sharp, DNG/ARW/NEF/CR2/ORF/RW2)
        const directTiff = parseExifFromTiff(buf, 0, buf.length);
        if (directTiff) {
            return directTiff;
        }

        // 2. JPEG APP1 Exif
        const jpegRange = findJpegExifTiffRange(buf);
        if (jpegRange) {
            const res = parseExifFromTiff(buf, jpegRange.start, jpegRange.end);
            if (res) {
                return res;
            }
        }

        // 3. WebP RIFF EXIF chunk
        const webpRange = findWebpExifTiffRange(buf);
        if (webpRange) {
            const res = parseExifFromTiff(buf, webpRange.start, webpRange.end);
            if (res) {
                return res;
            }
        }

        // 4. PNG eXIf chunk
        const pngRange = findPngExifTiffRange(buf);
        if (pngRange) {
            const res = parseExifFromTiff(buf, pngRange.start, pngRange.end);
            if (res) {
                return res;
            }
        }

        // 5. ISO BMFF (HEIC/HEIF/AVIF) Exif box с exif_tiff_header_offset = 0 или > 0
        const isoRange = findIsoBmffExifTiffRange(buf);
        if (isoRange) {
            const res = parseExifFromTiff(buf, isoRange.start, isoRange.end);
            if (res) {
                return res;
            }
        }

        // 6. Fallback: встроенный блок "Exif\0\0" + TIFF (HEIC/HEIF/AVIF/CR3/RAF/MPF)
        let from = 0;
        for (let tries = 0; tries < 8; tries += 1) {
            const at = buf.indexOf(EXIF_HEADER, from);
            if (at < 0) {
                break;
            }
            const tiffStart = at + EXIF_HEADER.length;
            const res = parseExifFromTiff(buf, tiffStart, buf.length);
            if (res && (res.takenAt || res.cameraModel)) {
                return res;
            }
            from = tiffStart;
        }

        return empty;
    } catch {
        return empty;
    }
}
