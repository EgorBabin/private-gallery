import pool from '../db.js';
import { ensureSchema } from './schema.js';

export const ALLOWED_LANGUAGES = new Set(['ru', 'en']);
export const DEFAULT_LANGUAGE = 'ru';
export const UI_LANGUAGE_SETTING_KEY = 'ui_language';
export const APP_CONFIG_CACHE_TTL_MS = 30 * 1000;

const APP_NAME_MAX_LEN = 80;
const APP_SHORT_NAME_MAX_LEN = 32;
const APP_SHORT_NAME_FALLBACK_LEN = 16;

const DEFAULT_APP_NAMES = Object.freeze({
    ru: {
        appName: 'Приватная галерея',
        appShortName: 'Галерея',
        description: 'Приватная семейная фото- и видеогалерея',
    },
    en: {
        appName: 'Private Gallery',
        appShortName: 'Gallery',
        description: 'Private family photo and video gallery',
    },
});

const MANIFEST_ICONS = Object.freeze([
    {
        src: '/icon-192.png',
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any',
    },
    {
        src: '/icon-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any',
    },
    {
        src: '/icon-maskable-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
    },
    {
        src: '/icon-192.svg',
        sizes: '192x192',
        type: 'image/svg+xml',
        purpose: 'any',
    },
    {
        src: '/icon-512.svg',
        sizes: '512x512',
        type: 'image/svg+xml',
        purpose: 'any',
    },
]);

const MANIFEST_SHARE_TARGET = Object.freeze({
    action: '/share-target',
    method: 'POST',
    enctype: 'multipart/form-data',
    params: {
        files: [
            {
                name: 'media',
                accept: ['image/*', 'video/*'],
            },
        ],
    },
});

let uiLanguageCache = null;

export function invalidateAppConfigCache() {
    uiLanguageCache = null;
}

export function sanitizeAppText(raw, maxLen = APP_NAME_MAX_LEN) {
    if (raw === null || raw === undefined) {
        return '';
    }
    const str = String(raw);
    let cleaned = '';
    for (let i = 0; i < str.length; i += 1) {
        const code = str.charCodeAt(i);
        if (code === 0x09 || code === 0x0a || code === 0x0d) {
            cleaned += ' ';
        } else if (
            code >= 0x20 &&
            code !== 0x7f &&
            (code < 0x80 || code > 0x9f)
        ) {
            cleaned += str[i];
        }
    }
    return cleaned.replace(/\s+/g, ' ').trim().slice(0, maxLen).trim();
}

function trimShortNameCleanly(raw, maxLen = APP_SHORT_NAME_FALLBACK_LEN) {
    const clean = sanitizeAppText(raw, APP_NAME_MAX_LEN);
    if (!clean) {
        return '';
    }
    if (clean.length <= maxLen) {
        return clean;
    }
    const sliced = clean.slice(0, maxLen);
    const lastSpace = sliced.lastIndexOf(' ');
    if (lastSpace >= 4) {
        return sliced.slice(0, lastSpace).trim();
    }
    return sliced.trim();
}

export function normalizeLanguage(value, fallback = DEFAULT_LANGUAGE) {
    const normalized = String(value ?? '')
        .trim()
        .toLowerCase();
    return ALLOWED_LANGUAGES.has(normalized) ? normalized : fallback;
}

export function resolveDefaultLanguage(env = process.env) {
    return normalizeLanguage(env?.DEFAULT_LANGUAGE, DEFAULT_LANGUAGE);
}

export function resolveAppNames(
    language = DEFAULT_LANGUAGE,
    env = process.env,
) {
    const lang = normalizeLanguage(language, DEFAULT_LANGUAGE);
    const defaults = DEFAULT_APP_NAMES[lang] || DEFAULT_APP_NAMES.ru;

    const configuredName =
        sanitizeAppText(env?.APP_NAME, APP_NAME_MAX_LEN) ||
        sanitizeAppText(env?.VITE_NAME, APP_NAME_MAX_LEN);
    const appName = configuredName || defaults.appName;

    const configuredShortName = sanitizeAppText(
        env?.APP_SHORT_NAME,
        APP_SHORT_NAME_MAX_LEN,
    );
    const appShortName =
        configuredShortName ||
        (configuredName
            ? trimShortNameCleanly(configuredName, APP_SHORT_NAME_FALLBACK_LEN)
            : '') ||
        defaults.appShortName;

    return { appName, appShortName };
}

