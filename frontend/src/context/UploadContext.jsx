import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useNavigate } from 'react-router-dom';
import { invalidateSessionCache } from '@/hooks/useCheckSession';
import {
  getCsrfToken,
  invalidateCsrfToken,
  useCsrfUpload,
} from '@/hooks/useCsrfFetch';
import { useWarnOnUnload } from '@/hooks/useWarnOnUnload';
import { t } from '@/i18n';
import {
  UploadSpeedTracker,
  computeBatchProgressAccounting,
  countRemainingBatchItems,
  uploadVideoChunked,
} from '@/utils/chunkedUpload';
import {
  invalidateAllGalleryCaches,
  invalidateGalleryFolderCache,
} from '@/utils/galleryCache';
import {
  clearAllOfflineCaches,
  clearAllOfflineCachesBounded,
  subscribeAuthCleared,
} from '@/utils/offlinePreviewCache';
import { setLastUploadFolder } from '@/utils/shareTargetQueue';
import {
  IMAGE_UPLOAD_EXTENSIONS,
  MEDIA_UPLOAD_ACCEPT,
  VIDEO_UPLOAD_EXTENSIONS,
  buildUploadBatches,
  clampPercent,
  formatDuration,
  getMediaKind,
  isUploadableImage,
  sanitizeDisplayName,
  sanitizeDisplayText,
} from '@/utils/imageFormats';
import { createProgressToast, notify } from '@/utils/notifications';

const UPLOAD_API = '/api/gallery/upload';
const UPLOAD_STATUS_API = '/api/gallery/upload-status';
const CARD_PATH_RE = /^\d{1,4}\/[A-Za-z]+$/;
const UPLOAD_STATUS_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const UPLOAD_STATUS_MAX_TOTAL_MS = 6 * 60 * 60 * 1000;
const UPLOAD_STATUS_REQUEST_TIMEOUT_MS = 15_000;
const UPLOAD_STATUS_BATCH_LIMIT = 20;
const PENDING_EDITOR_FILES_TTL_MS = 60_000;
const TERMINAL_JOB_STATUSES = new Set(['done', 'success', 'error', 'failed']);
const BATCH_RETRY_DELAYS_MS = [1500, 3500];
const RETRYABLE_BATCH_STATUSES = new Set([429, 503]);

function isRetryableBatchError(err) {
  if (!err || err.name === 'AbortError') {
    return false;
  }
  if (typeof err.httpStatus === 'number') {
    if (RETRYABLE_BATCH_STATUSES.has(err.httpStatus)) {
      return true;
    }
    return err.httpStatus === 0 && !err.uploadFinished;
  }
  return err instanceof TypeError && !err.uploadFinished;
}

function createBatchAbortError() {
  const err = new Error(t('upload.cancelledMessage'));
  err.name = 'AbortError';
  err.status = 'warning';
  return err;
}

function sleepWithAbortSignal(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(createBatchAbortError());
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(createBatchAbortError());
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function waitForOnlineWithSignal(signal) {
  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    return Promise.resolve();
  }
  if (signal?.aborted) {
    return Promise.reject(createBatchAbortError());
  }
  if (
    typeof window === 'undefined' ||
    typeof window.addEventListener !== 'function'
  ) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      window.removeEventListener('online', onOnline);
      signal?.removeEventListener('abort', onAbort);
    };
    const onOnline = () => {
      cleanup();
      resolve();
    };
    const onAbort = () => {
      cleanup();
      reject(createBatchAbortError());
    };
    window.addEventListener('online', onOnline, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function getCalmTransferGuidance() {
  return t('upload.calmTransferGuidance');
}

function getCalmBackgroundMessage() {
  return t('upload.calmBackgroundMessage');
}

function createNotifyBatchId() {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export const MAX_QUEUE_FILES = 150;

const MAX_UPLOAD_IMAGES = Number(
  import.meta.env.VITE_MAX_UPLOAD_IMAGES ??
    import.meta.env.MAX_UPLOAD_IMAGES ??
    15,
);

const DEFAULT_UPLOAD_CONFIG = {
  maxPhotoMb: 100,
  maxVideoMb: 5120,
  chunkUploadThresholdMb: 64,
  chunkSizeMb: 16,
  largeChunkSizeMb: 32,
  multipartEnabled: true,
  maxFiles:
    Number.isFinite(MAX_UPLOAD_IMAGES) && MAX_UPLOAD_IMAGES > 0
      ? MAX_UPLOAD_IMAGES
      : 15,
  maxQueueFiles: MAX_QUEUE_FILES,
  maxVideoDurationSec: 3600,
  stripGpsByDefault: false,
  imageExtensions: IMAGE_UPLOAD_EXTENSIONS,
  videoExtensions: VIDEO_UPLOAD_EXTENSIONS,
  accept: MEDIA_UPLOAD_ACCEPT,
};

const UPLOAD_STAGE_KEYS = {
  queued: 'upload.stage.queued',
  starting: 'upload.stage.starting',
  probing: 'upload.stage.probing',
  validating: 'upload.stage.validating',
  stripping: 'upload.stage.stripping',
  remuxing: 'upload.stage.remuxing',
  fast_remuxing: 'upload.stage.fastRemuxing',
  preparing_original: 'upload.stage.remuxing',
  cover: 'upload.stage.cover',
  generating_cover: 'upload.stage.cover',
  thumbnail: 'upload.stage.thumbnail',
  transcoding: 'upload.stage.transcoding',
  encoding: 'upload.stage.transcoding',
  uploading: 'upload.stage.uploading',
  saving: 'upload.stage.uploading',
  processing: 'upload.stage.processing',
  done: 'upload.stage.done',
  error: 'upload.stage.error',
};

function normalizeFolderPath(raw) {
  return String(raw || '')
    .trim()
    .replace(/^\/+|\/+$/g, '');
}

function isTerminalJobStatus(status) {
  return TERMINAL_JOB_STATUSES.has(
    String(status || '')
      .trim()
      .toLowerCase(),
  );
}

function formatUploadStageLabel(job) {
  const stage = String(job?.stage || job?.status || 'processing')
    .trim()
    .toLowerCase();
  const resolution =
    job?.resolution && /^\d{3,4}$/.test(String(job.resolution))
      ? `${job.resolution}p`
      : '';
  const base = t(UPLOAD_STAGE_KEYS[stage] || 'upload.stage.processing');
  return resolution &&
    (stage === 'transcoding' ||
      stage === 'encoding' ||
      stage === 'fast_remuxing' ||
      stage === 'uploading')
    ? `${base} (${resolution})`
    : base;
}

function sanitizeJobErrorMessage(rawError) {
  const text = sanitizeDisplayText(rawError, 140);
  if (!text) {
    return t('upload.serverProcessingError');
  }
  if (
    /(processing\/|original_photo\/|original_video\/|s3:\/\/|ffmpeg|ffprobe|enoent|eacces|\/tmp\/)/i.test(
      text,
    )
  ) {
    return t('upload.serverProcessFailed');
  }
  return text;
}

function computeAdaptivePollDelayMs(elapsedMs) {
  if (
    typeof document !== 'undefined' &&
    document.visibilityState === 'hidden'
  ) {
    return 8000;
  }
  if (elapsedMs < 30_000) {
    return 2000;
  }
  if (elapsedMs < 120_000) {
    return 3000;
  }
  return 5000;
}

function sleepAdaptive(ms, signal) {
  if (signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
      resolve();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        finish();
      }
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
  });
}

