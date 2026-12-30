import { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { Download, MoreVertical, Share, Share2, X } from 'lucide-react';
import { useCheckSession } from '@/hooks/useCheckSession';
import { useInstallPrompt } from '@/hooks/useInstallPrompt';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { useI18n } from '@/i18n';
import styles from './InstallBanner.module.css';

const ALBUM_VIEW_RE = /^\/\d{1,4}\/[A-Za-z]+\/?$/;
const EDIT_ALBUM_RE = /^\/edit\/\d{1,4}\/[A-Za-z]+\/?$/;

function classifyBannerRoute(pathname) {
  const normalized = (
    String(pathname || '/').replace(/\/+$/, '') || '/'
  ).toLowerCase();
  if (
    normalized === '/login' ||
    normalized === '/auth' ||
    normalized === '/404' ||
    normalized === '/map' ||
    normalized === '/share' ||
    normalized.startsWith('/share/') ||
    normalized === '/drop' ||
    normalized.startsWith('/drop/')
  ) {
    return {
      isGalleryRoute: false,
      isRoot: false,
      isAlbumView: false,
      isAdmin: false,
    };
  }
  const isRoot = normalized === '/';
  const isAlbumView = ALBUM_VIEW_RE.test(normalized);
  const isStats = normalized === '/stats';
  const isEdit = normalized === '/edit' || EDIT_ALBUM_RE.test(normalized);
  const isShareTarget = normalized === '/share-target';
  const isAdmin =
    normalized === '/admin' ||
    normalized === '/admin/stats' ||
    normalized === '/admin/logs' ||
    normalized === '/admin/control' ||
    normalized === '/edit/admin';
  // Не перекрываем нижний AccountMenu в админ-разделе
  const isGalleryRoute =
    isRoot || isAlbumView || isStats || isEdit || isShareTarget;
  return {
    isGalleryRoute,
    isRoot,
    isAlbumView,
    isAdmin,
  };
}

export default function InstallBanner() {
  const { t } = useI18n();
  const { isOnline } = useOnlineStatus();
  const location = useLocation();
  const route = classifyBannerRoute(location.pathname);
  const { authenticated, loading, canEdit } = useCheckSession({
    enabled: route.isGalleryRoute,
  });
  const {
    isStandalone,
    isIos,
    isFirefoxAndroid,
    isSafariMac,
    canPromptNative,
    shouldShowBanner,
    promptInstall,
    dismissBannerPermanently,
  } = useInstallPrompt();

  const [installing, setInstalling] = useState(false);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  if (
    !isOnline ||
    !route.isGalleryRoute ||
    loading ||
    !authenticated ||
    isStandalone ||
    !shouldShowBanner
  ) {
    return null;
  }

  const showNative = Boolean(canPromptNative);
  const showIosHint = !showNative && Boolean(isIos);
  const showFirefoxAndroidHint =
    !showNative && !showIosHint && Boolean(isFirefoxAndroid);
  const showSafariMacHint =
    !showNative &&
    !showIosHint &&
    !showFirefoxAndroidHint &&
    Boolean(isSafariMac);

  if (
    !showNative &&
    !showIosHint &&
    !showFirefoxAndroidHint &&
    !showSafariMacHint
  ) {
    return null;
  }

  const handleInstall = async () => {
    if (installing) return;
    setInstalling(true);
    try {
      await promptInstall();
    } finally {
      if (isMountedRef.current) {
        setInstalling(false);
      }
    }
  };

  let leadText;
  let subText;
  let LeadingIcon;

  if (showNative) {
    leadText = canEdit
      ? t('install.androidEditorLead')
      : t('install.androidGuestLead');
    subText = canEdit
      ? t('install.androidEditorSub')
      : t('install.androidGuestSub');
    LeadingIcon = canEdit ? Share2 : Download;
  } else if (showIosHint) {
    leadText = canEdit ? t('install.iosEditorLead') : t('install.iosGuestLead');
    subText = canEdit ? t('install.iosEditorSub') : t('install.iosGuestSub');
    LeadingIcon = Share;
  } else if (showFirefoxAndroidHint) {
    leadText = canEdit
      ? t('install.firefoxAndroidShareNote')
      : t('install.firefoxAndroidHint');
    subText = canEdit
      ? t('install.firefoxAndroidShareStep')
      : t('install.firefoxAndroidStep2');
    LeadingIcon = canEdit ? Share2 : MoreVertical;
  } else {
    leadText = t('install.androidGuestLead');
    subText = t('install.safariMacHint');
    LeadingIcon = Download;
  }

  const dismissLabel = t('install.dismissAria');

  return (
    <aside
      className={styles.wrap}
      role="region"
      aria-label={t('install.regionAria')}
    >
      <div className={styles.banner}>
        <LeadingIcon className={styles.leadingIcon} aria-hidden="true" />
        <div className={styles.copy}>
          <p className={styles.lead}>{leadText}</p>
          <p className={styles.sub}>{subText}</p>
        </div>
        <div className={styles.actions}>
          {showNative && (
            <button
              type="button"
              className={styles.installBtn}
              onClick={handleInstall}
              disabled={installing}
            >
              {installing
                ? t('install.installingButton')
                : t('install.installButton')}
            </button>
          )}
          <button
            type="button"
            className={styles.dismissBtn}
            onClick={dismissBannerPermanently}
            aria-label={dismissLabel}
            title={dismissLabel}
          >
            <X className={styles.closeIcon} aria-hidden="true" />
          </button>
        </div>
      </div>
    </aside>
  );
}
