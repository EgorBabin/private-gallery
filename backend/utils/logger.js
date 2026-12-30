import useragent from 'express-useragent';
import {
    categoryOf,
    cleanDetails,
    outcomeOf,
    writeAuditLog,
} from './auditLog.js';

// роутер
// logAction(req, 'Создание чего-то важного', { someId: 123 })
// logAction(req, 'Шумное событие', '', { notify: false }) // без Telegram
// Всё, что делает вошедший пользователь, и всё с notify сохраняется в журнал
// (таблица audit_log, страница «Журнал»); category/meta — для фильтров и
// статистики, по умолчанию категория определяется по пути запроса.
//
// Журнал пишется в stdout (Docker ротирует его сам, см. docker-compose.yaml),
// в Telegram уходят только важные события с ограничением частоты.

const AUTH_ROUTE_RE = /^\/api\/(?:google|yandex|telegram)(?:\/|$)/i;
const EMAIL_ADDRESS_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const IPV4_ADDRESS_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const IPV6_ADDRESS_RE =
    /\b(?:(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){0,6}:(?::|[0-9a-f]{1,4})(?::[0-9a-f]{1,4}){0,5})(?:%[0-9a-z._-]+)?\b/gi;
const ALBUM_OR_MEDIA_PATH_RE =
    /\b(?:(?:preview|original_photo|original_video|screen-\d+|video_\d+|processing)\/)?\d{4}\/[A-Za-z0-9_-]+(?:\/[^\s|;,)]*)?/g;
const SENSITIVE_QUERY_KEYS = new Set([
    'code',
    'state',
    'hash',
    'auth_date',
    'access_token',
    'refresh_token',
    'id_token',
    'token',
    'upload_token',
    'grant',
    'bearer',
    'authorization',
    'api_key',
    'apikey',
    'id',
    'first_name',
    'last_name',
    'username',
    'photo_url',
    'endpoint',
    'p256dh',
    'auth',
    'password',
    'secret',
    'code_verifier',
    'nonce',
    'client_secret',
]);

