import { useEffect, useRef } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
  'video[controls]:not([tabindex="-1"])',
  'audio[controls]:not([tabindex="-1"])',
].join(', ');

let lockedDialogCount = 0;
let savedBodyStyles = null;
const openDialogStack = [];

function lockBodyScroll() {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return;
  }
  if (lockedDialogCount === 0) {
    const { body, documentElement } = document;
    savedBodyStyles = {
      bodyOverflow: body.style.overflow,
      htmlOverflow: documentElement.style.overflow,
      bodyPaddingRight: body.style.paddingRight,
    };
    const scrollbarWidth =
      window.innerWidth - document.documentElement.clientWidth;
    body.style.overflow = 'hidden';
    documentElement.style.overflow = 'hidden';
    if (scrollbarWidth > 0) {
      body.style.paddingRight = `${scrollbarWidth}px`;
    }
  }
  lockedDialogCount += 1;
}

function unlockBodyScroll() {
  if (typeof document === 'undefined' || lockedDialogCount === 0) {
    return;
  }
  lockedDialogCount = Math.max(0, lockedDialogCount - 1);
  if (lockedDialogCount === 0 && savedBodyStyles) {
    const { body, documentElement } = document;
    body.style.overflow = savedBodyStyles.bodyOverflow;
    documentElement.style.overflow = savedBodyStyles.htmlOverflow;
    body.style.paddingRight = savedBodyStyles.bodyPaddingRight;
    savedBodyStyles = null;
  }
}

function getFocusableElements(container) {
  if (!container) return [];
  const nodes = Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR));
  return nodes.filter((el) => {
    if (!(el instanceof HTMLElement)) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    if (el.closest('[aria-hidden="true"]')) return false;
    if (el.offsetParent === null && el.getClientRects().length === 0) {
      return false;
    }
    return true;
  });
}

/**
 * Shared accessibility helper for modals, drawers, and overlays:
 * - Ref-counted body scroll lock (safe for nested/stacked dialogs)
 * - Focus trap on Tab / Shift+Tab
 * - Initial focus into dialog and restoration to previous activeElement on close
 * - Optional Escape handler gated by `canClose`
 */
export function useDialogA11y({
  open,
  containerRef,
  initialFocusRef = null,
  onClose,
  canClose = true,
  closeOnEscape = true,
  lockScroll = open,
  restoreFocus = true,
} = {}) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const canCloseRef = useRef(canClose);
  canCloseRef.current = canClose;
  const restoreFocusRef = useRef(restoreFocus);
  restoreFocusRef.current = restoreFocus;
  const shouldLockScroll = Boolean(lockScroll);
  const lockScrollRef = useRef(shouldLockScroll);
  lockScrollRef.current = shouldLockScroll;
  const previousFocusRef = useRef(null);

  useEffect(() => {
    if (!open || typeof document === 'undefined') {
      return undefined;
    }

    const dialogEntry = { containerRef };
    openDialogStack.push(dialogEntry);
    const isTopmostDialog = () =>
      openDialogStack.length > 0 &&
      openDialogStack[openDialogStack.length - 1] === dialogEntry;

    if (!previousFocusRef.current || !previousFocusRef.current.isConnected) {
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
    }

    const focusTimer = window.setTimeout(() => {
      if (!isTopmostDialog()) return;
      const container = containerRef?.current;
      if (!container) return;
      const explicit = initialFocusRef?.current;
      if (
        explicit instanceof HTMLElement &&
        explicit.isConnected &&
        !explicit.hasAttribute('disabled')
      ) {
        explicit.focus({ preventScroll: true });
        return;
      }
      if (
        document.activeElement instanceof HTMLElement &&
        container.contains(document.activeElement)
      ) {
        return;
      }
      const focusables = getFocusableElements(container);
      if (focusables.length > 0) {
        focusables[0].focus({ preventScroll: true });
      } else if (container instanceof HTMLElement) {
        if (!container.hasAttribute('tabindex')) {
          container.setAttribute('tabindex', '-1');
        }
        container.focus({ preventScroll: true });
      }
    }, 0);

    const onKeyDown = (event) => {
      if (event.defaultPrevented) return;
      if (!isTopmostDialog()) return;
      const container = containerRef?.current;
      if (!container) return;

      if (event.key === 'Escape' && closeOnEscape) {
        if (canCloseRef.current) {
          event.stopPropagation();
          onCloseRef.current?.();
        }
        return;
      }

      if (event.key !== 'Tab') {
        return;
      }

      const focusables = getFocusableElements(container);
      if (focusables.length === 0) {
        event.preventDefault();
        if (container instanceof HTMLElement) {
          container.focus({ preventScroll: true });
        }
        return;
      }

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;

      if (event.shiftKey) {
        if (
          active === first ||
          active === container ||
          !container.contains(active)
        ) {
          event.preventDefault();
          last.focus({ preventScroll: true });
        }
      } else if (active === last || !container.contains(active)) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
    };

    document.addEventListener('keydown', onKeyDown);

    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener('keydown', onKeyDown);
      const stackIdx = openDialogStack.lastIndexOf(dialogEntry);
      if (stackIdx !== -1) {
        openDialogStack.splice(stackIdx, 1);
      }
      if (restoreFocusRef.current) {
        const prev = previousFocusRef.current;
        previousFocusRef.current = null;
        if (prev && prev.isConnected && typeof prev.focus === 'function') {
          try {
            prev.focus({ preventScroll: true });
          } catch {
            // ignore focus restore failures
          }
        }
      } else if (!lockScrollRef.current) {
        previousFocusRef.current = null;
      }
    };
  }, [open, containerRef, initialFocusRef, closeOnEscape]);

  useEffect(() => {
    if (!shouldLockScroll || typeof document === 'undefined') {
      return undefined;
    }

    lockBodyScroll();

    return () => {
      unlockBodyScroll();
      previousFocusRef.current = null;
    };
  }, [shouldLockScroll]);
}
