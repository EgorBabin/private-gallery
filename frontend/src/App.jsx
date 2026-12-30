import {
  Component,
  Suspense,
  lazy,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {
  BrowserRouter,
  Link,
  Navigate,
  Route,
  Routes,
  useLocation,
  useParams,
} from 'react-router-dom';
import { Toaster } from 'sileo';

// pages
import GalleryList from '@/pages/Gallery/GalleryList';
import GalleryView from '@/pages/Gallery/GalleryView';
// админка, вход, шаринг и 404 нужны редко: отдельные чанки, не в основном бандле
const GalleryEdit = lazy(() => import('@/pages/Gallery/GalleryEdit'));
const FamilyStats = lazy(() => import('@/pages/Stats/FamilyStats'));
const MapPage = lazy(() => import('@/pages/Map/MapPage'));
const PlaceGalleryPage = lazy(() => import('@/pages/Map/PlaceGalleryPage'));
const Users = lazy(() => import('@/pages/Admin/Users'));
const AdminStats = lazy(() => import('@/pages/Admin/Stats'));
const AdminLogs = lazy(() => import('@/pages/Admin/Logs'));
const AdminControl = lazy(() => import('@/pages/Admin/Control'));
const Login = lazy(() => import('@/pages/Login/Login'));
const ShareView = lazy(() => import('@/pages/Share/ShareView'));
const DropUploadPage = lazy(() => import('@/pages/Drop/DropUploadPage'));
const ShareTargetPage = lazy(
  () => import('@/pages/ShareTarget/ShareTargetPage'),
);
const NotFound = lazy(() => import('@/pages/404/404'));
// components
import BrandLogo from '@/components/BrandLogo/BrandLogo';
import ScrollProgressBar from '@/components/ScrollProgressBar/ScrollProgressBar';
import Header from '@/components/Header/Header';
import OfflineBanner from '@/components/OfflineBanner/OfflineBanner';
import InstallBanner from '@/components/InstallBanner/InstallBanner';
// context & hooks
import { UploadProvider } from '@/context/UploadContext';
import { I18nProvider, useI18n } from '@/i18n';
import { useCheckSession } from '@/hooks/useCheckSession';
import useHttpInterceptor from './hooks/useHttpInterceptor';
import { useScrollFix } from '@/hooks/useScrollFix';
import '@/utils/galleryScale';
import { sileoDefaultOptions } from '@/utils/notifications';
import {
  getAllowedS3Origin,
  subscribeOfflineCacheStatus,
} from '@/utils/offlinePreviewCache';
import { clearShareTargetQueue } from '@/utils/shareTargetQueue';

const PRELOAD_RELOAD_KEY = 'pg_vite_preload_reloaded_at';
const PRELOAD_RELOAD_COOLDOWN_MS = 60_000;
const PRELOAD_HEALTHY_CLEAR_MS = 10_000;
const YEAR_PARAM_RE = /^\d{1,4}$/;
const CATEGORY_PARAM_RE = /^[A-Za-z]+$/;
const SCROLL_PROGRESS_VISIBLE_RE =
  /^\/(?:$|stats\/?$|map\/place\/?$|edit(?:\/\d{1,4}\/[a-z]+|\/admin)?\/?$|admin(?:\/(?:stats|logs|control))?\/?$|share\/[^/]+\/?$|share-target\/?$|\d{1,4}\/[a-z]+\/?$)/i;

function ErrorFallback() {
  const { t } = useI18n();

  return (
    <main
      style={{
        minHeight: '70dvh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '24px 16px',
        fontSize: '14px',
        lineHeight: 1.45,
      }}
    >
      <section
        role="alert"
        style={{
          width: '100%',
          maxWidth: '400px',
          padding: '24px 20px',
          borderRadius: '14px',
          border: '1px solid var(--color-border-strong)',
          background: 'var(--color-background-elevated)',
          textAlign: 'center',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: '10px',
        }}
      >
        <h1
          style={{
            margin: 0,
            fontSize: '18px',
            lineHeight: 1.3,
            fontWeight: 600,
            color: 'var(--color-text-primary)',
          }}
        >
          {t('errors.unexpectedTitle')}
        </h1>
        <p
          style={{
            margin: 0,
            fontSize: '13px',
            color: 'var(--color-text-secondary)',
          }}
        >
          {t('errors.unexpectedMessage')}
        </p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          style={{
            marginTop: '6px',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            height: '36px',
            padding: '0 16px',
            borderRadius: '9px',
            border: '1px solid var(--accent-1)',
            background: 'var(--accent-1-strong)',
            color: 'var(--color-text-primary)',
            font: 'inherit',
            fontSize: '13px',
            fontWeight: 600,
            cursor: 'pointer',
          }}
        >
          {t('common.reload')}
        </button>
      </section>
    </main>
  );
}

class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error, info) {
    if (import.meta.env.DEV) {
      console.error('ErrorBoundary caught error:', error, info);
    }
  }

  componentDidUpdate(prevProps) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false });
    }
  }

  render() {
    if (this.state.hasError) {
      return <ErrorFallback />;
    }
    return this.props.children;
  }
}

