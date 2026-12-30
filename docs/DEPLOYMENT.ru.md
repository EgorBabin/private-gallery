# Установка и настройка

[← Назад к README](../README.ru.md) · [English version](DEPLOYMENT.md) · [Архитектура и безопасность](ARCHITECTURE.ru.md)

В этом руководстве собраны автоматический и ручной деплой на Ubuntu/Debian, полный справочник переменных `.env` (включая прокси тайлов карты `MAP_*`, лимиты гостевых Drop-ссылок и `STRIP_GPS_DERIVED`), настройка S3 CORS, пресеты масштабирования под разное железо, бэкапы и восстановление, обновление работающего сервера без сброса БД, миграция с Traefik → Caddy, двухпереключательная политика GPS и мобильная загрузка (Android WebAPK, Firefox HTTP Shortcuts и iPhone «Команды»).

## 1. Автоматический деплой (Ubuntu / Debian)

В папке [`scripts/`](../scripts/) лежат два автономных Bash-скрипта для любого чистого VPS на **Ubuntu (22.04 / 24.04 / 26.04)** или **Debian (11 / 12 / 13)**:

- [`scripts/server-security.sh`](../scripts/server-security.sh) — универсальная базовая защита нового VPS: обновление системы, создание `sudo`-пользователя с автогенерацией сильного пароля, проверка SSH-ключа (с очисткой cloud-init ограничений `command=...` до отключения `root`/паролей), автоопределение портов SSH в UFW (`80/tcp`, `443/tcp`, `443/udp`) и Fail2ban (`banaction = ufw`), автообновления безопасности с очисткой старых ядер, настройка swap (`umask 077` + fallback для Btrfs/XFS), лимит `journald` и итоговые самопроверки.
- [`scripts/gallery-deploy.sh`](../scripts/gallery-deploy.sh) — управление Private Gallery (`install`, `update`, `backup`, `restore`, `backup-s3`, `restore-s3`, `status`): ставит Docker, клонирует репозиторий, готовит `.env` (права `600`, автогенерация `SESSION_SECRET`, `PG_PASSWORD`, `REDIS_PASSWORD`, `VAPID_ENCRYPTION_KEY` и `DB_BACKUP_ENCRYPTION_KEY`, затем открывает редактор для домена/S3/OAuth), проверяет DNS, запускает Docker Compose и проверяет healthchecks контейнеров и логи Caddy.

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
bash ~/private-gallery/scripts/gallery-deploy.sh                        # интерактивное меню
bash ~/private-gallery/scripts/gallery-deploy.sh update                 # бэкап БД (опц.), git pull, pull/build, up -d, prune
bash ~/private-gallery/scripts/gallery-deploy.sh backup                 # локальный дамп PostgreSQL в ~/backups/ с проверкой и ротацией
bash ~/private-gallery/scripts/gallery-deploy.sh restore [файл]         # восстановление PostgreSQL из локального бэкапа
bash ~/private-gallery/scripts/gallery-deploy.sh backup-s3              # немедленный зашифрованный бэкап PostgreSQL в S3 (_backups/db/)
bash ~/private-gallery/scripts/gallery-deploy.sh restore-s3 [имя_файла] # скачивание/расшифровка из S3 и атомарный swap через staging-БД
bash ~/private-gallery/scripts/gallery-deploy.sh status                 # контейнеры, healthchecks, логи Caddy, права .env, диск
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

Создайте `.env` со строгими правами `600` и сгенерируйте длинные случайные секреты для `SESSION_SECRET`, `PG_PASSWORD`, `REDIS_PASSWORD`, `VAPID_ENCRYPTION_KEY` и `DB_BACKUP_ENCRYPTION_KEY`:

