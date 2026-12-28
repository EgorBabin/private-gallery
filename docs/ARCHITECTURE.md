# Architecture & Security

[← Back to README](../README.md) · [Русская версия](ARCHITECTURE.ru.md) · [Deployment & Configuration](DEPLOYMENT.md)

This document describes Private Gallery's runtime topology, container and network hardening, tech stack, S3 object layout, photo/video processing pipelines, roles and workflows, and PWA/mobile/Web Push security architecture.

## 1. System Architecture

```text
Browser / PWA / Mobile Shortcuts
  |
  v
Caddy / HTTPS (non-root, Let's Encrypt, HTTP/3) [edge-net]
  |
  +-- React frontend (static files, immutable /assets/* with strict 404 on misses)
  |
  +-- /manifest.webmanifest -> Express API (dynamic APP_NAME & language)
  |
  +-- /api -> Express API [edge-net + data-net]
        |
        +-- PostgreSQL [data-net, internal]: users, sessions, cards, app_settings,
        |               media dimensions/metadata, share links, upload_sessions,
        |               upload_tokens, push_subscriptions, push_notifications_queue,
        |               user_album_views, audit log
        +-- Redis [data-net, internal]: authenticated RAM-only LRU listing & media cache
        +-- S3-compatible storage (via edge-net): originals, previews, screen variants, videos
        +-- PostgreSQL job queue -> photo-worker [edge-net + data-net]:
                                    upload, transcode, reorder, soft delete, reconcile, push
```

Services run in Docker Compose across **two segmented bridge networks** with only ports `80` and `443` (`tcp` + `udp`) published on `caddy`:

- **`edge-net` (standard bridge)** — Connects `caddy`, `backend`, and `photo-worker` (for outbound S3/OAuth/Web Push). `postgres` and `redis` are **not** attached to `edge-net`, so internet-facing `caddy` has zero network reachability to the database or cache.
- **`data-net` (`internal: true`)** — Strictly internal network connecting `backend`, `photo-worker`, `postgres`, and `redis`, preventing `postgres` and `redis` from initiating any outbound internet connections.

### Services & Container Hardening

Every service enforces `security_opt: ["no-new-privileges:true"]`, `cap_drop: ["ALL"]` (adding back only minimal capabilities where required), `read_only: true` root filesystems with constrained `tmpfs`/volume mounts, `pids_limit`, and automatic JSON log rotation (`3 × 10 MB`):

- **`caddy`** — Runs as a non-root user (`UID/GID 1000`, `ip_unprivileged_port_start=0`), handles TLS termination (Let's Encrypt), HTTP/3, static frontend delivery, security headers/CSP, upload body limits, hardened error responses, and reverse proxy to `backend` (starting only after `backend`'s healthcheck passes). Receives zero DB, S3, or OAuth secrets.
- **`backend`** — Runs as `USER node` against root-owned read-only `/app` files (with a disk-backed `backend-tmp:/tmp` volume for `<64 MB` videos, mobile uploads, and photo/RAW batches), with Express 5 API, authentication & RBAC, dynamic `/manifest.webmanifest` & `/api/app-config`, signed S3 URL generation, chunked multipart streaming, mobile token API, Web Push management, admin analytics, healthcheck (`/api/hello`), and `stop_grace_period: 20s`.
- **`photo-worker`** — Dedicated background worker (same image as `backend`, running `node worker.js`, disk-backed `worker-tmp:/tmp` volume so video transcodes never exhaust RAM) executing photo/RAW/HEIC conversion, video Fast-Path remuxing / x264 transcoding, S3 renames on reorder, soft-delete sweeps, S3 reconcile, and batched push flushing. Receives an **explicit allowlist of environment variables** — web/auth secrets (`SESSION_SECRET`, `GOOGLE_*`, `YANDEX_*`, `TG_*`, `APP_INIT_*`) are never exposed to the media-parsing container.
- **`postgres`** — PostgreSQL 18 (`postgres:18`, configurable `shm_size`) storing users, sessions, album cards, settings, media metadata, upload state, job queue, push queues, and audit logs. Supports bootstrapping an optional non-superuser runtime role (`PG_APP_USER`).
- **`redis`** — Redis 7 (`redis:7-alpine`, running as non-root `redis` user) pure-memory LRU cache (`--save "" --appendonly no`) authenticated via `REDIS_PASSWORD` passed over stdin (`requirepass`, never exposed in process args).

