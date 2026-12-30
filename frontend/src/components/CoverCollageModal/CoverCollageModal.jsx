import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ChevronLeft,
  ChevronRight,
  Image as ImageIcon,
  Play,
  RotateCcw,
  Shuffle,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { useDialogA11y } from '@/components/useDialogA11y';
import { useCsrfFetch } from '@/hooks/useCsrfFetch';
import { useI18n } from '@/i18n';
import { parseApiResponse } from '@/utils/apiResponse';
import {
  COLLAGE_BG_HEX,
  COLLAGE_HEIGHT,
  COLLAGE_MAX_ITEMS,
  COLLAGE_MIN_ITEMS,
  COLLAGE_WIDTH,
  computeCollageCells,
} from '@/utils/collageLayout';
import { notify, notifyError } from '@/utils/notifications';
import {
  extractPreviewEtag,
  resolvePreviewSrc,
} from '@/utils/offlinePreviewCache';
import styles from './CoverCollageModal.module.css';

const COVER_COLLAGE_API = '/api/gallery/cover-collage';
const SET_COVER_API = '/api/gallery/set-cover';
const COMPACT_LAYOUT_QUERY = '(max-width: 779px)';

const LAYOUT_OPTIONS = [
  { id: 'auto', labelKey: 'collage.layoutAuto' },
  { id: 'hero', labelKey: 'collage.layoutHero' },
  { id: 'mosaic', labelKey: 'collage.layoutMosaic' },
  { id: 'strips', labelKey: 'collage.layoutStrips' },
];

const GAP_OPTIONS = [
  { id: 'none', labelKey: 'collage.gapNone' },
  { id: 'thin', labelKey: 'collage.gapThin' },
  { id: 'wide', labelKey: 'collage.gapWide' },
];

const CORNER_OPTIONS = [
  { id: 'none', labelKey: 'collage.cornersSharp' },
  { id: 'soft', labelKey: 'collage.cornersSoft' },
];

const BG_OPTIONS = [
  { id: 'dark', labelKey: 'collage.bgDark' },
  { id: 'slate', labelKey: 'collage.bgSlate' },
  { id: 'light', labelKey: 'collage.bgLight' },
];

function normalizeCoverKey(rawKey) {
  const clean = String(rawKey || '')
    .trim()
    .replace(/^\/+/, '');
  if (!clean) return '';
  if (clean.startsWith('preview/') || clean.startsWith('covers/')) {
    return clean;
  }
  return `preview/${clean}`;
}

