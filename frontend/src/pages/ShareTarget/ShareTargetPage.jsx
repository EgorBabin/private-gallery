import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  ArrowLeft,
  FolderOpen,
  RefreshCw,
  Share2,
  WifiOff,
} from 'lucide-react';
import UploadPanel from '@/components/UploadPanel/UploadPanel';
import { useUpload } from '@/context/UploadContext';
import { invalidateSessionCache } from '@/hooks/useCheckSession';
import { useTitle } from '@/hooks/useTitle';
import { confirmLeave, useUnsavedGuard } from '@/hooks/useUnsavedGuard';
import { useI18n } from '@/i18n';
import { invalidateAllGalleryCaches } from '@/utils/galleryCache';
import {
  IMAGE_UPLOAD_EXTENSIONS,
  MEDIA_UPLOAD_ACCEPT,
  VIDEO_UPLOAD_EXTENSIONS,
  canPreviewInBrowser,
  getMediaKind,
  isUploadableImage,
  sanitizeDisplayName,
} from '@/utils/imageFormats';
import { notify } from '@/utils/notifications';
import {
  clearAllOfflineCaches,
  subscribeAuthCleared,
} from '@/utils/offlinePreviewCache';
import {
  consumeShareTargetFiles,
  getLastUploadFolder,
  setLastUploadFolder,
} from '@/utils/shareTargetQueue';
import styles from './ShareTargetPage.module.css';

const CARDS_API = '/api/gallery/cards';
const UPLOAD_CONFIG_API = '/api/gallery/upload-config';
const MAX_QUEUE_FILES = 150;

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

let shareItemSeq = 0;
function nextItemId() {
  shareItemSeq += 1;
  return `st-${Date.now()}-${shareItemSeq}`;
}

function buildAccept(imageExtensions, videoExtensions) {
  const img = Array.isArray(imageExtensions)
    ? imageExtensions
    : IMAGE_UPLOAD_EXTENSIONS;
  const vid = Array.isArray(videoExtensions)
    ? videoExtensions
    : VIDEO_UPLOAD_EXTENSIONS;
  return ['image/*', 'video/*', ...img, ...vid].join(',');
}

function sortCardsDesc(list) {
  return (Array.isArray(list) ? list : [])
    .slice()
    .sort(
      (a, b) =>
        Number(b?.sortOrder || 0) - Number(a?.sortOrder || 0) ||
        Number(b?.id || 0) - Number(a?.id || 0),
    );
}

function parseShareTargetQuery(search) {
  const params = new URLSearchParams(search || '');
  const parsedDropped = Number.parseInt(params.get('dropped') || '0', 10);
  return {
    dropped:
      Number.isFinite(parsedDropped) && parsedDropped > 0 ? parsedDropped : 0,
    isQuotaError: params.get('error') === 'quota',
  };
}

// Защита от двойного монтирования React StrictMode при том же переходе (location.key),
// без хрупкого 500ms-таймера: запись сразу удаляется после передачи в состояние
// и при выходе / 401, чтобы не удерживать File[] в модульной памяти.
const consumedByVisitKey = new Map();

function clearConsumedShareTargetCache() {
  consumedByVisitKey.clear();
}

if (typeof window !== 'undefined') {
  window.addEventListener('gallery:logout', clearConsumedShareTargetCache);
  window.addEventListener(
    'gallery:unauthorized',
    clearConsumedShareTargetCache,
  );
  subscribeAuthCleared(clearConsumedShareTargetCache);
}

function consumeShareTargetForVisit(visitKey) {
  const key = String(visitKey || 'default');
  if (consumedByVisitKey.has(key)) {
    return consumedByVisitKey.get(key);
  }
  const promise = Promise.resolve()
    .then(() => consumeShareTargetFiles())
    .then((files) => (Array.isArray(files) ? files : []))
    .catch(() => []);
  consumedByVisitKey.set(key, promise);
  while (consumedByVisitKey.size > 4) {
    const oldestKey = consumedByVisitKey.keys().next().value;
    consumedByVisitKey.delete(oldestKey);
  }
  return promise;
}

