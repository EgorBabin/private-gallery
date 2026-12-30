import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  Activity,
  BarChart3,
  Bell,
  CalendarHeart,
  ChevronDown,
  Download,
  FolderCog,
  HardDrive,
  LayoutGrid,
  LogOut,
  Map as MapIcon,
  Pencil,
  ScrollText,
  Shield,
  Shuffle,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  Users,
  X,
} from 'lucide-react';
import PushConsentModal from '@/components/PushConsentModal/PushConsentModal';
import ShortcutSetupModal from '@/components/ShortcutSetupModal/ShortcutSetupModal';
import { useDialogA11y } from '@/components/useDialogA11y';
import { useUpload } from '@/context/UploadContext';
import {
  invalidateSessionCache,
  useCheckSession,
} from '@/hooks/useCheckSession';
import { useCsrfFetch } from '@/hooks/useCsrfFetch';
import { useInstallPrompt } from '@/hooks/useInstallPrompt';
import { confirmLeave } from '@/hooks/useUnsavedGuard';
import { useVibration } from '@/hooks/useVibration';
import { useI18n } from '@/i18n';
import { invalidateCsrfToken } from '@/utils/csrfToken';
import { invalidateAllGalleryCaches } from '@/utils/galleryCache';
import {
  GALLERY_SCALES,
  GALLERY_SCALE_STORAGE_KEY,
  useGalleryScale,
} from '@/utils/galleryScale';
import { notify, notifyError } from '@/utils/notifications';
import {
  PENDING_CACHE_WIPE_KEY,
  clearAllOfflineCaches,
  clearOfflinePreviewCache,
  getOfflineCacheStats,
  isOfflinePreviewCacheEnabled,
  setOfflinePreviewCacheEnabled,
  subscribeOfflineCacheStatus,
} from '@/utils/offlinePreviewCache';
import {
  areAllPushCategoriesMuted,
  getPushState,
  normalizePushPreferences,
  sendTestPush,
  subscribeToPush,
  unsubscribeFromPush,
  updatePushPreferences,
} from '@/utils/pushNotifications';
import { useOnThisDayEnabled } from '../../utils/memoriesPrefs';
import styles from './AccountMenu.module.css';

const RandomMemoryModal = lazy(
  () => import('@/components/Memories/RandomMemoryModal'),
);

const ALBUM_VIEW_RE = /^\/(\d{1,4}\/[A-Za-z]+)\/?$/;

const ADMIN_MENU_LINKS = [
  { to: '/admin', labelKey: 'admin.tabUsers', icon: Users },
  { to: '/admin/control', labelKey: 'adminControl.navLabel', icon: Shield },
  { to: '/admin/stats', labelKey: 'admin.tabStats', icon: Activity },
  { to: '/admin/logs', labelKey: 'admin.tabLogs', icon: ScrollText },
];

const ROLE_META = {
  admin: { labelKey: 'roles.admin', tone: 'admin' },
  editor: { labelKey: 'roles.editor', tone: 'editor' },
  user: { labelKey: 'roles.user', tone: 'user' },
};

function getInitial(username) {
  const trimmed = String(username || '').trim();
  if (!trimmed) return '?';
  return trimmed.charAt(0).toUpperCase();
}

function formatCacheSubtitle(stats, enabled, t, tp) {
  const count = Math.max(0, Math.floor(Number(stats?.count) || 0));
  const approxBytes = Math.max(
    0,
    Number(stats?.approxBytes ?? stats?.bytes ?? 0) || 0,
  );
  if (count === 0) {
    return enabled
      ? t('account.offlineCacheEmpty')
      : t('account.offlineCacheOff');
  }
  const mb = approxBytes / (1024 * 1024);
  const sizeText =
    mb < 0.1
      ? t('account.offlineCacheSmall')
      : `~${mb.toFixed(1)} ${t('common.unitMB')}`;
  return tp('account.offlineCacheStats', count, { size: sizeText });
}

const PRESERVED_LOGOUT_STORAGE_KEYS = new Set([
  'pg_offline_previews_enabled',
  'pg_install_dismissed',
  'pg_ui_lang',
  'pg_memories_on_this_day',
  GALLERY_SCALE_STORAGE_KEY,
  PENDING_CACHE_WIPE_KEY,
]);

function clearPrivateLocalStorage() {
  try {
    const keysToRemove = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (typeof key === 'string' && !PRESERVED_LOGOUT_STORAGE_KEYS.has(key)) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      localStorage.removeItem(key);
    }
    return true;
  } catch {
    return false;
  }
}

async function runLocalLogoutCleanup({ broadcast }) {
  invalidateCsrfToken();
  invalidateAllGalleryCaches();
  let cacheResult = { ok: false, errors: ['cleanup_failed'] };
  try {
    const res = await clearAllOfflineCaches({ broadcast });
    cacheResult =
      res && typeof res === 'object'
        ? {
            ok: Boolean(res.ok),
            errors: Array.isArray(res.errors) ? res.errors : [],
          }
        : { ok: false, errors: ['cleanup_failed'] };
  } catch {
    cacheResult = { ok: false, errors: ['cleanup_failed'] };
  }

  const localStorageOk = clearPrivateLocalStorage();
  let sessionStorageOk = true;
  try {
    sessionStorage.clear();
  } catch {
    sessionStorageOk = false;
  }

  const ok = Boolean(cacheResult.ok && localStorageOk && sessionStorageOk);
  if (!ok) {
    try {
      localStorage.setItem(PENDING_CACHE_WIPE_KEY, '1');
    } catch {
      // хранилище недоступно
    }
  }
  return { ok };
}

