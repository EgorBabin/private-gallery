import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Image as ImageIcon,
  Link2Off,
  Plus,
  RefreshCw,
  ShieldCheck,
  Upload,
  User,
  WifiOff,
  X,
} from 'lucide-react';
import BrandLogo from '@/components/BrandLogo/BrandLogo';
import InfoHint from '../../components/InfoHint/InfoHint';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { useTitle } from '@/hooks/useTitle';
import { formatBytes, formatNumber, useI18n } from '@/i18n';
import {
  normalizeServerErrorMessage,
  parseRetryAfterSeconds,
} from '@/utils/apiResponse';
import { formatLongDate } from '@/utils/formatTime';
import {
  canPreviewInBrowser,
  fileExtension,
  isUploadableImage,
  sanitizeDisplayName,
  sanitizeDisplayText,
} from '@/utils/imageFormats';
import styles from './DropUploadPage.module.css';

const DROP_TOKEN_RE = /^[A-Za-z0-9_-]{32,64}$/;
const INFO_TIMEOUT_MS = 8000;
const UPLOAD_BATCH_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_PHOTO_BYTES = 100 * 1024 * 1024;
const DEFAULT_MAX_FILES_PER_REQUEST = 15;
const DEFAULT_MAX_BATCH_BYTES = 120 * 1024 * 1024;
const MAX_GUEST_NAME_LEN = 40;
const DROP_INPUT_ACCEPT = 'image/*,.heic,.heif';

// === PURE HELPERS START ===
function isValidDropToken(token) {
  return DROP_TOKEN_RE.test(String(token || '').trim());
}

function toSafeNonNegInt(val, fallback = 0) {
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.floor(num);
}

function normalizeDropInfo(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const maxFiles = Math.max(1, toSafeNonNegInt(raw.maxFiles, 50));
  const uploadedCount = Math.min(
    maxFiles,
    toSafeNonNegInt(raw.uploadedCount, 0),
  );
  const remainingFiles =
    raw.remainingFiles !== undefined
      ? Math.max(0, Math.min(maxFiles, toSafeNonNegInt(raw.remainingFiles, 0)))
      : Math.max(0, maxFiles - uploadedCount);
  const rawLimits =
    raw.limits && typeof raw.limits === 'object' ? raw.limits : {};
  const maxPhotoBytes =
    Number(rawLimits.maxPhotoBytes) > 0
      ? Math.floor(Number(rawLimits.maxPhotoBytes))
      : DEFAULT_MAX_PHOTO_BYTES;
  const maxFilesPerRequest =
    Number(rawLimits.maxFilesPerRequest) >= 1
      ? Math.min(50, Math.floor(Number(rawLimits.maxFilesPerRequest)))
      : DEFAULT_MAX_FILES_PER_REQUEST;
  const yearNum = Number(raw.albumYear);
  const albumYear =
    Number.isInteger(yearNum) && yearNum >= 1900 && yearNum <= 9999
      ? yearNum
      : null;

  return {
    albumTitle: sanitizeDisplayText(raw.albumTitle || '', 120),
    albumYear,
    label: sanitizeDisplayText(raw.label || '', 80),
    maxFiles,
    uploadedCount,
    remainingFiles,
    expiresAt: typeof raw.expiresAt === 'string' ? raw.expiresAt : null,
    limits: {
      maxPhotoBytes,
      maxFilesPerRequest,
    },
  };
}

function computeDropQuotaPercent(uploadedCount, maxFiles) {
  const max = Math.max(1, toSafeNonNegInt(maxFiles, 1));
  const uploaded = Math.min(max, toSafeNonNegInt(uploadedCount, 0));
  return Math.round((uploaded / max) * 100);
}

function buildFileSignature(file) {
  const name = String(file?.name || '').trim();
  const size = Math.max(0, Number(file?.size || 0));
  const mtime = Math.max(0, Number(file?.lastModified || 0));
  return `${name}|${size}|${mtime}`;
}

function validateDropIncomingFiles(
  incomingFiles,
  {
    existingSignatures = new Set(),
    remainingSlots = 0,
    maxPhotoBytes = DEFAULT_MAX_PHOTO_BYTES,
  } = {},
) {
  const list = Array.from(incomingFiles || []).filter(Boolean);
  const seen = new Set(existingSignatures);
  const accepted = [];
  let skippedUnsupported = 0;
  let skippedEmpty = 0;
  let skippedTooLarge = 0;
  let skippedDuplicate = 0;
  let skippedQuota = 0;

  const allowedSlots = Math.max(0, toSafeNonNegInt(remainingSlots, 0));
  const maxBytes =
    Number(maxPhotoBytes) > 0
      ? Math.floor(Number(maxPhotoBytes))
      : DEFAULT_MAX_PHOTO_BYTES;

  for (const file of list) {
    if (!isUploadableImage(file)) {
      skippedUnsupported += 1;
      continue;
    }
    const size = Number(file.size || 0);
    if (!Number.isFinite(size) || size <= 0) {
      skippedEmpty += 1;
      continue;
    }
    if (size > maxBytes) {
      skippedTooLarge += 1;
      continue;
    }
    const sig = buildFileSignature(file);
    if (seen.has(sig)) {
      skippedDuplicate += 1;
      continue;
    }
    if (accepted.length >= allowedSlots) {
      skippedQuota += 1;
      continue;
    }
    seen.add(sig);
    accepted.push(file);
  }

  return {
    accepted,
    skippedUnsupported,
    skippedEmpty,
    skippedTooLarge,
    skippedDuplicate,
    skippedQuota,
  };
}

