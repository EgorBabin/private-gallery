import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, Link2, Trash2, X } from 'lucide-react';
import { useDialogA11y } from '@/components/useDialogA11y';
import { useCsrfFetch } from '@/hooks/useCsrfFetch';
import { formatNumber, useI18n } from '@/i18n';
import { parseApiResponse } from '@/utils/apiResponse';
import { formatDateTime } from '@/utils/formatTime';
import { notify, notifyError } from '@/utils/notifications';
import styles from './ShareModal.module.css';

const SHARES_API = '/api/gallery/shares';

const TTL_OPTIONS = [
  { hours: 24, labelKey: 'shareModal.ttl24h' },
  { hours: 72, labelKey: 'shareModal.ttl3d' },
  { hours: 168, labelKey: 'shareModal.ttl7d' },
  { hours: 720, labelKey: 'shareModal.ttl30d' },
];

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

function normalizeShareRow(row) {
  if (!row || typeof row !== 'object') return null;
  return {
    id: String(row.id || ''),
    label: String(row.label || '').trim(),
    allowDownload: Boolean(row.allowDownload ?? row.allow_download),
    expiresAt: row.expiresAt ?? row.expires_at ?? null,
    viewsCount: Number(row.viewsCount ?? row.views_count ?? 0) || 0,
    createdAt: row.createdAt ?? row.created_at ?? null,
  };
}

export default function ShareModal({ open, folderPath, albumTitle, onClose }) {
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
  const mutationAbortRef = useRef(null);
  const loadSeqRef = useRef(0);
  const isMountedRef = useRef(true);

  const [shares, setShares] = useState([]);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [revokingId, setRevokingId] = useState('');

  const [ttlHours, setTtlHours] = useState(168);
  const [label, setLabel] = useState('');
  const [allowDownload, setAllowDownload] = useState(false);
  const [createdUrl, setCreatedUrl] = useState('');
  const [createdShareId, setCreatedShareId] = useState('');
  const [copied, setCopied] = useState(false);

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
      mutationAbortRef.current?.abort();
      mutationAbortRef.current = null;
    };
  }, []);

  const loadShares = useCallback(async () => {
    if (!folderPath) return;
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
  }, [folderPath]);

  useEffect(() => {
    if (!open) {
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
      mutationAbortRef.current?.abort();
      mutationAbortRef.current = null;
      setCreatedUrl('');
      setCreatedShareId('');
      setCopied(false);
      setCreating(false);
      setRevokingId('');
      return undefined;
    }
    setCreatedUrl('');
    setCreatedShareId('');
    setCopied(false);
    setLabel('');
    setAllowDownload(false);
    setTtlHours(168);
    void loadShares();

    return () => {
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
    };
  }, [open, loadShares]);

  if (!open || typeof document === 'undefined') {
    return null;
  }

  const handleCreate = async (event) => {
    event.preventDefault();
    if (creating) return;
    const folderSnapshot = folderPath;
    mutationAbortRef.current?.abort();
    const controller = new AbortController();
    mutationAbortRef.current = controller;
    setCreating(true);
    setCopied(false);
    try {
      const res = await csrfFetch(SHARES_API, {
        method: 'POST',
        body: JSON.stringify({
          path: folderSnapshot,
          ttlHours,
          label: label.trim() || undefined,
          allowDownload,
        }),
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
      if (mutationAbortRef.current === controller) {
        mutationAbortRef.current = null;
      }
      if (isMountedRef.current) {
        setCreating(false);
      }
    }
  };

  const handleCopy = async () => {
    if (!createdUrl) return;
    try {
      await copyText(createdUrl);
      if (!isMountedRef.current || !openRef.current) return;
      setCopied(true);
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
    mutationAbortRef.current?.abort();
    const controller = new AbortController();
    mutationAbortRef.current = controller;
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
        setCopied(false);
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
      if (mutationAbortRef.current === controller) {
        mutationAbortRef.current = null;
      }
      if (isMountedRef.current) {
        setRevokingId('');
      }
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
              {t('shareModal.title')}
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

        <form className={styles.form} onSubmit={handleCreate}>
          <div className={styles.field}>
            <span className={styles.label}>{t('shareModal.ttlLabel')}</span>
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

          <label className={styles.field}>
            <span className={styles.label}>{t('shareModal.labelField')}</span>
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

          <button
            type="submit"
            className={styles.createBtn}
            disabled={creating}
          >
            <Link2 className={styles.iconXs} aria-hidden="true" />
            <span>
              {creating ? t('common.creating') : t('shareModal.createButton')}
            </span>
          </button>
        </form>

        {createdUrl && (
          <div className={styles.createdBox}>
            <div className={styles.createdHeader}>
              {t('shareModal.createdHeader')}
            </div>
            <div className={styles.createdRow}>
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
                onClick={handleCopy}
              >
                {copied ? (
                  <Check className={styles.iconXs} aria-hidden="true" />
                ) : (
                  <Copy className={styles.iconXs} aria-hidden="true" />
                )}
                <span>{copied ? t('common.done') : t('common.copy')}</span>
              </button>
            </div>
            <p className={styles.createdNote}>{t('shareModal.createdNote')}</p>
          </div>
        )}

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
            <p className={styles.emptyList}>{t('shareModal.emptyLinks')}</p>
          ) : (
            <ul className={styles.list}>
              {shares.map((item) => (
                <li key={item.id} className={styles.listItem}>
                  <div className={styles.itemInfo}>
                    <div className={styles.itemLabel}>
                      {item.label || t('shareModal.defaultLinkLabel')}
                    </div>
                    <div className={styles.itemMeta}>
                      <span>
                        {t('shareModal.untilDate', {
                          date: formatDateTime(item.expiresAt, lang),
                        })}
                      </span>
                      <span>·</span>
                      <span>
                        {item.allowDownload
                          ? t('shareModal.hdAllowed')
                          : t('shareModal.viewOnly')}
                      </span>
                      <span>·</span>
                      <span>
                        {t('shareModal.viewsCount', {
                          count: formatNumber(item.viewsCount, lang),
                        })}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className={styles.revokeBtn}
                    onClick={() => handleRevoke(item.id)}
                    disabled={revokingId === item.id}
                    title={t('shareModal.revokeTitle')}
                  >
                    <Trash2 className={styles.iconXs} aria-hidden="true" />
                    <span>
                      {revokingId === item.id
                        ? t('shareModal.revoking')
                        : t('shareModal.revoke')}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
