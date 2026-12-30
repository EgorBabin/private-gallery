import zlib from 'zlib';

// Удаление координат съёмки (GPS) и гео-метаданных из фото без повреждения файла.
//
// Главный принцип — правка на месте: блок GPS внутри EXIF/TIFF затирается
// нулями, а GPS/гео-поля XMP и IPTC вне пересобираемых сегментов затираются
// ASCII-пробелами (0x20), поэтому размер файла и все смещения внутри
// контейнера не меняются. Изображение, поворот, дата, камера и прочие
// метаданные остаются нетронутыми, а контейнеры со ссылками по смещениям
// (HEIC, AVIF, RAW) не ломаются.
//
// Где ищутся координаты и локация:
// - JPEG: EXIF (APP1), стандартный и Extended XMP (APP1), MPF-вторичные JPEG,
//   а также IPTC-IIM локация в APP13 (Photoshop 3.0 / 8BIM 0x0404);
// - TIFF, BigTIFF и RAW на их основе (DNG, ARW, NEF, CR2, ORF, RW2, PEF...):
//   цепочка IFD (IFD0, IFD1, ...), SubIFD (0x014A), GPS IFD (0x8825),
//   XMP-тег 0x02BC и Panasonic MakerNote (0x927C) гео-теги;
// - Fujifilm RAF (встроенный JPEG + CFA TIFF) и Minolta MRW (блок TTW);
// - любой встроенный блок "Exif\0\0" + TIFF (вкл. превью в RAW и MPF);
// - WebP RIFF: чанк EXIF (сырой TIFF или "Exif\0\0" + TIFF, вкл. XMP 0x02BC)
//   и чанк "XMP ";
// - HEIC/HEIF/AVIF (ISO BMFF): элементы iinf/iloc (вкл. infe v0/v1 и
//   мульти-экстентные элементы), боксы Exif, uuid XMP, moov (udta/©xyz,
//   meta/keys/ilst для Live Photo / последовательностей) и <x:xmpmeta>/<rdf:RDF>;
// - Canon CR3: бокс CMT4 (GPS IFD);
// - PNG: чанки eXIf (GPS + XMP 0x02BC), iTXt (несжатый и сжатый zlib),
//   zTXt и tEXt (XML:com.adobe.xmp и Raw profile type exif/xmp/iptc), с пересчётом CRC;
// - GIF: Application Extension "XMP DataXMP".
//
// Fail-closed: если найден указатель GPS IFD (0x8825) с повреждённой структурой,
// которую нельзя безопасно затереть целиком, валидные части затираются, сам
// указатель обнуляется и выставляется флаг unstrippedWarning: true, чтобы
// hasLocation() и fail-closed загрузчики не пропустили такой файл.

const GPS_IFD_TAG = 0x8825;
const EXIF_IFD_TAG = 0x8769;
const MAKER_NOTE_TAG = 0x927c;
const SUB_IFD_TAG = 0x014a;
const XMP_TIFF_TAG = 0x02bc;
const MAX_IFD_CHAIN = 64;
const MAX_GPS_IFD_ENTRIES = 1024;
const MAX_GPS_VALUE_BYTES = 1024 * 1024;
const MAX_TIFF_XMP_BYTES = 32 * 1024 * 1024;
const MAX_PNG_INFLATE_BYTES = 32 * 1024 * 1024;

const TYPE_SIZES = {
    1: 1,
    2: 1,
    3: 2,
    4: 4,
    5: 8,
    6: 1,
    7: 1,
    8: 2,
    9: 4,
    10: 8,
    11: 4,
    12: 8,
    13: 4,
    16: 8, // BigTIFF LONG8
    17: 8, // BigTIFF SLONG8
    18: 8, // BigTIFF IFD8
};

const EXIF_HEADER = Buffer.from('Exif\0\0', 'latin1');
const XMP_HEADER = Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1');
const EXTENDED_XMP_HEADER = Buffer.from(
    'http://ns.adobe.com/xmp/extension/\0',
    'latin1',
);
const PHOTOSHOP_HEADER = Buffer.from('Photoshop 3.0\0', 'latin1');
const PNG_SIGNATURE = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
const GIF87_SIGNATURE = Buffer.from('GIF87a', 'latin1');
const GIF89_SIGNATURE = Buffer.from('GIF89a', 'latin1');
const GIF_XMP_APP_EXT = Buffer.from([
    0x21, 0xff, 0x0b, 0x58, 0x4d, 0x50, 0x20, 0x44, 0x61, 0x74, 0x61, 0x58,
    0x4d, 0x50,
]);
const RAF_SIGNATURE = Buffer.from('FUJIFILMCCD-RAW ', 'latin1');
const MRW_SIGNATURE = Buffer.from([0x00, 0x4d, 0x52, 0x4d]);
const PANASONIC_MAKER_HEADER = Buffer.from('Panasonic\0\0\0', 'latin1');
const PANASONIC_LOCATION_TAGS = new Set([
    0x0067, // Location
    0x0069, // Country
    0x006b, // State
    0x006d, // City
    0x006f, // Landmark
]);
const IPTC_LOCATION_DATASETS = new Set([
    90, // City
    92, // Sub-location
    95, // Province/State
    100, // Country/Primary Location Code
    101, // Country/Primary Location Name
]);
const ADOBE_XMP_UUID = Buffer.from('be7acfcb97a942e89c71999491e3afac', 'hex');

const ISO_LOCATION_ATOMS = new Set([
    '\xa9xyz',
    'loci',
    'xyz ',
    'gps ',
    'GPS ',
    'gpmf',
    'gpmd',
]);
const ISO_LOCATION_KEY_RE =
    /(?:gps|location|iso6709|©xyz|\xa9xyz|latitude|longitude|altitude|loci)/i;

// Быстрый регистронезависимый фильтр перед regex по XMP-пакету
const XMP_LOCATION_HINT_RE =
    /(?:gps|city|state|country|location|altitude|latitude|longitude|sublocation|worldregion|shotlocation)/i;

// Локационные и GPS-поля в XMP (независимо от префикса пространства имён для GPS*,
// а также photoshop:City|State|Country, Iptc4xmpCore:*, Iptc4xmpExt:Location*,
// drone-dji:Gps*/Altitude* и xmpDM:shotLocation).
// Используются строго ASCII-пробелы [ \t\r\n], чтобы при разборе по latin1
// смещения совпадали 1-в-1 с байтами UTF-8 (в UTF-8 байты < 0x80 никогда не
// встречаются внутри многобайтовых символов).
const XMP_LOCATION_TAG_CORE =
    '(?:(?:[A-Za-z_][\\w.-]*:)?(?:(?:GPS|Gps)[A-Za-z0-9_]*|AbsoluteAltitude|RelativeAltitude|shotLocation)|photoshop:(?:City|State|Country)|Iptc4xmpCore:(?:Location|CountryCode)|Iptc4xmpExt:(?:LocationShown|LocationCreated|Sublocation|City|ProvinceState|CountryName|CountryCode|WorldRegion)|drone-dji:(?:(?:GPS|Gps)[A-Za-z0-9_]*|(?:Absolute|Relative)Altitude))';

const XMP_GPS_ATTR_RE = new RegExp(
    `[ \\t\\r\\n]+${XMP_LOCATION_TAG_CORE}[ \\t\\r\\n]*=[ \\t\\r\\n]*(?:"[^"]*"|'[^']*')`,
    'g',
);
const XMP_GPS_ELEMENT_RE = new RegExp(
    `<(${XMP_LOCATION_TAG_CORE})(?=[ \\t\\r\\n/>])[^>]*?(?:\\/>|>[\\s\\S]*?<\\/\\1[ \\t\\r\\n]*>)`,
    'g',
);

function tiffReader(buf, tiffStart, limit) {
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
    const i32 = (pos) => (le ? buf.readInt32LE(pos) : buf.readInt32BE(pos));
    const f32 = (pos) => (le ? buf.readFloatLE(pos) : buf.readFloatBE(pos));
    const f64 = (pos) => (le ? buf.readDoubleLE(pos) : buf.readDoubleBE(pos));
    const u64 = (pos) => {
        const val = le ? buf.readBigUInt64LE(pos) : buf.readBigUInt64BE(pos);
        return val <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(val) : null;
    };
    // 42 — TIFF, 43 — BigTIFF; у ORF ("RO"/"RS") и RW2 (0x55) свои подписи
    const magic = u16(tiffStart + 2);
    if (magic === 43) {
        if (tiffStart + 16 > limit) {
            return null;
        }
        const offsetSize = u16(tiffStart + 4);
        const zeroPad = u16(tiffStart + 6);
        if (offsetSize !== 8 || zeroPad !== 0) {
            return null;
        }
        const inside = (offset, size) =>
            offset !== null &&
            offset >= 0 &&
            size >= 0 &&
            tiffStart + offset + size <= limit;
        return {
            le,
            u16,
            u32,
            i32,
            f32,
            f64,
            u64,
            inside,
            magic,
            isBigTiff: true,
        };
    }
    if (![42, 0x4f52, 0x524f, 0x5352, 0x5253, 0x55].includes(magic)) {
        return null;
    }
    const inside = (offset, size) =>
        offset !== null &&
        offset >= 0 &&
        size >= 0 &&
        tiffStart + offset + size <= limit;
    return {
        le,
        u16,
        u32,
        i32,
        f32,
        f64,
        u64,
        inside,
        magic,
        isBigTiff: false,
    };
}

/**
 * Планирует затирание GPS IFD по смещению (fail-closed):
 * - Никогда не пропускает весь блок из-за неизвестного/паддинг-тега > 0x1f
 *   (например Microsoft Padding 0xea1c) или большого valueCount;
 * - Затирает все корректные out-of-line значения и весь каталог GPS IFD;
 * - Если какое-то значение или сам каталог повреждены/выходят за границы,
 *   выставляет state.unstrippedWarning = true, чтобы hasLocation/загрузчик
 *   сработали fail-closed.
 */
function planGpsIfdWipe(
    buf,
    tiffStart,
    limit,
    reader,
    gpsOffset,
    state = null,
) {
    const { u16, u32, u64, inside, isBigTiff } = reader;
    const countSize = isBigTiff ? 8 : 2;
    const entrySize = isBigTiff ? 20 : 12;
    const inlineCap = isBigTiff ? 8 : 4;

    if (!inside(gpsOffset, countSize)) {
        if (state) {
            state.unstrippedWarning = true;
        }
        return null;
    }
    const count = isBigTiff
        ? u64(tiffStart + gpsOffset)
        : u16(tiffStart + gpsOffset);
    if (count === 0) {
        return []; // уже очищен
    }
    if (
        count === null ||
        count > MAX_GPS_IFD_ENTRIES ||
        !inside(gpsOffset, countSize + count * entrySize)
    ) {
        if (state) {
            state.unstrippedWarning = true;
        }
        return null;
    }

    const ranges = [];
    for (let i = 0; i < count; i += 1) {
        const entry = tiffStart + gpsOffset + countSize + i * entrySize;
        const type = u16(entry + 2);
        const valueCount = isBigTiff ? u64(entry + 4) : u32(entry + 4);
        const typeSize = TYPE_SIZES[type];
        if (!typeSize || valueCount === null) {
            if (state) {
                state.unstrippedWarning = true;
            }
            continue;
        }
        const size = typeSize * valueCount;
        if (size > MAX_GPS_VALUE_BYTES) {
            if (state) {
                state.unstrippedWarning = true;
            }
            continue;
        }
        if (size > inlineCap) {
            const valueOffset = isBigTiff ? u64(entry + 12) : u32(entry + 8);
            if (!inside(valueOffset, size)) {
                if (state) {
                    state.unstrippedWarning = true;
                }
                continue;
            }
            ranges.push([
                tiffStart + valueOffset,
                tiffStart + valueOffset + size,
            ]);
        }
    }
    // сами записи и счётчик: пустой GPS IFD остаётся корректным
    ranges.push([
        tiffStart + gpsOffset,
        tiffStart + gpsOffset + countSize + count * entrySize,
    ]);
    return ranges;
}

/**
 * Затирание гео-тегов Panasonic MakerNote (Location/Country/State/City/Landmark).
 */
function planPanasonicMakerNoteWipes(buf, start, end) {
    if (
        end - start < PANASONIC_MAKER_HEADER.length + 14 ||
        !buf
            .subarray(start, start + PANASONIC_MAKER_HEADER.length)
            .equals(PANASONIC_MAKER_HEADER)
    ) {
        return [];
    }
    const ifdPos = start + PANASONIC_MAKER_HEADER.length;
    const count = buf.readUInt16LE(ifdPos);
    if (count === 0 || count > 500 || ifdPos + 2 + count * 12 > end) {
        return [];
    }
    const ranges = [];
    for (let i = 0; i < count; i += 1) {
        const entry = ifdPos + 2 + i * 12;
        const tag = buf.readUInt16LE(entry);
        if (!PANASONIC_LOCATION_TAGS.has(tag)) {
            continue;
        }
        const type = buf.readUInt16LE(entry + 2);
        const valueCount = buf.readUInt32LE(entry + 4);
        const typeSize = TYPE_SIZES[type];
        if (!typeSize || valueCount === 0 || valueCount > 4096) {
            continue;
        }
        const size = typeSize * valueCount;
        if (size <= 4) {
            const slice = buf.subarray(entry + 8, entry + 8 + size);
            if (slice.some((b) => b !== 0)) {
                ranges.push([entry + 8, entry + 8 + size]);
            }
        } else {
            const valOff = buf.readUInt32LE(entry + 8);
            const absStart = start + valOff;
            const absEnd = absStart + size;
            if (absStart >= start && absEnd <= end) {
                const slice = buf.subarray(absStart, absEnd);
                if (slice.some((b) => b !== 0)) {
                    ranges.push([absStart, absEnd]);
                }
            }
        }
    }
    return ranges;
}

/**
 * GPS IFD во всей цепочке IFD (IFD0 -> IFD1 -> ...), всех SubIFD (0x014A)
 * и гео-тегах Panasonic MakerNote (0x927C), включая BigTIFF.
 */
