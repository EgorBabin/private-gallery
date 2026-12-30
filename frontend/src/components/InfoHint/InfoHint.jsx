import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { HelpCircle } from 'lucide-react';
import { useI18n } from '@/i18n';
import styles from './InfoHint.module.css';

const VIEWPORT_MARGIN = 12;
const POPOVER_GAP = 8;
const HOVER_CLOSE_GRACE_MS = 140;
const INFO_HINT_OPEN_EVENT = 'pg:infohint-open';

export default function InfoHint({
  text,
  label,
  align = 'auto',
  className = '',
}) {
  const { t } = useI18n();
  const popoverId = useId();
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState(null);

  const rootRef = useRef(null);
  const triggerRef = useRef(null);
  const popoverRef = useRef(null);
  const pinnedRef = useRef(false);
  const openedByHoverRef = useRef(false);
  const closeTimerRef = useRef(null);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const notifyOthersOpen = useCallback(() => {
    if (typeof window === 'undefined') return;
    try {
      window.dispatchEvent(
        new CustomEvent(INFO_HINT_OPEN_EVENT, {
          detail: { instanceId: popoverId },
        }),
      );
    } catch {
      // ignore CustomEvent errors in non-browser environments
    }
  }, [popoverId]);

  const closeHint = useCallback(() => {
    clearCloseTimer();
    pinnedRef.current = false;
    openedByHoverRef.current = false;
    setOpen(false);
  }, [clearCloseTimer]);

  const scheduleHoverClose = useCallback(() => {
    clearCloseTimer();
    if (pinnedRef.current) return;
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      if (!pinnedRef.current) {
        openedByHoverRef.current = false;
        setOpen(false);
      }
    }, HOVER_CLOSE_GRACE_MS);
  }, [clearCloseTimer]);

  useEffect(() => {
    return () => {
      clearCloseTimer();
    };
  }, [clearCloseTimer]);

  const updatePosition = useCallback(
    ({ closeIfOffscreen = false } = {}) => {
      const triggerEl = triggerRef.current;
      const popoverEl = popoverRef.current;
      if (!triggerEl || !popoverEl || typeof window === 'undefined') {
        return;
      }

      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const triggerRect = triggerEl.getBoundingClientRect();

      if (
        closeIfOffscreen &&
        ((triggerRect.width === 0 && triggerRect.height === 0) ||
          triggerRect.bottom < 0 ||
          triggerRect.top > vh ||
          triggerRect.right < 0 ||
          triggerRect.left > vw)
      ) {
        closeHint();
        return;
      }

      const popRect = popoverEl.getBoundingClientRect();
      const fallbackWidth = Math.min(
        280,
        Math.max(120, vw - VIEWPORT_MARGIN * 2),
      );
      const width = popRect.width > 0 ? popRect.width : fallbackWidth;
      const height = popRect.height > 0 ? popRect.height : 48;

      let idealLeft;
      if (align === 'start' || align === 'left') {
        idealLeft = triggerRect.left;
      } else if (align === 'end' || align === 'right') {
        idealLeft = triggerRect.right - width;
      } else {
        idealLeft = triggerRect.left + triggerRect.width / 2 - width / 2;
      }

      const maxLeft = Math.max(VIEWPORT_MARGIN, vw - width - VIEWPORT_MARGIN);
      const left = Math.round(
        Math.min(Math.max(idealLeft, VIEWPORT_MARGIN), maxLeft),
      );

      const spaceBelow = vh - triggerRect.bottom - VIEWPORT_MARGIN;
      const spaceAbove = triggerRect.top - VIEWPORT_MARGIN;
      const placement =
        spaceBelow >= height + POPOVER_GAP || spaceBelow >= spaceAbove
          ? 'bottom'
          : 'top';

      const rawTop =
        placement === 'top'
          ? triggerRect.top - height - POPOVER_GAP
          : triggerRect.bottom + POPOVER_GAP;
      const maxTop = Math.max(VIEWPORT_MARGIN, vh - height - VIEWPORT_MARGIN);
      const top = Math.round(
        Math.min(Math.max(rawTop, VIEWPORT_MARGIN), maxTop),
      );

      setCoords((prev) =>
        prev &&
        prev.left === left &&
        prev.top === top &&
        prev.placement === placement
          ? prev
          : { left, top, placement },
      );
    },
    [align, closeHint],
  );

  useLayoutEffect(() => {
    if (!open) {
      setCoords(null);
      return;
    }
    updatePosition();
  }, [open, text, updatePosition]);

  useEffect(() => {
    if (!open) return undefined;

    let rafId = null;
    let ignoreNextFocusOut = false;
    let ignoreFocusOutTimer = null;

    const clearIgnoreFocusOut = () => {
      ignoreNextFocusOut = false;
      if (ignoreFocusOutTimer !== null) {
        window.clearTimeout(ignoreFocusOutTimer);
        ignoreFocusOutTimer = null;
      }
    };

    const scheduleReposition = (closeIfOffscreen) => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        updatePosition({ closeIfOffscreen });
      });
    };

    const onOutsidePointerDown = (event) => {
      const target = event.target;
      if (
        rootRef.current?.contains(target) ||
        triggerRef.current?.contains(target) ||
        popoverRef.current?.contains(target)
      ) {
        if (popoverRef.current?.contains(target)) {
          ignoreNextFocusOut = true;
          if (ignoreFocusOutTimer !== null) {
            window.clearTimeout(ignoreFocusOutTimer);
          }
          ignoreFocusOutTimer = window.setTimeout(() => {
            ignoreFocusOutTimer = null;
            ignoreNextFocusOut = false;
          }, 0);
        }
        return;
      }
      closeHint();
    };

    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        const shouldRestoreFocus = !openedByHoverRef.current;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        closeHint();
        if (shouldRestoreFocus) {
          triggerRef.current?.focus?.();
        }
      }
    };

    const onOtherHintOpen = (event) => {
      if (event?.detail?.instanceId !== popoverId) {
        closeHint();
      }
    };

    const onFocusOut = (event) => {
      if (ignoreNextFocusOut) {
        clearIgnoreFocusOut();
        return;
      }
      const nextTarget = event.relatedTarget;
      if (
        nextTarget &&
        (rootRef.current?.contains(nextTarget) ||
          popoverRef.current?.contains(nextTarget))
      ) {
        return;
      }
      closeHint();
    };

    const onResize = () => scheduleReposition(false);
    const onScroll = () => scheduleReposition(true);

    const rootEl = rootRef.current;
    const popoverEl = popoverRef.current;

    document.addEventListener('pointerdown', onOutsidePointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener(INFO_HINT_OPEN_EVENT, onOtherHintOpen);
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onScroll, true);
    rootEl?.addEventListener('focusout', onFocusOut);
    popoverEl?.addEventListener('focusout', onFocusOut);

    return () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      clearIgnoreFocusOut();
      document.removeEventListener('pointerdown', onOutsidePointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener(INFO_HINT_OPEN_EVENT, onOtherHintOpen);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onScroll, true);
      rootEl?.removeEventListener('focusout', onFocusOut);
      popoverEl?.removeEventListener('focusout', onFocusOut);
    };
  }, [open, popoverId, closeHint, updatePosition]);

  const handleTriggerClick = useCallback(
    (event) => {
      event.stopPropagation();
      event.preventDefault();
      clearCloseTimer();

      if (open && pinnedRef.current) {
        pinnedRef.current = false;
        openedByHoverRef.current = false;
        setOpen(false);
        return;
      }

      pinnedRef.current = true;
      openedByHoverRef.current = false;
      notifyOthersOpen();
      setOpen(true);
    },
    [clearCloseTimer, notifyOthersOpen, open],
  );

  const handlePointerEnter = useCallback(
    (event) => {
      if (event.pointerType !== 'mouse') return;
      clearCloseTimer();
      if (!pinnedRef.current) {
        openedByHoverRef.current = true;
      }
      notifyOthersOpen();
      setOpen(true);
    },
    [clearCloseTimer, notifyOthersOpen],
  );

  const handlePointerLeave = useCallback(
    (event) => {
      if (event.pointerType !== 'mouse') return;
      scheduleHoverClose();
    },
    [scheduleHoverClose],
  );

  const handlePopoverPointerEnter = useCallback(
    (event) => {
      if (event.pointerType !== 'mouse') return;
      clearCloseTimer();
    },
    [clearCloseTimer],
  );

  const handlePopoverPointerLeave = useCallback(
    (event) => {
      if (event.pointerType !== 'mouse') return;
      scheduleHoverClose();
    },
    [scheduleHoverClose],
  );

  const handlePopoverClick = useCallback((event) => {
    event.stopPropagation();
    event.preventDefault();
  }, []);

  if (text == null || (typeof text === 'string' && !text.trim())) {
    return null;
  }

  const ariaLabel =
    (typeof label === 'string' && label.trim()) || t('common.moreInfo');

  return (
    <span
      ref={rootRef}
      className={[styles.root, className].filter(Boolean).join(' ')}
    >
      <button
        ref={triggerRef}
        type="button"
        className={[styles.trigger, open ? styles.triggerOpen : '']
          .filter(Boolean)
          .join(' ')}
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-describedby={open ? popoverId : undefined}
        aria-label={ariaLabel}
        onClick={handleTriggerClick}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
      >
        <HelpCircle size={13} className={styles.icon} aria-hidden="true" />
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            id={popoverId}
            role="tooltip"
            className={[
              styles.popover,
              coords ? styles.popoverReady : '',
              coords?.placement === 'top'
                ? styles.popoverTop
                : styles.popoverBottom,
            ]
              .filter(Boolean)
              .join(' ')}
            style={
              coords
                ? { top: `${coords.top}px`, left: `${coords.left}px` }
                : { top: '-9999px', left: '-9999px' }
            }
            onClick={handlePopoverClick}
            onPointerEnter={handlePopoverPointerEnter}
            onPointerLeave={handlePopoverPointerLeave}
          >
            {text}
          </div>,
          document.body,
        )}
    </span>
  );
}
