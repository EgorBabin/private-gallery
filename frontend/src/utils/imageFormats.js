import { formatBytes, t } from '../i18n/index.js';

// Форматы, которые принимает загрузка (список совпадает с
// backend/utils/sourceDecoder.js и backend/utils/videoProcessor.js).
// Для RAW и части видеоконтейнеров браузер может не знать MIME-тип,
// поэтому проверка выполняется по расширению с fallback на MIME.

const WEB_IMAGE_EXTENSIONS = [
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.avif',
  '.gif',
  '.tif',
  '.tiff',
];
const HEIF_EXTENSIONS = ['.heic', '.heif', '.hif'];
const RAW_EXTENSIONS = [
  '.arw',
  '.srf',
  '.sr2',
  '.cr2',
  '.cr3',
  '.crw',
  '.nef',
  '.nrw',
  '.dng',
  '.raf',
  '.orf',
  '.rw2',
  '.pef',
  '.srw',
  '.x3f',
  '.3fr',
  '.iiq',
  '.mrw',
  '.erf',
  '.kdc',
  '.dcr',
  '.mos',
  '.rwl',
  '.raw',
];
export const IMAGE_UPLOAD_EXTENSIONS = [
  ...WEB_IMAGE_EXTENSIONS,
  ...HEIF_EXTENSIONS,
  ...RAW_EXTENSIONS,
];

export const VIDEO_UPLOAD_EXTENSIONS = [
  '.mp4',
  '.mov',
  '.m4v',
  '.webm',
  '.mkv',
  '.3gp',
];

// Браузеры умеют показывать не все форматы: TIFF, HEIC (кроме Safari) и RAW
// в превью перед загрузкой показываются плашкой с расширением.
const BROWSER_PREVIEW_EXTENSIONS = [
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.avif',
  '.gif',
];

const BROWSER_PREVIEW_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/avif',
  'image/gif',
];

const BROWSER_PREVIEW_VIDEO_EXTENSIONS = ['.mp4', '.mov', '.m4v', '.webm'];

/** Значение атрибута accept для изображений и обложек. */
export const UPLOAD_ACCEPT = [
  'image/*',
  ...HEIF_EXTENSIONS,
  ...RAW_EXTENSIONS,
].join(',');

export const COVER_UPLOAD_ACCEPT = UPLOAD_ACCEPT;

/** Значение атрибута accept для единой загрузки фото и видео. */
export const MEDIA_UPLOAD_ACCEPT = [
  UPLOAD_ACCEPT,
  'video/*',
  ...VIDEO_UPLOAD_EXTENSIONS,
].join(',');

export function fileExtension(file) {
  const name = String(file?.name || '').trim();
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot).toLowerCase() : '';
}

// файл без расширения принимается по MIME-типу, как и на сервере
const UPLOAD_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/avif',
  'image/gif',
  'image/tiff',
  'image/heic',
  'image/heif',
  'image/heic-sequence',
  'image/heif-sequence',
  'image/x-adobe-dng',
];

const VIDEO_UPLOAD_MIME_TYPES = [
  'video/mp4',
  'video/quicktime',
  'video/x-m4v',
  'video/webm',
  'video/x-matroska',
  'video/3gpp',
];

function normalizeAllowedExtensions(list, fallback) {
  if (!Array.isArray(list) || list.length === 0) {
    return fallback;
  }
  return list.map((ext) => {
    const clean = String(ext || '')
      .trim()
      .toLowerCase();
    return clean.startsWith('.') ? clean : `.${clean}`;
  });
}

const AMBIGUOUS_FALLBACK_EXTENSIONS = new Set([
  '.tmp',
  '.temp',
  '.part',
  '.download',
  '.bin',
  '.dat',
  '.file',
  '.cache',
]);

const NUMERIC_DOT_SUFFIX_RE = /^\.\d+(?:[_-]\d+)*$/;

function isAmbiguousFallbackExtension(ext) {
  if (!ext) {
    return true;
  }
  return (
    AMBIGUOUS_FALLBACK_EXTENSIONS.has(ext) || NUMERIC_DOT_SUFFIX_RE.test(ext)
  );
}

function normalizeMimeType(file) {
  return String(file?.type || '')
    .trim()
    .toLowerCase()
    .split(';')[0]
    .trim();
}

function isSvgFile(ext, mime) {
  return ext === '.svg' || mime === 'image/svg+xml' || mime.includes('svg');
}

function isFallbackUploadableImageMime(mime) {
  if (!mime || mime === 'image/svg+xml' || mime.includes('svg')) {
    return false;
  }
  return UPLOAD_MIME_TYPES.includes(mime) || mime.startsWith('image/');
}

function isFallbackUploadableVideoMime(mime) {
  if (!mime) {
    return false;
  }
  return VIDEO_UPLOAD_MIME_TYPES.includes(mime) || mime.startsWith('video/');
}

export function isUploadableImage(file, allowedExtensions) {
  const extensions = normalizeAllowedExtensions(
    allowedExtensions,
    IMAGE_UPLOAD_EXTENSIONS,
  );
  const ext = fileExtension(file);
  const mime = normalizeMimeType(file);
  if (isSvgFile(ext, mime)) {
    return false;
  }
  if (ext && extensions.includes(ext)) {
    return true;
  }
  // Android content:// имена без расширения или с датой/временным суффиксом
  // (IMG_2025.08.15, 1000012345.tmp) проверяем по валидному не-SVG MIME;
  // реальные сторонние/опасные расширения (.html, .exe, .m3u8) строго отклоняем.
  if (!isAmbiguousFallbackExtension(ext)) {
    return false;
  }
  return isFallbackUploadableImageMime(mime);
}

