import { spawn } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
    TRANSIENT_SYSTEM_CODES,
    markPermanentInvalidMedia,
    markPrivacyFailClosed,
} from './jobErrors.js';

const FFPROBE_TIMEOUT_MS = 15 * 1000;
const FFPROBE_MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const COVER_TIMEOUT_MS = 30 * 1000;
const REMUX_TIMEOUT_MIN_MS = 5 * 60 * 1000;
const REMUX_TIMEOUT_MAX_MS = 30 * 60 * 1000;
const DEFAULT_TRANSCODE_TIMEOUT_MS = 30 * 60 * 1000;
const TRANSCODE_TIMEOUT_MAX_MS = 4 * 60 * 60 * 1000;
const PROGRESS_POLL_INTERVAL_MS = 1500;
const KILL_GRACE_MS = 5000;

function readPositiveIntEnv(name, fallback) {
    const raw = Number(process.env[name]);
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

function readNonNegativeIntEnv(name, fallback) {
    const raw = process.env[name];
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        return fallback;
    }
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function readPositiveFloatEnv(name, fallback) {
    const raw = Number(process.env[name]);
    return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

export const MAX_VIDEO_DURATION_SEC = readPositiveIntEnv(
    'MAX_VIDEO_DURATION_SEC',
    3600,
);
export const MAX_VIDEO_DIMENSION = readPositiveIntEnv(
    'MAX_VIDEO_DIMENSION',
    4096,
);
export const MAX_VIDEO_PIXELS = MAX_VIDEO_DIMENSION * 2160;
export const MAX_VIDEO_STREAMS = 10;
export const MAX_VIDEO_FPS = 240;
export const MIN_TMP_FREE_BYTES =
    readPositiveIntEnv('MIN_TMP_FREE_MB', 1024) * 1024 * 1024;
export const VIDEO_TRANSCODE_TIMEOUT_MS = readPositiveIntEnv(
    'VIDEO_TRANSCODE_TIMEOUT_MS',
    DEFAULT_TRANSCODE_TIMEOUT_MS,
);

// По умолчанию 1 поток для безопасной работы на 1 vCPU / 2 GB RAM VPS;
// 0 = auto на многоядерных серверах.
export const VIDEO_FFMPEG_THREADS = readNonNegativeIntEnv(
    'VIDEO_FFMPEG_THREADS',
    1,
);

const ALLOWED_PRESETS = new Set([
    'ultrafast',
    'superfast',
    'veryfast',
    'faster',
    'fast',
    'medium',
]);
const rawPreset = String(process.env.VIDEO_FFMPEG_PRESET || 'veryfast')
    .trim()
    .toLowerCase();
export const VIDEO_FFMPEG_PRESET = ALLOWED_PRESETS.has(rawPreset)
    ? rawPreset
    : 'veryfast';

const rawCrf1080 = readPositiveIntEnv('VIDEO_FFMPEG_CRF_1080', 23);
export const VIDEO_FFMPEG_CRF_1080 = Math.min(Math.max(rawCrf1080, 18), 32);

export const VIDEO_FASTPATH_ENABLED =
    String(process.env.VIDEO_FASTPATH_ENABLED ?? 'true')
        .trim()
        .toLowerCase() !== 'false';
export const VIDEO_FASTPATH_MAX_BITRATE_MBPS = readPositiveFloatEnv(
    'VIDEO_FASTPATH_MAX_BITRATE_MBPS',
    8,
);

const FASTPATH_PROFILES = new Set([
    'constrained baseline',
    'baseline',
    'main',
    'high',
]);

const SUPPORTED_TRANSCODE_SIZES = [1080];

export function parseTargetResolutions() {
    return [...SUPPORTED_TRANSCODE_SIZES];
}

// Строгий allowlist demuxer'ов ffprobe -> канонический demuxer для ffmpeg -f
const FORMAT_TO_DEMUXER = new Map([
    ['mov,mp4,m4a,3gp,3g2,mj2', { demuxer: 'mov', containerFamily: 'isobmff' }],
    ['matroska,webm', { demuxer: 'matroska', containerFamily: 'matroska' }],
]);

const ALLOWED_VIDEO_CODECS = new Set([
    'h264',
    'hevc',
    'vp8',
    'vp9',
    'av1',
    'mpeg4',
    'mjpeg',
]);
const ALLOWED_ATTACHED_PIC_CODECS = new Set(['mjpeg', 'png', 'webp']);
const FFPROBE_FORMAT_WHITELIST = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm';

const ALLOWED_AUDIO_CODECS = new Set([
    'aac',
    'mp3',
    'opus',
    'vorbis',
    'flac',
    'alac',
    'ac3',
    'eac3',
]);

const WEBM_VIDEO_CODECS = new Set(['vp8', 'vp9', 'av1']);
const WEBM_AUDIO_CODECS = new Set(['vorbis', 'opus']);
const THREEGP_VIDEO_CODECS = new Set(['h264', 'mpeg4']);
const THREEGP_AUDIO_CODECS = new Set(['aac']);
const M4V_VIDEO_CODECS = new Set(['h264', 'mpeg4']);
const M4V_AUDIO_CODECS = new Set(['aac', 'alac', 'ac3']);

function isAllowedAudioCodec(codecName) {
    const codec = String(codecName || '')
        .trim()
        .toLowerCase();
    return ALLOWED_AUDIO_CODECS.has(codec) || codec.startsWith('pcm_');
}

/**
 * Подбирает совместимое расширение и muxer при ремуксе оригинала, чтобы
 * контейнер, muxer и MIME-тип никогда не расходились:
 * - Matroska/WebM с не-WebM кодеками (или переименованный в .mp4/.mov/.m4v/.3gp)
 *   нормализуется в .webm (если кодеки WebM-совместимы) или .mkv (-f matroska);
 * - ISOBMFF .3gp/.m4v с несовместимыми кодеками (например HEVC/Opus/AC3 в .3gp)
 *   или ISOBMFF, ошибочно названный .webm/.mkv, нормализуется в .mp4 (-f mp4);
 * - ISOBMFF .mp4 с PCM/ALAC аудио нормализуется в .mov (-f mov).
 */
export function resolveOriginalContainerFormat(meta, origExt = '.mp4') {
    const ext = String(origExt || '.mp4')
        .trim()
        .toLowerCase();
    const videoCodec = String(meta?.videoCodec || '')
        .trim()
        .toLowerCase();
    const audioCodec = String(meta?.audioCodec || '')
        .trim()
        .toLowerCase();
    const hasAudio = Boolean(meta?.hasAudio);

    if (meta?.demuxer === 'matroska') {
        const webmCompatible =
            WEBM_VIDEO_CODECS.has(videoCodec) &&
            (!hasAudio || WEBM_AUDIO_CODECS.has(audioCodec));

        if (ext === '.mkv') {
            return { ext: '.mkv', outputFormat: 'matroska', normalized: false };
        }
        if (ext === '.webm') {
            if (webmCompatible) {
                return { ext: '.webm', outputFormat: null, normalized: false };
            }
            return { ext: '.mkv', outputFormat: 'matroska', normalized: true };
        }
        // Matroska/WebM, загруженный с расширением .mp4/.mov/.m4v/.3gp
        if (webmCompatible) {
            return { ext: '.webm', outputFormat: 'webm', normalized: true };
        }
        return { ext: '.mkv', outputFormat: 'matroska', normalized: true };
    }

    if (meta?.demuxer === 'mov') {
        if (ext === '.webm' || ext === '.mkv') {
            return { ext: '.mp4', outputFormat: 'mp4', normalized: true };
        }
        if (ext === '.3gp') {
            const compatible =
                THREEGP_VIDEO_CODECS.has(videoCodec) &&
                (!hasAudio || THREEGP_AUDIO_CODECS.has(audioCodec));
            if (!compatible) {
                return { ext: '.mp4', outputFormat: 'mp4', normalized: true };
            }
        }
        if (ext === '.m4v') {
            const compatible =
                M4V_VIDEO_CODECS.has(videoCodec) &&
                (!hasAudio || M4V_AUDIO_CODECS.has(audioCodec));
            if (!compatible) {
                return { ext: '.mp4', outputFormat: 'mp4', normalized: true };
            }
        }
        if (
            ext === '.mp4' &&
            hasAudio &&
            (audioCodec.startsWith('pcm_') || audioCodec === 'alac')
        ) {
            return { ext: '.mov', outputFormat: 'mov', normalized: true };
        }
    }

    return { ext, outputFormat: null, normalized: false };
}

// ISO BMFF / QuickTime top-level atom names allowed at offset 4
const ISOBMFF_ATOMS = new Set(['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip']);
const TEXT_ATTACK_PREFIXES = [
    '#extm3u',
    'ffconcat',
    '<?xml',
    '<html',
    '<!doctype',
    '<svg',
    '#!/',
    'http://',
    'https://',
    'rtsp://',
    'file://',
];

/**
 * Синхронная проверка сигнатуры (magic bytes) видеоконтейнера до запуска ffprobe
 * (используется и для Part 1 потоковой multipart-загрузки, и для sniffVideoMagicBytes).
 * @param {Buffer} buf первые >= 12 байт файла
 */
export function validateVideoMagicBuffer(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 12) {
        return { ok: false, reason: 'File is too small to be a valid video' };
    }

    const asciiHead = buf
        .toString('latin1', 0, Math.min(buf.length, 64))
        .trimStart()
        .toLowerCase();
    for (const bad of TEXT_ATTACK_PREFIXES) {
        if (asciiHead.startsWith(bad)) {
            return { ok: false, reason: 'Disallowed text or playlist header' };
        }
    }

    // Matroska / WebM: EBML header 1A 45 DF A3
    if (
        buf[0] === 0x1a &&
        buf[1] === 0x45 &&
        buf[2] === 0xdf &&
        buf[3] === 0xa3
    ) {
        return { ok: true, family: 'matroska', kind: 'matroska' };
    }

    // ISO BMFF (MP4 / MOV / M4V / 3GP): 4-byte BE size + 4-byte atom type
    const boxSize = buf.readUInt32BE(0);
    const atom = buf.toString('ascii', 4, 8);
    if (ISOBMFF_ATOMS.has(atom) && (boxSize === 1 || boxSize >= 8)) {
        return { ok: true, family: 'isobmff', kind: 'isobmff' };
    }

    return { ok: false, reason: 'Unsupported video container signature' };
}

export async function sniffVideoMagicBytes(filePath) {
    const handle = await fs.open(filePath, 'r');
    try {
        const buf = Buffer.alloc(64);
        const { bytesRead } = await handle.read(buf, 0, 64, 0);
        return validateVideoMagicBuffer(buf.subarray(0, bytesRead));
    } finally {
        await handle.close();
    }
}

export function normalizeRotation(rawRotation) {
    const parsed = Number(rawRotation);
    if (!Number.isFinite(parsed)) {
        return 0;
    }
    const mod = ((Math.round(parsed) % 360) + 360) % 360;
    if (mod === 90 || mod === 180 || mod === 270) {
        return mod;
    }
    return 0;
}

export function formatDisplayRotationArg(rotation) {
    return rotation === 270 ? '-90' : String(rotation);
}

/**
 * Извлекает поворот в системе координат Display Matrix (против часовой стрелки, CCW):
 * - side_data_list[].rotation уже в CCW (-90 = 90° CW -> 270);
 * - legacy tags.rotate задаётся ПО часовой стрелке ("90" = 90° CW),
 *   поэтому инвертируем знак через normalizeRotation(-raw) -> 270 -> -display_rotation -90.
 */
export function extractVideoRotation(videoStream) {
    const sideData = Array.isArray(videoStream?.side_data_list)
        ? videoStream.side_data_list
        : [];
    for (const item of sideData) {
        if (item && item.rotation !== undefined && item.rotation !== null) {
            const rot = normalizeRotation(item.rotation);
            if (rot !== 0) {
                return { rotation: rot, source: 'displaymatrix' };
            }
        }
    }

    const tags = videoStream?.tags;
    if (tags && typeof tags === 'object') {
        const rotateKey = Object.keys(tags).find(
            (key) => key.toLowerCase() === 'rotate',
        );
        if (
            rotateKey !== undefined &&
            tags[rotateKey] !== undefined &&
            tags[rotateKey] !== null
        ) {
            const rawTag = Number(tags[rotateKey]);
            const rot = Number.isFinite(rawTag)
                ? normalizeRotation(-rawTag)
                : 0;
            if (rot !== 0) {
                return { rotation: rot, source: 'tag' };
            }
        }
    }

    return { rotation: 0, source: 'none' };
}

function parseAspectRatio(raw) {
    const text = String(raw || '').trim();
    if (!text || text === '0:1' || text === '0/1' || text === 'N/A') {
        return null;
    }
    const sep = text.includes(':') ? ':' : text.includes('/') ? '/' : null;
    if (!sep) {
        return null;
    }
    const [numStr, denStr] = text.split(sep);
    const num = Number(numStr);
    const den = Number(denStr);
    if (
        !Number.isFinite(num) ||
        !Number.isFinite(den) ||
        num <= 0 ||
        den <= 0
    ) {
        return null;
    }
    return { num, den };
}

function parseFrameRate(raw) {
    const text = String(raw || '').trim();
    if (!text || text === '0/0') {
        return 0;
    }
    if (text.includes('/')) {
        const [numStr, denStr] = text.split('/');
        const num = Number(numStr);
        const den = Number(denStr);
        if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
            return num / den;
        }
        return 0;
    }
    const val = Number(text);
    return Number.isFinite(val) ? val : 0;
}

function parsePositiveNumber(raw) {
    const val = Number(raw);
    return Number.isFinite(val) && val > 0 ? val : null;
}

function parseCreationTimeIso(raw) {
    if (raw === undefined || raw === null) {
        return null;
    }
    const text = String(raw).trim();
    if (!text) {
        return null;
    }
    const date = new Date(text);
    if (!Number.isFinite(date.getTime())) {
        return null;
    }
    // Фильтруем фиктивную дату эпохи MP4/QuickTime (1904-01-01) и мусор
    const year = date.getUTCFullYear();
    if (year < 1970 || year > 2100) {
        return null;
    }
    return date.toISOString();
}

export function extractVideoCreationTime(probeData, videoStream = null) {
    const findTagValue = (tags, names) => {
        if (!tags || typeof tags !== 'object') {
            return null;
        }
        const entries = Object.entries(tags);
        for (const name of names) {
            const hit = entries.find(([k]) => k.toLowerCase() === name);
            if (hit) {
                const iso = parseCreationTimeIso(hit[1]);
                if (iso) {
                    return iso;
                }
            }
        }
        return null;
    };

    const tagNames = ['creation_time', 'com.apple.quicktime.creationdate'];
    const fromFormat = findTagValue(probeData?.format?.tags, tagNames);
    if (fromFormat) {
        return fromFormat;
    }
    const fromVideo = findTagValue(videoStream?.tags, tagNames);
    if (fromVideo) {
        return fromVideo;
    }
    const streams = Array.isArray(probeData?.streams) ? probeData.streams : [];
    for (const stream of streams) {
        const fromStream = findTagValue(stream?.tags, tagNames);
        if (fromStream) {
            return fromStream;
        }
    }
    return null;
}

function isHdrOrHighBitDepth({ pixFmt, colorTransfer, colorPrimaries }) {
    if (
        pixFmt &&
        /(?:10le|10be|12le|12be|14le|14be|16le|16be|p010|p016)/i.test(pixFmt)
    ) {
        return true;
    }
    if (
        colorTransfer &&
        ['smpte2084', 'arib-std-b67', 'bt2020-10', 'bt2020-12'].includes(
            colorTransfer,
        )
    ) {
        return true;
    }
    if (colorPrimaries === 'bt2020') {
        return true;
    }
    return false;
}

const LOCATION_TAG_RE =
    /(?:gps|location|iso6709|©xyz|xyz|latitude|longitude|altitude|loci|gpmf|gpmd|rtmd|camm|geo|coord)/i;
const LOCATION_VALUE_RE =
    /\b(?:gpmf|gpmd|rtmd|camm|gps)\b|com\.apple\.quicktime\.location|exif:gps/i;
// Покрывает ISO 6709 с 1-2 знаками широты и 1-3 знаками долготы (вкл. Лондон +51.5074-0.1278/,
// Париж +48.8566+2.3522/, Сингапур +1.3521+103.8198/), целочисленные градусы +55+037/ и DMS,
// без ложных срабатываний на ISO-даты 2025-12-27T10:20:30+03:00.
const ISO6709_VALUE_RE =
    /(?:^|[^0-9T:])(?:[+-](?:[0-8]?\d\.\d+|90\.0+)[+-](?:1[0-7]\d|0?\d{1,2}|180)\.\d+|[+-]\d{1,2}[+-]\d{1,3}\/|[+-]\d{4,6}(?:\.\d+)?[+-]\d{4,7}(?:\.\d+)?)/;

