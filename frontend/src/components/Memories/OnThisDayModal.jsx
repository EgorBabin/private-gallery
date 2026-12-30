import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { Calendar, EyeOff, Play, Sparkles, X } from 'lucide-react';
import { useDialogA11y } from '@/components/useDialogA11y';
import { formatNumber, useI18n } from '@/i18n';
import { sanitizeDisplayText } from '@/utils/imageFormats';
import { setOnThisDayEnabled } from '@/utils/memoriesPrefs';
import { resolvePreviewSrc } from '@/utils/offlinePreviewCache';
import styles from './OnThisDayModal.module.css';

// === PURE HELPERS START ===
function normalizeFolderPath(raw) {
  const clean = String(raw || '')
    .trim()
    .replace(/^\/+|\/+$/g, '');
  if (!clean || clean.includes('..') || clean.includes('://')) {
    return '';
  }
  return clean;
}

function buildMemoryItemRoute(item) {
  const folder = normalizeFolderPath(item?.folderPath);
  if (!folder) return '/';
  const key = typeof item?.key === 'string' ? item.key.trim() : '';
  if (!key) return `/${folder}`;
  return `/${folder}?item=${encodeURIComponent(key)}`;
}

function formatMonthDayLabel(month, day, locale) {
  const m = Number(month);
  const d = Number(day);
  if (
    !Number.isInteger(m) ||
    m < 1 ||
    m > 12 ||
    !Number.isInteger(d) ||
    d < 1 ||
    d > 31
  ) {
    return '';
  }
  try {
    // Use leap year 2024 so Feb 29 formats validly
    const dt = new Date(2024, m - 1, d);
    return new Intl.DateTimeFormat(locale || 'ru-RU', {
      day: 'numeric',
      month: 'long',
    }).format(dt);
  } catch {
    return '';
  }
}

function normalizeOnThisDayGroups(data) {
  if (!data || !Array.isArray(data.groups)) {
    return [];
  }
  const currentYear = new Date().getFullYear();
  return data.groups
    .filter(
      (group) => group && Array.isArray(group.items) && group.items.length > 0,
    )
    .map((group) => {
      const year = Number(group.year);
      const safeYear =
        Number.isInteger(year) && year >= 1900 && year <= 9999 ? year : null;
      const rawAgo = Number(group.yearsAgo);
      const yearsAgo =
        Number.isInteger(rawAgo) && rawAgo > 0
          ? rawAgo
          : safeYear
            ? Math.max(1, currentYear - safeYear)
            : 1;
      const items = group.items
        .filter((item) => item && typeof item === 'object' && item.key)
        .map((item) => ({
          key: String(item.key).trim(),
          etag: item.etag ?? null,
          folderPath: normalizeFolderPath(item.folderPath),
          albumTitle: sanitizeDisplayText(item.albumTitle || '', 90),
          url: typeof item.url === 'string' ? item.url.trim() : '',
          width: Number(item.width) > 0 ? Number(item.width) : 0,
          height: Number(item.height) > 0 ? Number(item.height) : 0,
          isVideo: Boolean(item.isVideo),
          takenAt: item.takenAt || null,
          caption: sanitizeDisplayText(item.caption || '', 140),
          viewsCount:
            Number.isFinite(Number(item.viewsCount)) &&
            Number(item.viewsCount) > 0
              ? Math.floor(Number(item.viewsCount))
              : 0,
        }))
        .filter((item) => Boolean(item.key));
      return {
        year: safeYear,
        yearsAgo,
        items,
      };
    })
    .filter((group) => group.items.length > 0)
    .sort((a, b) => a.yearsAgo - b.yearsAgo);
}
// === PURE HELPERS END ===

const StoryMemoryCard = memo(function StoryMemoryCard({ item, onSelect }) {
  const resolvedSrc = useMemo(
    () =>
      resolvePreviewSrc({
        key: item.key,
        etag: item.etag,
        url: item.url,
      }) || item.url,
    [item.key, item.etag, item.url],
  );
  const [useDirectFallback, setUseDirectFallback] = useState(false);
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setUseDirectFallback(false);
    setImgFailed(false);
  }, [resolvedSrc]);

  const imgSrc = useDirectFallback ? item.url : resolvedSrc;
  const label = item.albumTitle || item.folderPath;

  return (
    <button
      type="button"
      className={styles.storyCard}
      onClick={() => onSelect(item)}
    >
      <div className={styles.thumbFrame}>
        {imgSrc && !imgFailed ? (
          <img
            src={imgSrc}
            alt={label}
            loading="lazy"
            decoding="async"
            className={styles.thumbImg}
            onError={() => {
              if (
                !useDirectFallback &&
                item.url &&
                item.url !== resolvedSrc &&
                (typeof navigator === 'undefined' || navigator.onLine !== false)
              ) {
                setUseDirectFallback(true);
              } else {
                setImgFailed(true);
              }
            }}
          />
        ) : (
          <div className={styles.thumbFallback} aria-hidden="true">
            <Sparkles className={styles.fallbackIcon} />
          </div>
        )}

        {item.isVideo && (
          <span className={styles.videoBadge} aria-hidden="true">
            <Play className={styles.videoIcon} fill="currentColor" />
          </span>
        )}

        <div className={styles.cardOverlay}>
          {label && <span className={styles.albumName}>{label}</span>}
          {item.caption && (
            <span className={styles.captionPreview}>{item.caption}</span>
          )}
        </div>
      </div>
    </button>
  );
});

