# Private Gallery

[Русская версия](README.ru.md)

**Your own fast, private photo & video gallery on your server.** Store your family archive in your own S3 storage with zero cloud lock-in and zero ads — in a polished interface that feels like a native app on phone and desktop.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Docker Compose](https://img.shields.io/badge/Docker%20Compose-ready-2496ED?logo=docker&logoColor=white)
![VPS](https://img.shields.io/badge/VPS-1%20vCPU%20%2F%202%20GB%20RAM-2ea44f)
![PWA](https://img.shields.io/badge/PWA-Offline%20%2B%20Web%20Push-6e40c9)

<picture>
  <source media="(max-width: 600px)" srcset="docs/images/albums-mobile-en.webp">
  <img src="docs/images/albums-desktop-en.webp" alt="Private Gallery — album covers home screen">
</picture>

## Why It Feels Effortless

- **Share straight from your phone** — Use Android's native *Share → Gallery* or iPhone *Apple Shortcuts*. Drop photos, HEICs, camera RAWs, or multi-GB videos and close the app as soon as the upload hits 100% — background processing finishes on the server and pings you when everything is ready.
- **Instant PWA & offline browsing** — Install it to your home screen with your own app name configured in `.env`. Previously viewed albums open instantly from local offline thumbnails (fetched by `/sw.js` with `cache: 'no-store'` so they stay inside clearable Cache Storage), and signing out wipes all cached media previews, album lists, share queues, and auth state while keeping non-private UI preferences (language, offline toggle, install prompt dismiss).
- **Private by default, built for family** — Invite-only sign-in (Google, Telegram, Yandex), three roles (`Guest` / `Editor` / `Admin`), revocable temporary guest album links, optional GPS removal, anti-spam Web Push (1 batched family alert per upload + an uploader completion alert), and 1-click RU/EN interface switching for the admin.
- **Runs happily on a tiny $4 VPS** — Tuned out of the box for **1 vCPU / 2 GB RAM** with Smart Fast-Path video remuxing and resumable 5+ GB chunked uploads — and scales cleanly via `.env` whenever you move to a bigger server.

## Visual Tour

### Inside an album

Masonry grid with mixed photos and videos, duration badges, `+N new` unread indicators, drag-and-drop uploads, and soft-delete with instant Undo.

<picture>
  <source media="(max-width: 600px)" srcset="docs/images/album-mobile-en.webp">
  <img src="docs/images/album-desktop-en.webp" alt="Inside an album — masonry grid with photos and videos">
</picture>

### Photo & video viewer

Pinch-to-zoom lightbox, on-demand EXIF drawer, crisp `1080p` web video playback, and HD original downloads.

<picture>
  <source media="(max-width: 600px)" srcset="docs/images/lightbox-mobile-en.webp">
  <img src="docs/images/lightbox-desktop-en.webp" alt="Photo viewer lightbox">
</picture>

<picture>
  <source media="(max-width: 600px)" srcset="docs/images/lightbox-video-mobile-en.webp">
  <img src="docs/images/lightbox-video-desktop-en.webp" alt="Video player in lightbox with crisp 1080p playback and HD original download">
</picture>

### Unified upload

Drop photos, RAWs, and multi-GB videos together with automatic or custom video covers, optional family alerts, and live speed/ETA progress.

<picture>
  <source media="(max-width: 600px)" srcset="docs/images/upload-mobile-en.webp">
  <img src="docs/images/upload-desktop-en.webp" alt="Unified photo and video upload with live progress">
</picture>

## Deploy in 5 Minutes

Two standalone scripts in [`scripts/`](scripts/) automate VPS hardening and deployment on any fresh **Ubuntu (22.04 / 24.04 / 26.04)** or **Debian (11 / 12 / 13)** server.

### 1. Harden a fresh VPS (as `root`)

Download the script, inspect it before running as `root` (for production pinning, replace `main` with a specific release tag or commit SHA), and execute:

```bash
curl -fsSLO https://raw.githubusercontent.com/EgorBabin/private-gallery/main/scripts/server-security.sh
less server-security.sh
sudo bash server-security.sh
```

> **Important:** Save the generated `sudo` password (it is never written to disk) and verify `ssh <user>@<ip>` + `sudo whoami` in a **new** terminal before closing `root` or rebooting.

### 2. Install Private Gallery (as the new `sudo` user)

Point your domain's DNS `A` record to the server IP, log in as the new `sudo` user, review the script, and run:

```bash
curl -fsSLO https://raw.githubusercontent.com/EgorBabin/private-gallery/main/scripts/gallery-deploy.sh
less gallery-deploy.sh
bash gallery-deploy.sh install
```

### Day-to-day maintenance

Run without arguments for the interactive menu, or call a subcommand directly:

```bash
bash ~/private-gallery/scripts/gallery-deploy.sh update   # optional DB backup, git pull, pull/rebuild & prune
bash ~/private-gallery/scripts/gallery-deploy.sh backup   # verified PostgreSQL dump to ~/backups/ (with rotation)
bash ~/private-gallery/scripts/gallery-deploy.sh restore  # restore PostgreSQL from a verified backup
bash ~/private-gallery/scripts/gallery-deploy.sh status   # containers, healthchecks, Caddy logs, .env perms & disk
```

## Documentation & Technical Details

| Guide | What's inside |
| --- | --- |
| [**Deployment & Configuration**](docs/DEPLOYMENT.md) | Manual Ubuntu Docker setup, full `.env` reference (`APP_NAME`, `APP_SHORT_NAME`, `DEFAULT_LANGUAGE`, OAuth, S3 + CORS, `REDIS_PASSWORD`, Web Push), 1 vCPU vs multi-core scaling presets, backup & restore, updates, Traefik → Caddy migration, and GPS stripping CLI. |
| [**Architecture & Security**](docs/ARCHITECTURE.md) | System diagram, segmented container networks, container hardening, tech stack, S3 storage layout, photo (HEIC/RAW) & video (chunked multipart / Smart Fast-Path) pipelines, soft delete, and PWA / Service Worker / upload token / Web Push security model. |

## License

Released under the [MIT License](LICENSE).

---

Made with ❤️