function chunkDropFiles(
  items,
  {
    maxFilesPerRequest = DEFAULT_MAX_FILES_PER_REQUEST,
    maxBatchBytes = DEFAULT_MAX_BATCH_BYTES,
  } = {},
) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const limitCount = Math.max(
    1,
    Math.floor(Number(maxFilesPerRequest) || DEFAULT_MAX_FILES_PER_REQUEST),
  );
  const limitBytes = Math.max(
    1,
    Math.floor(Number(maxBatchBytes) || DEFAULT_MAX_BATCH_BYTES),
  );

  const chunks = [];
  let current = [];
  let currentBytes = 0;

  const flush = () => {
    if (current.length > 0) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
  };

  for (const item of items) {
    const file = item?.file || item;
    const size = Math.max(0, Number(file?.size || 0));
    if (
      current.length > 0 &&
      (current.length >= limitCount || currentBytes + size > limitBytes)
    ) {
      flush();
    }
    current.push(item);
    currentBytes += size;
  }
  flush();
  return chunks;
}

function countFieldEntries(value, fallback = 0) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  if (Array.isArray(value)) {
    return value.length;
  }
  return fallback;
}

function parseDropUploadResponse(raw, fallbackBatchCount = 0) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const failed = countFieldEntries(data.failed, 0);
  const rejected = countFieldEntries(data.rejected, 0);
  const failedCount = Math.max(failed, rejected);
  const uploaded = countFieldEntries(
    data.uploaded,
    Math.max(0, fallbackBatchCount - failedCount),
  );
  const uploadedCount =
    data.uploadedCount !== undefined
      ? toSafeNonNegInt(data.uploadedCount, 0)
      : null;
  const remainingFiles =
    data.remainingFiles !== undefined
      ? toSafeNonNegInt(data.remainingFiles, 0)
      : null;
  const maxFiles =
    data.maxFiles !== undefined
      ? Math.max(1, toSafeNonNegInt(data.maxFiles, 1))
      : null;

  return {
    uploaded,
    failed,
    rejected,
    failedCount,
    uploadedCount,
    remainingFiles,
    maxFiles,
  };
}

function resolveDropConflictState(prevInfo, body, fallbackMessage = '') {
  const data = body && typeof body === 'object' ? body : {};
  const prevMax = prevInfo
    ? Math.max(1, toSafeNonNegInt(prevInfo.maxFiles, 1))
    : 1;
  const nextMax =
    data.maxFiles !== undefined
      ? Math.max(1, toSafeNonNegInt(data.maxFiles, prevMax))
      : prevMax;

  let nextRemaining;
  let nextUploaded;

  if (data.remainingFiles !== undefined) {
    nextRemaining = Math.max(
      0,
      Math.min(nextMax, toSafeNonNegInt(data.remainingFiles, 0)),
    );
    nextUploaded =
      data.uploadedCount !== undefined
        ? Math.min(nextMax, toSafeNonNegInt(data.uploadedCount, 0))
        : Math.max(0, nextMax - nextRemaining);
  } else if (data.uploadedCount !== undefined) {
    nextUploaded = Math.min(
      nextMax,
      toSafeNonNegInt(data.uploadedCount, nextMax),
    );
    nextRemaining = Math.max(0, nextMax - nextUploaded);
  } else {
    nextRemaining = 0;
    nextUploaded = nextMax;
  }

  const rawMsg =
    (typeof data.message === 'string' && data.message.trim()) ||
    (typeof data.error === 'string' && data.error.trim()) ||
    '';
  const errorMessage = rawMsg
    ? sanitizeDisplayText(rawMsg, 180)
    : fallbackMessage;

  return {
    nextInfo: prevInfo
      ? {
          ...prevInfo,
          maxFiles: nextMax,
          uploadedCount: nextUploaded,
          remainingFiles: nextRemaining,
        }
      : null,
    nextRemaining,
    isQuotaExhausted: nextRemaining <= 0,
    errorMessage,
  };
}

function truncateCodePoints(str, maxLen) {
  const chars = Array.from(String(str ?? ''));
  if (maxLen > 0 && chars.length > maxLen) {
    return chars.slice(0, maxLen).join('');
  }
  return chars.join('');
}

function sanitizeGuestName(raw) {
  const cleaned = sanitizeDisplayText(raw || '', 0);
  return truncateCodePoints(cleaned, MAX_GUEST_NAME_LEN).trim();
}

function pruneUploadedDropEntries(entries, uploadedIds, revokeUrl) {
  const list = Array.isArray(entries) ? entries : [];
  if (!uploadedIds || uploadedIds.size === 0) {
    return { remaining: list, removedCount: 0 };
  }
  const remaining = [];
  let removedCount = 0;
  for (const entry of list) {
    if (uploadedIds.has(entry.id)) {
      removedCount += 1;
      if (entry.previewUrl && typeof revokeUrl === 'function') {
        try {
          revokeUrl(entry.previewUrl);
        } catch {
          // ignore
        }
      }
    } else {
      remaining.push(entry);
    }
  }
  return { remaining, removedCount };
}
// === PURE HELPERS END ===

