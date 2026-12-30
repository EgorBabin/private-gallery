import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react';
import en from './en.js';
import ru from './ru.js';

export const UI_LANG_STORAGE_KEY = 'pg_ui_lang';
export const APP_CONFIG_API = '/api/app-config';
export const APP_CONFIG_TIMEOUT_MS = 2500;

const DICTIONARIES = { ru, en };
const MAX_APP_NAME_LEN = 80;
const MAX_APP_SHORT_NAME_LEN = 32;
const DEFAULT_SHORT_NAME_SLICE = 16;

const UNSAFE_CONFIG_CHARS_RE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;

const numberFormatters = new Map();

export function normalizeLanguage(val) {
  const clean = String(val ?? '')
    .trim()
    .toLowerCase();
  return clean === 'en' ? 'en' : 'ru';
}

function defaultAppNameForLang(lang) {
  return lang === 'en'
    ? en['common.appNameDefault']
    : ru['common.appNameDefault'];
}

function defaultAppShortNameForLang(lang) {
  return lang === 'en'
    ? en['common.appShortNameDefault']
    : ru['common.appShortNameDefault'];
}

function sanitizeConfigString(raw, maxLen) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(UNSAFE_CONFIG_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trim() : cleaned;
}

function readEnvDefaultLanguage() {
  const env = import.meta?.env || {};
  return normalizeLanguage(env.VITE_DEFAULT_LANGUAGE || 'ru');
}

function readStoredLanguage() {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const stored = window.localStorage.getItem(UI_LANG_STORAGE_KEY);
      if (stored) {
        return normalizeLanguage(stored);
      }
    } else if (typeof localStorage !== 'undefined') {
      const stored = localStorage.getItem(UI_LANG_STORAGE_KEY);
      if (stored) {
        return normalizeLanguage(stored);
      }
    }
  } catch {
    // ignore storage errors
  }
  return readEnvDefaultLanguage();
}

function writeStoredLanguage(lang) {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(UI_LANG_STORAGE_KEY, lang);
      return;
    }
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(UI_LANG_STORAGE_KEY, lang);
    }
  } catch {
    // ignore storage errors
  }
}

function readEnvAppMeta() {
  const env = import.meta?.env || {};
  const rawName = sanitizeConfigString(
    env.VITE_APP_NAME || env.VITE_NAME || '',
    MAX_APP_NAME_LEN,
  );
  const rawShort = sanitizeConfigString(
    env.VITE_APP_SHORT_NAME || '',
    MAX_APP_SHORT_NAME_LEN,
  );
  return { rawName, rawShort };
}

function resolveLocaleForLang(lang) {
  return normalizeLanguage(lang) === 'en' ? 'en-US' : 'ru-RU';
}

function buildState({ lang, customAppName = '', customAppShortName = '' }) {
  const safeLang = normalizeLanguage(lang);
  const appName = customAppName || defaultAppNameForLang(safeLang);
  const appShortName =
    customAppShortName ||
    (customAppName
      ? customAppName.slice(0, DEFAULT_SHORT_NAME_SLICE).trim()
      : defaultAppShortNameForLang(safeLang));
  return {
    lang: safeLang,
    locale: resolveLocaleForLang(safeLang),
    appName,
    appShortName,
  };
}

const initialEnv = readEnvAppMeta();
let customAppNameState = initialEnv.rawName;
let customAppShortNameState = initialEnv.rawShort;
let currentState = buildState({
  lang: readStoredLanguage(),
  customAppName: customAppNameState,
  customAppShortName: customAppShortNameState,
});

const listeners = new Set();

if (
  typeof window !== 'undefined' &&
  typeof window.addEventListener === 'function'
) {
  window.addEventListener('storage', (event) => {
    if (event.key !== UI_LANG_STORAGE_KEY) return;
    const nextLang = normalizeLanguage(event.newValue);
    if (nextLang === currentState.lang) return;
    commitState(
      buildState({
        lang: nextLang,
        customAppName: customAppNameState,
        customAppShortName: customAppShortNameState,
      }),
      { persistLang: false },
    );
  });
}

