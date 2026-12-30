import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  Archive,
  Clock3,
  ExternalLink,
  FolderInput,
  KeyRound,
  Link2,
  Lock,
  Play,
  RefreshCw,
  Shield,
  ShieldAlert,
  Trash2,
  Undo2,
} from 'lucide-react';
import AccountMenu from '@/components/AccountMenu/AccountMenu';
import { invalidateSessionCache } from '@/hooks/useCheckSession';
import { useCsrfFetch } from '@/hooks/useCsrfFetch';
import { useTitle } from '@/hooks/useTitle';
import { formatBytes, formatNumber, useI18n } from '@/i18n';
import { parseApiResponse } from '@/utils/apiResponse';
import { formatDateTime, formatRelative } from '@/utils/formatTime';
import {
  invalidateAllGalleryCaches,
  invalidateGalleryFolderCache,
} from '@/utils/galleryCache';
import { sanitizeDisplayText } from '@/utils/imageFormats';
import { notify, notifyError } from '@/utils/notifications';
import { clearAllOfflineCaches } from '@/utils/offlinePreviewCache';
import { useOnlineStatus } from '../../hooks/useOnlineStatus';
import AdminNav from './AdminNav';
import adminStyles from './Admin.module.css';
import styles from './Control.module.css';

const CONTROL_OVERVIEW_API = '/api/admin/control-overview';
const MEDIA_SOFT_DELETE_API = '/api/gallery/media-soft-delete';
const BATCH_SOFT_DELETE_API = '/api/gallery/batch-soft-delete';
const MEDIA_PURGE_API = '/api/admin/media-purge';
const SHARES_API = '/api/gallery/shares';
const DROPS_API = '/api/gallery/drops';
const ADMIN_UPLOAD_TOKENS_API = '/api/admin/upload-tokens';
const ADMIN_BACKUPS_API = '/api/admin/backups';

const MAX_PURGE_BATCH = 50;
const BACKUP_POLL_INTERVAL_MS = 3000;
const BACKUP_POLL_MAX_ATTEMPTS = 60;

/* testable-helpers:start */
function extractFolderPathFromPreviewKey(key) {
  const clean = String(key || '')
    .trim()
    .replace(/^\/+/, '');
  const match = clean.match(/^preview\/(\d{1,4}\/[A-Za-z]+)\/[^/]+$/);
  return match ? match[1] : '';
}

function normalizeControlOverview(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawPending = src.pendingDeletions;
  const pendingItems = Array.isArray(rawPending?.items)
    ? rawPending.items
    : Array.isArray(rawPending)
      ? rawPending
      : [];
  const pendingTruncated = Boolean(rawPending?.isTruncated);

  const activeShares = Array.isArray(src.activeShares) ? src.activeShares : [];
  const activeDrops = Array.isArray(src.activeDrops) ? src.activeDrops : [];
  const uploadTokens = Array.isArray(src.uploadTokens) ? src.uploadTokens : [];

  const rawBackups =
    src.backups && typeof src.backups === 'object' ? src.backups : {};
  const backupConfig =
    rawBackups.config && typeof rawBackups.config === 'object'
      ? {
          enabled: Boolean(rawBackups.config.enabled),
          prefix: String(rawBackups.config.prefix || '_backups/db'),
          intervalHours: Math.max(
            1,
            Math.floor(Number(rawBackups.config.intervalHours) || 24),
          ),
          retentionCount: Math.max(
            1,
            Math.floor(Number(rawBackups.config.retentionCount) || 14),
          ),
          encrypted: Boolean(rawBackups.config.encrypted),
        }
      : {
          enabled: false,
          prefix: '_backups/db',
          intervalHours: 24,
          retentionCount: 14,
          encrypted: false,
        };
  const backupItems = Array.isArray(rawBackups.items) ? rawBackups.items : [];
  const activeJob =
    rawBackups.activeJob && typeof rawBackups.activeJob === 'object'
      ? rawBackups.activeJob
      : null;
  const backupError =
    typeof rawBackups.error === 'string' && rawBackups.error.trim()
      ? rawBackups.error.trim()
      : '';
  const rawLastStatus =
    rawBackups.lastStatus && typeof rawBackups.lastStatus === 'object'
      ? rawBackups.lastStatus
      : null;
  const lastStatus =
    rawLastStatus &&
    (rawLastStatus.status === 'ok' || rawLastStatus.status === 'error')
      ? {
          status: rawLastStatus.status,
          at: typeof rawLastStatus.at === 'string' ? rawLastStatus.at : '',
          fileName:
            typeof rawLastStatus.fileName === 'string'
              ? rawLastStatus.fileName
              : '',
          error:
            typeof rawLastStatus.error === 'string'
              ? rawLastStatus.error.trim()
              : '',
        }
      : null;

  return {
    pendingDeletions: {
      items: pendingItems,
      isTruncated: pendingTruncated,
    },
    activeShares,
    activeDrops,
    uploadTokens,
    backups: {
      config: backupConfig,
      items: backupItems,
      activeJob,
      error: backupError,
      lastStatus,
    },
  };
}

function computeControlSummary(overview) {
  const safe = normalizeControlOverview(overview);
  const trashCount = safe.pendingDeletions.items.length;
  const sharesCount = safe.activeShares.length;
  const tokensCount = safe.uploadTokens.length;
  const backupsCount = safe.backups.items.length;
  return {
    trashCount,
    trashTruncated: safe.pendingDeletions.isTruncated,
    sharesCount,
    tokensCount,
    backupsCount,
    backupEnabled: safe.backups.config.enabled,
    backupRunning: Boolean(safe.backups.activeJob),
    hasAttention: trashCount > 0 || sharesCount > 0 || tokensCount > 0,
  };
}

function groupTrashItemsByFolder(items, selectedKeys) {
  const keySet =
    selectedKeys instanceof Set
      ? selectedKeys
      : new Set(Array.isArray(selectedKeys) ? selectedKeys : []);
  const grouped = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    if (!item?.key || !keySet.has(item.key)) {
      continue;
    }
    const folderPath =
      String(item.folderPath || '')
        .trim()
        .replace(/^\/+|\/+$/g, '') || extractFolderPathFromPreviewKey(item.key);
    if (!folderPath) {
      continue;
    }
    const list = grouped.get(folderPath) || [];
    list.push(item);
    grouped.set(folderPath, list);
  }
  return grouped;
}

function chunkKeys(keys, maxChunk = MAX_PURGE_BATCH) {
  const list = Array.isArray(keys) ? keys.filter(Boolean) : [];
  const size = Math.max(1, Math.floor(maxChunk));
  const chunks = [];
  for (let i = 0; i < list.length; i += size) {
    chunks.push(list.slice(i, i + size));
  }
  return chunks;
}