function finalizeSignedOutNavigation() {
  try {
    window.dispatchEvent(new Event('gallery:logout'));
  } catch {
    // ignore
  }
  invalidateSessionCache();
  window.location.replace('/login');
}

async function getCurrentPushEndpoint() {
  try {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      return null;
    }
    const reg =
      (await navigator.serviceWorker.getRegistration('/')) ||
      (await navigator.serviceWorker.getRegistration());
    const sub = await reg?.pushManager?.getSubscription();
    return typeof sub?.endpoint === 'string' && sub.endpoint.trim()
      ? sub.endpoint.trim()
      : null;
  } catch {
    return null;
  }
}

async function performLogout({ csrfFetch, cancelUpload }) {
  try {
    cancelUpload?.();
  } catch {
    // ignore
  }

  const pushEndpoint = await getCurrentPushEndpoint();

  try {
    await unsubscribeFromPush(csrfFetch, { silent: true });
  } catch {
    // ошибка отписки не должна мешать выходу
  }

  let serverLoggedOut = false;
  try {
    const res = await csrfFetch('/api/logout', {
      method: 'POST',
      body: JSON.stringify(pushEndpoint ? { pushEndpoint } : {}),
    });
    serverLoggedOut = Boolean(res?.ok || res?.status === 401);
  } catch {
    serverLoggedOut = false;
  }

  // Локальные приватные кэши очищаем в любом случае; оповещаем другие вкладки
  // только если сервер действительно завершил сессию.
  const cleanup = await runLocalLogoutCleanup({ broadcast: serverLoggedOut });

  if (serverLoggedOut && cleanup.ok) {
    finalizeSignedOutNavigation();
    return { ok: true, serverLoggedOut: true, cleanupOk: true };
  }

  if (serverLoggedOut) {
    invalidateSessionCache();
    return { ok: false, serverLoggedOut: true, cleanupOk: false };
  }

  return { ok: false, serverLoggedOut: false, cleanupOk: cleanup.ok };
}

