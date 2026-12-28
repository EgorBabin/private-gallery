# Установка и настройка

[← Назад к README](../README.ru.md) · [English version](DEPLOYMENT.md) · [Архитектура и безопасность](ARCHITECTURE.ru.md)

В этом руководстве собраны автоматический и ручной деплой на Ubuntu/Debian, полный справочник переменных `.env`, настройка S3 CORS, пресеты масштабирования под разное железо, бэкапы и восстановление, обновление, миграция с Traefik → Caddy и очистка GPS-координат.

## 1. Автоматический деплой (Ubuntu / Debian)

В папке [`scripts/`](../scripts/) лежат два автономных Bash-скрипта для любого чистого VPS на **Ubuntu (22.04 / 24.04 / 26.04)** или **Debian (11 / 12 / 13)**:

- [`scripts/server-security.sh`](../scripts/server-security.sh) — универсальная базовая защита нового VPS: обновление системы, создание `sudo`-пользователя с автогенерацией сильного пароля, проверка SSH-ключа (с очисткой cloud-init ограничений `command=...` до отключения `root`/паролей), автоопределение портов SSH в UFW (`80/tcp`, `443/tcp`, `443/udp`) и Fail2ban (`banaction = ufw`), автообновления безопасности с очисткой старых ядер, настройка swap (`umask 077` + fallback для Btrfs/XFS), лимит `journald` и итоговые самопроверки.
- [`scripts/gallery-deploy.sh`](../scripts/gallery-deploy.sh) — управление Private Gallery (`install`, `update`, `backup`, `restore`, `status`): ставит Docker, клонирует репозиторий, готовит `.env` (права `600`, автогенерация `SESSION_SECRET`, `PG_PASSWORD`, `REDIS_PASSWORD` и `VAPID_ENCRYPTION_KEY`, затем открывает редактор для домена/S3/OAuth), проверяет DNS, запускает Docker Compose и проверяет healthchecks контейнеров и логи Caddy.

### Шаг 1. Базовая защита нового VPS (под `root`)

Скачайте и просмотрите скрипт перед запуском от `root` (для фиксации версии в продакшене замените `main` на тег релиза или хэш коммита):

```bash
curl -fsSLO https://raw.githubusercontent.com/EgorBabin/private-gallery/main/scripts/server-security.sh
less server-security.sh
sudo bash server-security.sh
```

> **Важно:** сохраните сгенерированный `sudo`-пароль из итогового отчёта (на диск он не записывается) и проверьте `ssh <user>@<ip>` и `sudo whoami` в **новом** окне терминала, прежде чем закрывать `root`-сессию или перезагружать сервер.

### Шаг 2. Установка Private Gallery (под новым `sudo`-пользователем)

Направьте DNS A-запись домена на IP сервера, войдите под обычным `sudo`-пользователем из шага 1 (не `root`), проверьте скрипт и выполните:

```bash
curl -fsSLO https://raw.githubusercontent.com/EgorBabin/private-gallery/main/scripts/gallery-deploy.sh
less gallery-deploy.sh
bash gallery-deploy.sh install
```

### Повседневное обслуживание

Можно передавать команду напрямую или запустить без аргументов (откроется интерактивное меню):

```bash
bash ~/private-gallery/scripts/gallery-deploy.sh                  # интерактивное меню
bash ~/private-gallery/scripts/gallery-deploy.sh update           # бэкап БД (опц.), git pull, pull/build, up -d, prune
bash ~/private-gallery/scripts/gallery-deploy.sh backup           # дамп PostgreSQL в ~/backups/ с проверкой и ротацией
bash ~/private-gallery/scripts/gallery-deploy.sh restore [файл]   # восстановление PostgreSQL из проверенного бэкапа
bash ~/private-gallery/scripts/gallery-deploy.sh status           # контейнеры, healthchecks, логи Caddy, права .env, диск
```

## 2. Ручной деплой на Ubuntu 24.04

### 2.1. Установка Docker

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

> **Примечание о файрволе (UFW + Docker):** опубликованные порты контейнеров (`ports:`) в Docker обходят правила `INPUT` у UFW через NAT/FORWARD. Штатный `docker-compose.yaml` публикует только Caddy (`80/tcp`, `443/tcp`, `443/udp`), а `postgres` и `redis` изолированы во внутренней сети. Никогда не публикуйте внутренние порты (`5432`, `6379`) без явной привязки к `127.0.0.1:` (например `127.0.0.1:5432:5432`).

