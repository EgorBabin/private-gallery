# Private Gallery

[Русская версия](README.ru.md)

**Your own fast, private photo & video gallery on your server.** Store your family archive in your own S3 storage with zero cloud lock-in and zero ads — in a minimalist interface with an animated curved filmstrip identity that feels like a native app on phone and desktop.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Docker Compose](https://img.shields.io/badge/Docker%20Compose-ready-2496ED?logo=docker&logoColor=white)
![VPS](https://img.shields.io/badge/VPS-1%20vCPU%20%2F%202%20GB%20RAM-2ea44f)
![PWA](https://img.shields.io/badge/PWA-Offline%20%2B%20Web%20Push-6e40c9)

<picture>
  <source media="(max-width: 600px)" srcset="docs/images/albums-mobile-en.webp">
  <img src="docs/images/albums-desktop-en.webp" alt="Private Gallery — album covers home screen">
</picture>

## Why It Feels Effortless

- **Quiet, thoughtful Memories** — Rediscover old moments without visual clutter: a subtle, toggleable **“On this day”** pill on the home screen, a tucked-away **Random memory** picker inside the Account menu, and an automatic seasonal **Year in Review** (Dec 15 – Jan 15, plus anytime in `/stats`).
- **Privacy-first sharing & Guest Upload Drop-Links (`/drop/:token`)** — Copy private members-only links, create revocable view-only guest shares (`/share/:token` for a whole album, selected shots, or a single photo with expiry, `max_views`, download toggle, and zero GPS/captions/views/uploader leaks), or send a **Guest Upload Drop-Link (`/drop/:token`)** so friends and family can drop photos straight into one album with zero registration, zero read access to any album, forced GPS stripping, and per-link file quota & expiry.
- **Share straight from your phone** — Use Android's native _Share → Gallery_ (when installed as a PWA via **Chrome, Edge, or Samsung Internet**) or iPhone _Apple Shortcuts_ — Firefox for Android does not implement Web Share Target, so Firefox users can use **HTTP Shortcuts** with the same scoped Upload Token. Drop photos, HEICs, camera RAWs, or multi-GB videos and close the app at 100% — background processing finishes on the server and sends a batched Web Push alert. Under **Account → Push → Customize**, each user picks which events notify their devices (family photos & videos, guest drop-links, own upload completion, and opt-in lock-screen-safe photo captions), synced across devices.
- **Private Memory Map (`/map`) & Place Galleries (`/map/place`)** — Explore where family moments happened on a 100% local dark-blue **Silhouette** map (continents, major rivers & inland lakes, adaptive degree graticule, topographic metric radar rings, circular photo-thumbnail clusters — works offline with zero external requests) or the dark-styled **Street Map** proxied through your own server (zero IP leaks, zero leaving the app): Home and `/map` open in lightweight Silhouette by default, while albums, Lightbox, and the location picker open Streets-first when online for instant neighborhood context. Click any map pin or cluster to open a dedicated **Place Gallery (`/map/place`)** with all photos and videos from that location across albums, create reusable **Saved Places** presets ("Home", "Cabin", etc.) for 1-tap exact coordinates, and **batch-geotag** entire trip cities or streets at once in the album editor. Includes a Home map card, per-album mini-maps with manual pins and on/off toggle, Lightbox `... → Show on map` (nearby Place Gallery, copy coordinates, optional external map link, plus add/edit/remove GPS right in Lightbox), plus a **2-switch GPS policy** (originals vs derived previews/videos).
- **Clean mobile-first layout & universal PWA** — Dockless navigation lets photos breathe edge to edge, with crisp aligned mobile headers, uncluttered album views and map cards, twin circular lightbox controls, Admin & Memories tucked cleanly inside the Account menu, and a floating Scroll-to-Top (`↑`) button. Install to your home screen with platform-tailored guides (Android, iOS, Safari macOS, Firefox Android & Desktop), built-in `notranslate` protection, a unified offline banner, and offline album browsing that wipes cleanly on sign-out.
- **Built for family, easy to administer** — Invite-only sign-in (Google, Telegram, Yandex), three roles (`Guest` / `Editor` / `Admin`), privacy-safe **Family Stats** (`/stats` — online/recent activity, upload contributions, and Year in Review archive with zero emails or IPs), a unified **Admin Control Panel** (`/admin/control` — Trash restore/purge, Active Guest Share & Drop Links, Mobile Upload Tokens, and S3 DB Backups in one screen), 1-click RU/EN switching, and enhanced admin-only 1-click **S3 Reconcile** that rebuilds missing previews and backfills legacy photo & video metadata, EXIF, dimensions, and GPS (strictly respecting GPS rules and manually cleared locations).
- **Runs on a $4 VPS with automated encrypted backups** — Tuned out of the box for **1 vCPU / 2 GB RAM** with Smart Fast-Path video remuxing, resumable 5+ GB chunked uploads, and automated **AES-256-GCM encrypted PostgreSQL backups to S3** (`_backups/db/`) — and scales cleanly via `.env` whenever you upgrade.

## Visual Tour

### Inside an album

Masonry grid with a 3-way `All / Photos / Videos` filter, uncluttered mobile-first headers, minimalist icon+number album counts, customizable Gallery Scale (`Compact / Normal / Large`), drag-and-drop album reordering, `+N new` unread badges, floating Scroll-to-Top (`↑`), per-photo & batch geotagging with a clean tap-to-expand album manager and customizable album cover collages (2–10 photos, 4 layouts) in the editor, and soft-delete with instant Undo.

<picture>
  <source media="(max-width: 600px)" srcset="docs/images/album-mobile-en.webp">
  <img src="docs/images/album-desktop-en.webp" alt="Inside an album — masonry grid with photos and videos">
</picture>

### Photo & video viewer

Polished lightbox with **Ambilight background glow** (ultra-light 24×24 canvas), **zero-flash 2-layer progressive open/close animation**, subtle **photo captions** (editable by any family member, hidden from guest shares), and a **quiet view counter** (hidden from guest shares) — alongside Telegram-style mobile peek edges, rapid edge-tap navigation, isolated pinch-to-zoom, in-place HD original view, rich info drawer, crisp `1080p` web playback, and twin circular `...` / `✕` controls.

<picture>
  <source media="(max-width: 600px)" srcset="docs/images/lightbox-mobile-en.webp">
  <img src="docs/images/lightbox-desktop-en.webp" alt="Photo viewer lightbox">
</picture>

<picture>
  <source media="(max-width: 600px)" srcset="docs/images/lightbox-video-mobile-en.webp">
  <img src="docs/images/lightbox-video-desktop-en.webp" alt="Video player in lightbox with crisp 1080p playback and HD original download">
</picture>

### Memory Map

100% local dark-blue **Silhouette** (continents, smooth vector major rivers & inland lakes, adaptive degree graticule, and topographic metric radar rings so inland cities like Moscow never look blank) that auto-frames your places with circular photo-thumbnail clusters and works completely offline, paired with a dark-styled **Street Map** served through your own backend proxy (zero IP leaks to external map providers). Home and `/map` stay ultra-lightweight Silhouette by default, while albums, Lightbox, and the location picker open Streets-first when online for instant neighborhood context. Click any map pin or cluster to open a dedicated **Place Gallery (`/map/place`)** with all photos and videos from that spot across albums, use **Saved Places** presets ("Home", "Cabin", etc.) for 1-tap exact coordinates, and **batch-geotag** entire trip cities or streets at once in the album editor. Also accessible from a clean Home map card, per-album mini-maps (with optional manual pins and on/off toggle), and Lightbox `... → Show on map` (nearby Place Gallery, copy coordinates, optional external map link, and single-photo GPS editing/removal right in Lightbox).

<picture>
  <source media="(max-width: 600px)" srcset="docs/images/map-mobile-en.webp">
  <img src="docs/images/map-desktop-en.webp" alt="Private Gallery — minimalist Memory Map with photo clusters and dark street map">
</picture>

### Unified upload

Mobile-first tap-to-pick and drag-and-drop upload for photos, RAWs, and multi-GB videos (collapsing into a clean queue once files are added) with **intra-queue burst & duplicate detection** (with quick preview), a **soft 15-photo curation nudge** (unlockable up to 150 files sent automatically in safe 15-file batches), a **2-switch GPS policy** (originals vs derived previews/videos, with the per-upload strip checkbox unchecked by default), automatic or custom video covers, optional family alerts, and live speed/ETA progress.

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
bash ~/private-gallery/scripts/gallery-deploy.sh update       # optional DB backup, git pull, pull/rebuild & prune
bash ~/private-gallery/scripts/gallery-deploy.sh backup       # verified local PostgreSQL dump to ~/backups/ (with rotation)
bash ~/private-gallery/scripts/gallery-deploy.sh restore      # restore PostgreSQL from a verified local backup
bash ~/private-gallery/scripts/gallery-deploy.sh backup-s3    # encrypted PostgreSQL backup directly to S3 (_backups/db/)
bash ~/private-gallery/scripts/gallery-deploy.sh restore-s3   # download, decrypt & atomically restore from S3 backup
bash ~/private-gallery/scripts/gallery-deploy.sh status       # containers, healthchecks, Caddy logs, .env perms & disk
```

## Documentation & Technical Details

| Guide                                                | What's inside                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [**Deployment & Configuration**](docs/DEPLOYMENT.md) | Manual Ubuntu Docker setup, full `.env` reference (`APP_NAME`, `DEFAULT_LANGUAGE`, OAuth, S3 + CORS, `REDIS_PASSWORD`, Web Push, `MAP_*` tile proxy, `STRIP_GPS_DERIVED`, `DROP_RATE_LIMIT_PER_MINUTE`, `CADDY_MAX_DROP_UPLOAD_BODY_SIZE`, automated encrypted S3 DB backups), 1 vCPU vs multi-core scaling presets, upgrading existing servers with zero-wipe auto-migrations (zero new required `.env` vars), local & S3 backup/restore, Traefik → Caddy migration, 2-switch GPS policy & Reconcile backfill, and Android Chrome/Edge vs Firefox HTTP Shortcuts guide. |
| [**Architecture & Security**](docs/ARCHITECTURE.md)  | System diagram, segmented networks, container hardening, S3 layout & `_backups/db/` isolation, photo/video pipelines & 2-switch GPS (`IFD3` WebP / FFmpeg metadata), Memories O(1) RAM queries & UTC partial indexes, Saved Places (`saved_places`), batch geotagging, Place Gallery (`/map/place`), offline hydrology & Streets-first maps, enhanced S3 Reconcile backfill (Range + hardened presigned `ffprobe`), isolated write-only Guest Drop-Links (`/api/drop/*`), selective guest shares, `/stats` non-PII boundary, `/admin/control`, and WebAPK / SW / offline / granular Web Push security model. |

## License

Released under the [MIT License](LICENSE).

---

Made with ❤️
