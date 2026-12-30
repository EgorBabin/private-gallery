import crypto from 'crypto';
import * as redisModule from './redisClient.js';

const getRedisClient = redisModule.getRedisClient;

const PREVIEW_KEY_PREFIX = 'gallery:preview:'; // gallery:preview:2024/event
const MEDIA_KEY_PREFIX = 'gallery:media:'; // gallery:media:2024/event -> hash base -> json
const PREVIEW_GEN_PREFIX = 'gallery:gen:preview:';
const MEDIA_GEN_PREFIX = 'gallery:gen:media:';
const JOB_PROGRESS_PREFIX = 'gallery:job:'; // gallery:job:processing/...
const USER_AUTH_PREFIX = 'gallery:user_auth:'; // gallery:user_auth:<userId>
const CARD_EXISTS_PREFIX = 'gallery:card_exists:'; // gallery:card_exists:2024/event
const MEDIA_BUILT_FIELD = '__built';
const DEFAULT_TTL_SEC = Number(process.env.REDIS_CACHE_TTL_SEC || 24 * 60 * 60); // 24h
const GEN_TTL_SEC = Math.max(DEFAULT_TTL_SEC * 7, 7 * 24 * 60 * 60);
const JOB_PROGRESS_TTL_SEC = 24 * 60 * 60;
const USER_AUTH_TTL_SEC = 60;
const CARD_EXISTS_TTL_SEC = 60;
const HSET_CHUNK_SIZE = 500;
const IS_DEBUG_LOGS = (process.env.LOG_LEVEL || '').toLowerCase() === 'debug';

const LUA_SET_IF_GEN = `
local cur = tonumber(redis.call('GET', KEYS[1]) or '0')
if cur ~= tonumber(ARGV[1]) then
    return 0
end
redis.call('SET', KEYS[2], ARGV[2], 'EX', tonumber(ARGV[3]))
return 1
`;

const LUA_RENAME_IF_GEN = `
local cur = tonumber(redis.call('GET', KEYS[1]) or '0')
if cur ~= tonumber(ARGV[1]) then
    redis.call('DEL', KEYS[2])
    return 0
end
redis.call('RENAME', KEYS[2], KEYS[3])
redis.call('EXPIRE', KEYS[3], tonumber(ARGV[2]))
return 1
`;

// Пока Redis недоступен, держим короткий LRU-кэш в памяти процесса: другой процесс
// (worker) не может его сбросить, поэтому TTL маленький.
const MEMORY_TTL_MS = 60 * 1000;
const MEMORY_MAX_ENTRIES = 500;
export const LOCAL_GENERATIONS_MAX_ENTRIES = 2000;
const memoryCache = new Map();
const localGenerations = new Map();

function localGenGet(genKey) {
    if (!localGenerations.has(genKey)) {
        return 0;
    }
    const value = localGenerations.get(genKey);
    // Обновляем позицию для LRU
    localGenerations.delete(genKey);
    localGenerations.set(genKey, value);
    return value;
}

function localGenSet(genKey, value) {
    if (localGenerations.has(genKey)) {
        localGenerations.delete(genKey);
    } else {
        while (localGenerations.size >= LOCAL_GENERATIONS_MAX_ENTRIES) {
            const oldestKey = localGenerations.keys().next().value;
            if (oldestKey === undefined) {
                break;
            }
            localGenerations.delete(oldestKey);
        }
    }
    localGenerations.set(genKey, value);
}

export function getLocalGenerationsSizeForTests() {
    return localGenerations.size;
}

export function resetLocalGenerationsForTests() {
    localGenerations.clear();
}

function getRawRedisClientSafe() {
    if (typeof redisModule.getRawRedisClient === 'function') {
        return redisModule.getRawRedisClient();
    }
    return getRedisClient();
}

function memoryGet(key) {
    const entry = memoryCache.get(key);
    if (!entry) {
        return null;
    }
    if (entry.expiresAt <= Date.now()) {
        memoryCache.delete(key);
        return null;
    }
    // Обновляем позицию для LRU
    memoryCache.delete(key);
    memoryCache.set(key, entry);
    return entry.value;
}

