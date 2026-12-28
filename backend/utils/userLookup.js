import { domainToASCII } from 'url';
import pool from '../db.js';
import { formatSafeError } from './logger.js';

// Поиск пользователя по email из массива users.email (общий для входа через
// Google и Яндекс).

const GMAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com']);
const YANDEX_DOMAINS = new Set([
    'yandex.ru',
    'yandex.com',
    'yandex.by',
    'yandex.kz',
    'yandex.ua',
    'ya.ru',
    'narod.ru',
]);
const DOMAIN_RE =
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,58}[a-z0-9])$/;

function normalizeDomain(raw) {
    const cleaned = String(raw || '')
        .trim()
        .toLowerCase();
    if (!cleaned) {
        return '';
    }
    const ascii = domainToASCII(cleaned).toLowerCase();
    if (!ascii || !DOMAIN_RE.test(ascii)) {
        return '';
    }
    return ascii;
}

/**
 * Приводит email к виду для сравнения: нижний регистр, а для Gmail (кроме
 * провайдера Yandex) ещё и без точек и "+метки" в имени — Gmail считает
 * john.doe и johndoe+x одним ящиком.
 */
export function normalizeEmailForMatch(email, { provider = null } = {}) {
    const lower = String(email || '')
        .trim()
        .toLowerCase();
    const at = lower.lastIndexOf('@');
    if (at < 1) {
        return lower;
    }
    let local = lower.slice(0, at);
    let domain = lower.slice(at + 1);
    const asciiDomain = domainToASCII(domain).toLowerCase();
    if (asciiDomain) {
        domain = asciiDomain;
    }
    if (provider !== 'yandex' && GMAIL_DOMAINS.has(domain)) {
        domain = 'gmail.com';
        local = local.split('+')[0].replace(/\./g, '');
    }
    return `${local}@${domain}`;
}

export function isGmailAddress(email) {
    const lower = String(email || '')
        .trim()
        .toLowerCase();
    const at = lower.lastIndexOf('@');
    if (at < 1) {
        return false;
    }
    const domain = lower.slice(at + 1);
    return GMAIL_DOMAINS.has(domain);
}

function resolveAllowedYandexDomains(env = process.env) {
    const allowed = new Set(YANDEX_DOMAINS);
    const extra = String(env?.YANDEX_ALLOWED_DOMAINS || '').trim();
    if (extra) {
        for (const item of extra.split(',')) {
            const domain = normalizeDomain(item);
            if (domain) {
                allowed.add(domain);
            }
        }
    }
    return allowed;
}

/**
 * Яндекс авторитетно подтверждает адрес только для собственных почтовых доменов
 * (yandex.ru/com/by/kz/ua, ya.ru, narod.ru) или явно разрешённых доменов Яндекс 360
 * (YANDEX_ALLOWED_DOMAINS, включая IDN/Punycode вроде .рф / xn--p1ai). Внешние
 * адреса (например @gmail.com) в Yandex ID не принимаются, чтобы исключить
 * межпровайдерный захват аккаунтов.
 */
export function isYandexAuthoritative(email, env = process.env) {
    const lower = String(email || '')
        .trim()
        .toLowerCase();
    const at = lower.lastIndexOf('@');
    if (at < 1) {
        return false;
    }
    const domain = normalizeDomain(lower.slice(at + 1));
    if (!domain) {
        return false;
    }
    return resolveAllowedYandexDomains(env).has(domain);
}

/** Отметка успешного входа для страницы статистики. */
export function recordLogin(userId, method) {
    pool.query(
        'UPDATE users SET last_login_at = CURRENT_TIMESTAMP, last_seen_at = CURRENT_TIMESTAMP, last_login_method = $2 WHERE id = $1',
        [Number(userId), method],
    ).catch((err) => {
        console.error('Failed to record login:', formatSafeError(err));
    });
}

async function queryUsersForEmailLookup(queryFn) {
    try {
        return await queryFn(
            'SELECT id, username, email, role, is_active, session_version FROM users ORDER BY id ASC',
        );
    } catch (err) {
        if (err?.code === '42703') {
            return queryFn(
                'SELECT id, username, email, role, is_active FROM users ORDER BY id ASC',
            );
        }
        throw err;
    }
}

/** @returns {Promise<object|null>} строка users или null */
export async function findUserByEmail(
    email,
    { provider = null, query = null } = {},
) {
    const target = normalizeEmailForMatch(email, { provider });
    if (!target.includes('@')) {
        return null;
    }
    const queryFn = query || ((sql, params) => pool.query(sql, params));
    // пользователей единицы, поэтому сравнение с нормализацией делаем в коде
    const { rows } = await queryUsersForEmailLookup(queryFn);
    const matches = (rows || []).filter((row) =>
        (Array.isArray(row.email) ? row.email : [row.email]).some(
            (item) => normalizeEmailForMatch(item, { provider }) === target,
        ),
    );
    if (matches.length === 0) {
        return null;
    }
    if (matches.length === 1) {
        return matches[0];
    }
    const activeMatches = matches.filter((row) => row.is_active !== false);
    if (activeMatches.length === 1) {
        return activeMatches[0];
    }
    if (activeMatches.length > 1) {
        console.error(
            `[auth] Ambiguous email collision across ${activeMatches.length} active users — refusing login`,
        );
        return null;
    }
    return matches[0];
}