const UPLOAD_TOKEN_VALUE_RE = /pg_up_[A-Za-z0-9_-]{8,}/g;
const BEARER_AUTH_RE = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const AUTH_HEADER_KV_RE =
    /("authorization"\s*:\s*")([^"]*)(")|(\bauthorization\s*[:=]\s*)([^\s,;]+)/gi;
const PUSH_ENDPOINT_URL_RE =
    /(https:\/\/(?:fcm\.googleapis\.com|android\.googleapis\.com|(?:[a-z0-9-]+\.)*(?:push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com|webpush\.opera\.com|push\.samsungosp\.com)))\/[^\s"'<>)]+/gi;
const SIGNED_COOKIE_RE =
    /\bs(?:%3A|:)[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_%+/=-]{16,}/gi;
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

const MAX_UA_PARSE_LEN = 512;
const TELEGRAM_MIN_INTERVAL_MS = 3100;
const TELEGRAM_MAX_RETRY_AFTER_MS = 60 * 1000;
const TELEGRAM_QUEUE_LIMIT = 30;
const TELEGRAM_TIMEOUT_MS = 5000;
const TELEGRAM_MAX_MESSAGE_LEN = 4096;

export function stripLogControlChars(input) {
    if (input === undefined || input === null) {
        return '';
    }
    const cleaned = String(input).replace(ANSI_ESCAPE_RE, '');
    let out = '';
    for (let i = 0; i < cleaned.length; i += 1) {
        const code = cleaned.charCodeAt(i);
        if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
            out += ' ';
        } else {
            out += cleaned[i];
        }
    }
    return out;
}

export function redactSecrets(input) {
    if (input === undefined || input === null) {
        return '';
    }
    return String(input)
        .replace(UPLOAD_TOKEN_VALUE_RE, '[REDACTED]')
        .replace(BEARER_AUTH_RE, 'Bearer [REDACTED]')
        .replace(AUTH_HEADER_KV_RE, (match, p1, p2, p3, p4) => {
            void match;
            void p2;
            if (p1) {
                return `${p1}[REDACTED]${p3}`;
            }
            return `${p4}[REDACTED]`;
        })
        .replace(PUSH_ENDPOINT_URL_RE, '$1/[REDACTED]')
        .replace(SIGNED_COOKIE_RE, '[REDACTED]');
}

export function formatSafeError(err) {
    const raw =
        err && typeof err === 'object' && 'message' in err
            ? err.message
            : String(err ?? 'unknown');
    return stripLogControlChars(redactSecrets(raw)).slice(0, 500);
}

function safeJsonStringify(value) {
    try {
        return JSON.stringify(value);
    } catch {
        return '"[Unserializable]"';
    }
}

function hasExtraContent(extra) {
    if (extra === undefined || extra === null || extra === '') {
        return false;
    }
    if (typeof extra === 'string') {
        return extra.length > 0;
    }
    if (typeof extra === 'object') {
        return Object.keys(extra).length > 0;
    }
    return true;
}

function sanitizeMetaForLog(meta) {
    if (!meta || typeof meta !== 'object') {
        return meta;
    }
    try {
        const serialized = JSON.stringify(meta, (key, value) => {
            if (
                /^(?:authorization|token|upload_token|bearer|endpoint|p256dh|auth|password|secret|code_verifier|nonce|client_secret)$/i.test(
                    key,
                )
            ) {
                return '[REDACTED]';
            }
            if (typeof value === 'string') {
                return stripLogControlChars(redactSecrets(value));
            }
            return value;
        });
        return JSON.parse(serialized);
    } catch {
        return null;
    }
}

const telegramQueue = [];
let telegramDropped = 0;
let telegramPumping = false;

function parseRequestUa(req) {
    const raw = String(req?.headers?.['user-agent'] || '').slice(
        0,
        MAX_UA_PARSE_LEN,
    );
    return useragent.parse(raw);
}

function getDeviceTypeFromUa(ua) {
    return ua?.isMobile ? 'Mobile' : 'PC';
}

function describeDeviceFromUa(ua) {
    const parts = [ua?.isMobile ? 'Телефон' : 'Компьютер'];
    if (ua?.browser && ua.browser !== 'unknown') {
        parts.push(ua.browser);
    }
    if (ua?.os && ua.os !== 'unknown') {
        parts.push(ua.os);
    }
    return parts.join(' · ');
}

function sleep(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

function truncateTelegramHtmlSafe(text, maxLen = TELEGRAM_MAX_MESSAGE_LEN) {
    const str = String(text ?? '');
    if (str.length <= maxLen) {
        return str;
    }
    // Если сообщение длиннее лимита Telegram, обрезаем с запасом и закрываем
    // потенциально незакрытые <b>/<i> теги, чтобы Telegram HTML parser не отклонил его.
    let cut = str.slice(0, maxLen - 16);
    const lastLt = cut.lastIndexOf('<');
    const lastGt = cut.lastIndexOf('>');
    if (lastLt > lastGt) {
        cut = cut.slice(0, lastLt);
    }
    const openB = (cut.match(/<b>/g) || []).length;
    const closeB = (cut.match(/<\/b>/g) || []).length;
    const openI = (cut.match(/<i>/g) || []).length;
    const closeI = (cut.match(/<\/i>/g) || []).length;
    let suffix = '…';
    if (openI > closeI) {
        suffix += '</i>';
    }
    if (openB > closeB) {
        suffix += '</b>';
    }
    return `${cut}${suffix}`;
}

export function isTelegramNotifyEnabled(env = process.env) {
    const botToken = String(env?.TG_BOT_TOKEN || '').trim();
    const chatId = String(env?.TG_CHAT_ID || '').trim();
    if (!botToken || !chatId) {
        return false;
    }
    const rawFlag = String(env?.TG_NOTIFY_ENABLED ?? '')
        .trim()
        .toLowerCase();
    if (['false', '0', 'no', 'off'].includes(rawFlag)) {
        return false;
    }
    return true;
}

export function shouldIncludeTelegramPii(env = process.env) {
    return (
        String(env?.TG_LOG_INCLUDE_PII || '')
            .trim()
            .toLowerCase() === 'true'
    );
}

export function redactPiiForTelegram(input) {
    return stripLogControlChars(redactSecrets(String(input ?? '')))
        .replace(EMAIL_ADDRESS_RE, '[email]')
        .replace(IPV4_ADDRESS_RE, '[ip]')
        .replace(IPV6_ADDRESS_RE, '[ip]')
        .replace(ALBUM_OR_MEDIA_PATH_RE, '[path]');
}

async function postToTelegram({ message, botToken, chatId }) {
    const safeText = truncateTelegramHtmlSafe(
        message,
        TELEGRAM_MAX_MESSAGE_LEN,
    );
    const res = await fetch(
        `https://api.telegram.org/bot${botToken}/sendMessage`,
        {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_id: chatId,
                text: safeText,
                parse_mode: 'HTML',
            }),
            signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
        },
    );

    if (res.ok) {
        return 0;
    }

    const body = await res.json().catch(() => null);
    const rawRetryAfterSec = Number(body?.parameters?.retry_after) || 0;
    const retryAfterMs = Math.min(
        Math.max(0, rawRetryAfterSec) * 1000,
        TELEGRAM_MAX_RETRY_AFTER_MS,
    );
    console.error(
        'Telegram отклонил сообщение:',
        res.status,
        stripLogControlChars(body?.description || ''),
    );
    return retryAfterMs;
}

