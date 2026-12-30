import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  Copy,
  Globe,
  Link2,
  Lock,
  Play,
  Share2,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import InfoHint from '@/components/InfoHint/InfoHint';
import { useDialogA11y } from '@/components/useDialogA11y';
import { useCsrfFetch } from '@/hooks/useCsrfFetch';
import { formatNumber, useI18n } from '@/i18n';
import { parseApiResponse } from '@/utils/apiResponse';
import { formatDateTime } from '@/utils/formatTime';
import { notify, notifyError } from '@/utils/notifications';
import { resolvePreviewSrc } from '@/utils/offlinePreviewCache';
import styles from './ShareModal.module.css';

const SHARES_API = '/api/gallery/shares';
const DROPS_API = '/api/gallery/drops';
const PREVIEWS_API = '/api/gallery/previews';

// === PURE HELPERS START ===
const MAX_SELECTED_SHARE_ITEMS = 500;

const TTL_OPTIONS = [
  { hours: 1, labelKey: 'shareModal.ttl1h' },
  { hours: 24, labelKey: 'shareModal.ttl24h' },
  { hours: 72, labelKey: 'shareModal.ttl3d' },
  { hours: 168, labelKey: 'shareModal.ttl7d' },
  { hours: 720, labelKey: 'shareModal.ttl30d' },
];

const MAX_VIEWS_OPTIONS = [null, 1, 3, 5, 10, 25];

const DROP_TTL_OPTIONS = [
  { hours: 24, labelKey: 'shareModal.ttl24h' },
  { hours: 72, labelKey: 'shareModal.ttl3d' },
  { hours: 168, labelKey: 'shareModal.ttl7d' },
  { hours: 720, labelKey: 'shareModal.ttl30d' },
];

const DROP_MAX_FILES_OPTIONS = [15, 30, 50, 100];

function buildPrivateShareUrl(folderPath, selectedKey = null, origin = '') {
  const cleanFolder = String(folderPath || '')
    .trim()
    .replace(/^\/+|\/+$/g, '');
  const basePath = cleanFolder ? `/${cleanFolder}` : '/';
  const query =
    typeof selectedKey === 'string' && selectedKey.trim()
      ? `?item=${encodeURIComponent(selectedKey.trim())}`
      : '';
  const cleanOrigin = String(origin || '').replace(/\/+$/, '');
  return `${cleanOrigin}${basePath}${query}`;
}

function normalizeOptionalUserId(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const num = Number(value);
  return Number.isInteger(num) && num > 0 ? num : null;
}

function canRevokeLink(item, { isAdmin = false, currentUserId = null } = {}) {
  if (isAdmin) return true;
  const ownerId = normalizeOptionalUserId(
    item?.createdByUserId ?? item?.created_by_user_id,
  );
  const requesterId = normalizeOptionalUserId(currentUserId);
  if (ownerId === null || requesterId === null) {
    return true;
  }
  return ownerId === requesterId;
}

function normalizeShareRow(row) {
  if (!row || typeof row !== 'object') return null;
  const rawMaxViews = row.maxViews ?? row.max_views;
  const parsedMaxViews =
    rawMaxViews === null || rawMaxViews === undefined || rawMaxViews === ''
      ? null
      : Number(rawMaxViews);
  const maxViews =
    Number.isInteger(parsedMaxViews) && parsedMaxViews >= 1
      ? parsedMaxViews
      : null;

  const rawSelectedItems = Array.isArray(row.selectedItems)
    ? row.selectedItems
    : Array.isArray(row.selected_items)
      ? row.selected_items
      : null;

  const rawSelectedCount = row.selectedCount ?? row.selected_count;
  let selectedCount = null;
  if (
    rawSelectedCount !== null &&
    rawSelectedCount !== undefined &&
    Number.isFinite(Number(rawSelectedCount))
  ) {
    selectedCount = Math.max(0, Math.floor(Number(rawSelectedCount)));
  } else if (rawSelectedItems) {
    selectedCount = rawSelectedItems.length;
  }

  return {
    id: String(row.id || ''),
    label: String(row.label || '').trim(),
    allowDownload: Boolean(row.allowDownload ?? row.allow_download),
    expiresAt: row.expiresAt ?? row.expires_at ?? null,
    viewsCount: Number(row.viewsCount ?? row.views_count ?? 0) || 0,
    maxViews,
    selectedCount,
    selectedItems: rawSelectedItems,
    createdByUserId: normalizeOptionalUserId(
      row.createdByUserId ?? row.created_by_user_id,
    ),
    createdAt: row.createdAt ?? row.created_at ?? null,
  };
}

function toggleSelectedKey(
  selectedKeys,
  key,
  maxLimit = MAX_SELECTED_SHARE_ITEMS,
) {
  const next = new Set(selectedKeys);
  const clean = String(key || '').trim();
  if (!clean) return next;
  if (next.has(clean)) {
    next.delete(clean);
  } else if (next.size < maxLimit) {
    next.add(clean);
  }
  return next;
}

function selectAllItemKeys(items, maxLimit = MAX_SELECTED_SHARE_ITEMS) {
  const next = new Set();
  if (!Array.isArray(items)) return next;
  for (const item of items) {
    const key = typeof item === 'string' ? item : item?.key;
    const clean = String(key || '').trim();
    if (!clean) continue;
    next.add(clean);
    if (next.size >= maxLimit) break;
  }
  return next;
}

function clearSelectedKeys() {
  return new Set();
}

function buildCreateSharePayload({
  folderPath,
  ttlHours = 168,
  label = '',
  allowDownload = false,
  scope = 'all',
  selectedKeys = null,
  initialSelectedKey = null,
  maxViews = null,
}) {
  const cleanInitial =
    typeof initialSelectedKey === 'string' ? initialSelectedKey.trim() : '';
  let selectedItems = null;

  if (cleanInitial) {
    selectedItems = [cleanInitial];
  } else if (scope === 'selected') {
    const unique = Array.from(selectedKeys || [])
      .map((k) => String(k || '').trim())
      .filter(Boolean)
      .slice(0, MAX_SELECTED_SHARE_ITEMS);
    if (unique.length === 0) {
      return { errorKey: 'shareModal.selectAtLeastOne', payload: null };
    }
    selectedItems = unique;
  }

  const normalizedMaxViews =
    Number.isInteger(maxViews) && maxViews >= 1 ? maxViews : null;

  return {
    errorKey: null,
    payload: {
      path: folderPath,
      ttlHours,
      label: String(label || '').trim() || undefined,
      allowDownload: Boolean(allowDownload),
      selectedItems,
      maxViews: normalizedMaxViews,
    },
  };
}