## 2. Tech Stack

- **Frontend:** React 19, Vite, React Router, Swiper, DnD Kit, Lucide React, Sileo, zero-dependency RU/EN i18n engine synchronized with `/api/app-config`.
- **Backend:** Node.js, Express 5, PostgreSQL, `express-session`, `connect-pg-simple`, CSRF (HMAC token + `Origin` validation), Helmet, Multer, Sharp, `web-push`.
- **Media Processing:** `heif-dec` (libheif), `dcraw_emu` (LibRaw), `ffmpeg` / `ffprobe`, lossless in-place EXIF/XMP/IPTC GPS stripper.
- **Storage & Queue:** S3-compatible storage, short-lived signed URLs, authenticated Redis cache, PostgreSQL-backed job queue.
- **Infrastructure:** Docker Compose, non-root Caddy, PostgreSQL 18, Redis 7.

## 3. S3 Storage Layout

Originals are isolated from generated display renditions so originals are never re-compressed and the HD download button always serves the exact source file with `Content-Disposition: attachment`.

**Photos:**

```text
original_photo/{year}/{category}/{name}.{ext}
preview/{year}/{category}/{name}.webp
screen-1280/{year}/{category}/{name}.webp
screen-1920/{year}/{category}/{name}.webp
screen-2560/{year}/{category}/{name}.webp
```

**Videos:**

```text
original_video/{year}/{category}/{name}.{ext}
preview/{year}/{category}/video_{name}.webp
video_1080/{year}/{category}/{name}.mp4
```

Uploaded videos preserve the original in `original_video/` while `photo-worker` produces a single web-ready `1080p` MP4 in `video_1080/` (never upscaling smaller sources — `720p`/`480p` keep their native resolution) and a WebP cover in `preview/`. Existing legacy `video_1440/` and `video_720/` S3 files (and the legacy cover-only workflow) remain fully supported for playback, reorder, and soft delete.

## 4. Media Processing Pipelines

### Photos (JPEG, PNG, WEBP, AVIF, GIF, TIFF, HEIC/HEIF & Camera RAW)

- **Camera & Phone Formats:** Supports standard web formats plus iPhone HEIC/HEIF (decoded via `heif-dec` / libheif) and camera RAW files — Sony ARW, Canon CR2/CR3, Nikon NEF, DNG, Fujifilm RAF, Olympus ORF, Panasonic RW2, and more (decoded via `dcraw_emu` / LibRaw at half resolution, which provides plenty of detail for every display variant up to `2560px`).
- **Display Renditions:** Sharp builds lightweight WebP variants (`preview`, `screen-1280`, `screen-1920`, `screen-2560`), while the untouched original stays in `original_photo/` for HD downloads.
- **Smart Upload UX:** Fast client + server fingerprint duplicate detection, automatic EXIF chronological ordering, on-demand EXIF/media info drawer, and optional fail-closed in-place GPS coordinate wiping (`STRIP_GPS_ON_UPLOAD=true`).

### Videos (MP4, MOV, M4V, WEBM, MKV & 3GP)

