import {
  getLang,
  getLocale,
  normalizeLanguage,
  translate,
} from '../i18n/index.js';

const dateTimeFormatters = new Map();
const shortDateFormatters = new Map();
const longDateFormatters = new Map();
const longDateTimeFormatters = new Map();
const relativeFormatters = new Map();

const UNITS = [
  ['year', 365 * 24 * 3600],
  ['month', 30 * 24 * 3600],
  ['week', 7 * 24 * 3600],
  ['day', 24 * 3600],
  ['hour', 3600],
  ['minute', 60],
];

function resolveLang(langOverride) {
  return langOverride ? normalizeLanguage(langOverride) : getLang();
}

function getCachedFormatter(cache, key, factory) {
  let fmt = cache.get(key);
  if (!fmt) {
    fmt = factory();
    cache.set(key, fmt);
  }
  return fmt;
}

function isMissingTimeValue(value) {
  return value === null || value === undefined || value === '';
}

export function formatDateTime(value, langOverride) {
  if (isMissingTimeValue(value)) return '—';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const locale = getLocale(resolveLang(langOverride));
  const fmt = getCachedFormatter(
    dateTimeFormatters,
    locale,
    () =>
      new Intl.DateTimeFormat(locale, {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }),
  );
  return fmt.format(date);
}

export function formatShortDate(value, langOverride) {
  if (isMissingTimeValue(value)) return '—';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const locale = getLocale(resolveLang(langOverride));
  const fmt = getCachedFormatter(
    shortDateFormatters,
    locale,
    () =>
      new Intl.DateTimeFormat(locale, {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }),
  );
  return fmt.format(date);
}

export function formatLongDate(value, langOverride) {
  if (isMissingTimeValue(value)) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const locale = getLocale(resolveLang(langOverride));
  const fmt = getCachedFormatter(
    longDateFormatters,
    locale,
    () =>
      new Intl.DateTimeFormat(locale, {
        day: 'numeric',
        month: 'long',
        year: 'numeric',
      }),
  );
  return fmt.format(date);
}

export function formatLongDateTime(value, langOverride) {
  if (isMissingTimeValue(value)) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const locale = getLocale(resolveLang(langOverride));
  const fmt = getCachedFormatter(
    longDateTimeFormatters,
    locale,
    () =>
      new Intl.DateTimeFormat(locale, {
        day: 'numeric',
        month: 'long',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }),
  );
  return fmt.format(date);
}

export function formatRelative(value, langOverride) {
  const lang = resolveLang(langOverride);
  if (isMissingTimeValue(value)) return translate(lang, 'time.never');
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const diffSec = Math.round((date.getTime() - Date.now()) / 1000);
  if (Math.abs(diffSec) < 60) {
    return translate(lang, 'time.justNow');
  }
  const relFmt = getCachedFormatter(
    relativeFormatters,
    lang,
    () => new Intl.RelativeTimeFormat(lang, { numeric: 'auto' }),
  );
  for (const [unit, seconds] of UNITS) {
    if (Math.abs(diffSec) >= seconds) {
      return relFmt.format(Math.round(diffSec / seconds), unit);
    }
  }
  return translate(lang, 'time.justNow');
}