function useVitePreloadRecovery() {
  useEffect(() => {
    const clearTimer = window.setTimeout(() => {
      try {
        window.sessionStorage.removeItem(PRELOAD_RELOAD_KEY);
      } catch {
        // ignore storage errors
      }
    }, PRELOAD_HEALTHY_CLEAR_MS);

    const handlePreloadError = (event) => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return;
      }
      let shouldReload = false;
      try {
        const lastTs = Number(
          window.sessionStorage.getItem(PRELOAD_RELOAD_KEY) || 0,
        );
        const now = Date.now();
        if (
          !Number.isFinite(lastTs) ||
          now - lastTs > PRELOAD_RELOAD_COOLDOWN_MS
        ) {
          window.sessionStorage.setItem(PRELOAD_RELOAD_KEY, String(now));
          shouldReload = true;
        }
      } catch {
        shouldReload = false;
      }
      if (shouldReload) {
        event?.preventDefault?.();
        window.location.reload();
      }
    };

    window.addEventListener('vite:preloadError', handlePreloadError);
    return () => {
      window.clearTimeout(clearTimer);
      window.removeEventListener('vite:preloadError', handlePreloadError);
    };
  }, []);
}

function useAuthenticatedS3Preconnect(enabled) {
  const { authenticated } = useCheckSession({ enabled });
  const active = Boolean(enabled && authenticated);
  const [s3Origin, setS3Origin] = useState(() =>
    active ? getAllowedS3Origin() : '',
  );

  useEffect(() => {
    if (!active) {
      setS3Origin('');
      return undefined;
    }
    setS3Origin(getAllowedS3Origin());
    return subscribeOfflineCacheStatus(() => {
      setS3Origin(getAllowedS3Origin());
    });
  }, [active]);

  useEffect(() => {
    if (!active || !s3Origin || typeof document === 'undefined') {
      return undefined;
    }
    const link = document.createElement('link');
    link.rel = 'preconnect';
    link.href = s3Origin;
    link.crossOrigin = '';
    link.dataset.pgS3Preconnect = '1';
    document.head.appendChild(link);
    return () => {
      link.remove();
    };
  }, [active, s3Origin]);
}

function ShareTargetDenied() {
  const { t } = useI18n();

  useEffect(() => {
    void clearShareTargetQueue();
  }, []);

  return (
    <main
      style={{
        minHeight: '70dvh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '24px 16px',
        fontSize: '14px',
        lineHeight: 1.45,
      }}
    >
      <section
        style={{
          width: '100%',
          maxWidth: '400px',
          padding: '24px 20px',
          borderRadius: '14px',
          border: '1px solid var(--color-border-strong)',
          background: 'var(--color-background-elevated)',
          textAlign: 'center',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: '10px',
        }}
      >
        <h1
          style={{
            margin: 0,
            fontSize: '18px',
            lineHeight: 1.3,
            fontWeight: 600,
            color: 'var(--color-text-primary)',
          }}
        >
          {t('shareTarget.deniedTitle')}
        </h1>
        <p
          style={{
            margin: 0,
            fontSize: '13px',
            color: 'var(--color-text-secondary)',
          }}
        >
          {t('shareTarget.deniedText')}
        </p>
        <Link
          to="/"
          style={{
            marginTop: '6px',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            height: '36px',
            padding: '0 16px',
            borderRadius: '9px',
            border: '1px solid var(--accent-1)',
            background: 'var(--accent-1-strong)',
            color: 'var(--color-text-primary)',
            textDecoration: 'none',
            fontSize: '13px',
            fontWeight: 600,
          }}
        >
          {t('common.backToGallery')}
        </Link>
      </section>
    </main>
  );
}

