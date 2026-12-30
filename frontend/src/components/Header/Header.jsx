import { useCallback, useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { ArrowUp } from 'lucide-react';
import { useVibration } from '@/hooks/useVibration';
import { useCheckSession } from '@/hooks/useCheckSession';
import { useI18n } from '@/i18n';
import styles from './Header.module.css';

const PATH_ROOT = '/';
const SCROLL_TOP_THRESHOLD_PX = 320;
const ALBUM_VIEW_RE = /^\/\d{1,4}\/[A-Za-z]+\/?$/;
const EDIT_ALBUM_RE = /^\/edit\/\d{1,4}\/[A-Za-z]+\/?$/;

function classifyRoute(pathname) {
  const normalized = (
    String(pathname || '/').replace(/\/+$/, '') || '/'
  ).toLowerCase();
  const isAuth = normalized === '/login' || normalized === '/auth';
  const isDrop = normalized === '/drop' || normalized.startsWith('/drop/');
  const isShare =
    normalized === '/share' || normalized.startsWith('/share/') || isDrop;
  const isRoot = normalized === PATH_ROOT;
  const isAlbumView = ALBUM_VIEW_RE.test(normalized);
  const isStats = normalized === '/stats';
  const isMap = normalized === '/map';
  const isMapPlace = normalized === '/map/place';
  const isEditRoot = normalized === '/edit';
  const isEditAlbum = EDIT_ALBUM_RE.test(normalized);
  const isEdit = isEditRoot || isEditAlbum;
  const isShareTarget = normalized === '/share-target';
  const isAdmin =
    normalized === '/admin' ||
    normalized === '/admin/stats' ||
    normalized === '/admin/logs' ||
    normalized === '/admin/control' ||
    normalized === '/edit/admin';
  const isKnown =
    isRoot ||
    isAlbumView ||
    isStats ||
    isMap ||
    isMapPlace ||
    isEdit ||
    isShareTarget ||
    isAdmin;

  return {
    isHidden: isAuth || isShare || isMap || !isKnown,
    isRoot,
    isAlbumView,
    isStats,
    isMap,
    isMapPlace,
    isEdit,
    isAdmin,
    isDrop,
  };
}

function prefersReducedMotion() {
  if (typeof window === 'undefined' || !window.matchMedia) {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export default function Header() {
  const { t } = useI18n();
  const vibrate = useVibration();
  const location = useLocation();

  const route = classifyRoute(location.pathname);
  const { loading, authenticated } = useCheckSession({
    enabled: !route.isHidden,
  });

  const [showScrollTop, setShowScrollTop] = useState(() =>
    typeof window !== 'undefined'
      ? window.scrollY > SCROLL_TOP_THRESHOLD_PX
      : false,
  );

  useEffect(() => {
    if (route.isHidden || route.isMap) {
      setShowScrollTop(false);
      return undefined;
    }
    const updateScroll = () => {
      setShowScrollTop(window.scrollY > SCROLL_TOP_THRESHOLD_PX);
    };
    window.addEventListener('scroll', updateScroll, { passive: true });
    window.addEventListener('resize', updateScroll, { passive: true });
    updateScroll();
    return () => {
      window.removeEventListener('scroll', updateScroll);
      window.removeEventListener('resize', updateScroll);
    };
  }, [location.pathname, route.isHidden, route.isMap]);

  const scrollToTop = useCallback(() => {
    if (typeof window === 'undefined' || window.scrollY <= 0) {
      return;
    }
    const reduced = prefersReducedMotion();
    window.scrollTo({
      top: 0,
      behavior: reduced ? 'auto' : 'smooth',
    });
  }, []);

  if (route.isHidden || route.isMap || loading || !authenticated) {
    return null;
  }

  if (!showScrollTop) {
    return null;
  }

  const scrollTopLabel = t('nav.scrollTopAria');

  return (
    <button
      type="button"
      className={styles.scrollTopFab}
      onClick={() => {
        vibrate('click');
        scrollToTop();
      }}
      aria-label={scrollTopLabel}
      title={t('header.scrollTop')}
    >
      <ArrowUp className={styles.fabIcon} aria-hidden="true" />
    </button>
  );
}