function memorySet(key, value, ttlMs = MEMORY_TTL_MS) {
    const now = Date.now();
    if (memoryCache.has(key)) {
        memoryCache.delete(key);
    } else if (memoryCache.size >= MEMORY_MAX_ENTRIES) {
        // Сначала удаляем просроченные записи, затем самые старые (LRU)
        for (const [k, entry] of memoryCache.entries()) {
            if (entry.expiresAt <= now) {
                memoryCache.delete(k);
            }
        }
        while (memoryCache.size >= MEMORY_MAX_ENTRIES) {
            const oldestKey = memoryCache.keys().next().value;
            if (oldestKey === undefined) {
                break;
            }
            memoryCache.delete(oldestKey);
        }
    }
    memoryCache.set(key, { value, expiresAt: now + ttlMs });
}

function normalizePrefix(prefix) {
    return String(prefix || '').replace(/^\/+|\/+$/g, '');
}

function normalizeFolderPrefix(prefix) {
    return normalizePrefix(prefix).toLowerCase();
}

function cacheKeyForPrefix(prefix) {
    // prefix expected like '2024/event' (no leading/trailing slash, lowercased)
    return `${PREVIEW_KEY_PREFIX}${normalizeFolderPrefix(prefix)}`;
}

function mediaKeyForPrefix(prefix) {
    return `${MEDIA_KEY_PREFIX}${normalizeFolderPrefix(prefix)}`;
}

function previewGenKeyForPrefix(prefix) {
    return `${PREVIEW_GEN_PREFIX}${normalizeFolderPrefix(prefix)}`;
}

function mediaGenKeyForPrefix(prefix) {
    return `${MEDIA_GEN_PREFIX}${normalizeFolderPrefix(prefix)}`;
}

function jobProgressKey(statusKey) {
    return `${JOB_PROGRESS_PREFIX}${normalizePrefix(statusKey)}`;
}

function userAuthKey(userId) {
    return `${USER_AUTH_PREFIX}${Number(userId)}`;
}

function cardExistsKey(folderPath) {
    return `${CARD_EXISTS_PREFIX}${normalizeFolderPrefix(folderPath)}`;
}

function debug(...args) {
    if (IS_DEBUG_LOGS) {
        console.debug(...args);
    }
}

async function getGenerationByKey(genKey) {
    const client = getRedisClient();
    if (!client) {
        return localGenGet(genKey);
    }
    try {
        const raw = await client.get(genKey);
        return Number(raw) || 0;
    } catch {
        return localGenGet(genKey);
    }
}

async function bumpGenerationByKey(genKey) {
    const nextLocal = localGenGet(genKey) + 1;
    localGenSet(genKey, nextLocal);
    const client = getRedisClient();
    if (!client) {
        return nextLocal;
    }
    try {
        const next = await client.incr(genKey);
        await client.expire(genKey, GEN_TTL_SEC).catch(() => {});
        const numeric = Number(next) || nextLocal;
        localGenSet(genKey, numeric);
        return numeric;
    } catch {
        return nextLocal;
    }
}

export function getPreviewCacheGeneration(prefix) {
    return getGenerationByKey(previewGenKeyForPrefix(prefix));
}

export function bumpPreviewCacheGeneration(prefix) {
    return bumpGenerationByKey(previewGenKeyForPrefix(prefix));
}

export function getMediaIndexGeneration(prefix) {
    return getGenerationByKey(mediaGenKeyForPrefix(prefix));
}

export function bumpMediaIndexGeneration(prefix) {
    return bumpGenerationByKey(mediaGenKeyForPrefix(prefix));
}

export async function getPreviewCache(prefix) {
    const key = cacheKeyForPrefix(prefix);
    const client = getRedisClient();
    if (!client) {
        return memoryGet(key);
    }
    try {
        const raw = await client.get(key);
        if (!raw) {
            return null;
        }
        debug(`[Redis] Cache hit for ${prefix}`);
        return JSON.parse(raw);
    } catch (err) {
        debug(`[Redis] Cache read failed for ${prefix}:`, err.message);
        return memoryGet(key);
    }
}