function mergeConfig(config) {
  if (!config || typeof config !== 'object') {
    return DEFAULT_UPLOAD_CONFIG;
  }
  const resolvedMaxFiles =
    Number(config.maxFiles) > 0
      ? Number(config.maxFiles)
      : DEFAULT_UPLOAD_CONFIG.maxFiles;
  const resolvedMaxQueueFiles =
    Number(config.maxQueueFiles) > 0
      ? Math.max(resolvedMaxFiles, Math.floor(Number(config.maxQueueFiles)))
      : Math.max(MAX_QUEUE_FILES, resolvedMaxFiles);
  return {
    ...DEFAULT_UPLOAD_CONFIG,
    ...config,
    maxPhotoMb:
      Number(config.maxPhotoMb) > 0
        ? Number(config.maxPhotoMb)
        : DEFAULT_UPLOAD_CONFIG.maxPhotoMb,
    maxVideoMb:
      Number(config.maxVideoMb) > 0
        ? Number(config.maxVideoMb)
        : DEFAULT_UPLOAD_CONFIG.maxVideoMb,
    chunkUploadThresholdMb:
      Number(config.chunkUploadThresholdMb) > 0
        ? Number(config.chunkUploadThresholdMb)
        : DEFAULT_UPLOAD_CONFIG.chunkUploadThresholdMb,
    chunkSizeMb:
      Number(config.chunkSizeMb) > 0
        ? Number(config.chunkSizeMb)
        : DEFAULT_UPLOAD_CONFIG.chunkSizeMb,
    largeChunkSizeMb:
      Number(config.largeChunkSizeMb) > 0
        ? Number(config.largeChunkSizeMb)
        : DEFAULT_UPLOAD_CONFIG.largeChunkSizeMb,
    multipartEnabled: config.multipartEnabled !== false,
    maxFiles: resolvedMaxFiles,
    maxQueueFiles: resolvedMaxQueueFiles,
    maxVideoDurationSec:
      Number(config.maxVideoDurationSec) > 0
        ? Number(config.maxVideoDurationSec)
        : DEFAULT_UPLOAD_CONFIG.maxVideoDurationSec,
    stripGpsByDefault: Boolean(config.stripGpsByDefault),
    imageExtensions:
      Array.isArray(config.imageExtensions) && config.imageExtensions.length > 0
        ? config.imageExtensions
        : IMAGE_UPLOAD_EXTENSIONS,
    videoExtensions:
      Array.isArray(config.videoExtensions) && config.videoExtensions.length > 0
        ? config.videoExtensions
        : VIDEO_UPLOAD_EXTENSIONS,
  };
}

/* testable-helpers:start */
function buildBatchUploadFormData({
  folderPath,
  shouldNotifyFamily,
  notifyBatchId,
  effectiveStripGps,
  batch,
  useLegacyVideoFlag,
  hasVideos,
}) {
  const formData = new FormData();
  formData.append('path', folderPath);
  formData.append('notifyFamily', shouldNotifyFamily ? 'true' : 'false');
  formData.append('notifyBatchId', notifyBatchId);
  if (typeof effectiveStripGps === 'boolean') {
    formData.append('stripGps', effectiveStripGps ? 'true' : 'false');
  }

  if (batch.kind === 'video') {
    const item = batch.items[0];
    formData.append('image', item.file);
    if (item.coverFile) {
      formData.append('cover', item.coverFile);
      formData.append('coverMap', JSON.stringify({ 0: 0 }));
    }
  } else {
    for (const item of batch.items) {
      formData.append('image', item.file);
    }
    if (useLegacyVideoFlag && !hasVideos) {
      formData.append('video', 'true');
    }
  }

  return formData;
}
/* testable-helpers:end */

const UploadContext = createContext(null);