function formatShareScopeBadge(share, t, lang) {
  if (
    share?.selectedCount === null ||
    share?.selectedCount === undefined ||
    !Number.isFinite(Number(share.selectedCount))
  ) {
    return t('shareModal.scopeBadgeAll');
  }
  if (share.selectedCount === 1) {
    return t('shareModal.scopeBadgeSingle');
  }
  return t('shareModal.scopeBadgeSelected', {
    count: formatNumber(share.selectedCount, lang),
  });
}

function formatShareViewsMeta(share, t, lang) {
  const views = formatNumber(Number(share?.viewsCount) || 0, lang);
  if (Number.isInteger(share?.maxViews) && share.maxViews > 0) {
    return t('shareModal.viewsWithLimit', {
      views,
      max: formatNumber(share.maxViews, lang),
    });
  }
  return t('shareModal.viewsCount', { count: views });
}

function normalizeDropRow(row) {
  if (!row || typeof row !== 'object') return null;
  const maxFiles = Math.max(
    1,
    Math.floor(Number(row.maxFiles ?? row.max_files ?? 50) || 50),
  );
  const uploadedCount = Math.max(
    0,
    Math.floor(Number(row.uploadedCount ?? row.uploaded_count ?? 0) || 0),
  );
  const rawRemaining = row.remainingFiles ?? row.remaining_files;
  const remainingFiles = Number.isFinite(Number(rawRemaining))
    ? Math.max(0, Math.floor(Number(rawRemaining)))
    : Math.max(0, maxFiles - uploadedCount);

  return {
    id: String(row.id || ''),
    folderPath: String(row.folderPath ?? row.folder_path ?? '').trim(),
    label: String(row.label || '').trim(),
    maxFiles,
    uploadedCount,
    remainingFiles,
    expiresAt: row.expiresAt ?? row.expires_at ?? null,
    createdBy: String(row.createdBy ?? row.created_by ?? '').trim(),
    createdByUserId: normalizeOptionalUserId(
      row.createdByUserId ?? row.created_by_user_id,
    ),
    createdAt: row.createdAt ?? row.created_at ?? null,
  };
}

function buildCreateDropPayload({
  folderPath,
  ttlHours = 168,
  maxFiles = 50,
  label = '',
}) {
  const cleanTtl = Math.min(
    720,
    Math.max(1, Math.floor(Number(ttlHours) || 168)),
  );
  const cleanMaxFiles = Math.min(
    500,
    Math.max(1, Math.floor(Number(maxFiles) || 50)),
  );
  const cleanLabel = String(label || '')
    .trim()
    .slice(0, 80);
  return {
    path: folderPath,
    ttlHours: cleanTtl,
    maxFiles: cleanMaxFiles,
    label: cleanLabel || undefined,
  };
}

function buildDropShareUrl(dropPathOrToken, origin = '') {
  const raw = String(dropPathOrToken || '').trim();
  if (!raw) return '';
  const cleanOrigin = String(origin || '').replace(/\/+$/, '');
  const cleanPath = raw.startsWith('/drop/')
    ? raw.replace(/^\/+/, '')
    : raw.startsWith('drop/')
      ? raw
      : `drop/${raw.replace(/^\/+/, '')}`;
  return cleanOrigin ? `${cleanOrigin}/${cleanPath}` : `/${cleanPath}`;
}
// === PURE HELPERS END ===

async function copyText(text) {
  if (
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function'
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fallback на execCommand (например, потеря user activation в Safari)
    }
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  let ok = false;
  try {
    textarea.select();
    ok = document.execCommand('copy');
  } finally {
    textarea.value = '';
    textarea.remove();
  }
  if (!ok) {
    throw new Error('copy failed');
  }
}

