# Deployment & Configuration Guide

[← Back to README](../README.md) · [Русская версия](DEPLOYMENT.ru.md) · [Architecture & Security](ARCHITECTURE.md)

This guide covers automated and manual deployment of Private Gallery on Ubuntu/Debian servers, the full `.env` reference, S3 CORS setup, resource scaling presets, backup & restore, updates, Traefik → Caddy migration, and GPS metadata stripping.

## 1. Automated Deployment (Ubuntu / Debian)

Two standalone Bash scripts in [`scripts/`](../scripts/) automate initial server hardening and Private Gallery lifecycle management on any fresh **Ubuntu (22.04 / 24.04 / 26.04)** or **Debian (11 / 12 / 13)** VPS:

- [`scripts/server-security.sh`](../scripts/server-security.sh) — universal VPS hardening: system upgrade, `sudo` user with auto-generated strong password, SSH key validation (stripping cloud-init forced-command lockout options before disabling `root`/password login), auto-detected SSH ports in UFW (`80/tcp`, `443/tcp`, `443/udp`) and Fail2ban (`banaction = ufw`), unattended security upgrades with unused kernel cleanup, swap file setup (`umask 077` + Btrfs/XFS fallback), `journald` size cap, and final self-checks.
- [`scripts/gallery-deploy.sh`](../scripts/gallery-deploy.sh) — Private Gallery lifecycle script (`install`, `update`, `backup`, `restore`, `status`): installs Docker, clones the repo, prepares `.env` (mode `600`, auto-generates `SESSION_SECRET`, `PG_PASSWORD`, `REDIS_PASSWORD`, and `VAPID_ENCRYPTION_KEY`, then opens your editor for domain/S3/OAuth settings), checks DNS, starts Docker Compose, and verifies container healthchecks and Caddy logs.

### Step 1. Harden a fresh VPS (as `root`)

Download and review the script before executing as `root` (for pinned production deployments, replace `main` with a tagged release or commit SHA):

```bash
curl -fsSLO https://raw.githubusercontent.com/EgorBabin/private-gallery/main/scripts/server-security.sh
less server-security.sh
sudo bash server-security.sh
```

> **Important:** Save the generated `sudo` password from the final summary (it is never written to disk) and verify `ssh <user>@<ip>` plus `sudo whoami` in a **new** terminal window before closing your `root` session or rebooting.

### Step 2. Deploy Private Gallery (as the new `sudo` user)

Point your domain's DNS `A` record to the server IP, sign in as the regular `sudo` user created in Step 1 (not `root`), review the script, and run:

```bash
curl -fsSLO https://raw.githubusercontent.com/EgorBabin/private-gallery/main/scripts/gallery-deploy.sh
less gallery-deploy.sh
bash gallery-deploy.sh install
```

### Day-to-day maintenance

Run with a subcommand or without arguments to open the interactive menu:

```bash
bash ~/private-gallery/scripts/gallery-deploy.sh                  # interactive menu
bash ~/private-gallery/scripts/gallery-deploy.sh update           # optional DB backup, git pull, pull/build, up -d, prune
bash ~/private-gallery/scripts/gallery-deploy.sh backup           # verified PostgreSQL dump to ~/backups/ (with rotation)
bash ~/private-gallery/scripts/gallery-deploy.sh restore [file]   # restore PostgreSQL from a verified backup
bash ~/private-gallery/scripts/gallery-deploy.sh status           # containers, healthchecks, Caddy logs, .env perms, disk
```

## 2. Manual Deployment on Ubuntu 24.04

### 2.1. Install Docker

```bash
sudo apt update
sudo apt install -y ca-certificates curl openssl

sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc

sudo tee /etc/apt/sources.list.d/docker.sources <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: $(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
EOF

sudo apt update
sudo apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin

docker -v
docker compose version

sudo systemctl start docker
sudo systemctl enable docker
```

> **Firewall note (UFW + Docker):** Docker published container `ports:` bypass UFW `INPUT` rules via NAT/FORWARD. The bundled `docker-compose.yaml` only publishes Caddy (`80/tcp`, `443/tcp`, `443/udp`) and keeps `postgres`/`redis` on an internal network. Never publish internal service ports (`5432`, `6379`) without explicitly binding to `127.0.0.1:` (e.g., `127.0.0.1:5432:5432`).