function planTiffGpsWipe(buf, tiffStart, limit, state = null) {
    const reader = tiffReader(buf, tiffStart, limit);
    if (!reader) {
        return null;
    }
    const { u16, u32, u64, inside, isBigTiff } = reader;
    const countSize = isBigTiff ? 8 : 2;
    const entrySize = isBigTiff ? 20 : 12;
    const offsetFieldSize = isBigTiff ? 8 : 4;
    const valuePosDelta = isBigTiff ? 12 : 8;

    const ranges = [];
    const visited = new Set();

    const scanIfdChain = (startOffset, depth) => {
        let ifdOffset = startOffset;
        let chainSteps = 0;

        while (
            ifdOffset !== null &&
            ifdOffset > 0 &&
            depth <= 4 &&
            chainSteps < MAX_IFD_CHAIN
        ) {
            if (visited.has(ifdOffset) || !inside(ifdOffset, countSize)) {
                break;
            }
            visited.add(ifdOffset);
            chainSteps += 1;

            const count = isBigTiff
                ? u64(tiffStart + ifdOffset)
                : u16(tiffStart + ifdOffset);
            if (
                count === null ||
                count === 0 ||
                count > 1000 ||
                !inside(ifdOffset, countSize + count * entrySize)
            ) {
                break;
            }

            for (let i = 0; i < count; i += 1) {
                const entry = tiffStart + ifdOffset + countSize + i * entrySize;
                const tag = u16(entry);
                const type = u16(entry + 2);
                const valueCount = isBigTiff ? u64(entry + 4) : u32(entry + 4);
                if (valueCount === null) {
                    continue;
                }

                if (tag === GPS_IFD_TAG) {
                    const validPtrType = isBigTiff
                        ? type === 4 ||
                          type === 13 ||
                          type === 16 ||
                          type === 18
                        : type === 4 || type === 13;
                    if (!validPtrType || valueCount !== 1) {
                        if (state) {
                            state.unstrippedWarning = true;
                        }
                        continue;
                    }
                    const gpsOffset = isBigTiff
                        ? u64(entry + valuePosDelta)
                        : u32(entry + valuePosDelta);
                    if (gpsOffset === 0) {
                        continue;
                    }
                    const plan = planGpsIfdWipe(
                        buf,
                        tiffStart,
                        limit,
                        reader,
                        gpsOffset,
                        state,
                    );
                    if (plan) {
                        ranges.push(...plan);
                    } else if (gpsOffset > 0) {
                        // Fail-closed fallback: обнуляем сам указатель GPS IFD в родительском IFD
                        ranges.push([
                            entry + valuePosDelta,
                            entry + valuePosDelta + offsetFieldSize,
                        ]);
                    }
                } else if (
                    tag === SUB_IFD_TAG &&
                    valueCount > 0 &&
                    valueCount <= 32
                ) {
                    const isPtr = isBigTiff
                        ? type === 4 ||
                          type === 13 ||
                          type === 16 ||
                          type === 18
                        : type === 4 || type === 13;
                    if (!isPtr) {
                        continue;
                    }
                    const ptrSize = type === 16 || type === 18 ? 8 : 4;
                    if (valueCount === 1) {
                        const subOff =
                            ptrSize === 8
                                ? u64(entry + valuePosDelta)
                                : u32(entry + valuePosDelta);
                        scanIfdChain(subOff, depth + 1);
                    } else {
                        const listOffset = isBigTiff
                            ? u64(entry + valuePosDelta)
                            : u32(entry + valuePosDelta);
                        if (inside(listOffset, valueCount * ptrSize)) {
                            for (let j = 0; j < valueCount; j += 1) {
                                const itemPos =
                                    tiffStart + listOffset + j * ptrSize;
                                const subOff =
                                    ptrSize === 8 ? u64(itemPos) : u32(itemPos);
                                scanIfdChain(subOff, depth + 1);
                            }
                        }
                    }
                } else if (
                    tag === EXIF_IFD_TAG &&
                    valueCount === 1 &&
                    depth === 0
                ) {
                    const exifOff = isBigTiff
                        ? u64(entry + valuePosDelta)
                        : u32(entry + valuePosDelta);
                    scanIfdChain(exifOff, depth + 1);
                } else if (
                    tag === MAKER_NOTE_TAG &&
                    (type === 1 || type === 7) &&
                    valueCount > PANASONIC_MAKER_HEADER.length &&
                    valueCount <= MAX_TIFF_XMP_BYTES
                ) {
                    const mnOff = isBigTiff
                        ? u64(entry + valuePosDelta)
                        : u32(entry + valuePosDelta);
                    if (inside(mnOff, valueCount)) {
                        ranges.push(
                            ...planPanasonicMakerNoteWipes(
                                buf,
                                tiffStart + mnOff,
                                tiffStart + mnOff + valueCount,
                            ),
                        );
                    }
                }
            }

            const nextPtrPos = ifdOffset + countSize + count * entrySize;
            if (!inside(nextPtrPos, offsetFieldSize)) {
                break;
            }
            ifdOffset = isBigTiff
                ? u64(tiffStart + nextPtrPos)
                : u32(tiffStart + nextPtrPos);
        }
    };

    const firstIfd = isBigTiff ? u64(tiffStart + 8) : u32(tiffStart + 4);
    scanIfdChain(firstIfd, 0);
    return ranges;
}

/**
 * Находит точные байтовые диапазоны GPS/локационных атрибутов и элементов
 * внутри UTF-8 XMP-пакета [start, end) для затирания ASCII-пробелами (0x20).
 */
function planXmpInPlaceWipes(buf, start, end) {
    if (start < 0 || end <= start || end > buf.length) {
        return [];
    }

    const text = buf.toString('latin1', start, end);
    if (!XMP_LOCATION_HINT_RE.test(text)) {
        return [];
    }

    const ranges = [];
    for (const re of [XMP_GPS_ATTR_RE, XMP_GPS_ELEMENT_RE]) {
        re.lastIndex = 0;
        let match;
        while ((match = re.exec(text)) !== null) {
            if (match[0].length > 0) {
                ranges.push([
                    start + match.index,
                    start + match.index + match[0].length,
                ]);
            }
        }
    }

    return ranges;
}

/** XMP-тег 0x02BC (700) во всей цепочке TIFF/BigTIFF/DNG IFD и SubIFD (правка на месте). */
function planTiffXmpWipes(buf, tiffStart, limit) {
    const reader = tiffReader(buf, tiffStart, limit);
    if (!reader) {
        return [];
    }
    const { u16, u32, u64, inside, isBigTiff } = reader;
    const countSize = isBigTiff ? 8 : 2;
    const entrySize = isBigTiff ? 20 : 12;
    const offsetFieldSize = isBigTiff ? 8 : 4;
    const valuePosDelta = isBigTiff ? 12 : 8;
    const inlineCap = isBigTiff ? 8 : 4;

    const ranges = [];
    const visited = new Set();

    const scanIfdChain = (startOffset, depth) => {
        let ifdOffset = startOffset;
        let chainSteps = 0;

        while (
            ifdOffset !== null &&
            ifdOffset > 0 &&
            depth <= 3 &&
            chainSteps < MAX_IFD_CHAIN
        ) {
            if (visited.has(ifdOffset) || !inside(ifdOffset, countSize)) {
                break;
            }
            visited.add(ifdOffset);
            chainSteps += 1;

            const count = isBigTiff
                ? u64(tiffStart + ifdOffset)
                : u16(tiffStart + ifdOffset);
            if (
                count === null ||
                count === 0 ||
                count > 1000 ||
                !inside(ifdOffset, countSize + count * entrySize)
            ) {
                break;
            }

            for (let i = 0; i < count; i += 1) {
                const entry = tiffStart + ifdOffset + countSize + i * entrySize;
                const tag = u16(entry);
                const type = u16(entry + 2);
                const valueCount = isBigTiff ? u64(entry + 4) : u32(entry + 4);
                if (valueCount === null) {
                    continue;
                }

                if (
                    tag === XMP_TIFF_TAG &&
                    (type === 1 || type === 2 || type === 7) &&
                    valueCount > inlineCap &&
                    valueCount <= MAX_TIFF_XMP_BYTES
                ) {
                    const valueOffset = isBigTiff
                        ? u64(entry + valuePosDelta)
                        : u32(entry + valuePosDelta);
                    if (inside(valueOffset, valueCount)) {
                        ranges.push(
                            ...planXmpInPlaceWipes(
                                buf,
                                tiffStart + valueOffset,
                                tiffStart + valueOffset + valueCount,
                            ),
                        );
                    }
                } else if (
                    tag === SUB_IFD_TAG &&
                    valueCount > 0 &&
                    valueCount <= 32
                ) {
                    const isPtr = isBigTiff
                        ? type === 4 ||
                          type === 13 ||
                          type === 16 ||
                          type === 18
                        : type === 4 || type === 13;
                    if (!isPtr) {
                        continue;
                    }
                    const ptrSize = type === 16 || type === 18 ? 8 : 4;
                    if (valueCount === 1) {
                        const subOff =
                            ptrSize === 8
                                ? u64(entry + valuePosDelta)
                                : u32(entry + valuePosDelta);
                        scanIfdChain(subOff, depth + 1);
                    } else {
                        const listOffset = isBigTiff
                            ? u64(entry + valuePosDelta)
                            : u32(entry + valuePosDelta);
                        if (inside(listOffset, valueCount * ptrSize)) {
                            for (let j = 0; j < valueCount; j += 1) {
                                const itemPos =
                                    tiffStart + listOffset + j * ptrSize;
                                const subOff =
                                    ptrSize === 8 ? u64(itemPos) : u32(itemPos);
                                scanIfdChain(subOff, depth + 1);
                            }
                        }
                    }
                }
            }

            const nextPtrPos = ifdOffset + countSize + count * entrySize;
            if (!inside(nextPtrPos, offsetFieldSize)) {
                break;
            }
            ifdOffset = isBigTiff
                ? u64(tiffStart + nextPtrPos)
                : u32(tiffStart + nextPtrPos);
        }
    };

    const firstIfd = isBigTiff ? u64(tiffStart + 8) : u32(tiffStart + 4);
    scanIfdChain(firstIfd, 0);
    return ranges;
}

/** CR3: бокс CMT4 содержит TIFF, у которого IFD0 и есть GPS IFD. */
function planCr3Wipes(buf, state = null) {
    const plans = [];
    let from = 0;
    for (;;) {
        const at = buf.indexOf('CMT4', from, 'latin1');
        if (at < 4) {
            break;
        }
        from = at + 4;
        const boxStart = at - 4;
        const boxSize = buf.readUInt32BE(boxStart);
        const boxEnd = boxStart + boxSize;
        if (boxSize < 16 || boxEnd > buf.length) {
            continue;
        }
        const tiffStart = at + 4;
        const reader = tiffReader(buf, tiffStart, boxEnd);
        if (!reader) {
            continue;
        }
        const ifd0Offset = reader.isBigTiff
            ? reader.u64(tiffStart + 8)
            : reader.u32(tiffStart + 4);
        if (ifd0Offset === null) {
            if (state) {
                state.unstrippedWarning = true;
            }
            continue;
        }
        if (ifd0Offset === 0) {
            continue;
        }
        const plan = planGpsIfdWipe(
            buf,
            tiffStart,
            boxEnd,
            reader,
            ifd0Offset,
            state,
        );
        if (plan) {
            plans.push(...plan);
        }
    }
    return plans;
}

/** Fujifilm RAF: встроенный CFA TIFF (по смещению из заголовка RAF). */
function planRafWipes(buf, state = null) {
    const zeroPlans = [];
    const spacePlans = [];
    if (
        buf.length < 112 ||
        !buf.subarray(0, RAF_SIGNATURE.length).equals(RAF_SIGNATURE)
    ) {
        return { zeroPlans, spacePlans };
    }
    const cfaHeaderOffset = buf.readUInt32BE(92);
    const cfaOffset = buf.readUInt32BE(100);
    const cfaLength = buf.readUInt32BE(104);
    const candidates = [
        [
            cfaOffset,
            cfaLength > 0
                ? Math.min(buf.length, cfaOffset + cfaLength)
                : buf.length,
        ],
        [cfaHeaderOffset, buf.length],
    ];
    for (const [start, end] of candidates) {
        if (start > 0 && start + 8 <= end && end <= buf.length) {
            const gps = planTiffGpsWipe(buf, start, end, state);
            if (gps && gps.length > 0) {
                zeroPlans.push(...gps);
            }
            spacePlans.push(...planTiffXmpWipes(buf, start, end));
        }
    }
    return { zeroPlans, spacePlans };
}

/** Minolta MRW: блок \x00TTW содержит сырой TIFF с EXIF/GPS. */
function planMrwWipes(buf, state = null) {
    const zeroPlans = [];
    const spacePlans = [];
    if (
        buf.length < 16 ||
        !buf.subarray(0, MRW_SIGNATURE.length).equals(MRW_SIGNATURE)
    ) {
        return { zeroPlans, spacePlans };
    }
    const dataOffset = buf.readUInt32BE(4) + 8;
    const limit = Math.min(buf.length, dataOffset);
    let pos = 8;
    while (pos + 8 <= limit) {
        const tag = buf.toString('latin1', pos, pos + 4);
        const len = buf.readUInt32BE(pos + 4);
        const payloadStart = pos + 8;
        const payloadEnd = payloadStart + len;
        if (payloadEnd > limit) {
            break;
        }
        if (tag === '\x00TTW') {
            const gps = planTiffGpsWipe(buf, payloadStart, payloadEnd, state);
            if (gps && gps.length > 0) {
                zeroPlans.push(...gps);
            }
            spacePlans.push(...planTiffXmpWipes(buf, payloadStart, payloadEnd));
        }
        pos = payloadEnd;
    }
    return { zeroPlans, spacePlans };
}

