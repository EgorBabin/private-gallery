import { useEffect } from 'react';

/*
 * When enabled is true, prompts the browser's native beforeunload confirmation
 * before closing or reloading the tab.
 */
export function useWarnOnUnload(enabled) {
  useEffect(() => {
    if (!enabled) return undefined;

    const handler = (e) => {
      e.preventDefault();
      e.returnValue = '';
    };

    window.addEventListener('beforeunload', handler);
    return () => {
      window.removeEventListener('beforeunload', handler);
    };
  }, [enabled]);
}