function ShareTargetOfflineWait({ onRetry }) {
  const { t } = useI18n();

  useEffect(() => {
    const handleOnline = () => {
      onRetry?.();
    };
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('online', handleOnline);
    };
  }, [onRetry]);

  return (
    <main
      style={{
        minHeight: '70dvh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '24px 16px',
        fontSize: '14px',
        lineHeight: 1.45,
      }}
    >
      <section
        role="status"
        style={{
          width: '100%',
          maxWidth: '400px',
          padding: '24px 20px',
          borderRadius: '14px',
          border: '1px solid var(--color-border-strong)',
          background: 'var(--color-background-elevated)',
          textAlign: 'center',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: '10px',
        }}
      >
        <h1
          style={{
            margin: 0,
            fontSize: '18px',
            lineHeight: 1.3,
            fontWeight: 600,
            color: 'var(--color-text-primary)',
          }}
        >
          {t('common.offlineMode')}
        </h1>
        <p
          style={{
            margin: 0,
            fontSize: '13px',
            color: 'var(--color-text-secondary)',
          }}
        >
          {t('shareTarget.offlineNotice')}
        </p>
        <button
          type="button"
          onClick={() => onRetry?.()}
          style={{
            marginTop: '6px',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            height: '36px',
            padding: '0 16px',
            borderRadius: '9px',
            border: '1px solid var(--accent-1)',
            background: 'var(--accent-1-strong)',
            color: 'var(--color-text-primary)',
            font: 'inherit',
            fontSize: '13px',
            fontWeight: 600,
            cursor: 'pointer',
          }}
        >
          {t('shareTarget.retryLoad')}
        </button>
      </section>
    </main>
  );
}

function ClearShareQueueAndRedirect({ to = '/login' }) {
  useEffect(() => {
    void clearShareTargetQueue();
  }, []);
  return <Navigate to={to} replace />;
}

function RouteLoadingFallback() {
  const { t } = useI18n();

  return (
    <div
      style={{
        minHeight: '60dvh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '24px',
      }}
      role="status"
      aria-live="polite"
      aria-label={t('common.loading')}
    >
      <BrandLogo size={38} loading decorative />
    </div>
  );
}

function RequireRole({
  allowedRoles,
  deniedFallback = null,
  allowOfflineWait = false,
  clearShareTargetOnUnauth = false,
  children,
}) {
  const { authenticated, loading, user, offlineSession, networkError, retry } =
    useCheckSession();

  if (loading) {
    return <RouteLoadingFallback />;
  }
  const hasSession = authenticated || offlineSession;
  if (!hasSession) {
    if (networkError && allowOfflineWait) {
      return <ShareTargetOfflineWait onRetry={retry} />;
    }
    if (clearShareTargetOnUnauth) {
      return <ClearShareQueueAndRedirect to="/login" />;
    }
    return <Navigate to="/login" replace />;
  }
  const role = String(user?.role || '').toLowerCase();
  if (!allowedRoles.includes(role)) {
    return deniedFallback ?? <Navigate to="/" replace />;
  }
  return children;
}

function ValidatedGalleryView() {
  const { year, category } = useParams();
  if (
    !YEAR_PARAM_RE.test(String(year || '')) ||
    !CATEGORY_PARAM_RE.test(String(category || ''))
  ) {
    return <NotFound />;
  }
  return <GalleryView key={`${year}/${category}`} />;
}

function ValidatedGalleryEdit() {
  const { year, category } = useParams();
  if (
    !YEAR_PARAM_RE.test(String(year || '')) ||
    !CATEGORY_PARAM_RE.test(String(category || ''))
  ) {
    return <NotFound />;
  }
  return <GalleryEdit />;
}

function PageTransitionHost({ pathname, children }) {
  const hostRef = useRef(null);
  const prevPathnameRef = useRef(pathname);

  useLayoutEffect(() => {
    if (prevPathnameRef.current === pathname) {
      return;
    }
    prevPathnameRef.current = pathname;

    const el = hostRef.current;
    if (!el) return;
    if (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      return;
    }

    el.classList.remove('pg-page-enter');
    void el.offsetWidth;
    el.classList.add('pg-page-enter');
  }, [pathname]);

  return (
    <div ref={hostRef} className="pg-page-enter">
      {children}
    </div>
  );
}