export default function OnThisDayModal({ open, onClose, data, onOpenItem }) {
  const { lang, locale, t, tp } = useI18n();
  const navigate = useNavigate();
  const modalRef = useRef(null);

  useDialogA11y({
    open,
    containerRef: modalRef,
    onClose,
  });

  const groups = useMemo(() => normalizeOnThisDayGroups(data), [data]);
  const dateLabel = useMemo(
    () => formatMonthDayLabel(data?.month, data?.day, locale),
    [data?.month, data?.day, locale],
  );

  const handleSelectItem = useCallback(
    (item) => {
      if (!item) return;
      if (typeof onOpenItem === 'function') {
        onClose?.();
        onOpenItem(item);
        return;
      }
      onClose?.();
      navigate(buildMemoryItemRoute(item));
    },
    [navigate, onClose, onOpenItem],
  );

  const handleHideOnThisDay = useCallback(() => {
    setOnThisDayEnabled(false);
    onClose?.();
  }, [onClose]);

  if (!open || typeof document === 'undefined') {
    return null;
  }

  return createPortal(
    <div
      className={styles.backdrop}
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose?.();
        }
      }}
    >
      <div
        ref={modalRef}
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="on-this-day-title"
        tabIndex={-1}
      >
        <header className={styles.header}>
          <div className={styles.headerLead}>
            <span className={styles.badgeIcon} aria-hidden="true">
              <Sparkles className={styles.iconSm} />
            </span>
            <div className={styles.headerText}>
              <h2 id="on-this-day-title" className={styles.title}>
                {t('memories.onThisDayTitle')}
              </h2>
              {dateLabel && (
                <p className={styles.subtitle}>
                  <Calendar className={styles.iconXs} aria-hidden="true" />
                  <span>{dateLabel}</span>
                </p>
              )}
            </div>
          </div>

          <button
            type="button"
            className={styles.closeBtn}
            onClick={() => onClose?.()}
            aria-label={t('common.close')}
          >
            <X className={styles.iconSm} aria-hidden="true" />
          </button>
        </header>

        <div className={styles.body}>
          {groups.length === 0 ? (
            <div className={styles.emptyState}>
              <Sparkles className={styles.emptyIcon} aria-hidden="true" />
              <p className={styles.emptyText}>{t('memories.onThisDayEmpty')}</p>
            </div>
          ) : (
            <div className={styles.groups}>
              {groups.map((group) => {
                const formattedYears = formatNumber(group.yearsAgo, lang);
                const pluralYearsLabel = tp(
                  'memories.onThisDayYearsAgoForms',
                  group.yearsAgo,
                  { count: formattedYears },
                );
                const yearsAgoLabel =
                  pluralYearsLabel &&
                  !pluralYearsLabel.startsWith(
                    'memories.onThisDayYearsAgoForms',
                  )
                    ? pluralYearsLabel
                    : t('memories.onThisDayYearsAgo', {
                        years: formattedYears,
                      });
                const heading = group.year
                  ? `${yearsAgoLabel} · ${group.year}`
                  : yearsAgoLabel;
                return (
                  <section
                    key={`${group.year ?? 'y'}-${group.yearsAgo}`}
                    className={styles.groupSection}
                  >
                    <div className={styles.groupHeader}>
                      <span className={styles.groupPill}>{heading}</span>
                      <span className={styles.groupLine} aria-hidden="true" />
                    </div>

                    <div className={styles.cardsGrid}>
                      {group.items.map((item) => (
                        <StoryMemoryCard
                          key={item.key}
                          item={item}
                          onSelect={handleSelectItem}
                        />
                      ))}
                    </div>
                  </section>
                );
              })}
            </div>
          )}
        </div>

        <footer className={styles.footer}>
          <button
            type="button"
            className={styles.hideBtn}
            onClick={handleHideOnThisDay}
          >
            <EyeOff className={styles.iconXs} aria-hidden="true" />
            <span>{t('memories.onThisDayHide')}</span>
          </button>

          <button
            type="button"
            className={styles.doneBtn}
            onClick={() => onClose?.()}
          >
            {t('common.close')}
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
