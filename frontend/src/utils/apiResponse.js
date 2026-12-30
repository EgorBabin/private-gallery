import { t } from '../i18n/index.js';

export class ApiError extends Error {
  constructor(
    message,
    {
      status = 'error',
      httpStatus = 0,
      payload = null,
      code = null,
      retryAfterSec = null,
    } = {},
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.httpStatus = httpStatus;
    this.payload = payload;
    this.code = code ?? payload?.code ?? null;
    this.retryAfterSec =
      Number.isFinite(Number(retryAfterSec)) && Number(retryAfterSec) > 0
        ? Math.ceil(Number(retryAfterSec))
        : null;
  }
}

const SUCCESS_STATUSES = new Set(['success', 'ok', 'done']);
const INFO_STATUSES = new Set([
  'accepted',
  'queued',
  'processing',
  'running',
  'info',
]);
const WARNING_STATUSES = new Set(['warning']);
const ERROR_STATUSES = new Set(['error', 'fail', 'failed']);

const ERROR_CODE_KEYS = {
  ALBUM_NOT_FOUND: 'errors.codes.ALBUM_NOT_FOUND',
  DUPLICATE_PATH: 'errors.codes.DUPLICATE_PATH',
  LOW_DISK_SPACE: 'errors.codes.LOW_DISK_SPACE',
  VIDEO_SLOTS_FULL: 'errors.codes.VIDEO_SLOTS_FULL',
  QUOTA_REACHED: 'errors.codes.QUOTA_REACHED',
  PLACES_LIMIT_REACHED: 'errors.codes.PLACES_LIMIT_REACHED',
  TOKENS_LIMIT_REACHED: 'errors.codes.TOKENS_LIMIT_REACHED',
  FOLDER_BUSY: 'errors.codes.FOLDER_BUSY',
};

const RAW_SERVER_ERROR_KEYS = {
  'too many requests': 'errors.http429',
  'invalid csrf token': 'errors.invalidCsrf',
  'cross-site request blocked': 'errors.invalidCsrf',
  'invalid origin': 'errors.invalidCsrf',
  'invalid session': 'errors.sessionExpired',
  invalid_session: 'errors.sessionExpired',
  no_session: 'errors.sessionExpired',
  unauthorized: 'errors.sessionExpired',
  'request timeout': 'errors.serverTimeout',
  'invalid json body': 'errors.generic',
  forbidden: 'errors.accessDenied',
  internal: 'errors.generic',
  'internal error': 'errors.generic',
  'internal server error': 'errors.generic',
  'bad gateway': 'errors.http502',
  'service unavailable': 'errors.http503',
  'gateway timeout': 'errors.http504',
  'insufficient storage': 'errors.http507',
};

const FRIENDLY_HTTP_STATUS_KEYS = {
  401: 'errors.sessionExpired',
  408: 'errors.serverTimeout',
  413: 'errors.http413',
  429: 'errors.http429',
  502: 'errors.http502',
  503: 'errors.http503',
  504: 'errors.http504',
  507: 'errors.http507',
};

export function normalizeToastStatus(
  rawStatus,
  { ok = true, httpStatus = 0 } = {},
) {
  const status = String(rawStatus || '')
    .trim()
    .toLowerCase();

  if (SUCCESS_STATUSES.has(status)) {
    return 'success';
  }
  if (INFO_STATUSES.has(status)) {
    return 'info';
  }
  if (WARNING_STATUSES.has(status)) {
    return 'warning';
  }
  if (ERROR_STATUSES.has(status)) {
    return 'error';
  }

  if (ok) {
    return 'success';
  }
  if (httpStatus >= 500) {
    return 'error';
  }
  return 'warning';
}