async function executePurgeChunks(keysToPurge, purgeChunkFn, maxChunk = 50) {
  const chunks = chunkKeys(keysToPurge, maxChunk);
  const purgedAll = [];
  const failedAll = [];
  let lastError = null;

  for (const chunk of chunks) {
    try {
      const data = await purgeChunkFn(chunk);
      if (Array.isArray(data?.purged)) {
        purgedAll.push(...data.purged);
      }
      if (Array.isArray(data?.failed)) {
        failedAll.push(...data.failed);
      }
    } catch (err) {
      lastError = err;
      for (const key of chunk) {
        failedAll.push({ key, reason: err?.message || '' });
      }
      if (err?.httpStatus === 401 || err?.httpStatus === 403) {
        break;
      }
    }
  }
  return { purged: purgedAll, failed: failedAll, lastError };
}

function formatShareScopeText(share, t) {
  const selectedCount = share?.selectedCount;
  if (selectedCount === null || selectedCount === undefined) {
    return t('shareModal.scopeBadgeAll');
  }
  const count = Math.max(0, Math.floor(Number(selectedCount) || 0));
  if (count === 1) {
    return t('shareModal.scopeBadgeSingle');
  }
  return t('shareModal.scopeBadgeSelected', { count });
}

function formatShareViewsText(share, { lang, t, formatNum = formatNumber }) {
  const views = Math.max(0, Math.floor(Number(share?.viewsCount) || 0));
  const formattedViews = formatNum(views, lang);
  if (share?.maxViews !== null && share?.maxViews !== undefined) {
    const max = Math.max(1, Math.floor(Number(share.maxViews) || 1));
    return t('shareModal.viewsWithLimit', {
      views: formattedViews,
      max: formatNum(max, lang),
    });
  }
  return t('shareModal.viewsCount', { count: formattedViews });
}
/* testable-helpers:end */

function normalizeAlbumPath(raw) {
  return String(raw || '')
    .trim()
    .replace(/^\/+|\/+$/g, '');
}

