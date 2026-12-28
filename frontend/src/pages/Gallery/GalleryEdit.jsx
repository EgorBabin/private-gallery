import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { DragDropProvider } from '@dnd-kit/react';
import { useSortable } from '@dnd-kit/react/sortable';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  ArrowLeft,
  CalendarArrowUp,
  Check,
  CheckSquare,
  Clock3,
  CornerLeftUp,
  CornerRightDown,
  ExternalLink,
  GripVertical,
  Image as ImageIcon,
  Link2,
  Play,
  Star,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { sileo } from 'sileo';
import UploadPanel from '@/components/UploadPanel/UploadPanel';
import { useUpload } from '@/context/UploadContext';
import { useCsrfFetch } from '@/hooks/useCsrfFetch';
import {
  invalidateSessionCache,
  useCheckSession,
} from '@/hooks/useCheckSession';
import { useTitle } from '@/hooks/useTitle';
import { confirmLeave, useUnsavedGuard } from '@/hooks/useUnsavedGuard';
import { formatNumber, useI18n } from '@/i18n';
import { parseApiResponse } from '@/utils/apiResponse';
import { formatShortDate } from '@/utils/formatTime';
import {
  invalidateAllGalleryCaches,
  invalidateGalleryFolderCache,
} from '@/utils/galleryCache';
import {
  IMAGE_UPLOAD_EXTENSIONS,
  MEDIA_UPLOAD_ACCEPT,
  VIDEO_UPLOAD_EXTENSIONS,
  canPreviewInBrowser,
  getMediaKind,
  isUploadableImage,
  sanitizeDisplayName,
  sanitizeDisplayText,
} from '@/utils/imageFormats';
import { notify, notifyError, notifyLoading } from '@/utils/notifications';
import {
  clearAllOfflineCaches,
  evictOfflinePreviewKey,
  extractPreviewEtag,
} from '@/utils/offlinePreviewCache';
import { slugifyAlbumCategory } from '@/utils/transliterate';
import styles from './GalleryEdit.module.css';

const CARDS_API = '/api/gallery/cards-admin';
const PREVIEWS_API = '/api/gallery/previews';
const UPLOAD_CONFIG_API = '/api/gallery/upload-config';
const REORDER_API = '/api/gallery/reorder';
const REORDER_STATUS_API = '/api/gallery/reorder-status';
const SORT_BY_DATE_API = '/api/gallery/sort-by-date';
const SET_COVER_API = '/api/gallery/set-cover';
const MEDIA_SOFT_DELETE_API = '/api/gallery/media-soft-delete';
const BATCH_SOFT_DELETE_API = '/api/gallery/batch-soft-delete';
const PENDING_DELETIONS_API = '/api/gallery/pending-deletions';

const CATEGORY_RE = /^[A-Za-z]+$/;
const CARD_PATH_RE = /^\d{1,4}\/[A-Za-z]+$/;
const MIN_ALBUM_YEAR = 1900;
const MAX_ALBUM_YEAR = 2100;
const MAX_BATCH_SOFT_DELETE_KEYS = 50;
const REORDER_POLL_DELAY_MS = 2000;
const REORDER_POLL_ATTEMPTS = 180;
const SOFT_DELETE_SYNC_DELAYS_MS = [2500, 6000];
const UNDO_RESTORE_RETRY_DELAYS_MS = [400, 800, 1400, 2200];

const REORDER_STAGE_KEYS = {
  queued: 'galleryEdit.reorderStage.queued',
  starting: 'galleryEdit.reorderStage.starting',
  processing: 'galleryEdit.reorderStage.processing',
  'staging-temp': 'galleryEdit.reorderStage.stagingTemp',
  'writing-targets': 'galleryEdit.reorderStage.writingTargets',
  retrying: 'galleryEdit.reorderStage.retrying',
  completed: 'galleryEdit.reorderStage.completed',
  done: 'galleryEdit.reorderStage.completed',
  failed: 'galleryEdit.reorderStage.failed',
  error: 'galleryEdit.reorderStage.error',
};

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

let uploadItemSeq = 0;
function nextUploadItemId() {
  uploadItemSeq += 1;
  return `u-${Date.now()}-${uploadItemSeq}`;
}

function buildAcceptFromConfig(imageExtensions, videoExtensions) {
  const img = Array.isArray(imageExtensions)
    ? imageExtensions
    : IMAGE_UPLOAD_EXTENSIONS;
  const vid = Array.isArray(videoExtensions)
    ? videoExtensions
    : VIDEO_UPLOAD_EXTENSIONS;
  return ['image/*', 'video/*', ...img, ...vid].join(',');
}

