import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Bell } from 'lucide-react';
import styles from './Admin.module.css';
import AdminNav from './AdminNav';
import AccountMenu from '@/components/AccountMenu/AccountMenu';
import { invalidateSessionCache } from '@/hooks/useCheckSession';
import { useTitle } from '@/hooks/useTitle';
import { useCsrfFetch } from '@/hooks/useCsrfFetch';
import { formatNumber, useI18n } from '@/i18n';
import { parseApiResponse } from '@/utils/apiResponse';
import { invalidateAllGalleryCaches } from '@/utils/galleryCache';
import { sanitizeDisplayText } from '@/utils/imageFormats';
import { notify, notifyError } from '@/utils/notifications';
import { clearAllOfflineCaches } from '@/utils/offlinePreviewCache';
import { formatDateTime, formatRelative } from '@/utils/formatTime';

const METHOD_KEYS = {
  google: 'common.providerGoogle',
  telegram: 'common.providerTelegram',
  yandex: 'common.providerYandex',
};

const DEVICE_PLATFORM_KEYS = {
  desktop: 'admin.deviceDesktop',
  ios: 'admin.deviceIos',
  android: 'admin.deviceAndroid',
};

function formatPushPlatforms(platforms, t) {
  if (!Array.isArray(platforms)) return '';
  return platforms
    .filter(Boolean)
    .map((raw) => {
      const key = DEVICE_PLATFORM_KEYS[String(raw).trim().toLowerCase()];
      return key ? t(key) : raw;
    })
    .join(', ');
}

function Tile({ value, label }) {
  return (
    <div className={styles.tile}>
      <div className={styles.tileValue}>{value}</div>
      <div className={styles.tileLabel}>{label}</div>
    </div>
  );
}