function waitWithSignal(ms, signal) {
  if (signal?.aborted) {
    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    return Promise.reject(abortErr);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      window.clearTimeout(timer);
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      reject(abortErr);
    };
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const RETRYABLE_DROP_UPLOAD_STATUSES = new Set([429, 503]);

function isSafeDropRetryStatus(status, method) {
  if (String(method || 'GET').toUpperCase() === 'GET') {
    return status === 429 || status === 502 || status === 503 || status === 504;
  }
  return RETRYABLE_DROP_UPLOAD_STATUSES.has(status);
}

async function fetchDropWithTimeout(
  url,
  options = {},
  timeoutMs = INFO_TIMEOUT_MS,
  { maxRetries = 0, retryDelayMs = 1200 } = {},
) {
  const outerSignal = options.signal;
  const method = String(options.method || 'GET').toUpperCase();
  const isIdempotentMethod = method === 'GET';

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const controller = new AbortController();
    let timedOut = false;

    const onOuterAbort = () => controller.abort();
    if (outerSignal) {
      if (outerSignal.aborted) {
        controller.abort();
      } else {
        outerSignal.addEventListener('abort', onOuterAbort, { once: true });
      }
    }

    const timer = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    let res;
    try {
      res = await fetch(url, {
        ...options,
        credentials: 'omit',
        signal: controller.signal,
      });
    } catch (err) {
      window.clearTimeout(timer);
      if (outerSignal) {
        outerSignal.removeEventListener('abort', onOuterAbort);
      }
      if (outerSignal?.aborted) {
        throw err;
      }
      if (timedOut) {
        const timeoutErr = new Error('Request timed out');
        timeoutErr.isTimeout = true;
        throw timeoutErr;
      }
      if (isIdempotentMethod && attempt < maxRetries) {
        await waitWithSignal(retryDelayMs, outerSignal);
        continue;
      }
      throw err;
    }

    window.clearTimeout(timer);
    if (outerSignal) {
      outerSignal.removeEventListener('abort', onOuterAbort);
    }

    if (attempt < maxRetries && isSafeDropRetryStatus(res.status, method)) {
      const retrySec =
        typeof parseRetryAfterSeconds === 'function'
          ? parseRetryAfterSeconds(res)
          : 0;
      const delayMs =
        retrySec > 0
          ? Math.min(Math.max(retryDelayMs, retrySec * 1000), 10_000)
          : retryDelayMs;
      res.body?.cancel?.().catch(() => {});
      await waitWithSignal(delayMs, outerSignal);
      continue;
    }

    return res;
  }

  throw new Error('Drop request failed');
}