/** WebP RIFF: чанк EXIF (сырой TIFF или "Exif\0\0" + TIFF, вкл. XMP 0x02BC) и чанк "XMP ". */
function planWebpWipes(buf, state = null) {
    if (
        buf.length < 12 ||
        buf.toString('latin1', 0, 4) !== 'RIFF' ||
        buf.toString('latin1', 8, 12) !== 'WEBP'
    ) {
        return { zeroPlans: [], spacePlans: [] };
    }

    const zeroPlans = [];
    const spacePlans = [];
    let pos = 12;

    while (pos + 8 <= buf.length) {
        const type = buf.toString('latin1', pos, pos + 4);
        const chunkSize = buf.readUInt32LE(pos + 4);
        const dataStart = pos + 8;
        const dataEnd = dataStart + chunkSize;
        if (dataEnd > buf.length) {
            break;
        }

        if (type === 'EXIF') {
            const rawPlan = planTiffGpsWipe(buf, dataStart, dataEnd, state);
            if (rawPlan !== null) {
                zeroPlans.push(...rawPlan);
                spacePlans.push(...planTiffXmpWipes(buf, dataStart, dataEnd));
            } else if (
                chunkSize >= EXIF_HEADER.length &&
                buf
                    .subarray(dataStart, dataStart + EXIF_HEADER.length)
                    .equals(EXIF_HEADER)
            ) {
                const tiffStart = dataStart + EXIF_HEADER.length;
                const prefixedPlan = planTiffGpsWipe(
                    buf,
                    tiffStart,
                    dataEnd,
                    state,
                );
                if (prefixedPlan !== null) {
                    zeroPlans.push(...prefixedPlan);
                    spacePlans.push(
                        ...planTiffXmpWipes(buf, tiffStart, dataEnd),
                    );
                }
            }
        } else if (type === 'XMP ') {
            spacePlans.push(...planXmpInPlaceWipes(buf, dataStart, dataEnd));
        }

        pos = dataEnd + (chunkSize & 1);
    }

    return { zeroPlans, spacePlans };
}

/** GIF Application Extension: "XMP DataXMP". */
function planGifXmpWipes(buf) {
    if (
        buf.length < 32 ||
        (!buf.subarray(0, 6).equals(GIF87_SIGNATURE) &&
            !buf.subarray(0, 6).equals(GIF89_SIGNATURE))
    ) {
        return [];
    }
    const spacePlans = [];
    let from = 6;
    while (from < buf.length) {
        const at = buf.indexOf(GIF_XMP_APP_EXT, from);
        if (at < 0) {
            break;
        }
        const xmpStart = at + GIF_XMP_APP_EXT.length;
        // В GIF XMP пакет заканчивается перед "magic trailer" (0x01 0xFF 0xFE ...)
        // или перед закрывающим тегом </x:xmpmeta> / <?xpacket end
        let xmpEnd = buf.length;
        const closePacket = buf.indexOf('<?xpacket end', xmpStart, 'latin1');
        if (closePacket >= 0) {
            const closeEnd = buf.indexOf('?>', closePacket, 'latin1');
            xmpEnd = closeEnd >= 0 ? closeEnd + 2 : closePacket;
        } else {
            const closeMeta = buf.indexOf('</x:xmpmeta>', xmpStart, 'latin1');
            if (closeMeta >= 0) {
                xmpEnd = closeMeta + '</x:xmpmeta>'.length;
            }
        }
        spacePlans.push(...planXmpInPlaceWipes(buf, xmpStart, xmpEnd));
        from = Math.max(xmpEnd, xmpStart + 1);
    }
    return spacePlans;
}

/** IPTC-IIM (Record 2) локационные теги (City, Sub-location, State, Country). */
function planIptcIimWipes(buf, start, end) {
    const spacePlans = [];
    let pos = start;
    while (pos + 5 <= end) {
        if (buf[pos] !== 0x1c) {
            pos += 1;
            continue;
        }
        const record = buf[pos + 1];
        const dataset = buf[pos + 2];
        let dataLen = buf.readUInt16BE(pos + 3);
        let dataStart = pos + 5;
        if (dataLen & 0x8000) {
            const extLenBytes = dataLen & 0x7fff;
            if (extLenBytes === 4 && dataStart + 4 <= end) {
                dataLen = buf.readUInt32BE(dataStart);
                dataStart += 4;
            } else {
                break;
            }
        }
        const dataEnd = dataStart + dataLen;
        if (dataEnd > end) {
            break;
        }
        if (
            record === 2 &&
            IPTC_LOCATION_DATASETS.has(dataset) &&
            dataLen > 0
        ) {
            const slice = buf.subarray(dataStart, dataEnd);
            if (slice.some((b) => b !== 0x20 && b !== 0x00)) {
                spacePlans.push([dataStart, dataEnd]);
            }
        }
        pos = dataEnd;
    }
    return spacePlans;
}

/** JPEG APP13 (Photoshop 3.0 / 8BIM 0x0404 IPTC-IIM). */
function planPhotoshopIptcWipes(buf, start, end) {
    const spacePlans = [];
    if (
        end - start <= PHOTOSHOP_HEADER.length ||
        !buf
            .subarray(start, start + PHOTOSHOP_HEADER.length)
            .equals(PHOTOSHOP_HEADER)
    ) {
        return spacePlans;
    }
    let pos = start + PHOTOSHOP_HEADER.length;
    while (pos + 12 <= end) {
        if (buf.toString('latin1', pos, pos + 4) !== '8BIM') {
            break;
        }
        const resourceId = buf.readUInt16BE(pos + 4);
        const nameLen = buf[pos + 6];
        // Pascal string padded to even total length (1 + nameLen)
        const nameTotal = (1 + nameLen + 1) & ~1;
        const sizePos = pos + 6 + nameTotal;
        if (sizePos + 4 > end) {
            break;
        }
        const resourceSize = buf.readUInt32BE(sizePos);
        const dataStart = sizePos + 4;
        const dataEnd = dataStart + resourceSize;
        if (dataEnd > end) {
            break;
        }
        if (resourceId === 0x0404) {
            spacePlans.push(...planIptcIimWipes(buf, dataStart, dataEnd));
        }
        pos = dataEnd + (resourceSize & 1);
    }
    return spacePlans;
}

function isIsoBmff(buf) {
    if (buf.length < 12) {
        return false;
    }
    const boxSize = buf.readUInt32BE(0);
    const type = buf.toString('latin1', 4, 8);
    return type === 'ftyp' && (boxSize === 1 || boxSize >= 8);
}

function readIsoBox(buf, pos, end) {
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
    return {
        type,
        start: pos,
        payloadStart: pos + headerSize,
        end: pos + boxSize,
    };
}

const ALLOWED_ILOC_FIELD_SIZES = new Set([0, 4, 8]);
const MAX_ILOC_EXTENTS_PER_ITEM = 1024;

function readUintBE(buf, pos, byteLen, limit = buf.length) {
    if (byteLen === 0) {
        return 0;
    }
    const maxEnd = Math.min(limit, buf.length);
    if (pos < 0 || pos + byteLen > maxEnd) {
        return null;
    }
    if (byteLen === 4) {
        return buf.readUInt32BE(pos);
    }
    if (byteLen === 8) {
        const val = buf.readBigUInt64BE(pos);
        return val <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(val) : null;
    }
    return null;
}

function readNullTerminatedLatin1(buf, start, end) {
    const nul = buf.indexOf(0, start);
    if (nul < 0 || nul >= end) {
        return { value: '', next: end };
    }
    return {
        value: buf.toString('latin1', start, nul),
        next: nul + 1,
    };
}

function parseIsoIinf(buf, start, end) {
    const items = new Map();
    if (start + 6 > end) {
        return items;
    }
    const version = buf[start];
    const countSize = version === 0 ? 2 : 4;
    if (start + 4 + countSize > end) {
        return items;
    }
    const entryCount =
        version === 0
            ? buf.readUInt16BE(start + 4)
            : buf.readUInt32BE(start + 4);
    let pos = start + 4 + countSize;

    for (let i = 0; i < entryCount && pos < end; i += 1) {
        const child = readIsoBox(buf, pos, end);
        if (!child) {
            break;
        }
        pos = child.end;
        if (child.type !== 'infe' || child.payloadStart + 4 > child.end) {
            continue;
        }
        const infeVersion = buf[child.payloadStart];
        let itemId = null;
        let itemType = '';
        let contentType = '';
        let restStart = child.end;

        if (
            (infeVersion === 0 || infeVersion === 1) &&
            child.payloadStart + 8 <= child.end
        ) {
            itemId = buf.readUInt16BE(child.payloadStart + 4);
            const namePart = readNullTerminatedLatin1(
                buf,
                child.payloadStart + 8,
                child.end,
            );
            const ctPart = readNullTerminatedLatin1(
                buf,
                namePart.next,
                child.end,
            );
            contentType = ctPart.value;
            if (/exif/i.test(namePart.value) || /exif/i.test(contentType)) {
                itemType = 'Exif';
            } else if (/xmp|rdf\+xml/i.test(contentType)) {
                itemType = 'mime';
            }
            items.set(itemId, { itemType, contentType });
            continue;
        }

        if (infeVersion === 2 && child.payloadStart + 12 <= child.end) {
            itemId = buf.readUInt16BE(child.payloadStart + 4);
            itemType = buf.toString(
                'latin1',
                child.payloadStart + 8,
                child.payloadStart + 12,
            );
            restStart = child.payloadStart + 12;
        } else if (infeVersion === 3 && child.payloadStart + 14 <= child.end) {
            itemId = buf.readUInt32BE(child.payloadStart + 4);
            itemType = buf.toString(
                'latin1',
                child.payloadStart + 10,
                child.payloadStart + 14,
            );
            restStart = child.payloadStart + 14;
        } else {
            continue;
        }

        if (itemType === 'mime' && restStart < child.end) {
            const namePart = readNullTerminatedLatin1(
                buf,
                restStart,
                child.end,
            );
            const ctPart = readNullTerminatedLatin1(
                buf,
                namePart.next,
                child.end,
            );
            contentType = ctPart.value;
        }
        items.set(itemId, { itemType, contentType });
    }
    return items;
}

function planIsoExifPayload(
    buf,
    start,
    end,
    zeroPlans,
    spacePlans,
    state = null,
) {
    if (end - start < 8) {
        return;
    }
    let found = false;
    // Стандартный HEIF/AVIF формат: 4-байтный BE exif_tiff_header_offset
    // (может быть 0 — сразу TIFF, либо 6 — после "Exif\0\0").
    const tiffHeaderOffset = buf.readUInt32BE(start);
    const tiffStart = start + 4 + tiffHeaderOffset;
    if (tiffStart + 8 <= end) {
        const plan = planTiffGpsWipe(buf, tiffStart, end, state);
        if (plan !== null) {
            found = true;
            zeroPlans.push(...plan);
            spacePlans.push(...planTiffXmpWipes(buf, tiffStart, end));
        }
    }
    if (!found) {
        const rawPlan = planTiffGpsWipe(buf, start, end, state);
        if (rawPlan !== null) {
            zeroPlans.push(...rawPlan);
            spacePlans.push(...planTiffXmpWipes(buf, start, end));
        }
    }
}

/** Проецирует байтовые диапазоны склеенного буфера обратно в исходные экстенты файла. */
function mapRangesBackToExtents(localRanges, extents, targetPlans) {
    for (const [rStart, rEnd] of localRanges) {
        let cursor = 0;
        for (const [extStart, extEnd] of extents) {
            const extLen = extEnd - extStart;
            const overlapStart = Math.max(rStart, cursor);
            const overlapEnd = Math.min(rEnd, cursor + extLen);
            if (overlapEnd > overlapStart) {
                targetPlans.push([
                    extStart + (overlapStart - cursor),
                    extStart + (overlapEnd - cursor),
                ]);
            }
            cursor += extLen;
        }
    }
}

function parseIsoIlocAndPlan(
    buf,
    start,
    end,
    items,
    idatPayloadStart,
    zeroPlans,
    spacePlans,
    state = null,
) {
    if (start + 8 > end) {
        return;
    }
    const version = buf[start];
    if (version > 2) {
        if (state) {
            state.unstrippedWarning = true;
        }
        return;
    }
    if (version === 2 && start + 10 > end) {
        return;
    }
    const offsetSize = (buf[start + 4] >> 4) & 0x0f;
    const lengthSize = buf[start + 4] & 0x0f;
    const baseOffsetSize = (buf[start + 5] >> 4) & 0x0f;
    const indexSize =
        version === 1 || version === 2 ? buf[start + 5] & 0x0f : 0;

    if (
        !ALLOWED_ILOC_FIELD_SIZES.has(offsetSize) ||
        !ALLOWED_ILOC_FIELD_SIZES.has(lengthSize) ||
        !ALLOWED_ILOC_FIELD_SIZES.has(baseOffsetSize) ||
        !ALLOWED_ILOC_FIELD_SIZES.has(indexSize)
    ) {
        if (state) {
            state.unstrippedWarning = true;
        }
        return;
    }

    let pos = start + 6;
    const itemCount =
        version < 2 ? buf.readUInt16BE(pos) : buf.readUInt32BE(pos);
    pos += version < 2 ? 2 : 4;

    const extentEntrySize = indexSize + offsetSize + lengthSize;

    for (let i = 0; i < itemCount && pos < end; i += 1) {
        if (pos + (version < 2 ? 2 : 4) > end) {
            break;
        }
        const itemId =
            version < 2 ? buf.readUInt16BE(pos) : buf.readUInt32BE(pos);
        pos += version < 2 ? 2 : 4;

        let constructionMethod = 0;
        if (version === 1 || version === 2) {
            if (pos + 2 > end) {
                break;
            }
            constructionMethod = buf.readUInt16BE(pos) & 0x0f;
            pos += 2;
        }

        if (pos + 2 > end) {
            break;
        }
        const dataRefIndex = buf.readUInt16BE(pos);
        pos += 2;

        const baseOffset = readUintBE(buf, pos, baseOffsetSize, end);
        if (baseOffset === null) {
            break;
        }
        pos += baseOffsetSize;

        if (pos + 2 > end) {
            break;
        }
        const extentCount = buf.readUInt16BE(pos);
        pos += 2;

        if (
            extentCount > 0 &&
            (extentEntrySize === 0 ||
                extentCount > MAX_ILOC_EXTENTS_PER_ITEM ||
                pos + extentCount * extentEntrySize > end)
        ) {
            if (state) {
                state.unstrippedWarning = true;
            }
            break;
        }

        const itemInfo = items.get(itemId) || null;
        const isExif = Boolean(itemInfo && itemInfo.itemType === 'Exif');
        const isXmp = Boolean(
            itemInfo &&
                ((itemInfo.itemType === 'mime' &&
                    /xmp|rdf\+xml/i.test(itemInfo.contentType)) ||
                    itemInfo.itemType === 'XMP ' ||
                    itemInfo.itemType === 'xmp '),
        );
        const isMetadataItem = isExif || isXmp;
        const itemExtents = [];
        for (let e = 0; e < extentCount; e += 1) {
            if (indexSize > 0) {
                if (pos + indexSize > end) {
                    if (state) {
                        state.unstrippedWarning = true;
                    }
                    return;
                }
                pos += indexSize;
            }
            const extentOffset = readUintBE(buf, pos, offsetSize, end);
            if (extentOffset === null) {
                if (isMetadataItem && state) {
                    state.unstrippedWarning = true;
                }
                return;
            }
            pos += offsetSize;

            const extentLength = readUintBE(buf, pos, lengthSize, end);
            if (extentLength === null) {
                if (isMetadataItem && state) {
                    state.unstrippedWarning = true;
                }
                return;
            }
            pos += lengthSize;

            if (!isMetadataItem) {
                continue;
            }
            if (dataRefIndex !== 0) {
                if (state) {
                    state.unstrippedWarning = true;
                }
                continue;
            }
            const base =
                constructionMethod === 0
                    ? 0
                    : constructionMethod === 1 && idatPayloadStart !== null
                      ? idatPayloadStart
                      : null;
            if (base === null) {
                if (state) {
                    state.unstrippedWarning = true;
                }
                continue;
            }
            if (lengthSize === 0 || extentLength <= 0) {
                if (state) {
                    state.unstrippedWarning = true;
                }
                continue;
            }
            const extStart = base + baseOffset + extentOffset;
            const extEnd = extStart + extentLength;
            if (
                !Number.isSafeInteger(extStart) ||
                !Number.isSafeInteger(extEnd) ||
                extStart < 0 ||
                extEnd > buf.length
            ) {
                if (state) {
                    state.unstrippedWarning = true;
                }
                continue;
            }
            itemExtents.push([extStart, extEnd]);
        }

        if (!isMetadataItem || itemExtents.length === 0) {
            continue;
        }

        if (itemExtents.length === 1) {
            const [extStart, extEnd] = itemExtents[0];
            if (isExif) {
                planIsoExifPayload(
                    buf,
                    extStart,
                    extEnd,
                    zeroPlans,
                    spacePlans,
                    state,
                );
            } else {
                spacePlans.push(...planXmpInPlaceWipes(buf, extStart, extEnd));
            }
        } else {
            // Мульти-экстентный Exif/XMP: собираем для разбора, затем маппим
            // диапазоны затирания обратно на исходные байтовые участки в buf.
            const totalLen = itemExtents.reduce(
                (acc, [s, e]) => acc + (e - s),
                0,
            );
            if (totalLen > MAX_TIFF_XMP_BYTES) {
                if (state) {
                    state.unstrippedWarning = true;
                }
            } else {
                const combined = Buffer.concat(
                    itemExtents.map(([s, e]) => buf.subarray(s, e)),
                );
                const localZero = [];
                const localSpace = [];
                if (isExif) {
                    planIsoExifPayload(
                        combined,
                        0,
                        combined.length,
                        localZero,
                        localSpace,
                        state,
                    );
                } else {
                    localSpace.push(
                        ...planXmpInPlaceWipes(combined, 0, combined.length),
                    );
                }
                mapRangesBackToExtents(localZero, itemExtents, zeroPlans);
                mapRangesBackToExtents(localSpace, itemExtents, spacePlans);
            }
        }
    }
}