function applyNoTranslate(el) {
  if (!el) return;
  el.setAttribute?.('translate', 'no');
  el.classList?.add?.('notranslate');
}

function syncDocumentMeta(state) {
  if (typeof document === 'undefined') return;
  try {
    if (document.documentElement) {
      document.documentElement.lang = state.lang;
      applyNoTranslate(document.documentElement);
    }
    applyNoTranslate(document.body);
    applyNoTranslate(document.getElementById?.('root'));
    const contentLang = document.querySelector?.(
      'meta[http-equiv="Content-Language"]',
    );
    if (contentLang) {
      contentLang.setAttribute('content', state.lang);
    }
    const appleTitle = document.querySelector?.(
      'meta[name="apple-mobile-web-app-title"]',
    );
    if (appleTitle && state.appName) {
      appleTitle.setAttribute('content', state.appName);
    }
    const ogTitle = document.querySelector?.('meta[property="og:title"]');
    if (ogTitle && state.appName) {
      ogTitle.setAttribute('content', state.appName);
    }
    if (state.appName) {
      const currentTitle = String(document.title || '').trim();
      if (
        !currentTitle ||
        currentTitle === en['common.appNameDefault'] ||
        currentTitle === ru['common.appNameDefault'] ||
        currentTitle === '%VITE_APP_NAME%'
      ) {
        document.title = state.appName;
      }
    }
  } catch {
    // ignore DOM sync errors
  }
}

syncDocumentMeta(currentState);

function commitState(nextState, { persistLang = true } = {}) {
  const changed =
    nextState.lang !== currentState.lang ||
    nextState.locale !== currentState.locale ||
    nextState.appName !== currentState.appName ||
    nextState.appShortName !== currentState.appShortName;

  currentState = nextState;
  if (persistLang) {
    writeStoredLanguage(nextState.lang);
  }
  syncDocumentMeta(nextState);

  if (changed) {
    for (const listener of Array.from(listeners)) {
      try {
        listener();
      } catch {
        // individual listener error must not break others
      }
    }
  }
  return currentState;
}

export function translate(lang, key, params) {
  const safeLang = normalizeLanguage(lang);
  const dict = DICTIONARIES[safeLang] || DICTIONARIES.ru;
  const template = dict[key] ?? DICTIONARIES.ru[key] ?? String(key ?? '');

  if (!params || typeof params !== 'object') {
    return template;
  }

  return template.replace(PLACEHOLDER_RE, (match, name) => {
    if (!Object.prototype.hasOwnProperty.call(params, name)) {
      return match;
    }
    const val = params[name];
    return val === undefined || val === null ? match : String(val);
  });
}

function resolvePluralSuffix(lang, count) {
  const safeLang = normalizeLanguage(lang);
  const numeric = Math.abs(Number(count) || 0);

  if (safeLang === 'en') {
    return numeric === 1 ? 'one' : 'other';
  }

  const intVal = Math.trunc(numeric);
  const mod100 = intVal % 100;
  const mod10 = intVal % 10;
  if (mod10 === 1 && mod100 !== 11) {
    return 'one';
  }
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) {
    return 'few';
  }
  return 'many';
}

export function translatePlural(lang, baseKey, count, params) {
  const safeLang = normalizeLanguage(lang);
  const dict = DICTIONARIES[safeLang] || DICTIONARIES.ru;
  const suffix = resolvePluralSuffix(safeLang, count);
  const numericCount = Number.isFinite(Number(count)) ? Number(count) : 0;

  let resolvedKey = `${baseKey}_${suffix}`;
  if (!(resolvedKey in dict)) {
    const fallbackKey =
      safeLang === 'en' ? `${baseKey}_other` : `${baseKey}_many`;
    resolvedKey = fallbackKey in dict ? fallbackKey : baseKey;
  }

  const mergedParams =
    params && typeof params === 'object'
      ? { count: numericCount, ...params }
      : { count: numericCount };

  return translate(safeLang, resolvedKey, mergedParams);
}

export function getLang() {
  return currentState.lang;
}

