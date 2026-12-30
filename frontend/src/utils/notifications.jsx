import {
  AlertCircle,
  CheckCircle2,
  Info,
  LoaderCircle,
  TriangleAlert,
} from 'lucide-react';
import { sileo } from 'sileo';
import {
  ProgressToastBody,
  ProgressToastTitle,
} from '@/components/ProgressToast/ProgressToast';
import { t } from '@/i18n';
import { normalizeToastStatus } from '@/utils/apiResponse';
import { sanitizeDisplayText } from '@/utils/imageFormats';

const ICON_PROPS = {
  size: 20,
  strokeWidth: 2.2,
};

// Большая длительность нужна для Sileo 0.1.6: при duration === null
// библиотека отключает autopilot-раскрытие карточки. Тост всегда закрывается
// или заменяется финальным состоянием вручную по завершении задачи,
// а при уходе со страницы / смене папки принудительно закрывается в cleanup.
const ACTIVE_PROGRESS_DURATION_MS = 3_600_000;
const EXTERNAL_UNMOUNT_DEBOUNCE_MS = 60;

function iconByType(type) {
  if (type === 'success') {
    return <CheckCircle2 {...ICON_PROPS} />;
  }
  if (type === 'warning') {
    return <TriangleAlert {...ICON_PROPS} />;
  }
  if (type === 'error') {
    return <AlertCircle {...ICON_PROPS} />;
  }
  if (type === 'loading') {
    return <LoaderCircle {...ICON_PROPS} className="sileoSpin" />;
  }
  return <Info {...ICON_PROPS} />;
}

const TOAST_CALL = {
  success: sileo.success,
  error: sileo.error,
  warning: sileo.warning,
  info: sileo.info,
};

const SHORT_TITLE_KEY_BY_TYPE = {
  success: 'common.toastSuccess',
  warning: 'common.toastWarning',
  error: 'common.toastError',
  info: 'common.toastInfo',
  loading: 'common.toastLoading',
};

function shortTitleByType(type) {
  return t(SHORT_TITLE_KEY_BY_TYPE[type] || 'common.toastInfo');
}

let toastCounter = 0;

function nextToastId(prefix = 'loading') {
  toastCounter = (toastCounter + 1) % 1_000_000;
  return `${prefix}-${Date.now()}-${toastCounter}`;
}

export const sileoDefaultOptions = {
  fill: '#24344d',
  roundness: 16,
  styles: {
    title: 'sileoToastTitle',
    description: 'sileoToastDescription',
    button: 'sileoToastButton',
  },
};

export function notify({
  status = 'info',
  message = '',
  title,
  description,
  duration,
  icon,
} = {}) {
  const type = normalizeToastStatus(status, { ok: true });
  const defaultTitle = shortTitleByType(type);
  const resolvedTitle = sanitizeDisplayText(title || defaultTitle, 56);
  const resolvedDescription = sanitizeDisplayText(
    description ?? message ?? '',
    280,
  );
  const payload = {
    title: resolvedTitle || defaultTitle,
    description: resolvedDescription || undefined,
    duration,
    icon: icon ?? iconByType(type),
  };

  const run = TOAST_CALL[type] || TOAST_CALL.info;
  return run(payload);
}

export function notifyError(error, fallbackMessage) {
  const message =
    (error && typeof error.message === 'string' && error.message.trim()) ||
    fallbackMessage ||
    t('errors.generic');
  const status =
    (error && typeof error.status === 'string' && error.status) || 'error';

  return notify({ status, message });
}

export function notifyLoading(message) {
  return sileo.show({
    id: nextToastId('loading'),
    type: 'loading',
    title: shortTitleByType('loading'),
    description: sanitizeDisplayText(message || t('common.loadingShort'), 200),
    duration: null,
    icon: iconByType('loading'),
  });
}