export default function DropUploadPage() {
  const { lang, t } = useI18n();
  const { token } = useParams();
  const safeToken = String(token || '').trim();
  const { isOnline } = useOnlineStatus();

  const [status, setStatus] = useState('loading'); // 'loading' | 'ready' | 'invalid' | 'error'
  const [info, setInfo] = useState(null);
  const [guestName, setGuestName] = useState('');
  const [queue, setQueue] = useState([]);
  const [dragActive, setDragActive] = useState(false);
  const [noticeText, setNoticeText] = useState('');
  const [uploadError, setUploadError] = useState('');
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState({
    sentFiles: 0,
    totalFiles: 0,
    batchIndex: 0,
    totalBatches: 0,
    percent: 0,
  });
  const [successSummary, setSuccessSummary] = useState(null); // { uploaded, failed }
  const [retryTick, setRetryTick] = useState(0);

  const fileInputRef = useRef(null);
  const mountedRef = useRef(true);
  const uploadAbortRef = useRef(null);
  const queueRef = useRef(queue);
  queueRef.current = queue;
  const itemSeqRef = useRef(0);
  const dragDepthRef = useRef(0);

  useTitle(
    info?.albumTitle
      ? `${info.albumTitle} — ${t('drop.pageTitle')}`
      : t('drop.pageTitle'),
  );

  // Revoke any object URLs on unmount and abort active uploads
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      uploadAbortRef.current?.abort();
      uploadAbortRef.current = null;
      for (const entry of queueRef.current) {
        if (entry.previewUrl) {
          try {
            URL.revokeObjectURL(entry.previewUrl);
          } catch {
            // ignore revoke errors
          }
        }
      }
    };
  }, []);

  const clearQueue = useCallback(() => {
    setQueue((prev) => {
      for (const entry of prev) {
        if (entry.previewUrl) {
          try {
            URL.revokeObjectURL(entry.previewUrl);
          } catch {
            // ignore
          }
        }
      }
      return [];
    });
  }, []);

  // Load drop link metadata (strictly credentials: 'omit')
  useEffect(() => {
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
    setUploading(false);
    setSuccessSummary(null);
    setNoticeText('');
    setUploadError('');
    clearQueue();

    if (!isValidDropToken(safeToken)) {
      setInfo(null);
      setStatus('invalid');
      return undefined;
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setStatus('error');
      return undefined;
    }

    const controller = new AbortController();
    setStatus('loading');
    setInfo(null);

    void fetchDropWithTimeout(
      `/api/drop/${encodeURIComponent(safeToken)}`,
      {
        method: 'GET',
        credentials: 'omit',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      },
      INFO_TIMEOUT_MS,
    )
      .then(async (res) => {
        if (controller.signal.aborted || !mountedRef.current) return;
        if (res.status === 404 || res.status === 410) {
          setInfo(null);
          setStatus('invalid');
          return;
        }
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const data = await res.json().catch(() => null);
        if (controller.signal.aborted || !mountedRef.current) return;
        const normalized = normalizeDropInfo(data);
        if (!normalized) {
          setStatus('invalid');
          return;
        }
        setInfo(normalized);
        setStatus('ready');
      })
      .catch((err) => {
        if (
          !mountedRef.current ||
          (err?.name === 'AbortError' && !err?.isTimeout) ||
          controller.signal.aborted
        ) {
          return;
        }
        setStatus('error');
      });

    return () => {
      controller.abort();
    };
  }, [safeToken, retryTick, clearQueue]);

  const maxPhotoBytes = info?.limits?.maxPhotoBytes ?? DEFAULT_MAX_PHOTO_BYTES;
  const maxPhotoMb = Math.max(1, Math.round(maxPhotoBytes / (1024 * 1024)));
  const maxFilesPerRequest =
    info?.limits?.maxFilesPerRequest ?? DEFAULT_MAX_FILES_PER_REQUEST;
  const remainingFiles = info?.remainingFiles ?? 0;
  const maxFiles = info?.maxFiles ?? 50;
  const uploadedCount = info?.uploadedCount ?? 0;

  const addFiles = useCallback(
    (incoming) => {
      if (uploading || !info) return;
      setUploadError('');

      const currentQueue = queueRef.current;
      const existingSignatures = new Set(
        currentQueue.map((entry) => entry.signature),
      );
      const remainingSlots = Math.max(
        0,
        info.remainingFiles - currentQueue.length,
      );
      const result = validateDropIncomingFiles(incoming, {
        existingSignatures,
        remainingSlots,
        maxPhotoBytes,
      });

      const warnings = [];
      if (result.skippedUnsupported > 0) {
        warnings.push(
          result.skippedUnsupported === 1
            ? t('upload.warnUnsupportedOne')
            : t('upload.warnUnsupportedMany', {
                count: formatNumber(result.skippedUnsupported, lang),
              }),
        );
      }
      if (result.skippedEmpty > 0) {
        warnings.push(
          result.skippedEmpty === 1
            ? t('upload.warnEmptyOne')
            : t('upload.warnEmptyMany', {
                count: formatNumber(result.skippedEmpty, lang),
              }),
        );
      }
      if (result.skippedTooLarge > 0) {
        warnings.push(
          t('upload.warnPhotoTooLarge', {
            max: formatNumber(maxPhotoMb, lang),
            count: formatNumber(result.skippedTooLarge, lang),
          }),
        );
      }
      if (result.skippedQuota > 0) {
        warnings.push(
          t('upload.warnMaxFiles', {
            max: formatNumber(info.remainingFiles, lang),
          }),
        );
      }
      setNoticeText(warnings.join(' · '));

      if (result.accepted.length === 0) return;

      const entries = result.accepted.map((file) => {
        const previewUrl =
          canPreviewInBrowser(file) && typeof URL !== 'undefined'
            ? URL.createObjectURL(file)
            : '';
        const ext = fileExtension(file).replace(/^\./, '').toUpperCase();
        return {
          id: `drop-${++itemSeqRef.current}`,
          file,
          signature: buildFileSignature(file),
          name: sanitizeDisplayName(file.name, 26),
          size: Number(file.size || 0),
          ext: ext || 'IMG',
          previewUrl,
        };
      });

      setQueue((prev) => prev.concat(entries));
      setSuccessSummary(null);
    },
    [uploading, info, maxPhotoBytes, maxPhotoMb, t, lang],
  );

  const removeQueueItem = useCallback(
    (id) => {
      if (uploading) return;
      setQueue((prev) => {
        const target = prev.find((item) => item.id === id);
        if (target?.previewUrl) {
          try {
            URL.revokeObjectURL(target.previewUrl);
          } catch {
            // ignore
          }
        }
        return prev.filter((item) => item.id !== id);
      });
    },
    [uploading],
  );

  const handleFileInputChange = useCallback(
    (event) => {
      const files = event.target.files;
      if (files && files.length > 0) {
        addFiles(files);
      }
      event.target.value = '';
    },
    [addFiles],
  );

  const hasDraggedFiles = (event) => {
    const types = event.dataTransfer?.types;
    if (!types || types.length === 0) return true;
    return Array.from(types).includes('Files');
  };

  useEffect(() => {
    if (uploading || remainingFiles <= 0) {
      dragDepthRef.current = 0;
      setDragActive(false);
    }
  }, [uploading, remainingFiles]);

  const handleDragEnter = useCallback(
    (event) => {
      if (!hasDraggedFiles(event)) return;
      event.preventDefault();
      if (uploading || remainingFiles <= 0) return;
      dragDepthRef.current += 1;
      setDragActive(true);
    },
    [uploading, remainingFiles],
  );

  const handleDragOver = useCallback(
    (event) => {
      if (!hasDraggedFiles(event)) return;
      event.preventDefault();
      if (uploading || remainingFiles <= 0) return;
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'copy';
      }
    },
    [uploading, remainingFiles],
  );

  const handleDragLeave = useCallback((event) => {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDragActive(false);
    }
  }, []);

  const handleDrop = useCallback(
    (event) => {
      if (!hasDraggedFiles(event)) return;
      event.preventDefault();
      dragDepthRef.current = 0;
      setDragActive(false);
      if (uploading || remainingFiles <= 0) return;
      const files = event.dataTransfer?.files;
      if (files && files.length > 0) {
        addFiles(files);
      }
    },
    [uploading, remainingFiles, addFiles],
  );

  const handleUpload = useCallback(async () => {
    if (uploading || !info || queueRef.current.length === 0) return;
    if (
      !isOnline ||
      (typeof navigator !== 'undefined' && navigator.onLine === false)
    ) {
      setUploadError(t('offline.bannerText'));
      return;
    }

    const snapshot = queueRef.current.slice();
    const batches = chunkDropFiles(snapshot, {
      maxFilesPerRequest,
      maxBatchBytes: DEFAULT_MAX_BATCH_BYTES,
    });
    if (batches.length === 0) return;

    uploadAbortRef.current?.abort();
    const controller = new AbortController();
    uploadAbortRef.current = controller;

    setUploading(true);
    setUploadError('');
    setNoticeText('');
    setProgress({
      sentFiles: 0,
      totalFiles: snapshot.length,
      batchIndex: 1,
      totalBatches: batches.length,
      percent: 6,
    });

    const cleanGuest = sanitizeGuestName(guestName);
    const uploadedIds = new Set();
    let totalUploaded = 0;
    let totalFailed = 0;
    let latestRemaining = info.remainingFiles;
    let latestMaxFiles = info.maxFiles;
    let batchErrorSet = false;
    let uploadedBatchesPruned = false;

    const finalizeUploadedBatches = ({ onError = false } = {}) => {
      if (uploadedBatchesPruned) return;
      uploadedBatchesPruned = true;
      const remainingAfter = Math.max(0, snapshot.length - uploadedIds.size);
      if (uploadedIds.size > 0) {
        const revokeFn =
          typeof URL !== 'undefined' &&
          typeof URL.revokeObjectURL === 'function'
            ? (url) => URL.revokeObjectURL(url)
            : null;
        setQueue(
          (prev) =>
            pruneUploadedDropEntries(prev, uploadedIds, revokeFn).remaining,
        );
      }

      if (!onError && totalUploaded > 0 && remainingAfter === 0) {
        setSuccessSummary({
          uploaded: totalUploaded,
          failed: totalFailed,
        });
      } else if (totalUploaded > 0 && remainingAfter > 0) {
        setNoticeText(
          t('drop.successBody', { count: formatNumber(totalUploaded, lang) }),
        );
      } else if (!onError && totalFailed > 0 && !batchErrorSet) {
        setUploadError(t('upload.genericError'));
      }
    };

    try {
      for (let idx = 0; idx < batches.length; idx += 1) {
        const batch = batches[idx];
        if (!mountedRef.current || controller.signal.aborted) {
          return;
        }

        setProgress({
          sentFiles: totalUploaded + totalFailed,
          totalFiles: snapshot.length,
          batchIndex: idx + 1,
          totalBatches: batches.length,
          percent: Math.max(
            8,
            Math.min(94, Math.round(((idx + 0.35) / batches.length) * 100)),
          ),
        });

        const formData = new FormData();
        for (const entry of batch) {
          formData.append('files', entry.file);
        }
        if (cleanGuest) {
          formData.append('guestName', cleanGuest);
        }

        const res = await fetchDropWithTimeout(
          `/api/drop/${encodeURIComponent(safeToken)}/upload`,
          {
            method: 'POST',
            credentials: 'omit',
            headers: { Accept: 'application/json' },
            body: formData,
            signal: controller.signal,
          },
          UPLOAD_BATCH_TIMEOUT_MS,
          { maxRetries: 1, retryDelayMs: 1200 },
        );

        if (!mountedRef.current || controller.signal.aborted) {
          return;
        }

        if (res.status === 404 || res.status === 410) {
          clearQueue();
          setInfo(null);
          setStatus('invalid');
          return;
        }

        const body = await res.json().catch(() => null);

        if (res.status === 409) {
          const conflict = resolveDropConflictState(
            info,
            body,
            t('drop.quotaReached'),
          );
          setInfo(
            (prev) =>
              resolveDropConflictState(prev, body, t('drop.quotaReached'))
                .nextInfo,
          );
          latestRemaining = conflict.nextRemaining;
          setUploadError(conflict.errorMessage);
          batchErrorSet = true;
          break;
        }

        if (!res.ok) {
          const rawServerMsg =
            (typeof body?.message === 'string' && body.message.trim()) ||
            (typeof body?.error === 'string' && body.error.trim()) ||
            '';
          const retryAfterSec =
            typeof parseRetryAfterSeconds === 'function'
              ? parseRetryAfterSeconds(res)
              : 0;
          let errMsg = '';
          if (typeof normalizeServerErrorMessage === 'function') {
            errMsg = normalizeServerErrorMessage(rawServerMsg, res.status, {
              code: typeof body?.code === 'string' ? body.code : '',
              retryAfterSec,
              fallback: t('upload.genericError'),
            });
          }
          if (!errMsg) {
            if (res.status === 413) errMsg = t('errors.http413');
            else if (res.status === 429) errMsg = t('errors.http429');
            else if (res.status === 502) errMsg = t('errors.http502');
            else if (res.status === 503) errMsg = t('errors.http503');
            else if (res.status === 504) errMsg = t('errors.http504');
            else if (res.status === 507) errMsg = t('errors.http507');
            else if (rawServerMsg)
              errMsg = sanitizeDisplayText(rawServerMsg, 180);
            else errMsg = t('upload.genericError');
          } else {
            errMsg = sanitizeDisplayText(errMsg, 200);
          }
          setUploadError(errMsg);
          batchErrorSet = true;
          break;
        }

        const parsed = parseDropUploadResponse(body, batch.length);
        totalUploaded += parsed.uploaded;
        totalFailed += Math.max(parsed.failed, parsed.rejected);

        for (const entry of batch) {
          uploadedIds.add(entry.id);
        }

        const nextMaxForLoop = parsed.maxFiles ?? latestMaxFiles;
        const nextRemainingForLoop =
          parsed.remainingFiles !== null
            ? Math.max(0, Math.min(nextMaxForLoop, parsed.remainingFiles))
            : parsed.uploadedCount !== null
              ? Math.max(
                  0,
                  nextMaxForLoop -
                    Math.min(nextMaxForLoop, parsed.uploadedCount),
                )
              : Math.max(0, latestRemaining - parsed.uploaded);
        latestMaxFiles = nextMaxForLoop;
        latestRemaining = nextRemainingForLoop;

        setInfo((prev) => {
          if (!prev) return prev;
          const nextMax = parsed.maxFiles ?? prev.maxFiles;
          const nextUploaded =
            parsed.uploadedCount !== null
              ? Math.min(nextMax, parsed.uploadedCount)
              : Math.min(nextMax, prev.uploadedCount + parsed.uploaded);
          const nextRemaining =
            parsed.remainingFiles !== null
              ? Math.max(0, Math.min(nextMax, parsed.remainingFiles))
              : Math.max(0, nextMax - nextUploaded);
          return {
            ...prev,
            maxFiles: nextMax,
            uploadedCount: nextUploaded,
            remainingFiles: nextRemaining,
          };
        });

        setProgress({
          sentFiles: Math.min(snapshot.length, totalUploaded + totalFailed),
          totalFiles: snapshot.length,
          batchIndex: idx + 1,
          totalBatches: batches.length,
          percent: Math.round(((idx + 1) / batches.length) * 100),
        });

        if (latestRemaining <= 0) {
          break;
        }
      }

      if (!mountedRef.current) return;

      finalizeUploadedBatches();
    } catch (err) {
      if (!mountedRef.current) return;
      if (
        (err?.name === 'AbortError' && !err?.isTimeout) ||
        controller.signal.aborted
      ) {
        return;
      }
      finalizeUploadedBatches({ onError: true });
      if (err?.isTimeout) {
        setUploadError(t('errors.uploadTimeout'));
      } else {
        setUploadError(t('errors.noServerConnection'));
      }
    } finally {
      if (uploadAbortRef.current === controller) {
        uploadAbortRef.current = null;
      }
      if (mountedRef.current) {
        setUploading(false);
      }
    }
  }, [
    uploading,
    info,
    isOnline,
    maxFilesPerRequest,
    guestName,
    safeToken,
    clearQueue,
    t,
    lang,
  ]);

  const expiryText = useMemo(() => {
    if (!info?.expiresAt) return '';
    const formatted = formatLongDate(info.expiresAt, lang);
    return formatted ? t('drop.expiresLabel', { date: formatted }) : '';
  }, [info?.expiresAt, lang, t]);

  const quotaPct = useMemo(
    () => computeDropQuotaPercent(uploadedCount, maxFiles),
    [uploadedCount, maxFiles],
  );

  if (status === 'loading') {
    return (
      <main className={styles.page}>
        <section className={styles.stateCard} role="status">
          <BrandLogo size={34} loading decorative />
          <p className={styles.stateSubtitle}>{t('common.loading')}</p>
        </section>
      </main>
    );
  }

  if (status === 'invalid') {
    return (
      <main className={styles.page}>
        <section className={styles.stateCard} role="status">
          <BrandLogo size={34} decorative />
          <div className={styles.stateIconWrap} aria-hidden="true">
            <Link2Off className={styles.stateIcon} />
          </div>
          <h1 className={styles.stateTitle}>{t('shareView.invalidTitle')}</h1>
          <p className={styles.stateSubtitle}>{t('drop.invalidOrExpired')}</p>
        </section>
      </main>
    );
  }

  if (status === 'error' || !info) {
    return (
      <main className={styles.page}>
        <section className={styles.stateCard} role="alert">
          <BrandLogo size={34} decorative />
          <div className={styles.stateIconWrap} aria-hidden="true">
            <WifiOff className={styles.stateIcon} />
          </div>
          <h1 className={styles.stateTitle}>{t('drop.pageTitle')}</h1>
          <p className={styles.stateSubtitle}>
            {!isOnline ? t('offline.bannerText') : t('shareView.loadError')}
          </p>
          <button
            type="button"
            className={styles.primaryBtn}
            onClick={() => setRetryTick((prev) => prev + 1)}
          >
            <RefreshCw className={styles.iconXs} aria-hidden="true" />
            <span>{t('common.retry')}</span>
          </button>
        </section>
      </main>
    );
  }

  const isQuotaFull = remainingFiles <= 0;
  const showSuccessView = Boolean(successSummary && queue.length === 0);

  return (
    <main className={styles.page}>
      <section className={styles.card} aria-labelledby="drop-page-title">
        <header className={styles.header}>
          <div className={styles.brandRow}>
            <BrandLogo size={34} loading={uploading} decorative />
            <span className={styles.pageEyebrow}>{t('drop.pageTitle')}</span>
          </div>

          <div className={styles.titleBlock}>
            <h1 id="drop-page-title" className={styles.title}>
              {info.albumTitle || t('common.album')}
            </h1>
            <div className={styles.metaPills}>
              {info.albumYear && (
                <span className={styles.yearBadge}>{info.albumYear}</span>
              )}
              {info.label && (
                <span className={styles.labelBadge} title={info.label}>
                  {info.label}
                </span>
              )}
              {expiryText && (
                <span className={styles.expiryBadge}>
                  <Clock className={styles.iconXxs} aria-hidden="true" />
                  <span>{expiryText}</span>
                </span>
              )}
            </div>
            <p className={styles.subtitle}>{t('drop.pageSubtitle')}</p>
          </div>
        </header>

        {/* Remaining File Quota Bar */}
        <div className={styles.quotaBox}>
          <div className={styles.quotaRow}>
            <span className={styles.quotaText}>
              {t('drop.quotaUnified', {
                used: formatNumber(uploadedCount, lang),
                max: formatNumber(maxFiles, lang),
                remaining: formatNumber(remainingFiles, lang),
              })}
            </span>
          </div>
          <div
            className={styles.quotaTrack}
            role="progressbar"
            aria-label={t('drop.remainingQuota', {
              remaining: formatNumber(remainingFiles, lang),
              max: formatNumber(maxFiles, lang),
            })}
            aria-valuenow={uploadedCount}
            aria-valuemin={0}
            aria-valuemax={maxFiles}
          >
            <div
              className={`${styles.quotaFill} ${
                isQuotaFull ? styles.quotaFillFull : ''
              }`}
              style={{ width: `${quotaPct}%` }}
            />
          </div>
        </div>

        {showSuccessView ? (
          <div className={styles.successBox} role="status">
            <div className={styles.successIconWrap} aria-hidden="true">
              <CheckCircle2 className={styles.successIcon} />
            </div>
            <h2 className={styles.successTitle}>{t('drop.successTitle')}</h2>
            <p className={styles.successBody}>
              {t('drop.successBody', {
                count: formatNumber(successSummary.uploaded, lang),
              })}
            </p>
            {successSummary.failed > 0 && (
              <p className={styles.successWarning}>
                {t('upload.partialMessage', {
                  done: formatNumber(successSummary.uploaded, lang),
                  errors: formatNumber(successSummary.failed, lang),
                })}
              </p>
            )}
            {remainingFiles > 0 ? (
              <button
                type="button"
                className={styles.primaryBtn}
                onClick={() => {
                  setSuccessSummary(null);
                  setUploadError('');
                  setNoticeText('');
                }}
              >
                <Upload className={styles.iconXs} aria-hidden="true" />
                <span>{t('drop.uploadMore')}</span>
              </button>
            ) : (
              <p className={styles.quotaDoneNote}>{t('drop.quotaReached')}</p>
            )}
          </div>
        ) : isQuotaFull ? (
          <div className={styles.fullBox} role="status">
            <AlertTriangle className={styles.fullIcon} aria-hidden="true" />
            <p className={styles.fullText}>{t('drop.quotaReached')}</p>
            {noticeText && <p className={styles.quotaDoneNote}>{noticeText}</p>}
          </div>
        ) : (
          <div
            className={`${styles.formBody} ${
              dragActive && queue.length > 0 ? styles.formBodyDragActive : ''
            }`}
            onDragEnter={handleDragEnter}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
          >
            {/* Optional Guest Name */}
            <div className={styles.field}>
              <label htmlFor="drop-guest-name" className={styles.fieldLabel}>
                <User className={styles.iconXxs} aria-hidden="true" />
                <span>{t('drop.guestNameLabel')}</span>
              </label>
              <input
                id="drop-guest-name"
                type="text"
                className={styles.input}
                value={guestName}
                onChange={(e) =>
                  setGuestName(
                    truncateCodePoints(e.target.value, MAX_GUEST_NAME_LEN),
                  )
                }
                maxLength={MAX_GUEST_NAME_LEN}
                placeholder={t('drop.guestNamePlaceholder')}
                autoComplete="name"
                disabled={uploading}
              />
            </div>

            {/* Drag-and-Drop / Phone Gallery Picker */}
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept={DROP_INPUT_ACCEPT}
              className={styles.hiddenInput}
              onChange={handleFileInputChange}
              disabled={uploading}
            />

            {queue.length === 0 && (
              <div className={styles.dropzoneWrap}>
                <div
                  role="button"
                  tabIndex={uploading ? -1 : 0}
                  aria-disabled={uploading}
                  className={`${styles.dropzone} ${
                    dragActive ? styles.dropzoneActive : ''
                  } ${uploading ? styles.dropzoneDisabled : ''}`}
                  onClick={() => {
                    if (!uploading) fileInputRef.current?.click();
                  }}
                  onKeyDown={(e) => {
                    if (uploading) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      fileInputRef.current?.click();
                    }
                  }}
                >
                  <div className={styles.dropzoneIconWrap} aria-hidden="true">
                    <ImageIcon className={styles.dropzoneIcon} />
                  </div>
                  <span className={styles.dropzoneHint}>
                    {t('drop.dropzoneHint')}
                  </span>
                </div>
                <div className={styles.dropzoneLimitsRow}>
                  <span className={styles.dropzoneLimitsLabel}>
                    {t('upload.limitsHintLabel')}
                  </span>
                  <InfoHint
                    text={t('drop.dropzoneSub', {
                      maxMb: formatNumber(maxPhotoMb, lang),
                    })}
                    label={t('upload.limitsHintLabel')}
                    align="auto"
                  />
                </div>
              </div>
            )}

            {noticeText && (
              <div className={styles.noticeBanner} role="status">
                <AlertTriangle className={styles.iconXs} aria-hidden="true" />
                <span>{noticeText}</span>
              </div>
            )}

            {uploadError && (
              <div className={styles.errorBanner} role="alert">
                <AlertTriangle className={styles.iconXs} aria-hidden="true" />
                <span>{uploadError}</span>
              </div>
            )}

            {/* Selected File Preview Chips */}
            {queue.length > 0 && (
              <div className={styles.queueSection}>
                <div className={styles.queueHeader}>
                  <span className={styles.queueCount}>
                    {t('drop.queueSelectedCount', {
                      count: formatNumber(queue.length, lang),
                    })}
                  </span>
                  <div className={styles.queueHeaderActions}>
                    <button
                      type="button"
                      className={styles.addMoreBtn}
                      disabled={uploading || queue.length >= remainingFiles}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <Plus className={styles.iconXxs} aria-hidden="true" />
                      <span>{t('drop.addMore')}</span>
                    </button>
                    {!uploading && (
                      <button
                        type="button"
                        className={styles.clearBtn}
                        onClick={() => {
                          clearQueue();
                          setNoticeText('');
                          setUploadError('');
                        }}
                      >
                        {t('common.clear')}
                      </button>
                    )}
                  </div>
                </div>

                <ul className={styles.chipsList}>
                  {queue.map((entry) => (
                    <li key={entry.id} className={styles.fileChip}>
                      <div className={styles.chipThumb}>
                        {entry.previewUrl ? (
                          <img
                            src={entry.previewUrl}
                            alt=""
                            className={styles.chipThumbImg}
                          />
                        ) : (
                          <span className={styles.chipExtBadge}>
                            {entry.ext}
                          </span>
                        )}
                      </div>
                      <div className={styles.chipInfo}>
                        <span className={styles.chipName}>{entry.name}</span>
                        <span className={styles.chipSize}>
                          {formatBytes(entry.size, lang)}
                        </span>
                      </div>
                      <button
                        type="button"
                        className={styles.chipRemoveBtn}
                        disabled={uploading}
                        onClick={() => removeQueueItem(entry.id)}
                        aria-label={t('upload.removeFileAria', {
                          name: entry.name,
                        })}
                        title={t('upload.removeFileTitle')}
                      >
                        <X className={styles.iconXxs} aria-hidden="true" />
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Live Upload Progress Bar */}
            {uploading && (
              <div className={styles.progressCard} role="status">
                <div className={styles.progressRow}>
                  <span className={styles.progressLabel}>
                    {t('drop.uploading')}
                  </span>
                  <span className={styles.progressMeta}>
                    {formatNumber(progress.percent, lang)}%
                  </span>
                </div>
                <div
                  className={styles.progressTrack}
                  role="progressbar"
                  aria-label={t('drop.uploading')}
                  aria-valuenow={progress.percent}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className={styles.progressFill}
                    style={{ width: `${progress.percent}%` }}
                  />
                </div>
              </div>
            )}

            {/* Primary Upload Button */}
            <button
              type="button"
              className={styles.uploadSubmitBtn}
              disabled={uploading || queue.length === 0 || !isOnline}
              onClick={() => void handleUpload()}
            >
              <Upload className={styles.iconXs} aria-hidden="true" />
              <span>
                {uploading
                  ? t('drop.uploading')
                  : queue.length === 0
                    ? t('drop.submitEmpty')
                    : t('drop.uploadBtn', {
                        count: formatNumber(queue.length, lang),
                      })}
              </span>
            </button>
          </div>
        )}

        {/* Calm Privacy Footer */}
        <footer className={styles.privacyFooter}>
          <span className={styles.privacyPill}>
            <ShieldCheck className={styles.privacyIcon} aria-hidden="true" />
            <span className={styles.privacyBadgeText}>
              {t('drop.privacyBadge')}
            </span>
            <InfoHint
              text={t('drop.privacyFooter')}
              label={t('drop.privacyInfoLabel')}
              align="auto"
            />
          </span>
        </footer>
      </section>
    </main>
  );
}