export function isUploadableVideo(file, allowedExtensions) {
  const extensions = normalizeAllowedExtensions(
    allowedExtensions,
    VIDEO_UPLOAD_EXTENSIONS,
  );
  const ext = fileExtension(file);
  const mime = normalizeMimeType(file);
  if (isSvgFile(ext, mime)) {
    return false;
  }
  if (ext && extensions.includes(ext)) {
    return true;
  }
  if (!isAmbiguousFallbackExtension(ext)) {
    return false;
  }
  return isFallbackUploadableVideoMime(mime);
}

export function getMediaKind(file, config) {
  if (isUploadableVideo(file, config?.videoExtensions)) {
    return 'video';
  }
  if (isUploadableImage(file, config?.imageExtensions)) {
    return 'image';
  }
  return null;
}

export function isUploadableMedia(file, config) {
  return getMediaKind(file, config) !== null;
}

export function canPreviewInBrowser(file) {
  const ext = fileExtension(file);
  const mime = normalizeMimeType(file);
  if (isSvgFile(ext, mime)) {
    return false;
  }
  if (ext && BROWSER_PREVIEW_EXTENSIONS.includes(ext)) {
    return true;
  }
  if (!isAmbiguousFallbackExtension(ext)) {
    return false;
  }
  return BROWSER_PREVIEW_MIME_TYPES.includes(mime);
}

export function canPreviewVideoInBrowser(file) {
  const ext = fileExtension(file);
  const mime = normalizeMimeType(file);
  if (ext && BROWSER_PREVIEW_VIDEO_EXTENSIONS.includes(ext)) {
    return true;
  }
  if (!isAmbiguousFallbackExtension(ext)) {
    return false;
  }
  return mime === 'video/mp4' || mime === 'video/webm';
}

// Удаляем управляющие символы и Unicode bidi-override (вкл. U+202E),
// чтобы имена файлов не могли искажать текст в DOM и уведомлениях.
const UNSAFE_NAME_CHARS_RE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

export function sanitizeDisplayText(rawText, maxLen = 180) {
  const cleaned = String(rawText ?? '')
    .replace(UNSAFE_NAME_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) {
    return '';
  }
  if (maxLen > 0 && cleaned.length > maxLen) {
    return `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
  }
  return cleaned;
}

export function sanitizeDisplayName(rawName, maxLen = 36) {
  const cleaned = sanitizeDisplayText(rawName, 0);
  if (!cleaned) {
    return t('common.file');
  }
  if (maxLen <= 0 || cleaned.length <= maxLen) {
    return cleaned;
  }
  const dot = cleaned.lastIndexOf('.');
  const hasExt = dot > 0 && cleaned.length - dot <= 8;
  if (hasExt) {
    const ext = cleaned.slice(dot);
    const keep = Math.max(4, maxLen - ext.length - 1);
    return `${cleaned.slice(0, keep)}…${ext}`;
  }
  return `${cleaned.slice(0, Math.max(1, maxLen - 1))}…`;
}

export function clampPercent(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return 0;
  }
  return Math.min(100, Math.max(0, Math.round(num)));
}

export function formatFileSize(bytes) {
  return formatBytes(bytes);
}

export function formatDuration(seconds) {
  const total = Number(seconds);
  if (!Number.isFinite(total) || total < 0) {
    return '';
  }
  const rounded = Math.round(total);
  const hours = Math.floor(rounded / 3600);
  const minutes = Math.floor((rounded % 3600) / 60);
  const secs = rounded % 60;
  const pad = (n) => String(n).padStart(2, '0');
  if (hours > 0) {
    return `${hours}:${pad(minutes)}:${pad(secs)}`;
  }
  return `${minutes}:${pad(secs)}`;
}

// Формирует последовательные батчи отправки:
// - Фотографии группируются в один запрос (в пределах maxBodyBytes),
//   чтобы экономить лимит запросов;
// - Каждое видео отправляется отдельным запросом (вместе со своей обложкой),
//   чтобы не упираться в лимит тела Caddy и изолировать возможные ошибки.
const DEFAULT_MAX_PHOTO_BATCH_BYTES = 200 * 1024 * 1024;

export function buildUploadBatches(
  items,
  { maxPhotoBatchBytes = DEFAULT_MAX_PHOTO_BATCH_BYTES, maxFiles = 0 } = {},
) {
  if (!Array.isArray(items) || items.length === 0) {
    return [];
  }

  const maxPhotoBatchCount =
    Number.isFinite(Number(maxFiles)) && Number(maxFiles) > 0
      ? Math.floor(Number(maxFiles))
      : 0;

  const batches = [];
  let photoBuffer = [];
  let photoBufferBytes = 0;

  const flushPhotos = () => {
    if (photoBuffer.length === 0) {
      return;
    }
    batches.push({
      kind: 'photo',
      items: photoBuffer,
      totalBytes: photoBufferBytes,
    });
    photoBuffer = [];
    photoBufferBytes = 0;
  };

  for (const item of items) {
    const fileBytes = Math.max(0, Number(item?.file?.size || 0));
    const coverBytes = Math.max(0, Number(item?.coverFile?.size || 0));
    const itemBytes = fileBytes + coverBytes;

    if (item?.kind === 'video') {
      flushPhotos();
      batches.push({
        kind: 'video',
        items: [item],
        totalBytes: itemBytes,
      });
      continue;
    }

    if (
      photoBuffer.length > 0 &&
      (photoBufferBytes + itemBytes > maxPhotoBatchBytes ||
        (maxPhotoBatchCount > 0 && photoBuffer.length >= maxPhotoBatchCount))
    ) {
      flushPhotos();
    }
    photoBuffer.push(item);
    photoBufferBytes += itemBytes;
  }

  flushPhotos();
  return batches;
}