export async function setPreviewCache(prefix, items, opts = {}) {
    const key = cacheKeyForPrefix(prefix);
    const genKey = previewGenKeyForPrefix(prefix);
    const list = items || [];
    const expectedGeneration =
        opts &&
        opts.expectedGeneration !== undefined &&
        opts.expectedGeneration !== null
            ? Number(opts.expectedGeneration)
            : null;

    // память процесса только как запасной вариант, пока Redis недоступен:
    // иначе в ней копились бы листинги всех папок
    const client = getRedisClient();
    if (!client) {
        if (
            expectedGeneration !== null &&
            localGenGet(genKey) !== expectedGeneration
        ) {
            return false;
        }
        memorySet(key, list);
        return true;
    }
    try {
        const serialized = JSON.stringify(list);
        if (expectedGeneration !== null) {
            const committed = await client.eval(
                LUA_SET_IF_GEN,
                2,
                genKey,
                key,
                String(expectedGeneration),
                serialized,
                String(DEFAULT_TTL_SEC),
            );
            memoryCache.delete(key);
            return Number(committed) === 1;
        }
        await client.set(key, serialized, 'EX', DEFAULT_TTL_SEC);
        memoryCache.delete(key);
        debug(`[Redis] Cache set for ${prefix} (${list.length} items)`);
        return true;
    } catch (err) {
        debug(`[Redis] Cache write failed for ${prefix}:`, err.message);
        if (
            expectedGeneration !== null &&
            localGenGet(genKey) !== expectedGeneration
        ) {
            return false;
        }
        memorySet(key, list);
        return true;
    }
}

export async function addPreviewKey(prefix, item) {
    // Безопасный no-op при холодном кэше: никогда не создаём одноэлементный
    // кэш на 24 часа, скрывающий остальные файлы альбома.
    const expectedGeneration = await getPreviewCacheGeneration(prefix);
    const list = await getPreviewCache(prefix);
    if (!Array.isArray(list)) {
        return false;
    }
    if (!list.find((i) => i.key === item.key)) {
        list.push(item);
        return setPreviewCache(prefix, list, { expectedGeneration });
    }
    return true;
}

export async function clearPreviewCache(prefix) {
    const key = cacheKeyForPrefix(prefix);
    const genKey = previewGenKeyForPrefix(prefix);
    memoryCache.delete(key);
    await bumpGenerationByKey(genKey);
    const client = getRedisClient();
    if (!client) {
        return;
    }
    try {
        await client.del(key);
        debug(`[Redis] Cache cleared for ${prefix}`);
    } catch (err) {
        debug(`[Redis] Cache clear failed for ${prefix}:`, err.message);
    }
}

// --- Индекс медиа папки: какие оригиналы/размеры/видео существуют ---
// Позволяет /original отдавать ссылки без единого запроса к S3.

/**
 * @returns {Promise<{built: boolean, entry: object|null}>}
 */
export async function getMediaIndexEntry(prefix, base) {
    const key = mediaKeyForPrefix(prefix);
    const client = getRedisClient();
    if (!client) {
        const index = memoryGet(key);
        return index
            ? { built: true, entry: index[base] || null }
            : { built: false, entry: null };
    }
    try {
        const [built, raw] = await client.hmget(key, MEDIA_BUILT_FIELD, base);
        if (!built) {
            return { built: false, entry: null };
        }
        return { built: true, entry: raw ? JSON.parse(raw) : null };
    } catch (err) {
        debug(`[Redis] Media index read failed for ${prefix}:`, err.message);
        const index = memoryGet(key);
        return index
            ? { built: true, entry: index[base] || null }
            : { built: false, entry: null };
    }
}

/**
 * Батч-чтение нескольких записей индекса медиа за один Redis HMGET.
 * @returns {Promise<{built: boolean, entries: Map<string, object|null>}>}
 */
