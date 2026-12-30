import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bell, BellOff, SlidersHorizontal, X } from 'lucide-react';
import { useDialogA11y } from '@/components/useDialogA11y';
import { useI18n } from '@/i18n';
import {
  areAllPushCategoriesMuted,
  normalizePushPreferences,
} from '@/utils/pushNotifications';
import styles from './PushConsentModal.module.css';

const PUSH_CATEGORIES = [
  {
    key: 'newMedia',
    titleKey: 'push.catNewMediaTitle',
    descKey: 'push.catNewMediaDesc',
    editorOnly: false,
  },
  {
    key: 'guestDrops',
    titleKey: 'push.catGuestDropsTitle',
    descKey: 'push.catGuestDropsDesc',
    editorOnly: false,
  },
  {
    key: 'ownUploadsDone',
    titleKey: 'push.catOwnUploadsTitle',
    descKey: 'push.catOwnUploadsDesc',
    editorOnly: true,
  },
  {
    key: 'captions',
    titleKey: 'push.catCaptionsTitle',
    descKey: 'push.catCaptionsDesc',
    editorOnly: false,
  },
];

function PushConsentDialog({
  mode = 'consent',
  canEdit = false,
  preferences,
  busy = false,
  savingKey = null,
  onConfirm,
  onTogglePreference,
  onClose,
}) {
  const { t } = useI18n();
  const modalRef = useRef(null);
  const draftDirtyRef = useRef(false);
  const [draft, setDraft] = useState(() =>
    normalizePushPreferences(preferences),
  );

  const isSettings = mode === 'settings';
  const canClose = !busy && !savingKey;
  const normalizedIncoming = normalizePushPreferences(preferences);
  const prefNewMedia = normalizedIncoming.newMedia;
  const prefGuestDrops = normalizedIncoming.guestDrops;
  const prefOwnUploadsDone = normalizedIncoming.ownUploadsDone;
  const prefCaptions = normalizedIncoming.captions;

  useEffect(() => {
    if (isSettings || draftDirtyRef.current) return;
    setDraft({
      newMedia: prefNewMedia,
      guestDrops: prefGuestDrops,
      ownUploadsDone: prefOwnUploadsDone,
      captions: prefCaptions,
    });
  }, [
    isSettings,
    prefNewMedia,
    prefGuestDrops,
    prefOwnUploadsDone,
    prefCaptions,
  ]);

  useDialogA11y({
    open: true,
    containerRef: modalRef,
    onClose,
    canClose,
  });

  const activePreferences = isSettings ? normalizedIncoming : draft;
  const visibleCategories = PUSH_CATEGORIES.filter(
    (cat) => !cat.editorOnly || canEdit,
  );
  const allMuted = areAllPushCategoriesMuted(activePreferences, canEdit);

  const handleToggle = (key) => {
    if (busy) return;
    const nextValue = !activePreferences[key];
    if (isSettings) {
      if (savingKey) return;
      onTogglePreference?.(key, nextValue);
      return;
    }
    draftDirtyRef.current = true;
    setDraft((prev) => ({ ...prev, [key]: nextValue }));
  };

  // Синхронный вызов onConfirm в обработчике клика, чтобы subscribeToPush()
  // вызвал Notification.requestPermission() в рамках user gesture (iOS Safari / Firefox).
  const handleConfirm = () => {
    if (busy) return;
    onConfirm?.({ ...draft });
  };

  return (
    <div
      className={styles.backdrop}
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && canClose) {
          onClose?.();
        }
      }}
    >
      <div
        ref={modalRef}
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="push-consent-title"
        tabIndex={-1}
      >
        <div className={styles.header}>
          <div className={styles.headerText}>
            <h2 id="push-consent-title" className={styles.title}>
              {isSettings ? (
                <SlidersHorizontal
                  className={styles.titleIcon}
                  aria-hidden="true"
                />
              ) : (
                <Bell className={styles.titleIcon} aria-hidden="true" />
              )}
              <span>
                {isSettings ? t('push.settingsTitle') : t('pushConsent.title')}
              </span>
            </h2>
            <p className={styles.subtitle}>
              {isSettings ? t('push.settingsSubtitle') : t('push.chooseHint')}
            </p>
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            onClick={() => {
              if (canClose) onClose?.();
            }}
            disabled={!canClose}
            aria-label={t('common.close')}
          >
            <X className={styles.iconSm} aria-hidden="true" />
          </button>
        </div>

        <div
          className={styles.categoryList}
          role="group"
          aria-label={t('push.settingsTitle')}
        >
          {visibleCategories.map((cat) => {
            const checked = Boolean(activePreferences[cat.key]);
            const isSaving = isSettings && savingKey === cat.key;
            const switchDisabled = busy || (isSettings && Boolean(savingKey));
            const switchId = `push-pref-switch-${cat.key}`;
            const titleId = `push-pref-title-${cat.key}`;
            const descId = `push-pref-desc-${cat.key}`;

            return (
              <div key={cat.key} className={styles.categoryRow}>
                <label htmlFor={switchId} className={styles.categoryInfo}>
                  <span id={titleId} className={styles.categoryTitle}>
                    {t(cat.titleKey)}
                  </span>
                  <span id={descId} className={styles.categoryDesc}>
                    {t(cat.descKey)}
                  </span>
                </label>
                <button
                  id={switchId}
                  type="button"
                  role="switch"
                  aria-checked={checked}
                  aria-labelledby={titleId}
                  aria-describedby={descId}
                  aria-busy={isSaving || undefined}
                  disabled={switchDisabled}
                  className={`${styles.switch} ${checked ? styles.switchOn : ''} ${isSaving ? styles.switchSaving : ''}`}
                  onClick={() => handleToggle(cat.key)}
                >
                  <span className={styles.switchThumb} aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>

        {allMuted && (
          <div className={styles.mutedNotice} role="status">
            <BellOff className={styles.mutedNoticeIcon} aria-hidden="true" />
            <span>{t('push.allMutedHint')}</span>
          </div>
        )}

        {isSettings && <p className={styles.syncNote}>{t('push.syncNote')}</p>}

        <div className={styles.actions}>
          {isSettings ? (
            <button
              type="button"
              className={styles.confirmBtn}
              onClick={() => {
                if (canClose) onClose?.();
              }}
              disabled={!canClose}
            >
              {t('push.doneBtn')}
            </button>
          ) : (
            <>
              <button
                type="button"
                className={styles.cancelBtn}
                onClick={() => {
                  if (canClose) onClose?.();
                }}
                disabled={!canClose}
              >
                {t('pushConsent.notNow')}
              </button>
              <button
                type="button"
                className={styles.confirmBtn}
                onClick={handleConfirm}
                disabled={busy}
              >
                <Bell className={styles.iconXs} aria-hidden="true" />
                <span>{t('pushConsent.enable')}</span>
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export default function PushConsentModal({
  open,
  mode = 'consent',
  canEdit = false,
  preferences,
  busy = false,
  savingKey = null,
  onConfirm,
  onTogglePreference,
  onClose,
}) {
  if (!open || typeof document === 'undefined') {
    return null;
  }

  return createPortal(
    <PushConsentDialog
      key={mode}
      mode={mode}
      canEdit={canEdit}
      preferences={preferences}
      busy={busy}
      savingKey={savingKey}
      onConfirm={onConfirm}
      onTogglePreference={onTogglePreference}
      onClose={onClose}
    />,
    document.body,
  );
}
