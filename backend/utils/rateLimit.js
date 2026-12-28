import net from 'net';

// Ограничение частоты запросов в памяти процесса (backend один).
// IP берётся из req.ip (с учётом trust proxy); IPv6 нормализуется до /64,
// а при переполнении вытесняются истёкшие/старейшие ключи, а не вся карта.

const MAX_TRACKED_IPS = 50000;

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

export function normalizeRateLimitKey(rawIp) {
    const clean = String(rawIp || '')
        .trim()
        .replace(/^\[|\]$/g, '')
        .split('%')[0]
        .toLowerCase();
    if (!clean) {
        return 'unknown';
    }

    const ipVersion = net.isIP(clean);
    if (ipVersion === 4) {
        return clean;
    }
    if (ipVersion === 6) {
        const h = parseIpv6Hextets(clean);
        if (!h) {
            return clean;
        }
        // IPv4-mapped IPv6 (::ffff:a.b.c.d) -> каноничный IPv4
        if (
            h[0] === 0 &&
            h[1] === 0 &&
            h[2] === 0 &&
            h[3] === 0 &&
            h[4] === 0 &&
            h[5] === 0xffff
        ) {
            const a = (h[6] >> 8) & 0xff;
            const b = h[6] & 0xff;
            const c = (h[7] >> 8) & 0xff;
            const d = h[7] & 0xff;
            return `${a}.${b}.${c}.${d}`;
        }
        // IPv6 нормализуем к /64, чтобы ротация адресов в одной подсети не обходила лимит
        const prefix = h
            .slice(0, 4)
            .map((v) => v.toString(16).padStart(4, '0'))
            .join(':');
        return `${prefix}::/64`;
    }
    return clean;
}

export function rateLimit({
    windowMs,
    max,
    maxTrackedKeys = MAX_TRACKED_IPS,
    keyGenerator = null,
}) {
    const hits = new Map();
    const limitKeys =
        Number.isInteger(maxTrackedKeys) && maxTrackedKeys > 0
            ? maxTrackedKeys
            : MAX_TRACKED_IPS;

    const cleanup = setInterval(() => {
        const now = Date.now();
        for (const [key, entry] of hits) {
            if (entry.resetAt <= now) {
                hits.delete(key);
            }
        }
    }, windowMs);
    cleanup.unref();

    const middleware = (req, res, next) => {
        const now = Date.now();
        const rawKey =
            typeof keyGenerator === 'function'
                ? keyGenerator(req)
                : normalizeRateLimitKey(
                      req.ip || req.socket?.remoteAddress || 'unknown',
                  );
        const key = String(rawKey || 'unknown');

        let entry = hits.get(key);
        if (!entry || entry.resetAt <= now) {
            if (entry) {
                hits.delete(key);
            }
            if (hits.size >= limitKeys) {
                for (const [k, v] of hits) {
                    if (v.resetAt <= now) {
                        hits.delete(k);
                    }
                }
                while (hits.size >= limitKeys) {
                    const oldestKey = hits.keys().next().value;
                    if (oldestKey === undefined) {
                        break;
                    }
                    hits.delete(oldestKey);
                }
            }
            entry = { count: 0, resetAt: now + windowMs };
            hits.set(key, entry);
        }

        entry.count += 1;
        if (entry.count > max) {
            res.set(
                'Retry-After',
                String(Math.max(1, Math.ceil((entry.resetAt - now) / 1000))),
            );
            return res.status(429).json({ error: 'Too many requests' });
        }
        return next();
    };

    middleware.stop = () => {
        clearInterval(cleanup);
    };

    return middleware;
}