const ISO6709_DECIMAL_RE =
    /^([+-])(\d{1,2}(?:\.\d+)?)([+-])(\d{1,3}(?:\.\d+)?)(?:[+-]\d+(?:\.\d+)?)?(?:CRS[^/]*)?\/?$/i;
const ISO6709_DM_RE =
    /^([+-])(\d{2})(\d{2}(?:\.\d+)?)([+-])(\d{3})(\d{2}(?:\.\d+)?)(?:[+-]\d+(?:\.\d+)?)?(?:CRS[^/]*)?\/?$/i;
const ISO6709_DMS_RE =
    /^([+-])(\d{2})(\d{2})(\d{2}(?:\.\d+)?)([+-])(\d{3})(\d{2})(\d{2}(?:\.\d+)?)(?:[+-]\d+(?:\.\d+)?)?(?:CRS[^/]*)?\/?$/i;

function normalizeVideoCoordinates(rawLat, rawLon) {
    const lat = Number(rawLat);
    const lon = Number(rawLon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        return null;
    }
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
        return null;
    }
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

/**
 * Разбирает строку ISO 6709 (decimal degrees, DDMM, DDMMSS, с опциональной высотой и /).
 * Отбрасывает невалидные координаты и Null Island (0, 0).
 */
export function parseIso6709Location(raw) {
    if (raw === undefined || raw === null) {
        return null;
    }
    const text = String(raw).trim();
    if (!text || text.length < 5 || text.length > 128) {
        return null;
    }

    let match = text.match(ISO6709_DMS_RE);
    if (match) {
        const latSign = match[1] === '-' ? -1 : 1;
        const latDeg = Number(match[2]);
        const latMin = Number(match[3]);
        const latSec = Number(match[4]);
        const lonSign = match[5] === '-' ? -1 : 1;
        const lonDeg = Number(match[6]);
        const lonMin = Number(match[7]);
        const lonSec = Number(match[8]);
        if (latMin >= 60 || latSec >= 60 || lonMin >= 60 || lonSec >= 60) {
            return null;
        }
        return normalizeVideoCoordinates(
            latSign * (latDeg + latMin / 60 + latSec / 3600),
            lonSign * (lonDeg + lonMin / 60 + lonSec / 3600),
        );
    }

    match = text.match(ISO6709_DM_RE);
    if (match) {
        const latSign = match[1] === '-' ? -1 : 1;
        const latDeg = Number(match[2]);
        const latMin = Number(match[3]);
        const lonSign = match[4] === '-' ? -1 : 1;
        const lonDeg = Number(match[5]);
        const lonMin = Number(match[6]);
        if (latMin >= 60 || lonMin >= 60) {
            return null;
        }
        return normalizeVideoCoordinates(
            latSign * (latDeg + latMin / 60),
            lonSign * (lonDeg + lonMin / 60),
        );
    }

    match = text.match(ISO6709_DECIMAL_RE);
    if (match) {
        const latSign = match[1] === '-' ? -1 : 1;
        const latDeg = Number(match[2]);
        const lonSign = match[3] === '-' ? -1 : 1;
        const lonDeg = Number(match[4]);
        return normalizeVideoCoordinates(latSign * latDeg, lonSign * lonDeg);
    }

    return null;
}

const VIDEO_LOCATION_PRIORITY_KEYS = [
    'com.apple.quicktime.location.iso6709',
    'location',
    'location-eng',
    '©xyz',
    '\xa9xyz',
    'xyz',
];

/**
 * Извлекает GPS-координаты видео из результата ffprobe (format.tags и streams[].tags).
 * Возвращает `{ latitude, longitude }` или `null`.
 */
export function extractVideoLocation(probeData) {
    if (!probeData || typeof probeData !== 'object') {
        return null;
    }

    const extractFromTags = (tags) => {
        if (!tags || typeof tags !== 'object') {
            return null;
        }
        const entries = Object.entries(tags);
        for (const wanted of VIDEO_LOCATION_PRIORITY_KEYS) {
            const hit = entries.find(([k]) => k.toLowerCase() === wanted);
            if (hit) {
                const parsed = parseIso6709Location(hit[1]);
                if (parsed) {
                    return parsed;
                }
            }
        }
        for (const [k, v] of entries) {
            const lower = k.toLowerCase();
            if (
                /^location(?:-[a-z]{2,3})?$/.test(lower) ||
                lower.includes('iso6709') ||
                lower.includes('xyz')
            ) {
                const parsed = parseIso6709Location(v);
                if (parsed) {
                    return parsed;
                }
            }
        }
        return null;
    };

    const fromFormat = extractFromTags(probeData?.format?.tags);
    if (fromFormat) {
        return fromFormat;
    }

    const streams = Array.isArray(probeData?.streams) ? probeData.streams : [];
    for (const stream of streams) {
        const fromStream = extractFromTags(stream?.tags);
        if (fromStream) {
            return fromStream;
        }
    }

    return null;
}

/**
 * Ищет любые GPS/гео-теги (по ключу и ISO 6709 значениям) в format.tags и
 * streams[].tags, а также любые не-видео/не-аудио потоки (data, attachment,
 * subtitle, attached_pic — встроенная JPEG-обложка может содержать EXIF GPS!)
 * и вторичные AV-потоки.
 */
export function findLocationMetadata(probeData) {
    const locationKeys = [];
    const formatTags = probeData?.format?.tags || {};
    for (const [key, value] of Object.entries(formatTags)) {
        const valStr = String(value ?? '');
        if (
            LOCATION_TAG_RE.test(key) ||
            ISO6709_VALUE_RE.test(valStr) ||
            LOCATION_VALUE_RE.test(valStr)
        ) {
            locationKeys.push(`format.${key}`);
        }
    }

    const streams = Array.isArray(probeData?.streams) ? probeData.streams : [];
    let dataStreamCount = 0;
    let attachmentStreamCount = 0;
    let subtitleStreamCount = 0;
    let attachedPicCount = 0;
    let videoStreamCount = 0;
    let audioStreamCount = 0;
    let nonAvStreamCount = 0;
    for (let i = 0; i < streams.length; i += 1) {
        const stream = streams[i];
        const codecType = String(stream?.codec_type || '').toLowerCase();
        const isAttachedPic =
            codecType === 'video' &&
            Number(stream?.disposition?.attached_pic || 0) === 1;
        if (isAttachedPic) {
            attachedPicCount += 1;
            nonAvStreamCount += 1;
        } else if (codecType === 'video') {
            videoStreamCount += 1;
        } else if (codecType === 'audio') {
            audioStreamCount += 1;
        } else {
            if (codecType === 'data') {
                dataStreamCount += 1;
            } else if (codecType === 'attachment') {
                attachmentStreamCount += 1;
            } else if (codecType === 'subtitle') {
                subtitleStreamCount += 1;
            }
            nonAvStreamCount += 1;
        }
        const tags = stream?.tags || {};
        for (const [key, value] of Object.entries(tags)) {
            const valStr = String(value ?? '');
            if (
                LOCATION_TAG_RE.test(key) ||
                ISO6709_VALUE_RE.test(valStr) ||
                LOCATION_VALUE_RE.test(valStr)
            ) {
                locationKeys.push(`stream[${i}].${key}`);
            }
        }
    }

    const extraAvStreamCount =
        Math.max(0, videoStreamCount - 1) + Math.max(0, audioStreamCount - 1);

    return {
        locationKeys,
        dataStreamCount,
        attachmentStreamCount,
        subtitleStreamCount,
        attachedPicCount,
        extraAvStreamCount,
        hasExtraStreams: extraAvStreamCount > 0 || attachedPicCount > 0,
        nonAvStreamCount,
        hasLocation: locationKeys.length > 0 || nonAvStreamCount > 0,
    };
}

// --- Быстрый fail-closed парсер атомов ISO BMFF (MP4/MOV) без чтения mdat ---

const MP4_MAX_DEPTH = 8;
const MP4_MAX_BOXES = 4096;
const MP4_MAX_META_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MP4_MAX_PADDING_BOX_BYTES = 64 * 1024;
const MP4_MAX_MINF_HDLR_BYTES = 256;
const MP4_MINF_ALLOWED_HDLR_SUBTYPES = new Set(['url ', 'alis', 'rsrc']);
const MP4_IPOD_UUID = Buffer.from('6b6840f25f244fc5ba39a51bcf0323f3', 'hex');
const MP4_IPOD_UUID_ENTRIES = new Set(['avc1', 'avc3']);
const MP4_WAVE_TERMINATOR_TYPE = '\x00\x00\x00\x00';
const MP4_PADDING_BOX_TYPES = new Set(['free', 'skip', 'wide']);
const MP4_FORBIDDEN_BOX_TYPES = new Set([
    'uuid',
    '\xa9xyz',
    'loci',
    'xyz ',
    'gps ',
    'GPS ',
    'gpmf',
    'gpmd',
    'XMP_',
    'xmp ',
    'mebx',
    'rtmd',
    'camm',
]);
const MP4_LOCATION_PAYLOAD_RE =
    /(?:gps|location|iso6709|latitude|longitude|altitude|loci|com\.apple\.quicktime\.location|exif:gps|gpmf|gpmd|\xa9xyz)/i;

const MP4_TOP_SAFE_LEAVES = new Set(['ftyp', 'mdat', 'styp', 'sidx', 'pdin']);
const MP4_MOOV_SAFE_LEAVES = new Set(['mvhd', 'iods', 'prft']);
const MP4_MVEX_SAFE_LEAVES = new Set(['mehd', 'trex', 'leva']);
const MP4_MFRA_SAFE_LEAVES = new Set(['tfra', 'mfro']);
const MP4_TRAK_SAFE_LEAVES = new Set(['tkhd', 'tref', 'tapt', 'load', 'imap']);
const MP4_EDTS_SAFE_LEAVES = new Set(['elst']);
const MP4_MDIA_SAFE_LEAVES = new Set(['mdhd']);
const MP4_MINF_SAFE_LEAVES = new Set(['vmhd', 'smhd']);
const MP4_STBL_SAFE_LEAVES = new Set([
    'stts',
    'ctts',
    'stsc',
    'stsz',
    'stz2',
    'stco',
    'co64',
    'stss',
    'stsh',
    'padb',
    'stdp',
    'sdtp',
    'sbgp',
    'sgpd',
    'subs',
    'saiz',
    'saio',
]);
const MP4_STSD_VIDEO_ENTRIES = new Set([
    'avc1',
    'avc2',
    'avc3',
    'avc4',
    'hvc1',
    'hev1',
    'vp08',
    'vp09',
    'av01',
    'mp4v',
    'jpeg',
    'mjpa',
    'mjpb',
]);
const MP4_STSD_AUDIO_ENTRIES = new Set([
    'mp4a',
    'ac-3',
    'ec-3',
    'Opus',
    'fLaC',
    'alac',
    'lpcm',
    'sowt',
    'twos',
    'in24',
    'in32',
    'fl32',
    'fl64',
    '.mp3',
    'raw ',
    'ulaw',
    'alaw',
]);
const MP4_STSD_SAFE_CHILD_BOXES = new Set([
    'avcC',
    'hvcC',
    'vpcC',
    'av1C',
    'esds',
    'colr',
    'pasp',
    'btrt',
    'fiel',
    'clap',
    'gama',
    'chan',
    'wave',
    'dac3',
    'dec3',
    'dOps',
    'alac',
    'dfLa',
    'glbl',
    'frma',
    'schm',
    'bitr',
    'm4ds',
    'mdcv',
    'clli',
    'dvcC',
    'dvvC',
    'hvcE',
    'st3d',
    'sv3d',
    'smDm',
    'CoLL',
    'chnl',
    'pcmC',
    'enda',
    'mp4a',
    'avcE',
    'free',
    'skip',
    'wide',
]);
const MP4_TRAF_SAFE_LEAVES = new Set([
    'tfhd',
    'tfdt',
    'trun',
    'sdtp',
    'sgpd',
    'sbgp',
]);

async function readBoxHeaderAt(handle, offset, endOffset) {
    if (offset + 8 > endOffset) {
        return null;
    }
    const hdr = Buffer.alloc(16);
    const toRead = Math.min(16, endOffset - offset);
    const { bytesRead } = await handle.read(hdr, 0, toRead, offset);
    if (bytesRead < 8) {
        return null;
    }
    const size32 = hdr.readUInt32BE(0);
    const type = hdr.toString('latin1', 4, 8);
    let headerSize = 8;
    let boxSize = size32;

    if (size32 === 1) {
        if (bytesRead < 16) {
            return null;
        }
        const size64 = hdr.readBigUInt64BE(8);
        if (size64 > BigInt(Number.MAX_SAFE_INTEGER)) {
            return null;
        }
        headerSize = 16;
        boxSize = Number(size64);
    } else if (size32 === 0) {
        boxSize = endOffset - offset;
    }

    if (boxSize < headerSize || offset + boxSize > endOffset) {
        return null;
    }
    return {
        type,
        offset,
        headerSize,
        boxSize,
        payloadStart: offset + headerSize,
        payloadSize: boxSize - headerSize,
        end: offset + boxSize,
    };
}

async function readExactBytes(handle, length, position) {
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
            return null;
        }
        totalRead += bytesRead;
    }
    return buf;
}

function isAllZeroBytes(buf) {
    for (let i = 0; i < buf.length; i += 1) {
        if (buf[i] !== 0) {
            return false;
        }
    }
    return true;
}

async function inspectZeroOnlyPaddingBox(handle, box) {
    if (box.payloadSize > MP4_MAX_PADDING_BOX_BYTES) {
        return {
            safeToSkipRemux: false,
            reason: `Oversized padding box "${box.type}" (${box.payloadSize} bytes)`,
        };
    }
    if (box.payloadSize === 0) {
        return { safeToSkipRemux: true, reason: 'clean' };
    }
    const payload = await readExactBytes(
        handle,
        box.payloadSize,
        box.payloadStart,
    );
    if (!payload) {
        return {
            safeToSkipRemux: false,
            reason: `Truncated padding box "${box.type}"`,
        };
    }
    if (!isAllZeroBytes(payload)) {
        return {
            safeToSkipRemux: false,
            reason: `Non-zero payload inside padding box "${box.type}"`,
        };
    }
    return { safeToSkipRemux: true, reason: 'clean' };
}

function hasLocationTextInBuffer(buf) {
    const latin1 = buf.toString('latin1');
    if (MP4_LOCATION_PAYLOAD_RE.test(latin1) || ISO6709_VALUE_RE.test(latin1)) {
        return true;
    }
    // Покрывает UTF-16BE и UTF-16LE строки без декодирования произвольных кодовых страниц
    const nulStripped = latin1.replace(/\0/g, '');
    if (
        nulStripped !== latin1 &&
        (MP4_LOCATION_PAYLOAD_RE.test(nulStripped) ||
            ISO6709_VALUE_RE.test(nulStripped))
    ) {
        return true;
    }
    return false;
}

function parseChildBoxesInBuffer(buf, startOffset) {
    const boxes = [];
    let pos = startOffset;
    while (pos < buf.length) {
        if (pos + 8 > buf.length) {
            return null;
        }
        const size32 = buf.readUInt32BE(pos);
        const type = buf.toString('latin1', pos + 4, pos + 8);
        let headerSize = 8;
        let boxSize = size32;
        if (size32 === 1) {
            if (pos + 16 > buf.length) {
                return null;
            }
            const size64 = buf.readBigUInt64BE(pos + 8);
            if (size64 > BigInt(Number.MAX_SAFE_INTEGER)) {
                return null;
            }
            headerSize = 16;
            boxSize = Number(size64);
        } else if (size32 === 0) {
            boxSize = buf.length - pos;
        }
        if (boxSize < headerSize || pos + boxSize > buf.length) {
            return null;
        }
        boxes.push({
            type,
            boxSize,
            payload: buf.subarray(pos + headerSize, pos + boxSize),
        });
        pos += boxSize;
    }
    return pos === buf.length ? boxes : null;
}

/**
 * Строгий fail-closed разбор атомов udta / meta / ilst:
 * допускаются только пустые блоки, нулевые free/skip/wide,
 * hdlr('mdir') и стандартный тег энкодера ©too без GPS/ISO6709;
 * любые остальные теги (©cmt, ©xyz, keys, uuid, XMP и др.) требуют ремукса.
 */
