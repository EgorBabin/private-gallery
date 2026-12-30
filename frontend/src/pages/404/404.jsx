import { ArrowLeft } from 'lucide-react';
import BrandLogo from '@/components/BrandLogo/BrandLogo';
import { useTitle } from '@/hooks/useTitle';
import { useI18n } from '@/i18n';
import styles from './404.module.css';

export default function NotFound() {
  const { t } = useI18n();
  useTitle(t('notFound.pageTitle'));

  return (
    <main className={styles.page}>
      <section className={styles.card} aria-labelledby="not-found-title">
        <BrandLogo size={42} />
        <div className={styles.code} aria-hidden="true">
          404
        </div>
        <h1 id="not-found-title" className={styles.title}>
          {t('notFound.title')}
        </h1>
        <p className={styles.subtitle}>{t('notFound.subtitle')}</p>
        <a href="/" className={styles.backButton}>
          <ArrowLeft
            className={`${styles.backIcon} pg-icon-back`}
            aria-hidden="true"
          />
          <span>{t('common.backToGallery')}</span>
        </a>
      </section>
    </main>
  );
}