async function pumpTelegramQueue() {
    if (telegramPumping) {
        return;
    }
    telegramPumping = true;

    try {
        while (telegramQueue.length > 0) {
            const item = telegramQueue.shift();
            let { message } = item;
            if (telegramDropped > 0) {
                const notice = `\n\n<i>Пропущено уведомлений: ${telegramDropped}</i>`;
                message = `${truncateTelegramHtmlSafe(
                    message,
                    TELEGRAM_MAX_MESSAGE_LEN - notice.length,
                )}${notice}`;
                telegramDropped = 0;
            }

            let pauseMs = TELEGRAM_MIN_INTERVAL_MS;
            try {
                pauseMs = Math.max(
                    pauseMs,
                    await postToTelegram({ ...item, message }),
                );
            } catch (err) {
                console.error(
                    'Ошибка отправки в Telegram:',
                    formatSafeError(err),
                );
            }
            await sleep(pauseMs);
        }
    } finally {
        telegramPumping = false;
    }
}

function sendToTelegram(message, env = process.env) {
    if (!isTelegramNotifyEnabled(env)) {
        return;
    }

    const botToken = String(env?.TG_BOT_TOKEN || '').trim();
    const chatId = String(env?.TG_CHAT_ID || '').trim();

    if (telegramQueue.length >= TELEGRAM_QUEUE_LIMIT) {
        telegramDropped += 1;
        return;
    }

    telegramQueue.push({ message, botToken, chatId });
    void pumpTelegramQueue();
}

function escapeTelegramHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

export function sanitizeOriginalUrl(rawUrl) {
    const raw = stripLogControlChars(redactSecrets(String(rawUrl ?? '')));
    const qIdx = raw.indexOf('?');
    const pathnameRaw = qIdx === -1 ? raw : raw.slice(0, qIdx);
    const query = qIdx === -1 ? '' : raw.slice(qIdx + 1);

    const pathname = redactSecrets(
        (pathnameRaw || '/').replace(
            /^\/+(api\/(?:share|drop)\/|(?:share|drop)\/)[^/]+/i,
            '/$1[REDACTED]',
        ),
    );

    if (!query) {
        return pathname;
    }

    const params = new URLSearchParams(query);
    if (!params.size) {
        return pathname;
    }

    const sanitizedParams = new URLSearchParams();
    for (const [key, value] of params.entries()) {
        const normalizedKey = String(key).toLowerCase();
        if (SENSITIVE_QUERY_KEYS.has(normalizedKey)) {
            sanitizedParams.append(key, '[REDACTED]');
            continue;
        }
        sanitizedParams.append(key, redactSecrets(value));
    }

    return `${pathname}?${sanitizedParams.toString()}`;
}

function shouldSendUrlToTelegram(pathname) {
    return !AUTH_ROUTE_RE.test(String(pathname || ''));
}

export function resolveLogOutcome(action, explicitOutcome) {
    if (explicitOutcome === 'ok' || explicitOutcome === 'fail') {
        return explicitOutcome;
    }
    return outcomeOf(action);
}

