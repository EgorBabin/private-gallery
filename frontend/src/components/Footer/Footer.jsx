import { useI18n } from '@/i18n';
import styles from './Footer.module.css';

export default function Footer() {
  const { appName, t } = useI18n();

  return (
    <footer className={styles.footer}>
      <p>
        {t('common.footerRights', {
          year: new Date().getFullYear(),
          appName,
        })}
      </p>
    </footer>
  );
}