### 2.2. Клонирование проекта

```bash
sudo apt install -y git
git -v

git clone https://github.com/EgorBabin/private-gallery.git
cd private-gallery
ls -a
```

### 2.3. Настройка `.env` (права `600` и случайные секреты)

Создайте `.env` со строгими правами `600` и сгенерируйте длинные случайные секреты для `SESSION_SECRET`, `PG_PASSWORD`, `REDIS_PASSWORD` и `VAPID_ENCRYPTION_KEY`:

```bash
install -m 600 .env.example .env

# Сгенерируйте 4 случайных 64-символьных hex-ключа (вставьте каждый в .env)
openssl rand -hex 32   # SESSION_SECRET
openssl rand -hex 32   # PG_PASSWORD
openssl rand -hex 32   # REDIS_PASSWORD
openssl rand -hex 32   # VAPID_ENCRYPTION_KEY

nano .env
chmod 600 .env
```

Описание всех параметров приведено в [разделе 3](#3-справочник-переменных-окружения-env).

### 2.4. Права Docker

Наиболее безопасный вариант — запускать команды через `sudo docker compose ...`, сохраняя защиту паролем `sudo`, настроенную в `server-security.sh`. Если нужен запуск `docker` без `sudo` (учтите: группа `docker` даёт беспарольные права, эквивалентные `root` на хосте):

```bash
sudo usermod -aG docker [your_linux_username]
newgrp docker
```

### 2.5. Сборка и запуск

```bash
docker compose pull --ignore-buildable
docker compose build --pull
docker compose up -d
docker compose ps -a
```

Просмотр логов:

```bash
docker compose logs -f --tail=200 backend photo-worker
```

## 3. Справочник переменных окружения (`.env`)

### Домен, HTTPS, брендинг и язык

| Переменная | Описание |
| --- | --- |
| `SERVER_NAME`, `LE_EMAIL`, `FRONTEND_URL` | Домен галереи и почта для Let's Encrypt (`SERVER_NAME` и `LE_EMAIL` обязательны). Caddy сам выпускает и обновляет HTTPS-сертификат (порты `80/tcp`, `443/tcp` и `443/udp` для HTTP/3 должны быть открыты). |
| `HSTS_HEADER` | Опциональное значение `Strict-Transport-Security` (по умолчанию `max-age=31536000`; добавляйте `; includeSubDomains` только если все поддомены `SERVER_NAME` работают по HTTPS). |
| `TZ` | Часовой пояс контейнеров (идентификатор IANA, по умолчанию `UTC`). |
| `APP_NAME` | Название галереи, имя PWA-приложения на домашнем экране и заголовок Web Push (до 80 символов). Отдаётся динамически через `/manifest.webmanifest` и `/api/app-config` — после изменения `APP_NAME` или `APP_SHORT_NAME` в `.env` выполните `docker compose up -d backend photo-worker` (пересоздаёт контейнеры, чтобы и манифест/API, и заголовки Web Push подхватили новый `.env` без пересборки фронтенда; обычный `docker compose restart` не перечитывает `.env`). Fallback: `VITE_NAME`, затем `'Приватная галерея'` / `'Private Gallery'`. |
| `APP_SHORT_NAME` | Короткая подпись иконки на экране смартфона (до 32 символов). После изменения в `.env` примените через `docker compose up -d backend photo-worker`. Fallback: `APP_NAME` / `VITE_NAME` (до 16 символов), затем `'Галерея'` / `'Gallery'`. |
| `DEFAULT_LANGUAGE` | Начальный язык интерфейса и Web Push (`ru` или `en`, по умолчанию `ru`). Администратор может переключать язык галереи в 1 клик в карточке настроек на странице **Админка → Пользователи (`/admin`)** (`PUT /api/admin/settings`), значение сохраняется в PostgreSQL (`public.app_settings`). |
| `VITE_NAME`, `VITE_DOMAIN`, `VITE_PROTOCOL`, `VITE_MAX_UPLOAD_IMAGES` | Параметры сборки фронтенда (`VITE_NAME` полностью совместим со старыми конфигами и используется как fallback для `APP_NAME`; `VITE_MAX_UPLOAD_IMAGES` — резервный лимит на этапе сборки до ответа `/api/gallery/upload-config`, фактический приоритет: `MAX_UPLOAD_FILES` → `MAX_UPLOAD_IMAGES` → `VITE_MAX_UPLOAD_IMAGES`). |
| `VITE_S3_PUBLIC_ORIGIN` | Опциональный домен S3 на этапе сборки для привязки origin и preconnect после авторизации. |

### Сессии, rate limit и аудит

| Переменная | По умолчанию / примечание |
| --- | --- |
| `SESSION`, `SESSION_SECRET` | Имя cookie и длинный случайный HMAC-секрет (`>= 32` символов; в продакшене запуск отклоняет пустое значение или шаблонный плейсхолдер из `.env.example`). |
| `SESSION_BIND_IP` | `false` — привязка к IP отключена по умолчанию, иначе телефон разлогинивается при переключении Wi-Fi / мобильной сети. |
| `RATE_LIMIT_PER_MINUTE` | `600` — общий лимит запросов API с одного IP в минуту (для входа действует отдельный строгий лимит). |
| `SHARE_RATE_LIMIT_PER_MINUTE` | `120` — отдельный лимит запросов с IP для временных гостевых ссылок (`/api/share/*`). |
| `MOBILE_RATE_LIMIT_PER_MINUTE` | `60` — отдельный лимит запросов с IP для загрузок с iPhone / Apple Shortcuts (`/api/mobile/*`). |
| `AUDIT_LOG_RETENTION_DAYS` | `180` — срок хранения записей в админском «Журнале» (действия пользователей и попытки входа). |

### S3-совместимое хранилище и рекомендуемый CORS на бакете

| Переменная | Описание |
| --- | --- |
| `S3_BUCKET`, `S3_REGION`, `S3_ENDPOINT`, `S3_FORCE_PATH_STYLE` | Бакет, регион, endpoint и режим path-style (`true` для Yandex Cloud, MinIO и т. д.). |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Ключи доступа S3 с правами на чтение, запись и multipart-загрузку. |
| `S3_PUBLIC_ORIGIN` | **Настоятельно рекомендуется:** сужает Content-Security-Policy в Caddy (`img-src`, `media-src` и `connect-src` Service Worker) строго до вашего хранилища (без завершающего `/`). Для path-style укажите origin из `S3_ENDPOINT` (`https://storage.yandexcloud.net`), для virtual-hosted — `https://<bucket>.<endpoint host>`. **Если не задать, CSP в Caddy откатывается к wildcard `https:`.** |
| `S3_SIGNED_URL_WINDOW_SEC` | `3600` (1 ч, мин. `300`, макс. `172800` / 2 суток). Подписанные URL превью остаются неизменными в пределах окна для кэширования браузером и живут 2.5 окна. |
| `S3_RESPONSE_CACHE_CONTROL` | Опционально (например `private, max-age=86400`, либо `no-store` для строгого режима HTTP-кэша на общем ПК). Добавляет `response-cache-control` в подписанные ссылки, если это поддерживает ваш S3-провайдер (`/sw.js` уже запрашивает кэшируемые превью с `cache: 'no-store'`). |

**Рекомендуемое CORS-правило на S3-бакете (для офлайн-кэша PWA):**
Добавьте на S3-бакет минимальное read-only правило CORS, разрешающее `GET` и `HEAD` строго для вашего `FRONTEND_URL` (без wildcard `*`, без `PUT`/`DELETE` и без credentials). Это позволяет Service Worker проверять статус `200` / `image/*` и избегать браузерного раздувания квоты (~7 МБ на каждый opaque-файл):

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

### PostgreSQL, Redis и первый администратор

| Переменная | Описание |
| --- | --- |
| `PG_USER`, `PG_PASSWORD`, `PG_HOST`, `PG_PORT`, `PG_DATABASE` | Доступ к PostgreSQL (`PG_HOST=postgres` в Docker Compose; `PG_USER`, `PG_PASSWORD` и `PG_DATABASE` обязательны). |
| `PG_APP_USER`, `PG_APP_PASSWORD` | Опциональная роль БД без прав суперпользователя, создаваемая при первичной инициализации (`db/init/02-insert-initial-user.sh`). Оставьте пустыми для стандартной схемы с одной ролью. |
| `APP_INIT_USERNAME`, `APP_INIT_EMAIL`, `APP_INIT_ROLE`, `APP_INIT_TG_ID`, `APP_INIT_IS_ACTIVE` | Первый пользователь при инициализации пустой БД. В `APP_INIT_EMAIL` можно указать несколько адресов через запятую (`a@gmail.com,b@yandex.ru`) для входа через Google и Яндекс. |
| `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD` (или `REDIS_URL`) | Аутентифицированное подключение к Redis во внутренней сети `data-net` (`REDIS_PASSWORD` передаётся в контейнер `redis` через stdin `requirepass` и автоматически генерируется в `gallery-deploy.sh`). |
| `REDIS_CACHE_TTL_SEC`, `GALLERY_CACHE_REFRESH_MS` | TTL кэша (`86400` с) и фоновое обновление из S3 (`3600000` мс; при загрузке, сортировке и удалении кэш обновляется мгновенно). |
| `PREVIEWS_DEFAULT_LIMIT`, `PREVIEWS_MAX_LIMIT` | Лимит элементов по умолчанию (`5000`) и максимум (`0` = лимит по умолчанию) при запросе содержимого альбома. |

### OAuth и вход через Telegram

- **Google (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`):** в Google Cloud Console создайте OAuth-клиент типа **Web application**, укажите redirect URI `https://<домен>/api/google/callback`, в доступах оставьте только `openid` и `email`. Почта ищется в том же массиве `email` пользователя, что и для Яндекса.
- **Яндекс (`YANDEX_CLIENT_ID`, `YANDEX_CLIENT_SECRET`, `YANDEX_REDIRECT_URI`, `YANDEX_ALLOWED_DOMAINS`):** callback URI — `https://<домен>/api/yandex/callback`. Стандартные почтовые домены Яндекса (`yandex.ru`, `yandex.com`, `yandex.by`, `yandex.kz`, `yandex.ua`, `ya.ru`, `narod.ru`) разрешены автоматически. Для пользователей с корпоративными/семейными доменами Яндекс 360 («Почта для домена», включая IDN/Punycode вроде `.рф` / `xn--p1ai`) перечислите домены через запятую в `YANDEX_ALLOWED_DOMAINS` (например `YANDEX_ALLOWED_DOMAINS=family.example.org,xn--e1aon0cp.xn--p1ai`).
- **Вход через Telegram (`TG_BOT_TOKEN`):** используется для Telegram Login Widget. Домен сайта нужно указать боту в `@BotFather` командой `/setdomain`. Наличие одного только `TG_BOT_TOKEN` **не** включает рассылку оповещений в Telegram.
- **Опциональные админ-оповещения в Telegram (`TG_CHAT_ID`, `TG_NOTIFY_ENABLED`, `TG_LOG_INCLUDE_PII`):** строго opt-in (`TG_CHAT_ID` закомментирован в `.env.example`). Сообщения отправляются только если заданы `TG_BOT_TOKEN` и непустой `TG_CHAT_ID`, а `TG_NOTIFY_ENABLED` не установлен в `false`. По умолчанию (`TG_LOG_INCLUDE_PII=false`) в Telegram уходят **только** название события, имя/роль пользователя и время — без raw email, IP, URL и путей альбомов (полные записи аудита сохраняются в PostgreSQL для раздела **Админка → Журнал**). Включайте `TG_LOG_INCLUDE_PII=true` только если осознанно хотите видеть email/IP/URL/дополнительные детали в своём приватном чате.

### Состав данных в журналах и оповещениях

| Канал | Какие поля сохраняются / отправляются | Доступ | Срок хранения |
| --- | --- | --- | --- |
| `stdout` контейнеров (`docker compose logs`) | Время, IP, HTTP-метод и очищенный URL, тип устройства, email, тип входа, действие, отредактированные extra (в штатных логах `photo-worker` пути S3 и имена файлов не выводятся) | Администратор сервера | Ротация Docker `json-file` (`3 × 10 МБ` на контейнер) |
| PostgreSQL `public.audit_log` (**Админка → Журнал**) | Время, категория, исход (`ok`/`fail`/`null`), действие, очищенные детали, структурированное `meta`, `user_id`, email, IP, описание устройства, HTTP-метод и очищенный путь | Только роль `admin` | `AUDIT_LOG_RETENTION_DAYS` (по умолчанию `180` дней, ежедневная очистка в `photo-worker`) |
| Чат Telegram (opt-in через `TG_CHAT_ID`) | По умолчанию (`TG_LOG_INCLUDE_PII=false`): только событие, имя/роль и время. При `TG_LOG_INCLUDE_PII=true`: добавляются email, IP, устройство, способ входа, не-auth URL и усечённые extra | Участники чата `TG_CHAT_ID` | Управляется историей чата Telegram |

### Web Push уведомления (VAPID)

- `WEB_PUSH_ENABLED` (`true` по умолчанию) — задайте `false`, чтобы полностью отключить Web Push.
- `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` — опционально. Если оставить пустыми, backend сам сгенерирует пару ключей VAPID при первом запуске и сохранит её в PostgreSQL (`public.app_settings`).
- `VAPID_ENCRYPTION_KEY` — опциональный выделенный 64-символьный hex-ключ (автоматически генерируется в `gallery-deploy.sh`) для шифрования автосгенерированного `vapid_private_key` в `public.app_settings` (AES-256-GCM), чтобы `photo-worker` расшифровывал ключи без доступа к `SESSION_SECRET`.
- `VAPID_SUBJECT` — контактный URI (по умолчанию `mailto:noreply@<SERVER_NAME>`).
- `PUSH_ALLOWED_HOSTS` — опциональный список дополнительных хостов или суффиксов Web Push провайдеров через запятую (например `.push.custom.org`) для SSRF allowlist.

### Загрузки, перекодирование видео и ретеншн

| Группа | Основные переменные (значения по умолчанию) |
| --- | --- |
| Лимиты загрузок | `MAX_UPLOAD_MB=100` (хватает для RAW 25–80 МБ), `MAX_VIDEO_UPLOAD_MB=5120` (5 ГБ; расширяется до `10240+` для видео 10+ ГБ), приоритет лимита файлов за раз: `MAX_UPLOAD_FILES` → `MAX_UPLOAD_IMAGES=15` (актуальное серверное значение из `GET /api/gallery/upload-config`) → `VITE_MAX_UPLOAD_IMAGES=15` (резервное значение фронтенда на этапе сборки), `CADDY_MAX_UPLOAD_BODY_SIZE=650MB` (учтите: ограничивает суммарный размер одного batch-запроса ниже `MAX_UPLOAD_IMAGES × MAX_UPLOAD_MB` — увеличьте при одновременной отправке 7+ тяжёлых RAW), `CADDY_MAX_CHUNK_BODY_SIZE=115MB`, `UPLOAD_REQUEST_TIMEOUT_MS=1800000` |
| Чанковый S3 Multipart | `VIDEO_CHUNK_THRESHOLD_MB=64`, `VIDEO_UPLOAD_CHUNK_MB=16`, `VIDEO_UPLOAD_LARGE_CHUNK_MB=32`, `UPLOAD_RATE_LIMIT_PER_10M=30`, `UPLOAD_PART_RATE_LIMIT_PER_MIN=600`, `MAX_CONCURRENT_VIDEO_UPLOADS=2`, `MULTIPART_SWEEP_INTERVAL_MS=3600000` |
| Кодирование и Fast-Path | `MAX_VIDEO_DURATION_SEC=3600`, `MAX_VIDEO_DIMENSION=4096`, `VIDEO_FASTPATH_ENABLED=true`, `VIDEO_FASTPATH_MAX_BITRATE_MBPS=8`, `VIDEO_FFMPEG_THREADS=1`, `VIDEO_FFMPEG_PRESET=veryfast`, `VIDEO_FFMPEG_CRF_1080=23`, `VIDEO_TRANSCODE_TIMEOUT_MS=1800000`, `MIN_TMP_FREE_MB=1024` — создаёт единый веб-вариант `1080p` MP4 в `video_1080/` (без апскейла меньших исходников; существующие старые файлы в `video_1440/` и `video_720/` по-прежнему поддерживаются для воспроизведения, сортировки и мягкого удаления) |
| Воркер и корзина | `PHOTO_WORKER_RETRY_MS=3000`, `JOB_LOCK_TIMEOUT_MS=1800000`, `JOB_VIDEO_AGE_BOOST_SEC=600`, `GALLERY_SOFT_DELETE_RETENTION_DAYS=30`, `GALLERY_SOFT_DELETE_SWEEP_INTERVAL_MS=3600000`, `GALLERY_SOFT_DELETE_DELETE_CONCURRENCY=8`, `STRIP_GPS_ON_UPLOAD=false` |

## 4. Лимиты ресурсов и пресеты масштабирования

Логи всех контейнеров ротируются автоматически (до 3 файлов по 10 МБ на контейнер), у каждого сервиса заданы потолки памяти и настраиваемый `pids_limit` (`CONTAINER_PIDS_LIMIT=256` для `caddy`, `postgres`, `backend`, `photo-worker` и `REDIS_PIDS_LIMIT=64` для `redis`), у Caddy задан `GOMEMLIMIT` (`CADDY_GOMEMLIMIT=72MiB`), куча Node.js V8 ограничена (`BACKEND_NODE_MAX_OLD_SPACE_MB=256`, `PHOTO_WORKER_NODE_MAX_OLD_SPACE_MB=256`), чтобы нативные буферы `ffmpeg`/`sharp` не вызывали OOM, а у `photo-worker` — лимит CPU и пониженный приоритет (`cpu_shares: 256`).

### Минимальный VPS (по умолчанию — 1 vCPU / 2 GB RAM)

Значения по умолчанию рассчитаны на стабильную работу на минимальном **VPS 1 vCPU / 2 GB RAM** (суммарный потолок контейнеров ~1.94 ГБ; рекомендуется минимум **2 ГБ swap** — `scripts/server-security.sh` настраивает его автоматически):

- `CADDY_MEM_LIMIT=96m`, `REDIS_MEM_LIMIT=96m` (`REDIS_MAXMEMORY=64mb`)
- `POSTGRES_MEM_LIMIT=384m`, `POSTGRES_SHM_SIZE=128m` (`POSTGRES_SHARED_BUFFERS=96MB`, `POSTGRES_WORK_MEM=4MB`, `POSTGRES_MAX_CONNECTIONS=40`)
- `BACKEND_MEM_LIMIT=384m`
- `PHOTO_WORKER_MEM_LIMIT=1024m`, `PHOTO_WORKER_CPUS=1.0`, `PHOTO_WORKER_CPU_SHARES=256`, `VIDEO_FFMPEG_THREADS=1`

### Многоядерный сервер (пример — 4 vCPU / 8 GB RAM)

На более мощном сервере (2–4+ vCPU / 4–8 GB RAM) всё масштабируется через `.env` без правки кода:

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

Примените настройки командой `docker compose up -d`.

## 5. Резервное копирование и восстановление

### Границы бэкапа и отдельное копирование S3

- **Что входит в SQL-дамп:** состояние PostgreSQL (`users`, `cards`, `media_metadata`, `app_settings`, `audit_log`, `share_links`, `upload_sessions`, `upload_tokens`, `push_subscriptions`, `push_notifications_queue`, `user_album_views`). Эфемерные строки `public.session` и `public.jobs` намеренно исключены, чтобы при восстановлении не воспроизводились устаревшие мутации и истёкшие сессии.
- **Объекты S3 НЕ входят в SQL-дамп:** оригиналы фото/видео, превью и экранные версии хранятся в S3-бакете и требуют отдельного резервного копирования (версионирование бакета, репликация или периодический `rclone` / `aws s3 sync` во второе хранилище).
- **Момент снятия согласованного снимка:** оптимально снимать дамп, когда нет активных загрузок, перекодирования видео и перестановок альбомов. Перед дампом `gallery-deploy.sh backup` проверяет `SELECT count(*) FROM public.jobs` и выводит предупреждение при наличии активных задач — если позже восстанавливать такой снимок, выполните **Админка → Синхронизация с S3 (Reconcile)** для сверки метаданных с актуальными объектами бакета.

### Автоматический бэкап и восстановление (рекомендуется)

Команда `gallery-deploy.sh backup` сериализует параллельные запуски через `flock` (`${BACKUP_DIR}/.backup.lock`), пишет дамп во временный скрытый файл вне маски `gallery-*.sql.gz`, проверяет архив через `gzip -t`, атомарно публикует через `mv -n` (права `600`, без перезаписи при совпадении секунды) и ротирует старые копии (хранит последние `BACKUP_KEEP=14`):

```bash
bash ~/private-gallery/scripts/gallery-deploy.sh backup
```

> **Безопасность:** исходные `.sql.gz` дампы не зашифрованы и содержат email пользователей, журнал аудита и `public.app_settings` (включая VAPID-ключи). Перед копированием с сервера зашифруйте архив:
>
> ```bash
> gpg --symmetric --cipher-algo AES256 ~/backups/gallery-YYYY-MM-DD_HHMMSS.sql.gz
> ```

Для безопасного восстановления используйте `gallery-deploy.sh restore`: скрипт заранее разрешает путь к архиву, импортирует дамп в чистую промежуточную БД (`${PG_DATABASE}_restore_tmp`), проверяет успешное завершение и `gunzip`, и `psql -v ON_ERROR_STOP=1`, применяет права/владение `PG_APP_USER` (если настроено), проверяет наличие `public.users` и `public.cards`, останавливает `backend` и `photo-worker`, атомарно меняет `${PG_DATABASE}` ↔ `${PG_DATABASE}_restore_tmp` (сохраняя `${PG_DATABASE}_prev_bak` и откатываясь при ошибке переключения, не запуская приложение на повреждённой БД), запускает стек и удаляет `${PG_DATABASE}_prev_bak` только после успешного переключения и старта:

```bash
bash ~/private-gallery/scripts/gallery-deploy.sh restore ~/backups/gallery-YYYY-MM-DD_HHMMSS.sql.gz
```

### Ручное восстановление

> **Примечание:** предпочтительно использовать `gallery-deploy.sh restore` выше — он выполняет изолированный импорт в staging-БД с откатом и автоматически применяет права `PG_APP_USER` до запуска `backend` и `photo-worker`. Если необходимо ручное восстановление, обязательно включайте `pipefail` и связывайте шаги через `&&`, чтобы `docker compose up -d` **никогда** не выполнялся при ошибке `gunzip` или `psql`:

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

## 6. Обновление и миграция

### Ручное обновление

```bash
git pull --ff-only
docker compose pull --ignore-buildable
docker compose build --pull
docker compose up -d --remove-orphans
docker image prune -f
docker builder prune -f
```

> **Обновление со старой версии с root-Caddy:** если существующие тома `caddy-data` / `caddy-config` ранее принадлежали `root`, выполните разовую смену владельца перед `docker compose up -d` (`gallery-deploy.sh update` делает это автоматически):
>
> ```bash
> docker compose run --rm --no-deps --user 0 --cap-add CHOWN --cap-add DAC_OVERRIDE --entrypoint sh caddy -c 'chown -R 1000:1000 /data /config'
> ```

Команды prune удаляют старые образы и кэш сборки, иначе каждая пересборка оставляет на диске сотни мегабайт. (Либо используйте `bash ~/private-gallery/scripts/gallery-deploy.sh update`.)

### Переход с версии на Traefik + nginx + RabbitMQ

> **Важно:** обновляйтесь, когда нет загрузок в обработке — задачи из старой очереди RabbitMQ не переносятся в очередь PostgreSQL. Старые контейнеры удаляются флагом `--remove-orphans`, а Caddy при первом запуске сам выпустит новый сертификат Let's Encrypt:

```bash
docker compose pull --ignore-buildable
docker compose up -d --build --remove-orphans
docker volume rm private-gallery_rabbitmqdata private-gallery_traefik-letsencrypt
```

## 7. Очистка GPS-координат (новые и существующие файлы)

Координаты съёмки (GPS) можно удалить из оригиналов без потери качества:

- **Новые фото и видео (`STRIP_GPS_ON_UPLOAD=true`):**
  - **Фото** (JPEG, PNG, TIFF, WebP, HEIC/HEIF и камерные RAW, включая CR3): блоки GPS (EXIF/XMP/IPTC) затираются на месте с fail-closed проверкой при сохранении изображения, поворота, даты съёмки, модели камеры и остальных метаданных.
  - **Видео:** выполняется беспотерьный ремукс с удалением гео-тегов контейнера/потоков и треков телеметрии (с fail-closed проверкой через `ffprobe` и сохранением поворота). Из веб-версий `1080p` MP4 в `video_1080/` и обложек метаданные удаляются всегда.
- **Уже загруженные фото (только `original_photo/`):** сначала проверка (dry run), затем очистка:

```bash
docker compose run --rm photo-worker node scripts/stripLocation.js
docker compose run --rm photo-worker node scripts/stripLocation.js --apply
```