### 2.2. Clone the Project

```bash
sudo apt install -y git
git -v

git clone https://github.com/EgorBabin/private-gallery.git
cd private-gallery
ls -a
```

### 2.3. Configure `.env` (Mode `600` & Random Secrets)

Create `.env` with restricted permissions (`600`) and generate strong random secrets for `SESSION_SECRET`, `PG_PASSWORD`, `REDIS_PASSWORD`, and `VAPID_ENCRYPTION_KEY`:

```bash
install -m 600 .env.example .env

# Generate four 64-char hex secrets (paste each into .env)
openssl rand -hex 32   # SESSION_SECRET
openssl rand -hex 32   # PG_PASSWORD
openssl rand -hex 32   # REDIS_PASSWORD
openssl rand -hex 32   # VAPID_ENCRYPTION_KEY

nano .env
chmod 600 .env
```

See [Section 3](#3-environment-variables-reference-env) below for every configuration variable.

### 2.4. Docker Permissions

Using `sudo docker compose ...` is the safest option because it preserves the `sudo` password boundary created by `server-security.sh`. If you prefer passwordless `docker` commands (note: membership in the `docker` group grants passwordless root-equivalent access on the host):

```bash
sudo usermod -aG docker [your_linux_username]
newgrp docker
```

### 2.5. Build & Start

```bash
docker compose pull --ignore-buildable
docker compose build --pull
docker compose up -d
docker compose ps -a
```

Follow runtime logs:

```bash
docker compose logs -f --tail=200 backend photo-worker
```

## 3. Environment Variables Reference (`.env`)

### Domain, HTTPS, Branding & Language

| Variable | Description |
| --- | --- |
| `SERVER_NAME`, `LE_EMAIL`, `FRONTEND_URL` | Your public domain and Let's Encrypt email (`SERVER_NAME` and `LE_EMAIL` are required). Caddy automatically issues and renews HTTPS certificates (ports `80/tcp`, `443/tcp`, and `443/udp` for HTTP/3 must be open). |
| `HSTS_HEADER` | Optional `Strict-Transport-Security` value (defaults to `max-age=31536000`; add `; includeSubDomains` only if every sibling subdomain under `SERVER_NAME` serves HTTPS). |
| `TZ` | Container timezone (IANA identifier, defaults to `UTC`). |
| `APP_NAME` | Gallery display title, PWA home-screen app name, and Web Push title (max 80 chars). Served dynamically via `/manifest.webmanifest` and `/api/app-config` — after updating `APP_NAME` or `APP_SHORT_NAME` in `.env`, run `docker compose up -d backend photo-worker` (recreates the containers so both the manifest/API and Web Push titles reload `.env` without rebuilding the frontend; `docker compose restart` does not re-read `.env`). Falls back to `VITE_NAME`, then `'Private Gallery'` / `'Приватная галерея'`. |
| `APP_SHORT_NAME` | Short icon label for mobile home screens (max 32 chars). Recreate with `docker compose up -d backend photo-worker` after editing `.env`. Falls back to `APP_NAME` / `VITE_NAME` (trimmed to ≤16 chars), then `'Gallery'` / `'Галерея'`. |
| `DEFAULT_LANGUAGE` | Initial UI and Web Push notification language (`ru` or `en`, defaults to `ru`). Administrators can switch the live gallery language in 1 click from the gallery settings card on **Admin → Users (`/admin`)** (`PUT /api/admin/settings`), which persists in PostgreSQL (`public.app_settings`). |
| `VITE_NAME`, `VITE_DOMAIN`, `VITE_PROTOCOL`, `VITE_MAX_UPLOAD_IMAGES` | Build-time frontend metadata (`VITE_NAME` remains supported as a backwards-compatible fallback for `APP_NAME`; `VITE_MAX_UPLOAD_IMAGES` is the build-time fallback before `/api/gallery/upload-config` loads — runtime precedence is `MAX_UPLOAD_FILES` → `MAX_UPLOAD_IMAGES` → `VITE_MAX_UPLOAD_IMAGES`). |
| `VITE_S3_PUBLIC_ORIGIN` | Optional build-time S3 origin used for authenticated S3 origin pinning and preconnect. |

### Sessions, Rate Limits & Audit

| Variable | Default / Notes |
| --- | --- |
| `SESSION`, `SESSION_SECRET` | Cookie name and strong random HMAC secret (`>= 32` chars; production startup rejects empty or default `.env.example` placeholder values). |
| `SESSION_BIND_IP` | `false` by default — binding sessions to client IP logs phones out whenever they switch between Wi-Fi and mobile data. |
| `RATE_LIMIT_PER_MINUTE` | `600` — general API requests per IP per minute (login endpoints use a stricter separate limit). |
| `SHARE_RATE_LIMIT_PER_MINUTE` | `120` — dedicated per-IP rate limit for temporary guest share links (`/api/share/*`). |
| `MOBILE_RATE_LIMIT_PER_MINUTE` | `60` — dedicated per-IP rate limit for iPhone / Apple Shortcuts uploads (`/api/mobile/*`). |
| `AUDIT_LOG_RETENTION_DAYS` | `180` — retention period for the admin audit log (authenticated actions and sign-in attempts). |

### S3-Compatible Storage & Recommended Bucket CORS

| Variable | Description |
| --- | --- |
| `S3_BUCKET`, `S3_REGION`, `S3_ENDPOINT`, `S3_FORCE_PATH_STYLE` | S3 bucket, region, endpoint URL, and path-style flag (`true` for Yandex Cloud, MinIO, etc.). |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | S3 credentials with read/write/multipart access to the bucket. |
| `S3_PUBLIC_ORIGIN` | **Strongly recommended:** restricts Caddy's Content-Security-Policy (`img-src`, `media-src`, and Service Worker `connect-src`) strictly to your storage origin (omit trailing `/`). Use the `S3_ENDPOINT` origin for path-style (`https://storage.yandexcloud.net`), or `https://<bucket>.<endpoint host>` for virtual-hosted style. **If left unset, Caddy CSP falls back to wildcard `https:`.** |
| `S3_SIGNED_URL_WINDOW_SEC` | `3600` (1 h, min `300`, max `172800` / 2 days). Signed preview URLs stay stable across each window for browser caching and remain valid for 2.5 windows. |
| `S3_RESPONSE_CACHE_CONTROL` | Optional (e.g. `private, max-age=86400`, or `no-store` for strict shared-PC HTTP cache mode). Adds `response-cache-control` to signed URLs if supported by your S3 provider (`/sw.js` already fetches SW-cached previews with `cache: 'no-store'`). |

**Recommended S3 Bucket CORS Rule (for Offline PWA Preview Cache):**
Add a minimal read-only CORS rule on your S3 bucket allowing `GET` and `HEAD` from your exact `FRONTEND_URL` origin (no wildcards `*`, no `PUT`/`DELETE`, no credentials). This enables the Service Worker to verify HTTP `200` `image/*` responses and avoids browser ~7 MB/entry opaque-response quota padding:

```json
[
  {
    "AllowedOrigins": ["https://example.com"],
    "AllowedMethods": ["GET", "HEAD"],
    "AllowedHeaders": ["Range"],
    "ExposeHeaders": ["Content-Length", "Content-Type", "ETag"],
    "MaxAgeSeconds": 86400
  }
]
```

### PostgreSQL, Redis & Initial Admin User

| Variable | Description |
| --- | --- |
| `PG_USER`, `PG_PASSWORD`, `PG_HOST`, `PG_PORT`, `PG_DATABASE` | PostgreSQL connection credentials (`PG_HOST=postgres` in Docker Compose; `PG_USER`, `PG_PASSWORD`, and `PG_DATABASE` are required). |
| `PG_APP_USER`, `PG_APP_PASSWORD` | Optional least-privilege non-superuser DB role created during initial DB bootstrap (`db/init/02-insert-initial-user.sh`). Leave unset for the default single-role setup. |
| `APP_INIT_USERNAME`, `APP_INIT_EMAIL`, `APP_INIT_ROLE`, `APP_INIT_TG_ID`, `APP_INIT_IS_ACTIVE` | Bootstraps the first user on initial empty database creation. `APP_INIT_EMAIL` accepts comma-separated addresses (`a@gmail.com,b@yandex.ru`) shared by Google and Yandex login. |
| `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD` (or `REDIS_URL`) | Authenticated Redis connection on internal `data-net` (`REDIS_PASSWORD` is enforced via stdin `requirepass` inside the bundled `redis` container and auto-generated by `gallery-deploy.sh`). |
| `REDIS_CACHE_TTL_SEC`, `GALLERY_CACHE_REFRESH_MS` | Cache TTL (`86400` s) and periodic S3 refresh interval (`3600000` ms; caches also refresh immediately after every upload, reorder, or delete). |
| `PREVIEWS_DEFAULT_LIMIT`, `PREVIEWS_MAX_LIMIT` | Default (`5000`) and max (`0` = default cap) items returned per album listing request. |

### OAuth & Telegram Login

- **Google (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`):** In Google Cloud Console, create an OAuth client of type **Web application**, set the authorized redirect URI to `https://<domain>/api/google/callback`, and keep only the `openid` and `email` scopes. The returned email is matched against the same user `email` array as Yandex.
- **Yandex (`YANDEX_CLIENT_ID`, `YANDEX_CLIENT_SECRET`, `YANDEX_REDIRECT_URI`, `YANDEX_ALLOWED_DOMAINS`):** Set the callback URI to `https://<domain>/api/yandex/callback`. Standard Yandex mail domains (`yandex.ru`, `yandex.com`, `yandex.by`, `yandex.kz`, `yandex.ua`, `ya.ru`, `narod.ru`) are accepted automatically. If users sign in with Yandex 360 custom domains ("Mail for Domain", including IDN/Punycode domains like `.рф` / `xn--p1ai`), list them comma-separated in `YANDEX_ALLOWED_DOMAINS` (e.g. `YANDEX_ALLOWED_DOMAINS=family.example.org,xn--e1aon0cp.xn--p1ai`).
- **Telegram Login (`TG_BOT_TOKEN`):** Used for the Telegram Login Widget. Register your site domain in `@BotFather` with `/setdomain`. Setting `TG_BOT_TOKEN` alone does **not** send any outbound Telegram alerts.
- **Optional Telegram Admin Alerts (`TG_CHAT_ID`, `TG_NOTIFY_ENABLED`, `TG_LOG_INCLUDE_PII`):** Strictly opt-in (`TG_CHAT_ID` is commented out in `.env.example`). Outbound alerts are sent only when both `TG_BOT_TOKEN` and `TG_CHAT_ID` are non-empty and `TG_NOTIFY_ENABLED` is not `false`. By default (`TG_LOG_INCLUDE_PII=false`), Telegram alerts contain **only** the event action, username/role, and timestamp — stripping raw email addresses, client IPs, URLs, and album paths (full audit entries remain in PostgreSQL for **Admin → Log**). Set `TG_LOG_INCLUDE_PII=true` only if you explicitly want email/IP/URL/extra details in your private alert chat.

### Logging, Audit & Alert Data Scope

| Channel | Stored / Sent Fields | Audience | Retention |
| --- | --- | --- | --- |
| Container `stdout` (`docker compose logs`) | Timestamp, IP, HTTP method/sanitized URL, device type, user email, auth type, action, redacted extra (`photo-worker` omits S3 paths/filenames in standard logs) | Server operator | Docker `json-file` rotation (`3 × 10 MB` per container) |
| PostgreSQL `public.audit_log` (**Admin → Log**) | Timestamp, category, outcome (`ok`/`fail`/`null`), action, cleaned details, structured `meta`, `user_id`, email, IP, device summary, HTTP method/sanitized path | `admin` users only | `AUDIT_LOG_RETENTION_DAYS` (default `180` days, pruned daily by `photo-worker`) |
| Telegram admin chat (opt-in via `TG_CHAT_ID`) | Default (`TG_LOG_INCLUDE_PII=false`): event action, username/role, timestamp only. Opt-in (`TG_LOG_INCLUDE_PII=true`): adds email, IP, device, auth type, non-auth URL, and truncated extra | Members of `TG_CHAT_ID` | Managed by Telegram chat history |

### Web Push Notifications (VAPID)

- `WEB_PUSH_ENABLED` (`true` by default) — set to `false` to disable Web Push completely.
- `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` — optional. Leave empty to let the backend auto-generate a VAPID keypair once and persist it in PostgreSQL (`public.app_settings`).
- `VAPID_ENCRYPTION_KEY` — optional dedicated 64-char hex key (auto-generated by `gallery-deploy.sh`) used to encrypt the auto-generated `vapid_private_key` in `public.app_settings` with AES-256-GCM so `photo-worker` can decrypt push keys without receiving `SESSION_SECRET`.
- `VAPID_SUBJECT` — optional contact URI (defaults to `mailto:noreply@<SERVER_NAME>`).
- `PUSH_ALLOWED_HOSTS` — optional comma-separated extra push provider hostnames or domain suffixes (e.g. `.push.custom.org`) appended to the built-in Web Push SSRF allowlist.

### Uploads, Video Processing & Retention

| Group | Key Variables (Defaults) |
| --- | --- |
| Upload size & limits | `MAX_UPLOAD_MB=100` (covers 25–80 MB camera RAWs), `MAX_VIDEO_UPLOAD_MB=5120` (5 GiB; raise to `10240+` for 10+ GiB videos), max files per batch precedence: `MAX_UPLOAD_FILES` → `MAX_UPLOAD_IMAGES=15` (authoritative runtime limit via `GET /api/gallery/upload-config`) → `VITE_MAX_UPLOAD_IMAGES=15` (frontend build-time fallback), `CADDY_MAX_UPLOAD_BODY_SIZE=650MB` (note: caps total single-request batch size below `MAX_UPLOAD_IMAGES × MAX_UPLOAD_MB` — raise it if uploading 7+ huge RAWs in one batch), `CADDY_MAX_CHUNK_BODY_SIZE=115MB`, `UPLOAD_REQUEST_TIMEOUT_MS=1800000` |
| Chunked S3 Multipart | `VIDEO_CHUNK_THRESHOLD_MB=64`, `VIDEO_UPLOAD_CHUNK_MB=16`, `VIDEO_UPLOAD_LARGE_CHUNK_MB=32`, `UPLOAD_RATE_LIMIT_PER_10M=30`, `UPLOAD_PART_RATE_LIMIT_PER_MIN=600`, `MAX_CONCURRENT_VIDEO_UPLOADS=2`, `MULTIPART_SWEEP_INTERVAL_MS=3600000` |
| Video transcoding & Fast-Path | `MAX_VIDEO_DURATION_SEC=3600`, `MAX_VIDEO_DIMENSION=4096`, `VIDEO_FASTPATH_ENABLED=true`, `VIDEO_FASTPATH_MAX_BITRATE_MBPS=8`, `VIDEO_FFMPEG_THREADS=1`, `VIDEO_FFMPEG_PRESET=veryfast`, `VIDEO_FFMPEG_CRF_1080=23`, `VIDEO_TRANSCODE_TIMEOUT_MS=1800000`, `MIN_TMP_FREE_MB=1024` — generates a single web-ready `1080p` MP4 in `video_1080/` (never upscaling smaller sources; existing legacy `video_1440/` and `video_720/` S3 files remain supported for playback, reorder, and soft delete) |
| Worker & soft delete | `PHOTO_WORKER_RETRY_MS=3000`, `JOB_LOCK_TIMEOUT_MS=1800000`, `JOB_VIDEO_AGE_BOOST_SEC=600`, `GALLERY_SOFT_DELETE_RETENTION_DAYS=30`, `GALLERY_SOFT_DELETE_SWEEP_INTERVAL_MS=3600000`, `GALLERY_SOFT_DELETE_DELETE_CONCURRENCY=8`, `STRIP_GPS_ON_UPLOAD=false` |

## 4. Resource Limits & Scaling Presets

Container logs rotate automatically (up to 3 files × 10 MB per container), every service enforces memory and configurable `pids_limit` ceilings (`CONTAINER_PIDS_LIMIT=256` for `caddy`, `postgres`, `backend`, `photo-worker`, and `REDIS_PIDS_LIMIT=64` for `redis`), Caddy sets `GOMEMLIMIT` (`CADDY_GOMEMLIMIT=72MiB`), Node.js V8 heaps are capped (`BACKEND_NODE_MAX_OLD_SPACE_MB=256`, `PHOTO_WORKER_NODE_MAX_OLD_SPACE_MB=256`) so native `ffmpeg`/`sharp` buffers never starve, and `photo-worker` enforces CPU limits and low scheduling priority (`cpu_shares: 256`).

### Minimal VPS Preset (Default — 1 vCPU / 2 GB RAM)

Out-of-the-box defaults are tuned to stay rock-solid on a minimal **1 vCPU / 2 GB RAM VPS** (total container ceilings ~1.94 GB; at least **2 GB of swap** is recommended — `scripts/server-security.sh` configures swap automatically):

- `CADDY_MEM_LIMIT=96m`, `REDIS_MEM_LIMIT=96m` (`REDIS_MAXMEMORY=64mb`)
- `POSTGRES_MEM_LIMIT=384m`, `POSTGRES_SHM_SIZE=128m` (`POSTGRES_SHARED_BUFFERS=96MB`, `POSTGRES_WORK_MEM=4MB`, `POSTGRES_MAX_CONNECTIONS=40`)
- `BACKEND_MEM_LIMIT=384m`
- `PHOTO_WORKER_MEM_LIMIT=1024m`, `PHOTO_WORKER_CPUS=1.0`, `PHOTO_WORKER_CPU_SHARES=256`, `VIDEO_FFMPEG_THREADS=1`

### Multi-Core Server Preset (Example — 4 vCPU / 8 GB RAM)

On stronger hardware (e.g., 2–4+ vCPU / 4–8 GB RAM), scale cleanly in `.env` without modifying any code:

```env
VIDEO_FFMPEG_THREADS=0
PHOTO_WORKER_CPUS=3.0
PHOTO_WORKER_MEM_LIMIT=3072m
BACKEND_MEM_LIMIT=1024m
POSTGRES_MEM_LIMIT=1536m
POSTGRES_SHM_SIZE=256m
POSTGRES_SHARED_BUFFERS=384MB
POSTGRES_WORK_MEM=16MB
POSTGRES_MAX_CONNECTIONS=100
PG_POOL_MAX=16
MAX_VIDEO_UPLOAD_MB=10240
MAX_CONCURRENT_VIDEO_UPLOADS=4
VIDEO_FASTPATH_ENABLED=true
```

Apply changes with `docker compose up -d`.

## 5. Backup & Restore

### Backup Scope & S3 Boundaries

- **What SQL backups cover:** PostgreSQL state (`users`, `cards`, `media_metadata`, `app_settings`, `audit_log`, `share_links`, `upload_sessions`, `upload_tokens`, `push_subscriptions`, `push_notifications_queue`, `user_album_views`). Ephemeral `public.session` and `public.jobs` rows are intentionally excluded so restored environments never replay stale mutations or expired sessions.
- **S3 objects are NOT inside SQL dumps:** Original photos, videos, previews, and display renditions live in your S3 bucket and must be backed up separately (e.g., S3 bucket versioning, cross-region replication, or scheduled `rclone` / `aws s3 sync` to a secondary vault).
- **Consistent snapshot timing:** For a fully consistent snapshot, run backups when no uploads, video transcodes, or album reorders are in progress. `gallery-deploy.sh backup` checks `SELECT count(*) FROM public.jobs` before dumping and prints a warning if active jobs exist — if you later restore such a snapshot, run **Admin → S3 Reconcile** to resynchronize album metadata with the live S3 bucket.

### Automated Backup & Restore (Recommended)

`gallery-deploy.sh backup` serializes concurrent runs via `flock` (`${BACKUP_DIR}/.backup.lock`), writes into a hidden unique temp archive outside the `gallery-*.sql.gz` glob, verifies integrity with `gzip -t`, publishes atomically via `mv -n` (mode `600`, never clobbering same-second backups), and rotates older dumps (keeping the latest `BACKUP_KEEP=14`):

```bash
bash ~/private-gallery/scripts/gallery-deploy.sh backup
```

> **Security note:** Raw `.sql.gz` backups are unencrypted and contain user emails, audit logs, and `public.app_settings` (including VAPID keys). Encrypt dumps before copying off-server:
>
> ```bash
> gpg --symmetric --cipher-algo AES256 ~/backups/gallery-YYYY-MM-DD_HHMMSS.sql.gz
> ```

To restore a backup safely: `gallery-deploy.sh restore` resolves the archive path upfront, imports into a clean staging database (`${PG_DATABASE}_restore_tmp`), verifies both `gunzip` and `psql -v ON_ERROR_STOP=1` exit cleanly, re-applies optional `PG_APP_USER` ownership/grants, verifies `public.users` and `public.cards` exist, stops `backend` and `photo-worker`, atomically swaps `${PG_DATABASE}` ↔ `${PG_DATABASE}_restore_tmp` (keeping `${PG_DATABASE}_prev_bak` and rolling back on swap failure, never starting app containers on a broken restore), restarts the stack, and drops `${PG_DATABASE}_prev_bak` only after swap and startup succeed:

```bash
bash ~/private-gallery/scripts/gallery-deploy.sh restore ~/backups/gallery-YYYY-MM-DD_HHMMSS.sql.gz
```

### Manual Restore

> **Note:** Prefer `gallery-deploy.sh restore` above — it performs an isolated staging restore with automatic rollback and re-applies optional `PG_APP_USER` ownership/grants before restarting `backend` and `photo-worker`. If you must restore manually, always enable `pipefail` and chain every step with `&&` so `docker compose up -d` **never** runs if `gunzip` or `psql` fails:

```bash
(
  set -eo pipefail
  cd ~/private-gallery \
    && docker compose stop backend photo-worker \
    && gunzip -c ~/backups/gallery-YYYY-MM-DD_HHMMSS.sql.gz \
       | docker compose exec -T postgres sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
    && docker compose up -d
)
```

## 6. Updating & Migrating

### Manual Update

```bash
git pull --ff-only
docker compose pull --ignore-buildable
docker compose build --pull
docker compose up -d --remove-orphans
docker image prune -f
docker builder prune -f
```

> **Upgrading from an older root-Caddy deployment:** If your existing `caddy-data` / `caddy-config` Docker volumes were previously owned by `root`, run this one-time ownership migration before `docker compose up -d` (`gallery-deploy.sh update` runs it automatically):
>
> ```bash
> docker compose run --rm --no-deps --user 0 --cap-add CHOWN --cap-add DAC_OVERRIDE --entrypoint sh caddy -c 'chown -R 1000:1000 /data /config'
> ```

The prune commands clean up old images and build cache so repeated rebuilds do not accumulate hundreds of megabytes on disk. (Or simply run `bash ~/private-gallery/scripts/gallery-deploy.sh update`.)

### Migrating from the Traefik + nginx + RabbitMQ Version

> **Important:** Update only when no uploads or background jobs are running — jobs from the old RabbitMQ queue are not migrated to the PostgreSQL queue. Old containers are removed with `--remove-orphans`, and Caddy automatically issues a fresh Let's Encrypt certificate on first start:

```bash
docker compose pull --ignore-buildable
docker compose up -d --build --remove-orphans
docker volume rm private-gallery_rabbitmqdata private-gallery_traefik-letsencrypt
```

## 7. GPS Location Stripping (New & Existing Media)

GPS coordinates can be removed from originals without damaging image or video quality:

- **New photos & videos (`STRIP_GPS_ON_UPLOAD=true`):**
  - **Photos** (JPEG, PNG, TIFF, WebP, HEIC/HEIF, and camera RAW including CR3): GPS EXIF/XMP/IPTC blocks are wiped fail-closed while image data, orientation, capture date, camera model, and remaining metadata stay intact.
  - **Videos:** performs a lossless remux stripping container/stream location tags and telemetry data tracks (verified fail-closed via `ffprobe` with display rotation preserved). All web-ready `1080p` MP4 renditions in `video_1080/` and covers always have metadata stripped regardless of this setting.
- **Existing already-uploaded photos (`original_photo/` only):** inspect first (dry run), then clean:

```bash
docker compose run --rm photo-worker node scripts/stripLocation.js
docker compose run --rm photo-worker node scripts/stripLocation.js --apply
```
