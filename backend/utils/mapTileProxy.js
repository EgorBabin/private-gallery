import crypto from 'crypto';
import dns from 'dns';
import fs from 'fs/promises';
import https from 'https';
import net from 'net';
import os from 'os';
import path from 'path';
import { isPrivateOrReservedIp } from './pushService.js';

export const DEFAULT_MAP_TILE_URL =
    'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
export const DEFAULT_MAP_ATTRIBUTION = '© OpenStreetMap contributors';
export const DEFAULT_MAP_EXTERNAL_LINK_TEMPLATE =
    'https://www.openstreetmap.org/?mlat={lat}&mlon={lon}#map=15/{lat}/{lon}';
export const MAP_TILE_MIN_Z = 0;
export const MAP_TILE_MAX_Z = 19;
export const MAP_TILE_TIMEOUT_MS = 8000;
export const MAP_TILE_MAX_BYTES = 512 * 1024;
export const MAP_TILE_CACHE_MAX_BYTES = 30 * 1024 * 1024;
export const MAP_TILE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAP_TILE_TMP_ORPHAN_MS = 5 * 60 * 1000;
export const MAP_TILE_CACHE_CONTROL = 'private, max-age=86400';

const DEFAULT_CACHE_DIR = path.join(os.tmpdir(), 'pg-map-tiles');
const ALLOWED_TILE_PLACEHOLDERS = new Set(['z', 'x', 'y', 's']);
const SUBDOMAIN_LETTERS = ['a', 'b', 'c'];
const UNSIGNED_INT_RE = /^\d+$/;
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

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export class MapTileError extends Error {
    constructor(message, { code = 'MAP_TILE_ERROR', httpStatus = 502 } = {}) {
        super(message);
        this.name = 'MapTileError';
        this.code = code;
        this.httpStatus = httpStatus;
    }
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

function sanitizePrintableText(raw, maxLen) {
    if (raw === undefined || raw === null) {
        return '';
    }
    const str = String(raw);
    let cleaned = '';
    for (let i = 0; i < str.length; i += 1) {
        const code = str.charCodeAt(i);
        if (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f)) {
            cleaned += str[i];
        }
    }
    return cleaned.replace(/\s+/g, ' ').trim().slice(0, maxLen).trim();
}

function isSafePublicHostname(hostname) {
    const host = String(hostname || '')
        .trim()
        .toLowerCase();
    if (
        !host ||
        host.endsWith('.') ||
        host.includes(':') ||
        host.startsWith('[')
    ) {
        return false;
    }
    if (net.isIP(host) !== 0 || isPrivateOrReservedIp(host)) {
        return false;
    }
    if (!DNS_HOSTNAME_RE.test(host)) {
        return false;
    }
    if (
        host === 'localhost' ||
        BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
    ) {
        return false;
    }
    return true;
}

/**
 * Валидация координат тайла: строгие целые z: 0..19, 0 <= x, y < 2^z.
 */
export function parseTileCoords(zRaw, xRaw, yRaw) {
    const zStr = String(zRaw ?? '').trim();
    const xStr = String(xRaw ?? '').trim();
    const yStr = String(yRaw ?? '').trim();
    if (
        !UNSIGNED_INT_RE.test(zStr) ||
        !UNSIGNED_INT_RE.test(xStr) ||
        !UNSIGNED_INT_RE.test(yStr)
    ) {
        return null;
    }
    const z = Number.parseInt(zStr, 10);
    const x = Number.parseInt(xStr, 10);
    const y = Number.parseInt(yStr, 10);
    if (
        !Number.isSafeInteger(z) ||
        !Number.isSafeInteger(x) ||
        !Number.isSafeInteger(y) ||
        z < MAP_TILE_MIN_Z ||
        z > MAP_TILE_MAX_Z
    ) {
        return null;
    }
    const limit = 2 ** z;
    if (x < 0 || x >= limit || y < 0 || y >= limit) {
        return null;
    }
    return { z, x, y };
}

/**
 * SSRF-безопасная валидация шаблона URL тайлов (MAP_TILE_URL):
 * - строго https://, без учётных данных и нестандартных портов (только 443)
 * - разрешены только плейсхолдеры {z}, {x}, {y}, {s} ({z}, {x}, {y} обязательны)
 * - публичный FQDN (блокирует IP-адреса, localhost, Docker/internal/link-local/metadata)
 */
