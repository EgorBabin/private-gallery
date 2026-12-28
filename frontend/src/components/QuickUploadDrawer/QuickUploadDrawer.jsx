import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import UploadPanel from '@/components/UploadPanel/UploadPanel';
import { useDialogA11y } from '@/components/useDialogA11y';
import { useUpload } from '@/context/UploadContext';
import { useI18n } from '@/i18n';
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
import styles from './QuickUploadDrawer.module.css';

const UPLOAD_CONFIG_API = '/api/gallery/upload-config';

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
  maxVideoDurationSec: 3600,
  imageExtensions: IMAGE_UPLOAD_EXTENSIONS,
  videoExtensions: VIDEO_UPLOAD_EXTENSIONS,
  accept: MEDIA_UPLOAD_ACCEPT,
};

let drawerItemSeq = 0;
function nextItemId() {
  drawerItemSeq += 1;
  return `q-${Date.now()}-${drawerItemSeq}`;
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

export default function QuickUploadDrawer({
  open,
  folderPath,
  albumTitle,
  initialFiles = null,
  onConsumeInitialFiles,
  onClose,
}) {
  const { t } = useI18n();
  const { isUploading, startUpload } = useUpload();

  const [uploadConfig, setUploadConfig] = useState(DEFAULT_UPLOAD_CONFIG);
  const [configSettled, setConfigSettled] = useState(false);
  const [uploadItems, setUploadItems] = useState([]);

  const drawerRef = useRef(null);
  const uploadItemsRef = useRef(uploadItems);
  uploadItemsRef.current = uploadItems;
  const uploadConfigRef = useRef(uploadConfig);
  uploadConfigRef.current = uploadConfig;
  const openRef = useRef(open);
  openRef.current = open;
  const folderPathRef = useRef(folderPath);
  folderPathRef.current = folderPath;
  const isUploadingRef = useRef(isUploading);
  isUploadingRef.current = isUploading;
  const prevFolderPathRef = useRef(folderPath);
  const objectUrlsRef = useRef(new Set());
  const isMountedRef = useRef(true);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onConsumeInitialFilesRef = useRef(onConsumeInitialFiles);
  onConsumeInitialFilesRef.current = onConsumeInitialFiles;
  const tRef = useRef(t);
  tRef.current = t;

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

  const requestClose = useCallback(() => {
    if (
      uploadItemsRef.current.length > 0 &&
      !isUploadingRef.current &&
      !window.confirm(tRef.current('common.unsavedConfirm'))
    ) {
      return;
    }
    onCloseRef.current?.();
  }, []);

  useDialogA11y({
    open,
    containerRef: drawerRef,
    onClose: requestClose,
  });

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      revokeAllTrackedUrls();
    };
  }, [revokeAllTrackedUrls]);

  // Сбрасываем локальную очередь превью при закрытии ИЛИ смене альбома (даже когда открыт)
  useEffect(() => {
    const folderChanged = prevFolderPathRef.current !== folderPath;
    prevFolderPathRef.current = folderPath;
    if (!open || folderChanged) {
      revokeAllTrackedUrls();
      uploadItemsRef.current = [];
      setUploadItems([]);
    }
  }, [open, folderPath, revokeAllTrackedUrls]);

  // Загружаем актуальные лимиты сервера при открытии панели
  useEffect(() => {
    if (!open) {
      setConfigSettled(false);
      return undefined;
    }
    setConfigSettled(false);
    const controller = new AbortController();

    fetch(UPLOAD_CONFIG_API, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!data || !isMountedRef.current || controller.signal.aborted) return;
        const imageExtensions =
          Array.isArray(data.imageExtensions) && data.imageExtensions.length > 0
            ? data.imageExtensions
            : IMAGE_UPLOAD_EXTENSIONS;
        const videoExtensions =
          Array.isArray(data.videoExtensions) && data.videoExtensions.length > 0
            ? data.videoExtensions
            : VIDEO_UPLOAD_EXTENSIONS;

        const nextCfg = {
          maxPhotoMb:
            Number(data.maxPhotoMb) > 0
              ? Number(data.maxPhotoMb)
              : DEFAULT_UPLOAD_CONFIG.maxPhotoMb,
          maxVideoMb:
            Number(data.maxVideoMb) > 0
              ? Number(data.maxVideoMb)
              : DEFAULT_UPLOAD_CONFIG.maxVideoMb,
          chunkUploadThresholdMb:
            Number(data.chunkUploadThresholdMb) > 0
              ? Number(data.chunkUploadThresholdMb)
              : DEFAULT_UPLOAD_CONFIG.chunkUploadThresholdMb,
          chunkSizeMb:
            Number(data.chunkSizeMb) > 0
              ? Number(data.chunkSizeMb)
              : DEFAULT_UPLOAD_CONFIG.chunkSizeMb,
          largeChunkSizeMb:
            Number(data.largeChunkSizeMb) > 0
              ? Number(data.largeChunkSizeMb)
              : DEFAULT_UPLOAD_CONFIG.largeChunkSizeMb,
          multipartEnabled: data.multipartEnabled !== false,
          maxFiles:
            Number(data.maxFiles) > 0
              ? Number(data.maxFiles)
              : DEFAULT_UPLOAD_CONFIG.maxFiles,
          maxVideoDurationSec:
            Number(data.maxVideoDurationSec) > 0
              ? Number(data.maxVideoDurationSec)
              : DEFAULT_UPLOAD_CONFIG.maxVideoDurationSec,
          imageExtensions,
          videoExtensions,
          accept: buildAccept(imageExtensions, videoExtensions),
        };
        uploadConfigRef.current = nextCfg;
        setUploadConfig(nextCfg);
      })
      .catch(() => {
        // остаёмся на значениях по умолчанию
      })
      .finally(() => {
        if (isMountedRef.current && !controller.signal.aborted) {
          setConfigSettled(true);
        }
      });

    return () => controller.abort();
  }, [open]);

  const handleAddFiles = useCallback(
    (selectedFiles, { skippedDirectories = 0 } = {}) => {
      const files = Array.isArray(selectedFiles) ? selectedFiles : [];
      if (files.length === 0 && skippedDirectories === 0) {
        return;
      }

      const activeCfg = uploadConfigRef.current;
      const tr = tRef.current;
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
      const remaining = Math.max(0, activeCfg.maxFiles - currentItems.length);
      let accepted = validCandidates;
      if (validCandidates.length > remaining) {
        accepted = validCandidates.slice(0, remaining);
        warnings.push(tr('upload.warnMaxFiles', { max: activeCfg.maxFiles }));
      }

      if (accepted.length > 0) {
        const nextAdded = accepted.map(({ file, kind }) => ({
          id: nextItemId(),
          file,
          kind,
          // Превью фото строится асинхронно в 320px внутри UploadPanel (защита от OOM)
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
    },
    [],
  );

  // Подхватываем файлы, перетащенные на страницу альбома, после загрузки серверных лимитов
  useEffect(() => {
    if (
      !open ||
      !configSettled ||
      !Array.isArray(initialFiles) ||
      initialFiles.length === 0
    ) {
      return;
    }
    handleAddFiles(initialFiles);
    onConsumeInitialFilesRef.current?.();
  }, [open, configSettled, initialFiles, handleAddFiles]);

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
      const activeCfg = uploadConfigRef.current;
      const tr = tRef.current;
      const safeCoverName = sanitizeDisplayName(
        coverFile.name || tr('common.file'),
        28,
      );
      if (!isUploadableImage(coverFile, activeCfg.imageExtensions)) {
        notify({
          status: 'warning',
          message: tr('upload.warnCoverMustBeImage', { name: safeCoverName }),
        });
        return;
      }
      if (!(Number(coverFile?.size) > 0)) {
        notify({
          status: 'warning',
          message: tr('upload.warnCoverEmptyShort', { name: safeCoverName }),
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
    async (itemsOverride, opts) => {
      const targetItems = Array.isArray(itemsOverride)
        ? itemsOverride
        : uploadItemsRef.current;
      if (!targetItems || targetItems.length === 0) return;

      const folderSnapshot = folderPath;
      const result = await startUpload({
        folderPath: folderSnapshot,
        items: targetItems,
        config: uploadConfigRef.current,
        notifyFamily: opts?.notifyFamily ?? true,
        legacyVideoFlag: false,
        onItemSuccess: removeSucceededFromQueue,
      });

      if (
        isMountedRef.current &&
        openRef.current &&
        folderPathRef.current === folderSnapshot &&
        result?.started &&
        !result.aborted &&
        !result.unauthorized &&
        result.failedCount === 0 &&
        result.uploadedCount > 0
      ) {
        onCloseRef.current?.();
      }
    },
    [folderPath, startUpload, removeSucceededFromQueue],
  );

  if (!open || typeof document === 'undefined') {
    return null;
  }

  return createPortal(
    <div
      className={styles.backdrop}
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      <aside
        ref={drawerRef}
        className={styles.drawer}
        role="dialog"
        aria-modal="true"
        aria-labelledby="quick-upload-title"
        tabIndex={-1}
      >
        <div className={styles.header}>
          <div className={styles.headerText}>
            <h2 id="quick-upload-title" className={styles.title}>
              {t('galleryView.quickUploadTitle', {
                title: albumTitle || folderPath,
              })}
            </h2>
            <p className={styles.subtitle}>
              {t('galleryView.quickUploadSubtitle')}
            </p>
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            onClick={requestClose}
            aria-label={t('galleryView.quickUploadCloseAria')}
          >
            <X className={styles.closeIcon} aria-hidden="true" />
          </button>
        </div>

        <div className={styles.body}>
          <UploadPanel
            folderPath={folderPath}
            items={uploadItems}
            config={uploadConfig}
            uploading={isUploading}
            disabled={isUploading}
            onAddFiles={handleAddFiles}
            onRemoveItem={handleRemoveItem}
            onRemoveItems={handleRemoveItems}
            onSetVideoCover={handleSetVideoCover}
            onClearVideoCover={handleClearVideoCover}
            onVideoMeta={handleVideoMeta}
            onUpload={handleUpload}
            onClearAll={handleClear}
          />
        </div>
      </aside>
    </div>,
    document.body,
  );
}