- **Chunked Resumable S3 Multipart (`>= 64 MB`):** Supports up to 5 GB by default (configurable to 10+ GB via `MAX_VIDEO_UPLOAD_MB`). Chunks stream directly into S3 with **0 MB `/tmp` usage on `backend`**, automatic chunk retries and Wi-Fi drop recovery, live speed/ETA progress, first-64-byte magic-signature validation before accepting subsequent parts, and an hourly sweeper that aborts abandoned upload sessions (single-request `< 64 MB` videos, mobile uploads, and photo/RAW batches stage temporarily on `backend`'s disk-backed `backend-tmp:/tmp` volume rather than RAM `tmpfs`). Originals larger than 500 MB / 5 GB use server-side `UploadPartCopy` during reorder and soft delete.
- **Smart Fast-Path (`-c copy`):** Already web-compatible H.264/AAC videos within bitrate thresholds (`VIDEO_FASTPATH_MAX_BITRATE_MBPS`) remux directly into `video_1080/` in seconds instead of minutes — stripping container/stream metadata and GPS while preserving display rotation.
- **Low-Priority x264 Fallback:** 4K, HEVC, and AV1 videos transcode smoothly into a single web-ready `1080p` MP4 in `video_1080/` (never upscaling smaller sources) with low CPU priority (`cpu_shares: 256`, `VIDEO_FFMPEG_THREADS=1` by default) to keep a 1 vCPU / 2 GB RAM VPS responsive.
- **Covers & Playback:** Uses a user-selected cover image or extracts an automatic frame (~2 s with short-video fallback). The lightbox automatically plays the single web-ready rendition (prioritizing `video_1080/`, with seamless fallback to legacy `video_1440/` or `video_720/` S3 files) alongside an HD original download button.

### Background Job Queue, Reorder & Safe Soft Delete

- **PostgreSQL Job Queue:** Uploads, video transcodes, reorders, reconciles, and soft deletes execute in `photo-worker` with lease heartbeats (`JOB_LOCK_TIMEOUT_MS`), lock fencing tokens, and anti-starvation age boosts (`JOB_VIDEO_AGE_BOOST_SEC`) so long video jobs are never permanently blocked by incoming photos.
- **Verified Reorder:** Reordering does more than shuffle UI state — the worker renames every linked S3 variant, verifies file hashes/UIDs, and exposes live progress status.
- **Soft Deletion:** Deleted items hide from normal gallery views immediately, remain visible in edit mode, support instant Undo and restoration, appear on a dedicated pending-cleanup screen, and are permanently purged only after `GALLERY_SOFT_DELETE_RETENTION_DAYS` (default 30 days) with cross-process advisory locking.

## 5. Gallery Features, Roles & Workflows

### Viewing Experience

- Editorial home page with year filter chips, per-album photo/video counts, `+N new` unread upload badges, and a "Recently added" section in the account menu (cleared immediately when an album is opened).
- Masonry album grid with compact video duration pills and a Swiper lightbox supporting pinch-to-zoom, mobile swipe-down to close, on-demand EXIF/media metadata drawer (`i`), Web Share API, keyboard navigation, and HD original download.

### Three-Tier RBAC (`user` / `editor` / `admin`)

- **`user` (Guest):** Authenticated viewing, unread indicators, opt-in offline preview cache, HD download, Web Share API, and opt-in family Web Push notifications.
- **`editor` (Family Editor):** All guest permissions plus creating/editing albums (with automatic URL slug transliteration), drag-and-drop & quick drawer uploads right inside albums (fire-and-forget background uploads surviving navigation + live VPS health indicator), 1-click album covers, auto-sorting by capture date, batch soft-delete with instant Undo, managing temporary guest share links, Android Share Target, and personal iPhone Shortcuts upload tokens.
- **`admin` (Administrator):** System controls stay strictly admin-only — user management (with transactional last-active-admin protection, `session_version` invalidation, and instant permission cache invalidation), 1-click RU/EN gallery language switching (`GET/PUT /api/admin/settings`), S3 reconcile, **Statistics** (last sign-in, recent activity, uploads, active sessions with remote revocation, and push-enabled user/device summaries including platforms and `lastPushAt` update time without exposing secrets or raw User-Agent strings), and **Log** (authenticated actions and all sign-in attempts with IP, device, search, and filters; unauthenticated bot requests without a session are never stored).

### Temporary Guest Share Links (`/share/:token`)

- Read-only album links with configurable 1h–30d TTL, instant revocation, and an optional toggle to allow or block original downloads.
- Only the SHA-256 hash of each share token is persisted in PostgreSQL, and signed media URLs are capped to short TTLs bounded by the share link's remaining lifetime.
- Served with `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, `X-Robots-Tag: noindex, nofollow, noarchive`, and a dedicated `120 req/min` per-IP rate limit.

## 6. PWA, Mobile Sharing & Security Architecture

### Installable PWA & Dynamic Runtime Config

- Caddy proxies `/manifest.webmanifest` directly to `backend` with `Cache-Control: no-cache, no-store, must-revalidate` (matching anti-stale headers on `/sw.js`), so changing `APP_NAME`, `APP_SHORT_NAME`, or the admin gallery language takes effect immediately without rebuilding the frontend.
- Includes maskable PNG icons, standalone launch on Android and iOS, and a minimal, permanently dismissible install banner tailored to platform and role.

### Offline Preview Cache & Service Worker Isolation

- **Stable Cache Keys, `no-store` Fetch & CORS Verification:** Album covers and thumbnails are cached under stable Cache Storage keys — expiring signed S3 URLs are never stored as cache keys. `/sw.js` fetches cached previews with `cache: 'no-store'` so Service Worker-cached previews live solely in clearable Cache Storage rather than the browser's unmanaged HTTP disk cache. For strict shared-PC HTTP cache mode (covering direct media/screen/video fetches outside the SW), set `S3_RESPONSE_CACHE_CONTROL=no-store` when supported by your S3 provider (note that web apps cannot programmatically purge a browser's native HTTP cache or user-downloaded files). Configure a read-only `GET`/`HEAD` CORS rule on your S3 bucket for `FRONTEND_URL` so the Service Worker can verify HTTP 200 `image/*` responses and avoid browser opaque-response quota padding.
- **Strict Client Authorization:** `/sw.js` verifies client authorization on every cached preview request against an allowlist of authenticated gallery routes, rejecting `navigate`, cross-site (`Sec-Fetch-Site`), missing `clientId`, and unauthenticated/public clients with `403` before any cache read or network fetch.
- **Fail-Closed Origin Pinning & SSRF Guards:** Both `sw.js` and the client enforce a full private/loopback/link-local/CGNAT/ULA/multicast IPv4/IPv6 and internal-domain blocklist, fail closed (`403`) on unpinned cross-origin preview URLs, and bound cache growth (`MAX_PREVIEW_ENTRIES = 600` for verified CORS responses, tight cap on opaque fallback, automatic oldest-25% pruning on `QuotaExceededError`).
- **Cross-Tab Logout / `401` Data Wipe:** Logging out or receiving any `401` response wipes all cached media previews (`pg-previews-*`, `pg-shell-*`), cached album lists, Android share queues (`pg-share-target-db`), and auth state, unsubscribes Web Push / closes active notifications, and synchronizes logout across all open tabs — while intentionally preserving non-private UI preferences (language, offline mode toggle, install prompt dismissal) and non-media UI metadata (`pg-meta-v1`). Non-"Remember me" sessions keep persistent offline caches disabled.

### Mobile Upload Security (Android Share Target & iPhone Shortcuts)

- **Android Web Share Target:** Sends photos and videos straight from the OS gallery into `/share-target`, remembers the last destination album, and runs uploads in the background.
- **iPhone / Apple Shortcuts Personal Upload Tokens (`pg_up_*`):** Editors and admins can issue up to 5 scoped personal tokens stored solely as SHA-256 hashes (and automatically redacted from all logs and URLs), accompanied by an in-app 4-step visual Shortcuts flow scheme (Share Sheet → `GET /api/mobile/albums` → Choose from List → `POST /api/mobile/upload`) and copyable endpoints. Tokens are strictly scoped to `GET /api/mobile/albums` and `POST /api/mobile/upload` (`60 req/min` rate limit), enforce the exact same magic-byte, `ffprobe`, GPS-stripping, and concurrency guards, and invalidate instantly upon revocation, account deactivation, or demotion to `user`.

### Anti-Spam Family & Uploader Web Push (VAPID)

- **Self-Hosted VAPID (Encrypted at Rest):** Works natively via standard Web Push with zero Firebase or third-party push brokers. When VAPID keys are auto-generated into PostgreSQL (`public.app_settings`), the private key is encrypted at rest with AES-256-GCM whenever `VAPID_ENCRYPTION_KEY` is configured (and existing plaintext keys automatically re-encrypt to `enc:v1:` ciphertext on next load); if `VAPID_ENCRYPTION_KEY` is unset, it is stored unencrypted with a startup warning so `photo-worker` can still read it without receiving `SESSION_SECRET` (`SESSION_SECRET` is kept only as a legacy decryption fallback).
- **Consent, Coalescing & Self-Test:** Displays an in-app explanation modal before invoking `Notification.requestPermission()`. Multi-file photo and chunked video uploads into the same album coalesce atomically (across active jobs and active `upload_sessions`) into **one** localized family alert (controlled by the per-upload "Notify family" toggle, excluding the uploader) plus a dedicated **uploader completion alert** (always delivered to the uploader's subscribed devices once background processing finishes, even when "Notify family" is unchecked). Subscribed users can verify delivery on the current device at any time via the account menu's "Send test" action (`POST /api/push/test`, rate-limited to 5 req / 5 min per IP).
- **Hardened Push Delivery:** Push payloads contain zero S3 URLs or filenames. Subscription endpoints pass strict SSRF defenses: built-in push provider allowlist (extensible via `PUSH_ALLOWED_HOSTS`), full IPv4/IPv6 private/reserved range rejection, DNS-pinned `https.Agent` blocking DNS rebinding, zero redirects, hard wall-clock timeouts, a 16 KB response body cap, NIST P-256 cryptographic key verification, auto-pruning of dead/invalid endpoints, and immediate subscription cleanup on admin session revocation.

### HTTP & Session Hardening

- **Caddy Security Headers:** Separate Content-Security-Policy headers for app pages (`connect-src 'self'`, `worker-src 'self'`, `style-src 'self' 'unsafe-inline'`, `img-src`/`media-src` narrowed strictly to `S3_PUBLIC_ORIGIN` when configured — falling back to `https:` if left unset!) and `/sw.js`, plus `Strict-Transport-Security` (configurable via `HSTS_HEADER`, default `max-age=31536000`), `X-Frame-Options: SAMEORIGIN`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy`, `Cross-Origin-Opener-Policy: same-origin-allow-popups`, `Cross-Origin-Resource-Policy: same-origin`, `Origin-Agent-Cluster: ?1`, `X-Robots-Tag: noindex, nofollow, noarchive`, default `Cache-Control: no-store` on `/api/*`, hardened `handle_errors` responses (no `Server` header), and upstream stripping of untrusted `X-Real-IP` / `Forwarded` headers.
- **Authentication & CSRF:** PostgreSQL-backed `express-session` with HTTP-only secure cookies (`SESSION_BIND_IP=false` by default for mobile networks, `session_version` revocation, server-side idle/absolute caps on non-"Remember me" sessions), HMAC session CSRF token + `Origin` / `Sec-Fetch-Site` verification, invite-only Google/Yandex/Telegram sign-in (with PKCE and authoritative domain checks), and tiered per-IP rate limiting across general API, auth, uploads, guest links, and mobile tokens.