export function validateTileUrlTemplate(rawTemplate) {
    const template = String(rawTemplate ?? '').trim();
    if (
        !template ||
        template.length > 512 ||
        hasControlOrWhitespace(template)
    ) {
        return { ok: false, error: 'Invalid tile URL template' };
    }
    if (!template.startsWith('https://')) {
        return { ok: false, error: 'Tile URL template must use HTTPS' };
    }

    const placeholders = new Set();
    const placeholderRe = /\{([^}]*)\}/g;
    let match;
    while ((match = placeholderRe.exec(template)) !== null) {
        const key = match[1];
        if (!ALLOWED_TILE_PLACEHOLDERS.has(key)) {
            return {
                ok: false,
                error: `Unsupported placeholder {${key}} in tile URL template`,
            };
        }
        placeholders.add(key);
    }
    // Отклоняем незакрытые фигурные скобки
    const stripped = template.replace(/\{(?:z|x|y|s)\}/g, '0');
    if (stripped.includes('{') || stripped.includes('}')) {
        return { ok: false, error: 'Malformed braces in tile URL template' };
    }
    if (
        !placeholders.has('z') ||
        !placeholders.has('x') ||
        !placeholders.has('y')
    ) {
        return {
            ok: false,
            error: 'Tile URL template must include {z}, {x}, and {y}',
        };
    }

    const afterScheme = template.slice('https://'.length);
    const authorityEnd = afterScheme.search(/[/?#]/);
    const authority =
        authorityEnd >= 0 ? afterScheme.slice(0, authorityEnd) : afterScheme;
    if (
        authority.includes('{z}') ||
        authority.includes('{x}') ||
        authority.includes('{y}')
    ) {
        return {
            ok: false,
            error: 'Tile URL authority may only use {s} placeholder',
        };
    }

    const subdomainsToCheck = placeholders.has('s') ? SUBDOMAIN_LETTERS : ['a'];
    for (const sub of subdomainsToCheck) {
        for (const sampleCoord of ['0', '1']) {
            const sample = template
                .replace(/\{z\}/g, sampleCoord)
                .replace(/\{x\}/g, sampleCoord)
                .replace(/\{y\}/g, sampleCoord)
                .replace(/\{s\}/g, sub);
            let parsed;
            try {
                parsed = new URL(sample);
            } catch {
                return { ok: false, error: 'Invalid tile URL format' };
            }
            if (parsed.protocol !== 'https:') {
                return { ok: false, error: 'Tile URL must use HTTPS' };
            }
            if (parsed.username || parsed.password) {
                return {
                    ok: false,
                    error: 'Tile URL must not include credentials',
                };
            }
            if (parsed.port !== '' && parsed.port !== '443') {
                return {
                    ok: false,
                    error: 'Tile URL must use standard port 443',
                };
            }
            if (!isSafePublicHostname(parsed.hostname)) {
                return {
                    ok: false,
                    error: 'Tile URL host must be a public FQDN',
                };
            }
        }
    }

    return { ok: true, template };
}

/**
 * Валидация шаблона внешней ссылки на карту (MAP_EXTERNAL_LINK_TEMPLATE):
 * строго https://, содержит {lat} и {lon}, без пробелов/управляющих символов/кредов.
 */
export function validateExternalLinkTemplate(rawTemplate) {
    if (rawTemplate === null || rawTemplate === undefined) {
        return null;
    }
    const template = String(rawTemplate).trim();
    if (
        !template ||
        template.length > 512 ||
        hasControlOrWhitespace(template)
    ) {
        return null;
    }
    if (!template.startsWith('https://')) {
        return null;
    }
    if (!template.includes('{lat}') || !template.includes('{lon}')) {
        return null;
    }
    const sample = template
        .replaceAll('{lat}', '55.7558')
        .replaceAll('{lon}', '37.6173');
    try {
        const parsed = new URL(sample);
        if (parsed.protocol !== 'https:') {
            return null;
        }
        if (parsed.username || parsed.password) {
            return null;
        }
        if (!isSafePublicHostname(parsed.hostname)) {
            return null;
        }
    } catch {
        return null;
    }
    return template;
}

export function buildTileUserAgent(env = process.env) {
    const custom = sanitizePrintableText(env?.MAP_TILE_USER_AGENT, 200);
    if (custom) {
        return custom;
    }
    const rawFrontend = String(env?.FRONTEND_URL || '').trim();
    if (rawFrontend) {
        try {
            const parsed = new URL(rawFrontend);
            if (
                (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
                parsed.host
            ) {
                return sanitizePrintableText(
                    `PrivateGallery/2.0 (+${parsed.origin})`,
                    200,
                );
            }
        } catch {
            // fallback below
        }
    }
    return 'PrivateGallery/2.0 (+https://github.com/private-gallery)';
}

/**
 * Определяет MIME-тип растрового тайла строго по magic bytes (PNG / WebP / JPEG).
 */
export function detectTileImageMime(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 12) {
        return null;
    }
    if (buf.subarray(0, 8).equals(PNG_MAGIC)) {
        return { contentType: 'image/png', ext: 'png' };
    }
    if (
        buf.toString('latin1', 0, 4) === 'RIFF' &&
        buf.toString('latin1', 8, 12) === 'WEBP'
    ) {
        return { contentType: 'image/webp', ext: 'webp' };
    }
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
        return { contentType: 'image/jpeg', ext: 'jpg' };
    }
    return null;
}

