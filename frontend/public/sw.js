/* __PG_SW_BUILD_REV__ */
const PREVIEW_CACHE = 'pg-previews-v1';
const SHELL_CACHE = 'pg-shell-v2';
const META_CACHE = 'pg-meta-v1';
const ACTIVE_CACHES = new Set([PREVIEW_CACHE, SHELL_CACHE, META_CACHE]);
const CACHE_PREFIX = 'pg-';

const MAX_PREVIEW_ENTRIES = 600;
const MAX_OPAQUE_PREVIEW_ENTRIES = 120;
const MAX_CORS_ORIGIN_STATE = 16;
const MAX_SHELL_ENTRIES = 160;
const APPROX_BYTES_PER_PREVIEW = 38000;

const PREVIEW_PROXY_PATH = '/__pg_preview__';
const SHARE_TARGET_PATH = '/share-target';
const SHELL_INDEX_KEY = '/index.html';
const SW_PRECACHE_MANIFEST_PATH = '/sw-precache.json';
const NAV_FETCH_TIMEOUT_MS = 3500;
const PRECACHE_ASSET_RE = /^\/assets\/[A-Za-z0-9._/-]+\.(?:js|css)$/;

const META_OFFLINE_ENABLED_KEY = '/__pg_meta__/offline-enabled';
const META_ALLOWED_ORIGIN_KEY = '/__pg_meta__/allowed-s3-origin';

const SHARE_TARGET_DB_NAME = 'pg-share-target-db';
const SHARE_TARGET_DB_VERSION = 1;
const SHARE_TARGET_STORE = 'shared_files';
const SHARE_TARGET_MAX_FILES = 150;
const SHARE_TARGET_MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
const SHARE_TARGET_MAX_TOTAL_BYTES = 4 * 1024 * 1024 * 1024;

const PREVIEW_KEY_RE = /^(?:preview|covers)\/\d{1,4}\/[A-Za-z]+\/[^/?#\\]+$/;
const ETAG_RE = /^[A-Za-z0-9._-]{1,128}$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const VALID_TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;
const STATIC_ICON_RE =
  /^\/(?:icon-(?:192|512)|icon-maskable-512|apple-touch-icon|badge-72|favicon\.(?:dark|light))\.(?:png|svg)$/;
const AMZ_DATE_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/;
const AUTHORIZED_GALLERY_CLIENT_RE =
  /^(?:\/|\/\d{1,4}\/[a-z]+\/?|\/stats\/?|\/map(?:\/place)?\/?|\/share-target\/?|\/edit(?:\/\d{1,4}\/[a-z]+|\/admin)?\/?|\/admin(?:\/(?:stats|logs|control))?\/?)$/;
const UNSAFE_NOTIFICATION_CHARS_RE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const ALLOWED_SHARE_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.avif',
  '.gif',
  '.tif',
  '.tiff',
  '.heic',
  '.heif',
  '.hif',
  '.arw',
  '.srf',
  '.sr2',
  '.cr2',
  '.cr3',
  '.crw',
  '.nef',
  '.nrw',
  '.dng',
  '.raf',
  '.orf',
  '.rw2',
  '.pef',
  '.srw',
  '.x3f',
  '.3fr',
  '.iiq',
  '.mrw',
  '.erf',
  '.kdc',
  '.dcr',
  '.mos',
  '.rwl',
  '.raw',
  '.mp4',
  '.mov',
  '.m4v',
  '.webm',
  '.mkv',
  '.3gp',
]);

const BLOCKED_HOST_SUFFIXES = [
  '.local',
  '.internal',
  '.localhost',
  '.localdomain',
  '.lan',
  '.home.arpa',
  '.arpa',
  '.corp',
  '.intranet',
];

let offlineEnabledMemory = null;
let allowedS3OriginMemory = undefined;
let cacheEpoch = 0;
const corsUnsupportedOrigins = new Set();
const corsSupportedOrigins = new Set();
const corsProbeInflight = new Map();

function addBoundedOrigin(set, origin) {
  if (!origin || origin === self.location?.origin) return;
  if (set.has(origin)) {
    set.delete(origin);
  }
  set.add(origin);
  while (set.size > MAX_CORS_ORIGIN_STATE) {
    const oldest = set.values().next().value;
    set.delete(oldest);
  }
}

function markOriginCorsUnsupported(origin) {
  corsSupportedOrigins.delete(origin);
  addBoundedOrigin(corsUnsupportedOrigins, origin);
}

function markOriginCorsSupported(origin) {
  corsUnsupportedOrigins.delete(origin);
  addBoundedOrigin(corsSupportedOrigins, origin);
}

function hasControlChars(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isLocalDevHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1';
}

function parseIpv4Octets(host) {
  const m = IPV4_RE.exec(host);
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return parts;
}