function AppInner() {
  const location = useLocation();
  const lowerPath = String(location.pathname || '/').toLowerCase();
  const isPublicAuthOrShare =
    lowerPath === '/login' ||
    lowerPath.startsWith('/login/') ||
    lowerPath === '/auth' ||
    lowerPath.startsWith('/auth/') ||
    lowerPath === '/share' ||
    lowerPath.startsWith('/share/') ||
    lowerPath === '/drop' ||
    lowerPath.startsWith('/drop/');
  const showScrollProgress = SCROLL_PROGRESS_VISIBLE_RE.test(
    location.pathname || '/',
  );

  useVitePreloadRecovery();
  useHttpInterceptor();
  useScrollFix();
  useAuthenticatedS3Preconnect(!isPublicAuthOrShare);

  return (
    <ErrorBoundary resetKey={location.pathname}>
      <UploadProvider>
        {showScrollProgress && <ScrollProgressBar />}
        <Header />
        {!isPublicAuthOrShare && <OfflineBanner />}
        <InstallBanner />
        <Toaster
          position="top-center"
          theme="dark"
          options={sileoDefaultOptions}
        />

        <Suspense fallback={<RouteLoadingFallback />}>
          <PageTransitionHost pathname={location.pathname}>
            <Routes location={location}>
              <Route path="/" element={<GalleryList />} />
              <Route
                path="/stats"
                element={
                  <RequireRole allowedRoles={['admin', 'editor', 'user']}>
                    <FamilyStats />
                  </RequireRole>
                }
              />
              <Route
                path="/map"
                element={
                  <RequireRole allowedRoles={['admin', 'editor', 'user']}>
                    <MapPage />
                  </RequireRole>
                }
              />
              <Route
                path="/map/place"
                element={
                  <RequireRole allowedRoles={['admin', 'editor', 'user']}>
                    <PlaceGalleryPage />
                  </RequireRole>
                }
              />
              <Route
                path="/share-target"
                element={
                  <RequireRole
                    allowedRoles={['admin', 'editor']}
                    deniedFallback={<ShareTargetDenied />}
                    allowOfflineWait
                    clearShareTargetOnUnauth
                  >
                    <ShareTargetPage />
                  </RequireRole>
                }
              />
              <Route
                path="/edit"
                element={
                  <RequireRole allowedRoles={['admin', 'editor']}>
                    <GalleryEdit />
                  </RequireRole>
                }
              />
              <Route
                path="/edit/:year/:category"
                element={
                  <RequireRole allowedRoles={['admin', 'editor']}>
                    <ValidatedGalleryEdit />
                  </RequireRole>
                }
              />
              <Route
                path="/edit/admin"
                element={
                  <RequireRole allowedRoles={['admin']}>
                    <Users />
                  </RequireRole>
                }
              />
              <Route path="/share/:token" element={<ShareView />} />
              <Route path="/drop/:token" element={<DropUploadPage />} />
              <Route
                path="/:year/:category"
                element={<ValidatedGalleryView />}
              />
              <Route
                path="/admin"
                element={
                  <RequireRole allowedRoles={['admin']}>
                    <Users />
                  </RequireRole>
                }
              />
              <Route
                path="/admin/stats"
                element={
                  <RequireRole allowedRoles={['admin']}>
                    <AdminStats />
                  </RequireRole>
                }
              />
              <Route
                path="/admin/logs"
                element={
                  <RequireRole allowedRoles={['admin']}>
                    <AdminLogs />
                  </RequireRole>
                }
              />
              <Route
                path="/admin/control"
                element={
                  <RequireRole allowedRoles={['admin']}>
                    <AdminControl />
                  </RequireRole>
                }
              />
              <Route path="/login" element={<Login />} />
              <Route path="/auth" element={<Login />} />
              <Route path="*" element={<NotFound />} />
            </Routes>
          </PageTransitionHost>
        </Suspense>
      </UploadProvider>
    </ErrorBoundary>
  );
}

function App() {
  return (
    <I18nProvider>
      <BrowserRouter>
        <AppInner />
      </BrowserRouter>
    </I18nProvider>
  );
}

export default App;