function InstallGuideModal({ open, installPlatform, canEdit, onClose }) {
  const { t } = useI18n();
  const modalRef = useRef(null);

  useDialogA11y({
    open,
    containerRef: modalRef,
    onClose,
  });

  if (!open || typeof document === 'undefined') {
    return null;
  }

  let guideContent;
  if (installPlatform === 'ios') {
    guideContent = (
      <p className={styles.guideParagraph}>{t('account.iosInstallGuide')}</p>
    );
  } else if (installPlatform === 'firefox-android') {
    guideContent = (
      <>
        <p className={styles.guideLead}>{t('install.firefoxAndroidHint')}</p>
        <ol className={styles.guideSteps}>
          <li>{t('install.firefoxAndroidStep1')}</li>
          <li>{t('install.firefoxAndroidStep2')}</li>
        </ol>
        {canEdit && (
          <div className={styles.guideCallout}>
            <p className={styles.guideCalloutTitle}>
              {t('install.androidShareTitle')}
            </p>
            <p className={styles.guideParagraph}>
              {t('install.firefoxAndroidShareNote')}
            </p>
            <ul className={styles.guideBullets}>
              <li>{t('install.androidChromeTip')}</li>
              <li>{t('install.androidFirefoxShortcutsTip')}</li>
            </ul>
          </div>
        )}
      </>
    );
  } else if (installPlatform === 'firefox-desktop') {
    guideContent = (
      <p className={styles.guideParagraph}>{t('install.firefoxDesktopHint')}</p>
    );
  } else if (installPlatform === 'safari-mac') {
    guideContent = (
      <p className={styles.guideParagraph}>{t('install.safariMacHint')}</p>
    );
  } else {
    guideContent = (
      <p className={styles.guideParagraph}>{t('install.manualBrowserHint')}</p>
    );
  }

  return createPortal(
    <div
      className={styles.modalBackdrop}
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose?.();
        }
      }}
    >
      <div
        ref={modalRef}
        className={styles.modalCard}
        role="dialog"
        aria-modal="true"
        aria-labelledby="install-guide-title"
        tabIndex={-1}
      >
        <div className={styles.modalHeader}>
          <h2 id="install-guide-title" className={styles.modalTitle}>
            <Download className={styles.modalTitleIcon} aria-hidden="true" />
            <span>{t('install.manualGuideTitle')}</span>
          </h2>
          <button
            type="button"
            className={styles.modalCloseBtn}
            onClick={onClose}
            aria-label={t('common.close')}
          >
            <X className={styles.modalCloseIcon} aria-hidden="true" />
          </button>
        </div>

        <div className={styles.modalBody}>{guideContent}</div>

        <div className={styles.modalActions}>
          <button
            type="button"
            className={styles.modalPrimaryBtn}
            onClick={onClose}
          >
            {t('install.manualGuideClose')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export default function AccountMenu({
  placement = 'down',
  showName = false,
  recentUpdates = [],
  onSelectUpdate,
}) {
  const { t, tp } = useI18n();
  const { authenticated, user, remember, isAdmin, canEdit } = useCheckSession();
  const csrfFetch = useCsrfFetch();
  const { cancelUpload } = useUpload();
  const {
    isIos,
    isFirefoxAndroid,
    isFirefoxDesktop,
    isSafariMac,
    installPlatform,
    canPromptNative,
    canShowMenuItem,
    promptInstall,
  } = useInstallPrompt();
  const [galleryScale, setGalleryScale] = useGalleryScale();
  const [onThisDayEnabled, setOnThisDayEnabled] = useOnThisDayEnabled();
  const navigate = useNavigate();
  const location = useLocation();
  const vibrate = useVibration();

  const [open, setOpen] = useState(false);
  const [confirmingLogout, setConfirmingLogout] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutFailed, setLogoutFailed] = useState(false);
  const [logoutCleanupWarning, setLogoutCleanupWarning] = useState(false);
  const [retryingCleanup, setRetryingCleanup] = useState(false);
  const [shortcutModalOpen, setShortcutModalOpen] = useState(false);
  const [pushModalMode, setPushModalMode] = useState(null);
  const [installGuideOpen, setInstallGuideOpen] = useState(false);
  const [randomMemoryOpen, setRandomMemoryOpen] = useState(false);

  const [pushState, setPushState] = useState(() => ({
    loading: true,
    supported: true,
    serverEnabled: true,
    networkError: false,
    subscribed: false,
    permission: 'default',
    requiresIosInstall: false,
    preferences: normalizePushPreferences(),
  }));
  const [pushBusy, setPushBusy] = useState(false);
  const [savingPushPrefKey, setSavingPushPrefKey] = useState(null);
  const [testingPush, setTestingPush] = useState(false);

  const [offlineEnabled, setOfflineEnabled] = useState(() =>
    isOfflinePreviewCacheEnabled(),
  );
  const [cacheStats, setCacheStats] = useState({ count: 0, approxBytes: 0 });
  const [offlineBusy, setOfflineBusy] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);
  const [resolvedPlacement, setResolvedPlacement] = useState(placement);
  const [dropdownMaxHeight, setDropdownMaxHeight] = useState(null);
  const [dropdownShiftX, setDropdownShiftX] = useState(0);
  const [canScrollDown, setCanScrollDown] = useState(false);

  const rootRef = useRef(null);
  const triggerRef = useRef(null);
  const dropdownRef = useRef(null);
  const logoutConfirmRef = useRef(null);
  const isMountedRef = useRef(true);
  const savingPushPrefRef = useRef(false);
  const pushPrefSeqRef = useRef(0);
  const pushConfigSeqRef = useRef(0);
  const pushPrefVersionRef = useRef(0);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setOpen(false);
    setConfirmingLogout(false);
    setLogoutFailed(false);
    setInstallGuideOpen(false);
  }, [location.pathname]);

  const refreshPushState = useCallback(async () => {
    const configSeq = ++pushConfigSeqRef.current;
    const prefVersionAtStart = pushPrefVersionRef.current;
    try {
      const next = await getPushState();
      if (!isMountedRef.current || pushConfigSeqRef.current !== configSeq) {
        return;
      }
      const prefMutatedSinceStart =
        savingPushPrefRef.current ||
        pushPrefVersionRef.current !== prefVersionAtStart;
      setPushState((prev) => ({
        loading: false,
        supported: next?.supported !== false,
        serverEnabled: next?.enabled !== false && next?.serverEnabled !== false,
        networkError: Boolean(next?.networkError),
        subscribed: Boolean(next?.subscribed),
        permission: String(next?.permission || 'default'),
        requiresIosInstall: Boolean(next?.requiresIosInstall),
        preferences:
          !prefMutatedSinceStart && next?.preferences
            ? normalizePushPreferences(next.preferences)
            : prev.preferences,
      }));
    } catch {
      if (!isMountedRef.current || pushConfigSeqRef.current !== configSeq) {
        return;
      }
      setPushState((prev) => ({ ...prev, loading: false }));
    }
  }, []);

  const refreshOfflineState = useCallback(async () => {
    if (!isMountedRef.current) return;
    setOfflineEnabled(isOfflinePreviewCacheEnabled());
    try {
      const stats = await getOfflineCacheStats();
      if (!isMountedRef.current) return;
      setCacheStats({
        count: Math.max(0, Math.floor(Number(stats?.count) || 0)),
        approxBytes: Math.max(
          0,
          Number(stats?.approxBytes ?? stats?.bytes ?? 0) || 0,
        ),
      });
    } catch {
      // ignore
    }
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setResolvedPlacement(placement);
      setDropdownMaxHeight(null);
      setDropdownShiftX(0);
      return undefined;
    }

    const updatePosition = () => {
      const anchor = triggerRef.current || rootRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const viewportH =
        window.innerHeight || document.documentElement?.clientHeight || 0;
      const viewportW =
        window.innerWidth || document.documentElement?.clientWidth || 0;
      const gapAndMargin = 20;
      const spaceAbove = Math.max(0, Math.floor(rect.top - gapAndMargin));
      const spaceBelow = Math.max(
        0,
        Math.floor(viewportH - rect.bottom - gapAndMargin),
      );

      const nextPlacement =
        placement === 'up' && rect.top < 340 && spaceBelow > spaceAbove
          ? 'down'
          : placement;
      const available = nextPlacement === 'up' ? spaceAbove : spaceBelow;
      const viewportCap = Math.max(0, Math.floor(viewportH - 24));
      const clamped =
        viewportCap > 0
          ? available > 0
            ? Math.min(available, viewportCap)
            : viewportCap
          : null;

      // Прижимаем выпадающую панель так, чтобы она не выходила за левый край экрана
      const panelWidth = Math.min(296, Math.max(0, viewportW - 24));
      const projectedLeft = rect.right - panelWidth;
      const minLeft = 12;
      const shiftX =
        projectedLeft < minLeft ? Math.ceil(minLeft - projectedLeft) : 0;

      setResolvedPlacement(nextPlacement);
      setDropdownMaxHeight(clamped);
      setDropdownShiftX(shiftX);
    };

    updatePosition();
    window.addEventListener('resize', updatePosition, { passive: true });
    window.addEventListener('scroll', updatePosition, { passive: true });
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition);
    };
  }, [open, placement]);

  useEffect(() => {
    if (!open) return undefined;
    void refreshPushState();
    void refreshOfflineState();
    const unsubOffline = subscribeOfflineCacheStatus(() => {
      void refreshOfflineState();
    });

    const onPointerDown = (event) => {
      if (rootRef.current && !rootRef.current.contains(event.target)) {
        if (logoutCleanupWarning) {
          finalizeSignedOutNavigation();
          return;
        }
        setOpen(false);
        setConfirmingLogout(false);
        setLogoutFailed(false);
      }
    };
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        if (logoutCleanupWarning) {
          finalizeSignedOutNavigation();
          return;
        }
        setOpen(false);
        setConfirmingLogout(false);
        setLogoutFailed(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      unsubOffline?.();
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, logoutCleanupWarning, refreshPushState, refreshOfflineState]);

  const updateScrollCue = useCallback(() => {
    const el = dropdownRef.current;
    if (!el) {
      setCanScrollDown(false);
      return;
    }
    const moreBelow = el.scrollHeight - el.scrollTop - el.clientHeight > 6;
    setCanScrollDown((prev) => (prev === moreBelow ? prev : moreBelow));
  }, []);

  useEffect(() => {
    if (!open) {
      setCanScrollDown(false);
      return undefined;
    }
    const rafId = window.requestAnimationFrame(updateScrollCue);
    const el = dropdownRef.current;
    let observer = null;
    if (el && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(updateScrollCue);
      observer.observe(el);
    }
    window.addEventListener('resize', updateScrollCue, { passive: true });
    return () => {
      window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener('resize', updateScrollCue);
    };
  }, [
    open,
    dropdownMaxHeight,
    confirmingLogout,
    logoutCleanupWarning,
    pushState.subscribed,
    recentUpdates,
    updateScrollCue,
  ]);

  useEffect(() => {
    if (!open || (!confirmingLogout && !logoutCleanupWarning)) {
      return undefined;
    }
    const rafId = window.requestAnimationFrame(() => {
      logoutConfirmRef.current?.scrollIntoView?.({
        block: 'nearest',
        behavior: 'smooth',
      });
      updateScrollCue();
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [open, confirmingLogout, logoutCleanupWarning, updateScrollCue]);

  if (!authenticated || !user) {
    return null;
  }

  const roleKey = String(user.role || 'user').toLowerCase();
  const roleInfo = ROLE_META[roleKey] || ROLE_META.user;
  const username = user.username || t('account.defaultUser');
  const initial = getInitial(username);
  const currentAlbumMatch = ALBUM_VIEW_RE.exec(location.pathname || '');
  const currentAlbumPath = currentAlbumMatch ? currentAlbumMatch[1] : '';
  const normalizedPathname =
    String(location.pathname || '/').replace(/\/+$/, '') || '/';

  const visibleUpdates = (Array.isArray(recentUpdates) ? recentUpdates : [])
    .filter((u) => u && u.path && Number(u.newCount) > 0)
    .slice(0, 3);

  const pushDenied = pushState.permission === 'denied';
  const pushUnavailable =
    pushState.requiresIosInstall ||
    pushDenied ||
    !pushState.supported ||
    !pushState.serverEnabled ||
    pushState.networkError;
  const allPushCategoriesMuted = areAllPushCategoriesMuted(
    pushState.preferences,
    canEdit,
  );

  let pushSubtext = '';
  if (pushState.requiresIosInstall) {
    pushSubtext = t('account.pushRequiresIosInstall');
  } else if (pushDenied) {
    pushSubtext = t('account.pushDenied');
  } else if (pushState.permission === 'unsupported') {
    pushSubtext = t('account.pushUnsupported');
  } else if (pushState.networkError) {
    pushSubtext = t('errors.noServerConnection');
  } else if (!pushState.serverEnabled) {
    pushSubtext = t('account.pushServerDisabled');
  } else if (!pushState.supported) {
    pushSubtext = t('account.pushUnsupported');
  } else if (pushState.subscribed && allPushCategoriesMuted) {
    pushSubtext = t('push.allMutedHint');
  }

  const installAppSubtext = canPromptNative
    ? canEdit
      ? t('account.installAppEditorSub')
      : t('account.installAppGuestSub')
    : isIos
      ? t('account.installAppIosSub')
      : isFirefoxAndroid
        ? canEdit
          ? t('install.firefoxAndroidShareNote')
          : t('install.firefoxAndroidHint')
        : isFirefoxDesktop
          ? t('install.manualGuideTitle')
          : isSafariMac
            ? t('install.safariMacHint')
            : t('account.installAppGuestSub');

  const handleToggleMenu = () => {
    vibrate('click');
    if (open && logoutCleanupWarning) {
      finalizeSignedOutNavigation();
      return;
    }
    setOpen((prev) => {
      if (prev) {
        setConfirmingLogout(false);
        setLogoutFailed(false);
      }
      return !prev;
    });
  };

  const handleNavigate = (to) => {
    if (!confirmLeave()) return;
    vibrate('click');
    setOpen(false);
    setConfirmingLogout(false);
    setLogoutFailed(false);
    navigate(to);
  };

  const handleTogglePush = async () => {
    if (
      pushBusy ||
      testingPush ||
      savingPushPrefRef.current ||
      Boolean(savingPushPrefKey) ||
      pushState.loading ||
      pushUnavailable
    ) {
      return;
    }
    vibrate('click');
    if (!pushState.subscribed) {
      setOpen(false);
      setConfirmingLogout(false);
      setLogoutFailed(false);
      setPushModalMode('consent');
      return;
    }

    setPushBusy(true);
    try {
      const res = await unsubscribeFromPush(csrfFetch);
      if (res?.ok === false) {
        notify({
          status: 'warning',
          message: res.message || t('account.notificationsDisableError'),
        });
      } else {
        notify({
          status: 'info',
          title: t('account.notificationsOffTitle'),
          message: t('account.notificationsOffMessage'),
        });
      }
    } catch (err) {
      notifyError(err, t('account.notificationsUpdateError'));
    } finally {
      await refreshPushState();
      if (isMountedRef.current) {
        setPushBusy(false);
      }
    }
  };

  const handleOpenPushSettings = () => {
    if (
      pushBusy ||
      savingPushPrefRef.current ||
      Boolean(savingPushPrefKey) ||
      pushState.loading ||
      pushUnavailable
    ) {
      return;
    }
    vibrate('click');
    setOpen(false);
    setConfirmingLogout(false);
    setLogoutFailed(false);
    setPushModalMode('settings');
  };

  const handleConfirmPushConsent = (draftPreferences) => {
    if (pushBusy || savingPushPrefRef.current) return;
    vibrate('click');
    const normalizedDraft = draftPreferences
      ? normalizePushPreferences(draftPreferences)
      : undefined;
    pushPrefVersionRef.current += 1;
    setPushModalMode(null);
    setPushBusy(true);
    // Вызываем subscribeToPush синхронно в обработчике клика до любого await,
    // чтобы iOS Safari 16.4+ и Firefox сохранили user gesture для requestPermission().
    const subscribePromise = subscribeToPush(
      csrfFetch,
      normalizedDraft ? { preferences: normalizedDraft } : undefined,
    );
    void (async () => {
      try {
        const res = await subscribePromise;
        if (res?.ok === false) {
          if (res.reason !== 'dismissed') {
            notify({
              status: 'warning',
              message: res.message || t('account.notificationsEnableError'),
            });
          }
        } else {
          pushPrefVersionRef.current += 1;
          if (isMountedRef.current && res?.preferences) {
            setPushState((prev) => ({
              ...prev,
              subscribed: true,
              preferences: normalizePushPreferences(res.preferences),
            }));
          }
          notify({
            status: 'success',
            title: t('account.notificationsOnTitle'),
            message: canEdit
              ? t('account.notificationsOnEditorMessage')
              : t('account.notificationsOnMessage'),
          });
        }
      } catch (err) {
        notifyError(err, t('account.notificationsUpdateError'));
      } finally {
        await refreshPushState();
        if (isMountedRef.current) {
          setPushBusy(false);
        }
      }
    })();
  };

  const handleTogglePushPreference = async (key, nextVal) => {
    if (
      pushBusy ||
      savingPushPrefRef.current ||
      savingPushPrefKey ||
      typeof nextVal !== 'boolean'
    ) {
      return;
    }
    savingPushPrefRef.current = true;
    const reqSeq = ++pushPrefSeqRef.current;
    pushPrefVersionRef.current += 1;
    vibrate('click');
    const prevVal = Boolean(pushState.preferences?.[key]);
    setSavingPushPrefKey(key);
    setPushState((prev) => ({
      ...prev,
      preferences: normalizePushPreferences({
        ...prev.preferences,
        [key]: nextVal,
      }),
    }));
    try {
      const res = await updatePushPreferences(csrfFetch, { [key]: nextVal });
      if (!isMountedRef.current || pushPrefSeqRef.current !== reqSeq) return;
      pushPrefVersionRef.current += 1;
      if (res?.ok) {
        setPushState((prev) => ({
          ...prev,
          preferences: normalizePushPreferences(res.preferences),
        }));
      } else {
        setPushState((prev) => ({
          ...prev,
          preferences: normalizePushPreferences({
            ...prev.preferences,
            [key]: prevVal,
          }),
        }));
        notify({
          status: 'error',
          message: res?.error || t('push.prefSaveError'),
        });
      }
    } catch {
      if (!isMountedRef.current || pushPrefSeqRef.current !== reqSeq) return;
      pushPrefVersionRef.current += 1;
      setPushState((prev) => ({
        ...prev,
        preferences: normalizePushPreferences({
          ...prev.preferences,
          [key]: prevVal,
        }),
      }));
      notify({
        status: 'error',
        message: t('push.prefSaveError'),
      });
    } finally {
      if (pushPrefSeqRef.current === reqSeq) {
        savingPushPrefRef.current = false;
        if (isMountedRef.current) {
          setSavingPushPrefKey(null);
        }
      }
    }
  };

  const handleTestPush = async () => {
    if (
      testingPush ||
      pushBusy ||
      savingPushPrefRef.current ||
      Boolean(savingPushPrefKey) ||
      pushState.loading ||
      pushUnavailable
    ) {
      return;
    }
    vibrate('click');
    setTestingPush(true);
    try {
      const res = await sendTestPush(csrfFetch);
      if (res?.ok) {
        notify({
          status: 'success',
          title: t('account.testPushSentTitle'),
          message: t('account.testPushSentMessage'),
        });
      } else {
        const toastStatus =
          res?.reason === 'no_local_subscription' ||
          res?.status === 429 ||
          res?.status === 404 ||
          res?.status === 503
            ? 'warning'
            : 'error';
        notify({
          status: toastStatus,
          title: t('account.testPushErrorTitle'),
          message: res?.message || t('account.testPushFailed'),
        });
      }
      if (
        res?.reason === 'no_local_subscription' ||
        (res?.expired || 0) > 0 ||
        res?.status === 404
      ) {
        await refreshPushState();
      }
    } catch (err) {
      notifyError(err, t('account.testPushFailed'));
    } finally {
      if (isMountedRef.current) {
        setTestingPush(false);
      }
    }
  };

  const handleToggleOfflineCache = async () => {
    if (offlineBusy || !remember) return;
    vibrate('click');
    const next = !offlineEnabled;
    setOfflineBusy(true);
    try {
      await setOfflinePreviewCacheEnabled(next);
      await refreshOfflineState();
    } catch (err) {
      notifyError(err, t('account.offlineCacheToggleError'));
    } finally {
      if (isMountedRef.current) {
        setOfflineBusy(false);
      }
    }
  };

  const handleClearOfflineCache = async () => {
    if (clearingCache || cacheStats.count <= 0) return;
    vibrate('click');
    setClearingCache(true);
    try {
      await clearOfflinePreviewCache();
      await refreshOfflineState();
      notify({
        status: 'success',
        title: t('account.offlineCacheClearedTitle'),
        message: t('account.offlineCacheClearedMessage'),
      });
    } catch (err) {
      notifyError(err, t('account.offlineCacheClearError'));
    } finally {
      if (isMountedRef.current) {
        setClearingCache(false);
      }
    }
  };

  const handleInstallAction = async () => {
    vibrate('click');
    setOpen(false);
    setConfirmingLogout(false);
    setLogoutFailed(false);
    if (canPromptNative) {
      await promptInstall();
      return;
    }
    setInstallGuideOpen(true);
  };

  const handleConfirmLogout = async () => {
    if (loggingOut) return;
    if (!confirmLeave()) return;
    vibrate('click');
    setLoggingOut(true);
    setLogoutFailed(false);
    setLogoutCleanupWarning(false);
    const result = await performLogout({ csrfFetch, cancelUpload });
    if (!isMountedRef.current) return;
    if (result?.serverLoggedOut && !result?.cleanupOk) {
      setLoggingOut(false);
      setLogoutCleanupWarning(true);
      notify({
        status: 'warning',
        title: t('common.toastWarning'),
        message: t('account.logoutCleanupWarning'),
        duration: 10000,
      });
      return;
    }
    if (!result?.ok) {
      setLoggingOut(false);
      setLogoutFailed(true);
      notify({
        status: 'error',
        title: t('common.toastError'),
        message: t('errors.noServerConnection'),
      });
    }
  };

  const handleRetryCleanup = async () => {
    if (retryingCleanup) return;
    vibrate('click');
    setRetryingCleanup(true);
    const cleanup = await runLocalLogoutCleanup({ broadcast: true });
    if (cleanup.ok) {
      finalizeSignedOutNavigation();
      return;
    }
    if (isMountedRef.current) {
      setRetryingCleanup(false);
      notify({
        status: 'warning',
        title: t('common.toastWarning'),
        message: t('account.logoutCleanupWarning'),
        duration: 8000,
      });
    }
  };

  const badgeToneClass =
    roleInfo.tone === 'admin'
      ? styles.roleAdmin
      : roleInfo.tone === 'editor'
        ? styles.roleEditor
        : styles.roleUser;

  const dropdownStyle = {};
  if (dropdownMaxHeight) {
    dropdownStyle.maxHeight = `${dropdownMaxHeight}px`;
  }
  if (dropdownShiftX > 0) {
    dropdownStyle.right = `${-dropdownShiftX}px`;
  }

  return (
    <div ref={rootRef} className={styles.wrap}>
      <button
        ref={triggerRef}
        type="button"
        className={`${styles.trigger} ${showName ? styles.triggerExpanded : ''}`}
        onClick={handleToggleMenu}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t('account.triggerAria', { username })}
        title={username}
      >
        <span className={styles.avatar} aria-hidden="true">
          {initial}
        </span>
        {showName && <span className={styles.triggerName}>{username}</span>}
      </button>

      {open && (
        <div
          ref={dropdownRef}
          className={`${styles.dropdown} ${resolvedPlacement === 'up' ? styles.dropdownUp : styles.dropdownDown}`}
          style={
            Object.keys(dropdownStyle).length > 0 ? dropdownStyle : undefined
          }
          onScroll={updateScrollCue}
          role="dialog"
          aria-label={t('account.menuAria')}
        >
          <div className={styles.profile}>
            <div className={styles.profileName} title={username}>
              {username}
            </div>
            <span className={`${styles.roleBadge} ${badgeToneClass}`}>
              {t(roleInfo.labelKey)}
            </span>
          </div>

          {visibleUpdates.length > 0 && (
            <>
              <div className={styles.divider} role="separator" />
              <div className={styles.section}>
                <div className={styles.sectionLabel}>
                  <Sparkles className={styles.sectionIcon} aria-hidden="true" />
                  <span>{t('account.recentlyAdded')}</span>
                </div>
                <div className={styles.updatesList}>
                  {visibleUpdates.map((upd) => {
                    const cleanPath = String(upd.path || '').replace(
                      /^\/+/,
                      '',
                    );
                    return (
                      <button
                        key={upd.path}
                        type="button"
                        className={styles.updateItem}
                        onClick={() => {
                          onSelectUpdate?.(upd.path);
                          handleNavigate(`/${cleanPath}`);
                        }}
                      >
                        <span className={styles.updateTitle}>
                          {upd.title || upd.path}
                        </span>
                        <span className={styles.updatePill}>
                          {tp(
                            'account.newBadge',
                            Math.max(0, Math.floor(Number(upd.newCount) || 0)),
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </>
          )}

          <div className={styles.divider} role="separator" />
          <div className={styles.settingsGroup}>
            <div className={styles.toggleRow}>
              <div className={styles.toggleInfo}>
                <div className={styles.toggleHeader}>
                  <Bell className={styles.itemIcon} aria-hidden="true" />
                  <span className={styles.toggleLabel}>
                    {t('account.notificationsLabel')}
                  </span>
                </div>
                {pushSubtext && (
                  <span className={styles.toggleSubtext}>{pushSubtext}</span>
                )}
                {pushState.subscribed && !pushUnavailable && (
                  <div className={`${styles.cacheSubRow} ${styles.pushSubRow}`}>
                    <button
                      type="button"
                      className={styles.inlineClearBtn}
                      onClick={handleTestPush}
                      disabled={
                        testingPush ||
                        pushBusy ||
                        Boolean(savingPushPrefKey) ||
                        pushState.loading
                      }
                    >
                      {testingPush
                        ? t('account.testingPush')
                        : t('account.testPush')}
                    </button>
                    <button
                      type="button"
                      className={styles.inlineClearBtn}
                      onClick={handleOpenPushSettings}
                      disabled={
                        pushBusy ||
                        Boolean(savingPushPrefKey) ||
                        pushState.loading
                      }
                    >
                      <SlidersHorizontal
                        className={styles.inlineBtnIcon}
                        aria-hidden="true"
                      />
                      <span>{t('push.customizeBtn')}</span>
                    </button>
                  </div>
                )}
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={pushState.subscribed}
                aria-label={t('account.notificationsLabel')}
                className={`${styles.switch} ${pushState.subscribed ? styles.switchOn : ''}`}
                disabled={
                  pushBusy ||
                  testingPush ||
                  Boolean(savingPushPrefKey) ||
                  pushState.loading ||
                  pushUnavailable
                }
                onClick={handleTogglePush}
              >
                <span className={styles.switchThumb} aria-hidden="true" />
              </button>
            </div>

            {remember && (
              <div className={styles.toggleRow}>
                <div className={styles.toggleInfo}>
                  <div className={styles.toggleHeader}>
                    <HardDrive className={styles.itemIcon} aria-hidden="true" />
                    <span className={styles.toggleLabel}>
                      {t('account.offlineCacheLabel')}
                    </span>
                  </div>
                  <div className={styles.cacheSubRow}>
                    <span className={styles.toggleSubtext}>
                      {formatCacheSubtitle(cacheStats, offlineEnabled, t, tp)}
                    </span>
                    {cacheStats.count > 0 && (
                      <button
                        type="button"
                        className={styles.inlineClearBtn}
                        onClick={handleClearOfflineCache}
                        disabled={clearingCache || offlineBusy}
                      >
                        {clearingCache
                          ? t('common.clearing')
                          : t('common.clear')}
                      </button>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={offlineEnabled}
                  aria-label={t('account.offlineCacheLabel')}
                  className={`${styles.switch} ${offlineEnabled ? styles.switchOn : ''}`}
                  disabled={offlineBusy}
                  onClick={handleToggleOfflineCache}
                >
                  <span className={styles.switchThumb} aria-hidden="true" />
                </button>
              </div>
            )}

            <div className={styles.toggleRow}>
              <div className={styles.toggleInfo}>
                <div className={styles.toggleHeader}>
                  <CalendarHeart
                    className={styles.itemIcon}
                    aria-hidden="true"
                  />
                  <span className={styles.toggleLabel}>
                    {t('memories.onThisDayToggleLabel')}
                  </span>
                </div>
                <span className={styles.toggleSubtext}>
                  {t('memories.onThisDayToggleHint')}
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={onThisDayEnabled}
                aria-label={t('memories.onThisDayToggleLabel')}
                className={`${styles.switch} ${onThisDayEnabled ? styles.switchOn : ''}`}
                onClick={() => {
                  vibrate('click');
                  setOnThisDayEnabled(!onThisDayEnabled);
                }}
              >
                <span className={styles.switchThumb} aria-hidden="true" />
              </button>
            </div>

            <div className={styles.scaleRow}>
              <div className={styles.toggleHeader}>
                <LayoutGrid className={styles.itemIcon} aria-hidden="true" />
                <span className={styles.toggleLabel}>{t('scale.label')}</span>
              </div>
              <div
                className={styles.scaleControl}
                role="group"
                aria-label={t('scale.label')}
              >
                {GALLERY_SCALES.map((value) => (
                  <button
                    key={value}
                    type="button"
                    className={`${styles.scaleOption} ${galleryScale === value ? styles.scaleOptionActive : ''}`}
                    aria-pressed={galleryScale === value}
                    onClick={() => {
                      vibrate('click');
                      setGalleryScale(value);
                    }}
                  >
                    {t(`scale.${value}`)}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className={styles.divider} role="separator" />
          <div className={styles.menuGroup}>
            <button
              type="button"
              className={styles.menuItem}
              onClick={() => {
                vibrate('click');
                setOpen(false);
                setConfirmingLogout(false);
                setLogoutFailed(false);
                setRandomMemoryOpen(true);
              }}
            >
              <Shuffle className={styles.itemIcon} aria-hidden="true" />
              <span>{t('memories.randomAction')}</span>
            </button>
            <button
              type="button"
              className={styles.menuItem}
              onClick={() => handleNavigate('/map')}
            >
              <MapIcon className={styles.itemIcon} aria-hidden="true" />
              <span>{t('map.title')}</span>
            </button>
            <button
              type="button"
              className={styles.menuItem}
              onClick={() => handleNavigate('/stats')}
            >
              <BarChart3 className={styles.itemIcon} aria-hidden="true" />
              <span>{t('familyStats.navLabel')}</span>
            </button>
            {canEdit && currentAlbumPath && (
              <button
                type="button"
                className={styles.menuItem}
                onClick={() => handleNavigate(`/edit/${currentAlbumPath}`)}
              >
                <Pencil className={styles.itemIcon} aria-hidden="true" />
                <span>{t('nav.editCurrentAlbum')}</span>
              </button>
            )}
            {canEdit && (
              <button
                type="button"
                className={styles.menuItem}
                onClick={() => handleNavigate('/edit')}
              >
                <FolderCog className={styles.itemIcon} aria-hidden="true" />
                <span>{t('account.albumEditor')}</span>
              </button>
            )}
            {canEdit && (
              <button
                type="button"
                className={`${styles.menuItem} ${styles.menuItemWithSub}`}
                onClick={() => {
                  vibrate('click');
                  setOpen(false);
                  setConfirmingLogout(false);
                  setLogoutFailed(false);
                  setShortcutModalOpen(true);
                }}
              >
                <Smartphone
                  className={`${styles.itemIcon} ${styles.itemIconTop}`}
                  aria-hidden="true"
                />
                <span className={styles.menuItemText}>
                  <span className={styles.menuItemTitle}>
                    {t('shortcuts.menuLabel')}
                  </span>
                  <span className={styles.menuItemSub}>
                    {t('account.iphoneQuickUploadSub')}
                  </span>
                </span>
              </button>
            )}
            {canShowMenuItem && (
              <button
                type="button"
                className={`${styles.menuItem} ${styles.menuItemWithSub}`}
                onClick={handleInstallAction}
              >
                <Download
                  className={`${styles.itemIcon} ${styles.itemIconTop}`}
                  aria-hidden="true"
                />
                <span className={styles.menuItemText}>
                  <span className={styles.menuItemTitle}>
                    {t('account.installApp')}
                  </span>
                  <span className={styles.menuItemSub}>
                    {installAppSubtext}
                  </span>
                </span>
              </button>
            )}
          </div>

          {isAdmin && (
            <>
              <div className={styles.divider} role="separator" />
              <div className={styles.section}>
                <div className={styles.sectionLabel}>
                  <Shield className={styles.sectionIcon} aria-hidden="true" />
                  <span>{t('nav.adminSectionTitle')}</span>
                </div>
                <div className={styles.adminLinksGrid}>
                  {ADMIN_MENU_LINKS.map((item) => {
                    const Icon = item.icon;
                    const isActive =
                      normalizedPathname.toLowerCase() === item.to;
                    return (
                      <button
                        key={item.to}
                        type="button"
                        className={`${styles.adminLinkBtn} ${isActive ? styles.adminLinkActive : ''}`}
                        onClick={() => handleNavigate(item.to)}
                      >
                        <Icon className={styles.itemIcon} aria-hidden="true" />
                        <span>{t(item.labelKey)}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </>
          )}

          <div className={styles.divider} role="separator" />

          {logoutCleanupWarning ? (
            <div
              ref={logoutConfirmRef}
              className={styles.cleanupWarningBox}
              role="alert"
            >
              <div className={styles.cleanupWarningText}>
                {t('account.logoutCleanupWarning')}
              </div>
              <div className={styles.confirmActions}>
                <button
                  type="button"
                  className={styles.cancelBtn}
                  onClick={finalizeSignedOutNavigation}
                  disabled={retryingCleanup}
                >
                  {t('common.close')}
                </button>
                <button
                  type="button"
                  className={styles.retryCleanupBtn}
                  onClick={() => void handleRetryCleanup()}
                  disabled={retryingCleanup}
                >
                  {retryingCleanup
                    ? t('common.clearing')
                    : t('account.logoutCleanupRetry')}
                </button>
              </div>
            </div>
          ) : confirmingLogout ? (
            <div ref={logoutConfirmRef} className={styles.confirmBox}>
              <div className={styles.confirmTitle}>
                {logoutFailed
                  ? t('errors.noServerConnection')
                  : t('account.logoutConfirmTitle')}
              </div>
              <div className={styles.confirmActions}>
                <button
                  type="button"
                  className={styles.cancelBtn}
                  onClick={() => {
                    setConfirmingLogout(false);
                    setLogoutFailed(false);
                  }}
                  disabled={loggingOut}
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  className={styles.confirmLogoutBtn}
                  onClick={() => void handleConfirmLogout()}
                  disabled={loggingOut}
                >
                  {loggingOut
                    ? t('account.loggingOut')
                    : logoutFailed
                      ? t('common.retry')
                      : t('account.logout')}
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              className={`${styles.menuItem} ${styles.logoutItem}`}
              onClick={() => {
                setLogoutFailed(false);
                setConfirmingLogout(true);
              }}
            >
              <LogOut className={styles.itemIcon} aria-hidden="true" />
              <span>{t('account.logout')}</span>
            </button>
          )}

          <div
            className={`${styles.scrollCue} ${canScrollDown ? styles.scrollCueVisible : ''}`}
            aria-hidden="true"
          >
            <ChevronDown className={styles.scrollCueIcon} />
          </div>
        </div>
      )}

      <PushConsentModal
        open={pushModalMode !== null}
        mode={pushModalMode || 'consent'}
        canEdit={canEdit}
        preferences={pushState.preferences}
        busy={pushBusy}
        savingKey={savingPushPrefKey}
        onConfirm={handleConfirmPushConsent}
        onTogglePreference={handleTogglePushPreference}
        onClose={() => {
          if (pushBusy || savingPushPrefRef.current || savingPushPrefKey) {
            return;
          }
          setPushModalMode(null);
        }}
      />

      <InstallGuideModal
        open={installGuideOpen}
        installPlatform={installPlatform}
        canEdit={canEdit}
        onClose={() => setInstallGuideOpen(false)}
      />

      {canEdit && (
        <ShortcutSetupModal
          open={shortcutModalOpen}
          onClose={() => setShortcutModalOpen(false)}
        />
      )}

      {randomMemoryOpen && (
        <Suspense fallback={null}>
          <RandomMemoryModal
            open={randomMemoryOpen}
            onClose={() => setRandomMemoryOpen(false)}
          />
        </Suspense>
      )}
    </div>
  );
}