export function getLocale(langOverride) {
  return langOverride
    ? resolveLocaleForLang(langOverride)
    : currentState.locale;
}

export function getAppName() {
  return currentState.appName;
}

export function getAppShortName() {
  return currentState.appShortName;
}

export function getI18nSnapshot() {
  return currentState;
}

export function subscribeI18n(listener) {
  if (typeof listener !== 'function') {
    return () => {};
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function t(key, params) {
  return translate(currentState.lang, key, params);
}

export function tp(baseKey, count, params) {
  return translatePlural(currentState.lang, baseKey, count, params);
}

export function formatNumber(value, langOverride) {
  const safeLang = langOverride
    ? normalizeLanguage(langOverride)
    : currentState.lang;
  const locale = resolveLocaleForLang(safeLang);
  let formatter = numberFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale);
    numberFormatters.set(locale, formatter);
  }
  const num = Number(value);
  return formatter.format(Number.isFinite(num) ? num : 0);
}

export function formatBytes(bytes, langOverride) {
  const safeLang = langOverride
    ? normalizeLanguage(langOverride)
    : currentState.lang;
  const size = Number(bytes);
  const unitB = translate(safeLang, 'common.unitB');
  if (!Number.isFinite(size) || size <= 0) {
    return `0 ${unitB}`;
  }
  if (size < 1024) {
    return `${Math.round(size)} ${unitB}`;
  }
  const kb = size / 1024;
  if (kb < 1024) {
    const unitKB = translate(safeLang, 'common.unitKB');
    return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} ${unitKB}`;
  }
  const mb = kb / 1024;
  if (mb < 1024) {
    const unitMB = translate(safeLang, 'common.unitMB');
    return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} ${unitMB}`;
  }
  const gb = mb / 1024;
  const unitGB = translate(safeLang, 'common.unitGB');
  return `${gb.toFixed(2)} ${unitGB}`;
}

export function applyAppConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') {
    return currentState;
  }

  const nextLang =
    cfg.language !== undefined
      ? normalizeLanguage(cfg.language)
      : currentState.lang;

  if (cfg.appName !== undefined) {
    const cleanName = sanitizeConfigString(cfg.appName, MAX_APP_NAME_LEN);
    customAppNameState =
      cleanName && cleanName !== defaultAppNameForLang(nextLang)
        ? cleanName
        : '';
  }

  if (cfg.appShortName !== undefined) {
    const cleanShort = sanitizeConfigString(
      cfg.appShortName,
      MAX_APP_SHORT_NAME_LEN,
    );
    customAppShortNameState =
      cleanShort && cleanShort !== defaultAppShortNameForLang(nextLang)
        ? cleanShort
        : '';
  } else if (cfg.appName !== undefined) {
    customAppShortNameState = '';
  }

  return commitState(
    buildState({
      lang: nextLang,
      customAppName: customAppNameState,
      customAppShortName: customAppShortNameState,
    }),
    { persistLang: cfg.language !== undefined },
  );
}

export function setLanguageLocal(lang) {
  const nextLang = normalizeLanguage(lang);
  return commitState(
    buildState({
      lang: nextLang,
      customAppName: customAppNameState,
      customAppShortName: customAppShortNameState,
    }),
    { persistLang: true },
  );
}