export function buildTelegramAlertMessage(
    {
        safeAction,
        user = {},
        email = 'anonymous',
        device = 'PC',
        timestamp = '',
        ip = 'unknown',
        authType = 'unknown',
        method = '',
        cleanPath = '/',
        sanitizedUrl = '/',
        extraData = '',
    },
    env = process.env,
) {
    if (!shouldIncludeTelegramPii(env)) {
        const rawUsername = stripLogControlChars(
            redactSecrets(user?.username || ''),
        ).trim();
        const rawRole = stripLogControlChars(user?.role || '').trim();
        const actorLabel = rawUsername
            ? rawRole
                ? `${rawUsername} (${rawRole})`
                : rawUsername
            : rawRole || 'anonymous';
        const lines = [
            `<b>${escapeTelegramHtml(redactPiiForTelegram(safeAction))}</b>`,
            `<b>User:</b> ${escapeTelegramHtml(redactPiiForTelegram(actorLabel))}`,
            `<b>Time:</b> ${escapeTelegramHtml(timestamp)}`,
        ];
        return lines.join('\n');
    }

    const tgExtra =
        extraData.length > 1500 ? `${extraData.slice(0, 1499)}…` : extraData;
    const lines = [
        `<b>${escapeTelegramHtml(safeAction)}</b>`,
        `<b>Email:</b> ${escapeTelegramHtml(email)}`,
        `<b>Device:</b> ${escapeTelegramHtml(device)}`,
        `<b>Time:</b> ${escapeTelegramHtml(timestamp)}`,
        `<b>IP:</b> ${escapeTelegramHtml(ip)}`,
        `<b>Auth:</b> ${escapeTelegramHtml(authType)}`,
        `${tgExtra ? `📎 ${escapeTelegramHtml(tgExtra)}` : ''}`,
    ];

    if (shouldSendUrlToTelegram(cleanPath)) {
        const frontendUrl = String(env?.FRONTEND_URL || '');
        lines.splice(
            5,
            0,
            `<b>URL:</b> ${escapeTelegramHtml(`${method} ${frontendUrl}${sanitizedUrl}`)}`,
        );
    }

    return lines.join('\n');
}

export function logAction(
    req,
    action,
    extra = {},
    {
        notify = true,
        category,
        outcome,
        meta,
        env,
        telegramSend,
        auditLog,
    } = {},
) {
    const activeEnv = env || process.env;
    const recordAuditLog =
        typeof auditLog === 'function' ? auditLog : writeAuditLog;
    const timestamp = new Date().toLocaleString('ru-RU', {
        timeZone: 'Europe/Moscow',
    });
    // req.ip учитывает trust proxy: это адрес, который подставил Caddy, а не
    // любое значение X-Forwarded-For, присланное клиентом
    const ip = stripLogControlChars(
        req.ip ||
            req.headers?.['x-forwarded-for']?.split(',')[0]?.trim() ||
            req.socket?.remoteAddress ||
            'unknown',
    );
    const cleanPath =
        stripLogControlChars(String(req.originalUrl || '').split('?', 1)[0]) ||
        '/';
    const sanitizedUrl = sanitizeOriginalUrl(req.originalUrl);
    const method = stripLogControlChars(req.method || '');
    const parsedUa = parseRequestUa(req);
    const device = getDeviceTypeFromUa(parsedUa);

    const user = req.session?.user || req.mobileAuth?.user || {};
    const email = stripLogControlChars(user.email || 'anonymous');
    const authType = stripLogControlChars(user.authType || 'unknown');
    const safeAction = stripLogControlChars(redactSecrets(action));

    const extraData = hasExtraContent(extra)
        ? ` | Extra: ${stripLogControlChars(redactSecrets(safeJsonStringify(extra)))}`
        : '';
    const logEntry = `[activity] [${timestamp}] IP: ${ip} | ${method} ${sanitizedUrl} | ${device} | Email: ${email} | Auth: ${authType} | Action: ${safeAction}${extraData}`;

    console.log(logEntry);

    // боты без сессии в журнал не попадают, попытки входа (notify) — попадают
    if (notify || user.id) {
        const safeDetails = cleanDetails(extra);
        recordAuditLog({
            category: category || categoryOf(cleanPath, safeAction),
            outcome: resolveLogOutcome(safeAction, outcome),
            action: safeAction,
            details: safeDetails
                ? stripLogControlChars(redactSecrets(safeDetails))
                : null,
            meta: sanitizeMetaForLog(meta),
            userId: user.id,
            email: user.email ? stripLogControlChars(user.email) : null,
            ip,
            device: describeDeviceFromUa(parsedUa),
            method,
            path: sanitizedUrl,
        });
    }

    if (!notify || !isTelegramNotifyEnabled(activeEnv)) {
        return;
    }

    const tgMessage = buildTelegramAlertMessage(
        {
            safeAction,
            user,
            email,
            device,
            timestamp,
            ip,
            authType,
            method,
            cleanPath,
            sanitizedUrl,
            extraData,
        },
        activeEnv,
    );
    if (typeof telegramSend === 'function') {
        telegramSend(tgMessage);
        return;
    }
    sendToTelegram(tgMessage, activeEnv);
}
