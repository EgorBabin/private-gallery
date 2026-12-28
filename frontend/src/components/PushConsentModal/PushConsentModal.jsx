import { useRef } from 'react';
import { createPortal } from 'react-dom';
import { Bell, CheckCircle2, ShieldCheck, Sparkles, X } from 'lucide-react';
import { useDialogA11y } from '@/components/useDialogA11y';
import { useI18n } from '@/i18n';
import styles from './PushConsentModal.module.css';

export default function PushConsentModal({
  open,
  canEdit = false,
  busy = false,
  onConfirm,
  onClose,
}) {
  const { t } = useI18n();
  const modalRef = useRef(null);

  useDialogA11y({
    open,
    containerRef: modalRef,
    onClose,
    canClose: !busy,
  });

  if (!open || typeof document === 'undefined') {
    return null;
  }

  return createPortal(
    <div
      className={styles.backdrop}
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) {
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
              <Bell className={styles.titleIcon} aria-hidden="true" />
              <span>{t('pushConsent.title')}</span>
            </h2>
            <p className={styles.subtitle}>{t('pushConsent.subtitle')}</p>
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            onClick={() => {
              if (!busy) onClose?.();
            }}
            disabled={busy}
            aria-label={t('common.close')}
          >
            <X className={styles.iconSm} aria-hidden="true" />
          </button>
        </div>

        <ul className={styles.bullets}>
          {canEdit && (
            <li className={styles.bullet}>
              <CheckCircle2 className={styles.bulletIcon} aria-hidden="true" />
              <span>{t('pushConsent.bulletUploads')}</span>
            </li>
          )}
          <li className={styles.bullet}>
            <Sparkles className={styles.bulletIcon} aria-hidden="true" />
            <span>{t('pushConsent.bulletFamily')}</span>
          </li>
          <li className={styles.bullet}>
            <ShieldCheck className={styles.bulletIcon} aria-hidden="true" />
            <span>{t('pushConsent.bulletControl')}</span>
          </li>
        </ul>

        <div className={styles.actions}>
          <button
            type="button"
            className={styles.cancelBtn}
            onClick={() => {
              if (!busy) onClose?.();
            }}
            disabled={busy}
          >
            {t('pushConsent.notNow')}
          </button>
          <button
            type="button"
            className={styles.confirmBtn}
            onClick={() => {
              if (!busy) onConfirm?.();
            }}
            disabled={busy}
          >
            <Bell className={styles.iconXs} aria-hidden="true" />
            <span>{t('pushConsent.enable')}</span>
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