function isPrivateOrReservedIpv4(octets) {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function parseIpv6Groups(raw) {
  let addr = raw;
  if (addr.startsWith('[') && addr.endsWith(']')) {
    addr = addr.slice(1, -1);
  }
  const zoneIdx = addr.indexOf('%');
  if (zoneIdx >= 0) {
    addr = addr.slice(0, zoneIdx);
  }
  if (!addr || !addr.includes(':')) return null;

  // Handle trailing dotted IPv4 embedded in IPv6 (e.g. ::ffff:127.0.0.1)
  const lastColon = addr.lastIndexOf(':');
  const tail = addr.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = parseIpv4Octets(tail);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = addr.split('::');
  if (halves.length > 2) return null;

  const parsePart = (part) => {
    if (!part) return [];
    const items = part.split(':');
    const out = [];
    for (const item of items) {
      if (!/^[0-9a-f]{1,4}$/i.test(item)) return null;
      out.push(Number.parseInt(item, 16));
    }
    return out;
  };

  const left = parsePart(halves[0]);
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parsePart(halves[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

function isPrivateOrReservedIpv6(raw) {
  const g = parseIpv6Groups(raw);
  if (!g) return true; // malformed IPv6 -> block fail-closed
  const allZero = g.every((v) => v === 0);
  if (allZero) return true; // ::
  const isLoopback = g.slice(0, 7).every((v) => v === 0) && g[7] === 1;
  if (isLoopback) return true; // ::1
  // IPv4-mapped ::ffff:0:0/96
  const isV4Mapped =
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0xffff;
  if (isV4Mapped) {
    const octets = [
      (g[6] >> 8) & 0xff,
      g[6] & 0xff,
      (g[7] >> 8) & 0xff,
      g[7] & 0xff,
    ];
    return isPrivateOrReservedIpv4(octets);
  }
  // Deprecated IPv4-compatible ::/96 (e.g. ::127.0.0.1)
  if (
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0
  ) {
    return true;
  }
  // IPv4-translated ::ffff:0:0:0/96
  if (
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0xffff &&
    g[5] === 0
  ) {
    return true;
  }
  // Discard-only 100::/64
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
  // Teredo 2001:0000::/32
  if (g[0] === 0x2001 && g[1] === 0x0000) return true;
  // 6to4 2002::/16
  if (g[0] === 0x2002) return true;
  // NAT64 64:ff9b::/96 & 64:ff9b:1::/48
  if (g[0] === 0x0064 && g[1] === 0xff9b) return true;
  // ULA fc00::/7
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10 & site-local fec0::/10
  if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return true;
  // Multicast ff00::/8
  if ((g[0] & 0xff00) === 0xff00) return true;
  // Documentation 2001:db8::/32
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
  return false;
}

function isBlockedPrivateOrInternalHost(hostname, selfHost = '') {
  const host = String(hostname || '')
    .trim()
    .toLowerCase();
  if (!host || host.endsWith('.') || hasControlChars(host)) {
    return true;
  }

  // Allow localhost / 127.0.0.1 ONLY when SW itself runs on local dev host
  if (isLocalDevHost(host)) {
    return !isLocalDevHost(selfHost);
  }

  // IPv6 literal
  if (host.includes(':') || host.startsWith('[')) {
    return isPrivateOrReservedIpv6(host);
  }

  // Dotted IPv4 literal
  const octets = parseIpv4Octets(host);
  if (octets) {
    return isPrivateOrReservedIpv4(octets);
  }

  // Numeric/hex uncanonicalized IP forms
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) {
    return true;
  }

  // Single-label hosts (Docker services, internal aliases)
  if (!host.includes('.')) {
    return true;
  }

  if (host === 'metadata.google.internal') {
    return true;
  }

  for (const suffix of BLOCKED_HOST_SUFFIXES) {
    if (host.endsWith(suffix)) {
      return true;
    }
  }

  const labels = host.split('.');
  const tld = labels[labels.length - 1];
  if (!VALID_TLD_RE.test(tld)) {
    return true;
  }

  return false;
}

function isValidPreviewKey(key) {
  if (typeof key !== 'string' || !key || key.length > 256) {
    return false;
  }
  if (key.includes('..') || hasControlChars(key)) {
    return false;
  }
  return PREVIEW_KEY_RE.test(key);
}

function isValidEtag(etag) {
  return typeof etag === 'string' && ETAG_RE.test(etag);
}

function sanitizeOriginValue(rawOrigin) {
  const trimmed = String(rawOrigin || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return '';
    if (parsed.pathname !== '/' && parsed.pathname !== '') return '';
    if (parsed.search || parsed.hash) return '';
    const selfOrigin = self.location?.origin || '';
    const selfHost = self.location?.hostname || '';
    const isSameOrigin = parsed.origin === selfOrigin;
    const isHttps = parsed.protocol === 'https:';
    const isAllowedDevHttp =
      parsed.protocol === 'http:' &&
      isLocalDevHost(parsed.hostname) &&
      isLocalDevHost(selfHost);
    if (!isHttps && !isAllowedDevHttp) return '';
    if (
      !isSameOrigin &&
      isBlockedPrivateOrInternalHost(parsed.hostname, selfHost)
    ) {
      return '';
    }
    return parsed.origin;
  } catch {
    return '';
  }
}

function validateSignedPreviewUrl(rawUrl, previewKey, allowedOrigin) {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > 4096) {
    return null;
  }
  if (hasControlChars(rawUrl) || !isValidPreviewKey(previewKey)) {
    return null;
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  if (parsed.username || parsed.password) {
    return null;
  }

  const selfOrigin = self.location?.origin || '';
  const selfHost = self.location?.hostname || '';
  const isSameOrigin = parsed.origin === selfOrigin;
  const isHttps = parsed.protocol === 'https:';
  const isAllowedDevHttp =
    parsed.protocol === 'http:' &&
    isLocalDevHost(parsed.hostname) &&
    isLocalDevHost(selfHost);

  if (!isHttps && !isAllowedDevHttp) {
    return null;
  }

  if (!isSameOrigin) {
    // FAIL CLOSED: cross-origin preview fetches require an explicitly pinned public S3 origin
    if (!allowedOrigin || parsed.origin !== allowedOrigin) {
      return null;
    }
    if (isBlockedPrivateOrInternalHost(parsed.hostname, selfHost)) {
      return null;
    }
  }

  // Strictly require decoded URL pathname to end with "/<previewKey>"
  // with zero path traversal — prevents open-proxy / SSRF abuse.
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  if (
    decodedPath.includes('..') ||
    decodedPath.includes('\\') ||
    hasControlChars(decodedPath)
  ) {
    return null;
  }

  const expectedSuffix = `/${previewKey}`;
  if (!decodedPath.endsWith(expectedSuffix)) {
    return null;
  }

  return parsed.href;
}

function isKnownExpiredSigV4Url(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const amzDate = parsed.searchParams.get('X-Amz-Date');
    const amzExpires = parsed.searchParams.get('X-Amz-Expires');
    if (!amzDate || !amzExpires) return false;
    const match = AMZ_DATE_RE.exec(amzDate);
    const expiresSec = Number(amzExpires);
    if (!match || !Number.isFinite(expiresSec) || expiresSec <= 0) {
      return false;
    }
    const signedMs = Date.UTC(
      Number(match[1]),
      Number(match[2]) - 1,
      Number(match[3]),
      Number(match[4]),
      Number(match[5]),
      Number(match[6]),
    );
    return Date.now() > signedMs + expiresSec * 1000 - 5000;
  } catch {
    return false;
  }
}

function buildStablePreviewCacheRequest(previewKey, etag) {
  const stableUrl =
    `${self.location.origin}${PREVIEW_PROXY_PATH}` +
    `?k=${encodeURIComponent(previewKey)}&e=${encodeURIComponent(etag)}`;
  return new Request(stableUrl, { method: 'GET' });
}

function isShareTargetNavPath(pathname) {
  const lower = String(pathname || '').toLowerCase();
  return (
    lower === SHARE_TARGET_PATH || lower.startsWith(`${SHARE_TARGET_PATH}/`)
  );
}

function isSensitiveOrNonCacheableNavPath(pathname) {
  const lower = String(pathname || '').toLowerCase();
  return (
    lower === '/login' ||
    lower.startsWith('/login/') ||
    lower === '/auth' ||
    lower.startsWith('/auth/') ||
    lower === '/share' ||
    lower.startsWith('/share/') ||
    lower === '/drop' ||
    lower.startsWith('/drop/') ||
    lower === '/api' ||
    lower.startsWith('/api/') ||
    isShareTargetNavPath(lower) ||
    lower === '/404'
  );
}

function isAuthorizedGalleryClientPath(pathname) {
  const lower = String(pathname || '').toLowerCase();
  return AUTHORIZED_GALLERY_CLIENT_RE.test(lower);
}

function isAuthorizedClientUrl(rawUrl, { allowAnySameOrigin = false } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.origin !== self.location.origin) {
      return false;
    }
    if (allowAnySameOrigin) {
      return true;
    }
    return isAuthorizedGalleryClientPath(parsed.pathname);
  } catch {
    return false;
  }
}