export function getFallbackAppConfig(env = process.env) {
    const language = resolveDefaultLanguage(env);
    const { appName, appShortName } = resolveAppNames(language, env);
    return { appName, appShortName, language };
}

export async function getUiLanguage(deps = {}) {
    const env = deps.env || process.env;
    const nowFn = deps.now || Date.now;
    const ttlMs =
        Number.isFinite(Number(deps.cacheTtlMs)) && Number(deps.cacheTtlMs) >= 0
            ? Number(deps.cacheTtlMs)
            : APP_CONFIG_CACHE_TTL_MS;
    const canUseCache =
        !deps.skipCache && (!deps.query || deps.useCache === true);

    if (canUseCache && uiLanguageCache && nowFn() < uiLanguageCache.expiresAt) {
        return uiLanguageCache.dbLanguage || resolveDefaultLanguage(env);
    }

    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;

    let dbLanguage = null;
    try {
        if (!deps.skipEnsureSchema) {
            await ensureDbSchema();
        }
        const { rows } = await queryFn(
            `SELECT key, value
             FROM public.app_settings
             WHERE key = ANY($1::text[])`,
            [[UI_LANGUAGE_SETTING_KEY]],
        );
        const row = (rows || []).find(
            (r) => r?.key === UI_LANGUAGE_SETTING_KEY,
        );
        const raw = String(row?.value ?? '')
            .trim()
            .toLowerCase();
        if (ALLOWED_LANGUAGES.has(raw)) {
            dbLanguage = raw;
        }
    } catch (err) {
        if (err?.code !== '42P01') {
            throw err;
        }
    }

    if (canUseCache) {
        uiLanguageCache = {
            dbLanguage,
            expiresAt: nowFn() + ttlMs,
        };
    }

    return dbLanguage || resolveDefaultLanguage(env);
}

export async function setUiLanguage(lang, deps = {}) {
    if (typeof lang !== 'string' || !ALLOWED_LANGUAGES.has(lang)) {
        const err = new Error('Language must be "ru" or "en"');
        err.code = 'INVALID_LANGUAGE';
        err.httpStatus = 400;
        throw err;
    }

    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    const nowFn = deps.now || Date.now;
    const ttlMs =
        Number.isFinite(Number(deps.cacheTtlMs)) && Number(deps.cacheTtlMs) >= 0
            ? Number(deps.cacheTtlMs)
            : APP_CONFIG_CACHE_TTL_MS;

    if (!deps.skipEnsureSchema) {
        await ensureDbSchema();
    }

    await queryFn(
        `INSERT INTO public.app_settings (key, value, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (key) DO UPDATE SET
             value = EXCLUDED.value,
             updated_at = NOW()`,
        [UI_LANGUAGE_SETTING_KEY, lang],
    );

    if (!deps.query || deps.useCache === true) {
        uiLanguageCache = {
            dbLanguage: lang,
            expiresAt: nowFn() + ttlMs,
        };
    } else {
        invalidateAppConfigCache();
    }

    return lang;
}

export async function getAppConfig(deps = {}) {
    const env = deps.env || process.env;
    const language = await getUiLanguage(deps);
    const { appName, appShortName } = resolveAppNames(language, env);
    return { appName, appShortName, language };
}

export function buildWebManifest(config = {}) {
    const language = normalizeLanguage(config?.language, DEFAULT_LANGUAGE);
    const defaults = DEFAULT_APP_NAMES[language] || DEFAULT_APP_NAMES.ru;
    const name =
        sanitizeAppText(config?.appName, APP_NAME_MAX_LEN) || defaults.appName;
    const shortName =
        sanitizeAppText(config?.appShortName, APP_SHORT_NAME_MAX_LEN) ||
        defaults.appShortName;

    return {
        name,
        short_name: shortName,
        description: defaults.description,
        lang: language,
        start_url: '/',
        scope: '/',
        display: 'standalone',
        background_color: '#0d131c',
        theme_color: '#0d131c',
        icons: MANIFEST_ICONS.map((icon) => ({ ...icon })),
        share_target: {
            ...MANIFEST_SHARE_TARGET,
            params: {
                files: MANIFEST_SHARE_TARGET.params.files.map((file) => ({
                    ...file,
                    accept: [...file.accept],
                })),
            },
        },
    };
}
