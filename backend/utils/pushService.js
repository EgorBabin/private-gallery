import crypto from 'crypto';
import dns from 'dns';
import https from 'https';
import net from 'net';
import { domainToASCII } from 'url';
import { generateRequestDetails, generateVAPIDKeys } from 'web-push';
import pool from '../db.js';
import { ensureSchema } from './schema.js';
import { parseCardPath } from './cardsStore.js';
import { getFoldersWithActiveJobs } from './jobQueue.js';
import {
    getAppConfig,
    normalizeLanguage,
    resolveAppNames,
    sanitizeAppText,
} from './appConfig.js';
import { formatSafeError } from './logger.js';

export const MAX_PUSH_ENDPOINT_LEN = 2048;
export const MAX_PUSH_SUBSCRIPTIONS_PER_USER = 10;
export const PUSH_BATCH_DEBOUNCE_SEC = 20;
export const PUSH_BATCH_MAX_WAIT_SEC = 180;
export const PUSH_BATCH_LEASE_SEC = 300;
export const PUSH_BATCH_CLAIM_LIMIT = 5;
export const PUSH_BATCH_MAX_RETRIES = 3;
export const PUSH_BATCH_RETRY_DELAY_SEC = 60;
export const PUSH_BATCH_MAX_RETRY_AGE_MS = 15 * 60 * 1000;
export const PUSH_SEND_TIMEOUT_MS = 10_000;
export const PUSH_TTL_SEC = 86_400;
export const PUSH_MAX_RESPONSE_BYTES = 16 * 1024;
export const CAPTION_PUSH_COOLDOWN_MS = 60_000;
export const MAX_CAPTION_COOLDOWN_ENTRIES = 2000;

export const DEFAULT_PUSH_PREFERENCES = Object.freeze({
    newMedia: true,
    guestDrops: true,
    ownUploadsDone: true,
    captions: false,
});

export const PUSH_PREFERENCE_KEYS = Object.freeze([
    'newMedia',
    'guestDrops',
    'ownUploadsDone',
    'captions',
]);

const PUSH_PREFERENCE_KEY_SET = new Set(PUSH_PREFERENCE_KEYS);
const captionCooldownMap = new Map();

export function resetCaptionCooldownForTests() {
    captionCooldownMap.clear();
}

export function getCaptionCooldownSizeForTests() {
    return captionCooldownMap.size;
}

const VAPID_PUBLIC_SETTING_KEY = 'vapid_public_key';
const VAPID_PRIVATE_SETTING_KEY = 'vapid_private_key';
const VAPID_SETTINGS_LOCK_ID = 732910471;
const PUSH_SUB_LOCK_NAMESPACE = 732911;
const VAPID_ENC_PREFIX = 'enc:v1:';
const VAPID_ENC_DOMAIN = 'private-gallery:vapid-private-key:v1';