export default function ShareModal({
  open,
  folderPath,
  albumTitle,
  onClose,
  albumItems = [],
  totalAlbumItems = null,
  initialSelectedKey = null,
  canCreateGuestLink = true,
  currentUser = null,
  isAdmin: isAdminProp,
  currentUserId: currentUserIdProp,
  privateUrl = '',
}) {
  const { lang, t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;

  const csrfFetch = useCsrfFetch();
  const modalRef = useRef(null);
  const openRef = useRef(open);
  openRef.current = open;
  const folderPathRef = useRef(folderPath);
  folderPathRef.current = folderPath;
  const loadAbortRef = useRef(null);
  const dropsAbortRef = useRef(null);
  const pickerAbortRef = useRef(null);
  const activeMutationsRef = useRef(new Set());
  const loadSeqRef = useRef(0);
  const dropsSeqRef = useRef(0);
  const viewTabRef = useRef(null);
  const dropTabRef = useRef(null);
  const createdGuestRef = useRef(null);
  const createdDropRef = useRef(null);
  const isMountedRef = useRef(true);

  const resolvedIsAdmin =
    isAdminProp !== undefined
      ? Boolean(isAdminProp)
      : String(currentUser?.role || '').toLowerCase() === 'admin';
  const resolvedCurrentUserId =
    currentUserIdProp !== undefined
      ? currentUserIdProp
      : (currentUser?.id ?? null);

  const abortAllActiveMutations = useCallback(() => {
    for (const controller of activeMutationsRef.current) {
      controller.abort();
    }
    activeMutationsRef.current.clear();
  }, []);

  const isSingleItemMode = Boolean(
    typeof initialSelectedKey === 'string' && initialSelectedKey.trim(),
  );
  const cleanInitialKey = isSingleItemMode ? initialSelectedKey.trim() : '';

  const [guestTab, setGuestTab] = useState('view'); // 'view' | 'drop'
  const [shares, setShares] = useState([]);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [revokingId, setRevokingId] = useState('');

  const [drops, setDrops] = useState([]);
  const [dropsLoading, setDropsLoading] = useState(false);
  const [dropsLoaded, setDropsLoaded] = useState(false);
  const [creatingDrop, setCreatingDrop] = useState(false);
  const [revokingDropId, setRevokingDropId] = useState('');
  const [dropTtlHours, setDropTtlHours] = useState(168);
  const [dropMaxFiles, setDropMaxFiles] = useState(50);
  const [dropLabel, setDropLabel] = useState('');
  const [createdDropUrl, setCreatedDropUrl] = useState('');
  const [createdDropId, setCreatedDropId] = useState('');
  const [copiedDrop, setCopiedDrop] = useState(false);

  const [scope, setScope] = useState('all'); // 'all' | 'selected'
  const [selectedKeys, setSelectedKeys] = useState(() => new Set());
  const [pickerItems, setPickerItems] = useState([]);
  const [pickerTotal, setPickerTotal] = useState(null);
  const [pickerLoading, setPickerLoading] = useState(false);
  const [pickerFetchedFull, setPickerFetchedFull] = useState(false);

  const [ttlHours, setTtlHours] = useState(168);
  const [maxViews, setMaxViews] = useState(null);
  const [label, setLabel] = useState('');
  const [allowDownload, setAllowDownload] = useState(false);
  const [createdUrl, setCreatedUrl] = useState('');
  const [createdShareId, setCreatedShareId] = useState('');
  const [copiedGuest, setCopiedGuest] = useState(false);
  const [copiedPrivate, setCopiedPrivate] = useState(false);

  const canWebShare =
    typeof navigator !== 'undefined' && typeof navigator.share === 'function';

  const resolvedPrivateUrl = useMemo(() => {
    if (privateUrl) return privateUrl;
    const origin =
      typeof window !== 'undefined' ? window.location.origin || '' : '';
    return buildPrivateShareUrl(folderPath, cleanInitialKey || null, origin);
  }, [privateUrl, folderPath, cleanInitialKey]);

  const singleItemRecord = useMemo(() => {
    if (!cleanInitialKey) return null;
    return (
      albumItems.find((it) => it?.key === cleanInitialKey) ||
      pickerItems.find((it) => it?.key === cleanInitialKey) || {
        key: cleanInitialKey,
      }
    );
  }, [cleanInitialKey, albumItems, pickerItems]);

  useDialogA11y({
    open,
    containerRef: modalRef,
    onClose,
  });

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
      dropsAbortRef.current?.abort();
      dropsAbortRef.current = null;
      pickerAbortRef.current?.abort();
      pickerAbortRef.current = null;
      abortAllActiveMutations();
    };
  }, [abortAllActiveMutations]);

  const loadShares = useCallback(async () => {
    if (!folderPath || !canCreateGuestLink) return;
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const seq = ++loadSeqRef.current;

    setLoading(true);
    try {
      const params = new URLSearchParams({ path: folderPath });
      const res = await fetch(`${SHARES_API}?${params}`, {
        credentials: 'include',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (
        !isMountedRef.current ||
        !openRef.current ||
        folderPathRef.current !== folderPath ||
        controller.signal.aborted ||
        seq !== loadSeqRef.current
      ) {
        return;
      }
      const { data } = await parseApiResponse(
        res,
        tRef.current('shareModal.loadError'),
      );
      if (
        !isMountedRef.current ||
        !openRef.current ||
        folderPathRef.current !== folderPath ||
        controller.signal.aborted ||
        seq !== loadSeqRef.current
      ) {
        return;
      }
      const rawList = Array.isArray(data?.shares)
        ? data.shares
        : Array.isArray(data?.items)
          ? data.items
          : [];
      setShares(rawList.map(normalizeShareRow).filter((row) => row && row.id));
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) {
        return;
      }
      if (
        isMountedRef.current &&
        openRef.current &&
        seq === loadSeqRef.current
      ) {
        notifyError(err, tRef.current('shareModal.loadError'));
      }
    } finally {
      if (loadAbortRef.current === controller) {
        loadAbortRef.current = null;
      }
      if (isMountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [folderPath, canCreateGuestLink]);

  const loadDrops = useCallback(async () => {
    if (!folderPath || !canCreateGuestLink || isSingleItemMode) return;
    dropsAbortRef.current?.abort();
    const controller = new AbortController();
    dropsAbortRef.current = controller;
    const seq = ++dropsSeqRef.current;

    setDropsLoading(true);
    try {
      const params = new URLSearchParams({ path: folderPath });
      const res = await fetch(`${DROPS_API}?${params}`, {
        credentials: 'include',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (
        !isMountedRef.current ||
        !openRef.current ||
        folderPathRef.current !== folderPath ||
        controller.signal.aborted ||
        seq !== dropsSeqRef.current
      ) {
        return;
      }
      const { data } = await parseApiResponse(
        res,
        tRef.current('shareModal.loadError'),
      );
      if (
        !isMountedRef.current ||
        !openRef.current ||
        folderPathRef.current !== folderPath ||
        controller.signal.aborted ||
        seq !== dropsSeqRef.current
      ) {
        return;
      }
      const rawList = Array.isArray(data?.drops) ? data.drops : [];
      setDrops(rawList.map(normalizeDropRow).filter((row) => row && row.id));
      setDropsLoaded(true);
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) {
        return;
      }
      if (
        isMountedRef.current &&
        openRef.current &&
        seq === dropsSeqRef.current
      ) {
        notifyError(err, tRef.current('shareModal.loadError'));
      }
    } finally {
      if (dropsAbortRef.current === controller) {
        dropsAbortRef.current = null;
      }
      if (isMountedRef.current && seq === dropsSeqRef.current) {
        setDropsLoading(false);
      }
    }
  }, [folderPath, canCreateGuestLink, isSingleItemMode]);

  useEffect(() => {
    if (!open) {
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
      dropsAbortRef.current?.abort();
      dropsAbortRef.current = null;
      pickerAbortRef.current?.abort();
      pickerAbortRef.current = null;
      abortAllActiveMutations();
      setGuestTab('view');
      setCreatedUrl('');
      setCreatedShareId('');
      setCopiedGuest(false);
      setCopiedPrivate(false);
      setCreating(false);
      setRevokingId('');
      setCreatedDropUrl('');
      setCreatedDropId('');
      setCopiedDrop(false);
      setCreatingDrop(false);
      setRevokingDropId('');
      setDropsLoaded(false);
      return undefined;
    }

    setGuestTab('view');
    setCreatedUrl('');
    setCreatedShareId('');
    setCopiedGuest(false);
    setCopiedPrivate(false);
    setLabel('');
    setAllowDownload(false);
    setTtlHours(168);
    setMaxViews(null);
    setDropTtlHours(168);
    setDropMaxFiles(50);
    setDropLabel('');
    setCreatedDropUrl('');
    setCreatedDropId('');
    setCopiedDrop(false);
    setDrops([]);
    setDropsLoaded(false);
    setDropsLoading(false);
    setScope(isSingleItemMode ? 'selected' : 'all');
    setSelectedKeys(isSingleItemMode ? new Set([cleanInitialKey]) : new Set());
    const seedItems = Array.isArray(albumItems)
      ? albumItems.filter((it) => it?.key)
      : [];
    setPickerItems(seedItems);
    const knownTotal =
      Number.isFinite(Number(totalAlbumItems)) && Number(totalAlbumItems) > 0
        ? Number(totalAlbumItems)
        : null;
    setPickerTotal(knownTotal);
    setPickerFetchedFull(
      Boolean(
        seedItems.length > 0 &&
          (knownTotal === null || seedItems.length >= knownTotal),
      ),
    );
    setPickerLoading(false);

    if (canCreateGuestLink) {
      void loadShares();
    } else {
      setShares([]);
      setLoading(false);
    }

    return () => {
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
      dropsAbortRef.current?.abort();
      dropsAbortRef.current = null;
      pickerAbortRef.current?.abort();
      pickerAbortRef.current = null;
    };
    // albumItems intentionally seeded on modal open so background grid updates don't reset picker state
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    open,
    folderPath,
    cleanInitialKey,
    isSingleItemMode,
    canCreateGuestLink,
    loadShares,
    abortAllActiveMutations,
  ]);

  useEffect(() => {
    if (
      !open ||
      !canCreateGuestLink ||
      isSingleItemMode ||
      guestTab !== 'drop' ||
      dropsLoaded
    ) {
      return;
    }
    void loadDrops();
  }, [
    open,
    canCreateGuestLink,
    isSingleItemMode,
    guestTab,
    dropsLoaded,
    loadDrops,
  ]);

  // Догружаем оставшиеся превью альбома (до 500), когда пользователь выбирает режим «Выбрать фото/видео»
  useEffect(() => {
    if (
      !open ||
      !canCreateGuestLink ||
      isSingleItemMode ||
      scope !== 'selected' ||
      pickerFetchedFull ||
      !folderPath
    ) {
      return undefined;
    }

    const needMore =
      pickerItems.length === 0 ||
      (pickerTotal !== null &&
        pickerItems.length < Math.min(pickerTotal, MAX_SELECTED_SHARE_ITEMS));
    if (!needMore) {
      setPickerFetchedFull(true);
      return undefined;
    }

    pickerAbortRef.current?.abort();
    const controller = new AbortController();
    pickerAbortRef.current = controller;
    setPickerLoading(true);

    const params = new URLSearchParams({
      prefix: `${folderPath}/`,
      limit: String(MAX_SELECTED_SHARE_ITEMS),
      offset: '0',
      prefetch: '1',
    });

    fetch(`${PREVIEWS_API}?${params}`, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (
          !data ||
          !isMountedRef.current ||
          !openRef.current ||
          controller.signal.aborted
        ) {
          return;
        }
        const fetched = Array.isArray(data.items)
          ? data.items.filter((it) => it?.key)
          : [];
        if (fetched.length > 0) {
          setPickerItems(fetched);
        }
        const total = Number(data.allTotal ?? data.total);
        if (Number.isFinite(total) && total >= 0) {
          setPickerTotal(total);
        }
        setPickerFetchedFull(true);
      })
      .catch(() => {})
      .finally(() => {
        if (pickerAbortRef.current === controller) {
          pickerAbortRef.current = null;
        }
        if (isMountedRef.current) {
          setPickerLoading(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [
    open,
    canCreateGuestLink,
    isSingleItemMode,
    scope,
    pickerFetchedFull,
    folderPath,
    pickerItems.length,
    pickerTotal,
  ]);

  useEffect(() => {
    if (!open || !createdUrl) return undefined;
    const rafId = window.requestAnimationFrame(() => {
      createdGuestRef.current?.scrollIntoView?.({
        block: 'nearest',
        behavior: 'smooth',
      });
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [open, createdUrl]);

  useEffect(() => {
    if (!open || !createdDropUrl) return undefined;
    const rafId = window.requestAnimationFrame(() => {
      createdDropRef.current?.scrollIntoView?.({
        block: 'nearest',
        behavior: 'smooth',
      });
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [open, createdDropUrl]);

  if (!open || typeof document === 'undefined') {
    return null;
  }

  const handleCopyPrivate = async () => {
    if (!resolvedPrivateUrl) return;
    try {
      await copyText(resolvedPrivateUrl);
      if (!isMountedRef.current || !openRef.current) return;
      setCopiedPrivate(true);
      notify({
        status: 'success',
        title: t('common.copied'),
        message: t('shareModal.privateLinkCopied'),
      });
    } catch {
      notify({
        status: 'warning',
        message: t('shareModal.copyManualWarning'),
      });
    }
  };

  const handleNativeSharePrivate = async () => {
    if (!canWebShare || !resolvedPrivateUrl) return;
    try {
      await navigator.share({
        title: albumTitle || folderPath || t('common.album'),
        url: resolvedPrivateUrl,
      });
    } catch (err) {
      if (err?.name === 'AbortError') return;
    }
  };

  const handleCreate = async (event) => {
    event.preventDefault();
    if (creating || !canCreateGuestLink) return;

    const { errorKey, payload } = buildCreateSharePayload({
      folderPath,
      ttlHours,
      label,
      allowDownload,
      scope,
      selectedKeys,
      initialSelectedKey: cleanInitialKey || null,
      maxViews,
    });
    if (errorKey || !payload) {
      notify({
        status: 'warning',
        message: t(errorKey || 'shareModal.selectAtLeastOne'),
      });
      return;
    }

    const folderSnapshot = folderPath;
    const controller = new AbortController();
    activeMutationsRef.current.add(controller);
    setCreating(true);
    setCopiedGuest(false);
    try {
      const res = await csrfFetch(SHARES_API, {
        method: 'POST',
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const { data } = await parseApiResponse(res, t('shareModal.createError'));
      if (
        !isMountedRef.current ||
        !openRef.current ||
        folderPathRef.current !== folderSnapshot ||
        controller.signal.aborted
      ) {
        return;
      }
      const rawSharePath =
        data?.sharePath || (data?.token ? `/share/${data.token}` : '');
      const cleanPath = String(rawSharePath || '').replace(/^\/+/, '');
      const fullUrl = cleanPath ? `${window.location.origin}/${cleanPath}` : '';

      const created = data?.share ? normalizeShareRow(data.share) : null;
      if (fullUrl) {
        setCreatedUrl(fullUrl);
        setCreatedShareId(created?.id || '');
      }
      if (created?.id) {
        setShares((prev) => [
          created,
          ...prev.filter((item) => item.id !== created.id),
        ]);
      } else {
        void loadShares();
      }
      setLabel('');
      notify({
        status: 'success',
        title: t('shareModal.createdTitle'),
        message: t('shareModal.createdMessage'),
      });
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) return;
      if (isMountedRef.current && openRef.current) {
        notifyError(err, t('shareModal.createError'));
      }
    } finally {
      activeMutationsRef.current.delete(controller);
      if (isMountedRef.current) {
        setCreating(false);
      }
    }
  };

  const handleCopyGuest = async () => {
    if (!createdUrl) return;
    try {
      await copyText(createdUrl);
      if (!isMountedRef.current || !openRef.current) return;
      setCopiedGuest(true);
      notify({
        status: 'success',
        title: t('common.copied'),
        message: t('shareModal.copiedMessage'),
      });
    } catch {
      notify({
        status: 'warning',
        message: t('shareModal.copyManualWarning'),
      });
    }
  };

  const handleRevoke = async (shareId) => {
    if (!shareId || revokingId) return;
    const folderSnapshot = folderPath;
    const controller = new AbortController();
    activeMutationsRef.current.add(controller);
    setRevokingId(shareId);
    try {
      const res = await csrfFetch(
        `${SHARES_API}/${encodeURIComponent(shareId)}`,
        { method: 'DELETE', signal: controller.signal },
      );
      await parseApiResponse(res, t('shareModal.revokeError'));
      if (
        !isMountedRef.current ||
        !openRef.current ||
        folderPathRef.current !== folderSnapshot ||
        controller.signal.aborted
      ) {
        return;
      }
      setShares((prev) => prev.filter((item) => item.id !== shareId));
      if (shareId === createdShareId) {
        setCreatedUrl('');
        setCreatedShareId('');
        setCopiedGuest(false);
      }
      notify({
        status: 'success',
        title: t('shareModal.revokedTitle'),
        message: t('shareModal.revokedMessage'),
      });
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) return;
      if (isMountedRef.current && openRef.current) {
        notifyError(err, t('shareModal.revokeError'));
      }
    } finally {
      activeMutationsRef.current.delete(controller);
      if (isMountedRef.current) {
        setRevokingId('');
      }
    }
  };

  const handleCreateDrop = async (event) => {
    event.preventDefault();
    if (creatingDrop || !canCreateGuestLink || isSingleItemMode) return;
    const payload = buildCreateDropPayload({
      folderPath,
      ttlHours: dropTtlHours,
      maxFiles: dropMaxFiles,
      label: dropLabel,
    });
    const folderSnapshot = folderPath;
    const controller = new AbortController();
    activeMutationsRef.current.add(controller);
    setCreatingDrop(true);
    setCopiedDrop(false);
    try {
      const res = await csrfFetch(DROPS_API, {
        method: 'POST',
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const { data } = await parseApiResponse(res, t('shareModal.createError'));
      if (
        !isMountedRef.current ||
        !openRef.current ||
        folderPathRef.current !== folderSnapshot ||
        controller.signal.aborted
      ) {
        return;
      }
      const fullUrl = buildDropShareUrl(
        data?.dropPath || data?.token || '',
        window.location.origin,
      );
      const created = data?.drop ? normalizeDropRow(data.drop) : null;
      if (fullUrl) {
        setCreatedDropUrl(fullUrl);
        setCreatedDropId(created?.id || '');
      }
      if (created?.id) {
        setDrops((prev) => [
          created,
          ...prev.filter((item) => item.id !== created.id),
        ]);
      } else {
        void loadDrops();
      }
      setDropLabel('');
      notify({
        status: 'success',
        title: t('drop.createdTitle'),
        message: t('shareModal.createdMessage'),
      });
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) return;
      if (isMountedRef.current && openRef.current) {
        notifyError(err, t('shareModal.createError'));
      }
    } finally {
      activeMutationsRef.current.delete(controller);
      if (isMountedRef.current) {
        setCreatingDrop(false);
      }
    }
  };

  const handleCopyDrop = async () => {
    if (!createdDropUrl) return;
    try {
      await copyText(createdDropUrl);
      if (!isMountedRef.current || !openRef.current) return;
      setCopiedDrop(true);
      notify({
        status: 'success',
        title: t('common.copied'),
        message: t('shareModal.copiedMessage'),
      });
    } catch {
      notify({
        status: 'warning',
        message: t('shareModal.copyManualWarning'),
      });
    }
  };

  const handleRevokeDrop = async (dropId) => {
    if (!dropId || revokingDropId) return;
    const folderSnapshot = folderPath;
    const controller = new AbortController();
    activeMutationsRef.current.add(controller);
    setRevokingDropId(dropId);
    try {
      const res = await csrfFetch(
        `${DROPS_API}/${encodeURIComponent(dropId)}`,
        { method: 'DELETE', signal: controller.signal },
      );
      await parseApiResponse(res, t('shareModal.revokeError'));
      if (
        !isMountedRef.current ||
        !openRef.current ||
        folderPathRef.current !== folderSnapshot ||
        controller.signal.aborted
      ) {
        return;
      }
      setDrops((prev) => prev.filter((item) => item.id !== dropId));
      if (dropId === createdDropId) {
        setCreatedDropUrl('');
        setCreatedDropId('');
        setCopiedDrop(false);
      }
      notify({
        status: 'success',
        title: t('shareModal.revokedTitle'),
        message: t('shareModal.revokedMessage'),
      });
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) return;
      if (isMountedRef.current && openRef.current) {
        notifyError(err, t('shareModal.revokeError'));
      }
    } finally {
      activeMutationsRef.current.delete(controller);
      if (isMountedRef.current) {
        setRevokingDropId('');
      }
    }
  };

  const selectableCap = Math.min(pickerItems.length, MAX_SELECTED_SHARE_ITEMS);
  const isAllSelected = selectableCap > 0 && selectedKeys.size >= selectableCap;
  const displayTotalForCounter = pickerTotal ?? pickerItems.length;
  const createDisabled =
    creating ||
    (!isSingleItemMode && scope === 'selected' && selectedKeys.size === 0);

  const singleThumbSrc = singleItemRecord
    ? resolvePreviewSrc(singleItemRecord) || singleItemRecord.url || ''
    : '';

  const handleGuestTabKeyDown = (event) => {
    const { key } = event;
    if (
      key !== 'ArrowLeft' &&
      key !== 'ArrowRight' &&
      key !== 'Home' &&
      key !== 'End'
    ) {
      return;
    }
    event.preventDefault();
    let nextTab = guestTab;
    if (key === 'Home') {
      nextTab = 'view';
    } else if (key === 'End') {
      nextTab = 'drop';
    } else {
      nextTab = guestTab === 'view' ? 'drop' : 'view';
    }
    setGuestTab(nextTab);
    if (nextTab === 'view') {
      viewTabRef.current?.focus();
    } else {
      dropTabRef.current?.focus();
    }
  };

  return createPortal(
    <div
      className={styles.backdrop}
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={modalRef}
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="share-modal-title"
        tabIndex={-1}
      >
        <div className={styles.header}>
          <div className={styles.headerText}>
            <h2 id="share-modal-title" className={styles.title}>
              {isSingleItemMode
                ? t('lightbox.shareItem')
                : t('shareModal.title')}
            </h2>
            <p className={styles.subtitle}>{albumTitle || folderPath}</p>
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            onClick={onClose}
            aria-label={t('common.close')}
          >
            <X className={styles.iconSm} aria-hidden="true" />
          </button>
        </div>

        {/* Section 1: Private link for authenticated family members (all roles) */}
        <section className={styles.privateSection}>
          <div className={styles.sectionHeadingRow}>
            <Lock className={styles.sectionHeadingIcon} aria-hidden="true" />
            <h3 className={styles.sectionTitle}>
              {t('shareModal.privateSectionTitle')}
            </h3>
          </div>
          <p className={styles.privateHintLine}>
            {t('shareModal.privateSectionHint')}
          </p>
          <div className={styles.urlActionRow}>
            <input
              type="text"
              readOnly
              value={resolvedPrivateUrl}
              className={styles.createdInput}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              onFocus={(e) => e.target.select()}
              aria-label={t('shareModal.privateSectionTitle')}
            />
            <button
              type="button"
              className={styles.copyBtn}
              onClick={handleCopyPrivate}
            >
              {copiedPrivate ? (
                <Check className={styles.iconXs} aria-hidden="true" />
              ) : (
                <Copy className={styles.iconXs} aria-hidden="true" />
              )}
              <span>{copiedPrivate ? t('common.done') : t('common.copy')}</span>
            </button>
            {canWebShare && (
              <button
                type="button"
                className={styles.nativeShareBtn}
                onClick={handleNativeSharePrivate}
                aria-label={t('lightbox.share')}
                title={t('lightbox.share')}
              >
                <Share2 className={styles.iconXs} aria-hidden="true" />
              </button>
            )}
          </div>
        </section>

        {/* Section 2: Public Guest Link & Drop-Link (Editors/Admins only) */}
        {canCreateGuestLink && (
          <section className={styles.guestSection}>
            {!isSingleItemMode && (
              <div
                className={styles.guestTabBar}
                role="tablist"
                aria-label={t('shareModal.guestSectionTitle')}
              >
                <button
                  ref={viewTabRef}
                  id="share-tab-view"
                  type="button"
                  role="tab"
                  aria-selected={guestTab === 'view'}
                  aria-controls="share-panel-view"
                  tabIndex={guestTab === 'view' ? 0 : -1}
                  className={`${styles.guestTabBtn} ${guestTab === 'view' ? styles.guestTabBtnActive : ''}`}
                  onClick={() => setGuestTab('view')}
                  onKeyDown={handleGuestTabKeyDown}
                >
                  <Globe className={styles.iconXs} aria-hidden="true" />
                  <span>{t('drop.tabViewLink')}</span>
                </button>
                <button
                  ref={dropTabRef}
                  id="share-tab-drop"
                  type="button"
                  role="tab"
                  aria-selected={guestTab === 'drop'}
                  aria-controls="share-panel-drop"
                  tabIndex={guestTab === 'drop' ? 0 : -1}
                  className={`${styles.guestTabBtn} ${guestTab === 'drop' ? styles.guestTabBtnActive : ''}`}
                  onClick={() => setGuestTab('drop')}
                  onKeyDown={handleGuestTabKeyDown}
                >
                  <Upload className={styles.iconXs} aria-hidden="true" />
                  <span>{t('drop.tabDropLink')}</span>
                </button>
              </div>
            )}

            {isSingleItemMode || guestTab === 'view' ? (
              <div
                id="share-panel-view"
                role={isSingleItemMode ? undefined : 'tabpanel'}
                aria-labelledby={
                  isSingleItemMode ? undefined : 'share-tab-view'
                }
                className={styles.tabPanel}
              >
                <div className={styles.sectionHeadingRow}>
                  <Globe
                    className={styles.guestHeadingIcon}
                    aria-hidden="true"
                  />
                  <h3 className={styles.sectionTitle}>
                    {t('shareModal.guestSectionTitle')}
                  </h3>
                  <InfoHint
                    text={
                      allowDownload
                        ? t('shareModal.guestWarningViewAndDownload')
                        : t('shareModal.guestWarningView')
                    }
                    label={t('common.moreInfo')}
                    align="auto"
                  />
                </div>

                {createdUrl && (
                  <div ref={createdGuestRef} className={styles.createdBox}>
                    <div className={styles.createdHeaderRow}>
                      <span className={styles.createdHeader}>
                        {t('shareModal.createdHeader')}
                      </span>
                      <InfoHint
                        text={t('shareModal.createdNote')}
                        label={t('common.moreInfo')}
                        align="auto"
                      />
                    </div>
                    <div className={styles.urlActionRow}>
                      <input
                        type="text"
                        readOnly
                        value={createdUrl}
                        className={styles.createdInput}
                        autoComplete="off"
                        autoCorrect="off"
                        autoCapitalize="off"
                        spellCheck={false}
                        onFocus={(e) => e.target.select()}
                        aria-label={t('shareModal.linkAria')}
                      />
                      <button
                        type="button"
                        className={styles.copyBtn}
                        onClick={handleCopyGuest}
                      >
                        {copiedGuest ? (
                          <Check className={styles.iconXs} aria-hidden="true" />
                        ) : (
                          <Copy className={styles.iconXs} aria-hidden="true" />
                        )}
                        <span>
                          {copiedGuest ? t('common.done') : t('common.copy')}
                        </span>
                      </button>
                    </div>
                  </div>
                )}

                <form
                  id="share-guest-form"
                  className={styles.form}
                  onSubmit={handleCreate}
                >
                  {isSingleItemMode ? (
                    <div className={styles.singleItemCard}>
                      <div className={styles.singleItemThumbWrap}>
                        {singleThumbSrc && (
                          <img
                            src={singleThumbSrc}
                            alt=""
                            className={styles.singleItemThumb}
                          />
                        )}
                        {singleItemRecord?.isVideo && (
                          <span
                            className={styles.pickerVideoBadge}
                            aria-hidden="true"
                          >
                            <Play
                              className={styles.iconXxs}
                              fill="currentColor"
                            />
                          </span>
                        )}
                      </div>
                      <p className={styles.singleItemNotice}>
                        {t('shareModal.singleItemNotice')}
                      </p>
                    </div>
                  ) : (
                    <div className={styles.field}>
                      <div
                        className={styles.scopeToggle}
                        role="group"
                        aria-label={t('shareModal.guestSectionTitle')}
                      >
                        <button
                          type="button"
                          className={`${styles.scopeBtn} ${scope === 'all' ? styles.scopeBtnActive : ''}`}
                          aria-pressed={scope === 'all'}
                          onClick={() => setScope('all')}
                          disabled={creating}
                        >
                          {t('shareModal.scopeAll')}
                        </button>
                        <button
                          type="button"
                          className={`${styles.scopeBtn} ${scope === 'selected' ? styles.scopeBtnActive : ''}`}
                          aria-pressed={scope === 'selected'}
                          onClick={() => setScope('selected')}
                          disabled={creating}
                        >
                          {t('shareModal.scopeSelected')}
                        </button>
                      </div>

                      {scope === 'selected' && (
                        <div className={styles.pickerWrap}>
                          <div className={styles.pickerBar}>
                            <span className={styles.pickerCounter}>
                              {t('shareModal.selectedCounter', {
                                count: formatNumber(selectedKeys.size, lang),
                                total: formatNumber(
                                  displayTotalForCounter,
                                  lang,
                                ),
                              })}
                            </span>
                            <div className={styles.pickerActions}>
                              <button
                                type="button"
                                className={styles.pickerActionBtn}
                                onClick={() =>
                                  setSelectedKeys(
                                    selectAllItemKeys(pickerItems),
                                  )
                                }
                                disabled={
                                  creating ||
                                  pickerItems.length === 0 ||
                                  isAllSelected
                                }
                              >
                                {t('shareModal.selectAll')}
                              </button>
                              <button
                                type="button"
                                className={styles.pickerActionBtn}
                                onClick={() =>
                                  setSelectedKeys(clearSelectedKeys())
                                }
                                disabled={creating || selectedKeys.size === 0}
                              >
                                {t('shareModal.clearSelection')}
                              </button>
                            </div>
                          </div>

                          {pickerLoading && pickerItems.length === 0 ? (
                            <p className={styles.pickerLoading}>
                              {t('common.loading')}
                            </p>
                          ) : (
                            <div className={styles.pickerGrid}>
                              {pickerItems.map((item, idx) => {
                                const isSelected = selectedKeys.has(item.key);
                                const thumbSrc =
                                  resolvePreviewSrc(item) || item.url || '';
                                return (
                                  <button
                                    key={item.key}
                                    type="button"
                                    role="checkbox"
                                    aria-checked={isSelected}
                                    aria-label={`${item.isVideo ? t('common.video') : t('common.photo')} ${idx + 1}`}
                                    className={`${styles.pickerTile} ${isSelected ? styles.pickerTileSelected : ''}`}
                                    onClick={() =>
                                      setSelectedKeys((prev) =>
                                        toggleSelectedKey(prev, item.key),
                                      )
                                    }
                                    disabled={creating}
                                  >
                                    {thumbSrc && (
                                      <img
                                        src={thumbSrc}
                                        alt=""
                                        loading="lazy"
                                        decoding="async"
                                        className={styles.pickerThumb}
                                      />
                                    )}
                                    <span
                                      className={`${styles.pickerCheckBadge} ${isSelected ? styles.pickerCheckBadgeSelected : ''}`}
                                      aria-hidden="true"
                                    >
                                      {isSelected && (
                                        <Check
                                          className={styles.iconXxs}
                                          strokeWidth={3}
                                        />
                                      )}
                                    </span>
                                    {item.isVideo && (
                                      <span
                                        className={styles.pickerVideoBadge}
                                        aria-hidden="true"
                                      >
                                        <Play
                                          className={styles.iconXxs}
                                          fill="currentColor"
                                        />
                                      </span>
                                    )}
                                  </button>
                                );
                              })}
                            </div>
                          )}

                          {pickerLoading && pickerItems.length > 0 && (
                            <p className={styles.pickerLoading}>
                              {t('common.loading')}
                            </p>
                          )}
                          {!pickerLoading && selectedKeys.size === 0 && (
                            <p className={styles.pickerHint}>
                              {t('shareModal.selectAtLeastOne')}
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  <div className={styles.field}>
                    <span className={styles.label}>
                      {t('shareModal.ttlLabel')}
                    </span>
                    <div
                      className={styles.ttlGroup}
                      role="group"
                      aria-label={t('shareModal.ttlLabel')}
                    >
                      {TTL_OPTIONS.map((opt) => (
                        <button
                          key={opt.hours}
                          type="button"
                          className={`${styles.ttlChip} ${ttlHours === opt.hours ? styles.ttlChipActive : ''}`}
                          aria-pressed={ttlHours === opt.hours}
                          onClick={() => setTtlHours(opt.hours)}
                          disabled={creating}
                        >
                          {t(opt.labelKey)}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className={styles.field}>
                    <span className={styles.label}>
                      {t('shareModal.maxViewsLabel')}
                    </span>
                    <div
                      className={styles.maxViewsGroup}
                      role="group"
                      aria-label={t('shareModal.maxViewsLabel')}
                    >
                      {MAX_VIEWS_OPTIONS.map((opt) => {
                        const active = maxViews === opt;
                        return (
                          <button
                            key={opt === null ? 'unlimited' : String(opt)}
                            type="button"
                            className={`${styles.ttlChip} ${active ? styles.ttlChipActive : ''}`}
                            aria-pressed={active}
                            onClick={() => setMaxViews(opt)}
                            disabled={creating}
                          >
                            {opt === null
                              ? t('shareModal.maxViewsUnlimited')
                              : t('shareModal.maxViewsOption', {
                                  count: formatNumber(opt, lang),
                                })}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <label className={styles.field}>
                    <span className={styles.label}>
                      {t('shareModal.labelField')}
                    </span>
                    <input
                      type="text"
                      className={styles.input}
                      value={label}
                      onChange={(e) => setLabel(e.target.value)}
                      placeholder={t('shareModal.labelPlaceholder')}
                      maxLength={80}
                      disabled={creating}
                    />
                  </label>

                  <label className={styles.checkboxRow}>
                    <input
                      type="checkbox"
                      checked={allowDownload}
                      onChange={(e) => setAllowDownload(e.target.checked)}
                      disabled={creating}
                    />
                    <span>{t('shareModal.allowDownload')}</span>
                  </label>
                </form>

                <div className={styles.listSection}>
                  <div className={styles.listHeader}>
                    <span>{t('shareModal.activeLinks')}</span>
                    <span className={styles.listCount}>
                      {formatNumber(shares.length, lang)}
                    </span>
                  </div>

                  {loading ? (
                    <p className={styles.emptyList}>{t('common.loading')}</p>
                  ) : shares.length === 0 ? (
                    <p className={styles.emptyList}>
                      {t('shareModal.emptyLinks')}
                    </p>
                  ) : (
                    <ul className={styles.list}>
                      {shares.map((item) => {
                        const showRevoke = canRevokeLink(item, {
                          isAdmin: resolvedIsAdmin,
                          currentUserId: resolvedCurrentUserId,
                        });
                        return (
                          <li key={item.id} className={styles.listItem}>
                            <div className={styles.itemInfo}>
                              <div className={styles.itemTitleRow}>
                                <span className={styles.itemLabel}>
                                  {item.label ||
                                    t('shareModal.defaultLinkLabel')}
                                </span>
                                <span className={styles.scopeBadge}>
                                  {formatShareScopeBadge(item, t, lang)}
                                </span>
                              </div>
                              <div className={styles.itemMeta}>
                                <span>
                                  {t('shareModal.untilDate', {
                                    date: formatDateTime(item.expiresAt, lang),
                                  })}
                                </span>
                                <span>
                                  {item.allowDownload
                                    ? t('shareModal.hdAllowed')
                                    : t('shareModal.viewOnly')}
                                </span>
                                <span>
                                  {formatShareViewsMeta(item, t, lang)}
                                </span>
                              </div>
                            </div>
                            {showRevoke && (
                              <button
                                type="button"
                                className={styles.revokeBtn}
                                onClick={() => handleRevoke(item.id)}
                                disabled={revokingId === item.id}
                                title={t('shareModal.revokeTitle')}
                              >
                                <Trash2
                                  className={styles.iconXs}
                                  aria-hidden="true"
                                />
                                <span>
                                  {revokingId === item.id
                                    ? t('shareModal.revoking')
                                    : t('shareModal.revoke')}
                                </span>
                              </button>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </div>
            ) : (
              <div
                id="share-panel-drop"
                role="tabpanel"
                aria-labelledby="share-tab-drop"
                className={styles.tabPanel}
              >
                <div className={styles.sectionHeadingRow}>
                  <Upload
                    className={styles.dropHeadingIcon}
                    aria-hidden="true"
                  />
                  <h3 className={styles.sectionTitle}>
                    {t('drop.sectionTitle')}
                  </h3>
                  <InfoHint
                    text={t('drop.sectionHint')}
                    label={t('common.moreInfo')}
                    align="auto"
                  />
                </div>

                {createdDropUrl && (
                  <div ref={createdDropRef} className={styles.createdBox}>
                    <div className={styles.createdHeaderRow}>
                      <span className={styles.createdHeader}>
                        {t('drop.createdTitle')}
                      </span>
                      <InfoHint
                        text={t('drop.createdNote')}
                        label={t('common.moreInfo')}
                        align="auto"
                      />
                    </div>
                    <div className={styles.urlActionRow}>
                      <input
                        type="text"
                        readOnly
                        value={createdDropUrl}
                        className={styles.createdInput}
                        autoComplete="off"
                        autoCorrect="off"
                        autoCapitalize="off"
                        spellCheck={false}
                        onFocus={(e) => e.target.select()}
                        aria-label={t('drop.tabDropLink')}
                      />
                      <button
                        type="button"
                        className={styles.copyBtn}
                        onClick={handleCopyDrop}
                      >
                        {copiedDrop ? (
                          <Check className={styles.iconXs} aria-hidden="true" />
                        ) : (
                          <Copy className={styles.iconXs} aria-hidden="true" />
                        )}
                        <span>
                          {copiedDrop ? t('common.done') : t('common.copy')}
                        </span>
                      </button>
                    </div>
                  </div>
                )}

                <form
                  id="share-drop-form"
                  className={styles.form}
                  onSubmit={handleCreateDrop}
                >
                  <div className={styles.field}>
                    <span className={styles.label}>
                      {t('shareModal.ttlLabel')}
                    </span>
                    <div
                      className={styles.dropTtlGroup}
                      role="group"
                      aria-label={t('shareModal.ttlLabel')}
                    >
                      {DROP_TTL_OPTIONS.map((opt) => (
                        <button
                          key={opt.hours}
                          type="button"
                          className={`${styles.ttlChip} ${dropTtlHours === opt.hours ? styles.ttlChipActive : ''}`}
                          aria-pressed={dropTtlHours === opt.hours}
                          onClick={() => setDropTtlHours(opt.hours)}
                          disabled={creatingDrop}
                        >
                          {t(opt.labelKey)}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className={styles.field}>
                    <span className={styles.label}>
                      {t('drop.maxFilesLabel')}
                    </span>
                    <div
                      className={styles.dropTtlGroup}
                      role="group"
                      aria-label={t('drop.maxFilesLabel')}
                    >
                      {DROP_MAX_FILES_OPTIONS.map((opt) => (
                        <button
                          key={opt}
                          type="button"
                          className={`${styles.ttlChip} ${dropMaxFiles === opt ? styles.ttlChipActive : ''}`}
                          aria-pressed={dropMaxFiles === opt}
                          onClick={() => setDropMaxFiles(opt)}
                          disabled={creatingDrop}
                        >
                          {t('drop.maxFilesOption', {
                            count: formatNumber(opt, lang),
                          })}
                        </button>
                      ))}
                    </div>
                  </div>

                  <label className={styles.field}>
                    <span className={styles.label}>
                      {t('shareModal.labelField')}
                    </span>
                    <input
                      type="text"
                      className={styles.input}
                      value={dropLabel}
                      onChange={(e) => setDropLabel(e.target.value)}
                      placeholder={t('shareModal.labelPlaceholder')}
                      maxLength={80}
                      disabled={creatingDrop}
                    />
                  </label>
                </form>

                <div className={styles.listSection}>
                  <div className={styles.listHeader}>
                    <span>{t('drop.activeListTitle')}</span>
                    <span className={styles.listCount}>
                      {formatNumber(drops.length, lang)}
                    </span>
                  </div>

                  {dropsLoading ? (
                    <p className={styles.emptyList}>{t('common.loading')}</p>
                  ) : drops.length === 0 ? (
                    <p className={styles.emptyList}>{t('drop.emptyActive')}</p>
                  ) : (
                    <ul className={styles.list}>
                      {drops.map((item) => {
                        const showRevoke = canRevokeLink(item, {
                          isAdmin: resolvedIsAdmin,
                          currentUserId: resolvedCurrentUserId,
                        });
                        return (
                          <li key={item.id} className={styles.listItem}>
                            <div className={styles.itemInfo}>
                              <div className={styles.itemTitleRow}>
                                <span className={styles.itemLabel}>
                                  {item.label || t('drop.sectionTitle')}
                                </span>
                                <span className={styles.dropProgressBadge}>
                                  {t('drop.progressBadge', {
                                    uploaded: formatNumber(
                                      item.uploadedCount,
                                      lang,
                                    ),
                                    max: formatNumber(item.maxFiles, lang),
                                  })}
                                </span>
                              </div>
                              <div className={styles.itemMeta}>
                                <span>
                                  {t('shareModal.untilDate', {
                                    date: formatDateTime(item.expiresAt, lang),
                                  })}
                                </span>
                              </div>
                            </div>
                            {showRevoke && (
                              <button
                                type="button"
                                className={styles.revokeBtn}
                                onClick={() => handleRevokeDrop(item.id)}
                                disabled={revokingDropId === item.id}
                                title={t('drop.revokeBtn')}
                              >
                                <Trash2
                                  className={styles.iconXs}
                                  aria-hidden="true"
                                />
                                <span>
                                  {revokingDropId === item.id
                                    ? t('shareModal.revoking')
                                    : t('drop.revokeBtn')}
                                </span>
                              </button>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </div>
            )}
          </section>
        )}

        {canCreateGuestLink && (
          <div className={styles.stickyFooter}>
            {isSingleItemMode || guestTab === 'view' ? (
              <button
                type="submit"
                form="share-guest-form"
                className={styles.createBtn}
                disabled={createDisabled}
              >
                <Link2 className={styles.iconXs} aria-hidden="true" />
                <span>
                  {creating
                    ? t('common.creating')
                    : t('shareModal.createButton')}
                </span>
              </button>
            ) : (
              <button
                type="submit"
                form="share-drop-form"
                className={styles.createBtn}
                disabled={creatingDrop}
              >
                <Upload className={styles.iconXs} aria-hidden="true" />
                <span>
                  {creatingDrop ? t('common.creating') : t('drop.createBtn')}
                </span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