function sanitizeNotificationText(raw, fallback, maxLen) {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw
    .replace(UNSAFE_NOTIFICATION_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, maxLen);
}

function sanitizeNotificationUrl(raw) {
  if (typeof raw !== 'string') return '/';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) {
    return '/';
  }
  if (trimmed.includes('\\') || hasControlChars(trimmed)) {
    return '/';
  }
  try {
    const resolved = new URL(trimmed, self.location.origin);
    if (resolved.origin !== self.location.origin) {
      return '/';
    }
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return '/';
  }
}

async function verifyAuthorizedPreviewClient(event) {
  const req = event.request;
  if (req?.mode === 'navigate') {
    return false;
  }
  if (req?.destination && req.destination !== 'image') {
    return false;
  }
  const fetchSite = String(
    req?.headers?.get?.('sec-fetch-site') || '',
  ).toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin') {
    return false;
  }

  const clientId = event.clientId;
  if (!clientId || typeof self.clients?.get !== 'function') {
    return false;
  }

  let client = null;
  try {
    client = await self.clients.get(clientId);
  } catch {
    client = null;
  }
  if (!client || typeof client.url !== 'string') {
    return false;
  }

  return isAuthorizedClientUrl(client.url, { allowAnySameOrigin: false });
}

async function readMetaValue(key, fallback) {
  try {
    const cache = await self.caches.open(META_CACHE);
    const res = await cache.match(
      new Request(`${self.location.origin}${key}`, { method: 'GET' }),
    );
    if (!res) return fallback;
    return await res.text();
  } catch {
    return fallback;
  }
}

async function writeMetaValue(key, value) {
  try {
    const cache = await self.caches.open(META_CACHE);
    await cache.put(
      new Request(`${self.location.origin}${key}`, { method: 'GET' }),
      new Response(String(value), {
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      }),
    );
  } catch {
    // ignore storage failures
  }
}

async function getOfflineEnabled() {
  if (typeof offlineEnabledMemory === 'boolean') {
    return offlineEnabledMemory;
  }
  const raw = await readMetaValue(META_OFFLINE_ENABLED_KEY, '1');
  offlineEnabledMemory = raw !== '0' && raw !== 'false';
  return offlineEnabledMemory;
}

async function setOfflineEnabled(enabled) {
  const next = Boolean(enabled);
  offlineEnabledMemory = next;
  if (!next) {
    cacheEpoch += 1;
  }
  await writeMetaValue(META_OFFLINE_ENABLED_KEY, next ? '1' : '0');
  if (!next) {
    await self.caches.delete(PREVIEW_CACHE).catch(() => {});
  }
  return next;
}

async function getAllowedS3Origin() {
  if (allowedS3OriginMemory !== undefined) {
    return allowedS3OriginMemory;
  }
  const raw = await readMetaValue(META_ALLOWED_ORIGIN_KEY, '');
  allowedS3OriginMemory = sanitizeOriginValue(raw);
  return allowedS3OriginMemory;
}

async function setAllowedS3Origin(rawOrigin, { persist = true } = {}) {
  const clean = sanitizeOriginValue(rawOrigin);
  allowedS3OriginMemory = clean;
  if (persist) {
    await writeMetaValue(META_ALLOWED_ORIGIN_KEY, clean);
  } else {
    await deleteMetaValue(META_ALLOWED_ORIGIN_KEY);
  }
  return clean;
}

function openShareTargetDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      resolve(null);
      return;
    }
    const req = indexedDB.open(SHARE_TARGET_DB_NAME, SHARE_TARGET_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(SHARE_TARGET_STORE)) {
        db.createObjectStore(SHARE_TARGET_STORE, {
          keyPath: 'id',
          autoIncrement: true,
        });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      if (db) {
        db.onversionchange = () => {
          try {
            db.close();
          } catch {
            // ignore close errors
          }
        };
      }
      resolve(db);
    };
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
    req.onblocked = () =>
      reject(new Error('Share target IndexedDB upgrade blocked'));
  });
}

async function saveShareTargetFiles(files) {
  const db = await openShareTargetDb();
  if (!db) return 0;
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(SHARE_TARGET_STORE, 'readwrite');
      const store = tx.objectStore(SHARE_TARGET_STORE);
      store.clear();
      const now = Date.now();
      let saved = 0;
      for (const file of files) {
        if (saved >= SHARE_TARGET_MAX_FILES) break;
        store.add({
          file,
          name: file.name || `shared-${saved + 1}`,
          type: file.type || '',
          size: Number(file.size) || 0,
          lastModified: Number(file.lastModified) || now,
          receivedAt: now,
        });
        saved += 1;
      }
      tx.oncomplete = () => resolve(saved);
      tx.onerror = () =>
        reject(tx.error || new Error('Failed to store shared files'));
      tx.onabort = () =>
        reject(tx.error || new Error('Share target transaction aborted'));
    });
  } finally {
    db.close();
  }
}

