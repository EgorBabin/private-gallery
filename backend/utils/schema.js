import pool from '../db.js';

// Миграции для уже работающих баз: db/init выполняется только при первом
// создании базы, поэтому новые таблицы и колонки добавляются здесь.
// Все команды идемпотентны и выполняются под единой advisory-блокировкой,
// чтобы одновременный старт backend и photo-worker не устраивал DDL-гонки.
//
// Реестр числовых PostgreSQL advisory lock ID (единая схема без пересечений):
// - 732910450..732910460: schema.js (миграции и ограничения; 732910459 = V4 media_metadata/saved_places, 732910460 = V5 user_push_preferences)
// - 732910461: cardsStore.js (CARD_SORT_ORDER_LOCK_KEY)
// - 732910462: routes/galleryEdit.js (MULTIPART_INIT_LOCK_KEY)
// - 732910463: placesStore.js (SAVED_PLACES_LOCK_KEY)
// - 732910464: schema.js (duration_sec / file_size CHECK >= 0 на media_dimensions и media_metadata)
// - 732910470: routes/users.js (USERS_MUTATION_LOCK_ID)
// - 732910471: pushService.js (VAPID_SETTINGS_LOCK_ID)
// - 732910480: dbBackup.js (DB_BACKUP_ADVISORY_LOCK_KEY)
// - 732910481: jobQueue.js (DB_BACKUP_ENQUEUE_LOCK_KEY)

const SCHEMA_MIGRATION_LOCK_ID = 732910450;
const SCHEMA_STATEMENT_TIMEOUT_MS = 120000;

