import React, {
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { DragDropProvider, PointerSensor } from '@dnd-kit/react';
import { useSortable } from '@dnd-kit/react/sortable';
import { Accessibility, PointerActivationConstraints } from '@dnd-kit/dom';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  ArrowLeft,
  CalendarArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  Clock3,
  ExternalLink,
  FolderCog,
  FolderPlus,
  GripVertical,
  Image as ImageIcon,
  LayoutGrid,
  Link2,
  MapPin,
  Pencil,
  Play,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { sileo } from 'sileo';
import AccountMenu from '@/components/AccountMenu/AccountMenu';
import BrandLogo from '@/components/BrandLogo/BrandLogo';
import UploadPanel from '@/components/UploadPanel/UploadPanel';
import { useDialogA11y } from '@/components/useDialogA11y';
import { useUpload } from '@/context/UploadContext';
import InfoHint from '../../components/InfoHint/InfoHint';
import { useCsrfFetch } from '@/hooks/useCsrfFetch';
import {
  invalidateSessionCache,
  useCheckSession,
} from '@/hooks/useCheckSession';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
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

// LocationPicker wraps interactive <PhotoMap pickMode /> with Saved Places presets
const LocationPicker = lazy(
  () => import('../../components/PhotoMap/LocationPicker'),
);
const LazyCoverCollageModal = lazy(
  () => import('../../components/CoverCollageModal/CoverCollageModal'),
);

const CARDS_API = '/api/gallery/cards-admin';
const CARDS_REORDER_API = '/api/gallery/cards-admin/reorder';
const PREVIEWS_API = '/api/gallery/previews';
const UPLOAD_CONFIG_API = '/api/gallery/upload-config';
const UPLOAD_CONFIG_TIMEOUT_MS = 8000;
const PLACES_API = '/api/gallery/places';
const BATCH_MEDIA_LOCATION_API = '/api/gallery/media-location/batch';
const REORDER_API = '/api/gallery/reorder';
const REORDER_STATUS_API = '/api/gallery/reorder-status';
const RECONCILE_API = '/api/gallery/reconcile';
const RECONCILE_STATUS_API = '/api/gallery/reconcile-status';
const RECONCILE_ACTIVE_API = '/api/gallery/reconcile-active';
const SORT_BY_DATE_API = '/api/gallery/sort-by-date';
const MEDIA_SOFT_DELETE_API = '/api/gallery/media-soft-delete';
const BATCH_SOFT_DELETE_API = '/api/gallery/batch-soft-delete';
const PENDING_DELETIONS_API = '/api/gallery/pending-deletions';

const MEDIA_GRID_PLUGINS = (defaults) =>
  defaults.filter((plugin) => plugin !== Accessibility);

const MEDIA_GRID_SENSORS = [
  PointerSensor.configure({
    activationConstraints(event) {
      return event.pointerType === 'touch'
        ? [
            new PointerActivationConstraints.Delay({
              value: 260,
              tolerance: 8,
            }),
          ]
        : [new PointerActivationConstraints.Distance({ value: 6 })];
    },
  }),
];

const CATEGORY_RE = /^[A-Za-z]+$/;
const CARD_PATH_RE = /^\d{1,4}\/[A-Za-z]+$/;
const MIN_ALBUM_YEAR = 1900;
const MAX_ALBUM_YEAR = 2100;
const MAX_BATCH_SOFT_DELETE_KEYS = 50;
const MAX_BATCH_GEO_KEYS = 200;
const REORDER_POLL_DELAY_MS = 2000;
const REORDER_POLL_ATTEMPTS = 180;
const RECONCILE_POLL_DELAY_MS = 2000;
const RECONCILE_POLL_ATTEMPTS = 300;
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
  if (clean.startsWith('covers/') || clean.startsWith('preview/')) {
    return clean;
  }
  return `preview/${clean}`;
}