function planIsoXmpPackets(buf, start, end, spacePlans) {
    for (const [openTag, closeTag] of [
        ['<x:xmpmeta', '</x:xmpmeta>'],
        ['<rdf:RDF', '</rdf:RDF>'],
    ]) {
        let from = start;
        while (from < end) {
            const open = buf.indexOf(openTag, from, 'latin1');
            if (open < 0 || open >= end) {
                break;
            }
            const close = buf.indexOf(closeTag, open, 'latin1');
            if (close < 0 || close >= end) {
                break;
            }
            const packetEnd = close + closeTag.length;
            spacePlans.push(...planXmpInPlaceWipes(buf, open, packetEnd));
            from = packetEnd;
        }
    }
}

/** Разбор QuickTime meta -> keys + ilst (для HEIF Live Photo / последовательностей). */
function planQuickTimeMetaKeysIlst(buf, metaStart, metaEnd, zeroPlans) {
    // QuickTime meta может начинаться с 4-байтного FullBox (0x00000000) или сразу с дочерних боксов
    let pos = metaStart;
    if (pos + 4 <= metaEnd && buf.readUInt32BE(pos) === 0) {
        pos += 4;
    }
    const locationKeyIndices = new Set();
    const ilstBoxes = [];

    while (pos < metaEnd) {
        const child = readIsoBox(buf, pos, metaEnd);
        if (!child) {
            break;
        }
        pos = child.end;

        if (child.type === 'keys' && child.payloadStart + 8 <= child.end) {
            const entryCount = buf.readUInt32BE(child.payloadStart + 4);
            let kPos = child.payloadStart + 8;
            for (let i = 1; i <= entryCount && kPos + 8 <= child.end; i += 1) {
                const kSize = buf.readUInt32BE(kPos);
                if (kSize < 8 || kPos + kSize > child.end) {
                    break;
                }
                const keyName = buf.toString('latin1', kPos + 8, kPos + kSize);
                if (ISO_LOCATION_KEY_RE.test(keyName)) {
                    locationKeyIndices.add(i);
                }
                kPos += kSize;
            }
        } else if (child.type === 'ilst') {
            ilstBoxes.push(child);
        }
    }

    for (const ilst of ilstBoxes) {
        let iPos = ilst.payloadStart;
        while (iPos < ilst.end) {
            const item = readIsoBox(buf, iPos, ilst.end);
            if (!item) {
                break;
            }
            iPos = item.end;
            const numericIdx = buf.readUInt32BE(item.start + 4);
            const isLocationItem =
                ISO_LOCATION_ATOMS.has(item.type) ||
                locationKeyIndices.has(numericIdx);
            if (!isLocationItem) {
                continue;
            }
            // Затираем payload каждого дочернего data-бокса (после 8-байтного заголовка type+locale)
            let dPos = item.payloadStart;
            let wipedData = false;
            while (dPos < item.end) {
                const dataBox = readIsoBox(buf, dPos, item.end);
                if (!dataBox) {
                    break;
                }
                dPos = dataBox.end;
                if (
                    dataBox.type === 'data' &&
                    dataBox.payloadStart + 8 < dataBox.end
                ) {
                    const valStart = dataBox.payloadStart + 8;
                    const slice = buf.subarray(valStart, dataBox.end);
                    if (slice.some((b) => b !== 0)) {
                        zeroPlans.push([valStart, dataBox.end]);
                    }
                    wipedData = true;
                }
            }
            if (!wipedData && item.payloadStart < item.end) {
                const slice = buf.subarray(item.payloadStart, item.end);
                if (slice.some((b) => b !== 0)) {
                    zeroPlans.push([item.payloadStart, item.end]);
                }
            }
        }
    }
}

/**
 * HEIC/HEIF/AVIF (ISO BMFF): элементы Exif/XMP через meta/iinf/iloc,
 * прямые боксы Exif (с exif_tiff_header_offset = 0 или > 0), uuid XMP-боксы,
 * moov (udta/©xyz, meta/keys/ilst) и встроенные пакеты <x:xmpmeta>/<rdf:RDF>.
 */
function planIsoBmffWipes(buf, state = null) {
    if (!isIsoBmff(buf)) {
        return { zeroPlans: [], spacePlans: [] };
    }

    const zeroPlans = [];
    const spacePlans = [];

    const walkMeta = (metaStart, metaEnd) => {
        if (metaStart + 4 > metaEnd) {
            return;
        }
        planQuickTimeMetaKeysIlst(buf, metaStart, metaEnd, zeroPlans);

        let items = new Map();
        let idatPayloadStart = null;
        const ilocBoxes = [];

        let pos = buf.readUInt32BE(metaStart) === 0 ? metaStart + 4 : metaStart;
        while (pos < metaEnd) {
            const box = readIsoBox(buf, pos, metaEnd);
            if (!box) {
                break;
            }
            pos = box.end;

            if (box.type === 'iinf') {
                items = parseIsoIinf(buf, box.payloadStart, box.end);
            } else if (box.type === 'idat') {
                idatPayloadStart = box.payloadStart;
            } else if (box.type === 'iloc') {
                ilocBoxes.push(box);
            } else if (box.type === 'Exif') {
                planIsoExifPayload(
                    buf,
                    box.payloadStart,
                    box.end,
                    zeroPlans,
                    spacePlans,
                    state,
                );
            } else if (
                box.type === 'uuid' &&
                box.end - box.payloadStart > 16 &&
                buf
                    .subarray(box.payloadStart, box.payloadStart + 16)
                    .equals(ADOBE_XMP_UUID)
            ) {
                spacePlans.push(
                    ...planXmpInPlaceWipes(buf, box.payloadStart + 16, box.end),
                );
            }
        }

        for (const iloc of ilocBoxes) {
            parseIsoIlocAndPlan(
                buf,
                iloc.payloadStart,
                iloc.end,
                items,
                idatPayloadStart,
                zeroPlans,
                spacePlans,
                state,
            );
        }
    };

    const walkUdta = (udtaStart, udtaEnd) => {
        let pos = udtaStart;
        while (pos < udtaEnd) {
            const child = readIsoBox(buf, pos, udtaEnd);
            if (!child) {
                break;
            }
            pos = child.end;
            if (ISO_LOCATION_ATOMS.has(child.type)) {
                if (
                    child.payloadStart < child.end &&
                    buf
                        .subarray(child.payloadStart, child.end)
                        .some((b) => b !== 0)
                ) {
                    zeroPlans.push([child.payloadStart, child.end]);
                }
            } else if (child.type === 'meta') {
                walkMeta(child.payloadStart, child.end);
            }
        }
    };

    const walkMoov = (moovStart, moovEnd, depth = 0) => {
        if (depth > 4) {
            return;
        }
        let pos = moovStart;
        while (pos < moovEnd) {
            const box = readIsoBox(buf, pos, moovEnd);
            if (!box) {
                break;
            }
            pos = box.end;
            if (box.type === 'udta') {
                walkUdta(box.payloadStart, box.end);
            } else if (box.type === 'meta') {
                walkMeta(box.payloadStart, box.end);
            } else if (box.type === 'trak') {
                walkMoov(box.payloadStart, box.end, depth + 1);
            } else if (
                box.type === 'uuid' &&
                box.end - box.payloadStart > 16 &&
                buf
                    .subarray(box.payloadStart, box.payloadStart + 16)
                    .equals(ADOBE_XMP_UUID)
            ) {
                spacePlans.push(
                    ...planXmpInPlaceWipes(buf, box.payloadStart + 16, box.end),
                );
            }
        }
    };

    let pos = 0;
    while (pos < buf.length) {
        const box = readIsoBox(buf, pos, buf.length);
        if (!box) {
            break;
        }
        pos = box.end;

        if (box.type === 'meta') {
            walkMeta(box.payloadStart, box.end);
        } else if (box.type === 'moov') {
            walkMoov(box.payloadStart, box.end, 0);
        } else if (box.type === 'udta') {
            walkUdta(box.payloadStart, box.end);
        } else if (box.type === 'Exif') {
            planIsoExifPayload(
                buf,
                box.payloadStart,
                box.end,
                zeroPlans,
                spacePlans,
                state,
            );
        } else if (
            box.type === 'uuid' &&
            box.end - box.payloadStart > 16 &&
            buf
                .subarray(box.payloadStart, box.payloadStart + 16)
                .equals(ADOBE_XMP_UUID)
        ) {
            spacePlans.push(
                ...planXmpInPlaceWipes(buf, box.payloadStart + 16, box.end),
            );
        } else if (box.type === 'mdat') {
            planIsoXmpPackets(buf, box.payloadStart, box.end, spacePlans);
        }
    }

    return { zeroPlans, spacePlans };
}

/**
 * Все вхождения "Exif\0\0" + TIFF (JPEG APP1, превью в RAW, MPF),
 * сырой TIFF внутри WebP EXIF RIFF-чанков, HEIC/AVIF Exif/XMP/moov,
 * Fujifilm RAF, Minolta MRW и GIF XMP.
 */
function planEmbeddedExifWipes(buf, state = null) {
    const zeroPlans = [];
    const spacePlans = [];

    let from = 0;
    for (;;) {
        const at = buf.indexOf(EXIF_HEADER, from);
        if (at < 0) {
            break;
        }
        from = at + EXIF_HEADER.length;
        const tiffStart = at + EXIF_HEADER.length;
        const plan = planTiffGpsWipe(buf, tiffStart, buf.length, state);
        if (plan) {
            zeroPlans.push(...plan);
            spacePlans.push(...planTiffXmpWipes(buf, tiffStart, buf.length));
        }
    }

    const webp = planWebpWipes(buf, state);
    zeroPlans.push(...webp.zeroPlans);
    spacePlans.push(...webp.spacePlans);

    const isobmff = planIsoBmffWipes(buf, state);
    zeroPlans.push(...isobmff.zeroPlans);
    spacePlans.push(...isobmff.spacePlans);

    const raf = planRafWipes(buf, state);
    zeroPlans.push(...raf.zeroPlans);
    spacePlans.push(...raf.spacePlans);

    const mrw = planMrwWipes(buf, state);
    zeroPlans.push(...mrw.zeroPlans);
    spacePlans.push(...mrw.spacePlans);

    spacePlans.push(...planGifXmpWipes(buf));

    return { zeroPlans, spacePlans };
}

function stripXmpGps(xml) {
    if (!XMP_LOCATION_HINT_RE.test(xml)) {
        return xml;
    }
    return xml.replace(XMP_GPS_ATTR_RE, '').replace(XMP_GPS_ELEMENT_RE, '');
}

/**
 * JPEG: планирует in-place затирание Extended XMP (APP1), IPTC-IIM (APP13)
 * и XMP внутри вторичных MPF-кадров (после первого SOS 0xDA).
 */
