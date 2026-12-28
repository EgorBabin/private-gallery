import { useEffect } from 'react';
import { useI18n } from '@/i18n';

export function useTitle(title) {
  const { appName } = useI18n();

  useEffect(() => {
    const clean = typeof title === 'string' ? title.trim() : '';
    document.title =
      clean && clean !== appName ? `${clean} — ${appName}` : appName;
  }, [title, appName]);
}