function sanitizeJobErrorMessage(rawError, t) {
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

function validationError(message) {
  const err = new Error(message);
  err.status = 'warning';
  return err;
}

function isEditRoot(pathname) {
  return pathname === '/edit' || pathname === '/edit/';
}

function normalizeCategory(value) {
  return String(value || '')
    .trim()
    .replace(/[^a-zA-Z]/g, '')
    .toLowerCase();
}

function normalizeAlbumPath(value) {
  return String(value || '')
    .trim()
    .replace(/^\/+|\/+$/g, '');
}

function isValidAlbumYear(yearStr) {
  if (!/^\d{4}$/.test(yearStr)) return false;
  const num = Number(yearStr);
  return num >= MIN_ALBUM_YEAR && num <= MAX_ALBUM_YEAR;
}

function sortKeysByMediaOrder(keys) {
  return keys.slice().sort((a, b) => {
    const ai = parseSortableIndexFromKey(a);
    const bi = parseSortableIndexFromKey(b);
    if (ai !== bi) return ai - bi;
    return String(a).localeCompare(String(b));
  });
}

function normalizePreviewKeyFull(value) {
  const clean = String(value || '')
    .trim()
    .replace(/^\/+/, '');
  if (!clean) return '';
  return clean.startsWith('preview/') ? clean : `preview/${clean}`;
}

function toEditForm(card) {
  return {
    year: String(card.year ?? ''),
    category: String(card.category ?? ''),
    title: String(card.title ?? ''),
    sortOrder: String(card.sortOrder ?? 0),
  };
}

function stripExt(value) {
  const input = String(value || '');
  return input.replace(/\.[^.]+$/, '');
}

function chunkArray(list, chunkSize) {
  if (!Array.isArray(list) || list.length === 0) return [];
  const size = Math.max(1, Math.floor(chunkSize));
  const out = [];
  for (let i = 0; i < list.length; i += size) {
    out.push(list.slice(i, i + size));
  }
  return out;
}

function extractCanonicalMediaBase(previewKey) {
  const baseWithExt =
    String(previewKey || '')
      .split('/')
      .pop() || '';
  return stripExt(baseWithExt).replace(
    /^delete_(.+)__(?:deleteAt|deleteCreated)_\d{8}$/,
    '$1',
  );
}

function parseSortableIndexFromKey(key) {
  const baseWithExt =
    String(key || '')
      .split('/')
      .pop() || '';
  const baseNoExt = stripExt(baseWithExt)
    .replace(/^delete_(.+)__(?:deleteAt|deleteCreated)_\d{8}$/, '$1')
    .replace(/^video_/, '');
  const match = baseNoExt.match(/(\d+)$/);
  if (!match) {
    return Number.MAX_SAFE_INTEGER;
  }
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : Number.MAX_SAFE_INTEGER;
}

function sortByMediaKeyOrder(list) {
  return list.slice().sort((a, b) => {
    const ai = parseSortableIndexFromKey(a?.key || '');
    const bi = parseSortableIndexFromKey(b?.key || '');
    if (ai !== bi) return ai - bi;
    return String(a?.key || '').localeCompare(String(b?.key || ''));
  });
}

function moveArrayItem(items, fromIndex, toIndex) {
  if (
    !Array.isArray(items) ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= items.length ||
    toIndex >= items.length
  ) {
    return items;
  }

  const copy = items.slice();
  const [moved] = copy.splice(fromIndex, 1);
  copy.splice(toIndex, 0, moved);
  return copy;
}

function arraysEqual(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function sleep(ms, signal) {
  if (signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let done = false;
    const onAbort = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function formatUtcDateToken(isoOrDate) {
  const d = isoOrDate ? new Date(isoOrDate) : new Date();
  const safe = Number.isFinite(d.getTime()) ? d : new Date();
  const y = String(safe.getUTCFullYear()).padStart(4, '0');
  const m = String(safe.getUTCMonth() + 1).padStart(2, '0');
  const day = String(safe.getUTCDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

function buildSoftDeletedPreviewKey(
  previewKey,
  { queuedAt = null, targetKey = null } = {},
) {
  if (typeof targetKey === 'string' && targetKey.trim()) {
    return targetKey.trim();
  }
  const key = String(previewKey || '');
  const slashIdx = key.lastIndexOf('/');
  const dir = slashIdx >= 0 ? key.slice(0, slashIdx + 1) : '';
  const filename = slashIdx >= 0 ? key.slice(slashIdx + 1) : key;
  const dotIdx = filename.lastIndexOf('.');
  const base = dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
  const ext = dotIdx > 0 ? filename.slice(dotIdx) : '';
  if (/^delete_.+__(?:deleteCreated|deleteAt)_\d{8}$/.test(base)) {
    return key;
  }
  return `${dir}delete_${base}__deleteCreated_${formatUtcDateToken(queuedAt)}${ext}`;
}

function unwrapSoftDeletedPreviewKey(previewKey) {
  const key = String(previewKey || '');
  const slashIdx = key.lastIndexOf('/');
  const dir = slashIdx >= 0 ? key.slice(0, slashIdx + 1) : '';
  const filename = slashIdx >= 0 ? key.slice(slashIdx + 1) : key;
  const dotIdx = filename.lastIndexOf('.');
  const base = dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
  const ext = dotIdx > 0 ? filename.slice(dotIdx) : '';
  const match = base.match(/^delete_(.+)__(?:deleteAt|deleteCreated)_\d{8}$/);
  if (!match) {
    return key;
  }
  return `${dir}${match[1]}${ext}`;
}

function formatDeleteDaysLeft(daysLeft, t) {
  const parsed = Number(daysLeft);
  const days = Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 30;
  const formatted = t('galleryEdit.daysLeftShort', { count: days });
  if (formatted && formatted !== 'galleryEdit.daysLeftShort') {
    return formatted;
  }
  return `${days}d`;
}

function formatDeleteDueDate(value, lang, t) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) {
    return t('common.unknown');
  }
  return formatShortDate(date, lang);
}

function formatMediaCardItemContext(item, index, t) {
  const pos = index + 1;
  const kind = item?.isVideo ? t('common.video') : t('common.photo');
  const safeName = item?.name ? sanitizeDisplayName(item.name, 48) : '';
  return safeName ? `${kind} #${pos} (${safeName})` : `${kind} #${pos}`;
}

const SelectablePreviewCard = memo(function SelectablePreviewCard({
  item,
  index,
  disabled,
  selected = false,
  onToggleSelect,
}) {
  const { t } = useI18n();
  const optimisticPending = Boolean(item?.optimisticPending);
  const interactive = !disabled && !optimisticPending;

  const handleCardClick = () => {
    if (interactive) {
      onToggleSelect?.(item.key);
    }
  };

  const handleCardKeyDown = (event) => {
    if (interactive && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      onToggleSelect?.(item.key);
    }
  };

  return (
    <div
      role="checkbox"
      aria-checked={selected}
      aria-label={`${item.isVideo ? t('common.video') : t('common.photo')} ${index + 1}`}
      tabIndex={interactive ? 0 : -1}
      onClick={handleCardClick}
      onKeyDown={handleCardKeyDown}
      className={[
        styles.reorderCard,
        !interactive ? styles.reorderCardDisabled : '',
        styles.reorderCardSelectable,
        selected ? styles.reorderCardSelected : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <div
        className={`${styles.selectBadge} ${selected ? styles.selectBadgeChecked : ''}`}
        aria-hidden="true"
      >
        {selected && <Check size={14} />}
      </div>

      <img
        src={item.url}
        loading="lazy"
        decoding="async"
        alt={item.name || item.key || `photo-${index + 1}`}
        className={styles.reorderImage}
      />

      {item.isVideo && (
        <div className={styles.reorderVideoBadge} aria-hidden="true">
          <Play size={13} />
        </div>
      )}
    </div>
  );
});

const PendingDeletePreviewCard = memo(function PendingDeletePreviewCard({
  item,
  index,
  disabled,
  onRestore,
  actionBusy,
}) {
  const { t } = useI18n();
  const optimisticPending = Boolean(item?.optimisticPending);
  const itemContext = formatMediaCardItemContext(item, index, t);

  return (
    <div
      className={[
        styles.reorderCard,
        disabled || optimisticPending ? styles.reorderCardDisabled : '',
        styles.reorderCardPendingDelete,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <div className={styles.reorderDeleteBadge} aria-hidden="true">
        <Clock3 size={13} />
        <span>{formatDeleteDaysLeft(item.deleteDaysLeft, t)}</span>
      </div>

      <button
        type="button"
        className={`${styles.reorderActionButton} ${styles.reorderActionRestore}`}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onRestore?.(item);
        }}
        disabled={disabled || actionBusy || optimisticPending}
        aria-label={`${t('galleryEdit.restoreFromTrashAria')}: ${itemContext}`}
        title={t('galleryEdit.restoreFromTrashAria')}
      >
        <Undo2 size={15} />
      </button>

      <img
        src={item.url}
        loading="lazy"
        decoding="async"
        alt={item.name || item.key || `photo-${index + 1}`}
        className={`${styles.reorderImage} ${styles.reorderImagePendingDelete}`}
      />

      {item.isVideo && (
        <div className={styles.reorderVideoBadge} aria-hidden="true">
          <Play size={13} />
        </div>
      )}
    </div>
  );
});

const SortablePreviewCard = memo(function SortablePreviewCard({
  item,
  index,
  disabled,
  group = 'gallery-edit-order',
  isCover = false,
  coverBusy = false,
  onSetCover,
  onDelete,
  actionBusy,
}) {
  const { t } = useI18n();
  const optimisticPending = Boolean(item?.optimisticPending);
  const itemContext = formatMediaCardItemContext(item, index, t);
  const { ref, isDragSource } = useSortable({
    id: item.key,
    index,
    group,
    disabled: disabled || optimisticPending,
  });

  return (
    <div
      ref={ref}
      className={[
        styles.reorderCard,
        isDragSource ? styles.reorderCardDragging : '',
        disabled || optimisticPending ? styles.reorderCardDisabled : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <div className={styles.reorderHandle} aria-hidden="true">
        <GripVertical size={14} />
        <span>{index + 1}</span>
      </div>

      <button
        type="button"
        className={`${styles.reorderActionButton} ${styles.reorderActionDelete}`}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onDelete?.(item);
        }}
        disabled={disabled || actionBusy || optimisticPending}
        aria-label={`${t('galleryEdit.moveToTrashAria')}: ${itemContext}`}
        title={t('galleryEdit.moveToTrashAria')}
      >
        <Trash2 size={15} />
      </button>

      <button
        type="button"
        className={`${styles.coverStarButton} ${isCover ? styles.coverStarButtonActive : ''}`}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onSetCover?.(item);
        }}
        disabled={disabled || actionBusy || coverBusy || optimisticPending}
        aria-label={`${
          isCover
            ? t('galleryEdit.currentCoverAria')
            : t('galleryEdit.setCoverAria')
        }: ${itemContext}`}
        title={
          isCover
            ? t('galleryEdit.currentCoverTitle')
            : t('galleryEdit.setCoverTitle')
        }
      >
        <Star size={14} fill={isCover ? 'currentColor' : 'none'} />
      </button>

      <img
        src={item.url}
        loading="lazy"
        decoding="async"
        alt={item.name || item.key || `photo-${index + 1}`}
        className={styles.reorderImage}
      />

      {item.isVideo && (
        <div className={styles.reorderVideoBadge} aria-hidden="true">
          <Play size={13} />
        </div>
      )}
    </div>
  );
});

function RootPendingDeleteCard({ item, onOpenFolder }) {
  const { lang, t } = useI18n();
  return (
    <div className={styles.rootPendingCard}>
      <div className={styles.rootPendingMediaWrap}>
        <img
          src={item.url}
          loading="lazy"
          decoding="async"
          alt={item.name || item.key || 'delete-pending'}
          className={styles.rootPendingImage}
        />
        {item.isVideo && (
          <div className={styles.reorderVideoBadge} aria-hidden="true">
            <Play size={13} />
          </div>
        )}
      </div>
      <div className={styles.rootPendingMeta}>
        <p>
          {t('galleryEdit.trashCardAlbum')} <strong>{item.folderPath}</strong>
        </p>
        <p>
          {t('galleryEdit.trashCardDeletesAt')}{' '}
          <strong>{formatDeleteDueDate(item.deleteDueAt, lang, t)}</strong>
        </p>
        <p>
          {t('galleryEdit.trashCardDaysLeft')}{' '}
          <strong>{formatDeleteDaysLeft(item.deleteDaysLeft, t)}</strong>
        </p>
      </div>
      <button
        type="button"
        onClick={() => onOpenFolder(item.folderPath)}
        className={styles.secondaryBtn}
      >
        {t('galleryEdit.goToAlbum')}
      </button>
    </div>
  );
}

export default function GalleryEdit() {
  const { lang, t, tp } = useI18n();
  const location = useLocation();
  const nav = useNavigate();
  const csrfFetch = useCsrfFetch();
  const {
    isUploading: globalUploading,
    activeFolderPath,
    startUpload,
    subscribeFolderUpdates,
  } = useUpload();

  const { authenticated, loading: sessionLoading } = useCheckSession();

  useEffect(() => {
    if (!sessionLoading && !authenticated) {
      nav('/login', { replace: true });
    }
  }, [sessionLoading, authenticated, nav]);

  const rootMode = isEditRoot(location.pathname);
  const targetPathFromUrl = location.pathname
    .replace(/^\/edit\//, '')
    .replace(/^\/+|\/+$/g, '');

  const [cards, setCards] = useState([]);
  const [cardsLoading, setCardsLoading] = useState(true);
  const [busyCardId, setBusyCardId] = useState(null);
  const [movingCards, setMovingCards] = useState(false);
  const [confirmDeleteCardId, setConfirmDeleteCardId] = useState(null);

  const [createForm, setCreateForm] = useState({
    year: String(new Date().getFullYear()),
    category: '',
    title: '',
    sortOrder: '',
  });
  const [createSlugManual, setCreateSlugManual] = useState(false);
  const [createUrlOpen, setCreateUrlOpen] = useState(false);

  const [editForms, setEditForms] = useState({});
  const [openUrlCardIds, setOpenUrlCardIds] = useState(() => new Set());

  const [uploadConfig, setUploadConfig] = useState(DEFAULT_UPLOAD_CONFIG);
  const [uploadItems, setUploadItems] = useState([]);

  const [galleryItems, setGalleryItems] = useState([]);
  const [galleryPendingDeleteItems, setGalleryPendingDeleteItems] = useState(
    [],
  );
  const [rootPendingDeleteItems, setRootPendingDeleteItems] = useState([]);
  const [rootPendingDeleteLoading, setRootPendingDeleteLoading] =
    useState(false);
  const [galleryLoading, setGalleryLoading] = useState(false);
  const [savingReorder, setSavingReorder] = useState(false);
  const [sortingByDate, setSortingByDate] = useState(false);
  const [settingCoverKey, setSettingCoverKey] = useState('');
  const [mediaActionBusyKey, setMediaActionBusyKey] = useState('');
  const [batchBusy, setBatchBusy] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState(() => new Set());
  const [reorderBaseOrder, setReorderBaseOrder] = useState([]);

  const reorderLastToastStageRef = useRef('');
  const reorderPollAbortRef = useRef(null);
  const softDeleteRefreshTimersRef = useRef(new Set());
  const objectUrlsRef = useRef(new Set());
  const uploadItemsRef = useRef(uploadItems);
  uploadItemsRef.current = uploadItems;
  const cardsRef = useRef(cards);
  cardsRef.current = cards;
  const galleryItemsRef = useRef(galleryItems);
  galleryItemsRef.current = galleryItems;
  const savingReorderRef = useRef(savingReorder);
  savingReorderRef.current = savingReorder;
  const sortingByDateRef = useRef(sortingByDate);
  sortingByDateRef.current = sortingByDate;
  const batchBusyRef = useRef(batchBusy);
  batchBusyRef.current = batchBusy;
  const activeFolderPathRef = useRef(targetPathFromUrl);
  activeFolderPathRef.current = targetPathFromUrl;
  const tRef = useRef(t);
  tRef.current = t;
  const cardsLoadAbortRef = useRef(null);
  const cardsLoadSeqRef = useRef(0);
  const rootPendingAbortRef = useRef(null);
  const rootPendingSeqRef = useRef(0);
  const galleryLoadAbortRef = useRef(null);
  const galleryLoadSeqRef = useRef(0);
  const isMountedRef = useRef(true);

  const navigateWithGuard = useCallback(
    (to) => {
      if (!confirmLeave()) {
        return;
      }
      nav(to);
    },
    [nav],
  );

  const clearSoftDeleteRefreshTimers = useCallback(() => {
    for (const timerId of softDeleteRefreshTimersRef.current) {
      clearTimeout(timerId);
    }
    softDeleteRefreshTimersRef.current.clear();
  }, []);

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

  // При уходе со страницы НЕ отменяем активную глобальную загрузку в UploadContext —
  // чистим только локальные превью и локальные таймеры/опросы перестановки.
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      cardsLoadAbortRef.current?.abort();
      cardsLoadAbortRef.current = null;
      rootPendingAbortRef.current?.abort();
      rootPendingAbortRef.current = null;
      galleryLoadAbortRef.current?.abort();
      galleryLoadAbortRef.current = null;
      reorderPollAbortRef.current?.abort();
      reorderPollAbortRef.current = null;
      clearSoftDeleteRefreshTimers();
      revokeAllTrackedUrls();
    };
  }, [clearSoftDeleteRefreshTimers, revokeAllTrackedUrls]);

  // При смене папки сбрасываем локальную очередь выбора и режим выделения
  useEffect(() => {
    galleryLoadAbortRef.current?.abort();
    galleryLoadAbortRef.current = null;
    reorderPollAbortRef.current?.abort();
    reorderPollAbortRef.current = null;
    clearSoftDeleteRefreshTimers();
    revokeAllTrackedUrls();
    uploadItemsRef.current = [];
    setUploadItems([]);
    setSelectMode(false);
    setSelectedKeys(new Set());
  }, [targetPathFromUrl, clearSoftDeleteRefreshTimers, revokeAllTrackedUrls]);

  const canUpload = !rootMode && CARD_PATH_RE.test(targetPathFromUrl);

  useEffect(() => {
    if (!canUpload) return undefined;
    const controller = new AbortController();

    fetch(UPLOAD_CONFIG_API, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!data || !isMountedRef.current) return;
        const maxPhotoMb =
          Number(data.maxPhotoMb) > 0
            ? Number(data.maxPhotoMb)
            : DEFAULT_UPLOAD_CONFIG.maxPhotoMb;
        const maxVideoMb =
          Number(data.maxVideoMb) > 0
            ? Number(data.maxVideoMb)
            : DEFAULT_UPLOAD_CONFIG.maxVideoMb;
        const chunkUploadThresholdMb =
          Number(data.chunkUploadThresholdMb) > 0
            ? Number(data.chunkUploadThresholdMb)
            : DEFAULT_UPLOAD_CONFIG.chunkUploadThresholdMb;
        const chunkSizeMb =
          Number(data.chunkSizeMb) > 0
            ? Number(data.chunkSizeMb)
            : DEFAULT_UPLOAD_CONFIG.chunkSizeMb;
        const largeChunkSizeMb =
          Number(data.largeChunkSizeMb) > 0
            ? Number(data.largeChunkSizeMb)
            : DEFAULT_UPLOAD_CONFIG.largeChunkSizeMb;
        const multipartEnabled = data.multipartEnabled !== false;
        const maxFiles =
          Number(data.maxFiles) > 0
            ? Number(data.maxFiles)
            : DEFAULT_UPLOAD_CONFIG.maxFiles;
        const maxVideoDurationSec =
          Number(data.maxVideoDurationSec) > 0
            ? Number(data.maxVideoDurationSec)
            : DEFAULT_UPLOAD_CONFIG.maxVideoDurationSec;
        const imageExtensions =
          Array.isArray(data.imageExtensions) && data.imageExtensions.length > 0
            ? data.imageExtensions
            : IMAGE_UPLOAD_EXTENSIONS;
        const videoExtensions =
          Array.isArray(data.videoExtensions) && data.videoExtensions.length > 0
            ? data.videoExtensions
            : VIDEO_UPLOAD_EXTENSIONS;

        setUploadConfig({
          maxPhotoMb,
          maxVideoMb,
          chunkUploadThresholdMb,
          chunkSizeMb,
          largeChunkSizeMb,
          multipartEnabled,
          maxFiles,
          maxVideoDurationSec,
          imageExtensions,
          videoExtensions,
          accept: buildAcceptFromConfig(imageExtensions, videoExtensions),
        });
      })
      .catch(() => {
        // используем значения по умолчанию
      });

    return () => controller.abort();
  }, [canUpload]);

  const handleAddFiles = useCallback(
    (selectedFiles, { skippedDirectories = 0 } = {}) => {
      const files = Array.isArray(selectedFiles) ? selectedFiles : [];
      if (files.length === 0 && skippedDirectories === 0) {
        return;
      }

      const maxPhotoBytes = uploadConfig.maxPhotoMb * 1024 * 1024;
      const maxVideoBytes = uploadConfig.maxVideoMb * 1024 * 1024;
      const validCandidates = [];
      let unsupportedCount = 0;
      let emptyCount = 0;
      let oversizedPhotoCount = 0;
      let oversizedVideoCount = 0;

      for (const file of files) {
        const kind = getMediaKind(file, uploadConfig);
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
        warnings.push(t('upload.warnFoldersUnsupported'));
      }
      if (unsupportedCount > 0) {
        warnings.push(
          unsupportedCount === 1
            ? t('upload.warnUnsupportedOne')
            : t('upload.warnUnsupportedMany', { count: unsupportedCount }),
        );
      }
      if (emptyCount > 0) {
        warnings.push(
          emptyCount === 1
            ? t('upload.warnEmptyOne')
            : t('upload.warnEmptyMany', { count: emptyCount }),
        );
      }
      if (oversizedPhotoCount > 0) {
        warnings.push(
          t('upload.warnPhotoTooLarge', {
            max: uploadConfig.maxPhotoMb,
            count: oversizedPhotoCount,
          }),
        );
      }
      if (oversizedVideoCount > 0) {
        warnings.push(
          t('upload.warnVideoTooLarge', {
            max: uploadConfig.maxVideoMb,
            count: oversizedVideoCount,
          }),
        );
      }

      const currentItems = uploadItemsRef.current;
      const remaining = Math.max(
        0,
        uploadConfig.maxFiles - currentItems.length,
      );
      let acceptedCandidates = validCandidates;
      if (validCandidates.length > remaining) {
        acceptedCandidates = validCandidates.slice(0, remaining);
        warnings.push(t('upload.warnMaxFiles', { max: uploadConfig.maxFiles }));
      }

      if (acceptedCandidates.length > 0) {
        const acceptedItems = acceptedCandidates.map(({ file, kind }) => ({
          id: nextUploadItemId(),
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
        const nextItems = [...currentItems, ...acceptedItems];
        uploadItemsRef.current = nextItems;
        setUploadItems(nextItems);
      }

      if (warnings.length > 0) {
        notify({
          status: 'warning',
          message: warnings.join('. '),
        });
      }
    },
    [t, uploadConfig],
  );

  const handleRemoveUploadItem = useCallback(
    (removeId) => {
      const currentItems = uploadItemsRef.current;
      const target = currentItems.find((item) => item.id === removeId);
      if (!target) {
        return;
      }
      revokeTrackedUrl(target.previewUrl);
      revokeTrackedUrl(target.coverPreviewUrl);
      const nextItems = currentItems.filter((item) => item.id !== removeId);
      uploadItemsRef.current = nextItems;
      setUploadItems(nextItems);
    },
    [revokeTrackedUrl],
  );

  const handleRemoveUploadItems = useCallback(
    (removeIds) => {
      if (!Array.isArray(removeIds) || removeIds.length === 0) {
        return;
      }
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
      const safeCoverName = sanitizeDisplayName(
        coverFile.name || t('common.file'),
        28,
      );
      if (!isUploadableImage(coverFile, uploadConfig.imageExtensions)) {
        notify({
          status: 'warning',
          message: t('upload.warnCoverMustBeImage', { name: safeCoverName }),
        });
        return;
      }
      if (!(Number(coverFile?.size) > 0)) {
        notify({
          status: 'warning',
          message: t('upload.warnCoverEmptyShort', { name: safeCoverName }),
        });
        return;
      }
      const maxPhotoBytes = uploadConfig.maxPhotoMb * 1024 * 1024;
      if (coverFile.size > maxPhotoBytes) {
        notify({
          status: 'warning',
          message: t('upload.warnCoverTooLarge', {
            max: uploadConfig.maxPhotoMb,
          }),
        });
        return;
      }

      const currentItems = uploadItemsRef.current;
      const target = currentItems.find((item) => item.id === itemId);
      if (!target) {
        return;
      }

      const nextCoverUrl = canPreviewInBrowser(coverFile)
        ? createTrackedUrl(coverFile)
        : null;
      revokeTrackedUrl(target.coverPreviewUrl);
      const nextItems = currentItems.map((item) =>
        item.id === itemId
          ? {
              ...item,
              coverFile,
              coverPreviewUrl: nextCoverUrl,
            }
          : item,
      );
      uploadItemsRef.current = nextItems;
      setUploadItems(nextItems);
    },
    [createTrackedUrl, revokeTrackedUrl, t, uploadConfig],
  );

  const handleClearVideoCover = useCallback(
    (itemId) => {
      const currentItems = uploadItemsRef.current;
      const target = currentItems.find((item) => item.id === itemId);
      if (!target) {
        return;
      }
      revokeTrackedUrl(target.coverPreviewUrl);
      const nextItems = currentItems.map((item) =>
        item.id === itemId
          ? {
              ...item,
              coverFile: null,
              coverPreviewUrl: null,
            }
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

  const handleClearUploadItems = useCallback(() => {
    revokeAllTrackedUrls();
    uploadItemsRef.current = [];
    setUploadItems([]);
  }, [revokeAllTrackedUrls]);

  const loadCards = useCallback(
    async ({ resetCardIds = null } = {}) => {
      cardsLoadAbortRef.current?.abort();
      const controller = new AbortController();
      cardsLoadAbortRef.current = controller;
      const seq = ++cardsLoadSeqRef.current;

      setCardsLoading(true);
      try {
        const res = await fetch(CARDS_API, {
          credentials: 'include',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });

        if (
          !isMountedRef.current ||
          cardsLoadSeqRef.current !== seq ||
          controller.signal.aborted
        ) {
          return;
        }

        if (res.status === 401) {
          invalidateSessionCache();
          invalidateAllGalleryCaches();
          void clearAllOfflineCaches();
          nav('/login', { replace: true });
          return;
        }
        if (res.status === 403) {
          invalidateSessionCache();
          nav('/', { replace: true });
          return;
        }

        const { data } = await parseApiResponse(
          res,
          tRef.current('galleryEdit.loadAlbumsError'),
        );
        if (
          !isMountedRef.current ||
          cardsLoadSeqRef.current !== seq ||
          controller.signal.aborted
        ) {
          return;
        }
        const list = Array.isArray(data?.cards) ? data.cards : [];
        const prevCardsById = new Map(
          cardsRef.current.map((card) => [card.id, card]),
        );
        const resetSet =
          Array.isArray(resetCardIds) && resetCardIds.length > 0
            ? new Set(resetCardIds)
            : null;

        setCards(list);
        setEditForms((prevForms) => {
          const nextForms = {};
          for (const card of list) {
            const existing = prevForms[card.id];
            const prevCard = prevCardsById.get(card.id);
            const forceReset = resetSet ? resetSet.has(card.id) : false;
            if (existing && prevCard && !forceReset) {
              const prevBase = toEditForm(prevCard);
              const isDirty =
                existing.title !== prevBase.title ||
                existing.year !== prevBase.year ||
                existing.category !== prevBase.category ||
                existing.sortOrder !== prevBase.sortOrder;
              if (isDirty) {
                nextForms[card.id] = existing;
                continue;
              }
            }
            nextForms[card.id] = toEditForm(card);
          }
          return nextForms;
        });
      } catch (err) {
        if (err?.name === 'AbortError' || controller.signal.aborted) {
          return;
        }
        if (isMountedRef.current && cardsLoadSeqRef.current === seq) {
          notifyError(err, tRef.current('galleryEdit.loadAlbumsError'));
        }
      } finally {
        if (cardsLoadAbortRef.current === controller) {
          cardsLoadAbortRef.current = null;
        }
        if (isMountedRef.current && cardsLoadSeqRef.current === seq) {
          setCardsLoading(false);
        }
      }
    },
    [nav],
  );

  useEffect(() => {
    loadCards();
  }, [loadCards]);

  const loadRootPendingDeleteItems = useCallback(async () => {
    rootPendingAbortRef.current?.abort();
    rootPendingAbortRef.current = null;
    const seq = ++rootPendingSeqRef.current;

    if (!rootMode) {
      setRootPendingDeleteItems([]);
      setRootPendingDeleteLoading(false);
      return;
    }

    const controller = new AbortController();
    rootPendingAbortRef.current = controller;
    setRootPendingDeleteLoading(true);
    try {
      const fetched = [];
      let continuationToken = null;

      do {
        const params = new URLSearchParams({
          limit: '1000',
        });
        if (continuationToken) {
          params.set('continuationToken', continuationToken);
        }

        const res = await fetch(
          `${PENDING_DELETIONS_API}?${params.toString()}`,
          {
            credentials: 'include',
            headers: { Accept: 'application/json' },
            signal: controller.signal,
          },
        );

        if (
          !isMountedRef.current ||
          rootPendingSeqRef.current !== seq ||
          controller.signal.aborted
        ) {
          return;
        }

        if (res.status === 401) {
          invalidateSessionCache();
          invalidateAllGalleryCaches();
          void clearAllOfflineCaches();
          nav('/login', { replace: true });
          return;
        }
        if (res.status === 403) {
          invalidateSessionCache();
          nav('/', { replace: true });
          return;
        }

        const { data } = await parseApiResponse(
          res,
          tRef.current('galleryEdit.loadTrashError'),
        );
        if (
          !isMountedRef.current ||
          rootPendingSeqRef.current !== seq ||
          controller.signal.aborted
        ) {
          return;
        }

        const batch = Array.isArray(data?.items) ? data.items : [];
        fetched.push(...batch);
        continuationToken =
          data?.isTruncated && data?.nextContinuationToken
            ? String(data.nextContinuationToken)
            : null;
      } while (continuationToken);

      if (
        !isMountedRef.current ||
        rootPendingSeqRef.current !== seq ||
        controller.signal.aborted
      ) {
        return;
      }

      const deduped = Array.from(
        new Map(
          fetched
            .filter((item) => item && typeof item.key === 'string')
            .map((item) => [item.key, item]),
        ).values(),
      );

      deduped.sort((a, b) => {
        const dueA = Date.parse(String(a?.deleteDueAt || ''));
        const dueB = Date.parse(String(b?.deleteDueAt || ''));
        if (Number.isFinite(dueA) && Number.isFinite(dueB) && dueA !== dueB) {
          return dueA - dueB;
        }
        return String(a?.key || '').localeCompare(String(b?.key || ''));
      });

      setRootPendingDeleteItems(deduped);
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) {
        return;
      }
      if (isMountedRef.current && rootPendingSeqRef.current === seq) {
        notifyError(err, tRef.current('galleryEdit.loadTrashError'));
      }
    } finally {
      if (rootPendingAbortRef.current === controller) {
        rootPendingAbortRef.current = null;
      }
      if (isMountedRef.current && rootPendingSeqRef.current === seq) {
        setRootPendingDeleteLoading(false);
      }
    }
  }, [nav, rootMode]);

  useEffect(() => {
    if (!rootMode) {
      rootPendingAbortRef.current?.abort();
      rootPendingAbortRef.current = null;
      setRootPendingDeleteItems([]);
      setRootPendingDeleteLoading(false);
      return undefined;
    }
    loadRootPendingDeleteItems();
    return () => {
      rootPendingAbortRef.current?.abort();
      rootPendingAbortRef.current = null;
    };
  }, [loadRootPendingDeleteItems, rootMode]);

  const handleRefreshRoot = useCallback(() => {
    void loadCards();
    void loadRootPendingDeleteItems();
  }, [loadCards, loadRootPendingDeleteItems]);

  const sortedCards = useMemo(() => {
    return cards
      .slice()
      .sort((a, b) => b.sortOrder - a.sortOrder || b.id - a.id);
  }, [cards]);

  const activeCard = useMemo(() => {
    if (!targetPathFromUrl) {
      return null;
    }
    return cards.find((card) => card.path === targetPathFromUrl) || null;
  }, [cards, targetPathFromUrl]);

  useTitle(
    rootMode
      ? t('galleryEdit.title')
      : `${activeCard?.title || targetPathFromUrl} — ${t('galleryEdit.title')}`,
  );

  const activeCoverKey = useMemo(
    () => normalizePreviewKeyFull(activeCard?.previewKey),
    [activeCard],
  );

  const handleCreateTitleChange = (nextTitle) => {
    setCreateForm((prev) => ({
      ...prev,
      title: nextTitle,
      category: createSlugManual
        ? prev.category
        : slugifyAlbumCategory(nextTitle),
    }));
  };

  const handleCreateCategoryChange = (nextRaw) => {
    const clean = normalizeCategory(nextRaw);
    setCreateSlugManual(true);
    setCreateForm((prev) => ({
      ...prev,
      category: clean,
    }));
  };

  const setCreateField = (field, value) => {
    setCreateForm((prev) => ({ ...prev, [field]: value }));
  };

  const setEditField = (cardId, field, value) => {
    setEditForms((prev) => ({
      ...prev,
      [cardId]: {
        ...prev[cardId],
        [field]: value,
      },
    }));
  };

  const toggleCardUrlOpen = (cardId) => {
    setOpenUrlCardIds((prev) => {
      const next = new Set(prev);
      if (next.has(cardId)) {
        next.delete(cardId);
      } else {
        next.add(cardId);
      }
      return next;
    });
  };

  const buildPath = (yearRaw, categoryRaw) => {
    const year = String(yearRaw || '')
      .trim()
      .replace(/[^0-9]/g, '');
    const category = normalizeCategory(categoryRaw);
    if (!isValidAlbumYear(year)) {
      throw validationError(t('galleryEdit.validationYear'));
    }
    if (!category || !CATEGORY_RE.test(category)) {
      throw validationError(t('galleryEdit.validationSlug'));
    }
    return { year, category, path: `${year}/${category}` };
  };

  const handleCreateCard = async (event) => {
    event.preventDefault();

    try {
      const title = createForm.title.trim();
      if (!title) {
        throw validationError(t('galleryEdit.validationTitle'));
      }

      const effectiveCategory =
        createForm.category || slugifyAlbumCategory(title);
      const normalizedCat = normalizeCategory(effectiveCategory);
      if (!normalizedCat || !CATEGORY_RE.test(normalizedCat)) {
        setCreateUrlOpen(true);
      }
      const { year, path } = buildPath(createForm.year, effectiveCategory);

      const sortRaw = createForm.sortOrder.trim();
      if (sortRaw && !/^-?\d+$/.test(sortRaw)) {
        throw validationError(t('galleryEdit.validationSortOrder'));
      }

      const payload = {
        path,
        year: Number(year),
        title,
      };
      if (sortRaw) {
        payload.sortOrder = Number(sortRaw);
      }

      const res = await csrfFetch(CARDS_API, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      const { data, status } = await parseApiResponse(
        res,
        t('galleryList.createError'),
      );

      const createdPath = normalizeAlbumPath(data?.card?.path || path);
      invalidateAllGalleryCaches();
      notify({
        status,
        message: t('galleryEdit.albumCreatedMessage', { title }),
      });
      setCreateForm((prev) => ({
        ...prev,
        category: '',
        title: '',
        sortOrder: '',
      }));
      setCreateSlugManual(false);
      setCreateUrlOpen(false);

      await loadCards();
      nav(`/edit/${createdPath}`);
    } catch (err) {
      notifyError(err, t('galleryList.createError'));
    }
  };

  const buildPatchFromForm = (cardId) => {
    const form = editForms[cardId];
    if (!form) {
      throw new Error(t('galleryEdit.formNotFound'));
    }

    const { year, path } = buildPath(form.year, form.category);
    const title = form.title.trim();
    if (!title) {
      throw validationError(t('galleryEdit.validationTitleRequired'));
    }

    const sortRaw = form.sortOrder.trim();
    if (!/^-?\d+$/.test(sortRaw)) {
      throw validationError(t('galleryEdit.validationSortOrder'));
    }

    return {
      path,
      year: Number(year),
      title,
      sortOrder: Number(sortRaw),
    };
  };

  const handleSaveCard = async (card) => {
    try {
      setBusyCardId(card.id);
      const payload = buildPatchFromForm(card.id);
      const oldPath = card.path;

      const res = await csrfFetch(`${CARDS_API}/${card.id}`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      const { status } = await parseApiResponse(
        res,
        t('galleryEdit.saveAlbumError'),
      );

      invalidateAllGalleryCaches();
      notify({
        status,
        message: t('galleryEdit.albumUpdatedMessage', { title: payload.title }),
      });
      await loadCards({ resetCardIds: [card.id] });

      if (targetPathFromUrl === oldPath && oldPath !== payload.path) {
        nav(`/edit/${normalizeAlbumPath(payload.path)}`);
      }
    } catch (err) {
      notifyError(err, t('galleryEdit.saveAlbumError'));
    } finally {
      setBusyCardId(null);
    }
  };

  const handleDeleteCard = async (card) => {
    if (busyCardId !== null) {
      return;
    }

    try {
      setBusyCardId(card.id);
      const res = await csrfFetch(`${CARDS_API}/${card.id}`, {
        method: 'DELETE',
      });
      const { status } = await parseApiResponse(
        res,
        t('galleryEdit.deleteAlbumError'),
      );
      setConfirmDeleteCardId(null);
      invalidateAllGalleryCaches();
      notify({
        status,
        message: t('galleryEdit.albumDeletedMessage', { path: card.path }),
      });

      if (targetPathFromUrl === card.path) {
        nav('/edit');
      }
      await loadCards();
    } catch (err) {
      notifyError(err, t('galleryEdit.deleteAlbumError'));
    } finally {
      setBusyCardId(null);
    }
  };

  const handleMoveCard = async (cardId, direction) => {
    if (busyCardId !== null || movingCards) {
      return;
    }
    const ordered = sortedCards;
    const idx = ordered.findIndex((card) => card.id === cardId);
    const targetIdx = idx + direction;
    if (idx < 0 || targetIdx < 0 || targetIdx >= ordered.length) {
      return;
    }

    const current = ordered[idx];
    const swapWith = ordered[targetIdx];

    const updates = [];
    if (Number(current.sortOrder) !== Number(swapWith.sortOrder)) {
      updates.push(
        { id: current.id, sortOrder: Number(swapWith.sortOrder) },
        { id: swapWith.id, sortOrder: Number(current.sortOrder) },
      );
    } else {
      const reordered = moveArrayItem(ordered, idx, targetIdx);
      const total = reordered.length;
      for (let i = 0; i < total; i += 1) {
        const nextSortOrder = (total - i) * 10;
        if (Number(reordered[i].sortOrder) !== nextSortOrder) {
          updates.push({ id: reordered[i].id, sortOrder: nextSortOrder });
        }
      }
    }

    if (updates.length === 0) {
      return;
    }

    let anyUpdated = false;
    try {
      setMovingCards(true);
      setBusyCardId(cardId);
      let firstStatus = 'success';
      const batches = chunkArray(updates, 4);
      for (const batch of batches) {
        const responses = await Promise.all(
          batch.map((entry) =>
            csrfFetch(`${CARDS_API}/${entry.id}`, {
              method: 'PUT',
              body: JSON.stringify({ sortOrder: entry.sortOrder }),
            }),
          ),
        );
        const parsed = await Promise.all(
          responses.map((res) =>
            parseApiResponse(res, t('galleryEdit.orderUpdateError')),
          ),
        );
        anyUpdated = true;
        if (firstStatus === 'success' && parsed[0]?.status) {
          firstStatus = parsed[0].status;
        }
      }
      invalidateAllGalleryCaches();
      notify({
        status: firstStatus,
        message: t('galleryEdit.orderUpdatedMessage', {
          title: current.title || current.path,
        }),
      });
      await loadCards({ resetCardIds: updates.map((u) => u.id) });
    } catch (err) {
      notifyError(err, t('galleryEdit.orderUpdateError'));
      if (anyUpdated) {
        invalidateAllGalleryCaches();
        await loadCards({ resetCardIds: updates.map((u) => u.id) });
      }
    } finally {
      if (isMountedRef.current) {
        setMovingCards(false);
        setBusyCardId(null);
      }
    }
  };

  const handleCreateCardFromPath = async () => {
    if (!CARD_PATH_RE.test(targetPathFromUrl)) {
      notify({
        status: 'warning',
        message: t('galleryEdit.invalidUrlPath'),
      });
      return;
    }

    const [, category = ''] = targetPathFromUrl.split('/');
    try {
      const res = await csrfFetch(CARDS_API, {
        method: 'POST',
        body: JSON.stringify({
          path: targetPathFromUrl,
          title: category,
        }),
      });
      const { status } = await parseApiResponse(
        res,
        t('galleryEdit.cardCreateError'),
      );
      invalidateAllGalleryCaches();
      notify({
        status,
        message: t('galleryEdit.cardCreatedMessage', {
          path: targetPathFromUrl,
        }),
      });
      await loadCards();
    } catch (err) {
      notifyError(err, t('galleryEdit.cardCreateError'));
    }
  };

  const currentOrderKeys = useMemo(
    () => galleryItems.map((item) => item.key),
    [galleryItems],
  );
  const reorderDirty = useMemo(
    () => !arraysEqual(currentOrderKeys, reorderBaseOrder),
    [currentOrderKeys, reorderBaseOrder],
  );
  const reorderDirtyRef = useRef(reorderDirty);
  reorderDirtyRef.current = reorderDirty;

  const rootFormsDirty = useMemo(() => {
    if (!rootMode) return false;
    if (
      createForm.title.trim() !== '' ||
      createForm.category.trim() !== '' ||
      createForm.sortOrder.trim() !== ''
    ) {
      return true;
    }
    return cards.some((card) => {
      const form = editForms[card.id];
      if (!form) return false;
      const base = toEditForm(card);
      return (
        form.title !== base.title ||
        form.year !== base.year ||
        form.category !== base.category ||
        form.sortOrder !== base.sortOrder
      );
    });
  }, [rootMode, createForm, cards, editForms]);

  // Защищаем несохранённые правки карточек на корневом экране,
  // а внутри альбома — несохранённый порядок и неотправленные файлы;
  // после нажатия «Загрузить» загрузка живёт глобально в UploadContext.
  useUnsavedGuard(
    rootMode ? rootFormsDirty : reorderDirty || uploadItems.length > 0,
  );

  const loadGalleryItems = useCallback(
    async ({ silent = false } = {}) => {
      galleryLoadAbortRef.current?.abort();
      galleryLoadAbortRef.current = null;
      const seq = ++galleryLoadSeqRef.current;

      if (!canUpload) {
        setGalleryItems([]);
        setGalleryPendingDeleteItems([]);
        setReorderBaseOrder([]);
        setGalleryLoading(false);
        return;
      }

      const controller = new AbortController();
      galleryLoadAbortRef.current = controller;
      if (!silent) {
        setGalleryLoading(true);
      }
      try {
        const prefix = `${targetPathFromUrl}/`;
        const fetched = [];
        let continuationToken = null;

        do {
          const params = new URLSearchParams({
            prefix,
            limit: '1000',
            includeDeleted: '1',
          });
          if (continuationToken) {
            params.set('continuationToken', continuationToken);
          }

          const res = await fetch(`${PREVIEWS_API}?${params.toString()}`, {
            credentials: 'include',
            signal: controller.signal,
          });

          if (
            !isMountedRef.current ||
            galleryLoadSeqRef.current !== seq ||
            controller.signal.aborted
          ) {
            return;
          }

          if (res.status === 401) {
            invalidateSessionCache();
            invalidateAllGalleryCaches();
            void clearAllOfflineCaches();
            nav('/login', { replace: true });
            return;
          }
          if (res.status === 403) {
            invalidateSessionCache();
            nav('/', { replace: true });
            return;
          }
          if (!res.ok) {
            throw new Error(tRef.current('galleryEdit.loadMediaError'));
          }

          const data = await res.json();
          if (
            !isMountedRef.current ||
            galleryLoadSeqRef.current !== seq ||
            controller.signal.aborted
          ) {
            return;
          }
          const batch = Array.isArray(data?.items) ? data.items : [];
          fetched.push(...batch);
          continuationToken =
            data?.isTruncated && data?.nextContinuationToken
              ? String(data.nextContinuationToken)
              : null;
        } while (continuationToken);

        if (
          !isMountedRef.current ||
          galleryLoadSeqRef.current !== seq ||
          controller.signal.aborted
        ) {
          return;
        }

        const deduped = sortByMediaKeyOrder(
          Array.from(
            new Map(
              fetched
                .filter((item) => item && typeof item.key === 'string')
                .map((item) => [item.key, item]),
            ).values(),
          ),
        );

        const activeItems = deduped.filter((item) => !item?.isPendingDeletion);
        const pendingItems = deduped.filter((item) => item?.isPendingDeletion);

        // При тихой фоновой синхронизации не затираем несохранённый drag-порядок
        if (silent && reorderDirtyRef.current) {
          setGalleryPendingDeleteItems(pendingItems);
          return;
        }

        setGalleryItems(activeItems);
        setGalleryPendingDeleteItems(pendingItems);
        setReorderBaseOrder(activeItems.map((item) => item.key));
        setSelectedKeys((prev) => {
          if (prev.size === 0) return prev;
          const activeSet = new Set(activeItems.map((it) => it.key));
          const next = new Set();
          for (const key of prev) {
            if (activeSet.has(key)) next.add(key);
          }
          return next;
        });
        reorderLastToastStageRef.current = '';
      } catch (err) {
        if (err?.name === 'AbortError' || controller.signal.aborted) {
          return;
        }
        if (
          !silent &&
          isMountedRef.current &&
          galleryLoadSeqRef.current === seq
        ) {
          notifyError(err, tRef.current('galleryEdit.loadMediaError'));
        }
      } finally {
        if (galleryLoadAbortRef.current === controller) {
          galleryLoadAbortRef.current = null;
        }
        if (isMountedRef.current && galleryLoadSeqRef.current === seq) {
          setGalleryLoading(false);
        }
      }
    },
    [canUpload, nav, targetPathFromUrl],
  );

  useEffect(() => {
    loadGalleryItems();
  }, [loadGalleryItems]);

  // Автоматически обновляем сетку, когда фоновая обработка в UploadContext завершается
  useEffect(() => {
    if (!canUpload || !targetPathFromUrl) return undefined;
    return subscribeFolderUpdates(targetPathFromUrl, (_folder, meta) => {
      if (meta?.phase === 'done' || meta?.phase === 'aborted') {
        void loadGalleryItems({ silent: true });
        void loadCards();
      }
    });
  }, [
    canUpload,
    targetPathFromUrl,
    subscribeFolderUpdates,
    loadGalleryItems,
    loadCards,
  ]);

  const handleDragEnd = useCallback(
    (event) => {
      if (
        savingReorder ||
        selectMode ||
        sortingByDate ||
        event?.canceled ||
        !event?.operation?.target
      ) {
        return;
      }
      const source = event?.operation?.source;
      const target = event?.operation?.target;
      const sourceId = String(source?.id || '');
      const targetId = String(target?.id || '');
      if (!sourceId) {
        return;
      }

      setGalleryItems((prev) => {
        const fromIndex = prev.findIndex((item) => item.key === sourceId);
        if (fromIndex < 0) {
          return prev;
        }
        // OptimisticSortingPlugin / SortableKeyboardPlugin в @dnd-kit/react@0.3.2
        // обновляют source.index во время перетаскивания и выставляют target.id === source.id,
        // поэтому приоритет у валидного source.index !== fromIndex.
        const sourceIndex = Number.isInteger(source?.index) ? source.index : -1;
        const targetByKey =
          targetId && targetId !== sourceId
            ? prev.findIndex((item) => item.key === targetId)
            : -1;
        const toIndex =
          sourceIndex >= 0 &&
          sourceIndex < prev.length &&
          sourceIndex !== fromIndex
            ? sourceIndex
            : targetByKey;
        if (toIndex < 0 || fromIndex === toIndex) {
          return prev;
        }
        return moveArrayItem(prev, fromIndex, toIndex);
      });
    },
    [savingReorder, selectMode, sortingByDate],
  );

  const pollReorderStatus = useCallback(
    async (statusKey, folderPath, loadingToastId = null) => {
      reorderPollAbortRef.current?.abort();
      const controller = new AbortController();
      reorderPollAbortRef.current = controller;

      const isStale = () =>
        !isMountedRef.current ||
        controller.signal.aborted ||
        activeFolderPathRef.current !== folderPath;

      try {
        for (let attempt = 0; attempt < REORDER_POLL_ATTEMPTS; attempt += 1) {
          if (isStale()) {
            return null;
          }

          let res;
          try {
            res = await fetch(
              `${REORDER_STATUS_API}?statusKey=${encodeURIComponent(statusKey)}`,
              {
                credentials: 'include',
                signal: controller.signal,
              },
            );
          } catch (fetchErr) {
            if (fetchErr?.name === 'AbortError' || isStale()) {
              return null;
            }
            throw fetchErr;
          }

          if (isStale()) {
            return null;
          }

          if (res.status === 401) {
            invalidateSessionCache();
            invalidateAllGalleryCaches();
            void clearAllOfflineCaches();
            nav('/login', { replace: true });
            const err = new Error(t('errors.sessionExpired'));
            err.status = 'warning';
            throw err;
          }

          if (res.status === 403) {
            invalidateSessionCache();
            nav('/', { replace: true });
            return null;
          }

          const { data } = await parseApiResponse(
            res,
            t('galleryEdit.reorderStatusError'),
          );
          if (isStale()) {
            return null;
          }

          const job = data?.job || {};
          const status = String(job.status || '')
            .trim()
            .toLowerCase();
          const stage = String(job.stage || '').trim();
          const stageKey = stage || status || 'processing';

          if (stageKey && stageKey !== reorderLastToastStageRef.current) {
            reorderLastToastStageRef.current = stageKey;
            if (
              status !== 'done' &&
              status !== 'success' &&
              status !== 'error' &&
              status !== 'failed'
            ) {
              const stageMsgKey = REORDER_STAGE_KEYS[stageKey];
              const stageMessage = stageMsgKey
                ? t(stageMsgKey)
                : t('galleryEdit.reorderStageFallback', { stage: stageKey });
              if (loadingToastId) {
                sileo.show({
                  id: loadingToastId,
                  type: 'loading',
                  title: t('common.toastLoading'),
                  description: stageMessage,
                  duration: null,
                });
              } else {
                notify({ status: 'info', message: stageMessage });
              }
            }
          }

          if (status === 'done' || status === 'success') {
            return job;
          }
          if (status === 'error' || status === 'failed') {
            const err = new Error(
              sanitizeJobErrorMessage(job.error, t) ||
                t('galleryEdit.reorderFailedDefault'),
            );
            err.status = 'error';
            throw err;
          }

          await sleep(REORDER_POLL_DELAY_MS, controller.signal);
        }

        if (isStale()) {
          return null;
        }

        const timeoutErr = new Error(t('galleryEdit.reorderTimeout'));
        timeoutErr.status = 'info';
        throw timeoutErr;
      } finally {
        if (reorderPollAbortRef.current === controller) {
          reorderPollAbortRef.current = null;
        }
      }
    },
    [nav, t],
  );

  const scheduleSilentSoftDeleteSync = useCallback(
    (folderPath) => {
      for (const delayMs of SOFT_DELETE_SYNC_DELAYS_MS) {
        const timerId = window.setTimeout(() => {
          softDeleteRefreshTimersRef.current.delete(timerId);
          if (
            !isMountedRef.current ||
            activeFolderPathRef.current !== folderPath ||
            reorderDirtyRef.current
          ) {
            return;
          }
          void loadGalleryItems({ silent: true });
        }, delayMs);
        softDeleteRefreshTimersRef.current.add(timerId);
      }
    },
    [loadGalleryItems],
  );

  const sendRestoreWithRetry = useCallback(
    async (endpoint, payload) => {
      let lastErr = null;
      for (
        let attempt = 0;
        attempt <= UNDO_RESTORE_RETRY_DELAYS_MS.length;
        attempt += 1
      ) {
        try {
          const res = await csrfFetch(endpoint, {
            method: 'POST',
            body: JSON.stringify(payload),
          });
          if (
            (res.status === 404 || res.status === 409) &&
            attempt < UNDO_RESTORE_RETRY_DELAYS_MS.length
          ) {
            await sleep(UNDO_RESTORE_RETRY_DELAYS_MS[attempt]);
            continue;
          }
          return await parseApiResponse(
            res,
            t('galleryEdit.restoreFromTrashError'),
          );
        } catch (err) {
          lastErr = err;
          if (
            (err?.httpStatus === 404 || err?.httpStatus === 409) &&
            attempt < UNDO_RESTORE_RETRY_DELAYS_MS.length
          ) {
            await sleep(UNDO_RESTORE_RETRY_DELAYS_MS[attempt]);
            continue;
          }
          throw err;
        }
      }
      throw lastErr || new Error(t('galleryEdit.restoreFromTrashError'));
    },
    [csrfFetch, t],
  );

  const handleRestoreMediaItem = useCallback(
    async (
      item,
      {
        folderOverride = null,
        restoreKeyOverride = null,
        insertIndex = null,
      } = {},
    ) => {
      const targetKey = restoreKeyOverride || item?.restoreKey || item?.key;
      if (!targetKey || savingReorderRef.current || sortingByDateRef.current) {
        return;
      }

      const isUndoCall = Boolean(restoreKeyOverride);
      const folderSnapshot = folderOverride || activeFolderPathRef.current;
      const preserveCurrentOrder = reorderDirtyRef.current;
      const restoredKey = unwrapSoftDeletedPreviewKey(item?.key || targetKey);
      const targetCanonicalBase = extractCanonicalMediaBase(targetKey);

      if (isMountedRef.current) {
        setMediaActionBusyKey(item.key);
      }

      if (
        isMountedRef.current &&
        activeFolderPathRef.current === folderSnapshot
      ) {
        const restoredItem = {
          ...item,
          key: restoredKey,
          restoreKey: undefined,
          isPendingDeletion: false,
          deleteDaysLeft: null,
          deleteDueAt: null,
          optimisticPending: true,
        };
        setGalleryPendingDeleteItems((prev) =>
          prev.filter((entry) => {
            if (
              entry.key === item.key ||
              entry.key === targetKey ||
              entry.key === restoredKey ||
              entry.restoreKey === targetKey
            ) {
              return false;
            }
            if (
              targetCanonicalBase &&
              extractCanonicalMediaBase(entry.key) === targetCanonicalBase
            ) {
              return false;
            }
            return true;
          }),
        );
        setGalleryItems((prev) => {
          const filtered = prev.filter(
            (entry) =>
              entry.key !== restoredKey &&
              entry.key !== item.key &&
              entry.key !== targetKey,
          );
          if (preserveCurrentOrder) {
            if (
              Number.isInteger(insertIndex) &&
              insertIndex >= 0 &&
              insertIndex <= filtered.length
            ) {
              const next = filtered.slice();
              next.splice(insertIndex, 0, restoredItem);
              return next;
            }
            return filtered.concat(restoredItem);
          }
          return sortByMediaKeyOrder(filtered.concat(restoredItem));
        });
        setReorderBaseOrder((prev) =>
          sortKeysByMediaOrder(
            prev
              .filter(
                (k) => k !== restoredKey && k !== item.key && k !== targetKey,
              )
              .concat(restoredKey),
          ),
        );
      }

      try {
        const restoreRes = await sendRestoreWithRetry(MEDIA_SOFT_DELETE_API, {
          path: folderSnapshot,
          key: targetKey,
          action: 'restore',
        });
        const serverRestoredKey =
          typeof restoreRes?.data?.targetPreviewKey === 'string' &&
          restoreRes.data.targetPreviewKey.trim()
            ? restoreRes.data.targetPreviewKey.trim()
            : restoredKey;

        invalidateGalleryFolderCache(folderSnapshot);
        if (
          isMountedRef.current &&
          activeFolderPathRef.current === folderSnapshot
        ) {
          setGalleryItems((prev) =>
            prev.map((entry) =>
              entry.key === restoredKey
                ? {
                    ...entry,
                    key: serverRestoredKey,
                    optimisticPending: false,
                  }
                : entry,
            ),
          );
          if (serverRestoredKey !== restoredKey) {
            setReorderBaseOrder((prev) =>
              sortKeysByMediaOrder(
                prev
                  .filter((k) => k !== restoredKey && k !== serverRestoredKey)
                  .concat(serverRestoredKey),
              ),
            );
          }
          scheduleSilentSoftDeleteSync(folderSnapshot);
        }
        notify({
          status: 'success',
          title: tRef.current('galleryView.restoredTitle'),
          message: tRef.current('galleryView.restoredMessage'),
        });
      } catch (err) {
        if (
          isMountedRef.current &&
          activeFolderPathRef.current === folderSnapshot
        ) {
          // Точечный откат только этого ключа, без перезаписи конкурентных правок
          setGalleryItems((prev) =>
            prev.filter(
              (entry) => entry.key !== restoredKey && entry.key !== item.key,
            ),
          );
          setReorderBaseOrder((prev) =>
            prev.filter((k) => k !== restoredKey && k !== item.key),
          );
          if (!isUndoCall) {
            setGalleryPendingDeleteItems((prev) =>
              prev.some((entry) => entry.key === item.key)
                ? prev
                : [{ ...item, optimisticPending: false }, ...prev],
            );
          } else {
            void loadGalleryItems({ silent: true });
          }
        }
        notifyError(err, tRef.current('galleryEdit.restoreFromTrashError'));
      } finally {
        if (isMountedRef.current) {
          setMediaActionBusyKey('');
        }
      }
    },
    [loadGalleryItems, scheduleSilentSoftDeleteSync, sendRestoreWithRetry],
  );

  // Мгновенное перемещение в корзину без диалога подтверждения + Sileo-тост «Отменить»
  const handleDeleteMediaItem = useCallback(
    async (item) => {
      if (
        !item?.key ||
        savingReorderRef.current ||
        sortingByDateRef.current ||
        item?.optimisticPending
      ) {
        return;
      }

      const folderSnapshot = activeFolderPathRef.current;
      const originalIndex = galleryItemsRef.current.findIndex(
        (entry) => entry.key === item.key,
      );

      const optimisticDueAt = new Date(
        Date.now() + 30 * 24 * 60 * 60 * 1000,
      ).toISOString();
      const optimisticDeletedItem = {
        ...item,
        isPendingDeletion: true,
        deleteDaysLeft: 30,
        deleteDueAt: optimisticDueAt,
        optimisticPending: true,
      };

      setMediaActionBusyKey(item.key);
      setGalleryItems((prev) => prev.filter((entry) => entry.key !== item.key));
      setReorderBaseOrder((prev) => prev.filter((k) => k !== item.key));
      setGalleryPendingDeleteItems((prev) => [
        optimisticDeletedItem,
        ...prev.filter((entry) => entry.key !== item.key),
      ]);

      try {
        const res = await csrfFetch(MEDIA_SOFT_DELETE_API, {
          method: 'POST',
          body: JSON.stringify({
            path: folderSnapshot,
            key: item.key,
            action: 'delete',
          }),
        });
        const { data } = await parseApiResponse(
          res,
          tRef.current('galleryView.trashError'),
        );

        invalidateGalleryFolderCache(folderSnapshot);
        void evictOfflinePreviewKey(item.key, extractPreviewEtag(item));
        const deletedKey = buildSoftDeletedPreviewKey(item.key, {
          queuedAt: data?.queuedAt,
          targetKey:
            data?.targetPreviewKey ||
            data?.deletedKey ||
            data?.targetKey ||
            null,
        });

        if (
          isMountedRef.current &&
          activeFolderPathRef.current === folderSnapshot
        ) {
          const parsedDueMs = data?.deleteDueAt
            ? Date.parse(String(data.deleteDueAt))
            : Number.NaN;
          const resolvedDueAt = Number.isFinite(parsedDueMs)
            ? new Date(parsedDueMs).toISOString()
            : optimisticDueAt;
          const resolvedDaysLeft = Number.isFinite(parsedDueMs)
            ? Math.max(
                0,
                Math.ceil((parsedDueMs - Date.now()) / (24 * 60 * 60 * 1000)),
              )
            : 30;

          setGalleryPendingDeleteItems((prev) =>
            prev.map((entry) =>
              entry.key === item.key
                ? {
                    ...entry,
                    deleteDueAt: resolvedDueAt,
                    deleteDaysLeft: resolvedDaysLeft,
                    restoreKey: deletedKey,
                    optimisticPending: false,
                  }
                : entry,
            ),
          );
          scheduleSilentSoftDeleteSync(folderSnapshot);
        }

        let undoClicked = false;
        const undoToastId = sileo.action({
          title: tRef.current('galleryEdit.trashedShortTitle'),
          description: tRef.current('galleryEdit.trashedOneDescription'),
          duration: 8000,
          autopilot: { expand: 0, collapse: 0 },
          button: {
            title: tRef.current('common.undo'),
            onClick: () => {
              if (undoClicked) return;
              undoClicked = true;
              sileo.dismiss(undoToastId);
              void handleRestoreMediaItem(item, {
                folderOverride: folderSnapshot,
                restoreKeyOverride: deletedKey,
                insertIndex: originalIndex,
              });
            },
          },
        });
      } catch (err) {
        if (
          isMountedRef.current &&
          activeFolderPathRef.current === folderSnapshot
        ) {
          // Точечный откат только несохранившегося ключа
          setGalleryPendingDeleteItems((prev) =>
            prev.filter((entry) => entry.key !== item.key),
          );
          setGalleryItems((prev) => {
            if (prev.some((entry) => entry.key === item.key)) return prev;
            const next = prev.slice();
            const insertAt =
              originalIndex >= 0 && originalIndex <= next.length
                ? originalIndex
                : next.length;
            next.splice(insertAt, 0, item);
            return reorderDirtyRef.current ? next : sortByMediaKeyOrder(next);
          });
          setReorderBaseOrder((prev) =>
            prev.includes(item.key)
              ? prev
              : sortKeysByMediaOrder(prev.concat(item.key)),
          );
        }
        notifyError(err, tRef.current('galleryView.trashError'));
      } finally {
        if (isMountedRef.current) {
          setMediaActionBusyKey('');
        }
      }
    },
    [csrfFetch, handleRestoreMediaItem, scheduleSilentSoftDeleteSync],
  );

  // 1-клик «Сделать обложкой»
  const handleSetCover = useCallback(
    async (item) => {
      if (!item?.key || !canUpload || settingCoverKey) {
        return;
      }
      const folderSnapshot = targetPathFromUrl;
      setSettingCoverKey(item.key);

      try {
        const res = await csrfFetch(SET_COVER_API, {
          method: 'POST',
          body: JSON.stringify({
            path: folderSnapshot,
            previewKey: item.key,
          }),
        });
        const { data } = await parseApiResponse(
          res,
          t('galleryEdit.coverUpdateAlbumError'),
        );

        const nextPreviewKey = normalizePreviewKeyFull(
          data?.previewKey || item.key,
        );
        invalidateAllGalleryCaches();
        if (isMountedRef.current) {
          setCards((prev) =>
            prev.map((card) =>
              card.path === folderSnapshot
                ? {
                    ...card,
                    previewKey: nextPreviewKey,
                    thumbnailUrl: item.url || card.thumbnailUrl,
                  }
                : card,
            ),
          );
        }
        notify({
          status: 'success',
          title: t('galleryEdit.coverToastTitle'),
          message: t('galleryEdit.coverUpdatedShort'),
        });
      } catch (err) {
        notifyError(err, t('galleryEdit.coverUpdateAlbumError'));
      } finally {
        if (isMountedRef.current) {
          setSettingCoverKey('');
        }
      }
    },
    [canUpload, csrfFetch, settingCoverKey, t, targetPathFromUrl],
  );

  // 1-клик «По дате съёмки» авто-сортировка
  const handleSortByDate = async () => {
    if (
      !canUpload ||
      galleryItems.length === 0 ||
      savingReorder ||
      sortingByDate
    ) {
      return;
    }

    const folderSnapshot = targetPathFromUrl;
    const loadingToastId = notifyLoading(t('galleryEdit.sortingByDateLoading'));
    setSortingByDate(true);
    reorderLastToastStageRef.current = '';

    try {
      const res = await csrfFetch(SORT_BY_DATE_API, {
        method: 'POST',
        body: JSON.stringify({
          path: folderSnapshot,
          direction: 'asc',
        }),
      });
      const { data } = await parseApiResponse(
        res,
        t('galleryEdit.sortByDateError'),
      );

      if (data?.changed === false) {
        notify({
          status: 'info',
          title: t('galleryEdit.orderAlreadyCurrentTitle'),
          message: t('galleryEdit.orderAlreadyCurrentMessage'),
        });
        return;
      }

      invalidateGalleryFolderCache(folderSnapshot);
      const statusKey = String(data?.statusKey || '').trim();
      if (statusKey) {
        const result = await pollReorderStatus(
          statusKey,
          folderSnapshot,
          loadingToastId,
        );
        if (!result) {
          return;
        }
      }

      invalidateGalleryFolderCache(folderSnapshot);
      if (
        isMountedRef.current &&
        activeFolderPathRef.current === folderSnapshot
      ) {
        await loadGalleryItems();
      }
      notify({
        status: 'success',
        title: t('common.done'),
        message: t('galleryEdit.orderSortedMessage'),
      });
    } catch (err) {
      if (err?.name !== 'AbortError' && isMountedRef.current) {
        notifyError(err, t('galleryEdit.sortByDateError'));
      }
    } finally {
      if (isMountedRef.current) {
        setSortingByDate(false);
      }
      sileo.dismiss(loadingToastId);
    }
  };

  // Режим массового выделения
  const handleToggleSelectMode = useCallback(() => {
    setSelectMode((prev) => {
      if (prev) {
        setSelectedKeys(new Set());
      }
      return !prev;
    });
  }, []);

  const handleToggleSelectKey = useCallback((key) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }, []);

  const handleSelectAll = useCallback(() => {
    setSelectedKeys(
      new Set(
        galleryItems
          .filter((item) => !item.optimisticPending)
          .map((item) => item.key),
      ),
    );
  }, [galleryItems]);

  const handleClearSelection = useCallback(() => {
    setSelectedKeys(new Set());
    setSelectMode(false);
  }, []);

  useEffect(() => {
    if (!selectMode) return undefined;
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        handleClearSelection();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [selectMode, handleClearSelection]);

  const handleUndoBatchSoftDelete = useCallback(
    async (folderSnapshot, originalItems, deletedKeys) => {
      if (
        savingReorderRef.current ||
        sortingByDateRef.current ||
        batchBusyRef.current
      ) {
        return;
      }
      if (isMountedRef.current) {
        setBatchBusy(true);
      }
      const restoreSet = new Set(originalItems.map((it) => it.key));
      const deletedKeySet = new Set(
        (Array.isArray(deletedKeys) ? deletedKeys : []).filter(Boolean),
      );
      const restoredBases = new Set(
        [...restoreSet, ...deletedKeySet]
          .map((k) => extractCanonicalMediaBase(k))
          .filter(Boolean),
      );
      const preserveCurrentOrder = reorderDirtyRef.current;

      if (
        isMountedRef.current &&
        activeFolderPathRef.current === folderSnapshot
      ) {
        const restored = originalItems.map((it) => ({
          ...it,
          isPendingDeletion: false,
          deleteDaysLeft: null,
          deleteDueAt: null,
          optimisticPending: true,
        }));
        setGalleryPendingDeleteItems((prev) =>
          prev.filter(
            (entry) =>
              !restoreSet.has(entry.key) &&
              !deletedKeySet.has(entry.key) &&
              !(entry.restoreKey && deletedKeySet.has(entry.restoreKey)) &&
              !restoredBases.has(extractCanonicalMediaBase(entry.key)),
          ),
        );
        setGalleryItems((prev) => {
          const filtered = prev.filter((entry) => !restoreSet.has(entry.key));
          return preserveCurrentOrder
            ? filtered.concat(restored)
            : sortByMediaKeyOrder(filtered.concat(restored));
        });
        setReorderBaseOrder((prev) => {
          const next = prev
            .filter((k) => !restoreSet.has(k))
            .concat(originalItems.map((it) => it.key));
          next.sort((a, b) => {
            const ai = parseSortableIndexFromKey(a);
            const bi = parseSortableIndexFromKey(b);
            if (ai !== bi) return ai - bi;
            return String(a).localeCompare(String(b));
          });
          return next;
        });
      }

      try {
        let remainingKeys = Array.from(new Set(deletedKeys.filter(Boolean)));
        let restoredTotal = 0;
        let lastRetryErr = null;
        let fatalErr = null;

        for (
          let attempt = 0;
          attempt <= UNDO_RESTORE_RETRY_DELAYS_MS.length &&
          remainingKeys.length > 0;
          attempt += 1
        ) {
          const chunks = chunkArray(remainingKeys, MAX_BATCH_SOFT_DELETE_KEYS);
          const nextRemaining = [];

          for (const chunk of chunks) {
            try {
              const res = await csrfFetch(BATCH_SOFT_DELETE_API, {
                method: 'POST',
                body: JSON.stringify({
                  path: folderSnapshot,
                  keys: chunk,
                  action: 'restore',
                }),
              });

              if (res.status === 404 || res.status === 409) {
                nextRemaining.push(...chunk);
                lastRetryErr = new Error(
                  t('galleryEdit.stillProcessingOnServer'),
                );
                continue;
              }

              const { data } = await parseApiResponse(
                res,
                t('galleryEdit.batchRestoreError'),
              );
              const count = Math.max(0, Number(data?.count) || 0);
              restoredTotal += Math.min(count, chunk.length);

              if (count < chunk.length) {
                const targetKeys = Array.isArray(data?.targetPreviewKeys)
                  ? data.targetPreviewKeys
                  : [];
                const restoredBases = new Set(
                  targetKeys.map((k) => extractCanonicalMediaBase(k)),
                );
                const unconfirmed =
                  restoredBases.size > 0
                    ? chunk.filter(
                        (k) => !restoredBases.has(extractCanonicalMediaBase(k)),
                      )
                    : chunk;
                nextRemaining.push(...unconfirmed);
              }
            } catch (err) {
              if (err?.httpStatus === 404 || err?.httpStatus === 409) {
                nextRemaining.push(...chunk);
                lastRetryErr = err;
                continue;
              }
              fatalErr = err;
              nextRemaining.push(...chunk);
              break;
            }
          }

          remainingKeys = nextRemaining;
          if (fatalErr || remainingKeys.length === 0) {
            break;
          }
          if (attempt < UNDO_RESTORE_RETRY_DELAYS_MS.length) {
            await sleep(UNDO_RESTORE_RETRY_DELAYS_MS[attempt]);
          }
        }

        invalidateGalleryFolderCache(folderSnapshot);
        if (
          isMountedRef.current &&
          activeFolderPathRef.current === folderSnapshot
        ) {
          if (remainingKeys.length === 0 && !fatalErr) {
            setGalleryItems((prev) =>
              prev.map((entry) =>
                restoreSet.has(entry.key)
                  ? { ...entry, optimisticPending: false }
                  : entry,
              ),
            );
          } else {
            void loadGalleryItems({ silent: true });
          }
          scheduleSilentSoftDeleteSync(folderSnapshot);
        }

        if (remainingKeys.length === 0 && !fatalErr) {
          notify({
            status: 'success',
            title: t('galleryView.restoredTitle'),
            message: t('galleryEdit.batchRestoredMessage', {
              count: originalItems.length,
            }),
          });
        } else if (restoredTotal > 0) {
          notify({
            status: 'warning',
            title: t('galleryEdit.batchRestoredPartialTitle'),
            message: t('galleryEdit.batchRestoredPartialMessage', {
              done: restoredTotal,
              total: deletedKeys.length,
            }),
            duration: 8000,
          });
        } else {
          notifyError(
            fatalErr || lastRetryErr,
            t('galleryEdit.batchRestoreError'),
          );
        }
      } catch (err) {
        notifyError(err, t('galleryEdit.batchRestoreError'));
        if (
          isMountedRef.current &&
          activeFolderPathRef.current === folderSnapshot
        ) {
          void loadGalleryItems({ silent: true });
        }
      } finally {
        if (isMountedRef.current) {
          setBatchBusy(false);
        }
      }
    },
    [csrfFetch, loadGalleryItems, scheduleSilentSoftDeleteSync, t],
  );

  const handleBatchSoftDelete = async () => {
    if (!canUpload || selectedKeys.size === 0 || batchBusy || savingReorder) {
      return;
    }

    const folderSnapshot = targetPathFromUrl;
    const chosenSet = new Set(selectedKeys);
    const chosenItems = galleryItems.filter((item) => chosenSet.has(item.key));
    if (chosenItems.length === 0) {
      return;
    }

    const optimisticDueAt = new Date(
      Date.now() + 30 * 24 * 60 * 60 * 1000,
    ).toISOString();
    const optimisticDeleted = chosenItems.map((item) => ({
      ...item,
      isPendingDeletion: true,
      deleteDaysLeft: 30,
      deleteDueAt: optimisticDueAt,
      optimisticPending: true,
    }));

    setBatchBusy(true);
    setSelectedKeys(new Set());
    setSelectMode(false);
    setGalleryItems((prev) => prev.filter((item) => !chosenSet.has(item.key)));
    setReorderBaseOrder((prev) => prev.filter((k) => !chosenSet.has(k)));
    setGalleryPendingDeleteItems((prev) => [
      ...optimisticDeleted,
      ...prev.filter((item) => !chosenSet.has(item.key)),
    ]);

    try {
      const itemChunks = chunkArray(chosenItems, MAX_BATCH_SOFT_DELETE_KEYS);
      const succeededItems = [];
      const succeededDeletedKeys = [];
      const deletedKeyByOriginal = new Map();
      let failedError = null;

      for (let chunkIdx = 0; chunkIdx < itemChunks.length; chunkIdx += 1) {
        const chunk = itemChunks[chunkIdx];
        let chunkData = null;
        let chunkErr = null;
        const maxAttempts =
          chunkIdx > 0 ? UNDO_RESTORE_RETRY_DELAYS_MS.length + 1 : 1;

        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
          try {
            const res = await csrfFetch(BATCH_SOFT_DELETE_API, {
              method: 'POST',
              body: JSON.stringify({
                path: folderSnapshot,
                keys: chunk.map((item) => item.key),
                action: 'delete',
              }),
            });
            if (res.status === 409 && attempt < maxAttempts - 1) {
              await sleep(UNDO_RESTORE_RETRY_DELAYS_MS[attempt]);
              continue;
            }
            const parsed = await parseApiResponse(
              res,
              t('galleryEdit.batchTrashError'),
            );
            chunkData = parsed.data;
            chunkErr = null;
            break;
          } catch (err) {
            chunkErr = err;
            if (err?.httpStatus === 409 && attempt < maxAttempts - 1) {
              await sleep(UNDO_RESTORE_RETRY_DELAYS_MS[attempt]);
              continue;
            }
            break;
          }
        }

        if (chunkErr) {
          failedError = chunkErr;
          break;
        }

        const serverTargetKeys = Array.isArray(chunkData?.targetPreviewKeys)
          ? chunkData.targetPreviewKeys
          : Array.isArray(chunkData?.deletedKeys)
            ? chunkData.deletedKeys
            : null;
        const chunkDeletedKeys =
          serverTargetKeys && serverTargetKeys.length === chunk.length
            ? serverTargetKeys
            : chunk.map((item) =>
                buildSoftDeletedPreviewKey(item.key, {
                  queuedAt: chunkData?.queuedAt,
                }),
              );

        chunk.forEach((item, idx) => {
          deletedKeyByOriginal.set(item.key, chunkDeletedKeys[idx]);
        });
        succeededItems.push(...chunk);
        succeededDeletedKeys.push(...chunkDeletedKeys);
      }

      if (succeededItems.length === 0) {
        throw failedError || new Error(t('galleryEdit.batchTrashError'));
      }

      invalidateGalleryFolderCache(folderSnapshot);
      for (const it of succeededItems) {
        void evictOfflinePreviewKey(it.key, extractPreviewEtag(it));
      }
      if (
        isMountedRef.current &&
        activeFolderPathRef.current === folderSnapshot
      ) {
        const succeededKeySet = new Set(succeededItems.map((it) => it.key));
        const failedItems = chosenItems.filter(
          (it) => !succeededKeySet.has(it.key),
        );
        const failedKeySet = new Set(failedItems.map((it) => it.key));

        setGalleryPendingDeleteItems((prev) =>
          prev
            .filter((it) => !failedKeySet.has(it.key))
            .map((it) =>
              succeededKeySet.has(it.key)
                ? {
                    ...it,
                    restoreKey:
                      deletedKeyByOriginal.get(it.key) || it.restoreKey,
                    optimisticPending: false,
                  }
                : it,
            ),
        );
        if (failedItems.length > 0) {
          setGalleryItems((prev) => {
            const existing = new Set(prev.map((it) => it.key));
            const restoredFailed = failedItems.filter(
              (it) => !existing.has(it.key),
            );
            const next = prev.concat(restoredFailed);
            return reorderDirtyRef.current ? next : sortByMediaKeyOrder(next);
          });
          setReorderBaseOrder((prev) => {
            const existing = new Set(prev);
            const addKeys = failedItems
              .map((it) => it.key)
              .filter((k) => !existing.has(k));
            return sortKeysByMediaOrder(prev.concat(addKeys));
          });
        }
        scheduleSilentSoftDeleteSync(folderSnapshot);
      }

      if (failedError) {
        notify({
          status: 'warning',
          title: t('galleryEdit.trashedPartialTitle'),
          message: t('galleryEdit.trashedPartialMessage', {
            done: succeededItems.length,
            total: chosenItems.length,
            error: failedError.message || t('common.toastError'),
          }),
          duration: 8500,
        });
      }

      let undoClicked = false;
      const undoToastId = sileo.action({
        title: t('galleryEdit.trashedShortTitle'),
        description: t('galleryEdit.trashedBatchDescription', {
          count: succeededItems.length,
        }),
        duration: 8500,
        autopilot: { expand: 0, collapse: 0 },
        button: {
          title: t('common.undo'),
          onClick: () => {
            if (undoClicked) return;
            undoClicked = true;
            sileo.dismiss(undoToastId);
            void handleUndoBatchSoftDelete(
              folderSnapshot,
              succeededItems,
              succeededDeletedKeys,
            );
          },
        },
      });
    } catch (err) {
      if (
        isMountedRef.current &&
        activeFolderPathRef.current === folderSnapshot
      ) {
        // Точечный откат только выбранных элементов
        setGalleryPendingDeleteItems((prev) =>
          prev.filter((item) => !chosenSet.has(item.key)),
        );
        setGalleryItems((prev) => {
          const existing = new Set(prev.map((item) => item.key));
          const toRestore = chosenItems.filter(
            (item) => !existing.has(item.key),
          );
          const next = prev.concat(toRestore);
          return reorderDirtyRef.current ? next : sortByMediaKeyOrder(next);
        });
        setReorderBaseOrder((prev) => {
          const existing = new Set(prev);
          const addKeys = chosenItems
            .map((item) => item.key)
            .filter((k) => !existing.has(k));
          return sortKeysByMediaOrder(prev.concat(addKeys));
        });
      }
      notifyError(err, t('galleryEdit.batchTrashError'));
    } finally {
      if (isMountedRef.current) {
        setBatchBusy(false);
      }
    }
  };

  const handleSaveReorder = async () => {
    if (!canUpload || galleryItems.length === 0) {
      notify({
        status: 'warning',
        message: t('galleryEdit.noPhotosToSort'),
      });
      return;
    }
    if (!reorderDirty) {
      notify({
        status: 'info',
        message: t('galleryEdit.orderUnchanged'),
      });
      return;
    }

    const folderSnapshot = targetPathFromUrl;
    const loadingToastId = notifyLoading(t('galleryEdit.savingOrderLoading'));
    setSavingReorder(true);
    reorderLastToastStageRef.current = '';

    try {
      const res = await csrfFetch(REORDER_API, {
        method: 'POST',
        body: JSON.stringify({
          path: folderSnapshot,
          order: currentOrderKeys,
        }),
      });
      const { data, status } = await parseApiResponse(
        res,
        t('galleryEdit.reorderSendError'),
      );

      invalidateGalleryFolderCache(folderSnapshot);

      const statusKey = String(data?.statusKey || '').trim();
      if (statusKey) {
        sileo.show({
          id: loadingToastId,
          type: 'loading',
          title: t('common.toastLoading'),
          description: t('galleryEdit.reorderQueuedFallback'),
          duration: null,
        });
        const result = await pollReorderStatus(
          statusKey,
          folderSnapshot,
          loadingToastId,
        );
        if (!result) {
          return;
        }
        notify({
          status: 'success',
          message: t('galleryEdit.reorderSavedMessage'),
        });
      } else {
        notify({
          status,
          message: t('galleryEdit.reorderSavedMessage'),
        });
      }

      invalidateGalleryFolderCache(folderSnapshot);
      if (
        isMountedRef.current &&
        activeFolderPathRef.current === folderSnapshot
      ) {
        await loadGalleryItems();
      }
    } catch (err) {
      if (err?.name !== 'AbortError' && isMountedRef.current) {
        notifyError(err, t('galleryEdit.reorderSaveError'));
      }
    } finally {
      if (isMountedRef.current) {
        setSavingReorder(false);
      }
      sileo.dismiss(loadingToastId);
    }
  };

  const handleUpload = useCallback(
    async (orderedItemsFromPanel, opts) => {
      if (globalUploading) {
        notify({
          status: 'warning',
          message: t('upload.warnWaitCurrent'),
        });
        return;
      }
      if (!canUpload) {
        notify({
          status: 'warning',
          message: t('galleryEdit.openAlbumFirstWarning'),
        });
        return;
      }
      const itemsToUpload = Array.isArray(orderedItemsFromPanel)
        ? orderedItemsFromPanel
        : uploadItemsRef.current;
      if (itemsToUpload.length === 0) {
        notify({
          status: 'warning',
          message: t('upload.warnAttachFiles'),
        });
        return;
      }

      await startUpload({
        folderPath: targetPathFromUrl,
        items: itemsToUpload,
        config: uploadConfig,
        notifyFamily: opts?.notifyFamily ?? true,
        onItemSuccess: (succeededIds) => {
          if (!isMountedRef.current || !succeededIds || succeededIds.size === 0)
            return;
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
          setUploadItems(nextItems);
        },
      });
    },
    [
      canUpload,
      globalUploading,
      revokeTrackedUrl,
      startUpload,
      t,
      targetPathFromUrl,
      uploadConfig,
    ],
  );

  const toolbarBusy =
    galleryLoading ||
    savingReorder ||
    sortingByDate ||
    batchBusy ||
    Boolean(mediaActionBusyKey);
  const uploadingAnotherFolder =
    globalUploading &&
    Boolean(activeFolderPath) &&
    activeFolderPath !== targetPathFromUrl;

  const previewSlug =
    createForm.category || slugifyAlbumCategory(createForm.title);

  return (
    <div
      className={`${styles.main} ${rootMode ? styles.mainRoot : styles.mainFolder}`}
    >
      {rootMode ? (
        <section className={styles.managerSection}>
          <div className={styles.sectionHead}>
            <h1>{t('galleryEdit.title')}</h1>
            <button
              type="button"
              className={styles.secondaryBtn}
              onClick={handleRefreshRoot}
            >
              {t('common.refresh')}
            </button>
          </div>

          <form className={styles.createForm} onSubmit={handleCreateCard}>
            <div className={styles.createFormHead}>
              <h2>{t('galleryEdit.newAlbum')}</h2>
              <button
                type="button"
                className={`${styles.urlToggleBtn} ${createUrlOpen ? styles.urlToggleBtnActive : ''}`}
                onClick={() => setCreateUrlOpen((prev) => !prev)}
                aria-expanded={createUrlOpen}
              >
                <Link2 size={13} aria-hidden="true" />
                <span>URL</span>
              </button>
            </div>

            <div className={styles.createGrid}>
              <label className={styles.field}>
                {t('galleryEdit.fieldTitle')}
                <input
                  type="text"
                  value={createForm.title}
                  onChange={(e) => handleCreateTitleChange(e.target.value)}
                  placeholder={t('galleryEdit.fieldTitlePlaceholder')}
                />
              </label>

              <label className={styles.field}>
                {t('galleryEdit.fieldYear')}
                <input
                  type="text"
                  inputMode="numeric"
                  value={createForm.year}
                  onChange={(e) =>
                    setCreateField(
                      'year',
                      e.target.value.replace(/[^0-9]/g, ''),
                    )
                  }
                  placeholder="2026"
                />
              </label>
            </div>

            <div className={styles.slugPreview}>
              {previewSlug ? (
                <>
                  {t('galleryEdit.addressLabel')}{' '}
                  <code>
                    /{createForm.year || t('galleryEdit.yearPlaceholderWord')}/
                    {previewSlug}
                  </code>
                </>
              ) : createForm.title.trim() ? (
                <span>{t('galleryEdit.manualSlugHint')}</span>
              ) : (
                <>
                  {t('galleryEdit.addressLabel')}{' '}
                  <code>
                    /{createForm.year || t('galleryEdit.yearPlaceholderWord')}/…
                  </code>
                </>
              )}
            </div>

            {createUrlOpen && (
              <div className={styles.createGrid}>
                <label className={styles.field}>
                  {t('galleryEdit.slugField')}
                  <input
                    type="text"
                    value={createForm.category}
                    onChange={(e) => handleCreateCategoryChange(e.target.value)}
                    placeholder={t('galleryList.urlPlaceholder')}
                  />
                </label>
                <label className={styles.field}>
                  {t('galleryEdit.sortOrderAutoField')}
                  <input
                    type="number"
                    value={createForm.sortOrder}
                    onChange={(e) =>
                      setCreateField('sortOrder', e.target.value)
                    }
                    placeholder={t('galleryEdit.sortOrderAutoPlaceholder')}
                  />
                </label>
              </div>
            )}

            <div className={styles.createActions}>
              <button type="submit" className={styles.primaryBtn}>
                {t('galleryEdit.createAlbumBtn')}
              </button>
            </div>
          </form>

          {cardsLoading ? (
            <div className={styles.reorderEmpty}>
              {t('galleryEdit.loadingAlbums')}
            </div>
          ) : sortedCards.length === 0 ? (
            <div className={styles.reorderEmpty}>
              {t('galleryEdit.noAlbums')}
            </div>
          ) : (
            <div className={styles.albumCardsGrid}>
              {sortedCards.map((card, cardIdx) => {
                const form = editForms[card.id] || toEditForm(card);
                const disabled = movingCards || busyCardId === card.id;
                const cleanCardPath = normalizeAlbumPath(card.path);
                const urlExpanded = openUrlCardIds.has(card.id);
                const videoCount = Number(card.videoCount) || 0;
                const totalCount = Number(card.imageCount) || 0;
                const photoCount = Math.max(0, totalCount - videoCount);

                return (
                  <article key={card.id} className={styles.albumCard}>
                    <div className={styles.albumCardHead}>
                      <div className={styles.albumThumbWrap}>
                        {card.thumbnailUrl ? (
                          <img
                            src={card.thumbnailUrl}
                            alt=""
                            loading="lazy"
                            decoding="async"
                            className={styles.albumThumb}
                          />
                        ) : (
                          <div className={styles.albumThumbEmpty}>
                            <ImageIcon size={18} aria-hidden="true" />
                          </div>
                        )}
                      </div>

                      <div className={styles.albumHeadMeta}>
                        <div className={styles.albumCardPath}>{card.path}</div>
                        <div className={styles.albumCounts}>
                          <span>
                            {videoCount > 0
                              ? `${tp('common.photosCount', photoCount, {
                                  count: formatNumber(photoCount, lang),
                                })} · ${tp('common.videosCount', videoCount, {
                                  count: formatNumber(videoCount, lang),
                                })}`
                              : tp('common.filesCount', totalCount, {
                                  count: formatNumber(totalCount, lang),
                                })}
                          </span>
                        </div>
                      </div>

                      <div className={styles.albumOrderBtns}>
                        <button
                          type="button"
                          className={styles.iconBtn}
                          onClick={() => handleMoveCard(card.id, -1)}
                          disabled={
                            movingCards || busyCardId !== null || cardIdx === 0
                          }
                          aria-label={t('galleryEdit.moveUpAria')}
                          title={t('galleryEdit.moveUpTitle')}
                        >
                          <CornerLeftUp size={15} />
                        </button>
                        <button
                          type="button"
                          className={styles.iconBtn}
                          onClick={() => handleMoveCard(card.id, 1)}
                          disabled={
                            movingCards ||
                            busyCardId !== null ||
                            cardIdx === sortedCards.length - 1
                          }
                          aria-label={t('galleryEdit.moveDownAria')}
                          title={t('galleryEdit.moveDownTitle')}
                        >
                          <CornerRightDown size={15} />
                        </button>
                      </div>
                    </div>

                    <div className={styles.albumCardFields}>
                      <label className={styles.field}>
                        {t('galleryEdit.fieldTitle')}
                        <input
                          type="text"
                          value={form.title}
                          onChange={(e) =>
                            setEditField(card.id, 'title', e.target.value)
                          }
                          placeholder={t('galleryEdit.albumTitlePlaceholder')}
                        />
                      </label>

                      <div className={styles.albumFieldRow}>
                        <label className={styles.field}>
                          {t('galleryEdit.fieldYear')}
                          <input
                            type="text"
                            inputMode="numeric"
                            value={form.year}
                            onChange={(e) =>
                              setEditField(
                                card.id,
                                'year',
                                e.target.value.replace(/[^0-9]/g, ''),
                              )
                            }
                            placeholder="2026"
                          />
                        </label>

                        <label className={styles.field}>
                          {t('galleryEdit.sortOrderField')}
                          <input
                            type="number"
                            value={form.sortOrder}
                            onChange={(e) =>
                              setEditField(card.id, 'sortOrder', e.target.value)
                            }
                            placeholder="0"
                          />
                        </label>

                        <button
                          type="button"
                          className={`${styles.urlToggleBtn} ${styles.cardUrlToggle} ${urlExpanded ? styles.urlToggleBtnActive : ''}`}
                          onClick={() => toggleCardUrlOpen(card.id)}
                          aria-expanded={urlExpanded}
                          title={t('galleryEdit.editSlugTitle')}
                        >
                          <Link2 size={13} aria-hidden="true" />
                          <span>URL</span>
                        </button>
                      </div>

                      {urlExpanded && (
                        <label className={styles.field}>
                          {t('galleryEdit.slugField')}
                          <input
                            type="text"
                            value={form.category}
                            onChange={(e) =>
                              setEditField(
                                card.id,
                                'category',
                                normalizeCategory(e.target.value),
                              )
                            }
                            placeholder={t('galleryList.urlPlaceholder')}
                          />
                        </label>
                      )}
                    </div>

                    <div className={styles.albumCardActions}>
                      {confirmDeleteCardId === card.id ? (
                        <div className={styles.inlineConfirm} role="group">
                          <span className={styles.inlineConfirmText}>
                            {t('galleryEdit.deleteAlbumConfirm', {
                              title: card.title || card.path,
                              path: card.path,
                            })}
                          </span>
                          <div className={styles.inlineConfirmBtns}>
                            <button
                              type="button"
                              className={styles.secondaryBtn}
                              onClick={() => setConfirmDeleteCardId(null)}
                              disabled={disabled}
                            >
                              {t('common.cancel')}
                            </button>
                            <button
                              type="button"
                              className={styles.dangerBtn}
                              onClick={() => handleDeleteCard(card)}
                              disabled={disabled}
                            >
                              {t('common.delete')}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <button
                            type="button"
                            className={styles.primaryBtn}
                            onClick={() =>
                              navigateWithGuard(`/edit/${cleanCardPath}`)
                            }
                          >
                            {t('common.open')}
                          </button>
                          <button
                            type="button"
                            className={styles.secondaryBtn}
                            onClick={() =>
                              navigateWithGuard(`/${cleanCardPath}`)
                            }
                            title={t('galleryEdit.openInGalleryTitle')}
                          >
                            <ExternalLink size={14} aria-hidden="true" />
                            <span>{t('common.gallery')}</span>
                          </button>
                          <button
                            type="button"
                            className={styles.secondaryBtn}
                            onClick={() => handleSaveCard(card)}
                            disabled={disabled}
                          >
                            {t('common.save')}
                          </button>
                          <button
                            type="button"
                            className={styles.dangerBtn}
                            onClick={() => setConfirmDeleteCardId(card.id)}
                            disabled={disabled}
                          >
                            {t('common.delete')}
                          </button>
                        </>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          <div className={styles.rootPendingSection}>
            <div className={styles.rootPendingHead}>
              <h2>{t('galleryEdit.trashSectionTitle')}</h2>
              <button
                type="button"
                className={styles.secondaryBtn}
                onClick={loadRootPendingDeleteItems}
                disabled={rootPendingDeleteLoading}
              >
                {rootPendingDeleteLoading
                  ? t('common.refreshing')
                  : t('galleryEdit.refreshList')}
              </button>
            </div>

            {rootPendingDeleteLoading ? (
              <div className={styles.reorderEmpty}>
                {t('galleryEdit.loadingTrash')}
              </div>
            ) : rootPendingDeleteItems.length === 0 ? (
              <div className={styles.reorderEmpty}>
                {t('galleryEdit.trashEmpty')}
              </div>
            ) : (
              <div className={styles.rootPendingGrid}>
                {rootPendingDeleteItems.map((item) => (
                  <RootPendingDeleteCard
                    key={item.key}
                    item={item}
                    onOpenFolder={(folderPath) =>
                      navigateWithGuard(
                        `/edit/${normalizeAlbumPath(folderPath)}`,
                      )
                    }
                  />
                ))}
              </div>
            )}
          </div>
        </section>
      ) : (
        <section className={styles.uploadSection}>
          <div className={styles.folderTopBar}>
            <button
              type="button"
              className={styles.backBtn}
              onClick={() => navigateWithGuard('/edit')}
            >
              <ArrowLeft size={15} aria-hidden="true" />
              <span>{t('galleryEdit.allAlbums')}</span>
            </button>

            {canUpload && (
              <button
                type="button"
                className={styles.secondaryBtn}
                onClick={() => navigateWithGuard(`/${targetPathFromUrl}`)}
              >
                <ExternalLink size={14} aria-hidden="true" />
                <span>{t('galleryEdit.openInGalleryTitle')}</span>
              </button>
            )}
          </div>

          <div className={styles.folderHeader}>
            <div>
              <h1>{activeCard?.title || targetPathFromUrl}</h1>
              <p className={styles.helpText}>
                {t('galleryEdit.trashCardAlbum')}{' '}
                <strong>{targetPathFromUrl}</strong>
              </p>
            </div>
            {!activeCard && canUpload && (
              <button
                type="button"
                className={styles.primaryBtn}
                onClick={handleCreateCardFromPath}
              >
                {t('galleryEdit.createCardFromUrl')}
              </button>
            )}
          </div>

          {uploadingAnotherFolder && (
            <div className={styles.activeUploadNotice} role="status">
              {t('galleryEdit.uploadingOtherAlbum', {
                folder: activeFolderPath,
              })}
            </div>
          )}

          <UploadPanel
            folderPath={targetPathFromUrl}
            items={uploadItems}
            config={uploadConfig}
            uploading={
              globalUploading && activeFolderPath === targetPathFromUrl
            }
            disabled={globalUploading}
            onAddFiles={handleAddFiles}
            onRemoveItem={handleRemoveUploadItem}
            onRemoveItems={handleRemoveUploadItems}
            onSetVideoCover={handleSetVideoCover}
            onClearVideoCover={handleClearVideoCover}
            onVideoMeta={handleVideoMeta}
            onUpload={handleUpload}
            onClearAll={handleClearUploadItems}
          />

          <div className={styles.reorderSection}>
            <div className={styles.reorderHead}>
              <h3>{t('galleryEdit.mediaAndOrderTitle')}</h3>
              <div className={styles.reorderActions}>
                <button
                  type="button"
                  className={`${styles.secondaryBtn} ${selectMode ? styles.secondaryBtnActive : ''}`}
                  onClick={handleToggleSelectMode}
                  disabled={toolbarBusy || galleryItems.length === 0}
                  aria-pressed={selectMode}
                >
                  <CheckSquare size={14} aria-hidden="true" />
                  <span>
                    {selectMode ? t('common.done') : t('galleryEdit.select')}
                  </span>
                </button>

                <button
                  type="button"
                  className={styles.secondaryBtn}
                  onClick={handleSortByDate}
                  disabled={toolbarBusy || galleryItems.length < 2}
                  title={t('galleryEdit.sortByDateTitle')}
                >
                  <CalendarArrowUp size={14} aria-hidden="true" />
                  <span>
                    {sortingByDate
                      ? t('galleryEdit.sortingByDate')
                      : t('galleryEdit.sortByDate')}
                  </span>
                </button>

                <button
                  type="button"
                  className={styles.secondaryBtn}
                  onClick={() => void loadGalleryItems()}
                  disabled={toolbarBusy}
                >
                  {t('common.refresh')}
                </button>

                <button
                  type="button"
                  className={styles.primaryBtn}
                  onClick={handleSaveReorder}
                  disabled={
                    toolbarBusy || galleryItems.length === 0 || !reorderDirty
                  }
                >
                  {savingReorder
                    ? t('common.saving')
                    : t('galleryEdit.saveOrder')}
                </button>
              </div>
            </div>

            {selectMode && (
              <div
                className={styles.batchBar}
                role="region"
                aria-label={t('galleryEdit.batchRegionAria')}
              >
                <div className={styles.batchBarLeft}>
                  <span className={styles.batchCount}>
                    {t('galleryEdit.selectedCount', {
                      count: selectedKeys.size,
                    })}
                  </span>
                  {selectedKeys.size < galleryItems.length && (
                    <button
                      type="button"
                      className={styles.batchGhostBtn}
                      onClick={handleSelectAll}
                      disabled={batchBusy}
                    >
                      {t('galleryEdit.selectAll', {
                        count: galleryItems.length,
                      })}
                    </button>
                  )}
                </div>

                <div className={styles.batchBarRight}>
                  <button
                    type="button"
                    className={styles.dangerBtn}
                    onClick={handleBatchSoftDelete}
                    disabled={selectedKeys.size === 0 || batchBusy}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                    <span>{t('galleryEdit.moveToTrash')}</span>
                  </button>
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    onClick={handleClearSelection}
                    disabled={batchBusy}
                  >
                    <X size={14} aria-hidden="true" />
                    <span>{t('galleryEdit.clearSelection')}</span>
                  </button>
                </div>
              </div>
            )}

            {reorderDirty && !savingReorder && !selectMode && (
              <p className={styles.reorderHint}>
                {t('galleryEdit.unsavedOrderHint')}
              </p>
            )}

            {galleryLoading ? (
              <div className={styles.reorderEmpty}>
                {t('galleryEdit.loadingFiles')}
              </div>
            ) : (
              <DragDropProvider onDragEnd={handleDragEnd}>
                {galleryItems.length === 0 ? (
                  <div className={styles.reorderEmpty}>
                    {galleryPendingDeleteItems.length > 0
                      ? t('galleryEdit.onlyTrashFiles')
                      : t('galleryEdit.noFilesInAlbum')}
                  </div>
                ) : (
                  <div className={styles.reorderGrid}>
                    {galleryItems.map((item, index) =>
                      selectMode ? (
                        <SelectablePreviewCard
                          key={item.key}
                          item={item}
                          index={index}
                          selected={selectedKeys.has(item.key)}
                          disabled={
                            savingReorder ||
                            sortingByDate ||
                            batchBusy ||
                            Boolean(mediaActionBusyKey)
                          }
                          onToggleSelect={handleToggleSelectKey}
                        />
                      ) : (
                        <SortablePreviewCard
                          key={item.key}
                          item={item}
                          index={index}
                          group="gallery-edit-order"
                          isCover={
                            Boolean(activeCoverKey) &&
                            normalizePreviewKeyFull(item.key) === activeCoverKey
                          }
                          coverBusy={settingCoverKey === item.key}
                          disabled={savingReorder || sortingByDate || batchBusy}
                          actionBusy={mediaActionBusyKey === item.key}
                          onSetCover={handleSetCover}
                          onDelete={handleDeleteMediaItem}
                        />
                      ),
                    )}
                  </div>
                )}

                {galleryPendingDeleteItems.length > 0 && (
                  <div className={styles.pendingDeleteSection}>
                    <p className={styles.pendingDeleteTitle}>
                      {t('galleryEdit.inTrashFolderTitle')}
                    </p>
                    <div className={styles.reorderGrid}>
                      {galleryPendingDeleteItems.map((item, index) => (
                        <PendingDeletePreviewCard
                          key={item.key}
                          item={item}
                          index={index}
                          disabled={savingReorder || sortingByDate || batchBusy}
                          actionBusy={mediaActionBusyKey === item.key}
                          onRestore={handleRestoreMediaItem}
                        />
                      ))}
                    </div>
                  </div>
                )}
              </DragDropProvider>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