function planJpegInPlaceWipes(buf) {
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
        return [];
    }
    const spacePlans = [];
    let pos = 2;
    let sosPos = buf.length;

    while (pos + 2 <= buf.length) {
        if (buf[pos] !== 0xff) {
            break;
        }
        const marker = buf[pos + 1];
        if (marker === 0xff) {
            pos += 1;
            continue;
        }
        if (marker === 0xda) {
            sosPos = pos;
            break;
        }
        if (marker === 0xd9) {
            break;
        }
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
            pos += 2;
            continue;
        }
        if (pos + 4 > buf.length) {
            break;
        }
        const length = buf.readUInt16BE(pos + 2);
        const end = pos + 2 + length;
        if (length < 2 || end > buf.length) {
            break;
        }
        const dataStart = pos + 4;

        if (
            marker === 0xe1 &&
            end - dataStart > EXTENDED_XMP_HEADER.length + 40 &&
            buf
                .subarray(dataStart, dataStart + EXTENDED_XMP_HEADER.length)
                .equals(EXTENDED_XMP_HEADER)
        ) {
            // Extended XMP: header + 32-byte MD5 GUID + 4-byte fullLen + 4-byte offset
            const xmlStart = dataStart + EXTENDED_XMP_HEADER.length + 40;
            spacePlans.push(...planXmpInPlaceWipes(buf, xmlStart, end));
        } else if (marker === 0xed) {
            spacePlans.push(...planPhotoshopIptcWipes(buf, dataStart, end));
        }
        pos = end;
    }

    // Вторичные MPF-кадры после SOS: затираем XMP/Extended XMP/IPTC на месте,
    // не меняя длину и смещения MPF.
    if (sosPos < buf.length) {
        for (const hdr of [XMP_HEADER, EXTENDED_XMP_HEADER]) {
            let from = sosPos;
            while (from < buf.length) {
                const at = buf.indexOf(hdr, from);
                if (at < 0) {
                    break;
                }
                const extraSkip = hdr === EXTENDED_XMP_HEADER ? 40 : 0;
                const xmlStart = at + hdr.length + extraSkip;
                // Пакет ограничен сегментом APP1 (<= 65535 байт)
                const segEnd = Math.min(buf.length, at + 65535);
                spacePlans.push(...planXmpInPlaceWipes(buf, xmlStart, segEnd));
                from = xmlStart + 1;
            }
        }
        let pFrom = sosPos;
        while (pFrom < buf.length) {
            const at = buf.indexOf(PHOTOSHOP_HEADER, pFrom);
            if (at < 0) {
                break;
            }
            const segEnd = Math.min(buf.length, at + 65535);
            spacePlans.push(...planPhotoshopIptcWipes(buf, at, segEnd));
            pFrom = at + PHOTOSHOP_HEADER.length;
        }
    }

    return spacePlans;
}

/**
 * JPEG: очищает стандартные сегменты XMP (APP1) с координатами/локацией.
 * Предпочитает затирание на месте пробелами 0x20 (planXmpInPlaceWipes),
 * сохраняя точную длину APP1 и смещения APP2 MPF / Ultra HDR Gainmap / Motion Photo,
 * и прибегает к пересборке сегмента только если правка на месте не очистила все маркеры.
 */
function stripJpegXmp(buf) {
    if (buf[0] !== 0xff || buf[1] !== 0xd8) {
        return { buffer: buf, rewritten: false, wipedRanges: [] };
    }
    const parts = [];
    const wipedRanges = [];
    let cursor = 0;
    let rewritten = false;
    let pos = 2;
    while (pos + 2 <= buf.length) {
        if (buf[pos] !== 0xff) {
            break;
        }
        const marker = buf[pos + 1];
        if (marker === 0xff) {
            pos += 1;
            continue;
        }
        if (marker === 0xda || marker === 0xd9) {
            break;
        }
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
            pos += 2;
            continue;
        }
        if (pos + 4 > buf.length) {
            break;
        }
        const length = buf.readUInt16BE(pos + 2);
        const end = pos + 2 + length;
        if (length < 2 || end > buf.length) {
            break;
        }
        const dataStart = pos + 4;
        if (
            marker === 0xe1 &&
            end - dataStart > XMP_HEADER.length &&
            buf
                .subarray(dataStart, dataStart + XMP_HEADER.length)
                .equals(XMP_HEADER)
        ) {
            const xmlStart = dataStart + XMP_HEADER.length;
            const inPlaceRanges = mergeRanges(
                planXmpInPlaceWipes(buf, xmlStart, end),
            );
            if (inPlaceRanges.length > 0) {
                const candidate = Buffer.from(buf.subarray(xmlStart, end));
                for (const [s, e] of inPlaceRanges) {
                    candidate.fill(0x20, s - xmlStart, e - xmlStart);
                }
                const candidateXml = candidate.toString('utf8');
                if (
                    planXmpInPlaceWipes(candidate, 0, candidate.length)
                        .length === 0 &&
                    stripXmpGps(candidateXml) === candidateXml
                ) {
                    for (const [s, e] of inPlaceRanges) {
                        buf.fill(0x20, s, e);
                    }
                    wipedRanges.push(...inPlaceRanges);
                    pos = end;
                    continue;
                }
            }
            const xml = buf.toString('utf8', xmlStart, end);
            const cleaned = stripXmpGps(xml);
            if (cleaned !== xml) {
                const body = Buffer.concat([
                    XMP_HEADER,
                    Buffer.from(cleaned, 'utf8'),
                ]);
                const header = Buffer.from([0xff, 0xe1, 0, 0]);
                header.writeUInt16BE(body.length + 2, 2);
                parts.push(buf.subarray(cursor, pos), header, body);
                cursor = end;
                rewritten = true;
            }
        }
        pos = end;
    }
    if (!rewritten) {
        return { buffer: buf, rewritten: false, wipedRanges };
    }
    parts.push(buf.subarray(cursor));
    return { buffer: Buffer.concat(parts), rewritten: true, wipedRanges: [] };
}

/** Очищает hex-профиль ImageMagick ("Raw profile type exif/xmp/iptc"). */
function stripImageMagickRawProfile(profileText, kind, state = null) {
    const match = profileText.match(
        /^(\s*\r?\n[^\r\n]+\r?\n\s*(\d+)\r?\n)([\s\S]*)$/,
    );
    if (!match) {
        if (state) {
            state.unstrippedWarning = true;
        }
        return null;
    }
    const header = match[1];
    const hexBody = match[3].replace(/\s+/g, '');
    if (
        !hexBody ||
        hexBody.length % 2 !== 0 ||
        !/^[0-9a-fA-F]+$/.test(hexBody)
    ) {
        if (state) {
            state.unstrippedWarning = true;
        }
        return null;
    }
    const rawBuf = Buffer.from(hexBody, 'hex');
    let nextBuf = rawBuf;
    let changed = false;

    if (kind === 'exif') {
        const res = stripLocation(rawBuf);
        if (res.unstrippedWarning && state) {
            state.unstrippedWarning = true;
        }
        if (res.changed) {
            nextBuf = res.buffer;
            changed = true;
        }
    } else if (kind === 'xmp') {
        const xml = rawBuf.toString('utf8');
        const cleaned = stripXmpGps(xml);
        if (cleaned !== xml) {
            nextBuf = Buffer.from(cleaned, 'utf8');
            changed = true;
        }
    } else if (kind === 'iptc') {
        const ranges = mergeRanges([
            ...planIptcIimWipes(rawBuf, 0, rawBuf.length),
            ...planPhotoshopIptcWipes(rawBuf, 0, rawBuf.length),
        ]);
        if (ranges.length > 0) {
            nextBuf = Buffer.from(rawBuf);
            for (const [s, e] of ranges) {
                nextBuf.fill(0x20, s, e);
            }
            changed = true;
        }
    }

    if (!changed) {
        return null;
    }

    const updatedHeader = header.replace(
        /\r?\n\s*\d+\r?\n$/,
        `\n${String(nextBuf.length).padStart(8, ' ')}\n`,
    );
    const hexOut = nextBuf.toString('hex').replace(/.{1,72}/g, '$&\n');
    return `${updatedHeader}${hexOut}`;
}

function buildPngChunk(type, data) {
    const typeBuf = Buffer.from(type, 'latin1');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function inflatePngPayloadSafe(compressed, state = null) {
    try {
        return zlib.inflateSync(compressed, {
            maxOutputLength: MAX_PNG_INFLATE_BYTES,
        });
    } catch {
        if (state) {
            state.unstrippedWarning = true;
        }
        return null;
    }
}

/**
 * PNG: чанки eXIf (GPS + XMP 0x02BC) и несжатый iTXt/tEXt правятся на месте
 * с пересчётом CRC; сжатые iTXt / zTXt и ImageMagick Raw profiles пересобираются
 * только при наличии геоданных.
 */
function planPngWipes(buf, state = null) {
    if (buf.length < 20 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
        return {
            zeroPlans: [],
            spacePlans: [],
            crcFixes: [],
            replacements: [],
        };
    }
    const zeroPlans = [];
    const spacePlans = [];
    const crcFixes = [];
    const replacements = [];
    let pos = 8;

    while (pos + 12 <= buf.length) {
        const length = buf.readUInt32BE(pos);
        const type = buf.toString('latin1', pos + 4, pos + 8);
        const dataStart = pos + 8;
        const dataEnd = dataStart + length;
        const chunkEnd = dataEnd + 4;
        if (chunkEnd > buf.length) {
            break;
        }

        if (type === 'eXIf') {
            // Часть старых энкодеров добавляет 6-байтный префикс "Exif\0\0" перед TIFF в eXIf
            const tiffStart =
                dataStart + EXIF_HEADER.length <= dataEnd &&
                buf
                    .subarray(dataStart, dataStart + EXIF_HEADER.length)
                    .equals(EXIF_HEADER)
                    ? dataStart + EXIF_HEADER.length
                    : dataStart;
            const plan = planTiffGpsWipe(buf, tiffStart, dataEnd, state);
            const xmpPlan = planTiffXmpWipes(buf, tiffStart, dataEnd);
            if ((plan && plan.length > 0) || xmpPlan.length > 0) {
                if (plan) {
                    zeroPlans.push(...plan);
                }
                spacePlans.push(...xmpPlan);
                crcFixes.push({ typeStart: pos + 4, dataEnd });
            }
        } else if (type === 'iTXt') {
            const nul1 = buf.indexOf(0, dataStart);
            if (nul1 > dataStart && nul1 + 3 <= dataEnd) {
                const keyword = buf.toString('latin1', dataStart, nul1);
                const compressionFlag = buf[nul1 + 1];
                const compressionMethod = buf[nul1 + 2];
                const nul2 = buf.indexOf(0, nul1 + 3);
                const nul3 =
                    nul2 >= 0 && nul2 < dataEnd ? buf.indexOf(0, nul2 + 1) : -1;
                const textStart = nul3 >= 0 ? nul3 + 1 : -1;
                const isXmpKw = keyword === 'XML:com.adobe.xmp';
                const rawKind =
                    keyword === 'Raw profile type exif'
                        ? 'exif'
                        : keyword === 'Raw profile type xmp'
                          ? 'xmp'
                          : keyword === 'Raw profile type iptc'
                            ? 'iptc'
                            : null;

                if (
                    textStart > 0 &&
                    textStart < dataEnd &&
                    (isXmpKw || rawKind)
                ) {
                    if (compressionFlag === 0 && isXmpKw) {
                        const xmpRanges = planXmpInPlaceWipes(
                            buf,
                            textStart,
                            dataEnd,
                        );
                        if (xmpRanges.length > 0) {
                            spacePlans.push(...xmpRanges);
                            crcFixes.push({ typeStart: pos + 4, dataEnd });
                        }
                    } else if (
                        compressionFlag === 1 &&
                        compressionMethod === 0
                    ) {
                        const inflated = inflatePngPayloadSafe(
                            buf.subarray(textStart, dataEnd),
                            state,
                        );
                        if (inflated) {
                            const text = inflated.toString('utf8');
                            const cleaned = isXmpKw
                                ? stripXmpGps(text)
                                : stripImageMagickRawProfile(
                                      text,
                                      rawKind,
                                      state,
                                  );
                            if (cleaned !== null && cleaned !== text) {
                                const recompressed = zlib.deflateSync(
                                    Buffer.from(cleaned, 'utf8'),
                                );
                                const newData = Buffer.concat([
                                    buf.subarray(dataStart, textStart),
                                    recompressed,
                                ]);
                                replacements.push({
                                    start: pos,
                                    end: chunkEnd,
                                    chunk: buildPngChunk('iTXt', newData),
                                });
                            }
                        }
                    } else if (compressionFlag === 0 && rawKind) {
                        const text = buf.toString('latin1', textStart, dataEnd);
                        const cleaned = stripImageMagickRawProfile(
                            text,
                            rawKind,
                            state,
                        );
                        if (cleaned !== null) {
                            const newData = Buffer.concat([
                                buf.subarray(dataStart, textStart),
                                Buffer.from(cleaned, 'latin1'),
                            ]);
                            replacements.push({
                                start: pos,
                                end: chunkEnd,
                                chunk: buildPngChunk('iTXt', newData),
                            });
                        }
                    } else if (state) {
                        // Неизвестный флаг/метод сжатия в гео-чувствительном iTXt чанке — fail-closed
                        state.unstrippedWarning = true;
                    }
                }
            }
        } else if (type === 'zTXt') {
            const nul = buf.indexOf(0, dataStart);
            if (nul > dataStart && nul + 2 <= dataEnd) {
                const keyword = buf.toString('latin1', dataStart, nul);
                const method = buf[nul + 1];
                const isXmpKw = keyword === 'XML:com.adobe.xmp';
                const rawKind =
                    keyword === 'Raw profile type exif'
                        ? 'exif'
                        : keyword === 'Raw profile type xmp'
                          ? 'xmp'
                          : keyword === 'Raw profile type iptc'
                            ? 'iptc'
                            : null;
                if (isXmpKw || rawKind) {
                    if (method === 0) {
                        const inflated = inflatePngPayloadSafe(
                            buf.subarray(nul + 2, dataEnd),
                            state,
                        );
                        if (inflated) {
                            const text = inflated.toString('utf8');
                            const cleaned = isXmpKw
                                ? stripXmpGps(text)
                                : stripImageMagickRawProfile(
                                      text,
                                      rawKind,
                                      state,
                                  );
                            if (cleaned !== null && cleaned !== text) {
                                const recompressed = zlib.deflateSync(
                                    Buffer.from(cleaned, 'utf8'),
                                );
                                const newData = Buffer.concat([
                                    buf.subarray(dataStart, nul + 2),
                                    recompressed,
                                ]);
                                replacements.push({
                                    start: pos,
                                    end: chunkEnd,
                                    chunk: buildPngChunk('zTXt', newData),
                                });
                            }
                        }
                    } else if (state) {
                        // Неизвестный метод сжатия zTXt — fail-closed
                        state.unstrippedWarning = true;
                    }
                }
            }
        } else if (type === 'tEXt') {
            const nul = buf.indexOf(0, dataStart);
            if (nul > dataStart && nul + 1 < dataEnd) {
                const keyword = buf.toString('latin1', dataStart, nul);
                const textStart = nul + 1;
                if (keyword === 'XML:com.adobe.xmp') {
                    const xmpRanges = planXmpInPlaceWipes(
                        buf,
                        textStart,
                        dataEnd,
                    );
                    if (xmpRanges.length > 0) {
                        spacePlans.push(...xmpRanges);
                        crcFixes.push({ typeStart: pos + 4, dataEnd });
                    }
                } else {
                    const rawKind =
                        keyword === 'Raw profile type exif'
                            ? 'exif'
                            : keyword === 'Raw profile type xmp'
                              ? 'xmp'
                              : keyword === 'Raw profile type iptc'
                                ? 'iptc'
                                : null;
                    if (rawKind) {
                        const text = buf.toString('latin1', textStart, dataEnd);
                        const cleaned = stripImageMagickRawProfile(
                            text,
                            rawKind,
                            state,
                        );
                        if (cleaned !== null) {
                            const newData = Buffer.concat([
                                buf.subarray(dataStart, textStart),
                                Buffer.from(cleaned, 'latin1'),
                            ]);
                            replacements.push({
                                start: pos,
                                end: chunkEnd,
                                chunk: buildPngChunk('tEXt', newData),
                            });
                        }
                    }
                }
            }
        }

        if (type === 'IEND') {
            break;
        }
        pos = chunkEnd;
    }

    return { zeroPlans, spacePlans, crcFixes, replacements };
}

function applyChunkReplacements(buf, replacements) {
    if (!replacements || replacements.length === 0) {
        return { buffer: buf, rewritten: false };
    }
    const sorted = replacements.slice().sort((a, b) => a.start - b.start);
    const parts = [];
    let cursor = 0;
    for (const rep of sorted) {
        if (rep.start < cursor) {
            continue;
        }
        parts.push(buf.subarray(cursor, rep.start), rep.chunk);
        cursor = rep.end;
    }
    parts.push(buf.subarray(cursor));
    return { buffer: Buffer.concat(parts), rewritten: true };
}

function mergeRanges(ranges) {
    const sorted = ranges
        .filter(([start, end]) => end > start)
        .sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const range of sorted) {
        const last = merged[merged.length - 1];
        if (last && range[0] <= last[1]) {
            last[1] = Math.max(last[1], range[1]);
        } else {
            merged.push([...range]);
        }
    }
    return merged;
}