export async function getMediaIndexEntriesBatch(prefix, bases) {
    const entries = new Map();
    const uniqueBases = [...new Set((bases || []).filter(Boolean))];
    if (uniqueBases.length === 0) {
        return { built: true, entries };
    }

    const key = mediaKeyForPrefix(prefix);
    const readFromMemory = () => {
        const index = memoryGet(key);
        if (!index) {
            return { built: false, entries };
        }
        for (const base of uniqueBases) {
            entries.set(base, index[base] || null);
        }
        return { built: true, entries };
    };

    const client = getRedisClient();
    if (!client) {
        return readFromMemory();
    }
    try {
        const values = await client.hmget(
            key,
            MEDIA_BUILT_FIELD,
            ...uniqueBases,
        );
        if (!values[0]) {
            return { built: false, entries };
        }
        for (let i = 0; i < uniqueBases.length; i += 1) {
            const raw = values[i + 1];
            entries.set(uniqueBases[i], raw ? JSON.parse(raw) : null);
        }
        return { built: true, entries };
    } catch (err) {
        debug(
            `[Redis] Media index batch read failed for ${prefix}:`,
            err.message,
        );
        return readFromMemory();
    }
}

export async function setMediaIndex(prefix, entries, opts = {}) {
    const key = mediaKeyForPrefix(prefix);
    const genKey = mediaGenKeyForPrefix(prefix);
    const expectedGeneration =
        opts &&
        opts.expectedGeneration !== undefined &&
        opts.expectedGeneration !== null
            ? Number(opts.expectedGeneration)
            : null;
    const client = getRedisClient();
    if (!client) {
        if (
            expectedGeneration !== null &&
            localGenGet(genKey) !== expectedGeneration
        ) {
            return false;
        }
        memorySet(key, entries);
        return true;
    }
    try {
        const pairs = [[MEDIA_BUILT_FIELD, '1']];
        for (const [base, entry] of Object.entries(entries || {})) {
            pairs.push([base, JSON.stringify(entry)]);
        }

        if (expectedGeneration !== null) {
            const tmpKey = `${key}:tmp:${crypto.randomUUID()}`;
            try {
                for (let i = 0; i < pairs.length; i += HSET_CHUNK_SIZE) {
                    const chunk = pairs.slice(i, i + HSET_CHUNK_SIZE);
                    const flat = {};
                    for (const [field, val] of chunk) {
                        flat[field] = val;
                    }
                    await client.hset(tmpKey, flat);
                }
                await client.expire(tmpKey, 60);
                const committed = await client.eval(
                    LUA_RENAME_IF_GEN,
                    3,
                    genKey,
                    tmpKey,
                    key,
                    String(expectedGeneration),
                    String(DEFAULT_TTL_SEC),
                );
                memoryCache.delete(key);
                return Number(committed) === 1;
            } catch (tmpErr) {
                await client.del(tmpKey).catch(() => {});
                throw tmpErr;
            }
        }

        const multi = client.multi().del(key);
        for (let i = 0; i < pairs.length; i += HSET_CHUNK_SIZE) {
            const chunk = pairs.slice(i, i + HSET_CHUNK_SIZE);
            const flat = {};
            for (const [field, val] of chunk) {
                flat[field] = val;
            }
            multi.hset(key, flat);
        }
        await multi.expire(key, DEFAULT_TTL_SEC).exec();
        memoryCache.delete(key);
        return true;
    } catch (err) {
        debug(`[Redis] Media index write failed for ${prefix}:`, err.message);
        if (
            expectedGeneration !== null &&
            localGenGet(genKey) !== expectedGeneration
        ) {
            return false;
        }
        memorySet(key, entries);
        return true;
    }
}

export async function clearMediaIndex(prefix) {
    const key = mediaKeyForPrefix(prefix);
    const genKey = mediaGenKeyForPrefix(prefix);
    memoryCache.delete(key);
    await bumpGenerationByKey(genKey);
    const client = getRedisClient();
    if (!client) {
        return;
    }
    try {
        await client.del(key);
    } catch (err) {
        debug(`[Redis] Media index clear failed for ${prefix}:`, err.message);
    }
}

