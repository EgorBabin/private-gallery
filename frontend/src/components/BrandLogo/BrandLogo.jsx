import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useInRouterContext, useLocation } from 'react-router-dom';
import { useI18n } from '@/i18n';
import styles from './BrandLogo.module.css';

const AUTO_REEL_DURATION_MS = 520;
const IDLE_REEL_INTERVAL_MS = 13_000;

function prefersReducedMotion() {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function isTabVisible() {
  if (typeof document === 'undefined') return true;
  return document.visibilityState === 'visible';
}

function isPointerHoveringLogo(el) {
  if (!el || typeof el.matches !== 'function') return false;
  try {
    if (el.matches(':hover')) return true;
    const interactiveParent = el.closest?.('a, button');
    if (interactiveParent && interactiveParent.matches(':hover')) {
      return true;
    }
  } catch {
    // ignore unsupported selector engines in test environments
  }
  return false;
}

function BrandLogoRouteSync({ onPathChange }) {
  const { pathname } = useLocation();
  const prevPathnameRef = useRef(pathname);

  useEffect(() => {
    if (prevPathnameRef.current !== pathname) {
      prevPathnameRef.current = pathname;
      onPathChange();
    }
  }, [pathname, onPathChange]);

  return null;
}

/* Exact S-curved analog filmstrip geometry shared with public/ brand icons */
const PATH_CENTER =
  'M 63.91 -12.55 C 62.38 -11.73, 57.48 -9.25, 54.76 -7.6 C 52.04 -5.95, 49.69 -4.3, 47.59 -2.65 C 45.49 -1, 43.72 0.65, 42.15 2.3 C 40.59 3.95, 39.31 5.6, 38.2 7.25 C 37.08 8.9, 36.22 10.55, 35.48 12.2 C 34.73 13.85, 34.2 15.5, 33.74 17.15 C 33.29 18.8, 33 20.45, 32.75 22.1 C 32.5 23.75, 32.38 25.4, 32.25 27.05 C 32.13 28.7, 32.08 30.35, 32 32 C 31.92 33.65, 31.87 35.3, 31.75 36.95 C 31.62 38.6, 31.5 40.25, 31.25 41.9 C 31 43.55, 30.71 45.2, 30.26 46.85 C 29.8 48.5, 29.27 50.15, 28.52 51.8 C 27.78 53.45, 26.92 55.1, 25.8 56.75 C 24.69 58.4, 23.41 60.05, 21.85 61.7 C 20.28 63.35, 18.51 65, 16.41 66.65 C 14.31 68.3, 11.96 69.95, 9.24 71.6 C 6.52 73.25, 1.62 75.73, 0.09 76.55';
const PATH_LEFT_OUTER =
  'M 56.06 -28.75 C 54.28 -27.78, 48.66 -24.96, 45.39 -22.97 C 42.12 -20.97, 39.16 -18.93, 36.43 -16.77 C 33.71 -14.62, 31.25 -12.37, 29.04 -10.03 C 26.84 -7.69, 24.89 -5.22, 23.22 -2.73 C 21.55 -0.24, 20.15 2.39, 19.01 4.93 C 17.87 7.47, 17.03 10.07, 16.35 12.51 C 15.67 14.95, 15.27 17.34, 14.93 19.57 C 14.59 21.79, 14.44 23.89, 14.29 25.84 C 14.14 27.79, 14.1 29.59, 14.02 31.24 C 13.93 32.89, 13.89 34.39, 13.79 35.74 C 13.69 37.09, 13.58 38.29, 13.43 39.37 C 13.28 40.44, 13.1 41.35, 12.87 42.21 C 12.64 43.07, 12.4 43.77, 12.06 44.53 C 11.72 45.29, 11.38 45.96, 10.82 46.77 C 10.27 47.58, 9.67 48.41, 8.74 49.37 C 7.81 50.33, 6.72 51.38, 5.25 52.53 C 3.77 53.67, 2.03 54.93, -0.13 56.23 C -2.3 57.54, -6.49 59.67, -7.76 60.35';
const PATH_LEFT_INNER =
  'M 58.5 -23.71 C 56.8 -22.79, 51.4 -20.07, 48.3 -18.19 C 45.21 -16.3, 42.43 -14.38, 39.9 -12.38 C 37.37 -10.38, 35.13 -8.32, 33.12 -6.2 C 31.12 -4.07, 29.38 -1.86, 27.88 0.37 C 26.38 2.61, 25.15 4.93, 24.13 7.19 C 23.11 9.45, 22.37 11.76, 21.76 13.95 C 21.15 16.15, 20.79 18.31, 20.47 20.35 C 20.16 22.4, 20.02 24.36, 19.88 26.22 C 19.74 28.07, 19.69 29.82, 19.61 31.47 C 19.53 33.12, 19.48 34.67, 19.38 36.12 C 19.27 37.56, 19.16 38.9, 18.97 40.15 C 18.79 41.41, 18.58 42.55, 18.28 43.65 C 17.98 44.76, 17.65 45.75, 17.18 46.79 C 16.72 47.83, 16.21 48.81, 15.48 49.87 C 14.76 50.94, 13.94 52.03, 12.81 53.2 C 11.69 54.38, 10.39 55.62, 8.72 56.92 C 7.05 58.22, 5.12 59.6, 2.78 61.01 C 0.44 62.43, -3.96 64.66, -5.31 65.39';
const PATH_RIGHT_INNER =
  'M 69.31 -1.39 C 67.96 -0.66, 63.56 1.57, 61.22 2.99 C 58.88 4.4, 56.95 5.78, 55.28 7.08 C 53.61 8.38, 52.31 9.62, 51.19 10.8 C 50.06 11.97, 49.24 13.06, 48.52 14.13 C 47.79 15.19, 47.28 16.17, 46.82 17.21 C 46.35 18.25, 46.02 19.24, 45.72 20.35 C 45.42 21.45, 45.21 22.59, 45.03 23.85 C 44.84 25.1, 44.73 26.44, 44.62 27.88 C 44.52 29.33, 44.47 30.88, 44.39 32.53 C 44.31 34.18, 44.26 35.93, 44.12 37.78 C 43.98 39.64, 43.84 41.6, 43.53 43.65 C 43.21 45.69, 42.85 47.85, 42.24 50.05 C 41.63 52.24, 40.89 54.55, 39.87 56.81 C 38.85 59.07, 37.62 61.39, 36.12 63.63 C 34.62 65.86, 32.88 68.07, 30.88 70.2 C 28.87 72.32, 26.63 74.38, 24.1 76.38 C 21.57 78.38, 18.79 80.3, 15.7 82.19 C 12.6 84.07, 7.2 86.79, 5.5 87.71';
const PATH_RIGHT_OUTER =
  'M 71.76 3.65 C 70.49 4.33, 66.3 6.46, 64.13 7.77 C 61.97 9.07, 60.23 10.33, 58.75 11.47 C 57.28 12.62, 56.19 13.67, 55.26 14.63 C 54.33 15.59, 53.73 16.42, 53.18 17.23 C 52.62 18.04, 52.28 18.71, 51.94 19.47 C 51.6 20.23, 51.36 20.93, 51.13 21.79 C 50.9 22.65, 50.72 23.56, 50.57 24.63 C 50.42 25.71, 50.31 26.91, 50.21 28.26 C 50.11 29.61, 50.07 31.11, 49.98 32.76 C 49.9 34.41, 49.86 36.21, 49.71 38.16 C 49.56 40.11, 49.41 42.21, 49.07 44.43 C 48.73 46.66, 48.33 49.05, 47.65 51.49 C 46.97 53.93, 46.13 56.53, 44.99 59.07 C 43.85 61.61, 42.45 64.24, 40.78 66.73 C 39.11 69.22, 37.16 71.69, 34.96 74.03 C 32.75 76.37, 30.29 78.62, 27.57 80.77 C 24.84 82.93, 21.88 84.97, 18.61 86.97 C 15.34 88.96, 9.72 91.78, 7.94 92.75';
const PATH_LEFT_SPROCKET =
  'M 57.28 -26.23 C 55.54 -25.29, 50.03 -22.52, 46.85 -20.58 C 43.66 -18.63, 40.79 -16.65, 38.17 -14.57 C 35.54 -12.5, 33.19 -10.35, 31.08 -8.12 C 28.98 -5.88, 27.13 -3.54, 25.55 -1.18 C 23.96 1.18, 22.65 3.66, 21.57 6.06 C 20.49 8.46, 19.7 10.91, 19.06 13.23 C 18.41 15.55, 18.03 17.83, 17.7 19.96 C 17.37 22.09, 17.23 24.13, 17.09 26.03 C 16.94 27.93, 16.9 29.71, 16.81 31.36 C 16.73 33.01, 16.69 34.53, 16.58 35.93 C 16.48 37.33, 16.37 38.59, 16.2 39.76 C 16.03 40.93, 15.84 41.95, 15.57 42.93 C 15.31 43.91, 15.02 44.76, 14.62 45.66 C 14.22 46.56, 13.79 47.38, 13.15 48.32 C 12.51 49.26, 11.8 50.22, 10.78 51.28 C 9.75 52.35, 8.56 53.5, 6.98 54.73 C 5.41 55.95, 3.58 57.27, 1.32 58.62 C -0.93 59.98, -5.23 62.16, -6.53 62.87';
const PATH_RIGHT_SPROCKET =
  'M 70.53 1.13 C 69.23 1.84, 64.93 4.02, 62.68 5.38 C 60.42 6.73, 58.59 8.05, 57.02 9.27 C 55.44 10.5, 54.25 11.65, 53.22 12.72 C 52.2 13.78, 51.49 14.74, 50.85 15.68 C 50.21 16.62, 49.78 17.44, 49.38 18.34 C 48.98 19.24, 48.69 20.09, 48.43 21.07 C 48.16 22.05, 47.97 23.07, 47.8 24.24 C 47.63 25.41, 47.52 26.67, 47.42 28.07 C 47.31 29.47, 47.27 30.99, 47.19 32.64 C 47.1 34.29, 47.06 36.07, 46.91 37.97 C 46.77 39.87, 46.63 41.91, 46.3 44.04 C 45.97 46.17, 45.59 48.45, 44.94 50.77 C 44.3 53.09, 43.51 55.54, 42.43 57.94 C 41.35 60.34, 40.04 62.82, 38.45 65.18 C 36.87 67.54, 35.02 69.88, 32.92 72.12 C 30.81 74.35, 28.46 76.5, 25.83 78.57 C 23.21 80.65, 20.34 82.63, 17.15 84.58 C 13.97 86.52, 8.46 89.29, 6.72 90.23';
const PATH_HERO_FRAME =
  'M 22.35 14.09 L 21.61 17.26 L 21.08 20.36 L 20.72 23.35 L 20.48 26.21 L 20.33 28.93 L 20.21 31.5 L 20.1 33.92 L 19.97 36.19 L 19.8 38.32 L 19.56 40.29 L 19.25 42.12 L 18.85 43.82 L 41.65 49.91 L 42.39 46.74 L 42.92 43.64 L 43.28 40.65 L 43.52 37.79 L 43.67 35.07 L 43.79 32.5 L 43.9 30.08 L 44.03 27.81 L 44.2 25.68 L 44.44 23.71 L 44.75 21.88 L 45.15 20.18 Z';
const PATH_INNER_CHANNEL =
  'M 58.5 -23.71 L 48.91 -18.55 L 39.48 -12.04 L 30.64 -3.37 L 23.77 8.03 L 20.45 20.53 L 19.61 31.47 L 18.99 40.04 L 17.34 46.41 L 14.13 51.71 L 9 56.7 L 2.33 61.29 L -5.31 65.39 L 5.5 87.71 L 15.09 82.55 L 24.52 76.04 L 33.36 67.37 L 40.23 55.97 L 43.55 43.47 L 44.39 32.53 L 45.01 23.96 L 46.66 17.59 L 49.87 12.29 L 55 7.3 L 61.67 2.71 L 69.31 -1.39 Z';

export function BrandLogo({
  size = 28,
  loading = false,
  reeling = false,
  className = '',
  decorative = true,
  label = '',
}) {
  const { appShortName } = useI18n();
  const inRouter = useInRouterContext();
  const uid = useId();
  const safeUid = uid.replace(/[^a-zA-Z0-9_-]/g, '');
  const frameClipId = `pg-brand-frame-${safeUid}`;
  const channelClipId = `pg-brand-channel-${safeUid}`;
  const glowGradId = `pg-brand-glow-${safeUid}`;

  const [autoReeling, setAutoReeling] = useState(false);
  const rootRef = useRef(null);
  const autoReelTimerRef = useRef(null);
  const idleTimerRef = useRef(null);
  const activePropsRef = useRef({ loading: false, reeling: false });
  activePropsRef.current = {
    loading: Boolean(loading),
    reeling: Boolean(reeling),
  };

  const clearAutoReelTimer = useCallback(() => {
    if (autoReelTimerRef.current !== null) {
      window.clearTimeout(autoReelTimerRef.current);
      autoReelTimerRef.current = null;
    }
  }, []);

  const clearIdleTimer = useCallback(() => {
    if (idleTimerRef.current !== null) {
      window.clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
  }, []);

  const triggerAutoReel = useCallback(({ skipIfHovered = false } = {}) => {
    if (typeof window === 'undefined') return;
    if (
      activePropsRef.current.loading ||
      activePropsRef.current.reeling ||
      prefersReducedMotion() ||
      !isTabVisible()
    ) {
      return;
    }
    if (skipIfHovered && isPointerHoveringLogo(rootRef.current)) {
      return;
    }
    if (autoReelTimerRef.current !== null) return;
    setAutoReeling(true);
    autoReelTimerRef.current = window.setTimeout(() => {
      autoReelTimerRef.current = null;
      setAutoReeling(false);
    }, AUTO_REEL_DURATION_MS);
  }, []);

  const scheduleNextIdle = useCallback(() => {
    if (typeof window === 'undefined') return;
    clearIdleTimer();
    if (!isTabVisible() || prefersReducedMotion()) return;
    idleTimerRef.current = window.setTimeout(() => {
      idleTimerRef.current = null;
      triggerAutoReel({ skipIfHovered: true });
      scheduleNextIdle();
    }, IDLE_REEL_INTERVAL_MS);
  }, [clearIdleTimer, triggerAutoReel]);

  const handleRouteChange = useCallback(() => {
    triggerAutoReel();
    scheduleNextIdle();
  }, [triggerAutoReel, scheduleNextIdle]);

  useEffect(() => {
    if (loading || reeling) {
      clearAutoReelTimer();
      setAutoReeling(false);
    }
  }, [loading, reeling, clearAutoReelTimer]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;

    triggerAutoReel();
    scheduleNextIdle();

    const handleVisibilityChange = () => {
      if (isTabVisible()) {
        scheduleNextIdle();
      } else {
        clearIdleTimer();
        clearAutoReelTimer();
        setAutoReeling(false);
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    const reducedMotionQuery =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;
    const handleMotionPrefChange = (event) => {
      if (event.matches) {
        clearIdleTimer();
        clearAutoReelTimer();
        setAutoReeling(false);
      } else {
        scheduleNextIdle();
      }
    };
    reducedMotionQuery?.addEventListener?.('change', handleMotionPrefChange);

    return () => {
      clearIdleTimer();
      clearAutoReelTimer();
      if (typeof document !== 'undefined') {
        document.removeEventListener(
          'visibilitychange',
          handleVisibilityChange,
        );
      }
      reducedMotionQuery?.removeEventListener?.(
        'change',
        handleMotionPrefChange,
      );
    };
  }, [triggerAutoReel, scheduleNextIdle, clearIdleTimer, clearAutoReelTimer]);

  const numericSize = Number.isFinite(Number(size))
    ? Math.max(14, Math.round(Number(size)))
    : 28;

  const stateClass = loading
    ? styles.loading
    : reeling
      ? styles.reeling
      : autoReeling
        ? styles.autoReeling
        : styles.idle;

  const accessibleLabel = !decorative
    ? String(label || '').trim() || appShortName
    : undefined;

  return (
    <span
      ref={rootRef}
      className={[styles.root, stateClass, className].filter(Boolean).join(' ')}
      style={{ '--brand-logo-size': `${numericSize}px` }}
      aria-hidden={decorative ? 'true' : undefined}
      role={decorative ? undefined : 'img'}
      aria-label={accessibleLabel}
    >
      {inRouter && <BrandLogoRouteSync onPathChange={handleRouteChange} />}
      <svg
        className={styles.svg}
        width={numericSize}
        height={numericSize}
        viewBox="0 0 64 64"
        fill="none"
        focusable="false"
        aria-hidden="true"
      >
        <defs>
          <clipPath id={frameClipId}>
            <rect x="2" y="2" width="60" height="60" rx="14" />
          </clipPath>
          <clipPath id={channelClipId}>
            <path d={PATH_INNER_CHANNEL} />
          </clipPath>
          <linearGradient
            id={glowGradId}
            x1="18"
            y1="14"
            x2="46"
            y2="50"
            gradientUnits="userSpaceOnUse"
          >
            <stop
              offset="0%"
              stopColor="var(--accent-1, #5f8eff)"
              stopOpacity="0.26"
            />
            <stop
              offset="100%"
              stopColor="var(--accent-2, #5eb2ae)"
              stopOpacity="0.12"
            />
          </linearGradient>
        </defs>

        <g clipPath={`url(#${frameClipId})`}>
          <path
            d={PATH_HERO_FRAME}
            fill={`url(#${glowGradId})`}
            className={styles.heroFrame}
          />

          {/* Outer & inner curved double rails */}
          <path
            d={PATH_LEFT_OUTER}
            className={styles.outerRail}
            strokeLinecap="round"
          />
          <path
            d={PATH_RIGHT_OUTER}
            className={styles.outerRail}
            strokeLinecap="round"
          />
          <path
            d={PATH_LEFT_INNER}
            className={styles.innerRail}
            strokeLinecap="round"
          />
          <path
            d={PATH_RIGHT_INNER}
            className={styles.innerRail}
            strokeLinecap="round"
          />

          {/* Curved sprocket perforations along BOTH sides */}
          <path
            d={PATH_LEFT_SPROCKET}
            className={styles.sprockets}
            strokeLinecap="butt"
          />
          <path
            d={PATH_RIGHT_SPROCKET}
            className={styles.sprockets}
            strokeLinecap="butt"
          />

          {/* Perpendicular frame crossbars advancing inside the inner channel */}
          <g clipPath={`url(#${channelClipId})`}>
            <path
              d={PATH_CENTER}
              className={styles.crossbars}
              strokeLinecap="butt"
            />
          </g>
        </g>
      </svg>
    </span>
  );
}

export default BrandLogo;