/**
 * @param {Buffer} input
 * @param {object|string} [optsOrExt] опции ({ inPlace?: boolean }) либо расширение для совместимости
 * @param {object} [maybeOpts] опции, если вторым аргументом передано расширение
 * @returns {{buffer: Buffer, changed: boolean, wipedRanges: Array<[number, number]>, xmpRewritten: boolean, unstrippedWarning: boolean}}
 *   wipedRanges — изменённые на месте участки, включая пересчитанный CRC
 *   PNG (для проверки, что больше ничего не изменилось); xmpRewritten —
 *   JPEG или сжатый чанк PNG пересобран; unstrippedWarning — встречен
 *   повреждённый блок GPS/zlib, который не удалось безопасно разобрать.
 */
export function stripLocation(input, optsOrExt = {}, maybeOpts = null) {
    if (!Buffer.isBuffer(input) || input.length < 16) {
        return {
            buffer: input,
            changed: false,
            wipedRanges: [],
            xmpRewritten: false,
            unstrippedWarning: false,
        };
    }

    const opts =
        optsOrExt && typeof optsOrExt === 'object'
            ? optsOrExt
            : maybeOpts && typeof maybeOpts === 'object'
              ? maybeOpts
              : {};
    const inPlace = Boolean(opts.inPlace);

    const buf = inPlace ? input : Buffer.from(input);
    const state = { unstrippedWarning: false };
    const zeroPlans = [];
    const spacePlans = [];
    const isPng = buf.subarray(0, 8).equals(PNG_SIGNATURE);

    let png = { zeroPlans: [], spacePlans: [], crcFixes: [], replacements: [] };
    if (isPng) {
        // Для PNG ВСЕ правки обязаны идти через planPngWipes, чтобы каждый
        // изменённый чанк получил пересчитанный 4-байтный CRC (без порчи файла).
        png = planPngWipes(buf, state);
        zeroPlans.push(...png.zeroPlans);
        spacePlans.push(...png.spacePlans);
    } else {
        // TIFF, BigTIFF и RAW на их основе (включая DNG/RW2): структура начинается с начала файла
        const topLevel = planTiffGpsWipe(buf, 0, buf.length, state);
        if (topLevel) {
            zeroPlans.push(...topLevel);
        }
        spacePlans.push(...planTiffXmpWipes(buf, 0, buf.length));

        // JPEG APP1, встроенные блоки EXIF, WebP EXIF/XMP, HEIC/AVIF Exif/XMP/moov, RAF, MRW, GIF
        const embedded = planEmbeddedExifWipes(buf, state);
        zeroPlans.push(...embedded.zeroPlans);
        spacePlans.push(...embedded.spacePlans);

        // JPEG Extended XMP, APP13 IPTC-IIM и вторичные MPF-кадры
        spacePlans.push(...planJpegInPlaceWipes(buf));

        zeroPlans.push(...planCr3Wipes(buf, state));
    }

    const zeroRanges = mergeRanges(zeroPlans);
    for (const [start, end] of zeroRanges) {
        buf.fill(0, start, end);
    }
    const spaceRanges = mergeRanges(spacePlans);
    for (const [start, end] of spaceRanges) {
        buf.fill(0x20, start, end);
    }

    const crcRanges = [];
    for (const { typeStart, dataEnd } of png.crcFixes) {
        buf.writeUInt32BE(
            zlib.crc32(buf.subarray(typeStart, dataEnd)),
            dataEnd,
        );
        crcRanges.push([dataEnd, dataEnd + 4]);
    }

    const pngReplaced = applyChunkReplacements(buf, png.replacements);
    const xmp = stripJpegXmp(pngReplaced.buffer);
    const rewritten = pngReplaced.rewritten || xmp.rewritten;
    const changed =
        zeroRanges.length > 0 ||
        spaceRanges.length > 0 ||
        xmp.wipedRanges.length > 0 ||
        rewritten;
    return {
        buffer: changed ? xmp.buffer : input,
        changed,
        wipedRanges: rewritten
            ? []
            : mergeRanges([
                  ...zeroRanges,
                  ...spaceRanges,
                  ...crcRanges,
                  ...xmp.wipedRanges,
              ]),
        xmpRewritten: rewritten,
        unstrippedWarning: state.unstrippedWarning,
    };
}

/** Есть ли в файле ещё координаты/гео-метаданные (или неразобранный блок GPS — fail-closed). */
export function hasLocation(input) {
    const result = stripLocation(input, { inPlace: false });
    return result.changed || Boolean(result.unstrippedWarning);
}

// --- Zero-deps извлечение GPS-координат (EXIF GPS IFD 0x8825 + XMP) ---

const GPS_LAT_REF_TAG = 0x0001;
const GPS_LAT_TAG = 0x0002;
const GPS_LON_REF_TAG = 0x0003;
const GPS_LON_TAG = 0x0004;

function normalizeExtractedCoords(rawLat, rawLon) {
    const lat = Number(rawLat);
    const lon = Number(rawLon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        return null;
    }
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
        return null;
    }
    // Отбрасываем Null Island (0, 0) — типовой мусор камер без GPS-фикса
    if (Math.abs(lat) < 1e-6 && Math.abs(lon) < 1e-6) {
        return null;
    }
    const roundedLat = Math.round(lat * 1e6) / 1e6;
    const roundedLon = Math.round(lon * 1e6) / 1e6;
    return {
        latitude: Object.is(roundedLat, -0) ? 0 : roundedLat,
        longitude: Object.is(roundedLon, -0) ? 0 : roundedLon,
    };
}

function readGpsAsciiRef(buf, tiffStart, entry, reader, type, valueCount) {
    if (type !== 2 && type !== 1 && type !== 7) {
        return null;
    }
    if (valueCount === null || valueCount === 0 || valueCount > 32) {
        return null;
    }
    const inlineCap = reader.isBigTiff ? 8 : 4;
    const valuePosDelta = reader.isBigTiff ? 12 : 8;
    let slice;
    if (valueCount <= inlineCap) {
        slice = buf.subarray(
            entry + valuePosDelta,
            entry + valuePosDelta + valueCount,
        );
    } else {
        const valueOffset = reader.isBigTiff
            ? reader.u64(entry + valuePosDelta)
            : reader.u32(entry + valuePosDelta);
        if (!reader.inside(valueOffset, valueCount)) {
            return null;
        }
        slice = buf.subarray(
            tiffStart + valueOffset,
            tiffStart + valueOffset + valueCount,
        );
    }
    const nul = slice.indexOf(0);
    const clean = (nul >= 0 ? slice.subarray(0, nul) : slice)
        .toString('latin1')
        .trim()
        .toUpperCase();
    return clean ? clean[0] : null;
}

function readGpsDmsNumbers(buf, tiffStart, entry, reader, type, valueCount) {
    const typeSize = TYPE_SIZES[type];
    if (!typeSize || valueCount === null || valueCount < 1 || valueCount > 3) {
        return null;
    }
    const totalBytes = typeSize * valueCount;
    const inlineCap = reader.isBigTiff ? 8 : 4;
    const valuePosDelta = reader.isBigTiff ? 12 : 8;

    let dataPos;
    if (totalBytes <= inlineCap) {
        dataPos = entry + valuePosDelta;
    } else {
        const valueOffset = reader.isBigTiff
            ? reader.u64(entry + valuePosDelta)
            : reader.u32(entry + valuePosDelta);
        if (!reader.inside(valueOffset, totalBytes)) {
            return null;
        }
        dataPos = tiffStart + valueOffset;
    }

    const nums = [];
    for (let i = 0; i < valueCount; i += 1) {
        const p = dataPos + i * typeSize;
        if (type === 5) {
            const num = reader.u32(p);
            const den = reader.u32(p + 4);
            if (den === 0) {
                return null;
            }
            nums.push(num / den);
        } else if (type === 10) {
            const num = reader.i32(p);
            const den = reader.i32(p + 4);
            if (den === 0) {
                return null;
            }
            nums.push(num / den);
        } else if (type === 11) {
            nums.push(reader.f32(p));
        } else if (type === 12) {
            nums.push(reader.f64(p));
        } else {
            return null;
        }
    }

    if (nums.some((n) => !Number.isFinite(n))) {
        return null;
    }
    if (nums.length === 1) {
        return nums[0];
    }
    const deg = nums[0];
    const min = nums[1] ?? 0;
    const sec = nums[2] ?? 0;
    if (min < 0 || min > 60 || sec < 0 || sec > 60) {
        return null;
    }
    const sign = deg < 0 || Object.is(deg, -0) ? -1 : 1;
    return sign * (Math.abs(deg) + min / 60 + sec / 3600);
}

function extractGpsFromIfd(buf, tiffStart, limit, reader, gpsOffset) {
    const { u16, u32, u64, inside, isBigTiff } = reader;
    const countSize = isBigTiff ? 8 : 2;
    const entrySize = isBigTiff ? 20 : 12;

    if (!inside(gpsOffset, countSize)) {
        return null;
    }
    const count = isBigTiff
        ? u64(tiffStart + gpsOffset)
        : u16(tiffStart + gpsOffset);
    if (
        count === null ||
        count === 0 ||
        count > MAX_GPS_IFD_ENTRIES ||
        !inside(gpsOffset, countSize + count * entrySize)
    ) {
        return null;
    }

    let latRef = null;
    let lonRef = null;
    let latVal = null;
    let lonVal = null;

    for (let i = 0; i < count; i += 1) {
        const entry = tiffStart + gpsOffset + countSize + i * entrySize;
        const tag = u16(entry);
        const type = u16(entry + 2);
        const valueCount = isBigTiff ? u64(entry + 4) : u32(entry + 4);

        if (tag === GPS_LAT_REF_TAG) {
            latRef = readGpsAsciiRef(
                buf,
                tiffStart,
                entry,
                reader,
                type,
                valueCount,
            );
        } else if (tag === GPS_LON_REF_TAG) {
            lonRef = readGpsAsciiRef(
                buf,
                tiffStart,
                entry,
                reader,
                type,
                valueCount,
            );
        } else if (tag === GPS_LAT_TAG) {
            latVal = readGpsDmsNumbers(
                buf,
                tiffStart,
                entry,
                reader,
                type,
                valueCount,
            );
        } else if (tag === GPS_LON_TAG) {
            lonVal = readGpsDmsNumbers(
                buf,
                tiffStart,
                entry,
                reader,
                type,
                valueCount,
            );
        }
    }

    if (latVal === null || lonVal === null) {
        return null;
    }

    // Применяем знак полушария; невалидный Ref (или отсутствующий при неотрицательном значении) отклоняем
    if (latRef !== null) {
        if (latRef !== 'N' && latRef !== 'S') {
            return null;
        }
        latVal = latRef === 'S' ? -Math.abs(latVal) : Math.abs(latVal);
    } else if (latVal >= 0) {
        return null;
    }

    if (lonRef !== null) {
        if (lonRef !== 'E' && lonRef !== 'W') {
            return null;
        }
        lonVal = lonRef === 'W' ? -Math.abs(lonVal) : Math.abs(lonVal);
    } else if (lonVal >= 0) {
        return null;
    }

    return normalizeExtractedCoords(latVal, lonVal);
}