// --- Живой прогресс обработки загрузок (без лишних PUT в S3) ---
// Когда Redis недоступен, НЕ используем process-local memoryCache:
// backend и photo-worker работают в разных контейнерах, поэтому локальный
// memoryCache отдавал бы устаревший статус 'queued' 60s вместо чтения из S3.

export async function setJobProgress(statusKey, payload) {
    if (!statusKey || !payload || typeof payload !== 'object') {
        return;
    }
    const key = jobProgressKey(statusKey);
    const client = getRedisClient();
    if (!client) {
        return;
    }
    try {
        await client.set(
            key,
            JSON.stringify(payload),
            'EX',
            JOB_PROGRESS_TTL_SEC,
        );
        memoryCache.delete(key);
    } catch (err) {
        debug(
            `[Redis] Job progress write failed for ${statusKey}:`,
            err.message,
        );
    }
}

export async function getJobProgress(statusKey) {
    if (!statusKey) {
        return null;
    }
    const key = jobProgressKey(statusKey);
    const client = getRedisClient();
    if (!client) {
        return null;
    }
    try {
        const raw = await client.get(key);
        return raw ? JSON.parse(raw) : null;
    } catch (err) {
        debug(
            `[Redis] Job progress read failed for ${statusKey}:`,
            err.message,
        );
        return null;
    }
}

export async function getJobProgressBatch(statusKeys) {
    const result = new Map();
    const list = Array.isArray(statusKeys) ? statusKeys.filter(Boolean) : [];
    if (list.length === 0) {
        return result;
    }
    const client = getRedisClient();
    if (!client) {
        return result;
    }
    try {
        const redisKeys = list.map((sk) => jobProgressKey(sk));
        const values = await client.mget(redisKeys);
        for (let i = 0; i < list.length; i += 1) {
            if (values[i]) {
                try {
                    result.set(list[i], JSON.parse(values[i]));
                } catch {
                    // повреждённый JSON игнорируем — сработает fallback на S3
                }
            }
        }
        return result;
    } catch (err) {
        debug('[Redis] Job progress batch read failed:', err.message);
        return result;
    }
}

// --- Кэш роли и активности пользователя (мгновенная инвалидация при правках) ---

export async function getUserAuthCache(userId) {
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0) {
        return null;
    }
    const key = userAuthKey(id);
    const client = getRedisClient();
    if (!client) {
        return memoryGet(key);
    }
    try {
        const raw = await client.get(key);
        if (!raw) {
            return null;
        }
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') {
            return null;
        }
        const result = {
            role: String(parsed.role || 'user')
                .trim()
                .toLowerCase(),
            is_active: parsed.is_active !== false,
        };
        if (
            Number.isInteger(Number(parsed.session_version)) &&
            Number(parsed.session_version) > 0
        ) {
            result.session_version = Number(parsed.session_version);
        }
        return result;
    } catch (err) {
        debug(`[Redis] User auth cache read failed for ${id}:`, err.message);
        return memoryGet(key);
    }
}

export async function setUserAuthCache(userId, authState) {
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0 || !authState) {
        return;
    }
    const normalized = {
        role: String(authState.role || 'user')
            .trim()
            .toLowerCase(),
        is_active: authState.is_active !== false,
    };
    if (
        authState.session_version !== undefined &&
        authState.session_version !== null &&
        Number.isInteger(Number(authState.session_version)) &&
        Number(authState.session_version) > 0
    ) {
        normalized.session_version = Number(authState.session_version);
    }
    const key = userAuthKey(id);
    const client = getRedisClient();
    if (!client) {
        memorySet(key, normalized, USER_AUTH_TTL_SEC * 1000);
        return;
    }
    try {
        await client.set(
            key,
            JSON.stringify(normalized),
            'EX',
            USER_AUTH_TTL_SEC,
        );
        memoryCache.delete(key);
    } catch (err) {
        debug(`[Redis] User auth cache write failed for ${id}:`, err.message);
        memorySet(key, normalized, USER_AUTH_TTL_SEC * 1000);
    }
}