export function getMapPublicConfig(env = process.env) {
    const rawEnabled = String(env?.MAP_STREETS_ENABLED ?? 'true')
        .trim()
        .toLowerCase();
    const rawTileUrl = String(env?.MAP_TILE_URL ?? '').trim();
    const tileUrlCandidate = rawTileUrl || DEFAULT_MAP_TILE_URL;
    const tileCheck = validateTileUrlTemplate(tileUrlCandidate);
    const streetsEnabled = rawEnabled !== 'false' && tileCheck.ok;

    const tileInvert =
        String(env?.MAP_TILE_INVERT ?? 'true')
            .trim()
            .toLowerCase() !== 'false';

    const attribution =
        sanitizePrintableText(env?.MAP_TILE_ATTRIBUTION, 160) ||
        DEFAULT_MAP_ATTRIBUTION;

    const rawExternal = env?.MAP_EXTERNAL_LINK_TEMPLATE;
    const externalLinkTemplate =
        rawExternal === undefined
            ? DEFAULT_MAP_EXTERNAL_LINK_TEMPLATE
            : validateExternalLinkTemplate(rawExternal);

    return {
        streetsEnabled,
        tileInvert,
        attribution,
        externalLinkTemplate,
    };
}

function createTileDnsPinnedLookup(baseLookup = dns.lookup) {
    return function tileDnsPinnedLookup(hostname, options, callback) {
        let opts = options;
        let cb = callback;
        if (typeof options === 'function') {
            cb = options;
            opts = {};
        }
        const host = String(hostname || '')
            .trim()
            .toLowerCase();
        if (!isSafePublicHostname(host)) {
            cb(
                new MapTileError(`Blocked non-public tile host: ${host}`, {
                    code: 'MAP_TILE_SSRF_BLOCKED',
                    httpStatus: 502,
                }),
            );
            return;
        }
        baseLookup(host, { all: true, verbatim: true }, (err, addresses) => {
            if (err) {
                cb(err);
                return;
            }
            const list = Array.isArray(addresses) ? addresses : [];
            if (list.length === 0) {
                cb(
                    new MapTileError(`No DNS records resolved for ${host}`, {
                        code: 'MAP_TILE_DNS_EMPTY',
                        httpStatus: 502,
                    }),
                );
                return;
            }
            for (const entry of list) {
                if (!entry?.address || isPrivateOrReservedIp(entry.address)) {
                    cb(
                        new MapTileError(
                            `Resolved non-public IP for tile host ${host}`,
                            {
                                code: 'MAP_TILE_SSRF_BLOCKED',
                                httpStatus: 502,
                            },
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

function resolveUpstreamTileUrl(template, { z, x, y }) {
    const sub = SUBDOMAIN_LETTERS[(x + y) % SUBDOMAIN_LETTERS.length];
    return template
        .replace(/\{z\}/g, String(z))
        .replace(/\{x\}/g, String(x))
        .replace(/\{y\}/g, String(y))
        .replace(/\{s\}/g, sub);
}

function fetchTileUpstream(
    tileUrl,
    {
        userAgent,
        timeoutMs = MAP_TILE_TIMEOUT_MS,
        maxBytes = MAP_TILE_MAX_BYTES,
        requestFn = https.request,
        lookupFn = dns.lookup,
    },
) {
    let parsed;
    try {
        parsed = new URL(tileUrl);
    } catch {
        return Promise.reject(
            new MapTileError('Invalid upstream tile URL', {
                code: 'MAP_TILE_SSRF_BLOCKED',
                httpStatus: 502,
            }),
        );
    }
    if (
        parsed.protocol !== 'https:' ||
        (parsed.port !== '' && parsed.port !== '443') ||
        parsed.username ||
        parsed.password ||
        !isSafePublicHostname(parsed.hostname)
    ) {
        return Promise.reject(
            new MapTileError('Blocked unsafe upstream tile URL', {
                code: 'MAP_TILE_SSRF_BLOCKED',
                httpStatus: 502,
            }),
        );
    }
    const agent = new https.Agent({
        keepAlive: false,
        lookup: createTileDnsPinnedLookup(lookupFn),
    });

    return new Promise((resolve, reject) => {
        let settled = false;
        let req = null;
        let timeoutTimer = null;

        const finish = (err, data) => {
            if (settled) {
                return;
            }
            settled = true;
            if (timeoutTimer) {
                clearTimeout(timeoutTimer);
                timeoutTimer = null;
            }
            try {
                agent.destroy();
            } catch {
                // ignore
            }
            if (err) {
                reject(err);
            } else {
                resolve(data);
            }
        };

        if (timeoutMs > 0) {
            timeoutTimer = setTimeout(() => {
                if (req && !req.destroyed) {
                    req.destroy();
                }
                finish(
                    new MapTileError('Upstream map tile request timed out', {
                        code: 'MAP_TILE_TIMEOUT',
                        httpStatus: 504,
                    }),
                );
            }, timeoutMs);
            if (typeof timeoutTimer.unref === 'function') {
                timeoutTimer.unref();
            }
        }

        try {
            req = requestFn(
                {
                    protocol: parsed.protocol,
                    hostname: parsed.hostname,
                    port: parsed.port ? Number(parsed.port) : 443,
                    path: `${parsed.pathname}${parsed.search}`,
                    method: 'GET',
                    agent,
                    headers: {
                        'User-Agent': userAgent,
                        Accept: 'image/png, image/webp, image/jpeg;q=0.9',
                    },
                },
                (res) => {
                    const statusCode = Number(res.statusCode) || 0;
                    if (statusCode !== 200) {
                        res.resume();
                        finish(
                            new MapTileError(
                                `Upstream tile server returned HTTP ${statusCode}`,
                                {
                                    code: 'MAP_TILE_UPSTREAM_STATUS',
                                    httpStatus: statusCode === 404 ? 404 : 502,
                                },
                            ),
                        );
                        return;
                    }

                    const declaredLen = Number(res.headers?.['content-length']);
                    if (
                        Number.isFinite(declaredLen) &&
                        declaredLen > maxBytes
                    ) {
                        res.destroy();
                        finish(
                            new MapTileError('Upstream tile exceeds max size', {
                                code: 'MAP_TILE_TOO_LARGE',
                                httpStatus: 502,
                            }),
                        );
                        return;
                    }

                    const chunks = [];
                    let totalBytes = 0;

                    res.on('data', (chunk) => {
                        const buf = Buffer.isBuffer(chunk)
                            ? chunk
                            : Buffer.from(chunk);
                        totalBytes += buf.length;
                        if (totalBytes > maxBytes) {
                            res.destroy();
                            finish(
                                new MapTileError(
                                    'Upstream tile exceeds max size',
                                    {
                                        code: 'MAP_TILE_TOO_LARGE',
                                        httpStatus: 502,
                                    },
                                ),
                            );
                            return;
                        }
                        chunks.push(buf);
                    });

                    res.on('error', (resErr) => {
                        finish(
                            new MapTileError(
                                `Upstream tile stream error: ${resErr?.message || 'error'}`,
                                {
                                    code: 'MAP_TILE_STREAM_ERROR',
                                    httpStatus: 502,
                                },
                            ),
                        );
                    });

                    res.on('end', () => {
                        const body = Buffer.concat(chunks, totalBytes);
                        const detected = detectTileImageMime(body);
                        if (!detected) {
                            finish(
                                new MapTileError(
                                    'Upstream tile payload is not a valid raster image',
                                    {
                                        code: 'MAP_TILE_INVALID_IMAGE',
                                        httpStatus: 502,
                                    },
                                ),
                            );
                            return;
                        }
                        // Намеренно не возвращаем ни одного upstream-заголовка (Set-Cookie и т.п. отбрасываются)
                        finish(null, {
                            buffer: body,
                            contentType: detected.contentType,
                            ext: detected.ext,
                        });
                    });
                },
            );

            req.on('error', (reqErr) => {
                if (reqErr instanceof MapTileError) {
                    finish(reqErr);
                    return;
                }
                finish(
                    new MapTileError(
                        `Upstream tile request failed: ${reqErr?.code || reqErr?.message || 'error'}`,
                        {
                            code: 'MAP_TILE_NETWORK_ERROR',
                            httpStatus: 502,
                        },
                    ),
                );
            });

            req.end();
        } catch (syncErr) {
            finish(
                syncErr instanceof MapTileError
                    ? syncErr
                    : new MapTileError('Failed to initiate tile request', {
                          code: 'MAP_TILE_REQUEST_ERROR',
                          httpStatus: 502,
                      }),
            );
        }
    });
}

export function createMapTileProxy(options = {}) {
    const cacheDir = options.cacheDir || DEFAULT_CACHE_DIR;
    const cacheMaxBytes =
        Number.isFinite(Number(options.cacheMaxBytes)) &&
        Number(options.cacheMaxBytes) > 0
            ? Number(options.cacheMaxBytes)
            : MAP_TILE_CACHE_MAX_BYTES;
    const cacheTtlMs =
        Number.isFinite(Number(options.cacheTtlMs)) &&
        Number(options.cacheTtlMs) > 0
            ? Number(options.cacheTtlMs)
            : MAP_TILE_CACHE_TTL_MS;
    const timeoutMs =
        Number.isFinite(Number(options.timeoutMs)) &&
        Number(options.timeoutMs) > 0
            ? Number(options.timeoutMs)
            : MAP_TILE_TIMEOUT_MS;
    const maxBytes =
        Number.isFinite(Number(options.maxBytes)) &&
        Number(options.maxBytes) > 0
            ? Number(options.maxBytes)
            : MAP_TILE_MAX_BYTES;
    const requestFn = options.requestFn || https.request;
    const lookupFn = options.lookupFn || dns.lookup;
    const nowFn = options.now || Date.now;
    const getEnv =
        typeof options.env === 'function'
            ? options.env
            : () => options.env || process.env;

    const inFlight = new Map();
    let prunePromise = null;
    let prunePending = false;
    let dirReadyPromise = null;

    const ensureCacheDir = () => {
        if (!dirReadyPromise) {
            dirReadyPromise = fs
                .mkdir(cacheDir, { recursive: true })
                .catch((err) => {
                    dirReadyPromise = null;
                    throw err;
                });
        }
        return dirReadyPromise;
    };

    const templateHash = (template) =>
        crypto.createHash('sha256').update(template).digest('hex').slice(0, 8);

    const tilePrefix = (tplHash, z, x, y) => `${tplHash}_${z}_${x}_${y}`;

    const readCachedTile = async (tplHash, z, x, y) => {
        const prefix = tilePrefix(tplHash, z, x, y);
        const now = nowFn();
        for (const ext of ['png', 'webp', 'jpg']) {
            const filePath = path.join(cacheDir, `${prefix}.${ext}`);
            let stat;
            try {
                stat = await fs.stat(filePath);
            } catch {
                continue;
            }
            if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) {
                await fs.unlink(filePath).catch(() => {});
                continue;
            }
            if (now - stat.mtimeMs >= cacheTtlMs) {
                await fs.unlink(filePath).catch(() => {});
                continue;
            }
            try {
                const buffer = await fs.readFile(filePath);
                const detected = detectTileImageMime(buffer);
                if (!detected) {
                    await fs.unlink(filePath).catch(() => {});
                    continue;
                }
                // Обновляем mtime для честного LRU-вытеснения
                const touchDate = new Date(now);
                await fs.utimes(filePath, touchDate, touchDate).catch(() => {});
                return {
                    buffer,
                    contentType: detected.contentType,
                    cacheHit: true,
                };
            } catch {
                continue;
            }
        }
        return null;
    };

    const enforceDiskCacheBounds = () => {
        if (prunePromise) {
            prunePending = true;
            return prunePromise;
        }
        const runSweep = async () => {
            const names = await fs.readdir(cacheDir).catch(() => []);
            const now = nowFn();
            const entries = [];
            let totalBytes = 0;

            for (const name of names) {
                const fullPath = path.join(cacheDir, name);
                let stat;
                try {
                    stat = await fs.stat(fullPath);
                } catch {
                    continue;
                }
                if (!stat.isFile()) {
                    continue;
                }
                if (name.startsWith('.tmp.')) {
                    if (now - stat.mtimeMs >= MAP_TILE_TMP_ORPHAN_MS) {
                        await fs.unlink(fullPath).catch(() => {});
                    }
                    continue;
                }
                if (now - stat.mtimeMs >= cacheTtlMs) {
                    await fs.unlink(fullPath).catch(() => {});
                    continue;
                }
                totalBytes += stat.size;
                entries.push({
                    fullPath,
                    size: stat.size,
                    mtimeMs: stat.mtimeMs,
                });
            }

            if (totalBytes <= cacheMaxBytes) {
                return;
            }

            entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
            const targetBytes = Math.floor(cacheMaxBytes * 0.85);
            for (const entry of entries) {
                if (totalBytes <= targetBytes) {
                    break;
                }
                await fs.unlink(entry.fullPath).catch(() => {});
                totalBytes -= entry.size;
            }
        };

        prunePromise = (async () => {
            try {
                do {
                    prunePending = false;
                    await runSweep();
                } while (prunePending);
            } finally {
                prunePromise = null;
            }
        })();
        return prunePromise;
    };

    const writeCachedTile = async (tplHash, z, x, y, buffer, ext) => {
        let tmpPath = null;
        try {
            await ensureCacheDir();
            const finalPath = path.join(
                cacheDir,
                `${tilePrefix(tplHash, z, x, y)}.${ext}`,
            );
            tmpPath = path.join(cacheDir, `.tmp.${crypto.randomUUID()}`);
            await fs.writeFile(tmpPath, buffer);
            await fs.rename(tmpPath, finalPath);
            tmpPath = null;
            const touchDate = new Date(nowFn());
            await fs.utimes(finalPath, touchDate, touchDate).catch(() => {});
            await enforceDiskCacheBounds();
        } catch {
            if (tmpPath) {
                await fs.unlink(tmpPath).catch(() => {});
            }
        }
    };

    async function getTile(zRaw, xRaw, yRaw) {
        const env = getEnv();
        const rawEnabled = String(env?.MAP_STREETS_ENABLED ?? 'true')
            .trim()
            .toLowerCase();
        if (rawEnabled === 'false') {
            throw new MapTileError('Street map tiles are disabled', {
                code: 'MAP_STREETS_DISABLED',
                httpStatus: 404,
            });
        }

        const coords = parseTileCoords(zRaw, xRaw, yRaw);
        if (!coords) {
            throw new MapTileError('Invalid tile coordinates', {
                code: 'MAP_TILE_INVALID_COORDS',
                httpStatus: 400,
            });
        }

        const rawTileUrl = String(env?.MAP_TILE_URL ?? '').trim();
        const tileCheck = validateTileUrlTemplate(
            rawTileUrl || DEFAULT_MAP_TILE_URL,
        );
        if (!tileCheck.ok) {
            throw new MapTileError(tileCheck.error, {
                code: 'MAP_TILE_TEMPLATE_INVALID',
                httpStatus: 404,
            });
        }

        const tplHash = templateHash(tileCheck.template);
        const cached = await readCachedTile(
            tplHash,
            coords.z,
            coords.x,
            coords.y,
        );
        if (cached) {
            return cached;
        }

        const flightKey = tilePrefix(tplHash, coords.z, coords.x, coords.y);
        if (inFlight.has(flightKey)) {
            return inFlight.get(flightKey);
        }

        const promise = (async () => {
            const upstreamUrl = resolveUpstreamTileUrl(
                tileCheck.template,
                coords,
            );
            const userAgent = buildTileUserAgent(env);
            const fetched = await fetchTileUpstream(upstreamUrl, {
                userAgent,
                timeoutMs,
                maxBytes,
                requestFn,
                lookupFn,
            });
            await writeCachedTile(
                tplHash,
                coords.z,
                coords.x,
                coords.y,
                fetched.buffer,
                fetched.ext,
            );
            return {
                buffer: fetched.buffer,
                contentType: fetched.contentType,
                cacheHit: false,
            };
        })().finally(() => {
            inFlight.delete(flightKey);
        });

        inFlight.set(flightKey, promise);
        return promise;
    }

    return {
        getTile,
        getPublicConfig: () => getMapPublicConfig(getEnv()),
        enforceDiskCacheBounds,
    };
}

const defaultProxy = createMapTileProxy();

export function getMapTile(z, x, y) {
    return defaultProxy.getTile(z, x, y);
}
