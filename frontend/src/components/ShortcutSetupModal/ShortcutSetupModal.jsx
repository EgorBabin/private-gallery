import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  ChevronDown,
  Copy,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  ListChecks,
  Share2,
  Smartphone,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useDialogA11y } from '@/components/useDialogA11y';
import { useCsrfFetch } from '@/hooks/useCsrfFetch';
import { useI18n } from '@/i18n';
import { parseApiResponse } from '@/utils/apiResponse';
import { formatDateTime } from '@/utils/formatTime';
import { notify, notifyError } from '@/utils/notifications';
import styles from './ShortcutSetupModal.module.css';

const UPLOAD_TOKENS_API = '/api/gallery/upload-tokens';

async function copyText(text) {
  if (
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function'
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fallback на execCommand (например, потеря user activation в iOS Safari)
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

function normalizeTokenRow(row, defaultLabel) {
  if (!row || typeof row !== 'object') return null;
  const id = String(row.id || '');
  if (!id) return null;
  return {
    id,
    label: String(row.label || '').trim() || defaultLabel,
    createdAt: row.createdAt ?? row.created_at ?? null,
    lastUsedAt: row.lastUsedAt ?? row.last_used_at ?? null,
    expiresAt: row.expiresAt ?? row.expires_at ?? null,
  };
}

export default function ShortcutSetupModal({ open, onClose }) {
  const { lang, t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;

  const csrfFetch = useCsrfFetch();
  const modalRef = useRef(null);
  const openRef = useRef(open);
  openRef.current = open;
  const loadAbortRef = useRef(null);
  const mutationAbortRef = useRef(null);
  const loadSeqRef = useRef(0);
  const copyTimerRef = useRef(null);
  const isMountedRef = useRef(true);

  const defaultTokenLabel = t('shortcuts.defaultTokenLabel');

  const [tokens, setTokens] = useState([]);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [revokingId, setRevokingId] = useState('');

  const [label, setLabel] = useState(defaultTokenLabel);
  const [createdToken, setCreatedToken] = useState('');
  const [createdTokenId, setCreatedTokenId] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [copiedKey, setCopiedKey] = useState('');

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
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const loadTokens = useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const seq = ++loadSeqRef.current;

    setLoading(true);
    try {
      const res = await fetch(UPLOAD_TOKENS_API, {
        credentials: 'include',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (
        !isMountedRef.current ||
        !openRef.current ||
        controller.signal.aborted ||
        seq !== loadSeqRef.current
      ) {
        return;
      }
      const { data } = await parseApiResponse(
        res,
        tRef.current('shortcuts.loadError'),
      );
      if (
        !isMountedRef.current ||
        !openRef.current ||
        controller.signal.aborted ||
        seq !== loadSeqRef.current
      ) {
        return;
      }
      const rawList = Array.isArray(data?.tokens)
        ? data.tokens
        : Array.isArray(data?.items)
          ? data.items
          : [];
      const fallbackLabel = tRef.current('shortcuts.defaultTokenLabel');
      setTokens(
        rawList
          .map((row) => normalizeTokenRow(row, fallbackLabel))
          .filter(Boolean),
      );
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) {
        return;
      }
      if (
        isMountedRef.current &&
        openRef.current &&
        seq === loadSeqRef.current
      ) {
        notifyError(err, tRef.current('shortcuts.loadError'));
      }
    } finally {
      if (loadAbortRef.current === controller) {
        loadAbortRef.current = null;
      }
      if (isMountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!open) {
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
      mutationAbortRef.current?.abort();
      mutationAbortRef.current = null;
      setCreatedToken('');
      setCreatedTokenId('');
      setShowToken(false);
      setCopiedKey('');
      setCreating(false);
      setRevokingId('');
      return undefined;
    }
    setLabel(tRef.current('shortcuts.defaultTokenLabel'));
    setCreatedToken('');
    setCreatedTokenId('');
    setShowToken(false);
    setCopiedKey('');
    void loadTokens();

    return () => {
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
    };
  }, [open, loadTokens]);

  if (!open || typeof document === 'undefined') {
    return null;
  }

  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const albumsUrl = `${origin}/api/mobile/albums`;
  const uploadUrl = `${origin}/api/mobile/upload`;
  const hasCreatedToken = Boolean(createdToken);
  const authHeaderValue = hasCreatedToken
    ? `Bearer ${createdToken}`
    : `Bearer ${t('shortcuts.tokenPlaceholder')}`;
  const authHeaderDisplay =
    hasCreatedToken && !showToken
      ? 'Bearer ••••••••••••••••••••••••'
      : authHeaderValue;

  const handleCopy = async (key, text, successMessage) => {
    try {
      await copyText(text);
      if (!isMountedRef.current || !openRef.current) return;
      setCopiedKey(key);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (isMountedRef.current) setCopiedKey('');
      }, 2200);
      notify({
        status: 'success',
        title: t('common.copied'),
        message: successMessage,
      });
    } catch {
      notify({
        status: 'warning',
        message: t('common.copyManualWarning'),
      });
    }
  };

  const handleCreateToken = async (event) => {
    event.preventDefault();
    if (creating) return;
    const cleanLabel = label.trim() || defaultTokenLabel;
    mutationAbortRef.current?.abort();
    const controller = new AbortController();
    mutationAbortRef.current = controller;
    setCreating(true);
    try {
      const res = await csrfFetch(UPLOAD_TOKENS_API, {
        method: 'POST',
        body: JSON.stringify({ label: cleanLabel }),
        signal: controller.signal,
      });
      const { data } = await parseApiResponse(res, t('shortcuts.createError'));
      if (
        !isMountedRef.current ||
        !openRef.current ||
        controller.signal.aborted
      ) {
        return;
      }
      const rawToken = typeof data?.token === 'string' ? data.token : '';
      const createdItem = normalizeTokenRow(
        data?.item || data?.uploadToken || data?.tokenInfo,
        defaultTokenLabel,
      );

      if (rawToken) {
        setCreatedToken(rawToken);
        setCreatedTokenId(createdItem?.id || '');
        setShowToken(false);
      }
      if (createdItem) {
        setTokens((prev) => [
          createdItem,
          ...prev.filter((item) => item.id !== createdItem.id),
        ]);
      } else {
        void loadTokens();
      }
      notify({
        status: 'success',
        title: t('shortcuts.tokenCreatedTitle'),
        message: t('shortcuts.tokenCreatedMessage'),
      });
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) return;
      if (isMountedRef.current && openRef.current) {
        notifyError(err, t('shortcuts.createError'));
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

  const handleRevoke = async (tokenId) => {
    if (!tokenId || revokingId) return;
    mutationAbortRef.current?.abort();
    const controller = new AbortController();
    mutationAbortRef.current = controller;
    setRevokingId(tokenId);
    try {
      const res = await csrfFetch(
        `${UPLOAD_TOKENS_API}/${encodeURIComponent(tokenId)}`,
        { method: 'DELETE', signal: controller.signal },
      );
      await parseApiResponse(res, t('shortcuts.revokeError'));
      if (
        !isMountedRef.current ||
        !openRef.current ||
        controller.signal.aborted
      ) {
        return;
      }
      setTokens((prev) => prev.filter((item) => item.id !== tokenId));
      if (tokenId === createdTokenId) {
        setCreatedToken('');
        setCreatedTokenId('');
        setShowToken(false);
      }
      notify({
        status: 'success',
        title: t('shortcuts.tokenRevokedTitle'),
        message: t('shortcuts.tokenRevokedMessage'),
      });
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) return;
      if (isMountedRef.current && openRef.current) {
        notifyError(err, t('shortcuts.revokeError'));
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
        aria-labelledby="shortcut-setup-title"
        tabIndex={-1}
      >
        <div className={styles.header}>
          <div className={styles.headerText}>
            <h2 id="shortcut-setup-title" className={styles.title}>
              <Smartphone className={styles.titleIcon} aria-hidden="true" />
              <span>{t('shortcuts.title')}</span>
            </h2>
            <p className={styles.subtitle}>{t('shortcuts.subtitle')}</p>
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

        <section
          className={styles.section}
          aria-label={t('shortcuts.tokenSectionAria')}
        >
          <div className={styles.sectionHeader}>
            <h3 className={styles.sectionTitle}>{t('shortcuts.step1Title')}</h3>
            <span className={styles.sectionMeta}>{tokens.length} / 5</span>
          </div>

          <form className={styles.createForm} onSubmit={handleCreateToken}>
            <input
              type="text"
              className={styles.input}
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder={defaultTokenLabel}
              maxLength={60}
              disabled={creating}
              aria-label={t('shortcuts.tokenLabelAria')}
            />
            <button
              type="submit"
              className={styles.createBtn}
              disabled={creating || tokens.length >= 5}
            >
              <KeyRound className={styles.iconXs} aria-hidden="true" />
              <span>
                {creating ? t('common.creating') : t('shortcuts.createToken')}
              </span>
            </button>
          </form>

          {hasCreatedToken && (
            <div className={styles.createdBox}>
              <div className={styles.createdHeader}>
                {t('shortcuts.createdHeader')}
              </div>
              <div className={styles.copyRow}>
                <input
                  type={showToken ? 'text' : 'password'}
                  readOnly
                  value={createdToken}
                  className={styles.monoInput}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  onFocus={(e) => {
                    if (showToken) e.target.select();
                  }}
                  aria-label={t('shortcuts.newTokenAria')}
                />
                <button
                  type="button"
                  className={styles.revealBtn}
                  onClick={() => setShowToken((prev) => !prev)}
                  aria-pressed={showToken}
                  aria-label={showToken ? t('common.hide') : t('common.open')}
                >
                  {showToken ? (
                    <EyeOff className={styles.iconXs} aria-hidden="true" />
                  ) : (
                    <Eye className={styles.iconXs} aria-hidden="true" />
                  )}
                </button>
                <button
                  type="button"
                  className={styles.copyBtn}
                  onClick={() =>
                    handleCopy(
                      'token',
                      createdToken,
                      t('shortcuts.tokenCopiedMessage'),
                    )
                  }
                >
                  {copiedKey === 'token' ? (
                    <Check className={styles.iconXs} aria-hidden="true" />
                  ) : (
                    <Copy className={styles.iconXs} aria-hidden="true" />
                  )}
                  <span>
                    {copiedKey === 'token'
                      ? t('common.copied')
                      : t('shortcuts.copyToken')}
                  </span>
                </button>
              </div>
              <p className={styles.createdNote}>{t('shortcuts.createdNote')}</p>
            </div>
          )}

          {loading ? (
            <p className={styles.emptyList}>{t('shortcuts.loadingTokens')}</p>
          ) : tokens.length === 0 ? (
            <p className={styles.emptyList}>{t('shortcuts.emptyTokens')}</p>
          ) : (
            <ul className={styles.tokenList}>
              {tokens.map((item) => (
                <li key={item.id} className={styles.tokenItem}>
                  <div className={styles.tokenInfo}>
                    <div className={styles.tokenLabel}>{item.label}</div>
                    <div className={styles.tokenMeta}>
                      <span>
                        {t('shortcuts.tokenCreatedAt', {
                          date: formatDateTime(item.createdAt, lang),
                        })}
                      </span>
                      <span>·</span>
                      <span>
                        {item.lastUsedAt
                          ? t('shortcuts.tokenLastUsed', {
                              date: formatDateTime(item.lastUsedAt, lang),
                            })
                          : t('shortcuts.tokenNeverUsed')}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className={styles.revokeBtn}
                    onClick={() => handleRevoke(item.id)}
                    disabled={revokingId === item.id}
                  >
                    <Trash2 className={styles.iconXs} aria-hidden="true" />
                    <span>
                      {revokingId === item.id
                        ? t('shortcuts.revoking')
                        : t('shortcuts.revoke')}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section
          className={styles.section}
          aria-label={t('shortcuts.endpointsSectionAria')}
        >
          <div className={styles.sectionHeader}>
            <h3 className={styles.sectionTitle}>{t('shortcuts.step2Title')}</h3>
          </div>

          <div className={styles.endpoints}>
            <div className={styles.endpointRow}>
              <span className={styles.endpointLabel}>
                {t('shortcuts.albumsUrlLabel')}
              </span>
              <div className={styles.copyRow}>
                <input
                  type="text"
                  readOnly
                  value={albumsUrl}
                  className={styles.monoInput}
                  autoComplete="off"
                  spellCheck={false}
                  onFocus={(e) => e.target.select()}
                  aria-label={t('shortcuts.albumsUrlAria')}
                />
                <button
                  type="button"
                  className={styles.copyBtn}
                  onClick={() =>
                    handleCopy(
                      'albums',
                      albumsUrl,
                      t('shortcuts.albumsUrlCopied'),
                    )
                  }
                >
                  {copiedKey === 'albums' ? (
                    <Check className={styles.iconXs} aria-hidden="true" />
                  ) : (
                    <Copy className={styles.iconXs} aria-hidden="true" />
                  )}
                  <span>
                    {copiedKey === 'albums'
                      ? t('common.done')
                      : t('common.copy')}
                  </span>
                </button>
              </div>
            </div>

            <div className={styles.endpointRow}>
              <span className={styles.endpointLabel}>
                {t('shortcuts.uploadUrlLabel')}
              </span>
              <div className={styles.copyRow}>
                <input
                  type="text"
                  readOnly
                  value={uploadUrl}
                  className={styles.monoInput}
                  autoComplete="off"
                  spellCheck={false}
                  onFocus={(e) => e.target.select()}
                  aria-label={t('shortcuts.uploadUrlAria')}
                />
                <button
                  type="button"
                  className={styles.copyBtn}
                  onClick={() =>
                    handleCopy(
                      'upload',
                      uploadUrl,
                      t('shortcuts.uploadUrlCopied'),
                    )
                  }
                >
                  {copiedKey === 'upload' ? (
                    <Check className={styles.iconXs} aria-hidden="true" />
                  ) : (
                    <Copy className={styles.iconXs} aria-hidden="true" />
                  )}
                  <span>
                    {copiedKey === 'upload'
                      ? t('common.done')
                      : t('common.copy')}
                  </span>
                </button>
              </div>
            </div>

            <div className={styles.endpointRow}>
              <span className={styles.endpointLabel}>
                {t('shortcuts.authHeaderLabel')}
              </span>
              <div className={styles.copyRow}>
                <input
                  type="text"
                  readOnly
                  value={authHeaderDisplay}
                  className={styles.monoInput}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  onFocus={(e) => {
                    if (showToken) e.target.select();
                  }}
                  aria-label={t('shortcuts.authHeaderAria')}
                />
                <button
                  type="button"
                  className={styles.copyBtn}
                  disabled={!hasCreatedToken}
                  onClick={() =>
                    handleCopy(
                      'header',
                      authHeaderValue,
                      t('shortcuts.authHeaderCopied'),
                    )
                  }
                >
                  {copiedKey === 'header' ? (
                    <Check className={styles.iconXs} aria-hidden="true" />
                  ) : (
                    <Copy className={styles.iconXs} aria-hidden="true" />
                  )}
                  <span>
                    {copiedKey === 'header'
                      ? t('common.done')
                      : t('common.copy')}
                  </span>
                </button>
              </div>
            </div>
          </div>
        </section>

        <section
          className={styles.section}
          aria-label={t('shortcuts.guideSectionAria')}
        >
          <div className={styles.sectionHeader}>
            <h3 className={styles.sectionTitle}>{t('shortcuts.step3Title')}</h3>
          </div>

          <div
            className={styles.diagram}
            role="list"
            aria-label={t('shortcuts.diagramAria')}
          >
            <div className={styles.diagramCard} role="listitem">
              <span
                className={`${styles.diagramIcon} ${styles.diagramIconShare}`}
                aria-hidden="true"
              >
                <Share2 className={styles.iconXs} />
              </span>
              <div className={styles.diagramBody}>
                <div className={styles.diagramTitle}>
                  {t('shortcuts.diagramStep1Title')}
                </div>
                <div className={styles.diagramMeta}>
                  {t('shortcuts.diagramStep1Meta')}
                </div>
              </div>
              <span className={styles.diagramBadge} aria-hidden="true">
                1
              </span>
            </div>

            <div className={styles.diagramConnector} aria-hidden="true">
              <ChevronDown className={styles.diagramArrow} />
            </div>

            <div className={styles.diagramCard} role="listitem">
              <span
                className={`${styles.diagramIcon} ${styles.diagramIconGet}`}
                aria-hidden="true"
              >
                <Globe className={styles.iconXs} />
              </span>
              <div className={styles.diagramBody}>
                <div className={styles.diagramTitle}>
                  {t('shortcuts.diagramStep2Title')}
                </div>
                <div className={styles.diagramMeta}>
                  {t('shortcuts.diagramStep2Meta')}
                </div>
              </div>
              <span className={styles.diagramBadge} aria-hidden="true">
                2
              </span>
            </div>

            <div className={styles.diagramConnector} aria-hidden="true">
              <ChevronDown className={styles.diagramArrow} />
            </div>

            <div className={styles.diagramCard} role="listitem">
              <span
                className={`${styles.diagramIcon} ${styles.diagramIconList}`}
                aria-hidden="true"
              >
                <ListChecks className={styles.iconXs} />
              </span>
              <div className={styles.diagramBody}>
                <div className={styles.diagramTitle}>
                  {t('shortcuts.diagramStep3Title')}
                </div>
                <div className={styles.diagramMeta}>
                  {t('shortcuts.diagramStep3Meta')}
                </div>
              </div>
              <span className={styles.diagramBadge} aria-hidden="true">
                3
              </span>
            </div>

            <div className={styles.diagramConnector} aria-hidden="true">
              <ChevronDown className={styles.diagramArrow} />
            </div>

            <div className={styles.diagramCard} role="listitem">
              <span
                className={`${styles.diagramIcon} ${styles.diagramIconPost}`}
                aria-hidden="true"
              >
                <Upload className={styles.iconXs} />
              </span>
              <div className={styles.diagramBody}>
                <div className={styles.diagramTitle}>
                  {t('shortcuts.diagramStep4Title')}
                </div>
                <div className={styles.diagramMeta}>
                  {t('shortcuts.diagramStep4Meta')}
                </div>
              </div>
              <span className={styles.diagramBadge} aria-hidden="true">
                4
              </span>
            </div>
          </div>

          <ol className={styles.steps}>
            <li className={styles.step}>
              <span className={styles.stepNum} aria-hidden="true">
                1
              </span>
              <p className={styles.stepText}>{t('shortcuts.guideStep1')}</p>
            </li>
            <li className={styles.step}>
              <span className={styles.stepNum} aria-hidden="true">
                2
              </span>
              <p className={styles.stepText}>{t('shortcuts.guideStep2')}</p>
            </li>
            <li className={styles.step}>
              <span className={styles.stepNum} aria-hidden="true">
                3
              </span>
              <p className={styles.stepText}>{t('shortcuts.guideStep3')}</p>
            </li>
            <li className={styles.step}>
              <span className={styles.stepNum} aria-hidden="true">
                4
              </span>
              <p className={styles.stepText}>{t('shortcuts.guideStep4')}</p>
            </li>
          </ol>
        </section>
      </div>
    </div>,
    document.body,
  );
}
