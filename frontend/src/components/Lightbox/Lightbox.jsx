import React, {
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  Hd,
  Info,
  Loader2,
  MapPin,
  MoreHorizontal,
  PenLine,
  Share2,
  Star,
  Trash2,
  WifiOff,
  X,
} from 'lucide-react';
import { Swiper, SwiperSlide } from 'swiper/react';
import { Keyboard, Virtual, Zoom } from 'swiper/modules';
import 'swiper/css';
import 'swiper/css/virtual';
import 'swiper/css/zoom';
import { useDialogA11y } from '@/components/useDialogA11y';
import { useCsrfFetch } from '@/hooks/useCsrfFetch';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { formatBytes, formatNumber, useI18n } from '@/i18n';
import { parseApiResponse } from '@/utils/apiResponse';
import { formatLongDateTime } from '@/utils/formatTime';
import {
  formatDuration,
  sanitizeDisplayName,
  sanitizeDisplayText,
} from '@/utils/imageFormats';
import { notify, notifyError } from '@/utils/notifications';
import {
  evictOfflinePreviewKey,
  extractPreviewEtag,
  resolvePreviewSrc,
} from '@/utils/offlinePreviewCache';

import styles from './Lightbox.module.css';

const PhotoMapModal = lazy(() => import('@/components/PhotoMap/PhotoMapModal'));
const LazyLocationPicker = lazy(() => import('../PhotoMap/LocationPicker'));

const API_ORIGINAL = '/api/gallery/original';
const API_ORIGINALS = '/api/gallery/originals';
const API_CLEAR_MEDIA_LOCATION = '/api/gallery/media-location/clear';
const API_BATCH_MEDIA_LOCATION = '/api/gallery/media-location/batch';
const API_PLACES = '/api/gallery/places';
const API_MEDIA_VIEW = '/api/gallery/media-view';
const API_MEDIA_CAPTION = '/api/gallery/media-caption';
const MEDIA_VIEW_DELAY_MS = 600;
const CAPTION_MAX_LENGTH = 300;
const LIGHTBOX_CLOSE_ANIM_MS = 170;
const HIGH_RES_FADE_HIDE_MS = 240;
const PREVIEW_BLUR_STYLE = Object.freeze({ filter: 'blur(8px)' });
// сколько слайдов вокруг текущего держать в DOM и сколько метаданных грузить заранее
const VIRTUAL_BUFFER = 1;
const PREFETCH_RADIUS = 2;
// догружаем следующую страницу галереи, когда до конца осталось столько слайдов
const LOAD_MORE_THRESHOLD = 4;
const SCREEN_SIZES = [1280, 1920, 2560];
const VIDEO_SIZE_PRIORITY = ['1080', '1440', '720'];
const IMAGE_SIZES = '(min-width: 900px) 78vw, 88vw';
// Прямые подписанные ссылки на видео и оригиналы живут ~3 минуты — считаем кэш устаревшим через 2 мин
const SIGNED_MEDIA_STALE_MS = 2 * 60 * 1000;
const MEDIA_FORCE_REFRESH_COOLDOWN_MS = 5000;
const MAX_VIDEO_STALE_RETRIES = 2;
const META_CACHE_MAX_ENTRIES = 50;
const PRELOAD_CACHE_MAX_ENTRIES = 50;
const SWIPE_CLOSE_MIN_DY = 90;
const SWIPE_CLOSE_AXIS_RATIO = 1.6;
const ZOOM_ACTIVE_THRESHOLD = 1.02;
const EPOCH_CUTOFF_MS = Date.UTC(1971, 0, 1);
const AMBIENT_CANVAS_SIZE = 24;
const AMBIENT_SCRATCH_SIZE = 6;
const AMBIENT_OPEN_DELAY_MS = 240;
const AMBIENT_DEBOUNCE_MS = 90;

const INLINE_IMAGE_EXT_RE = /\.(?:jpe?g|png|webp|avif|gif)$/i;
const SEQUENTIAL_FILENAME_RE =
  /^(?:delete_)?(?:video_)?\d+(?:__(?:deleteCreated|deleteAt)_\d{8})?(?:\.[A-Za-z0-9]+)?$/i;

const EXT_FORMAT_LABELS = {
  jpg: 'JPEG',
  jpeg: 'JPEG',
  png: 'PNG',
  webp: 'WebP',
  avif: 'AVIF',
  gif: 'GIF',
  heic: 'HEIC',
  heif: 'HEIF',
  hif: 'HEIF',
  tif: 'TIFF',
  tiff: 'TIFF',
  mp4: 'MP4',
  m4v: 'MP4',
  mov: 'MOV',
  webm: 'WebM',
  mkv: 'MKV',
  '3gp': '3GP',
};

// === PURE HELPERS START ===
function urlOf(value) {
  if (!value) return null;
  return typeof value === 'string' ? value : value.url || null;
}

function keyOf(value) {
  if (!value || typeof value !== 'object') return '';
  return typeof value.key === 'string' ? value.key : '';
}

// Оставлено для обратной совместимости тестов; LightboxSlide использует buildHighResSrcSet (без 400w)
// eslint-disable-next-line no-unused-vars
function buildSrcSet(previewSrc, meta) {
  const parts = [];
  if (previewSrc) parts.push(`${previewSrc} 400w`);
  for (const size of SCREEN_SIZES) {
    const url = urlOf(meta?.[`screen${size}`] ?? meta?.[`screen-${size}`]);
    if (url) parts.push(`${url} ${size}w`);
  }
  return parts.length > 1 ? parts.join(', ') : undefined;
}

function buildHighResSrcSet(meta) {
  const parts = [];
  for (const size of SCREEN_SIZES) {
    const url = urlOf(meta?.[`screen${size}`] ?? meta?.[`screen-${size}`]);
    if (url) parts.push(`${url} ${size}w`);
  }
  return parts.length > 1 ? parts.join(', ') : undefined;
}

function resolveHighResScreenUrl(meta) {
  if (!meta) return null;
  for (const size of SCREEN_SIZES) {
    const url = urlOf(meta[`screen${size}`] ?? meta[`screen-${size}`]);
    if (url) return url;
  }
  return null;
}

function computePhotoStageAspect(item, meta, probedMedia = null) {
  const width = Number(item?.width || meta?.width || probedMedia?.width || 0);
  const height = Number(
    item?.height || meta?.height || probedMedia?.height || 0,
  );
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  return {
    width: Math.round(width),
    height: Math.round(height),
    aspect: width / height,
  };
}

function normalizeCaptionText(raw, maxLen = CAPTION_MAX_LENGTH) {
  if (raw === null || raw === undefined) return '';
  let out = '';
  for (const ch of String(raw)) {
    const code = ch.charCodeAt(0);
    if (code === 10 || code === 13 || code === 9) {
      out += ' ';
    } else if ((code >= 0 && code <= 31) || (code >= 127 && code <= 159)) {
      // skip control chars
    } else {
      out += ch;
    }
  }
  const trimmed = out.replace(/\s+/g, ' ').trim();
  if (!trimmed) return '';
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen).trim() : trimmed;
}

function resolveItemViewsCount(item, meta, viewsOverride = null) {
  const candidates = [viewsOverride, meta?.viewsCount, item?.viewsCount];
  let best = 0;
  for (const raw of candidates) {
    if (raw === null || raw === undefined || raw === '') continue;
    const n = Math.floor(Number(raw));
    if (Number.isFinite(n) && n > best) {
      best = n;
    }
  }
  return best;
}

function resolveItemCaption(
  item,
  meta,
  { isShareMode = false, captionOverride = undefined } = {},
) {
  if (isShareMode) return '';
  if (captionOverride !== undefined) {
    return normalizeCaptionText(captionOverride);
  }
  const raw =
    meta?.caption !== undefined && meta?.caption !== null
      ? meta.caption
      : (item?.caption ?? '');
  return normalizeCaptionText(raw);
}

function pickBestVideo(meta) {
  if (!meta?.videos) return null;
  for (const res of VIDEO_SIZE_PRIORITY) {
    const url = urlOf(meta.videos[res]);
    if (url) return { res, url };
  }
  return null;
}

function hasOriginalVideo(meta) {
  return Boolean(urlOf(meta?.original ?? meta?.originalVideo));
}

function isMeaningfulFilename(rawName) {
  const cleaned = String(rawName ?? '').trim();
  if (!cleaned) return false;
  return !SEQUENTIAL_FILENAME_RE.test(cleaned);
}

function isValidUploadedAt(raw) {
  if (raw === null || raw === undefined || raw === '') return false;
  const ms = raw instanceof Date ? raw.getTime() : Date.parse(String(raw));
  return Number.isFinite(ms) && ms > EPOCH_CUTOFF_MS;
}

function resolveMediaFormat(item, meta) {
  const explicit = sanitizeDisplayText(meta?.originalFormat ?? '', 24);
  if (explicit) return explicit;
  const origKey =
    keyOf(meta?.original) ||
    keyOf(meta?.originalVideo) ||
    keyOf(meta?.original_photo) ||
    '';
  const dotIdx = origKey.lastIndexOf('.');
  if (dotIdx >= 0 && dotIdx < origKey.length - 1) {
    const ext = origKey.slice(dotIdx + 1).toLowerCase();
    if (EXT_FORMAT_LABELS[ext]) return EXT_FORMAT_LABELS[ext];
    if (/^[a-z0-9]{2,6}$/.test(ext)) return ext.toUpperCase();
  }
  if ((meta?.isVideo || item?.isVideo) && pickBestVideo(meta)) {
    return 'MP4';
  }
  return '';
}

function isInlineViewableOriginal(meta) {
  if (typeof meta?.originalInlineViewable === 'boolean') {
    return meta.originalInlineViewable;
  }
  const origKey = keyOf(meta?.original) || keyOf(meta?.original_photo) || '';
  if (origKey) {
    return INLINE_IMAGE_EXT_RE.test(origKey);
  }
  const fmt = String(meta?.originalFormat || '').toUpperCase();
  return (
    fmt === 'JPEG' ||
    fmt === 'JPG' ||
    fmt === 'PNG' ||
    fmt === 'WEBP' ||
    fmt === 'AVIF' ||
    fmt === 'GIF'
  );
}

function resolveHdViewSource(
  item,
  meta,
  { isShareMode = false, shareAllowDownload = false, isOffline = false } = {},
) {
  if (!item || !meta || isOffline) return null;
  if (meta.isVideo || item.isVideo || meta.mediaType === 'video') {
    return null;
  }
  const originalUrl = urlOf(meta.original ?? meta.original_photo ?? meta.orig);
  if (
    originalUrl &&
    isInlineViewableOriginal(meta) &&
    (!isShareMode || shareAllowDownload)
  ) {
    return { mode: 'original', url: originalUrl };
  }
  const screen2560Url = urlOf(meta.screen2560 ?? meta['screen-2560']);
  if (screen2560Url) {
    return { mode: 'screen2560', url: screen2560Url };
  }
  return null;
}

// Скачивание ведёт на бэкенд, который подписывает ссылку на S3 в момент
// нажатия с Content-Disposition: attachment. В гостевом режиме доступно только
// при shareAllowDownload === true; офлайн скрыто.
function getDownloadHref(
  item,
  meta,
  {
    shareToken = null,
    shareAllowDownload = false,
    shareViewGrant = '',
    isOffline = false,
  } = {},
) {
  if (!item?.key || !meta || isOffline) return null;
  if (shareToken && !shareAllowDownload) {
    return null;
  }
  const available =
    meta.isVideo || item.isVideo
      ? hasOriginalVideo(meta) || Boolean(pickBestVideo(meta))
      : Boolean(urlOf(meta.original ?? meta.original_photo ?? meta.orig));
  if (!available) return null;

  if (shareToken) {
    const base = `/api/share/${encodeURIComponent(shareToken)}/download?key=${encodeURIComponent(item.key)}`;
    const cleanGrant = String(shareViewGrant || '').trim();
    return cleanGrant
      ? `${base}&grant=${encodeURIComponent(cleanGrant)}`
      : base;
  }
  return `/api/gallery/download?key=${encodeURIComponent(item.key)}`;
}

function isValidGeoCoord(lat, lon) {
  if (
    lat === null ||
    lat === undefined ||
    lat === '' ||
    lon === null ||
    lon === undefined ||
    lon === ''
  ) {
    return null;
  }
  const la = Number(lat);
  const lo = Number(lon);
  if (!Number.isFinite(la) || !Number.isFinite(lo)) return null;
  if (la < -90 || la > 90 || lo < -180 || lo > 180) return null;
  if (Math.abs(la) < 1e-6 && Math.abs(lo) < 1e-6) return null;
  return { latitude: la, longitude: lo };
}

function formatGeoCoordinates(lat, lon) {
  const valid = isValidGeoCoord(lat, lon);
  if (!valid) return '';
  return `${valid.latitude.toFixed(4)}, ${valid.longitude.toFixed(4)}`;
}

function resolveItemEffectiveLocation(
  item,
  meta,
  { isShareMode = false, albumMap = null } = {},
) {
  if (isShareMode || !item || albumMap?.enabled === false) return null;
  const itemLat = meta?.latitude ?? item.latitude;
  const itemLon = meta?.longitude ?? item.longitude;
  const exact = isValidGeoCoord(itemLat, itemLon);
  if (exact) {
    return {
      latitude: exact.latitude,
      longitude: exact.longitude,
      isAlbumFallback: false,
      label: '',
    };
  }
  if (albumMap && albumMap.enabled !== false) {
    const fallback = isValidGeoCoord(albumMap.lat, albumMap.lon);
    if (fallback) {
      return {
        latitude: fallback.latitude,
        longitude: fallback.longitude,
        isAlbumFallback: true,
        label: sanitizeDisplayText(albumMap.label || '', 80),
      };
    }
  }
  return null;
}

function extractFolderPathFromKey(rawKey) {
  const clean = String(rawKey || '')
    .trim()
    .replace(/^\/+/, '');
  if (!clean) return '';
  const withoutStage = clean.replace(
    /^(?:preview|original_photo|original_video|original|screen\d+|video_?\d+)\//i,
    '',
  );
  const match = withoutStage.match(/^(\d{1,4}\/[A-Za-z]+)(?:\/|$)/);
  return match ? match[1] : '';
}

function resolveItemFolderPath(item, fallbackFolderPath = '') {
  const fromItem = String(item?.folderPath || '')
    .trim()
    .replace(/^\/+|\/+$/g, '');
  if (/^\d{1,4}\/[A-Za-z]+$/.test(fromItem)) return fromItem;
  const fromKey = extractFolderPathFromKey(item?.key);
  if (fromKey) return fromKey;
  const fromProp = String(fallbackFolderPath || '')
    .trim()
    .replace(/^\/+|\/+$/g, '');
  return /^\d{1,4}\/[A-Za-z]+$/.test(fromProp) ? fromProp : '';
}