function inspectMetadataBuffer(boxType, buf, depth = 0) {
    if (depth > MP4_MAX_DEPTH) {
        return {
            safeToSkipRemux: false,
            reason: 'Metadata nesting exceeds safety limit',
        };
    }
    if (hasLocationTextInBuffer(buf)) {
        return {
            safeToSkipRemux: false,
            reason: `Location signature found inside ${boxType} atom`,
        };
    }
    if (buf.length === 0) {
        return { safeToSkipRemux: true, reason: 'clean' };
    }

    let children = null;
    if (boxType === 'meta') {
        // ISO BMFF FullBox meta имеет 4 байта version+flags; QuickTime meta — без них
        if (buf.length >= 4 && buf.readUInt32BE(0) === 0) {
            children = parseChildBoxesInBuffer(buf, 4);
        }
        if (!children) {
            children = parseChildBoxesInBuffer(buf, 0);
        }
        if (!children) {
            return {
                safeToSkipRemux: false,
                reason: 'Unparseable meta atom structure',
            };
        }
    } else if (boxType === 'udta') {
        children = parseChildBoxesInBuffer(buf, 0);
        if (
            !children &&
            buf.length >= 4 &&
            buf.readUInt32BE(buf.length - 4) === 0
        ) {
            children = parseChildBoxesInBuffer(
                buf.subarray(0, buf.length - 4),
                0,
            );
        }
        if (!children) {
            return {
                safeToSkipRemux: false,
                reason: 'Unparseable udta atom structure',
            };
        }
    } else if (boxType === 'ilst') {
        children = parseChildBoxesInBuffer(buf, 0);
        if (!children) {
            return {
                safeToSkipRemux: false,
                reason: 'Unparseable ilst atom structure',
            };
        }
    } else {
        return {
            safeToSkipRemux: false,
            reason: `Unexpected metadata box "${boxType}"`,
        };
    }

    for (const child of children) {
        if (MP4_FORBIDDEN_BOX_TYPES.has(child.type)) {
            return {
                safeToSkipRemux: false,
                reason: `Forbidden atom "${child.type}" inside ${boxType}`,
            };
        }
        if (MP4_PADDING_BOX_TYPES.has(child.type)) {
            if (
                child.payload.length > MP4_MAX_PADDING_BOX_BYTES ||
                !isAllZeroBytes(child.payload)
            ) {
                return {
                    safeToSkipRemux: false,
                    reason: `Non-zero or oversized padding "${child.type}" inside ${boxType}`,
                };
            }
            continue;
        }
        if (boxType === 'udta') {
            if (child.type === 'meta') {
                const nested = inspectMetadataBuffer(
                    'meta',
                    child.payload,
                    depth + 1,
                );
                if (!nested.safeToSkipRemux) {
                    return nested;
                }
                continue;
            }
            return {
                safeToSkipRemux: false,
                reason: `Non-trivial udta child atom "${child.type}" requires remux`,
            };
        }
        if (boxType === 'meta') {
            if (child.type === 'hdlr') {
                if (child.payload.length < 12) {
                    return {
                        safeToSkipRemux: false,
                        reason: 'Truncated meta hdlr atom',
                    };
                }
                const handler = child.payload.toString('latin1', 8, 12);
                if (handler !== 'mdir') {
                    return {
                        safeToSkipRemux: false,
                        reason: `Metadata handler "${handler}" requires remux`,
                    };
                }
                continue;
            }
            if (child.type === 'ilst') {
                const nested = inspectMetadataBuffer(
                    'ilst',
                    child.payload,
                    depth + 1,
                );
                if (!nested.safeToSkipRemux) {
                    return nested;
                }
                continue;
            }
            return {
                safeToSkipRemux: false,
                reason: `Non-trivial meta child atom "${child.type}" requires remux`,
            };
        }
        if (boxType === 'ilst') {
            // Допускаем только безопасный тег энкодера ©too без GPS/ISO6709
            if (child.type === '\xa9too') {
                const dataChildren = parseChildBoxesInBuffer(child.payload, 0);
                if (
                    !dataChildren ||
                    dataChildren.length === 0 ||
                    dataChildren.some(
                        (d) =>
                            d.type !== 'data' ||
                            hasLocationTextInBuffer(d.payload),
                    )
                ) {
                    return {
                        safeToSkipRemux: false,
                        reason: 'Unexpected or dirty ©too atom inside ilst',
                    };
                }
                continue;
            }
            return {
                safeToSkipRemux: false,
                reason: `Metadata tag "${child.type}" inside ilst requires remux`,
            };
        }
    }

    return { safeToSkipRemux: true, reason: 'clean' };
}

function inspectStsdChildBoxes(buf, startOffset, depth = 0, ctx = {}) {
    if (depth > 4) {
        return {
            safeToSkipRemux: false,
            reason: 'stsd child nesting limit exceeded',
        };
    }
    if (startOffset >= buf.length) {
        return { safeToSkipRemux: true, reason: 'clean' };
    }
    const children = parseChildBoxesInBuffer(buf, startOffset);
    if (!children) {
        return {
            safeToSkipRemux: false,
            reason: 'Unparseable child boxes inside stsd sample entry',
        };
    }
    const entryType = ctx.entryType || '';
    const inWave = Boolean(ctx.inWave);
    for (let i = 0; i < children.length; i += 1) {
        const child = children[i];
        // Обязательный 8-байтный нулевой терминатор QuickTime внутри wave (mp4a/alac/PCM)
        if (
            inWave &&
            MP4_STSD_AUDIO_ENTRIES.has(entryType) &&
            i === children.length - 1 &&
            child.boxSize === 8 &&
            child.type === MP4_WAVE_TERMINATOR_TYPE &&
            child.payload.length === 0
        ) {
            continue;
        }
        // Точный 28-байтный Apple iPod compatibility uuid внутри avc1/avc3 (.m4v):
        // 16-байтный UUID 6b6840f2-5f24-4fc5-ba39-a51bcf0323f3 + 4 нулевых байта.
        if (
            child.type === 'uuid' &&
            !inWave &&
            MP4_IPOD_UUID_ENTRIES.has(entryType) &&
            child.boxSize === 28 &&
            child.payload.length === 20 &&
            child.payload.subarray(0, 16).equals(MP4_IPOD_UUID) &&
            isAllZeroBytes(child.payload.subarray(16))
        ) {
            continue;
        }
        if (
            MP4_FORBIDDEN_BOX_TYPES.has(child.type) ||
            child.type === 'meta' ||
            child.type === 'udta'
        ) {
            return {
                safeToSkipRemux: false,
                reason: `Forbidden atom "${child.type}" inside stsd`,
            };
        }
        if (MP4_PADDING_BOX_TYPES.has(child.type)) {
            if (
                child.payload.length > MP4_MAX_PADDING_BOX_BYTES ||
                !isAllZeroBytes(child.payload)
            ) {
                return {
                    safeToSkipRemux: false,
                    reason: `Non-zero padding "${child.type}" inside stsd`,
                };
            }
            continue;
        }
        if (!MP4_STSD_SAFE_CHILD_BOXES.has(child.type)) {
            return {
                safeToSkipRemux: false,
                reason: `Unknown stsd child box "${child.type}" requires remux`,
            };
        }
        if (child.type === 'wave') {
            const sub = inspectStsdChildBoxes(child.payload, 0, depth + 1, {
                entryType,
                inWave: true,
            });
            if (!sub.safeToSkipRemux) {
                return sub;
            }
        }
    }
    return { safeToSkipRemux: true, reason: 'clean' };
}

async function inspectStsdBox(handle, box) {
    // Синтетический пустой stsd из модульных тестов безопасен
    if (box.payloadSize === 0) {
        return { safeToSkipRemux: true, reason: 'clean' };
    }
    if (box.payloadSize < 8 || box.payloadSize > MP4_MAX_META_PAYLOAD_BYTES) {
        return {
            safeToSkipRemux: false,
            reason: `Invalid stsd box size (${box.payloadSize} bytes)`,
        };
    }
    const stsdBuf = await readExactBytes(
        handle,
        box.payloadSize,
        box.payloadStart,
    );
    if (!stsdBuf) {
        return { safeToSkipRemux: false, reason: 'Truncated stsd box' };
    }
    if (hasLocationTextInBuffer(stsdBuf)) {
        return {
            safeToSkipRemux: false,
            reason: 'Location signature found inside stsd box',
        };
    }
    const entryCount = stsdBuf.readUInt32BE(4);
    if (entryCount < 1 || entryCount > 64) {
        return {
            safeToSkipRemux: false,
            reason: `Invalid stsd entry count (${entryCount})`,
        };
    }
    let pos = 8;
    for (let i = 0; i < entryCount; i += 1) {
        if (pos + 8 > stsdBuf.length) {
            return { safeToSkipRemux: false, reason: 'Malformed stsd entry' };
        }
        const entrySize = stsdBuf.readUInt32BE(pos);
        const entryType = stsdBuf.toString('latin1', pos + 4, pos + 8);
        if (entrySize < 16 || pos + entrySize > stsdBuf.length) {
            return {
                safeToSkipRemux: false,
                reason: 'Malformed stsd entry size',
            };
        }
        const entryBuf = stsdBuf.subarray(pos, pos + entrySize);
        if (MP4_STSD_VIDEO_ENTRIES.has(entryType)) {
            if (entryBuf.length < 86) {
                return {
                    safeToSkipRemux: false,
                    reason: `Truncated video stsd entry "${entryType}"`,
                };
            }
            const childRes = inspectStsdChildBoxes(entryBuf, 86, 0, {
                entryType,
                inWave: false,
            });
            if (!childRes.safeToSkipRemux) {
                return childRes;
            }
        } else if (MP4_STSD_AUDIO_ENTRIES.has(entryType)) {
            if (entryBuf.length < 36) {
                return {
                    safeToSkipRemux: false,
                    reason: `Truncated audio stsd entry "${entryType}"`,
                };
            }
            const audioVersion = entryBuf.readUInt16BE(16);
            const childOffset =
                audioVersion === 2 ? 72 : audioVersion === 1 ? 52 : 36;
            if (entryBuf.length < childOffset) {
                return {
                    safeToSkipRemux: false,
                    reason: `Truncated audio v${audioVersion} stsd entry "${entryType}"`,
                };
            }
            const childRes = inspectStsdChildBoxes(entryBuf, childOffset, 0, {
                entryType,
                inWave: false,
            });
            if (!childRes.safeToSkipRemux) {
                return childRes;
            }
        } else {
            return {
                safeToSkipRemux: false,
                reason: `Non-AV or unknown stsd sample entry "${entryType}"`,
            };
        }
        pos += entrySize;
    }
    if (pos !== stsdBuf.length) {
        return {
            safeToSkipRemux: false,
            reason: 'Trailing unparsed bytes in stsd box',
        };
    }
    return { safeToSkipRemux: true, reason: 'clean' };
}

/**
 * Быстрый (<5 мс) fail-closed инспектор ISO BMFF (MP4/MOV) атомов:
 * пропускает mdat через seek без чтения гигабайт видеопотока и рекурсивно
 * проверяет moov/trak/edts/mdia/minf/dinf/dref/stbl/moof/traf/udta/meta/free
 * на отсутствие GPS, ISO6709, uuid, XMP, не-AV треков и внешних ссылок dref.
 */