export function UploadProvider({ children }) {
  const nav = useNavigate();
  const [isUploading, setIsUploading] = useState(false);
  const [activeFolderPath, setActiveFolderPath] = useState(null);

  const isUploadingRef = useRef(false);
  const isMountedRef = useRef(true);
  const authEndedRef = useRef(false);
  const uploadAbortRef = useRef(null);
  const activePollControllersRef = useRef(new Set());
  const activeProgressToastsRef = useRef(new Set());
  const folderListenersRef = useRef(new Set());
  const pendingEditorFilesRef = useRef(null);

  // Предупреждение при закрытии вкладки только во время передачи файлов на сервер;
  // после сохранения оригиналов вкладку можно спокойно закрыть.
  useWarnOnUnload(isUploading);

  const abortEverything = useCallback(() => {
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
    pendingEditorFilesRef.current = null;
    for (const controller of activePollControllersRef.current) {
      controller.abort();
    }
    activePollControllersRef.current.clear();
    for (const toast of activeProgressToastsRef.current) {
      toast.dismiss();
    }
    activeProgressToastsRef.current.clear();
    isUploadingRef.current = false;
    if (isMountedRef.current) {
      setIsUploading(false);
      setActiveFolderPath(null);
    }
  }, []);

  const handleUnauthorized = useCallback(
    async (safeDest = '/login') => {
      authEndedRef.current = true;
      abortEverything();
      invalidateSessionCache();
      invalidateCsrfToken();
      invalidateAllGalleryCaches();
      await clearAllOfflineCachesBounded(800, { preserveShell: true });
      if (isMountedRef.current) {
        const currentPath = String(
          window.location?.pathname || '',
        ).toLowerCase();
        if (currentPath === '/login' || currentPath.startsWith('/login/')) {
          return;
        }
        const finalDest =
          safeDest === '/login' ? '/login?reason=expired' : safeDest;
        nav(finalDest, { replace: true });
      }
    },
    [abortEverything, nav],
  );

  const csrfUpload = useCsrfUpload({
    onUnauthorized: handleUnauthorized,
  });

  useEffect(() => {
    isMountedRef.current = true;
    const onAuthEnded = () => {
      authEndedRef.current = true;
      abortEverything();
    };
    window.addEventListener('gallery:logout', onAuthEnded);
    window.addEventListener('gallery:unauthorized', onAuthEnded);
    const unsubAuthSync = subscribeAuthCleared(onAuthEnded);
    return () => {
      isMountedRef.current = false;
      window.removeEventListener('gallery:logout', onAuthEnded);
      window.removeEventListener('gallery:unauthorized', onAuthEnded);
      unsubAuthSync();
      abortEverything();
    };
  }, [abortEverything]);

  const notifyFolderListeners = useCallback((folderPath, meta = {}) => {
    const normalized = normalizeFolderPath(folderPath);
    for (const entry of Array.from(folderListenersRef.current)) {
      if (!entry.folderPath || entry.folderPath === normalized) {
        try {
          entry.callback(normalized, meta);
        } catch {
          // ошибка в отдельном слушателе не должна ломать остальных
        }
      }
    }
  }, []);

  // Поддерживает оба формата вызова:
  // subscribeFolderUpdates(callback) и subscribeFolderUpdates(folderPath, callback)
  const subscribeFolderUpdates = useCallback(
    (folderOrCallback, maybeCallback) => {
      const isGlobal = typeof folderOrCallback === 'function';
      const targetFolder = isGlobal
        ? null
        : normalizeFolderPath(folderOrCallback);
      const callback = isGlobal ? folderOrCallback : maybeCallback;
      if (typeof callback !== 'function') {
        return () => {};
      }
      const entry = { folderPath: targetFolder, callback };
      folderListenersRef.current.add(entry);
      return () => {
        folderListenersRef.current.delete(entry);
      };
    },
    [],
  );

  const cancelUpload = useCallback(() => {
    const activeController = uploadAbortRef.current;
    if (activeController && !activeController.signal.aborted) {
      activeController.abort();
    }
  }, []);

  const pollUploadStatus = useCallback(
    async (
      statusKeys,
      progressToast,
      folderPath,
      initialFailedCount = 0,
      initialErrorMessage = '',
    ) => {
      const totalJobs = statusKeys.length;
      if (totalJobs === 0) {
        activeProgressToastsRef.current.delete(progressToast);
        progressToast.dismiss();
        return;
      }

      const pollController = new AbortController();
      activePollControllersRef.current.add(pollController);
      let finished = false;

      const finishToast = (opts) => {
        finished = true;
        activeProgressToastsRef.current.delete(progressToast);
        progressToast.finish(opts);
      };

      try {
        if (pollController.signal.aborted || progressToast.isClosed?.()) {
          return;
        }

        progressToast.update({
          phase: 'server_processing',
          titleText: t('upload.onServerTitle'),
          detail: t('upload.backgroundDetail'),
          guidance: getCalmBackgroundMessage(),
          percent: 0,
          indeterminate: true,
          current: 1,
          total: totalJobs,
          fileName: '',
          bytesLoaded: 0,
          bytesTotal: 0,
          speedBytesPerSec: 0,
          etaSec: null,
          retryHint: '',
        });
        progressToast.setButton(
          {
            title: t('common.hide'),
            onClick: () => {
              progressToast.hide();
            },
          },
          { type: 'success', iconType: 'success' },
        );

        const knownJobs = new Map();
        const startedAt = Date.now();
        let lastActivityAt = startedAt;
        let lastSignature = '';

        while (
          isMountedRef.current &&
          !authEndedRef.current &&
          !pollController.signal.aborted &&
          Date.now() - lastActivityAt < UPLOAD_STATUS_IDLE_TIMEOUT_MS &&
          Date.now() - startedAt < UPLOAD_STATUS_MAX_TOTAL_MS
        ) {
          const pendingKeys = statusKeys.filter((key) => {
            const prev = knownJobs.get(key);
            return !prev || !isTerminalJobStatus(prev.status);
          });

          if (pendingKeys.length === 0) {
            break;
          }

          for (
            let offset = 0;
            offset < pendingKeys.length;
            offset += UPLOAD_STATUS_BATCH_LIMIT
          ) {
            if (!isMountedRef.current || pollController.signal.aborted) {
              return;
            }
            const slice = pendingKeys.slice(
              offset,
              offset + UPLOAD_STATUS_BATCH_LIMIT,
            );
            const reqController = new AbortController();
            const onPollAbort = () => reqController.abort();
            pollController.signal.addEventListener('abort', onPollAbort, {
              once: true,
            });
            const reqTimer = setTimeout(() => {
              reqController.abort();
            }, UPLOAD_STATUS_REQUEST_TIMEOUT_MS);
            try {
              const params = new URLSearchParams({
                statusKeys: slice.join(','),
              });
              const res = await fetch(`${UPLOAD_STATUS_API}?${params}`, {
                credentials: 'include',
                headers: { Accept: 'application/json' },
                signal: reqController.signal,
              });

              if (res.status === 401) {
                handleUnauthorized('/login');
                return;
              }
              if (res.status === 403) {
                finishToast({
                  status: 'error',
                  title: t('upload.noAccessTitle'),
                  message: t('upload.noAccessStatusCheck'),
                  duration: 8000,
                });
                return;
              }
              if (!res.ok) {
                continue;
              }
              const data = await res.json();
              const jobsMap = data?.jobs;
              if (jobsMap && typeof jobsMap === 'object') {
                for (const key of slice) {
                  if (jobsMap[key]) {
                    knownJobs.set(key, jobsMap[key]);
                  }
                }
              }
            } catch (err) {
              if (pollController.signal.aborted) {
                return;
              }
              if (err?.name === 'AbortError') {
                // Персональный тайм-аут одного запроса upload-status — пробуем дальше
                continue;
              }
            } finally {
              clearTimeout(reqTimer);
              pollController.signal.removeEventListener('abort', onPollAbort);
            }
          }

          if (
            !isMountedRef.current ||
            authEndedRef.current ||
            pollController.signal.aborted
          ) {
            return;
          }

          let doneCount = 0;
          let errorCount = 0;
          let sumProgress = 0;
          let activeJob = null;
          let firstErrorText = initialErrorMessage || '';
          const signatureParts = [];

          for (const key of statusKeys) {
            const job = knownJobs.get(key);
            const st = String(job?.status || 'queued')
              .trim()
              .toLowerCase();
            signatureParts.push(
              `${key}:${st}:${job?.stage || ''}:${job?.resolution || ''}:${job?.progress ?? ''}`,
            );
            if (st === 'done' || st === 'success') {
              doneCount += 1;
              sumProgress += 100;
            } else if (st === 'error' || st === 'failed') {
              errorCount += 1;
              sumProgress += 100;
              if (
                job?.error &&
                (!firstErrorText || firstErrorText === initialErrorMessage)
              ) {
                firstErrorText = sanitizeJobErrorMessage(job.error);
              }
            } else {
              if (!activeJob) {
                activeJob = job || { status: 'queued' };
              }
              const p = Number(job?.progress);
              sumProgress += Number.isFinite(p) ? clampPercent(p) : 0;
            }
          }

          const signature = signatureParts.join('|');
          if (signature !== lastSignature) {
            lastSignature = signature;
            lastActivityAt = Date.now();
          }

          const finishedCount = doneCount + errorCount;
          const avgPercent = clampPercent(sumProgress / totalJobs);

          if (finishedCount >= totalJobs) {
            if (authEndedRef.current || pollController.signal.aborted) {
              return;
            }
            setLastUploadFolder(folderPath);
            invalidateGalleryFolderCache(folderPath);
            notifyFolderListeners(folderPath, {
              phase: 'done',
              doneCount,
              errorCount,
            });
            const totalErrors = errorCount + initialFailedCount;
            if (totalErrors === 0) {
              finishToast({
                status: 'success',
                title: t('common.done'),
                message:
                  doneCount === 1
                    ? t('upload.doneSingle')
                    : t('upload.doneMultiple', { count: doneCount }),
              });
            } else if (doneCount > 0) {
              const baseMsg = t('upload.partialMessage', {
                done: doneCount,
                errors: totalErrors,
              });
              finishToast({
                status: 'warning',
                title: t('upload.partialTitle'),
                message: firstErrorText
                  ? `${baseMsg} (${firstErrorText})`
                  : baseMsg,
                duration: 9000,
              });
            } else {
              finishToast({
                status: 'error',
                title: t('upload.processingErrorTitle'),
                message: firstErrorText || t('upload.processingErrorDefault'),
                duration: 9000,
              });
            }
            return;
          }

          const stage = String(activeJob?.stage || activeJob?.status || '')
            .trim()
            .toLowerCase();
          const detailText =
            avgPercent === 0 || stage === 'queued' || stage === 'starting'
              ? t('upload.stage.queued')
              : formatUploadStageLabel(activeJob);

          progressToast.update({
            phase: 'server_processing',
            titleText: t('upload.onServerTitle'),
            detail: detailText,
            guidance: getCalmBackgroundMessage(),
            percent: avgPercent,
            indeterminate: avgPercent === 0,
            current: Math.min(totalJobs, finishedCount + 1),
            total: totalJobs,
          });

          const delay = computeAdaptivePollDelayMs(Date.now() - startedAt);
          await sleepAdaptive(delay, pollController.signal);
        }

        if (isMountedRef.current && !pollController.signal.aborted) {
          finishToast({
            status: 'info',
            title: t('upload.inProgressTitle'),
            message: getCalmBackgroundMessage(),
            duration: 8000,
          });
        }
      } finally {
        activePollControllersRef.current.delete(pollController);
        activeProgressToastsRef.current.delete(progressToast);
        if (!finished) {
          progressToast.dismiss();
        }
      }
    },
    [handleUnauthorized, notifyFolderListeners],
  );

  const startUpload = useCallback(
    async ({
      folderPath: rawFolderPath,
      items: rawItems,
      config: rawConfig,
      notifyFamily = true,
      stripGps,
      legacyVideoFlag = false,
      legacyVideoCover = false,
      onItemSuccess,
    } = {}) => {
      const folderPath = normalizeFolderPath(rawFolderPath);
      const items = Array.isArray(rawItems) ? rawItems : [];
      const uploadConfig = mergeConfig(rawConfig);
      const shouldNotifyFamily = notifyFamily !== false;
      const effectiveStripGps =
        typeof stripGps === 'boolean' ? stripGps : undefined;
      const notifyBatchId = createNotifyBatchId();
      const useLegacyVideoFlag = Boolean(legacyVideoFlag || legacyVideoCover);

      const emptyResult = {
        started: false,
        uploadedCount: 0,
        failedCount: 0,
        aborted: false,
        unauthorized: false,
        statusKeys: [],
        succeededIds: [],
      };

      if (isUploadingRef.current) {
        notify({
          status: 'warning',
          message: t('upload.warnWaitCurrent'),
        });
        return emptyResult;
      }
      if (!CARD_PATH_RE.test(folderPath)) {
        notify({
          status: 'warning',
          message: t('upload.warnInvalidAlbumPath'),
        });
        return emptyResult;
      }
      if (items.length === 0) {
        notify({
          status: 'warning',
          message: t('upload.warnAttachFiles'),
        });
        return emptyResult;
      }
      const queueLimit =
        uploadConfig.maxQueueFiles > 0
          ? uploadConfig.maxQueueFiles
          : MAX_QUEUE_FILES;
      if (queueLimit > 0 && items.length > queueLimit) {
        notify({
          status: 'warning',
          message: t('upload.warnTooManyFiles', {
            max: queueLimit,
            extra: items.length - queueLimit,
          }),
        });
        return emptyResult;
      }

      const maxPhotoBytes = uploadConfig.maxPhotoMb * 1024 * 1024;
      const maxVideoBytes = uploadConfig.maxVideoMb * 1024 * 1024;

      for (const item of items) {
        const safeName = sanitizeDisplayName(item.file?.name, 28);
        const kind = getMediaKind(item.file, uploadConfig);
        if (!kind) {
          notify({
            status: 'warning',
            message: t('upload.warnFormatUnsupportedFile', { name: safeName }),
          });
          return emptyResult;
        }
        if (!(Number(item.file?.size) > 0)) {
          notify({
            status: 'warning',
            message: t('upload.warnEmptyFile', { name: safeName }),
          });
          return emptyResult;
        }
        if (kind === 'image' && item.file.size > maxPhotoBytes) {
          notify({
            status: 'warning',
            message: t('upload.warnPhotoOverLimitFile', {
              name: safeName,
              max: uploadConfig.maxPhotoMb,
            }),
          });
          return emptyResult;
        }
        if (kind === 'video' && item.file.size > maxVideoBytes) {
          notify({
            status: 'warning',
            message: t('upload.warnVideoOverLimitFile', {
              name: safeName,
              max: uploadConfig.maxVideoMb,
            }),
          });
          return emptyResult;
        }
        if (
          kind === 'video' &&
          Number.isFinite(item.durationSec) &&
          uploadConfig.maxVideoDurationSec > 0 &&
          item.durationSec > uploadConfig.maxVideoDurationSec
        ) {
          notify({
            status: 'warning',
            message: t('upload.warnVideoDurationFile', {
              name: safeName,
              limit: formatDuration(uploadConfig.maxVideoDurationSec),
            }),
          });
          return emptyResult;
        }
        if (item.coverFile) {
          if (
            !isUploadableImage(item.coverFile, uploadConfig.imageExtensions)
          ) {
            notify({
              status: 'warning',
              message: t('upload.warnCoverUnsupported', { name: safeName }),
            });
            return emptyResult;
          }
          if (!(Number(item.coverFile?.size) > 0)) {
            notify({
              status: 'warning',
              message: t('upload.warnCoverEmpty', { name: safeName }),
            });
            return emptyResult;
          }
          if (item.coverFile.size > maxPhotoBytes) {
            notify({
              status: 'warning',
              message: t('upload.warnCoverOverLimit', {
                name: safeName,
                max: uploadConfig.maxPhotoMb,
              }),
            });
            return emptyResult;
          }
        }
      }

      const snapshotItems = items.map((item) => ({
        ...item,
        kind: getMediaKind(item.file, uploadConfig),
      }));
      const hasVideos = snapshotItems.some((item) => item.kind === 'video');
      const batches = buildUploadBatches(snapshotItems, {
        maxFiles: uploadConfig.maxFiles,
      });
      const totalBytes = batches.reduce((sum, b) => sum + b.totalBytes, 0);
      const totalCount = snapshotItems.length;

      const abortController = new AbortController();
      authEndedRef.current = false;
      uploadAbortRef.current = abortController;
      isUploadingRef.current = true;
      setIsUploading(true);
      setActiveFolderPath(folderPath);
      setLastUploadFolder(folderPath);

      const progressToast = createProgressToast({
        titleText: t('upload.toastTitle'),
        detail: t('upload.detailSending'),
        phase: 'transfer',
        guidance: getCalmTransferGuidance(),
        total: totalCount,
        onCancel: () => {
          if (!abortController.signal.aborted) {
            abortController.abort();
          }
        },
      });
      activeProgressToastsRef.current.add(progressToast);

      const finishUploadToast = (opts) => {
        activeProgressToastsRef.current.delete(progressToast);
        progressToast.finish(opts);
      };
      const dismissUploadToast = () => {
        activeProgressToastsRef.current.delete(progressToast);
        progressToast.dismiss();
      };

      const collectedStatusKeys = [];
      const allSucceededIds = [];
      const chunkThresholdBytes =
        uploadConfig.chunkUploadThresholdMb * 1024 * 1024;
      let attemptedBytes = 0;
      let highWaterBytes = 0;
      let completedItemsCount = 0;
      let failedCount = 0;
      let lastErrorMessage = '';
      let wasAborted = false;
      let cancelCompleteUncertain = false;
      let wasUnauthorized = false;

      const reportSucceededIds = (idsSet) => {
        if (idsSet.size === 0) return;
        for (const id of idsSet) {
          allSucceededIds.push(id);
        }
        if (typeof onItemSuccess === 'function') {
          try {
            onItemSuccess(idsSet);
          } catch {
            // callback ошибки не должны прерывать загрузку
          }
        }
      };

      try {
        for (let batchIdx = 0; batchIdx < batches.length; batchIdx += 1) {
          const batch = batches[batchIdx];
          if (abortController.signal.aborted) {
            wasAborted = true;
            break;
          }

          const displayName =
            batch.items.length === 1
              ? batch.items[0].file?.name || ''
              : t('upload.batchPhotosLabel', { count: batch.items.length });
          const currentIndex = Math.min(totalCount, completedItemsCount + 1);
          const batchTransferDetail =
            batch.kind === 'video'
              ? t('upload.detailVideo')
              : t('upload.detailPhotos');
          const startAccounting = computeBatchProgressAccounting({
            attemptedBytes,
            batchLoadedBytes: Math.max(0, highWaterBytes - attemptedBytes),
            batchTotalBytes: batch.totalBytes,
            totalBytes,
          });
          highWaterBytes = Math.max(
            highWaterBytes,
            startAccounting.bytesLoaded,
          );

          progressToast.update({
            titleText: t('upload.toastTitle'),
            detail: batchTransferDetail,
            current: currentIndex,
            total: totalCount,
            fileName: displayName,
            bytesLoaded: startAccounting.bytesLoaded,
            bytesTotal: startAccounting.bytesTotal,
            percent: startAccounting.exactPercent,
            speedBytesPerSec: 0,
            etaSec: null,
            retryHint: '',
          });

          const singleVideoItem =
            batch.kind === 'video' ? batch.items[0] : null;
          const shouldUseChunked =
            Boolean(singleVideoItem) &&
            uploadConfig.multipartEnabled !== false &&
            Number(singleVideoItem.file?.size || 0) >= chunkThresholdBytes;

          try {
            if (shouldUseChunked) {
              const data = await uploadVideoChunked({
                file: singleVideoItem.file,
                coverFile: singleVideoItem.coverFile || null,
                folderPath,
                notifyFamily: shouldNotifyFamily,
                notifyBatchId,
                stripGps: effectiveStripGps,
                chunkSizeBytes: uploadConfig.chunkSizeMb * 1024 * 1024,
                largeChunkSizeBytes:
                  uploadConfig.largeChunkSizeMb * 1024 * 1024,
                signal: abortController.signal,
                getCsrfToken,
                invalidateCsrfToken,
                onUnauthorized: handleUnauthorized,
                onProgress: ({
                  bytesLoaded: partBytesLoaded,
                  speedBytesPerSec,
                  etaSec,
                  retryHint,
                  detail,
                  confirmed,
                }) => {
                  const isFinalBatchConfirmed =
                    Boolean(confirmed) && batchIdx === batches.length - 1;
                  const monotonicPartLoaded = Math.max(
                    partBytesLoaded,
                    Math.max(0, highWaterBytes - attemptedBytes),
                  );
                  const agg = computeBatchProgressAccounting({
                    attemptedBytes,
                    batchLoadedBytes: monotonicPartLoaded,
                    batchTotalBytes: batch.totalBytes,
                    totalBytes,
                    serverConfirmed: isFinalBatchConfirmed,
                  });
                  highWaterBytes = Math.max(highWaterBytes, agg.bytesLoaded);
                  const remainingAll = Math.max(
                    0,
                    totalBytes - agg.bytesLoaded,
                  );
                  const effectiveSpeed =
                    remainingAll > 0 && !isFinalBatchConfirmed
                      ? speedBytesPerSec
                      : 0;
                  const aggEta =
                    effectiveSpeed > 0 && remainingAll > 0
                      ? remainingAll / effectiveSpeed
                      : etaSec && remainingAll > 0 && !isFinalBatchConfirmed
                        ? etaSec
                        : null;
                  progressToast.update({
                    ...(detail ? { detail } : {}),
                    bytesLoaded: agg.bytesLoaded,
                    bytesTotal: agg.bytesTotal,
                    percent: agg.exactPercent,
                    speedBytesPerSec: effectiveSpeed,
                    etaSec: aggEta,
                    retryHint: retryHint || '',
                  });
                },
              });

              const serverEntry =
                data?.file ||
                (Array.isArray(data?.files) ? data.files[0] : null);
              if (Boolean(serverEntry) && serverEntry.success === true) {
                if (serverEntry.statusKey) {
                  collectedStatusKeys.push(String(serverEntry.statusKey));
                }
                reportSucceededIds(new Set([singleVideoItem.id]));
              } else {
                failedCount += 1;
                lastErrorMessage = serverEntry?.error
                  ? sanitizeJobErrorMessage(serverEntry.error)
                  : t('upload.incompleteVideoResponse');
              }
            } else {
              let batchResult = null;
              let batchRetryAttempt = 0;

              while (true) {
                if (abortController.signal.aborted) {
                  throw createBatchAbortError();
                }

                if (
                  typeof navigator !== 'undefined' &&
                  navigator.onLine === false
                ) {
                  progressToast.update({
                    detail: batchTransferDetail,
                    speedBytesPerSec: 0,
                    etaSec: null,
                    retryHint: t('upload.retryOfflineWaiting'),
                  });
                  await waitForOnlineWithSignal(abortController.signal);
                  progressToast.update({
                    detail: batchTransferDetail,
                    retryHint: t('upload.retryOnlineResuming'),
                  });
                } else if (batchRetryAttempt > 0) {
                  progressToast.update({
                    detail: batchTransferDetail,
                  });
                }

                const formData = buildBatchUploadFormData({
                  folderPath,
                  shouldNotifyFamily,
                  notifyBatchId,
                  effectiveStripGps,
                  batch,
                  useLegacyVideoFlag,
                  hasVideos,
                });

                const speedTracker = new UploadSpeedTracker();
                speedTracker.record(0);

                try {
                  batchResult = await csrfUpload(UPLOAD_API, formData, {
                    signal: abortController.signal,
                    headers:
                      batch.kind === 'video'
                        ? { 'X-Upload-Contains-Video': '1' }
                        : undefined,
                    onProgress: ({ loaded, total, uploadFinished }) => {
                      const batchLoaded = uploadFinished
                        ? batch.totalBytes
                        : total > 0
                          ? Math.min(
                              batch.totalBytes,
                              Math.round((loaded / total) * batch.totalBytes),
                            )
                          : Math.min(batch.totalBytes, loaded);
                      speedTracker.record(batchLoaded);
                      const monotonicBatchLoaded = Math.max(
                        batchLoaded,
                        Math.max(0, highWaterBytes - attemptedBytes),
                      );
                      const agg = computeBatchProgressAccounting({
                        attemptedBytes,
                        batchLoadedBytes: monotonicBatchLoaded,
                        batchTotalBytes: batch.totalBytes,
                        totalBytes,
                        uploadFinished,
                        serverConfirmed: false,
                      });
                      highWaterBytes = Math.max(
                        highWaterBytes,
                        agg.bytesLoaded,
                      );
                      const remainingAll = Math.max(
                        0,
                        totalBytes - agg.bytesLoaded,
                      );
                      const { speedBytesPerSec, etaSec } =
                        uploadFinished || remainingAll <= 0
                          ? { speedBytesPerSec: 0, etaSec: null }
                          : speedTracker.getStats(remainingAll);

                      progressToast.update({
                        detail: uploadFinished
                          ? t('upload.detailVerifying')
                          : batchTransferDetail,
                        bytesLoaded: agg.bytesLoaded,
                        bytesTotal: agg.bytesTotal,
                        percent: agg.exactPercent,
                        speedBytesPerSec,
                        etaSec,
                        retryHint: '',
                      });
                    },
                  });
                  break;
                } catch (batchErr) {
                  if (
                    batchErr?.name === 'AbortError' ||
                    abortController.signal.aborted ||
                    batchErr?.httpStatus === 401 ||
                    !isRetryableBatchError(batchErr)
                  ) {
                    throw batchErr;
                  }

                  if (
                    typeof navigator !== 'undefined' &&
                    navigator.onLine === false &&
                    batchRetryAttempt < BATCH_RETRY_DELAYS_MS.length
                  ) {
                    batchRetryAttempt += 1;
                    progressToast.update({
                      detail: batchTransferDetail,
                      speedBytesPerSec: 0,
                      etaSec: null,
                      retryHint: t('upload.retryOfflineWaiting'),
                    });
                    await waitForOnlineWithSignal(abortController.signal);
                    progressToast.update({
                      detail: batchTransferDetail,
                      retryHint: t('upload.retryOnlineResuming'),
                    });
                    continue;
                  }

                  if (batchRetryAttempt >= BATCH_RETRY_DELAYS_MS.length) {
                    throw batchErr;
                  }

                  const baseDelay = BATCH_RETRY_DELAYS_MS[batchRetryAttempt];
                  const retryAfterMs =
                    Number.isFinite(batchErr?.retryAfterSec) &&
                    batchErr.retryAfterSec > 0
                      ? Math.min(30_000, batchErr.retryAfterSec * 1000)
                      : 0;
                  const waitMs = Math.max(baseDelay, retryAfterMs);
                  batchRetryAttempt += 1;

                  progressToast.update({
                    detail: batchTransferDetail,
                    speedBytesPerSec: 0,
                    etaSec: null,
                    retryHint: t('upload.retryReconnectingAttempt', {
                      attempt: batchRetryAttempt,
                      total: BATCH_RETRY_DELAYS_MS.length,
                    }),
                  });
                  await sleepWithAbortSignal(waitMs, abortController.signal);
                }
              }

              const { data } = batchResult;

              const responseFiles = Array.isArray(data?.files)
                ? data.files
                : [];
              const succeededIds = new Set();

              batch.items.forEach((item, idx) => {
                const serverEntry = responseFiles[idx];
                if (Boolean(serverEntry) && serverEntry.success === true) {
                  succeededIds.add(item.id);
                  if (serverEntry.statusKey) {
                    collectedStatusKeys.push(String(serverEntry.statusKey));
                  }
                } else {
                  failedCount += 1;
                  lastErrorMessage = serverEntry?.error
                    ? sanitizeJobErrorMessage(serverEntry.error)
                    : t('upload.incompleteFileResponse');
                }
              });

              reportSucceededIds(succeededIds);
            }

            attemptedBytes += batch.totalBytes;
            highWaterBytes = Math.max(
              highWaterBytes,
              Math.min(totalBytes, attemptedBytes),
            );
            completedItemsCount += batch.items.length;
            if (
              batchIdx === batches.length - 1 &&
              collectedStatusKeys.length > 0
            ) {
              const confirmedAgg = computeBatchProgressAccounting({
                attemptedBytes,
                batchLoadedBytes: 0,
                batchTotalBytes: 0,
                totalBytes,
                serverConfirmed: true,
              });
              progressToast.update({
                bytesLoaded: confirmedAgg.bytesLoaded,
                bytesTotal: confirmedAgg.bytesTotal,
                percent: confirmedAgg.exactPercent,
                speedBytesPerSec: 0,
                etaSec: null,
                retryHint: '',
              });
            }
          } catch (err) {
            if (err?.name === 'AbortError') {
              wasAborted = true;
              if (err?.completeUncertain) {
                cancelCompleteUncertain = true;
              }
              break;
            }
            failedCount += batch.items.length;
            lastErrorMessage =
              sanitizeDisplayText(err?.message, 160) ||
              t('upload.genericError');
            attemptedBytes += batch.totalBytes;
            highWaterBytes = Math.max(
              highWaterBytes,
              Math.min(totalBytes, attemptedBytes),
            );
            completedItemsCount += batch.items.length;
            if (
              batchIdx === batches.length - 1 &&
              collectedStatusKeys.length > 0
            ) {
              const confirmedAgg = computeBatchProgressAccounting({
                attemptedBytes,
                batchLoadedBytes: 0,
                batchTotalBytes: 0,
                totalBytes,
                serverConfirmed: true,
              });
              progressToast.update({
                bytesLoaded: confirmedAgg.bytesLoaded,
                bytesTotal: confirmedAgg.bytesTotal,
                percent: confirmedAgg.exactPercent,
                speedBytesPerSec: 0,
                etaSec: null,
                retryHint: '',
              });
            }

            if (err?.httpStatus === 401) {
              invalidateSessionCache();
              invalidateAllGalleryCaches();
              void clearAllOfflineCaches({ preserveShell: true });
              wasUnauthorized = true;
              break;
            }
            if (
              err?.httpStatus === 403 ||
              err?.httpStatus === 429 ||
              err?.httpStatus === 507 ||
              err?.httpStatus === 0
            ) {
              failedCount += countRemainingBatchItems(batches, batchIdx + 1);
              break;
            }
          }
        }
      } finally {
        if (uploadAbortRef.current === abortController) {
          uploadAbortRef.current = null;
          isUploadingRef.current = false;
          if (isMountedRef.current) {
            setIsUploading(false);
            setActiveFolderPath(null);
          }
        }
      }

      const endedByAuth = wasUnauthorized || authEndedRef.current;
      if (!isMountedRef.current || endedByAuth) {
        dismissUploadToast();
        return {
          started: true,
          uploadedCount: collectedStatusKeys.length,
          failedCount,
          aborted: wasAborted,
          completeUncertain: cancelCompleteUncertain,
          unauthorized: endedByAuth,
          statusKeys: collectedStatusKeys,
          succeededIds: allSucceededIds,
        };
      }

      if (wasAborted) {
        if (collectedStatusKeys.length > 0) {
          setLastUploadFolder(folderPath);
          invalidateGalleryFolderCache(folderPath);
          notifyFolderListeners(folderPath, {
            phase: 'aborted',
            uploadedCount: collectedStatusKeys.length,
            completeUncertain: cancelCompleteUncertain,
          });
          notify({
            status: 'warning',
            title: t('upload.cancelledTitle'),
            message: cancelCompleteUncertain
              ? t('upload.cancelUncertainNotice')
              : t('upload.cancelledPartial', {
                  count: collectedStatusKeys.length,
                }),
            duration: 7000,
          });
          // Уже принятые сервером файлы продолжаем отслеживать в фоне,
          // чтобы обновить альбом и сообщить их итоговый статус.
          void pollUploadStatus(
            collectedStatusKeys,
            progressToast,
            folderPath,
            failedCount,
            lastErrorMessage,
          );
        } else if (cancelCompleteUncertain) {
          invalidateGalleryFolderCache(folderPath);
          notifyFolderListeners(folderPath, {
            phase: 'aborted',
            uploadedCount: 0,
            completeUncertain: true,
          });
          finishUploadToast({
            status: 'warning',
            title: t('upload.cancelledTitle'),
            message: t('upload.cancelUncertainNotice'),
            duration: 9000,
          });
        } else {
          finishUploadToast({
            status: 'warning',
            title: t('upload.cancelledTitle'),
            message: t('upload.cancelledMessage'),
          });
        }
        return {
          started: true,
          uploadedCount: collectedStatusKeys.length,
          failedCount,
          aborted: true,
          completeUncertain: cancelCompleteUncertain,
          unauthorized: false,
          statusKeys: collectedStatusKeys,
          succeededIds: allSucceededIds,
        };
      }

      if (collectedStatusKeys.length === 0) {
        finishUploadToast({
          status: 'error',
          title: t('common.toastError'),
          message: lastErrorMessage || t('upload.failedDefault'),
          duration: 8000,
        });
        return {
          started: true,
          uploadedCount: 0,
          failedCount,
          aborted: false,
          unauthorized: false,
          statusKeys: [],
          succeededIds: allSucceededIds,
        };
      }

      setLastUploadFolder(folderPath);
      invalidateGalleryFolderCache(folderPath);
      notifyFolderListeners(folderPath, {
        phase: 'uploaded',
        uploadedCount: collectedStatusKeys.length,
      });

      // Не ждём завершения серверного кодирования: опрос продолжает работать
      // глобально, даже если пользователь перейдёт в другой альбом.
      void pollUploadStatus(
        collectedStatusKeys,
        progressToast,
        folderPath,
        failedCount,
        lastErrorMessage,
      );

      return {
        started: true,
        uploadedCount: collectedStatusKeys.length,
        failedCount,
        aborted: false,
        unauthorized: false,
        statusKeys: collectedStatusKeys,
        succeededIds: allSucceededIds,
      };
    },
    [csrfUpload, handleUnauthorized, notifyFolderListeners, pollUploadStatus],
  );

  const stashPendingEditorFiles = useCallback((folderPath, files) => {
    const normalized = normalizeFolderPath(folderPath);
    const list = Array.from(files || []).filter(Boolean);
    if (!normalized || list.length === 0) {
      pendingEditorFilesRef.current = null;
      return;
    }
    pendingEditorFilesRef.current = {
      folderPath: normalized,
      files: list,
      ts: Date.now(),
    };
  }, []);

  const consumePendingEditorFiles = useCallback((folderPath) => {
    const normalized = normalizeFolderPath(folderPath);
    const entry = pendingEditorFilesRef.current;
    if (
      entry &&
      entry.folderPath === normalized &&
      Date.now() - entry.ts < PENDING_EDITOR_FILES_TTL_MS
    ) {
      pendingEditorFilesRef.current = null;
      return entry.files;
    }
    if (entry && Date.now() - entry.ts >= PENDING_EDITOR_FILES_TTL_MS) {
      pendingEditorFilesRef.current = null;
    }
    return [];
  }, []);

  const value = useMemo(
    () => ({
      isUploading,
      activeFolderPath,
      startUpload,
      cancelUpload,
      subscribeFolderUpdates,
      stashPendingEditorFiles,
      consumePendingEditorFiles,
    }),
    [
      isUploading,
      activeFolderPath,
      startUpload,
      cancelUpload,
      subscribeFolderUpdates,
      stashPendingEditorFiles,
      consumePendingEditorFiles,
    ],
  );

  return (
    <UploadContext.Provider value={value}>{children}</UploadContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useUpload() {
  const ctx = useContext(UploadContext);
  if (!ctx) {
    throw new Error('useUpload must be used within UploadProvider');
  }
  return ctx;
}
