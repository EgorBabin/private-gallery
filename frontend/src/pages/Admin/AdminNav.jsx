import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, NavLink, useLocation } from 'react-router-dom';
import { Shield } from 'lucide-react';
import BrandLogo from '@/components/BrandLogo/BrandLogo';
import { confirmLeave } from '@/hooks/useUnsavedGuard';
import { useI18n } from '@/i18n';
import styles from './Admin.module.css';
import navStyles from './AdminNav.module.css';

const TABS = [
  { to: '/admin', labelKey: 'admin.tabUsers', end: true },
  { to: '/admin/control', labelKey: 'adminControl.navLabel', icon: Shield },
  { to: '/admin/stats', labelKey: 'admin.tabStats' },
  { to: '/admin/logs', labelKey: 'admin.tabLogs' },
];

export default function AdminNav() {
  const { t } = useI18n();
  const { pathname } = useLocation();
  const navRef = useRef(null);
  const [scrollCue, setScrollCue] = useState({ left: false, right: false });

  const updateScrollCue = useCallback(() => {
    const el = navRef.current;
    if (!el) return;
    const maxScroll = el.scrollWidth - el.clientWidth;
    if (maxScroll <= 4) {
      setScrollCue((prev) =>
        prev.left || prev.right ? { left: false, right: false } : prev,
      );
      return;
    }
    const left = el.scrollLeft > 4;
    const right = el.scrollLeft < maxScroll - 4;
    setScrollCue((prev) =>
      prev.left === left && prev.right === right ? prev : { left, right },
    );
  }, []);

  useEffect(() => {
    const navEl = navRef.current;
    if (!navEl) return undefined;
    const activeEl = navEl.querySelector('[aria-current="page"]');
    if (activeEl && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({
        inline: 'nearest',
        block: 'nearest',
      });
    }
    updateScrollCue();
    const rafId = window.requestAnimationFrame(updateScrollCue);
    const onResize = () => updateScrollCue();
    window.addEventListener('resize', onResize, { passive: true });
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', onResize);
    };
  }, [pathname, updateScrollCue]);

  return (
    <div
      className={[
        styles.tabsWrap,
        scrollCue.left ? styles.tabsWrapFadeLeft : '',
        scrollCue.right ? styles.tabsWrapFadeRight : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <nav
        ref={navRef}
        className={styles.tabs}
        aria-label={t('admin.navAria')}
        onScroll={updateScrollCue}
      >
        <Link
          to="/"
          className={`${styles.tab} ${navStyles.homeLink}`}
          aria-label={t('nav.homeAria')}
          title={t('common.gallery')}
          onClick={(e) => {
            if (!confirmLeave()) e.preventDefault();
          }}
        >
          <BrandLogo size={20} />
        </Link>
        {TABS.map((tab) => {
          const Icon = tab.icon;
          return (
            <NavLink
              key={tab.to}
              to={tab.to}
              end={tab.end}
              className={({ isActive }) =>
                [
                  styles.tab,
                  navStyles.tabItem,
                  isActive ? styles.tabActive : '',
                ]
                  .filter(Boolean)
                  .join(' ')
              }
              onClick={(e) => {
                if (!confirmLeave()) e.preventDefault();
              }}
            >
              {Icon && (
                <Icon
                  size={14}
                  className={navStyles.tabIcon}
                  aria-hidden="true"
                />
              )}
              <span>{t(tab.labelKey)}</span>
            </NavLink>
          );
        })}
      </nav>
    </div>
  );
}