export async function inspectMp4LocationBoxes(filePath) {
    let handle = null;
    try {
        handle = await fs.open(filePath, 'r');
        const stat = await handle.stat();
        const fileSize = stat.size;
        if (fileSize < 16) {
            return { safeToSkipRemux: false, reason: 'File too small' };
        }

        const state = { boxesVisited: 0, sawMoov: false };

        const walkContainer = async (parentType, start, end, depth) => {
            if (depth > MP4_MAX_DEPTH) {
                return {
                    safeToSkipRemux: false,
                    reason: 'Box nesting depth exceeded',
                };
            }

            let offset = start;
            while (offset < end) {
                state.boxesVisited += 1;
                if (state.boxesVisited > MP4_MAX_BOXES) {
                    return {
                        safeToSkipRemux: false,
                        reason: 'Box count limit exceeded',
                    };
                }

                const box = await readBoxHeaderAt(handle, offset, end);
                if (!box) {
                    return {
                        safeToSkipRemux: false,
                        reason: `Malformed box inside ${parentType}`,
                    };
                }

                if (MP4_FORBIDDEN_BOX_TYPES.has(box.type)) {
                    return {
                        safeToSkipRemux: false,
                        reason: `Contains forbidden/location box "${box.type}"`,
                    };
                }

                if (MP4_PADDING_BOX_TYPES.has(box.type)) {
                    const padRes = await inspectZeroOnlyPaddingBox(handle, box);
                    if (!padRes.safeToSkipRemux) {
                        return padRes;
                    }
                    offset = box.end;
                    continue;
                }

                if (box.type === 'udta' || box.type === 'meta') {
                    if (box.payloadSize > MP4_MAX_META_PAYLOAD_BYTES) {
                        return {
                            safeToSkipRemux: false,
                            reason: `Oversized ${box.type} atom (${box.payloadSize} bytes)`,
                        };
                    }
                    const payload =
                        box.payloadSize > 0
                            ? await readExactBytes(
                                  handle,
                                  box.payloadSize,
                                  box.payloadStart,
                              )
                            : Buffer.alloc(0);
                    if (!payload) {
                        return {
                            safeToSkipRemux: false,
                            reason: `Truncated ${box.type} atom`,
                        };
                    }
                    const metaRes = inspectMetadataBuffer(
                        box.type,
                        payload,
                        depth + 1,
                    );
                    if (!metaRes.safeToSkipRemux) {
                        return metaRes;
                    }
                    offset = box.end;
                    continue;
                }

                if (parentType === 'root') {
                    if (box.type === 'moov') {
                        state.sawMoov = true;
                        const sub = await walkContainer(
                            'moov',
                            box.payloadStart,
                            box.end,
                            depth + 1,
                        );
                        if (!sub.safeToSkipRemux) {
                            return sub;
                        }
                    } else if (box.type === 'moof') {
                        const sub = await walkContainer(
                            'moof',
                            box.payloadStart,
                            box.end,
                            depth + 1,
                        );
                        if (!sub.safeToSkipRemux) {
                            return sub;
                        }
                    } else if (box.type === 'mfra') {
                        const sub = await walkContainer(
                            'mfra',
                            box.payloadStart,
                            box.end,
                            depth + 1,
                        );
                        if (!sub.safeToSkipRemux) {
                            return sub;
                        }
                    } else if (!MP4_TOP_SAFE_LEAVES.has(box.type)) {
                        return {
                            safeToSkipRemux: false,
                            reason: `Unknown top-level box "${box.type}"`,
                        };
                    }
                } else if (parentType === 'moov') {
                    if (box.type === 'trak') {
                        const sub = await walkContainer(
                            'trak',
                            box.payloadStart,
                            box.end,
                            depth + 1,
                        );
                        if (!sub.safeToSkipRemux) {
                            return sub;
                        }
                    } else if (box.type === 'mvex') {
                        const sub = await walkContainer(
                            'mvex',
                            box.payloadStart,
                            box.end,
                            depth + 1,
                        );
                        if (!sub.safeToSkipRemux) {
                            return sub;
                        }
                    } else if (!MP4_MOOV_SAFE_LEAVES.has(box.type)) {
                        return {
                            safeToSkipRemux: false,
                            reason: `Unknown moov box "${box.type}"`,
                        };
                    }
                } else if (parentType === 'mvex') {
                    if (!MP4_MVEX_SAFE_LEAVES.has(box.type)) {
                        return {
                            safeToSkipRemux: false,
                            reason: `Unknown mvex box "${box.type}"`,
                        };
                    }
                } else if (parentType === 'mfra') {
                    if (!MP4_MFRA_SAFE_LEAVES.has(box.type)) {
                        return {
                            safeToSkipRemux: false,
                            reason: `Unknown mfra box "${box.type}"`,
                        };
                    }
                } else if (parentType === 'trak') {
                    if (box.type === 'mdia') {
                        const sub = await walkContainer(
                            'mdia',
                            box.payloadStart,
                            box.end,
                            depth + 1,
                        );
                        if (!sub.safeToSkipRemux) {
                            return sub;
                        }
                    } else if (box.type === 'edts') {
                        const sub = await walkContainer(
                            'edts',
                            box.payloadStart,
                            box.end,
                            depth + 1,
                        );
                        if (!sub.safeToSkipRemux) {
                            return sub;
                        }
                    } else if (!MP4_TRAK_SAFE_LEAVES.has(box.type)) {
                        return {
                            safeToSkipRemux: false,
                            reason: `Unknown trak box "${box.type}"`,
                        };
                    }
                } else if (parentType === 'edts') {
                    if (!MP4_EDTS_SAFE_LEAVES.has(box.type)) {
                        return {
                            safeToSkipRemux: false,
                            reason: `Unknown edts box "${box.type}"`,
                        };
                    }
                } else if (parentType === 'mdia') {
                    if (box.type === 'hdlr') {
                        if (
                            box.payloadSize < 12 ||
                            box.payloadSize > MP4_MAX_META_PAYLOAD_BYTES
                        ) {
                            return {
                                safeToSkipRemux: false,
                                reason: 'Truncated or oversized hdlr box',
                            };
                        }
                        const hdlrBuf = await readExactBytes(
                            handle,
                            box.payloadSize,
                            box.payloadStart,
                        );
                        if (!hdlrBuf) {
                            return {
                                safeToSkipRemux: false,
                                reason: 'Truncated hdlr box',
                            };
                        }
                        const handlerType = hdlrBuf.toString('latin1', 8, 12);
                        if (handlerType !== 'vide' && handlerType !== 'soun') {
                            return {
                                safeToSkipRemux: false,
                                reason: `Non-AV track handler "${handlerType}"`,
                            };
                        }
                        if (
                            hdlrBuf.length > 12 &&
                            hasLocationTextInBuffer(hdlrBuf.subarray(12))
                        ) {
                            return {
                                safeToSkipRemux: false,
                                reason: 'Location signature found inside hdlr name',
                            };
                        }
                    } else if (box.type === 'minf') {
                        const sub = await walkContainer(
                            'minf',
                            box.payloadStart,
                            box.end,
                            depth + 1,
                        );
                        if (!sub.safeToSkipRemux) {
                            return sub;
                        }
                    } else if (!MP4_MDIA_SAFE_LEAVES.has(box.type)) {
                        return {
                            safeToSkipRemux: false,
                            reason: `Unknown mdia box "${box.type}"`,
                        };
                    }
                } else if (parentType === 'minf') {
                    if (box.type === 'hdlr') {
                        // Стандартный QuickTime DataHandler (dhlr/mhlr + url /alis/rsrc)
                        if (
                            box.payloadSize < 12 ||
                            box.payloadSize > MP4_MAX_MINF_HDLR_BYTES
                        ) {
                            return {
                                safeToSkipRemux: false,
                                reason: 'Truncated or oversized minf hdlr box',
                            };
                        }
                        const hdlrBuf = await readExactBytes(
                            handle,
                            box.payloadSize,
                            box.payloadStart,
                        );
                        if (!hdlrBuf) {
                            return {
                                safeToSkipRemux: false,
                                reason: 'Truncated minf hdlr box',
                            };
                        }
                        const componentType = hdlrBuf.toString('latin1', 4, 8);
                        const handlerSubType = hdlrBuf.toString(
                            'latin1',
                            8,
                            12,
                        );
                        if (
                            (componentType !== 'dhlr' &&
                                componentType !== 'mhlr') ||
                            !MP4_MINF_ALLOWED_HDLR_SUBTYPES.has(handlerSubType)
                        ) {
                            return {
                                safeToSkipRemux: false,
                                reason: `Unexpected minf hdlr "${componentType}/${handlerSubType}"`,
                            };
                        }
                        if (hasLocationTextInBuffer(hdlrBuf)) {
                            return {
                                safeToSkipRemux: false,
                                reason: 'Location signature found inside minf hdlr box',
                            };
                        }
                    } else if (box.type === 'dinf') {
                        const sub = await walkContainer(
                            'dinf',
                            box.payloadStart,
                            box.end,
                            depth + 1,
                        );
                        if (!sub.safeToSkipRemux) {
                            return sub;
                        }
                    } else if (box.type === 'stbl') {
                        const sub = await walkContainer(
                            'stbl',
                            box.payloadStart,
                            box.end,
                            depth + 1,
                        );
                        if (!sub.safeToSkipRemux) {
                            return sub;
                        }
                    } else if (!MP4_MINF_SAFE_LEAVES.has(box.type)) {
                        return {
                            safeToSkipRemux: false,
                            reason: `Unknown minf box "${box.type}"`,
                        };
                    }
                } else if (parentType === 'stbl') {
                    if (box.type === 'stsd') {
                        const stsdRes = await inspectStsdBox(handle, box);
                        if (!stsdRes.safeToSkipRemux) {
                            return stsdRes;
                        }
                    } else if (!MP4_STBL_SAFE_LEAVES.has(box.type)) {
                        return {
                            safeToSkipRemux: false,
                            reason: `Unknown stbl box "${box.type}"`,
                        };
                    }
                } else if (parentType === 'dinf') {
                    if (box.type !== 'dref') {
                        return {
                            safeToSkipRemux: false,
                            reason: `Unknown dinf box "${box.type}"`,
                        };
                    }
                    if (
                        box.payloadSize < 8 ||
                        box.payloadSize > MP4_MAX_META_PAYLOAD_BYTES
                    ) {
                        return {
                            safeToSkipRemux: false,
                            reason: 'Invalid dref box size',
                        };
                    }
                    const drefBuf = await readExactBytes(
                        handle,
                        box.payloadSize,
                        box.payloadStart,
                    );
                    if (!drefBuf) {
                        return {
                            safeToSkipRemux: false,
                            reason: 'Truncated dref box',
                        };
                    }
                    const entryCount = drefBuf.readUInt32BE(4);
                    if (entryCount < 1 || entryCount > 64) {
                        return {
                            safeToSkipRemux: false,
                            reason: `Invalid dref entry count (${entryCount})`,
                        };
                    }
                    let pos = 8;
                    for (let i = 0; i < entryCount; i += 1) {
                        if (pos + 12 > drefBuf.length) {
                            return {
                                safeToSkipRemux: false,
                                reason: 'Malformed dref entry',
                            };
                        }
                        const entrySize = drefBuf.readUInt32BE(pos);
                        if (
                            entrySize < 12 ||
                            pos + entrySize > drefBuf.length
                        ) {
                            return {
                                safeToSkipRemux: false,
                                reason: 'Malformed dref entry size',
                            };
                        }
                        const flags =
                            (drefBuf[pos + 9] << 16) |
                            (drefBuf[pos + 10] << 8) |
                            drefBuf[pos + 11];
                        if ((flags & 1) === 0) {
                            return {
                                safeToSkipRemux: false,
                                reason: 'External data reference in dref',
                            };
                        }
                        pos += entrySize;
                    }
                    if (pos !== drefBuf.length) {
                        return {
                            safeToSkipRemux: false,
                            reason: 'Trailing unparsed bytes in dref box',
                        };
                    }
                } else if (parentType === 'moof') {
                    if (box.type === 'traf') {
                        const sub = await walkContainer(
                            'traf',
                            box.payloadStart,
                            box.end,
                            depth + 1,
                        );
                        if (!sub.safeToSkipRemux) {
                            return sub;
                        }
                    } else if (box.type !== 'mfhd') {
                        return {
                            safeToSkipRemux: false,
                            reason: `Unknown moof box "${box.type}"`,
                        };
                    }
                } else if (parentType === 'traf') {
                    if (!MP4_TRAF_SAFE_LEAVES.has(box.type)) {
                        return {
                            safeToSkipRemux: false,
                            reason: `Unknown traf box "${box.type}"`,
                        };
                    }
                }

                offset = box.end;
            }

            return { safeToSkipRemux: true, reason: 'clean' };
        };

        const result = await walkContainer('root', 0, fileSize, 0);
        if (!result.safeToSkipRemux) {
            return result;
        }
        if (!state.sawMoov) {
            return {
                safeToSkipRemux: false,
                reason: 'Missing moov box',
            };
        }
        return { safeToSkipRemux: true, reason: 'clean' };
    } catch (err) {
        return {
            safeToSkipRemux: false,
            reason: `Box inspection error: ${err?.message || String(err)}`,
        };
    } finally {
        if (handle) {
            await handle.close().catch(() => {});
        }
    }
}

/**
 * Валидация JSON-вывода ffprobe (M3/M4: allowlist контейнеров/кодеков,
 * защита от бомб по длительности/разрешению/FPS/числу потоков).
 */
export function validateProbeResult(probeData, limits = {}) {
    const maxDurationSec = limits.maxDurationSec ?? MAX_VIDEO_DURATION_SEC;
    const maxDimension = limits.maxDimension ?? MAX_VIDEO_DIMENSION;
    const maxPixels = limits.maxPixels ?? MAX_VIDEO_PIXELS;
    const maxStreams = limits.maxStreams ?? MAX_VIDEO_STREAMS;
    const maxFps = limits.maxFps ?? MAX_VIDEO_FPS;

    if (!probeData || typeof probeData !== 'object') {
        throw markPermanentInvalidMedia(new Error('Invalid ffprobe output'));
    }

    const formatName = String(probeData.format?.format_name || '')
        .trim()
        .toLowerCase();
    const demuxerInfo = FORMAT_TO_DEMUXER.get(formatName);
    if (!demuxerInfo) {
        throw markPermanentInvalidMedia(
            new Error(`Unsupported video container format: ${formatName}`),
        );
    }

    const streams = Array.isArray(probeData.streams) ? probeData.streams : [];
    if (streams.length === 0) {
        throw markPermanentInvalidMedia(
            new Error('Video file contains no media streams'),
        );
    }
    if (streams.length > maxStreams) {
        throw markPermanentInvalidMedia(
            new Error(`Too many streams in video file (${streams.length})`),
        );
    }

    const videoStreams = streams.filter(
        (s) =>
            String(s?.codec_type || '').toLowerCase() === 'video' &&
            Number(s?.disposition?.attached_pic || 0) !== 1,
    );
    if (videoStreams.length === 0) {
        throw markPermanentInvalidMedia(new Error('No video stream found'));
    }

    // Проверяем КАЖДЫЙ видеопоток, чтобы вторичные дорожки не обходили allowlist/лимиты
    for (const vStream of videoStreams) {
        const vCodec = String(vStream.codec_name || '')
            .trim()
            .toLowerCase();
        if (!ALLOWED_VIDEO_CODECS.has(vCodec)) {
            throw markPermanentInvalidMedia(
                new Error(`Unsupported video codec: ${vCodec}`),
            );
        }
        const vWidth = Number(vStream.width);
        const vHeight = Number(vStream.height);
        if (
            !Number.isInteger(vWidth) ||
            !Number.isInteger(vHeight) ||
            vWidth <= 0 ||
            vHeight <= 0
        ) {
            throw markPermanentInvalidMedia(
                new Error('Invalid video dimensions'),
            );
        }
        if (
            vWidth > maxDimension ||
            vHeight > maxDimension ||
            vWidth * vHeight > maxPixels
        ) {
            throw markPermanentInvalidMedia(
                new Error(
                    `Video resolution exceeds limit (${vWidth}x${vHeight})`,
                ),
            );
        }
        const vAvgFps = parseFrameRate(vStream.avg_frame_rate);
        const vRFps = parseFrameRate(vStream.r_frame_rate);
        const vFps = vAvgFps > 0 ? vAvgFps : vRFps;
        if (vFps > maxFps) {
            throw markPermanentInvalidMedia(
                new Error(
                    `Video frame rate exceeds limit (${vFps.toFixed(1)})`,
                ),
            );
        }
    }

    // Проверяем встроенные обложки (attached_pic), чтобы через них нельзя было
    // пронести неподдерживаемый кодек или пиксельную бомбу
    const attachedPicStreams = streams.filter(
        (s) =>
            String(s?.codec_type || '').toLowerCase() === 'video' &&
            Number(s?.disposition?.attached_pic || 0) === 1,
    );
    for (const pic of attachedPicStreams) {
        const pCodec = String(pic.codec_name || '')
            .trim()
            .toLowerCase();
        if (!ALLOWED_ATTACHED_PIC_CODECS.has(pCodec)) {
            throw markPermanentInvalidMedia(
                new Error(`Unsupported attached_pic codec: ${pCodec}`),
            );
        }
        const pw = Number(pic.width);
        const ph = Number(pic.height);
        if (
            Number.isFinite(pw) &&
            Number.isFinite(ph) &&
            (pw > maxDimension || ph > maxDimension || pw * ph > maxPixels)
        ) {
            throw markPermanentInvalidMedia(
                new Error(
                    `Video resolution exceeds limit (attached_pic ${pw}x${ph})`,
                ),
            );
        }
    }

    // Проверяем КАЖДЫЙ аудиопоток
    const audioStreams = streams.filter(
        (s) => String(s?.codec_type || '').toLowerCase() === 'audio',
    );
    for (const aStream of audioStreams) {
        const aCodec = String(aStream.codec_name || '')
            .trim()
            .toLowerCase();
        if (!isAllowedAudioCodec(aCodec)) {
            throw markPermanentInvalidMedia(
                new Error(`Unsupported audio codec: ${aCodec}`),
            );
        }
    }

    const videoStream = videoStreams[0];
    const videoCodec = String(videoStream.codec_name || '')
        .trim()
        .toLowerCase();
    const audioStream = audioStreams[0] || null;
    const audioCodec = audioStream
        ? String(audioStream.codec_name || '')
              .trim()
              .toLowerCase()
        : null;

    const width = Number(videoStream.width);
    const height = Number(videoStream.height);

    const rawDuration = Number(
        probeData.format?.duration ?? videoStream.duration,
    );
    if (!Number.isFinite(rawDuration) || rawDuration <= 0) {
        throw markPermanentInvalidMedia(
            new Error('Video duration is missing or zero'),
        );
    }
    if (rawDuration > maxDurationSec) {
        throw markPermanentInvalidMedia(
            new Error(
                `Video duration exceeds limit (${Math.ceil(rawDuration)}s > ${maxDurationSec}s)`,
            ),
        );
    }

    const avgFps = parseFrameRate(videoStream.avg_frame_rate);
    const rFps = parseFrameRate(videoStream.r_frame_rate);
    const fps = avgFps > 0 ? avgFps : rFps;

    // Учитываем неквадратный SAR (например анаморфный PAL 720x576 SAR 64:45 -> 1024x576)
    const sar = parseAspectRatio(videoStream.sample_aspect_ratio);
    let sarWidth = width;
    const sarHeight = height;
    if (sar && sar.num !== sar.den) {
        sarWidth = Math.max(2, Math.round((width * sar.num) / sar.den));
        if (
            sarWidth > maxDimension ||
            sarHeight > maxDimension ||
            sarWidth * sarHeight > maxPixels
        ) {
            throw markPermanentInvalidMedia(
                new Error(
                    `Video resolution exceeds limit (${sarWidth}x${sarHeight})`,
                ),
            );
        }
    }

    const { rotation, source: rotationSource } =
        extractVideoRotation(videoStream);
    const swapped = rotation === 90 || rotation === 270;
    const displayWidth = swapped ? sarHeight : sarWidth;
    const displayHeight = swapped ? sarWidth : sarHeight;
    const location = findLocationMetadata(probeData);

    const pixFmt =
        String(videoStream.pix_fmt || '')
            .trim()
            .toLowerCase() || null;
    const profile = String(videoStream.profile || '').trim() || null;
    const rawLevel = Number(videoStream.level);
    const level = Number.isFinite(rawLevel) && rawLevel > 0 ? rawLevel : null;
    const colorSpace =
        String(videoStream.color_space || '')
            .trim()
            .toLowerCase() || null;
    const colorPrimaries =
        String(videoStream.color_primaries || '')
            .trim()
            .toLowerCase() || null;
    const colorTransfer =
        String(videoStream.color_transfer || '')
            .trim()
            .toLowerCase() || null;

    const streamVideoBitrate = parsePositiveNumber(videoStream.bit_rate);
    const streamAudioBitrate = audioStream
        ? parsePositiveNumber(audioStream.bit_rate)
        : null;
    const formatBitrate = parsePositiveNumber(probeData.format?.bit_rate);
    const formatSizeBytes = parsePositiveNumber(probeData.format?.size);
    const estimatedFormatBitrate =
        formatBitrate ||
        (formatSizeBytes && rawDuration > 0
            ? Math.round((formatSizeBytes * 8) / rawDuration)
            : null);
    const videoBitrate =
        streamVideoBitrate ||
        (estimatedFormatBitrate
            ? Math.max(1, estimatedFormatBitrate - (streamAudioBitrate || 0))
            : null);

    const audioChannels = audioStream
        ? parsePositiveNumber(audioStream.channels)
        : null;
    const audioSampleRate = audioStream
        ? parsePositiveNumber(audioStream.sample_rate)
        : null;
    const takenAt = extractVideoCreationTime(probeData, videoStream);
    const coordinates = extractVideoLocation(probeData);

    return {
        demuxer: demuxerInfo.demuxer,
        containerFamily: demuxerInfo.containerFamily,
        formatName,
        duration: rawDuration,
        takenAt,
        location: coordinates,
        width,
        height,
        sar: sar ? `${sar.num}:${sar.den}` : '1:1',
        displayWidth,
        displayHeight,
        rotation,
        rotationSource,
        videoCodec,
        pixFmt,
        profile,
        level,
        colorSpace,
        colorPrimaries,
        colorTransfer,
        isHdrOr10Bit: isHdrOrHighBitDepth({
            pixFmt,
            colorTransfer,
            colorPrimaries,
        }),
        videoBitrate,
        hasAudio: Boolean(audioStream),
        audioCodec,
        audioBitrate: streamAudioBitrate,
        audioChannels: audioChannels ? Math.floor(audioChannels) : null,
        audioSampleRate: audioSampleRate ? Math.floor(audioSampleRate) : null,
        fps,
        streamCount: streams.length,
        hasLocationMetadata: location.hasLocation,
        locationKeys: location.locationKeys,
        dataStreamCount: location.dataStreamCount,
        attachedPicCount: location.attachedPicCount,
        hasExtraStreams: location.hasExtraStreams,
        nonAvStreamCount: location.nonAvStreamCount,
    };
}