```bash
install -m 600 .env.example .env

# Сгенерируйте 5 случайных 64-символьных hex-ключей (вставьте каждый в .env)
openssl rand -hex 32   # SESSION_SECRET
openssl rand -hex 32   # PG_PASSWORD
openssl rand -hex 32   # REDIS_PASSWORD
openssl rand -hex 32   # VAPID_ENCRYPTION_KEY
openssl rand -hex 32   # DB_BACKUP_ENCRYPTION_KEY (сохраните копию вне сервера для восстановления из S3!)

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

| Переменная                                                            | Описание                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SERVER_NAME`, `LE_EMAIL`, `FRONTEND_URL`                             | Домен галереи и почта для Let's Encrypt (`SERVER_NAME` и `LE_EMAIL` обязательны). Caddy сам выпускает и обновляет HTTPS-сертификат (порты `80/tcp`, `443/tcp` и `443/udp` для HTTP/3 должны быть открыты).                                                                                                                                                                                                                                                                                                                                       |
| `HSTS_HEADER`                                                         | Опциональное значение `Strict-Transport-Security` (по умолчанию `max-age=31536000`; добавляйте `; includeSubDomains` только если все поддомены `SERVER_NAME` работают по HTTPS).                                                                                                                                                                                                                                                                                                                                                                 |
| `TZ`                                                                  | Часовой пояс контейнеров (идентификатор IANA, по умолчанию `UTC`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `APP_NAME`                                                            | Название галереи, имя PWA-приложения на домашнем экране и заголовок Web Push (до 80 символов). Отдаётся динамически через `/manifest.webmanifest` и `/api/app-config` — после изменения `APP_NAME` или `APP_SHORT_NAME` в `.env` выполните `docker compose up -d backend photo-worker` (пересоздаёт контейнеры, чтобы и манифест/API, и заголовки Web Push подхватили новый `.env` без пересборки фронтенда; обычный `docker compose restart` не перечитывает `.env`). Fallback: `VITE_NAME`, затем `'Приватная галерея'` / `'Private Gallery'`. |
| `APP_SHORT_NAME`                                                      | Короткая подпись иконки на экране смартфона (до 32 символов). После изменения в `.env` примените через `docker compose up -d backend photo-worker`. Fallback: `APP_NAME` / `VITE_NAME` (до 16 символов), затем `'Галерея'` / `'Gallery'`.                                                                                                                                                                                                                                                                                                        |
| `DEFAULT_LANGUAGE`                                                    | Начальный язык интерфейса и Web Push (`ru` или `en`, по умолчанию `ru`). Администратор может переключать язык галереи (а также двухпереключательную политику GPS: `stripGpsOriginals` и `stripGpsDerived`) в карточке настроек на странице **Админка → Пользователи (`/admin`)** (`PUT /api/admin/settings`), значения сохраняются в PostgreSQL (`public.app_settings`).                                                                                                                                                                         |
| `VITE_NAME`, `VITE_DOMAIN`, `VITE_PROTOCOL`, `VITE_MAX_UPLOAD_IMAGES` | Параметры сборки фронтенда (`VITE_NAME` полностью совместим со старыми конфигами и используется как fallback для `APP_NAME`; `VITE_MAX_UPLOAD_IMAGES` — резервный лимит на этапе сборки до ответа `/api/gallery/upload-config`, фактический приоритет: `MAX_UPLOAD_FILES` → `MAX_UPLOAD_IMAGES` → `VITE_MAX_UPLOAD_IMAGES`).                                                                                                                                                                                                                     |
| `VITE_S3_PUBLIC_ORIGIN`                                               | Опциональный домен S3 на этапе сборки для привязки origin и preconnect после авторизации.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

### Сессии, rate limit и аудит

| Переменная                     | По умолчанию / примечание                                                                                                                                 |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SESSION`, `SESSION_SECRET`    | Имя cookie и длинный случайный HMAC-секрет (`>= 32` символов; в продакшене запуск отклоняет пустое значение или шаблонный плейсхолдер из `.env.example`). |
| `SESSION_BIND_IP`              | `false` — привязка к IP отключена по умолчанию, иначе телефон разлогинивается при переключении Wi-Fi / мобильной сети.                                    |
| `RATE_LIMIT_PER_MINUTE`        | `600` — общий лимит запросов API с одного IP в минуту (для входа действует отдельный строгий лимит).                                                      |
| `SHARE_RATE_LIMIT_PER_MINUTE`  | `120` — отдельный лимит запросов с IP для временных гостевых ссылок на просмотр (`/api/share/*`).                                                         |
| `DROP_RATE_LIMIT_PER_MINUTE`   | `30` — отдельный лимит запросов с IP для анонимных write-only гостевых Drop-ссылок загрузки фото (`/api/drop/*`).                                         |
| `MOBILE_RATE_LIMIT_PER_MINUTE` | `60` — отдельный лимит запросов с IP для персональных токенов загрузки (`/api/mobile/*`: iPhone Apple Shortcuts и Android Firefox HTTP Shortcuts).        |
| `AUDIT_LOG_RETENTION_DAYS`     | `180` — срок хранения записей в админском «Журнале» (действия пользователей и попытки входа).                                                             |

### S3-совместимое хранилище и рекомендуемый CORS на бакете

| Переменная                                                     | Описание                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `S3_BUCKET`, `S3_REGION`, `S3_ENDPOINT`, `S3_FORCE_PATH_STYLE` | Бакет, регион, endpoint и режим path-style (`true` для Yandex Cloud, MinIO и т. д.).                                                                                                                                                                                                                                                                                                             |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`                     | Ключи доступа S3 с правами на чтение, запись и multipart-загрузку.                                                                                                                                                                                                                                                                                                                               |
| `S3_PUBLIC_ORIGIN`                                             | **Настоятельно рекомендуется:** сужает Content-Security-Policy в Caddy (`img-src`, `media-src` и `connect-src` Service Worker) строго до вашего хранилища (без завершающего `/`). Для path-style укажите origin из `S3_ENDPOINT` (`https://storage.yandexcloud.net`), для virtual-hosted — `https://<bucket>.<endpoint host>`. **Если не задать, CSP в Caddy откатывается к wildcard `https:`.** |
| `S3_SIGNED_URL_WINDOW_SEC`                                     | `3600` (1 ч, мин. `300`, макс. `172800` / 2 суток). Подписанные URL превью остаются неизменными в пределах окна для кэширования браузером и живут 2.5 окна.                                                                                                                                                                                                                                      |
| `S3_RESPONSE_CACHE_CONTROL`                                    | Опционально (например `private, max-age=86400`, либо `no-store` для строгого режима HTTP-кэша на общем ПК). Добавляет `response-cache-control` в подписанные ссылки, если это поддерживает ваш S3-провайдер (`/sw.js` уже запрашивает кэшируемые превью с `cache: 'no-store'`).                                                                                                                  |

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

| Переменная                                                                                     | Описание                                                                                                                                                                                              |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PG_USER`, `PG_PASSWORD`, `PG_HOST`, `PG_PORT`, `PG_DATABASE`                                  | Доступ к PostgreSQL (`PG_HOST=postgres` в Docker Compose; `PG_USER`, `PG_PASSWORD` и `PG_DATABASE` обязательны).                                                                                      |
| `PG_APP_USER`, `PG_APP_PASSWORD`                                                               | Опциональная роль БД без прав суперпользователя, создаваемая при первичной инициализации (`db/init/02-insert-initial-user.sh`). Оставьте пустыми для стандартной схемы с одной ролью.                 |
| `APP_INIT_USERNAME`, `APP_INIT_EMAIL`, `APP_INIT_ROLE`, `APP_INIT_TG_ID`, `APP_INIT_IS_ACTIVE` | Первый пользователь при инициализации пустой БД. В `APP_INIT_EMAIL` можно указать несколько адресов через запятую (`a@gmail.com,b@yandex.ru`) для входа через Google и Яндекс.                        |
| `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD` (или `REDIS_URL`)                                 | Аутентифицированное подключение к Redis во внутренней сети `data-net` (`REDIS_PASSWORD` передаётся в контейнер `redis` через stdin `requirepass` и автоматически генерируется в `gallery-deploy.sh`). |
| `REDIS_CACHE_TTL_SEC`, `GALLERY_CACHE_REFRESH_MS`                                              | TTL кэша (`86400` с) и фоновое обновление из S3 (`3600000` мс; при загрузке, сортировке и удалении кэш обновляется мгновенно).                                                                        |
| `PREVIEWS_DEFAULT_LIMIT`, `PREVIEWS_MAX_LIMIT`                                                 | Лимит элементов по умолчанию (`5000`) и максимум (`0` = лимит по умолчанию) при запросе содержимого альбома.                                                                                          |

### Автоматические бэкапы PostgreSQL в S3

| Переменная                    | По умолчанию / примечание                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DB_BACKUP_S3_ENABLED`        | `true` — включает периодические дампы PostgreSQL в S3 внутри `photo-worker`. Даже при `false` администратор может запускать бэкап вручную в разделе **Админка → Контроль (`/admin/control`)** или командой `gallery-deploy.sh backup-s3`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `DB_BACKUP_S3_PREFIX`         | `_backups/db` — отдельный префикс S3, строго изолированный от медиафайлов. Зарезервированные корни медиа (`preview`, `original_photo`, `original_video`, `processing`, `screen-*`, `video_*`) отклоняются fail-closed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `DB_BACKUP_INTERVAL_HOURS`    | `24` (диапазон `1..720`) — интервал между плановыми бэкапами БД в часах.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `DB_BACKUP_RETENTION_COUNT`   | `14` (диапазон `1..365`) — сколько последних бэкапов хранить в `DB_BACKUP_S3_PREFIX`; более старые дампы удаляются автоматически после успешной загрузки.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `DB_BACKUP_ENCRYPTION_KEY`    | Отдельный ключ шифрования AES-256-GCM (64-символьный hex из `openssl rand -hex 32` или парольная фраза `>= 8` символов; автогенерируется в `gallery-deploy.sh`). **Обязателен в режиме fail-closed:** при пустом ключе S3-бэкапы не выполняются, пока не задан `DB_BACKUP_ENCRYPTION_KEY` или явный `DB_BACKUP_ALLOW_UNENCRYPTED=true`. **Принцип минимальных привилегий (только воркер):** в `docker-compose.yaml` ключ передаётся **исключительно** в `photo-worker` и принудительно очищается в `backend` (`DB_BACKUP_ENCRYPTION_KEY=`, веб-сервер видит только булевый признак `DB_BACKUP_ENCRYPTION_CONFIGURED`). **Никогда не используйте повторно `SESSION_SECRET`** и обязательно храните копию ключа вне сервера для расшифровки `.sql.gz.enc` при аварийном восстановлении. |
| `DB_BACKUP_ALLOW_UNENCRYPTED` | `false` — защита fail-closed, не допускающая загрузку незашифрованных дампов `.sql.gz` в S3 при пустом `DB_BACKUP_ENCRYPTION_KEY`. Указывайте `true` **только** если осознанно разрешаете незашифрованные дампы в S3.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

### OAuth и вход через Telegram

- **Google (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`):** в Google Cloud Console создайте OAuth-клиент типа **Web application**, укажите redirect URI `https://<домен>/api/google/callback`, в доступах оставьте только `openid` и `email`. Почта ищется в том же массиве `email` пользователя, что и для Яндекса.
- **Яндекс (`YANDEX_CLIENT_ID`, `YANDEX_CLIENT_SECRET`, `YANDEX_REDIRECT_URI`, `YANDEX_ALLOWED_DOMAINS`):** callback URI — `https://<домен>/api/yandex/callback`. Стандартные почтовые домены Яндекса (`yandex.ru`, `yandex.com`, `yandex.by`, `yandex.kz`, `yandex.ua`, `ya.ru`, `narod.ru`) разрешены автоматически. Для пользователей с корпоративными/семейными доменами Яндекс 360 («Почта для домена», включая IDN/Punycode вроде `.рф` / `xn--p1ai`) перечислите домены через запятую в `YANDEX_ALLOWED_DOMAINS` (например `YANDEX_ALLOWED_DOMAINS=family.example.org,xn--e1aon0cp.xn--p1ai`).
- **Вход через Telegram (`TG_BOT_TOKEN`):** используется для Telegram Login Widget. Домен сайта нужно указать боту в `@BotFather` командой `/setdomain`. Наличие одного только `TG_BOT_TOKEN` **не** включает рассылку оповещений в Telegram.
- **Опциональные админ-оповещения в Telegram (`TG_CHAT_ID`, `TG_NOTIFY_ENABLED`, `TG_LOG_INCLUDE_PII`):** строго opt-in (`TG_CHAT_ID` закомментирован в `.env.example`). Сообщения отправляются только если заданы `TG_BOT_TOKEN` и непустой `TG_CHAT_ID`, а `TG_NOTIFY_ENABLED` не установлен в `false`. По умолчанию (`TG_LOG_INCLUDE_PII=false`) в Telegram уходят **только** название события, имя/роль пользователя и время — без raw email, IP, URL и путей альбомов (полные записи аудита сохраняются в PostgreSQL для раздела **Админка → Журнал**). Включайте `TG_LOG_INCLUDE_PII=true` только если осознанно хотите видеть email/IP/URL/дополнительные детали в своём приватном чате.

### Состав данных в журналах и оповещениях

| Канал                                                | Какие поля сохраняются / отправляются                                                                                                                                                      | Доступ                      | Срок хранения                                                                             |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------- | ----------------------------------------------------------------------------------------- |
| `stdout` контейнеров (`docker compose logs`)         | Время, IP, HTTP-метод и очищенный URL, тип устройства, email, тип входа, действие, отредактированные extra (в штатных логах `photo-worker` пути S3 и имена файлов не выводятся)            | Администратор сервера       | Ротация Docker `json-file` (`3 × 10 МБ` на контейнер)                                     |
| PostgreSQL `public.audit_log` (**Админка → Журнал**) | Время, категория, исход (`ok`/`fail`/`null`), действие, очищенные детали, структурированное `meta`, `user_id`, email, IP, описание устройства, HTTP-метод и очищенный путь                 | Только роль `admin`         | `AUDIT_LOG_RETENTION_DAYS` (по умолчанию `180` дней, ежедневная очистка в `photo-worker`) |
| Чат Telegram (opt-in через `TG_CHAT_ID`)             | По умолчанию (`TG_LOG_INCLUDE_PII=false`): только событие, имя/роль и время. При `TG_LOG_INCLUDE_PII=true`: добавляются email, IP, устройство, способ входа, не-auth URL и усечённые extra | Участники чата `TG_CHAT_ID` | Управляется историей чата Telegram                                                        |

### Web Push уведомления (VAPID)

- `WEB_PUSH_ENABLED` (`true` по умолчанию) — задайте `false`, чтобы полностью отключить Web Push.
- `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` — опционально. Если оставить пустыми, backend сам сгенерирует пару ключей VAPID при первом запуске и сохранит её в PostgreSQL (`public.app_settings`).
- `VAPID_ENCRYPTION_KEY` — опциональный выделенный 64-символьный hex-ключ (автоматически генерируется в `gallery-deploy.sh`) для шифрования автосгенерированного `vapid_private_key` в `public.app_settings` (AES-256-GCM), чтобы `photo-worker` расшифровывал ключи без доступа к `SESSION_SECRET`.
- `VAPID_SUBJECT` — контактный URI (по умолчанию `mailto:noreply@<SERVER_NAME>`).
- `PUSH_ALLOWED_HOSTS` — опциональный список дополнительных хостов или суффиксов Web Push провайдеров через запятую (например `.push.custom.org`) для SSRF allowlist.

### Карта воспоминаний и прокси тайлов улиц

Режим **«Силуэт»** полностью локальный (встроенные SVG-материки, работает офлайн без единого внешнего запроса). Опциональный режим **«Улицы»** проксирует растровые тайлы через `backend` (`GET /api/gallery/map-tiles/:z/:x/:y`), поэтому браузер никогда не передаёт IP-адрес сторонним картографическим сервисам, а Content-Security-Policy в Caddy остаётся закрытым без внешних доменов карт. После изменения любых переменных `MAP_*` в `.env` пересоздайте контейнер `backend`: `docker compose up -d backend`.

| Переменная                   | По умолчанию / примечание                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MAP_STREETS_ENABLED`        | `true` — включает опциональный прокси уличных тайлов (`true` \| `false`). При `false` (или если `MAP_TILE_URL` не прошёл SSRF-валидацию) эндпоинт тайлов возвращает `404`, и карта работает только в офлайн-режиме «Силуэт».                                                                                                                                               |
| `MAP_TILE_URL`               | `https://tile.openstreetmap.org/{z}/{x}/{y}.png` — HTTPS-шаблон URL растровых тайлов с плейсхолдерами `{z}`, `{x}`, `{y}` (и опциональным `{s}` для поддоменов `a`/`b`/`c`). Проверяется fail-closed: только публичный FQDN, строго `https://` на порту `443`, без учётных данных, без `{z}`/`{x}`/`{y}` в хосте/authority и с DNS-pinning против приватных/внутренних IP. |
| `MAP_TILE_INVERT`            | `true` — применяет инверсию и тёмную стилизацию к светлым тайлам (например OpenStreetMap) в тон тёмной темы галереи. Задайте `false`, если используете изначально тёмный стиль тайлов.                                                                                                                                                                                     |
| `MAP_TILE_ATTRIBUTION`       | `© OpenStreetMap contributors` — подпись атрибуции, отображаемая при активном слое «Улицы» (очищается, до 160 символов). Обновите её при смене провайдера в `MAP_TILE_URL`.                                                                                                                                                                                               |
| `MAP_TILE_USER_AGENT`        | Опциональный `User-Agent` для исходящих запросов `backend` к серверу тайлов (до 200 символов). По умолчанию формируется как `PrivateGallery/2.0 (+<origin из FRONTEND_URL>)` в соответствии с правилами использования тайлов OpenStreetMap.                                                                                                                                |
| `MAP_EXTERNAL_LINK_TEMPLATE` | `https://www.openstreetmap.org/?mlat={lat}&mlon={lon}#map=15/{lat}/{lon}` — HTTPS-шаблон с `{lat}` и `{lon}` для кнопки **«Открыть на внешней карте»** внутри лайтбокса (`... → Показать на карте`). Оставьте пустым (`MAP_EXTERNAL_LINK_TEMPLATE=`), чтобы полностью скрыть внешнюю ссылку и оставаться только внутри приложения.                                         |

### Загрузки, перекодирование видео и ретеншн

| Группа                                | Основные переменные (значения по умолчанию)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Лимиты загрузок                       | `MAX_UPLOAD_MB=100` (хватает для RAW 25–80 МБ), `MAX_VIDEO_UPLOAD_MB=5120` (5 ГБ; расширяется до `10240+` для видео 10+ ГБ), приоритет лимита файлов на один HTTP-запрос: `MAX_UPLOAD_FILES` → `MAX_UPLOAD_IMAGES=15` (актуальное серверное значение из `GET /api/gallery/upload-config`; в интерфейсе загрузки действует мягкая подсказка отбора свыше 15 фото с разблокировкой очереди до `150` файлов и автоматической отправкой безопасными пачками по 15 штук) → `VITE_MAX_UPLOAD_IMAGES=15` (резервное значение фронтенда на этапе сборки), `CADDY_MAX_UPLOAD_BODY_SIZE=650MB` (ограничивает суммарный размер одного batch-запроса ниже `MAX_UPLOAD_IMAGES × MAX_UPLOAD_MB` — увеличьте при одновременной отправке 7+ тяжёлых RAW), `CADDY_MAX_CHUNK_BODY_SIZE=115MB`, `CADDY_MAX_DROP_UPLOAD_BODY_SIZE=150MB` (потолок тела запроса в Caddy для анонимной загрузки фото по Drop-ссылке `/api/drop/:token/upload`; прочие запросы `/api/drop/*` ограничены `1MB`), `UPLOAD_REQUEST_TIMEOUT_MS=1800000` |
| Гостевые Drop-ссылки (`/drop/:token`) | В `.env` задаются `DROP_RATE_LIMIT_PER_MINUTE=30`, `CADDY_MAX_DROP_UPLOAD_BODY_SIZE=150MB` и `MAX_UPLOAD_MB=100` на фото; индивидуальные параметры задаются при создании ссылки в окне «Поделиться» (вкладка «Собрать фото») или через `POST /api/gallery/drops`: квота файлов по умолчанию **`50`** (диапазон `1..500`, пресеты UI `15 / 30 / 50 / 100`), срок действия по умолчанию **`7` дней** (`168` ч в интерфейсе, диапазон `1..720` ч / до 30 дней), до `15` фото за один запрос (видео запрещены, GPS всегда удаляется)                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Чанковый S3 Multipart                 | `VIDEO_CHUNK_THRESHOLD_MB=64`, `VIDEO_UPLOAD_CHUNK_MB=16`, `VIDEO_UPLOAD_LARGE_CHUNK_MB=32`, `UPLOAD_RATE_LIMIT_PER_10M=30`, `UPLOAD_PART_RATE_LIMIT_PER_MIN=600`, `MAX_CONCURRENT_VIDEO_UPLOADS=2`, `MULTIPART_SWEEP_INTERVAL_MS=3600000`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Кодирование и Fast-Path               | `MAX_VIDEO_DURATION_SEC=3600`, `MAX_VIDEO_DIMENSION=4096`, `VIDEO_FASTPATH_ENABLED=true`, `VIDEO_FASTPATH_MAX_BITRATE_MBPS=8`, `VIDEO_FFMPEG_THREADS=1`, `VIDEO_FFMPEG_PRESET=veryfast`, `VIDEO_FFMPEG_CRF_1080=23`, `VIDEO_TRANSCODE_TIMEOUT_MS=1800000`, `MIN_TMP_FREE_MB=1024` — создаёт единый веб-вариант `1080p` MP4 в `video_1080/` (без апскейла меньших исходников; существующие старые файлы в `video_1440/` и `video_720/` по-прежнему поддерживаются для воспроизведения, сортировки и мягкого удаления)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Воркер, корзина и GPS                 | `PHOTO_WORKER_RETRY_MS=3000`, `JOB_LOCK_TIMEOUT_MS=1800000`, `JOB_VIDEO_AGE_BOOST_SEC=600`, `GALLERY_SOFT_DELETE_RETENTION_DAYS=30`, `GALLERY_SOFT_DELETE_SWEEP_INTERVAL_MS=3600000`, `GALLERY_SOFT_DELETE_DELETE_CONCURRENCY=8`, `STRIP_GPS_ON_UPLOAD=false` (оригиналы), `STRIP_GPS_DERIVED=true` (производные WebP-превью/экраны и веб-видео `1080p` MP4; см. [раздел 7](#7-политика-gps-и-очистка-координат-новые-и-существующие-файлы))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

## 4. Лимиты ресурсов и пресеты масштабирования

Логи всех контейнеров ротируются автоматически (до 3 файлов по 10 МБ на контейнер), у каждого сервиса заданы потолки памяти и настраиваемый `pids_limit` (`CONTAINER_PIDS_LIMIT=256` для `caddy`, `postgres`, `backend`, `photo-worker` и `REDIS_PIDS_LIMIT=64` для `redis`), у Caddy задан `GOMEMLIMIT` (`CADDY_GOMEMLIMIT=72MiB`), куча Node.js V8 ограничена (`BACKEND_NODE_MAX_OLD_SPACE_MB=256`, `PHOTO_WORKER_NODE_MAX_OLD_SPACE_MB=256`), чтобы нативные буферы `ffmpeg`/`sharp` не вызывали OOM, а у `photo-worker` — лимит CPU и пониженный приоритет (`cpu_shares: 256`). Автоматические S3-бэкапы БД выполняются внутри существующего `photo-worker` (`backend/Dockerfile` собран на `node:24-alpine3.23` с `postgresql18-client` под `postgres:18`) — **без лишнего контейнера** и с минимальным расходом RAM.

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

- **Что входит в SQL-дамп:** состояние PostgreSQL (`users`, `cards`, `saved_places`, `media_metadata`, включая `views_count`/`caption`/`caption_updated_by`/`metadata_scanned_etag`/`location_cleared`, `app_settings`, `audit_log`, `share_links`, `drop_links`, `upload_sessions`, `upload_tokens`, `push_subscriptions`, `push_notifications_queue`, `user_album_views`). Эфемерные строки `public.session` и `public.jobs` намеренно исключены, чтобы при восстановлении не воспроизводились устаревшие мутации и истёкшие сессии.
- **Объекты S3 НЕ входят в SQL-дамп:** оригиналы фото/видео, превью и экранные версии хранятся в S3-бакете и требуют отдельного резервного копирования (версионирование бакета, репликация или периодический `rclone` / `aws s3 sync` во второе хранилище).
- **Момент снятия согласованного снимка:** оптимально снимать дамп, когда нет активных загрузок, перекодирования видео и перестановок альбомов. Перед дампом `gallery-deploy.sh backup` проверяет `SELECT count(*) FROM public.jobs` и выводит предупреждение при наличии активных задач — если позже восстанавливать такой снимок, нажмите админскую кнопку **«Проверить S3» (Reconcile)** на `/edit` (или в редакторе альбома) для сверки метаданных с актуальными объектами бакета.

### Автоматические зашифрованные бэкапы PostgreSQL в S3 (рекомендуется)

Образ `backend/Dockerfile` собран на `node:24-alpine3.23` с `postgresql18-client`, точно совпадающим с версией `postgres:18` (на этапе сборки проверяется `pg_dump --version` `18.x`). Благодаря этому `photo-worker` выполняет плановые и ручные S3-бэкапы БД **без дополнительного контейнера и с минимальным расходом RAM**:

- **По расписанию и через веб-интерфейс:** при `DB_BACKUP_S3_ENABLED=true` воркер `photo-worker` снимает дамп каждые `DB_BACKUP_INTERVAL_HOURS` часов (по умолчанию `24 ч`, с 2-минутной паузой после старта), поточно выполняет `pg_dump` → `gzip` (с проверкой архива) → поточное шифрование **AES-256-GCM** ключом `DB_BACKUP_ENCRYPTION_KEY` (удаляя открытый `.sql.gz` до загрузки в S3), загружает файл в `${DB_BACKUP_S3_PREFIX}/gallery-YYYY-MM-DD_HHMMSS.sql.gz.enc` (по умолчанию `_backups/db/`) и очищает старые копии сверх `DB_BACKUP_RETENTION_COUNT` (по умолчанию `14`) под PostgreSQL advisory-блокировкой. В разделе **Админка → Контроль (`/admin/control`)** видны статус шифрования/расписания, кнопка **«Создать бэкап»** и удаление старых дампов.
- **Изоляция секрета только в воркере:** `DB_BACKUP_ENCRYPTION_KEY` передаётся исключительно в `photo-worker` (никогда в `backend`, и очищается из окружения дочернего процесса `pg_dump`). Храните копию `DB_BACKUP_ENCRYPTION_KEY` вне сервера — без неё зашифрованный `.sql.gz.enc` расшифровать невозможно.
- **Команды CLI для S3-бэкапа и атомарного восстановления:**

```bash
# Немедленно создать зашифрованный бэкап БД в S3 через photo-worker
bash ~/private-gallery/scripts/gallery-deploy.sh backup-s3

# Восстановить БД из S3 (без [имя_файла] выведет список свежих дампов и предложит выбор)
bash ~/private-gallery/scripts/gallery-deploy.sh restore-s3 [имя_файла]
```

Команда `gallery-deploy.sh restore-s3` скачивает и расшифровывает выбранный архив через `photo-worker` во временный файл с `umask 077` (`chmod 600`, автоудаление по `trap`), проверяет целостность `gzip -t` и передаёт его напрямую в `gallery-deploy.sh restore` — с изолированным импортом в staging-БД, применением прав `PG_APP_USER` и **атомарным переключением (swap) staging-БД** с автооткатом при ошибке.

### Локальный бэкап и восстановление на диск

Команда `gallery-deploy.sh backup` сериализует параллельные запуски через `flock` (`${BACKUP_DIR}/.backup.lock`), пишет дамп во временный скрытый файл вне маски `gallery-*.sql.gz`, проверяет архив через `gzip -t`, атомарно публикует через `mv -n` (права `600`, без перезаписи при совпадении секунды) и ротирует старые копии (хранит последние `BACKUP_KEEP=14`):

```bash
bash ~/private-gallery/scripts/gallery-deploy.sh backup
```

> **Безопасность:** локальные `.sql.gz` дампы в `~/backups/` не зашифрованы и содержат email пользователей, журнал аудита и `public.app_settings` (включая VAPID-ключи). Для внешнего хранения используйте зашифрованные S3-бэкапы выше или зашифруйте локальный архив вручную:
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

### Обновление существующего сервера (рекомендуется — без сброса БД)

Для обновления уже работающей Private Gallery **не требуется переустановка сервера, ручной запуск SQL-скриптов или очистка базы данных**:

- **Автоматические идемпотентные миграции (в том числе под `PG_APP_USER`):** все новые таблицы, колонки, ограничения и частичные индексы — включая `public.saved_places` (с `idx_saved_places_sort`), `media_metadata.metadata_scanned_etag`, `media_metadata.location_cleared`, `idx_media_metadata_geo_coords`, `drop_links`, `media_metadata.views_count`/`caption`/`caption_updated_by`, `upload_sessions.strip_gps_derived` и UTC-индексы «Воспоминаний» — применяются автоматически и идемпотентно при старте функцией `ensureSchema()` под advisory-блокировкой PostgreSQL (`732910450`, с `USERSET`-таймаутом `statement_timeout = 120s`, поэтому миграции без проблем выполняются даже под непривилегированным `PG_APP_USER`).
- **Ни одной новой обязательной переменной `.env`:** пересоздавать или править `.env` не нужно — существующие инсталляции сразу работают со встроенными значениями по умолчанию (опциональные параметры вроде `STRIP_GPS_DERIVED`, `DROP_RATE_LIMIT_PER_MINUTE` или `CADDY_MAX_DROP_UPLOAD_BODY_SIZE` добавляйте только если нужно изменить их дефолты).
- **Рекомендуемое обновление одной командой:**

```bash
bash ~/private-gallery/scripts/gallery-deploy.sh update
```

Скрипт `gallery-deploy.sh update` аккуратно выполняет все шаги по порядку:

1. Предлагает предварительно снять проверенный локальный бэкап PostgreSQL (рекомендуется).
2. Выполняет `git pull --ff-only`.
3. Автоматически дописывает отсутствующие секреты в `.env` (включая `DB_BACKUP_ENCRYPTION_KEY`, `VAPID_ENCRYPTION_KEY` и `REDIS_PASSWORD`), не перезаписывая существующие ключи и не трогая `PG_PASSWORD`.
4. Скачивает обновлённые базовые образы (`postgres`, `redis`) и пересобирает образы приложения с `--pull` (подтягивая актуальные `postgresql18-client` в `backend`/`photo-worker`, Caddy и сборку фронтенда).
5. При необходимости переводит права томов Caddy на непривилегированного пользователя `1000:1000`.
6. Чисто перезапускает контейнеры через `docker compose up -d --remove-orphans`, очищает старые образы/кэш сборки и проверяет healthchecks.

### Ручное обновление

```bash
git pull --ff-only
docker compose pull --ignore-buildable
docker compose build --pull
docker compose up -d --remove-orphans
docker image prune -f
docker builder prune -f
```

> **Ручное обновление со старым `.env` (зашифрованные S3-бэкапы БД):** автоматические S3-бэкапы PostgreSQL работают в режиме fail-closed и не выгружают незашифрованные дампы при пустом `DB_BACKUP_ENCRYPTION_KEY` (`gallery-deploy.sh update` генерирует ключ автоматически).
> Добавьте `DB_BACKUP_ENCRYPTION_KEY=$(openssl rand -hex 32)` в `.env` (и сохраните копию вне сервера), чтобы включить зашифрованные S3-бэкапы, либо явно укажите `DB_BACKUP_ALLOW_UNENCRYPTED=true`, только если сознательно хотите незашифрованные дампы.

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

## 7. Политика GPS и очистка координат (новые и существующие файлы)

Координаты съёмки (GPS) можно сохранять для приватной **«Карты воспоминаний» (`/map`)** либо удалять из оригиналов и/или производных веб-версий без потери качества изображения и видео.

### Двухпереключательная политика в админке (`stripGpsOriginals` и `stripGpsDerived`)

Администратор управляет двумя независимыми тумблерами на странице **Админка → Пользователи (`/admin`)** → Настройки галереи (`GET`/`PUT /api/admin/settings`). Значения сохраняются в PostgreSQL (`public.app_settings`) и отдаются только авторизованным редакторам и админам через `GET /api/gallery/upload-config` (никогда не попадают в публичный `/api/app-config`):

1. **Оригиналы (`stripGpsOriginals`, legacy-алиас `stripGpsByDefault`, fallback из `.env`: `STRIP_GPS_ON_UPLOAD=false`):** управляет очисткой GPS в загружаемых оригиналах (`original_photo/`, `original_video/`).
   - Установка **`STRIP_GPS_ON_UPLOAD=true`** в `.env` дополнительно задаёт жёсткую серверную гарантию очистки оригиналов в S3 (`stripOriginalGps = effectiveStripGps || envStripGps`): даже если клиент API явно передаст `stripGps: false`, координаты сначала извлекаются в PostgreSQL для приватной карты, а затем вычищаются из оригинала в S3.
2. **Производные превью и веб-видео (`stripGpsDerived`, fallback из `.env`: `STRIP_GPS_DERIVED=true`):** управляет очисткой GPS и метаданных контейнера в производных WebP-версиях (`preview/`, `screen-*`) и веб-видео `1080p` MP4 (`video_1080/`).
   - Производные файлы сохраняют GPS **только** когда явно выключены **оба** флага (`stripGps === false` **и** `stripGpsDerived === false`): для фото в WebP записываются только GPS-теги `IFD3` EXIF, а для видео FFmpeg сохраняет метаданные контейнера и потоков.
   - **Важно про гостевые ссылки:** поскольку гостевые ссылки просмотра (`/share/:token`) отдают производные WebP/MP4 напрямую из S3 по подписанным URL, при использовании гостевого шаринга настоятельно рекомендуется оставлять `stripGpsDerived: true` (`STRIP_GPS_DERIVED=true`, по умолчанию). Сам API `/api/share/*` при этом **никогда** не отдаёт GPS-координаты, точки карты, подписи, счётчики просмотров и данные об авторе.

### Чекбокс при загрузке и гостевые Drop-ссылки

- **Чекбокс при загрузке (снят по умолчанию):** в формах загрузки (`UploadPanel`, быстрая шторка `QuickUploadDrawer` и Android Share Target) чекбокс **«Удалить GPS при загрузке»** всегда **снят** по умолчанию.
  - Пока он **снят**, клиент не передаёт `stripGps`, и сервер применяет политику администратора `stripGpsOriginals` (подсказка под чекбоксом сразу предупреждает, если политика админки всё равно очищает оригиналы).
  - Если его **отметить**, передаётся **`stripGps: true`** для всей пачки: координаты не попадают на карту (`saveMapCoords: false`) и удаляются fail-closed и из оригиналов, и из производных версий:
    - **Фото** (JPEG, PNG, TIFF, WebP, HEIC/HEIF и камерные RAW, включая CR3): блоки GPS (EXIF/XMP/IPTC) затираются на месте при сохранении изображения, поворота, даты съёмки, модели камеры и остальных метаданных.
    - **Видео:** выполняется беспотерьный ремукс с удалением гео-тегов контейнера/потоков и треков телеметрии (с fail-closed проверкой через `ffprobe` и сохранением поворота).
  - Прямые клиенты API (`/api/gallery/upload`, `/api/mobile/upload`, `/api/gallery/upload/multipart/init` и `/complete`) по-прежнему могут явно передавать `stripGps: true | false`.
- **Гостевые Drop-ссылки (`/drop/:token`):** анонимные загрузки гостей всегда выполняются с безусловным `forceStripGps: true` — GPS удаляется и из оригиналов, и из производных файлов, а координаты на карту не сохраняются.
- **Массовая геолокация, «Сохранённые места» и tombstone `location_cleared`:** редакторы и администраторы могут массово назначать координаты или пресеты **«Сохранённых мест»** (либо пакетно очищать GPS) до 200 файлов за раз в редакторе альбома (`POST /api/gallery/media-location/batch`), в 1 клик убрать координаты у отдельного фото или видео через `... → Показать на карте → Удалить геолокацию` в лайтбоксе (`POST /api/gallery/media-location/clear`) или отключить показ карты для всего альбома тумблером **«Показывать карту в альбоме»**. И одиночная, и пакетная очистка выставляют `media_metadata.location_cleared = true`, поэтому последующие запуски S3 Reconcile никогда не вернут вручную удалённый GPS.
- **Дозаполнение старых фото и видео через S3 Reconcile:** администраторы могут запустить **«Проверить S3» (Reconcile)** в редакторе альбома (включая опциональное повторное сканирование метаданных), чтобы дозаполнить отсутствующие даты EXIF, модели камер, размеры, длительность видео и GPS для ранее загруженных файлов в S3 без повторной загрузки — строго соблюдая активную политику `stripGpsOriginals` и флаги `location_cleared`.

### Уже загруженные фото (только `original_photo/`)

Сначала запустите проверку (dry run), затем очистку существующих оригиналов в S3:

```bash
docker compose run --rm photo-worker node scripts/stripLocation.js
docker compose run --rm photo-worker node scripts/stripLocation.js --apply
```

## 8. Мобильная загрузка: Android WebAPK, Firefox и iPhone «Команды»

- **Android (Chrome, Edge, Samsung Internet — нативный Share Target):** при установке Private Gallery как PWA через **Chrome, Edge или Samsung Internet** система создаёт полноценный WebAPK с поддержкой `share_target`. Токен не нужен — галерея появляется напрямую в системном меню Android _«Поделиться → Галерея»_ для фото и видео (до 15 файлов, до 2 ГБ на файл и до 4 ГБ за одну отправку).
- **Android (Firefox — HTTP Shortcuts):** Firefox для Android **не поддерживает** Web Share Target (`share_target`), поэтому после установки PWA из Firefox галерея не появится в системном меню «Поделиться». Чтобы отправлять кадры напрямую из галереи телефона, установите PWA через Chrome/Edge/Samsung Internet либо используйте приложение **HTTP Shortcuts** с теми же адресами `GET /api/mobile/albums` и `POST /api/mobile/upload` и личным токеном `Authorization: Bearer pg_up_...` из **Меню аккаунта → Быстрая отправка с телефона**.
- **iPhone (Apple «Команды»):** iOS Safari также не поддерживает Web Share Target; редакторы и админы создают персональный токен загрузки в **Меню аккаунта → Быстрая отправка с телефона** и настраивают команду по встроенной 4-шаговой схеме (Лист «Поделиться» → `GET /api/mobile/albums` → Выбрать из списка → `POST /api/mobile/upload`).