function pushUserLockId(userId) {
    const str = String(userId || '').trim();
    let hash = 2166136261;
    for (let i = 0; i < str.length; i += 1) {
        hash ^= str.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return hash | 0;
}

function deriveVapidAesKey(rawSecret) {
    const secret = String(rawSecret || '').trim();
    if (!secret) {
        return null;
    }
    return crypto
        .createHash('sha256')
        .update(VAPID_ENC_DOMAIN)
        .update('\0')
        .update(secret)
        .digest();
}

function resolveVapidSecretCandidates(env = process.env) {
    const candidates = [];
    const primary = String(env?.VAPID_ENCRYPTION_KEY || '').trim();
    const fallback = String(env?.SESSION_SECRET || '').trim();
    if (primary) {
        candidates.push(primary);
    }
    if (fallback && fallback !== primary) {
        candidates.push(fallback);
    }
    return candidates;
}

// Шифруем только при явно заданном VAPID_ENCRYPTION_KEY: photo-worker
// намеренно не получает SESSION_SECRET, поэтому шифрование через SESSION_SECRET
// сломало бы расшифровку ключа в воркере при отсутствии VAPID_ENCRYPTION_KEY.
export function encryptVapidPrivateKey(plainKey, env = process.env) {
    const raw = String(plainKey || '').trim();
    if (!raw) {
        return raw;
    }
    const primary = String(env?.VAPID_ENCRYPTION_KEY || '').trim();
    const aesKey = deriveVapidAesKey(primary);
    if (!aesKey) {
        return raw;
    }
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
    const encrypted = Buffer.concat([
        cipher.update(raw, 'utf8'),
        cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return `${VAPID_ENC_PREFIX}${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
}

export function decryptVapidPrivateKey(storedValue, env = process.env) {
    const raw = String(storedValue || '').trim();
    if (!raw) {
        return '';
    }
    // Обратная совместимость со старыми базами, где ключ хранился в открытом виде
    if (!raw.startsWith(VAPID_ENC_PREFIX)) {
        return raw;
    }
    const parts = raw.slice(VAPID_ENC_PREFIX.length).split(':');
    if (parts.length !== 3) {
        throw new Error('Malformed encrypted vapid_private_key');
    }
    const iv = Buffer.from(parts[0], 'base64url');
    const tag = Buffer.from(parts[1], 'base64url');
    const ciphertext = Buffer.from(parts[2], 'base64url');
    if (iv.length !== 12 || tag.length !== 16) {
        throw new Error('Invalid encrypted vapid_private_key parameters');
    }

    const secrets = resolveVapidSecretCandidates(env);
    for (const secret of secrets) {
        const aesKey = deriveVapidAesKey(secret);
        if (!aesKey) {
            continue;
        }
        try {
            const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, iv);
            decipher.setAuthTag(tag);
            const plain = Buffer.concat([
                decipher.update(ciphertext),
                decipher.final(),
            ]).toString('utf8');
            if (plain.trim()) {
                return plain.trim();
            }
        } catch {
            // пробуем следующий ключ (ротация SESSION_SECRET -> VAPID_ENCRYPTION_KEY)
        }
    }
    throw new Error(
        'Failed to decrypt vapid_private_key (check VAPID_ENCRYPTION_KEY / SESSION_SECRET)',
    );
}

const P256DH_RE = /^[A-Za-z0-9_-]{80,120}$/;
const AUTH_KEY_RE = /^[A-Za-z0-9_-]{20,40}$/;
// Строгий публичный FQDN: TLD — латинские буквы или Punycode IDN (блокирует Docker-сети *.gallery-net и числовые TLD)
const DNS_HOSTNAME_RE =
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,58}[a-z0-9])$/;
const BLOCKED_HOST_SUFFIXES = [
    '.localhost',
    '.local',
    '.internal',
    '.localdomain',
    '.lan',
    '.home.arpa',
    '.arpa',
    '.corp',
    '.intranet',
    '.invalid',
    '.test',
    '.example',
];

export const DEFAULT_PUSH_ALLOWED_HOSTS = Object.freeze([
    'fcm.googleapis.com',
    'android.googleapis.com',
    '.push.apple.com',
    '.push.services.mozilla.com',
    '.notify.windows.com',
    '.webpush.opera.com',
    '.push.samsungosp.com',
]);

// Единый эфемерный P-256 ECDH-экземпляр для криптографической проверки точки p256dh на кривой prime256v1
const p256PointValidator = crypto.createECDH('prime256v1');
p256PointValidator.generateKeys();

export class PushSsrfError extends Error {
    constructor(message = 'Blocked push request to non-public address') {
        super(message);
        this.name = 'PushSsrfError';
        this.code = 'PUSH_SSRF_BLOCKED';
    }
}

let cachedAutoVapidPromise = null;
let vapidEncryptionWarned = false;

export function resetVapidCacheForTests() {
    cachedAutoVapidPromise = null;
    vapidEncryptionWarned = false;
}

export function isWebPushEnabled(env = process.env) {
    return (
        String(env?.WEB_PUSH_ENABLED ?? 'true')
            .trim()
            .toLowerCase() !== 'false'
    );
}

export function resolveVapidSubject(env = process.env) {
    const rawSubject = String(env?.VAPID_SUBJECT || '').trim();
    if (/^(?:mailto:|https:\/\/)/i.test(rawSubject)) {
        return rawSubject;
    }

    const rawServerName = String(env?.SERVER_NAME || '')
        .trim()
        .replace(/^https?:\/\//i, '')
        .split('/')[0]
        .split(':')[0]
        .trim()
        .toLowerCase();
    const asciiServerName = rawServerName
        ? domainToASCII(rawServerName).toLowerCase()
        : '';
    if (asciiServerName && DNS_HOSTNAME_RE.test(asciiServerName)) {
        return `mailto:noreply@${asciiServerName}`;
    }

    const rawFrontend = String(env?.FRONTEND_URL || '').trim();
    if (rawFrontend) {
        try {
            const host = new URL(rawFrontend).hostname.toLowerCase();
            if (host && DNS_HOSTNAME_RE.test(host)) {
                return `mailto:noreply@${host}`;
            }
        } catch {
            // fallback below
        }
    }

    return 'mailto:noreply@private-gallery.example';
}

function hasControlOrWhitespace(str) {
    for (let i = 0; i < str.length; i += 1) {
        const code = str.charCodeAt(i);
        if (code <= 0x20 || code === 0x7f) {
            return true;
        }
    }
    return false;
}

function parseIpv4Octets(ip) {
    const parts = String(ip || '').split('.');
    if (parts.length !== 4) {
        return null;
    }
    const octets = parts.map((p) => Number(p));
    if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
        return null;
    }
    return octets;
}

function isPrivateOrReservedIpv4Octets(octets) {
    if (!octets || octets.length !== 4) {
        return true;
    }
    const [a, b, c] = octets;
    if (a === 0 || a === 10 || a === 127) {
        return true;
    }
    if (a === 100 && b >= 64 && b <= 127) {
        return true;
    }
    if (a === 169 && b === 254) {
        return true;
    }
    if (a === 172 && b >= 16 && b <= 31) {
        return true;
    }
    if (a === 192 && b === 0 && c === 0) {
        return true;
    }
    if (a === 192 && b === 0 && c === 2) {
        return true;
    }
    if (a === 192 && b === 168) {
        return true;
    }
    if (a === 198 && (b === 18 || b === 19)) {
        return true;
    }
    if (a === 198 && b === 51 && c === 100) {
        return true;
    }
    if (a === 203 && b === 0 && c === 113) {
        return true;
    }
    if (a >= 224) {
        return true;
    }
    return false;
}

/**
 * Разбирает любой валидный IPv6-адрес (включая сокращённый ::, расширенный 0:0:...
 * и встроенный IPv4 вида ::ffff:127.0.0.1 или 64:ff9b::10.0.0.1) в 8 16-битных hextet.
 */
function parseIpv6Hextets(rawIp) {
    const clean = String(rawIp || '')
        .trim()
        .replace(/^\[|\]$/g, '')
        .split('%')[0]
        .toLowerCase();
    if (!clean) {
        return null;
    }

    const doubleColonParts = clean.split('::');
    if (doubleColonParts.length > 2) {
        return null;
    }

    const expandHalf = (half) => {
        if (!half) {
            return [];
        }
        const tokens = half.split(':');
        const out = [];
        for (let i = 0; i < tokens.length; i += 1) {
            const token = tokens[i];
            if (token.includes('.')) {
                if (i !== tokens.length - 1) {
                    return null;
                }
                const octets = parseIpv4Octets(token);
                if (!octets) {
                    return null;
                }
                out.push((octets[0] << 8) | octets[1]);
                out.push((octets[2] << 8) | octets[3]);
            } else {
                if (!/^[0-9a-f]{1,4}$/.test(token)) {
                    return null;
                }
                out.push(Number.parseInt(token, 16));
            }
        }
        return out;
    };

    if (doubleColonParts.length === 1) {
        const hextets = expandHalf(doubleColonParts[0]);
        return hextets && hextets.length === 8 ? hextets : null;
    }

    const left = expandHalf(doubleColonParts[0]);
    const right = expandHalf(doubleColonParts[1]);
    if (!left || !right) {
        return null;
    }
    const missing = 8 - left.length - right.length;
    if (missing < 1) {
        return null;
    }
    return [...left, ...new Array(missing).fill(0), ...right];
}

export function isPrivateOrReservedIp(rawHost) {
    const host = String(rawHost || '')
        .trim()
        .replace(/^\[|\]$/g, '')
        .split('%')[0]
        .toLowerCase();
    const ipVersion = net.isIP(host);
    if (ipVersion === 0) {
        return false;
    }
    if (ipVersion === 4) {
        return isPrivateOrReservedIpv4Octets(parseIpv4Octets(host));
    }

    const h = parseIpv6Hextets(host);
    if (!h) {
        return true;
    }

    const firstFiveZero =
        h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;

    // Unspecified ::, Loopback ::1, IPv4-compatible ::/96
    if (firstFiveZero && h[5] === 0) {
        return true;
    }
    // IPv4-mapped ::ffff:0:0/96 (включая расширенный 0:0:0:0:0:ffff:...)
    if (firstFiveZero && h[5] === 0xffff) {
        return true;
    }
    // IPv4-translated ::ffff:0:0:0/96
    if (
        h[0] === 0 &&
        h[1] === 0 &&
        h[2] === 0 &&
        h[3] === 0 &&
        h[4] === 0xffff &&
        h[5] === 0
    ) {
        return true;
    }
    // NAT64 well-known 64:ff9b::/96 и local NAT64 64:ff9b:1::/48
    if (h[0] === 0x0064 && h[1] === 0xff9b) {
        if (
            (h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) ||
            h[2] === 0x0001
        ) {
            return true;
        }
    }
    // Discard 100::/64
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) {
        return true;
    }
    // Teredo 2001::/32 & Documentation 2001:db8::/32 & Benchmarking 2001:2::/48
    if (
        h[0] === 0x2001 &&
        (h[1] === 0 || h[1] === 0x0db8 || (h[1] === 0x0002 && h[2] === 0))
    ) {
        return true;
    }
    // Deprecated 6to4 2002::/16
    if (h[0] === 0x2002) {
        return true;
    }
    // Unique Local fc00::/7
    if ((h[0] & 0xfe00) === 0xfc00) {
        return true;
    }
    // Link-Local fe80::/10 & deprecated Site-Local fec0::/10
    if ((h[0] & 0xffc0) === 0xfe80 || (h[0] & 0xffc0) === 0xfec0) {
        return true;
    }
    // Multicast ff00::/8
    if ((h[0] & 0xff00) === 0xff00) {
        return true;
    }

    return false;
}

function resolveAllowedPushHosts(env = process.env) {
    const entries = [...DEFAULT_PUSH_ALLOWED_HOSTS];
    const extraRaw = String(env?.PUSH_ALLOWED_HOSTS || '').trim();
    if (extraRaw) {
        for (const item of extraRaw.split(',')) {
            const clean = item.trim().toLowerCase();
            if (!clean || clean.endsWith('.')) {
                continue;
            }
            const hostToCheck = clean.startsWith('.') ? clean.slice(1) : clean;
            if (
                DNS_HOSTNAME_RE.test(hostToCheck) &&
                !BLOCKED_HOST_SUFFIXES.some((s) => hostToCheck.endsWith(s))
            ) {
                entries.push(clean);
            }
        }
    }
    return entries;
}

export function isAllowedPushHost(hostname, env = process.env) {
    const host = String(hostname || '')
        .trim()
        .toLowerCase();
    if (!host || host.endsWith('.') || !DNS_HOSTNAME_RE.test(host)) {
        return false;
    }
    if (
        host === 'localhost' ||
        BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
    ) {
        return false;
    }
    const allowlist = resolveAllowedPushHosts(env);
    return allowlist.some((rule) => {
        if (rule.startsWith('.')) {
            const bare = rule.slice(1);
            return host === bare || host.endsWith(rule);
        }
        return host === rule;
    });
}

export function normalizePushEndpoint(rawEndpoint) {
    const trimmed = String(rawEndpoint || '').trim();
    if (!trimmed) {
        return '';
    }
    try {
        return new URL(trimmed).toString();
    } catch {
        return trimmed;
    }
}

export function validatePushCryptoKeys(p256dh, auth) {
    const cleanP256dh = typeof p256dh === 'string' ? p256dh.trim() : '';
    const cleanAuth = typeof auth === 'string' ? auth.trim() : '';
    if (!P256DH_RE.test(cleanP256dh) || !AUTH_KEY_RE.test(cleanAuth)) {
        return { ok: false, error: 'Некорректные ключи шифрования подписки' };
    }

    let p256dhBuf;
    let authBuf;
    try {
        p256dhBuf = Buffer.from(cleanP256dh, 'base64url');
        authBuf = Buffer.from(cleanAuth, 'base64url');
    } catch {
        return { ok: false, error: 'Некорректные ключи шифрования подписки' };
    }

    if (authBuf.length !== 16) {
        return { ok: false, error: 'Некорректный ключ auth подписки' };
    }
    if (p256dhBuf.length !== 65 || p256dhBuf[0] !== 0x04) {
        return { ok: false, error: 'Некорректный ключ p256dh подписки' };
    }

    // Криптографическая проверка, что p256dh — валидная точка кривой NIST P-256
    try {
        p256PointValidator.computeSecret(p256dhBuf);
    } catch {
        return {
            ok: false,
            error: 'Некорректный криптографический ключ p256dh',
        };
    }

    return { ok: true, keys: { p256dh: cleanP256dh, auth: cleanAuth } };
}

/**
 * Строгая валидация Web Push подписки (защита от SSRF + валидация ключей P-256):
 * - только https:// URL без логина/пароля и без нестандартных портов (только 443)
 * - длина endpoint <= 2048, без хвостовой точки у хоста
 * - только разрешённый провайдер Web Push (белый список + строгий алфавитный TLD;
 *   блокирует localhost, Docker-сети *.gallery-net, любые IPv4/IPv6 и произвольные хосты)
 * - декодирование base64url + проверка 16-байтного auth и валидной 65-байтной точки P-256
 */
export function validatePushSubscription(input, { env = process.env } = {}) {
    if (!input || typeof input !== 'object') {
        return { ok: false, error: 'Некорректные данные подписки' };
    }

    const endpointRaw = input.endpoint;
    if (typeof endpointRaw !== 'string') {
        return { ok: false, error: 'Поле endpoint обязательно' };
    }
    const endpoint = endpointRaw.trim();
    if (
        endpoint.length < 16 ||
        endpoint.length > MAX_PUSH_ENDPOINT_LEN ||
        hasControlOrWhitespace(endpoint)
    ) {
        return { ok: false, error: 'Некорректный URL push-подписки' };
    }

    let parsed;
    try {
        parsed = new URL(endpoint);
    } catch {
        return { ok: false, error: 'Некорректный URL push-подписки' };
    }

    if (parsed.protocol !== 'https:') {
        return { ok: false, error: 'Push endpoint должен использовать HTTPS' };
    }
    if (parsed.username || parsed.password) {
        return {
            ok: false,
            error: 'Push endpoint не должен содержать учётные данные',
        };
    }
    if (parsed.port !== '' && parsed.port !== '443') {
        return {
            ok: false,
            error: 'Push endpoint должен использовать стандартный порт 443',
        };
    }

    const hostname = parsed.hostname.toLowerCase();
    if (
        !hostname ||
        hostname.endsWith('.') ||
        hostname.includes(':') ||
        hostname.startsWith('[')
    ) {
        return { ok: false, error: 'Недопустимый хост push-подписки' };
    }
    if (net.isIP(hostname) !== 0 || isPrivateOrReservedIp(hostname)) {
        return { ok: false, error: 'IP-адреса запрещены для push endpoint' };
    }
    if (!isAllowedPushHost(hostname, env)) {
        return { ok: false, error: 'Неподдерживаемый домен push-провайдера' };
    }

    const keys = input.keys;
    if (!keys || typeof keys !== 'object') {
        return { ok: false, error: 'Отсутствуют ключи шифрования подписки' };
    }

    const keyCheck = validatePushCryptoKeys(keys.p256dh, keys.auth);
    if (!keyCheck.ok) {
        return keyCheck;
    }

    return {
        ok: true,
        subscription: {
            endpoint: parsed.toString(),
            keys: keyCheck.keys,
        },
    };
}

/**
 * DNS-пининг lookup для https.Agent: проверяет ВСЕ A/AAAA-записи ДО установки
 * TCP-соединения и немедленно блокирует любой приватный/служебный IP (защита от DNS-rebinding SSRF).
 */
export function createDnsPinnedLookup({
    baseLookup = dns.lookup,
    env = process.env,
    skipHostAllowlist = false,
} = {}) {
    return function dnsPinnedLookup(hostname, options, callback) {
        let opts = options;
        let cb = callback;
        if (typeof options === 'function') {
            cb = options;
            opts = {};
        }

        const host = String(hostname || '')
            .trim()
            .toLowerCase();
        if (
            !host ||
            host.endsWith('.') ||
            net.isIP(host) !== 0 ||
            (!skipHostAllowlist && !isAllowedPushHost(host, env))
        ) {
            cb(new PushSsrfError(`Blocked push host: ${host}`));
            return;
        }

        baseLookup(host, { all: true, verbatim: true }, (err, addresses) => {
            if (err) {
                cb(err);
                return;
            }
            const list = Array.isArray(addresses) ? addresses : [];
            if (list.length === 0) {
                cb(new PushSsrfError(`No DNS records resolved for ${host}`));
                return;
            }
            for (const entry of list) {
                if (!entry?.address || isPrivateOrReservedIp(entry.address)) {
                    cb(
                        new PushSsrfError(
                            `Resolved non-public IP for push host ${host}`,
                        ),
                    );
                    return;
                }
            }

            const requestedFamily = Number(opts?.family) || 0;
            const filtered = requestedFamily
                ? list.filter((entry) => entry.family === requestedFamily)
                : list;
            if (filtered.length === 0) {
                const notFound = new Error(
                    `No address for family ${requestedFamily}`,
                );
                notFound.code = 'ENOTFOUND';
                cb(notFound);
                return;
            }

            if (opts?.all) {
                cb(null, filtered);
                return;
            }
            cb(null, filtered[0].address, filtered[0].family);
        });
    };
}

export function createDnsPinnedHttpsAgent(opts = {}) {
    return new https.Agent({
        keepAlive: false,
        lookup: createDnsPinnedLookup(opts),
    });
}

function isDeterministicInvalidKeyError(err) {
    const code = String(err?.code || '');
    const msg = String(err?.message || '');
    return (
        code === 'ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY' ||
        /public key is not valid|p256dh value should be|auth value should be|unsupported.*curve|invalid.*subscription/i.test(
            msg,
        )
    );
}

/**
 * Безопасный транспорт отправки Web Push:
 * - шифрует payload и формирует VAPID-заголовки через web-push.generateRequestDetails
 * - жёсткий wall-clock дедлайн (AbortSignal.timeout) — защищает от slow-drip tarpit зависаний
 * - DNS-пининг https.Agent — блокирует DNS-rebinding / внутренние IP до TCP connect
 * - без редиректов (Node https.request никогда не следует 3xx)
 * - жёсткий лимит размера тела ответа (16 КБ) — исключает OOM photo-worker
 */
export async function sendPushViaSafeHttps(
    subscription,
    payloadJson,
    {
        vapidDetails,
        TTL = PUSH_TTL_SEC,
        timeoutMs = PUSH_SEND_TIMEOUT_MS,
        maxResponseBytes = PUSH_MAX_RESPONSE_BYTES,
        agent = null,
        requestFn = https.request,
        env = process.env,
        signal: externalSignal = null,
    } = {},
) {
    const requestDetails = generateRequestDetails(subscription, payloadJson, {
        vapidDetails,
        TTL,
    });
    const parsedUrl = new URL(requestDetails.endpoint);
    const ownsAgent = !agent;
    const pinnedAgent = agent || createDnsPinnedHttpsAgent({ env });
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal =
        externalSignal && typeof AbortSignal.any === 'function'
            ? AbortSignal.any([timeoutSignal, externalSignal])
            : externalSignal || timeoutSignal;

    return new Promise((resolve, reject) => {
        let settled = false;
        let req = null;

        const finish = (err, result) => {
            if (settled) {
                return;
            }
            settled = true;
            signal.removeEventListener('abort', onAbort);
            if (ownsAgent && typeof pinnedAgent?.destroy === 'function') {
                try {
                    pinnedAgent.destroy();
                } catch {
                    // ignore
                }
            }
            if (err) {
                reject(err);
            } else {
                resolve(result);
            }
        };

        const onAbort = () => {
            const isExternalAbort = Boolean(externalSignal?.aborted);
            const abortErr = isExternalAbort
                ? Object.assign(new Error('Push request aborted'), {
                      name: 'AbortError',
                      code: 'PUSH_ABORTED',
                  })
                : Object.assign(
                      new Error(`Push request timed out after ${timeoutMs}ms`),
                      { code: 'PUSH_TIMEOUT' },
                  );
            if (req) {
                req.destroy(abortErr);
            }
            finish(abortErr);
        };

        if (signal.aborted) {
            onAbort();
            return;
        }
        signal.addEventListener('abort', onAbort, { once: true });

        try {
            req = requestFn(
                {
                    protocol: parsedUrl.protocol,
                    hostname: parsedUrl.hostname,
                    port: parsedUrl.port ? Number(parsedUrl.port) : 443,
                    path: `${parsedUrl.pathname}${parsedUrl.search}`,
                    method: requestDetails.method || 'POST',
                    headers: requestDetails.headers,
                    agent: pinnedAgent,
                    signal,
                },
                (res) => {
                    const statusCode = Number(res.statusCode) || 0;
                    const chunks = [];
                    let totalBytes = 0;
                    let truncated = false;

                    res.on('data', (chunk) => {
                        const buf = Buffer.isBuffer(chunk)
                            ? chunk
                            : Buffer.from(chunk);
                        if (totalBytes < maxResponseBytes) {
                            const remaining = maxResponseBytes - totalBytes;
                            chunks.push(
                                buf.length <= remaining
                                    ? buf
                                    : buf.subarray(0, remaining),
                            );
                        }
                        totalBytes += buf.length;
                        if (totalBytes > maxResponseBytes) {
                            truncated = true;
                            res.destroy();
                            if (req && !req.destroyed) {
                                req.destroy();
                            }
                            const body = Buffer.concat(chunks).toString('utf8');
                            if (statusCode >= 200 && statusCode < 300) {
                                finish(null, {
                                    statusCode,
                                    body,
                                    headers: res.headers,
                                    truncated,
                                });
                            } else {
                                const httpErr = new Error(
                                    `Push service responded with status ${statusCode}`,
                                );
                                httpErr.statusCode = statusCode;
                                httpErr.body = body;
                                finish(httpErr);
                            }
                        }
                    });

                    res.on('end', () => {
                        if (settled) {
                            return;
                        }
                        const body = Buffer.concat(chunks).toString('utf8');
                        if (statusCode >= 200 && statusCode < 300) {
                            finish(null, {
                                statusCode,
                                body,
                                headers: res.headers,
                                truncated,
                            });
                            return;
                        }
                        const httpErr = new Error(
                            `Push service responded with status ${statusCode}`,
                        );
                        httpErr.statusCode = statusCode;
                        httpErr.body = body;
                        finish(httpErr);
                    });

                    res.on('error', (resErr) => {
                        if (!settled) {
                            finish(resErr);
                        }
                    });
                },
            );

            req.on('error', (reqErr) => {
                finish(reqErr);
            });

            if (requestDetails.body) {
                req.write(requestDetails.body);
            }
            req.end();
        } catch (err) {
            finish(err);
        }
    });
}

async function loadOrCreateAutoVapidKeys(deps = {}) {
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    const makeKeys = deps.generateVAPIDKeys || generateVAPIDKeys;
    const env = deps.env || process.env;
    await ensureDbSchema();

    const hasEncryptionKey = Boolean(
        String(env?.VAPID_ENCRYPTION_KEY || '').trim(),
    );
    if (!hasEncryptionKey && !vapidEncryptionWarned) {
        vapidEncryptionWarned = true;
        console.warn(
            '[push] VAPID_ENCRYPTION_KEY is not set; auto-generated vapid_private_key is stored unencrypted in app_settings. Set VAPID_ENCRYPTION_KEY in .env (shared by backend and photo-worker).',
        );
    }

    const readKeys = async (queryFn) => {
        const { rows } = await queryFn(
            `SELECT key, value
             FROM public.app_settings
             WHERE key = ANY($1::text[])`,
            [[VAPID_PUBLIC_SETTING_KEY, VAPID_PRIVATE_SETTING_KEY]],
        );
        const map = new Map((rows || []).map((r) => [r.key, r.value]));
        const publicKey = String(
            map.get(VAPID_PUBLIC_SETTING_KEY) || '',
        ).trim();
        const rawPrivateKey = String(
            map.get(VAPID_PRIVATE_SETTING_KEY) || '',
        ).trim();
        if (publicKey && rawPrivateKey) {
            const privateKey = decryptVapidPrivateKey(rawPrivateKey, env);
            if (privateKey) {
                return { publicKey, privateKey, rawPrivateKey };
            }
        }
        return null;
    };

    const maybeMigratePlaintextVapidKey = async (queryFn, loaded) => {
        if (
            !loaded ||
            !hasEncryptionKey ||
            !loaded.rawPrivateKey ||
            loaded.rawPrivateKey.startsWith(VAPID_ENC_PREFIX)
        ) {
            return;
        }
        const encryptedPrivateKey = encryptVapidPrivateKey(
            loaded.privateKey,
            env,
        );
        if (!encryptedPrivateKey.startsWith(VAPID_ENC_PREFIX)) {
            return;
        }
        try {
            await queryFn(
                `UPDATE public.app_settings
                 SET value = $2, updated_at = NOW()
                 WHERE key = $1 AND value = $3`,
                [
                    VAPID_PRIVATE_SETTING_KEY,
                    encryptedPrivateKey,
                    loaded.rawPrivateKey,
                ],
            );
        } catch (err) {
            console.warn(
                '[push] Failed to re-encrypt legacy plaintext vapid_private_key in app_settings:',
                formatSafeError(err),
            );
        }
    };

    if (deps.query) {
        const existing = await readKeys(deps.query);
        if (existing) {
            await maybeMigratePlaintextVapidKey(deps.query, existing);
            return {
                publicKey: existing.publicKey,
                privateKey: existing.privateKey,
            };
        }
        const generated = makeKeys();
        const storedPrivateKey = encryptVapidPrivateKey(
            generated.privateKey,
            env,
        );
        await deps.query(
            `INSERT INTO public.app_settings (key, value, updated_at)
             VALUES ($1, $2, NOW()), ($3, $4, NOW())
             ON CONFLICT (key) DO NOTHING`,
            [
                VAPID_PUBLIC_SETTING_KEY,
                generated.publicKey,
                VAPID_PRIVATE_SETTING_KEY,
                storedPrivateKey,
            ],
        );
        const persisted = await readKeys(deps.query);
        if (persisted) {
            await maybeMigratePlaintextVapidKey(deps.query, persisted);
            return {
                publicKey: persisted.publicKey,
                privateKey: persisted.privateKey,
            };
        }
        return generated;
    }

    const poolQuery = (sql, params) => pool.query(sql, params);
    const quick = await readKeys(poolQuery);
    if (quick) {
        await maybeMigratePlaintextVapidKey(poolQuery, quick);
        return { publicKey: quick.publicKey, privateKey: quick.privateKey };
    }

    const client = await pool.connect();
    let loadedUnderLock = null;
    let releaseWithDestroy = false;
    try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1)', [
            VAPID_SETTINGS_LOCK_ID,
        ]);
        const existing = await readKeys((sql, params) =>
            client.query(sql, params),
        );
        if (existing) {
            loadedUnderLock = existing;
            await client.query('COMMIT');
        } else {
            const generated = makeKeys();
            const storedPrivateKey = encryptVapidPrivateKey(
                generated.privateKey,
                env,
            );
            await client.query(
                `INSERT INTO public.app_settings (key, value, updated_at)
                 VALUES ($1, $2, NOW()), ($3, $4, NOW())
                 ON CONFLICT (key) DO NOTHING`,
                [
                    VAPID_PUBLIC_SETTING_KEY,
                    generated.publicKey,
                    VAPID_PRIVATE_SETTING_KEY,
                    storedPrivateKey,
                ],
            );
            loadedUnderLock =
                (await readKeys((sql, params) => client.query(sql, params))) ||
                generated;
            await client.query('COMMIT');
        }
    } catch (err) {
        try {
            await client.query('ROLLBACK');
        } catch {
            releaseWithDestroy = true;
        }
        throw err;
    } finally {
        if (releaseWithDestroy) {
            client.release(true);
        } else {
            client.release();
        }
    }

    if (loadedUnderLock?.rawPrivateKey) {
        await maybeMigratePlaintextVapidKey(poolQuery, loadedUnderLock);
    }
    return {
        publicKey: loadedUnderLock.publicKey,
        privateKey: loadedUnderLock.privateKey,
    };
}

export async function getVapidConfig(deps = {}) {
    const env = deps.env || process.env;
    if (!isWebPushEnabled(env)) {
        return {
            enabled: false,
            publicKey: null,
            privateKey: null,
            subject: null,
        };
    }

    const subject = resolveVapidSubject(env);
    const envPub = String(env.VAPID_PUBLIC_KEY || '').trim();
    const envPriv = String(env.VAPID_PRIVATE_KEY || '').trim();
    if (envPub && envPriv) {
        return {
            enabled: true,
            publicKey: envPub,
            privateKey: envPriv,
            subject,
        };
    }
    if (envPub || envPriv) {
        console.warn(
            '[push] Partial VAPID env config detected (set both VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY); falling back to stored VAPID keys',
        );
    }

    if (deps.skipCache || deps.query || deps.generateVAPIDKeys || deps.env) {
        const keys = await loadOrCreateAutoVapidKeys(deps);
        return {
            enabled: Boolean(keys?.publicKey && keys?.privateKey),
            publicKey: keys?.publicKey || null,
            privateKey: keys?.privateKey || null,
            subject,
        };
    }

    if (!cachedAutoVapidPromise) {
        cachedAutoVapidPromise = loadOrCreateAutoVapidKeys({ env }).catch(
            (err) => {
                cachedAutoVapidPromise = null;
                throw err;
            },
        );
    }
    const keys = await cachedAutoVapidPromise;
    return {
        enabled: Boolean(keys?.publicKey && keys?.privateKey),
        publicKey: keys?.publicKey || null,
        privateKey: keys?.privateKey || null,
        subject,
    };
}

function sanitizeUserAgent(raw) {
    if (!raw) {
        return null;
    }
    return String(raw).replace(/\s+/g, ' ').trim().slice(0, 300) || null;
}

export async function upsertPushSubscription(
    { userId, endpoint, keys, userAgent = null },
    deps = {},
) {
    const ownerId = String(userId ?? '').trim();
    if (!ownerId) {
        throw new Error('userId is required');
    }

    const validation = validatePushSubscription(
        { endpoint, keys },
        { env: deps.env || process.env },
    );
    if (!validation.ok) {
        const err = new Error(validation.error);
        err.code = 'INVALID_PUSH_SUBSCRIPTION';
        err.httpStatus = 400;
        throw err;
    }

    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    const makeId = deps.randomUUID || (() => crypto.randomUUID());
    const maxDevices =
        deps.maxSubscriptionsPerUser || MAX_PUSH_SUBSCRIPTIONS_PER_USER;

    await ensureDbSchema();

    const sub = validation.subscription;
    const id = makeId();
    const safeUa = sanitizeUserAgent(userAgent);

    const runUpsert = async (queryFn) => {
        // Не позволяем чужому пользователю переписать подписку с уже занятым endpoint
        const { rows } = await queryFn(
            `INSERT INTO public.push_subscriptions (
                 id, user_id, endpoint, p256dh, auth, user_agent, updated_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, NOW())
             ON CONFLICT (endpoint) DO UPDATE SET
                 p256dh = EXCLUDED.p256dh,
                 auth = EXCLUDED.auth,
                 user_agent = EXCLUDED.user_agent,
                 updated_at = NOW()
             WHERE public.push_subscriptions.user_id = EXCLUDED.user_id
             RETURNING id, endpoint, created_at, updated_at`,
            [id, ownerId, sub.endpoint, sub.keys.p256dh, sub.keys.auth, safeUa],
        );

        if (!rows || rows.length === 0) {
            const conflictErr = new Error(
                'Push-подписка уже привязана к другому аккаунту',
            );
            conflictErr.code = 'INVALID_PUSH_SUBSCRIPTION';
            conflictErr.httpStatus = 409;
            throw conflictErr;
        }

        // Ограничиваем число устройств на пользователя (по умолчанию 10),
        // удаляя самые старые с детерминированным tie-breaker id DESC.
        await queryFn(
            `DELETE FROM public.push_subscriptions
             WHERE user_id = $1
               AND id NOT IN (
                   SELECT id
                   FROM public.push_subscriptions
                   WHERE user_id = $1
                   ORDER BY updated_at DESC, created_at DESC, id DESC
                   LIMIT $2
               )`,
            [ownerId, maxDevices],
        );

        return {
            id: rows[0].id || id,
            endpoint: rows[0].endpoint || sub.endpoint,
        };
    };

    if (deps.query) {
        return runUpsert(deps.query);
    }

    const client = await pool.connect();
    let releaseWithDestroy = false;
    try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1, $2)', [
            PUSH_SUB_LOCK_NAMESPACE,
            pushUserLockId(ownerId),
        ]);
        const result = await runUpsert((sql, params) =>
            client.query(sql, params),
        );
        await client.query('COMMIT');
        return result;
    } catch (err) {
        try {
            await client.query('ROLLBACK');
        } catch {
            releaseWithDestroy = true;
        }
        throw err;
    } finally {
        if (releaseWithDestroy) {
            client.release(true);
        } else {
            client.release();
        }
    }
}

export async function listPushEndpointsForUser(userId, deps = {}) {
    const ownerId = String(userId ?? '').trim();
    if (!ownerId) {
        return [];
    }
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    await ensureDbSchema();

    const { rows } = await queryFn(
        `SELECT endpoint
         FROM public.push_subscriptions
         WHERE user_id = $1
         ORDER BY updated_at DESC`,
        [ownerId],
    );
    return (rows || []).map((r) => r.endpoint).filter(Boolean);
}

export async function deletePushSubscription(
    { userId, endpoint = null, all = false },
    deps = {},
) {
    const ownerId = String(userId ?? '').trim();
    if (!ownerId) {
        return 0;
    }
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    await ensureDbSchema();

    if (all === true) {
        const { rowCount } = await queryFn(
            `DELETE FROM public.push_subscriptions WHERE user_id = $1`,
            [ownerId],
        );
        return Number(rowCount) || 0;
    }

    const cleanEndpoint = normalizePushEndpoint(endpoint);
    if (!cleanEndpoint) {
        return 0;
    }
    const { rowCount } = await queryFn(
        `DELETE FROM public.push_subscriptions
         WHERE user_id = $1 AND endpoint = $2`,
        [ownerId, cleanEndpoint],
    );
    return Number(rowCount) || 0;
}

export async function deletePushSubscriptionsForUser(userId, deps = {}) {
    const ownerId = String(userId ?? '').trim();
    if (!ownerId) {
        return 0;
    }
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    try {
        await ensureDbSchema();
        const { rowCount } = await queryFn(
            `DELETE FROM public.push_subscriptions WHERE user_id = $1`,
            [ownerId],
        );
        return Number(rowCount) || 0;
    } catch (err) {
        if (err?.code === '42P01') {
            return 0;
        }
        throw err;
    }
}

export function normalizePushPreferences(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const pick = (camel, snake, fallback) => {
        if (typeof src[camel] === 'boolean') {
            return src[camel];
        }
        if (typeof src[snake] === 'boolean') {
            return src[snake];
        }
        return fallback;
    };
    return {
        newMedia: pick(
            'newMedia',
            'new_media',
            DEFAULT_PUSH_PREFERENCES.newMedia,
        ),
        guestDrops: pick(
            'guestDrops',
            'guest_drops',
            DEFAULT_PUSH_PREFERENCES.guestDrops,
        ),
        ownUploadsDone: pick(
            'ownUploadsDone',
            'own_uploads_done',
            DEFAULT_PUSH_PREFERENCES.ownUploadsDone,
        ),
        captions: pick(
            'captions',
            'captions',
            DEFAULT_PUSH_PREFERENCES.captions,
        ),
    };
}

export function validatePushPreferencesPatch(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return {
            ok: false,
            error: 'Некорректные настройки уведомлений',
        };
    }

    const keys = Object.keys(input);
    if (keys.length === 0) {
        return {
            ok: false,
            error: 'Укажите хотя бы одну настройку уведомлений',
        };
    }

    const patch = {};
    for (const key of keys) {
        if (!PUSH_PREFERENCE_KEY_SET.has(key)) {
            return {
                ok: false,
                error: 'Неизвестная настройка уведомлений',
            };
        }
        if (typeof input[key] !== 'boolean') {
            return {
                ok: false,
                error: 'Значение настройки уведомлений должно быть true или false',
            };
        }
        patch[key] = input[key];
    }

    return { ok: true, patch };
}

export async function getPushPreferencesForUser(userId, deps = {}) {
    const ownerId = String(userId ?? '').trim();
    if (!ownerId) {
        return { ...DEFAULT_PUSH_PREFERENCES };
    }
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    try {
        await ensureDbSchema();
        const { rows } = await queryFn(
            `SELECT new_media, guest_drops, own_uploads_done, captions
             FROM public.user_push_preferences
             WHERE user_id = $1
             LIMIT 1`,
            [ownerId],
        );
        return normalizePushPreferences(rows?.[0]);
    } catch (err) {
        if (err?.code === '42P01') {
            return { ...DEFAULT_PUSH_PREFERENCES };
        }
        throw err;
    }
}

export async function upsertPushPreferencesForUser(
    userId,
    patchInput,
    deps = {},
) {
    const ownerId = String(userId ?? '').trim();
    if (!ownerId) {
        throw new Error('userId is required');
    }

    const check = validatePushPreferencesPatch(patchInput);
    if (!check.ok) {
        const err = new Error(check.error);
        err.code = 'INVALID_PUSH_PREFERENCES';
        err.httpStatus = 400;
        throw err;
    }

    const { patch } = check;
    const hasOwn = (k) => Object.prototype.hasOwnProperty.call(patch, k);
    const newMedia = hasOwn('newMedia') ? patch.newMedia : null;
    const guestDrops = hasOwn('guestDrops') ? patch.guestDrops : null;
    const ownUploadsDone = hasOwn('ownUploadsDone')
        ? patch.ownUploadsDone
        : null;
    const captions = hasOwn('captions') ? patch.captions : null;

    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    await ensureDbSchema();

    const { rows } = await queryFn(
        `INSERT INTO public.user_push_preferences (
             user_id, new_media, guest_drops, own_uploads_done, captions, updated_at
         )
         VALUES (
             $1,
             COALESCE($2::boolean, true),
             COALESCE($3::boolean, true),
             COALESCE($4::boolean, true),
             COALESCE($5::boolean, false),
             CURRENT_TIMESTAMP
         )
         ON CONFLICT (user_id) DO UPDATE SET
             new_media = COALESCE($2::boolean, public.user_push_preferences.new_media),
             guest_drops = COALESCE($3::boolean, public.user_push_preferences.guest_drops),
             own_uploads_done = COALESCE($4::boolean, public.user_push_preferences.own_uploads_done),
             captions = COALESCE($5::boolean, public.user_push_preferences.captions),
             updated_at = CURRENT_TIMESTAMP
         RETURNING new_media, guest_drops, own_uploads_done, captions`,
        [ownerId, newMedia, guestDrops, ownUploadsDone, captions],
    );

    return normalizePushPreferences(rows?.[0] || patch);
}

export async function deletePushPreferencesForUser(userId, deps = {}) {
    const ownerId = String(userId ?? '').trim();
    if (!ownerId) {
        return 0;
    }
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    try {
        await ensureDbSchema();
        const { rowCount } = await queryFn(
            `DELETE FROM public.user_push_preferences WHERE user_id = $1`,
            [ownerId],
        );
        return Number(rowCount) || 0;
    } catch (err) {
        if (err?.code === '42P01') {
            return 0;
        }
        throw err;
    }
}

export function classifyPushPlatform(userAgent) {
    const ua = typeof userAgent === 'string' ? userAgent.trim() : '';
    if (!ua) {
        return 'Device';
    }
    if (/\biPad\b/i.test(ua)) {
        return 'iPad';
    }
    if (/\b(?:iPhone|iPod)\b/i.test(ua)) {
        return 'iPhone';
    }
    if (/\bAndroid\b/i.test(ua)) {
        return 'Android';
    }
    if (
        /\b(?:Windows NT|Win64|WOW64|Macintosh|Mac OS X|CrOS|X11)\b/i.test(
            ua,
        ) ||
        (/\bLinux\b/i.test(ua) && !/\bMobile\b/i.test(ua))
    ) {
        return 'Desktop';
    }
    return 'Device';
}

function toValidTimestamp(raw) {
    if (raw === null || raw === undefined || raw === '') {
        return null;
    }
    const date = raw instanceof Date ? raw : new Date(raw);
    const ms = date.getTime();
    if (!Number.isFinite(ms)) {
        return null;
    }
    return { iso: date.toISOString(), ms };
}

export async function getPushDeviceSummaryByUser(deps = {}) {
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    try {
        const { rows } = await queryFn(
            `SELECT user_id, user_agent, updated_at
             FROM public.push_subscriptions`,
            [],
        );
        const byUser = new Map();
        for (const row of rows || []) {
            const uid = String(row?.user_id ?? '').trim();
            if (!uid) {
                continue;
            }
            let entry = byUser.get(uid);
            if (!entry) {
                entry = {
                    pushDevices: 0,
                    platforms: new Set(),
                    lastPushMs: null,
                    lastPushAt: null,
                };
                byUser.set(uid, entry);
            }
            entry.pushDevices += 1;
            entry.platforms.add(classifyPushPlatform(row?.user_agent));
            const ts = toValidTimestamp(row?.updated_at);
            if (ts && (entry.lastPushMs === null || ts.ms > entry.lastPushMs)) {
                entry.lastPushMs = ts.ms;
                entry.lastPushAt = ts.iso;
            }
        }
        const summary = new Map();
        for (const [uid, entry] of byUser.entries()) {
            summary.set(uid, {
                pushDevices: entry.pushDevices,
                pushPlatforms: Array.from(entry.platforms).sort(),
                lastPushAt: entry.lastPushAt,
            });
        }
        return summary;
    } catch (err) {
        if (err?.code === '42P01') {
            return new Map();
        }
        throw err;
    }
}

export async function enqueueAlbumUploadNotification(
    {
        folderPath,
        uploaderUserId,
        uploaderName = '',
        kind = 'photo',
        notifyFamily = true,
    },
    deps = {},
) {
    if (!isWebPushEnabled(deps.env)) {
        return false;
    }

    const parsedFolder = parseCardPath(folderPath);
    const ownerId = String(uploaderUserId ?? '').trim();
    if (!parsedFolder || !ownerId) {
        return false;
    }

    const isVideo = String(kind || '').toLowerCase() === 'video';
    const photoInc = isVideo ? 0 : 1;
    const videoInc = isVideo ? 1 : 0;
    const shouldNotifyFamily = notifyFamily !== false;
    const familyPhotoInc = shouldNotifyFamily ? photoInc : 0;
    const familyVideoInc = shouldNotifyFamily ? videoInc : 0;
    const safeUploaderName = String(uploaderName || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80);

    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    await ensureDbSchema();

    await queryFn(
        `INSERT INTO public.push_notifications_queue (
             folder_path, uploader_user_id, uploader_name, photo_count, video_count,
             notify_family, family_photo_count, family_video_count, ready_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW() + INTERVAL '20 seconds')
         ON CONFLICT (folder_path, uploader_user_id) DO UPDATE SET
             uploader_name = EXCLUDED.uploader_name,
             photo_count = public.push_notifications_queue.photo_count + EXCLUDED.photo_count,
             video_count = public.push_notifications_queue.video_count + EXCLUDED.video_count,
             family_photo_count = public.push_notifications_queue.family_photo_count + EXCLUDED.family_photo_count,
             family_video_count = public.push_notifications_queue.family_video_count + EXCLUDED.family_video_count,
             notify_family = public.push_notifications_queue.notify_family OR EXCLUDED.notify_family,
             ready_at = NOW() + INTERVAL '20 seconds'`,
        [
            parsedFolder.path,
            ownerId,
            safeUploaderName,
            photoInc,
            videoInc,
            shouldNotifyFamily,
            familyPhotoInc,
            familyVideoInc,
        ],
    );
    return true;
}

function formatEnglishCount(count, singular, plural) {
    return count === 1 ? `${count} ${singular}` : `${count} ${plural}`;
}

function isRussianSingular(count) {
    return count % 10 === 1 && count % 100 !== 11;
}

function resolvePushTitle(appName, lang) {
    if (appName !== undefined) {
        const clean = sanitizeAppText(appName, 80);
        if (clean) {
            return clean;
        }
        return resolveAppNames(lang, {}).appName;
    }
    return resolveAppNames(lang, process.env).appName;
}

export function formatUploadNotificationBody({
    uploaderName,
    photoCount = 0,
    videoCount = 0,
    albumTitle = '',
    language = 'ru',
}) {
    const lang = normalizeLanguage(language, 'ru');
    const name =
        String(uploaderName || '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 80) || (lang === 'en' ? 'Someone' : 'Кто-то из семьи');
    const title =
        String(albumTitle || '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 120) || (lang === 'en' ? 'Album' : 'Альбом');
    const photos = Math.max(0, Math.floor(Number(photoCount) || 0));
    const videos = Math.max(0, Math.floor(Number(videoCount) || 0));

    if (lang === 'en') {
        if (videos > 0 && photos > 0) {
            return `${name} added ${formatEnglishCount(videos, 'video', 'videos')} and ${formatEnglishCount(photos, 'photo', 'photos')} to «${title}»`;
        }
        if (videos > 0) {
            return `${name} added ${formatEnglishCount(videos, 'video', 'videos')} to «${title}»`;
        }
        return `${name} added ${formatEnglishCount(photos || 1, 'photo', 'photos')} to «${title}»`;
    }

    if (videos > 0 && photos > 0) {
        return `${name} добавил(а) ${videos} видео и ${photos} фото в «${title}»`;
    }
    if (videos > 0) {
        return `${name} добавил(а) ${videos} видео в «${title}»`;
    }
    return `${name} добавил(а) ${photos || 1} фото в «${title}»`;
}

export function formatUploaderCompleteBody({
    photoCount = 0,
    videoCount = 0,
    albumTitle = '',
    language = 'ru',
}) {
    const lang = normalizeLanguage(language, 'ru');
    const title =
        String(albumTitle || '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 120) || (lang === 'en' ? 'Album' : 'Альбом');
    const photos = Math.max(0, Math.floor(Number(photoCount) || 0));
    const videos = Math.max(0, Math.floor(Number(videoCount) || 0));

    if (lang === 'en') {
        if (videos > 0 && photos > 0) {
            return `Done! ${formatEnglishCount(videos, 'video', 'videos')} and ${formatEnglishCount(photos, 'photo', 'photos')} are ready in «${title}»`;
        }
        if (videos > 0) {
            const verb = videos === 1 ? 'is ready' : 'are ready';
            return `Done! ${formatEnglishCount(videos, 'video', 'videos')} ${verb} in «${title}»`;
        }
        const count = photos || 1;
        const verb = count === 1 ? 'is ready' : 'are ready';
        return `Done! ${formatEnglishCount(count, 'photo', 'photos')} ${verb} in «${title}»`;
    }

    if (videos > 0 && photos > 0) {
        return `Готово! ${videos} видео и ${photos} фото загружены в «${title}»`;
    }
    if (videos > 0) {
        const verb = isRussianSingular(videos) ? 'загружено' : 'загружены';
        return `Готово! ${videos} видео ${verb} в «${title}»`;
    }
    const count = photos || 1;
    const verb = isRussianSingular(count) ? 'загружено' : 'загружены';
    return `Готово! ${count} фото ${verb} в «${title}»`;
}

export function buildPushNotificationPayload({
    folderPath,
    albumTitle,
    uploaderName,
    photoCount,
    videoCount,
    appName,
    language = 'ru',
    isGuestDrop = false,
}) {
    const lang = normalizeLanguage(language, 'ru');
    const cleanFolder = String(folderPath || '')
        .trim()
        .replace(/^\/+/, '');
    const title = resolvePushTitle(appName, lang);
    const tagPrefix = isGuestDrop ? 'guest-drop' : 'album-upload';

    // Никаких S3 URL, имён файлов или секретов — только безопасный относительный путь альбома
    return {
        title,
        body: formatUploadNotificationBody({
            uploaderName,
            photoCount,
            videoCount,
            albumTitle: albumTitle || cleanFolder,
            language: lang,
        }),
        url: cleanFolder ? `/${cleanFolder}` : '/',
        tag: cleanFolder ? `${tagPrefix}:${cleanFolder}` : tagPrefix,
    };
}

export function buildUploaderCompletePayload({
    folderPath,
    albumTitle,
    photoCount,
    videoCount,
    appName,
    language = 'ru',
}) {
    const lang = normalizeLanguage(language, 'ru');
    const cleanFolder = String(folderPath || '')
        .trim()
        .replace(/^\/+/, '');
    const title = resolvePushTitle(appName, lang);

    // Никаких S3 URL, имён файлов или секретов — только безопасный относительный путь альбома
    return {
        title,
        body: formatUploaderCompleteBody({
            photoCount,
            videoCount,
            albumTitle: albumTitle || cleanFolder,
            language: lang,
        }),
        url: cleanFolder ? `/${cleanFolder}` : '/',
        tag: cleanFolder ? `upload-done:${cleanFolder}` : 'upload-done',
    };
}

export function buildTestPushPayload({ appName, language = 'ru' } = {}) {
    const lang = normalizeLanguage(language, 'ru');
    const title = resolvePushTitle(appName, lang);
    const body =
        lang === 'en'
            ? 'Notifications are working on this device!'
            : 'Уведомления работают на этом устройстве!';

    return {
        title,
        body,
        url: '/',
        tag: 'pg-push-test',
    };
}

export function buildCaptionNotificationPayload({
    actorName,
    folderPath,
    albumTitle,
    appName,
    language = 'ru',
} = {}) {
    const lang = normalizeLanguage(language, 'ru');
    const cleanFolder = String(folderPath || '')
        .trim()
        .replace(/^\/+/, '');
    const title = resolvePushTitle(appName, lang);
    const name =
        String(actorName || '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 80) || (lang === 'en' ? 'Someone' : 'Кто-то из семьи');
    const album =
        String(albumTitle || cleanFolder || '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 120) || (lang === 'en' ? 'Album' : 'Альбом');
    // Lock-screen safe: никогда не включаем текст подписи или S3-ключи
    const body =
        lang === 'en'
            ? `${name} added a caption in «${album}»`
            : `${name} добавил(а) подпись в «${album}»`;

    return {
        title,
        body,
        url: cleanFolder ? `/${cleanFolder}` : '/',
        tag: cleanFolder ? `media-caption:${cleanFolder}` : 'media-caption',
    };
}

function isInCaptionCooldown(cooldownKey, nowMs, cooldownMs) {
    if (!cooldownKey || cooldownMs <= 0) {
        return false;
    }
    const existing = captionCooldownMap.get(cooldownKey);
    return existing !== undefined && nowMs - existing < cooldownMs;
}

function recordCaptionCooldown(cooldownKey, nowMs, cooldownMs) {
    if (!cooldownKey || cooldownMs <= 0) {
        return true;
    }
    if (isInCaptionCooldown(cooldownKey, nowMs, cooldownMs)) {
        return false;
    }
    if (captionCooldownMap.size >= MAX_CAPTION_COOLDOWN_ENTRIES) {
        for (const [k, ts] of captionCooldownMap.entries()) {
            if (nowMs - ts >= cooldownMs) {
                captionCooldownMap.delete(k);
            }
        }
        while (captionCooldownMap.size >= MAX_CAPTION_COOLDOWN_ENTRIES) {
            const oldestKey = captionCooldownMap.keys().next().value;
            if (oldestKey === undefined) {
                break;
            }
            captionCooldownMap.delete(oldestKey);
        }
    }
    captionCooldownMap.delete(cooldownKey);
    captionCooldownMap.set(cooldownKey, nowMs);
    return true;
}

export async function notifyMediaCaption(
    {
        actorUserId,
        actorName = '',
        folderPath,
        albumTitle = '',
        previewKey = '',
    } = {},
    deps = {},
) {
    const env = deps.env || process.env;
    if (!isWebPushEnabled(env)) {
        return {
            enabled: false,
            sent: 0,
            expired: 0,
            failed: 0,
            throttled: false,
        };
    }

    const parsedFolder = parseCardPath(folderPath);
    const cleanFolder =
        parsedFolder?.path ||
        String(folderPath || '')
            .trim()
            .replace(/^\/+/, '');
    if (!cleanFolder) {
        return {
            enabled: true,
            sent: 0,
            expired: 0,
            failed: 0,
            throttled: false,
        };
    }

    void previewKey;
    const actorId = String(actorUserId ?? '').trim();
    // Cooldown на уровне альбома на актора (не per-photo), чтобы массовая
    // правка подписей в одном альбоме слала не более 1 push за 60с на альбом.
    const cooldownKey = `${actorId}:${cleanFolder}`;
    const nowFn = typeof deps.now === 'function' ? deps.now : () => Date.now();
    const cooldownMs =
        typeof deps.cooldownMs === 'number' && Number.isFinite(deps.cooldownMs)
            ? Math.max(0, deps.cooldownMs)
            : CAPTION_PUSH_COOLDOWN_MS;

    if (isInCaptionCooldown(cooldownKey, nowFn(), cooldownMs)) {
        return {
            enabled: true,
            sent: 0,
            expired: 0,
            failed: 0,
            throttled: true,
        };
    }

    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    const sendFn = deps.sendNotification || sendPushViaSafeHttps;
    const loadVapid = deps.getVapidConfig || (() => getVapidConfig(deps));
    const loadAppConfig =
        deps.getAppConfig ||
        (() =>
            getAppConfig({
                query: deps.query,
                ensureSchema: ensureDbSchema,
                env,
            }));

    await ensureDbSchema();

    let recipients = [];
    try {
        const res = await queryFn(
            `SELECT ps.id, ps.user_id, ps.endpoint, ps.p256dh, ps.auth
             FROM public.push_subscriptions ps
             INNER JOIN public.users u ON u.id::text = ps.user_id
             INNER JOIN public.user_push_preferences upp ON upp.user_id = ps.user_id
             WHERE u.is_active = true
               AND upp.captions = true
               AND ps.user_id <> $1`,
            [actorId],
        );
        recipients = Array.isArray(res?.rows) ? res.rows : [];
    } catch (err) {
        if (err?.code === '42P01') {
            return {
                enabled: true,
                sent: 0,
                expired: 0,
                failed: 0,
                throttled: false,
            };
        }
        throw err;
    }

    // Early-return до загрузки VAPID и app_settings, если никто не включил opt-in captions
    if (recipients.length === 0) {
        return {
            enabled: true,
            sent: 0,
            expired: 0,
            failed: 0,
            throttled: false,
        };
    }

    const vapid = await loadVapid();
    if (!vapid?.enabled || !vapid.publicKey || !vapid.privateKey) {
        return {
            enabled: false,
            sent: 0,
            expired: 0,
            failed: 0,
            throttled: false,
        };
    }

    if (!recordCaptionCooldown(cooldownKey, nowFn(), cooldownMs)) {
        return {
            enabled: true,
            sent: 0,
            expired: 0,
            failed: 0,
            throttled: true,
        };
    }

    const resolvedConfig =
        deps.appName !== undefined && deps.language !== undefined
            ? {
                  appName: deps.appName,
                  language: normalizeLanguage(deps.language, 'ru'),
              }
            : await loadAppConfig();
    const effectiveLanguage = normalizeLanguage(
        deps.language ?? resolvedConfig?.language,
        'ru',
    );
    const effectiveAppName =
        deps.appName !== undefined ? deps.appName : resolvedConfig?.appName;

    const payload = buildCaptionNotificationPayload({
        actorName,
        folderPath: cleanFolder,
        albumTitle: albumTitle || cleanFolder,
        appName: effectiveAppName,
        language: effectiveLanguage,
    });

    const delivery = await deliverPushPayloadToSubscriptions({
        recipients,
        payloadJson: JSON.stringify(payload),
        vapid,
        queryFn,
        sendFn,
        env,
        logPrefix: '[push-caption]',
    });

    return {
        enabled: true,
        sent: delivery.sent,
        expired: delivery.expired,
        failed: delivery.failed,
        throttled: false,
    };
}

async function deliverPushPayloadToSubscriptions({
    recipients,
    payloadJson,
    vapid,
    queryFn,
    sendFn,
    env,
    signal = null,
    logPrefix = '[push-worker]',
}) {
    let sent = 0;
    let expired = 0;
    let failed = 0;

    if (!recipients.length) {
        return { sent, expired, failed };
    }

    await runWithLimit(recipients, 5, async (sub) => {
        if (signal?.aborted) {
            return;
        }
        const check = validatePushSubscription(
            {
                endpoint: sub.endpoint,
                keys: { p256dh: sub.p256dh, auth: sub.auth },
            },
            { env },
        );
        if (!check.ok) {
            await queryFn(
                `DELETE FROM public.push_subscriptions WHERE id = $1`,
                [sub.id],
            ).catch(() => {});
            expired += 1;
            return;
        }

        try {
            await sendFn(check.subscription, payloadJson, {
                vapidDetails: {
                    subject: vapid.subject,
                    publicKey: vapid.publicKey,
                    privateKey: vapid.privateKey,
                },
                TTL: PUSH_TTL_SEC,
                timeoutMs: PUSH_SEND_TIMEOUT_MS,
                env,
                signal,
            });
            sent += 1;
        } catch (err) {
            if (err?.name === 'AbortError' || err?.code === 'PUSH_ABORTED') {
                return;
            }
            const statusCode = Number(err?.statusCode);
            const isVapidMismatch403 =
                statusCode === 403 &&
                /vapid|unauthorized|mismatch|invalid.*key/i.test(
                    String(err?.body || err?.message || ''),
                );
            if (
                statusCode === 404 ||
                statusCode === 410 ||
                isVapidMismatch403 ||
                isDeterministicInvalidKeyError(err) ||
                err instanceof PushSsrfError
            ) {
                await queryFn(
                    `DELETE FROM public.push_subscriptions WHERE id = $1`,
                    [sub.id],
                ).catch(() => {});
                expired += 1;
                return;
            }
            failed += 1;
            console.error(
                `${logPrefix} Push delivery failed:`,
                statusCode || err?.code || 'unknown',
                formatSafeError(err),
            );
        }
    });

    return { sent, expired, failed };
}

export async function sendTestPushForUser(
    { userId, endpoint = null } = {},
    deps = {},
) {
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    const sendFn = deps.sendNotification || sendPushViaSafeHttps;
    const loadVapid = deps.getVapidConfig || (() => getVapidConfig(deps));
    const env = deps.env || process.env;
    const loadAppConfig =
        deps.getAppConfig ||
        (() =>
            getAppConfig({
                query: deps.query,
                ensureSchema: ensureDbSchema,
                env,
            }));

    const vapid = await loadVapid();
    if (!vapid?.enabled || !vapid.publicKey || !vapid.privateKey) {
        return { enabled: false, sent: 0, expired: 0, failed: 0, total: 0 };
    }

    const ownerId = String(userId ?? '').trim();
    if (!ownerId) {
        return { enabled: true, sent: 0, expired: 0, failed: 0, total: 0 };
    }

    await ensureDbSchema();

    const rawEndpoint = typeof endpoint === 'string' ? endpoint.trim() : '';
    const cleanEndpoint = rawEndpoint ? normalizePushEndpoint(rawEndpoint) : '';
    const params = [ownerId];
    let endpointClause = '';
    if (cleanEndpoint) {
        params.push(cleanEndpoint);
        endpointClause = ' AND ps.endpoint = $2';
    }

    let recipients = [];
    try {
        const res = await queryFn(
            `SELECT ps.id, ps.user_id, ps.endpoint, ps.p256dh, ps.auth
             FROM public.push_subscriptions ps
             INNER JOIN public.users u ON u.id::text = ps.user_id
             WHERE ps.user_id = $1
               AND u.is_active = true${endpointClause}`,
            params,
        );
        recipients = Array.isArray(res?.rows) ? res.rows : [];
    } catch (err) {
        if (err?.code === '42P01') {
            return { enabled: true, sent: 0, expired: 0, failed: 0, total: 0 };
        }
        throw err;
    }

    const total = recipients.length;
    if (total === 0) {
        return { enabled: true, sent: 0, expired: 0, failed: 0, total: 0 };
    }

    const resolvedConfig =
        deps.appName !== undefined && deps.language !== undefined
            ? {
                  appName: deps.appName,
                  language: normalizeLanguage(deps.language, 'ru'),
              }
            : await loadAppConfig();
    const effectiveLanguage = normalizeLanguage(
        deps.language ?? resolvedConfig?.language,
        'ru',
    );
    const effectiveAppName =
        deps.appName !== undefined ? deps.appName : resolvedConfig?.appName;

    const payload = buildTestPushPayload({
        appName: effectiveAppName,
        language: effectiveLanguage,
    });

    const delivery = await deliverPushPayloadToSubscriptions({
        recipients,
        payloadJson: JSON.stringify(payload),
        vapid,
        queryFn,
        sendFn,
        env,
        logPrefix: '[push-test]',
    });

    return {
        enabled: true,
        sent: delivery.sent,
        expired: delivery.expired,
        failed: delivery.failed,
        total,
    };
}

async function getFoldersWithActiveUploadSessions(queryFn) {
    try {
        const { rows } = await queryFn(
            `SELECT DISTINCT folder_path
             FROM public.upload_sessions
             WHERE status IN ('active', 'completing')
               AND expires_at > NOW()
               AND updated_at > NOW() - INTERVAL '5 minutes'`,
            [],
        );
        return new Set(
            (rows || [])
                .map((r) => String(r?.folder_path || '').trim())
                .filter(Boolean),
        );
    } catch (err) {
        if (err?.code === '42P01') {
            return new Set();
        }
        return new Set();
    }
}

async function runWithLimit(items, limit, fn) {
    if (!items.length) {
        return;
    }
    let idx = 0;
    const workers = Array.from(
        { length: Math.min(limit, items.length) },
        async () => {
            while (idx < items.length) {
                const current = items[idx];
                idx += 1;
                await fn(current);
            }
        },
    );
    await Promise.all(workers);
}

function resolveBatchCounts(batch) {
    const photoCount = Math.max(0, Number(batch?.photo_count) || 0);
    const videoCount = Math.max(0, Number(batch?.video_count) || 0);
    const rawFamilyPhotos = Math.max(0, Number(batch?.family_photo_count) || 0);
    const rawFamilyVideos = Math.max(0, Number(batch?.family_video_count) || 0);
    // Обратная совместимость для строк очереди, созданных до миграции family_*_count
    const isLegacyFamilyFallback =
        batch?.notify_family === true &&
        rawFamilyPhotos === 0 &&
        rawFamilyVideos === 0 &&
        photoCount + videoCount > 0;
    return {
        photoCount,
        videoCount,
        familyPhotoCount: isLegacyFamilyFallback ? photoCount : rawFamilyPhotos,
        familyVideoCount: isLegacyFamilyFallback ? videoCount : rawFamilyVideos,
    };
}

export async function flushReadyPushBatches(deps = {}) {
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    const getActiveJobFolders =
        deps.getFoldersWithActiveJobs || getFoldersWithActiveJobs;
    const getActiveSessionFolders =
        deps.getFoldersWithActiveUploadSessions ||
        (() => getFoldersWithActiveUploadSessions(queryFn));
    const sendFn = deps.sendNotification || sendPushViaSafeHttps;
    const loadVapid = deps.getVapidConfig || (() => getVapidConfig(deps));
    const env = deps.env || process.env;
    const signal = deps.signal || null;
    const nowFn = typeof deps.now === 'function' ? deps.now : () => Date.now();
    const loadAppConfig =
        deps.getAppConfig ||
        (() =>
            getAppConfig({
                query: deps.query,
                ensureSchema: ensureDbSchema,
                env,
            }));

    if (signal?.aborted) {
        return {
            enabled: true,
            batches: 0,
            sent: 0,
            expired: 0,
            failed: 0,
            retried: 0,
        };
    }

    const vapid = await loadVapid();
    if (!vapid?.enabled || !vapid.publicKey || !vapid.privateKey) {
        return {
            enabled: false,
            batches: 0,
            sent: 0,
            expired: 0,
            failed: 0,
            retried: 0,
        };
    }

    await ensureDbSchema();
    if (signal?.aborted) {
        return {
            enabled: true,
            batches: 0,
            sent: 0,
            expired: 0,
            failed: 0,
            retried: 0,
        };
    }

    const [activeJobFolders, activeSessionFolders] = await Promise.all([
        getActiveJobFolders(['photo-upload', 'video-upload']).catch(
            () => new Set(),
        ),
        getActiveSessionFolders().catch(() => new Set()),
    ]);
    const busyList = Array.from(
        new Set([...activeJobFolders, ...activeSessionFolders]),
    );
    const leaseToken = deps.leaseToken || crypto.randomUUID();

    let claimedRows = [];
    try {
        // Арендуем не более 5 готовых батчей за тик с уникальным lease_token fencing,
        // чтобы аренда гарантированно укладывалась в PUSH_BATCH_LEASE_SEC и устаревший
        // воркер не мог удалить или списать строку, перехваченную другим процессом.
        // Условие OR created_at <= NOW() - PUSH_BATCH_MAX_WAIT_SEC (для retry_count = 0)
        // гарантирует отправку даже при непрерывных загрузках чаще 20 сек.
        const claimed = await queryFn(
            `WITH due AS (
                 SELECT id
                 FROM public.push_notifications_queue
                 WHERE (locked_until IS NULL OR locked_until <= NOW())
                   AND (
                       (ready_at <= NOW() AND NOT (folder_path = ANY($1::text[])))
                       OR created_at <= NOW() - make_interval(secs => $2)
                       AND retry_count = 0
                   )
                 ORDER BY ready_at ASC
                 LIMIT 5
                 FOR UPDATE SKIP LOCKED
             )
             UPDATE public.push_notifications_queue q
             SET locked_until = NOW() + make_interval(secs => $3),
                 lease_token = $4
             FROM due
             WHERE q.id = due.id
             RETURNING q.id, q.folder_path, q.uploader_user_id, q.uploader_name,
                       q.photo_count, q.video_count, q.family_photo_count,
                       q.family_video_count, q.notify_family, q.retry_count,
                       q.lease_token, q.created_at`,
            [
                busyList,
                PUSH_BATCH_MAX_WAIT_SEC,
                PUSH_BATCH_LEASE_SEC,
                leaseToken,
            ],
        );
        claimedRows = Array.isArray(claimed?.rows) ? claimed.rows : [];
    } catch (err) {
        if (err?.code === '42P01') {
            return {
                enabled: true,
                batches: 0,
                sent: 0,
                expired: 0,
                failed: 0,
                retried: 0,
            };
        }
        throw err;
    }

    if (claimedRows.length === 0) {
        return {
            enabled: true,
            batches: 0,
            sent: 0,
            expired: 0,
            failed: 0,
            retried: 0,
        };
    }

    const resolvedConfig =
        deps.appName !== undefined && deps.language !== undefined
            ? {
                  appName: deps.appName,
                  language: normalizeLanguage(deps.language, 'ru'),
              }
            : await loadAppConfig();
    const effectiveLanguage = normalizeLanguage(
        deps.language ?? resolvedConfig?.language,
        'ru',
    );
    const effectiveAppName =
        deps.appName !== undefined ? deps.appName : resolvedConfig?.appName;

    // Батч-загрузка названий альбомов за 1 запрос (убираем N+1)
    const uniqueFolders = [
        ...new Set(
            claimedRows
                .map((b) => String(b.folder_path || '').trim())
                .filter(Boolean),
        ),
    ];
    const titleByPath = new Map();
    if (uniqueFolders.length > 0) {
        const cardsRes = await queryFn(
            `SELECT path, title FROM public.cards WHERE path = ANY($1::text[])`,
            [uniqueFolders],
        );
        for (const row of cardsRes?.rows || []) {
            if (row?.path && row?.title) {
                titleByPath.set(row.path, row.title);
            }
        }
    }

    const activeBatches = claimedRows.filter((b) => {
        const counts = resolveBatchCounts(b);
        return (
            counts.photoCount + counts.videoCount > 0 &&
            titleByPath.has(b.folder_path)
        );
    });
    const needsFamilySubs = activeBatches.some((b) => {
        const counts = resolveBatchCounts(b);
        return counts.familyPhotoCount + counts.familyVideoCount > 0;
    });
    const uploaderIds = [
        ...new Set(
            activeBatches
                .map((b) => String(b.uploader_user_id))
                .filter(Boolean),
        ),
    ];

    // Батч-загрузка активных подписок и пользовательских настроек за 1 запрос (убираем N+1)
    let allActiveSubs = [];
    if (activeBatches.length > 0) {
        const subsRes = needsFamilySubs
            ? await queryFn(
                  `SELECT ps.id, ps.user_id, ps.endpoint, ps.p256dh, ps.auth,
                          COALESCE(upp.new_media, true) AS pref_new_media,
                          COALESCE(upp.guest_drops, true) AS pref_guest_drops,
                          COALESCE(upp.own_uploads_done, true) AS pref_own_uploads_done
                   FROM public.push_subscriptions ps
                   INNER JOIN public.users u ON u.id::text = ps.user_id
                   LEFT JOIN public.user_push_preferences upp ON upp.user_id = ps.user_id
                   WHERE u.is_active = true`,
                  [],
              )
            : await queryFn(
                  `SELECT ps.id, ps.user_id, ps.endpoint, ps.p256dh, ps.auth,
                          COALESCE(upp.new_media, true) AS pref_new_media,
                          COALESCE(upp.guest_drops, true) AS pref_guest_drops,
                          COALESCE(upp.own_uploads_done, true) AS pref_own_uploads_done
                   FROM public.push_subscriptions ps
                   INNER JOIN public.users u ON u.id::text = ps.user_id
                   LEFT JOIN public.user_push_preferences upp ON upp.user_id = ps.user_id
                   WHERE ps.user_id = ANY($1::text[])
                     AND u.is_active = true`,
                  [uploaderIds],
              );
        allActiveSubs = Array.isArray(subsRes?.rows) ? subsRes.rows : [];
    }

    let sent = 0;
    let expired = 0;
    let failed = 0;
    let processedBatches = 0;
    let retried = 0;

    for (const batch of claimedRows) {
        if (signal?.aborted) {
            break;
        }
        const { photoCount, videoCount, familyPhotoCount, familyVideoCount } =
            resolveBatchCounts(batch);
        const batchLeaseToken = batch.lease_token || leaseToken;
        const albumTitle = titleByPath.get(batch.folder_path);

        let batchSent = 0;
        let batchFailed = 0;

        const deliverToRecipients = async (recipients, payloadJson) => {
            const res = await deliverPushPayloadToSubscriptions({
                recipients,
                payloadJson,
                vapid,
                queryFn,
                sendFn,
                env,
                signal,
                logPrefix: '[push-worker]',
            });
            sent += res.sent;
            expired += res.expired;
            failed += res.failed;
            batchSent += res.sent;
            batchFailed += res.failed;
        };

        if (photoCount + videoCount > 0 && albumTitle) {
            const uploaderId = String(batch.uploader_user_id);
            const isGuestDrop = uploaderId.startsWith('drop:');

            if (familyPhotoCount + familyVideoCount > 0) {
                const familyRecipients = allActiveSubs.filter(
                    (s) =>
                        String(s.user_id) !== uploaderId &&
                        (isGuestDrop
                            ? s.pref_guest_drops !== false
                            : s.pref_new_media !== false),
                );
                if (familyRecipients.length > 0) {
                    const familyPayload = buildPushNotificationPayload({
                        folderPath: batch.folder_path,
                        albumTitle,
                        uploaderName: batch.uploader_name,
                        photoCount: familyPhotoCount,
                        videoCount: familyVideoCount,
                        appName: effectiveAppName,
                        language: effectiveLanguage,
                        isGuestDrop,
                    });
                    await deliverToRecipients(
                        familyRecipients,
                        JSON.stringify(familyPayload),
                    );
                }
            }

            if (!signal?.aborted && !isGuestDrop) {
                const uploaderRecipients = allActiveSubs.filter(
                    (s) =>
                        String(s.user_id) === uploaderId &&
                        s.pref_own_uploads_done !== false,
                );
                if (uploaderRecipients.length > 0) {
                    const uploaderPayload = buildUploaderCompletePayload({
                        folderPath: batch.folder_path,
                        albumTitle,
                        photoCount,
                        videoCount,
                        appName: effectiveAppName,
                        language: effectiveLanguage,
                    });
                    await deliverToRecipients(
                        uploaderRecipients,
                        JSON.stringify(uploaderPayload),
                    );
                }
            }
        }

        if (!signal?.aborted) {
            const retryCount = Math.max(0, Number(batch.retry_count) || 0);
            const createdAtMs = Date.parse(batch.created_at);
            const rowAgeMs = Number.isFinite(createdAtMs)
                ? Math.max(0, nowFn() - createdAtMs)
                : 0;
            const shouldRetry =
                batchFailed > 0 &&
                batchSent === 0 &&
                retryCount < PUSH_BATCH_MAX_RETRIES &&
                rowAgeMs < PUSH_BATCH_MAX_RETRY_AGE_MS;

            if (shouldRetry) {
                const retryRes = await queryFn(
                    `UPDATE public.push_notifications_queue
                     SET retry_count = retry_count + 1,
                         ready_at = NOW() + INTERVAL '60 seconds',
                         locked_until = NULL,
                         lease_token = NULL
                     WHERE id = $1
                       AND lease_token = $2`,
                    [batch.id, batchLeaseToken],
                );
                if (Number(retryRes?.rowCount) > 0) {
                    retried += 1;
                } else {
                    console.warn(
                        '[push-worker] Push batch lease lost before scheduling retry',
                        { batchId: batch.id },
                    );
                }
                continue;
            }

            const delRes = await queryFn(
                `DELETE FROM public.push_notifications_queue
                 WHERE id = $1
                   AND photo_count <= $2
                   AND video_count <= $3
                   AND lease_token = $4`,
                [batch.id, photoCount, videoCount, batchLeaseToken],
            );
            if (Number(delRes?.rowCount) > 0) {
                processedBatches += 1;
            } else {
                const updRes = await queryFn(
                    `UPDATE public.push_notifications_queue
                     SET photo_count = GREATEST(0, photo_count - $2),
                         video_count = GREATEST(0, video_count - $3),
                         family_photo_count = GREATEST(0, family_photo_count - $4),
                         family_video_count = GREATEST(0, family_video_count - $5),
                         notify_family = (
                             GREATEST(0, family_photo_count - $4) + GREATEST(0, family_video_count - $5)
                         ) > 0,
                         retry_count = 0,
                         locked_until = NULL,
                         lease_token = NULL,
                         created_at = NOW()
                     WHERE id = $1
                       AND lease_token = $6`,
                    [
                        batch.id,
                        photoCount,
                        videoCount,
                        familyPhotoCount,
                        familyVideoCount,
                        batchLeaseToken,
                    ],
                );
                if (Number(updRes?.rowCount) > 0) {
                    processedBatches += 1;
                } else {
                    console.warn(
                        '[push-worker] Push batch lease lost before finalizing batch',
                        { batchId: batch.id },
                    );
                }
            }
        }
    }

    return {
        enabled: true,
        batches: processedBatches,
        sent,
        expired,
        failed,
        retried,
    };
}
