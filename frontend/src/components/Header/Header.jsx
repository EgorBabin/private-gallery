import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  ArrowLeft,
  ArrowUp,
  ArrowUpToLine,
  Film,
  FolderCog,
  Users,
} from 'lucide-react';
import { useVibration } from '@/hooks/useVibration';
import { useCheckSession } from '@/hooks/useCheckSession';
import { confirmLeave } from '@/hooks/useUnsavedGuard';
import { formatNumber, useI18n } from '@/i18n';
import styles from './Header.module.css';

const PATH_ROOT = '/';
const ALBUM_VIEW_RE = /^\/\d{1,4}\/[A-Za-z]+\/?$/;
const EDIT_ALBUM_RE = /^\/edit\/\d{1,4}\/[A-Za-z]+\/?$/;

function classifyRoute(pathname) {
  const normalized = (
    String(pathname || '/').replace(/\/+$/, '') || '/'
  ).toLowerCase();
  const isAuth = normalized === '/login' || normalized === '/auth';
  const isShare = normalized === '/share' || normalized.startsWith('/share/');
  const isRoot = normalized === PATH_ROOT;
  const isAlbumView = ALBUM_VIEW_RE.test(normalized);
  const isEditRoot = normalized === '/edit';
  const isEditAlbum = EDIT_ALBUM_RE.test(normalized);
  const isEdit = isEditRoot || isEditAlbum;
  const isAdmin =
    normalized === '/admin' ||
    normalized === '/admin/stats' ||
    normalized === '/admin/logs' ||
    normalized === '/edit/admin';
  const isKnown = isRoot || isAlbumView || isEdit || isAdmin;

  return {
    isHidden: isAuth || isShare || !isKnown,
    isRoot,
    isAlbumView,
    isEdit,
    isAdmin,
  };
}