function toEditForm(card) {
  return {
    year: String(card.year ?? ''),
    category: String(card.category ?? ''),
    title: String(card.title ?? ''),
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

/* testable-helpers:start */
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

function resolveAlbumDragIndices(orderedCards, source, target) {
  if (!Array.isArray(orderedCards) || orderedCards.length < 2) {
    return null;
  }
  const sourceId = String(source?.id ?? '');
  const targetId = String(target?.id ?? '');
  if (!sourceId) {
    return null;
  }
  const fromIndex = orderedCards.findIndex(
    (card) => String(card?.id ?? '') === sourceId,
  );
  if (fromIndex < 0) {
    return null;
  }
  // В @dnd-kit/react@0.3.2 OptimisticSortingPlugin / SortableKeyboardPlugin
  // обновляют source.index во время перетаскивания и выставляют target.id === source.id,
  // поэтому приоритет у валидного source.index !== fromIndex.
  const sourceIndex = Number.isInteger(source?.index) ? source.index : -1;
  const targetById =
    targetId && targetId !== sourceId
      ? orderedCards.findIndex((card) => String(card?.id ?? '') === targetId)
      : -1;
  const toIndex =
    sourceIndex >= 0 &&
    sourceIndex < orderedCards.length &&
    sourceIndex !== fromIndex
      ? sourceIndex
      : targetById;
  if (toIndex < 0 || toIndex >= orderedCards.length || fromIndex === toIndex) {
    return null;
  }
  return { fromIndex, toIndex };
}

function applyOptimisticAlbumOrder(orderedCards, fromIndex, toIndex) {
  const moved = moveArrayItem(orderedCards, fromIndex, toIndex);
  const total = moved.length;
  const nextCards = moved.map((card, idx) => ({
    ...card,
    sortOrder: total - idx,
  }));
  return {
    nextCards,
    order: nextCards.map((card) => card.id),
  };
}

function buildAlbumReorderPayload(orderedCards) {
  return {
    order: (Array.isArray(orderedCards) ? orderedCards : []).map(
      (card) => card.id,
    ),
  };
}

function mergeServerReorderedCards(prevCards, serverCards) {
  if (!Array.isArray(serverCards) || serverCards.length === 0) {
    return Array.isArray(prevCards) ? prevCards : [];
  }
  const prevById = new Map(
    (Array.isArray(prevCards) ? prevCards : []).map((card) => [
      String(card.id),
      card,
    ]),
  );
  return serverCards.map((card) => {
    const prev = prevById.get(String(card.id));
    if (!prev) return card;
    return {
      ...prev,
      ...card,
      thumbnailUrl: card.thumbnailUrl || prev.thumbnailUrl || null,
    };
  });
}

function parseReconcileStatusPayload(data) {
  const candidate =
    data?.job && typeof data.job === 'object'
      ? data.job
      : data?.progress && typeof data.progress === 'object'
        ? data.progress
        : data && typeof data === 'object'
          ? data
          : {};
  const rawStatus = String(
    candidate.jobStatus ?? candidate.state ?? candidate.status ?? '',
  )
    .trim()
    .toLowerCase();
  const status =
    rawStatus === 'queued' ||
    rawStatus === 'running' ||
    rawStatus === 'processing' ||
    rawStatus === 'done' ||
    rawStatus === 'completed' ||
    rawStatus === 'error' ||
    rawStatus === 'failed'
      ? rawStatus
      : 'running';
  const toNonNegInt = (value) => Math.max(0, Math.floor(Number(value) || 0));
  const total = toNonNegInt(candidate.total);
  const processed = toNonNegInt(candidate.processed);
  const created = toNonNegInt(candidate.created ?? candidate.succeeded);
  const errorCount = toNonNegInt(candidate.errorCount ?? candidate.failed);
  const error =
    typeof candidate.error === 'string' && candidate.error.trim()
      ? candidate.error.trim()
      : '';
  const base = { status, total, processed, created, errorCount, error };
  const hasRichMetrics =
    candidate.phase !== undefined ||
    candidate.succeeded !== undefined ||
    candidate.failed !== undefined ||
    candidate.skipped !== undefined ||
    candidate.scannedOriginals !== undefined ||
    candidate.videosScanned !== undefined ||
    candidate.metadataScanned !== undefined ||
    candidate.metadataUpdated !== undefined ||
    candidate.gpsBackfilled !== undefined ||
    candidate.dimensionsBackfilled !== undefined ||
    candidate.forceMetadataScan !== undefined ||
    candidate.message !== undefined;
  if (!hasRichMetrics) {
    return base;
  }
  const phase =
    typeof candidate.phase === 'string' ? candidate.phase.trim() : '';
  const message =
    typeof candidate.message === 'string' ? candidate.message.trim() : '';
  return {
    ...base,
    phase,
    succeeded: toNonNegInt(candidate.succeeded ?? candidate.created),
    failed: toNonNegInt(candidate.failed ?? candidate.errorCount),
    skipped: toNonNegInt(candidate.skipped),
    scannedOriginals: toNonNegInt(candidate.scannedOriginals),
    videosScanned: toNonNegInt(candidate.videosScanned),
    metadataScanned: toNonNegInt(candidate.metadataScanned),
    metadataUpdated: toNonNegInt(candidate.metadataUpdated),
    gpsBackfilled: toNonNegInt(candidate.gpsBackfilled),
    dimensionsBackfilled: toNonNegInt(candidate.dimensionsBackfilled),
    forceMetadataScan: Boolean(candidate.forceMetadataScan),
    message,
  };
}

function hasRichReconcileMetrics(parsed) {
  if (!parsed || typeof parsed !== 'object') return false;
  return (
    parsed.scannedOriginals !== undefined ||
    parsed.videosScanned !== undefined ||
    parsed.metadataScanned !== undefined ||
    parsed.metadataUpdated !== undefined ||
    parsed.gpsBackfilled !== undefined ||
    parsed.dimensionsBackfilled !== undefined ||
    parsed.succeeded !== undefined ||
    Boolean(parsed.phase)
  );
}

function formatReconcileMetricsText(parsed, t, { done = false } = {}) {
  const safe = parsed && typeof parsed === 'object' ? parsed : {};
  if (hasRichReconcileMetrics(safe)) {
    const scannedOriginals = Math.max(
      0,
      Math.floor(Number(safe.scannedOriginals) || 0),
    );
    const videosScanned = Math.max(
      0,
      Math.floor(Number(safe.videosScanned) || 0),
    );
    const metadataScanned = Math.max(
      0,
      Math.floor(Number(safe.metadataScanned) || 0),
    );
    const processed = Math.max(0, Math.floor(Number(safe.processed) || 0));
    const scanned = Math.max(
      scannedOriginals + videosScanned,
      metadataScanned,
      processed,
    );
    const metadataUpdated = Math.max(
      0,
      Math.floor(Number(safe.metadataUpdated) || 0),
    );
    const dimensionsBackfilled = Math.max(
      0,
      Math.floor(Number(safe.dimensionsBackfilled) || 0),
    );
    const meta = Math.max(metadataUpdated, dimensionsBackfilled);
    const gps = Math.max(0, Math.floor(Number(safe.gpsBackfilled) || 0));
    const created = Math.max(0, Math.floor(Number(safe.created) || 0));
    return t(done ? 'edit.reconcileDoneRich' : 'edit.reconcileProgressRich', {
      scanned,
      meta,
      gps,
      created,
    });
  }
  const total = Math.max(0, Math.floor(Number(safe.total) || 0));
  const processed = Math.max(0, Math.floor(Number(safe.processed) || 0));
  if (done) {
    return total > 0
      ? `${t('edit.reconcileDone')} (${processed} / ${total})`
      : t('edit.reconcileDone');
  }
  return total > 0
    ? `${t('edit.reconcileRunning')} (${processed} / ${total})`
    : t('edit.reconcileRunning');
}

function isValidAlbumMapCoords(lat, lon) {
  if (
    lat === null ||
    lat === undefined ||
    lat === '' ||
    lon === null ||
    lon === undefined ||
    lon === ''
  ) {
    return false;
  }
  const la = Number(lat);
  const lo = Number(lon);
  if (!Number.isFinite(la) || !Number.isFinite(lo)) return false;
  if (la < -90 || la > 90 || lo < -180 || lo > 180) return false;
  if (Math.abs(la) < 1e-6 && Math.abs(lo) < 1e-6) return false;
  return true;
}

function hasTileGpsCoords(item) {
  return (
    Boolean(item) &&
    Number.isFinite(item.latitude) &&
    Number.isFinite(item.longitude) &&
    !(Math.abs(item.latitude) < 1e-6 && Math.abs(item.longitude) < 1e-6)
  );
}

function sortSavedPlacesList(places) {
  if (!Array.isArray(places)) return [];
  return places.slice().sort((a, b) => {
    const orderDiff = (Number(b?.sortOrder) || 0) - (Number(a?.sortOrder) || 0);
    if (orderDiff !== 0) return orderDiff;
    const nameDiff = String(a?.name || '').localeCompare(String(b?.name || ''));
    if (nameDiff !== 0) return nameDiff;
    return (Number(a?.id) || 0) - (Number(b?.id) || 0);
  });
}

function buildBatchGeoPayload({
  folderPath,
  keys,
  latitude = null,
  longitude = null,
  placeId = null,
} = {}) {
  const cleanFolder = String(folderPath || '')
    .trim()
    .replace(/^\/+|\/+$/g, '');
  if (!/^\d{1,4}\/[A-Za-z]+$/.test(cleanFolder)) {
    throw new Error('Invalid folderPath');
  }
  const rawKeys = Array.isArray(keys) ? keys : [];
  const softDeleteRe = /^delete_.+__(?:deleteAt|deleteCreated)_\d{8}$/;
  const seen = new Set();
  const cleanKeys = [];
  for (const rawKey of rawKeys) {
    const key = String(rawKey || '').trim();
    if (!key || seen.has(key)) continue;
    const base = (key.split('/').pop() || '').replace(/\.[^.]+$/, '');
    if (softDeleteRe.test(base)) continue;
    seen.add(key);
    cleanKeys.push(key);
  }
  if (cleanKeys.length === 0) {
    throw new Error('At least one active media key is required');
  }
  if (cleanKeys.length > 200) {
    throw new Error('Too many keys: maximum 200 per batch request');
  }

  const hasPlaceId =
    placeId !== null &&
    placeId !== undefined &&
    placeId !== '' &&
    Number.isInteger(Number(placeId)) &&
    Number(placeId) > 0;
  if (hasPlaceId) {
    return {
      folderPath: cleanFolder,
      keys: cleanKeys,
      placeId: Number(placeId),
    };
  }

  if (latitude === null && longitude === null) {
    return {
      folderPath: cleanFolder,
      keys: cleanKeys,
      latitude: null,
      longitude: null,
    };
  }

  if (!isValidAlbumMapCoords(latitude, longitude)) {
    throw new Error('Invalid coordinates');
  }

  return {
    folderPath: cleanFolder,
    keys: cleanKeys,
    latitude: Number(Number(latitude).toFixed(6)),
    longitude: Number(Number(longitude).toFixed(6)),
  };
}

function applyBatchGeoToItems(items, keys, latitude, longitude) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const keySet = keys instanceof Set ? keys : new Set(keys || []);
  if (keySet.size === 0) return items;
  const clear = latitude === null && longitude === null;
  const nextLat = clear
    ? null
    : isValidAlbumMapCoords(latitude, longitude)
      ? Number(Number(latitude).toFixed(6))
      : null;
  const nextLon = clear
    ? null
    : isValidAlbumMapCoords(latitude, longitude)
      ? Number(Number(longitude).toFixed(6))
      : null;
  return items.map((item) => {
    if (!item || !keySet.has(item.key)) return item;
    return {
      ...item,
      latitude: nextLat,
      longitude: nextLon,
    };
  });
}

function toAlbumMapForm(card) {
  const hasCoords = isValidAlbumMapCoords(card?.mapLat, card?.mapLon);
  return {
    mapEnabled: card?.mapEnabled !== false,
    mapLat: hasCoords ? Number(card.mapLat) : null,
    mapLon: hasCoords ? Number(card.mapLon) : null,
    mapLabel: typeof card?.mapLabel === 'string' ? card.mapLabel : '',
  };
}

function buildAlbumMapPatchPayload(form) {
  const mapEnabled = form?.mapEnabled !== false;
  const hasCoords = isValidAlbumMapCoords(form?.mapLat, form?.mapLon);
  const mapLat = hasCoords ? Number(Number(form.mapLat).toFixed(6)) : null;
  const mapLon = hasCoords ? Number(Number(form.mapLon).toFixed(6)) : null;
  const cleanLabel =
    typeof form?.mapLabel === 'string' ? form.mapLabel.trim().slice(0, 80) : '';
  return {
    mapEnabled,
    mapLat,
    mapLon,
    mapLabel: cleanLabel || null,
  };
}

function normalizeUploadConfigPatch(data, defaults) {
  const fallback = defaults || {};
  const maxPhotoMb =
    Number(data?.maxPhotoMb) > 0
      ? Number(data.maxPhotoMb)
      : fallback.maxPhotoMb;
  const maxVideoMb =
    Number(data?.maxVideoMb) > 0
      ? Number(data.maxVideoMb)
      : fallback.maxVideoMb;
  const chunkUploadThresholdMb =
    Number(data?.chunkUploadThresholdMb) > 0
      ? Number(data.chunkUploadThresholdMb)
      : fallback.chunkUploadThresholdMb;
  const chunkSizeMb =
    Number(data?.chunkSizeMb) > 0
      ? Number(data.chunkSizeMb)
      : fallback.chunkSizeMb;
  const largeChunkSizeMb =
    Number(data?.largeChunkSizeMb) > 0
      ? Number(data.largeChunkSizeMb)
      : fallback.largeChunkSizeMb;
  const multipartEnabled = data?.multipartEnabled !== false;
  const maxFiles =
    Number(data?.maxFiles) > 0 ? Number(data.maxFiles) : fallback.maxFiles;
  const fallbackQueueMax =
    Number(fallback.maxQueueFiles) > 0 ? Number(fallback.maxQueueFiles) : 150;
  const maxQueueFiles =
    Number(data?.maxQueueFiles) > 0
      ? Math.max(maxFiles || 0, Math.floor(Number(data.maxQueueFiles)))
      : Math.max(fallbackQueueMax, maxFiles || 0);
  const maxVideoDurationSec =
    Number(data?.maxVideoDurationSec) > 0
      ? Number(data.maxVideoDurationSec)
      : fallback.maxVideoDurationSec;
  const stripGpsByDefault = Boolean(data?.stripGpsByDefault);
  const imageExtensions =
    Array.isArray(data?.imageExtensions) && data.imageExtensions.length > 0
      ? data.imageExtensions
      : fallback.imageExtensions;
  const videoExtensions =
    Array.isArray(data?.videoExtensions) && data.videoExtensions.length > 0
      ? data.videoExtensions
      : fallback.videoExtensions;
  return {
    maxPhotoMb,
    maxVideoMb,
    chunkUploadThresholdMb,
    chunkSizeMb,
    largeChunkSizeMb,
    multipartEnabled,
    maxFiles,
    maxQueueFiles,
    maxVideoDurationSec,
    stripGpsByDefault,
    imageExtensions,
    videoExtensions,
  };
}

function restoreItemsAtOriginalIndices(prevItems, entries) {
  const base = Array.isArray(prevItems) ? prevItems.slice() : [];
  if (!Array.isArray(entries) || entries.length === 0) {
    return base;
  }

  const normalized = [];
  const seenKeys = new Set();
  for (const entry of entries) {
    const item =
      entry && typeof entry === 'object' && 'item' in entry
        ? entry.item
        : entry;
    const key = item?.key;
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    const rawIndex =
      entry && typeof entry === 'object' && 'originalIndex' in entry
        ? entry.originalIndex
        : -1;
    const hasValidIndex = Number.isInteger(rawIndex) && rawIndex >= 0;
    normalized.push({
      item,
      originalIndex: hasValidIndex ? rawIndex : Number.MAX_SAFE_INTEGER,
      order: normalized.length,
    });
  }

  if (normalized.length === 0) {
    return base;
  }

  const next = base.filter((entry) => !seenKeys.has(entry?.key));
  normalized.sort((a, b) =>
    a.originalIndex !== b.originalIndex
      ? a.originalIndex - b.originalIndex
      : a.order - b.order,
  );

  for (const entry of normalized) {
    const targetIndex =
      entry.originalIndex === Number.MAX_SAFE_INTEGER
        ? next.length
        : Math.max(0, Math.min(entry.originalIndex, next.length));
    next.splice(targetIndex, 0, entry.item);
  }
  return next;
}
/* testable-helpers:end */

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

const EditableMediaTile = memo(function EditableMediaTile({
  item,
  index,
  totalCount,
  disabled,
  group = 'gallery-edit-order',
  selected = false,
  suppressClickUntilRef,
  onToggleSelect,
  onKeyboardMove,
}) {
  const { t } = useI18n();
  const optimisticPending = Boolean(item?.optimisticPending);
  const interactive = !disabled && !optimisticPending;
  const hasGps = hasTileGpsCoords(item);
  const { ref, isDragSource } = useSortable({
    id: item.key,
    index,
    group,
    disabled: !interactive,
  });

  const handleClick = (event) => {
    if (!interactive) return;
    if (suppressClickUntilRef && Date.now() < suppressClickUntilRef.current) {
      event.preventDefault();
      return;
    }
    onToggleSelect?.(item.key);
  };

  const handleKeyDown = (event) => {
    if (!interactive || event.defaultPrevented) return;
    if (
      event.altKey &&
      (event.key === 'ArrowLeft' || event.key === 'ArrowUp')
    ) {
      if (index > 0) {
        event.preventDefault();
        onKeyboardMove?.(index, index - 1);
      }
      return;
    }
    if (
      event.altKey &&
      (event.key === 'ArrowRight' || event.key === 'ArrowDown')
    ) {
      if (index < totalCount - 1) {
        event.preventDefault();
        onKeyboardMove?.(index, index + 1);
      }
      return;
    }
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      onToggleSelect?.(item.key);
    }
  };

  return (
    <div
      ref={ref}
      role="checkbox"
      aria-checked={selected}
      aria-label={t('galleryEdit.tileSelectAria', { index: index + 1 })}
      tabIndex={interactive ? 0 : -1}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
      className={[
        styles.reorderCard,
        styles.reorderCardEditable,
        isDragSource ? styles.reorderCardDragging : '',
        !interactive ? styles.reorderCardDisabled : '',
        selected ? styles.reorderCardSelected : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <div
        className={`${styles.tileSelectIndicator} ${selected ? styles.tileSelectIndicatorChecked : ''}`}
        aria-hidden="true"
      >
        {selected && <Check size={13} strokeWidth={2.75} />}
      </div>

      <img
        src={item.url}
        loading="lazy"
        decoding="async"
        draggable={false}
        alt={item.name || item.key || `photo-${index + 1}`}
        className={styles.reorderImage}
      />

      {hasGps && (
        <span
          role="img"
          className={`${styles.tileGpsBadge} ${item.isVideo ? styles.tileGpsBadgeWithVideo : ''}`}
          aria-label={t('edit.tileHasGpsAria')}
          title={t('edit.tileHasGpsAria')}
        >
          <MapPin size={12} aria-hidden="true" />
        </span>
      )}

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
        draggable={false}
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

const SortableAlbumCard = memo(function SortableAlbumCard({
  card,
  index,
  totalCount,
  form,
  isSelected,
  isRenaming,
  urlExpanded,
  confirmDelete,
  disabled,
  dragDisabled,
  isAdmin,
  reconcileBusy,
  isReconcilingThis,
  onToggleSelect,
  onStartRename,
  onCancelRename,
  onSetField,
  onToggleUrlOpen,
  onNavigate,
  onSave,
  onStartReconcile,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
  onKeyboardMove,
}) {
  const { lang, t, tp } = useI18n();
  const renameTitleInputRef = useRef(null);
  const { ref, handleRef, isDragSource } = useSortable({
    id: String(card.id),
    index,
    group: 'gallery-edit-albums',
    disabled: dragDisabled,
  });

  useEffect(() => {
    if (!isRenaming) return;
    renameTitleInputRef.current?.focus();
  }, [isRenaming]);

  const cleanCardPath = normalizeAlbumPath(card.path);
  const displayTitle = card.title || cleanCardPath || card.path;
  const videoCount = Number(card.videoCount) || 0;
  const totalMedia = Number(card.imageCount) || 0;
  const photoCount = Math.max(0, totalMedia - videoCount);
  const dragAria = `${t('edit.dragAlbumAria')}: ${displayTitle}`;

  const mediaParts = [];
  if (card.year) {
    mediaParts.push(String(card.year));
  }
  if (videoCount > 0 && photoCount > 0) {
    mediaParts.push(
      tp('common.photosCount', photoCount, {
        count: formatNumber(photoCount, lang),
      }),
    );
    mediaParts.push(
      tp('common.videosCount', videoCount, {
        count: formatNumber(videoCount, lang),
      }),
    );
  } else if (videoCount > 0) {
    mediaParts.push(
      tp('common.videosCount', videoCount, {
        count: formatNumber(videoCount, lang),
      }),
    );
  } else {
    mediaParts.push(
      tp('common.photosCount', photoCount, {
        count: formatNumber(photoCount, lang),
      }),
    );
  }
  const metaSummary = mediaParts.join(' · ');

  const handleDragHandleKeyDown = (event) => {
    if (dragDisabled || isDragSource || event.defaultPrevented) return;
    if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      if (index > 0) {
        event.preventDefault();
        onKeyboardMove(index, index - 1);
      }
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      if (index < totalCount - 1) {
        event.preventDefault();
        onKeyboardMove(index, index + 1);
      }
    }
  };

  return (
    <article
      ref={ref}
      className={[
        styles.albumCard,
        isSelected ? styles.albumCardSelected : '',
        isDragSource ? styles.albumCardDragging : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <div className={styles.albumCardHead}>
        <button
          type="button"
          ref={handleRef}
          className={styles.albumDragHandle}
          disabled={dragDisabled}
          aria-label={dragAria}
          title={t('edit.dragAlbumAria')}
          onKeyDown={handleDragHandleKeyDown}
        >
          <GripVertical size={18} aria-hidden="true" />
        </button>

        <button
          type="button"
          className={styles.albumCardSummaryBtn}
          onClick={() => onToggleSelect(card.id)}
          aria-expanded={isSelected}
          aria-label={t('galleryEdit.cardActionsAria', {
            title: displayTitle,
          })}
        >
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
            <div className={styles.albumCardTitle}>{displayTitle}</div>
            <div className={styles.albumCounts}>
              <span className={styles.albumCountsText}>{metaSummary}</span>
              {isReconcilingThis && (
                <RefreshCw
                  size={12}
                  className={`${styles.spinIcon} ${styles.albumInlineSpin}`}
                  aria-hidden="true"
                />
              )}
            </div>
          </div>

          <ChevronDown
            size={16}
            className={`${styles.albumCardChevron} ${isSelected ? styles.albumCardChevronOpen : ''}`}
            aria-hidden="true"
          />
        </button>
      </div>

      {isSelected && (
        <div className={styles.albumCardExpanded}>
          {isRenaming ? (
            <form
              className={styles.albumRenameForm}
              onSubmit={(event) => {
                event.preventDefault();
                onSave(card);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  onCancelRename(card);
                }
              }}
            >
              <div className={styles.albumCardFields}>
                <label className={styles.field}>
                  {t('galleryEdit.fieldTitle')}
                  <input
                    ref={renameTitleInputRef}
                    type="text"
                    value={form.title}
                    onChange={(e) =>
                      onSetField(card.id, 'title', e.target.value)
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
                        onSetField(
                          card.id,
                          'year',
                          e.target.value.replace(/[^0-9]/g, ''),
                        )
                      }
                      placeholder="2026"
                    />
                  </label>

                  <button
                    type="button"
                    className={`${styles.urlToggleBtn} ${styles.cardUrlToggle} ${urlExpanded ? styles.urlToggleBtnActive : ''}`}
                    onClick={() => onToggleUrlOpen(card.id)}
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
                        onSetField(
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

              <div className={styles.albumRenameActions}>
                <button
                  type="submit"
                  className={styles.primaryBtn}
                  disabled={disabled}
                >
                  {t('common.save')}
                </button>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  onClick={() => onCancelRename(card)}
                  disabled={disabled}
                >
                  {t('common.cancel')}
                </button>
              </div>
            </form>
          ) : (
            <div
              className={`${styles.albumCardActions} ${isAdmin ? styles.albumCardActionsAdmin : ''}`}
            >
              {confirmDelete ? (
                <div className={styles.inlineConfirm} role="group">
                  <span className={styles.inlineConfirmText}>
                    {t('galleryEdit.deleteAlbumConfirm', {
                      title: displayTitle,
                      path: card.path,
                    })}
                    <span className={styles.inlineConfirmNote}>
                      {t('galleryEdit.deleteConfirmNote')}
                    </span>
                  </span>
                  <div className={styles.inlineConfirmBtns}>
                    <button
                      type="button"
                      className={styles.secondaryBtn}
                      onClick={onCancelDelete}
                      disabled={disabled}
                    >
                      {t('common.cancel')}
                    </button>
                    <button
                      type="button"
                      className={styles.dangerBtn}
                      onClick={() => onConfirmDelete(card)}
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
                      onNavigate(`/edit/${cleanCardPath}`, {
                        state: { from: 'edit-list' },
                      })
                    }
                  >
                    <SlidersHorizontal size={14} aria-hidden="true" />
                    <span>{t('galleryEdit.editAlbumBtn')}</span>
                  </button>
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    onClick={() => onNavigate(`/${cleanCardPath}`)}
                    title={t('galleryEdit.openAlbum')}
                  >
                    <ExternalLink size={14} aria-hidden="true" />
                    <span>{t('galleryEdit.openAlbum')}</span>
                  </button>
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    onClick={() => onStartRename(card)}
                    disabled={disabled}
                  >
                    <Pencil size={14} aria-hidden="true" />
                    <span>{t('galleryEdit.renameAlbum')}</span>
                  </button>
                  {isAdmin && (
                    <button
                      type="button"
                      className={styles.secondaryBtn}
                      onClick={() => onStartReconcile(cleanCardPath)}
                      disabled={disabled || reconcileBusy}
                      title={t('edit.reconcileButton')}
                    >
                      <RefreshCw
                        size={14}
                        className={
                          isReconcilingThis ? styles.spinIcon : undefined
                        }
                        aria-hidden="true"
                      />
                      <span>
                        {isReconcilingThis
                          ? t('edit.reconcileRunning')
                          : t('edit.reconcileButton')}
                      </span>
                    </button>
                  )}
                  <button
                    type="button"
                    className={styles.dangerBtn}
                    onClick={() => onRequestDelete(card.id)}
                    disabled={disabled}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                    <span>{t('common.delete')}</span>
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </article>
  );
});

function RootPendingDeleteCard({
  item,
  albumTitle,
  restoring = false,
  onRestore,
  onOpenFolder,
}) {
  const { lang, t } = useI18n();
  const displayAlbum = albumTitle || item.folderPath;
  return (
    <article className={styles.rootPendingCard}>
      <div className={styles.rootPendingMediaWrap}>
        <img
          src={item.url}
          loading="lazy"
          decoding="async"
          alt={item.name || item.key || 'delete-pending'}
          className={styles.rootPendingImage}
        />
        <span
          className={styles.rootPendingDaysBadge}
          title={formatDeleteDueDate(item.deleteDueAt, lang, t)}
        >
          <Clock3 size={12} aria-hidden="true" />
          <span>{formatDeleteDaysLeft(item.deleteDaysLeft, t)}</span>
        </span>
        {item.isVideo && (
          <div className={styles.reorderVideoBadge} aria-hidden="true">
            <Play size={13} />
          </div>
        )}
      </div>
      <div className={styles.rootPendingMeta}>
        <strong className={styles.rootPendingTitle} title={displayAlbum}>
          {displayAlbum}
        </strong>
        <span className={styles.rootPendingSub}>
          {t('galleryEdit.trashCardDeletesAt')}{' '}
          {formatDeleteDueDate(item.deleteDueAt, lang, t)}
        </span>
      </div>
      <div className={styles.rootPendingActions}>
        <button
          type="button"
          onClick={() => onRestore?.(item)}
          disabled={restoring}
          className={`${styles.primaryBtn} ${styles.rootPendingActionBtn}`}
        >
          <Undo2 size={14} aria-hidden="true" />
          <span>{t('adminControl.restoreBtn')}</span>
        </button>
        <button
          type="button"
          onClick={() => onOpenFolder(item.folderPath)}
          disabled={restoring}
          className={`${styles.secondaryBtn} ${styles.rootPendingActionBtn}`}
        >
          <span>{t('galleryEdit.goToAlbum')}</span>
        </button>
      </div>
    </article>
  );
}

function mediaActionBusyReducer(state, action) {
  if (action === '' || action?.type === 'clear') {
    return state.size === 0 ? state : new Set();
  }
  if (action?.type === 'add') {
    const next = new Set(state);
    for (const k of action.keys) next.add(k);
    return next;
  }
  if (action?.type === 'delete') {
    let changed = false;
    for (const k of action.keys) {
      if (state.has(k)) {
        changed = true;
        break;
      }
    }
    if (!changed) return state;
    const next = new Set(state);
    for (const k of action.keys) next.delete(k);
    return next;
  }
  return state;
}

export default function GalleryEdit() {
  const { lang, t } = useI18n();
  const location = useLocation();
  const nav = useNavigate();
  const csrfFetch = useCsrfFetch();
  const {
    isUploading: globalUploading,
    activeFolderPath,
    startUpload,
    subscribeFolderUpdates,
    consumePendingEditorFiles,
  } = useUpload();

  const { authenticated, loading: sessionLoading, isAdmin } = useCheckSession();
  const { isOnline } = useOnlineStatus();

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
  const [creatingCard, setCreatingCard] = useState(false);
  const [busyCardId, setBusyCardId] = useState(null);
  const [reorderingAlbums, setReorderingAlbums] = useState(false);
  const [confirmDeleteCardId, setConfirmDeleteCardId] = useState(null);
  const [reconcileState, setReconcileState] = useState(null);
  const [createFormOpen, setCreateFormOpen] = useState(false);
  const [selectedCardId, setSelectedCardId] = useState(null);
  const [renamingCardId, setRenamingCardId] = useState(null);

  const [createForm, setCreateForm] = useState({
    year: String(new Date().getFullYear()),
    category: '',
    title: '',
  });
  const [createSlugManual, setCreateSlugManual] = useState(false);
  const [createUrlOpen, setCreateUrlOpen] = useState(false);

  const [editForms, setEditForms] = useState({});
  const [openUrlCardIds, setOpenUrlCardIds] = useState(() => new Set());

  const [uploadConfig, setUploadConfig] = useState(DEFAULT_UPLOAD_CONFIG);
  const [uploadConfigLoaded, setUploadConfigLoaded] = useState(false);
  const [uploadItems, setUploadItems] = useState([]);
  const [handoffFilesState, setHandoffFilesState] = useState({
    folderPath: '',
    files: null,
  });
  const [uploadHighlight, setUploadHighlight] = useState(false);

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
  const [mediaActionBusyKeys, setMediaActionBusyKey] = useReducer(
    mediaActionBusyReducer,
    undefined,
    () => new Set(),
  );
  const [batchBusy, setBatchBusy] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState(() => new Set());
  const [reorderBaseOrder, setReorderBaseOrder] = useState([]);
  const [mapSectionOpen, setMapSectionOpen] = useState(false);
  const [albumMapForm, setAlbumMapForm] = useState(() => toAlbumMapForm(null));
  const [albumMapDirty, setAlbumMapDirty] = useState(false);
  const [savingAlbumMap, setSavingAlbumMap] = useState(false);
  const [editMapConfig, setEditMapConfig] = useState(null);
  const [savedPlaces, setSavedPlaces] = useState([]);
  const [batchGeoModalOpen, setBatchGeoModalOpen] = useState(false);
  const [singleGeoTargetKey, setSingleGeoTargetKey] = useState(null);
  const [batchGeoPoint, setBatchGeoPoint] = useState(null);
  const [batchGeoSaving, setBatchGeoSaving] = useState(false);
  const [collageModalOpen, setCollageModalOpen] = useState(false);
  const [collageInitialKeys, setCollageInitialKeys] = useState([]);
  const [reconcileForceMeta, setReconcileForceMeta] = useState(false);

  const createTitleInputRef = useRef(null);
  const uploadSectionRef = useRef(null);
  const uploadHighlightTimerRef = useRef(null);
  const uploadScrollRafRef = useRef(null);
  const batchGeoDialogRef = useRef(null);
  const batchGeoCloseRef = useRef(null);
  const suppressClickUntilRef = useRef(0);

  const reorderLastToastStageRef = useRef('');
  const creatingCardRef = useRef(false);
  const busyCardIdRef = useRef(null);
  const reorderingAlbumsRef = useRef(false);
  const reconcileActiveRef = useRef(false);
  const reorderPollAbortRef = useRef(null);
  const reconcilePollAbortRef = useRef(null);
  const reconcileToastIdRef = useRef(null);
  const rootModeRef = useRef(rootMode);
  rootModeRef.current = rootMode;
  const softDeleteRefreshTimersRef = useRef(new Set());
  const objectUrlsRef = useRef(new Set());
  const uploadItemsRef = useRef(uploadItems);
  uploadItemsRef.current = uploadItems;
  const cardsRef = useRef(cards);
  cardsRef.current = cards;
  const galleryItemsRef = useRef(galleryItems);
  galleryItemsRef.current = galleryItems;
  const savingReorderRef = useRef(false);
  const sortingByDateRef = useRef(false);
  const batchBusyRef = useRef(false);
  const batchGeoSavingRef = useRef(false);
  const collageOpenedFromSelectRef = useRef(false);
  const savingAlbumMapRef = useRef(false);
  const mediaActionBusyKeysRef = useRef(new Set());
  const reorderOpSeqRef = useRef(0);
  const sortByDateOpSeqRef = useRef(0);
  const batchOpSeqRef = useRef(0);
  const batchGeoOpSeqRef = useRef(0);
  const saveAlbumMapSeqRef = useRef(0);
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
  const syncedMapCardIdRef = useRef(null);
  const albumMapDirtyRef = useRef(albumMapDirty);
  albumMapDirtyRef.current = albumMapDirty;
  const savedPlacesRef = useRef(savedPlaces);
  savedPlacesRef.current = savedPlaces;
  const lastAutoPlaceLabelRef = useRef('');
  const isMountedRef = useRef(true);

  const acquireMediaActionBusy = useCallback((keys) => {
    const list = Array.isArray(keys)
      ? keys.filter(Boolean)
      : [keys].filter(Boolean);
    if (list.length === 0) return false;
    for (const k of list) {
      if (mediaActionBusyKeysRef.current.has(k)) {
        return false;
      }
    }
    for (const k of list) {
      mediaActionBusyKeysRef.current.add(k);
    }
    if (isMountedRef.current) {
      setMediaActionBusyKey({ type: 'add', keys: list });
    }
    return true;
  }, []);

  const releaseMediaActionBusy = useCallback((keys) => {
    const list = Array.isArray(keys)
      ? keys.filter(Boolean)
      : [keys].filter(Boolean);
    if (list.length === 0) return;
    for (const k of list) {
      mediaActionBusyKeysRef.current.delete(k);
    }
    if (isMountedRef.current) {
      setMediaActionBusyKey({ type: 'delete', keys: list });
    }
  }, []);

  const navigateWithGuard = useCallback(
    (to, options) => {
      if (!confirmLeave()) {
        return;
      }
      if (options !== undefined) {
        nav(to, options);
      } else {
        nav(to);
      }
    },
    [nav],
  );

  const clearSoftDeleteRefreshTimers = useCallback(() => {
    for (const timerId of softDeleteRefreshTimersRef.current) {
      clearTimeout(timerId);
    }
    softDeleteRefreshTimersRef.current.clear();
  }, []);

  const cancelPendingGalleryLoads = useCallback(() => {
    galleryLoadAbortRef.current?.abort();
    galleryLoadAbortRef.current = null;
    galleryLoadSeqRef.current += 1;
    clearSoftDeleteRefreshTimers();
  }, [clearSoftDeleteRefreshTimers]);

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
      reconcilePollAbortRef.current?.abort();
      reconcilePollAbortRef.current = null;
      if (reconcileToastIdRef.current) {
        sileo.dismiss(reconcileToastIdRef.current);
        reconcileToastIdRef.current = null;
      }
      if (uploadHighlightTimerRef.current !== null) {
        window.clearTimeout(uploadHighlightTimerRef.current);
        uploadHighlightTimerRef.current = null;
      }
      if (uploadScrollRafRef.current !== null) {
        window.cancelAnimationFrame(uploadScrollRafRef.current);
        uploadScrollRafRef.current = null;
      }
      clearSoftDeleteRefreshTimers();
      revokeAllTrackedUrls();
    };
  }, [clearSoftDeleteRefreshTimers, revokeAllTrackedUrls]);

  // При смене папки сбрасываем локальную очередь выбора и режим выделения
  useEffect(() => {
    galleryLoadAbortRef.current?.abort();
    galleryLoadAbortRef.current = null;
    galleryLoadSeqRef.current += 1;
    reorderPollAbortRef.current?.abort();
    reorderPollAbortRef.current = null;
    reorderOpSeqRef.current += 1;
    sortByDateOpSeqRef.current += 1;
    batchOpSeqRef.current += 1;
    batchGeoOpSeqRef.current += 1;
    saveAlbumMapSeqRef.current += 1;
    savingReorderRef.current = false;
    sortingByDateRef.current = false;
    batchBusyRef.current = false;
    batchGeoSavingRef.current = false;
    savingAlbumMapRef.current = false;
    if (uploadHighlightTimerRef.current !== null) {
      window.clearTimeout(uploadHighlightTimerRef.current);
      uploadHighlightTimerRef.current = null;
    }
    if (uploadScrollRafRef.current !== null) {
      window.cancelAnimationFrame(uploadScrollRafRef.current);
      uploadScrollRafRef.current = null;
    }
    clearSoftDeleteRefreshTimers();
    revokeAllTrackedUrls();
    uploadItemsRef.current = [];
    setUploadItems([]);
    setUploadHighlight(false);
    galleryItemsRef.current = [];
    setGalleryItems([]);
    setGalleryPendingDeleteItems([]);
    setReorderBaseOrder([]);
    setMediaActionBusyKey('');
    setSavingReorder(false);
    setSortingByDate(false);
    setBatchBusy(false);
    setSelectedKeys(new Set());
    suppressClickUntilRef.current = 0;
    setBatchGeoModalOpen(false);
    setSingleGeoTargetKey(null);
    setBatchGeoPoint(null);
    setBatchGeoSaving(false);
    setCollageModalOpen(false);
    setCollageInitialKeys([]);
    collageOpenedFromSelectRef.current = false;
    setReconcileForceMeta(false);
    setMapSectionOpen(false);
    setAlbumMapDirty(false);
    setSavingAlbumMap(false);
    setEditMapConfig(null);
    syncedMapCardIdRef.current = null;
    lastAutoPlaceLabelRef.current = '';
  }, [targetPathFromUrl, clearSoftDeleteRefreshTimers, revokeAllTrackedUrls]);

  const canUpload = !rootMode && CARD_PATH_RE.test(targetPathFromUrl);

  // Потребляем отложенные файлы, сброшенные drag-and-drop на GalleryView
  useEffect(() => {
    if (!canUpload || !targetPathFromUrl) {
      setHandoffFilesState((prev) =>
        prev.files ? { folderPath: '', files: null } : prev,
      );
      return;
    }
    const pending = consumePendingEditorFiles?.(targetPathFromUrl);
    if (Array.isArray(pending) && pending.length > 0) {
      setHandoffFilesState({
        folderPath: targetPathFromUrl,
        files: pending,
      });
    } else {
      setHandoffFilesState((prev) =>
        prev.folderPath === targetPathFromUrl
          ? prev
          : { folderPath: targetPathFromUrl, files: null },
      );
    }
  }, [canUpload, targetPathFromUrl, consumePendingEditorFiles]);

  // При переходе по ?upload=1 (кнопка «+ Добавить» из просмотра альбома)
  // плавно прокручиваем к секции загрузки, подсвечиваем её и очищаем query-параметр
  useEffect(() => {
    if (rootMode || !canUpload) return;
    const params = new URLSearchParams(location.search);
    if (params.get('upload') !== '1') return;

    params.delete('upload');
    const nextSearch = params.toString();
    const nextUrl = nextSearch
      ? `${location.pathname}?${nextSearch}`
      : location.pathname;
    nav(nextUrl, { replace: true, state: location.state });

    if (uploadScrollRafRef.current !== null) {
      window.cancelAnimationFrame(uploadScrollRafRef.current);
    }
    uploadScrollRafRef.current = window.requestAnimationFrame(() => {
      uploadScrollRafRef.current = null;
      const node = uploadSectionRef.current;
      if (!node || !isMountedRef.current) return;
      const reduceMotion =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      node.scrollIntoView({
        behavior: reduceMotion ? 'auto' : 'smooth',
        block: 'start',
      });
      node.focus?.({ preventScroll: true });
    });

    setUploadHighlight(true);
    if (uploadHighlightTimerRef.current !== null) {
      window.clearTimeout(uploadHighlightTimerRef.current);
    }
    uploadHighlightTimerRef.current = window.setTimeout(() => {
      uploadHighlightTimerRef.current = null;
      if (isMountedRef.current) {
        setUploadHighlight(false);
      }
    }, 1500);
  }, [
    rootMode,
    canUpload,
    location.pathname,
    location.search,
    location.state,
    nav,
  ]);

  // Сброс раскрытого состояния карточек/формы при выходе из корневого /edit
  useEffect(() => {
    if (!rootMode) {
      setSelectedCardId(null);
      setRenamingCardId(null);
      setConfirmDeleteCardId(null);
      setCreateFormOpen(false);
    }
  }, [rootMode]);

  useEffect(() => {
    if (rootMode && createFormOpen) {
      createTitleInputRef.current?.focus();
    }
  }, [rootMode, createFormOpen]);

  useEffect(() => {
    if (!canUpload) return undefined;
    const controller = new AbortController();

    fetch(PLACES_API, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!data || !isMountedRef.current || controller.signal.aborted) {
          return;
        }
        setSavedPlaces(
          sortSavedPlacesList(Array.isArray(data?.places) ? data.places : []),
        );
      })
      .catch(() => {
        // non-fatal: user can still pick coordinates directly on map
      });

    return () => controller.abort();
  }, [canUpload]);

  const handleCreateSavedPlace = useCallback(
    async ({ name, latitude, longitude, radiusM, icon } = {}) => {
      try {
        const res = await csrfFetch(PLACES_API, {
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
          `${PLACES_API}/${encodeURIComponent(placeId)}`,
          {
            method: 'DELETE',
          },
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

  useEffect(() => {
    if (!canUpload) return undefined;
    const controller = new AbortController();

    void (async () => {
      try {
        const requestController = new AbortController();
        const onOuterAbort = () => requestController.abort();
        controller.signal.addEventListener('abort', onOuterAbort, {
          once: true,
        });
        const timeoutId = window.setTimeout(() => {
          requestController.abort();
        }, UPLOAD_CONFIG_TIMEOUT_MS);
        try {
          const res = await fetch(UPLOAD_CONFIG_API, {
            credentials: 'include',
            headers: { Accept: 'application/json' },
            signal: requestController.signal,
          });
          const data = res.ok ? await res.json() : null;
          if (
            !data ||
            !isMountedRef.current ||
            controller.signal.aborted ||
            requestController.signal.aborted
          ) {
            return;
          }
          const normalized = normalizeUploadConfigPatch(
            data,
            DEFAULT_UPLOAD_CONFIG,
          );
          setUploadConfig({
            ...normalized,
            accept: buildAcceptFromConfig(
              normalized.imageExtensions,
              normalized.videoExtensions,
            ),
          });
        } finally {
          window.clearTimeout(timeoutId);
          controller.signal.removeEventListener('abort', onOuterAbort);
        }
      } catch {
        // используем значения по умолчанию
      } finally {
        if (isMountedRef.current && !controller.signal.aborted) {
          setUploadConfigLoaded(true);
        }
      }
    })();

    return () => controller.abort();
  }, [canUpload]);

  const handleConsumeInitialFiles = useCallback(() => {
    setHandoffFilesState((prev) =>
      prev.files ? { folderPath: '', files: null } : prev,
    );
  }, []);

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
      const queueLimit =
        uploadConfig.maxQueueFiles > 0
          ? uploadConfig.maxQueueFiles
          : MAX_QUEUE_FILES;
      const remaining = Math.max(0, queueLimit - currentItems.length);
      let acceptedCandidates = validCandidates;
      if (validCandidates.length > remaining) {
        acceptedCandidates = validCandidates.slice(0, remaining);
        warnings.push(t('upload.warnMaxFiles', { max: queueLimit }));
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
          void clearAllOfflineCaches({ preserveShell: true });
          nav('/login?reason=expired', { replace: true });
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
                existing.category !== prevBase.category;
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
          void clearAllOfflineCaches({ preserveShell: true });
          nav('/login?reason=expired', { replace: true });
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

  const cardTitleByPath = useMemo(() => {
    const map = new Map();
    for (const card of cards) {
      const clean = normalizeAlbumPath(card?.path);
      if (clean && card?.title) {
        map.set(clean, card.title);
      }
    }
    return map;
  }, [cards]);

  const activeCard = useMemo(() => {
    if (!targetPathFromUrl) {
      return null;
    }
    return cards.find((card) => card.path === targetPathFromUrl) || null;
  }, [cards, targetPathFromUrl]);

  useEffect(() => {
    const nextId = activeCard?.id ?? null;
    if (nextId !== syncedMapCardIdRef.current) {
      syncedMapCardIdRef.current = nextId;
      setAlbumMapForm(toAlbumMapForm(activeCard));
      setAlbumMapDirty(false);
      return;
    }
    if (activeCard && !albumMapDirtyRef.current) {
      setAlbumMapForm(toAlbumMapForm(activeCard));
    }
  }, [activeCard]);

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

  const setEditField = useCallback((cardId, field, value) => {
    setEditForms((prev) => ({
      ...prev,
      [cardId]: {
        ...prev[cardId],
        [field]: value,
      },
    }));
  }, []);

  const toggleCardUrlOpen = useCallback((cardId) => {
    setOpenUrlCardIds((prev) => {
      const next = new Set(prev);
      if (next.has(cardId)) {
        next.delete(cardId);
      } else {
        next.add(cardId);
      }
      return next;
    });
  }, []);

  const resetCardDraftForm = useCallback((cardId) => {
    const serverCard = cardsRef.current.find((c) => c.id === cardId);
    if (serverCard) {
      setEditForms((prev) => ({
        ...prev,
        [cardId]: toEditForm(serverCard),
      }));
    }
    setOpenUrlCardIds((prev) => {
      if (!prev.has(cardId)) return prev;
      const next = new Set(prev);
      next.delete(cardId);
      return next;
    });
  }, []);

  const handleCloseCreateForm = useCallback(() => {
    if (creatingCardRef.current) return;
    setCreateFormOpen(false);
    setCreateForm({
      year: String(new Date().getFullYear()),
      category: '',
      title: '',
    });
    setCreateSlugManual(false);
    setCreateUrlOpen(false);
  }, []);

  const handleToggleCreateForm = useCallback(() => {
    if (createFormOpen) {
      handleCloseCreateForm();
      return;
    }
    if (renamingCardId !== null) {
      resetCardDraftForm(renamingCardId);
      setRenamingCardId(null);
    }
    setConfirmDeleteCardId(null);
    setSelectedCardId(null);
    setCreateFormOpen(true);
  }, [
    createFormOpen,
    handleCloseCreateForm,
    renamingCardId,
    resetCardDraftForm,
  ]);

  const handleToggleSelectCard = useCallback(
    (cardId) => {
      if (selectedCardId === cardId) {
        if (renamingCardId === cardId) {
          resetCardDraftForm(cardId);
          setRenamingCardId(null);
        }
        if (confirmDeleteCardId === cardId) {
          setConfirmDeleteCardId(null);
        }
        setSelectedCardId(null);
        return;
      }
      if (renamingCardId !== null && renamingCardId !== cardId) {
        resetCardDraftForm(renamingCardId);
        setRenamingCardId(null);
      }
      setConfirmDeleteCardId(null);
      setSelectedCardId(cardId);
    },
    [selectedCardId, renamingCardId, confirmDeleteCardId, resetCardDraftForm],
  );

  const handleStartRenameCard = useCallback(
    (card) => {
      if (!card) return;
      if (renamingCardId !== null && renamingCardId !== card.id) {
        resetCardDraftForm(renamingCardId);
      }
      setEditForms((prev) => ({
        ...prev,
        [card.id]: toEditForm(card),
      }));
      setConfirmDeleteCardId(null);
      setSelectedCardId(card.id);
      setRenamingCardId(card.id);
    },
    [renamingCardId, resetCardDraftForm],
  );

  const handleCancelRenameCard = useCallback(
    (card) => {
      if (!card) return;
      resetCardDraftForm(card.id);
      setRenamingCardId((prev) => (prev === card.id ? null : prev));
    },
    [resetCardDraftForm],
  );

  useEffect(() => {
    if (
      !rootMode ||
      (confirmDeleteCardId === null &&
        renamingCardId === null &&
        selectedCardId === null &&
        !createFormOpen)
    ) {
      return undefined;
    }
    const onKeyDown = (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented) {
        return;
      }
      if (confirmDeleteCardId !== null) {
        event.preventDefault();
        setConfirmDeleteCardId(null);
        return;
      }
      if (renamingCardId !== null) {
        event.preventDefault();
        resetCardDraftForm(renamingCardId);
        setRenamingCardId(null);
        return;
      }
      if (selectedCardId !== null) {
        event.preventDefault();
        setSelectedCardId(null);
        return;
      }
      if (createFormOpen && !creatingCardRef.current) {
        event.preventDefault();
        handleCloseCreateForm();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [
    rootMode,
    confirmDeleteCardId,
    renamingCardId,
    selectedCardId,
    createFormOpen,
    resetCardDraftForm,
    handleCloseCreateForm,
  ]);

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
    if (creatingCard || creatingCardRef.current) {
      return;
    }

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

      const payload = {
        path,
        year: Number(year),
        title,
      };

      creatingCardRef.current = true;
      setCreatingCard(true);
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
      if (isMountedRef.current) {
        setCreateForm((prev) => ({
          ...prev,
          category: '',
          title: '',
        }));
        setCreateSlugManual(false);
        setCreateUrlOpen(false);
        setCreateFormOpen(false);
      }

      await loadCards();
      if (isMountedRef.current) {
        nav(`/edit/${createdPath}`, { state: { from: 'edit-list' } });
      }
    } catch (err) {
      notifyError(err, t('galleryList.createError'));
    } finally {
      creatingCardRef.current = false;
      if (isMountedRef.current) {
        setCreatingCard(false);
      }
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

    return {
      path,
      year: Number(year),
      title,
    };
  };

  const handleSaveCard = async (card) => {
    if (busyCardId !== null || busyCardIdRef.current !== null) {
      return;
    }

    try {
      busyCardIdRef.current = card.id;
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
      if (isMountedRef.current) {
        setRenamingCardId((prev) => (prev === card.id ? null : prev));
        setOpenUrlCardIds((prev) => {
          if (!prev.has(card.id)) return prev;
          const next = new Set(prev);
          next.delete(card.id);
          return next;
        });
      }
      await loadCards({ resetCardIds: [card.id] });

      if (
        isMountedRef.current &&
        targetPathFromUrl === oldPath &&
        oldPath !== payload.path
      ) {
        nav(`/edit/${normalizeAlbumPath(payload.path)}`, {
          state: location.state,
        });
      }
    } catch (err) {
      notifyError(err, t('galleryEdit.saveAlbumError'));
    } finally {
      busyCardIdRef.current = null;
      if (isMountedRef.current) {
        setBusyCardId(null);
      }
    }
  };

  const handleDeleteCard = async (card) => {
    if (busyCardId !== null || busyCardIdRef.current !== null) {
      return;
    }

    try {
      busyCardIdRef.current = card.id;
      setBusyCardId(card.id);
      const res = await csrfFetch(`${CARDS_API}/${card.id}`, {
        method: 'DELETE',
      });
      const { status } = await parseApiResponse(
        res,
        t('galleryEdit.deleteAlbumError'),
      );
      setConfirmDeleteCardId(null);
      setSelectedCardId((prev) => (prev === card.id ? null : prev));
      setRenamingCardId((prev) => (prev === card.id ? null : prev));
      invalidateAllGalleryCaches();
      notify({
        status,
        message: t('galleryEdit.albumDeletedMessage', { path: card.path }),
      });

      if (isMountedRef.current && targetPathFromUrl === card.path) {
        nav('/edit');
      }
      await loadCards();
    } catch (err) {
      notifyError(err, t('galleryEdit.deleteAlbumError'));
    } finally {
      busyCardIdRef.current = null;
      if (isMountedRef.current) {
        setBusyCardId(null);
      }
    }
  };

  const commitAlbumReorder = useCallback(
    async (fromIndex, toIndex) => {
      if (
        busyCardId !== null ||
        busyCardIdRef.current !== null ||
        reorderingAlbums ||
        reorderingAlbumsRef.current
      ) {
        return;
      }
      const prevCards = sortedCards;
      if (
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= prevCards.length ||
        toIndex >= prevCards.length ||
        fromIndex === toIndex
      ) {
        return;
      }

      const { nextCards } = applyOptimisticAlbumOrder(
        prevCards,
        fromIndex,
        toIndex,
      );
      const payload = buildAlbumReorderPayload(nextCards);

      reorderingAlbumsRef.current = true;
      setCards(nextCards);
      setReorderingAlbums(true);
      try {
        const res = await csrfFetch(CARDS_REORDER_API, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        const { data } = await parseApiResponse(
          res,
          tRef.current('edit.reorderAlbumsError'),
        );
        if (!isMountedRef.current) return;
        if (Array.isArray(data?.cards) && data.cards.length > 0) {
          setCards((cur) => mergeServerReorderedCards(cur, data.cards));
        }
        invalidateAllGalleryCaches();
        notify({
          status: 'success',
          message: tRef.current('edit.reorderAlbumsSaved'),
        });
      } catch (err) {
        if (!isMountedRef.current) return;
        setCards(prevCards);
        notifyError(err, tRef.current('edit.reorderAlbumsError'));
      } finally {
        reorderingAlbumsRef.current = false;
        if (isMountedRef.current) {
          setReorderingAlbums(false);
        }
      }
    },
    [busyCardId, csrfFetch, reorderingAlbums, sortedCards],
  );

  const handleAlbumDragEnd = useCallback(
    (event) => {
      if (
        reorderingAlbums ||
        reorderingAlbumsRef.current ||
        busyCardId !== null ||
        busyCardIdRef.current !== null ||
        event?.canceled ||
        !event?.operation?.target
      ) {
        return;
      }
      const resolved = resolveAlbumDragIndices(
        sortedCards,
        event?.operation?.source,
        event?.operation?.target,
      );
      if (!resolved) {
        return;
      }
      void commitAlbumReorder(resolved.fromIndex, resolved.toIndex);
    },
    [busyCardId, commitAlbumReorder, reorderingAlbums, sortedCards],
  );

  const handleCreateCardFromPath = async () => {
    if (creatingCard || creatingCardRef.current) {
      return;
    }
    if (!CARD_PATH_RE.test(targetPathFromUrl)) {
      notify({
        status: 'warning',
        message: t('galleryEdit.invalidUrlPath'),
      });
      return;
    }

    const [, category = ''] = targetPathFromUrl.split('/');
    creatingCardRef.current = true;
    setCreatingCard(true);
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
    } finally {
      creatingCardRef.current = false;
      if (isMountedRef.current) {
        setCreatingCard(false);
      }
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
      createFormOpen &&
      (createForm.title.trim() !== '' || createForm.category.trim() !== '')
    ) {
      return true;
    }
    if (renamingCardId !== null) {
      const card = cards.find((entry) => entry.id === renamingCardId);
      const form = card ? editForms[card.id] : null;
      if (card && form) {
        const base = toEditForm(card);
        return (
          form.title !== base.title ||
          form.year !== base.year ||
          form.category !== base.category
        );
      }
    }
    return false;
  }, [rootMode, createFormOpen, createForm, renamingCardId, cards, editForms]);

  // Защищаем несохранённые правки карточек на корневом экране,
  // а внутри альбома — несохранённый порядок, настройки карты и неотправленные файлы;
  // после нажатия «Загрузить» загрузка живёт глобально в UploadContext.
  useUnsavedGuard(
    rootMode
      ? rootFormsDirty
      : reorderDirty || uploadItems.length > 0 || albumMapDirty,
  );

  const loadGalleryItems = useCallback(
    async ({ silent = false } = {}) => {
      if (
        silent &&
        (reorderDirtyRef.current ||
          mediaActionBusyKeysRef.current.size > 0 ||
          batchBusyRef.current ||
          batchGeoSavingRef.current ||
          savingReorderRef.current ||
          sortingByDateRef.current)
      ) {
        return;
      }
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
            includeHiddenGeo: '1',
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
            void clearAllOfflineCaches({ preserveShell: true });
            nav('/login?reason=expired', { replace: true });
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
          if (!continuationToken && data?.mapConfig !== undefined) {
            setEditMapConfig(data.mapConfig ?? null);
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

        // При тихой фоновой синхронизации не затираем несохранённый drag-порядок,
        // корзину или результаты активных медиа-мутаций
        if (
          silent &&
          (reorderDirtyRef.current ||
            mediaActionBusyKeysRef.current.size > 0 ||
            batchBusyRef.current ||
            batchGeoSavingRef.current ||
            savingReorderRef.current ||
            sortingByDateRef.current)
        ) {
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

  const pollReconcileStatus = useCallback(
    async (statusKey, prefix, loadingToastId = null) => {
      reconcilePollAbortRef.current?.abort();
      const controller = new AbortController();
      reconcilePollAbortRef.current = controller;
      if (loadingToastId) {
        reconcileToastIdRef.current = loadingToastId;
      }

      const dismissLoadingToast = () => {
        if (loadingToastId) {
          sileo.dismiss(loadingToastId);
          if (reconcileToastIdRef.current === loadingToastId) {
            reconcileToastIdRef.current = null;
          }
        }
      };

      try {
        for (let attempt = 0; attempt < RECONCILE_POLL_ATTEMPTS; attempt += 1) {
          if (!isMountedRef.current || controller.signal.aborted) {
            return;
          }

          const res = await fetch(
            `${RECONCILE_STATUS_API}?statusKey=${encodeURIComponent(statusKey)}`,
            {
              credentials: 'include',
              headers: { Accept: 'application/json' },
              signal: controller.signal,
            },
          );

          if (!isMountedRef.current || controller.signal.aborted) {
            return;
          }

          if (res.status === 401) {
            invalidateSessionCache();
            invalidateAllGalleryCaches();
            void clearAllOfflineCaches({ preserveShell: true });
            nav('/login?reason=expired', { replace: true });
            return;
          }
          if (res.status === 403) {
            reconcileActiveRef.current = false;
            setReconcileState(null);
            return;
          }
          if (res.status === 404 && attempt < 5) {
            await sleep(RECONCILE_POLL_DELAY_MS, controller.signal);
            continue;
          }

          const { data } = await parseApiResponse(
            res,
            tRef.current('edit.reconcileError'),
          );
          if (!isMountedRef.current || controller.signal.aborted) {
            return;
          }

          const parsed = parseReconcileStatusPayload(data);
          const progressText = formatReconcileMetricsText(parsed, tRef.current);

          if (parsed.status === 'done' || parsed.status === 'completed') {
            reconcileActiveRef.current = false;
            setReconcileState(null);
            dismissLoadingToast();
            invalidateAllGalleryCaches();
            const doneSummary = formatReconcileMetricsText(
              parsed,
              tRef.current,
              { done: true },
            );
            notify({
              status: 'success',
              title: tRef.current('common.done'),
              message: doneSummary,
            });
            void loadCards();
            if (
              !rootModeRef.current &&
              activeFolderPathRef.current === prefix
            ) {
              void loadGalleryItems({ silent: true });
            }
            return;
          }

          if (parsed.status === 'error' || parsed.status === 'failed') {
            reconcileActiveRef.current = false;
            setReconcileState(null);
            dismissLoadingToast();
            notifyError(
              new Error(parsed.error || tRef.current('edit.reconcileError')),
              tRef.current('edit.reconcileError'),
            );
            return;
          }

          setReconcileState({
            active: true,
            prefix,
            statusKey,
            ...parsed,
          });

          if (loadingToastId) {
            sileo.show({
              id: loadingToastId,
              type: 'loading',
              title: tRef.current('edit.reconcileButton'),
              description: progressText,
              duration: null,
            });
          }

          await sleep(RECONCILE_POLL_DELAY_MS, controller.signal);
        }

        if (isMountedRef.current && !controller.signal.aborted) {
          reconcileActiveRef.current = false;
          setReconcileState(null);
          dismissLoadingToast();
          notify({
            status: 'info',
            message: tRef.current('galleryEdit.reconcileBackgroundNote'),
          });
        }
      } catch (err) {
        if (err?.name === 'AbortError' || controller.signal.aborted) {
          return;
        }
        if (isMountedRef.current) {
          reconcileActiveRef.current = false;
          setReconcileState(null);
          notifyError(err, tRef.current('edit.reconcileError'));
        }
      } finally {
        dismissLoadingToast();
        if (reconcilePollAbortRef.current === controller) {
          reconcilePollAbortRef.current = null;
          reconcileActiveRef.current = false;
        }
      }
    },
    [loadCards, loadGalleryItems, nav],
  );

  const checkActiveReconcile = useCallback(async () => {
    if (!isAdmin) {
      return;
    }
    try {
      const res = await fetch(RECONCILE_ACTIVE_API, {
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (!isMountedRef.current || !res.ok) {
        return;
      }
      const data = await res.json().catch(() => null);
      if (!isMountedRef.current || !data?.active || !data?.job?.statusKey) {
        return;
      }
      const jobPrefix = normalizeAlbumPath(
        data.job.prefix || data.job.folderPath || '',
      );
      const statusKey = String(data.job.statusKey || '').trim();
      if (!statusKey) {
        return;
      }
      reconcileActiveRef.current = true;
      setReconcileState({
        active: true,
        prefix: jobPrefix,
        statusKey,
        status: 'running',
        processed: 0,
        total: 0,
        created: 0,
      });
      void pollReconcileStatus(statusKey, jobPrefix, null);
    } catch {
      // не прерываем работу редактора при ошибке проверки активного reconcile
    }
  }, [isAdmin, pollReconcileStatus]);

  useEffect(() => {
    if (!isAdmin) {
      return;
    }
    void checkActiveReconcile();
  }, [isAdmin, checkActiveReconcile]);

  const handleStartReconcile = useCallback(
    async (rawPrefix, { forceMetadataScan = false } = {}) => {
      if (!isAdmin || reconcileState?.active || reconcileActiveRef.current) {
        return;
      }
      const prefix = normalizeAlbumPath(rawPrefix);
      if (!CARD_PATH_RE.test(prefix)) {
        return;
      }
      reconcileActiveRef.current = true;
      const loadingToastId = notifyLoading(
        tRef.current('edit.reconcileStarted'),
      );
      reconcileToastIdRef.current = loadingToastId;
      setReconcileState({
        active: true,
        prefix,
        statusKey: '',
        status: 'queued',
        processed: 0,
        total: 0,
        created: 0,
      });

      try {
        const res = await csrfFetch(RECONCILE_API, {
          method: 'POST',
          body: JSON.stringify({
            prefix,
            folderPath: prefix,
            forceMetadataScan: Boolean(forceMetadataScan),
          }),
        });

        if (res.status === 409) {
          sileo.dismiss(loadingToastId);
          if (reconcileToastIdRef.current === loadingToastId) {
            reconcileToastIdRef.current = null;
          }
          reconcileActiveRef.current = false;
          if (isMountedRef.current) {
            setReconcileState(null);
            notify({
              status: 'warning',
              message: tRef.current('edit.reconcileConflict'),
            });
            void checkActiveReconcile();
          }
          return;
        }

        const { data } = await parseApiResponse(
          res,
          tRef.current('edit.reconcileError'),
        );
        if (!isMountedRef.current) {
          reconcileActiveRef.current = false;
          sileo.dismiss(loadingToastId);
          return;
        }

        const statusKey = String(data?.statusKey || '').trim();
        if (!statusKey) {
          reconcileActiveRef.current = false;
          sileo.dismiss(loadingToastId);
          setReconcileState(null);
          notify({
            status: 'success',
            message: tRef.current('edit.reconcileDone'),
          });
          void loadCards();
          if (!rootModeRef.current && activeFolderPathRef.current === prefix) {
            void loadGalleryItems({ silent: true });
          }
          return;
        }

        setReconcileState({
          active: true,
          prefix,
          statusKey,
          status: 'queued',
          processed: 0,
          total: 0,
          created: 0,
        });
        void pollReconcileStatus(statusKey, prefix, loadingToastId);
      } catch (err) {
        reconcileActiveRef.current = false;
        sileo.dismiss(loadingToastId);
        if (reconcileToastIdRef.current === loadingToastId) {
          reconcileToastIdRef.current = null;
        }
        if (isMountedRef.current) {
          setReconcileState(null);
          if (err?.httpStatus === 409) {
            notify({
              status: 'warning',
              message: tRef.current('edit.reconcileConflict'),
            });
            void checkActiveReconcile();
          } else {
            notifyError(err, tRef.current('edit.reconcileError'));
          }
        }
      }
    },
    [
      checkActiveReconcile,
      csrfFetch,
      isAdmin,
      loadCards,
      loadGalleryItems,
      pollReconcileStatus,
      reconcileState?.active,
    ],
  );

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

  const handleMediaDragStart = useCallback(() => {
    suppressClickUntilRef.current = Number.MAX_SAFE_INTEGER;
  }, []);

  const handleDragEnd = useCallback(
    (event) => {
      suppressClickUntilRef.current = Date.now() + 250;
      if (
        savingReorder ||
        sortingByDate ||
        batchBusy ||
        batchGeoSaving ||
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
    [batchBusy, batchGeoSaving, savingReorder, sortingByDate],
  );

  const handleKeyboardMediaMove = useCallback((fromIndex, toIndex) => {
    if (
      savingReorderRef.current ||
      sortingByDateRef.current ||
      batchBusyRef.current ||
      batchGeoSavingRef.current ||
      mediaActionBusyKeysRef.current.size > 0
    ) {
      return;
    }
    setGalleryItems((prev) => {
      if (
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= prev.length ||
        toIndex >= prev.length ||
        fromIndex === toIndex
      ) {
        return prev;
      }
      return moveArrayItem(prev, fromIndex, toIndex);
    });
  }, []);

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
            void clearAllOfflineCaches({ preserveShell: true });
            nav('/login?reason=expired', { replace: true });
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
      clearSoftDeleteRefreshTimers();
      for (const delayMs of SOFT_DELETE_SYNC_DELAYS_MS) {
        const timerId = window.setTimeout(() => {
          softDeleteRefreshTimersRef.current.delete(timerId);
          if (
            !isMountedRef.current ||
            activeFolderPathRef.current !== folderPath ||
            reorderDirtyRef.current ||
            mediaActionBusyKeysRef.current.size > 0 ||
            batchBusyRef.current ||
            batchGeoSavingRef.current
          ) {
            return;
          }
          void loadGalleryItems({ silent: true });
        }, delayMs);
        softDeleteRefreshTimersRef.current.add(timerId);
      }
    },
    [clearSoftDeleteRefreshTimers, loadGalleryItems],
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
      if (
        !targetKey ||
        savingReorderRef.current ||
        sortingByDateRef.current ||
        batchBusyRef.current ||
        batchGeoSavingRef.current
      ) {
        return;
      }

      const isUndoCall = Boolean(restoreKeyOverride);
      const folderSnapshot = folderOverride || activeFolderPathRef.current;
      const preserveCurrentOrder = reorderDirtyRef.current;
      const restoredKey = unwrapSoftDeletedPreviewKey(item?.key || targetKey);
      const targetCanonicalBase = extractCanonicalMediaBase(targetKey);
      const busyKeys = Array.from(
        new Set([item?.key, targetKey, restoredKey].filter(Boolean)),
      );

      if (!acquireMediaActionBusy(busyKeys)) {
        return;
      }

      cancelPendingGalleryLoads();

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

      let needsSilentResync = false;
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
            needsSilentResync = true;
          }
        }
        notifyError(err, tRef.current('galleryEdit.restoreFromTrashError'));
      } finally {
        releaseMediaActionBusy(busyKeys);
        if (
          needsSilentResync &&
          isMountedRef.current &&
          activeFolderPathRef.current === folderSnapshot
        ) {
          void loadGalleryItems({ silent: true });
        }
      }
    },
    [
      acquireMediaActionBusy,
      cancelPendingGalleryLoads,
      loadGalleryItems,
      releaseMediaActionBusy,
      scheduleSilentSoftDeleteSync,
      sendRestoreWithRetry,
    ],
  );

  const handleRestoreRootPendingItem = useCallback(
    async (item) => {
      const folderPath = normalizeAlbumPath(item?.folderPath);
      const targetKey = item?.restoreKey || item?.key;
      if (!folderPath || !targetKey) return;
      if (!acquireMediaActionBusy([targetKey])) return;

      try {
        await sendRestoreWithRetry(MEDIA_SOFT_DELETE_API, {
          path: folderPath,
          key: targetKey,
          action: 'restore',
        });
        invalidateGalleryFolderCache(folderPath);
        if (isMountedRef.current) {
          setRootPendingDeleteItems((prev) =>
            prev.filter((entry) => entry.key !== item.key),
          );
          void loadCards();
        }
        notify({
          status: 'success',
          title: tRef.current('galleryView.restoredTitle'),
          message: tRef.current('galleryView.restoredMessage'),
        });
      } catch (err) {
        if (isMountedRef.current) {
          notifyError(err, tRef.current('galleryEdit.restoreFromTrashError'));
        }
      } finally {
        releaseMediaActionBusy([targetKey]);
      }
    },
    [
      acquireMediaActionBusy,
      loadCards,
      releaseMediaActionBusy,
      sendRestoreWithRetry,
    ],
  );

  // 1-клик «По дате съёмки» авто-сортировка
  const handleSortByDate = async () => {
    if (
      !canUpload ||
      galleryItems.length === 0 ||
      savingReorder ||
      savingReorderRef.current ||
      sortingByDate ||
      sortingByDateRef.current ||
      batchBusy ||
      batchBusyRef.current ||
      batchGeoSaving ||
      batchGeoSavingRef.current ||
      mediaActionBusyKeysRef.current.size > 0
    ) {
      return;
    }

    const folderSnapshot = targetPathFromUrl;
    const sortSeq = ++sortByDateOpSeqRef.current;
    sortingByDateRef.current = true;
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
      if (sortByDateOpSeqRef.current === sortSeq) {
        sortingByDateRef.current = false;
        if (isMountedRef.current) {
          setSortingByDate(false);
        }
      }
      sileo.dismiss(loadingToastId);
    }
  };

  // Выделение медиафайлов по тапу (всегда доступно без отдельного переключателя режима)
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
  }, []);

  useEffect(() => {
    if (selectedKeys.size === 0 || batchGeoModalOpen || collageModalOpen) {
      return undefined;
    }
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        handleClearSelection();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [
    selectedKeys.size,
    batchGeoModalOpen,
    collageModalOpen,
    handleClearSelection,
  ]);

  const handleOpenBatchGeoModal = useCallback(() => {
    if (selectedKeys.size === 0 || batchBusy || batchGeoSaving) {
      return;
    }
    let initialPoint = null;
    let singleKey = null;
    if (selectedKeys.size === 1) {
      const onlyKey = Array.from(selectedKeys)[0];
      singleKey = onlyKey;
      const match = galleryItemsRef.current.find(
        (entry) => entry.key === onlyKey,
      );
      if (match && hasTileGpsCoords(match)) {
        initialPoint = {
          lat: Number(match.latitude),
          lon: Number(match.longitude),
        };
      }
    }
    setSingleGeoTargetKey(singleKey);
    setBatchGeoPoint(initialPoint);
    setBatchGeoModalOpen(true);
  }, [selectedKeys, batchBusy, batchGeoSaving]);

  const handleCloseBatchGeoModal = useCallback(() => {
    if (batchGeoSaving) return;
    setBatchGeoModalOpen(false);
    setSingleGeoTargetKey(null);
    setBatchGeoPoint(null);
  }, [batchGeoSaving]);

  useDialogA11y({
    open: batchGeoModalOpen,
    containerRef: batchGeoDialogRef,
    initialFocusRef: batchGeoCloseRef,
    onClose: handleCloseBatchGeoModal,
    canClose: !batchGeoSaving,
    closeOnEscape: true,
  });

  const handleSubmitBatchGeo = useCallback(
    async ({ clear = false } = {}) => {
      const keys = singleGeoTargetKey
        ? [singleGeoTargetKey]
        : Array.from(selectedKeys);
      if (
        !canUpload ||
        keys.length === 0 ||
        batchBusy ||
        batchBusyRef.current ||
        batchGeoSaving ||
        batchGeoSavingRef.current ||
        savingReorderRef.current ||
        sortingByDateRef.current ||
        mediaActionBusyKeysRef.current.size > 0
      ) {
        return;
      }
      if (
        !clear &&
        (!batchGeoPoint ||
          !isValidAlbumMapCoords(batchGeoPoint.lat, batchGeoPoint.lon))
      ) {
        return;
      }

      const folderSnapshot = targetPathFromUrl;
      const geoSeq = ++batchGeoOpSeqRef.current;
      const chunks = chunkArray(keys, MAX_BATCH_GEO_KEYS);
      batchGeoSavingRef.current = true;
      cancelPendingGalleryLoads();
      setBatchGeoSaving(true);

      let totalUpdated = 0;
      const succeededKeys = [];
      let appliedLat = clear
        ? null
        : Number(Number(batchGeoPoint.lat).toFixed(6));
      let appliedLon = clear
        ? null
        : Number(Number(batchGeoPoint.lon).toFixed(6));
      let latestGeoCount = null;
      let chunkError = null;

      try {
        for (const chunk of chunks) {
          const payload = buildBatchGeoPayload({
            folderPath: folderSnapshot,
            keys: chunk,
            latitude: clear ? null : batchGeoPoint.lat,
            longitude: clear ? null : batchGeoPoint.lon,
          });
          const res = await csrfFetch(BATCH_MEDIA_LOCATION_API, {
            method: 'POST',
            body: JSON.stringify(payload),
          });
          const { data } = await parseApiResponse(
            res,
            tRef.current('edit.batchGeoError'),
          );
          const count = Math.max(
            0,
            Math.floor(Number(data?.updatedCount ?? chunk.length) || 0),
          );
          totalUpdated += count;
          succeededKeys.push(...chunk);
          if (clear) {
            appliedLat = null;
            appliedLon = null;
          } else if (isValidAlbumMapCoords(data?.latitude, data?.longitude)) {
            appliedLat = Number(data.latitude);
            appliedLon = Number(data.longitude);
          }
          if (Number.isFinite(Number(data?.geoCount))) {
            latestGeoCount = Math.max(0, Math.floor(Number(data.geoCount)));
          }
        }
      } catch (err) {
        chunkError = err;
      }

      try {
        if (succeededKeys.length > 0) {
          invalidateGalleryFolderCache(folderSnapshot);
          if (
            isMountedRef.current &&
            activeFolderPathRef.current === folderSnapshot
          ) {
            cancelPendingGalleryLoads();
            const nextItems = applyBatchGeoToItems(
              galleryItemsRef.current,
              succeededKeys,
              appliedLat,
              appliedLon,
            );
            galleryItemsRef.current = nextItems;
            setGalleryItems(nextItems);
            const computedGeoCount =
              latestGeoCount !== null
                ? latestGeoCount
                : nextItems.filter((item) => hasTileGpsCoords(item)).length;
            setCards((prev) =>
              prev.map((card) =>
                card.path === folderSnapshot
                  ? { ...card, geoCount: computedGeoCount }
                  : card,
              ),
            );
          }
        }

        if (chunkError) {
          if (isMountedRef.current) {
            notifyError(chunkError, tRef.current('edit.batchGeoError'));
          }
          return;
        }

        if (isMountedRef.current) {
          if (activeFolderPathRef.current === folderSnapshot) {
            setBatchGeoModalOpen(false);
            setBatchGeoPoint(null);
            setSelectedKeys(new Set());
            setSingleGeoTargetKey(null);
          }
          notify({
            status: 'success',
            message: tRef.current(
              clear ? 'edit.batchGeoCleared' : 'edit.batchGeoApplied',
              { count: totalUpdated || succeededKeys.length },
            ),
          });
        }
      } finally {
        if (batchGeoOpSeqRef.current === geoSeq) {
          batchGeoSavingRef.current = false;
          if (isMountedRef.current) {
            setBatchGeoSaving(false);
          }
        }
      }
    },
    [
      batchBusy,
      batchGeoPoint,
      batchGeoSaving,
      cancelPendingGalleryLoads,
      canUpload,
      csrfFetch,
      selectedKeys,
      singleGeoTargetKey,
      targetPathFromUrl,
    ],
  );

  const handleUndoBatchSoftDelete = useCallback(
    async (
      folderSnapshot,
      deletedEntries,
      deletedKeys,
      { preserveOrder = false } = {},
    ) => {
      if (
        savingReorderRef.current ||
        sortingByDateRef.current ||
        batchBusyRef.current ||
        batchGeoSavingRef.current ||
        mediaActionBusyKeysRef.current.size > 0
      ) {
        return;
      }
      const normalizedEntries = (
        Array.isArray(deletedEntries) ? deletedEntries : []
      )
        .map((entry) =>
          entry && typeof entry === 'object' && 'item' in entry
            ? { item: entry.item, originalIndex: entry.originalIndex }
            : { item: entry, originalIndex: -1 },
        )
        .filter((entry) => Boolean(entry.item?.key));
      const originalItems = normalizedEntries.map(({ item }) => item);
      if (originalItems.length === 0) {
        return;
      }

      const batchSeq = ++batchOpSeqRef.current;
      batchBusyRef.current = true;
      cancelPendingGalleryLoads();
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
      const preserveCurrentOrder =
        reorderDirtyRef.current || Boolean(preserveOrder);

      if (
        isMountedRef.current &&
        activeFolderPathRef.current === folderSnapshot
      ) {
        const restoredEntries = normalizedEntries.map(
          ({ item, originalIndex }) => ({
            originalIndex,
            item: {
              ...item,
              isPendingDeletion: false,
              deleteDaysLeft: null,
              deleteDueAt: null,
              optimisticPending: true,
            },
          }),
        );
        const restored = restoredEntries.map(({ item }) => item);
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
            ? restoreItemsAtOriginalIndices(filtered, restoredEntries)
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

      let needsSilentResync = false;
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
            needsSilentResync = true;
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
          needsSilentResync = true;
        }
      } finally {
        if (batchOpSeqRef.current === batchSeq) {
          batchBusyRef.current = false;
          if (isMountedRef.current) {
            setBatchBusy(false);
          }
        }
        if (
          needsSilentResync &&
          isMountedRef.current &&
          activeFolderPathRef.current === folderSnapshot
        ) {
          void loadGalleryItems({ silent: true });
        }
      }
    },
    [
      cancelPendingGalleryLoads,
      csrfFetch,
      loadGalleryItems,
      scheduleSilentSoftDeleteSync,
      t,
    ],
  );

  const handleBatchSoftDelete = async () => {
    if (
      !canUpload ||
      selectedKeys.size === 0 ||
      batchBusy ||
      batchBusyRef.current ||
      batchGeoSaving ||
      batchGeoSavingRef.current ||
      savingReorder ||
      savingReorderRef.current ||
      sortingByDate ||
      sortingByDateRef.current ||
      mediaActionBusyKeysRef.current.size > 0
    ) {
      return;
    }

    const folderSnapshot = targetPathFromUrl;
    const wasReorderDirty = reorderDirtyRef.current;
    const chosenSet = new Set(selectedKeys);
    const chosenEntries = galleryItems
      .map((item, originalIndex) => ({ item, originalIndex }))
      .filter(({ item }) => chosenSet.has(item.key));
    if (chosenEntries.length === 0) {
      return;
    }
    const chosenItems = chosenEntries.map(({ item }) => item);
    const originalIndexByKey = new Map(
      chosenEntries.map(({ item, originalIndex }) => [item.key, originalIndex]),
    );

    const batchSeq = ++batchOpSeqRef.current;
    batchBusyRef.current = true;
    cancelPendingGalleryLoads();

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
        const failedEntries = chosenEntries.filter(
          ({ item }) => !succeededKeySet.has(item.key),
        );
        const failedItems = failedEntries.map(({ item }) => item);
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
        if (failedEntries.length > 0) {
          setGalleryItems((prev) => {
            const existing = new Set(prev.map((it) => it.key));
            const restoredFailedEntries = failedEntries.filter(
              ({ item }) => !existing.has(item.key),
            );
            if (wasReorderDirty || reorderDirtyRef.current) {
              return restoreItemsAtOriginalIndices(prev, restoredFailedEntries);
            }
            return sortByMediaKeyOrder(
              prev.concat(restoredFailedEntries.map(({ item }) => item)),
            );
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

      const deletedEntries = succeededItems.map((item) => ({
        item,
        originalIndex: originalIndexByKey.get(item.key),
      }));

      let undoClicked = false;
      const undoToastId = sileo.action({
        title: t('galleryEdit.trashedShortTitle'),
        description:
          succeededItems.length === 1
            ? t('galleryEdit.trashedOneDescription')
            : t('galleryEdit.trashedBatchDescription', {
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
              deletedEntries,
              succeededDeletedKeys,
              { preserveOrder: wasReorderDirty },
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
          const toRestoreEntries = chosenEntries.filter(
            ({ item }) => !existing.has(item.key),
          );
          if (wasReorderDirty || reorderDirtyRef.current) {
            return restoreItemsAtOriginalIndices(prev, toRestoreEntries);
          }
          return sortByMediaKeyOrder(
            prev.concat(toRestoreEntries.map(({ item }) => item)),
          );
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
      if (batchOpSeqRef.current === batchSeq) {
        batchBusyRef.current = false;
        if (isMountedRef.current) {
          setBatchBusy(false);
        }
      }
    }
  };

  const handleSaveReorder = async () => {
    if (
      savingReorder ||
      savingReorderRef.current ||
      sortingByDate ||
      sortingByDateRef.current ||
      batchBusy ||
      batchBusyRef.current ||
      batchGeoSaving ||
      batchGeoSavingRef.current ||
      mediaActionBusyKeysRef.current.size > 0
    ) {
      return;
    }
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
    const reorderSeq = ++reorderOpSeqRef.current;
    savingReorderRef.current = true;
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
      if (reorderOpSeqRef.current === reorderSeq) {
        savingReorderRef.current = false;
        if (isMountedRef.current) {
          setSavingReorder(false);
        }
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
        stripGps: opts?.stripGps,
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

  const handlePickAlbumPoint = useCallback((coords) => {
    if (!coords || !isValidAlbumMapCoords(coords.lat, coords.lon)) return;
    const lat = Number(Number(coords.lat).toFixed(6));
    const lon = Number(Number(coords.lon).toFixed(6));
    const places = savedPlacesRef.current || [];
    const matchedPreset = places.find((place) => {
      const pLat = Number(place?.latitude ?? place?.lat);
      const pLon = Number(place?.longitude ?? place?.lon);
      if (!isValidAlbumMapCoords(pLat, pLon)) return false;
      const dLat = Math.abs(pLat - lat);
      const rawDLon = Math.abs(pLon - lon);
      const dLon = Math.min(rawDLon, 360 - rawDLon);
      return dLat <= 0.0001 && dLon <= 0.0001;
    });
    const presetName =
      typeof matchedPreset?.name === 'string'
        ? matchedPreset.name.trim().slice(0, 80)
        : '';

    setAlbumMapForm((prev) => {
      const currentLabel = prev.mapLabel.trim();
      const matchesAnyPreset = places.some(
        (place) =>
          typeof place?.name === 'string' &&
          place.name.trim().slice(0, 80) === currentLabel,
      );
      const shouldFillLabel =
        Boolean(presetName) &&
        (!currentLabel ||
          currentLabel === lastAutoPlaceLabelRef.current ||
          matchesAnyPreset);
      if (shouldFillLabel) {
        lastAutoPlaceLabelRef.current = presetName;
      }
      return {
        ...prev,
        mapLat: lat,
        mapLon: lon,
        ...(shouldFillLabel ? { mapLabel: presetName } : {}),
      };
    });
    setAlbumMapDirty(true);
  }, []);

  const handleClearAlbumPin = useCallback(() => {
    setAlbumMapForm((prev) => ({
      ...prev,
      mapLat: null,
      mapLon: null,
    }));
    setAlbumMapDirty(true);
  }, []);

  const handleAlbumLocationChange = useCallback(
    (coords) => {
      if (!coords) {
        handleClearAlbumPin();
        return;
      }
      handlePickAlbumPoint(coords);
    },
    [handleClearAlbumPin, handlePickAlbumPoint],
  );

  const handleSaveAlbumMap = useCallback(async () => {
    if (!activeCard?.id || savingAlbumMap || savingAlbumMapRef.current) return;
    const folderSnapshot = activeFolderPathRef.current;
    const cardIdSnapshot = activeCard.id;
    const activeCardSnapshot = activeCard;
    const saveSeq = ++saveAlbumMapSeqRef.current;
    const payload = buildAlbumMapPatchPayload(albumMapForm);
    savingAlbumMapRef.current = true;
    setSavingAlbumMap(true);
    try {
      const res = await csrfFetch(`${CARDS_API}/${cardIdSnapshot}`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      const { data } = await parseApiResponse(
        res,
        t('galleryEdit.saveAlbumError'),
      );
      if (!isMountedRef.current) return;
      const savedPatch =
        data?.card && typeof data.card === 'object'
          ? {
              mapEnabled: data.card.mapEnabled ?? payload.mapEnabled,
              mapLat:
                data.card.mapLat !== undefined
                  ? data.card.mapLat
                  : payload.mapLat,
              mapLon:
                data.card.mapLon !== undefined
                  ? data.card.mapLon
                  : payload.mapLon,
              mapLabel:
                data.card.mapLabel !== undefined
                  ? data.card.mapLabel
                  : payload.mapLabel,
            }
          : payload;
      setCards((prev) =>
        prev.map((card) =>
          card.id === cardIdSnapshot ? { ...card, ...savedPatch } : card,
        ),
      );
      if (
        activeFolderPathRef.current === folderSnapshot &&
        syncedMapCardIdRef.current === cardIdSnapshot
      ) {
        setAlbumMapForm(
          toAlbumMapForm({ ...activeCardSnapshot, ...savedPatch }),
        );
        setAlbumMapDirty(false);
        lastAutoPlaceLabelRef.current = '';
      }
      invalidateAllGalleryCaches();
      notify({
        status: 'success',
        message: t('map.editSaved'),
      });
    } catch (err) {
      if (isMountedRef.current) {
        notifyError(err, t('galleryEdit.saveAlbumError'));
      }
    } finally {
      if (saveAlbumMapSeqRef.current === saveSeq) {
        savingAlbumMapRef.current = false;
        if (isMountedRef.current) {
          setSavingAlbumMap(false);
        }
      }
    }
  }, [activeCard, albumMapForm, csrfFetch, savingAlbumMap, t]);

  const pickedAlbumPoint = useMemo(() => {
    if (!isValidAlbumMapCoords(albumMapForm.mapLat, albumMapForm.mapLon)) {
      return null;
    }
    return {
      lat: Number(albumMapForm.mapLat),
      lon: Number(albumMapForm.mapLon),
    };
  }, [albumMapForm.mapLat, albumMapForm.mapLon]);

  const editMapGeoPoints = useMemo(() => {
    const pts = [];
    for (const item of galleryItems) {
      if (!item || !isValidAlbumMapCoords(item.latitude, item.longitude)) {
        continue;
      }
      pts.push({
        key: item.key,
        etag: item.etag || undefined,
        url: item.url || undefined,
        folderPath: targetPathFromUrl,
        albumTitle: activeCard?.title || targetPathFromUrl,
        isVideo: Boolean(item.isVideo),
        takenAt: item.takenAt || null,
        latitude: Number(item.latitude),
        longitude: Number(item.longitude),
      });
    }
    return pts;
  }, [galleryItems, targetPathFromUrl, activeCard?.title]);

  const albumMapStatusPill = useMemo(() => {
    if (!albumMapForm.mapEnabled) {
      return { text: t('account.offlineCacheOff'), muted: true };
    }
    const cleanLabel = albumMapForm.mapLabel.trim();
    if (cleanLabel) {
      return { text: cleanLabel, muted: false };
    }
    if (pickedAlbumPoint) {
      return {
        text: `${pickedAlbumPoint.lat.toFixed(4)}, ${pickedAlbumPoint.lon.toFixed(4)}`,
        muted: false,
      };
    }
    const geoCount = Math.max(
      editMapGeoPoints.length,
      Math.max(0, Math.floor(Number(activeCard?.geoCount) || 0)),
    );
    if (geoCount > 0) {
      return {
        text: t('map.albumPhotosOnMap', {
          count: formatNumber(geoCount, lang),
        }),
        muted: false,
      };
    }
    return null;
  }, [
    albumMapForm.mapEnabled,
    albumMapForm.mapLabel,
    pickedAlbumPoint,
    editMapGeoPoints.length,
    activeCard?.geoCount,
    lang,
    t,
  ]);

  const activeMediaItems = useMemo(
    () =>
      galleryItems.filter(
        (item) => item && !item.isPendingDeletion && !item.optimisticPending,
      ),
    [galleryItems],
  );

  const handleOpenCollageModal = useCallback(() => {
    if (
      !canUpload ||
      !activeCard ||
      !isOnline ||
      activeMediaItems.length < 1 ||
      savingReorderRef.current ||
      sortingByDateRef.current
    ) {
      return;
    }
    collageOpenedFromSelectRef.current = false;
    setCollageInitialKeys([]);
    setCollageModalOpen(true);
  }, [activeCard, activeMediaItems.length, canUpload, isOnline]);

  const handleOpenBatchCollageModal = useCallback(() => {
    if (
      !canUpload ||
      !activeCard ||
      !isOnline ||
      batchBusy ||
      batchGeoSaving ||
      selectedKeys.size < 1 ||
      selectedKeys.size > 10
    ) {
      return;
    }
    collageOpenedFromSelectRef.current = true;
    setCollageInitialKeys(Array.from(selectedKeys));
    setCollageModalOpen(true);
  }, [
    activeCard,
    batchBusy,
    batchGeoSaving,
    canUpload,
    isOnline,
    selectedKeys,
  ]);

  const handleCloseCollageModal = useCallback(() => {
    collageOpenedFromSelectRef.current = false;
    setCollageModalOpen(false);
    setCollageInitialKeys([]);
  }, []);

  const handleCollageSaved = useCallback(
    ({ previewKey, previewEtag, thumbnailUrl } = {}) => {
      const normalizedKey = normalizePreviewKeyFull(previewKey);
      const cardId = activeCard?.id;
      const folderSnapshot = targetPathFromUrl;

      if (cardId != null) {
        setCards((prev) =>
          prev.map((card) =>
            card.id === cardId
              ? {
                  ...card,
                  ...(normalizedKey ? { previewKey: normalizedKey } : {}),
                  ...(previewEtag !== undefined ? { previewEtag } : {}),
                  ...(thumbnailUrl ? { thumbnailUrl } : {}),
                }
              : card,
          ),
        );
      }

      invalidateGalleryFolderCache(folderSnapshot);

      if (collageOpenedFromSelectRef.current) {
        collageOpenedFromSelectRef.current = false;
        setSelectedKeys(new Set());
      }
    },
    [activeCard?.id, targetPathFromUrl],
  );

  const selectableItemsCount = useMemo(
    () => galleryItems.filter((item) => !item.optimisticPending).length,
    [galleryItems],
  );
  const hasSelection = selectedKeys.size > 0;
  const cameFromEditList = location.state?.from === 'edit-list';

  const toolbarBusy =
    galleryLoading ||
    savingReorder ||
    sortingByDate ||
    batchBusy ||
    batchGeoSaving ||
    mediaActionBusyKeys.size > 0;
  const uploadingAnotherFolder =
    globalUploading &&
    Boolean(activeFolderPath) &&
    activeFolderPath !== targetPathFromUrl;

  const handoffFiles =
    handoffFilesState.folderPath === targetPathFromUrl
      ? handoffFilesState.files
      : null;

  const singleGeoTargetItem = useMemo(() => {
    if (!singleGeoTargetKey) return null;
    return (
      galleryItems.find((entry) => entry.key === singleGeoTargetKey) || null
    );
  }, [galleryItems, singleGeoTargetKey]);

  const singleGeoTargetIndex = useMemo(() => {
    if (!singleGeoTargetKey) return -1;
    return galleryItems.findIndex((entry) => entry.key === singleGeoTargetKey);
  }, [galleryItems, singleGeoTargetKey]);

  const isSingleGeoMode = Boolean(singleGeoTargetKey);
  const geoTargetCount = isSingleGeoMode ? 1 : selectedKeys.size;
  const showGeoClearButton = isSingleGeoMode
    ? hasTileGpsCoords(singleGeoTargetItem)
    : geoTargetCount > 0;

  const previewSlug =
    createForm.category || slugifyAlbumCategory(createForm.title);

  return (
    <main
      className={`${styles.main} ${rootMode ? styles.mainRoot : styles.mainFolder}`}
    >
      {rootMode ? (
        <section className={styles.managerSection}>
          <div className={styles.sectionHead}>
            <div className={styles.sectionHeadLeft}>
              <Link
                to="/"
                className={styles.brandHomeLink}
                aria-label={t('nav.homeAria')}
                title={t('nav.homeAria')}
                onClick={(e) => {
                  if (!confirmLeave()) {
                    e.preventDefault();
                  }
                }}
              >
                <BrandLogo size={24} decorative />
              </Link>
              <h1>{t('galleryEdit.title')}</h1>
            </div>
            <div className={styles.sectionHeadRight}>
              <button
                type="button"
                className={`${createFormOpen ? styles.secondaryBtn : styles.primaryBtn} ${styles.newAlbumHeaderBtn}`}
                onClick={handleToggleCreateForm}
                aria-expanded={createFormOpen}
                aria-controls="gallery-edit-create-album-form"
              >
                {createFormOpen ? (
                  <>
                    <X size={14} aria-hidden="true" />
                    <span>{t('common.close')}</span>
                  </>
                ) : (
                  <>
                    <FolderPlus size={14} aria-hidden="true" />
                    <span>{t('galleryEdit.newAlbumBtn')}</span>
                  </>
                )}
              </button>
              <button
                type="button"
                className={`${styles.secondaryBtn} ${styles.iconCollapseBtn} ${styles.sectionHeadRefreshBtn}`}
                onClick={handleRefreshRoot}
                aria-label={t('common.refresh')}
                title={t('common.refresh')}
              >
                <RefreshCw size={14} aria-hidden="true" />
                <span className={styles.compactBtnLabel}>
                  {t('common.refresh')}
                </span>
              </button>
              <div className={styles.sectionHeadAccount}>
                <AccountMenu />
              </div>
            </div>
          </div>

          {createFormOpen && (
            <form
              id="gallery-edit-create-album-form"
              className={styles.createForm}
              onSubmit={handleCreateCard}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && !creatingCard) {
                  event.preventDefault();
                  event.stopPropagation();
                  handleCloseCreateForm();
                }
              }}
            >
              <div className={styles.createFormHead}>
                <h2>{t('galleryEdit.newAlbum')}</h2>
                <div className={styles.createFormHeadActions}>
                  <button
                    type="button"
                    className={`${styles.urlToggleBtn} ${createUrlOpen ? styles.urlToggleBtnActive : ''}`}
                    onClick={() => setCreateUrlOpen((prev) => !prev)}
                    aria-expanded={createUrlOpen}
                  >
                    <Link2 size={13} aria-hidden="true" />
                    <span>URL</span>
                  </button>
                  <button
                    type="button"
                    className={styles.iconBtn}
                    onClick={handleCloseCreateForm}
                    disabled={creatingCard}
                    aria-label={t('common.cancel')}
                    title={t('common.cancel')}
                  >
                    <X size={14} aria-hidden="true" />
                  </button>
                </div>
              </div>

              <div className={styles.createGrid}>
                <label className={styles.field}>
                  {t('galleryEdit.fieldTitle')}
                  <input
                    ref={createTitleInputRef}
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
                      /{createForm.year || t('galleryEdit.yearPlaceholderWord')}
                      /{previewSlug}
                    </code>
                  </>
                ) : createForm.title.trim() ? (
                  <span className={styles.slugFallbackHint}>
                    {t('galleryEdit.slugAutoFallbackHint')}
                  </span>
                ) : (
                  <>
                    {t('galleryEdit.addressLabel')}{' '}
                    <code>
                      /{createForm.year || t('galleryEdit.yearPlaceholderWord')}
                      /…
                    </code>
                  </>
                )}
              </div>

              {(createUrlOpen || (!previewSlug && createForm.title.trim())) && (
                <label className={styles.field}>
                  {t('galleryEdit.slugField')}
                  <input
                    type="text"
                    value={createForm.category}
                    onChange={(e) => handleCreateCategoryChange(e.target.value)}
                    placeholder={t('galleryList.urlPlaceholder')}
                  />
                </label>
              )}

              <div className={styles.createActions}>
                <button
                  type="submit"
                  className={styles.primaryBtn}
                  disabled={creatingCard}
                >
                  {creatingCard
                    ? t('common.creating')
                    : t('galleryEdit.createAlbumBtn')}
                </button>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  onClick={handleCloseCreateForm}
                  disabled={creatingCard}
                >
                  {t('common.cancel')}
                </button>
              </div>
            </form>
          )}

          {isAdmin && reconcileState?.active && (
            <div className={styles.reconcileBanner} role="status">
              <RefreshCw
                size={14}
                className={styles.spinIcon}
                aria-hidden="true"
              />
              <span className={styles.reconcileBannerText}>
                {reconcileState.prefix ? `${reconcileState.prefix} · ` : ''}
                {formatReconcileMetricsText(reconcileState, t)}
              </span>
            </div>
          )}

          {cardsLoading ? (
            <div className={styles.reorderEmpty}>
              {t('galleryEdit.loadingAlbums')}
            </div>
          ) : sortedCards.length === 0 ? (
            <div className={styles.reorderEmpty}>
              {t('galleryEdit.noAlbums')}
            </div>
          ) : (
            <DragDropProvider onDragEnd={handleAlbumDragEnd}>
              <div className={styles.albumCardsGrid}>
                {sortedCards.map((card, cardIdx) => {
                  const form = editForms[card.id] || toEditForm(card);
                  const cleanCardPath = normalizeAlbumPath(card.path);
                  return (
                    <SortableAlbumCard
                      key={card.id}
                      card={card}
                      index={cardIdx}
                      totalCount={sortedCards.length}
                      form={form}
                      isSelected={selectedCardId === card.id}
                      isRenaming={renamingCardId === card.id}
                      urlExpanded={openUrlCardIds.has(card.id)}
                      confirmDelete={confirmDeleteCardId === card.id}
                      disabled={reorderingAlbums || busyCardId !== null}
                      dragDisabled={reorderingAlbums || busyCardId !== null}
                      isAdmin={isAdmin}
                      reconcileBusy={Boolean(reconcileState?.active)}
                      isReconcilingThis={
                        Boolean(reconcileState?.active) &&
                        reconcileState?.prefix === cleanCardPath
                      }
                      onToggleSelect={handleToggleSelectCard}
                      onStartRename={handleStartRenameCard}
                      onCancelRename={handleCancelRenameCard}
                      onSetField={setEditField}
                      onToggleUrlOpen={toggleCardUrlOpen}
                      onNavigate={navigateWithGuard}
                      onSave={handleSaveCard}
                      onStartReconcile={handleStartReconcile}
                      onRequestDelete={setConfirmDeleteCardId}
                      onCancelDelete={() => setConfirmDeleteCardId(null)}
                      onConfirmDelete={handleDeleteCard}
                      onKeyboardMove={commitAlbumReorder}
                    />
                  );
                })}
              </div>
            </DragDropProvider>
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
                {rootPendingDeleteItems.map((item) => {
                  const cleanFolder = normalizeAlbumPath(item.folderPath);
                  return (
                    <RootPendingDeleteCard
                      key={item.key}
                      item={item}
                      albumTitle={
                        cardTitleByPath.get(cleanFolder) ||
                        item.albumTitle ||
                        cleanFolder
                      }
                      restoring={mediaActionBusyKeys.has(item.key)}
                      onRestore={handleRestoreRootPendingItem}
                      onOpenFolder={(folderPath) =>
                        navigateWithGuard(
                          `/edit/${normalizeAlbumPath(folderPath)}`,
                          { state: { from: 'edit-list' } },
                        )
                      }
                    />
                  );
                })}
              </div>
            )}
          </div>
        </section>
      ) : (
        <section className={styles.uploadSection}>
          <div className={styles.folderTopBar}>
            <div className={styles.folderTopLeft}>
              <Link
                to="/"
                className={styles.brandHomeLink}
                aria-label={t('nav.homeAria')}
                title={t('nav.homeAria')}
                onClick={(e) => {
                  if (!confirmLeave()) {
                    e.preventDefault();
                  }
                }}
              >
                <BrandLogo size={24} decorative />
              </Link>
              <button
                type="button"
                className={styles.backBtn}
                onClick={() =>
                  navigateWithGuard(
                    cameFromEditList || !canUpload
                      ? '/edit'
                      : `/${targetPathFromUrl}`,
                  )
                }
                aria-label={
                  cameFromEditList || !canUpload
                    ? t('galleryEdit.allAlbumsBtn')
                    : t('galleryEdit.backToAlbum')
                }
                title={
                  cameFromEditList || !canUpload
                    ? t('galleryEdit.allAlbumsBtn')
                    : t('galleryEdit.backToAlbum')
                }
              >
                <ArrowLeft size={15} aria-hidden="true" />
                <span className={styles.backBtnLabel}>
                  {cameFromEditList || !canUpload
                    ? t('galleryEdit.allAlbumsBtn')
                    : t('galleryEdit.backToAlbum')}
                </span>
              </button>
            </div>

            <div className={styles.folderTopRight}>
              {cameFromEditList ? (
                canUpload && (
                  <button
                    type="button"
                    className={`${styles.secondaryBtn} ${styles.iconCollapseBtn}`}
                    onClick={() => navigateWithGuard(`/${targetPathFromUrl}`)}
                    aria-label={t('galleryEdit.openAlbum')}
                    title={t('galleryEdit.openAlbum')}
                  >
                    <ExternalLink size={14} aria-hidden="true" />
                    <span className={styles.compactBtnLabel}>
                      {t('galleryEdit.openAlbum')}
                    </span>
                  </button>
                )
              ) : (
                <button
                  type="button"
                  className={`${styles.secondaryBtn} ${styles.iconCollapseBtn}`}
                  onClick={() => navigateWithGuard('/edit')}
                  aria-label={t('galleryEdit.allAlbumsBtn')}
                  title={t('galleryEdit.allAlbumsBtn')}
                >
                  <FolderCog size={14} aria-hidden="true" />
                  <span className={styles.compactBtnLabel}>
                    {t('galleryEdit.allAlbumsBtn')}
                  </span>
                </button>
              )}
              <AccountMenu />
            </div>
          </div>

          <div className={styles.folderHeader}>
            <div className={styles.folderHeaderInfo}>
              <h1>{activeCard?.title || targetPathFromUrl}</h1>
              <p className={styles.helpText}>
                {t('galleryEdit.trashCardAlbum')}{' '}
                <strong>{targetPathFromUrl}</strong>
              </p>
            </div>
            {canUpload && activeCard ? (
              <button
                type="button"
                className={`${styles.coverCollageTrigger} ${
                  !activeCard.thumbnailUrl
                    ? styles.coverCollageTriggerNoThumb
                    : ''
                }`}
                onClick={handleOpenCollageModal}
                disabled={
                  !isOnline ||
                  activeMediaItems.length < 1 ||
                  savingReorder ||
                  sortingByDate
                }
                aria-label={t('collage.currentCoverAria')}
                title={t('collage.openBtn')}
              >
                {activeCard.thumbnailUrl && (
                  <img
                    src={activeCard.thumbnailUrl}
                    alt=""
                    loading="lazy"
                    decoding="async"
                    className={styles.coverCollageThumb}
                  />
                )}
                <LayoutGrid size={14} aria-hidden="true" />
                <span className={styles.coverCollageTriggerLabel}>
                  {t('collage.openBtn')}
                </span>
              </button>
            ) : (
              !activeCard &&
              canUpload && (
                <button
                  type="button"
                  className={styles.primaryBtn}
                  onClick={handleCreateCardFromPath}
                  disabled={creatingCard}
                >
                  {creatingCard
                    ? t('common.creating')
                    : t('galleryEdit.createCardFromUrl')}
                </button>
              )
            )}
          </div>

          {canUpload && activeCard && (
            <div className={styles.albumMapCard}>
              <div className={styles.albumMapHeader}>
                <button
                  type="button"
                  className={styles.albumMapToggle}
                  onClick={() => setMapSectionOpen((prev) => !prev)}
                  aria-expanded={mapSectionOpen}
                >
                  <span className={styles.albumMapToggleLeft}>
                    <MapPin
                      className={styles.albumMapIcon}
                      aria-hidden="true"
                    />
                    <span className={styles.albumMapTitle}>
                      {t('map.editSectionTitle')}
                    </span>
                    {albumMapStatusPill && (
                      <span
                        className={`${styles.albumMapStatusPill} ${albumMapStatusPill.muted ? styles.albumMapStatusPillMuted : ''}`}
                      >
                        {albumMapStatusPill.text}
                      </span>
                    )}
                  </span>
                  {mapSectionOpen ? (
                    <ChevronUp
                      className={styles.albumMapChevron}
                      aria-hidden="true"
                    />
                  ) : (
                    <ChevronDown
                      className={styles.albumMapChevron}
                      aria-hidden="true"
                    />
                  )}
                </button>
                <div className={styles.albumMapInfoWrap}>
                  <InfoHint
                    text={t('map.editAlbumPinHint')}
                    label={t('common.moreInfo')}
                    align="auto"
                  />
                </div>
              </div>

              {mapSectionOpen && (
                <div className={styles.albumMapBody}>
                  <label className={styles.albumMapCheckboxRow}>
                    <input
                      type="checkbox"
                      checked={albumMapForm.mapEnabled}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setAlbumMapForm((prev) => ({
                          ...prev,
                          mapEnabled: checked,
                        }));
                        setAlbumMapDirty(true);
                      }}
                      disabled={savingAlbumMap}
                    />
                    <span>{t('map.editMapEnabled')}</span>
                  </label>

                  <label className={styles.field}>
                    {t('map.editMapLabel')}
                    <input
                      type="text"
                      value={albumMapForm.mapLabel}
                      maxLength={80}
                      onChange={(e) => {
                        lastAutoPlaceLabelRef.current = '';
                        setAlbumMapForm((prev) => ({
                          ...prev,
                          mapLabel: e.target.value,
                        }));
                        setAlbumMapDirty(true);
                      }}
                      placeholder={t('map.editMapLabelPlaceholder')}
                      disabled={savingAlbumMap}
                    />
                  </label>

                  <div className={styles.albumMapLocationPicker}>
                    <Suspense
                      fallback={
                        <div
                          className={styles.albumMapPickerSkeleton}
                          aria-hidden="true"
                        />
                      }
                    >
                      <LocationPicker
                        value={pickedAlbumPoint}
                        onChange={handleAlbumLocationChange}
                        places={savedPlaces}
                        onCreatePlace={handleCreateSavedPlace}
                        onDeletePlace={handleDeleteSavedPlace}
                        points={editMapGeoPoints}
                        mapConfig={editMapConfig}
                        canManagePlaces
                        allowClear
                        compact
                      />
                    </Suspense>
                  </div>

                  <div className={styles.albumMapFooter}>
                    <div className={styles.albumMapFooterActions}>
                      <button
                        type="button"
                        className={styles.primaryBtn}
                        onClick={handleSaveAlbumMap}
                        disabled={savingAlbumMap || !albumMapDirty}
                      >
                        {savingAlbumMap
                          ? t('common.saving')
                          : t('map.editSaveMap')}
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {uploadingAnotherFolder && (
            <div className={styles.activeUploadNotice} role="status">
              {t('galleryEdit.uploadingOtherAlbum', {
                folder: activeFolderPath,
              })}
            </div>
          )}

          <div
            ref={uploadSectionRef}
            tabIndex={-1}
            className={`${styles.uploadPanelAnchor} ${uploadHighlight ? styles.uploadPanelAnchorHighlight : ''}`}
          >
            <UploadPanel
              key={targetPathFromUrl}
              folderPath={targetPathFromUrl}
              initialFiles={handoffFiles}
              onConsumeInitialFiles={handleConsumeInitialFiles}
              configLoaded={uploadConfigLoaded}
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
          </div>

          <div className={styles.reorderSection}>
            <div
              className={`${styles.mediaStickyBar} ${hasSelection ? styles.mediaStickyBarSelecting : ''}`}
              role={hasSelection ? 'region' : undefined}
              aria-label={
                hasSelection ? t('galleryEdit.batchRegionAria') : undefined
              }
            >
              {hasSelection ? (
                <div className={styles.batchBarLayout}>
                  <span className={styles.batchBarCount}>
                    {t('galleryEdit.selectedCount', {
                      count: selectedKeys.size,
                    })}
                  </span>

                  <div className={styles.batchBarUtility}>
                    {selectedKeys.size < selectableItemsCount && (
                      <button
                        type="button"
                        className={`${styles.batchGhostBtn} ${styles.batchSelectAllBtn}`}
                        onClick={handleSelectAll}
                        disabled={batchBusy || batchGeoSaving}
                      >
                        {t('galleryEdit.batchSelectAllShort')}
                      </button>
                    )}
                    <button
                      type="button"
                      className={`${styles.secondaryBtn} ${styles.batchClearBtn}`}
                      onClick={handleClearSelection}
                      disabled={batchBusy || batchGeoSaving}
                      aria-label={t('galleryEdit.clearSelection')}
                      title={t('galleryEdit.clearSelection')}
                    >
                      <X size={15} aria-hidden="true" />
                    </button>
                  </div>

                  <div className={styles.batchBarRight}>
                    <button
                      type="button"
                      className={`${styles.secondaryBtn} ${styles.batchActionBtn} ${styles.batchGeoBtn}`}
                      onClick={handleOpenBatchGeoModal}
                      disabled={
                        selectedKeys.size === 0 || batchBusy || batchGeoSaving
                      }
                    >
                      <MapPin size={14} aria-hidden="true" />
                      <span>{t('edit.batchGeoBtn')}</span>
                    </button>
                    {activeCard &&
                      selectedKeys.size >= 1 &&
                      selectedKeys.size <= 10 && (
                        <button
                          type="button"
                          className={`${styles.secondaryBtn} ${styles.batchActionBtn} ${styles.batchCollageBtn}`}
                          onClick={handleOpenBatchCollageModal}
                          disabled={!isOnline || batchBusy || batchGeoSaving}
                          title={t('collage.openBtn')}
                        >
                          <LayoutGrid size={14} aria-hidden="true" />
                          <span>{t('collage.batchBtn')}</span>
                        </button>
                      )}
                    <button
                      type="button"
                      className={`${styles.dangerBtn} ${styles.batchActionBtn} ${styles.batchDeleteBtn}`}
                      onClick={handleBatchSoftDelete}
                      disabled={
                        selectedKeys.size === 0 || batchBusy || batchGeoSaving
                      }
                      title={t('galleryEdit.moveToTrash')}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                      <span>{t('galleryEdit.batchToTrash')}</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div className={styles.reorderHead}>
                  <div className={styles.reorderHeadMeta}>
                    <div className={styles.reorderTitleRow}>
                      <h3>{t('galleryEdit.mediaAndOrderTitle')}</h3>
                      {galleryItems.length > 0 && (
                        <span className={styles.mediaCountPill}>
                          {formatNumber(galleryItems.length, lang)}
                        </span>
                      )}
                    </div>
                    {galleryItems.length > 0 && (
                      <p className={styles.mediaInteractionHint}>
                        {t('galleryEdit.mediaInteractionHint')}
                      </p>
                    )}
                  </div>

                  <div className={styles.reorderActions}>
                    <button
                      type="button"
                      className={`${styles.secondaryBtn} ${styles.reorderToolBtn}`}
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
                      className={`${styles.secondaryBtn} ${styles.iconCollapseBtn} ${styles.reorderRefreshBtn}`}
                      onClick={() => void loadGalleryItems()}
                      disabled={toolbarBusy}
                      aria-label={t('common.refresh')}
                      title={t('common.refresh')}
                    >
                      <RefreshCw size={14} aria-hidden="true" />
                      <span className={styles.compactBtnLabel}>
                        {t('common.refresh')}
                      </span>
                    </button>

                    {(reorderDirty || savingReorder) && (
                      <button
                        type="button"
                        className={`${styles.primaryBtn} ${styles.reorderSaveBtn} ${reorderDirty ? styles.reorderSaveBtnDirty : ''}`}
                        onClick={handleSaveReorder}
                        disabled={
                          toolbarBusy ||
                          galleryItems.length === 0 ||
                          !reorderDirty
                        }
                      >
                        {savingReorder
                          ? t('common.saving')
                          : t('galleryEdit.saveOrder')}
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>

            {isAdmin && canUpload && (
              <div className={styles.reconcileStrip}>
                <button
                  type="button"
                  className={`${styles.secondaryBtn} ${styles.reorderReconcileBtn}`}
                  onClick={() =>
                    void handleStartReconcile(targetPathFromUrl, {
                      forceMetadataScan: reconcileForceMeta,
                    })
                  }
                  disabled={toolbarBusy || Boolean(reconcileState?.active)}
                  title={t('edit.reconcileButton')}
                >
                  <RefreshCw
                    size={14}
                    className={
                      reconcileState?.active &&
                      reconcileState.prefix === targetPathFromUrl
                        ? styles.spinIcon
                        : undefined
                    }
                    aria-hidden="true"
                  />
                  <span>
                    {reconcileState?.active &&
                    reconcileState.prefix === targetPathFromUrl
                      ? t('edit.reconcileRunning')
                      : t('edit.reconcileButton')}
                  </span>
                </button>

                {isAdmin && canUpload && (
                  <label className={styles.reconcileForceToggle}>
                    <input
                      type="checkbox"
                      checked={reconcileForceMeta}
                      onChange={(e) => setReconcileForceMeta(e.target.checked)}
                      disabled={Boolean(reconcileState?.active)}
                    />
                    <span>{t('edit.reconcileForceMeta')}</span>
                  </label>
                )}
              </div>
            )}

            {isAdmin && reconcileState?.active && (
              <div className={styles.reconcileBanner} role="status">
                <RefreshCw
                  size={14}
                  className={styles.spinIcon}
                  aria-hidden="true"
                />
                <span className={styles.reconcileBannerText}>
                  {reconcileState.prefix &&
                  reconcileState.prefix !== targetPathFromUrl
                    ? `${reconcileState.prefix} · `
                    : ''}
                  {formatReconcileMetricsText(reconcileState, t)}
                </span>
              </div>
            )}

            {reorderDirty && !savingReorder && !hasSelection && (
              <p className={styles.reorderHint}>
                {t('galleryEdit.unsavedOrderHint')}
              </p>
            )}

            {galleryLoading ? (
              <div className={styles.reorderEmpty}>
                {t('galleryEdit.loadingFiles')}
              </div>
            ) : (
              <DragDropProvider
                plugins={MEDIA_GRID_PLUGINS}
                sensors={MEDIA_GRID_SENSORS}
                onDragStart={handleMediaDragStart}
                onDragEnd={handleDragEnd}
              >
                {galleryItems.length === 0 ? (
                  <div className={styles.reorderEmpty}>
                    {galleryPendingDeleteItems.length > 0
                      ? t('galleryEdit.onlyTrashFiles')
                      : t('galleryEdit.noFilesInAlbum')}
                  </div>
                ) : (
                  <div className={styles.reorderGrid}>
                    {galleryItems.map((item, index) => (
                      <EditableMediaTile
                        key={item.key}
                        item={item}
                        index={index}
                        totalCount={galleryItems.length}
                        group="gallery-edit-order"
                        selected={selectedKeys.has(item.key)}
                        disabled={
                          savingReorder ||
                          sortingByDate ||
                          batchBusy ||
                          batchGeoSaving ||
                          mediaActionBusyKeys.size > 0
                        }
                        suppressClickUntilRef={suppressClickUntilRef}
                        onToggleSelect={handleToggleSelectKey}
                        onKeyboardMove={handleKeyboardMediaMove}
                      />
                    ))}
                  </div>
                )}

                {galleryPendingDeleteItems.length > 0 && (
                  <div className={styles.pendingDeleteSection}>
                    <div className={styles.pendingDeleteHeader}>
                      <p className={styles.pendingDeleteTitle}>
                        {t('galleryEdit.inTrashShortTitle')}
                      </p>
                      <InfoHint
                        text={t('galleryEdit.inTrashFolderTitle')}
                        label={t('galleryEdit.inTrashInfoLabel')}
                        align="auto"
                      />
                    </div>
                    <div className={styles.reorderGrid}>
                      {galleryPendingDeleteItems.map((item, index) => (
                        <PendingDeletePreviewCard
                          key={item.key}
                          item={item}
                          index={index}
                          disabled={
                            savingReorder ||
                            sortingByDate ||
                            batchBusy ||
                            batchGeoSaving
                          }
                          actionBusy={mediaActionBusyKeys.has(item.key)}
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

      {batchGeoModalOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className={styles.geoModalBackdrop}
            role="presentation"
            onClick={(event) => {
              if (event.target === event.currentTarget) {
                handleCloseBatchGeoModal();
              }
            }}
          >
            <div
              ref={batchGeoDialogRef}
              className={styles.geoModalDialog}
              role="dialog"
              aria-modal="true"
              aria-labelledby="batch-geo-modal-title"
              tabIndex={-1}
            >
              <div className={styles.geoModalHeader}>
                <div className={styles.geoModalTitleRow}>
                  {isSingleGeoMode && singleGeoTargetItem?.url && (
                    <img
                      src={singleGeoTargetItem.url}
                      alt=""
                      className={styles.geoModalThumb}
                    />
                  )}
                  <div className={styles.geoModalTitleGroup}>
                    <h2
                      id="batch-geo-modal-title"
                      className={styles.geoModalTitle}
                    >
                      {isSingleGeoMode
                        ? t('edit.batchGeoSingleTitle')
                        : t('edit.batchGeoTitle', { count: geoTargetCount })}
                    </h2>
                    {isSingleGeoMode && singleGeoTargetIndex >= 0 && (
                      <span className={styles.geoModalIndexBadge}>
                        #{singleGeoTargetIndex + 1}
                      </span>
                    )}
                  </div>
                  <InfoHint
                    text={t('edit.batchGeoHint')}
                    label={t('common.moreInfo')}
                    align="auto"
                  />
                </div>
                <button
                  ref={batchGeoCloseRef}
                  type="button"
                  className={styles.geoModalCloseBtn}
                  onClick={handleCloseBatchGeoModal}
                  disabled={batchGeoSaving}
                  aria-label={t('common.close')}
                >
                  <X size={18} aria-hidden="true" />
                </button>
              </div>

              <div className={styles.geoModalBody}>
                <Suspense
                  fallback={
                    <div
                      className={styles.albumMapPickerSkeleton}
                      aria-hidden="true"
                    />
                  }
                >
                  <LocationPicker
                    value={batchGeoPoint}
                    onChange={setBatchGeoPoint}
                    places={savedPlaces}
                    onCreatePlace={handleCreateSavedPlace}
                    onDeletePlace={handleDeleteSavedPlace}
                    points={editMapGeoPoints}
                    mapConfig={editMapConfig}
                    canManagePlaces
                    allowClear={false}
                  />
                </Suspense>
              </div>

              <div className={styles.geoModalFooter}>
                {showGeoClearButton && (
                  <button
                    type="button"
                    className={`${styles.dangerBtn} ${styles.geoModalClearBtn}`}
                    onClick={() => void handleSubmitBatchGeo({ clear: true })}
                    disabled={batchGeoSaving || geoTargetCount === 0}
                  >
                    {t('edit.batchGeoClear')}
                  </button>
                )}
                <div className={styles.geoModalFooterActions}>
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    onClick={handleCloseBatchGeoModal}
                    disabled={batchGeoSaving}
                  >
                    {t('common.cancel')}
                  </button>
                  <button
                    type="button"
                    className={`${styles.primaryBtn} ${styles.geoModalApplyBtn}`}
                    onClick={() => void handleSubmitBatchGeo({ clear: false })}
                    disabled={
                      batchGeoSaving ||
                      geoTargetCount === 0 ||
                      !batchGeoPoint ||
                      !isValidAlbumMapCoords(
                        batchGeoPoint.lat,
                        batchGeoPoint.lon,
                      )
                    }
                  >
                    {batchGeoSaving
                      ? t('common.saving')
                      : isSingleGeoMode
                        ? t('edit.batchGeoApplySingle')
                        : t('edit.batchGeoApply', { count: geoTargetCount })}
                  </button>
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {collageModalOpen && (
        <Suspense fallback={null}>
          <LazyCoverCollageModal
            open={collageModalOpen}
            onClose={handleCloseCollageModal}
            folderPath={targetPathFromUrl}
            albumTitle={activeCard?.title || targetPathFromUrl}
            items={activeMediaItems}
            initialSelectedKeys={collageInitialKeys}
            currentCoverKey={activeCoverKey}
            onSaved={handleCollageSaved}
          />
        </Suspense>
      )}
    </main>
  );
}