export async function invalidateUserAuthCache(userId) {
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0) {
        return true;
    }
    const key = userAuthKey(id);
    memoryCache.delete(key);
    const client = getRedisClient();
    if (!client) {
        return true;
    }
    for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
            await client.del(key);
            return true;
        } catch (err) {
            if (attempt < 2) {
                await new Promise((resolve) => setTimeout(resolve, 50));
                continue;
            }
            console.error(
                `[Redis] User auth cache invalidate failed for user ${id}:`,
                err?.message || err,
            );
            return false;
        }
    }
    return false;
}

// --- Кэш существования активной карточки (быстрая проверка доступа + мгновенная инвалидация) ---

export async function getCardExistsCache(folderPath) {
    const clean = normalizeFolderPrefix(folderPath);
    if (!clean) {
        return null;
    }
    const key = cardExistsKey(clean);
    const client = getRedisClient();
    if (!client) {
        return memoryGet(key);
    }
    try {
        const raw = await client.get(key);
        if (!raw) {
            return null;
        }
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') {
            return null;
        }
        return {
            exists: Boolean(parsed.exists),
            title: typeof parsed.title === 'string' ? parsed.title : null,
        };
    } catch (err) {
        debug(
            `[Redis] Card exists cache read failed for ${clean}:`,
            err.message,
        );
        return memoryGet(key);
    }
}

export async function setCardExistsCache(folderPath, card) {
    const clean = normalizeFolderPrefix(folderPath);
    if (!clean) {
        return;
    }
    const normalized = {
        exists: Boolean(card),
        title: typeof card?.title === 'string' ? card.title : null,
    };
    const key = cardExistsKey(clean);
    const client = getRedisClient();
    if (!client) {
        memorySet(key, normalized, CARD_EXISTS_TTL_SEC * 1000);
        return;
    }
    try {
        await client.set(
            key,
            JSON.stringify(normalized),
            'EX',
            CARD_EXISTS_TTL_SEC,
        );
        memoryCache.delete(key);
    } catch (err) {
        debug(
            `[Redis] Card exists cache write failed for ${clean}:`,
            err.message,
        );
        memorySet(key, normalized, CARD_EXISTS_TTL_SEC * 1000);
    }
}

export async function invalidateCardExistsCache(folderPath) {
    const clean = normalizeFolderPrefix(folderPath);
    if (!clean) {
        return;
    }
    const key = cardExistsKey(clean);
    memoryCache.delete(key);
    const client = getRedisClient();
    if (!client) {
        return;
    }
    try {
        await client.del(key);
    } catch (err) {
        debug(
            `[Redis] Card exists cache invalidate failed for ${clean}:`,
            err.message,
        );
    }
}

export async function closeRedisClient() {
    const client = getRawRedisClientSafe();
    if (!client) {
        return;
    }
    let timer = null;
    try {
        if (typeof client.quit === 'function') {
            await Promise.race([
                client.quit(),
                new Promise((resolve) => {
                    timer = setTimeout(resolve, 2000);
                    if (typeof timer.unref === 'function') {
                        timer.unref();
                    }
                }),
            ]);
        }
    } catch {
        // fallback to disconnect below
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
        if (
            client.status !== 'end' &&
            typeof client.disconnect === 'function'
        ) {
            try {
                client.disconnect();
            } catch {
                // ignore
            }
        }
    }
}

export default {
    getPreviewCache,
    setPreviewCache,
    addPreviewKey,
    clearPreviewCache,
    getPreviewCacheGeneration,
    bumpPreviewCacheGeneration,
    getMediaIndexEntry,
    getMediaIndexEntriesBatch,
    setMediaIndex,
    clearMediaIndex,
    getMediaIndexGeneration,
    bumpMediaIndexGeneration,
    setJobProgress,
    getJobProgress,
    getJobProgressBatch,
    getUserAuthCache,
    setUserAuthCache,
    invalidateUserAuthCache,
    getCardExistsCache,
    setCardExistsCache,
    invalidateCardExistsCache,
    closeRedisClient,
};