async function clearShareTargetDb() {
  try {
    const db = await openShareTargetDb();
    if (!db) return true;
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(SHARE_TARGET_STORE, 'readwrite');
        tx.objectStore(SHARE_TARGET_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () =>
          reject(tx.error || new Error('Share target clear failed'));
        tx.onabort = () =>
          reject(tx.error || new Error('Share target clear aborted'));
      });
      return true;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

async function deleteMetaValue(key) {
  try {
    if (!(await self.caches.has(META_CACHE))) return true;
    const cache = await self.caches.open(META_CACHE);
    await cache.delete(
      new Request(`${self.location.origin}${key}`, { method: 'GET' }),
    );
    return true;
  } catch {
    return false;
  }
}

async function clearPushAndNotifications() {
  const errors = [];
  try {
    const pm = self.registration?.pushManager;
    if (pm && typeof pm.getSubscription === 'function') {
      const sub = await pm.getSubscription();
      if (sub && typeof sub.unsubscribe === 'function') {
        const unsubOk = await sub.unsubscribe();
        if (unsubOk === false) {
          errors.push('push_unsubscribe');
        }
      }
    }
  } catch {
    errors.push('push_unsubscribe');
  }
  try {
    if (typeof self.registration?.getNotifications === 'function') {
      const list = await self.registration.getNotifications();
      if (Array.isArray(list)) {
        for (const notif of list) {
          try {
            notif?.close?.();
          } catch {
            if (!errors.includes('notifications_close')) {
              errors.push('notifications_close');
            }
          }
        }
      }
    }
  } catch {
    errors.push('notifications_list');
  }
  return { ok: errors.length === 0, errors };
}

async function broadcastAuthClearedToClients(excludeClientId = '') {
  if (typeof self.clients?.matchAll !== 'function') return;
  try {
    const windowClients = await self.clients.matchAll({
      type: 'window',
      includeUncontrolled: true,
    });
    for (const client of windowClients) {
      if (excludeClientId && client?.id === excludeClientId) continue;
      try {
        client?.postMessage?.({ type: 'AUTH_CLEARED' });
      } catch {
        // ignore closed client
      }
    }
  } catch {
    // ignore client enumeration errors
  }
}

/**
 * Deletes all private caches (pg-previews-*, pg-shell-*, unknown pg-*),
 * clears dynamically pinned allowedS3Origin (preserving only non-private
 * offlineEnabled preference in pg-meta-v1), clears Share Target IndexedDB,
 * unsubscribes Web Push, closes active notifications, and notifies all tabs.
 */
async function clearAllCachesAndData({
  excludeClientId = '',
  broadcast = true,
  preserveShell = false,
} = {}) {
  cacheEpoch += 1;
  allowedS3OriginMemory = '';
  corsUnsupportedOrigins.clear();
  corsSupportedOrigins.clear();
  for (const entry of corsProbeInflight.values()) {
    entry.resolve?.();
  }
  corsProbeInflight.clear();

  const errors = [];
  try {
    const keys = await self.caches.keys();
    const deleteResults = await Promise.allSettled(
      keys
        .filter(
          (name) =>
            name.startsWith(CACHE_PREFIX) &&
            name !== META_CACHE &&
            (!preserveShell || name !== SHELL_CACHE),
        )
        .map((name) => self.caches.delete(name)),
    );
    if (deleteResults.some((res) => res.status === 'rejected')) {
      errors.push('caches_delete');
    }
  } catch {
    errors.push('caches_keys');
  }

  const [metaRes, idbRes, pushRes] = await Promise.allSettled([
    deleteMetaValue(META_ALLOWED_ORIGIN_KEY),
    clearShareTargetDb(),
    clearPushAndNotifications(),
  ]);

  if (metaRes.status === 'rejected' || metaRes.value === false) {
    errors.push('meta_origin');
  }
  if (idbRes.status === 'rejected' || idbRes.value === false) {
    errors.push('share_target_db');
  }
  if (pushRes.status === 'rejected') {
    errors.push('push_notifications');
  } else if (pushRes.value && pushRes.value.ok === false) {
    for (const code of pushRes.value.errors || []) {
      errors.push(code);
    }
  }

  if (broadcast) {
    try {
      await broadcastAuthClearedToClients(excludeClientId);
    } catch {
      // best-effort cross-tab broadcast
    }
  }

  return { ok: errors.length === 0, errors };
}

async function evictPreviewKeyFromCache(rawKey, rawEtag) {
  if (!isValidPreviewKey(rawKey)) {
    return 0;
  }
  try {
    const hasCache = await self.caches.has(PREVIEW_CACHE);
    if (!hasCache) return 0;
    const cache = await self.caches.open(PREVIEW_CACHE);
    if (isValidEtag(rawEtag)) {
      const targetReq = buildStablePreviewCacheRequest(rawKey, rawEtag);
      const deleted = await cache.delete(targetReq);
      return deleted ? 1 : 0;
    }
    const keys = await cache.keys();
    let evicted = 0;
    for (const req of keys) {
      try {
        const parsed = new URL(req.url);
        if (parsed.searchParams.get('k') === rawKey) {
          if (await cache.delete(req)) {
            evicted += 1;
          }
        }
      } catch {
        // skip malformed entry
      }
    }
    return evicted;
  } catch {
    return 0;
  }
}

async function pruneOldestFraction(cache, fraction = 0.25) {
  try {
    const keys = await cache.keys();
    if (keys.length === 0) return;
    const dropCount = Math.max(1, Math.ceil(keys.length * fraction));
    const removals = [];
    for (let i = 0; i < Math.min(dropCount, keys.length); i += 1) {
      removals.push(cache.delete(keys[i]));
    }
    await Promise.allSettled(removals);
  } catch {
    // ignore pruning errors
  }
}

async function prunePreviewCache(
  cache,
  previewKey,
  keepUrl,
  { isOpaque = false } = {},
) {
  try {
    const keys = await cache.keys();
    const survivors = [];
    const removals = [];
    for (const req of keys) {
      if (req.url === keepUrl) {
        survivors.push(req);
        continue;
      }
      try {
        const parsed = new URL(req.url);
        if (parsed.searchParams.get('k') === previewKey) {
          removals.push(cache.delete(req));
          continue;
        }
      } catch {
        // leave non-matching entry for FIFO cap
      }
      survivors.push(req);
    }

    const evictedUrls = new Set();
    if (isOpaque && survivors.length > MAX_OPAQUE_PREVIEW_ENTRIES) {
      const opaqueEntries = [];
      for (const req of survivors) {
        try {
          const res = await cache.match(req);
          if (res?.type === 'opaque') {
            opaqueEntries.push(req);
          }
        } catch {
          // ignore match error for individual entry
        }
      }
      if (opaqueEntries.length > MAX_OPAQUE_PREVIEW_ENTRIES) {
        const opaqueOverflow =
          opaqueEntries.length - MAX_OPAQUE_PREVIEW_ENTRIES;
        let evictedOpaque = 0;
        for (const req of opaqueEntries) {
          if (evictedOpaque >= opaqueOverflow) break;
          if (req.url !== keepUrl) {
            evictedUrls.add(req.url);
            removals.push(cache.delete(req));
            evictedOpaque += 1;
          }
        }
      }
    }

    const remainingSurvivors =
      evictedUrls.size > 0
        ? survivors.filter((req) => !evictedUrls.has(req.url))
        : survivors;

    if (remainingSurvivors.length > MAX_PREVIEW_ENTRIES) {
      const overflow = remainingSurvivors.length - MAX_PREVIEW_ENTRIES;
      let evictedTotal = 0;
      for (const req of remainingSurvivors) {
        if (evictedTotal >= overflow) break;
        if (req.url !== keepUrl) {
          removals.push(cache.delete(req));
          evictedTotal += 1;
        }
      }
    }

    if (removals.length > 0) {
      await Promise.allSettled(removals);
    }
  } catch {
    // pruning is best-effort
  }
}

async function findFallbackCachedPreviewByKey(cache, previewKey) {
  try {
    const keys = await cache.keys();
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      try {
        const parsed = new URL(keys[i].url);
        if (parsed.searchParams.get('k') === previewKey) {
          const hit = await cache.match(keys[i]);
          if (hit) return hit;
        }
      } catch {
        // skip malformed cache key
      }
    }
  } catch {
    // ignore
  }
  return null;
}