export function parseRetryAfterSeconds(res) {
  if (res == null) {
    return null;
  }
  let raw = null;
  if (typeof res === 'string' || typeof res === 'number') {
    raw = res;
  } else if (typeof res.headers?.get === 'function') {
    raw = res.headers.get('retry-after');
  } else if (typeof res.getResponseHeader === 'function') {
    raw = res.getResponseHeader('retry-after');
  }
  if (raw == null) {
    return null;
  }
  const trimmed = String(raw).trim();
  if (!trimmed) {
    return null;
  }
  const asNum = Number(trimmed);
  if (Number.isFinite(asNum)) {
    if (asNum <= 0) {
      return null;
    }
    return Math.min(86_400, Math.max(1, Math.ceil(asNum)));
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const diffSec = Math.ceil((parsedDate - Date.now()) / 1000);
    if (diffSec > 0) {
      return Math.min(86_400, diffSec);
    }
  }
  return null;
}

export function normalizeServerErrorMessage(
  rawMessage,
  status,
  { code, retryAfterSec, fallback, isPartUpload = false } = {},
) {
  const httpStatus = Number(status) || 0;
  const raw = typeof rawMessage === 'string' ? rawMessage.trim() : '';
  const normalizedRaw = raw.toLowerCase();
  const normalizedCode =
    typeof code === 'string' ? code.trim().toUpperCase() : '';

  let resolved = '';

  if (normalizedCode && ERROR_CODE_KEYS[normalizedCode]) {
    resolved = t(ERROR_CODE_KEYS[normalizedCode]);
  } else if (
    normalizedRaw === 'payload too large' ||
    normalizedRaw === 'request entity too large'
  ) {
    resolved = t(isPartUpload ? 'errors.http413Part' : 'errors.http413');
  } else if (normalizedRaw && RAW_SERVER_ERROR_KEYS[normalizedRaw]) {
    resolved = t(RAW_SERVER_ERROR_KEYS[normalizedRaw]);
  } else if (normalizedRaw.startsWith('too many requests')) {
    resolved = t('errors.http429');
  } else if (raw) {
    resolved = raw;
  } else if (httpStatus === 413 && isPartUpload) {
    resolved = t('errors.http413Part');
  } else if (FRIENDLY_HTTP_STATUS_KEYS[httpStatus]) {
    resolved = t(FRIENDLY_HTTP_STATUS_KEYS[httpStatus]);
  } else if (typeof fallback === 'string' && fallback.trim()) {
    resolved = fallback.trim();
  } else if (httpStatus > 0) {
    resolved = t('errors.httpStatus', { status: httpStatus });
  } else {
    resolved = t('errors.generic');
  }

  const safeRetryAfter =
    Number.isFinite(Number(retryAfterSec)) && Number(retryAfterSec) > 0
      ? Math.ceil(Number(retryAfterSec))
      : null;

  if (httpStatus === 429 && safeRetryAfter) {
    const hint = t('errors.retryAfterSec', { seconds: safeRetryAfter });
    if (hint && !resolved.includes(hint)) {
      const sep = /[.!?…]$/.test(resolved) ? ' ' : '. ';
      return `${resolved}${sep}${hint}`;
    }
  }

  return resolved;
}

function pickRawMessage(payload) {
  if (!payload || typeof payload !== 'object') {
    return '';
  }

  return (
    (typeof payload.message === 'string' && payload.message.trim()) ||
    (typeof payload.error === 'string' && payload.error.trim()) ||
    ''
  );
}

export async function parseApiResponse(res, fallbackMessage) {
  const contentType = String(
    res.headers?.get?.('content-type') || '',
  ).toLowerCase();
  let data = null;

  if (contentType.includes('application/json')) {
    try {
      data = await res.json();
    } catch {
      data = null;
    }
  }

  const defaultMessage =
    fallbackMessage ||
    (res.ok
      ? t('errors.operationDone')
      : t('errors.httpStatus', { status: res.status }));
  const rawMessage = pickRawMessage(data);
  const status = normalizeToastStatus(data?.status, {
    ok: res.ok,
    httpStatus: res.status,
  });

  if (!res.ok) {
    const retryAfterSec = parseRetryAfterSeconds(res);
    const message = normalizeServerErrorMessage(rawMessage, res.status, {
      code: data?.code,
      retryAfterSec,
      fallback: defaultMessage,
    });
    throw new ApiError(message, {
      status,
      httpStatus: res.status,
      payload: data,
      code: data?.code ?? null,
      retryAfterSec,
    });
  }

  const message = rawMessage || defaultMessage;
  return { data, message, status };
}