function extractGpsFromTiff(buf, tiffStart, limit) {
    const reader = tiffReader(buf, tiffStart, limit);
    if (!reader) {
        return null;
    }
    const { u16, u32, u64, inside, isBigTiff } = reader;
    const countSize = isBigTiff ? 8 : 2;
    const entrySize = isBigTiff ? 20 : 12;
    const offsetFieldSize = isBigTiff ? 8 : 4;
    const valuePosDelta = isBigTiff ? 12 : 8;
    const inlineCap = isBigTiff ? 8 : 4;

    const visited = new Set();
    let xmpFallback = null;

    const scanIfdChain = (startOffset, depth) => {
        let ifdOffset = startOffset;
        let chainSteps = 0;

        while (
            ifdOffset !== null &&
            ifdOffset > 0 &&
            depth <= 4 &&
            chainSteps < MAX_IFD_CHAIN
        ) {
            if (visited.has(ifdOffset) || !inside(ifdOffset, countSize)) {
                break;
            }
            visited.add(ifdOffset);
            chainSteps += 1;

            const count = isBigTiff
                ? u64(tiffStart + ifdOffset)
                : u16(tiffStart + ifdOffset);
            if (
                count === null ||
                count === 0 ||
                count > 1000 ||
                !inside(ifdOffset, countSize + count * entrySize)
            ) {
                break;
            }

            for (let i = 0; i < count; i += 1) {
                const entry = tiffStart + ifdOffset + countSize + i * entrySize;
                const tag = u16(entry);
                const type = u16(entry + 2);
                const valueCount = isBigTiff ? u64(entry + 4) : u32(entry + 4);
                if (valueCount === null) {
                    continue;
                }

                if (tag === GPS_IFD_TAG && valueCount === 1) {
                    const validPtrType = isBigTiff
                        ? type === 4 ||
                          type === 13 ||
                          type === 16 ||
                          type === 18
                        : type === 4 || type === 13;
                    if (!validPtrType) {
                        continue;
                    }
                    const gpsOffset = isBigTiff
                        ? u64(entry + valuePosDelta)
                        : u32(entry + valuePosDelta);
                    if (gpsOffset && gpsOffset > 0) {
                        const coords = extractGpsFromIfd(
                            buf,
                            tiffStart,
                            limit,
                            reader,
                            gpsOffset,
                        );
                        if (coords) {
                            return coords;
                        }
                    }
                } else if (
                    tag === SUB_IFD_TAG &&
                    valueCount > 0 &&
                    valueCount <= 32
                ) {
                    const isPtr = isBigTiff
                        ? type === 4 ||
                          type === 13 ||
                          type === 16 ||
                          type === 18
                        : type === 4 || type === 13;
                    if (!isPtr) {
                        continue;
                    }
                    const ptrSize = type === 16 || type === 18 ? 8 : 4;
                    if (valueCount === 1) {
                        const subOff =
                            ptrSize === 8
                                ? u64(entry + valuePosDelta)
                                : u32(entry + valuePosDelta);
                        const found = scanIfdChain(subOff, depth + 1);
                        if (found) {
                            return found;
                        }
                    } else {
                        const listOffset = isBigTiff
                            ? u64(entry + valuePosDelta)
                            : u32(entry + valuePosDelta);
                        if (inside(listOffset, valueCount * ptrSize)) {
                            for (let j = 0; j < valueCount; j += 1) {
                                const itemPos =
                                    tiffStart + listOffset + j * ptrSize;
                                const subOff =
                                    ptrSize === 8 ? u64(itemPos) : u32(itemPos);
                                const found = scanIfdChain(subOff, depth + 1);
                                if (found) {
                                    return found;
                                }
                            }
                        }
                    }
                } else if (
                    tag === EXIF_IFD_TAG &&
                    valueCount === 1 &&
                    depth === 0
                ) {
                    const exifOff = isBigTiff
                        ? u64(entry + valuePosDelta)
                        : u32(entry + valuePosDelta);
                    const found = scanIfdChain(exifOff, depth + 1);
                    if (found) {
                        return found;
                    }
                } else if (
                    !xmpFallback &&
                    tag === XMP_TIFF_TAG &&
                    (type === 1 || type === 2 || type === 7) &&
                    valueCount > inlineCap &&
                    valueCount <= MAX_TIFF_XMP_BYTES
                ) {
                    const valueOffset = isBigTiff
                        ? u64(entry + valuePosDelta)
                        : u32(entry + valuePosDelta);
                    if (inside(valueOffset, valueCount)) {
                        const xmpText = buf.toString(
                            'utf8',
                            tiffStart + valueOffset,
                            tiffStart + valueOffset + valueCount,
                        );
                        xmpFallback = extractGpsFromXmpText(xmpText);
                    }
                }
            }

            const nextPtrPos = ifdOffset + countSize + count * entrySize;
            if (!inside(nextPtrPos, offsetFieldSize)) {
                break;
            }
            ifdOffset = isBigTiff
                ? u64(tiffStart + nextPtrPos)
                : u32(tiffStart + nextPtrPos);
        }
        return null;
    };

    const firstIfd = isBigTiff ? u64(tiffStart + 8) : u32(tiffStart + 4);
    return scanIfdChain(firstIfd, 0) || xmpFallback;
}

function parseXmpCoordinateValue(rawValue, rawRef, isLat) {
    if (typeof rawValue !== 'string') {
        return null;
    }
    const text = rawValue.trim();
    if (!text) {
        return null;
    }

    const posLetters = isLat ? 'N' : 'E';
    const negLetters = isLat ? 'S' : 'W';
    const validRefs = isLat ? new Set(['N', 'S']) : new Set(['E', 'W']);

    let body = text;
    let hemi = null;
    const lastChar = body[body.length - 1].toUpperCase();
    if (validRefs.has(lastChar)) {
        hemi = lastChar;
        body = body.slice(0, -1).trim();
    } else if (typeof rawRef === 'string' && rawRef.trim()) {
        const refChar = rawRef.trim()[0].toUpperCase();
        if (validRefs.has(refChar)) {
            hemi = refChar;
        }
    }

    let numeric = null;
    const dmsMatch = body.match(
        /^([+-]?\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)$/,
    );
    if (dmsMatch) {
        const deg = Number(dmsMatch[1]);
        const min = Number(dmsMatch[2]);
        const sec = Number(dmsMatch[3]);
        if (
            Number.isFinite(deg) &&
            Number.isFinite(min) &&
            Number.isFinite(sec) &&
            min >= 0 &&
            min <= 60 &&
            sec >= 0 &&
            sec <= 60
        ) {
            const sign =
                dmsMatch[1].startsWith('-') || deg < 0 || Object.is(deg, -0)
                    ? -1
                    : 1;
            numeric = sign * (Math.abs(deg) + min / 60 + sec / 3600);
        }
    } else {
        const dmMatch = body.match(
            /^([+-]?\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)$/,
        );
        if (dmMatch) {
            const deg = Number(dmMatch[1]);
            const min = Number(dmMatch[2]);
            if (
                Number.isFinite(deg) &&
                Number.isFinite(min) &&
                min >= 0 &&
                min <= 60
            ) {
                const sign =
                    dmMatch[1].startsWith('-') || deg < 0 || Object.is(deg, -0)
                        ? -1
                        : 1;
                numeric = sign * (Math.abs(deg) + min / 60);
            }
        } else if (/^[+-]?\d+(?:\.\d+)?$/.test(body)) {
            const val = Number(body);
            if (Number.isFinite(val)) {
                numeric = val;
            }
        }
    }

    if (numeric === null || !Number.isFinite(numeric)) {
        return null;
    }
    if (hemi === negLetters) {
        return -Math.abs(numeric);
    }
    if (hemi === posLetters) {
        return Math.abs(numeric);
    }
    return numeric;
}

function readXmpField(xml, localName) {
    const attrRe = new RegExp(
        `(?:^|[ \\t\\r\\n])(?:[A-Za-z_][\\w.-]*:)?${localName}[ \\t\\r\\n]*=[ \\t\\r\\n]*(?:"([^"]+)"|'([^']+)')`,
    );
    const attrMatch = attrRe.exec(xml);
    if (attrMatch) {
        return attrMatch[1] ?? attrMatch[2] ?? null;
    }
    const elemRe = new RegExp(
        `<(?:[A-Za-z_][\\w.-]*:)?${localName}(?=[ \\t\\r\\n>])[^>]*>([^<]+)<\\/(?:[A-Za-z_][\\w.-]*:)?${localName}[ \\t\\r\\n]*>`,
    );
    const elemMatch = elemRe.exec(xml);
    if (elemMatch) {
        return elemMatch[1] ?? null;
    }
    return null;
}

function extractGpsFromXmpText(text) {
    if (!text || !/gpslatitude|gpslongitude/i.test(text)) {
        return null;
    }
    const rawLat =
        readXmpField(text, 'GPSLatitude') || readXmpField(text, 'GpsLatitude');
    const rawLon =
        readXmpField(text, 'GPSLongitude') ||
        readXmpField(text, 'GpsLongitude');
    if (!rawLat || !rawLon) {
        return null;
    }
    const rawLatRef = readXmpField(text, 'GPSLatitudeRef');
    const rawLonRef = readXmpField(text, 'GPSLongitudeRef');
    const lat = parseXmpCoordinateValue(rawLat, rawLatRef, true);
    const lon = parseXmpCoordinateValue(rawLon, rawLonRef, false);
    if (lat === null || lon === null) {
        return null;
    }
    return normalizeExtractedCoords(lat, lon);
}

function extractGpsFromIsoExifPayload(buf, start, end) {
    if (end - start < 8) {
        return null;
    }
    const tiffHeaderOffset = buf.readUInt32BE(start);
    const tiffStart = start + 4 + tiffHeaderOffset;
    if (tiffStart + 8 <= end) {
        const res = extractGpsFromTiff(buf, tiffStart, end);
        if (res) {
            return res;
        }
    }
    return extractGpsFromTiff(buf, start, end);
}

function extractGpsFromIsoIloc(buf, start, end, items, idatPayloadStart) {
    if (start + 8 > end) {
        return null;
    }
    const version = buf[start];
    if (version > 2) {
        return null;
    }
    if (version === 2 && start + 10 > end) {
        return null;
    }
    const offsetSize = (buf[start + 4] >> 4) & 0x0f;
    const lengthSize = buf[start + 4] & 0x0f;
    const baseOffsetSize = (buf[start + 5] >> 4) & 0x0f;
    const indexSize =
        version === 1 || version === 2 ? buf[start + 5] & 0x0f : 0;

    if (
        !ALLOWED_ILOC_FIELD_SIZES.has(offsetSize) ||
        !ALLOWED_ILOC_FIELD_SIZES.has(lengthSize) ||
        !ALLOWED_ILOC_FIELD_SIZES.has(baseOffsetSize) ||
        !ALLOWED_ILOC_FIELD_SIZES.has(indexSize)
    ) {
        return null;
    }

    let pos = start + 6;
    const itemCount =
        version < 2 ? buf.readUInt16BE(pos) : buf.readUInt32BE(pos);
    pos += version < 2 ? 2 : 4;

    const extentEntrySize = indexSize + offsetSize + lengthSize;
    let xmpFallback = null;

    for (let i = 0; i < itemCount && pos < end; i += 1) {
        if (pos + (version < 2 ? 2 : 4) > end) {
            break;
        }
        const itemId =
            version < 2 ? buf.readUInt16BE(pos) : buf.readUInt32BE(pos);
        pos += version < 2 ? 2 : 4;

        let constructionMethod = 0;
        if (version === 1 || version === 2) {
            if (pos + 2 > end) {
                break;
            }
            constructionMethod = buf.readUInt16BE(pos) & 0x0f;
            pos += 2;
        }

        if (pos + 2 > end) {
            break;
        }
        const dataRefIndex = buf.readUInt16BE(pos);
        pos += 2;

        const baseOffset = readUintBE(buf, pos, baseOffsetSize, end);
        if (baseOffset === null) {
            break;
        }
        pos += baseOffsetSize;

        if (pos + 2 > end) {
            break;
        }
        const extentCount = buf.readUInt16BE(pos);
        pos += 2;

        if (
            extentCount > 0 &&
            (extentEntrySize === 0 ||
                extentCount > MAX_ILOC_EXTENTS_PER_ITEM ||
                pos + extentCount * extentEntrySize > end)
        ) {
            break;
        }

        const itemInfo = items.get(itemId) || null;
        const itemExtents = [];
        for (let e = 0; e < extentCount; e += 1) {
            if (indexSize > 0) {
                if (pos + indexSize > end) {
                    return xmpFallback;
                }
                pos += indexSize;
            }
            const extentOffset = readUintBE(buf, pos, offsetSize, end);
            if (extentOffset === null) {
                return xmpFallback;
            }
            pos += offsetSize;

            const extentLength = readUintBE(buf, pos, lengthSize, end);
            if (extentLength === null) {
                return xmpFallback;
            }
            pos += lengthSize;

            if (!itemInfo || dataRefIndex !== 0 || extentLength <= 0) {
                continue;
            }
            const base =
                constructionMethod === 0
                    ? 0
                    : constructionMethod === 1 && idatPayloadStart !== null
                      ? idatPayloadStart
                      : null;
            if (base === null) {
                continue;
            }
            const extStart = base + baseOffset + extentOffset;
            const extEnd = extStart + extentLength;
            if (extStart < 0 || extEnd > buf.length) {
                continue;
            }
            itemExtents.push([extStart, extEnd]);
        }

        if (!itemInfo || itemExtents.length === 0) {
            continue;
        }

        const isExif = itemInfo.itemType === 'Exif';
        const isXmp =
            (itemInfo.itemType === 'mime' &&
                /xmp|rdf\+xml/i.test(itemInfo.contentType)) ||
            itemInfo.itemType === 'XMP ' ||
            itemInfo.itemType === 'xmp ';

        if (!isExif && !isXmp) {
            continue;
        }

        if (itemExtents.length === 1) {
            const [extStart, extEnd] = itemExtents[0];
            if (isExif) {
                const coords = extractGpsFromIsoExifPayload(
                    buf,
                    extStart,
                    extEnd,
                );
                if (coords) {
                    return coords;
                }
            } else if (!xmpFallback) {
                xmpFallback = extractGpsFromXmpText(
                    buf.toString('utf8', extStart, extEnd),
                );
            }
        } else {
            const totalLen = itemExtents.reduce(
                (acc, [s, e]) => acc + (e - s),
                0,
            );
            if (totalLen <= MAX_TIFF_XMP_BYTES) {
                const combined = Buffer.concat(
                    itemExtents.map(([s, e]) => buf.subarray(s, e)),
                );
                if (isExif) {
                    const coords = extractGpsFromIsoExifPayload(
                        combined,
                        0,
                        combined.length,
                    );
                    if (coords) {
                        return coords;
                    }
                } else if (!xmpFallback) {
                    xmpFallback = extractGpsFromXmpText(
                        combined.toString('utf8'),
                    );
                }
            }
        }
    }

    return xmpFallback;
}