async function pruneShellCache(cache) {
  try {
    const keys = await cache.keys();
    if (keys.length <= MAX_SHELL_ENTRIES) return;
    const overflow = keys.length - MAX_SHELL_ENTRIES;
    const removals = [];
    for (let i = 0; i < overflow; i += 1) {
      const req = keys[i];
      if (!req.url.endsWith(SHELL_INDEX_KEY)) {
        removals.push(cache.delete(req));
      }
    }
    if (removals.length > 0) {
      await Promise.allSettled(removals);
    }
  } catch {
    // best-effort
  }
}

async function putPreviewWithQuotaRecovery(
  cache,
  stableReq,
  responseClone,
  epoch,
) {
  if (epoch !== cacheEpoch) {
    return false;
  }
  try {
    await cache.put(stableReq, responseClone.clone());
    return true;
  } catch (err) {
    if (err?.name === 'QuotaExceededError') {
      await pruneOldestFraction(cache, 0.25);
      if (epoch !== cacheEpoch) {
        return false;
      }
      try {
        await cache.put(stableReq, responseClone);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
}

function isImageResponse(response) {
  const ct = String(response?.headers?.get?.('content-type') || '')
    .trim()
    .toLowerCase();
  return ct.startsWith('image/') && !ct.includes('svg');
}

async function handlePreviewRequest(event, url) {
  const epoch = cacheEpoch;
  // CRITICAL: Require a verified same-origin authenticated gallery window client.
  // Blocks cross-site <img> exfiltration, cache-oracle probing, and navigate access.
  const isAuthorizedClient = await verifyAuthorizedPreviewClient(event);
  if (!isAuthorizedClient) {
    return new Response('Forbidden', { status: 403 });
  }

  const k = url.searchParams.get('k') || '';
  const e = url.searchParams.get('e') || '';
  const u = url.searchParams.get('u') || '';

  if (!isValidPreviewKey(k) || !isValidEtag(e)) {
    return new Response('Invalid preview request', { status: 400 });
  }

  const stableReq = buildStablePreviewCacheRequest(k, e);
  const offlineEnabled = await getOfflineEnabled();

  if (offlineEnabled) {
    try {
      const cache = await self.caches.open(PREVIEW_CACHE);
      const cached = await cache.match(stableReq);
      if (cached) {
        return cached;
      }
    } catch {
      // fall through to network
    }
  }

  if (!u) {
    if (offlineEnabled) {
      try {
        const cache = await self.caches.open(PREVIEW_CACHE);
        const fallbackHit = await findFallbackCachedPreviewByKey(cache, k);
        if (fallbackHit) return fallbackHit;
      } catch {
        // ignore
      }
    }
    return new Response('Preview not found in cache', { status: 404 });
  }

  const allowedOrigin = await getAllowedS3Origin();
  const validatedUrl = validateSignedPreviewUrl(u, k, allowedOrigin);
  if (!validatedUrl) {
    return new Response('Forbidden preview URL', { status: 403 });
  }

  let targetOrigin = '';
  try {
    targetOrigin = new URL(validatedUrl).origin;
  } catch {
    targetOrigin = '';
  }
  const isCrossOrigin =
    Boolean(targetOrigin) && targetOrigin !== self.location.origin;

  let isProbeLeader = false;
  let probeEntry = null;
  if (
    isCrossOrigin &&
    !corsUnsupportedOrigins.has(targetOrigin) &&
    !corsSupportedOrigins.has(targetOrigin)
  ) {
    const existingProbe = corsProbeInflight.get(targetOrigin);
    if (existingProbe) {
      await existingProbe.promise;
    } else {
      isProbeLeader = true;
      let resolveProbe = null;
      const promise = new Promise((resolve) => {
        resolveProbe = resolve;
      });
      probeEntry = { promise, resolve: resolveProbe };
      corsProbeInflight.set(targetOrigin, probeEntry);
    }
  }

  const skipCorsAttempt =
    isCrossOrigin && corsUnsupportedOrigins.has(targetOrigin);

  let response;
  try {
    if (skipCorsAttempt) {
      try {
        response = await fetch(validatedUrl, {
          mode: 'no-cors',
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          cache: 'no-store',
        });
      } catch {
        if (offlineEnabled) {
          try {
            const cache = await self.caches.open(PREVIEW_CACHE);
            const fallbackHit = await findFallbackCachedPreviewByKey(cache, k);
            if (fallbackHit) return fallbackHit;
          } catch {
            // ignore
          }
        }
        return new Response('Offline preview unavailable', { status: 503 });
      }
    } else {
      try {
        response = await fetch(validatedUrl, {
          mode: 'cors',
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          cache: 'no-store',
        });
        if (isCrossOrigin && epoch === cacheEpoch) {
          markOriginCorsSupported(targetOrigin);
        }
      } catch {
        // Fallback to no-cors when S3 bucket does not expose CORS headers for GET.
        try {
          response = await fetch(validatedUrl, {
            mode: 'no-cors',
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            cache: 'no-store',
          });
          if (isCrossOrigin && epoch === cacheEpoch) {
            markOriginCorsUnsupported(targetOrigin);
          }
        } catch {
          if (offlineEnabled) {
            try {
              const cache = await self.caches.open(PREVIEW_CACHE);
              const fallbackHit = await findFallbackCachedPreviewByKey(
                cache,
                k,
              );
              if (fallbackHit) return fallbackHit;
            } catch {
              // ignore
            }
          }
          return new Response('Offline preview unavailable', { status: 503 });
        }
      }
    }
  } finally {
    if (isProbeLeader && probeEntry) {
      if (corsProbeInflight.get(targetOrigin) === probeEntry) {
        corsProbeInflight.delete(targetOrigin);
      }
      probeEntry.resolve();
    }
  }

  const isOpaque = response.type === 'opaque';
  const canCacheCors = !isOpaque && response.ok && isImageResponse(response);
  const canCacheOpaque = isOpaque;

  if (
    epoch === cacheEpoch &&
    offlineEnabled &&
    (canCacheCors || canCacheOpaque) &&
    !isKnownExpiredSigV4Url(validatedUrl)
  ) {
    try {
      const cache = await self.caches.open(PREVIEW_CACHE);
      if (epoch !== cacheEpoch) {
        return response;
      }
      const stored = await putPreviewWithQuotaRecovery(
        cache,
        stableReq,
        response.clone(),
        epoch,
      );
      if (stored && epoch === cacheEpoch) {
        event.waitUntil(
          prunePreviewCache(cache, k, stableReq.url, { isOpaque }),
        );
      }
    } catch {
      // quota or cache write failure should not break image rendering
    }
  }

  return response;
}

const AMBIGUOUS_SHARE_FALLBACK_EXTENSIONS = new Set([
  '.tmp',
  '.temp',
  '.part',
  '.download',
  '.bin',
  '.dat',
  '.file',
  '.cache',
]);
const NUMERIC_SHARE_DOT_SUFFIX_RE = /^\.\d+(?:[_-]\d+)*$/;

function isAmbiguousShareFallbackExtension(ext) {
  if (!ext) return true;
  return (
    AMBIGUOUS_SHARE_FALLBACK_EXTENSIONS.has(ext) ||
    NUMERIC_SHARE_DOT_SUFFIX_RE.test(ext)
  );
}

function isShareableFileEntry(entry) {
  if (!entry || typeof entry === 'string') return false;
  return (
    (typeof File !== 'undefined' && entry instanceof File) ||
    (typeof entry.arrayBuffer === 'function' && typeof entry.name === 'string')
  );
}

function isAllowedSharedMediaFile(entry) {
  if (!isShareableFileEntry(entry)) return false;
  const size = Number(entry.size);
  if (
    !Number.isFinite(size) ||
    size <= 0 ||
    size > SHARE_TARGET_MAX_FILE_BYTES
  ) {
    return false;
  }

  const name = String(entry.name || '').trim();
  const dot = name.lastIndexOf('.');
  const ext = dot >= 0 ? name.slice(dot).toLowerCase() : '';
  const mime = String(entry.type || '')
    .trim()
    .toLowerCase()
    .split(';')[0]
    .trim();

  if (ext === '.svg' || mime === 'image/svg+xml' || mime.includes('svg')) {
    return false;
  }
  if (ext && ALLOWED_SHARE_EXTENSIONS.has(ext)) {
    return true;
  }
  // Android content:// names without an extension or with numeric/temp suffixes
  // (IMG_2025.08.15, 1000012345.tmp) fall back to valid non-SVG image/* or video/* MIME.
  if (!isAmbiguousShareFallbackExtension(ext)) {
    return false;
  }
  if (mime && (mime.startsWith('image/') || mime.startsWith('video/'))) {
    return true;
  }
  return false;
}

async function handleShareTargetPost(request) {
  if (request.mode && request.mode !== 'navigate') {
    return new Response('Forbidden', { status: 403 });
  }
  // Android Intent.ACTION_SEND triggers Sec-Fetch-Site: cross-site with
  // Origin: null (or absent) and Referer: android-app://... (or absent).
  // Block cross-site web <form> CSRF by rejecting external HTTP(S) Origin/Referer.
  const originHeader = String(request.headers?.get?.('origin') || '').trim();
  const lowerOrigin = originHeader.toLowerCase();
  if (
    originHeader &&
    lowerOrigin !== 'null' &&
    !lowerOrigin.startsWith('android-app://') &&
    originHeader !== self.location.origin
  ) {
    return new Response('Forbidden', { status: 403 });
  }
  const refererHeader = String(request.headers?.get?.('referer') || '').trim();
  if (/^https?:\/\//i.test(refererHeader)) {
    let refOrigin = '';
    try {
      refOrigin = new URL(refererHeader).origin;
    } catch {
      return new Response('Forbidden', { status: 403 });
    }
    if (refOrigin !== self.location.origin) {
      return new Response('Forbidden', { status: 403 });
    }
  }

  try {
    const formData = await request.formData();
    const rawItems = formData.getAll('media');
    const candidateFiles = rawItems.filter(isShareableFileEntry);
    const validFiles = candidateFiles.filter(isAllowedSharedMediaFile);

    const files = [];
    let totalBytes = 0;
    for (const file of validFiles) {
      if (files.length >= SHARE_TARGET_MAX_FILES) break;
      const size = Number(file.size) || 0;
      if (totalBytes + size > SHARE_TARGET_MAX_TOTAL_BYTES) {
        continue;
      }
      totalBytes += size;
      files.push(file);
    }
    const dropped = Math.max(0, candidateFiles.length - files.length);

    await saveShareTargetFiles(files);
    const params = new URLSearchParams({
      received: files.length > 0 ? '1' : '0',
    });
    if (dropped > 0) {
      params.set('dropped', String(dropped));
    }
    return Response.redirect(
      `${self.location.origin}${SHARE_TARGET_PATH}?${params.toString()}`,
      303,
    );
  } catch (err) {
    const params = new URLSearchParams({ received: '0' });
    if (err?.name === 'QuotaExceededError') {
      params.set('error', 'quota');
    }
    return Response.redirect(
      `${self.location.origin}${SHARE_TARGET_PATH}?${params.toString()}`,
      303,
    );
  }
}

function isValidPrecachePath(rawPath) {
  if (
    typeof rawPath !== 'string' ||
    !rawPath.startsWith('/') ||
    rawPath.includes('..') ||
    rawPath.includes('\\') ||
    hasControlChars(rawPath)
  ) {
    return false;
  }
  return (
    rawPath === SHELL_INDEX_KEY ||
    rawPath === '/manifest.webmanifest' ||
    PRECACHE_ASSET_RE.test(rawPath)
  );
}

async function precacheAppShellAssets() {
  const epoch = cacheEpoch;
  let manifestData;
  try {
    const manifestRes = await fetch(
      `${self.location.origin}${SW_PRECACHE_MANIFEST_PATH}`,
      { cache: 'no-store' },
    );
    if (!manifestRes?.ok) {
      return;
    }
    manifestData = await manifestRes.json();
  } catch {
    return;
  }

  const rawUrls = Array.isArray(manifestData)
    ? manifestData
    : Array.isArray(manifestData?.urls)
      ? manifestData.urls
      : [];
  const validUrls = Array.from(
    new Set(rawUrls.filter(isValidPrecachePath)),
  ).slice(0, MAX_SHELL_ENTRIES);
  if (validUrls.length === 0 || epoch !== cacheEpoch) {
    return;
  }

  let cache;
  try {
    cache = await self.caches.open(SHELL_CACHE);
  } catch {
    return;
  }

  const batchSize = 6;
  for (let i = 0; i < validUrls.length; i += batchSize) {
    if (epoch !== cacheEpoch) {
      return;
    }
    const batch = validUrls.slice(i, i + batchSize);
    await Promise.allSettled(
      batch.map(async (assetPath) => {
        if (epoch !== cacheEpoch) return;
        const req = new Request(`${self.location.origin}${assetPath}`, {
          method: 'GET',
        });
        const isShellDoc =
          assetPath === SHELL_INDEX_KEY ||
          assetPath === '/manifest.webmanifest';
        if (!isShellDoc) {
          const existing = await cache.match(req);
          if (existing) return;
        }

        const res = await fetch(req, isShellDoc ? { cache: 'no-cache' } : {});
        if (!res?.ok || res.type === 'opaque' || res.type === 'error') {
          return;
        }
        const ct = String(res.headers?.get?.('content-type') || '')
          .trim()
          .toLowerCase();
        if (assetPath === SHELL_INDEX_KEY) {
          if (!ct.includes('text/html')) return;
        } else if (ct.includes('text/html')) {
          return;
        }
        if (epoch !== cacheEpoch) return;
        await cache.put(req, res.clone()).catch(() => {});
      }),
    );
  }

  if (epoch === cacheEpoch) {
    await pruneShellCache(cache);
  }
}

async function fetchNavigationWithTimeout(
  request,
  timeoutMs = NAV_FETCH_TIMEOUT_MS,
) {
  let timer = null;
  try {
    const fetchPromise = fetch(request);
    // Avoid unhandled rejection if timeout settles before fetch rejects
    fetchPromise.catch(() => {});
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('Navigation fetch timed out'));
      }, timeoutMs);
    });
    return await Promise.race([fetchPromise, timeoutPromise]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

async function handleNavigationRequest(request, url) {
  const epoch = cacheEpoch;
  const nonCacheable = isSensitiveOrNonCacheableNavPath(url.pathname);
  const allowOfflineShellFallback =
    !nonCacheable || isShareTargetNavPath(url.pathname);
  const shellReq = new Request(`${self.location.origin}${SHELL_INDEX_KEY}`, {
    method: 'GET',
  });

  try {
    const networkRes = await fetchNavigationWithTimeout(request);
    if (
      epoch === cacheEpoch &&
      !nonCacheable &&
      networkRes.ok &&
      networkRes.type === 'basic' &&
      String(networkRes.headers.get('content-type') || '').includes('text/html')
    ) {
      try {
        const cache = await self.caches.open(SHELL_CACHE);
        if (epoch === cacheEpoch) {
          await cache.put(shellReq, networkRes.clone());
        }
      } catch {
        // ignore cache write failure
      }
    }
    return networkRes;
  } catch {
    if (allowOfflineShellFallback && epoch === cacheEpoch) {
      try {
        if (await self.caches.has(SHELL_CACHE)) {
          const cache = await self.caches.open(SHELL_CACHE);
          const cachedShell = await cache.match(shellReq);
          if (cachedShell) {
            return cachedShell;
          }
        }
      } catch {
        // ignore cache read failure
      }
    }
    return new Response('No network connection', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
}

async function handleImmutableAsset(event, request) {
  const epoch = cacheEpoch;
  try {
    const cache = await self.caches.open(SHELL_CACHE);
    const cached = await cache.match(request);
    if (cached) {
      return cached;
    }
    const networkRes = await fetch(request);
    const contentType = String(
      networkRes.headers?.get?.('content-type') || '',
    ).toLowerCase();
    // Never cache Caddy SPA text/html fallback responses under /assets/*
    if (
      epoch === cacheEpoch &&
      networkRes.ok &&
      networkRes.type === 'basic' &&
      !contentType.includes('text/html')
    ) {
      await cache.put(request, networkRes.clone()).catch(() => {});
      if (epoch === cacheEpoch) {
        event.waitUntil(pruneShellCache(cache));
      }
    }
    return networkRes;
  } catch {
    return new Response('Offline asset unavailable', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
}

async function handleStaleWhileRevalidateIcon(event, request) {
  const epoch = cacheEpoch;
  try {
    const cache = await self.caches.open(SHELL_CACHE);
    const cached = await cache.match(request);
    const networkPromise = fetch(request, { cache: 'no-cache' })
      .then(async (res) => {
        const contentType = String(
          res.headers?.get?.('content-type') || '',
        ).toLowerCase();
        if (
          epoch === cacheEpoch &&
          res.ok &&
          res.type === 'basic' &&
          !contentType.includes('text/html')
        ) {
          await cache.put(request, res.clone()).catch(() => {});
        }
        return res;
      })
      .catch(() => null);

    if (cached) {
      event.waitUntil(networkPromise);
      return cached;
    }
    const fresh = await networkPromise;
    return fresh || new Response('', { status: 503 });
  } catch {
    return new Response('', { status: 503 });
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      await precacheAppShellAssets().catch(() => {});
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const names = await self.caches.keys();
        await Promise.allSettled(
          names
            .filter((name) => !ACTIVE_CACHES.has(name))
            .map((name) => self.caches.delete(name)),
        );
      } catch {
        // ignore cache cleanup errors
      }
      await precacheAppShellAssets().catch(() => {});
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  if (url.origin !== self.location.origin) {
    return;
  }

  const lowerPath = url.pathname.toLowerCase();

  if (
    request.method === 'POST' &&
    (lowerPath === SHARE_TARGET_PATH || lowerPath === `${SHARE_TARGET_PATH}/`)
  ) {
    event.respondWith(handleShareTargetPost(request));
    return;
  }

  if (request.method !== 'GET') {
    return;
  }

  if (
    lowerPath === '/api' ||
    lowerPath.startsWith('/api/') ||
    lowerPath === '/sw.js' ||
    lowerPath === SW_PRECACHE_MANIFEST_PATH ||
    lowerPath === '/manifest.webmanifest'
  ) {
    return;
  }

  if (lowerPath === PREVIEW_PROXY_PATH) {
    event.respondWith(handlePreviewRequest(event, url));
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(handleNavigationRequest(request, url));
    return;
  }

  if (lowerPath.startsWith('/assets/')) {
    event.respondWith(handleImmutableAsset(event, request));
    return;
  }

  if (STATIC_ICON_RE.test(lowerPath)) {
    event.respondWith(handleStaleWhileRevalidateIcon(event, request));
  }
});

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    if (event.data) {
      payload = event.data.json();
    }
  } catch {
    try {
      const text = event.data?.text?.();
      if (text) payload = { body: text };
    } catch {
      payload = {};
    }
  }

  const title = sanitizeNotificationText(
    payload?.title,
    'Private Gallery',
    120,
  );
  const body = sanitizeNotificationText(
    payload?.body,
    'New photos in gallery',
    240,
  );
  const safeUrl = sanitizeNotificationUrl(payload?.url);
  const tag = sanitizeNotificationText(payload?.tag, 'pg-gallery-update', 80);

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: '/icon-192.png',
      badge: '/badge-72.png',
      tag,
      renotify: false,
      data: { url: safeUrl },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const safePath = sanitizeNotificationUrl(event.notification?.data?.url);
  const targetUrl = new URL(safePath, self.location.origin).href;

  event.waitUntil(
    (async () => {
      const windowClients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });

      for (const client of windowClients) {
        try {
          const clientUrl = new URL(client.url);
          if (clientUrl.origin === self.location.origin) {
            if (typeof client.focus === 'function') {
              await client.focus();
            }
            if (
              typeof client.navigate === 'function' &&
              clientUrl.href !== targetUrl
            ) {
              await client.navigate(targetUrl).catch(() => {});
            }
            return;
          }
        } catch {
          // try next client
        }
      }

      if (typeof self.clients.openWindow === 'function') {
        await self.clients.openWindow(targetUrl);
      }
    })(),
  );
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  const replyPort = event.ports?.[0] || null;
  const reply = (msg) => {
    try {
      replyPort?.postMessage(msg);
      replyPort?.close?.();
    } catch {
      // ignore closed port
    }
  };

  const hasExplicitSource = event.source !== undefined;
  const sourceUrl =
    event.source && typeof event.source.url === 'string'
      ? event.source.url
      : '';
  const sourceId =
    event.source && typeof event.source.id === 'string' ? event.source.id : '';

  const isSameOriginSource = hasExplicitSource
    ? isAuthorizedClientUrl(sourceUrl, { allowAnySameOrigin: true })
    : true;
  const isGalleryClientSource = hasExplicitSource
    ? isAuthorizedClientUrl(sourceUrl, { allowAnySameOrigin: false })
    : true;
  let isShareTargetSource = false;
  if (hasExplicitSource && isSameOriginSource && sourceUrl) {
    try {
      isShareTargetSource = isShareTargetNavPath(new URL(sourceUrl).pathname);
    } catch {
      isShareTargetSource = false;
    }
  }

  if (!isSameOriginSource) {
    reply({ ok: false, error: 'Forbidden' });
    return;
  }

  if (data.type === 'CLEAR_ALL_CACHES') {
    event.waitUntil(
      clearAllCachesAndData({
        excludeClientId: sourceId,
        broadcast: data.broadcast !== false,
        preserveShell: data.preserveShell === true,
      })
        .then((result) => {
          reply({
            ok: Boolean(result?.ok),
            errors: Array.isArray(result?.errors) ? result.errors : [],
          });
        })
        .catch(() => {
          reply({ ok: false, errors: ['sw_clear_failed'] });
        }),
    );
    return;
  }

  if (data.type === 'SKIP_WAITING') {
    event.waitUntil(
      Promise.resolve(self.skipWaiting()).then(() => {
        reply({ ok: true });
      }),
    );
    return;
  }

  if (data.type === 'CLEAR_PREVIEW_CACHE') {
    cacheEpoch += 1;
    event.waitUntil(
      self.caches
        .delete(PREVIEW_CACHE)
        .catch(() => false)
        .then(() => {
          reply({ ok: true });
        }),
    );
    return;
  }

  if (data.type === 'SET_OFFLINE_ENABLED' && !data.enabled) {
    event.waitUntil(
      setOfflineEnabled(false).then((enabled) => {
        reply({ ok: true, enabled });
      }),
    );
    return;
  }

  if (
    data.type === 'SET_ALLOWED_S3_ORIGIN' &&
    data.persist === false &&
    !data.origin
  ) {
    event.waitUntil(
      setAllowedS3Origin('', { persist: false }).then((origin) => {
        reply({ ok: true, origin });
      }),
    );
    return;
  }

  if (!isGalleryClientSource) {
    reply({ ok: false, error: 'Forbidden' });
    return;
  }

  if (data.type === 'EVICT_PREVIEW_KEY') {
    event.waitUntil(
      evictPreviewKeyFromCache(data.key, data.etag).then((evicted) => {
        reply({ ok: true, evicted });
      }),
    );
    return;
  }

  if (data.type === 'SET_OFFLINE_ENABLED') {
    if (isShareTargetSource) {
      reply({ ok: false, error: 'Forbidden' });
      return;
    }
    event.waitUntil(
      setOfflineEnabled(Boolean(data.enabled)).then((enabled) => {
        reply({ ok: true, enabled });
      }),
    );
    return;
  }

  if (data.type === 'SET_ALLOWED_S3_ORIGIN') {
    event.waitUntil(
      setAllowedS3Origin(data.origin, {
        persist: data.persist !== false,
      }).then((origin) => {
        reply({ ok: true, origin });
      }),
    );
    return;
  }

  if (data.type === 'GET_PREVIEW_STATS') {
    event.waitUntil(
      (async () => {
        let count = 0;
        try {
          const hasCache = await self.caches.has(PREVIEW_CACHE);
          if (hasCache) {
            const cache = await self.caches.open(PREVIEW_CACHE);
            const keys = await cache.keys();
            count = keys.length;
          }
        } catch {
          count = 0;
        }
        reply({ count, approxBytes: count * APPROX_BYTES_PER_PREVIEW });
      })(),
    );
  }
});
