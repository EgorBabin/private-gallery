import { useEffect } from 'react';
import { useWarnOnUnload } from '@/hooks/useWarnOnUnload';
import { t } from '@/i18n';

// Protects against losing unsaved changes:
// - closing/reloading tab uses native beforeunload confirmation;
// - in-app navigation calls confirmLeave().

let unsavedCount = 0;

export function confirmLeave() {
  if (unsavedCount === 0) {
    return true;
  }
  return window.confirm(t('common.unsavedConfirm'));
}

export function hasUnsavedChanges() {
  return unsavedCount > 0;
}

export function useUnsavedGuard(dirty) {
  useWarnOnUnload(dirty);

  useEffect(() => {
    if (!dirty) return undefined;
    unsavedCount += 1;
    return () => {
      unsavedCount = Math.max(0, unsavedCount - 1);
    };
  }, [dirty]);
}
