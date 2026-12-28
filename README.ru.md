# Private Gallery

[English version](README.md)

**Ваша быстрая и закрытая фото- и видеогалерея на собственном сервере.** Весь семейный архив хранится в вашем S3-хранилище — без привязки к чужим облакам, без рекламы и с ощущением нативного приложения на телефоне и компьютере.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Docker Compose](https://img.shields.io/badge/Docker%20Compose-ready-2496ED?logo=docker&logoColor=white)
![VPS](https://img.shields.io/badge/VPS-1%20vCPU%20%2F%202%20GB%20RAM-2ea44f)
![PWA](https://img.shields.io/badge/PWA-Offline%20%2B%20Web%20Push-6e40c9)

<picture>
  <source media="(max-width: 600px)" srcset="docs/images/albums-mobile.webp">
  <img src="docs/images/albums-desktop.webp" alt="Private Gallery — главная страница с обложками альбомов">
</picture>

## Почему ей удобно пользоваться каждый день

- **Отправка прямо из галереи телефона** — На Android через системное *«Поделиться → Галерея»*, на iPhone через *«Команды» (Apple Shortcuts)*. Отправляйте фото, HEIC, камерные RAW или многогигабайтные видео и закрывайте приложение сразу после 100% загрузки — сервер обработает файлы в фоне и пришлёт уведомление о готовности.
- **Мгновенная PWA и офлайн-просмотр** — Устанавливается на домашний экран под вашим названием из `.env`. Ранее открытые альбомы мгновенно загружаются из локального офлайн-кэша миниатюр (`/sw.js` запрашивает их с `cache: 'no-store'`, чтобы превью хранились только в очищаемом Cache Storage), а при выходе из аккаунта очищаются все кэшированные превью, списки альбомов, очереди отправки и состояние авторизации с сохранением неприватных настроек интерфейса (язык, переключатель офлайн-режима, скрытие баннера установки).
- **Приватность по умолчанию — для всей семьи** — Вход только для добавленных пользователей (Google, Telegram, Яндекс), 3 роли (`Гость` / `Редактор` / `Админ`), отзывные временные гостевые ссылки на альбом, опциональное удаление GPS, анти-спам Web Push (1 сводное уведомление семье + личное уведомление автору о готовности загрузки) и переключение интерфейса RU/EN в 1 клик в админке.
- **Легко работает на VPS за $4** — Из коробки настроена под **1 vCPU / 2 GB RAM** со Smart Fast-Path ремуксом видео и чанковой докачиваемой загрузкой роликов 5+ ГБ, а на более мощном сервере просто масштабируется через `.env`.

## Как это выглядит

### Внутри альбома

Разноразмерная сетка с фото и видео, бейджами длительности, счётчиком «+N новых», загрузкой через drag-and-drop и мягким удалением с мгновенной отменой (Undo).

<picture>
  <source media="(max-width: 600px)" srcset="docs/images/album-mobile.webp">
  <img src="docs/images/album-desktop.webp" alt="Внутри альбома — сетка с фотографиями и видео">
</picture>

### Просмотр фото и видео

Лайтбокс с pinch-to-zoom, шторкой EXIF-данных, чётким веб-воспроизведением видео в `1080p` и скачиванием HD-оригиналов.

<picture>
  <source media="(max-width: 600px)" srcset="docs/images/lightbox-mobile.webp">
  <img src="docs/images/lightbox-desktop.webp" alt="Просмотр фотографии в лайтбоксе">
</picture>

<picture>
  <source media="(max-width: 600px)" srcset="docs/images/lightbox-video-mobile.webp">
  <img src="docs/images/lightbox-video-desktop.webp" alt="Видеоплеер в лайтбоксе с воспроизведением 1080p и кнопкой скачивания HD-оригинала">
</picture>

### Единая загрузка фото и видео

Загружайте фото, RAW и многогигабайтные видео вместе — с автовыбором или своей обложкой видео, опцией уведомления семьи и живым прогрессом скорости и ETA.

<picture>
  <source media="(max-width: 600px)" srcset="docs/images/upload-mobile.webp">
  <img src="docs/images/upload-desktop.webp" alt="Единая загрузка фото и видео с живым прогрессом">
</picture>

## Деплой за 5 минут

Два автономных скрипта в [`scripts/`](scripts/) автоматизируют защиту и развёртывание на любом чистом VPS с **Ubuntu (22.04 / 24.04 / 26.04)** или **Debian (11 / 12 / 13)**.

### 1. Базовая защита нового VPS (под `root`)

Скачайте скрипт, просмотрите его перед запуском от `root` (для фиксации версии замените `main` на тег релиза или хэш коммита) и выполните:

```bash
curl -fsSLO https://raw.githubusercontent.com/EgorBabin/private-gallery/main/scripts/server-security.sh
less server-security.sh
sudo bash server-security.sh
```

> **Важно:** сохраните сгенерированный `sudo`-пароль (на диск он не записывается) и проверьте `ssh <user>@<ip>` и `sudo whoami` в **новом** окне терминала, прежде чем закрывать `root`-сессию или перезагружать сервер.

### 2. Установка Private Gallery (под новым `sudo`-пользователем)

Направьте DNS A-запись домена на IP сервера, войдите под новым `sudo`-пользователем, проверьте скрипт и выполните:

```bash
curl -fsSLO https://raw.githubusercontent.com/EgorBabin/private-gallery/main/scripts/gallery-deploy.sh
less gallery-deploy.sh
bash gallery-deploy.sh install
```

### Повседневное обслуживание

Запустите без аргументов для интерактивного меню или вызовите команду напрямую:

```bash
bash ~/private-gallery/scripts/gallery-deploy.sh update   # бэкап БД (опц.), git pull, pull/пересборка и prune
bash ~/private-gallery/scripts/gallery-deploy.sh backup   # дамп PostgreSQL в ~/backups/ с проверкой и ротацией
bash ~/private-gallery/scripts/gallery-deploy.sh restore  # восстановление PostgreSQL из проверенного бэкапа
bash ~/private-gallery/scripts/gallery-deploy.sh status   # контейнеры, healthchecks, логи Caddy, права .env и диск
```

## Документация и технические детали

| Документ | Что внутри |
| --- | --- |
| [**Установка и настройка**](docs/DEPLOYMENT.ru.md) | Ручной деплой на Ubuntu с Docker, полный справочник `.env` (`APP_NAME`, `APP_SHORT_NAME`, `DEFAULT_LANGUAGE`, OAuth, S3 + CORS, `REDIS_PASSWORD`, Web Push), пресеты масштабирования (1 vCPU и мощные серверы), бэкапы и восстановление, обновления, миграция с Traefik → Caddy и очистка GPS. |
| [**Архитектура и безопасность**](docs/ARCHITECTURE.ru.md) | Схема системы, сегментация сетей, усиление контейнеров, стек технологий, структура S3-хранилища, обработка фото (HEIC/RAW) и видео (чанковый multipart / Smart Fast-Path), мягкое удаление и архитектура безопасности PWA / Service Worker / токенов / Web Push. |

## Лицензия

Проект распространяется под лицензией [MIT License](LICENSE).

---

Сделано с ❤️