export default function StatsPage() {
  const { lang, t, tp } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;

  useTitle(t('admin.statsTitle'));
  const nav = useNavigate();
  const csrfFetch = useCsrfFetch();
  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [confirmRevokeId, setConfirmRevokeId] = useState(null);
  const [revoking, setRevoking] = useState(null);
  const abortRef = useRef(null);
  const requestIdRef = useRef(0);
  const mountedRef = useRef(true);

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

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setLoadError(false);
    try {
      const res = await fetch('/api/admin/stats', {
        credentials: 'include',
        signal: controller.signal,
      });
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        requestId !== requestIdRef.current
      ) {
        return;
      }
      if (handleAuthStatus(res.status)) {
        return;
      }
      const { data } = await parseApiResponse(
        res,
        tRef.current('admin.loadStatsError'),
      );
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        requestId !== requestIdRef.current
      ) {
        return;
      }
      setStats(data);
    } catch (e) {
      if (
        e?.name === 'AbortError' ||
        controller.signal.aborted ||
        !mountedRef.current ||
        requestId !== requestIdRef.current
      ) {
        return;
      }
      setLoadError(true);
      notifyError(e, tRef.current('admin.loadStatsError'));
    } finally {
      if (mountedRef.current && requestId === requestIdRef.current) {
        setLoading(false);
      }
    }
  }, [handleAuthStatus]);

  useEffect(() => {
    void load();
  }, [load]);

  const revokeSessions = async (user) => {
    if (revoking !== null) return;
    setRevoking(user.id);
    try {
      const res = await csrfFetch(
        `/api/admin/users/${user.id}/revoke-sessions`,
        { method: 'POST' },
      );
      const { status } = await parseApiResponse(
        res,
        tRef.current('admin.revokeError'),
      );
      if (!mountedRef.current) return;
      setConfirmRevokeId(null);
      notify({
        status,
        title: tRef.current('admin.revokedTitle'),
        message: tRef.current('admin.revokedMessage'),
      });
      await load();
    } catch (e) {
      if (!mountedRef.current) return;
      notifyError(e, tRef.current('admin.revokeError'));
    } finally {
      if (mountedRef.current) {
        setRevoking(null);
      }
    }
  };

  const totals = stats?.totals;
  const users = stats?.users || [];
  const active = users.filter((u) => u.isActive);
  const inactive = users.filter((u) => !u.isActive);

  const renderUser = (user) => {
    const pushDevices = Number(user.pushDevices) || 0;
    const pushPlatformsText = formatPushPlatforms(user.pushPlatforms, t);
    const pushUpdatedRel =
      pushDevices > 0 && user.lastPushAt
        ? formatRelative(user.lastPushAt, lang)
        : '';
    const pushUpdatedTitle =
      pushDevices > 0 && user.lastPushAt
        ? formatDateTime(user.lastPushAt, lang)
        : undefined;
    const loginMethodLabel = user.lastLoginMethod
      ? METHOD_KEYS[user.lastLoginMethod]
        ? t(METHOD_KEYS[user.lastLoginMethod])
        : user.lastLoginMethod
      : '';

    const safeLastLoginIp = user.lastLoginIp
      ? sanitizeDisplayText(user.lastLoginIp, 80)
      : '';
    const safeLastLoginDevice = user.lastLoginDevice
      ? sanitizeDisplayText(user.lastLoginDevice, 120)
      : '';
    const safeEmails = Array.isArray(user.email)
      ? user.email.map((addr) => sanitizeDisplayText(addr, 120)).filter(Boolean)
      : [];

    return (
      <div
        key={user.id}
        className={`${styles.card} ${user.isActive ? '' : styles.cardInactive}`}
      >
        <div className={styles.cardHead}>
          <span className={styles.cardName}>{user.username}</span>
          <div className={styles.badges}>
            {user.online && (
              <span className={`${styles.badge} ${styles.badgeOk}`}>
                {t('admin.badgeOnline')}
              </span>
            )}
            {user.role === 'admin' && (
              <span className={`${styles.badge} ${styles.badgeAccent}`}>
                {t('roles.admin')}
              </span>
            )}
            {user.role === 'editor' && (
              <span className={`${styles.badge} ${styles.badgeEditor}`}>
                {t('roles.editor')}
              </span>
            )}
            {!user.isActive && (
              <span className={`${styles.badge} ${styles.badgeFail}`}>
                {t('admin.badgeDisabled')}
              </span>
            )}
          </div>
        </div>

        <div className={styles.kv}>
          <span className={styles.kvKey}>{t('admin.statLastLogin')}</span>
          <span
            className={styles.kvValue}
            title={formatDateTime(user.lastLoginAt, lang)}
          >
            {formatRelative(user.lastLoginAt, lang)}
            {loginMethodLabel ? ` · ${loginMethodLabel}` : ''}
          </span>
          {safeLastLoginIp && (
            <>
              <span className={styles.kvKey}>{t('admin.statFrom')}</span>
              <span className={styles.kvValue}>
                {safeLastLoginIp}
                {safeLastLoginDevice ? ` · ${safeLastLoginDevice}` : ''}
              </span>
            </>
          )}
          <span className={styles.kvKey}>{t('admin.statLastSeen')}</span>
          <span
            className={styles.kvValue}
            title={formatDateTime(user.lastSeenAt, lang)}
          >
            {formatRelative(user.lastSeenAt, lang)}
          </span>
          <span className={styles.kvKey}>{t('admin.notificationsLabel')}</span>
          <span
            className={`${styles.kvValue} ${pushDevices > 0 ? styles.kvValueOk : styles.kvValueMuted}`}
            title={pushUpdatedTitle}
          >
            {pushDevices > 0 ? (
              <>
                <Bell className={styles.kvIcon} aria-hidden="true" />
                <span>
                  {t('admin.notificationsEnabled')} ({pushDevices}
                  {pushPlatformsText ? ` · ${pushPlatformsText}` : ''}
                  {pushUpdatedRel && pushUpdatedRel !== '—'
                    ? ` · ${t('admin.pushUpdatedRelative', { time: pushUpdatedRel })}`
                    : ''}
                  )
                </span>
              </>
            ) : (
              t('admin.notificationsOff')
            )}
          </span>
          <span className={styles.kvKey}>{t('admin.statLogins')}</span>
          <span className={styles.kvValue}>
            {formatNumber(user.logins, lang)}
          </span>
          <span className={styles.kvKey}>{t('admin.statUploaded')}</span>
          <span className={styles.kvValue}>
            {formatNumber(user.uploaded, lang)}
          </span>
          <span className={styles.kvKey}>{t('admin.statFolders')}</span>
          <span className={styles.kvValue}>
            {t('admin.statFoldersValue', {
              views: tp('admin.statViews', Number(user.folderViews) || 0, {
                count: formatNumber(user.folderViews, lang),
              }),
              unique: formatNumber(user.foldersSeen, lang),
            })}
          </span>
          <span className={styles.kvKey}>{t('admin.statActiveSessions')}</span>
          <span className={styles.kvValue}>
            {formatNumber(user.activeSessions, lang)}
          </span>
          <span className={styles.kvKey}>{t('admin.statEmail')}</span>
          <span className={styles.kvValue}>{safeEmails.join(', ') || '—'}</span>
          <span className={styles.kvKey}>{t('admin.statCreatedAt')}</span>
          <span className={styles.kvValue}>
            {formatDateTime(user.createdAt, lang)}
          </span>
        </div>

        {user.activeSessions > 0 && (
          <div className={styles.actions}>
            {confirmRevokeId === user.id ? (
              <div className={styles.inlineConfirm} role="group">
                <span className={styles.inlineConfirmText}>
                  {t('admin.confirmRevokePrompt', { username: user.username })}
                </span>
                <div className={styles.inlineConfirmBtns}>
                  <button
                    type="button"
                    className={`${styles.button} ${styles.buttonSm}`}
                    onClick={() => setConfirmRevokeId(null)}
                    disabled={revoking === user.id}
                  >
                    {t('common.cancel')}
                  </button>
                  <button
                    type="button"
                    className={`${styles.button} ${styles.buttonDanger} ${styles.buttonSm}`}
                    disabled={revoking === user.id}
                    onClick={() => revokeSessions(user)}
                  >
                    {revoking === user.id
                      ? t('admin.revoking')
                      : t('admin.confirmRevokeAction')}
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                className={`${styles.button} ${styles.buttonDanger}`}
                disabled={revoking !== null}
                onClick={() => setConfirmRevokeId(user.id)}
              >
                {t('admin.revokeAllDevices')}
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <main className={styles.page}>
      <AdminNav />
      <div className={styles.cardHead}>
        <h1 className={styles.title}>{t('admin.statsTitle')}</h1>
        <button
          type="button"
          className={styles.button}
          onClick={load}
          disabled={loading}
        >
          {loading ? t('common.refreshing') : t('common.refresh')}
        </button>
      </div>

      {totals && (
        <div className={styles.tiles}>
          <Tile
            value={formatNumber(totals.activeUsers, lang)}
            label={t('admin.tileActiveUsers')}
          />
          <Tile
            value={formatNumber(totals.onlineUsers, lang)}
            label={t('admin.tileOnlineUsers')}
          />
          <Tile
            value={formatNumber(totals.pushUsers ?? 0, lang)}
            label={t('admin.tilePushEnabled')}
          />
          <Tile
            value={formatNumber(totals.media, lang)}
            label={t('admin.tileMedia')}
          />
          <Tile
            value={formatNumber(totals.folders, lang)}
            label={t('admin.tileFolders')}
          />
          <Tile
            value={formatNumber(totals.logins7d, lang)}
            label={t('admin.tileLogins7d')}
          />
          <Tile
            value={formatNumber(totals.failedLogins7d, lang)}
            label={t('admin.tileFailedLogins7d')}
          />
          <Tile
            value={formatNumber(totals.uploads30d, lang)}
            label={t('admin.tileUploads30d')}
          />
        </div>
      )}

      {!stats && loading && (
        <p className={styles.empty} role="status" aria-live="polite">
          {t('common.loading')}
        </p>
      )}

      {!stats && !loading && loadError && (
        <div className={styles.empty} role="alert" aria-live="polite">
          <p>{t('admin.loadStatsError')}</p>
          <button
            type="button"
            className={styles.button}
            onClick={() => void load()}
            style={{ marginTop: 10 }}
          >
            {t('common.retry')}
          </button>
        </div>
      )}

      {stats && !loading && active.length === 0 && inactive.length === 0 && (
        <p className={styles.empty} role="status" aria-live="polite">
          {t('common.empty')}
        </p>
      )}

      {active.length > 0 && (
        <section>
          <h2 className={styles.sectionTitle}>{t('admin.sectionActive')}</h2>
          <div className={styles.cards}>{active.map(renderUser)}</div>
        </section>
      )}

      {inactive.length > 0 && (
        <section className={styles.section}>
          <h2 className={styles.sectionTitle}>{t('admin.sectionInactive')}</h2>
          <div className={styles.cards}>{inactive.map(renderUser)}</div>
        </section>
      )}

      <footer className={styles.adminFooter}>
        <span className={styles.adminFooterHint}>
          {t('account.currentAccount')}
        </span>
        <AccountMenu placement="up" showName />
      </footer>
    </main>
  );
}