function createProgressStore(initialState) {
  let state = { ...initialState };
  const listeners = new Set();
  let mountCount = 0;
  let hasEverMounted = false;
  let unmountTimer = null;
  let onExternalUnmount = null;

  return {
    getSnapshot() {
      return state;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(patch) {
      state = { ...state, ...patch };
      for (const listener of listeners) {
        listener();
      }
    },
    setOnExternalUnmount(callback) {
      onExternalUnmount = callback;
    },
    markMounted(isMounted) {
      if (isMounted) {
        mountCount += 1;
        hasEverMounted = true;
        if (unmountTimer !== null) {
          clearTimeout(unmountTimer);
          unmountTimer = null;
        }
        return;
      }

      mountCount = Math.max(0, mountCount - 1);
      if (!hasEverMounted || mountCount > 0) {
        return;
      }
      if (unmountTimer !== null) {
        clearTimeout(unmountTimer);
      }
      // Задержка 60 мс фильтрует синхронный цикл unmount/remount в StrictMode
      // и перекрытие headerLayer.prev/current в Sileo, фиксируя ручной свайп.
      unmountTimer = window.setTimeout(() => {
        unmountTimer = null;
        if (mountCount === 0 && typeof onExternalUnmount === 'function') {
          onExternalUnmount();
        }
      }, EXTERNAL_UNMOUNT_DEBOUNCE_MS);
    },
    clearUnmountTimer() {
      if (unmountTimer !== null) {
        clearTimeout(unmountTimer);
        unmountTimer = null;
      }
    },
    isMounted() {
      return mountCount > 0;
    },
  };
}

/**
 * Реактивный Sileo-тост прогресса без мерцания:
 * - обновляет проценты, скорость, ETA и GPU-полосу через useSyncExternalStore;
 * - ручное смахивание или кнопка «Скрыть» прячут только активную карточку
 *   прогресса, НЕ прерывая загрузку, фоновый опрос и обновление галереи;
 * - при завершении всегда показывает свежий финальный тост с новым id,
 *   исключая гонку с 600ms EXIT_DURATION таймером Sileo.
 */
export function createProgressToast({
  titleText,
  detail,
  phase = 'transfer',
  guidance = '',
  total = 1,
  onCancel,
} = {}) {
  const id = nextToastId('upload');
  const store = createProgressStore({
    titleText: titleText ?? t('upload.toastTitle'),
    detail: detail ?? t('upload.detailPreparing'),
    phase,
    guidance,
    percent: 0,
    indeterminate: false,
    current: 1,
    total,
    fileName: '',
    bytesLoaded: 0,
    bytesTotal: 0,
    speedBytesPerSec: 0,
    etaSec: null,
    retryHint: '',
  });

  const titleNode = <ProgressToastTitle store={store} />;
  const descriptionNode = <ProgressToastBody store={store} />;
  const externalDismissListeners = new Set();
  let closed = false;
  let uiHidden = false;
  let externallyDismissed = false;

  store.setOnExternalUnmount(() => {
    if (closed || uiHidden || externallyDismissed) {
      return;
    }
    externallyDismissed = true;
    uiHidden = true;
    for (const listener of Array.from(externalDismissListeners)) {
      listener();
    }
  });

  let activeType = phase === 'server_processing' ? 'success' : 'info';
  let activeIconType = phase === 'server_processing' ? 'success' : 'loading';

  const showActive = (button, { type, iconType } = {}) => {
    if (closed || uiHidden) return;
    if (type) activeType = type;
    if (iconType) activeIconType = iconType;
    sileo.show({
      id,
      type: activeType,
      title: titleNode,
      description: descriptionNode,
      icon: iconByType(activeIconType),
      duration: ACTIVE_PROGRESS_DURATION_MS,
      autopilot: { expand: 0, collapse: 0 },
      button,
    });
  };

  showActive(
    typeof onCancel === 'function'
      ? { title: t('common.cancelAction'), onClick: onCancel }
      : undefined,
  );

  return {
    id,
    update(patch) {
      if (closed) return;
      store.set(patch);
    },
    setButton(button, options) {
      showActive(button, options);
    },
    hide() {
      if (closed || uiHidden) return;
      uiHidden = true;
      store.clearUnmountTimer();
      sileo.dismiss(id);
    },
    isClosed() {
      return closed;
    },
    isDismissed() {
      return closed || uiHidden || externallyDismissed;
    },
    onExternalDismiss(listener) {
      if (typeof listener !== 'function') {
        return () => {};
      }
      externalDismissListeners.add(listener);
      return () => externalDismissListeners.delete(listener);
    },
    finish({ status = 'success', title, message = '', duration } = {}) {
      if (closed) return;
      closed = true;
      uiHidden = true;
      store.clearUnmountTimer();
      externalDismissListeners.clear();
      sileo.dismiss(id);

      const type = normalizeToastStatus(status, { ok: status !== 'error' });
      const defaultTitle = shortTitleByType(type);
      const resolvedTitle =
        sanitizeDisplayText(title || defaultTitle, 56) || defaultTitle;
      const resolvedDescription = sanitizeDisplayText(message, 280);

      sileo.show({
        id: nextToastId('result'),
        type,
        title: resolvedTitle,
        description: resolvedDescription || undefined,
        icon: iconByType(type),
        duration: duration ?? 6000,
        button: undefined,
      });
    },
    dismiss() {
      if (closed) return;
      closed = true;
      uiHidden = true;
      store.clearUnmountTimer();
      externalDismissListeners.clear();
      sileo.dismiss(id);
    },
  };
}