function sleep(ms, signal) {
  if (signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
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

export default function AdminControl() {
  const { lang, t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
  useTitle(t('adminControl.title'));

  const nav = useNavigate();
  const csrfFetch = useCsrfFetch();
  const { isOnline } = useOnlineStatus();

  const [overview, setOverview] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);

  const [selectedTrashKeys, setSelectedTrashKeys] = useState(() => new Set());
  const [trashBusyKey, setTrashBusyKey] = useState('');
  const [bulkTrashBusy, setBulkTrashBusy] = useState(false);
  const [confirmPurgeKey, setConfirmPurgeKey] = useState('');
  const [confirmBulkPurge, setConfirmBulkPurge] = useState(false);

  const [confirmRevokeShareId, setConfirmRevokeShareId] = useState('');
  const [revokingShareId, setRevokingShareId] = useState('');

  const [confirmRevokeDropId, setConfirmRevokeDropId] = useState('');
  const [revokingDropId, setRevokingDropId] = useState('');

  const [confirmRevokeTokenId, setConfirmRevokeTokenId] = useState('');
  const [revokingTokenId, setRevokingTokenId] = useState('');

  const [startingBackup, setStartingBackup] = useState(false);
  const [confirmDeleteBackupName, setConfirmDeleteBackupName] = useState('');
  const [deletingBackupName, setDeletingBackupName] = useState('');

  const abortRef = useRef(null);
  const backupPollAbortRef = useRef(null);
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
      backupPollAbortRef.current?.abort();
      backupPollAbortRef.current = null;
    };
  }, []);

  const handleAuthStatus = useCallback(
    (status) => {
      if (status === 401) {
        invalidateSessionCache();
        invalidateAllGalleryCaches();
        void clearAllOfflineCaches({ preserveShell: true });
        nav('/login?reason=expired', { replace: true });
        return true;
      }
      if (status === 403) {
        invalidateSessionCache();
        nav('/', { replace: true });
        return true;
      }
      return false;
    },
    [nav],
  );

  const loadOverview = useCallback(
    async ({ silent = false } = {}) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++requestSeqRef.current;

      if (!silent) {
        setLoading(true);
      }
      setLoadError(false);

      try {
        const res = await fetch(CONTROL_OVERVIEW_API, {
          credentials: 'include',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });

        if (
          !mountedRef.current ||
          controller.signal.aborted ||
          requestSeqRef.current !== seq
        ) {
          return null;
        }
        if (handleAuthStatus(res.status)) {
          return null;
        }

        const { data } = await parseApiResponse(
          res,
          tRef.current('errors.generic'),
        );
        if (
          !mountedRef.current ||
          controller.signal.aborted ||
          requestSeqRef.current !== seq
        ) {
          return null;
        }

        const normalized = normalizeControlOverview(data);
        setOverview(normalized);
        setSelectedTrashKeys((prev) => {
          if (prev.size === 0) return prev;
          const validKeys = new Set(
            normalized.pendingDeletions.items.map((item) => item.key),
          );
          const next = new Set();
          for (const key of prev) {
            if (validKeys.has(key)) next.add(key);
          }
          return next;
        });
        return normalized;
      } catch (err) {
        if (
          err?.name === 'AbortError' ||
          controller.signal.aborted ||
          !mountedRef.current ||
          requestSeqRef.current !== seq
        ) {
          return null;
        }
        setLoadError(true);
        if (!silent) {
          notifyError(err, tRef.current('errors.generic'));
        }
        return null;
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        if (mountedRef.current && requestSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [handleAuthStatus],
  );

  const pollBackupUntilIdle = useCallback(async () => {
    backupPollAbortRef.current?.abort();
    const controller = new AbortController();
    backupPollAbortRef.current = controller;

    try {
      for (let attempt = 0; attempt < BACKUP_POLL_MAX_ATTEMPTS; attempt += 1) {
        await sleep(BACKUP_POLL_INTERVAL_MS, controller.signal);
        if (!mountedRef.current || controller.signal.aborted) {
          return;
        }

        const res = await fetch(ADMIN_BACKUPS_API, {
          credentials: 'include',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
        if (!mountedRef.current || controller.signal.aborted) {
          return;
        }
        if (handleAuthStatus(res.status) || !res.ok) {
          return;
        }

        const data = await res.json().catch(() => null);
        if (!mountedRef.current || controller.signal.aborted || !data) {
          return;
        }

        const items = Array.isArray(data.items) ? data.items : null;
        const activeJob =
          data.activeJob && typeof data.activeJob === 'object'
            ? data.activeJob
            : null;
        const normalizedBackups = normalizeControlOverview({
          backups: data,
        }).backups;

        setOverview((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            backups: {
              ...prev.backups,
              config: data.config
                ? normalizedBackups.config
                : prev.backups.config,
              items: items ?? prev.backups.items,
              activeJob,
              error: normalizedBackups.error || '',
              lastStatus:
                data.lastStatus !== undefined
                  ? normalizedBackups.lastStatus
                  : prev.backups.lastStatus,
            },
          };
        });

        if (!activeJob) {
          if (normalizedBackups.lastStatus?.status === 'error') {
            const detail = sanitizeDisplayText(
              normalizedBackups.lastStatus.error || '',
              160,
            );
            notify({
              status: 'error',
              title: tRef.current('admin.backupFailedToast'),
              message: detail || tRef.current('admin.backupFailedToast'),
            });
          }
          return;
        }
      }
    } catch {
      // не прерываем работу панели при временной ошибке опроса бэкапа
    } finally {
      if (backupPollAbortRef.current === controller) {
        backupPollAbortRef.current = null;
      }
    }
  }, [handleAuthStatus]);

  useEffect(() => {
    void loadOverview().then((loaded) => {
      if (loaded?.backups?.activeJob) {
        void pollBackupUntilIdle();
      }
    });
  }, [loadOverview, pollBackupUntilIdle]);

  useEffect(() => {
    const onNetworkRestored = () => {
      void loadOverview({ silent: true });
    };
    window.addEventListener('pg:network-restored', onNetworkRestored);
    return () => {
      window.removeEventListener('pg:network-restored', onNetworkRestored);
    };
  }, [loadOverview]);

  const summary = useMemo(
    () => (overview ? computeControlSummary(overview) : null),
    [overview],
  );

  const trashItems = useMemo(
    () => overview?.pendingDeletions?.items || [],
    [overview],
  );
  const activeShares = useMemo(() => overview?.activeShares || [], [overview]);
  const activeDrops = useMemo(() => overview?.activeDrops || [], [overview]);
  const uploadTokens = useMemo(() => overview?.uploadTokens || [], [overview]);
  const backups = overview?.backups || null;
  const backupBusy = startingBackup || Boolean(backups?.activeJob);

  const toggleTrashSelection = (key) => {
    setSelectedTrashKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  const toggleSelectAllTrash = () => {
    if (selectedTrashKeys.size === trashItems.length) {
      setSelectedTrashKeys(new Set());
      setConfirmBulkPurge(false);
    } else {
      setSelectedTrashKeys(new Set(trashItems.map((item) => item.key)));
    }
  };

  const handleRestoreSingle = async (item) => {
    if (!item?.key || trashBusyKey || bulkTrashBusy) return;
    const folderPath =
      normalizeAlbumPath(item.folderPath) ||
      extractFolderPathFromPreviewKey(item.key);
    if (!folderPath) return;

    setTrashBusyKey(item.key);
    try {
      const res = await csrfFetch(MEDIA_SOFT_DELETE_API, {
        method: 'POST',
        body: JSON.stringify({
          path: folderPath,
          key: item.key,
          action: 'restore',
        }),
      });
      await parseApiResponse(res, t('galleryEdit.restoreFromTrashError'));
      if (!mountedRef.current) return;
      invalidateGalleryFolderCache(folderPath);
      setConfirmPurgeKey((cur) => (cur === item.key ? '' : cur));
      setSelectedTrashKeys((prev) => {
        if (!prev.has(item.key)) return prev;
        const next = new Set(prev);
        next.delete(item.key);
        return next;
      });
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              pendingDeletions: {
                ...prev.pendingDeletions,
                items: prev.pendingDeletions.items.filter(
                  (entry) => entry.key !== item.key,
                ),
              },
            }
          : prev,
      );
      notify({
        status: 'success',
        title: t('galleryView.restoredTitle'),
        message: t('galleryView.restoredMessage'),
      });
    } catch (err) {
      if (!mountedRef.current) return;
      notifyError(err, t('galleryEdit.restoreFromTrashError'));
    } finally {
      if (mountedRef.current) {
        setTrashBusyKey('');
      }
    }
  };

  const handleBulkRestore = async () => {
    if (selectedTrashKeys.size === 0 || bulkTrashBusy || trashBusyKey) return;
    const grouped = groupTrashItemsByFolder(trashItems, selectedTrashKeys);
    if (grouped.size === 0) return;

    setBulkTrashBusy(true);
    setConfirmBulkPurge(false);
    const restoredKeys = new Set();
    let lastError = null;

    try {
      for (const [folderPath, items] of grouped.entries()) {
        if (items.length === 1) {
          try {
            const res = await csrfFetch(MEDIA_SOFT_DELETE_API, {
              method: 'POST',
              body: JSON.stringify({
                path: folderPath,
                key: items[0].key,
                action: 'restore',
              }),
            });
            await parseApiResponse(res, t('galleryEdit.restoreFromTrashError'));
            restoredKeys.add(items[0].key);
            invalidateGalleryFolderCache(folderPath);
          } catch (err) {
            lastError = err;
          }
        } else {
          for (const chunk of chunkKeys(
            items.map((it) => it.key),
            MAX_PURGE_BATCH,
          )) {
            try {
              const res = await csrfFetch(BATCH_SOFT_DELETE_API, {
                method: 'POST',
                body: JSON.stringify({
                  path: folderPath,
                  keys: chunk,
                  action: 'restore',
                }),
              });
              await parseApiResponse(res, t('galleryEdit.batchRestoreError'));
              for (const k of chunk) restoredKeys.add(k);
              invalidateGalleryFolderCache(folderPath);
            } catch (err) {
              lastError = err;
            }
          }
        }
      }

      if (!mountedRef.current) return;
      if (restoredKeys.size > 0) {
        setOverview((prev) =>
          prev
            ? {
                ...prev,
                pendingDeletions: {
                  ...prev.pendingDeletions,
                  items: prev.pendingDeletions.items.filter(
                    (entry) => !restoredKeys.has(entry.key),
                  ),
                },
              }
            : prev,
        );
        setSelectedTrashKeys((prev) => {
          const next = new Set(prev);
          for (const k of restoredKeys) next.delete(k);
          return next;
        });
        notify({
          status: lastError ? 'warning' : 'success',
          title: t('galleryView.restoredTitle'),
          message: t('galleryEdit.batchRestoredMessage', {
            count: restoredKeys.size,
          }),
        });
      }
      if (lastError && restoredKeys.size === 0) {
        notifyError(lastError, t('galleryEdit.batchRestoreError'));
      }
    } finally {
      if (mountedRef.current) {
        setBulkTrashBusy(false);
      }
    }
  };

  const purgeKeys = async (keysToPurge) =>
    executePurgeChunks(
      keysToPurge,
      async (chunk) => {
        const res = await csrfFetch(MEDIA_PURGE_API, {
          method: 'POST',
          body: JSON.stringify({ keys: chunk }),
        });
        const { data } = await parseApiResponse(res, t('errors.generic'));
        return data;
      },
      MAX_PURGE_BATCH,
    );

  const handlePurgeSingle = async (item) => {
    if (!item?.key || trashBusyKey || bulkTrashBusy) return;
    setTrashBusyKey(item.key);
    try {
      const { purged, failed, lastError } = await purgeKeys([item.key]);
      if (!mountedRef.current) return;
      setConfirmPurgeKey('');
      if (purged.length > 0) {
        const purgedSet = new Set(purged);
        invalidateAllGalleryCaches();
        setOverview((prev) =>
          prev
            ? {
                ...prev,
                pendingDeletions: {
                  ...prev.pendingDeletions,
                  items: prev.pendingDeletions.items.filter(
                    (entry) => !purgedSet.has(entry.key),
                  ),
                },
              }
            : prev,
        );
        setSelectedTrashKeys((prev) => {
          const next = new Set(prev);
          for (const k of purged) next.delete(k);
          return next;
        });
        notify({
          status: 'success',
          message: t('adminControl.purgeSuccess', { count: purged.length }),
        });
      } else if (lastError) {
        notifyError(lastError, t('errors.generic'));
      } else if (failed.length > 0) {
        notifyError(
          new Error(failed[0]?.reason || t('errors.generic')),
          t('errors.generic'),
        );
      }
    } catch (err) {
      if (!mountedRef.current) return;
      notifyError(err, t('errors.generic'));
    } finally {
      if (mountedRef.current) {
        setTrashBusyKey('');
      }
    }
  };

  const handleBulkPurge = async () => {
    if (selectedTrashKeys.size === 0 || bulkTrashBusy || trashBusyKey) return;
    setBulkTrashBusy(true);
    try {
      const { purged, failed, lastError } = await purgeKeys(
        Array.from(selectedTrashKeys),
      );
      if (!mountedRef.current) return;
      setConfirmBulkPurge(false);
      if (purged.length > 0) {
        const purgedSet = new Set(purged);
        invalidateAllGalleryCaches();
        setOverview((prev) =>
          prev
            ? {
                ...prev,
                pendingDeletions: {
                  ...prev.pendingDeletions,
                  items: prev.pendingDeletions.items.filter(
                    (entry) => !purgedSet.has(entry.key),
                  ),
                },
              }
            : prev,
        );
        setSelectedTrashKeys((prev) => {
          const next = new Set(prev);
          for (const k of purged) next.delete(k);
          return next;
        });
        notify({
          status: lastError || failed.length > 0 ? 'warning' : 'success',
          message: t('adminControl.purgeSuccess', { count: purged.length }),
        });
      } else if (lastError) {
        notifyError(lastError, t('errors.generic'));
      } else if (failed.length > 0) {
        notifyError(
          new Error(failed[0]?.reason || t('errors.generic')),
          t('errors.generic'),
        );
      }
    } catch (err) {
      if (!mountedRef.current) return;
      notifyError(err, t('errors.generic'));
    } finally {
      if (mountedRef.current) {
        setBulkTrashBusy(false);
      }
    }
  };

  const handleRevokeShare = async (share) => {
    if (!share?.id || revokingShareId) return;
    setRevokingShareId(share.id);
    try {
      const res = await csrfFetch(
        `${SHARES_API}/${encodeURIComponent(share.id)}`,
        { method: 'DELETE' },
      );
      await parseApiResponse(res, t('shareModal.revokeError'));
      if (!mountedRef.current) return;
      setConfirmRevokeShareId('');
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              activeShares: prev.activeShares.filter(
                (entry) => entry.id !== share.id,
              ),
            }
          : prev,
      );
      notify({
        status: 'success',
        title: t('shareModal.revokedTitle'),
        message: t('shareModal.revokedMessage'),
      });
    } catch (err) {
      if (!mountedRef.current) return;
      notifyError(err, t('shareModal.revokeError'));
    } finally {
      if (mountedRef.current) {
        setRevokingShareId('');
      }
    }
  };

  const handleRevokeDrop = async (drop) => {
    if (!drop?.id || revokingDropId) return;
    setRevokingDropId(drop.id);
    try {
      const res = await csrfFetch(
        `${DROPS_API}/${encodeURIComponent(drop.id)}`,
        { method: 'DELETE' },
      );
      await parseApiResponse(res, t('shareModal.revokeError'));
      if (!mountedRef.current) return;
      setConfirmRevokeDropId('');
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              activeDrops: (prev.activeDrops || []).filter(
                (entry) => entry.id !== drop.id,
              ),
            }
          : prev,
      );
      notify({
        status: 'success',
        title: t('shareModal.revokedTitle'),
        message: t('common.done'),
      });
    } catch (err) {
      if (!mountedRef.current) return;
      notifyError(err, t('shareModal.revokeError'));
    } finally {
      if (mountedRef.current) {
        setRevokingDropId('');
      }
    }
  };

  const handleRevokeToken = async (token) => {
    if (!token?.id || revokingTokenId) return;
    setRevokingTokenId(token.id);
    try {
      const res = await csrfFetch(
        `${ADMIN_UPLOAD_TOKENS_API}/${encodeURIComponent(token.id)}`,
        { method: 'DELETE' },
      );
      await parseApiResponse(res, t('shortcuts.revokeError'));
      if (!mountedRef.current) return;
      setConfirmRevokeTokenId('');
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              uploadTokens: prev.uploadTokens.filter(
                (entry) => entry.id !== token.id,
              ),
            }
          : prev,
      );
      notify({
        status: 'success',
        title: t('shortcuts.tokenRevokedTitle'),
        message: t('shortcuts.tokenRevokedMessage'),
      });
    } catch (err) {
      if (!mountedRef.current) return;
      notifyError(err, t('shortcuts.revokeError'));
    } finally {
      if (mountedRef.current) {
        setRevokingTokenId('');
      }
    }
  };

  const handleBackupNow = async () => {
    if (backupBusy) return;
    setStartingBackup(true);
    try {
      const res = await csrfFetch(ADMIN_BACKUPS_API, { method: 'POST' });
      const { data } = await parseApiResponse(res, t('errors.generic'));
      if (!mountedRef.current) return;
      notify({
        status: 'info',
        message: t('adminControl.backupStarted'),
      });
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              backups: {
                ...prev.backups,
                activeJob: data?.activeJob || {
                  id: data?.jobId ?? 'running',
                  createdAt: new Date().toISOString(),
                },
              },
            }
          : prev,
      );
      void pollBackupUntilIdle();
    } catch (err) {
      if (!mountedRef.current) return;
      notifyError(err, t('errors.generic'));
    } finally {
      if (mountedRef.current) {
        setStartingBackup(false);
      }
    }
  };

  const handleDeleteBackup = async (item) => {
    if (!item?.name || deletingBackupName) return;
    setDeletingBackupName(item.name);
    try {
      const res = await csrfFetch(
        `${ADMIN_BACKUPS_API}/${encodeURIComponent(item.name)}`,
        { method: 'DELETE' },
      );
      await parseApiResponse(res, t('errors.generic'));
      if (!mountedRef.current) return;
      setConfirmDeleteBackupName('');
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              backups: {
                ...prev.backups,
                items: prev.backups.items.filter(
                  (entry) => entry.name !== item.name,
                ),
              },
            }
          : prev,
      );
      notify({
        status: 'success',
        message: t('common.done'),
      });
    } catch (err) {
      if (!mountedRef.current) return;
      notifyError(err, t('errors.generic'));
    } finally {
      if (mountedRef.current) {
        setDeletingBackupName('');
      }
    }
  };

  return (
    <main className={adminStyles.page}>
      <AdminNav />

      <div className={styles.pageHead}>
        <div className={styles.pageHeadText}>
          <h1 className={adminStyles.title}>{t('adminControl.title')}</h1>
          <p className={styles.subtitle}>{t('adminControl.subtitle')}</p>
        </div>
        <button
          type="button"
          className={adminStyles.button}
          onClick={() => void loadOverview()}
          disabled={loading || !isOnline}
        >
          {loading ? t('common.refreshing') : t('common.refresh')}
        </button>
      </div>

      {summary && (
        <div
          className={styles.summaryStrip}
          role="region"
          aria-label={t('adminControl.title')}
        >
          <a
            href="#control-trash"
            className={`${styles.summaryCard} ${summary.trashCount > 0 ? styles.summaryCardWarn : ''}`}
          >
            <div className={styles.summaryTop}>
              <Trash2
                size={15}
                className={styles.summaryIcon}
                aria-hidden="true"
              />
              <span className={styles.summaryLabel}>
                {t('adminControl.summaryTrash')}
              </span>
            </div>
            <div className={styles.summaryValue}>
              {formatNumber(summary.trashCount, lang)}
              {summary.trashTruncated ? '+' : ''}
            </div>
          </a>

          <a
            href="#control-shares"
            className={`${styles.summaryCard} ${summary.sharesCount > 0 ? styles.summaryCardAccent : ''}`}
          >
            <div className={styles.summaryTop}>
              <Link2
                size={15}
                className={styles.summaryIcon}
                aria-hidden="true"
              />
              <span className={styles.summaryLabel}>
                {t('adminControl.summaryShares')}
              </span>
            </div>
            <div className={styles.summaryValue}>
              {formatNumber(summary.sharesCount, lang)}
            </div>
          </a>

          <a
            href="#control-drops"
            className={`${styles.summaryCard} ${activeDrops.length > 0 ? styles.summaryCardAccent : ''}`}
          >
            <div className={styles.summaryTop}>
              <FolderInput
                size={15}
                className={styles.summaryIcon}
                aria-hidden="true"
              />
              <span className={styles.summaryLabel}>
                {t('drop.controlSummaryDrops')}
              </span>
            </div>
            <div className={styles.summaryValue}>
              {formatNumber(activeDrops.length, lang)}
            </div>
          </a>

          <a href="#control-tokens" className={styles.summaryCard}>
            <div className={styles.summaryTop}>
              <KeyRound
                size={15}
                className={styles.summaryIcon}
                aria-hidden="true"
              />
              <span className={styles.summaryLabel}>
                {t('adminControl.summaryTokens')}
              </span>
            </div>
            <div className={styles.summaryValue}>
              {formatNumber(summary.tokensCount, lang)}
            </div>
          </a>

          <a
            href="#control-backups"
            className={`${styles.summaryCard} ${summary.backupEnabled ? styles.summaryCardOk : ''}`}
          >
            <div className={styles.summaryTop}>
              <Archive
                size={15}
                className={styles.summaryIcon}
                aria-hidden="true"
              />
              <span className={styles.summaryLabel}>
                {t('adminControl.summaryBackups')}
              </span>
            </div>
            <div className={styles.summaryValue}>
              {formatNumber(summary.backupsCount, lang)}
            </div>
          </a>
        </div>
      )}

      {!overview && loading && (
        <p className={adminStyles.empty}>{t('common.loading')}</p>
      )}

      {!overview && !loading && loadError && (
        <div className={styles.errorBox} role="alert">
          <p className={styles.errorText}>{t('errors.generic')}</p>
          <button
            type="button"
            className={adminStyles.button}
            onClick={() => void loadOverview()}
          >
            {t('common.retry')}
          </button>
        </div>
      )}

      {overview && (
        <div className={styles.sections}>
          {/* Section 1 — Trash (Pending Deletions) */}
          <section id="control-trash" className={styles.panel}>
            <div className={styles.panelHead}>
              <div className={styles.panelTitleGroup}>
                <h2 className={styles.panelTitle}>
                  <Trash2 size={16} aria-hidden="true" />
                  <span>{t('adminControl.sectionTrash')}</span>
                </h2>
                <span className={styles.countPill}>
                  {formatNumber(trashItems.length, lang)}
                  {overview.pendingDeletions.isTruncated ? '+' : ''}
                </span>
              </div>

              {trashItems.length > 0 && (
                <label className={styles.selectAllLabel}>
                  <input
                    type="checkbox"
                    checked={
                      trashItems.length > 0 &&
                      selectedTrashKeys.size === trashItems.length
                    }
                    onChange={toggleSelectAllTrash}
                    disabled={bulkTrashBusy}
                  />
                  <span>
                    {t('galleryEdit.selectAll', { count: trashItems.length })}
                  </span>
                </label>
              )}
            </div>

            {selectedTrashKeys.size > 0 && (
              <div
                className={styles.bulkBar}
                role="region"
                aria-label={t('galleryEdit.batchRegionAria')}
              >
                <span className={styles.bulkCount}>
                  {t('galleryEdit.selectedCount', {
                    count: selectedTrashKeys.size,
                  })}
                </span>
                {confirmBulkPurge ? (
                  <div className={styles.bulkConfirm}>
                    <span className={styles.bulkConfirmText}>
                      {t('adminControl.purgeConfirm')}
                    </span>
                    <div className={styles.inlineBtnRow}>
                      <button
                        type="button"
                        className={`${adminStyles.button} ${adminStyles.buttonSm}`}
                        onClick={() => setConfirmBulkPurge(false)}
                        disabled={bulkTrashBusy}
                      >
                        {t('common.cancel')}
                      </button>
                      <button
                        type="button"
                        className={`${adminStyles.button} ${adminStyles.buttonDanger} ${adminStyles.buttonSm}`}
                        onClick={() => void handleBulkPurge()}
                        disabled={bulkTrashBusy}
                      >
                        {t('adminControl.purgeNowBtn')}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className={styles.inlineBtnRow}>
                    <button
                      type="button"
                      className={`${adminStyles.button} ${adminStyles.buttonPrimary} ${adminStyles.buttonSm}`}
                      onClick={() => void handleBulkRestore()}
                      disabled={bulkTrashBusy || Boolean(trashBusyKey)}
                    >
                      <Undo2 size={13} aria-hidden="true" />
                      <span>{t('adminControl.restoreBtn')}</span>
                    </button>
                    <button
                      type="button"
                      className={`${adminStyles.button} ${adminStyles.buttonDanger} ${adminStyles.buttonSm}`}
                      onClick={() => setConfirmBulkPurge(true)}
                      disabled={bulkTrashBusy || Boolean(trashBusyKey)}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                      <span>{t('adminControl.purgeNowBtn')}</span>
                    </button>
                    <button
                      type="button"
                      className={`${adminStyles.button} ${adminStyles.buttonSm}`}
                      onClick={() => setSelectedTrashKeys(new Set())}
                      disabled={bulkTrashBusy}
                    >
                      {t('galleryEdit.clearSelection')}
                    </button>
                  </div>
                )}
              </div>
            )}

            {trashItems.length === 0 ? (
              <p className={styles.emptySection}>
                {t('adminControl.emptyTrash')}
              </p>
            ) : (
              <div className={styles.trashGrid}>
                {trashItems.map((item) => {
                  const cleanPath =
                    normalizeAlbumPath(item.folderPath) ||
                    extractFolderPathFromPreviewKey(item.key);
                  const daysLeft = Math.max(
                    0,
                    Math.floor(Number(item.deleteDaysLeft) || 0),
                  );
                  const isBusy = bulkTrashBusy || trashBusyKey === item.key;
                  const isSelected = selectedTrashKeys.has(item.key);

                  return (
                    <article
                      key={item.key}
                      className={`${styles.trashCard} ${isSelected ? styles.trashCardSelected : ''}`}
                    >
                      <div className={styles.trashThumbWrap}>
                        <label className={styles.trashCheckWrap}>
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onChange={() => toggleTrashSelection(item.key)}
                            disabled={bulkTrashBusy}
                            aria-label={item.name || item.key}
                          />
                        </label>
                        {item.url ? (
                          <img
                            src={item.url}
                            alt={item.name || item.key}
                            loading="lazy"
                            decoding="async"
                            className={styles.trashThumb}
                          />
                        ) : (
                          <div className={styles.trashThumbPlaceholder} />
                        )}
                        {item.isVideo && (
                          <span
                            className={styles.videoBadge}
                            aria-hidden="true"
                          >
                            <Play size={12} />
                          </span>
                        )}
                        <span
                          className={styles.daysBadge}
                          title={formatDateTime(item.deleteDueAt, lang)}
                        >
                          <Clock3 size={12} aria-hidden="true" />
                          <span>
                            {t('adminControl.daysLeft', { count: daysLeft })}
                          </span>
                        </span>
                      </div>

                      <div className={styles.trashBody}>
                        <div className={styles.trashAlbumRow}>
                          <Link
                            to={`/edit/${cleanPath}`}
                            className={styles.albumLink}
                          >
                            {sanitizeDisplayText(
                              item.albumTitle || cleanPath,
                              80,
                            )}
                          </Link>
                          {item.albumTitle && cleanPath && (
                            <span className={styles.monoSub}>{cleanPath}</span>
                          )}
                        </div>

                        {confirmPurgeKey === item.key ? (
                          <div
                            className={adminStyles.inlineConfirm}
                            role="group"
                          >
                            <span className={adminStyles.inlineConfirmText}>
                              {t('adminControl.purgeConfirm')}
                            </span>
                            <div className={adminStyles.inlineConfirmBtns}>
                              <button
                                type="button"
                                className={`${adminStyles.button} ${adminStyles.buttonSm}`}
                                onClick={() => setConfirmPurgeKey('')}
                                disabled={isBusy}
                              >
                                {t('common.cancel')}
                              </button>
                              <button
                                type="button"
                                className={`${adminStyles.button} ${adminStyles.buttonDanger} ${adminStyles.buttonSm}`}
                                onClick={() => void handlePurgeSingle(item)}
                                disabled={isBusy}
                              >
                                {t('common.delete')}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className={styles.trashActions}>
                            <button
                              type="button"
                              className={`${adminStyles.button} ${adminStyles.buttonPrimary} ${adminStyles.buttonSm} ${styles.iconActionBtn}`}
                              onClick={() => void handleRestoreSingle(item)}
                              disabled={isBusy}
                            >
                              <Undo2 size={13} aria-hidden="true" />
                              <span>{t('adminControl.restoreBtn')}</span>
                            </button>
                            <button
                              type="button"
                              className={`${adminStyles.button} ${adminStyles.buttonDanger} ${adminStyles.buttonSm} ${styles.iconActionBtn}`}
                              onClick={() => setConfirmPurgeKey(item.key)}
                              disabled={isBusy}
                            >
                              <Trash2 size={13} aria-hidden="true" />
                              <span>{t('adminControl.purgeNowBtn')}</span>
                            </button>
                          </div>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>

          {/* Section 2 — Active Guest Share Links */}
          <section id="control-shares" className={styles.panel}>
            <div className={styles.panelHead}>
              <div className={styles.panelTitleGroup}>
                <h2 className={styles.panelTitle}>
                  <Link2 size={16} aria-hidden="true" />
                  <span>{t('adminControl.sectionShares')}</span>
                </h2>
                <span className={styles.countPill}>
                  {formatNumber(activeShares.length, lang)}
                </span>
              </div>
            </div>

            {activeShares.length === 0 ? (
              <p className={styles.emptySection}>
                {t('adminControl.emptyShares')}
              </p>
            ) : (
              <div className={styles.listStack}>
                {activeShares.map((share) => {
                  const cleanPath = normalizeAlbumPath(share.folderPath);
                  const isBusy = revokingShareId === share.id;
                  return (
                    <article key={share.id} className={styles.rowCard}>
                      <div className={styles.rowMain}>
                        <div className={styles.rowHeader}>
                          <Link
                            to={`/${cleanPath}`}
                            className={styles.albumLink}
                          >
                            <span>
                              {sanitizeDisplayText(
                                share.albumTitle || cleanPath,
                                80,
                              )}
                            </span>
                            <ExternalLink size={12} aria-hidden="true" />
                          </Link>
                          <span className={styles.monoSub}>{cleanPath}</span>
                        </div>

                        <div className={styles.rowSubTitle}>
                          {sanitizeDisplayText(
                            share.label || t('shareModal.defaultLinkLabel'),
                            80,
                          )}
                        </div>

                        <div className={styles.badgeRow}>
                          <span
                            className={`${adminStyles.badge} ${adminStyles.badgeAccent}`}
                          >
                            {formatShareScopeText(share, t)}
                          </span>
                          <span className={adminStyles.badge}>
                            {formatShareViewsText(share, { lang, t })}
                          </span>
                          <span
                            className={`${adminStyles.badge} ${share.allowDownload ? adminStyles.badgeWarn : ''}`}
                          >
                            {share.allowDownload
                              ? t('shareModal.hdAllowed')
                              : t('shareModal.viewOnly')}
                          </span>
                          <span className={adminStyles.badge}>
                            {t('shareModal.untilDate', {
                              date: formatDateTime(share.expiresAt, lang),
                            })}
                          </span>
                          {share.createdBy && (
                            <span className={adminStyles.badge}>
                              {sanitizeDisplayText(share.createdBy, 48)}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className={styles.rowSide}>
                        {confirmRevokeShareId === share.id ? (
                          <div
                            className={adminStyles.inlineConfirm}
                            role="group"
                          >
                            <span className={adminStyles.inlineConfirmText}>
                              {t('adminControl.revokeConfirm')}
                            </span>
                            <div className={adminStyles.inlineConfirmBtns}>
                              <button
                                type="button"
                                className={`${adminStyles.button} ${adminStyles.buttonSm}`}
                                onClick={() => setConfirmRevokeShareId('')}
                                disabled={isBusy}
                              >
                                {t('common.cancel')}
                              </button>
                              <button
                                type="button"
                                className={`${adminStyles.button} ${adminStyles.buttonDanger} ${adminStyles.buttonSm}`}
                                onClick={() => void handleRevokeShare(share)}
                                disabled={isBusy}
                              >
                                {t('adminControl.revokeBtn')}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className={`${adminStyles.button} ${adminStyles.buttonDanger} ${adminStyles.buttonSm}`}
                            onClick={() => setConfirmRevokeShareId(share.id)}
                            disabled={Boolean(revokingShareId)}
                          >
                            {t('adminControl.revokeBtn')}
                          </button>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>

          {/* Section 2b — Active Photo Drop Links */}
          <section id="control-drops" className={styles.panel}>
            <div className={styles.panelHead}>
              <div className={styles.panelTitleGroup}>
                <h2 className={styles.panelTitle}>
                  <FolderInput size={16} aria-hidden="true" />
                  <span>{t('drop.controlSectionTitle')}</span>
                </h2>
                <span className={styles.countPill}>
                  {formatNumber(activeDrops.length, lang)}
                </span>
              </div>
            </div>

            {activeDrops.length === 0 ? (
              <p className={styles.emptySection}>
                {t('drop.controlEmptyDrops')}
              </p>
            ) : (
              <div className={styles.listStack}>
                {activeDrops.map((drop) => {
                  const cleanPath = normalizeAlbumPath(drop.folderPath);
                  const isBusy = revokingDropId === drop.id;
                  const uploaded = Math.max(
                    0,
                    Math.floor(Number(drop.uploadedCount) || 0),
                  );
                  const maxFiles = Math.max(
                    1,
                    Math.floor(Number(drop.maxFiles) || 1),
                  );
                  return (
                    <article key={drop.id} className={styles.rowCard}>
                      <div className={styles.rowMain}>
                        <div className={styles.rowHeader}>
                          <Link
                            to={`/${cleanPath}`}
                            className={styles.albumLink}
                          >
                            <span>
                              {sanitizeDisplayText(
                                drop.albumTitle || cleanPath,
                                80,
                              )}
                            </span>
                            <ExternalLink size={12} aria-hidden="true" />
                          </Link>
                          <span className={styles.monoSub}>{cleanPath}</span>
                        </div>

                        {drop.label && (
                          <div className={styles.rowSubTitle}>
                            {sanitizeDisplayText(drop.label, 80)}
                          </div>
                        )}

                        <div className={styles.badgeRow}>
                          <span
                            className={`${adminStyles.badge} ${adminStyles.badgeAccent}`}
                          >
                            {t('drop.progressBadge', {
                              uploaded: formatNumber(uploaded, lang),
                              max: formatNumber(maxFiles, lang),
                            })}
                          </span>
                          <span className={adminStyles.badge}>
                            {t('shareModal.untilDate', {
                              date: formatDateTime(drop.expiresAt, lang),
                            })}
                          </span>
                          {drop.createdBy && (
                            <span className={adminStyles.badge}>
                              {sanitizeDisplayText(drop.createdBy, 48)}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className={styles.rowSide}>
                        {confirmRevokeDropId === drop.id ? (
                          <div
                            className={adminStyles.inlineConfirm}
                            role="group"
                          >
                            <span className={adminStyles.inlineConfirmText}>
                              {t('drop.revokeConfirm')}
                            </span>
                            <div className={adminStyles.inlineConfirmBtns}>
                              <button
                                type="button"
                                className={`${adminStyles.button} ${adminStyles.buttonSm}`}
                                onClick={() => setConfirmRevokeDropId('')}
                                disabled={isBusy}
                              >
                                {t('common.cancel')}
                              </button>
                              <button
                                type="button"
                                className={`${adminStyles.button} ${adminStyles.buttonDanger} ${adminStyles.buttonSm}`}
                                onClick={() => void handleRevokeDrop(drop)}
                                disabled={isBusy}
                              >
                                {t('drop.revokeBtn')}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className={`${adminStyles.button} ${adminStyles.buttonDanger} ${adminStyles.buttonSm}`}
                            onClick={() => setConfirmRevokeDropId(drop.id)}
                            disabled={Boolean(revokingDropId)}
                          >
                            {t('drop.revokeBtn')}
                          </button>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>

          {/* Section 3 — Active Upload Tokens (iOS Shortcuts) */}
          <section id="control-tokens" className={styles.panel}>
            <div className={styles.panelHead}>
              <div className={styles.panelTitleGroup}>
                <h2 className={styles.panelTitle}>
                  <KeyRound size={16} aria-hidden="true" />
                  <span>{t('adminControl.sectionTokens')}</span>
                </h2>
                <span className={styles.countPill}>
                  {formatNumber(uploadTokens.length, lang)}
                </span>
              </div>
            </div>

            {uploadTokens.length === 0 ? (
              <p className={styles.emptySection}>
                {t('adminControl.emptyTokens')}
              </p>
            ) : (
              <div className={styles.listStack}>
                {uploadTokens.map((token) => {
                  const isBusy = revokingTokenId === token.id;
                  return (
                    <article key={token.id} className={styles.rowCard}>
                      <div className={styles.rowMain}>
                        <div className={styles.rowHeader}>
                          <span className={styles.strongName}>
                            {sanitizeDisplayText(
                              token.username || `#${token.userId}`,
                              60,
                            )}
                          </span>
                          <span className={adminStyles.badge}>
                            {sanitizeDisplayText(token.label || 'iOS', 60)}
                          </span>
                        </div>
                        <div className={styles.metaLine}>
                          <span className={styles.metaItem}>
                            {t('shortcuts.tokenCreatedAt', {
                              date: formatDateTime(token.createdAt, lang),
                            })}
                          </span>
                          <span
                            className={styles.metaItem}
                            title={
                              token.lastUsedAt
                                ? formatDateTime(token.lastUsedAt, lang)
                                : undefined
                            }
                          >
                            {token.lastUsedAt
                              ? t('shortcuts.tokenLastUsed', {
                                  date: formatRelative(token.lastUsedAt, lang),
                                })
                              : t('shortcuts.tokenNeverUsed')}
                          </span>
                          {token.expiresAt && (
                            <span className={styles.metaItem}>
                              {t('shareModal.untilDate', {
                                date: formatDateTime(token.expiresAt, lang),
                              })}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className={styles.rowSide}>
                        {confirmRevokeTokenId === token.id ? (
                          <div
                            className={adminStyles.inlineConfirm}
                            role="group"
                          >
                            <span className={adminStyles.inlineConfirmText}>
                              {t('adminControl.revokeConfirm')}
                            </span>
                            <div className={adminStyles.inlineConfirmBtns}>
                              <button
                                type="button"
                                className={`${adminStyles.button} ${adminStyles.buttonSm}`}
                                onClick={() => setConfirmRevokeTokenId('')}
                                disabled={isBusy}
                              >
                                {t('common.cancel')}
                              </button>
                              <button
                                type="button"
                                className={`${adminStyles.button} ${adminStyles.buttonDanger} ${adminStyles.buttonSm}`}
                                onClick={() => void handleRevokeToken(token)}
                                disabled={isBusy}
                              >
                                {t('adminControl.revokeBtn')}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className={`${adminStyles.button} ${adminStyles.buttonDanger} ${adminStyles.buttonSm}`}
                            onClick={() => setConfirmRevokeTokenId(token.id)}
                            disabled={Boolean(revokingTokenId)}
                          >
                            {t('adminControl.revokeBtn')}
                          </button>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>

          {/* Section 4 — Automated DB Backups in S3 */}
          <section id="control-backups" className={styles.panel}>
            <div className={styles.panelHead}>
              <div className={styles.panelTitleGroup}>
                <h2 className={styles.panelTitle}>
                  <Archive size={16} aria-hidden="true" />
                  <span>{t('adminControl.sectionBackups')}</span>
                </h2>
                <span className={styles.countPill}>
                  {formatNumber(backups?.items?.length || 0, lang)}
                </span>
              </div>

              <button
                type="button"
                className={`${adminStyles.button} ${adminStyles.buttonPrimary} ${adminStyles.buttonSm} ${styles.iconActionBtn}`}
                onClick={() => void handleBackupNow()}
                disabled={backupBusy || !isOnline}
              >
                <RefreshCw
                  size={13}
                  className={backupBusy ? styles.spinIcon : undefined}
                  aria-hidden="true"
                />
                <span>
                  {backupBusy
                    ? t('adminControl.backupRunning')
                    : t('adminControl.backupNowBtn')}
                </span>
              </button>
            </div>

            <div className={styles.backupStatusRow}>
              {backups?.config?.enabled ? (
                <>
                  <span
                    className={`${adminStyles.badge} ${backups.config.encrypted ? adminStyles.badgeOk : adminStyles.badgeWarn}`}
                  >
                    {backups.config.encrypted ? (
                      <Lock size={12} aria-hidden="true" />
                    ) : (
                      <ShieldAlert size={12} aria-hidden="true" />
                    )}
                    <span>
                      {backups.config.encrypted
                        ? t('adminControl.backupEncrypted')
                        : t('adminControl.backupPlain')}
                    </span>
                  </span>
                  <span className={styles.scheduleHint}>
                    {t('adminControl.backupScheduleHint', {
                      hours: backups.config.intervalHours,
                      count: backups.config.retentionCount,
                    })}
                  </span>
                  <span className={styles.monoSub}>
                    {backups.config.prefix}/
                  </span>
                </>
              ) : (
                <span className={styles.scheduleHint}>
                  {t('adminControl.backupDisabledHint')}
                </span>
              )}
            </div>

            {(backups?.error || backups?.lastStatus?.status === 'error') && (
              <p className={styles.backupErrorNote} role="alert">
                <span>
                  {sanitizeDisplayText(
                    backups.error ||
                      backups.lastStatus?.error ||
                      t('admin.backupFailedToast'),
                    180,
                  )}
                </span>
                {!backups.error && backups.lastStatus?.at && (
                  <span className={styles.backupErrorTime}>
                    {' '}
                    ({formatDateTime(backups.lastStatus.at, lang)})
                  </span>
                )}
              </p>
            )}

            {!backups?.items?.length ? (
              <p className={styles.emptySection}>
                {t('adminControl.emptyBackups')}
              </p>
            ) : (
              <div className={styles.listStack}>
                {backups.items.map((item) => {
                  const isBusy = deletingBackupName === item.name;
                  return (
                    <article key={item.name} className={styles.rowCard}>
                      <div className={styles.rowMain}>
                        <div className={styles.rowHeader}>
                          <code className={styles.backupFileName}>
                            {item.name}
                          </code>
                          <span
                            className={`${adminStyles.badge} ${item.encrypted ? adminStyles.badgeOk : adminStyles.badgeWarn}`}
                          >
                            {item.encrypted ? (
                              <Shield size={11} aria-hidden="true" />
                            ) : (
                              <ShieldAlert size={11} aria-hidden="true" />
                            )}
                            <span>
                              {item.encrypted
                                ? t('adminControl.backupEncrypted')
                                : t('adminControl.backupPlain')}
                            </span>
                          </span>
                        </div>
                        <div className={styles.metaLine}>
                          <span className={styles.metaItem}>
                            {formatBytes(item.sizeBytes ?? item.size, lang)}
                          </span>
                          <span
                            className={styles.metaItem}
                            title={formatRelative(item.lastModified, lang)}
                          >
                            {formatDateTime(item.lastModified, lang)}
                          </span>
                        </div>
                      </div>

                      <div className={styles.rowSide}>
                        {confirmDeleteBackupName === item.name ? (
                          <div
                            className={adminStyles.inlineConfirm}
                            role="group"
                          >
                            <span className={adminStyles.inlineConfirmText}>
                              {t('adminControl.backupDeleteConfirm', {
                                name: item.name,
                              })}
                            </span>
                            <div className={adminStyles.inlineConfirmBtns}>
                              <button
                                type="button"
                                className={`${adminStyles.button} ${adminStyles.buttonSm}`}
                                onClick={() => setConfirmDeleteBackupName('')}
                                disabled={isBusy}
                              >
                                {t('common.cancel')}
                              </button>
                              <button
                                type="button"
                                className={`${adminStyles.button} ${adminStyles.buttonDanger} ${adminStyles.buttonSm}`}
                                onClick={() => void handleDeleteBackup(item)}
                                disabled={isBusy}
                              >
                                {t('common.delete')}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className={`${adminStyles.button} ${adminStyles.buttonDanger} ${adminStyles.buttonSm}`}
                            onClick={() =>
                              setConfirmDeleteBackupName(item.name)
                            }
                            disabled={Boolean(deletingBackupName)}
                          >
                            {t('common.delete')}
                          </button>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}

      <footer className={adminStyles.adminFooter}>
        <span className={adminStyles.adminFooterHint}>
          {t('account.currentAccount')}
        </span>
        <AccountMenu placement="up" showName />
      </footer>
    </main>
  );
}