function LayoutIcon({ id }) {
  if (id === 'hero') {
    return (
      <svg
        viewBox="0 0 14 14"
        fill="none"
        className={styles.layoutIcon}
        aria-hidden="true"
      >
        <rect x="1" y="1" width="7" height="12" rx="1.2" fill="currentColor" />
        <rect
          x="9.5"
          y="1"
          width="3.5"
          height="5.25"
          rx="1"
          fill="currentColor"
        />
        <rect
          x="9.5"
          y="7.75"
          width="3.5"
          height="5.25"
          rx="1"
          fill="currentColor"
        />
      </svg>
    );
  }
  if (id === 'mosaic') {
    return (
      <svg
        viewBox="0 0 14 14"
        fill="none"
        className={styles.layoutIcon}
        aria-hidden="true"
      >
        <rect
          x="1"
          y="1"
          width="7.5"
          height="5.25"
          rx="1"
          fill="currentColor"
        />
        <rect x="10" y="1" width="3" height="5.25" rx="1" fill="currentColor" />
        <rect
          x="1"
          y="7.75"
          width="4"
          height="5.25"
          rx="1"
          fill="currentColor"
        />
        <rect
          x="6.5"
          y="7.75"
          width="6.5"
          height="5.25"
          rx="1"
          fill="currentColor"
        />
      </svg>
    );
  }
  if (id === 'strips') {
    return (
      <svg
        viewBox="0 0 14 14"
        fill="none"
        className={styles.layoutIcon}
        aria-hidden="true"
      >
        <rect x="1" y="1" width="3" height="12" rx="1" fill="currentColor" />
        <rect x="5.5" y="1" width="3" height="12" rx="1" fill="currentColor" />
        <rect x="10" y="1" width="3" height="12" rx="1" fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg
      viewBox="0 0 14 14"
      fill="none"
      className={styles.layoutIcon}
      aria-hidden="true"
    >
      <rect x="1" y="1" width="5.25" height="5.25" rx="1" fill="currentColor" />
      <rect
        x="7.75"
        y="1"
        width="5.25"
        height="5.25"
        rx="1"
        fill="currentColor"
      />
      <rect
        x="1"
        y="7.75"
        width="5.25"
        height="5.25"
        rx="1"
        fill="currentColor"
      />
      <rect
        x="7.75"
        y="7.75"
        width="5.25"
        height="5.25"
        rx="1"
        fill="currentColor"
      />
    </svg>
  );
}

function shuffleDifferentOrder(list) {
  if (!Array.isArray(list) || list.length < 2) {
    return Array.isArray(list) ? list.slice() : [];
  }
  if (list.length === 2) {
    return [list[1], list[0]];
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const next = list.slice();
    for (let i = next.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = next[i];
      next[i] = next[j];
      next[j] = tmp;
    }
    const changed = next.some((key, idx) => key !== list[idx]);
    if (changed) {
      return next;
    }
  }
  return [...list.slice(1), list[0]];
}

export default function CoverCollageModal({
  open,
  onClose,
  folderPath,
  albumTitle,
  items = [],
  initialSelectedKeys = [],
  currentCoverKey = '',
  onSaved,
}) {
  const { t } = useI18n();
  const csrfFetch = useCsrfFetch();

  const dialogRef = useRef(null);
  const closeBtnRef = useRef(null);
  const framesTabRef = useRef(null);
  const styleTabRef = useRef(null);
  const stripRef = useRef(null);
  const mountedRef = useRef(true);
  const savingRef = useRef(false);
  const saveAbortRef = useRef(null);
  const saveSeqRef = useRef(0);
  const wasOpenRef = useRef(false);
  const prevFolderRef = useRef('');

  const [selectedKeys, setSelectedKeys] = useState([]);
  const [layout, setLayout] = useState('auto');
  const [gap, setGap] = useState('thin');
  const [radius, setRadius] = useState('soft');
  const [background, setBackground] = useState('dark');
  const [activeTab, setActiveTab] = useState('frames');
  const [saving, setSaving] = useState(false);
  const [stripFade, setStripFade] = useState({ left: false, right: false });
  const [isCompactLayout, setIsCompactLayout] = useState(() => {
    if (
      typeof window === 'undefined' ||
      typeof window.matchMedia !== 'function'
    ) {
      return false;
    }
    return window.matchMedia(COMPACT_LAYOUT_QUERY).matches;
  });

  const cancelInFlightSave = useCallback(({ resetState = true } = {}) => {
    saveSeqRef.current += 1;
    if (saveAbortRef.current) {
      saveAbortRef.current.abort();
      saveAbortRef.current = null;
    }
    savingRef.current = false;
    if (resetState && mountedRef.current) {
      setSaving(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelInFlightSave({ resetState: false });
    };
  }, [cancelInFlightSave]);

  useEffect(() => {
    if (!open) {
      cancelInFlightSave({ resetState: true });
    }
    return () => {
      cancelInFlightSave({ resetState: true });
    };
  }, [open, folderPath, cancelInFlightSave]);

  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      typeof window.matchMedia !== 'function'
    ) {
      return undefined;
    }
    const mql = window.matchMedia(COMPACT_LAYOUT_QUERY);
    const sync = (event) => {
      setIsCompactLayout(Boolean(event.matches));
    };
    setIsCompactLayout(mql.matches);
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', sync);
      return () => mql.removeEventListener('change', sync);
    }
    if (typeof mql.addListener === 'function') {
      mql.addListener(sync);
      return () => mql.removeListener(sync);
    }
    return undefined;
  }, []);

  const eligibleItems = useMemo(() => {
    if (!Array.isArray(items)) return [];
    const seen = new Set();
    const out = [];
    for (const item of items) {
      if (!item || typeof item.key !== 'string') continue;
      const cleanKey = item.key.trim();
      if (!cleanKey || seen.has(cleanKey)) continue;
      if (item.isPendingDeletion || item.optimisticPending) continue;
      seen.add(cleanKey);
      out.push(item);
    }
    return out;
  }, [items]);

  const itemByKey = useMemo(() => {
    const map = new Map();
    for (const item of eligibleItems) {
      map.set(item.key, item);
    }
    return map;
  }, [eligibleItems]);

  const itemKeyByNormalizedCover = useMemo(() => {
    const map = new Map();
    for (const item of eligibleItems) {
      const normalized = normalizeCoverKey(item.key);
      if (normalized && !map.has(normalized)) {
        map.set(normalized, item.key);
      }
    }
    return map;
  }, [eligibleItems]);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }

    const folderChanged = prevFolderRef.current !== String(folderPath || '');
    if (!wasOpenRef.current || folderChanged) {
      wasOpenRef.current = true;
      prevFolderRef.current = String(folderPath || '');

      const validInitial = [];
      const seen = new Set();
      if (Array.isArray(initialSelectedKeys)) {
        for (const rawKey of initialSelectedKeys) {
          const clean = String(rawKey || '').trim();
          if (!clean || seen.has(clean) || !itemByKey.has(clean)) continue;
          seen.add(clean);
          validInitial.push(clean);
          if (validInitial.length >= COLLAGE_MAX_ITEMS) break;
        }
      }

      if (validInitial.length >= 1) {
        setSelectedKeys(validInitial);
      } else {
        const cleanCurrentCover = String(currentCoverKey || '').trim();
        const matchedCoverKey = cleanCurrentCover
          ? itemByKey.has(cleanCurrentCover)
            ? cleanCurrentCover
            : itemKeyByNormalizedCover.get(
                normalizeCoverKey(cleanCurrentCover),
              ) || ''
          : '';
        if (matchedCoverKey) {
          setSelectedKeys([matchedCoverKey]);
        } else {
          const autoCount = Math.min(4, eligibleItems.length);
          setSelectedKeys(
            eligibleItems.slice(0, autoCount).map((item) => item.key),
          );
        }
      }

      setActiveTab('frames');
      setLayout('auto');
      setGap('thin');
      setRadius('soft');
      setBackground('dark');
      return;
    }

    setSelectedKeys((prev) => {
      const next = prev.filter((key) => itemByKey.has(key));
      return next.length === prev.length ? prev : next;
    });
  }, [
    open,
    folderPath,
    initialSelectedKeys,
    currentCoverKey,
    eligibleItems,
    itemByKey,
    itemKeyByNormalizedCover,
  ]);

  const handleRequestClose = useCallback(() => {
    if (savingRef.current) return;
    onClose?.();
  }, [onClose]);

  useDialogA11y({
    open,
    containerRef: dialogRef,
    initialFocusRef: closeBtnRef,
    onClose: handleRequestClose,
    canClose: !saving,
    closeOnEscape: true,
  });

  const selectedIndexMap = useMemo(() => {
    const map = new Map();
    selectedKeys.forEach((key, idx) => {
      map.set(key, idx);
    });
    return map;
  }, [selectedKeys]);

  const selectedItems = useMemo(
    () => selectedKeys.map((key) => itemByKey.get(key)).filter(Boolean),
    [selectedKeys, itemByKey],
  );

  const previewCells = useMemo(
    () =>
      computeCollageCells({
        count: selectedItems.length,
        width: COLLAGE_WIDTH,
        height: COLLAGE_HEIGHT,
        layout,
        gap,
      }),
    [selectedItems.length, layout, gap],
  );

  const syncStripFade = useCallback(() => {
    const el = stripRef.current;
    if (!el) {
      setStripFade((prev) =>
        prev.left || prev.right ? { left: false, right: false } : prev,
      );
      return;
    }
    const nextLeft = el.scrollLeft > 4;
    const nextRight = el.scrollWidth - el.clientWidth - el.scrollLeft > 4;
    setStripFade((prev) =>
      prev.left === nextLeft && prev.right === nextRight
        ? prev
        : { left: nextLeft, right: nextRight },
    );
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    const rafId =
      typeof window !== 'undefined' &&
      typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame(syncStripFade)
        : null;
    syncStripFade();

    const el = stripRef.current;
    if (!el) {
      return () => {
        if (rafId !== null) window.cancelAnimationFrame(rafId);
      };
    }

    let observer = null;
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(syncStripFade);
      observer.observe(el);
    }
    window.addEventListener('resize', syncStripFade);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener('resize', syncStripFade);
    };
  }, [open, selectedItems.length, activeTab, isCompactLayout, syncStripFade]);

  const handleTabKeyDown = useCallback((event) => {
    if (
      event.key !== 'ArrowLeft' &&
      event.key !== 'ArrowRight' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return;
    }
    event.preventDefault();
    if (event.key === 'Home') {
      setActiveTab('frames');
      framesTabRef.current?.focus();
      return;
    }
    if (event.key === 'End') {
      setActiveTab('style');
      styleTabRef.current?.focus();
      return;
    }
    setActiveTab((prev) => {
      const next = prev === 'frames' ? 'style' : 'frames';
      if (next === 'frames') {
        framesTabRef.current?.focus();
      } else {
        styleTabRef.current?.focus();
      }
      return next;
    });
  }, []);

  const handleToggleItem = useCallback(
    (key) => {
      if (savingRef.current) return;
      if (selectedIndexMap.has(key)) {
        setSelectedKeys((prev) => prev.filter((entry) => entry !== key));
        return;
      }
      if (selectedKeys.length >= COLLAGE_MAX_ITEMS) {
        notify({
          status: 'info',
          message: t('collage.maxReached'),
        });
        return;
      }
      setSelectedKeys((prev) => {
        if (prev.includes(key) || prev.length >= COLLAGE_MAX_ITEMS) {
          return prev;
        }
        return [...prev, key];
      });
    },
    [selectedIndexMap, selectedKeys.length, t],
  );

  const handleMoveSlot = useCallback((index, delta) => {
    if (savingRef.current) return;
    setSelectedKeys((prev) => {
      const target = index + delta;
      if (index < 0 || target < 0 || target >= prev.length) {
        return prev;
      }
      const next = prev.slice();
      const tmp = next[index];
      next[index] = next[target];
      next[target] = tmp;
      return next;
    });
  }, []);

  const handleRemoveSlot = useCallback((key) => {
    if (savingRef.current) return;
    setSelectedKeys((prev) => prev.filter((entry) => entry !== key));
  }, []);

  const handleShuffle = useCallback(() => {
    if (savingRef.current) return;
    setSelectedKeys((prev) => shuffleDifferentOrder(prev));
  }, []);

  const handleClear = useCallback(() => {
    if (savingRef.current) return;
    setSelectedKeys([]);
  }, []);

  const handleSave = useCallback(async () => {
    if (savingRef.current || selectedKeys.length < 1) {
      return;
    }

    const keysSnapshot = selectedKeys.slice(0, COLLAGE_MAX_ITEMS);
    const countSnapshot = keysSnapshot.length;
    const reqSeq = ++saveSeqRef.current;
    const reqFolderPath = folderPath;
    const controller = new AbortController();
    saveAbortRef.current?.abort();
    saveAbortRef.current = controller;
    savingRef.current = true;
    setSaving(true);

    try {
      if (countSnapshot === 1) {
        const targetKey = keysSnapshot[0];
        const targetItem = itemByKey.get(targetKey) || null;
        const res = await csrfFetch(SET_COVER_API, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            path: reqFolderPath,
            previewKey: targetKey,
          }),
        });
        if (!mountedRef.current) return;
        if (reqSeq !== saveSeqRef.current || controller.signal.aborted) {
          return;
        }
        const { data } = await parseApiResponse(res, t('collage.saveFailed'));
        if (
          !mountedRef.current ||
          reqSeq !== saveSeqRef.current ||
          controller.signal.aborted
        ) {
          return;
        }

        const previewKey = data?.previewKey || targetKey;
        const previewEtag =
          data?.previewEtag ??
          (targetItem ? extractPreviewEtag(targetItem) : '') ??
          '';
        const thumbnailUrl =
          data?.thumbnailUrl ||
          (targetItem
            ? resolvePreviewSrc(targetItem) || targetItem.url || ''
            : '');

        notify({
          status: 'success',
          title: t('collage.savedSingleTitle'),
          message: t('collage.savedSingleMessage'),
        });

        onSaved?.({
          previewKey,
          previewEtag,
          thumbnailUrl,
        });
        onClose?.();
        return;
      }

      const res = await csrfFetch(COVER_COLLAGE_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          folderPath: reqFolderPath,
          keys: keysSnapshot,
          layout,
          gap,
          radius,
          background,
        }),
      });
      if (!mountedRef.current) return;
      if (reqSeq !== saveSeqRef.current || controller.signal.aborted) {
        return;
      }
      const { data } = await parseApiResponse(res, t('collage.saveFailed'));
      if (
        !mountedRef.current ||
        reqSeq !== saveSeqRef.current ||
        controller.signal.aborted
      ) {
        return;
      }

      notify({
        status: 'success',
        title: t('collage.savedTitle'),
        message: t('collage.savedMessage', { count: countSnapshot }),
      });

      onSaved?.({
        previewKey: data?.previewKey || '',
        previewEtag: data?.previewEtag || '',
        thumbnailUrl: data?.thumbnailUrl || '',
      });
      onClose?.();
    } catch (err) {
      if (
        !mountedRef.current ||
        reqSeq !== saveSeqRef.current ||
        controller.signal.aborted ||
        err?.name === 'AbortError'
      ) {
        return;
      }
      notifyError(err, t('collage.saveFailed'));
    } finally {
      if (saveAbortRef.current === controller) {
        saveAbortRef.current = null;
      }
      if (reqSeq === saveSeqRef.current) {
        savingRef.current = false;
        if (mountedRef.current) {
          setSaving(false);
        }
      }
    }
  }, [
    background,
    csrfFetch,
    folderPath,
    gap,
    itemByKey,
    layout,
    onClose,
    onSaved,
    radius,
    selectedKeys,
    t,
  ]);

  if (!open || typeof document === 'undefined') {
    return null;
  }

  const hasSelection = selectedItems.length >= 1;
  const isSingleMode = selectedItems.length === 1;
  const isCollageMode = selectedItems.length >= COLLAGE_MIN_ITEMS;
  const isGapNone = gap === 'none';
  const cellBorderRadius = !isGapNone && radius === 'soft' ? '6px' : '0px';
  const displayTitle = String(albumTitle || folderPath || '').trim();
  const singleCoverItem = isSingleMode ? selectedItems[0] : null;
  const singleThumbSrc = singleCoverItem
    ? resolvePreviewSrc(singleCoverItem) || singleCoverItem.url || ''
    : '';

  const compactCountLabel = t('collage.countCompact', {
    count: selectedKeys.length,
    max: COLLAGE_MAX_ITEMS,
  });

  const saveLabel = isCollageMode
    ? saving
      ? t('collage.savingBtn')
      : t('collage.saveBtn')
    : saving
      ? t('collage.savingSingleBtn')
      : t('collage.saveSingleBtn');

  return createPortal(
    <div
      className={styles.backdrop}
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          handleRequestClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="cover-collage-modal-title"
        aria-describedby="cover-collage-modal-subtitle"
        tabIndex={-1}
      >
        <div className={styles.header}>
          <div className={styles.headerText}>
            <h2 id="cover-collage-modal-title" className={styles.title}>
              {t('collage.title')}
            </h2>
            <p id="cover-collage-modal-subtitle" className={styles.subtitle}>
              {t('collage.subtitle')}
            </p>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className={styles.closeBtn}
            onClick={handleRequestClose}
            disabled={saving}
            aria-label={t('common.close')}
          >
            <X size={18} className={styles.iconMd} aria-hidden="true" />
          </button>
        </div>

        <div className={styles.body}>
          <div className={styles.previewArea}>
            <div
              className={styles.previewCard}
              style={{
                backgroundColor: isCollageMode
                  ? COLLAGE_BG_HEX[background] || COLLAGE_BG_HEX.dark
                  : undefined,
              }}
            >
              {isSingleMode ? (
                <>
                  {singleThumbSrc && (
                    <img
                      src={singleThumbSrc}
                      alt=""
                      decoding="async"
                      className={styles.previewSingleImg}
                    />
                  )}
                  <div className={styles.previewScrim} aria-hidden="true">
                    {displayTitle && (
                      <span className={styles.previewCardTitle}>
                        {displayTitle}
                      </span>
                    )}
                  </div>
                </>
              ) : isCollageMode ? (
                <>
                  {previewCells.map((cell, idx) => {
                    const item = selectedItems[idx];
                    if (!item) return null;
                    const thumbSrc = resolvePreviewSrc(item) || item.url || '';
                    return (
                      <div
                        key={item.key}
                        className={styles.previewCell}
                        style={{
                          left: `${(cell.x / COLLAGE_WIDTH) * 100}%`,
                          top: `${(cell.y / COLLAGE_HEIGHT) * 100}%`,
                          width: `${(cell.width / COLLAGE_WIDTH) * 100}%`,
                          height: `${(cell.height / COLLAGE_HEIGHT) * 100}%`,
                          borderRadius: cellBorderRadius,
                        }}
                      >
                        {thumbSrc && (
                          <img
                            src={thumbSrc}
                            alt=""
                            decoding="async"
                            className={styles.previewCellImg}
                          />
                        )}
                      </div>
                    );
                  })}
                  <div className={styles.previewScrim} aria-hidden="true">
                    {displayTitle && (
                      <span className={styles.previewCardTitle}>
                        {displayTitle}
                      </span>
                    )}
                  </div>
                </>
              ) : (
                <div className={styles.previewEmpty}>
                  <ImageIcon
                    size={24}
                    className={styles.previewEmptyIcon}
                    aria-hidden="true"
                  />
                  <p className={styles.previewEmptyText}>
                    {t('collage.minRequired')}
                  </p>
                </div>
              )}
            </div>
          </div>

          <div
            className={styles.mobileTabs}
            role="tablist"
            aria-label={t('collage.title')}
          >
            <button
              ref={framesTabRef}
              id="cover-modal-tab-frames"
              type="button"
              role="tab"
              aria-selected={activeTab === 'frames'}
              aria-controls="cover-modal-panel-frames"
              tabIndex={activeTab === 'frames' ? 0 : -1}
              className={`${styles.mobileTabBtn} ${activeTab === 'frames' ? styles.mobileTabBtnActive : ''}`}
              onClick={() => setActiveTab('frames')}
              onKeyDown={handleTabKeyDown}
            >
              <span>{t('collage.tabFrames')}</span>
              <span className={styles.mobileTabCount}>{compactCountLabel}</span>
            </button>
            <button
              ref={styleTabRef}
              id="cover-modal-tab-style"
              type="button"
              role="tab"
              aria-selected={activeTab === 'style'}
              aria-controls="cover-modal-panel-style"
              tabIndex={activeTab === 'style' ? 0 : -1}
              className={`${styles.mobileTabBtn} ${activeTab === 'style' ? styles.mobileTabBtnActive : ''}`}
              onClick={() => setActiveTab('style')}
              onKeyDown={handleTabKeyDown}
            >
              <SlidersHorizontal
                size={14}
                className={styles.iconXs}
                aria-hidden="true"
              />
              <span>{t('collage.tabStyle')}</span>
            </button>
          </div>

          <div
            id="cover-modal-panel-style"
            role={isCompactLayout ? 'tabpanel' : undefined}
            aria-labelledby={
              isCompactLayout ? 'cover-modal-tab-style' : undefined
            }
            className={`${styles.stylePanel} ${activeTab !== 'style' ? styles.mobilePanelHidden : ''}`}
          >
            {isCollageMode ? (
              <div className={styles.controls}>
                <div className={styles.controlGroup}>
                  <span className={styles.controlLabel}>
                    {t('collage.layoutLabel')}
                  </span>
                  <div
                    className={styles.layoutTrack}
                    role="radiogroup"
                    aria-label={t('collage.layoutLabel')}
                  >
                    {LAYOUT_OPTIONS.map((opt) => {
                      const active = layout === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          className={`${styles.segmentBtn} ${styles.layoutBtn} ${active ? styles.segmentBtnActive : ''}`}
                          onClick={() => setLayout(opt.id)}
                          disabled={saving}
                        >
                          <LayoutIcon id={opt.id} />
                          <span>{t(opt.labelKey)}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className={styles.controlGroup}>
                  <span className={styles.controlLabel}>
                    {t('collage.gapLabel')}
                  </span>
                  <div
                    className={styles.gapTrack}
                    role="radiogroup"
                    aria-label={t('collage.gapLabel')}
                  >
                    {GAP_OPTIONS.map((opt) => {
                      const active = gap === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          className={`${styles.segmentBtn} ${active ? styles.segmentBtnActive : ''}`}
                          onClick={() => setGap(opt.id)}
                          disabled={saving}
                        >
                          {t(opt.labelKey)}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div
                  className={`${styles.styleRow} ${isGapNone ? styles.styleRowDisabled : ''}`}
                >
                  <div className={styles.cornersGroup}>
                    <span className={styles.controlLabel}>
                      {t('collage.cornersLabel')}
                    </span>
                    <div
                      className={styles.cornersTrack}
                      role="radiogroup"
                      aria-label={t('collage.cornersLabel')}
                    >
                      {CORNER_OPTIONS.map((opt) => {
                        const active = radius === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            className={`${styles.segmentBtn} ${active ? styles.segmentBtnActive : ''}`}
                            onClick={() => setRadius(opt.id)}
                            disabled={isGapNone || saving}
                          >
                            {t(opt.labelKey)}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className={styles.bgGroup}>
                    <span className={styles.controlLabel}>
                      {t('collage.bgLabel')}
                    </span>
                    <div
                      className={styles.swatches}
                      role="radiogroup"
                      aria-label={t('collage.bgLabel')}
                    >
                      {BG_OPTIONS.map((opt) => {
                        const active = background === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            aria-label={t(opt.labelKey)}
                            title={t(opt.labelKey)}
                            className={`${styles.swatchBtn} ${active ? styles.swatchBtnActive : ''}`}
                            onClick={() => setBackground(opt.id)}
                            disabled={isGapNone || saving}
                          >
                            <span
                              className={`${styles.swatchDot} ${opt.id === 'light' ? styles.swatchDotLight : ''}`}
                              style={{
                                backgroundColor: COLLAGE_BG_HEX[opt.id],
                              }}
                              aria-hidden="true"
                            />
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              <div className={styles.singleModeHint}>
                <SlidersHorizontal
                  size={16}
                  className={styles.singleModeHintIcon}
                  aria-hidden="true"
                />
                <p className={styles.singleModeHintText}>
                  {t('collage.singleModeHint')}
                </p>
              </div>
            )}
          </div>

          <div
            id="cover-modal-panel-frames"
            role={isCompactLayout ? 'tabpanel' : undefined}
            aria-labelledby={
              isCompactLayout ? 'cover-modal-tab-frames' : undefined
            }
            className={`${styles.framesPanel} ${activeTab !== 'frames' ? styles.mobilePanelHidden : ''}`}
          >
            <section
              className={styles.stripSection}
              aria-label={t('collage.selectedOrderAria')}
            >
              <div className={styles.stripHeader}>
                <span
                  className={styles.selectedCounter}
                  aria-label={t('collage.selectedCount', {
                    count: selectedKeys.length,
                    max: COLLAGE_MAX_ITEMS,
                  })}
                >
                  {compactCountLabel}
                </span>
                <div className={styles.stripActions}>
                  <button
                    type="button"
                    className={styles.quietBtn}
                    onClick={handleShuffle}
                    disabled={selectedKeys.length < COLLAGE_MIN_ITEMS || saving}
                  >
                    <Shuffle
                      size={14}
                      className={styles.iconXs}
                      aria-hidden="true"
                    />
                    <span>{t('collage.shuffleBtn')}</span>
                  </button>
                  <button
                    type="button"
                    className={styles.quietBtn}
                    onClick={handleClear}
                    disabled={selectedKeys.length === 0 || saving}
                  >
                    <RotateCcw
                      size={14}
                      className={styles.iconXs}
                      aria-hidden="true"
                    />
                    <span>{t('collage.clearBtn')}</span>
                  </button>
                </div>
              </div>

              {selectedItems.length > 0 && (
                <div
                  className={`${styles.orderStripWrap} ${stripFade.left ? styles.orderStripFadeLeft : ''} ${stripFade.right ? styles.orderStripFadeRight : ''}`}
                >
                  <div
                    ref={stripRef}
                    className={styles.orderStrip}
                    role="list"
                    onScroll={syncStripFade}
                  >
                    {selectedItems.map((item, idx) => {
                      const thumbSrc =
                        resolvePreviewSrc(item) || item.url || '';
                      return (
                        <div
                          key={item.key}
                          className={styles.orderCard}
                          role="listitem"
                        >
                          <div className={styles.orderThumbWrap}>
                            {thumbSrc && (
                              <img
                                src={thumbSrc}
                                alt=""
                                loading="lazy"
                                decoding="async"
                                className={styles.orderThumb}
                              />
                            )}
                            <span className={styles.orderIndexBadge}>
                              {idx + 1}
                            </span>
                            <button
                              type="button"
                              className={styles.slotRemoveBtn}
                              onClick={() => handleRemoveSlot(item.key)}
                              disabled={saving}
                              aria-label={t('collage.removeSlotAria', {
                                index: idx + 1,
                              })}
                            >
                              <span
                                className={styles.slotRemovePill}
                                aria-hidden="true"
                              >
                                <X size={12} className={styles.iconXxs} />
                              </span>
                            </button>
                          </div>
                          <div className={styles.orderCardActions}>
                            <button
                              type="button"
                              className={styles.slotActionBtn}
                              onClick={() => handleMoveSlot(idx, -1)}
                              disabled={idx === 0 || saving}
                              aria-label={t('collage.moveLeftAria', {
                                index: idx + 1,
                              })}
                            >
                              <ChevronLeft
                                size={15}
                                className={styles.iconSm}
                                aria-hidden="true"
                              />
                            </button>
                            <button
                              type="button"
                              className={styles.slotActionBtn}
                              onClick={() => handleMoveSlot(idx, 1)}
                              disabled={
                                idx === selectedItems.length - 1 || saving
                              }
                              aria-label={t('collage.moveRightAria', {
                                index: idx + 1,
                              })}
                            >
                              <ChevronRight
                                size={15}
                                className={styles.iconSm}
                                aria-hidden="true"
                              />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </section>

            <section
              className={styles.pickerWrap}
              aria-label={t('collage.selectPhotosAria')}
            >
              <div className={styles.pickerGrid}>
                {eligibleItems.map((item, idx) => {
                  const slotIndex = selectedIndexMap.get(item.key);
                  const isSelected = slotIndex !== undefined;
                  const thumbSrc = resolvePreviewSrc(item) || item.url || '';
                  return (
                    <button
                      key={item.key}
                      type="button"
                      role="checkbox"
                      aria-checked={isSelected}
                      aria-label={`${item.isVideo ? t('common.video') : t('common.photo')} ${idx + 1}`}
                      className={`${styles.pickerTile} ${isSelected ? styles.pickerTileSelected : ''}`}
                      onClick={() => handleToggleItem(item.key)}
                      disabled={saving}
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
                        className={`${styles.pickerBadge} ${isSelected ? styles.pickerBadgeSelected : ''}`}
                        aria-hidden="true"
                      >
                        {isSelected ? slotIndex + 1 : ''}
                      </span>
                      {item.isVideo && (
                        <span
                          className={styles.pickerVideoBadge}
                          aria-hidden="true"
                        >
                          <Play size={11} className={styles.iconXxs} />
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </section>
          </div>
        </div>

        <div className={styles.footer}>
          <button
            type="button"
            className={styles.cancelBtn}
            onClick={handleRequestClose}
            disabled={saving}
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className={styles.saveBtn}
            onClick={() => void handleSave()}
            disabled={!hasSelection || saving}
          >
            {saveLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