export async function ffprobeJson(filePath, opts = {}) {
    const timeout = opts.timeoutMs ?? FFPROBE_TIMEOUT_MS;
    const signal = opts.signal || null;
    const demuxer = opts.demuxer || null;
    const killGraceMs = opts.killGraceMs ?? KILL_GRACE_MS;
    const spawnFn =
        opts.spawnFn ||
        ((cmdArgs) =>
            spawn('ffprobe', cmdArgs, {
                shell: false,
                detached: process.platform !== 'win32',
                stdio: ['ignore', 'pipe', 'pipe'],
            }));
    const args = [
        '-v',
        'error',
        '-protocol_whitelist',
        'file',
        '-format_whitelist',
        FFPROBE_FORMAT_WHITELIST,
    ];
    if (demuxer === 'mov') {
        args.push('-f', 'mov', '-enable_drefs', '0');
    } else if (demuxer === 'matroska') {
        args.push('-f', 'matroska');
    }
    args.push(
        '-show_format',
        '-show_streams',
        '-print_format',
        'json',
        '--',
        filePath,
    );

    if (signal?.aborted) {
        const abortErr = new Error('ffprobe aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
    }

    const stdout = await new Promise((resolve, reject) => {
        const child = spawnFn(args);
        const stdoutChunks = [];
        let stdoutBytes = 0;
        let stderr = '';
        let settled = false;
        let terminating = false;
        let pendingError = null;
        let timeoutTimer = null;
        let killTimer = null;
        let finalFallbackTimer = null;

        const clearAllTimers = () => {
            if (timeoutTimer) {
                clearTimeout(timeoutTimer);
                timeoutTimer = null;
            }
            if (killTimer) {
                clearTimeout(killTimer);
                killTimer = null;
            }
            if (finalFallbackTimer) {
                clearTimeout(finalFallbackTimer);
                finalFallbackTimer = null;
            }
            if (signal) {
                signal.removeEventListener('abort', onAbort);
            }
        };

        const finish = (err, out = '') => {
            if (settled) {
                return;
            }
            settled = true;
            clearAllTimers();
            if (err) {
                reject(err);
            } else {
                resolve(out);
            }
        };

        const terminateChild = (reasonErr) => {
            if (!pendingError) {
                pendingError = reasonErr;
            }
            if (terminating || child.exitCode !== null) {
                return;
            }
            terminating = true;
            if (timeoutTimer) {
                clearTimeout(timeoutTimer);
                timeoutTimer = null;
            }
            signalFfmpegProcessGroup(child, 'SIGTERM');
            killTimer = setTimeout(() => {
                signalFfmpegProcessGroup(child, 'SIGKILL');
            }, killGraceMs);
            finalFallbackTimer = setTimeout(() => {
                finish(pendingError);
            }, killGraceMs + 2000);
            if (typeof finalFallbackTimer.unref === 'function') {
                finalFallbackTimer.unref();
            }
        };

        const onAbort = () => {
            const abortErr = new Error('ffprobe aborted');
            abortErr.name = 'AbortError';
            terminateChild(abortErr);
        };

        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }

        if (timeout > 0) {
            timeoutTimer = setTimeout(() => {
                const err = new Error(`ffprobe timed out after ${timeout}ms`);
                err.killed = true;
                terminateChild(err);
            }, timeout);
            if (typeof timeoutTimer.unref === 'function') {
                timeoutTimer.unref();
            }
        }

        if (child.stdout) {
            child.stdout.on('data', (chunk) => {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                stdoutBytes += buf.length;
                if (stdoutBytes > FFPROBE_MAX_STDOUT_BYTES) {
                    const err = new Error('ffprobe stdout exceeded limit');
                    err.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
                    terminateChild(err);
                    return;
                }
                stdoutChunks.push(buf);
            });
        }

        if (child.stderr) {
            child.stderr.on('data', (chunk) => {
                if (stderr.length < 16 * 1024) {
                    stderr += chunk.toString('utf8');
                }
            });
        }

        child.on('error', (err) => {
            if (err.code === 'ENOENT') {
                finish(
                    new Error(
                        'ffprobe не установлен: пересоберите образ backend',
                    ),
                );
                return;
            }
            finish(pendingError || err);
        });

        child.on('close', (code, exitSignal) => {
            if (pendingError) {
                finish(pendingError);
                return;
            }
            if (code === 0) {
                finish(null, Buffer.concat(stdoutChunks).toString('utf8'));
                return;
            }
            const details = String(stderr || '').trim();
            const wrapped = new Error(
                `ffprobe failed: ${details || `exit code ${code ?? 'null'}${exitSignal ? ` (${exitSignal})` : ''}`}`,
            );
            if (exitSignal) {
                wrapped.killed = true;
                wrapped.signal = exitSignal;
            } else if (
                TRANSIENT_SYSTEM_CODES.has(String(code || '')) ||
                /timed out|enomem|enospc|cannot allocate/i.test(details)
            ) {
                wrapped.code = String(code || '');
            } else {
                markPermanentInvalidMedia(wrapped);
            }
            finish(wrapped);
        });
    });

    try {
        return JSON.parse(stdout || '{}');
    } catch (parseErr) {
        throw markPermanentInvalidMedia(
            new Error(`ffprobe returned invalid JSON: ${parseErr.message}`),
        );
    }
}

const SAFE_S3_BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/i;