export async function refreshAppConfig({
  fetchImpl,
  signal,
  timeoutMs = APP_CONFIG_TIMEOUT_MS,
} = {}) {
  try {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return currentState;
    }
  } catch {
    // ignore navigator access errors
  }

  const doFetch =
    typeof fetchImpl === 'function'
      ? fetchImpl
      : typeof fetch === 'function'
        ? fetch
        : null;
  if (!doFetch) {
    return currentState;
  }

  const timeout = Number(timeoutMs);
  const hasTimeout = Number.isFinite(timeout) && timeout > 0;
  const localController = hasTimeout ? new AbortController() : null;
  let timer = null;
  let onExternalAbort = null;
  let onLocalAbort = null;

  if (localController) {
    if (signal?.aborted) {
      return currentState;
    }
    if (signal) {
      onExternalAbort = () => localController.abort();
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    timer = setTimeout(() => {
      localController.abort();
    }, timeout);
  }

  const effectiveSignal = localController ? localController.signal : signal;
  const abortSentinel = Symbol('aborted');
  const abortRace = localController
    ? new Promise((resolve) => {
        if (localController.signal.aborted) {
          resolve(abortSentinel);
          return;
        }
        onLocalAbort = () => resolve(abortSentinel);
        localController.signal.addEventListener('abort', onLocalAbort, {
          once: true,
        });
      })
    : null;

  try {
    const fetchPromise = Promise.resolve().then(() =>
      doFetch(APP_CONFIG_API, {
        credentials: 'omit',
        headers: { Accept: 'application/json' },
        signal: effectiveSignal,
      }),
    );
    // Avoid unhandled rejection if fetch rejects after abort timeout wins the race
    fetchPromise.catch(() => {});

    const res = abortRace
      ? await Promise.race([fetchPromise, abortRace])
      : await fetchPromise;
    if (res === abortSentinel || !res?.ok || effectiveSignal?.aborted) {
      return currentState;
    }

    const jsonPromise = Promise.resolve()
      .then(() => res.json())
      .catch(() => null);
    const data = abortRace
      ? await Promise.race([jsonPromise, abortRace])
      : await jsonPromise;
    if (
      data === abortSentinel ||
      !data ||
      typeof data !== 'object' ||
      effectiveSignal?.aborted
    ) {
      return currentState;
    }
    return applyAppConfig(data);
  } catch {
    return currentState;
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
    if (signal && onExternalAbort) {
      signal.removeEventListener('abort', onExternalAbort);
    }
    if (localController && onLocalAbort) {
      localController.signal.removeEventListener('abort', onLocalAbort);
    }
  }
}

const I18nConfigReadyContext = createContext(null);

export function I18nProvider({ children }) {
  const snap = useSyncExternalStore(
    subscribeI18n,
    getI18nSnapshot,
    getI18nSnapshot,
  );
  const [configReady, setConfigReady] = useState(
    () => typeof navigator !== 'undefined' && navigator.onLine === false,
  );

  useEffect(() => {
    syncDocumentMeta(snap);
  }, [snap]);

  useEffect(() => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setConfigReady(true);
      const handleRestored = () => {
        void refreshAppConfig({ timeoutMs: APP_CONFIG_TIMEOUT_MS });
      };
      if (typeof window !== 'undefined') {
        window.addEventListener('pg:network-restored', handleRestored, {
          once: true,
        });
        return () => {
          window.removeEventListener('pg:network-restored', handleRestored);
        };
      }
      return undefined;
    }

    const controller = new AbortController();
    let active = true;
    const readyTimer = setTimeout(() => {
      controller.abort();
      if (active) {
        setConfigReady(true);
      }
    }, APP_CONFIG_TIMEOUT_MS);

    void refreshAppConfig({
      signal: controller.signal,
      timeoutMs: APP_CONFIG_TIMEOUT_MS,
    }).finally(() => {
      clearTimeout(readyTimer);
      if (active) {
        setConfigReady(true);
      }
    });
    return () => {
      active = false;
      clearTimeout(readyTimer);
      controller.abort();
    };
  }, []);

  return createElement(
    I18nConfigReadyContext.Provider,
    { value: configReady },
    children,
  );
}

export function useI18n() {
  const ctxReady = useContext(I18nConfigReadyContext);
  const snap = useSyncExternalStore(
    subscribeI18n,
    getI18nSnapshot,
    getI18nSnapshot,
  );
  const configReady = ctxReady === null ? true : ctxReady;

  return useMemo(() => {
    const boundT = (key, params) => translate(snap.lang, key, params);
    const boundTp = (baseKey, count, params) =>
      translatePlural(snap.lang, baseKey, count, params);
    return {
      lang: snap.lang,
      locale: snap.locale,
      appName: snap.appName,
      appShortName: snap.appShortName,
      configReady,
      t: boundT,
      tp: boundTp,
      setLanguageLocal,
      refreshAppConfig,
    };
  }, [snap, configReady]);
}