function prefersReducedMotion() {
  if (typeof window === 'undefined' || !window.matchMedia) {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export default function Header() {
  const { lang, t } = useI18n();
  const vibrate = useVibration();
  const location = useLocation();
  const navigate = useNavigate();

  const route = classifyRoute(location.pathname);
  const { loading, isAdmin, canEdit } = useCheckSession({
    enabled: !route.isHidden,
  });

  const [scrolled, setScrolled] = useState(() =>
    typeof window !== 'undefined' ? window.scrollY > 10 : false,
  );
  const [deepScrolled, setDeepScrolled] = useState(() =>
    typeof window !== 'undefined'
      ? window.scrollY > window.innerHeight * 1.5
      : false,
  );
  const [albumPillVisible, setAlbumPillVisible] = useState(() =>
    typeof window !== 'undefined' ? window.scrollY > 160 : false,
  );
  const [albumMeta, setAlbumMeta] = useState({
    path: '',
    videoCount: 0,
    mediaFilter: 'all',
  });

  const scrollPendingUntilRef = useRef(0);

  useEffect(() => {
    if (route.isHidden) return undefined;
    const updateScroll = () => {
      const y = window.scrollY;
      setScrolled(y > 10);
      setDeepScrolled(y > window.innerHeight * 1.5);
      setAlbumPillVisible(y > 160);
      if (y <= 10) {
        scrollPendingUntilRef.current = 0;
      }
    };
    window.addEventListener('scroll', updateScroll, { passive: true });
    window.addEventListener('resize', updateScroll, { passive: true });
    updateScroll();
    return () => {
      window.removeEventListener('scroll', updateScroll);
      window.removeEventListener('resize', updateScroll);
    };
  }, [location.pathname, route.isHidden]);

  useEffect(() => {
    if (!route.isAlbumView) {
      setAlbumMeta({ path: '', videoCount: 0, mediaFilter: 'all' });
      return undefined;
    }
    const onAlbumMeta = (event) => {
      const detail = event?.detail || {};
      setAlbumMeta({
        path: String(detail.path || ''),
        videoCount: Number(detail.videoCount) || 0,
        mediaFilter: detail.mediaFilter === 'video' ? 'video' : 'all',
      });
    };
    window.addEventListener('gallery:album-meta', onAlbumMeta);
    return () => {
      window.removeEventListener('gallery:album-meta', onAlbumMeta);
    };
  }, [route.isAlbumView]);

  const scrollToTop = useCallback(() => {
    if (typeof window === 'undefined' || window.scrollY <= 0) {
      scrollPendingUntilRef.current = 0;
      return;
    }
    const reduced = prefersReducedMotion();
    scrollPendingUntilRef.current = reduced ? 0 : Date.now() + 650;
    window.scrollTo({
      top: 0,
      behavior: reduced ? 'auto' : 'smooth',
    });
  }, []);

  if (route.isHidden || loading) {
    return null;
  }

  // Zero-Chrome режим для гостей (role === 'user')
  if (!canEdit) {
    if (route.isRoot) {
      if (!deepScrolled) return null;
      const scrollTopLabel = t('header.scrollTop');
      return (
        <button
          type="button"
          className={styles.scrollTopFab}
          onClick={() => {
            vibrate('click');
            scrollToTop();
          }}
          aria-label={scrollTopLabel}
          title={scrollTopLabel}
        >
          <ArrowUp className={styles.fabIcon} aria-hidden="true" />
        </button>
      );
    }

    if (route.isAlbumView) {
      if (!albumPillVisible) return null;
      const hasVideos = albumMeta.videoCount > 0;
      const backLabel = t('header.backToAlbums');
      const scrollTopLabel = t('header.scrollTop');
      const setFilter = (nextFilter) => {
        vibrate('click');
        window.dispatchEvent(
          new CustomEvent('gallery:album-filter', {
            detail: { filter: nextFilter },
          }),
        );
      };

      return (
        <nav
          className={styles.albumPillWrap}
          aria-label={t('header.albumNavAria')}
        >
          <div className={styles.albumPill}>
            <button
              type="button"
              className={styles.pillIconBtn}
              onClick={() => {
                vibrate('click');
                navigate(PATH_ROOT);
              }}
              aria-label={backLabel}
              title={backLabel}
            >
              <ArrowLeft className={styles.pillIcon} aria-hidden="true" />
            </button>

            {hasVideos && (
              <>
                <span className={styles.pillDivider} aria-hidden="true" />
                <div
                  className={styles.pillFilterGroup}
                  role="group"
                  aria-label={t('header.mediaFilterAria')}
                >
                  <button
                    type="button"
                    className={`${styles.pillFilterBtn} ${albumMeta.mediaFilter === 'all' ? styles.pillFilterActive : ''}`}
                    aria-pressed={albumMeta.mediaFilter === 'all'}
                    onClick={() => setFilter('all')}
                  >
                    {t('common.all')}
                  </button>
                  <button
                    type="button"
                    className={`${styles.pillFilterBtn} ${albumMeta.mediaFilter === 'video' ? styles.pillFilterActive : ''}`}
                    aria-pressed={albumMeta.mediaFilter === 'video'}
                    onClick={() => setFilter('video')}
                  >
                    {t('common.videosWithCount', {
                      count: formatNumber(albumMeta.videoCount, lang),
                    })}
                  </button>
                </div>
              </>
            )}

            <span className={styles.pillDivider} aria-hidden="true" />
            <button
              type="button"
              className={styles.pillIconBtn}
              onClick={() => {
                vibrate('click');
                scrollToTop();
              }}
              aria-label={scrollTopLabel}
              title={scrollTopLabel}
            >
              <ArrowUp className={styles.pillIcon} aria-hidden="true" />
            </button>
          </div>
        </nav>
      );
    }

    return null;
  }

  // Компактный док для editor (2 иконки) и admin (3 иконки)
  const lowerPathname = String(location.pathname || '/').toLowerCase();
  const editPath = route.isEdit
    ? lowerPathname === '/edit' || lowerPathname === '/edit/'
      ? PATH_ROOT
      : location.pathname.replace(/^\/edit\//i, '/')
    : route.isAdmin
      ? '/edit'
      : route.isRoot
        ? '/edit'
        : `/edit${location.pathname}`;

  const handleMainClick = (e) => {
    e.preventDefault();
    if (!confirmLeave()) return;
    vibrate('click');

    const currentlyScrolled = window.scrollY > 10;

    if (route.isRoot) {
      if (currentlyScrolled) {
        scrollToTop();
      }
      return;
    }

    if (!currentlyScrolled) {
      navigate(PATH_ROOT);
      return;
    }

    if (Date.now() < scrollPendingUntilRef.current) {
      scrollPendingUntilRef.current = 0;
      navigate(PATH_ROOT);
      return;
    }

    scrollToTop();
  };

  return (
    <>
      <div className={styles.viewportGradient} aria-hidden="true" />
      <header className={styles.header}>
        <nav className={styles.nav} aria-label={t('header.mainNavAria')}>
          <Link
            to={PATH_ROOT}
            aria-label={
              scrolled ? t('header.scrollUpShort') : t('common.gallery')
            }
            onClick={handleMainClick}
            className={`${styles.dockLink} ${route.isRoot || route.isAlbumView ? styles.activeLink : ''}`}
            title={
              route.isRoot
                ? scrolled
                  ? t('header.scrollUpShort')
                  : t('common.gallery')
                : scrolled
                  ? t('header.scrollUpShort')
                  : t('header.goToGallery')
            }
          >
            {scrolled ? (
              <ArrowUpToLine className={styles.dockIcon} strokeWidth={2} />
            ) : (
              <Film className={styles.dockIcon} strokeWidth={2} />
            )}
          </Link>

          <Link
            to={editPath}
            aria-label={t('header.editorAria')}
            title={
              route.isEdit ? t('header.backToView') : t('header.editorTitle')
            }
            onClick={(e) => {
              if (!confirmLeave()) {
                e.preventDefault();
                return;
              }
              vibrate('click');
            }}
            className={`${styles.dockLink} ${route.isEdit ? styles.activeLink : ''}`}
          >
            <FolderCog className={styles.dockIcon} strokeWidth={2} />
          </Link>

          {isAdmin && (
            <Link
              to="/admin"
              aria-label={t('header.admin')}
              title={t('header.admin')}
              onClick={(e) => {
                if (!confirmLeave()) {
                  e.preventDefault();
                  return;
                }
                vibrate('click');
              }}
              className={`${styles.dockLink} ${route.isAdmin ? styles.activeLink : ''}`}
            >
              <Users className={styles.dockIcon} strokeWidth={2} />
            </Link>
          )}
        </nav>
      </header>
    </>
  );
}