export function redactSignedUrlSecrets(text) {
    return String(text || '')
        .replace(/(X-Amz-[A-Za-z0-9-]+=)[^&\s"'<>]+/gi, '$1[REDACTED]')
        .replace(
            /((?:AWSAccessKeyId|Signature|Expires|Security-Token)=)[^&\s"'<>]+/gi,
            '$1[REDACTED]',
        );
}

function normalizeUrlPort(urlObj) {
    if (urlObj.port) {
        return urlObj.port;
    }
    return urlObj.protocol === 'https:' ? '443' : '80';
}

export function verifyPresignedS3UrlOrigin(signedUrl, opts = {}) {
    const rawEndpoint = String(
        opts.s3Endpoint !== undefined
            ? opts.s3Endpoint
            : process.env.S3_ENDPOINT || '',
    ).trim();
    if (!rawEndpoint) {
        const err = new Error(
            'S3_ENDPOINT is not configured for remote ffprobe',
        );
        err.code = 'SSRF_BLOCKED';
        throw err;
    }

    let endpointUrl;
    try {
        endpointUrl = new URL(rawEndpoint);
    } catch {
        const err = new Error('Configured S3_ENDPOINT is invalid');
        err.code = 'SSRF_BLOCKED';
        throw err;
    }
    if (endpointUrl.protocol !== 'http:' && endpointUrl.protocol !== 'https:') {
        const err = new Error('Configured S3_ENDPOINT protocol is invalid');
        err.code = 'SSRF_BLOCKED';
        throw err;
    }

    let targetUrl;
    try {
        targetUrl = new URL(String(signedUrl || '').trim());
    } catch {
        const err = new Error('Invalid presigned S3 URL');
        err.code = 'SSRF_BLOCKED';
        throw err;
    }

    if (
        (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') ||
        targetUrl.username ||
        targetUrl.password
    ) {
        const err = new Error('Disallowed presigned S3 URL scheme or auth');
        err.code = 'SSRF_BLOCKED';
        throw err;
    }

    const sameProtocolAndPort =
        targetUrl.protocol === endpointUrl.protocol &&
        normalizeUrlPort(targetUrl) === normalizeUrlPort(endpointUrl);
    const targetHost = targetUrl.hostname.toLowerCase();
    const endpointHost = endpointUrl.hostname.toLowerCase();
    const forcePathStyle =
        opts.s3ForcePathStyle !== undefined
            ? Boolean(opts.s3ForcePathStyle)
            : process.env.S3_FORCE_PATH_STYLE === 'true';
    const bucket = String(
        opts.s3Bucket !== undefined
            ? opts.s3Bucket
            : process.env.S3_BUCKET || '',
    )
        .trim()
        .toLowerCase();

    let hostAllowed = targetHost === endpointHost;
    if (hostAllowed) {
        if (forcePathStyle && bucket) {
            if (
                !SAFE_S3_BUCKET_RE.test(bucket) ||
                bucket.includes('..') ||
                !targetUrl.pathname.startsWith(`/${bucket}/`)
            ) {
                const err = new Error(
                    'Presigned URL path does not match configured S3 bucket',
                );
                err.code = 'SSRF_BLOCKED';
                throw err;
            }
        }
    } else if (
        !forcePathStyle &&
        bucket &&
        SAFE_S3_BUCKET_RE.test(bucket) &&
        !bucket.includes('..') &&
        targetHost === `${bucket}.${endpointHost}`
    ) {
        hostAllowed = true;
    }

    if (!sameProtocolAndPort || !hostAllowed) {
        const err = new Error(
            'Presigned URL origin does not match configured S3 endpoint',
        );
        err.code = 'SSRF_BLOCKED';
        throw err;
    }

    return targetUrl;
}

let cachedMaxRedirectsSupportPromise = null;

function detectFfprobeMaxRedirectsSupport() {
    if (!cachedMaxRedirectsSupportPromise) {
        cachedMaxRedirectsSupportPromise = new Promise((resolve) => {
            let output = '';
            let settled = false;
            const finish = (val) => {
                if (settled) {
                    return;
                }
                settled = true;
                resolve(val);
            };
            let child;
            try {
                child = spawn('ffprobe', ['-h', 'protocol=http'], {
                    shell: false,
                    stdio: ['ignore', 'pipe', 'pipe'],
                });
            } catch {
                finish(false);
                return;
            }
            const timer = setTimeout(() => {
                try {
                    child.kill('SIGKILL');
                } catch {
                    // ignore
                }
                finish(false);
            }, 3000);
            if (typeof timer.unref === 'function') {
                timer.unref();
            }
            const onChunk = (chunk) => {
                if (output.length < 32 * 1024) {
                    output += chunk.toString('utf8');
                }
            };
            child.stdout?.on('data', onChunk);
            child.stderr?.on('data', onChunk);
            child.on('error', () => {
                clearTimeout(timer);
                finish(false);
            });
            child.on('close', () => {
                clearTimeout(timer);
                finish(/-max_redirects\b/.test(output));
            });
        });
    }
    return cachedMaxRedirectsSupportPromise;
}

/**
 * Потоковый ffprobe по подписанному S3 URL без скачивания видеофайла целиком:
 * FFmpeg сам выполняет HTTP Range-запросы для чтения ftyp/moov.
 * Проверяет совпадение origin с настроенным S3_ENDPOINT (защита от SSRF),
 * запрещает HTTP-редиректы (`-max_redirects 0`) и вырезает X-Amz-* параметры
 * из stderr/ошибок.
 */
export async function ffprobePresignedS3Url(signedUrl, opts = {}) {
    const targetUrl = verifyPresignedS3UrlOrigin(signedUrl, opts);
    const timeout =
        Number.isFinite(Number(opts.timeoutMs)) && Number(opts.timeoutMs) > 0
            ? Math.floor(Number(opts.timeoutMs))
            : FFPROBE_TIMEOUT_MS;
    const signal = opts.signal || null;
    const demuxer = opts.demuxer || null;
    const killGraceMs = opts.killGraceMs ?? KILL_GRACE_MS;
    const rwTimeoutUs = Math.max(1_000_000, timeout * 1000);
    const supportsMaxRedirects =
        opts.maxRedirectsSupported !== undefined
            ? Boolean(opts.maxRedirectsSupported)
            : opts.spawnFn
              ? true
              : await detectFfprobeMaxRedirectsSupport();

    if (signal?.aborted) {
        const abortErr = new Error('ffprobe aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
    }

    if (!supportsMaxRedirects) {
        // Fail-closed preflight для старых сборок ffprobe без -max_redirects:
        // отклоняем любой 3xx/Location до запуска ffprobe.
        const fetchFn = opts.fetchFn || globalThis.fetch;
        if (typeof fetchFn !== 'function') {
            const err = new Error(
                'ffprobe lacks -max_redirects and fetch preflight is unavailable',
            );
            err.code = 'SSRF_BLOCKED';
            throw err;
        }
        const preflightRes = await fetchFn(targetUrl.toString(), {
            method: 'HEAD',
            redirect: 'manual',
            signal: signal || undefined,
        });
        const status = Number(preflightRes?.status);
        const locationHeader = preflightRes?.headers?.get?.('location') || '';
        if ((status >= 300 && status < 400) || Boolean(locationHeader)) {
            const err = new Error(
                'HTTP redirect blocked for remote ffprobe presigned S3 URL',
            );
            err.code = 'SSRF_BLOCKED';
            throw err;
        }
    }

    const spawnFn =
        opts.spawnFn ||
        ((cmdArgs) =>
            spawn('ffprobe', cmdArgs, {
                shell: false,
                detached: process.platform !== 'win32',
                stdio: ['ignore', 'pipe', 'pipe'],
            }));

    const args = [
        '-v',
        'error',
        '-protocol_whitelist',
        'http,https,tls,tcp',
        '-format_whitelist',
        FFPROBE_FORMAT_WHITELIST,
        '-rw_timeout',
        String(rwTimeoutUs),
    ];
    if (supportsMaxRedirects) {
        args.push('-max_redirects', '0');
    }
    if (demuxer === 'mov') {
        args.push('-f', 'mov', '-enable_drefs', '0');
    } else if (demuxer === 'matroska') {
        args.push('-f', 'matroska');
    } else {
        args.push('-enable_drefs', '0');
    }
    args.push(
        '-show_format',
        '-show_streams',
        '-print_format',
        'json',
        '--',
        targetUrl.toString(),
    );

    if (signal?.aborted) {
        const abortErr = new Error('ffprobe aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
    }

    const stdout = await new Promise((resolve, reject) => {
        const child = spawnFn(args);
        const stdoutChunks = [];
        let stdoutBytes = 0;
        let stderr = '';
        let settled = false;
        let terminating = false;
        let pendingError = null;
        let timeoutTimer = null;
        let killTimer = null;
        let finalFallbackTimer = null;

        const clearAllTimers = () => {
            if (timeoutTimer) {
                clearTimeout(timeoutTimer);
                timeoutTimer = null;
            }
            if (killTimer) {
                clearTimeout(killTimer);
                killTimer = null;
            }
            if (finalFallbackTimer) {
                clearTimeout(finalFallbackTimer);
                finalFallbackTimer = null;
            }
            if (signal) {
                signal.removeEventListener('abort', onAbort);
            }
        };

        const finish = (err, out = '') => {
            if (settled) {
                return;
            }
            settled = true;
            clearAllTimers();
            if (err) {
                reject(err);
            } else {
                resolve(out);
            }
        };

        const terminateChild = (reasonErr) => {
            if (!pendingError) {
                pendingError = reasonErr;
            }
            if (terminating || child.exitCode !== null) {
                return;
            }
            terminating = true;
            if (timeoutTimer) {
                clearTimeout(timeoutTimer);
                timeoutTimer = null;
            }
            signalFfmpegProcessGroup(child, 'SIGTERM');
            killTimer = setTimeout(() => {
                signalFfmpegProcessGroup(child, 'SIGKILL');
            }, killGraceMs);
            finalFallbackTimer = setTimeout(() => {
                finish(pendingError);
            }, killGraceMs + 2000);
            if (typeof finalFallbackTimer.unref === 'function') {
                finalFallbackTimer.unref();
            }
        };

        const onAbort = () => {
            const abortErr = new Error('ffprobe aborted');
            abortErr.name = 'AbortError';
            terminateChild(abortErr);
        };

        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }

        if (timeout > 0) {
            timeoutTimer = setTimeout(() => {
                const err = new Error(`ffprobe timed out after ${timeout}ms`);
                err.killed = true;
                terminateChild(err);
            }, timeout);
            if (typeof timeoutTimer.unref === 'function') {
                timeoutTimer.unref();
            }
        }

        if (child.stdout) {
            child.stdout.on('data', (chunk) => {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                stdoutBytes += buf.length;
                if (stdoutBytes > FFPROBE_MAX_STDOUT_BYTES) {
                    const err = new Error('ffprobe stdout exceeded limit');
                    err.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
                    terminateChild(err);
                    return;
                }
                stdoutChunks.push(buf);
            });
        }

        if (child.stderr) {
            child.stderr.on('data', (chunk) => {
                if (stderr.length < 16 * 1024) {
                    stderr += chunk.toString('utf8');
                }
            });
        }

        child.on('error', (err) => {
            if (err.code === 'ENOENT') {
                finish(
                    new Error(
                        'ffprobe не установлен: пересоберите образ backend',
                    ),
                );
                return;
            }
            const safeErr =
                pendingError ||
                Object.assign(
                    new Error(redactSignedUrlSecrets(err?.message || err)),
                    { code: err?.code },
                );
            finish(safeErr);
        });

        child.on('close', (code, exitSignal) => {
            if (pendingError) {
                finish(pendingError);
                return;
            }
            if (code === 0) {
                finish(null, Buffer.concat(stdoutChunks).toString('utf8'));
                return;
            }
            const details = redactSignedUrlSecrets(
                String(stderr || '').trim(),
            ).slice(0, 500);
            const wrapped = new Error(
                `ffprobe failed: ${details || `exit code ${code ?? 'null'}${exitSignal ? ` (${exitSignal})` : ''}`}`,
            );
            if (exitSignal) {
                wrapped.killed = true;
                wrapped.signal = exitSignal;
            } else if (
                TRANSIENT_SYSTEM_CODES.has(String(code || '')) ||
                /timed out|enomem|enospc|cannot allocate|http|tls|connection/i.test(
                    details,
                )
            ) {
                wrapped.code = String(code || 'FFPROBE_REMOTE_ERROR');
            } else {
                markPermanentInvalidMedia(wrapped);
            }
            finish(wrapped);
        });
    });

    let probeData;
    try {
        probeData = JSON.parse(stdout || '{}');
    } catch (parseErr) {
        throw markPermanentInvalidMedia(
            new Error(
                `ffprobe returned invalid JSON: ${redactSignedUrlSecrets(parseErr.message)}`,
            ),
        );
    }

    const formatName = String(probeData?.format?.format_name || '')
        .trim()
        .toLowerCase();
    const demuxerInfo = FORMAT_TO_DEMUXER.get(formatName);
    if (!demuxerInfo) {
        throw markPermanentInvalidMedia(
            new Error(`Unsupported video container format: ${formatName}`),
        );
    }

    const streams = Array.isArray(probeData?.streams) ? probeData.streams : [];
    const videoStream =
        streams.find(
            (s) =>
                String(s?.codec_type || '').toLowerCase() === 'video' &&
                Number(s?.disposition?.attached_pic || 0) !== 1,
        ) || null;

    let width = null;
    let height = null;
    if (videoStream) {
        const rawW = Number(videoStream.width);
        const rawH = Number(videoStream.height);
        if (
            Number.isInteger(rawW) &&
            Number.isInteger(rawH) &&
            rawW > 0 &&
            rawH > 0
        ) {
            const sar = parseAspectRatio(videoStream.sample_aspect_ratio);
            const sarW =
                sar && sar.num !== sar.den
                    ? Math.max(2, Math.round((rawW * sar.num) / sar.den))
                    : rawW;
            const { rotation } = extractVideoRotation(videoStream);
            const swapped = rotation === 90 || rotation === 270;
            width = swapped ? rawH : sarW;
            height = swapped ? sarW : rawH;
        }
    }

    const rawDuration = Number(
        probeData?.format?.duration ?? videoStream?.duration,
    );
    const durationSec =
        Number.isFinite(rawDuration) && rawDuration > 0
            ? Math.round(rawDuration)
            : null;
    const takenAt = extractVideoCreationTime(probeData, videoStream);
    const location = extractVideoLocation(probeData);

    return {
        width,
        height,
        durationSec,
        takenAt,
        location,
    };
}

/** Полная проверка видеофайла на диске: magic bytes + ffprobe + лимиты. */
export async function probeAndValidateVideo(filePath, limits = {}) {
    const magic = await sniffVideoMagicBytes(filePath);
    if (!magic.ok) {
        throw markPermanentInvalidMedia(new Error(magic.reason));
    }
    const expectedDemuxer = magic.family === 'isobmff' ? 'mov' : 'matroska';
    const probeData = await ffprobeJson(filePath, {
        ...limits,
        demuxer: expectedDemuxer,
    });
    const validated = validateProbeResult(probeData, limits);
    if (validated.containerFamily !== magic.family) {
        throw markPermanentInvalidMedia(
            new Error('Video container signature does not match probed format'),
        );
    }
    return validated;
}

function makeEven(value) {
    return Math.max(2, Math.floor(value / 2) * 2);
}

/**
 * Планирование единой веб-версии видео (максимум 1080p, без апскейла).
 * Ориентация учитывается по displayWidth/displayHeight после поворота.
 * Исходники меньше 1080p сохраняют родное чётное разрешение внутри `video_1080/`.
 */
export function planVideoRenditions(displayWidth, displayHeight) {
    const longLimit = 1920;
    const shortLimit = 1080;
    const portrait = displayHeight > displayWidth;
    const maxW = portrait ? shortLimit : longLimit;
    const maxH = portrait ? longLimit : shortLimit;

    const scale = Math.min(1, maxW / displayWidth, maxH / displayHeight);
    const targetWidth = makeEven(displayWidth * scale);
    const targetHeight = makeEven(displayHeight * scale);

    return [
        {
            size: 1080,
            targetWidth,
            targetHeight,
            crf: VIDEO_FFMPEG_CRF_1080,
            maxrate: '5M',
            bufsize: '10M',
            maxrateBps: 5_000_000,
        },
    ];
}

/**
 * Проверяет, подходит ли аудиопоток для прямого `-c:a copy` в веб-MP4.
 */
export function canFastPathAudio(meta) {
    if (!meta?.hasAudio) {
        return true;
    }
    const codec = String(meta.audioCodec || '')
        .trim()
        .toLowerCase();
    if (codec !== 'aac') {
        return false;
    }
    const channels = Number(meta.audioChannels);
    const sampleRate = Number(meta.audioSampleRate);
    const bitrate = Number(meta.audioBitrate);
    if (!Number.isFinite(channels) || channels <= 0 || channels > 2) {
        return false;
    }
    if (!Number.isFinite(sampleRate) || sampleRate <= 0 || sampleRate > 48000) {
        return false;
    }
    if (!Number.isFinite(bitrate) || bitrate <= 0 || bitrate > 256_000) {
        return false;
    }
    return true;
}

/**
 * Проверяет, можно ли собрать веб-вариант MP4 через Smart Fast-Path (`-c:v copy`)
 * вместо тяжёлого программного перекодирования libx264.
 */
export function canFastPathVideo(meta, targetSize = 1080, opts = {}) {
    const enabled = opts.enabled ?? VIDEO_FASTPATH_ENABLED;
    if (!enabled || !meta) {
        return false;
    }

    const maxBitrateMbps =
        opts.maxBitrateMbps ?? VIDEO_FASTPATH_MAX_BITRATE_MBPS;
    const maxBitrateBps = maxBitrateMbps * 1_000_000;

    if (
        String(meta.videoCodec || '')
            .trim()
            .toLowerCase() !== 'h264'
    ) {
        return false;
    }
    if (
        String(meta.pixFmt || '')
            .trim()
            .toLowerCase() !== 'yuv420p'
    ) {
        return false;
    }
    if (meta.isHdrOr10Bit) {
        return false;
    }

    const profile = String(meta.profile || '')
        .trim()
        .toLowerCase();
    if (!FASTPATH_PROFILES.has(profile)) {
        return false;
    }

    const level = Number(meta.level);
    if (!Number.isFinite(level) || level <= 0 || level > 42) {
        return false;
    }

    if (String(meta.sar || '1:1').trim() !== '1:1') {
        return false;
    }

    const fps = Number(meta.fps);
    if (!Number.isFinite(fps) || fps <= 0 || fps > 60) {
        return false;
    }

    const bitrate = Number(meta.videoBitrate);
    if (!Number.isFinite(bitrate) || bitrate <= 0 || bitrate > maxBitrateBps) {
        return false;
    }

    const w = Number(meta.displayWidth);
    const h = Number(meta.displayHeight);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
        return false;
    }

    const longLimit = targetSize === 1080 ? 1920 : 1280;
    const shortLimit = targetSize === 1080 ? 1080 : 720;
    const longSide = Math.max(w, h);
    const shortSide = Math.min(w, h);
    if (longSide > longLimit || shortSide > shortLimit) {
        return false;
    }

    return true;
}

export function computeRemuxTimeoutMs(fileSizeBytes = 0) {
    const sizeMB = Math.max(0, Number(fileSizeBytes) || 0) / (1024 * 1024);
    return Math.min(
        REMUX_TIMEOUT_MAX_MS,
        Math.max(REMUX_TIMEOUT_MIN_MS, Math.ceil(sizeMB * 300)),
    );
}

export function computeTranscodeTimeoutMs(durationSec = 0) {
    const dur = Math.max(0, Number(durationSec) || 0);
    return Math.min(
        TRANSCODE_TIMEOUT_MAX_MS,
        Math.max(VIDEO_TRANSCODE_TIMEOUT_MS, Math.ceil(dur * 6000)),
    );
}

function buildThreadArgs() {
    if (VIDEO_FFMPEG_THREADS === 0) {
        return ['-threads', '0'];
    }
    const n = String(VIDEO_FFMPEG_THREADS);
    return ['-threads', n, '-filter_threads', n, '-filter_complex_threads', n];
}

function createVideoAbortError() {
    const err = new Error('Video processing aborted');
    err.name = 'AbortError';
    return err;
}

function signalFfmpegProcessGroup(child, sig) {
    if (!child || child.exitCode !== null || !child.pid) {
        return;
    }
    if (process.platform !== 'win32') {
        try {
            process.kill(-child.pid, sig);
            return;
        } catch {
            // fallback to direct child signal
        }
    }
    try {
        child.kill(sig);
    } catch {
        // ignore
    }
}

function spawnFfmpegCommand(args) {
    const spawnOpts = {
        shell: false,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'ignore', 'pipe'],
    };
    if (process.platform === 'linux') {
        return spawn('nice', ['-n', '15', 'ffmpeg', ...args], spawnOpts);
    }
    return spawn('ffmpeg', args, spawnOpts);
}

export async function runFfmpegProcess(args, opts = {}) {
    const {
        timeoutMs = VIDEO_TRANSCODE_TIMEOUT_MS,
        signal = null,
        progressFilePath = null,
        durationSec = 0,
        onProgress = null,
        killGraceMs = KILL_GRACE_MS,
        spawnFn = spawnFfmpegCommand,
    } = opts;

    if (signal?.aborted) {
        throw createVideoAbortError();
    }

    return new Promise((resolve, reject) => {
        const child = spawnFn(args);
        let stderr = '';
        let settled = false;
        let terminating = false;
        let pendingError = null;
        let killTimer = null;
        let finalFallbackTimer = null;
        let timeoutTimer = null;
        let progressTimer = null;
        let lastPercent = -1;

        const clearAllTimers = () => {
            if (timeoutTimer) {
                clearTimeout(timeoutTimer);
                timeoutTimer = null;
            }
            if (killTimer) {
                clearTimeout(killTimer);
                killTimer = null;
            }
            if (finalFallbackTimer) {
                clearTimeout(finalFallbackTimer);
                finalFallbackTimer = null;
            }
            if (progressTimer) {
                clearInterval(progressTimer);
                progressTimer = null;
            }
            if (signal) {
                signal.removeEventListener('abort', onAbort);
            }
        };

        const finish = (err) => {
            if (settled) {
                return;
            }
            settled = true;
            clearAllTimers();
            if (err) {
                reject(err);
            } else {
                resolve();
            }
        };

        // Не вызываем finish() синхронно до закрытия процесса: сохраняем killTimer
        // для гарантированной эскалации SIGTERM -> SIGKILL и ждём фактического выхода,
        // чтобы не оставлять зависших orphan ffmpeg и открытых удалённых файлов в /tmp.
        const terminateChild = (reasonErr) => {
            if (!pendingError) {
                pendingError = reasonErr;
            }
            if (terminating || child.exitCode !== null) {
                return;
            }
            terminating = true;
            if (timeoutTimer) {
                clearTimeout(timeoutTimer);
                timeoutTimer = null;
            }
            if (progressTimer) {
                clearInterval(progressTimer);
                progressTimer = null;
            }
            signalFfmpegProcessGroup(child, 'SIGTERM');
            killTimer = setTimeout(() => {
                signalFfmpegProcessGroup(child, 'SIGKILL');
            }, killGraceMs);
            finalFallbackTimer = setTimeout(() => {
                finish(pendingError);
            }, killGraceMs + 2000);
            if (typeof finalFallbackTimer.unref === 'function') {
                finalFallbackTimer.unref();
            }
        };

        const onAbort = () => {
            terminateChild(createVideoAbortError());
        };

        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }

        if (timeoutMs > 0) {
            timeoutTimer = setTimeout(() => {
                const err = new Error(`ffmpeg timed out after ${timeoutMs}ms`);
                err.killed = true;
                terminateChild(err);
            }, timeoutMs);
            if (typeof timeoutTimer.unref === 'function') {
                timeoutTimer.unref();
            }
        }

        if (
            progressFilePath &&
            durationSec > 0 &&
            typeof onProgress === 'function'
        ) {
            let progressBusy = false;
            progressTimer = setInterval(async () => {
                if (progressBusy || settled) {
                    return;
                }
                progressBusy = true;
                try {
                    const text = await fs.readFile(progressFilePath, 'utf8');
                    const pct = parseFfmpegProgressPercent(text, durationSec);
                    if (pct !== null && pct !== lastPercent) {
                        lastPercent = pct;
                        await onProgress(pct);
                    }
                } catch {
                    // файл прогресса ещё не создан или дописывается
                } finally {
                    progressBusy = false;
                }
            }, PROGRESS_POLL_INTERVAL_MS);
            if (typeof progressTimer.unref === 'function') {
                progressTimer.unref();
            }
        }

        if (child.stderr) {
            child.stderr.on('data', (chunk) => {
                if (stderr.length < 16 * 1024) {
                    stderr += chunk.toString('utf8');
                }
            });
        }

        child.on('error', (err) => {
            if (err.code === 'ENOENT') {
                finish(
                    new Error(
                        'ffmpeg не установлен: пересоберите образ backend',
                    ),
                );
                return;
            }
            finish(pendingError || err);
        });

        child.on('close', (code, exitSignal) => {
            if (pendingError) {
                finish(pendingError);
                return;
            }
            if (code === 0) {
                finish(null);
            } else {
                const err = new Error(
                    `ffmpeg exited with code ${code ?? 'null'}${exitSignal ? ` (${exitSignal})` : ''}: ${stderr.trim()}`,
                );
                if (exitSignal) {
                    err.signal = exitSignal;
                    err.killed = true;
                }
                finish(err);
            }
        });
    });
}

export function parseFfmpegProgressPercent(progressText, durationSec) {
    if (!progressText || !Number.isFinite(durationSec) || durationSec <= 0) {
        return null;
    }
    const matches = [
        ...String(progressText).matchAll(
            /^(?:out_time_us|out_time_ms)=(\d+)/gm,
        ),
    ];
    if (matches.length === 0) {
        return null;
    }
    const lastUs = Number(matches[matches.length - 1][1]);
    if (!Number.isFinite(lastUs) || lastUs < 0) {
        return null;
    }
    const seconds = lastUs / 1_000_000;
    return Math.max(0, Math.min(99, Math.round((seconds / durationSec) * 100)));
}

const ISOBMFF_OUTPUT_EXTS = new Set(['.mp4', '.mov', '.m4v', '.3gp']);

function isIsoBmffOutput(outputPath, outputFormat = null) {
    if (outputFormat === 'mp4' || outputFormat === 'mov') {
        return true;
    }
    if (outputFormat === 'matroska' || outputFormat === 'webm') {
        return false;
    }
    const ext = path.extname(String(outputPath || '')).toLowerCase();
    return ISOBMFF_OUTPUT_EXTS.has(ext);
}

const FS_CAP_TRUNCATION_MARGIN_BYTES = 65_536;

/**
 * Ограничение размера вывода при -c copy ремуксе (защита от MP4 stco amplification bomb).
 * При перекодировании аудио (AAC 128k) добавляет запас ~24 КБ/с, чтобы длинные
 * низкобитрейтные видео не обрезались флагом -fs.
 */
export function computeRemuxOutputByteCap(
    fileSizeBytes = 0,
    { audioReencodeDurationSec = 0 } = {},
) {
    const size = Number(fileSizeBytes);
    if (!Number.isFinite(size) || size <= 0) {
        return 0;
    }
    const minCap = 50 * 1024 * 1024;
    const maxCap = 16 * 1024 * 1024 * 1024;
    const dur = Number(audioReencodeDurationSec);
    const audioHeadroom =
        Number.isFinite(dur) && dur > 0 ? Math.ceil(dur * 24_000) : 0;
    return Math.min(
        maxCap,
        Math.max(minCap, Math.ceil(size * 1.25) + audioHeadroom),
    );
}

function resolveRemuxFsCap(
    fileSizeBytes = 0,
    { maxOutputBytes = 0, audioReencodeDurationSec = 0 } = {},
) {
    const explicit = Number(maxOutputBytes);
    if (Number.isFinite(explicit) && explicit > 0) {
        return Math.floor(explicit);
    }
    return computeRemuxOutputByteCap(fileSizeBytes, {
        audioReencodeDurationSec,
    });
}

async function assertOutputWithinFsCap(outputPath, fsCapBytes, label) {
    const stat = await fs.stat(outputPath);
    if (!stat.size) {
        await fs.unlink(outputPath).catch(() => {});
        throw new Error(`${label} produced empty file`);
    }
    if (
        fsCapBytes > 0 &&
        stat.size >= Math.max(1, fsCapBytes - FS_CAP_TRUNCATION_MARGIN_BYTES)
    ) {
        await fs.unlink(outputPath).catch(() => {});
        throw new Error(
            `${label} hit -fs output size ceiling (${stat.size} bytes >= ${fsCapBytes} byte cap); truncated output deleted`,
        );
    }
    return stat;
}

/**
 * Битстрим-фильтр удаления SEI user_data_unregistered (DJI/экшн-камеры/GPS-телеметрия)
 * при -c copy:
 * - H.264: удаляются все SEI (NAL type 6);
 * - SDR HEVC: удаляются PREFIX_SEI и SUFFIX_SEI (NAL 39|40);
 * - 10-bit/HDR HEVC: удаляется SUFFIX_SEI (NAL 40), а PREFIX_SEI (NAL 39)
 *   сохраняется в архивном оригинале ради HDR10 MDCV/CLL mastering-метаданных
 *   (веб-версия HDR HEVC всегда перекодируется в SDR H.264 без стороннего SEI).
 */
export function buildSeiStripBsfArgs(meta, { stripSei = true } = {}) {
    if (!stripSei) {
        return [];
    }
    const codec = String(meta?.videoCodec || '')
        .trim()
        .toLowerCase();
    if (codec === 'h264') {
        return ['-bsf:v', 'filter_units=remove_types=6'];
    }
    if (codec === 'hevc') {
        return [
            '-bsf:v',
            meta?.isHdrOr10Bit
                ? 'filter_units=remove_types=40'
                : 'filter_units=remove_types=39|40',
        ];
    }
    return [];
}

/**
 * Беспотерьный ремукс оригинала видео для удаления GPS, гео-тегов, SEI-телеметрии и
 * не-AV потоков телеметрии/вложений (M6) с fail-closed проверкой через ffprobe + MP4 box-walker.
 * Архивный оригинал скачивается целиком (не стримится), поэтому +faststart
 * по умолчанию не используется — включается только через { faststart: true } для single-remux fast-path.
 */
export function buildOriginalStripArgs(
    inputPath,
    outputPath,
    meta,
    {
        forceDisplayRotation = false,
        forceRotateTag = false,
        outputFormat = null,
        fileSizeBytes = 0,
        faststart = false,
        stripSei = true,
        maxOutputBytes = 0,
    } = {},
) {
    const args = [
        '-nostdin',
        '-hide_banner',
        '-y',
        '-protocol_whitelist',
        'file',
    ];

    // -display_rotation — входная опция (должна идти ДО -i), переносит legacy rotate-тег
    // в Display Matrix side data, т.к. -metadata:s:v:0 rotate=... удалён в новых FFmpeg.
    const applyDisplayRotation =
        meta.rotation !== 0 &&
        (meta.rotationSource === 'tag' ||
            forceDisplayRotation ||
            forceRotateTag);
    if (applyDisplayRotation) {
        args.push(
            '-display_rotation:v:0',
            formatDisplayRotationArg(meta.rotation),
        );
    }

    args.push('-f', meta.demuxer);
    if (meta.demuxer === 'mov') {
        args.push('-enable_drefs', '0');
    }

    args.push(
        '-i',
        inputPath,
        '-map',
        '0:V:0',
        '-map',
        '0:a:0?',
        '-dn',
        '-sn',
        '-c',
        'copy',
        ...buildSeiStripBsfArgs(meta, { stripSei }),
        '-map_metadata',
        '-1',
        '-map_metadata:s',
        '-1',
        '-map_chapters',
        '-1',
        '-fflags',
        '+bitexact',
    );

    if (faststart) {
        args.push('-movflags', '+faststart');
    }

    const remuxByteCap = resolveRemuxFsCap(fileSizeBytes, { maxOutputBytes });
    if (remuxByteCap > 0) {
        args.push('-fs', String(remuxByteCap));
    }

    const resolvedOutputFormat =
        outputFormat ||
        resolveOriginalContainerFormat(meta, path.extname(outputPath))
            .outputFormat;
    if (resolvedOutputFormat) {
        args.push('-f', resolvedOutputFormat);
    }

    args.push('-threads', String(VIDEO_FFMPEG_THREADS), '--', outputPath);
    return args;
}

export async function stripVideoOriginalMetadata(
    inputPath,
    outputPath,
    meta,
    opts = {},
) {
    const outputFormat = opts.outputFormat || null;
    const faststart = Boolean(opts.faststart);
    const stripSei = opts.stripSei !== false;
    let fileSizeBytes = opts.fileSizeBytes;
    if (!Number.isFinite(fileSizeBytes)) {
        const stat = await fs.stat(inputPath).catch(() => null);
        fileSizeBytes = stat?.size || 0;
    }
    const maxOutputBytes = opts.maxOutputBytes || 0;
    const fsCapBytes = resolveRemuxFsCap(fileSizeBytes, { maxOutputBytes });
    const timeoutMs = opts.timeoutMs ?? computeRemuxTimeoutMs(fileSizeBytes);
    const outIsIsoBmff = isIsoBmffOutput(outputPath, outputFormat);
    const outDemuxer = outIsIsoBmff ? 'mov' : 'matroska';

    const args = buildOriginalStripArgs(inputPath, outputPath, meta, {
        outputFormat,
        fileSizeBytes,
        faststart,
        stripSei,
        maxOutputBytes,
    });
    await runFfmpegProcess(args, {
        timeoutMs,
        signal: opts.signal,
    });
    await assertOutputWithinFsCap(
        outputPath,
        fsCapBytes,
        'Original metadata strip remux',
    );

    const assertCleanOutput = async (probe, phaseLabel) => {
        const loc = findLocationMetadata(probe);
        if (loc.hasLocation) {
            await fs.unlink(outputPath).catch(() => {});
            throw markPrivacyFailClosed(
                new Error(
                    `Fail-closed GPS strip verification failed (${phaseLabel}): remaining tags=${loc.locationKeys.join(',')}, nonAvStreams=${loc.nonAvStreamCount}`,
                ),
            );
        }
        if (outIsIsoBmff) {
            const boxCheck = await inspectMp4LocationBoxes(outputPath);
            if (!boxCheck.safeToSkipRemux) {
                await fs.unlink(outputPath).catch(() => {});
                throw markPrivacyFailClosed(
                    new Error(
                        `Fail-closed GPS strip verification failed (${phaseLabel} box-walker): ${boxCheck.reason}`,
                    ),
                );
            }
        }
    };

    const pickPrimaryVideoStream = (probe) =>
        (probe?.streams || []).find(
            (s) =>
                String(s?.codec_type || '').toLowerCase() === 'video' &&
                Number(s?.disposition?.attached_pic || 0) !== 1,
        );

    let afterProbe = await ffprobeJson(outputPath, {
        demuxer: outDemuxer,
        signal: opts.signal,
    });
    await assertCleanOutput(afterProbe, 'initial');

    // Проверяем сохранение поворота; при необходимости повторяем с явным -display_rotation
    let afterRotation = extractVideoRotation(
        pickPrimaryVideoStream(afterProbe),
    ).rotation;
    if (meta.rotation !== 0 && afterRotation !== meta.rotation) {
        const retryArgs = buildOriginalStripArgs(inputPath, outputPath, meta, {
            forceDisplayRotation: true,
            outputFormat,
            fileSizeBytes,
            faststart,
            stripSei,
            maxOutputBytes,
        });
        await runFfmpegProcess(retryArgs, {
            timeoutMs,
            signal: opts.signal,
        });
        await assertOutputWithinFsCap(
            outputPath,
            fsCapBytes,
            'Original metadata strip remux (rotation retry)',
        );
        afterProbe = await ffprobeJson(outputPath, {
            demuxer: outDemuxer,
            signal: opts.signal,
        });
        await assertCleanOutput(afterProbe, 'rotation retry');

        afterRotation = extractVideoRotation(
            pickPrimaryVideoStream(afterProbe),
        ).rotation;
        if (afterRotation !== meta.rotation) {
            await fs.unlink(outputPath).catch(() => {});
            throw new Error(
                `Fail-closed rotation preservation failed: expected ${meta.rotation}, got ${afterRotation}`,
            );
        }
    }

    return outputPath;
}

/**
 * Беспотерьный ремукс контейнера при нормализации расширения (например .3gp HEVC -> .mp4
 * или Matroska .mp4 -> .mkv/.webm), когда STRIP_GPS_ON_UPLOAD=false.
 */
export async function remuxNormalizedContainer(
    inputPath,
    outputPath,
    meta,
    opts = {},
) {
    let fileSizeBytes = opts.fileSizeBytes;
    if (!Number.isFinite(fileSizeBytes)) {
        const stat = await fs.stat(inputPath).catch(() => null);
        fileSizeBytes = stat?.size || 0;
    }
    const maxOutputBytes = opts.maxOutputBytes || 0;
    const fsCapBytes = resolveRemuxFsCap(fileSizeBytes, { maxOutputBytes });
    const timeoutMs = opts.timeoutMs ?? computeRemuxTimeoutMs(fileSizeBytes);
    const resolvedOutputFormat =
        opts.outputFormat ||
        resolveOriginalContainerFormat(meta, path.extname(outputPath))
            .outputFormat;
    const outDemuxer = isIsoBmffOutput(outputPath, resolvedOutputFormat)
        ? 'mov'
        : 'matroska';

    const buildNormArgs = (forceDisplayRotation = false) => {
        const args = [
            '-nostdin',
            '-hide_banner',
            '-y',
            '-protocol_whitelist',
            'file',
        ];
        if (
            meta.rotation !== 0 &&
            (meta.rotationSource === 'tag' || forceDisplayRotation)
        ) {
            args.push(
                '-display_rotation:v:0',
                formatDisplayRotationArg(meta.rotation),
            );
        }
        args.push('-f', meta.demuxer);
        if (meta.demuxer === 'mov') {
            args.push('-enable_drefs', '0');
        }
        args.push(
            '-i',
            inputPath,
            '-map',
            '0:V:0',
            '-map',
            '0:a:0?',
            '-dn',
            '-sn',
            '-c',
            'copy',
        );
        if (fsCapBytes > 0) {
            args.push('-fs', String(fsCapBytes));
        }
        if (resolvedOutputFormat) {
            args.push('-f', resolvedOutputFormat);
        }
        args.push('-threads', String(VIDEO_FFMPEG_THREADS), '--', outputPath);
        return args;
    };

    await runFfmpegProcess(buildNormArgs(false), {
        timeoutMs,
        signal: opts.signal,
    });
    await assertOutputWithinFsCap(
        outputPath,
        fsCapBytes,
        'Container normalization',
    );

    if (meta.rotation !== 0) {
        const pickPrimaryVideoStream = (probe) =>
            (probe?.streams || []).find(
                (s) =>
                    String(s?.codec_type || '').toLowerCase() === 'video' &&
                    Number(s?.disposition?.attached_pic || 0) !== 1,
            );
        let afterProbe = await ffprobeJson(outputPath, {
            demuxer: outDemuxer,
            signal: opts.signal,
        });
        let afterRotation = extractVideoRotation(
            pickPrimaryVideoStream(afterProbe),
        ).rotation;
        if (afterRotation !== meta.rotation) {
            await runFfmpegProcess(buildNormArgs(true), {
                timeoutMs,
                signal: opts.signal,
            });
            await assertOutputWithinFsCap(
                outputPath,
                fsCapBytes,
                'Container normalization (rotation retry)',
            );
            afterProbe = await ffprobeJson(outputPath, {
                demuxer: outDemuxer,
                signal: opts.signal,
            });
            afterRotation = extractVideoRotation(
                pickPrimaryVideoStream(afterProbe),
            ).rotation;
            if (afterRotation !== meta.rotation) {
                await fs.unlink(outputPath).catch(() => {});
                throw new Error(
                    `Fail-closed container normalization rotation failed: expected ${meta.rotation}, got ${afterRotation}`,
                );
            }
        }
    }

    return outputPath;
}

/**
 * Аргументы Smart Fast-Path: быстрый ремукс веб-совместимого H.264 в MP4
 * с +faststart и полной очисткой GPS/SEI/метаданных (либо сохранением метаданных при stripMetadata=false).
 */
export function buildFastPathRemuxArgs(
    inputPath,
    outputPath,
    meta,
    {
        forceDisplayRotation = false,
        fileSizeBytes = 0,
        stripMetadata = true,
        stripSei = true,
        maxOutputBytes = 0,
    } = {},
) {
    const audioCopied = canFastPathAudio(meta);
    const shouldStripMetadata = stripMetadata !== false;
    const shouldStripSei = shouldStripMetadata && stripSei !== false;
    const args = [
        '-nostdin',
        '-hide_banner',
        '-y',
        '-protocol_whitelist',
        'file',
    ];

    if (
        meta.rotation !== 0 &&
        (meta.rotationSource === 'tag' || forceDisplayRotation)
    ) {
        args.push(
            '-display_rotation:v:0',
            formatDisplayRotationArg(meta.rotation),
        );
    }

    args.push('-f', meta.demuxer);
    if (meta.demuxer === 'mov') {
        args.push('-enable_drefs', '0');
    }

    const durationSec = Math.max(
        0,
        Number(meta?.duration ?? meta?.durationSec) || 0,
    );
    const remuxByteCap = resolveRemuxFsCap(fileSizeBytes, {
        maxOutputBytes,
        audioReencodeDurationSec:
            meta?.hasAudio && !audioCopied ? durationSec : 0,
    });

    const metadataArgs = shouldStripMetadata
        ? [
              '-map_metadata',
              '-1',
              '-map_metadata:s',
              '-1',
              '-map_chapters',
              '-1',
              '-fflags',
              '+bitexact',
              '-movflags',
              '+faststart',
          ]
        : [
              '-map_metadata',
              '0',
              '-map_metadata:s',
              '0',
              '-movflags',
              '+use_metadata_tags+faststart',
          ];

    args.push(
        '-i',
        inputPath,
        '-map',
        '0:V:0',
        ...(meta.hasAudio ? ['-map', '0:a:0?'] : ['-an']),
        '-dn',
        '-sn',
        '-c:v',
        'copy',
        ...buildSeiStripBsfArgs(meta, { stripSei: shouldStripSei }),
        ...(meta.hasAudio
            ? audioCopied
                ? ['-c:a', 'copy']
                : ['-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '48000']
            : []),
        ...metadataArgs,
        ...(remuxByteCap > 0 ? ['-fs', String(remuxByteCap)] : []),
        '-threads',
        String(VIDEO_FFMPEG_THREADS),
        '-f',
        'mp4',
        '--',
        outputPath,
    );

    return { args, audioCopied, fsCapBytes: remuxByteCap };
}

/**
 * Smart Fast-Path для веб-версии видео: копирует H.264 видеопоток без перекодирования,
 * гарантируя удаление GPS/SEI/метаданных (при stripMetadata !== false) и сохранение поворота.
 */
export async function remuxWebVideoRendition(
    inputPath,
    outputPath,
    meta,
    opts = {},
) {
    let fileSizeBytes = opts.fileSizeBytes;
    if (!Number.isFinite(fileSizeBytes)) {
        const stat = await fs.stat(inputPath).catch(() => null);
        fileSizeBytes = stat?.size || 0;
    }
    const maxOutputBytes = opts.maxOutputBytes || 0;
    const timeoutMs = opts.timeoutMs ?? computeRemuxTimeoutMs(fileSizeBytes);
    const stripMetadata = opts.stripMetadata !== false;
    const stripSei = stripMetadata && opts.stripSei !== false;

    const { args, audioCopied, fsCapBytes } = buildFastPathRemuxArgs(
        inputPath,
        outputPath,
        meta,
        { fileSizeBytes, stripMetadata, stripSei, maxOutputBytes },
    );
    await runFfmpegProcess(args, {
        timeoutMs,
        signal: opts.signal,
    });
    let stat = await assertOutputWithinFsCap(
        outputPath,
        fsCapBytes,
        'Fast-path remux',
    );

    const pickPrimaryVideoStream = (probe) =>
        (probe?.streams || []).find(
            (s) =>
                String(s?.codec_type || '').toLowerCase() === 'video' &&
                Number(s?.disposition?.attached_pic || 0) !== 1,
        );

    const assertClean = async (probe, phase) => {
        if (!stripMetadata) {
            return;
        }
        const loc = findLocationMetadata(probe);
        if (loc.hasLocation) {
            await fs.unlink(outputPath).catch(() => {});
            throw markPrivacyFailClosed(
                new Error(
                    `Fail-closed fast-path GPS verification failed (${phase}): remaining tags=${loc.locationKeys.join(',')}, nonAvStreams=${loc.nonAvStreamCount}`,
                ),
            );
        }
        const boxCheck = await inspectMp4LocationBoxes(outputPath);
        if (!boxCheck.safeToSkipRemux) {
            await fs.unlink(outputPath).catch(() => {});
            throw markPrivacyFailClosed(
                new Error(
                    `Fail-closed fast-path GPS verification failed (${phase} box-walker): ${boxCheck.reason}`,
                ),
            );
        }
    };

    let afterProbe = await ffprobeJson(outputPath, {
        demuxer: 'mov',
        signal: opts.signal,
    });
    await assertClean(afterProbe, 'initial');

    let afterRotation = extractVideoRotation(
        pickPrimaryVideoStream(afterProbe),
    ).rotation;
    if (meta.rotation !== 0 && afterRotation !== meta.rotation) {
        const retry = buildFastPathRemuxArgs(inputPath, outputPath, meta, {
            forceDisplayRotation: true,
            fileSizeBytes,
            stripMetadata,
            stripSei,
            maxOutputBytes,
        });
        await runFfmpegProcess(retry.args, {
            timeoutMs,
            signal: opts.signal,
        });
        stat = await assertOutputWithinFsCap(
            outputPath,
            retry.fsCapBytes,
            'Fast-path remux (rotation retry)',
        );
        afterProbe = await ffprobeJson(outputPath, {
            demuxer: 'mov',
            signal: opts.signal,
        });
        await assertClean(afterProbe, 'rotation retry');

        afterRotation = extractVideoRotation(
            pickPrimaryVideoStream(afterProbe),
        ).rotation;
        if (afterRotation !== meta.rotation) {
            await fs.unlink(outputPath).catch(() => {});
            throw new Error(
                `Fail-closed fast-path rotation preservation failed: expected ${meta.rotation}, got ${afterRotation}`,
            );
        }
    }

    return { size: stat.size, audioCopied };
}

export function chooseCoverSeekSeconds(durationSec) {
    const dur = Number(durationSec);
    if (!Number.isFinite(dur) || dur <= 0.5) {
        return 0;
    }
    if (dur >= 3) {
        return 2;
    }
    return Number((dur * 0.25).toFixed(2));
}

export function buildCoverExtractArgs(inputPath, outputPath, meta, ss = 0) {
    const args = [
        '-nostdin',
        '-hide_banner',
        '-y',
        '-protocol_whitelist',
        'file',
    ];
    if (ss > 0) {
        args.push('-ss', String(ss));
    }
    if (meta.rotation !== 0 && meta.rotationSource === 'tag') {
        args.push(
            '-display_rotation:v:0',
            formatDisplayRotationArg(meta.rotation),
        );
    }
    const scaleFilter =
        meta?.sar && String(meta.sar).trim() !== '1:1'
            ? 'scale=min(400\\,trunc(iw*sar/2)*2):-2:flags=bilinear,setsar=1'
            : 'scale=min(400\\,iw):-2:flags=bilinear';
    args.push('-f', meta.demuxer);
    if (meta.demuxer === 'mov') {
        args.push('-enable_drefs', '0');
    }
    args.push(
        '-i',
        inputPath,
        '-map',
        '0:V:0',
        '-an',
        '-sn',
        '-dn',
        '-vf',
        scaleFilter,
        '-frames:v',
        '1',
        ...buildThreadArgs(),
        '--',
        outputPath,
    );
    return args;
}

/** Извлекает 1 масштабированный кадр (<=400px) из видео (по умолчанию ~2с, fallback на 0с). */
export async function extractVideoCoverFrame(
    inputPath,
    outputPath,
    meta,
    opts = {},
) {
    const seekSec = chooseCoverSeekSeconds(meta.duration);
    const attempts = seekSec > 0 ? [seekSec, 0] : [0];

    for (const ss of attempts) {
        await fs.unlink(outputPath).catch(() => {});
        const args = buildCoverExtractArgs(inputPath, outputPath, meta, ss);

        try {
            await runFfmpegProcess(args, {
                timeoutMs: opts.timeoutMs ?? COVER_TIMEOUT_MS,
                signal: opts.signal,
            });
            const stat = await fs.stat(outputPath);
            if (stat.size > 0) {
                return outputPath;
            }
        } catch (err) {
            if (ss === 0) {
                throw err;
            }
        }
    }

    throw new Error('Failed to extract cover frame from video');
}

export function computeOutputByteCap(durationSec, maxrateBps) {
    const dur = Math.max(1, Number(durationSec) || 60);
    const bytesPerSec = (Number(maxrateBps) || 5_000_000) / 8 + 32_000;
    const estimated = Math.ceil(dur * bytesPerSec * 1.5);
    const minCap = 50 * 1024 * 1024;
    const maxCap = Math.round(4.5 * 1024 * 1024 * 1024); // 4.5 GiB ceiling per rendition
    return Math.min(maxCap, Math.max(minCap, estimated));
}

export function buildTranscodeArgs(
    inputPath,
    outputPath,
    meta,
    rendition,
    progressFilePath,
    { stripMetadata = true } = {},
) {
    const shouldStripMetadata = stripMetadata !== false;
    const maxOutputBytes = computeOutputByteCap(
        meta.duration,
        rendition.maxrateBps,
    );

    const args = [
        '-nostdin',
        '-hide_banner',
        '-y',
        '-protocol_whitelist',
        'file',
    ];

    if (meta.rotation !== 0 && meta.rotationSource === 'tag') {
        args.push(
            '-display_rotation:v:0',
            formatDisplayRotationArg(meta.rotation),
        );
    }

    args.push('-f', meta.demuxer);
    if (meta.demuxer === 'mov') {
        args.push('-enable_drefs', '0');
    }

    const metadataArgs = shouldStripMetadata
        ? [
              '-map_metadata',
              '-1',
              '-map_metadata:s',
              '-1',
              '-map_chapters',
              '-1',
              '-fflags',
              '+bitexact',
              '-movflags',
              '+faststart',
          ]
        : [
              '-map_metadata',
              '0',
              '-map_metadata:s',
              '0',
              '-movflags',
              '+use_metadata_tags+faststart',
          ];

    args.push(
        '-i',
        inputPath,
        '-map',
        '0:V:0',
        ...(meta.hasAudio ? ['-map', '0:a:0?'] : ['-an']),
        '-sn',
        '-dn',
        '-c:v',
        'libx264',
        '-profile:v',
        'high',
        '-level:v',
        '4.1',
        '-pix_fmt',
        'yuv420p',
        ...(meta.isHdrOr10Bit
            ? [
                  '-colorspace',
                  'bt709',
                  '-color_primaries',
                  'bt709',
                  '-color_trc',
                  'bt709',
              ]
            : []),
        '-preset',
        VIDEO_FFMPEG_PRESET,
        '-crf',
        String(rendition.crf),
        '-maxrate',
        rendition.maxrate,
        '-bufsize',
        rendition.bufsize,
        '-x264-params',
        'rc-lookahead=12:ref=2:bframes=2',
        '-vf',
        `scale=${rendition.targetWidth}:${rendition.targetHeight}:flags=bilinear,setsar=1`,
        '-fpsmax',
        '60',
        ...(meta.hasAudio
            ? ['-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '48000']
            : []),
        ...metadataArgs,
        ...buildThreadArgs(),
        '-max_muxing_queue_size',
        '256',
        '-fs',
        String(maxOutputBytes),
        '-progress',
        progressFilePath,
        '-nostats',
        '-f',
        'mp4',
        '--',
        outputPath,
    );

    return args;
}

/**
 * Перекодирование в веб-вариант MP4 (H.264 + AAC, faststart, без метаданных по умолчанию).
 * Прогресс пишется в локальный временный файл внутри jobDir (без pipe-протокола).
 */
export async function transcodeVideoRendition(
    inputPath,
    outputPath,
    meta,
    rendition,
    opts = {},
) {
    const progressFilePath = path.join(
        path.dirname(outputPath),
        `progress_${rendition.size}.txt`,
    );
    const maxOutputBytes = computeOutputByteCap(
        meta.duration,
        rendition.maxrateBps,
    );
    const stripMetadata = opts.stripMetadata !== false;
    const args = buildTranscodeArgs(
        inputPath,
        outputPath,
        meta,
        rendition,
        progressFilePath,
        { stripMetadata },
    );

    try {
        await runFfmpegProcess(args, {
            timeoutMs:
                opts.timeoutMs ?? computeTranscodeTimeoutMs(meta.duration),
            signal: opts.signal,
            progressFilePath,
            durationSec: meta.duration,
            onProgress: opts.onProgress,
        });
        const stat = await assertOutputWithinFsCap(
            outputPath,
            maxOutputBytes,
            `Transcoded output (${rendition.size}p)`,
        );
        return { size: stat.size };
    } finally {
        await fs.unlink(progressFilePath).catch(() => {});
    }
}

/**
 * Точный пиковый бюджет свободного места на диске для обработки видео:
 * - при ремуксе: 2.05× исходника (исходник + копия) + MIN_TMP_FREE_BYTES;
 * - без ремукса: исходник + крупнейший веб-вариант + MIN_TMP_FREE_BYTES.
 */
export function computeRequiredTmpBytes(
    fileSize = 0,
    { needsRemux = true, estimatedRenditionBytes = 0 } = {},
) {
    const size = Math.max(0, Number(fileSize) || 0);
    const rendition = Math.max(0, Number(estimatedRenditionBytes) || 0);
    if (needsRemux) {
        return Math.max(
            MIN_TMP_FREE_BYTES,
            Math.ceil(size * 2.05) + MIN_TMP_FREE_BYTES,
        );
    }
    return Math.max(
        MIN_TMP_FREE_BYTES,
        Math.ceil(size + rendition) + MIN_TMP_FREE_BYTES,
    );
}

/** Проверка свободного места во временной папке до загрузки/транскода. */
export async function checkTmpDiskSpace(
    requiredBytesInput = 0,
    tmpDirOrOpts = os.tmpdir(),
    maybeOpts = null,
) {
    const tmpDir =
        typeof tmpDirOrOpts === 'string' ? tmpDirOrOpts : os.tmpdir();
    const opts =
        tmpDirOrOpts && typeof tmpDirOrOpts === 'object'
            ? tmpDirOrOpts
            : maybeOpts && typeof maybeOpts === 'object'
              ? maybeOpts
              : {};
    const minFreeBytes =
        Number.isFinite(Number(opts.minFreeBytes)) &&
        Number(opts.minFreeBytes) >= 0
            ? Number(opts.minFreeBytes)
            : MIN_TMP_FREE_BYTES;
    const requiredBytes = Math.max(
        minFreeBytes,
        Math.ceil(Math.max(0, Number(requiredBytesInput) || 0)),
    );

    if (typeof fs.statfs !== 'function') {
        return { ok: true, freeBytes: null, requiredBytes };
    }
    const stat = await fs.statfs(tmpDir);
    const freeBytes = Number(stat.bavail) * Number(stat.bsize);
    return {
        ok: !Number.isFinite(freeBytes) || freeBytes >= requiredBytes,
        freeBytes,
        requiredBytes,
    };
}

export const WORKER_ORPHAN_TMP_RE = /^(?:gallery-video-|gallery-decode-)/;
export const UPLOAD_ORPHAN_TMP_RE = /^gallery-(?:upload|drop)-/;
const ORPHAN_TMP_RE =
    /^(?:gallery-video-|gallery-decode-|gallery-upload-|gallery-drop-)/;

const activeTempDirs = new Set();

function normalizeTempDirPath(dirPath) {
    if (!dirPath || typeof dirPath !== 'string') {
        return '';
    }
    return path.resolve(dirPath);
}

export function registerActiveTempDir(dirPath) {
    const normalized = normalizeTempDirPath(dirPath);
    if (normalized) {
        activeTempDirs.add(normalized);
    }
}

export function unregisterActiveTempDir(dirPath) {
    const normalized = normalizeTempDirPath(dirPath);
    if (normalized) {
        activeTempDirs.delete(normalized);
    }
}

export function isActiveTempDir(dirPath) {
    const normalized = normalizeTempDirPath(dirPath);
    return Boolean(normalized && activeTempDirs.has(normalized));
}

async function getLatestDirMtimeMs(dirPath, dirMtimeMs, depth = 0) {
    let latest = dirMtimeMs;
    if (depth > 3) {
        return latest;
    }
    let children;
    try {
        children = await fs.readdir(dirPath);
    } catch {
        return latest;
    }
    for (const child of children) {
        const childPath = path.join(dirPath, child);
        try {
            const childStat = await fs.stat(childPath);
            if (childStat.mtimeMs > latest) {
                latest = childStat.mtimeMs;
            }
            if (childStat.isDirectory()) {
                const subLatest = await getLatestDirMtimeMs(
                    childPath,
                    childStat.mtimeMs,
                    depth + 1,
                );
                if (subLatest > latest) {
                    latest = subLatest;
                }
            }
        } catch {
            // файл мог исчезнуть параллельно
        }
    }
    return latest;
}

/** Удаляет зависшие временные папки после аварийного завершения (OOM/SIGKILL). */
export async function cleanupOrphanTempDirs(
    maxAgeMs = 60 * 60 * 1000,
    tmpDir = os.tmpdir(),
    opts = {},
) {
    const pattern =
        opts?.pattern instanceof RegExp ? opts.pattern : ORPHAN_TMP_RE;
    const extraActiveSet = new Set();
    if (opts?.activeTempDirs) {
        for (const dir of opts.activeTempDirs) {
            const normalized = normalizeTempDirPath(dir);
            if (normalized) {
                extraActiveSet.add(normalized);
            }
        }
    }
    const isProtected = (dirPath) => {
        const normalized = normalizeTempDirPath(dirPath);
        return Boolean(
            normalized &&
                (activeTempDirs.has(normalized) ||
                    extraActiveSet.has(normalized)),
        );
    };

    let removed = 0;
    try {
        const entries = await fs.readdir(tmpDir);
        const now =
            Number.isFinite(Number(opts?.now)) && Number(opts.now) > 0
                ? Number(opts.now)
                : Date.now();
        for (const name of entries) {
            if (!pattern.test(name)) {
                continue;
            }
            const fullPath = path.join(tmpDir, name);
            if (isProtected(fullPath)) {
                continue;
            }
            try {
                const stat = await fs.stat(fullPath);
                let latestMtimeMs = stat.mtimeMs;
                if (maxAgeMs > 0 && stat.isDirectory()) {
                    latestMtimeMs = await getLatestDirMtimeMs(
                        fullPath,
                        stat.mtimeMs,
                    );
                }
                if (isProtected(fullPath)) {
                    continue;
                }
                if (maxAgeMs <= 0 || now - latestMtimeMs >= maxAgeMs) {
                    await fs.rm(fullPath, { recursive: true, force: true });
                    removed += 1;
                }
            } catch {
                // файл мог уже исчезнуть
            }
        }
    } catch {
        // не критично
    }
    return removed;
}