function extractGpsFromCr3(buf) {
    let from = 0;
    for (;;) {
        const at = buf.indexOf('CMT4', from, 'latin1');
        if (at < 4) {
            break;
        }
        from = at + 4;
        const boxStart = at - 4;
        const boxSize = buf.readUInt32BE(boxStart);
        const boxEnd = boxStart + boxSize;
        if (boxSize < 16 || boxEnd > buf.length) {
            continue;
        }
        const tiffStart = at + 4;
        const reader = tiffReader(buf, tiffStart, boxEnd);
        if (!reader) {
            continue;
        }
        const ifd0Offset = reader.isBigTiff
            ? reader.u64(tiffStart + 8)
            : reader.u32(tiffStart + 4);
        if (ifd0Offset && ifd0Offset > 0) {
            const coords = extractGpsFromIfd(
                buf,
                tiffStart,
                boxEnd,
                reader,
                ifd0Offset,
            );
            if (coords) {
                return coords;
            }
        }
    }
    return null;
}

function extractGpsFromIsoBmff(buf) {
    if (!isIsoBmff(buf)) {
        return null;
    }
    const cr3Coords = extractGpsFromCr3(buf);
    if (cr3Coords) {
        return cr3Coords;
    }

    let xmpFallback = null;

    const walkMeta = (metaStart, metaEnd) => {
        if (metaStart + 4 > metaEnd) {
            return null;
        }
        let items = new Map();
        let idatPayloadStart = null;
        const ilocBoxes = [];

        let pos = buf.readUInt32BE(metaStart) === 0 ? metaStart + 4 : metaStart;
        while (pos < metaEnd) {
            const box = readIsoBox(buf, pos, metaEnd);
            if (!box) {
                break;
            }
            pos = box.end;

            if (box.type === 'iinf') {
                items = parseIsoIinf(buf, box.payloadStart, box.end);
            } else if (box.type === 'idat') {
                idatPayloadStart = box.payloadStart;
            } else if (box.type === 'iloc') {
                ilocBoxes.push(box);
            } else if (box.type === 'Exif') {
                const coords = extractGpsFromIsoExifPayload(
                    buf,
                    box.payloadStart,
                    box.end,
                );
                if (coords) {
                    return coords;
                }
            } else if (
                !xmpFallback &&
                box.type === 'uuid' &&
                box.end - box.payloadStart > 16 &&
                buf
                    .subarray(box.payloadStart, box.payloadStart + 16)
                    .equals(ADOBE_XMP_UUID)
            ) {
                xmpFallback = extractGpsFromXmpText(
                    buf.toString('utf8', box.payloadStart + 16, box.end),
                );
            }
        }

        for (const iloc of ilocBoxes) {
            const coords = extractGpsFromIsoIloc(
                buf,
                iloc.payloadStart,
                iloc.end,
                items,
                idatPayloadStart,
            );
            if (coords) {
                return coords;
            }
        }
        return null;
    };

    let pos = 0;
    while (pos < buf.length) {
        const box = readIsoBox(buf, pos, buf.length);
        if (!box) {
            break;
        }
        pos = box.end;
        if (box.type === 'meta') {
            const coords = walkMeta(box.payloadStart, box.end);
            if (coords) {
                return coords;
            }
        } else if (box.type === 'Exif') {
            const coords = extractGpsFromIsoExifPayload(
                buf,
                box.payloadStart,
                box.end,
            );
            if (coords) {
                return coords;
            }
        } else if (
            !xmpFallback &&
            box.type === 'uuid' &&
            box.end - box.payloadStart > 16 &&
            buf
                .subarray(box.payloadStart, box.payloadStart + 16)
                .equals(ADOBE_XMP_UUID)
        ) {
            xmpFallback = extractGpsFromXmpText(
                buf.toString('utf8', box.payloadStart + 16, box.end),
            );
        } else if (!xmpFallback && box.type === 'mdat') {
            const open = buf.indexOf('<x:xmpmeta', box.payloadStart, 'latin1');
            if (open >= 0 && open < box.end) {
                const close = buf.indexOf('</x:xmpmeta>', open, 'latin1');
                if (close >= 0 && close < box.end) {
                    xmpFallback = extractGpsFromXmpText(
                        buf.toString('utf8', open, close + 12),
                    );
                }
            }
        }
    }

    return xmpFallback;
}

function extractGpsFromJpeg(buf) {
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
        return null;
    }
    let pos = 2;
    let xmpFallback = null;
    while (pos + 2 <= buf.length) {
        if (buf[pos] !== 0xff) {
            break;
        }
        const marker = buf[pos + 1];
        if (marker === 0xff) {
            pos += 1;
            continue;
        }
        if (marker === 0xda || marker === 0xd9) {
            break;
        }
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
            pos += 2;
            continue;
        }
        if (pos + 4 > buf.length) {
            break;
        }
        const length = buf.readUInt16BE(pos + 2);
        const end = pos + 2 + length;
        if (length < 2 || end > buf.length) {
            break;
        }
        const dataStart = pos + 4;
        if (marker === 0xe1) {
            if (
                end - dataStart >= EXIF_HEADER.length + 8 &&
                buf
                    .subarray(dataStart, dataStart + EXIF_HEADER.length)
                    .equals(EXIF_HEADER)
            ) {
                const coords = extractGpsFromTiff(
                    buf,
                    dataStart + EXIF_HEADER.length,
                    end,
                );
                if (coords) {
                    return coords;
                }
            } else if (
                !xmpFallback &&
                end - dataStart > XMP_HEADER.length &&
                buf
                    .subarray(dataStart, dataStart + XMP_HEADER.length)
                    .equals(XMP_HEADER)
            ) {
                xmpFallback = extractGpsFromXmpText(
                    buf.toString('utf8', dataStart + XMP_HEADER.length, end),
                );
            }
        }
        pos = end;
    }
    return xmpFallback;
}

function extractGpsFromWebp(buf) {
    if (
        buf.length < 12 ||
        buf.toString('latin1', 0, 4) !== 'RIFF' ||
        buf.toString('latin1', 8, 12) !== 'WEBP'
    ) {
        return null;
    }
    let pos = 12;
    let xmpFallback = null;
    while (pos + 8 <= buf.length) {
        const type = buf.toString('latin1', pos, pos + 4);
        const chunkSize = buf.readUInt32LE(pos + 4);
        const dataStart = pos + 8;
        const dataEnd = dataStart + chunkSize;
        if (dataEnd > buf.length) {
            break;
        }
        if (type === 'EXIF') {
            const rawCoords = extractGpsFromTiff(buf, dataStart, dataEnd);
            if (rawCoords) {
                return rawCoords;
            }
            if (
                chunkSize >= EXIF_HEADER.length + 8 &&
                buf
                    .subarray(dataStart, dataStart + EXIF_HEADER.length)
                    .equals(EXIF_HEADER)
            ) {
                const prefixed = extractGpsFromTiff(
                    buf,
                    dataStart + EXIF_HEADER.length,
                    dataEnd,
                );
                if (prefixed) {
                    return prefixed;
                }
            }
        } else if (!xmpFallback && type === 'XMP ') {
            xmpFallback = extractGpsFromXmpText(
                buf.toString('utf8', dataStart, dataEnd),
            );
        }
        pos = dataEnd + (chunkSize & 1);
    }
    return xmpFallback;
}

function extractGpsFromPng(buf) {
    if (buf.length < 20 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
        return null;
    }
    let pos = 8;
    let xmpFallback = null;
    while (pos + 12 <= buf.length) {
        const length = buf.readUInt32BE(pos);
        const type = buf.toString('latin1', pos + 4, pos + 8);
        const dataStart = pos + 8;
        const dataEnd = dataStart + length;
        const chunkEnd = dataEnd + 4;
        if (chunkEnd > buf.length) {
            break;
        }
        if (type === 'eXIf') {
            const tiffStart =
                dataStart + EXIF_HEADER.length <= dataEnd &&
                buf
                    .subarray(dataStart, dataStart + EXIF_HEADER.length)
                    .equals(EXIF_HEADER)
                    ? dataStart + EXIF_HEADER.length
                    : dataStart;
            const coords = extractGpsFromTiff(buf, tiffStart, dataEnd);
            if (coords) {
                return coords;
            }
        } else if (!xmpFallback && type === 'iTXt') {
            const nul1 = buf.indexOf(0, dataStart);
            if (nul1 > dataStart && nul1 + 3 <= dataEnd) {
                const keyword = buf.toString('latin1', dataStart, nul1);
                if (keyword === 'XML:com.adobe.xmp') {
                    const compressionFlag = buf[nul1 + 1];
                    const compressionMethod = buf[nul1 + 2];
                    const nul2 = buf.indexOf(0, nul1 + 3);
                    const nul3 =
                        nul2 >= 0 && nul2 < dataEnd
                            ? buf.indexOf(0, nul2 + 1)
                            : -1;
                    const textStart = nul3 >= 0 ? nul3 + 1 : -1;
                    if (textStart > 0 && textStart < dataEnd) {
                        if (compressionFlag === 0) {
                            xmpFallback = extractGpsFromXmpText(
                                buf.toString('utf8', textStart, dataEnd),
                            );
                        } else if (
                            compressionFlag === 1 &&
                            compressionMethod === 0
                        ) {
                            const inflated = inflatePngPayloadSafe(
                                buf.subarray(textStart, dataEnd),
                            );
                            if (inflated) {
                                xmpFallback = extractGpsFromXmpText(
                                    inflated.toString('utf8'),
                                );
                            }
                        }
                    }
                }
            }
        } else if (!xmpFallback && type === 'tEXt') {
            const nul = buf.indexOf(0, dataStart);
            if (nul > dataStart && nul + 1 < dataEnd) {
                const keyword = buf.toString('latin1', dataStart, nul);
                if (keyword === 'XML:com.adobe.xmp') {
                    xmpFallback = extractGpsFromXmpText(
                        buf.toString('utf8', nul + 1, dataEnd),
                    );
                }
            }
        } else if (!xmpFallback && type === 'zTXt') {
            const nul = buf.indexOf(0, dataStart);
            if (nul > dataStart && nul + 2 <= dataEnd) {
                const keyword = buf.toString('latin1', dataStart, nul);
                const method = buf[nul + 1];
                if (keyword === 'XML:com.adobe.xmp' && method === 0) {
                    const inflated = inflatePngPayloadSafe(
                        buf.subarray(nul + 2, dataEnd),
                    );
                    if (inflated) {
                        xmpFallback = extractGpsFromXmpText(
                            inflated.toString('utf8'),
                        );
                    }
                }
            }
        }
        if (type === 'IEND') {
            break;
        }
        pos = chunkEnd;
    }
    return xmpFallback;
}

/**
 * Безопасный zero-deps парсер GPS-координат (EXIF GPS IFD 0x8825 и XMP)
 * из JPEG, TIFF/BigTIFF/RAW (вкл. CR3 CMT4, RAF, MRW), WebP, PNG, HEIC/HEIF/AVIF.
 * Никогда не бросает исключений; отбрасывает невалидные координаты и Null Island (0, 0).
 * @param {Buffer|Uint8Array} input
 * @returns {{ latitude: number, longitude: number } | null}
 */
export function extractLocation(input) {
    try {
        if (
            !input ||
            !(Buffer.isBuffer(input) || input instanceof Uint8Array)
        ) {
            return null;
        }
        const buf = Buffer.isBuffer(input)
            ? input
            : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
        if (buf.length < 16) {
            return null;
        }

        // 1. PNG (eXIf + XMP iTXt/tEXt/zTXt)
        if (buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
            return extractGpsFromPng(buf);
        }

        // 2. Прямой TIFF / BigTIFF / RAW (DNG, ARW, NEF, CR2, ORF, RW2, PEF, sharp metadata.exif)
        const directTiff = extractGpsFromTiff(buf, 0, buf.length);
        if (directTiff) {
            return directTiff;
        }

        // 3. JPEG (APP1 Exif + APP1 XMP)
        if (buf[0] === 0xff && buf[1] === 0xd8) {
            const jpegCoords = extractGpsFromJpeg(buf);
            if (jpegCoords) {
                return jpegCoords;
            }
        }

        // 4. WebP (RIFF EXIF + XMP)
        const webpCoords = extractGpsFromWebp(buf);
        if (webpCoords) {
            return webpCoords;
        }

        // 5. ISO BMFF (HEIC/HEIF/AVIF meta/iinf/iloc/Exif/XMP + Canon CR3 CMT4)
        const isoCoords = extractGpsFromIsoBmff(buf);
        if (isoCoords) {
            return isoCoords;
        }

        // 6. Fujifilm RAF CFA TIFF
        if (
            buf.length >= 112 &&
            buf.subarray(0, RAF_SIGNATURE.length).equals(RAF_SIGNATURE)
        ) {
            const cfaOffset = buf.readUInt32BE(100);
            const cfaLength = buf.readUInt32BE(104);
            const end =
                cfaLength > 0
                    ? Math.min(buf.length, cfaOffset + cfaLength)
                    : buf.length;
            if (cfaOffset > 0 && cfaOffset + 8 <= end) {
                const rafCoords = extractGpsFromTiff(buf, cfaOffset, end);
                if (rafCoords) {
                    return rafCoords;
                }
            }
        }

        // 7. Minolta MRW (\x00TTW)
        if (
            buf.length >= 16 &&
            buf.subarray(0, MRW_SIGNATURE.length).equals(MRW_SIGNATURE)
        ) {
            const dataOffset = Math.min(buf.length, buf.readUInt32BE(4) + 8);
            let pos = 8;
            while (pos + 8 <= dataOffset) {
                const tag = buf.toString('latin1', pos, pos + 4);
                const len = buf.readUInt32BE(pos + 4);
                const payloadStart = pos + 8;
                const payloadEnd = payloadStart + len;
                if (payloadEnd > dataOffset) {
                    break;
                }
                if (tag === '\x00TTW') {
                    const mrwCoords = extractGpsFromTiff(
                        buf,
                        payloadStart,
                        payloadEnd,
                    );
                    if (mrwCoords) {
                        return mrwCoords;
                    }
                }
                pos = payloadEnd;
            }
        }

        // 8. Fallback: встроенный блок "Exif\0\0" + TIFF (вкл. превью в RAW/MPF)
        let from = 0;
        for (let tries = 0; tries < 8; tries += 1) {
            const at = buf.indexOf(EXIF_HEADER, from);
            if (at < 0) {
                break;
            }
            const tiffStart = at + EXIF_HEADER.length;
            const coords = extractGpsFromTiff(buf, tiffStart, buf.length);
            if (coords) {
                return coords;
            }
            from = tiffStart;
        }

        return null;
    } catch {
        return null;
    }
}
