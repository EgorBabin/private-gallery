import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowUpDown,
  Check,
  ChevronLeft,
  ChevronRight,
  CopyCheck,
  Eye,
  Film,
  ImagePlus,
  Layers,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import InfoHint from '../InfoHint/InfoHint';
import { useDialogA11y } from '@/components/useDialogA11y';
import { useCsrfFetch } from '@/hooks/useCsrfFetch';
import { formatBytes, useI18n } from '@/i18n';
import {
  computeFastContentFingerprint,
  detectBurstAndDuplicateGroups,
  extractClientTakenAtMs,
  runWithConcurrency,
} from '@/utils/contentFingerprint';
import {
  COVER_UPLOAD_ACCEPT,
  MEDIA_UPLOAD_ACCEPT,
  canPreviewInBrowser,
  canPreviewVideoInBrowser,
  fileExtension,
  formatDuration,
  sanitizeDisplayName,
  sanitizeDisplayText,
} from '@/utils/imageFormats';
import styles from './UploadPanel.module.css';

const SERVER_HEALTH_API = '/api/gallery/server-health';
const CHECK_DUPLICATES_API = '/api/gallery/check-duplicates';
const HEALTH_POLL_INTERVAL_MS = 30_000;
const DUPLICATE_BATCH_LIMIT = 50;
const DUPLICATE_CHECK_TIMEOUT_MS = 10_000;
const DUPLICATE_RETRY_DELAYS_MS = [3000, 8000, 15000];
const FINGERPRINT_RE = /^v1:\d+:[a-f0-9]{64}$/;
const VIDEO_THUMB_MAX_WIDTH = 320;
const IMAGE_THUMB_MAX_WIDTH = 320;
const VIDEO_PROBE_TIMEOUT_MS = 8000;
const VIDEO_FRAME_WAIT_AFTER_META_MS = 2500;
const IMAGE_THUMB_TIMEOUT_MS = 6000;
const MAX_UHD_PIXEL_AREA = 3840 * 2160;
const CLIENT_PREP_CONCURRENCY = 6;
const MAX_QUEUE_FILES = 150;
const EXIF_PROBE_MAX_BYTES = 64 * 1024;

/* testable-helpers:start */
function resolveStripGpsHint(stripGpsChecked, serverStripGpsDefault, t) {
  if (stripGpsChecked) {
    return t('upload.stripGpsHintManual');
  }
  if (serverStripGpsDefault) {
    return t('upload.stripGpsHintAdminPolicy');
  }
  return t('upload.stripGpsHintKeep');
}

function resolveUploadStripGpsOption(stripGpsChecked) {
  return stripGpsChecked ? true : undefined;
}
/* testable-helpers:end */

function formatPlaceholderExt(file, fallback) {
  const ext = sanitizeDisplayText(
    fileExtension(file).slice(1).toUpperCase(),
    8,
  );
  return ext || fallback;
}

function formatMbLimit(mb, t) {
  const num = Number(mb);
  if (!Number.isFinite(num) || num <= 0) return '';
  if (num >= 1024) {
    const gb = num / 1024;
    return `${Number.isInteger(gb) ? gb : gb.toFixed(1)} ${t('common.unitGB')}`;
  }
  return `${Math.round(num)} ${t('common.unitMB')}`;
}

function isResolutionAbove4K(width, height) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (w <= 0 || h <= 0) return false;
  return w * h > MAX_UHD_PIXEL_AREA;
}

function normalizeServerHealth(data) {
  if (!data || typeof data !== 'object') return null;
  const src =
    data.health && typeof data.health === 'object' ? data.health : data;
  const rawStatus = String(
    src.serverStatus || src.healthStatus || src.state || src.status || '',
  )
    .trim()
    .toLowerCase();
  if (
    rawStatus !== 'idle' &&
    rawStatus !== 'busy' &&
    rawStatus !== 'low_disk'
  ) {
    return null;
  }
  const activeJobs = Math.max(0, Math.floor(Number(src.activeJobs) || 0));
  const activeVideoUploads = Math.max(
    0,
    Math.floor(Number(src.activeVideoUploads) || 0),
  );
  const queuedJobs = Math.max(0, Math.floor(Number(src.queuedJobs) || 0));
  const freeDiskNum = Number(src.freeDiskGb);
  const freeDiskGb =
    Number.isFinite(freeDiskNum) && freeDiskNum >= 0 ? freeDiskNum : null;
  return {
    status: rawStatus,
    activeJobs,
    activeVideoUploads,
    queuedJobs,
    freeDiskGb,
  };
}

function formatHealthCopy(health, t) {
  if (!health) return null;
  if (health.status !== 'busy' && health.status !== 'low_disk') {
    return null;
  }
  const diskText =
    health.freeDiskGb !== null
      ? `${health.freeDiskGb.toFixed(1)} ${t('common.unitGB')}`
      : '';

  if (health.status === 'low_disk') {
    return {
      symbol: '▲',
      toneClass: styles.healthLowDisk,
      text: diskText
        ? t('upload.healthLowDiskWithSpace', { disk: diskText })
        : t('upload.healthLowDisk'),
    };
  }

  const activeTotal = health.activeJobs + (health.activeVideoUploads || 0);
  const parts = [
    t('upload.healthBusy', { active: activeTotal }),
    t('upload.healthQueue', { count: health.queuedJobs }),
  ];
  if (diskText) parts.push(t('upload.healthFree', { disk: diskText }));
  return {
    symbol: '◐',
    toneClass: styles.healthBusy,
    text: parts.join(' · '),
  };
}

function sortItemsChronologically(items, takenAtById) {
  if (!Array.isArray(items) || items.length <= 1) {
    return items;
  }
  return items
    .map((item, originalIndex) => {
      const rawMs = takenAtById[item.id];
      const takenAtMs =
        Number.isFinite(rawMs) && rawMs > 0 ? Number(rawMs) : null;
      return { item, originalIndex, takenAtMs };
    })
    .sort((a, b) => {
      if (a.takenAtMs !== null && b.takenAtMs !== null) {
        if (a.takenAtMs !== b.takenAtMs) {
          return a.takenAtMs - b.takenAtMs;
        }
        return a.originalIndex - b.originalIndex;
      }
      if (a.takenAtMs !== null) return -1;
      if (b.takenAtMs !== null) return 1;
      return a.originalIndex - b.originalIndex;
    })
    .map((entry) => entry.item);
}

async function extractClientTakenAtInfo(file) {
  if (!file) {
    return { takenAtMs: null, exifTakenAtMs: null };
  }
  const lm = Number(file.lastModified);
  const lastModifiedMs = Number.isFinite(lm) && lm > 0 ? lm : null;

  // Передаём Blob-срез без свойства lastModified, чтобы extractClientTakenAtMs
  // вернул только реальную EXIF-дату съёмки (DateTimeOriginal), без фолбэка на mtime файла.
  if (typeof file.slice === 'function') {
    const size = Math.max(0, Number(file.size) || 0);
    const headBlob = file.slice(0, Math.min(size, EXIF_PROBE_MAX_BYTES));
    const exifMs = await extractClientTakenAtMs(headBlob);
    return {
      takenAtMs: exifMs ?? lastModifiedMs,
      exifTakenAtMs: exifMs,
    };
  }
  if (file instanceof ArrayBuffer || ArrayBuffer.isView(file)) {
    const exifMs = await extractClientTakenAtMs(file);
    return { takenAtMs: exifMs, exifTakenAtMs: exifMs };
  }
  return { takenAtMs: lastModifiedMs, exifTakenAtMs: null };
}

/**
 * Последовательно создаёт компактное 320px JPEG-превью фотографии, чтобы
 * 15 оригиналов по 48 МП / 100 МБ не декодировались одновременно в RAM (iOS OOM).
 */
async function extractImageThumb(file, signal) {
  if (
    !file ||
    signal?.aborted ||
    typeof document === 'undefined' ||
    typeof URL === 'undefined'
  ) {
    return null;
  }

  if (typeof createImageBitmap === 'function') {
    let bitmap = null;
    try {
      bitmap = await createImageBitmap(file, {
        resizeWidth: IMAGE_THUMB_MAX_WIDTH,
        resizeQuality: 'low',
      });
      if (signal?.aborted || !bitmap) return null;
      const bw = Number(bitmap.width) || 0;
      const bh = Number(bitmap.height) || 0;
      if (bw > 0 && bh > 0) {
        const scale = Math.min(1, IMAGE_THUMB_MAX_WIDTH / bw);
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(bw * scale));
        canvas.height = Math.max(1, Math.round(bh * scale));
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
          return canvas.toDataURL('image/jpeg', 0.76);
        }
      }
    } catch {
      // fallback на <img> + canvas
    } finally {
      try {
        bitmap?.close?.();
      } catch {
        // ignore
      }
    }
  }

  if (signal?.aborted) return null;

  return new Promise((resolve) => {
    const tempUrl = URL.createObjectURL(file);
    const img = new Image();
    img.decoding = 'async';
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener('abort', onAbort);
      img.onload = null;
      img.onerror = null;
      img.src = '';
      URL.revokeObjectURL(tempUrl);
    };

    const finish = (dataUrl) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(dataUrl);
    };

    const onAbort = () => finish(null);
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = window.setTimeout(() => finish(null), IMAGE_THUMB_TIMEOUT_MS);

    img.onload = () => {
      const iw = Number(img.naturalWidth) || 0;
      const ih = Number(img.naturalHeight) || 0;
      if (iw <= 0 || ih <= 0) {
        finish(null);
        return;
      }
      let dataUrl = null;
      try {
        const scale = Math.min(1, IMAGE_THUMB_MAX_WIDTH / iw);
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(iw * scale));
        canvas.height = Math.max(1, Math.round(ih * scale));
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          dataUrl = canvas.toDataURL('image/jpeg', 0.76);
        }
      } catch {
        dataUrl = null;
      }
      finish(dataUrl);
    };

    img.onerror = () => finish(null);
    img.src = tempUrl;
  });
}

