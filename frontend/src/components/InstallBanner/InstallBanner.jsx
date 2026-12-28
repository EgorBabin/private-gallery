import { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { Download, Share, Share2, X } from 'lucide-react';
import { useCheckSession } from '@/hooks/useCheckSession';
import { useInstallPrompt } from '@/hooks/useInstallPrompt';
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
    normalized === '/share' ||
    normalized.startsWith('/share/')
  ) {
    return {
      isGalleryRoute: false,
      isRoot: false,
      isAlbumView: false,
      isAdmin: false,
      hasEditorDock: false,
    };
  }
  const isRoot = normalized === '/';
  const isAlbumView = ALBUM_VIEW_RE.test(normalized);
  const isEdit = normalized === '/edit' || EDIT_ALBUM_RE.test(normalized);
  const isShareTarget = normalized === '/share-target';
  const isAdmin =
    normalized === '/admin' ||
    normalized === '/admin/stats' ||
    normalized === '/admin/logs' ||
    normalized === '/edit/admin';
  // Не перекрываем нижний AccountMenu в админ-разделе
  const isGalleryRoute = isRoot || isAlbumView || isEdit || isShareTarget;
  return {
    isGalleryRoute,
    isRoot,
    isAlbumView,
    isAdmin,
    hasEditorDock: isRoot || isAlbumView || isEdit,
  };
}

export default function InstallBanner() {
  const { t } = useI18n();
  const location = useLocation();
  const route = classifyBannerRoute(location.pathname);
  const { authenticated, loading, canEdit } = useCheckSession({
    enabled: route.isGalleryRoute,
  });
  const {
    isStandalone,
    isIos,
    canPromptNative,
    shouldShowBanner,
    promptInstall,
    dismissBannerPermanently,
  } = useInstallPrompt();

  const [installing, setInstalling] = useState(false);
  const [deepScrolled, setDeepScrolled] = useState(() =>
    typeof window !== 'undefined'
      ? window.scrollY > window.innerHeight * 1.5
      : false,
  );
  const [albumPillVisible, setAlbumPillVisible] = useState(() =>
    typeof window !== 'undefined' ? window.scrollY > 160 : false,
  );
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if ((!route.isRoot && !route.isAlbumView) || canEdit) {
      setDeepScrolled(false);
      setAlbumPillVisible(false);
      return undefined;
    }
    const updateScroll = () => {
      const y = window.scrollY;
      setDeepScrolled(y > window.innerHeight * 1.5);
      setAlbumPillVisible(y > 160);
    };
    window.addEventListener('scroll', updateScroll, { passive: true });
    window.addEventListener('resize', updateScroll, { passive: true });
    updateScroll();
    return () => {
      window.removeEventListener('scroll', updateScroll);
      window.removeEventListener('resize', updateScroll);
    };
  }, [route.isRoot, route.isAlbumView, canEdit]);

  if (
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

  if (!showNative && !showIosHint) {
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

  const leadText = showNative
    ? canEdit
      ? t('install.androidEditorLead')
      : t('install.androidGuestLead')
    : canEdit
      ? t('install.iosEditorLead')
      : t('install.iosGuestLead');

  const subText = showNative
    ? canEdit
      ? t('install.androidEditorSub')
      : t('install.androidGuestSub')
    : canEdit
      ? t('install.iosEditorSub')
      : t('install.iosGuestSub');

  const dismissLabel = t('install.dismissAria');
  const LeadingIcon = showNative ? (canEdit ? Share2 : Download) : Share;

  const liftAboveBottomChrome =
    (canEdit && route.hasEditorDock) ||
    (!canEdit &&
      ((route.isAlbumView && albumPillVisible) ||
        (route.isRoot && deepScrolled)));

  return (
    <aside
      className={`${styles.wrap} ${liftAboveBottomChrome ? styles.wrapAboveDock : ''}`}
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
