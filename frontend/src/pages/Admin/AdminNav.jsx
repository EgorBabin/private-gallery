import { NavLink } from 'react-router-dom';
import { confirmLeave } from '@/hooks/useUnsavedGuard';
import { useI18n } from '@/i18n';
import styles from './Admin.module.css';

const TABS = [
  { to: '/admin', labelKey: 'admin.tabUsers', end: true },
  { to: '/admin/stats', labelKey: 'admin.tabStats' },
  { to: '/admin/logs', labelKey: 'admin.tabLogs' },
];

export default function AdminNav() {
  const { t } = useI18n();

  return (
    <nav className={styles.tabs} aria-label={t('admin.navAria')}>
      {TABS.map((tab) => (
        <NavLink
          key={tab.to}
          to={tab.to}
          end={tab.end}
          className={({ isActive }) =>
            isActive ? `${styles.tab} ${styles.tabActive}` : styles.tab
          }
          onClick={(e) => {
            if (!confirmLeave()) e.preventDefault();
          }}
        >
          {t(tab.labelKey)}
        </NavLink>
      ))}
    </nav>
  );
}