/**
 * Последовательно извлекает 1 компактное JPEG-превью, длительность и размеры
 * видео через offscreen <video> + <canvas> (#t=0.001 для Safari) и немедленно
 * освобождает декодер (src = '', load()), чтобы 5×3 ГБ видео не тормозили браузер.
 */
function extractVideoMetaAndThumb(file, signal) {
  return new Promise((resolve) => {
    if (
      !file ||
      signal?.aborted ||
      typeof document === 'undefined' ||
      typeof URL === 'undefined'
    ) {
      resolve({
        durationSec: null,
        videoWidth: 0,
        videoHeight: 0,
        thumbDataUrl: null,
      });
      return;
    }

    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';

    const tempUrl = URL.createObjectURL(file);
    let settled = false;
    let overallTimer = null;
    let frameTimer = null;
    const capturedMeta = {
      durationSec: null,
      videoWidth: 0,
      videoHeight: 0,
    };

    const cleanup = () => {
      if (overallTimer !== null) {
        clearTimeout(overallTimer);
        overallTimer = null;
      }
      if (frameTimer !== null) {
        clearTimeout(frameTimer);
        frameTimer = null;
      }
      signal?.removeEventListener('abort', handleAbort);
      video.onloadedmetadata = null;
      video.onloadeddata = null;
      video.onseeked = null;
      video.onerror = null;
      try {
        video.pause();
        video.removeAttribute('src');
        video.load();
      } catch {
        // ignore
      }
      URL.revokeObjectURL(tempUrl);
    };

    const finish = (thumbDataUrl = null) => {
      if (settled) return;
      settled = true;
      const result = {
        ...capturedMeta,
        thumbDataUrl,
      };
      cleanup();
      resolve(result);
    };

    const captureFrame = () => {
      const vw = Number(video.videoWidth) || capturedMeta.videoWidth;
      const vh = Number(video.videoHeight) || capturedMeta.videoHeight;
      if (vw > 0 && vh > 0) {
        capturedMeta.videoWidth = vw;
        capturedMeta.videoHeight = vh;
      }
      if (Number.isFinite(video.duration) && video.duration > 0) {
        capturedMeta.durationSec = video.duration;
      }

      if (vw <= 0 || vh <= 0 || video.readyState < 2) {
        finish(null);
        return;
      }

      let dataUrl = null;
      try {
        const scale = Math.min(1, VIDEO_THUMB_MAX_WIDTH / vw);
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(vw * scale));
        canvas.height = Math.max(1, Math.round(vh * scale));
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          dataUrl = canvas.toDataURL('image/jpeg', 0.78);
        }
      } catch {
        dataUrl = null;
      }
      finish(dataUrl);
    };

    const handleAbort = () => finish(null);
    signal?.addEventListener('abort', handleAbort, { once: true });

    overallTimer = window.setTimeout(
      () => finish(null),
      VIDEO_PROBE_TIMEOUT_MS,
    );

    video.onloadedmetadata = () => {
      if (Number.isFinite(video.duration) && video.duration > 0) {
        capturedMeta.durationSec = video.duration;
      }
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        capturedMeta.videoWidth = video.videoWidth;
        capturedMeta.videoHeight = video.videoHeight;
      }
      if (video.readyState >= 2 && video.videoWidth > 0) {
        captureFrame();
        return;
      }
      // Если декодер не отдаст кадр (например HEVC в Chromium), не держим очередь
      frameTimer = window.setTimeout(
        () => finish(null),
        VIDEO_FRAME_WAIT_AFTER_META_MS,
      );
    };

    video.onloadeddata = () => {
      captureFrame();
    };

    video.onseeked = () => {
      if (video.readyState >= 2) {
        captureFrame();
      }
    };

    video.onerror = () => {
      finish(null);
    };

    // #t=0.001 заставляет Safari декодировать первый кадр вместо чёрного экрана
    video.src = `${tempUrl}#t=0.001`;
  });
}