function buildInfoRows(
  item,
  meta,
  t,
  lang,
  {
    isShareMode = false,
    shareAllowDownload = false,
    albumTitle = '',
    albumMap = null,
    index = -1,
    totalCount = 0,
    probedMedia = null,
    viewsOverride = null,
    canEditLocation = false,
  } = {},
) {
  if (!item) return [];
  const rows = [];
  const isVideo = Boolean(
    meta?.isVideo || item.isVideo || meta?.mediaType === 'video',
  );
  const hideSensitiveExif = isShareMode && !shareAllowDownload;

  const typeLabel = isVideo
    ? t('lightbox.infoTypeVideo')
    : t('lightbox.infoTypePhoto');
  const formatLabel = resolveMediaFormat(item, meta);
  rows.push({
    key: 'type',
    label: t('lightbox.infoType'),
    value: formatLabel ? `${typeLabel} · ${formatLabel}` : typeLabel,
  });

  const width = Number(item.width || meta?.width || probedMedia?.width || 0);
  const height = Number(
    item.height || meta?.height || probedMedia?.height || 0,
  );
  if (width > 0 && height > 0) {
    rows.push({
      key: 'resolution',
      label: t('lightbox.metaResolution'),
      value: `${Math.round(width)} × ${Math.round(height)}`,
    });
  }

  if (isVideo) {
    const durationSec = Number(
      item.durationSec ?? meta?.durationSec ?? probedMedia?.durationSec,
    );
    if (Number.isFinite(durationSec) && durationSec > 0) {
      const formatted = formatDuration(durationSec);
      if (formatted) {
        rows.push({
          key: 'duration',
          label: t('lightbox.metaDuration'),
          value: formatted,
        });
      }
    }
  }

  const fileSize = Number(item.fileSize ?? meta?.fileSize ?? 0);
  if (Number.isFinite(fileSize) && fileSize > 0) {
    rows.push({
      key: 'size',
      label: t('lightbox.metaSize'),
      value: formatBytes(fileSize, lang),
    });
  }

  if (!hideSensitiveExif) {
    const takenAtRaw = item.takenAt ?? meta?.takenAt ?? null;
    const takenAtText = formatLongDateTime(takenAtRaw, lang);
    if (takenAtText) {
      rows.push({
        key: 'takenAt',
        label: t('lightbox.metaTakenAt'),
        value: takenAtText,
      });
    }
  }

  if (!isShareMode) {
    const uploadedAtRaw = item.uploadedAt ?? meta?.uploadedAt ?? null;
    if (isValidUploadedAt(uploadedAtRaw)) {
      const uploadedAtText = formatLongDateTime(uploadedAtRaw, lang);
      if (uploadedAtText) {
        rows.push({
          key: 'uploadedAt',
          label: t('lightbox.infoUploadedAt'),
          value: uploadedAtText,
        });
      }
    }

    const uploaderRaw = item.uploaderName ?? meta?.uploaderName ?? '';
    const uploaderText = sanitizeDisplayText(uploaderRaw, 80);
    if (uploaderText) {
      rows.push({
        key: 'uploader',
        label: t('lightbox.infoUploader'),
        value: uploaderText,
      });
    }

    const viewsCount = resolveItemViewsCount(item, meta, viewsOverride);
    if (viewsCount > 0) {
      rows.push({
        key: 'views',
        label: t('lightbox.viewsLabel'),
        value: formatNumber(viewsCount, lang),
      });
    }
  }

  if (!hideSensitiveExif) {
    const cameraRaw = item.cameraModel ?? meta?.cameraModel ?? '';
    const cameraText = sanitizeDisplayText(cameraRaw, 120);
    if (cameraText) {
      rows.push({
        key: 'camera',
        label: t('lightbox.metaCamera'),
        value: cameraText,
      });
    }
  }

  const safeAlbumTitle = sanitizeDisplayText(albumTitle, 100);
  if (safeAlbumTitle) {
    rows.push({
      key: 'album',
      label: t('lightbox.infoAlbum'),
      value: safeAlbumTitle,
    });
  }

  if (
    Number.isInteger(index) &&
    index >= 0 &&
    Number.isFinite(Number(totalCount)) &&
    Number(totalCount) > 0
  ) {
    const safeTotal = Math.max(index + 1, Math.floor(Number(totalCount)));
    rows.push({
      key: 'position',
      label: t('lightbox.infoPosition'),
      value: t('lightbox.infoPositionValue', {
        current: formatNumber(index + 1, lang),
        total: formatNumber(safeTotal, lang),
      }),
    });
  }

  if (!hideSensitiveExif && isMeaningfulFilename(item.name)) {
    const safeName = sanitizeDisplayName(item.name, 48);
    if (safeName) {
      rows.push({
        key: 'file',
        label: t('lightbox.metaFile'),
        value: safeName,
      });
    }
  }

  if (!isShareMode) {
    const effectiveLoc = resolveItemEffectiveLocation(item, meta, {
      isShareMode,
      albumMap,
    });
    if (effectiveLoc) {
      rows.push({
        key: 'location',
        label: t('map.coordinatesLabel'),
        value: formatGeoCoordinates(
          effectiveLoc.latitude,
          effectiveLoc.longitude,
        ),
        isAlbumFallback: effectiveLoc.isAlbumFallback,
        locationLabel: effectiveLoc.label || '',
        hasLocation: true,
      });
    } else if (canEditLocation) {
      const ownLoc = isValidGeoCoord(
        meta?.latitude ?? item.latitude,
        meta?.longitude ?? item.longitude,
      );
      rows.push({
        key: 'location',
        label: t('map.coordinatesLabel'),
        value: ownLoc
          ? formatGeoCoordinates(ownLoc.latitude, ownLoc.longitude)
          : '—',
        isAlbumFallback: false,
        locationLabel: '',
        hasLocation: false,
      });
    }
  }

  return rows;
}

function shouldHandleEdgeTap({
  direction,
  currentIndex,
  itemCount,
  isZoomed = false,
  menuOpen = false,
}) {
  if (isZoomed || menuOpen || itemCount <= 1) return false;
  if (direction === 'prev') return currentIndex > 0;
  if (direction === 'next') {
    return currentIndex >= 0 && currentIndex < itemCount - 1;
  }
  return false;
}

function getEdgeTapLayout({
  isVideo = false,
  isZoomed = false,
  viewportWidth = 390,
} = {}) {
  const maxWidthPx = isVideo
    ? viewportWidth < 600
      ? 22
      : viewportWidth < 900
        ? 36
        : 96
    : viewportWidth < 900
      ? 88
      : 96;
  return {
    enabled: !isZoomed,
    topOffsetPx: 64,
    bottomOffsetPx: isVideo ? 80 : 16,
    maxWidthPx,
  };
}

function shouldAllowSwiperTouchMove({
  multiTouchActive = false,
  zoomScale = 1,
} = {}) {
  return !multiTouchActive && Number(zoomScale) <= ZOOM_ACTIVE_THRESHOLD;
}

function paintAmbientCanvas(displayCanvas, scratchCanvas, imageSource) {
  if (!displayCanvas || !scratchCanvas || !imageSource) return false;
  const srcW = Number(imageSource.naturalWidth ?? imageSource.width ?? 0);
  const srcH = Number(imageSource.naturalHeight ?? imageSource.height ?? 0);
  if (
    !Number.isFinite(srcW) ||
    !Number.isFinite(srcH) ||
    srcW <= 0 ||
    srcH <= 0
  ) {
    return false;
  }
  const sctx = scratchCanvas.getContext?.('2d', { alpha: false });
  const dctx = displayCanvas.getContext?.('2d', { alpha: false });
  if (!sctx || !dctx) return false;

  if (scratchCanvas.width !== AMBIENT_SCRATCH_SIZE) {
    scratchCanvas.width = AMBIENT_SCRATCH_SIZE;
  }
  if (scratchCanvas.height !== AMBIENT_SCRATCH_SIZE) {
    scratchCanvas.height = AMBIENT_SCRATCH_SIZE;
  }
  if (displayCanvas.width !== AMBIENT_CANVAS_SIZE) {
    displayCanvas.width = AMBIENT_CANVAS_SIZE;
  }
  if (displayCanvas.height !== AMBIENT_CANVAS_SIZE) {
    displayCanvas.height = AMBIENT_CANVAS_SIZE;
  }

  sctx.imageSmoothingEnabled = true;
  if ('imageSmoothingQuality' in sctx) {
    sctx.imageSmoothingQuality = 'high';
  }
  dctx.imageSmoothingEnabled = true;
  if ('imageSmoothingQuality' in dctx) {
    dctx.imageSmoothingQuality = 'high';
  }

  try {
    // 2-pass micro-pyramid (source -> 6x6 -> 24x24 -> 6x6 -> 24x24):
    // smooth ambient glow with zero CSS blur filter, zero CORS getImageData, ~0.15ms once per slide.
    sctx.globalCompositeOperation = 'source-over';
    sctx.globalAlpha = 1;
    sctx.drawImage(
      imageSource,
      0,
      0,
      AMBIENT_SCRATCH_SIZE,
      AMBIENT_SCRATCH_SIZE,
    );

    dctx.globalCompositeOperation = 'source-over';
    dctx.globalAlpha = 1;
    dctx.drawImage(
      scratchCanvas,
      0,
      0,
      AMBIENT_CANVAS_SIZE,
      AMBIENT_CANVAS_SIZE,
    );

    sctx.drawImage(
      displayCanvas,
      0,
      0,
      AMBIENT_SCRATCH_SIZE,
      AMBIENT_SCRATCH_SIZE,
    );
    dctx.drawImage(
      scratchCanvas,
      0,
      0,
      AMBIENT_CANVAS_SIZE,
      AMBIENT_CANVAS_SIZE,
    );

    // Gentle color richness boost directly on the 24x24 texture (no CSS filter pass)
    dctx.globalCompositeOperation = 'soft-light';
    dctx.globalAlpha = 0.32;
    dctx.drawImage(
      displayCanvas,
      0,
      0,
      AMBIENT_CANVAS_SIZE,
      AMBIENT_CANVAS_SIZE,
    );
    dctx.globalCompositeOperation = 'source-over';
    dctx.globalAlpha = 1;
    return true;
  } catch {
    return false;
  }
}
// === PURE HELPERS END ===

function isNavigatorOffline() {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function prefersReducedMotion() {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function hasResidualZoomTranslate(swiper) {
  const activeSlide = swiper?.el?.querySelector?.('.swiper-slide-active');
  const wrapEl = activeSlide?.querySelector?.('.swiper-zoom-container');
  const transform = wrapEl?.style?.transform?.trim() || '';
  if (!transform || transform === 'none') return false;
  return !/^translate3d\(\s*0(?:px)?\s*,\s*0(?:px)?\s*,\s*0(?:px)?\s*\)$/i.test(
    transform,
  );
}

function lruGet(map, key) {
  if (!map.has(key)) return undefined;
  const val = map.get(key);
  map.delete(key);
  map.set(key, val);
  return val;
}

function lruSet(map, key, value, maxEntries) {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
}

function lruAddSet(set, value, maxEntries) {
  if (set.has(value)) {
    set.delete(value);
  }
  set.add(value);
  while (set.size > maxEntries) {
    const oldest = set.values().next().value;
    set.delete(oldest);
  }
}

async function copyTextToClipboard(text) {
  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function'
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback to execCommand
    }
  }
  if (typeof document === 'undefined') return false;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  let ok = false;
  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    ok = document.execCommand('copy');
  } finally {
    textarea.value = '';
    textarea.remove();
  }
  return ok;
}

function triggerSameOriginDownload(href) {
  if (!href || typeof document === 'undefined') return;
  const link = document.createElement('a');
  link.href = href;
  link.setAttribute('download', '');
  link.style.display = 'none';
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
  }
}

function sortSavedPlacesList(places) {
  if (!Array.isArray(places)) return [];
  return places.slice().sort((a, b) => {
    const orderDiff = (Number(a?.sortOrder) || 0) - (Number(b?.sortOrder) || 0);
    if (orderDiff !== 0) return orderDiff;
    return String(a?.name || '').localeCompare(String(b?.name || ''));
  });
}