export default function ShareTargetPage() {
  const { t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;

  useTitle(t('shareTarget.pageTitle'));
  const location = useLocation();
  const nav = useNavigate();
  const { isUploading, startUpload } = useUpload();

  const [initializing, setInitializing] = useState(true);
  const [cards, setCards] = useState([]);
  const [selectedFolder, setSelectedFolder] = useState('');
  const [uploadConfig, setUploadConfig] = useState(DEFAULT_UPLOAD_CONFIG);
  const [uploadItems, setUploadItems] = useState([]);
  const [hadInitialFiles, setHadInitialFiles] = useState(false);
  const [quotaErrorNotice, setQuotaErrorNotice] = useState(false);
  const [isOffline, setIsOffline] = useState(
    () => typeof navigator !== 'undefined' && navigator.onLine === false,
  );
  // '' | 'offline' | 'server'
  const [albumsLoadErrorKind, setAlbumsLoadErrorKind] = useState('');
  const [retryingAlbums, setRetryingAlbums] = useState(false);

  const uploadItemsRef = useRef(uploadItems);
  uploadItemsRef.current = uploadItems;
  const uploadConfigRef = useRef(uploadConfig);
  uploadConfigRef.current = uploadConfig;
  const cardsRef = useRef(cards);
  cardsRef.current = cards;
  const albumsLoadErrorKindRef = useRef(albumsLoadErrorKind);
  albumsLoadErrorKindRef.current = albumsLoadErrorKind;
  const droppedToastShownRef = useRef(false);
  const quotaToastShownRef = useRef('');
  const retryAbortRef = useRef(null);
  const objectUrlsRef = useRef(new Set());
  const isMountedRef = useRef(true);

  useUnsavedGuard(uploadItems.length > 0);

  const createTrackedUrl = useCallback((file) => {
    if (!file) return null;
    const url = URL.createObjectURL(file);
    objectUrlsRef.current.add(url);
    return url;
  }, []);

  const revokeTrackedUrl = useCallback((url) => {
    if (!url) return;
    if (objectUrlsRef.current.has(url)) {
      objectUrlsRef.current.delete(url);
      URL.revokeObjectURL(url);
    }
  }, []);

  const revokeAllTrackedUrls = useCallback(() => {
    for (const url of objectUrlsRef.current) {
      URL.revokeObjectURL(url);
    }
    objectUrlsRef.current.clear();
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      retryAbortRef.current?.abort();
      retryAbortRef.current = null;
      revokeAllTrackedUrls();
    };
  }, [revokeAllTrackedUrls]);

  const appendFilesWithConfig = useCallback(
    (selectedFiles, cfg, { skippedDirectories = 0 } = {}) => {
      const files = Array.isArray(selectedFiles) ? selectedFiles : [];
      if (files.length === 0 && skippedDirectories === 0) {
        return 0;
      }

      const tr = tRef.current;
      const activeCfg = cfg || uploadConfigRef.current;
      const maxPhotoBytes = activeCfg.maxPhotoMb * 1024 * 1024;
      const maxVideoBytes = activeCfg.maxVideoMb * 1024 * 1024;
      const validCandidates = [];
      let unsupportedCount = 0;
      let emptyCount = 0;
      let oversizedPhotoCount = 0;
      let oversizedVideoCount = 0;

      for (const file of files) {
        const kind = getMediaKind(file, activeCfg);
        if (!kind) {
          unsupportedCount += 1;
          continue;
        }
        if (!(Number(file?.size) > 0)) {
          emptyCount += 1;
          continue;
        }
        if (kind === 'image' && file.size > maxPhotoBytes) {
          oversizedPhotoCount += 1;
          continue;
        }
        if (kind === 'video' && file.size > maxVideoBytes) {
          oversizedVideoCount += 1;
          continue;
        }
        validCandidates.push({ file, kind });
      }

      const warnings = [];
      if (skippedDirectories > 0) {
        warnings.push(tr('upload.warnFoldersUnsupported'));
      }
      if (unsupportedCount > 0) {
        warnings.push(
          unsupportedCount === 1
            ? tr('upload.warnUnsupportedOne')
            : tr('upload.warnUnsupportedMany', { count: unsupportedCount }),
        );
      }
      if (emptyCount > 0) {
        warnings.push(
          emptyCount === 1
            ? tr('upload.warnEmptyOne')
            : tr('upload.warnEmptyMany', { count: emptyCount }),
        );
      }
      if (oversizedPhotoCount > 0) {
        warnings.push(
          tr('upload.warnPhotoTooLarge', {
            max: activeCfg.maxPhotoMb,
            count: oversizedPhotoCount,
          }),
        );
      }
      if (oversizedVideoCount > 0) {
        warnings.push(
          tr('upload.warnVideoTooLarge', {
            max: activeCfg.maxVideoMb,
            count: oversizedVideoCount,
          }),
        );
      }

      const currentItems = uploadItemsRef.current;
      const queueLimit =
        activeCfg.maxQueueFiles > 0 ? activeCfg.maxQueueFiles : MAX_QUEUE_FILES;
      const remaining = Math.max(0, queueLimit - currentItems.length);
      let accepted = validCandidates;
      if (validCandidates.length > remaining) {
        accepted = validCandidates.slice(0, remaining);
        warnings.push(tr('upload.warnMaxFiles', { max: queueLimit }));
      }

      if (accepted.length > 0) {
        const nextAdded = accepted.map(({ file, kind }) => ({
          id: nextItemId(),
          file,
          kind,
          // Превью фото генерируется асинхронно в 320px внутри UploadPanel
          previewUrl: null,
          thumbDataUrl: null,
          coverFile: null,
          coverPreviewUrl: null,
          durationSec: null,
          videoWidth: 0,
          videoHeight: 0,
          metaProbed: kind !== 'video',
        }));
        const nextItems = [...currentItems, ...nextAdded];
        uploadItemsRef.current = nextItems;
        setUploadItems(nextItems);
      }

      if (warnings.length > 0) {
        notify({ status: 'warning', message: warnings.join('. ') });
      }

      return accepted.length;
    },
    [],
  );

  const fetchServerMeta = useCallback(
    async (signal) => {
      const [cardsRes, configRes] = await Promise.all([
        fetch(CARDS_API, {
          credentials: 'include',
          headers: { Accept: 'application/json' },
          signal,
        }).catch(() => null),
        fetch(UPLOAD_CONFIG_API, {
          credentials: 'include',
          headers: { Accept: 'application/json' },
          signal,
        }).catch(() => null),
      ]);

      if (!isMountedRef.current || signal?.aborted) {
        return { unauthorized: false, resolvedConfig: uploadConfigRef.current };
      }

      if (cardsRes?.status === 401 || configRes?.status === 401) {
        clearConsumedShareTargetCache();
        invalidateSessionCache();
        invalidateAllGalleryCaches();
        void clearAllOfflineCaches({ preserveShell: true });
        nav('/login?reason=expired', { replace: true });
        return { unauthorized: true, resolvedConfig: uploadConfigRef.current };
      }

      if (cardsRes?.status === 403 || configRes?.status === 403) {
        clearConsumedShareTargetCache();
        invalidateSessionCache();
        nav('/', { replace: true });
        return { unauthorized: true, resolvedConfig: uploadConfigRef.current };
      }

      let resolvedConfig = uploadConfigRef.current;
      if (configRes?.ok) {
        const cfgData = await configRes.json().catch(() => null);
        if (cfgData && isMountedRef.current && !signal?.aborted) {
          const imageExtensions =
            Array.isArray(cfgData.imageExtensions) &&
            cfgData.imageExtensions.length > 0
              ? cfgData.imageExtensions
              : IMAGE_UPLOAD_EXTENSIONS;
          const videoExtensions =
            Array.isArray(cfgData.videoExtensions) &&
            cfgData.videoExtensions.length > 0
              ? cfgData.videoExtensions
              : VIDEO_UPLOAD_EXTENSIONS;
          const resolvedMaxFiles =
            Number(cfgData.maxFiles) > 0
              ? Number(cfgData.maxFiles)
              : DEFAULT_UPLOAD_CONFIG.maxFiles;
          const resolvedMaxQueueFiles =
            Number(cfgData.maxQueueFiles) > 0
              ? Math.max(
                  resolvedMaxFiles,
                  Math.floor(Number(cfgData.maxQueueFiles)),
                )
              : Math.max(MAX_QUEUE_FILES, resolvedMaxFiles);
          resolvedConfig = {
            maxPhotoMb:
              Number(cfgData.maxPhotoMb) > 0
                ? Number(cfgData.maxPhotoMb)
                : DEFAULT_UPLOAD_CONFIG.maxPhotoMb,
            maxVideoMb:
              Number(cfgData.maxVideoMb) > 0
                ? Number(cfgData.maxVideoMb)
                : DEFAULT_UPLOAD_CONFIG.maxVideoMb,
            chunkUploadThresholdMb:
              Number(cfgData.chunkUploadThresholdMb) > 0
                ? Number(cfgData.chunkUploadThresholdMb)
                : DEFAULT_UPLOAD_CONFIG.chunkUploadThresholdMb,
            chunkSizeMb:
              Number(cfgData.chunkSizeMb) > 0
                ? Number(cfgData.chunkSizeMb)
                : DEFAULT_UPLOAD_CONFIG.chunkSizeMb,
            largeChunkSizeMb:
              Number(cfgData.largeChunkSizeMb) > 0
                ? Number(cfgData.largeChunkSizeMb)
                : DEFAULT_UPLOAD_CONFIG.largeChunkSizeMb,
            multipartEnabled: cfgData.multipartEnabled !== false,
            maxFiles: resolvedMaxFiles,
            maxQueueFiles: resolvedMaxQueueFiles,
            maxVideoDurationSec:
              Number(cfgData.maxVideoDurationSec) > 0
                ? Number(cfgData.maxVideoDurationSec)
                : DEFAULT_UPLOAD_CONFIG.maxVideoDurationSec,
            stripGpsByDefault: Boolean(cfgData.stripGpsByDefault),
            imageExtensions,
            videoExtensions,
            accept: buildAccept(imageExtensions, videoExtensions),
          };
          uploadConfigRef.current = resolvedConfig;
          setUploadConfig(resolvedConfig);
        }
      }

      if (cardsRes?.ok) {
        const cardsData = await cardsRes.json().catch(() => null);
        if (cardsData && isMountedRef.current && !signal?.aborted) {
          const sorted = sortCardsDesc(cardsData.cards || []);
          setCards(sorted);
          setAlbumsLoadErrorKind('');
          const lastFolder = getLastUploadFolder();
          const hasLast =
            lastFolder && sorted.some((card) => card.path === lastFolder);
          setSelectedFolder((prev) => {
            if (prev && sorted.some((card) => card.path === prev)) {
              return prev;
            }
            return hasLast ? lastFolder : sorted[0]?.path || '';
          });
        }
      } else if (isMountedRef.current && !signal?.aborted) {
        setAlbumsLoadErrorKind(cardsRes ? 'server' : 'offline');
      }

      return { unauthorized: false, resolvedConfig };
    },
    [nav],
  );

  const handleRetryAlbums = useCallback(async () => {
    if (retryingAlbums) return;
    retryAbortRef.current?.abort();
    const controller = new AbortController();
    retryAbortRef.current = controller;
    setRetryingAlbums(true);
    setIsOffline(
      typeof navigator !== 'undefined' && navigator.onLine === false,
    );
    try {
      await fetchServerMeta(controller.signal);
    } finally {
      if (retryAbortRef.current === controller) {
        retryAbortRef.current = null;
        if (isMountedRef.current) {
          setRetryingAlbums(false);
        }
      }
    }
  }, [fetchServerMeta, retryingAlbums]);

  useEffect(() => {
    const controller = new AbortController();
    const { dropped: initialDropped, isQuotaError: hasQuotaError } =
      parseShareTargetQuery(location.search);

    const visitKey = `${location.key}:${location.pathname}:${location.search}`;

    const loadAll = async () => {
      try {
        const [sharedFiles, metaResult] = await Promise.all([
          consumeShareTargetForVisit(visitKey),
          fetchServerMeta(controller.signal),
        ]);

        if (
          !isMountedRef.current ||
          controller.signal.aborted ||
          metaResult.unauthorized
        ) {
          return;
        }

        consumedByVisitKey.delete(visitKey);

        if (sharedFiles.length > 0) {
          setHadInitialFiles(true);
          appendFilesWithConfig(sharedFiles, metaResult.resolvedConfig);
        }

        let shouldStripQuery = false;

        if (hasQuotaError) {
          setQuotaErrorNotice(true);
          if (quotaToastShownRef.current !== visitKey) {
            quotaToastShownRef.current = visitKey;
            notify({
              status: 'warning',
              message: tRef.current('shareTarget.quotaError'),
            });
          }
          shouldStripQuery = true;
        } else {
          setQuotaErrorNotice(false);
        }

        if (initialDropped > 0 && !droppedToastShownRef.current) {
          droppedToastShownRef.current = true;
          notify({
            status: 'warning',
            message: tRef.current('shareTarget.droppedFilesWarning', {
              count: initialDropped,
              limit: metaResult.resolvedConfig.maxQueueFiles || MAX_QUEUE_FILES,
            }),
          });
          shouldStripQuery = true;
        }

        if (shouldStripQuery) {
          try {
            window.history.replaceState(null, '', location.pathname);
          } catch {
            // ignore history errors
          }
        }
      } finally {
        if (isMountedRef.current && !controller.signal.aborted) {
          setInitializing(false);
        }
      }
    };

    void loadAll();
    return () => controller.abort();
  }, [
    appendFilesWithConfig,
    fetchServerMeta,
    location.key,
    location.pathname,
    location.search,
  ]);

  useEffect(() => {
    const onOffline = () => {
      setIsOffline(true);
    };
    const onOnline = () => {
      setIsOffline(false);
      if (albumsLoadErrorKindRef.current || cardsRef.current.length === 0) {
        retryAbortRef.current?.abort();
        const controller = new AbortController();
        retryAbortRef.current = controller;
        setRetryingAlbums(true);
        void fetchServerMeta(controller.signal).finally(() => {
          if (retryAbortRef.current === controller) {
            retryAbortRef.current = null;
            if (isMountedRef.current) {
              setRetryingAlbums(false);
            }
          }
        });
      }
    };
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    return () => {
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
    };
  }, [fetchServerMeta]);

  const handleAddFiles = useCallback(
    (files, opts) => {
      const added = appendFilesWithConfig(files, uploadConfigRef.current, opts);
      if (added > 0) {
        setHadInitialFiles(true);
      }
    },
    [appendFilesWithConfig],
  );

  const handleRemoveItem = useCallback(
    (removeId) => {
      const currentItems = uploadItemsRef.current;
      const target = currentItems.find((item) => item.id === removeId);
      if (!target) return;
      revokeTrackedUrl(target.previewUrl);
      revokeTrackedUrl(target.coverPreviewUrl);
      const nextItems = currentItems.filter((item) => item.id !== removeId);
      uploadItemsRef.current = nextItems;
      setUploadItems(nextItems);
    },
    [revokeTrackedUrl],
  );

  const handleRemoveItems = useCallback(
    (removeIds) => {
      if (!Array.isArray(removeIds) || removeIds.length === 0) return;
      const idSet = new Set(removeIds);
      const currentItems = uploadItemsRef.current;
      const nextItems = [];
      for (const item of currentItems) {
        if (idSet.has(item.id)) {
          revokeTrackedUrl(item.previewUrl);
          revokeTrackedUrl(item.coverPreviewUrl);
        } else {
          nextItems.push(item);
        }
      }
      uploadItemsRef.current = nextItems;
      setUploadItems(nextItems);
    },
    [revokeTrackedUrl],
  );

  const handleSetVideoCover = useCallback(
    (itemId, coverFile) => {
      if (!coverFile) return;
      const tr = tRef.current;
      const activeCfg = uploadConfigRef.current;
      if (!isUploadableImage(coverFile, activeCfg.imageExtensions)) {
        notify({
          status: 'warning',
          message: tr('upload.warnCoverMustBeImage', {
            name: sanitizeDisplayName(coverFile.name, 28),
          }),
        });
        return;
      }
      if (!(Number(coverFile?.size) > 0)) {
        notify({
          status: 'warning',
          message: tr('upload.warnCoverEmptyShort', {
            name: sanitizeDisplayName(coverFile.name, 28),
          }),
        });
        return;
      }
      const maxPhotoBytes = activeCfg.maxPhotoMb * 1024 * 1024;
      if (coverFile.size > maxPhotoBytes) {
        notify({
          status: 'warning',
          message: tr('upload.warnCoverTooLarge', {
            max: activeCfg.maxPhotoMb,
          }),
        });
        return;
      }

      const currentItems = uploadItemsRef.current;
      const target = currentItems.find((item) => item.id === itemId);
      if (!target) return;

      const nextCoverUrl = canPreviewInBrowser(coverFile)
        ? createTrackedUrl(coverFile)
        : null;
      revokeTrackedUrl(target.coverPreviewUrl);
      const nextItems = currentItems.map((item) =>
        item.id === itemId
          ? { ...item, coverFile, coverPreviewUrl: nextCoverUrl }
          : item,
      );
      uploadItemsRef.current = nextItems;
      setUploadItems(nextItems);
    },
    [createTrackedUrl, revokeTrackedUrl],
  );

  const handleClearVideoCover = useCallback(
    (itemId) => {
      const currentItems = uploadItemsRef.current;
      const target = currentItems.find((item) => item.id === itemId);
      if (!target) return;
      revokeTrackedUrl(target.coverPreviewUrl);
      const nextItems = currentItems.map((item) =>
        item.id === itemId
          ? { ...item, coverFile: null, coverPreviewUrl: null }
          : item,
      );
      uploadItemsRef.current = nextItems;
      setUploadItems(nextItems);
    },
    [revokeTrackedUrl],
  );

  const handleVideoMeta = useCallback((itemId, metaOrDuration) => {
    const patch =
      typeof metaOrDuration === 'object' && metaOrDuration !== null
        ? {
            durationSec:
              Number.isFinite(metaOrDuration.durationSec) &&
              metaOrDuration.durationSec > 0
                ? metaOrDuration.durationSec
                : null,
            videoWidth: Number(metaOrDuration.videoWidth) || 0,
            videoHeight: Number(metaOrDuration.videoHeight) || 0,
            thumbDataUrl: metaOrDuration.thumbDataUrl || null,
            metaProbed: true,
          }
        : {
            durationSec:
              Number.isFinite(metaOrDuration) && metaOrDuration > 0
                ? metaOrDuration
                : null,
            metaProbed: true,
          };

    setUploadItems((prev) => {
      let changed = false;
      const next = prev.map((item) => {
        if (item.id !== itemId) return item;
        changed = true;
        return {
          ...item,
          durationSec: patch.durationSec ?? item.durationSec,
          videoWidth: patch.videoWidth ?? item.videoWidth ?? 0,
          videoHeight: patch.videoHeight ?? item.videoHeight ?? 0,
          thumbDataUrl: patch.thumbDataUrl ?? item.thumbDataUrl ?? null,
          metaProbed: true,
        };
      });
      if (changed) {
        uploadItemsRef.current = next;
      }
      return changed ? next : prev;
    });
  }, []);

  const handleClear = useCallback(() => {
    revokeAllTrackedUrls();
    uploadItemsRef.current = [];
    setUploadItems([]);
  }, [revokeAllTrackedUrls]);

  const removeSucceededFromQueue = useCallback(
    (succeededIds) => {
      if (!succeededIds || succeededIds.size === 0) return;
      const currentItems = uploadItemsRef.current;
      const nextItems = [];
      for (const item of currentItems) {
        if (succeededIds.has(item.id)) {
          revokeTrackedUrl(item.previewUrl);
          revokeTrackedUrl(item.coverPreviewUrl);
        } else {
          nextItems.push(item);
        }
      }
      uploadItemsRef.current = nextItems;
      if (isMountedRef.current) {
        setUploadItems(nextItems);
      }
    },
    [revokeTrackedUrl],
  );

  const handleUpload = useCallback(
    async (readyItems, opts) => {
      const targetItems = Array.isArray(readyItems)
        ? readyItems
        : uploadItemsRef.current;
      if (!targetItems || targetItems.length === 0) return;
      const cleanFolder = String(selectedFolder || '').replace(
        /^\/+|\/+$/g,
        '',
      );
      if (!cleanFolder) {
        notify({
          status: 'warning',
          message: tRef.current('shareTarget.selectAlbumWarning'),
        });
        return;
      }

      setLastUploadFolder(cleanFolder);
      const result = await startUpload({
        folderPath: cleanFolder,
        items: targetItems,
        config: uploadConfigRef.current,
        notifyFamily: opts?.notifyFamily ?? true,
        stripGps: opts?.stripGps,
        onItemSuccess: removeSucceededFromQueue,
      });

      if (
        isMountedRef.current &&
        result?.started &&
        !result.aborted &&
        !result.unauthorized &&
        result.failedCount === 0 &&
        result.uploadedCount > 0
      ) {
        clearConsumedShareTargetCache();
        nav(`/${cleanFolder}`, { replace: true });
      }
    },
    [selectedFolder, startUpload, removeSucceededFromQueue, nav],
  );

  const selectedCard = useMemo(
    () => cards.find((card) => card.path === selectedFolder) || null,
    [cards, selectedFolder],
  );

  const selectedSubtitle = selectedCard
    ? selectedCard.year
      ? t('shareTarget.subtitleSelected', {
          title: selectedCard.title || selectedCard.category,
          year: selectedCard.year,
        })
      : t('shareTarget.subtitleSelectedNoYear', {
          title: selectedCard.title || selectedCard.category,
        })
    : t('shareTarget.subtitlePick');

  const showLoadNotice =
    !initializing && (isOffline || Boolean(albumsLoadErrorKind));
  const isActuallyOffline = isOffline || albumsLoadErrorKind === 'offline';

  return (
    <main className={styles.page}>
      <div className={styles.panel}>
        <div className={styles.topRow}>
          <Link
            to="/"
            className={styles.backLink}
            onClick={(e) => {
              if (!confirmLeave()) {
                e.preventDefault();
              }
            }}
          >
            <ArrowLeft className={styles.iconXs} aria-hidden="true" />
            <span>{t('common.albums')}</span>
          </Link>
        </div>

        <header className={styles.header}>
          <h1 className={styles.title}>{t('shareTarget.title')}</h1>
          <p className={styles.subtitle}>{selectedSubtitle}</p>
        </header>

        {showLoadNotice && (
          <div className={styles.noticeBar} role="status">
            <span className={styles.noticeText}>
              <WifiOff className={styles.iconXs} aria-hidden="true" />
              <span>
                {isActuallyOffline
                  ? t('shareTarget.offlineNotice')
                  : t('galleryEdit.loadAlbumsError')}
              </span>
            </span>
            <button
              type="button"
              className={styles.retryBtn}
              onClick={handleRetryAlbums}
              disabled={retryingAlbums}
            >
              <RefreshCw className={styles.iconXs} aria-hidden="true" />
              <span>
                {retryingAlbums
                  ? t('common.refreshing')
                  : t('shareTarget.retryLoad')}
              </span>
            </button>
          </div>
        )}

        {initializing ? (
          <div className={styles.emptyCard}>
            <p className={styles.emptyText}>{t('shareTarget.preparing')}</p>
          </div>
        ) : !hadInitialFiles && uploadItems.length === 0 ? (
          <div className={styles.emptyCard}>
            <div className={styles.emptyIconWrap} aria-hidden="true">
              <Share2 className={styles.emptyIcon} />
            </div>
            <h2 className={styles.emptyTitle}>{t('shareTarget.emptyTitle')}</h2>
            <p
              className={styles.emptyText}
              role={quotaErrorNotice ? 'alert' : undefined}
            >
              {quotaErrorNotice
                ? t('shareTarget.quotaError')
                : t('shareTarget.emptyText')}
            </p>
            <Link to="/" className={styles.primaryLink}>
              {t('common.backToGallery')}
            </Link>
          </div>
        ) : (
          <>
            <div className={styles.albumPicker}>
              <label className={styles.albumLabel} htmlFor="share-album-select">
                <FolderOpen className={styles.iconXs} aria-hidden="true" />
                <span>{t('common.album')}</span>
              </label>

              {cards.length > 0 ? (
                <select
                  id="share-album-select"
                  className={styles.albumSelect}
                  value={selectedFolder}
                  onChange={(e) => setSelectedFolder(e.target.value)}
                  disabled={isUploading}
                >
                  {cards.map((card) => (
                    <option key={card.id || card.path} value={card.path}>
                      {card.title || card.category}
                      {card.year ? ` (${card.year})` : ''}
                    </option>
                  ))}
                </select>
              ) : !albumsLoadErrorKind && !isOffline ? (
                <div className={styles.noAlbumsBox}>
                  <span>{t('shareTarget.noAlbums')}</span>
                  <Link
                    to="/edit"
                    className={styles.inlineLink}
                    onClick={(e) => {
                      if (!confirmLeave()) {
                        e.preventDefault();
                      }
                    }}
                  >
                    {t('shareTarget.createAlbum')}
                  </Link>
                </div>
              ) : null}
            </div>

            <UploadPanel
              folderPath={selectedFolder}
              items={uploadItems}
              config={uploadConfig}
              uploading={isUploading}
              disabled={isUploading || !selectedFolder}
              onAddFiles={handleAddFiles}
              onRemoveItem={handleRemoveItem}
              onRemoveItems={handleRemoveItems}
              onSetVideoCover={handleSetVideoCover}
              onClearVideoCover={handleClearVideoCover}
              onVideoMeta={handleVideoMeta}
              onUpload={handleUpload}
              onClearAll={handleClear}
            />
          </>
        )}
      </div>
    </main>
  );
}