const MIGRATIONS = [
    // когда и как пользователь входил и когда был активен (страница статистики)
    'ALTER TABLE public.users ADD COLUMN IF NOT EXISTS last_login_at timestamptz',
    'ALTER TABLE public.users ADD COLUMN IF NOT EXISTS last_login_method text',
    'ALTER TABLE public.users ADD COLUMN IF NOT EXISTS last_seen_at timestamptz',
    // версия сессий пользователя (инкрементируется при отзыве сессий, смене роли/email/telegramID)
    'ALTER TABLE public.users ADD COLUMN IF NOT EXISTS session_version integer NOT NULL DEFAULT 1',
    // уникальность непустого telegramid (пропускаем, если в старой БД уже есть дубли, с предупреждением)
    `DO $$
    BEGIN
        PERFORM pg_advisory_xact_lock(732910453);
        IF NOT EXISTS (
            SELECT 1
            FROM pg_indexes
            WHERE schemaname = 'public'
              AND indexname = 'idx_users_telegramid_unique'
        ) THEN
            IF NOT EXISTS (
                SELECT telegramid
                FROM public.users
                WHERE telegramid IS NOT NULL AND telegramid <> ''
                GROUP BY telegramid
                HAVING count(*) > 1
            ) THEN
                CREATE UNIQUE INDEX idx_users_telegramid_unique
                    ON public.users (telegramid)
                    WHERE telegramid IS NOT NULL AND telegramid <> '';
            END IF;
        END IF;
    END $$`,
    // защита от повторного использования ссылок Telegram Login Widget
    `CREATE TABLE IF NOT EXISTS public.telegram_auth_used (
        tg_id text NOT NULL,
        auth_date bigint NOT NULL,
        PRIMARY KEY (tg_id, auth_date)
    )`,
    'CREATE INDEX IF NOT EXISTS idx_telegram_auth_used_auth_date ON public.telegram_auth_used (auth_date)',
    // таблица сессий connect-pg-simple + индекс по id пользователя для быстрого отзыва/статистики
    `CREATE TABLE IF NOT EXISTS public.session (
        sid varchar NOT NULL COLLATE "default",
        sess json NOT NULL,
        expire timestamp(6) NOT NULL,
        CONSTRAINT session_pkey PRIMARY KEY (sid)
    )`,
    'CREATE INDEX IF NOT EXISTS "IDX_session_expire" ON public.session (expire)',
    `CREATE INDEX IF NOT EXISTS idx_session_user_id ON public.session ((sess->'user'->>'id'))`,
    // журнал действий для страницы «Журнал»; user_id без внешнего ключа,
    // чтобы записи об удалённых пользователях сохранялись
    `CREATE TABLE IF NOT EXISTS public.audit_log (
        id bigserial PRIMARY KEY,
        created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
        category text NOT NULL,
        outcome text,
        action text NOT NULL,
        details text,
        meta jsonb,
        user_id integer,
        email text,
        ip text,
        device text,
        method text,
        path text
    )`,
    'CREATE INDEX IF NOT EXISTS idx_audit_log_created ON public.audit_log (created_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_audit_log_user ON public.audit_log (user_id, created_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_audit_log_cat_out_created ON public.audit_log (category, outcome, created_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_audit_log_cat_out_user_created ON public.audit_log (category, outcome, user_id, created_at DESC)',
    `CREATE INDEX IF NOT EXISTS idx_audit_log_uploaded_meta ON public.audit_log (created_at DESC) WHERE meta ? 'uploaded'`,
    // ETag обложки карточки для быстрого GET /api/gallery/cards без парсинга всего Redis-листинга
    'ALTER TABLE public.cards ADD COLUMN IF NOT EXISTS preview_etag text',
    // число видео в альбоме для быстрого GET /api/gallery/cards (NULL = требует первичного подсчёта)
    'ALTER TABLE public.cards ADD COLUMN IF NOT EXISTS video_count integer CHECK (video_count >= 0)',
    // третья роль editor («Редактор / Семья») — идемпотентное обновление CHECK-ограничения без потери данных
    `DO $$
    DECLARE
        c record;
        existing_def text;
    BEGIN
        PERFORM pg_advisory_xact_lock(732910451);

        UPDATE public.users
        SET role = 'user'
        WHERE role IS NULL OR LOWER(TRIM(role)) NOT IN ('user', 'editor', 'admin');

        UPDATE public.users
        SET role = LOWER(TRIM(role))
        WHERE role IS DISTINCT FROM LOWER(TRIM(role));

        FOR c IN
            SELECT conname
            FROM pg_constraint
            WHERE conrelid = 'public.users'::regclass
              AND contype = 'c'
              AND pg_get_constraintdef(oid) ILIKE '%role%'
        LOOP
            IF c.conname <> 'users_role_check' THEN
                EXECUTE format('ALTER TABLE public.users DROP CONSTRAINT IF EXISTS %I', c.conname);
            END IF;
        END LOOP;

        SELECT pg_get_constraintdef(oid)
        INTO existing_def
        FROM pg_constraint
        WHERE conrelid = 'public.users'::regclass
          AND conname = 'users_role_check';

        IF existing_def IS NULL THEN
            ALTER TABLE public.users
                ADD CONSTRAINT users_role_check
                CHECK (role IN ('user', 'editor', 'admin'));
        ELSIF existing_def NOT ILIKE '%editor%' THEN
            ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_role_check;
            ALTER TABLE public.users
                ADD CONSTRAINT users_role_check
                CHECK (role IN ('user', 'editor', 'admin'));
        END IF;
    END $$`,
    // приведение ограничений public.users (role/is_active NOT NULL, session_version >= 1)
    // к полному соответствию свежей схеме 01-create-tables.sql на обновлённых базах
    `DO $$
    BEGIN
        PERFORM pg_advisory_xact_lock(732910454);

        UPDATE public.users
        SET role = 'user'
        WHERE role IS NULL OR LOWER(TRIM(role)) NOT IN ('user', 'editor', 'admin');

        UPDATE public.users
        SET is_active = true
        WHERE is_active IS NULL;

        UPDATE public.users
        SET session_version = 1
        WHERE session_version IS NULL OR session_version < 1;

        ALTER TABLE public.users
            ALTER COLUMN role SET DEFAULT 'user',
            ALTER COLUMN role SET NOT NULL;

        ALTER TABLE public.users
            ALTER COLUMN is_active SET DEFAULT true,
            ALTER COLUMN is_active SET NOT NULL;

        ALTER TABLE public.users
            ALTER COLUMN session_version SET DEFAULT 1,
            ALTER COLUMN session_version SET NOT NULL;

        IF NOT EXISTS (
            SELECT 1
            FROM pg_constraint
            WHERE conrelid = 'public.users'::regclass
              AND contype = 'c'
              AND (
                  conname = 'users_session_version_check'
                  OR pg_get_constraintdef(oid) ILIKE '%session_version%'
              )
        ) THEN
            ALTER TABLE public.users
                ADD CONSTRAINT users_session_version_check
                CHECK (session_version >= 1);
        END IF;
    END $$`,
    // расширенные метаданные медиа (размеры, длительность, дата съёмки, камера, размер файла, отпечаток)
    `CREATE TABLE IF NOT EXISTS public.media_dimensions (
        etag text PRIMARY KEY,
        width integer NOT NULL CHECK (width > 0),
        height integer NOT NULL CHECK (height > 0),
        duration_sec integer CHECK (duration_sec IS NULL OR duration_sec >= 0),
        taken_at timestamptz,
        camera_model text,
        file_size bigint CHECK (file_size IS NULL OR file_size >= 0),
        content_hash text
    )`,
    'ALTER TABLE public.media_dimensions ADD COLUMN IF NOT EXISTS duration_sec integer CHECK (duration_sec IS NULL OR duration_sec >= 0)',
    'ALTER TABLE public.media_dimensions ADD COLUMN IF NOT EXISTS taken_at timestamptz',
    'ALTER TABLE public.media_dimensions ADD COLUMN IF NOT EXISTS camera_model text',
    'ALTER TABLE public.media_dimensions ADD COLUMN IF NOT EXISTS file_size bigint CHECK (file_size IS NULL OR file_size >= 0)',
    'ALTER TABLE public.media_dimensions ADD COLUMN IF NOT EXISTS content_hash text',
    'CREATE INDEX IF NOT EXISTS idx_media_dimensions_hash ON public.media_dimensions (content_hash) WHERE content_hash IS NOT NULL',
    // метаданные по уникальному preview_key (без коллизий одинаковых обложек видео и с изоляцией по folder_path)
    `CREATE TABLE IF NOT EXISTS public.media_metadata (
        preview_key text PRIMARY KEY,
        folder_path text NOT NULL,
        etag text,
        duration_sec integer CHECK (duration_sec IS NULL OR duration_sec >= 0),
        taken_at timestamptz,
        camera_model text,
        file_size bigint CHECK (file_size IS NULL OR file_size >= 0),
        content_hash text,
        uploader_user_id integer,
        latitude double precision CHECK (latitude IS NULL OR (latitude >= -90 AND latitude <= 90)),
        longitude double precision CHECK (longitude IS NULL OR (longitude >= -180 AND longitude <= 180)),
        views_count integer NOT NULL DEFAULT 0 CHECK (views_count >= 0),
        caption text CHECK (caption IS NULL OR char_length(caption) <= 300),
        caption_updated_by text,
        metadata_scanned_etag text,
        location_cleared boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT NOW()
    )`,
    // приведение CHECK (>= 0) на duration_sec и file_size в media_dimensions и media_metadata
    // для обновлённых баз, где колонки уже существовали без ограничений (безопасно для PG_APP_USER)
    `DO $$
    BEGIN
        PERFORM pg_advisory_xact_lock(732910464);

        UPDATE public.media_dimensions
        SET duration_sec = NULL
        WHERE duration_sec IS NOT NULL AND duration_sec < 0;

        UPDATE public.media_dimensions
        SET file_size = NULL
        WHERE file_size IS NOT NULL AND file_size < 0;

        UPDATE public.media_metadata
        SET duration_sec = NULL
        WHERE duration_sec IS NOT NULL AND duration_sec < 0;

        UPDATE public.media_metadata
        SET file_size = NULL
        WHERE file_size IS NOT NULL AND file_size < 0;

        IF NOT EXISTS (
            SELECT 1
            FROM pg_constraint
            WHERE conrelid = 'public.media_dimensions'::regclass
              AND contype = 'c'
              AND (
                  conname = 'media_dimensions_duration_sec_check'
                  OR pg_get_constraintdef(oid) ILIKE '%duration_sec%'
              )
        ) THEN
            ALTER TABLE public.media_dimensions
                ADD CONSTRAINT media_dimensions_duration_sec_check
                CHECK (duration_sec IS NULL OR duration_sec >= 0);
        END IF;

        IF NOT EXISTS (
            SELECT 1
            FROM pg_constraint
            WHERE conrelid = 'public.media_dimensions'::regclass
              AND contype = 'c'
              AND (
                  conname = 'media_dimensions_file_size_check'
                  OR pg_get_constraintdef(oid) ILIKE '%file_size%'
              )
        ) THEN
            ALTER TABLE public.media_dimensions
                ADD CONSTRAINT media_dimensions_file_size_check
                CHECK (file_size IS NULL OR file_size >= 0);
        END IF;

        IF NOT EXISTS (
            SELECT 1
            FROM pg_constraint
            WHERE conrelid = 'public.media_metadata'::regclass
              AND contype = 'c'
              AND (
                  conname = 'media_metadata_duration_sec_check'
                  OR pg_get_constraintdef(oid) ILIKE '%duration_sec%'
              )
        ) THEN
            ALTER TABLE public.media_metadata
                ADD CONSTRAINT media_metadata_duration_sec_check
                CHECK (duration_sec IS NULL OR duration_sec >= 0);
        END IF;

        IF NOT EXISTS (
            SELECT 1
            FROM pg_constraint
            WHERE conrelid = 'public.media_metadata'::regclass
              AND contype = 'c'
              AND (
                  conname = 'media_metadata_file_size_check'
                  OR pg_get_constraintdef(oid) ILIKE '%file_size%'
              )
        ) THEN
            ALTER TABLE public.media_metadata
                ADD CONSTRAINT media_metadata_file_size_check
                CHECK (file_size IS NULL OR file_size >= 0);
        END IF;
    END $$`,
    // для существующих баз добавляем created_at со значением эпохи для старых строк,
    // чтобы существующие альбомы не показывали ложные «+500 новых», и затем ставим DEFAULT NOW()
    `DO $$
    BEGIN
        PERFORM pg_advisory_xact_lock(732910452);
        IF NOT EXISTS (
            SELECT 1
            FROM information_schema.columns
            WHERE table_schema = 'public'
              AND table_name = 'media_metadata'
              AND column_name = 'created_at'
        ) THEN
            ALTER TABLE public.media_metadata
                ADD COLUMN created_at timestamptz NOT NULL DEFAULT '1970-01-01T00:00:00Z';
            ALTER TABLE public.media_metadata
                ALTER COLUMN created_at SET DEFAULT NOW();
        END IF;
    END $$`,
    'ALTER TABLE public.media_metadata ADD COLUMN IF NOT EXISTS uploader_user_id integer',
    'ALTER TABLE public.media_metadata ADD COLUMN IF NOT EXISTS latitude double precision',
    'ALTER TABLE public.media_metadata ADD COLUMN IF NOT EXISTS longitude double precision',
    `DO $$
    BEGIN
        PERFORM pg_advisory_xact_lock(732910456);
        UPDATE public.media_metadata
        SET latitude = NULL, longitude = NULL
        WHERE (latitude IS NOT NULL AND (latitude < -90 OR latitude > 90))
           OR (longitude IS NOT NULL AND (longitude < -180 OR longitude > 180));

        IF NOT EXISTS (
            SELECT 1
            FROM pg_constraint
            WHERE conrelid = 'public.media_metadata'::regclass
              AND contype = 'c'
              AND (
                  conname = 'media_metadata_latitude_check'
                  OR pg_get_constraintdef(oid) ILIKE '%latitude%'
              )
        ) THEN
            ALTER TABLE public.media_metadata
                ADD CONSTRAINT media_metadata_latitude_check
                CHECK (latitude IS NULL OR (latitude >= -90 AND latitude <= 90));
        END IF;

        IF NOT EXISTS (
            SELECT 1
            FROM pg_constraint
            WHERE conrelid = 'public.media_metadata'::regclass
              AND contype = 'c'
              AND (
                  conname = 'media_metadata_longitude_check'
                  OR pg_get_constraintdef(oid) ILIKE '%longitude%'
              )
        ) THEN
            ALTER TABLE public.media_metadata
                ADD CONSTRAINT media_metadata_longitude_check
                CHECK (longitude IS NULL OR (longitude >= -180 AND longitude <= 180));
        END IF;
    END $$`,
    'CREATE INDEX IF NOT EXISTS idx_media_metadata_folder_hash ON public.media_metadata (folder_path, content_hash) WHERE content_hash IS NOT NULL',
    'CREATE INDEX IF NOT EXISTS idx_media_metadata_folder_created ON public.media_metadata (folder_path, created_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_media_metadata_uploader ON public.media_metadata (uploader_user_id) WHERE uploader_user_id IS NOT NULL',
    'CREATE INDEX IF NOT EXISTS idx_media_metadata_geo ON public.media_metadata (folder_path) WHERE latitude IS NOT NULL AND longitude IS NOT NULL',
    // счётчик просмотров и короткие подписи к фото/видео (идемпотентно под advisory lock 732910458)
    'ALTER TABLE public.media_metadata ADD COLUMN IF NOT EXISTS views_count integer NOT NULL DEFAULT 0',
    'ALTER TABLE public.media_metadata ADD COLUMN IF NOT EXISTS caption text',
    'ALTER TABLE public.media_metadata ADD COLUMN IF NOT EXISTS caption_updated_by text',
    `DO $$
    BEGIN
        PERFORM pg_advisory_xact_lock(732910458);
        UPDATE public.media_metadata
        SET views_count = 0
        WHERE views_count IS NULL OR views_count < 0;

        UPDATE public.media_metadata
        SET caption = LEFT(caption, 300)
        WHERE caption IS NOT NULL AND char_length(caption) > 300;

        IF NOT EXISTS (
            SELECT 1
            FROM pg_constraint
            WHERE conrelid = 'public.media_metadata'::regclass
              AND contype = 'c'
              AND (
                  conname = 'media_metadata_views_count_check'
                  OR pg_get_constraintdef(oid) ILIKE '%views_count%'
              )
        ) THEN
            ALTER TABLE public.media_metadata
                ADD CONSTRAINT media_metadata_views_count_check
                CHECK (views_count >= 0);
        END IF;

        IF NOT EXISTS (
            SELECT 1
            FROM pg_constraint
            WHERE conrelid = 'public.media_metadata'::regclass
              AND contype = 'c'
              AND (
                  conname = 'media_metadata_caption_check'
                  OR pg_get_constraintdef(oid) ILIKE '%caption%'
              )
        ) THEN
            ALTER TABLE public.media_metadata
                ADD CONSTRAINT media_metadata_caption_check
                CHECK (caption IS NULL OR char_length(caption) <= 300);
        END IF;
    END $$`,
    `CREATE INDEX IF NOT EXISTS idx_media_metadata_taken_at
        ON public.media_metadata (taken_at DESC)
        WHERE taken_at IS NOT NULL AND preview_key NOT LIKE '%/delete\\_%' ESCAPE '\\'`,
    `CREATE INDEX IF NOT EXISTS idx_media_metadata_on_this_day
        ON public.media_metadata (
            (EXTRACT(MONTH FROM taken_at AT TIME ZONE 'UTC')::smallint),
            (EXTRACT(DAY FROM taken_at AT TIME ZONE 'UTC')::smallint),
            taken_at DESC
        )
        WHERE taken_at IS NOT NULL AND preview_key NOT LIKE '%/delete\\_%' ESCAPE '\\'`,
    `CREATE INDEX IF NOT EXISTS idx_media_metadata_captioned
        ON public.media_metadata (taken_at DESC)
        WHERE caption IS NOT NULL AND preview_key NOT LIKE '%/delete\\_%' ESCAPE '\\'`,
    // V4: трекинг сканирования метаданных, tombstone очистки GPS, пространственный индекс и сохранённые места
    'ALTER TABLE public.media_metadata ADD COLUMN IF NOT EXISTS metadata_scanned_etag text',
    'ALTER TABLE public.media_metadata ADD COLUMN IF NOT EXISTS location_cleared boolean NOT NULL DEFAULT false',
    `DO $$
    BEGIN
        PERFORM pg_advisory_xact_lock(732910459);

        UPDATE public.media_metadata
        SET location_cleared = false
        WHERE location_cleared IS NULL;

        ALTER TABLE public.media_metadata
            ALTER COLUMN location_cleared SET DEFAULT false,
            ALTER COLUMN location_cleared SET NOT NULL;

        CREATE TABLE IF NOT EXISTS public.saved_places (
            id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
            name text NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 80),
            latitude double precision NOT NULL CHECK (latitude >= -90 AND latitude <= 90),
            longitude double precision NOT NULL CHECK (longitude >= -180 AND longitude <= 180),
            radius_m integer NOT NULL DEFAULT 500 CHECK (radius_m BETWEEN 50 AND 500000),
            icon text CHECK (icon IS NULL OR char_length(icon) <= 16),
            sort_order integer NOT NULL DEFAULT 0,
            created_by integer,
            created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
    END $$`,
    `CREATE INDEX IF NOT EXISTS idx_media_metadata_geo_coords
        ON public.media_metadata (latitude, longitude)
        WHERE latitude IS NOT NULL AND longitude IS NOT NULL
          AND preview_key NOT LIKE '%/delete\\_%' ESCAPE '\\'`,
    'CREATE INDEX IF NOT EXISTS idx_saved_places_sort ON public.saved_places (sort_order DESC, name ASC, id ASC)',
    // временные гостевые read-only ссылки на альбомы
    `CREATE TABLE IF NOT EXISTS public.share_links (
        id uuid PRIMARY KEY,
        token_hash text UNIQUE NOT NULL,
        folder_path text NOT NULL,
        created_by text NOT NULL,
        created_by_user_id integer,
        label text,
        allow_download boolean NOT NULL DEFAULT false,
        selected_items text[],
        max_views integer CHECK (max_views IS NULL OR max_views >= 1),
        expires_at timestamptz NOT NULL,
        revoked_at timestamptz,
        views_count integer NOT NULL DEFAULT 0 CHECK (views_count >= 0),
        created_at timestamptz NOT NULL DEFAULT NOW()
    )`,
    'ALTER TABLE public.share_links ADD COLUMN IF NOT EXISTS created_by_user_id integer',
    'ALTER TABLE public.share_links ADD COLUMN IF NOT EXISTS selected_items text[]',
    'ALTER TABLE public.share_links ADD COLUMN IF NOT EXISTS max_views integer',
    `DO $$
    BEGIN
        PERFORM pg_advisory_xact_lock(732910455);
        UPDATE public.share_links
        SET max_views = NULL
        WHERE max_views IS NOT NULL AND max_views < 1;

        IF NOT EXISTS (
            SELECT 1
            FROM pg_constraint
            WHERE conrelid = 'public.share_links'::regclass
              AND contype = 'c'
              AND (
                  conname = 'share_links_max_views_check'
                  OR pg_get_constraintdef(oid) ILIKE '%max_views%'
              )
        ) THEN
            ALTER TABLE public.share_links
                ADD CONSTRAINT share_links_max_views_check
                CHECK (max_views IS NULL OR max_views >= 1);
        END IF;
    END $$`,
    'CREATE INDEX IF NOT EXISTS idx_share_links_folder_active ON public.share_links (folder_path, revoked_at, expires_at)',
    // временные write-only гостевые ссылки загрузки фото в альбом
    `CREATE TABLE IF NOT EXISTS public.drop_links (
        id uuid PRIMARY KEY,
        token_hash text UNIQUE NOT NULL,
        folder_path text NOT NULL,
        created_by text NOT NULL,
        created_by_user_id integer,
        label text,
        max_files integer NOT NULL DEFAULT 50 CHECK (max_files BETWEEN 1 AND 500),
        uploaded_count integer NOT NULL DEFAULT 0 CHECK (uploaded_count >= 0),
        expires_at timestamptz NOT NULL,
        revoked_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT NOW()
    )`,
    'CREATE INDEX IF NOT EXISTS idx_drop_links_folder_active ON public.drop_links (folder_path, revoked_at, expires_at)',
    // сессии чанковой (S3 multipart) загрузки крупных видео (2-10 ГБ)
    `CREATE TABLE IF NOT EXISTS public.upload_sessions (
        id uuid PRIMARY KEY,
        user_id text NOT NULL,
        folder_path text NOT NULL,
        base_name text NOT NULL,
        bare_name text NOT NULL,
        orig_ext text NOT NULL,
        filename text NOT NULL,
        content_type text,
        source_key text NOT NULL,
        original_video_key text NOT NULL,
        cover_source_key text,
        status_key text NOT NULL,
        s3_upload_id text NOT NULL,
        gallery_uid text NOT NULL,
        file_size bigint NOT NULL CHECK (file_size > 0),
        part_size integer NOT NULL CHECK (part_size > 0),
        total_parts integer NOT NULL CHECK (total_parts > 0),
        uploaded_parts jsonb NOT NULL DEFAULT '{}'::jsonb,
        status text NOT NULL DEFAULT 'active'
            CHECK (status IN ('active', 'completing', 'completed', 'expiring', 'aborted', 'expired', 'failed')),
        notify_family boolean NOT NULL DEFAULT true,
        part1_validated boolean NOT NULL DEFAULT false,
        strip_gps boolean,
        strip_gps_derived boolean,
        save_map_coords boolean,
        created_at timestamptz NOT NULL DEFAULT NOW(),
        updated_at timestamptz NOT NULL DEFAULT NOW(),
        expires_at timestamptz NOT NULL
    )`,
    'CREATE INDEX IF NOT EXISTS idx_upload_sessions_status_expires ON public.upload_sessions (status, expires_at)',
    'CREATE INDEX IF NOT EXISTS idx_upload_sessions_user_status ON public.upload_sessions (user_id, status)',
    'ALTER TABLE public.upload_sessions ADD COLUMN IF NOT EXISTS notify_family boolean NOT NULL DEFAULT true',
    'ALTER TABLE public.upload_sessions ADD COLUMN IF NOT EXISTS part1_validated boolean NOT NULL DEFAULT false',
    'ALTER TABLE public.upload_sessions ADD COLUMN IF NOT EXISTS strip_gps boolean',
    'ALTER TABLE public.upload_sessions ADD COLUMN IF NOT EXISTS strip_gps_derived boolean',
    'ALTER TABLE public.upload_sessions ADD COLUMN IF NOT EXISTS save_map_coords boolean',
    // fencing token на очереди фоновых задач (если таблица jobs уже создана)
    'ALTER TABLE IF EXISTS public.jobs ADD COLUMN IF NOT EXISTS lock_token text',
    // время последней загрузки медиа в альбом (для бейджей «Недавно добавлено» и iPhone Shortcuts defaultAlbum)
    'ALTER TABLE public.cards ADD COLUMN IF NOT EXISTS last_upload_at timestamptz',
    // настройки карты воспоминаний на уровне альбома
    'ALTER TABLE public.cards ADD COLUMN IF NOT EXISTS map_enabled boolean NOT NULL DEFAULT true',
    'ALTER TABLE public.cards ADD COLUMN IF NOT EXISTS map_lat double precision',
    'ALTER TABLE public.cards ADD COLUMN IF NOT EXISTS map_lon double precision',
    'ALTER TABLE public.cards ADD COLUMN IF NOT EXISTS map_label text',
    `DO $$
    BEGIN
        PERFORM pg_advisory_xact_lock(732910457);
        UPDATE public.cards
        SET map_lat = NULL, map_lon = NULL
        WHERE (map_lat IS NOT NULL AND (map_lat < -90 OR map_lat > 90))
           OR (map_lon IS NOT NULL AND (map_lon < -180 OR map_lon > 180));

        IF NOT EXISTS (
            SELECT 1
            FROM pg_constraint
            WHERE conrelid = 'public.cards'::regclass
              AND contype = 'c'
              AND (
                  conname = 'cards_map_lat_check'
                  OR pg_get_constraintdef(oid) ILIKE '%map_lat%'
              )
        ) THEN
            ALTER TABLE public.cards
                ADD CONSTRAINT cards_map_lat_check
                CHECK (map_lat IS NULL OR (map_lat >= -90 AND map_lat <= 90));
        END IF;

        IF NOT EXISTS (
            SELECT 1
            FROM pg_constraint
            WHERE conrelid = 'public.cards'::regclass
              AND contype = 'c'
              AND (
                  conname = 'cards_map_lon_check'
                  OR pg_get_constraintdef(oid) ILIKE '%map_lon%'
              )
        ) THEN
            ALTER TABLE public.cards
                ADD CONSTRAINT cards_map_lon_check
                CHECK (map_lon IS NULL OR (map_lon >= -180 AND map_lon <= 180));
        END IF;
    END $$`,
    // постоянные настройки приложения (автосгенерированные VAPID-ключи и т.п.)
    `CREATE TABLE IF NOT EXISTS public.app_settings (
        key text PRIMARY KEY,
        value text NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT NOW()
    )`,
    // персональные токены загрузки с узким scope (/api/mobile/*, iPhone / Apple Shortcuts)
    `CREATE TABLE IF NOT EXISTS public.upload_tokens (
        id uuid PRIMARY KEY,
        user_id text NOT NULL,
        token_hash text UNIQUE NOT NULL,
        label text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT NOW(),
        last_used_at timestamptz,
        expires_at timestamptz,
        revoked_at timestamptz
    )`,
    'CREATE INDEX IF NOT EXISTS idx_upload_tokens_user_revoked ON public.upload_tokens (user_id, revoked_at)',
    // подписки Web Push (VAPID)
    `CREATE TABLE IF NOT EXISTS public.push_subscriptions (
        id uuid PRIMARY KEY,
        user_id text NOT NULL,
        endpoint text UNIQUE NOT NULL,
        p256dh text NOT NULL,
        auth text NOT NULL,
        user_agent text,
        created_at timestamptz NOT NULL DEFAULT NOW(),
        updated_at timestamptz NOT NULL DEFAULT NOW()
    )`,
    'CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON public.push_subscriptions (user_id)',
    // очередь анти-спам батчинга Web Push уведомлений
    `CREATE TABLE IF NOT EXISTS public.push_notifications_queue (
        id bigserial PRIMARY KEY,
        folder_path text NOT NULL,
        uploader_user_id text NOT NULL,
        uploader_name text NOT NULL,
        photo_count integer NOT NULL DEFAULT 0 CHECK (photo_count >= 0),
        video_count integer NOT NULL DEFAULT 0 CHECK (video_count >= 0),
        family_photo_count integer NOT NULL DEFAULT 0 CHECK (family_photo_count >= 0),
        family_video_count integer NOT NULL DEFAULT 0 CHECK (family_video_count >= 0),
        notify_family boolean NOT NULL DEFAULT true,
        retry_count integer NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
        ready_at timestamptz NOT NULL,
        locked_until timestamptz,
        lease_token text,
        created_at timestamptz NOT NULL DEFAULT NOW(),
        UNIQUE (folder_path, uploader_user_id)
    )`,
    'ALTER TABLE public.push_notifications_queue ADD COLUMN IF NOT EXISTS notify_family boolean NOT NULL DEFAULT true',
    'ALTER TABLE public.push_notifications_queue ADD COLUMN IF NOT EXISTS family_photo_count integer NOT NULL DEFAULT 0 CHECK (family_photo_count >= 0)',
    'ALTER TABLE public.push_notifications_queue ADD COLUMN IF NOT EXISTS family_video_count integer NOT NULL DEFAULT 0 CHECK (family_video_count >= 0)',
    'ALTER TABLE public.push_notifications_queue ADD COLUMN IF NOT EXISTS retry_count integer NOT NULL DEFAULT 0 CHECK (retry_count >= 0)',
    'ALTER TABLE public.push_notifications_queue ADD COLUMN IF NOT EXISTS locked_until timestamptz',
    'ALTER TABLE public.push_notifications_queue ADD COLUMN IF NOT EXISTS lease_token text',
    'CREATE INDEX IF NOT EXISTS idx_push_notifications_queue_ready ON public.push_notifications_queue (ready_at)',
    'CREATE INDEX IF NOT EXISTS idx_push_notifications_queue_locked_ready ON public.push_notifications_queue (locked_until, ready_at)',
    // V5: персональные настройки категорий Web Push уведомлений (идемпотентно под advisory lock 732910460)
    `DO $$
    BEGIN
        PERFORM pg_advisory_xact_lock(732910460);

        CREATE TABLE IF NOT EXISTS public.user_push_preferences (
            user_id text PRIMARY KEY,
            new_media boolean NOT NULL DEFAULT true,
            guest_drops boolean NOT NULL DEFAULT true,
            own_uploads_done boolean NOT NULL DEFAULT true,
            captions boolean NOT NULL DEFAULT false,
            updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
    END $$`,
    'CREATE INDEX IF NOT EXISTS idx_user_push_prefs_captions ON public.user_push_preferences (user_id) WHERE captions = true',
    // время последнего просмотра альбома пользователем (бейджи «+N новых»)
    `CREATE TABLE IF NOT EXISTS public.user_album_views (
        user_id text NOT NULL,
        folder_path text NOT NULL,
        last_viewed_at timestamptz NOT NULL DEFAULT NOW(),
        PRIMARY KEY (user_id, folder_path)
    )`,
    // журнал идемпотентности пост-S3 DB-переименований (reorder / sort-by-date)
    `CREATE TABLE IF NOT EXISTS public.applied_rename_jobs (
        job_id text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    'CREATE INDEX IF NOT EXISTS idx_applied_rename_jobs_applied_at ON public.applied_rename_jobs (applied_at)',
];

let schemaPromise = null;

// backend и worker стартуют одновременно: дополнительный retry на случай
// гонок при внешнем DDL или временных блокировках
const CONCURRENT_DDL_CODES = new Set([
    '23505',
    '42P07',
    '42701',
    '42704',
    '42710',
    '40P01',
]);

async function runMigration(queryFn, sql) {
    for (let attempt = 1; ; attempt += 1) {
        try {
            await queryFn(sql);
            return;
        } catch (err) {
            if (attempt >= 3 || !CONCURRENT_DDL_CODES.has(err.code)) {
                throw err;
            }
            await new Promise((resolve) => {
                setTimeout(resolve, 300 * attempt);
            });
        }
    }
}

export async function runAllMigrations(deps = {}) {
    const dbPool = deps.pool || pool;
    const migrations = Array.isArray(deps.migrations)
        ? deps.migrations
        : MIGRATIONS;

    if (!deps.pool && Object.prototype.hasOwnProperty.call(dbPool, 'query')) {
        for (const sql of migrations) {
            await runMigration((q) => dbPool.query(q), sql);
        }
        return;
    }

    const client = await dbPool.connect();
    let locked = false;
    let timeoutChanged = false;
    let releaseWithDestroy = false;
    try {
        // USERSET-параметр (работает под обычным PG_APP_USER без прав суперпользователя):
        // даёт DDL/индексам на крупных галереях 120s вместо глобальных 15s statement_timeout.
        await client.query(
            `SET statement_timeout = '${SCHEMA_STATEMENT_TIMEOUT_MS}'`,
        );
        timeoutChanged = true;
        await client.query('SELECT pg_advisory_lock($1)', [
            SCHEMA_MIGRATION_LOCK_ID,
        ]);
        locked = true;
        for (const sql of migrations) {
            await runMigration((q) => client.query(q), sql);
        }
    } finally {
        if (locked) {
            try {
                await client.query('SELECT pg_advisory_unlock($1)', [
                    SCHEMA_MIGRATION_LOCK_ID,
                ]);
            } catch {
                // Уничтожаем клиент, чтобы PostgreSQL немедленно сбросил session advisory lock
                releaseWithDestroy = true;
            }
        }
        if (timeoutChanged) {
            try {
                await client.query('RESET statement_timeout');
            } catch {
                // Уничтожаем клиент, чтобы в пул не вернулась сессия с изменённым statement_timeout
                releaseWithDestroy = true;
            }
        }
        client.release(releaseWithDestroy);
    }
}

export function ensureSchema() {
    if (!schemaPromise) {
        schemaPromise = runAllMigrations().catch((err) => {
            schemaPromise = null;
            throw err;
        });
    }
    return schemaPromise;
}