const QueuePreviewModal = memo(function QueuePreviewModal({
  item,
  index,
  total,
  photoThumbDataUrl,
  isServerDuplicate,
  isLocalDuplicate,
  burstInfo,
  disabled,
  onPrev,
  onNext,
  onRemove,
  onClose,
}) {
  const { lang, t } = useI18n();
  const modalRef = useRef(null);
  const [objectUrl, setObjectUrl] = useState(null);

  const canPreview = Boolean(item?.file && canPreviewInBrowser(item.file));

  useEffect(() => {
    if (!item?.file || !canPreview || typeof URL === 'undefined') {
      setObjectUrl(null);
      return undefined;
    }
    const url = URL.createObjectURL(item.file);
    setObjectUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [item?.file, canPreview]);

  useDialogA11y({
    open: Boolean(item),
    containerRef: modalRef,
    onClose,
    closeOnEscape: false,
  });

  useEffect(() => {
    if (!item) return undefined;
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose?.();
      } else if (event.key === 'ArrowLeft' && total > 1) {
        event.preventDefault();
        event.stopPropagation();
        onPrev?.();
      } else if (event.key === 'ArrowRight' && total > 1) {
        event.preventDefault();
        event.stopPropagation();
        onNext?.();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [item, total, onClose, onPrev, onNext]);

  if (!item || typeof document === 'undefined') {
    return null;
  }

  const safeName = sanitizeDisplayName(item.file?.name || t('common.file'), 48);
  const resolvedSrc = objectUrl || photoThumbDataUrl || item.previewUrl || null;

  return createPortal(
    <div
      className={styles.previewBackdrop}
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose?.();
        }
      }}
    >
      <div
        ref={modalRef}
        className={styles.previewModal}
        role="dialog"
        aria-modal="true"
        aria-label={t('upload.previewAria')}
        tabIndex={-1}
      >
        <div className={styles.previewModalTop}>
          <div className={styles.previewModalInfo}>
            <span className={styles.previewModalCounter}>
              {index + 1} / {total}
            </span>
            <span className={styles.previewModalName} title={safeName}>
              {safeName}
            </span>
            <span className={styles.previewModalSize}>
              {formatBytes(item.file?.size, lang)}
            </span>
            {burstInfo && (
              <span className={styles.previewModalBurstBadge}>
                {t('upload.burstBadge', { index: burstInfo.groupIndex })}
              </span>
            )}
            {isLocalDuplicate && (
              <span className={styles.previewModalLocalDupBadge}>
                {t('upload.localDupBadge')}
              </span>
            )}
            {isServerDuplicate && (
              <span className={styles.previewModalDupBadge}>
                {t('upload.alreadyInAlbum')}
              </span>
            )}
          </div>

          <button
            type="button"
            className={styles.previewModalCloseBtn}
            onClick={onClose}
            aria-label={t('upload.previewClose')}
            title={t('upload.previewClose')}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        <div className={styles.previewModalStage}>
          {total > 1 && (
            <button
              type="button"
              className={`${styles.previewNavBtn} ${styles.previewNavPrev}`}
              onClick={onPrev}
              aria-label={t('lightbox.prevAria')}
            >
              <ChevronLeft size={22} aria-hidden="true" />
            </button>
          )}

          {canPreview && resolvedSrc ? (
            <img
              src={resolvedSrc}
              alt={safeName}
              decoding="async"
              className={styles.previewModalImage}
            />
          ) : (
            <div className={styles.previewModalPlaceholder}>
              <span>{formatPlaceholderExt(item.file, 'FILE')}</span>
              <span className={styles.previewModalPlaceholderName}>
                {safeName}
              </span>
            </div>
          )}

          {total > 1 && (
            <button
              type="button"
              className={`${styles.previewNavBtn} ${styles.previewNavNext}`}
              onClick={onNext}
              aria-label={t('lightbox.nextAria')}
            >
              <ChevronRight size={22} aria-hidden="true" />
            </button>
          )}
        </div>

        <div className={styles.previewModalFooter}>
          <button
            type="button"
            className={styles.previewRemoveBtn}
            onClick={onRemove}
            disabled={disabled}
          >
            <Trash2 size={14} aria-hidden="true" />
            <span>{t('upload.previewRemove')}</span>
          </button>

          <button
            type="button"
            className={styles.previewCloseFooterBtn}
            onClick={onClose}
          >
            {t('upload.previewClose')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
});

const SelectedMediaCard = memo(function SelectedMediaCard({
  item,
  localMeta,
  photoThumbDataUrl,
  isDuplicate,
  isSkippedDuplicate,
  isLocalDuplicate,
  burstInfo,
  coverAccept,
  maxVideoDurationSec,
  disabled,
  onRemove,
  onOpenPreview,
  onToggleKeepDuplicate,
  onSetVideoCover,
  onClearVideoCover,
}) {
  const { lang, t } = useI18n();
  const coverInputRef = useRef(null);
  const safeName = sanitizeDisplayName(item.file?.name || t('common.file'), 28);
  const isVideo = item.kind === 'video';
  const durationSec = item.durationSec ?? localMeta?.durationSec ?? null;
  const videoWidth = item.videoWidth || localMeta?.videoWidth || 0;
  const videoHeight = item.videoHeight || localMeta?.videoHeight || 0;
  const thumbDataUrl = item.thumbDataUrl || localMeta?.thumbDataUrl || null;
  const resolvedPhotoSrc = photoThumbDataUrl || item.previewUrl || null;

  const durationLabel = isVideo ? formatDuration(durationSec) : '';
  const durationExceeded =
    isVideo &&
    Number.isFinite(durationSec) &&
    maxVideoDurationSec > 0 &&
    durationSec > maxVideoDurationSec;
  const resolutionExceeded =
    isVideo && isResolutionAbove4K(videoWidth, videoHeight);

  const hasCustomCover = isVideo && Boolean(item.coverFile);
  const hasWarn = durationExceeded || resolutionExceeded;

  return (
    <div
      className={`${styles.card} ${hasWarn ? styles.cardWarn : ''} ${isDuplicate || isLocalDuplicate ? styles.cardDuplicate : ''} ${!isDuplicate && !isLocalDuplicate && burstInfo ? styles.cardBurst : ''} ${isSkippedDuplicate ? styles.cardSkipped : ''}`}
    >
      <div className={styles.previewWrap}>
        {isVideo ? (
          <div className={styles.videoBadge}>
            <Film size={12} aria-hidden="true" />
            <span>{durationLabel || t('upload.videoBadgeFallback')}</span>
          </div>
        ) : burstInfo ? (
          <div className={styles.burstBadge}>
            {t('upload.burstBadge', { index: burstInfo.groupIndex })}
          </div>
        ) : null}

        {(isDuplicate || isLocalDuplicate) && (
          <div className={styles.badgeBottomStack}>
            {isDuplicate && (
              <div className={styles.duplicateBadge}>
                {t('upload.alreadyInAlbum')}
              </div>
            )}
            {isLocalDuplicate && (
              <div className={styles.localDupBadge}>
                {t('upload.localDupBadge')}
              </div>
            )}
          </div>
        )}

        {isVideo ? (
          hasCustomCover ? (
            canPreviewInBrowser(item.coverFile) && item.coverPreviewUrl ? (
              <img
                src={item.coverPreviewUrl}
                alt={t('upload.coverAlt', { name: safeName })}
                decoding="async"
                className={styles.previewMedia}
              />
            ) : (
              <div className={styles.placeholder}>
                <span>{formatPlaceholderExt(item.coverFile, 'COVER')}</span>
              </div>
            )
          ) : thumbDataUrl ? (
            <img
              src={thumbDataUrl}
              alt={safeName}
              decoding="async"
              className={styles.previewMedia}
            />
          ) : (
            <div className={styles.placeholder}>
              <Film size={22} aria-hidden="true" />
              <span>{formatPlaceholderExt(item.file, 'VIDEO')}</span>
            </div>
          )
        ) : (
          <button
            type="button"
            className={styles.previewTrigger}
            onClick={() => onOpenPreview?.(item.id)}
            aria-label={`${t('upload.previewAria')}: ${safeName}`}
            title={t('upload.previewAria')}
          >
            {canPreviewInBrowser(item.file) && resolvedPhotoSrc ? (
              <img
                src={resolvedPhotoSrc}
                alt={safeName}
                decoding="async"
                className={styles.previewMedia}
              />
            ) : (
              <div className={styles.placeholder} title={safeName}>
                <span>{formatPlaceholderExt(item.file, 'FILE')}</span>
              </div>
            )}
            <span className={styles.previewHoverCue} aria-hidden="true">
              <Eye size={14} />
            </span>
          </button>
        )}
      </div>

      <div className={styles.meta}>
        <div className={styles.cardMetaTop}>
          <div className={styles.nameRow}>
            <span className={styles.fileName} title={safeName}>
              {safeName}
            </span>
            <span className={styles.fileSize}>
              {formatBytes(item.file?.size, lang)}
            </span>
          </div>
          <button
            type="button"
            className={styles.removeButton}
            onClick={() => onRemove(item.id)}
            disabled={disabled}
            aria-label={t('upload.removeFileAria', { name: safeName })}
            title={t('upload.removeFileTitle')}
          >
            <Trash2 size={15} aria-hidden="true" />
          </button>
        </div>

        {isDuplicate && (
          <div className={styles.duplicateRow}>
            <span className={styles.duplicateState}>
              {isSkippedDuplicate
                ? t('upload.willSkip')
                : t('upload.willUpload')}
            </span>
            <button
              type="button"
              className={styles.duplicateToggleBtn}
              disabled={disabled}
              onClick={() => onToggleKeepDuplicate(item.id)}
            >
              {isSkippedDuplicate
                ? t('upload.uploadAction')
                : t('upload.skipAction')}
            </button>
          </div>
        )}

        {durationExceeded && (
          <div className={styles.warnText}>
            {t('upload.durationExceeded', {
              limit: formatDuration(maxVideoDurationSec),
            })}
          </div>
        )}

        {resolutionExceeded && (
          <div className={styles.warnText}>
            {t('upload.resolutionAbove4k', {
              width: videoWidth,
              height: videoHeight,
            })}
          </div>
        )}

        {isVideo && (
          <div className={styles.coverControls}>
            <input
              ref={coverInputRef}
              type="file"
              accept={coverAccept}
              className={styles.hiddenInput}
              disabled={disabled}
              onChange={(e) => {
                const chosen = e.target.files?.[0] || null;
                if (chosen) {
                  onSetVideoCover?.(item.id, chosen);
                }
                e.target.value = '';
              }}
            />
            {hasCustomCover ? (
              <>
                <span className={styles.coverStateCustom}>
                  {t('upload.coverCustomState')}
                </span>
                <div className={styles.coverButtons}>
                  <button
                    type="button"
                    className={styles.coverBtn}
                    disabled={disabled}
                    onClick={() => coverInputRef.current?.click()}
                    aria-label={t('upload.coverChangeAria')}
                    title={t('upload.coverChangeAria')}
                  >
                    <ImagePlus size={13} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className={styles.coverBtn}
                    disabled={disabled}
                    onClick={() => onClearVideoCover?.(item.id)}
                    title={t('upload.coverResetTitle')}
                  >
                    <RotateCcw size={13} aria-hidden="true" />
                    <span>{t('upload.coverAutoBtn')}</span>
                  </button>
                </div>
              </>
            ) : (
              <>
                <span className={styles.coverStateAuto}>
                  {t('upload.coverAutoState')}
                </span>
                <button
                  type="button"
                  className={styles.coverBtn}
                  disabled={disabled}
                  onClick={() => coverInputRef.current?.click()}
                  title={t('upload.coverChooseTitle')}
                >
                  <ImagePlus size={13} aria-hidden="true" />
                  <span>{t('upload.coverCustomBtn')}</span>
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
});

export default function UploadPanel({
  folderPath = '',
  items = [],
  initialFiles = null,
  onConsumeInitialFiles,
  config,
  configLoaded = true,
  uploading = false,
  disabled = false,
  onAddFiles,
  onRemoveItem,
  onRemoveItems,
  onSetVideoCover,
  onClearVideoCover,
  onVideoMeta,
  onUpload,
  onClearAll,
  onClear,
}) {
  const { t, tp } = useI18n();
  const csrfFetch = useCsrfFetch();
  const fileInputRef = useRef(null);
  const [draggingOver, setDraggingOver] = useState(false);
  const [serverHealth, setServerHealth] = useState(null);
  const [sortByTakenAt, setSortByTakenAt] = useState(true);
  const [notifyFamily, setNotifyFamily] = useState(true);
  // По запросу пользователя чекбокс удаления GPS всегда снят по умолчанию
  // (не авто-включается при получении config?.stripGpsByDefault из upload-config).
  const [stripGpsChecked, setStripGpsChecked] = useState(false);
  const serverStripGpsDefault = Boolean(
    config?.stripGpsOriginals ?? config?.stripGpsByDefault,
  );
  const [softLimitConfirmed, setSoftLimitConfirmed] = useState(false);
  const [previewItemId, setPreviewItemId] = useState(null);
  const [localVideoMetaById, setLocalVideoMetaById] = useState({});
  const [photoThumbById, setPhotoThumbById] = useState({});
  const [takenAtById, setTakenAtById] = useState({});
  const [exifTakenAtById, setExifTakenAtById] = useState({});
  const [fingerprintById, setFingerprintById] = useState({});
  const [checkedHashes, setCheckedHashes] = useState(() => new Set());
  const [failedHashes, setFailedHashes] = useState(() => new Set());
  const [duplicateHashes, setDuplicateHashes] = useState(() => new Set());
  const [keptDuplicateIds, setKeptDuplicateIds] = useState(() => new Set());
  const [dupRetryTick, setDupRetryTick] = useState(0);

  const isBusy = Boolean(uploading || disabled);
  const handleClear = onClearAll || onClear;
  const normalizedFolderPath = useMemo(
    () =>
      String(folderPath || '')
        .trim()
        .replace(/^\/+|\/+$/g, ''),
    [folderPath],
  );

  const onVideoMetaRef = useRef(onVideoMeta);
  onVideoMetaRef.current = onVideoMeta;
  const onAddFilesRef = useRef(onAddFiles);
  onAddFilesRef.current = onAddFiles;
  const onConsumeInitialFilesRef = useRef(onConsumeInitialFiles);
  onConsumeInitialFilesRef.current = onConsumeInitialFiles;
  const consumedInitialFilesRef = useRef(new WeakSet());
  const activeItemsMapRef = useRef(new Map());
  activeItemsMapRef.current = new Map(items.map((item) => [item.id, item]));
  const queuedProbeIdsRef = useRef(new Set());
  const probeQueueRef = useRef([]);
  const probingRef = useRef(false);
  const probeAbortRef = useRef(null);
  const currentProbingIdRef = useRef(null);
  const currentProbeAbortRef = useRef(null);

  const queuedPhotoThumbIdsRef = useRef(new Set());
  const photoThumbQueueRef = useRef([]);
  const photoThumbRunningRef = useRef(false);
  const photoThumbAbortRef = useRef(null);

  const takenAtDoneIdsRef = useRef(new Set());
  const takenAtInflightRef = useRef(new Set());
  const fingerprintDoneIdsRef = useRef(new Set());
  const fingerprintInflightRef = useRef(new Set());
  const fingerprintByIdRef = useRef(fingerprintById);
  fingerprintByIdRef.current = fingerprintById;
  const completedHashesRef = useRef(new Set());
  const permanentlyFailedHashesRef = useRef(new Set());
  const inflightHashesRef = useRef(new Map());
  const duplicateAbortSetRef = useRef(new Set());
  const dupRetryAttemptRef = useRef(0);
  const dupRetryTimerRef = useRef(null);
  const isMountedRef = useRef(true);
  const folderPathRef = useRef(normalizedFolderPath);
  folderPathRef.current = normalizedFolderPath;

  const abortPendingDuplicateChecks = useCallback(() => {
    if (dupRetryTimerRef.current !== null) {
      clearTimeout(dupRetryTimerRef.current);
      dupRetryTimerRef.current = null;
    }
    dupRetryAttemptRef.current = 0;
    for (const controller of Array.from(duplicateAbortSetRef.current)) {
      controller.abort();
    }
    duplicateAbortSetRef.current.clear();
    inflightHashesRef.current.clear();
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      abortPendingDuplicateChecks();
    };
  }, [abortPendingDuplicateChecks]);

  useEffect(() => {
    if (isBusy) {
      setDraggingOver(false);
    }
  }, [isBusy]);

  // Принимаем файлы, переданные извне (например, drag-and-drop со страницы альбома),
  // строго один раз для каждого объекта File (устойчиво к React StrictMode)
  // и только после загрузки конфигурации лимитов с сервера (или fallback).
  useEffect(() => {
    if (
      !configLoaded ||
      isBusy ||
      !initialFiles ||
      typeof onAddFilesRef.current !== 'function'
    ) {
      return;
    }
    const list = Array.from(initialFiles).filter(Boolean);
    if (list.length === 0) return;
    const fresh = [];
    for (const file of list) {
      if (typeof file === 'object') {
        if (consumedInitialFilesRef.current.has(file)) continue;
        consumedInitialFilesRef.current.add(file);
      }
      fresh.push(file);
    }
    if (fresh.length > 0) {
      onAddFilesRef.current(fresh);
      onConsumeInitialFilesRef.current?.();
    }
  }, [initialFiles, isBusy, configLoaded]);

  // Повторная проверка дублей при восстановлении сети
  useEffect(() => {
    const onOnline = () => {
      dupRetryAttemptRef.current = 0;
      setDupRetryTick((prev) => prev + 1);
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, []);

  // Живая «таблетка спокойствия» состояния сервера (тихо скрывается при ошибке)
  useEffect(() => {
    let active = true;
    let currentController = null;

    const fetchHealth = async () => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'hidden'
      ) {
        return;
      }
      currentController?.abort();
      const controller = new AbortController();
      currentController = controller;
      try {
        const res = await fetch(SERVER_HEALTH_API, {
          credentials: 'include',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
        if (!active || controller.signal.aborted) return;
        if (!res.ok) {
          setServerHealth(null);
          return;
        }
        const data = await res.json().catch(() => null);
        if (!active || controller.signal.aborted) return;
        setServerHealth(normalizeServerHealth(data));
      } catch (err) {
        if (err?.name === 'AbortError' || !active) return;
        setServerHealth(null);
      }
    };

    void fetchHealth();
    const timerId = window.setInterval(() => {
      void fetchHealth();
    }, HEALTH_POLL_INTERVAL_MS);

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void fetchHealth();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }

    return () => {
      active = false;
      window.clearInterval(timerId);
      currentController?.abort();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
    };
  }, []);

  // Сбрасываем результаты и отменяем незавершённые проверки дублей при смене альбома
  useEffect(() => {
    abortPendingDuplicateChecks();
    completedHashesRef.current = new Set();
    permanentlyFailedHashesRef.current = new Set();
    setCheckedHashes(new Set());
    setFailedHashes(new Set());
    setDuplicateHashes(new Set());
    setKeptDuplicateIds(new Set());
  }, [normalizedFolderPath, abortPendingDuplicateChecks]);

  // Очищаем кэши удалённых из очереди элементов
  useEffect(() => {
    const activeIds = new Set(items.map((item) => item.id));
    if (items.length === 0) {
      abortPendingDuplicateChecks();
      completedHashesRef.current = new Set();
      permanentlyFailedHashesRef.current = new Set();
      setCheckedHashes(new Set());
      setFailedHashes(new Set());
      setDuplicateHashes(new Set());
    }
    for (const id of Array.from(takenAtDoneIdsRef.current)) {
      if (!activeIds.has(id)) takenAtDoneIdsRef.current.delete(id);
    }
    for (const id of Array.from(fingerprintDoneIdsRef.current)) {
      if (!activeIds.has(id)) fingerprintDoneIdsRef.current.delete(id);
    }
    for (const id of Array.from(queuedPhotoThumbIdsRef.current)) {
      if (!activeIds.has(id)) queuedPhotoThumbIdsRef.current.delete(id);
    }
    if (photoThumbQueueRef.current.length > 0) {
      photoThumbQueueRef.current = photoThumbQueueRef.current.filter((id) =>
        activeIds.has(id),
      );
    }
    setLocalVideoMetaById((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((k) => activeIds.has(k))) return prev;
      const next = {};
      for (const k of keys) {
        if (activeIds.has(k)) next[k] = prev[k];
      }
      return next;
    });
    setPhotoThumbById((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((k) => activeIds.has(k))) return prev;
      const next = {};
      for (const k of keys) {
        if (activeIds.has(k)) next[k] = prev[k];
      }
      return next;
    });
    setTakenAtById((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((k) => activeIds.has(k))) return prev;
      const next = {};
      for (const k of keys) {
        if (activeIds.has(k)) next[k] = prev[k];
      }
      return next;
    });
    setExifTakenAtById((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((k) => activeIds.has(k))) return prev;
      const next = {};
      for (const k of keys) {
        if (activeIds.has(k)) next[k] = prev[k];
      }
      return next;
    });
    const activeHashes = new Set();
    const currentFingerprints = fingerprintByIdRef.current;
    for (const k of Object.keys(currentFingerprints)) {
      if (activeIds.has(k) && currentFingerprints[k]) {
        activeHashes.add(currentFingerprints[k]);
      }
    }
    for (const checkedHash of Array.from(completedHashesRef.current)) {
      if (!activeHashes.has(checkedHash)) {
        completedHashesRef.current.delete(checkedHash);
      }
    }
    for (const failedHash of Array.from(permanentlyFailedHashesRef.current)) {
      if (!activeHashes.has(failedHash)) {
        permanentlyFailedHashesRef.current.delete(failedHash);
      }
    }
    if (items.length > 0) {
      setCheckedHashes((prev) => {
        if (prev.size === 0) return prev;
        let changed = false;
        const next = new Set();
        for (const hash of prev) {
          if (activeHashes.has(hash)) {
            next.add(hash);
          } else {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      setFailedHashes((prev) => {
        if (prev.size === 0) return prev;
        let changed = false;
        const next = new Set();
        for (const hash of prev) {
          if (activeHashes.has(hash)) {
            next.add(hash);
          } else {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
    setFingerprintById((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((k) => activeIds.has(k))) return prev;
      const next = {};
      for (const k of keys) {
        if (activeIds.has(k)) {
          next[k] = prev[k];
        }
      }
      return next;
    });
    setKeptDuplicateIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set();
      for (const id of prev) {
        if (activeIds.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [items, abortPendingDuplicateChecks]);

  // Последовательная генерация компактных 320px миниатюр для фото (защита от OOM на iOS)
  useEffect(() => {
    const controller = new AbortController();
    const queued = queuedPhotoThumbIdsRef.current;
    photoThumbAbortRef.current = controller;
    return () => {
      controller.abort();
      photoThumbAbortRef.current = null;
      photoThumbQueueRef.current = [];
      queued.clear();
      photoThumbRunningRef.current = false;
    };
  }, []);

  useEffect(() => {
    for (const item of items) {
      if (
        item.kind === 'image' &&
        item.file &&
        canPreviewInBrowser(item.file) &&
        !queuedPhotoThumbIdsRef.current.has(item.id)
      ) {
        queuedPhotoThumbIdsRef.current.add(item.id);
        photoThumbQueueRef.current.push(item.id);
      }
    }

    if (
      photoThumbRunningRef.current ||
      photoThumbQueueRef.current.length === 0
    ) {
      return;
    }

    const mySignal = photoThumbAbortRef.current?.signal;
    if (!mySignal || mySignal.aborted) {
      return;
    }

    const drainPhotoThumbs = async () => {
      photoThumbRunningRef.current = true;
      try {
        while (photoThumbQueueRef.current.length > 0) {
          if (
            mySignal.aborted ||
            photoThumbAbortRef.current?.signal !== mySignal
          ) {
            return;
          }
          const nextId = photoThumbQueueRef.current.shift();
          const target = activeItemsMapRef.current.get(nextId);
          if (!target || target.kind !== 'image' || !target.file) {
            continue;
          }
          const thumbDataUrl = await extractImageThumb(target.file, mySignal);
          if (
            mySignal.aborted ||
            photoThumbAbortRef.current?.signal !== mySignal
          ) {
            return;
          }
          if (thumbDataUrl && activeItemsMapRef.current.has(nextId)) {
            setPhotoThumbById((prev) => ({
              ...prev,
              [nextId]: thumbDataUrl,
            }));
          }
        }
      } finally {
        if (photoThumbAbortRef.current?.signal === mySignal) {
          photoThumbRunningRef.current = false;
        }
      }
    };

    void drainPhotoThumbs();
  }, [items]);

  // Извлекаем EXIF-дату съёмки на клиенте с ограниченным параллелизмом (<= 6),
  // чтобы очередь из 80–150 фото не блокировала UI на мобильных устройствах
  useEffect(() => {
    const missing = items.filter(
      (item) =>
        item?.file &&
        !takenAtDoneIdsRef.current.has(item.id) &&
        !takenAtInflightRef.current.has(item.id),
    );
    if (missing.length === 0) return undefined;

    for (const item of missing) {
      takenAtInflightRef.current.add(item.id);
    }

    void runWithConcurrency(missing, CLIENT_PREP_CONCURRENCY, async (item) => {
      if (!isMountedRef.current || !activeItemsMapRef.current.has(item.id)) {
        takenAtInflightRef.current.delete(item.id);
        return [item.id, { takenAtMs: null, exifTakenAtMs: null }];
      }
      try {
        const info = await extractClientTakenAtInfo(item.file);
        return [item.id, info];
      } catch {
        return [item.id, { takenAtMs: null, exifTakenAtMs: null }];
      } finally {
        takenAtInflightRef.current.delete(item.id);
        if (activeItemsMapRef.current.has(item.id)) {
          takenAtDoneIdsRef.current.add(item.id);
        }
      }
    }).then((pairs) => {
      if (!isMountedRef.current) return;
      setTakenAtById((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const [id, info] of pairs) {
          const ms = info?.takenAtMs ?? null;
          if (
            activeItemsMapRef.current.has(id) &&
            (!Object.prototype.hasOwnProperty.call(next, id) || next[id] !== ms)
          ) {
            next[id] = ms;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      setExifTakenAtById((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const [id, info] of pairs) {
          const exifMs = info?.exifTakenAtMs ?? null;
          if (
            activeItemsMapRef.current.has(id) &&
            (!Object.prototype.hasOwnProperty.call(next, id) ||
              next[id] !== exifMs)
          ) {
            next[id] = exifMs;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    });

    return undefined;
  }, [items]);

  // Вычисляем быстрые отпечатки файлов с ограниченным параллелизмом (<= 6)
  // для внутриочередного и серверного поиска дублей
  useEffect(() => {
    const missing = items.filter(
      (item) =>
        item?.file &&
        !fingerprintDoneIdsRef.current.has(item.id) &&
        !fingerprintInflightRef.current.has(item.id),
    );
    if (missing.length === 0) return undefined;

    for (const item of missing) {
      fingerprintInflightRef.current.add(item.id);
    }

    void runWithConcurrency(missing, CLIENT_PREP_CONCURRENCY, async (item) => {
      if (!isMountedRef.current || !activeItemsMapRef.current.has(item.id)) {
        fingerprintInflightRef.current.delete(item.id);
        return [item.id, null];
      }
      try {
        const fp = await computeFastContentFingerprint(item.file);
        return [item.id, fp];
      } catch {
        return [item.id, null];
      } finally {
        fingerprintInflightRef.current.delete(item.id);
        if (activeItemsMapRef.current.has(item.id)) {
          fingerprintDoneIdsRef.current.add(item.id);
        }
      }
    }).then((pairs) => {
      if (!isMountedRef.current) return;
      setFingerprintById((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const [id, fp] of pairs) {
          if (
            activeItemsMapRef.current.has(id) &&
            (!Object.prototype.hasOwnProperty.call(next, id) || next[id] !== fp)
          ) {
            next[id] = fp;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    });

    return undefined;
  }, [items]);

  // Проверяем новые отпечатки на сервере с ограниченным backoff-повтором и повтором на online
  useEffect(() => {
    if (!normalizedFolderPath) return undefined;
    const unchecked = [];
    const seenInBatch = new Set();
    for (const item of items) {
      const fp = fingerprintById[item.id];
      if (
        typeof fp === 'string' &&
        FINGERPRINT_RE.test(fp) &&
        !completedHashesRef.current.has(fp) &&
        !permanentlyFailedHashesRef.current.has(fp) &&
        !inflightHashesRef.current.has(fp) &&
        !seenInBatch.has(fp)
      ) {
        seenInBatch.add(fp);
        unchecked.push(fp);
      }
    }
    if (unchecked.length === 0) return undefined;

    const folderSnapshot = normalizedFolderPath;
    const reqToken = Symbol('dup-check');
    const controller = new AbortController();
    duplicateAbortSetRef.current.add(controller);

    for (const fp of unchecked) {
      inflightHashesRef.current.set(fp, reqToken);
    }

    const releaseInflight = (hashes) => {
      for (const fp of hashes) {
        if (inflightHashesRef.current.get(fp) === reqToken) {
          inflightHashesRef.current.delete(fp);
        }
      }
    };

    const runCheck = async () => {
      const found = [];
      const succeededHashes = [];
      const failedBatchHashes = [];
      const permanentFailedBatchHashes = [];
      let hadTransientFailure = false;
      try {
        for (
          let offset = 0;
          offset < unchecked.length;
          offset += DUPLICATE_BATCH_LIMIT
        ) {
          if (
            controller.signal.aborted ||
            folderPathRef.current !== folderSnapshot
          ) {
            return;
          }
          const slice = unchecked.slice(offset, offset + DUPLICATE_BATCH_LIMIT);
          const sliceController = new AbortController();
          const onParentAbort = () => sliceController.abort();
          controller.signal.addEventListener('abort', onParentAbort, {
            once: true,
          });
          const timeoutId = window.setTimeout(() => {
            sliceController.abort();
          }, DUPLICATE_CHECK_TIMEOUT_MS);

          try {
            const res = await csrfFetch(CHECK_DUPLICATES_API, {
              method: 'POST',
              body: JSON.stringify({
                path: folderSnapshot,
                fingerprints: slice,
              }),
              signal: sliceController.signal,
            });
            if (
              controller.signal.aborted ||
              folderPathRef.current !== folderSnapshot
            ) {
              return;
            }
            if (!res.ok) {
              failedBatchHashes.push(...slice);
              if (res.status >= 500 || res.status === 429) {
                hadTransientFailure = true;
              } else {
                permanentFailedBatchHashes.push(...slice);
              }
              continue;
            }
            const data = await res.json().catch(() => null);
            if (
              controller.signal.aborted ||
              folderPathRef.current !== folderSnapshot
            ) {
              return;
            }
            if (data && Array.isArray(data.duplicates)) {
              for (const fp of slice) {
                completedHashesRef.current.add(fp);
                permanentlyFailedHashesRef.current.delete(fp);
                succeededHashes.push(fp);
              }
              for (const dup of data.duplicates) {
                if (typeof dup === 'string') {
                  found.push(dup);
                }
              }
            } else {
              hadTransientFailure = true;
              failedBatchHashes.push(...slice);
            }
          } catch {
            if (
              controller.signal.aborted ||
              folderPathRef.current !== folderSnapshot
            ) {
              return;
            }
            // Включая локальный тайм-аут sliceController и сетевой сбой
            hadTransientFailure = true;
            failedBatchHashes.push(...slice);
          } finally {
            clearTimeout(timeoutId);
            controller.signal.removeEventListener('abort', onParentAbort);
          }
        }

        if (
          isMountedRef.current &&
          !controller.signal.aborted &&
          folderPathRef.current === folderSnapshot
        ) {
          for (const fp of permanentFailedBatchHashes) {
            permanentlyFailedHashesRef.current.add(fp);
          }
          if (succeededHashes.length > 0) {
            setCheckedHashes((prev) => {
              const next = new Set(prev);
              let changed = false;
              for (const fp of succeededHashes) {
                if (!next.has(fp)) {
                  next.add(fp);
                  changed = true;
                }
              }
              return changed ? next : prev;
            });
            setFailedHashes((prev) => {
              if (prev.size === 0) return prev;
              const next = new Set(prev);
              let changed = false;
              for (const fp of succeededHashes) {
                if (next.delete(fp)) {
                  changed = true;
                }
              }
              return changed ? next : prev;
            });
          }
          if (failedBatchHashes.length > 0) {
            setFailedHashes((prev) => {
              const next = new Set(prev);
              let changed = false;
              for (const fp of failedBatchHashes) {
                if (!completedHashesRef.current.has(fp) && !next.has(fp)) {
                  next.add(fp);
                  changed = true;
                }
              }
              return changed ? next : prev;
            });
          }
          if (found.length > 0) {
            setDuplicateHashes((prev) => {
              const next = new Set(prev);
              let changed = false;
              for (const fp of found) {
                if (!next.has(fp)) {
                  next.add(fp);
                  changed = true;
                }
              }
              return changed ? next : prev;
            });
          }
          if (!hadTransientFailure) {
            dupRetryAttemptRef.current = 0;
          } else if (
            dupRetryAttemptRef.current < DUPLICATE_RETRY_DELAYS_MS.length &&
            dupRetryTimerRef.current === null
          ) {
            const delayMs =
              DUPLICATE_RETRY_DELAYS_MS[dupRetryAttemptRef.current];
            dupRetryAttemptRef.current += 1;
            dupRetryTimerRef.current = window.setTimeout(() => {
              dupRetryTimerRef.current = null;
              if (
                isMountedRef.current &&
                folderPathRef.current === folderSnapshot
              ) {
                setDupRetryTick((prev) => prev + 1);
              }
            }, delayMs);
          }
        }
      } finally {
        releaseInflight(unchecked);
        duplicateAbortSetRef.current.delete(controller);
      }
    };

    void runCheck();
    return undefined;
  }, [items, fingerprintById, normalizedFolderPath, csrfFetch, dupRetryTick]);

  useEffect(() => {
    const controller = new AbortController();
    const queuedIds = queuedProbeIdsRef.current;
    probeAbortRef.current = controller;
    return () => {
      controller.abort();
      probeAbortRef.current = null;
      currentProbeAbortRef.current?.abort();
      currentProbeAbortRef.current = null;
      currentProbingIdRef.current = null;
      probeQueueRef.current = [];
      queuedIds.clear();
      probingRef.current = false;
    };
  }, []);

  useEffect(() => {
    const activeIds = new Set(items.map((item) => item.id));
    for (const id of Array.from(queuedProbeIdsRef.current)) {
      if (!activeIds.has(id)) {
        queuedProbeIdsRef.current.delete(id);
      }
    }
    if (probeQueueRef.current.length > 0) {
      probeQueueRef.current = probeQueueRef.current.filter((id) =>
        activeIds.has(id),
      );
    }
    if (
      currentProbingIdRef.current &&
      !activeIds.has(currentProbingIdRef.current)
    ) {
      currentProbeAbortRef.current?.abort();
    }

    for (const item of items) {
      if (
        item.kind === 'video' &&
        !item.metaProbed &&
        !queuedProbeIdsRef.current.has(item.id)
      ) {
        queuedProbeIdsRef.current.add(item.id);
        probeQueueRef.current.push(item.id);
      }
    }

    if (probingRef.current || probeQueueRef.current.length === 0) {
      return;
    }

    const mySignal = probeAbortRef.current?.signal;
    if (!mySignal || mySignal.aborted) {
      return;
    }

    const drainQueue = async () => {
      probingRef.current = true;
      try {
        while (probeQueueRef.current.length > 0) {
          if (mySignal.aborted || probeAbortRef.current?.signal !== mySignal) {
            return;
          }
          const nextId = probeQueueRef.current.shift();
          const target = activeItemsMapRef.current.get(nextId);
          if (!target || target.metaProbed || target.kind !== 'video') {
            continue;
          }

          if (!canPreviewVideoInBrowser(target.file)) {
            const emptyMeta = {
              durationSec: null,
              videoWidth: 0,
              videoHeight: 0,
              thumbDataUrl: null,
            };
            setLocalVideoMetaById((prev) => ({
              ...prev,
              [nextId]: emptyMeta,
            }));
            onVideoMetaRef.current?.(nextId, emptyMeta);
            continue;
          }

          const itemController = new AbortController();
          const onUnmountAbort = () => itemController.abort();
          mySignal.addEventListener('abort', onUnmountAbort, {
            once: true,
          });
          currentProbingIdRef.current = nextId;
          currentProbeAbortRef.current = itemController;

          try {
            const meta = await extractVideoMetaAndThumb(
              target.file,
              itemController.signal,
            );
            if (
              mySignal.aborted ||
              probeAbortRef.current?.signal !== mySignal
            ) {
              return;
            }
            if (
              !itemController.signal.aborted &&
              activeItemsMapRef.current.has(nextId)
            ) {
              setLocalVideoMetaById((prev) => ({
                ...prev,
                [nextId]: meta,
              }));
              onVideoMetaRef.current?.(nextId, meta);
            }
          } finally {
            mySignal.removeEventListener('abort', onUnmountAbort);
            if (currentProbeAbortRef.current === itemController) {
              currentProbeAbortRef.current = null;
              currentProbingIdRef.current = null;
            }
          }
        }
      } finally {
        if (probeAbortRef.current?.signal === mySignal) {
          probingRef.current = false;
        }
      }
    };

    void drainQueue();
  }, [items]);

  const displayedItems = useMemo(
    () =>
      sortByTakenAt ? sortItemsChronologically(items, takenAtById) : items,
    [items, sortByTakenAt, takenAtById],
  );

  const duplicateItemIds = useMemo(() => {
    const set = new Set();
    if (duplicateHashes.size === 0) return set;
    for (const item of items) {
      const fp = fingerprintById[item.id];
      if (fp && duplicateHashes.has(fp)) {
        set.add(item.id);
      }
    }
    return set;
  }, [items, fingerprintById, duplicateHashes]);

  const skippedDuplicateIds = useMemo(() => {
    const set = new Set();
    for (const id of duplicateItemIds) {
      if (!keptDuplicateIds.has(id)) {
        set.add(id);
      }
    }
    return set;
  }, [duplicateItemIds, keptDuplicateIds]);

  const readyItems = useMemo(
    () => displayedItems.filter((item) => !skippedDuplicateIds.has(item.id)),
    [displayedItems, skippedDuplicateIds],
  );

  const { localDuplicateIds, burstGroups, burstById, burstPhotoCount } =
    useMemo(
      () =>
        detectBurstAndDuplicateGroups(
          readyItems,
          exifTakenAtById,
          fingerprintById,
        ),
      [readyItems, exifTakenAtById, fingerprintById],
    );

  const softLimit = Number(config?.maxFiles) > 0 ? Number(config.maxFiles) : 15;
  const maxQueueFiles =
    Number(config?.maxQueueFiles) > 0
      ? Math.max(softLimit, Math.floor(Number(config.maxQueueFiles)))
      : Math.max(MAX_QUEUE_FILES, softLimit);
  const readyCount = readyItems.length;
  const exceedsSoftLimit = readyCount > softLimit;
  const softLimitLocked = exceedsSoftLimit && !softLimitConfirmed;

  useEffect(() => {
    if (!exceedsSoftLimit) {
      setSoftLimitConfirmed(false);
    }
  }, [exceedsSoftLimit]);

  const previewableItems = useMemo(
    () => displayedItems.filter((item) => item.kind !== 'video'),
    [displayedItems],
  );
  const previewIndex = useMemo(
    () =>
      previewItemId
        ? previewableItems.findIndex((item) => item.id === previewItemId)
        : -1,
    [previewableItems, previewItemId],
  );
  const previewItem = previewIndex >= 0 ? previewableItems[previewIndex] : null;

  useEffect(() => {
    if (previewItemId && previewIndex < 0) {
      setPreviewItemId(null);
    }
  }, [previewItemId, previewIndex]);

  // Состояние подготовки текущей выборки: 'idle' | 'preparing' | 'ready' | 'failed'
  const prepStatus = useMemo(() => {
    if (items.length === 0) return 'idle';

    const pendingTakenAt =
      sortByTakenAt &&
      items.some(
        (item) =>
          item?.file &&
          !Object.prototype.hasOwnProperty.call(takenAtById, item.id),
      );
    if (pendingTakenAt) return 'preparing';

    if (normalizedFolderPath) {
      const pendingFingerprints = items.some(
        (item) =>
          item?.file &&
          !Object.prototype.hasOwnProperty.call(fingerprintById, item.id),
      );
      if (pendingFingerprints) return 'preparing';

      let pendingDup = false;
      let anyFailed = false;
      for (const item of items) {
        if (!item?.file) continue;
        const fp = fingerprintById[item.id];
        if (typeof fp !== 'string' || !FINGERPRINT_RE.test(fp)) {
          anyFailed = true;
          continue;
        }
        if (checkedHashes.has(fp)) {
          continue;
        }
        if (failedHashes.has(fp)) {
          anyFailed = true;
          continue;
        }
        pendingDup = true;
      }
      if (pendingDup) return 'preparing';
      if (anyFailed) return 'failed';
    }

    return 'ready';
  }, [
    items,
    sortByTakenAt,
    takenAtById,
    normalizedFolderPath,
    fingerprintById,
    checkedHashes,
    failedHashes,
  ]);
  const isPreparing = prepStatus === 'preparing';

  const handleToggleKeepDuplicate = useCallback((itemId) => {
    setKeptDuplicateIds((prev) => {
      const next = new Set(prev);
      if (next.has(itemId)) {
        next.delete(itemId);
      } else {
        next.add(itemId);
      }
      return next;
    });
  }, []);

  const handleRemoveAllDuplicates = useCallback(() => {
    if (isBusy || duplicateItemIds.size === 0) return;
    const ids = Array.from(duplicateItemIds);
    if (typeof onRemoveItems === 'function') {
      onRemoveItems(ids);
      return;
    }
    for (const id of ids) {
      onRemoveItem?.(id);
    }
  }, [isBusy, duplicateItemIds, onRemoveItem, onRemoveItems]);

  const handleRemoveLocalDuplicates = useCallback(() => {
    if (isBusy || localDuplicateIds.size === 0) return;
    const ids = Array.from(localDuplicateIds);
    if (typeof onRemoveItems === 'function') {
      onRemoveItems(ids);
      return;
    }
    for (const id of ids) {
      onRemoveItem?.(id);
    }
  }, [isBusy, localDuplicateIds, onRemoveItem, onRemoveItems]);

  const handleOpenPreview = useCallback((itemId) => {
    setPreviewItemId(itemId);
  }, []);

  const handleClosePreview = useCallback(() => {
    setPreviewItemId(null);
  }, []);

  const handlePreviewPrev = useCallback(() => {
    if (previewableItems.length <= 1 || previewIndex < 0) return;
    const prevIdx =
      (previewIndex - 1 + previewableItems.length) % previewableItems.length;
    setPreviewItemId(previewableItems[prevIdx].id);
  }, [previewableItems, previewIndex]);

  const handlePreviewNext = useCallback(() => {
    if (previewableItems.length <= 1 || previewIndex < 0) return;
    const nextIdx = (previewIndex + 1) % previewableItems.length;
    setPreviewItemId(previewableItems[nextIdx].id);
  }, [previewableItems, previewIndex]);

  const handleRemovePreviewItem = useCallback(() => {
    if (isBusy || !previewItem) return;
    const removeId = previewItem.id;
    if (previewableItems.length > 1) {
      const nextCandidate =
        previewableItems[previewIndex + 1] ||
        previewableItems[previewIndex - 1] ||
        null;
      setPreviewItemId(nextCandidate ? nextCandidate.id : null);
    } else {
      setPreviewItemId(null);
    }
    onRemoveItem?.(removeId);
  }, [isBusy, previewItem, previewableItems, previewIndex, onRemoveItem]);

  const handleUploadClick = useCallback(() => {
    if (isBusy || isPreparing || readyItems.length === 0 || softLimitLocked) {
      return;
    }
    const stripGps = resolveUploadStripGpsOption(stripGpsChecked);
    onUpload?.(readyItems, { notifyFamily, stripGps });
  }, [
    isBusy,
    isPreparing,
    readyItems,
    softLimitLocked,
    onUpload,
    notifyFamily,
    stripGpsChecked,
  ]);

  const acceptAttr = config?.accept || MEDIA_UPLOAD_ACCEPT;
  const coverAcceptAttr =
    Array.isArray(config?.imageExtensions) && config.imageExtensions.length > 0
      ? ['image/*', ...config.imageExtensions].join(',')
      : COVER_UPLOAD_ACCEPT;
  const healthCopy = formatHealthCopy(serverHealth, t);

  const isFileDragEvent = (event) => {
    const types = event.dataTransfer?.types;
    if (!types || types.length === 0) return true;
    return Array.from(types).includes('Files');
  };

  const handleDragOver = (event) => {
    if (!isFileDragEvent(event)) return;
    event.preventDefault();
    if (!isBusy) {
      setDraggingOver(true);
    }
  };

  const handleDragLeave = (event) => {
    if (!isFileDragEvent(event)) return;
    event.preventDefault();
    if (!event.currentTarget.contains(event.relatedTarget)) {
      setDraggingOver(false);
    }
  };

  const handleDrop = (event) => {
    if (!isFileDragEvent(event)) return;
    event.preventDefault();
    setDraggingOver(false);
    if (isBusy) return;

    let skippedDirectories = 0;
    const dropped = [];
    const dtItems = event.dataTransfer?.items;

    if (dtItems && dtItems.length > 0) {
      for (const dtItem of Array.from(dtItems)) {
        const entry =
          typeof dtItem.webkitGetAsEntry === 'function'
            ? dtItem.webkitGetAsEntry()
            : null;
        if (entry?.isDirectory) {
          skippedDirectories += 1;
          continue;
        }
        if (dtItem.kind === 'file') {
          const file = dtItem.getAsFile();
          if (file) {
            dropped.push(file);
          }
        }
      }
    } else if (event.dataTransfer?.files) {
      dropped.push(...Array.from(event.dataTransfer.files));
    }

    if (dropped.length > 0 || skippedDirectories > 0) {
      onAddFiles(dropped, { skippedDirectories });
    }
  };

  const limitsText = [
    config?.maxPhotoMb
      ? t('upload.limitPhotos', { size: formatMbLimit(config.maxPhotoMb, t) })
      : null,
    config?.maxVideoMb
      ? t('upload.limitVideos', { size: formatMbLimit(config.maxVideoMb, t) })
      : null,
    tp('upload.limitMaxFiles', maxQueueFiles),
  ]
    .filter(Boolean)
    .join(' · ');

  const stripGpsHintText = resolveStripGpsHint(
    stripGpsChecked,
    serverStripGpsDefault,
    t,
  );

  return (
    <div
      className={`${styles.wrap} ${draggingOver && items.length > 0 ? styles.wrapDragActive : ''}`}
      onDragEnter={handleDragOver}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {healthCopy && (
        <div
          className={`${styles.healthPill} ${healthCopy.toneClass}`}
          role="status"
          aria-live="polite"
        >
          <span className={styles.healthDot} aria-hidden="true">
            {healthCopy.symbol}
          </span>
          <span className={styles.healthText}>{healthCopy.text}</span>
        </div>
      )}

      <input
        ref={fileInputRef}
        type="file"
        accept={acceptAttr}
        multiple
        disabled={isBusy}
        className={styles.hiddenInput}
        onChange={(e) => {
          const selected = e.target.files ? Array.from(e.target.files) : [];
          if (selected.length > 0) {
            onAddFiles(selected);
          }
          e.target.value = '';
        }}
      />

      {items.length === 0 && (
        <div className={styles.dropzoneWrap}>
          <div
            className={`${styles.dropzone} ${draggingOver ? styles.dropzoneActive : ''} ${isBusy ? styles.dropzoneDisabled : ''}`}
            role="button"
            tabIndex={isBusy ? -1 : 0}
            aria-label={t('upload.dropzoneAria')}
            onClick={() => {
              if (!isBusy) fileInputRef.current?.click();
            }}
            onKeyDown={(e) => {
              if (!isBusy && (e.key === 'Enter' || e.key === ' ')) {
                e.preventDefault();
                fileInputRef.current?.click();
              }
            }}
          >
            <Upload
              size={22}
              className={styles.dropzoneIcon}
              aria-hidden="true"
            />
            <div className={styles.dropzoneTitle}>
              {t('upload.dropzoneTitle')}
            </div>
            <div className={styles.dropzoneSubDesktop}>
              {t('upload.dropzoneSubDesktop')}
            </div>
          </div>
          {limitsText && (
            <div className={styles.dropzoneLimitsHint}>
              <span className={styles.dropzoneLimitsLabel}>
                {t('upload.limitsHintLabel')}
              </span>
              <InfoHint
                text={limitsText}
                label={t('upload.limitsHintLabel')}
                align="auto"
              />
            </div>
          )}
        </div>
      )}

      {items.length > 0 && (
        <div className={styles.queueToolbar}>
          <div
            className={`${styles.curatedPill} ${exceedsSoftLimit ? styles.curatedPillSoftWarn : ''}`}
          >
            {t('upload.curatedSoftPill', {
              count: readyCount,
              limit: softLimit,
            })}
          </div>

          <div className={styles.queueToolbarActions}>
            <button
              type="button"
              className={styles.addMoreBtn}
              disabled={isBusy}
              onClick={() => fileInputRef.current?.click()}
            >
              <Plus size={13} aria-hidden="true" />
              <span>{t('upload.addMoreFiles')}</span>
            </button>

            <button
              type="button"
              className={`${styles.sortToggle} ${sortByTakenAt ? styles.sortToggleActive : ''}`}
              disabled={isBusy}
              aria-pressed={sortByTakenAt}
              onClick={() => setSortByTakenAt((prev) => !prev)}
              title={t('upload.sortByTakenAtTitle')}
            >
              <ArrowUpDown size={13} aria-hidden="true" />
              <span>{t('upload.sortByTakenAt')}</span>
            </button>
          </div>
        </div>
      )}

      {duplicateItemIds.size > 0 && (
        <div className={styles.duplicateBanner} role="status">
          <div className={styles.duplicateBannerInfo}>
            <CopyCheck size={15} aria-hidden="true" />
            <span>
              {t('upload.duplicatesFound', { count: duplicateItemIds.size })}
            </span>
          </div>
          <button
            type="button"
            className={styles.duplicateRemoveBtn}
            disabled={isBusy}
            onClick={handleRemoveAllDuplicates}
          >
            {t('upload.removeDuplicates', { count: duplicateItemIds.size })}
          </button>
        </div>
      )}

      {(burstGroups.length > 0 || localDuplicateIds.size > 0) && (
        <div className={styles.burstBanner} role="status">
          <div className={styles.burstBannerInfo}>
            <Layers size={15} aria-hidden="true" />
            <span>
              {burstGroups.length > 0
                ? t('upload.burstBanner', {
                    groups: burstGroups.length,
                    photos: burstPhotoCount,
                  })
                : `${t('upload.localDupBadge')}: ${localDuplicateIds.size}`}
            </span>
          </div>
          {localDuplicateIds.size > 0 && (
            <button
              type="button"
              className={styles.duplicateRemoveBtn}
              disabled={isBusy}
              onClick={handleRemoveLocalDuplicates}
            >
              {t('upload.removeLocalDups', { count: localDuplicateIds.size })}
            </button>
          )}
        </div>
      )}

      {displayedItems.length > 0 && (
        <div className={styles.gridScroll}>
          <div className={styles.grid}>
            {displayedItems.map((item) => (
              <SelectedMediaCard
                key={item.id}
                item={item}
                localMeta={localVideoMetaById[item.id] || null}
                photoThumbDataUrl={photoThumbById[item.id] || null}
                isDuplicate={duplicateItemIds.has(item.id)}
                isSkippedDuplicate={skippedDuplicateIds.has(item.id)}
                isLocalDuplicate={localDuplicateIds.has(item.id)}
                burstInfo={burstById.get(item.id) || null}
                coverAccept={coverAcceptAttr}
                maxVideoDurationSec={config?.maxVideoDurationSec || 0}
                disabled={isBusy}
                onRemove={onRemoveItem}
                onOpenPreview={handleOpenPreview}
                onToggleKeepDuplicate={handleToggleKeepDuplicate}
                onSetVideoCover={onSetVideoCover}
                onClearVideoCover={onClearVideoCover}
              />
            ))}
          </div>
        </div>
      )}

      <div className={styles.optionsGroup}>
        <label className={styles.notifyRow}>
          <input
            type="checkbox"
            className={styles.notifyCheckbox}
            checked={notifyFamily}
            onChange={(e) => setNotifyFamily(e.target.checked)}
            disabled={isBusy}
          />
          <span>{t('upload.notifyFamily')}</span>
        </label>

        <div
          className={styles.gpsOption}
          data-server-strip-gps-default={
            serverStripGpsDefault ? 'true' : 'false'
          }
        >
          <label className={styles.notifyRow}>
            <input
              type="checkbox"
              className={styles.notifyCheckbox}
              checked={stripGpsChecked}
              onChange={(e) => setStripGpsChecked(e.target.checked)}
              disabled={isBusy}
            />
            <span>{t('upload.stripGpsLabel')}</span>
          </label>
          <InfoHint
            text={stripGpsHintText}
            label={t('upload.gpsInfoLabel')}
            align="auto"
          />
        </div>
      </div>

      {exceedsSoftLimit && (
        <div
          className={styles.softLimitCard}
          role="region"
          aria-label={t('upload.softLimitInfoLabel')}
        >
          <div className={styles.softLimitHeader}>
            <Sparkles
              size={15}
              className={styles.softLimitIcon}
              aria-hidden="true"
            />
            <span className={styles.softLimitTitle}>
              {t('upload.softLimitTitle', {
                count: readyCount,
                limit: softLimit,
              })}
            </span>
            <InfoHint
              text={t('upload.softLimitBody')}
              label={t('upload.softLimitInfoLabel')}
              align="auto"
            />
          </div>
          <label className={styles.softLimitCheckLabel}>
            <input
              type="checkbox"
              className={styles.softLimitCheckInput}
              checked={softLimitConfirmed}
              onChange={(e) => setSoftLimitConfirmed(e.target.checked)}
              disabled={isBusy}
            />
            <span
              className={`${styles.softLimitCheckBox} ${softLimitConfirmed ? styles.softLimitCheckBoxChecked : ''}`}
              aria-hidden="true"
            >
              {softLimitConfirmed && <Check size={12} strokeWidth={3} />}
            </span>
            <span className={styles.softLimitCheckText}>
              {t('upload.softLimitConfirm', { count: readyCount })}
            </span>
          </label>
        </div>
      )}

      <div
        className={`${styles.actions} ${items.length > 0 ? styles.actionsSticky : ''}`}
      >
        <button
          type="button"
          onClick={handleUploadClick}
          disabled={
            isBusy || isPreparing || readyCount === 0 || softLimitLocked
          }
          className={styles.uploadButton}
        >
          {uploading
            ? t('upload.uploadingButton')
            : isPreparing
              ? t('upload.checkingDuplicates')
              : readyCount > 0
                ? t('upload.uploadWithCount', { count: readyCount })
                : t('upload.uploadAction')}
        </button>

        {items.length > 0 && handleClear && (
          <button
            type="button"
            onClick={handleClear}
            disabled={isBusy}
            className={styles.secondaryButton}
          >
            {t('common.clear')}
          </button>
        )}
      </div>

      {!uploading && prepStatus === 'preparing' && (
        <p className={styles.uploadingHint} role="status" aria-live="polite">
          {t('upload.checkingDuplicates')}
        </p>
      )}

      {!uploading && prepStatus === 'failed' && (
        <div className={styles.warnText} role="status" aria-live="polite">
          {t('upload.checkFailedNotice')}
        </div>
      )}

      {uploading && (
        <p className={styles.uploadingHint} role="status">
          {t('upload.calmTransferGuidance')}
        </p>
      )}

      <QueuePreviewModal
        item={previewItem}
        index={previewIndex}
        total={previewableItems.length}
        photoThumbDataUrl={
          previewItem ? photoThumbById[previewItem.id] || null : null
        }
        isServerDuplicate={
          previewItem ? duplicateItemIds.has(previewItem.id) : false
        }
        isLocalDuplicate={
          previewItem ? localDuplicateIds.has(previewItem.id) : false
        }
        burstInfo={previewItem ? burstById.get(previewItem.id) || null : null}
        disabled={isBusy}
        onPrev={handlePreviewPrev}
        onNext={handlePreviewNext}
        onRemove={handleRemovePreviewItem}
        onClose={handleClosePreview}
      />
    </div>
  );
}