const LightboxAmbientBackdrop = memo(function LightboxAmbientBackdrop({
  previewSrc,
  isZoomed,
}) {
  const canvasARef = useRef(null);
  const canvasBRef = useRef(null);
  const scratchRef = useRef(null);
  const activeSlotRef = useRef(-1);
  const [activeSlot, setActiveSlot] = useState(-1);

  useEffect(() => {
    const canvasA = canvasARef.current;
    const canvasB = canvasBRef.current;
    return () => {
      if (canvasA) {
        canvasA.width = 0;
        canvasA.height = 0;
      }
      if (canvasB) {
        canvasB.width = 0;
        canvasB.height = 0;
      }
      if (scratchRef.current) {
        scratchRef.current.width = 0;
        scratchRef.current.height = 0;
        scratchRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!previewSrc || typeof document === 'undefined') {
      activeSlotRef.current = -1;
      setActiveSlot(-1);
      return undefined;
    }

    let cancelled = false;
    let paintedOnce = false;
    let loader = null;
    const delayMs =
      activeSlotRef.current === -1
        ? prefersReducedMotion()
          ? 0
          : AMBIENT_OPEN_DELAY_MS
        : AMBIENT_DEBOUNCE_MS;

    const timerId = window.setTimeout(() => {
      if (cancelled) return;
      loader = new Image();
      loader.decoding = 'async';
      const handleReady = () => {
        if (paintedOnce || cancelled || !loader) return;
        paintedOnce = true;
        loader.onload = null;
        loader.onerror = null;
        const nextSlot = activeSlotRef.current === 0 ? 1 : 0;
        const targetCanvas =
          nextSlot === 0 ? canvasARef.current : canvasBRef.current;
        if (!targetCanvas) return;
        if (!scratchRef.current) {
          scratchRef.current = document.createElement('canvas');
        }
        const painted = paintAmbientCanvas(
          targetCanvas,
          scratchRef.current,
          loader,
        );
        if (painted && !cancelled) {
          activeSlotRef.current = nextSlot;
          setActiveSlot(nextSlot);
        }
      };
      loader.onload = handleReady;
      loader.onerror = () => {
        if (!cancelled) {
          activeSlotRef.current = -1;
          setActiveSlot(-1);
        }
      };
      loader.src = previewSrc;
      if (loader.complete && loader.naturalWidth > 0) {
        handleReady();
      }
    }, delayMs);

    return () => {
      cancelled = true;
      window.clearTimeout(timerId);
      if (loader) {
        loader.onload = null;
        loader.onerror = null;
        loader = null;
      }
    };
  }, [previewSrc]);

  return (
    <div
      className={`${styles.ambientBackdrop}${
        isZoomed ? ` ${styles.ambientBackdropZoomed}` : ''
      }`}
      aria-hidden="true"
    >
      <canvas
        ref={canvasARef}
        width={AMBIENT_CANVAS_SIZE}
        height={AMBIENT_CANVAS_SIZE}
        className={`${styles.ambientCanvas}${
          activeSlot === 0 ? ` ${styles.ambientCanvasVisible}` : ''
        }`}
      />
      <canvas
        ref={canvasBRef}
        width={AMBIENT_CANVAS_SIZE}
        height={AMBIENT_CANVAS_SIZE}
        className={`${styles.ambientCanvas}${
          activeSlot === 1 ? ` ${styles.ambientCanvasVisible}` : ''
        }`}
      />
      <div className={styles.ambientVignette} />
    </div>
  );
});

const VideoSlide = memo(function VideoSlide({
  itemKey,
  videoUrl,
  poster,
  width,
  height,
  isActive,
  isOffline,
  isUnavailable = false,
  onRefreshStaleMeta,
  onProbeMedia,
}) {
  const { t } = useI18n();
  const videoRef = useRef(null);
  const resumeStateRef = useRef(null);
  const retryCountRef = useRef(0);
  const lastRetryAtRef = useRef(0);
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const [isBuffering, setIsBuffering] = useState(false);

  useEffect(() => {
    retryCountRef.current = 0;
    lastRetryAtRef.current = 0;
    resumeStateRef.current = null;
    setIsBuffering(false);
  }, [itemKey]);

  const cleanupVideoEl = useCallback((el) => {
    if (!el) return;
    try {
      el.pause();
      el.removeAttribute('src');
      el.load();
    } catch {
      // ignore cleanup errors
    }
  }, []);

  const setVideoNode = useCallback(
    (node) => {
      const prev = videoRef.current;
      if (prev && prev !== node) {
        cleanupVideoEl(prev);
      }
      videoRef.current = node;
    },
    [cleanupVideoEl],
  );

  // При размонтировании (свайп за пределы VIRTUAL_BUFFER или закрытие Lightbox)
  // освобождаем аппаратный видеодекодер и останавливаем буферизацию/звук.
  useEffect(() => {
    return () => {
      const el = videoRef.current;
      if (!el) return;
      cleanupVideoEl(el);
    };
  }, [cleanupVideoEl]);

  useEffect(() => {
    isActiveRef.current = isActive;
    if (!isActive) {
      setIsBuffering(false);
      if (resumeStateRef.current) {
        resumeStateRef.current = {
          ...resumeStateRef.current,
          wasPlaying: false,
        };
      }
      if (videoRef.current && !videoRef.current.paused) {
        videoRef.current.pause();
      }
    }
  }, [isActive]);

  const handleLoadedMetadata = (event) => {
    retryCountRef.current = 0;
    setIsBuffering(false);
    const el = event.currentTarget;
    if (el && typeof onProbeMedia === 'function') {
      const probedW = Number(el.videoWidth) || 0;
      const probedH = Number(el.videoHeight) || 0;
      const probedDuration = Number.isFinite(el.duration) ? el.duration : 0;
      if (probedW > 0 || probedH > 0 || probedDuration > 0) {
        onProbeMedia(itemKey, {
          width: probedW,
          height: probedH,
          durationSec: probedDuration > 0 ? probedDuration : undefined,
        });
      }
    }
    const resume = resumeStateRef.current;
    if (!resume) return;
    resumeStateRef.current = null;
    el.muted = resume.muted;
    el.volume = resume.volume;
    if (Number.isFinite(resume.playbackRate) && resume.playbackRate > 0) {
      el.playbackRate = resume.playbackRate;
    }
    if (resume.time > 0 && Number.isFinite(el.duration)) {
      el.currentTime = Math.min(resume.time, Math.max(0, el.duration - 0.1));
    }
    if (resume.wasPlaying && isActiveRef.current) {
      el.play().catch(() => {});
    }
  };

  const handleVideoError = () => {
    setIsBuffering(false);
    const el = videoRef.current;
    const now = Date.now();
    if (
      !isOffline &&
      retryCountRef.current < MAX_VIDEO_STALE_RETRIES &&
      now - lastRetryAtRef.current >= MEDIA_FORCE_REFRESH_COOLDOWN_MS &&
      typeof onRefreshStaleMeta === 'function'
    ) {
      const triggered = onRefreshStaleMeta(itemKey, { forceOnError: true });
      if (triggered) {
        retryCountRef.current += 1;
        lastRetryAtRef.current = now;
        if (el) {
          resumeStateRef.current = {
            time: Number.isFinite(el.currentTime) ? el.currentTime : 0,
            wasPlaying: !el.paused && isActiveRef.current,
            muted: el.muted,
            volume: el.volume,
            playbackRate:
              Number.isFinite(el.playbackRate) && el.playbackRate > 0
                ? el.playbackRate
                : 1,
          };
        }
        return;
      }
    }
    resumeStateRef.current = null;
  };

  const handleVideoKeyDown = (event) => {
    if (!isActiveRef.current) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.stopPropagation();
      event.nativeEvent?.stopPropagation?.();
    }
  };

  const hasAspect = width > 0 && height > 0;
  const stageStyle = hasAspect
    ? {
        aspectRatio: `${width} / ${height}`,
        '--video-aspect': String(width / height),
      }
    : undefined;

  if (isUnavailable) {
    return (
      <div className={styles.videoWrap}>
        <div
          className={hasAspect ? styles.videoStage : styles.videoStageAuto}
          style={stageStyle}
          data-no-backdrop-close="true"
        >
          {poster ? (
            <img
              src={poster}
              alt=""
              className={styles.offlinePoster}
              draggable={false}
            />
          ) : (
            <div className={styles.offlinePosterFallback} aria-hidden="true" />
          )}
          <div className={styles.offlineVideoOverlay} role="status">
            <div className={styles.offlineVideoNotice}>
              <AlertCircle
                className={styles.offlineVideoIcon}
                aria-hidden="true"
              />
              <span>{t('lightbox.itemUnavailable')}</span>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (isOffline && !videoUrl) {
    return (
      <div className={styles.videoWrap}>
        <div
          className={hasAspect ? styles.videoStage : styles.videoStageAuto}
          style={stageStyle}
          data-no-backdrop-close="true"
        >
          {poster ? (
            <img
              src={poster}
              alt=""
              className={styles.offlinePoster}
              draggable={false}
            />
          ) : (
            <div className={styles.offlinePosterFallback} aria-hidden="true" />
          )}
          <div className={styles.offlineVideoOverlay} role="status">
            <div className={styles.offlineVideoNotice}>
              <WifiOff className={styles.offlineVideoIcon} aria-hidden="true" />
              <span>{t('offline.videoUnavailableOffline')}</span>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const showVideoSpinner = Boolean(
    isActive && !isOffline && (!videoUrl || isBuffering),
  );

  return (
    <div className={styles.videoWrap}>
      <div
        className={`${hasAspect ? styles.videoStage : styles.videoStageAuto} swiper-no-swiping`}
        style={stageStyle}
        data-no-swipe-close="true"
        data-no-backdrop-close="true"
      >
        <video
          ref={setVideoNode}
          src={videoUrl || undefined}
          className={`${styles.video} swiper-no-swiping`}
          controls
          tabIndex={isActive ? undefined : -1}
          preload={isActive ? 'metadata' : 'none'}
          playsInline
          poster={poster}
          onLoadStart={() => {
            if (videoUrl) setIsBuffering(true);
          }}
          onWaiting={() => setIsBuffering(true)}
          onLoadedMetadata={handleLoadedMetadata}
          onLoadedData={() => setIsBuffering(false)}
          onCanPlay={() => setIsBuffering(false)}
          onPlaying={() => setIsBuffering(false)}
          onPause={() => setIsBuffering(false)}
          onEnded={() => setIsBuffering(false)}
          onError={handleVideoError}
          onKeyDown={handleVideoKeyDown}
        >
          {t('lightbox.videoUnsupported')}
        </video>
        {showVideoSpinner && (
          <div className={styles.videoLoadingOverlay} aria-hidden="true">
            <div className={styles.videoLoadingPill}>
              <Loader2 className={styles.videoSpinner} />
            </div>
          </div>
        )}
      </div>
    </div>
  );
});

const LightboxSlide = memo(function LightboxSlide({
  item,
  meta,
  isActive,
  isOffline,
  isUnavailable = false,
  shareToken,
  shareAllowDownload,
  genericAlt,
  hdRequested,
  onHdStatusChange,
  onRefreshStaleMeta,
  onProbeMedia,
}) {
  const { t } = useI18n();
  const isVideo = !!(meta?.isVideo || item.isVideo);
  const [failedProxyPreview, setFailedProxyPreview] = useState({
    key: '',
    src: '',
  });
  const rawPreviewSrc = !shareToken
    ? resolvePreviewSrc(item) || item.url
    : item.url;
  const directPreviewUrl = typeof item?.url === 'string' ? item.url : '';
  const isProxyPreviewSrc =
    typeof rawPreviewSrc === 'string' &&
    rawPreviewSrc.startsWith('/__pg_preview__');
  const useDirectPreviewFallback = Boolean(
    !isOffline &&
      !shareToken &&
      isProxyPreviewSrc &&
      failedProxyPreview.key === item.key &&
      failedProxyPreview.src === rawPreviewSrc &&
      directPreviewUrl &&
      directPreviewUrl !== rawPreviewSrc,
  );
  const previewSrc = useDirectPreviewFallback
    ? directPreviewUrl
    : rawPreviewSrc;
  const poster = !shareToken
    ? previewSrc || urlOf(meta?.preview)
    : urlOf(meta?.preview) || previewSrc;
  const videoUrl = useMemo(() => pickBestVideo(meta)?.url || null, [meta]);
  const highResScreenUrl = useMemo(() => resolveHighResScreenUrl(meta), [meta]);
  const highResSrcSet = useMemo(
    () => (isOffline ? undefined : buildHighResSrcSet(meta)),
    [isOffline, meta],
  );
  const hdSource = useMemo(
    () =>
      resolveHdViewSource(item, meta, {
        isShareMode: Boolean(shareToken),
        shareAllowDownload,
        isOffline,
      }),
    [item, meta, shareToken, shareAllowDownload, isOffline],
  );
  const [fallbackToPreview, setFallbackToPreview] = useState(false);
  const [loadedHdUrl, setLoadedHdUrl] = useState('');
  const [loadedHighResKey, setLoadedHighResKey] = useState('');
  const [baseHiddenKey, setBaseHiddenKey] = useState('');
  const [localDims, setLocalDims] = useState(null);
  const topImgRef = useRef(null);
  const hdRetryDoneRef = useRef(false);
  const prevKeyRef = useRef(item.key);
  const activeKeyRef = useRef(item.key);
  activeKeyRef.current = item.key;

  const hasSize = item.width > 0 && item.height > 0;
  const stageAspect = useMemo(
    () => computePhotoStageAspect(item, meta, localDims),
    [item, meta, localDims],
  );

  useEffect(() => {
    if (prevKeyRef.current === item.key) return;
    prevKeyRef.current = item.key;
    setFallbackToPreview(false);
    setFailedProxyPreview({ key: '', src: '' });
    setLoadedHdUrl('');
    setLoadedHighResKey('');
    setBaseHiddenKey('');
    setLocalDims(null);
    hdRetryDoneRef.current = false;
  }, [item.key]);

  // Предзагружаем HD/оригинал в фоне, пока экранный кадр остаётся видимым (без чёрной вспышки)
  useEffect(() => {
    if (
      !hdRequested ||
      !isActive ||
      isVideo ||
      isUnavailable ||
      !hdSource?.url
    ) {
      if (isActive && !hdRequested) {
        onHdStatusChange?.(item.key, 'idle');
      } else if (isActive && hdRequested && (isUnavailable || !hdSource?.url)) {
        onHdStatusChange?.(item.key, 'error');
      }
      return undefined;
    }

    const targetUrl = hdSource.url;
    if (loadedHdUrl === targetUrl) {
      onHdStatusChange?.(item.key, 'ready');
      return undefined;
    }

    let cancelled = false;
    onHdStatusChange?.(item.key, 'loading');
    const loader = new Image();
    loader.decoding = 'async';
    loader.onload = () => {
      if (cancelled) return;
      const finish = () => {
        if (cancelled) return;
        setLoadedHdUrl(targetUrl);
        setLoadedHighResKey(item.key);
        if (loader.naturalWidth > 0 && loader.naturalHeight > 0) {
          setLocalDims((prev) =>
            prev &&
            prev.width === loader.naturalWidth &&
            prev.height === loader.naturalHeight
              ? prev
              : { width: loader.naturalWidth, height: loader.naturalHeight },
          );
          if (typeof onProbeMedia === 'function') {
            onProbeMedia(item.key, {
              width: loader.naturalWidth,
              height: loader.naturalHeight,
            });
          }
        }
        onHdStatusChange?.(item.key, 'ready');
      };
      if (typeof loader.decode === 'function') {
        loader
          .decode()
          .catch(() => {})
          .finally(finish);
      } else {
        finish();
      }
    };
    loader.onerror = () => {
      if (cancelled) return;
      if (
        !hdRetryDoneRef.current &&
        hdSource.mode === 'original' &&
        typeof onRefreshStaleMeta === 'function'
      ) {
        hdRetryDoneRef.current = true;
        const refreshResult = onRefreshStaleMeta(item.key, {
          forceOnError: true,
        });
        if (refreshResult) {
          if (typeof refreshResult.then === 'function') {
            void refreshResult.then((refreshed) => {
              if (cancelled) return;
              if (!refreshed) {
                onHdStatusChange?.(item.key, 'error');
              }
            });
          }
          return;
        }
      }
      onHdStatusChange?.(item.key, 'error');
    };
    loader.src = targetUrl;

    return () => {
      cancelled = true;
      loader.onload = null;
      loader.onerror = null;
    };
  }, [
    hdRequested,
    isActive,
    isVideo,
    isUnavailable,
    hdSource,
    loadedHdUrl,
    item.key,
    onHdStatusChange,
    onProbeMedia,
    onRefreshStaleMeta,
  ]);

  const useHdImage = Boolean(
    hdRequested && hdSource?.url && loadedHdUrl === hdSource.url,
  );
  const previewOnly = Boolean(
    !useHdImage &&
      (isOffline ||
        fallbackToPreview ||
        (meta && !highResScreenUrl && !highResSrcSet)),
  );
  const topImgSrc = useHdImage
    ? hdSource.url
    : previewOnly
      ? null
      : highResScreenUrl;
  const topImgSrcSet = useHdImage || previewOnly ? undefined : highResSrcSet;
  const topImgSizes =
    useHdImage || previewOnly || !topImgSrcSet ? undefined : IMAGE_SIZES;

  const highResReady = loadedHighResKey === item.key;
  const baseHidden = !previewOnly && baseHiddenKey === item.key;

  // Если high-res уже декодирован в кэше браузера — показываем сразу без лишнего ожидания
  useLayoutEffect(() => {
    if (isVideo || !topImgSrc || highResReady) return undefined;
    const el = topImgRef.current;
    if (!el || !el.complete || el.naturalWidth <= 0) return undefined;
    let cancelled = false;
    const currentKey = item.key;
    const markReady = () => {
      if (cancelled || activeKeyRef.current !== currentKey) return;
      setLoadedHighResKey(currentKey);
    };
    if (typeof el.decode === 'function') {
      el.decode()
        .catch(() => {})
        .finally(markReady);
    } else {
      markReady();
    }
    return () => {
      cancelled = true;
    };
  }, [isVideo, topImgSrc, highResReady, item.key]);

  // Скрываем размытый базовый слой, как только high-res полностью проявился поверх
  useEffect(() => {
    if (isVideo || previewOnly || !highResReady) return undefined;
    if (baseHiddenKey === item.key) return undefined;
    const delay = prefersReducedMotion() ? 0 : HIGH_RES_FADE_HIDE_MS;
    const currentKey = item.key;
    const timer = window.setTimeout(() => {
      if (activeKeyRef.current === currentKey) {
        setBaseHiddenKey(currentKey);
      }
    }, delay);
    return () => window.clearTimeout(timer);
  }, [isVideo, previewOnly, highResReady, baseHiddenKey, item.key]);

  if (isVideo) {
    return (
      <VideoSlide
        key={item.key}
        itemKey={item.key}
        videoUrl={videoUrl}
        poster={poster}
        width={hasSize ? item.width : 0}
        height={hasSize ? item.height : 0}
        isActive={isActive}
        isOffline={isOffline}
        isUnavailable={isUnavailable}
        onRefreshStaleMeta={onRefreshStaleMeta}
        onProbeMedia={onProbeMedia}
      />
    );
  }

  const hasStageAspect = Boolean(stageAspect);
  const stageStyle = hasStageAspect
    ? { '--photo-aspect': String(stageAspect.aspect) }
    : undefined;
  const imageAlt = shareToken ? genericAlt : (item.name ?? '');
  const showBlurredBase = !previewOnly;

  const handleHighResLoad = (event) => {
    const el = event.currentTarget;
    const currentKey = item.key;
    if (el && el.naturalWidth > 0 && el.naturalHeight > 0) {
      setLocalDims((prev) =>
        prev &&
        prev.width === el.naturalWidth &&
        prev.height === el.naturalHeight
          ? prev
          : { width: el.naturalWidth, height: el.naturalHeight },
      );
      if (typeof onProbeMedia === 'function') {
        onProbeMedia(currentKey, {
          width: el.naturalWidth,
          height: el.naturalHeight,
        });
      }
    }
    const finish = () => {
      if (activeKeyRef.current !== currentKey) return;
      setLoadedHighResKey(currentKey);
    };
    if (el && typeof el.decode === 'function') {
      el.decode()
        .catch(() => {})
        .finally(finish);
    } else {
      finish();
    }
  };

  return (
    <div className={`swiper-zoom-container ${styles.zoomContainer}`}>
      <div
        className={`swiper-zoom-target ${
          hasStageAspect ? styles.photoStage : styles.photoStageAuto
        }`}
        style={stageStyle}
        data-no-backdrop-close="true"
      >
        {previewSrc && !baseHidden && (
          <img
            src={previewSrc}
            alt={previewOnly ? imageAlt : ''}
            aria-hidden={previewOnly ? undefined : 'true'}
            className={
              previewOnly
                ? hasStageAspect
                  ? styles.previewSharpImg
                  : styles.image
                : hasStageAspect
                  ? styles.previewBaseImg
                  : highResReady
                    ? `${styles.previewBaseImgAuto} ${styles.previewBaseImgAutoStacked}`
                    : styles.previewBaseImgAuto
            }
            style={showBlurredBase ? PREVIEW_BLUR_STYLE : undefined}
            draggable={false}
            decoding="async"
            onLoad={(event) => {
              const el = event.currentTarget;
              if (
                !hasStageAspect &&
                el &&
                el.naturalWidth > 0 &&
                el.naturalHeight > 0
              ) {
                setLocalDims({
                  width: el.naturalWidth,
                  height: el.naturalHeight,
                });
                onProbeMedia?.(item.key, {
                  width: el.naturalWidth,
                  height: el.naturalHeight,
                });
              }
            }}
            onError={() => {
              const browserOnline =
                typeof navigator === 'undefined' || navigator.onLine !== false;
              if (
                !isOffline &&
                !shareToken &&
                browserOnline &&
                isProxyPreviewSrc &&
                (failedProxyPreview.key !== item.key ||
                  failedProxyPreview.src !== rawPreviewSrc)
              ) {
                if (item?.key) {
                  void evictOfflinePreviewKey(
                    item.key,
                    extractPreviewEtag(item),
                  );
                }
                if (directPreviewUrl && directPreviewUrl !== rawPreviewSrc) {
                  setFailedProxyPreview({
                    key: item.key,
                    src: rawPreviewSrc,
                  });
                }
              }
            }}
          />
        )}

        {topImgSrc && (
          <img
            ref={topImgRef}
            src={topImgSrc}
            srcSet={topImgSrcSet}
            sizes={topImgSizes}
            width={stageAspect ? stageAspect.width : undefined}
            height={stageAspect ? stageAspect.height : undefined}
            alt={imageAlt}
            className={`${
              hasStageAspect
                ? styles.highResImg
                : highResReady
                  ? styles.highResImgAutoReady
                  : styles.highResImgAutoLoading
            }${highResReady ? ` ${styles.highResImgVisible}` : ''}`}
            draggable={false}
            decoding="async"
            onLoad={handleHighResLoad}
            onError={() => {
              if (useHdImage) {
                setLoadedHdUrl('');
                onHdStatusChange?.(item.key, 'error');
                return;
              }
              if (
                !fallbackToPreview &&
                previewSrc &&
                (highResScreenUrl || highResSrcSet)
              ) {
                setFallbackToPreview(true);
              }
            }}
          />
        )}

        {isUnavailable && (
          <div className={styles.offlineVideoOverlay} role="status">
            <div className={styles.offlineVideoNotice}>
              <AlertCircle
                className={styles.offlineVideoIcon}
                aria-hidden="true"
              />
              <span>{t('lightbox.itemUnavailable')}</span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
});

const LightboxCarousel = memo(function LightboxCarousel({
  items,
  current,
  metaCacheRef,
  metaVersion,
  isOffline,
  unavailableByKey,
  shareToken,
  shareAllowDownload,
  genericImageAlt,
  hdActiveKey,
  onHdStatusChange,
  onSwiperReady,
  onZoomChange,
  onSlideChange,
  onRefreshStaleMeta,
  onProbeMedia,
}) {
  // metaVersion intentionally triggers re-reading cached metadata for visible slides
  void metaVersion;

  return (
    <Swiper
      modules={[Virtual, Keyboard, Zoom]}
      virtual={{
        addSlidesBefore: VIRTUAL_BUFFER,
        addSlidesAfter: VIRTUAL_BUFFER,
      }}
      zoom={{ maxRatio: 4, minRatio: 1, toggle: true }}
      initialSlide={current}
      onSwiper={onSwiperReady}
      onZoomChange={onZoomChange}
      onSlideChange={onSlideChange}
      keyboard={{ enabled: true }}
      centeredSlides
      slidesPerView={1.12}
      spaceBetween={10}
      breakpoints={{
        600: { slidesPerView: 1.18, spaceBetween: 14 },
        900: { slidesPerView: 1.24, spaceBetween: 20 },
      }}
      className={styles.swiper}
    >
      {items.map((item, i) => (
        <SwiperSlide
          key={item.key ?? i}
          virtualIndex={i}
          className={styles.slide}
        >
          <LightboxSlide
            item={item}
            meta={metaCacheRef.current.get(item.key)?.data}
            isActive={i === current}
            isOffline={isOffline}
            isUnavailable={Boolean(unavailableByKey?.[item.key])}
            shareToken={shareToken}
            shareAllowDownload={shareAllowDownload}
            genericAlt={genericImageAlt}
            hdRequested={Boolean(hdActiveKey && hdActiveKey === item.key)}
            onHdStatusChange={onHdStatusChange}
            onRefreshStaleMeta={onRefreshStaleMeta}
            onProbeMedia={onProbeMedia}
          />
        </SwiperSlide>
      ))}
    </Swiper>
  );
});

export default function Lightbox({
  items,
  totalCount = null,
  startIndex = 0,
  onClose,
  hasMore = false,
  onNeedMore,
  shareToken = null,
  shareAllowDownload = false,
  shareViewGrant = '',
  canEdit = false,
  folderPath = '',
  albumTitle = '',
  albumMap = null,
  mapConfig = null,
  onSetCover,
  onSoftDelete,
  onOpenShareItem,
  onUpdateItemLocation,
  onClearItemLocation,
  onCaptionSaved,
  onMediaViewed,
  onSlideIndexChange,
  exiting = false,
  pauseKeyboard = false,
}) {
  const { lang, t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
  const csrfFetch = useCsrfFetch();
  const { isOnline } = useOnlineStatus();
  const isOffline = !isOnline;
  const isShareMode = Boolean(shareToken);
  const [current, setCurrent] = useState(() =>
    items.length > 0 ? Math.min(Math.max(0, startIndex), items.length - 1) : 0,
  );
  const [isClosing, setIsClosing] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [mapModalOpen, setMapModalOpen] = useState(false);
  const [locationEditOpen, setLocationEditOpen] = useState(false);
  const [locationDraft, setLocationDraft] = useState(null);
  const [locationSaving, setLocationSaving] = useState(false);
  const [savedPlaces, setSavedPlaces] = useState([]);
  const [captionEditorOpen, setCaptionEditorOpen] = useState(false);
  const [captionDraft, setCaptionDraft] = useState('');
  const [captionSaving, setCaptionSaving] = useState(false);
  const [captionExpanded, setCaptionExpanded] = useState(false);
  const [captionByKey, setCaptionByKey] = useState({});
  const [viewsByKey, setViewsByKey] = useState({});
  const [locationOverridesByKey, setLocationOverridesByKey] = useState({});
  const [isZoomed, setIsZoomed] = useState(false);
  const [hdActiveKey, setHdActiveKey] = useState('');
  const [hdStatus, setHdStatus] = useState('idle'); // 'idle' | 'loading' | 'ready' | 'error'
  const [probedMediaByKey, setProbedMediaByKey] = useState({});
  const [unavailableByKey, setUnavailableByKey] = useState({});
  const unavailableKeysRef = useRef(new Set());

  // cache entry: { data, fetchedAt } (capped LRU)
  const metaCacheRef = useRef(new Map());
  const inflightRef = useRef(new Set());
  const inflightPromisesRef = useRef(new Map());
  const fetchAbortRef = useRef(null);
  const viewAbortRef = useRef(null);
  const viewTimerRef = useRef(null);
  const closeAnimTimerRef = useRef(null);
  const batchSupportedRef = useRef(true);
  const preloadedImagesRef = useRef(new Set());
  const swiperRef = useRef(null);
  const zoomScaleRef = useRef(1);
  const multiTouchActiveRef = useRef(false);
  const hdActiveKeyRef = useRef(hdActiveKey);
  hdActiveKeyRef.current = hdActiveKey;
  const overlayRef = useRef(null);
  const containerRef = useRef(null);
  const captionDialogRef = useRef(null);
  const captionTextareaRef = useRef(null);
  const locationDialogRef = useRef(null);
  const locationCloseBtnRef = useRef(null);
  const locationSavingRef = useRef(false);
  const locationPlacesLoadedRef = useRef(false);
  const locationPlacesAbortRef = useRef(null);
  const swipeStateRef = useRef({
    active: false,
    startX: 0,
    startY: 0,
    lastDx: 0,
    lastDy: 0,
    axis: null,
  });
  const swipeTimerRef = useRef(null);
  const backdropDownRef = useRef(null);
  const menuOpenOnPointerDownRef = useRef(false);
  const menuWrapRef = useRef(null);
  const menuTriggerRef = useRef(null);
  const menuRef = useRef(null);
  const menuFocusTargetRef = useRef('first');
  const menuOpenRef = useRef(menuOpen);
  menuOpenRef.current = menuOpen;
  const effectivePauseKeyboard =
    pauseKeyboard || mapModalOpen || captionEditorOpen || locationEditOpen;
  const pauseKeyboardRef = useRef(effectivePauseKeyboard);
  pauseKeyboardRef.current = effectivePauseKeyboard;
  const closingRef = useRef(false);
  const startIndexRef = useRef(startIndex);
  startIndexRef.current = startIndex;
  const prevStartIndexRef = useRef(startIndex);
  const prevExitingRef = useRef(exiting);
  const uiCloseStartIndexRef = useRef(null);
  const isMountedRef = useRef(true);
  const [metaVersion, setMetaVersion] = useState(0);
  const [onlineTick, setOnlineTick] = useState(0);

  const safeClose = useCallback(
    ({ immediate = false } = {}) => {
      if (closingRef.current) return;
      closingRef.current = true;
      if (viewTimerRef.current !== null) {
        clearTimeout(viewTimerRef.current);
        viewTimerRef.current = null;
      }
      viewAbortRef.current?.abort();
      viewAbortRef.current = null;
      if (immediate || exiting || prefersReducedMotion()) {
        onClose?.();
        return;
      }
      uiCloseStartIndexRef.current = startIndexRef.current;
      setMenuOpen(false);
      setCaptionEditorOpen(false);
      setLocationEditOpen(false);
      setIsClosing(true);
      if (closeAnimTimerRef.current !== null) {
        clearTimeout(closeAnimTimerRef.current);
      }
      closeAnimTimerRef.current = window.setTimeout(() => {
        closeAnimTimerRef.current = null;
        if (isMountedRef.current && closingRef.current) {
          onClose?.();
        }
      }, LIGHTBOX_CLOSE_ANIM_MS);
    },
    [exiting, onClose],
  );

  const handleCloseCaptionEditor = useCallback(() => {
    if (captionSaving) return;
    setCaptionEditorOpen(false);
    menuTriggerRef.current?.focus();
  }, [captionSaving]);

  const handleCloseLocationEditor = useCallback(() => {
    if (locationSavingRef.current) return;
    setLocationEditOpen(false);
  }, []);

  useDialogA11y({
    open: !effectivePauseKeyboard && !exiting && !isClosing,
    lockScroll: !exiting && !isClosing,
    restoreFocus: !(
      mapModalOpen ||
      captionEditorOpen ||
      locationEditOpen ||
      (pauseKeyboard && !exiting)
    ),
    containerRef: overlayRef,
    initialFocusRef: overlayRef,
    onClose: safeClose,
    closeOnEscape: false,
  });

  useDialogA11y({
    open: captionEditorOpen && !exiting && !isClosing,
    containerRef: captionDialogRef,
    initialFocusRef: captionTextareaRef,
    onClose: handleCloseCaptionEditor,
    canClose: !captionSaving,
  });

  useDialogA11y({
    open: locationEditOpen && !exiting && !isClosing,
    containerRef: locationDialogRef,
    initialFocusRef: locationCloseBtnRef,
    onClose: handleCloseLocationEditor,
    canClose: !locationSaving,
  });

  const restoreSwiperTouchMove = useCallback(() => {
    const swiper = swiperRef.current;
    if (!swiper || swiper.destroyed) return;
    swiper.allowTouchMove = shouldAllowSwiperTouchMove({
      multiTouchActive: multiTouchActiveRef.current,
      zoomScale: zoomScaleRef.current,
    });
  }, []);

  const resetZoomState = useCallback(() => {
    zoomScaleRef.current = 1;
    multiTouchActiveRef.current = false;
    setIsZoomed(false);
    const swiper = swiperRef.current;
    if (!swiper || swiper.destroyed) return;
    swiper.allowTouchMove = true;
    const zoom = swiper.zoom;
    if (
      zoom &&
      (Number(zoom.scale) !== 1 || hasResidualZoomTranslate(swiper))
    ) {
      try {
        zoom.out();
      } catch {
        // Swiper zoom.out() может бросить TypeError, если слайд уже удалён из DOM
      }
    }
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    closingRef.current = false;
    return () => {
      isMountedRef.current = false;
      fetchAbortRef.current?.abort();
      fetchAbortRef.current = null;
      viewAbortRef.current?.abort();
      viewAbortRef.current = null;
      locationPlacesAbortRef.current?.abort();
      locationPlacesAbortRef.current = null;
      if (viewTimerRef.current !== null) {
        clearTimeout(viewTimerRef.current);
        viewTimerRef.current = null;
      }
      if (closeAnimTimerRef.current !== null) {
        clearTimeout(closeAnimTimerRef.current);
        closeAnimTimerRef.current = null;
      }
      restoreSwiperTouchMove();
      if (swipeTimerRef.current !== null) {
        clearTimeout(swipeTimerRef.current);
        swipeTimerRef.current = null;
      }
    };
  }, [restoreSwiperTouchMove]);

  // Не-пассивные слушатели + capture-phase трекинг мультитача гарантируют, что
  // pinch-to-zoom на телефоне масштабирует ТОЛЬКО фото внутри Swiper,
  // никогда не перелистывает соседний слайд и никогда не зумит страницу браузера.
  useEffect(() => {
    const overlayEl = overlayRef.current;
    if (!overlayEl) return undefined;

    const handleCaptureTouchStart = (event) => {
      if (event.touches.length >= 2) {
        multiTouchActiveRef.current = true;
        swipeStateRef.current.active = false;
        swipeStateRef.current.axis = null;
        if (swiperRef.current && !swiperRef.current.destroyed) {
          swiperRef.current.allowTouchMove = false;
        }
      }
    };

    const handleCaptureTouchEndOrCancel = (event) => {
      if (event.touches.length === 0) {
        multiTouchActiveRef.current = false;
        if (swiperRef.current && !swiperRef.current.destroyed) {
          swiperRef.current.allowTouchMove = shouldAllowSwiperTouchMove({
            multiTouchActive: false,
            zoomScale: zoomScaleRef.current,
          });
        }
      }
    };

    const handleNonPassiveTouchMove = (event) => {
      if (event.touches.length >= 2) {
        multiTouchActiveRef.current = true;
        if (swiperRef.current && !swiperRef.current.destroyed) {
          swiperRef.current.allowTouchMove = false;
        }
        if (event.cancelable) event.preventDefault();
        return;
      }
      if (zoomScaleRef.current > ZOOM_ACTIVE_THRESHOLD) {
        const target = event.target;
        if (
          target instanceof Element &&
          target.closest(
            `.${styles.infoDrawer}, .${styles.actionMenu}, .${styles.captionPill}`,
          )
        ) {
          return;
        }
        if (event.cancelable) event.preventDefault();
      }
    };

    const handleGesture = (event) => {
      if (event.cancelable) event.preventDefault();
    };

    const handleWheel = (event) => {
      if (event.ctrlKey && event.cancelable) {
        event.preventDefault();
      }
    };

    overlayEl.addEventListener('touchstart', handleCaptureTouchStart, {
      capture: true,
      passive: true,
    });
    overlayEl.addEventListener('touchend', handleCaptureTouchEndOrCancel, {
      capture: true,
      passive: true,
    });
    overlayEl.addEventListener('touchcancel', handleCaptureTouchEndOrCancel, {
      capture: true,
      passive: true,
    });
    overlayEl.addEventListener('touchmove', handleNonPassiveTouchMove, {
      passive: false,
    });
    overlayEl.addEventListener('gesturestart', handleGesture, {
      passive: false,
    });
    overlayEl.addEventListener('gesturechange', handleGesture, {
      passive: false,
    });
    overlayEl.addEventListener('gestureend', handleGesture, {
      passive: false,
    });
    overlayEl.addEventListener('wheel', handleWheel, { passive: false });

    return () => {
      overlayEl.removeEventListener('touchstart', handleCaptureTouchStart, {
        capture: true,
      });
      overlayEl.removeEventListener('touchend', handleCaptureTouchEndOrCancel, {
        capture: true,
      });
      overlayEl.removeEventListener(
        'touchcancel',
        handleCaptureTouchEndOrCancel,
        {
          capture: true,
        },
      );
      overlayEl.removeEventListener('touchmove', handleNonPassiveTouchMove);
      overlayEl.removeEventListener('gesturestart', handleGesture);
      overlayEl.removeEventListener('gesturechange', handleGesture);
      overlayEl.removeEventListener('gestureend', handleGesture);
      overlayEl.removeEventListener('wheel', handleWheel);
    };
  }, []);

  // Синхронизируем внешние изменения startIndex после монтирования
  // и корректно восстанавливаем состояние при повторном открытии во время 170ms анимации закрытия
  useEffect(() => {
    const wasExiting = prevExitingRef.current;
    prevExitingRef.current = exiting;

    if (exiting) {
      prevStartIndexRef.current = null;
      if (closeAnimTimerRef.current !== null) {
        clearTimeout(closeAnimTimerRef.current);
        closeAnimTimerRef.current = null;
      }
      if (swipeTimerRef.current !== null) {
        clearTimeout(swipeTimerRef.current);
        swipeTimerRef.current = null;
      }
      return;
    }

    if (isClosing) {
      prevStartIndexRef.current = null;
      if (!wasExiting && uiCloseStartIndexRef.current === startIndex) {
        return;
      }
      if (closeAnimTimerRef.current !== null) {
        clearTimeout(closeAnimTimerRef.current);
        closeAnimTimerRef.current = null;
      }
      if (swipeTimerRef.current !== null) {
        clearTimeout(swipeTimerRef.current);
        swipeTimerRef.current = null;
      }
      closingRef.current = false;
      uiCloseStartIndexRef.current = null;
      setIsClosing(false);
      resetZoomState();
    } else if (wasExiting) {
      if (closeAnimTimerRef.current !== null) {
        clearTimeout(closeAnimTimerRef.current);
        closeAnimTimerRef.current = null;
      }
      if (swipeTimerRef.current !== null) {
        clearTimeout(swipeTimerRef.current);
        swipeTimerRef.current = null;
      }
      closingRef.current = false;
      uiCloseStartIndexRef.current = null;
      resetZoomState();
    }

    if (prevStartIndexRef.current === startIndex && !wasExiting) return;
    prevStartIndexRef.current = startIndex;
    if (items.length === 0) return;
    const clamped = Math.min(Math.max(0, startIndex), items.length - 1);
    setCurrent(clamped);
    if (swiperRef.current && !swiperRef.current.destroyed) {
      swiperRef.current.slideTo(clamped, 0);
    }
  }, [startIndex, items.length, exiting, isClosing, resetZoomState]);

  useEffect(() => {
    const onOnline = () => {
      setOnlineTick((prev) => prev + 1);
    };
    window.addEventListener('pg:network-restored', onOnline);
    return () => {
      window.removeEventListener('pg:network-restored', onOnline);
    };
  }, []);

  useEffect(() => {
    if (isOnline) {
      setOnlineTick((prev) => prev + 1);
    }
  }, [isOnline]);

  const syncSwiperKeyboard = useCallback((isDisabled) => {
    const swiper = swiperRef.current;
    if (!swiper || swiper.destroyed || !swiper.keyboard) return;
    const isFullscreen = Boolean(
      document.fullscreenElement || document.webkitFullscreenElement,
    );
    if (isFullscreen || isDisabled) {
      swiper.keyboard.disable();
    } else {
      swiper.keyboard.enable();
    }
  }, []);

  useEffect(() => {
    const handleFullscreenChange = () => {
      syncSwiperKeyboard(menuOpenRef.current || pauseKeyboardRef.current);
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    document.addEventListener('webkitfullscreenchange', handleFullscreenChange);
    syncSwiperKeyboard(
      menuOpen || effectivePauseKeyboard || exiting || isClosing,
    );
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      document.removeEventListener(
        'webkitfullscreenchange',
        handleFullscreenChange,
      );
      const swiper = swiperRef.current;
      if (swiper && !swiper.destroyed && swiper.keyboard) {
        swiper.keyboard.enable();
      }
    };
  }, [
    menuOpen,
    effectivePauseKeyboard,
    exiting,
    isClosing,
    syncSwiperKeyboard,
  ]);

  useEffect(() => {
    fetchAbortRef.current?.abort();
    fetchAbortRef.current = new AbortController();
    locationPlacesAbortRef.current?.abort();
    locationPlacesAbortRef.current = null;
    locationPlacesLoadedRef.current = false;
    metaCacheRef.current.clear();
    inflightRef.current.clear();
    inflightPromisesRef.current.clear();
    preloadedImagesRef.current.clear();
    setMapModalOpen(false);
    setLocationEditOpen(false);
    setLocationOverridesByKey({});
    setUnavailableByKey({});
    unavailableKeysRef.current.clear();
    setSavedPlaces([]);
    setMetaVersion((v) => v + 1);
    return () => {
      fetchAbortRef.current?.abort();
      fetchAbortRef.current = null;
    };
  }, [shareToken]);

  const activeItemKey = items[current]?.key ?? null;
  const activeItemKeyRef = useRef(activeItemKey);
  activeItemKeyRef.current = activeItemKey;

  // Сбрасываем масштаб, меню, карту, подпись и HD-режим при смене активного ключа
  useEffect(() => {
    resetZoomState();
    hdActiveKeyRef.current = '';
    setMenuOpen(false);
    setMapModalOpen(false);
    setLocationEditOpen(false);
    setCaptionEditorOpen(false);
    setCaptionExpanded(false);
    setHdActiveKey('');
    setHdStatus('idle');
  }, [activeItemKey, resetZoomState]);

  useEffect(() => {
    if (!exiting && !isClosing) {
      onSlideIndexChange?.(current);
    }
  }, [current, exiting, isClosing, onSlideIndexChange]);

  // Засчитываем просмотр после 600ms на активном слайде (строго !isShareMode)
  useEffect(() => {
    if (viewTimerRef.current !== null) {
      clearTimeout(viewTimerRef.current);
      viewTimerRef.current = null;
    }
    viewAbortRef.current?.abort();
    viewAbortRef.current = null;

    if (
      !activeItemKey ||
      isShareMode ||
      isOffline ||
      exiting ||
      isClosing ||
      isNavigatorOffline()
    ) {
      return undefined;
    }

    const targetKey = activeItemKey;
    const controller = new AbortController();
    viewAbortRef.current = controller;

    viewTimerRef.current = window.setTimeout(() => {
      viewTimerRef.current = null;
      if (controller.signal.aborted || !isMountedRef.current) return;
      csrfFetch(API_MEDIA_VIEW, {
        method: 'POST',
        body: JSON.stringify({ key: targetKey }),
        signal: controller.signal,
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (
            !data ||
            controller.signal.aborted ||
            !isMountedRef.current ||
            typeof data.viewsCount !== 'number' ||
            !Number.isFinite(data.viewsCount)
          ) {
            return;
          }
          const nextCount = Math.max(0, Math.floor(data.viewsCount));
          setViewsByKey((prev) => ({ ...prev, [targetKey]: nextCount }));
          const cached = metaCacheRef.current.get(targetKey);
          if (cached?.data) {
            metaCacheRef.current.set(targetKey, {
              ...cached,
              data: { ...cached.data, viewsCount: nextCount },
            });
            setMetaVersion((v) => v + 1);
          }
          onMediaViewed?.(targetKey, nextCount);
        })
        .catch(() => {
          // fire-and-forget view tracking
        });
    }, MEDIA_VIEW_DELAY_MS);

    return () => {
      if (viewTimerRef.current !== null) {
        clearTimeout(viewTimerRef.current);
        viewTimerRef.current = null;
      }
      controller.abort();
      if (viewAbortRef.current === controller) {
        viewAbortRef.current = null;
      }
    };
  }, [
    activeItemKey,
    isShareMode,
    isOffline,
    exiting,
    isClosing,
    csrfFetch,
    onMediaViewed,
  ]);

  // Если текущий элемент удалён из списка — аккуратно сдвигаем индекс или закрываем
  useEffect(() => {
    if (items.length === 0) {
      safeClose({ immediate: true });
      return;
    }
    if (current >= items.length) {
      const nextIndex = items.length - 1;
      setCurrent(nextIndex);
      swiperRef.current?.slideTo(nextIndex, 0);
    }
  }, [items.length, current, safeClose]);

  const loadSingleMeta = useCallback(
    (item, { force = false } = {}) => {
      if (!item?.key || isOffline || isNavigatorOffline()) {
        return Promise.resolve(false);
      }
      const cache = metaCacheRef.current;
      const inflight = inflightRef.current;
      const inflightPromises = inflightPromisesRef.current;
      if (!force && cache.has(item.key)) {
        return Promise.resolve(false);
      }
      if (inflight.has(item.key)) {
        return inflightPromises.get(item.key) || Promise.resolve(false);
      }

      if (!fetchAbortRef.current || fetchAbortRef.current.signal.aborted) {
        fetchAbortRef.current = new AbortController();
      }
      const controller = fetchAbortRef.current;

      inflight.add(item.key);
      const url = shareToken
        ? `/api/share/${encodeURIComponent(shareToken)}/media?key=${encodeURIComponent(item.key)}`
        : `${API_ORIGINAL}?key=${encodeURIComponent(
            item.key.replace(/^preview\//, 'original_photo/'),
          )}`;

      const headers = { Accept: 'application/json' };
      const cleanGrant = String(shareViewGrant || '').trim();
      if (shareToken && cleanGrant) {
        headers['X-Share-Grant'] = cleanGrant;
      }

      const reqPromise = fetch(url, {
        credentials: shareToken ? 'omit' : 'include',
        headers,
        signal: controller.signal,
      })
        .then((res) => {
          if (res.status === 404 || res.status === 410) {
            if (isMountedRef.current && !controller.signal.aborted) {
              unavailableKeysRef.current.add(item.key);
              setUnavailableByKey((prev) =>
                prev[item.key] ? prev : { ...prev, [item.key]: true },
              );
              if (hdActiveKeyRef.current === item.key) {
                hdActiveKeyRef.current = '';
                setHdActiveKey('');
                setHdStatus('error');
              }
            }
            return null;
          }
          return res.ok ? res.json() : null;
        })
        .then((raw) => {
          if (!raw || !isMountedRef.current || controller.signal.aborted) {
            return false;
          }
          const meta =
            raw.media && typeof raw.media === 'object' ? raw.media : raw;
          if (unavailableKeysRef.current.delete(item.key)) {
            setUnavailableByKey((prev) => {
              if (!prev[item.key]) return prev;
              const next = { ...prev };
              delete next[item.key];
              return next;
            });
          }
          lruSet(
            cache,
            item.key,
            { data: meta, fetchedAt: Date.now() },
            META_CACHE_MAX_ENTRIES,
          );
          setMetaVersion((v) => v + 1);
          return true;
        })
        .catch(() => false)
        .finally(() => {
          if (!controller.signal.aborted) {
            inflight.delete(item.key);
          }
          if (inflightPromises.get(item.key) === reqPromise) {
            inflightPromises.delete(item.key);
          }
        });

      inflightPromises.set(item.key, reqPromise);
      return reqPromise;
    },
    [shareToken, shareViewGrant, isOffline],
  );

  const loadBatchMeta = useCallback(
    (missingItems) => {
      if (
        !Array.isArray(missingItems) ||
        missingItems.length === 0 ||
        isOffline ||
        isNavigatorOffline()
      ) {
        return;
      }
      if (
        isShareMode ||
        !batchSupportedRef.current ||
        missingItems.length === 1
      ) {
        for (const item of missingItems) {
          void loadSingleMeta(item);
        }
        return;
      }

      const cache = metaCacheRef.current;
      const inflight = inflightRef.current;
      const inflightPromises = inflightPromisesRef.current;
      const toFetch = missingItems.filter(
        (item) => item?.key && !cache.has(item.key) && !inflight.has(item.key),
      );
      if (toFetch.length === 0) return;
      if (toFetch.length === 1) {
        void loadSingleMeta(toFetch[0]);
        return;
      }

      if (!fetchAbortRef.current || fetchAbortRef.current.signal.aborted) {
        fetchAbortRef.current = new AbortController();
      }
      const controller = fetchAbortRef.current;

      const keysParam = toFetch.map((item) => item.key).join(',');
      const batchPromise = fetch(
        `${API_ORIGINALS}?keys=${encodeURIComponent(keysParam)}`,
        {
          credentials: 'include',
          signal: controller.signal,
        },
      )
        .then(async (res) => {
          if (res.status === 405 || res.status === 501) {
            batchSupportedRef.current = false;
            return { fallback: true };
          }
          if (res.status === 404 || res.status === 410) {
            return { notFoundKeys: toFetch.map((item) => item.key) };
          }
          // Не дублируем 401/403/429/5xx серией одиночных запросов
          if (!res.ok) {
            return { fallback: false };
          }
          const payload = await res.json().catch(() => null);
          if (!payload || typeof payload.items !== 'object' || !payload.items) {
            batchSupportedRef.current = false;
            return { fallback: true };
          }
          return { itemsMap: payload.items };
        })
        .then((result) => {
          if (!controller.signal.aborted) {
            for (const item of toFetch) {
              inflight.delete(item.key);
            }
          }
          if (!isMountedRef.current || controller.signal.aborted) {
            return new Set();
          }
          if (
            Array.isArray(result.notFoundKeys) &&
            result.notFoundKeys.length > 0
          ) {
            for (const missingKey of result.notFoundKeys) {
              unavailableKeysRef.current.add(missingKey);
              if (hdActiveKeyRef.current === missingKey) {
                hdActiveKeyRef.current = '';
                setHdActiveKey('');
                setHdStatus('error');
              }
            }
            setUnavailableByKey((prev) => {
              let changed = false;
              const next = { ...prev };
              for (const missingKey of result.notFoundKeys) {
                if (!next[missingKey]) {
                  next[missingKey] = true;
                  changed = true;
                }
              }
              return changed ? next : prev;
            });
            return new Set();
          }
          if (result.fallback) {
            if (isNavigatorOffline()) return new Set();
            return Promise.all(
              toFetch.map((item) =>
                loadSingleMeta(item).then((ok) => (ok ? item.key : null)),
              ),
            ).then((keys) => new Set(keys.filter(Boolean)));
          }
          const { itemsMap } = result;
          if (!itemsMap) return new Set();
          const now = Date.now();
          const updatedKeys = new Set();
          const missingFromBatch = [];
          for (const item of toFetch) {
            const altKey = item.key.replace(/^preview\//, 'original_photo/');
            const meta = itemsMap[item.key] || itemsMap[altKey] || null;
            if (meta) {
              unavailableKeysRef.current.delete(item.key);
              lruSet(
                cache,
                item.key,
                { data: meta, fetchedAt: now },
                META_CACHE_MAX_ENTRIES,
              );
              updatedKeys.add(item.key);
            } else {
              missingFromBatch.push(item.key);
            }
          }
          if (missingFromBatch.length > 0) {
            for (const missingKey of missingFromBatch) {
              unavailableKeysRef.current.add(missingKey);
              if (hdActiveKeyRef.current === missingKey) {
                hdActiveKeyRef.current = '';
                setHdActiveKey('');
                setHdStatus('error');
              }
            }
            setUnavailableByKey((prev) => {
              let changed = false;
              const next = { ...prev };
              for (const missingKey of missingFromBatch) {
                if (!next[missingKey]) {
                  next[missingKey] = true;
                  changed = true;
                }
              }
              return changed ? next : prev;
            });
          }
          if (updatedKeys.size > 0) {
            setMetaVersion((v) => v + 1);
          }
          return updatedKeys;
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            for (const item of toFetch) {
              inflight.delete(item.key);
            }
          }
          return new Set();
        });

      for (const item of toFetch) {
        inflight.add(item.key);
        const itemPromise = batchPromise
          .then((updatedKeys) => updatedKeys.has(item.key))
          .finally(() => {
            if (inflightPromises.get(item.key) === itemPromise) {
              inflightPromises.delete(item.key);
            }
          });
        inflightPromises.set(item.key, itemPromise);
      }
    },
    [isShareMode, isOffline, loadSingleMeta],
  );

  const handleRefreshStaleMeta = useCallback(
    (itemKey, { forceOnError = false } = {}) => {
      if (!itemKey || isOffline || isNavigatorOffline()) return false;
      const entry = metaCacheRef.current.get(itemKey);
      if (
        !forceOnError &&
        (!entry || Date.now() - entry.fetchedAt <= SIGNED_MEDIA_STALE_MS)
      ) {
        return false;
      }
      const target = items.find((it) => it?.key === itemKey);
      if (!target) return false;
      return loadSingleMeta(target, { force: true });
    },
    [items, isOffline, loadSingleMeta],
  );

  const handleProbeMedia = useCallback((itemKey, dims) => {
    if (!itemKey || !dims) return;
    setProbedMediaByKey((prev) => {
      const existing = prev[itemKey];
      const nextWidth = Math.max(
        Number(existing?.width) || 0,
        Number(dims.width) || 0,
      );
      const nextHeight = Math.max(
        Number(existing?.height) || 0,
        Number(dims.height) || 0,
      );
      const nextDuration =
        Number.isFinite(Number(dims.durationSec)) &&
        Number(dims.durationSec) > 0
          ? Number(dims.durationSec)
          : existing?.durationSec;
      if (
        existing &&
        existing.width === nextWidth &&
        existing.height === nextHeight &&
        existing.durationSec === nextDuration
      ) {
        return prev;
      }
      return {
        ...prev,
        [itemKey]: {
          width: nextWidth,
          height: nextHeight,
          durationSec: nextDuration,
        },
      };
    });
  }, []);

  useEffect(() => {
    if (isOffline || exiting || isClosing) return;
    const cache = metaCacheRef.current;
    const inflight = inflightRef.current;
    const missing = [];
    for (let d = 0; d <= PREFETCH_RADIUS; d += 1) {
      const right = items[current + d];
      if (
        right?.key &&
        !cache.has(right.key) &&
        !inflight.has(right.key) &&
        !unavailableKeysRef.current.has(right.key)
      ) {
        missing.push(right);
      }
      if (d > 0) {
        const left = items[current - d];
        if (
          left?.key &&
          !cache.has(left.key) &&
          !inflight.has(left.key) &&
          !unavailableKeysRef.current.has(left.key)
        ) {
          missing.push(left);
        }
      }
    }
    if (missing.length > 0) {
      loadBatchMeta(missing);
    }
    if (hasMore && current >= items.length - LOAD_MORE_THRESHOLD) {
      onNeedMore?.();
    }
  }, [
    current,
    items,
    hasMore,
    onNeedMore,
    loadBatchMeta,
    onlineTick,
    isOffline,
    exiting,
    isClosing,
  ]);

  // Предзагружаем screen1280 для ±1 соседних фото, чтобы свайп был мгновенным
  useEffect(() => {
    if (isOffline || exiting || isClosing) return;
    const cache = metaCacheRef.current;
    const preloaded = preloadedImagesRef.current;
    for (const offset of [1, -1]) {
      const neighbor = items[current + offset];
      if (!neighbor?.key) continue;
      const meta = lruGet(cache, neighbor.key)?.data;
      if (!meta || neighbor.isVideo || meta.isVideo) continue;
      const screenUrl = urlOf(meta.screen1280 ?? meta['screen-1280']);
      if (!screenUrl || preloaded.has(screenUrl)) continue;
      lruAddSet(preloaded, screenUrl, PRELOAD_CACHE_MAX_ENTRIES);
      const img = new Image();
      img.decoding = 'async';
      img.src = screenUrl;
    }
  }, [current, items, metaVersion, isOffline, exiting, isClosing]);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const menuEl = menuRef.current;
    if (menuEl) {
      const menuItems = Array.from(
        menuEl.querySelectorAll('[role="menuitem"]:not(:disabled)'),
      );
      if (menuItems.length > 0) {
        const target =
          menuFocusTargetRef.current === 'last'
            ? menuItems[menuItems.length - 1]
            : menuItems[0];
        menuFocusTargetRef.current = 'first';
        target?.focus();
      }
    }
    const onPointerDown = (event) => {
      if (menuWrapRef.current && !menuWrapRef.current.contains(event.target)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [menuOpen]);

  useEffect(() => {
    const onKey = (e) => {
      if (effectivePauseKeyboard || exiting || isClosing) return;
      if (
        overlayRef.current &&
        e.target instanceof Node &&
        !overlayRef.current.contains(e.target) &&
        e.target !== document.body &&
        e.target !== document.documentElement
      ) {
        return;
      }

      if (e.key === 'Escape') {
        if (document.fullscreenElement || document.webkitFullscreenElement) {
          return;
        }
        if (menuOpen) {
          e.preventDefault();
          setMenuOpen(false);
          menuTriggerRef.current?.focus();
          return;
        }
        if (infoOpen) {
          e.preventDefault();
          setInfoOpen(false);
          return;
        }
        safeClose();
        return;
      }

      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const tag = String(e.target?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      if (e.code === 'KeyI' || e.key === 'i' || e.key === 'I') {
        e.preventDefault();
        if (!infoOpen) {
          setMenuOpen(false);
          setInfoOpen(true);
        } else {
          setInfoOpen(false);
        }
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [
    safeClose,
    menuOpen,
    infoOpen,
    effectivePauseKeyboard,
    exiting,
    isClosing,
  ]);

  const resetSwipeStyles = useCallback((animate = false) => {
    const container = containerRef.current;
    const overlay = overlayRef.current;
    if (!container || !overlay) return;
    if (swipeTimerRef.current !== null) {
      clearTimeout(swipeTimerRef.current);
      swipeTimerRef.current = null;
    }
    if (animate) {
      container.style.transition =
        'transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1)';
      overlay.style.transition = 'opacity 180ms ease-out';
      container.style.transform = 'translate3d(0, 0, 0) scale(1)';
      overlay.style.opacity = '1';
      swipeTimerRef.current = window.setTimeout(() => {
        swipeTimerRef.current = null;
        if (containerRef.current) {
          containerRef.current.style.transition = '';
          containerRef.current.style.transform = '';
          containerRef.current.style.willChange = '';
        }
        if (overlayRef.current) {
          overlayRef.current.style.transition = '';
          overlayRef.current.style.opacity = '';
        }
      }, 190);
    } else {
      container.style.transition = '';
      container.style.transform = '';
      container.style.willChange = '';
      overlay.style.transition = '';
      overlay.style.opacity = '';
    }
  }, []);

  const handleTouchStart = useCallback(
    (event) => {
      if (event.touches.length >= 2) {
        multiTouchActiveRef.current = true;
        swipeStateRef.current.active = false;
        swipeStateRef.current.axis = null;
        if (swiperRef.current && !swiperRef.current.destroyed) {
          swiperRef.current.allowTouchMove = false;
        }
        resetSwipeStyles(false);
        return;
      }
      restoreSwiperTouchMove();
      if (
        closingRef.current ||
        event.touches.length !== 1 ||
        zoomScaleRef.current > ZOOM_ACTIVE_THRESHOLD ||
        menuOpen
      ) {
        swipeStateRef.current.active = false;
        return;
      }
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest('video, [data-no-swipe-close="true"]')
      ) {
        swipeStateRef.current.active = false;
        return;
      }
      if (swipeTimerRef.current !== null) {
        clearTimeout(swipeTimerRef.current);
        swipeTimerRef.current = null;
      }
      const touch = event.touches[0];
      swipeStateRef.current = {
        active: true,
        startX: touch.clientX,
        startY: touch.clientY,
        lastDx: 0,
        lastDy: 0,
        axis: null,
      };
    },
    [menuOpen, restoreSwiperTouchMove, resetSwipeStyles],
  );

  const handleTouchMove = useCallback(
    (event) => {
      const swipe = swipeStateRef.current;
      if (!swipe.active) return;

      if (
        event.touches.length > 1 ||
        multiTouchActiveRef.current ||
        zoomScaleRef.current > ZOOM_ACTIVE_THRESHOLD
      ) {
        swipe.active = false;
        swipe.axis = null;
        if (event.touches.length > 1) {
          multiTouchActiveRef.current = true;
        }
        if (swiperRef.current && !swiperRef.current.destroyed) {
          swiperRef.current.allowTouchMove = false;
        }
        resetSwipeStyles(false);
        return;
      }

      const touch = event.touches[0];
      const dx = touch.clientX - swipe.startX;
      const dy = touch.clientY - swipe.startY;
      swipe.lastDx = dx;
      swipe.lastDy = dy;

      if (swipe.axis === null) {
        if (Math.abs(dx) < 10 && Math.abs(dy) < 10) {
          return;
        }
        if (dy > 0 && Math.abs(dy) > Math.abs(dx) * SWIPE_CLOSE_AXIS_RATIO) {
          swipe.axis = 'down';
          if (containerRef.current) {
            containerRef.current.style.willChange = 'transform';
          }
          if (swiperRef.current && !swiperRef.current.destroyed) {
            swiperRef.current.allowTouchMove = false;
          }
        } else {
          swipe.axis = 'other';
          swipe.active = false;
          return;
        }
      }

      if (swipe.axis === 'down') {
        const container = containerRef.current;
        const overlay = overlayRef.current;
        const offsetY = Math.max(0, dy);
        const progress = Math.min(1, offsetY / 320);
        if (container) {
          container.style.transition = 'none';
          container.style.transform = `translate3d(0, ${offsetY}px, 0) scale(${1 - progress * 0.06})`;
        }
        if (overlay) {
          overlay.style.transition = 'none';
          overlay.style.opacity = String(Math.max(0.25, 1 - progress * 0.72));
        }
      }
    },
    [resetSwipeStyles],
  );

  const snapNearOneZoom = useCallback(() => {
    if (multiTouchActiveRef.current) return;
    const swiper = swiperRef.current;
    const swiperScale =
      swiper && !swiper.destroyed ? Number(swiper.zoom?.scale) : NaN;
    const effectiveScale =
      Number.isFinite(swiperScale) && swiperScale > 0
        ? swiperScale
        : zoomScaleRef.current;

    if (effectiveScale > ZOOM_ACTIVE_THRESHOLD) {
      zoomScaleRef.current = effectiveScale;
      setIsZoomed(true);
      return;
    }

    const needsReset =
      effectiveScale !== 1 ||
      zoomScaleRef.current !== 1 ||
      hasResidualZoomTranslate(swiper);

    zoomScaleRef.current = 1;
    setIsZoomed(false);
    if (needsReset && swiper && !swiper.destroyed && swiper.zoom) {
      try {
        swiper.zoom.out();
      } catch {
        // ignore zoom snap-back errors
      }
    }
  }, []);

  const handleTouchEnd = useCallback(
    (event) => {
      if (!event?.touches || event.touches.length === 0) {
        multiTouchActiveRef.current = false;
      }
      snapNearOneZoom();
      restoreSwiperTouchMove();
      const swipe = swipeStateRef.current;
      if (!swipe.active) return;
      const { axis, lastDx, lastDy } = swipe;
      swipe.active = false;
      swipe.axis = null;

      if (axis !== 'down') return;

      if (
        lastDy > SWIPE_CLOSE_MIN_DY &&
        Math.abs(lastDy) > Math.abs(lastDx) * SWIPE_CLOSE_AXIS_RATIO
      ) {
        const container = containerRef.current;
        const overlay = overlayRef.current;
        if (container) {
          container.style.transition = 'transform 130ms ease-out';
          container.style.transform = `translate3d(0, ${Math.max(lastDy + 80, 200)}px, 0) scale(0.92)`;
        }
        if (overlay) {
          overlay.style.transition = 'opacity 130ms ease-out';
          overlay.style.opacity = '0';
        }
        if (swipeTimerRef.current !== null) {
          clearTimeout(swipeTimerRef.current);
        }
        swipeTimerRef.current = window.setTimeout(() => {
          swipeTimerRef.current = null;
          if (isMountedRef.current) {
            safeClose({ immediate: true });
          }
        }, 130);
      } else {
        resetSwipeStyles(true);
      }
    },
    [safeClose, resetSwipeStyles, restoreSwiperTouchMove, snapNearOneZoom],
  );

  const handleSwiperReady = useCallback(
    (swiper) => {
      swiperRef.current = swiper;
      syncSwiperKeyboard(menuOpenRef.current || pauseKeyboardRef.current);
    },
    [syncSwiperKeyboard],
  );

  const handleZoomChange = useCallback((_swiper, scale) => {
    const numeric = Number(scale) || 1;
    zoomScaleRef.current = numeric;
    const zoomed = numeric > ZOOM_ACTIVE_THRESHOLD;
    setIsZoomed(zoomed);
    if (swiperRef.current && !swiperRef.current.destroyed) {
      swiperRef.current.allowTouchMove = shouldAllowSwiperTouchMove({
        multiTouchActive: multiTouchActiveRef.current,
        zoomScale: numeric,
      });
    }
  }, []);

  const handleSlideChange = useCallback((s) => {
    zoomScaleRef.current = 1;
    multiTouchActiveRef.current = false;
    hdActiveKeyRef.current = '';
    setIsZoomed(false);
    setMenuOpen(false);
    setHdActiveKey('');
    setHdStatus('idle');
    if (s && !s.destroyed) {
      s.allowTouchMove = true;
      if (
        s.zoom &&
        (Number(s.zoom.scale) !== 1 || hasResidualZoomTranslate(s))
      ) {
        try {
          s.zoom.out();
        } catch {
          // ignore zoom reset errors on virtual slide transition
        }
      }
    } else if (swiperRef.current && !swiperRef.current.destroyed) {
      swiperRef.current.allowTouchMove = true;
    }
    setCurrent(s.activeIndex);
  }, []);

  const handleHdStatusChange = useCallback((itemKey, nextStatus) => {
    if (hdActiveKeyRef.current !== itemKey) return;
    if (nextStatus === 'error') {
      hdActiveKeyRef.current = '';
      setHdActiveKey('');
      setHdStatus('error');
      return;
    }
    setHdStatus(nextStatus);
  }, []);

  const currentItem = items[current];
  const isCurrentUnavailable = Boolean(
    currentItem?.key && unavailableByKey[currentItem.key],
  );
  const currentMetaEntry = currentItem
    ? metaCacheRef.current.get(currentItem.key) || null
    : null;
  const currentMeta = currentMetaEntry?.data || null;
  const isCurrentVideo = Boolean(currentMeta?.isVideo || currentItem?.isVideo);
  const currentHdSource = useMemo(
    () =>
      isCurrentUnavailable
        ? null
        : resolveHdViewSource(currentItem, currentMeta, {
            isShareMode,
            shareAllowDownload,
            isOffline,
          }),
    [
      isCurrentUnavailable,
      currentItem,
      currentMeta,
      isShareMode,
      shareAllowDownload,
      isOffline,
    ],
  );
  const isHdActive = Boolean(
    !isCurrentUnavailable &&
      currentItem?.key &&
      hdActiveKey === currentItem.key &&
      currentHdSource,
  );
  const downloadHref =
    currentItem && !isCurrentUnavailable
      ? getDownloadHref(currentItem, currentMeta, {
          shareToken,
          shareAllowDownload,
          shareViewGrant,
          isOffline,
        })
      : null;
  const downloadLabel = isCurrentVideo
    ? hasOriginalVideo(currentMeta)
      ? t('lightbox.downloadVideoOriginal')
      : t('lightbox.downloadVideo')
    : t('lightbox.downloadOriginal');

  const parsedTotalCount = Number(totalCount);
  const hasKnownTotal =
    Number.isFinite(parsedTotalCount) && parsedTotalCount > 0;
  const resolvedTotal = hasKnownTotal
    ? Math.max(items.length, Math.floor(parsedTotalCount))
    : items.length;

  const currentProbed = currentItem?.key
    ? probedMediaByKey[currentItem.key] || null
    : null;

  const currentLocationOverride =
    currentItem?.key &&
    Object.prototype.hasOwnProperty.call(
      locationOverridesByKey,
      currentItem.key,
    )
      ? locationOverridesByKey[currentItem.key]
      : null;

  const currentItemForLocation = useMemo(() => {
    if (!currentItem) return null;
    if (currentLocationOverride) {
      return {
        ...currentItem,
        latitude: currentLocationOverride.latitude,
        longitude: currentLocationOverride.longitude,
      };
    }
    return currentItem;
  }, [currentItem, currentLocationOverride]);

  const currentMetaForLocation = useMemo(() => {
    if (!currentMeta) return null;
    if (currentLocationOverride) {
      return {
        ...currentMeta,
        latitude: currentLocationOverride.latitude,
        longitude: currentLocationOverride.longitude,
      };
    }
    return currentMeta;
  }, [currentMeta, currentLocationOverride]);

  const effectiveFolderPath = useMemo(
    () => resolveItemFolderPath(currentItem, folderPath),
    [currentItem, folderPath],
  );

  const ownLocation = useMemo(() => {
    if (isShareMode || !currentItemForLocation) return null;
    const itemLat =
      currentMetaForLocation?.latitude ?? currentItemForLocation.latitude;
    const itemLon =
      currentMetaForLocation?.longitude ?? currentItemForLocation.longitude;
    return isValidGeoCoord(itemLat, itemLon);
  }, [isShareMode, currentItemForLocation, currentMetaForLocation]);

  const hasOwnLocation = Boolean(ownLocation);

  const albumFallbackLocation = useMemo(() => {
    if (isShareMode || !albumMap || albumMap.enabled === false) return null;
    const coords = isValidGeoCoord(albumMap.lat, albumMap.lon);
    if (!coords) return null;
    return {
      latitude: coords.latitude,
      longitude: coords.longitude,
      label: sanitizeDisplayText(albumMap.label || '', 80),
    };
  }, [isShareMode, albumMap]);

  const canEditLocation = Boolean(
    canEdit &&
      !isShareMode &&
      !isOffline &&
      currentItem?.key &&
      effectiveFolderPath,
  );

  const effectiveLocation = useMemo(
    () =>
      resolveItemEffectiveLocation(
        currentItemForLocation,
        currentMetaForLocation,
        { isShareMode, albumMap },
      ),
    [currentItemForLocation, currentMetaForLocation, isShareMode, albumMap],
  );

  const locationPickerContextPoints = useMemo(() => {
    if (hasOwnLocation || !albumFallbackLocation) return [];
    return [
      {
        folderPath: effectiveFolderPath,
        albumTitle,
        latitude: albumFallbackLocation.latitude,
        longitude: albumFallbackLocation.longitude,
        label: albumFallbackLocation.label || albumTitle || undefined,
        isAlbumPin: true,
      },
    ];
  }, [hasOwnLocation, albumFallbackLocation, effectiveFolderPath, albumTitle]);

  useEffect(() => {
    if (
      !locationEditOpen ||
      !canEditLocation ||
      locationPlacesLoadedRef.current ||
      isOffline ||
      isNavigatorOffline()
    ) {
      return undefined;
    }
    locationPlacesAbortRef.current?.abort();
    const controller = new AbortController();
    locationPlacesAbortRef.current = controller;

    fetch(API_PLACES, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!data || !isMountedRef.current || controller.signal.aborted) return;
        locationPlacesLoadedRef.current = true;
        setSavedPlaces(
          sortSavedPlacesList(Array.isArray(data.places) ? data.places : []),
        );
      })
      .catch(() => {
        // non-fatal: user can still pick coordinates directly on map
      });

    return () => {
      controller.abort();
      if (locationPlacesAbortRef.current === controller) {
        locationPlacesAbortRef.current = null;
      }
    };
  }, [locationEditOpen, canEditLocation, isOffline]);

  const handleCreateSavedPlace = useCallback(
    async ({ name, latitude, longitude, radiusM, icon } = {}) => {
      try {
        const res = await csrfFetch(API_PLACES, {
          method: 'POST',
          body: JSON.stringify({
            name,
            latitude,
            longitude,
            ...(radiusM !== undefined ? { radiusM } : {}),
            ...(icon !== undefined ? { icon } : {}),
          }),
        });
        const { data } = await parseApiResponse(
          res,
          tRef.current('places.errorSave'),
        );
        const created = data?.place || null;
        if (created && isMountedRef.current) {
          setSavedPlaces((prev) =>
            sortSavedPlacesList([
              created,
              ...prev.filter((p) => String(p.id) !== String(created.id)),
            ]),
          );
          notify({
            status: 'success',
            message: tRef.current('places.savedToast', {
              name: created.name || name || '',
            }),
          });
        }
        return created;
      } catch (err) {
        if (isMountedRef.current) {
          notifyError(err, tRef.current('places.errorSave'));
        }
        throw err;
      }
    },
    [csrfFetch],
  );

  const handleDeleteSavedPlace = useCallback(
    async (placeId) => {
      try {
        const res = await csrfFetch(
          `${API_PLACES}/${encodeURIComponent(placeId)}`,
          { method: 'DELETE' },
        );
        await parseApiResponse(res, tRef.current('places.errorDelete'));
        if (isMountedRef.current) {
          setSavedPlaces((prev) =>
            prev.filter((p) => String(p.id) !== String(placeId)),
          );
          notify({
            status: 'success',
            message: tRef.current('places.deletedToast'),
          });
        }
      } catch (err) {
        if (isMountedRef.current) {
          notifyError(err, tRef.current('places.errorDelete'));
        }
        throw err;
      }
    },
    [csrfFetch],
  );

  const effectiveLocLat = effectiveLocation?.latitude ?? null;
  const effectiveLocLon = effectiveLocation?.longitude ?? null;
  const effectiveLocIsFallback = Boolean(effectiveLocation?.isAlbumFallback);
  const effectiveLocLabel = effectiveLocation?.label || '';

  const mapFocusPoint = useMemo(() => {
    if (effectiveLocLat === null || effectiveLocLon === null) return null;
    return {
      lat: effectiveLocLat,
      lon: effectiveLocLon,
      zoom: effectiveLocIsFallback ? 11 : 14,
    };
  }, [effectiveLocLat, effectiveLocLon, effectiveLocIsFallback]);

  const mapSingleItem = useMemo(() => {
    if (
      !currentItem?.key ||
      effectiveLocLat === null ||
      effectiveLocLon === null
    ) {
      return null;
    }
    return {
      key: currentItem.key,
      latitude: effectiveLocLat,
      longitude: effectiveLocLon,
      isAlbumFallback: effectiveLocIsFallback,
    };
  }, [
    currentItem?.key,
    effectiveLocLat,
    effectiveLocLon,
    effectiveLocIsFallback,
  ]);

  const currentItemPreviewSrc = useMemo(() => {
    if (!currentItem) return '';
    return isShareMode
      ? currentItem.url || ''
      : resolvePreviewSrc(currentItem) || currentItem.url || '';
  }, [currentItem, isShareMode]);

  const currentItemTakenAt =
    currentMetaForLocation?.takenAt ?? currentItem?.takenAt ?? null;

  const mapModalPoints = useMemo(() => {
    if (
      !currentItem?.key ||
      effectiveLocLat === null ||
      effectiveLocLon === null
    ) {
      return [];
    }
    return [
      {
        key: currentItem.key,
        etag: currentItem.etag || undefined,
        url: currentItemPreviewSrc,
        folderPath: effectiveFolderPath,
        albumTitle,
        isVideo: Boolean(currentItem.isVideo),
        takenAt: currentItemTakenAt,
        latitude: effectiveLocLat,
        longitude: effectiveLocLon,
        label: effectiveLocLabel || albumTitle || undefined,
        isAlbumPin: effectiveLocIsFallback,
      },
    ];
  }, [
    currentItem?.key,
    currentItem?.etag,
    currentItem?.isVideo,
    currentItemPreviewSrc,
    effectiveFolderPath,
    albumTitle,
    currentItemTakenAt,
    effectiveLocLat,
    effectiveLocLon,
    effectiveLocLabel,
    effectiveLocIsFallback,
  ]);

  const handleCloseMapModal = useCallback(() => {
    setMapModalOpen(false);
  }, []);

  const currentViewsOverride =
    currentItem?.key &&
    Object.prototype.hasOwnProperty.call(viewsByKey, currentItem.key)
      ? viewsByKey[currentItem.key]
      : null;

  const currentViewsCount = useMemo(
    () =>
      isShareMode
        ? 0
        : resolveItemViewsCount(currentItem, currentMeta, currentViewsOverride),
    [isShareMode, currentItem, currentMeta, currentViewsOverride],
  );

  const currentCaptionOverride =
    currentItem?.key &&
    Object.prototype.hasOwnProperty.call(captionByKey, currentItem.key)
      ? captionByKey[currentItem.key]
      : undefined;

  const currentCaption = useMemo(
    () =>
      resolveItemCaption(currentItem, currentMeta, {
        isShareMode,
        captionOverride: currentCaptionOverride,
      }),
    [currentItem, currentMeta, isShareMode, currentCaptionOverride],
  );

  const infoRows = useMemo(
    () =>
      buildInfoRows(currentItemForLocation, currentMetaForLocation, t, lang, {
        isShareMode,
        shareAllowDownload,
        albumTitle,
        albumMap,
        index: current,
        totalCount: resolvedTotal,
        probedMedia: currentProbed,
        viewsOverride: currentViewsOverride,
        canEditLocation,
      }),
    [
      currentItemForLocation,
      currentMetaForLocation,
      t,
      lang,
      isShareMode,
      shareAllowDownload,
      albumTitle,
      albumMap,
      current,
      resolvedTotal,
      currentProbed,
      currentViewsOverride,
      canEditLocation,
    ],
  );

  const showEditActions = Boolean(
    canEdit && !isShareMode && (onSetCover || onSoftDelete) && currentItem,
  );

  const handleToggleHd = useCallback(() => {
    if (!currentItem?.key || !currentHdSource) return;
    setMenuOpen(false);
    if (hdActiveKeyRef.current === currentItem.key) {
      hdActiveKeyRef.current = '';
      setHdActiveKey('');
      setHdStatus('idle');
      return;
    }
    // Подписанная ссылка на оригинал живёт 3 мин — освежим, если кэш старый
    if (currentHdSource.mode === 'original') {
      handleRefreshStaleMeta(currentItem.key, { forceOnError: false });
    }
    hdActiveKeyRef.current = currentItem.key;
    setHdActiveKey(currentItem.key);
    setHdStatus('loading');
  }, [currentItem, currentHdSource, handleRefreshStaleMeta]);

  const handleActionToggleInfo = useCallback(() => {
    setMenuOpen(false);
    setInfoOpen((prev) => !prev);
  }, []);

  const handleActionOpenCaption = useCallback(() => {
    if (isShareMode || !currentItem?.key) return;
    setMenuOpen(false);
    setCaptionDraft(currentCaption);
    setCaptionEditorOpen(true);
  }, [isShareMode, currentItem?.key, currentCaption]);

  const submitCaptionValue = useCallback(
    async (rawValue) => {
      if (isShareMode || !currentItem?.key || captionSaving) return;
      const targetKey = currentItem.key;
      const normalized = normalizeCaptionText(rawValue);
      setCaptionSaving(true);
      try {
        const res = await csrfFetch(API_MEDIA_CAPTION, {
          method: 'PUT',
          body: JSON.stringify({
            key: targetKey,
            caption: normalized || null,
          }),
        });
        const { data } = await parseApiResponse(
          res,
          t('lightbox.captionError'),
        );
        if (!isMountedRef.current) return;
        const savedCaption = normalizeCaptionText(data?.caption ?? normalized);
        const savedBy =
          typeof data?.captionUpdatedBy === 'string'
            ? data.captionUpdatedBy
            : null;
        setCaptionByKey((prev) => ({ ...prev, [targetKey]: savedCaption }));
        const cached = metaCacheRef.current.get(targetKey);
        if (cached?.data) {
          metaCacheRef.current.set(targetKey, {
            ...cached,
            data: {
              ...cached.data,
              caption: savedCaption || null,
              captionUpdatedBy: savedBy,
            },
          });
          setMetaVersion((v) => v + 1);
        }
        onCaptionSaved?.(targetKey, savedCaption || null, savedBy);
        setCaptionExpanded(false);
        setCaptionEditorOpen(false);
        notify({
          status: 'success',
          message: savedCaption
            ? t('lightbox.captionSaved')
            : t('lightbox.captionCleared'),
        });
      } catch (err) {
        if (!isMountedRef.current) return;
        notifyError(err, t('lightbox.captionError'));
      } finally {
        if (isMountedRef.current) {
          setCaptionSaving(false);
        }
      }
    },
    [
      isShareMode,
      currentItem?.key,
      captionSaving,
      csrfFetch,
      onCaptionSaved,
      t,
    ],
  );

  const handleSaveCaptionForm = useCallback(
    (event) => {
      event.preventDefault();
      void submitCaptionValue(captionDraft);
    },
    [captionDraft, submitCaptionValue],
  );

  const handleClearCaption = useCallback(() => {
    void submitCaptionValue('');
  }, [submitCaptionValue]);

  const handleActionShowOnMap = useCallback(() => {
    if (isShareMode || !effectiveLocation) return;
    setMenuOpen(false);
    setMapModalOpen(true);
  }, [isShareMode, effectiveLocation]);

  const handleOpenLocationEditor = useCallback(() => {
    if (!canEditLocation || !currentItem?.key) return;
    setMenuOpen(false);
    setMapModalOpen(false);
    setLocationDraft(
      ownLocation
        ? { lat: ownLocation.latitude, lon: ownLocation.longitude }
        : null,
    );
    setLocationEditOpen(true);
  }, [canEditLocation, currentItem?.key, ownLocation]);

  const handleEditLocationFromMap = useCallback(() => {
    handleOpenLocationEditor();
  }, [handleOpenLocationEditor]);

  const submitPhotoLocation = useCallback(
    async ({ clear = false } = {}) => {
      if (
        locationSavingRef.current ||
        !canEditLocation ||
        !currentItem?.key ||
        !effectiveFolderPath
      ) {
        return;
      }
      const targetKey = currentItem.key;
      const targetFolderPath = effectiveFolderPath;
      let validCoords = null;
      if (!clear) {
        validCoords = isValidGeoCoord(locationDraft?.lat, locationDraft?.lon);
        if (!validCoords) return;
      }

      locationSavingRef.current = true;
      setLocationSaving(true);
      try {
        const res = await csrfFetch(API_BATCH_MEDIA_LOCATION, {
          method: 'POST',
          body: JSON.stringify({
            folderPath: targetFolderPath,
            keys: [targetKey],
            latitude: clear ? null : validCoords.latitude,
            longitude: clear ? null : validCoords.longitude,
          }),
        });
        const { data } = await parseApiResponse(
          res,
          tRef.current('map.photoLocationFailed'),
        );

        const returnedCoords = clear
          ? null
          : isValidGeoCoord(data?.latitude, data?.longitude) || validCoords;
        const nextLat = returnedCoords ? returnedCoords.latitude : null;
        const nextLon = returnedCoords ? returnedCoords.longitude : null;

        if (typeof onUpdateItemLocation === 'function') {
          onUpdateItemLocation(targetKey, nextLat, nextLon);
        } else if (clear) {
          onClearItemLocation?.(targetKey);
        }

        if (!isMountedRef.current) return;

        const cachedEntry = metaCacheRef.current.get(targetKey);
        if (cachedEntry?.data) {
          metaCacheRef.current.set(targetKey, {
            ...cachedEntry,
            data: {
              ...cachedEntry.data,
              latitude: nextLat,
              longitude: nextLon,
            },
          });
          setMetaVersion((v) => v + 1);
        }

        setLocationOverridesByKey((prev) => ({
          ...prev,
          [targetKey]: { latitude: nextLat, longitude: nextLon },
        }));

        if (activeItemKeyRef.current === targetKey) {
          setLocationEditOpen(false);
        }

        notify({
          status: 'success',
          message: clear
            ? tRef.current('map.photoLocationCleared')
            : tRef.current('map.photoLocationSaved'),
        });
      } catch (err) {
        if (isMountedRef.current) {
          notifyError(err, tRef.current('map.photoLocationFailed'));
        }
      } finally {
        locationSavingRef.current = false;
        if (isMountedRef.current) {
          setLocationSaving(false);
        }
      }
    },
    [
      canEditLocation,
      currentItem?.key,
      effectiveFolderPath,
      locationDraft?.lat,
      locationDraft?.lon,
      csrfFetch,
      onUpdateItemLocation,
      onClearItemLocation,
    ],
  );

  const handleClearLocation = useCallback(
    async (targetKey) => {
      if (!targetKey || isShareMode || !canEdit) return;
      const res = await csrfFetch(API_CLEAR_MEDIA_LOCATION, {
        method: 'POST',
        body: JSON.stringify({ key: targetKey }),
      });
      await parseApiResponse(res, t('map.clearLocationError'));
      if (typeof onUpdateItemLocation === 'function') {
        onUpdateItemLocation(targetKey, null, null);
      } else {
        onClearItemLocation?.(targetKey);
      }
      if (!isMountedRef.current) return;
      const cachedEntry = metaCacheRef.current.get(targetKey);
      if (cachedEntry?.data) {
        metaCacheRef.current.set(targetKey, {
          ...cachedEntry,
          data: {
            ...cachedEntry.data,
            latitude: null,
            longitude: null,
          },
        });
        setMetaVersion((v) => v + 1);
      }
      setLocationOverridesByKey((prev) => ({
        ...prev,
        [targetKey]: { latitude: null, longitude: null },
      }));
      notify({
        status: 'success',
        message: t('map.clearLocationSuccess'),
      });
      const hasAlbumFallback = Boolean(
        albumMap &&
          albumMap.enabled !== false &&
          isValidGeoCoord(albumMap.lat, albumMap.lon),
      );
      if (!hasAlbumFallback) {
        setMapModalOpen(false);
      }
    },
    [
      albumMap,
      canEdit,
      csrfFetch,
      isShareMode,
      onUpdateItemLocation,
      onClearItemLocation,
      t,
    ],
  );

  const handleActionShare = useCallback(async () => {
    if (!currentItem) return;
    setMenuOpen(false);
    if (typeof onOpenShareItem === 'function' && !isShareMode) {
      onOpenShareItem(currentItem);
      return;
    }
    const shareUrl = typeof window !== 'undefined' ? window.location.href : '';
    const fallbackShareTitle = t('lightbox.shareFallbackTitle');
    const shareTitle = isShareMode
      ? sanitizeDisplayText(albumTitle || fallbackShareTitle, 80) ||
        fallbackShareTitle
      : sanitizeDisplayText(
          albumTitle || folderPath || fallbackShareTitle,
          80,
        ) || fallbackShareTitle;
    if (
      typeof navigator !== 'undefined' &&
      typeof navigator.share === 'function'
    ) {
      try {
        await navigator.share({
          title: shareTitle,
          url: shareUrl,
        });
        return;
      } catch (err) {
        if (err?.name === 'AbortError') return;
      }
    }
    if (shareUrl) {
      const copied = await copyTextToClipboard(shareUrl);
      if (copied) {
        notify({
          status: 'success',
          title: t('common.copied'),
          message: t('shareModal.copiedMessage'),
        });
      }
    }
  }, [currentItem, onOpenShareItem, isShareMode, albumTitle, folderPath, t]);

  const handleActionDownload = useCallback(() => {
    if (!downloadHref) return;
    setMenuOpen(false);
    triggerSameOriginDownload(downloadHref);
  }, [downloadHref]);

  const handleActionSetCover = useCallback(() => {
    if (!currentItem?.key) return;
    setMenuOpen(false);
    menuTriggerRef.current?.focus();
    onSetCover?.(currentItem.key);
  }, [currentItem, onSetCover]);

  const handleActionSoftDelete = useCallback(() => {
    if (!currentItem) return;
    setMenuOpen(false);
    menuTriggerRef.current?.focus();
    onSoftDelete?.(currentItem);
  }, [currentItem, onSoftDelete]);

  const handleEdgeNav = useCallback(
    (direction, event) => {
      event.preventDefault();
      event.stopPropagation();
      if (
        !shouldHandleEdgeTap({
          direction,
          currentIndex: current,
          itemCount: items.length,
          isZoomed,
          menuOpen,
        })
      ) {
        return;
      }
      const swiper = swiperRef.current;
      if (!swiper || swiper.destroyed) return;
      if (direction === 'prev') {
        swiper.slidePrev(220);
      } else {
        swiper.slideNext(220);
      }
    },
    [current, items.length, isZoomed, menuOpen],
  );

  const handleMenuTriggerKeyDown = useCallback((event) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent?.stopPropagation?.();
      menuFocusTargetRef.current = 'first';
      setInfoOpen(false);
      setMenuOpen(true);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent?.stopPropagation?.();
      menuFocusTargetRef.current = 'last';
      setInfoOpen(false);
      setMenuOpen(true);
    }
  }, []);

  const handleActionMenuKeyDown = useCallback((event) => {
    const menuEl = menuRef.current;
    if (!menuEl) return;
    const menuItems = Array.from(
      menuEl.querySelectorAll('[role="menuitem"]:not(:disabled)'),
    );
    if (menuItems.length === 0) return;

    const currentIdx = menuItems.indexOf(document.activeElement);

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent?.stopPropagation?.();
      const nextIdx = currentIdx >= 0 ? (currentIdx + 1) % menuItems.length : 0;
      menuItems[nextIdx]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent?.stopPropagation?.();
      const prevIdx =
        currentIdx >= 0
          ? (currentIdx - 1 + menuItems.length) % menuItems.length
          : menuItems.length - 1;
      menuItems[prevIdx]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent?.stopPropagation?.();
      menuItems[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent?.stopPropagation?.();
      menuItems[menuItems.length - 1]?.focus();
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent?.stopPropagation?.();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent?.stopPropagation?.();
      setMenuOpen(false);
      menuTriggerRef.current?.focus();
    } else if (event.key === 'Tab') {
      setMenuOpen(false);
    }
  }, []);

  const handleContainerPointerDown = useCallback(
    (event) => {
      menuOpenOnPointerDownRef.current = menuOpen;
      backdropDownRef.current = {
        x: event.clientX,
        y: event.clientY,
      };
    },
    [menuOpen],
  );

  const handleContainerPointerCancel = useCallback(() => {
    backdropDownRef.current = null;
    menuOpenOnPointerDownRef.current = false;
  }, []);

  const handleContainerClick = useCallback(
    (event) => {
      event.stopPropagation();
      const down = backdropDownRef.current;
      backdropDownRef.current = null;
      if (menuOpenOnPointerDownRef.current) {
        menuOpenOnPointerDownRef.current = false;
        return;
      }
      if (zoomScaleRef.current > ZOOM_ACTIVE_THRESHOLD) {
        return;
      }
      if (
        down &&
        (Math.abs(event.clientX - down.x) > 8 ||
          Math.abs(event.clientY - down.y) > 8)
      ) {
        return;
      }
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (
        target.closest(
          'img, video, button, a, [role="menu"], [role="menuitem"], [data-no-backdrop-close="true"]',
        )
      ) {
        return;
      }
      const isBackdrop =
        target === containerRef.current ||
        target.classList.contains(styles.container) ||
        target.classList.contains(styles.swiper) ||
        target.classList.contains('swiper-wrapper') ||
        target.classList.contains(styles.slide) ||
        target.classList.contains(styles.zoomContainer) ||
        target.classList.contains(styles.videoWrap);
      if (isBackdrop) {
        safeClose();
      }
    },
    [safeClose],
  );

  const genericImageAlt = t('shareView.openImageAria');
  const edgeLayout = getEdgeTapLayout({ isVideo: isCurrentVideo, isZoomed });
  const canGoPrev =
    edgeLayout.enabled &&
    shouldHandleEdgeTap({
      direction: 'prev',
      currentIndex: current,
      itemCount: items.length,
      isZoomed,
      menuOpen,
    });
  const canGoNext =
    edgeLayout.enabled &&
    shouldHandleEdgeTap({
      direction: 'next',
      currentIndex: current,
      itemCount: items.length,
      isZoomed,
      menuOpen,
    });

  const overlayClosing = isClosing || exiting;
  const showViewsPill = Boolean(
    !isShareMode && !isZoomed && currentViewsCount > 0 && !overlayClosing,
  );
  const showCaptionPill = Boolean(
    !isShareMode && currentCaption && !isZoomed && !infoOpen && !overlayClosing,
  );
  const captionCharsRemaining = Math.max(
    0,
    CAPTION_MAX_LENGTH - captionDraft.length,
  );
  const isLocationDraftValid = Boolean(
    isValidGeoCoord(locationDraft?.lat, locationDraft?.lon),
  );

  const overlayContent = (
    <div
      ref={overlayRef}
      className={`${styles.overlay}${overlayClosing ? ` ${styles.overlayClosing}` : ''}`}
      style={isClosing && !exiting ? { pointerEvents: 'auto' } : undefined}
      onClick={() => {
        if (
          !overlayClosing &&
          !mapModalOpen &&
          !captionEditorOpen &&
          !locationEditOpen &&
          zoomScaleRef.current <= ZOOM_ACTIVE_THRESHOLD
        ) {
          safeClose();
        }
      }}
      onPointerUp={() => {
        snapNearOneZoom();
        restoreSwiperTouchMove();
      }}
      onPointerCancel={restoreSwiperTouchMove}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={handleTouchEnd}
      aria-modal="true"
      role="dialog"
      aria-label={t('common.gallery')}
      tabIndex={-1}
    >
      <LightboxAmbientBackdrop
        previewSrc={currentItemPreviewSrc}
        isZoomed={isZoomed}
      />
      <div
        ref={containerRef}
        className={`${styles.container}${isZoomed ? ` ${styles.swiperZoomed}` : ''}`}
        onPointerDown={handleContainerPointerDown}
        onPointerCancel={handleContainerPointerCancel}
        onClick={handleContainerClick}
      >
        {/* В DOM только текущий слайд и соседи: открытие и свайп не зависят
          от размера папки */}
        <LightboxCarousel
          items={items}
          current={current}
          metaCacheRef={metaCacheRef}
          metaVersion={metaVersion}
          isOffline={isOffline}
          unavailableByKey={unavailableByKey}
          shareToken={shareToken}
          shareAllowDownload={shareAllowDownload}
          genericImageAlt={genericImageAlt}
          hdActiveKey={hdActiveKey}
          onHdStatusChange={handleHdStatusChange}
          onSwiperReady={handleSwiperReady}
          onZoomChange={handleZoomChange}
          onSlideChange={handleSlideChange}
          onRefreshStaleMeta={handleRefreshStaleMeta}
          onProbeMedia={handleProbeMedia}
        />
      </div>

      <button
        type="button"
        className={`${styles.navEdgePrev} ${isCurrentVideo ? styles.navEdgeVideo : ''} ${!canGoPrev ? styles.navEdgeDisabled : ''}`}
        aria-label={t('lightbox.prevEdgeAria')}
        data-no-swipe-close="true"
        data-no-backdrop-close="true"
        disabled={!canGoPrev}
        onClick={(e) => handleEdgeNav('prev', e)}
      >
        <ChevronLeft className={styles.navEdgeIcon} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={`${styles.navEdgeNext} ${isCurrentVideo ? styles.navEdgeVideo : ''} ${!canGoNext ? styles.navEdgeDisabled : ''}`}
        aria-label={t('lightbox.nextEdgeAria')}
        data-no-swipe-close="true"
        data-no-backdrop-close="true"
        disabled={!canGoNext}
        onClick={(e) => handleEdgeNav('next', e)}
      >
        <ChevronRight className={styles.navEdgeIcon} aria-hidden="true" />
      </button>

      {showViewsPill && (
        <div
          className={styles.viewsPill}
          data-no-swipe-close="true"
          data-no-backdrop-close="true"
          aria-label={t('lightbox.viewsAria', {
            count: formatNumber(currentViewsCount, lang),
          })}
          title={t('lightbox.viewsAria', {
            count: formatNumber(currentViewsCount, lang),
          })}
        >
          <Eye size={13} aria-hidden="true" />
          <span>{formatNumber(currentViewsCount, lang)}</span>
        </div>
      )}

      <div
        className={styles.topBar}
        data-no-swipe-close="true"
        data-no-backdrop-close="true"
        onClick={(e) => e.stopPropagation()}
      >
        {isHdActive && (
          <button
            type="button"
            className={`${styles.hdBadge} ${hdStatus === 'loading' ? styles.hdBadgeLoading : ''}`}
            onClick={handleToggleHd}
            aria-pressed="true"
            title={t('lightbox.exitHdOriginal')}
          >
            {hdStatus === 'loading' ? (
              <>
                <Loader2 className={styles.spinIcon} aria-hidden="true" />
                <span>{t('lightbox.hdLoading')}</span>
              </>
            ) : (
              <span>{t('lightbox.hdActiveBadge')}</span>
            )}
          </button>
        )}

        {isShareMode &&
          shareAllowDownload &&
          downloadHref &&
          !isCurrentUnavailable && (
            <button
              type="button"
              className={styles.downloadBtn}
              onClick={handleActionDownload}
              aria-label={t('lightbox.downloadBtn')}
              title={t('lightbox.downloadBtn')}
            >
              <Download size={17} aria-hidden="true" />
            </button>
          )}

        {currentItem && (
          <div ref={menuWrapRef} className={styles.menuWrap}>
            <button
              ref={menuTriggerRef}
              type="button"
              className={`${styles.actionsTrigger} ${menuOpen ? styles.actionsTriggerActive : ''}`}
              onClick={() => {
                menuFocusTargetRef.current = 'first';
                if (!menuOpen) {
                  setInfoOpen(false);
                  setMenuOpen(true);
                } else {
                  setMenuOpen(false);
                }
              }}
              onKeyDown={handleMenuTriggerKeyDown}
              aria-label={t('lightbox.actionsAria')}
              aria-expanded={menuOpen}
              aria-haspopup="menu"
              aria-controls={menuOpen ? 'lightbox-actions-menu' : undefined}
              title={t('lightbox.actionsTitle')}
            >
              <MoreHorizontal size={17} aria-hidden="true" />
            </button>

            {menuOpen && (
              <div
                ref={menuRef}
                id="lightbox-actions-menu"
                className={styles.actionMenu}
                role="menu"
                aria-label={t('lightbox.actionsAria')}
                onKeyDown={handleActionMenuKeyDown}
              >
                {currentHdSource && (
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    className={`${styles.actionMenuItem} ${isHdActive ? styles.actionMenuItemActive : ''}`}
                    onClick={handleToggleHd}
                  >
                    <Hd size={16} aria-hidden="true" />
                    <span className={styles.actionMenuItemLabel}>
                      {isHdActive
                        ? t('lightbox.exitHdOriginal')
                        : t('lightbox.viewHdOriginal')}
                    </span>
                    {isHdActive && (
                      <Check
                        className={styles.actionMenuCheck}
                        aria-hidden="true"
                      />
                    )}
                  </button>
                )}

                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className={`${styles.actionMenuItem} ${infoOpen ? styles.actionMenuItemActive : ''}`}
                  onClick={handleActionToggleInfo}
                >
                  <Info size={16} aria-hidden="true" />
                  <span className={styles.actionMenuItemLabel}>
                    {t('lightbox.detailsTitle')}
                  </span>
                  <kbd className={styles.menuShortcut} aria-hidden="true">
                    I
                  </kbd>
                </button>

                {!isShareMode && !isOffline && (
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    className={styles.actionMenuItem}
                    onClick={handleActionOpenCaption}
                  >
                    <PenLine size={16} aria-hidden="true" />
                    <span className={styles.actionMenuItemLabel}>
                      {currentCaption
                        ? t('lightbox.captionEditAction')
                        : t('lightbox.captionAddAction')}
                    </span>
                  </button>
                )}

                {!isShareMode && effectiveLocation && (
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    className={styles.actionMenuItem}
                    onClick={handleActionShowOnMap}
                  >
                    <MapPin size={16} aria-hidden="true" />
                    <span className={styles.actionMenuItemLabel}>
                      {t('map.lightboxAction')}
                    </span>
                  </button>
                )}

                {canEditLocation && (
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    className={styles.actionMenuItem}
                    onClick={handleOpenLocationEditor}
                  >
                    <MapPin size={16} aria-hidden="true" />
                    <span className={styles.actionMenuItemLabel}>
                      {hasOwnLocation
                        ? t('map.editLocation')
                        : t('map.addLocation')}
                    </span>
                  </button>
                )}

                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className={styles.actionMenuItem}
                  onClick={handleActionShare}
                >
                  <Share2 size={16} aria-hidden="true" />
                  <span className={styles.actionMenuItemLabel}>
                    {t('lightbox.shareItem')}
                  </span>
                </button>

                {downloadHref && (
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    className={styles.actionMenuItem}
                    onClick={handleActionDownload}
                  >
                    <Download size={16} aria-hidden="true" />
                    <span className={styles.actionMenuItemLabel}>
                      {downloadLabel}
                    </span>
                  </button>
                )}

                {showEditActions && (
                  <>
                    <div
                      className={styles.actionMenuDivider}
                      role="separator"
                    />
                    {onSetCover && (
                      <button
                        type="button"
                        role="menuitem"
                        tabIndex={-1}
                        className={styles.actionMenuItem}
                        onClick={handleActionSetCover}
                      >
                        <Star size={16} aria-hidden="true" />
                        <span className={styles.actionMenuItemLabel}>
                          {t('lightbox.setCover')}
                        </span>
                      </button>
                    )}
                    {onSoftDelete && (
                      <button
                        type="button"
                        role="menuitem"
                        tabIndex={-1}
                        className={`${styles.actionMenuItem} ${styles.actionMenuDanger}`}
                        onClick={handleActionSoftDelete}
                      >
                        <Trash2 size={16} aria-hidden="true" />
                        <span className={styles.actionMenuItemLabel}>
                          {t('lightbox.moveToTrash')}
                        </span>
                      </button>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        )}

        <button
          type="button"
          onClick={() => safeClose()}
          className={styles.closeBtn}
          aria-label={t('common.close')}
          title={t('lightbox.closeTitle')}
        >
          <X size={17} aria-hidden="true" />
        </button>
      </div>

      {showCaptionPill && (
        <div
          className={`${styles.captionBar}${
            isCurrentVideo ? ` ${styles.captionBarVideo}` : ''
          }`}
          data-no-swipe-close="true"
          data-no-backdrop-close="true"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className={`${styles.captionPill}${
              captionExpanded ? ` ${styles.captionPillExpanded}` : ''
            }`}
            aria-expanded={captionExpanded}
            aria-label={
              captionExpanded
                ? t('lightbox.captionCollapseAria')
                : t('lightbox.captionExpandAria')
            }
            onClick={() => setCaptionExpanded((prev) => !prev)}
          >
            {currentCaption}
          </button>
        </div>
      )}

      <aside
        className={`${styles.infoDrawer} ${infoOpen ? styles.infoDrawerOpen : ''}`}
        aria-hidden={!infoOpen}
        aria-label={t('lightbox.detailsAria')}
        data-no-swipe-close="true"
        data-no-backdrop-close="true"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.infoHead}>
          <span className={styles.infoTitle}>{t('lightbox.detailsTitle')}</span>
          <button
            type="button"
            className={styles.infoClose}
            onClick={() => setInfoOpen(false)}
            aria-label={t('lightbox.detailsCloseAria')}
            tabIndex={infoOpen ? 0 : -1}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        {infoRows.length > 0 ? (
          <dl className={styles.infoList}>
            {infoRows.map((row) => (
              <div key={row.key} className={styles.infoRow}>
                <dt className={styles.infoLabel}>{row.label}</dt>
                <dd className={styles.infoValue}>
                  {row.key === 'location' && !isShareMode ? (
                    <span className={styles.infoLocationValue}>
                      <span>{row.value}</span>
                      {row.isAlbumFallback && (
                        <span className={styles.infoLocationNote}>
                          {row.locationLabel || t('map.albumFallbackHint')}
                        </span>
                      )}
                      <span className={styles.infoLocationActions}>
                        {row.hasLocation !== false && effectiveLocation && (
                          <button
                            type="button"
                            className={styles.infoMapBtn}
                            onClick={() => setMapModalOpen(true)}
                            tabIndex={infoOpen ? 0 : -1}
                            aria-label={t('map.lightboxAction')}
                            title={t('map.lightboxAction')}
                          >
                            <MapPin size={13} aria-hidden="true" />
                            <span>{t('map.lightboxAction')}</span>
                          </button>
                        )}
                        {canEditLocation && (
                          <button
                            type="button"
                            className={`${styles.infoMapBtn} ${styles.infoMapBtnEdit}`}
                            onClick={handleOpenLocationEditor}
                            tabIndex={infoOpen ? 0 : -1}
                            aria-label={
                              hasOwnLocation
                                ? t('map.editLocation')
                                : t('map.addLocation')
                            }
                            title={
                              hasOwnLocation
                                ? t('map.editLocation')
                                : t('map.addLocation')
                            }
                          >
                            <MapPin size={13} aria-hidden="true" />
                            <span>
                              {hasOwnLocation
                                ? t('map.editLocation')
                                : t('map.addLocation')}
                            </span>
                          </button>
                        )}
                      </span>
                    </span>
                  ) : (
                    row.value
                  )}
                </dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className={styles.infoEmpty}>{t('lightbox.infoUnavailable')}</p>
        )}
      </aside>
    </div>
  );

  return (
    <>
      {typeof document !== 'undefined'
        ? createPortal(overlayContent, document.body)
        : overlayContent}

      {!isShareMode &&
        !overlayClosing &&
        captionEditorOpen &&
        currentItem &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className={styles.captionModalBackdrop}
            role="presentation"
            onClick={(e) => {
              if (e.target === e.currentTarget && !captionSaving) {
                handleCloseCaptionEditor();
              }
            }}
          >
            <div
              ref={captionDialogRef}
              className={styles.captionModal}
              role="dialog"
              aria-modal="true"
              aria-labelledby="lightbox-caption-title"
              tabIndex={-1}
            >
              <div className={styles.captionModalHead}>
                <h2
                  id="lightbox-caption-title"
                  className={styles.captionModalTitle}
                >
                  {t('lightbox.captionModalTitle')}
                </h2>
                <button
                  type="button"
                  className={styles.captionModalClose}
                  onClick={handleCloseCaptionEditor}
                  disabled={captionSaving}
                  aria-label={t('common.close')}
                >
                  <X size={16} aria-hidden="true" />
                </button>
              </div>
              <form
                className={styles.captionForm}
                onSubmit={handleSaveCaptionForm}
              >
                <textarea
                  ref={captionTextareaRef}
                  className={styles.captionTextarea}
                  aria-labelledby="lightbox-caption-title"
                  value={captionDraft}
                  onChange={(e) =>
                    setCaptionDraft(e.target.value.slice(0, CAPTION_MAX_LENGTH))
                  }
                  onKeyDown={(e) => {
                    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                      e.preventDefault();
                      void submitCaptionValue(captionDraft);
                    }
                  }}
                  placeholder={t('lightbox.captionPlaceholder')}
                  maxLength={CAPTION_MAX_LENGTH}
                  rows={3}
                  disabled={captionSaving}
                />
                <div className={styles.captionFooter}>
                  <span className={styles.captionCharsLeft}>
                    {t('lightbox.captionCharsLeft', {
                      count: formatNumber(captionCharsRemaining, lang),
                    })}
                  </span>
                  <div className={styles.captionActions}>
                    {currentCaption && (
                      <button
                        type="button"
                        className={styles.captionBtnDanger}
                        onClick={handleClearCaption}
                        disabled={captionSaving}
                      >
                        {t('lightbox.captionClear')}
                      </button>
                    )}
                    <button
                      type="button"
                      className={styles.captionBtnSecondary}
                      onClick={handleCloseCaptionEditor}
                      disabled={captionSaving}
                    >
                      {t('common.cancel')}
                    </button>
                    <button
                      type="submit"
                      className={styles.captionBtnPrimary}
                      disabled={captionSaving}
                    >
                      {captionSaving
                        ? t('common.saving')
                        : t('lightbox.captionSave')}
                    </button>
                  </div>
                </div>
              </form>
            </div>
          </div>,
          document.body,
        )}

      {!isShareMode &&
        !overlayClosing &&
        locationEditOpen &&
        currentItem &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className={styles.locationModalBackdrop}
            role="presentation"
            onClick={(e) => {
              if (e.target === e.currentTarget && !locationSaving) {
                handleCloseLocationEditor();
              }
            }}
          >
            <div
              ref={locationDialogRef}
              className={styles.locationModal}
              role="dialog"
              aria-modal="true"
              aria-labelledby="lightbox-location-title"
              tabIndex={-1}
            >
              <div className={styles.locationModalHead}>
                <h2
                  id="lightbox-location-title"
                  className={styles.locationModalTitle}
                >
                  {hasOwnLocation
                    ? t('map.photoLocationTitleEdit')
                    : t('map.photoLocationTitleAdd')}
                </h2>
                <button
                  ref={locationCloseBtnRef}
                  type="button"
                  className={styles.captionModalClose}
                  onClick={handleCloseLocationEditor}
                  disabled={locationSaving}
                  aria-label={t('common.close')}
                >
                  <X size={16} aria-hidden="true" />
                </button>
              </div>

              {!hasOwnLocation && albumFallbackLocation && (
                <p className={styles.locationFallbackHint}>
                  {t('map.albumFallbackHint')}
                  {albumFallbackLocation.label
                    ? ` · ${albumFallbackLocation.label}`
                    : ''}
                </p>
              )}

              <div className={styles.locationModalBody}>
                <Suspense
                  fallback={
                    <div
                      className={styles.locationPickerSkeleton}
                      aria-hidden="true"
                    />
                  }
                >
                  <LazyLocationPicker
                    value={locationDraft}
                    onChange={setLocationDraft}
                    places={savedPlaces}
                    onCreatePlace={handleCreateSavedPlace}
                    onDeletePlace={handleDeleteSavedPlace}
                    points={locationPickerContextPoints}
                    mapConfig={mapConfig}
                    canManagePlaces
                    allowClear={false}
                    compact
                  />
                </Suspense>
              </div>

              <div className={styles.locationModalFooter}>
                {hasOwnLocation && (
                  <button
                    type="button"
                    className={styles.captionBtnDanger}
                    onClick={() => void submitPhotoLocation({ clear: true })}
                    disabled={locationSaving}
                  >
                    {t('map.clearLocation')}
                  </button>
                )}
                <div className={styles.locationModalActions}>
                  <button
                    type="button"
                    className={styles.captionBtnSecondary}
                    onClick={handleCloseLocationEditor}
                    disabled={locationSaving}
                  >
                    {t('common.cancel')}
                  </button>
                  <button
                    type="button"
                    className={styles.captionBtnPrimary}
                    onClick={() => void submitPhotoLocation({ clear: false })}
                    disabled={locationSaving || !isLocationDraftValid}
                  >
                    {locationSaving
                      ? t('common.saving')
                      : t('map.savePhotoLocation')}
                  </button>
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {!overlayClosing &&
        !isShareMode &&
        mapModalOpen &&
        effectiveLocation &&
        currentItem &&
        mapFocusPoint &&
        mapSingleItem && (
          <Suspense fallback={null}>
            <PhotoMapModal
              open={mapModalOpen}
              onClose={handleCloseMapModal}
              title={t('map.lightboxModalTitle')}
              subtitle={effectiveLocLabel || albumTitle || undefined}
              points={mapModalPoints}
              initialMode={
                mapConfig?.streetsEnabled !== false && !isOffline
                  ? 'streets'
                  : 'silhouette'
              }
              focusPoint={mapFocusPoint}
              mapConfig={mapConfig}
              singleItem={mapSingleItem}
              canEdit={canEdit}
              onEditLocation={
                canEditLocation ? handleEditLocationFromMap : undefined
              }
              onClearLocation={
                canEdit && !effectiveLocIsFallback
                  ? handleClearLocation
                  : undefined
              }
            />
          </Suspense>
        )}
    </>
  );
}
