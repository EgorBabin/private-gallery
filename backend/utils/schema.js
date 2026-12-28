import pool from '../db.js';

// Миграции для уже работающих баз: db/init выполняется только при первом
// создании базы, поэтому новые таблицы и колонки добавляются здесь.
// Все команды идемпотентны и выполняются под единой advisory-блокировкой,
// чтобы одновременный старт backend и photo-worker не устраивал DDL-гонки.

const SCHEMA_MIGRATION_LOCK_ID = 732910450;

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
        height integer NOT NULL CHECK (height > 0)
    )`,
    'ALTER TABLE public.media_dimensions ADD COLUMN IF NOT EXISTS duration_sec integer',
    'ALTER TABLE public.media_dimensions ADD COLUMN IF NOT EXISTS taken_at timestamptz',
    'ALTER TABLE public.media_dimensions ADD COLUMN IF NOT EXISTS camera_model text',
    'ALTER TABLE public.media_dimensions ADD COLUMN IF NOT EXISTS file_size bigint',
    'ALTER TABLE public.media_dimensions ADD COLUMN IF NOT EXISTS content_hash text',
    'CREATE INDEX IF NOT EXISTS idx_media_dimensions_hash ON public.media_dimensions (content_hash) WHERE content_hash IS NOT NULL',
    // метаданные по уникальному preview_key (без коллизий одинаковых обложек видео и с изоляцией по folder_path)
    `CREATE TABLE IF NOT EXISTS public.media_metadata (
        preview_key text PRIMARY KEY,
        folder_path text NOT NULL,
        etag text,
        duration_sec integer,
        taken_at timestamptz,
        camera_model text,
        file_size bigint,
        content_hash text,
        created_at timestamptz NOT NULL DEFAULT NOW()
    )`,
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
    'CREATE INDEX IF NOT EXISTS idx_media_metadata_folder_hash ON public.media_metadata (folder_path, content_hash) WHERE content_hash IS NOT NULL',
    'CREATE INDEX IF NOT EXISTS idx_media_metadata_folder_created ON public.media_metadata (folder_path, created_at DESC)',
    // временные гостевые read-only ссылки на альбомы
    `CREATE TABLE IF NOT EXISTS public.share_links (
        id uuid PRIMARY KEY,
        token_hash text UNIQUE NOT NULL,
        folder_path text NOT NULL,
        created_by text NOT NULL,
        created_by_user_id integer,
        label text,
        allow_download boolean NOT NULL DEFAULT false,
        expires_at timestamptz NOT NULL,
        revoked_at timestamptz,
        views_count integer NOT NULL DEFAULT 0 CHECK (views_count >= 0),
        created_at timestamptz NOT NULL DEFAULT NOW()
    )`,
    'ALTER TABLE public.share_links ADD COLUMN IF NOT EXISTS created_by_user_id integer',
    'CREATE INDEX IF NOT EXISTS idx_share_links_folder_active ON public.share_links (folder_path, revoked_at, expires_at)',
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
        file_size bigint NOT NULL,
        part_size integer NOT NULL,
        total_parts integer NOT NULL,
        uploaded_parts jsonb NOT NULL DEFAULT '{}'::jsonb,
        status text NOT NULL DEFAULT 'active',
        created_at timestamptz NOT NULL DEFAULT NOW(),
        updated_at timestamptz NOT NULL DEFAULT NOW(),
        expires_at timestamptz NOT NULL
    )`,
    'CREATE INDEX IF NOT EXISTS idx_upload_sessions_status_expires ON public.upload_sessions (status, expires_at)',
    'CREATE INDEX IF NOT EXISTS idx_upload_sessions_user_status ON public.upload_sessions (user_id, status)',
    'ALTER TABLE public.upload_sessions ADD COLUMN IF NOT EXISTS notify_family boolean NOT NULL DEFAULT true',
    'ALTER TABLE public.upload_sessions ADD COLUMN IF NOT EXISTS part1_validated boolean NOT NULL DEFAULT false',
    // fencing token на очереди фоновых задач (если таблица jobs уже создана)
    'ALTER TABLE IF EXISTS public.jobs ADD COLUMN IF NOT EXISTS lock_token text',
    // время последней загрузки медиа в альбом (для бейджей «Недавно добавлено» и iPhone Shortcuts defaultAlbum)
    'ALTER TABLE public.cards ADD COLUMN IF NOT EXISTS last_upload_at timestamptz',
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
        photo_count integer NOT NULL DEFAULT 0,
        video_count integer NOT NULL DEFAULT 0,
        family_photo_count integer NOT NULL DEFAULT 0,
        family_video_count integer NOT NULL DEFAULT 0,
        notify_family boolean NOT NULL DEFAULT true,
        retry_count integer NOT NULL DEFAULT 0,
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
    // время последнего просмотра альбома пользователем (бейджи «+N новых»)
    `CREATE TABLE IF NOT EXISTS public.user_album_views (
        user_id text NOT NULL,
        folder_path text NOT NULL,
        last_viewed_at timestamptz NOT NULL DEFAULT NOW(),
        PRIMARY KEY (user_id, folder_path)
    )`,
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

async function runAllMigrations() {
    if (Object.prototype.hasOwnProperty.call(pool, 'query')) {
        for (const sql of MIGRATIONS) {
            await runMigration((q) => pool.query(q), sql);
        }
        return;
    }

    const client = await pool.connect();
    let locked = false;
    try {
        await client.query('SELECT pg_advisory_lock($1)', [
            SCHEMA_MIGRATION_LOCK_ID,
        ]);
        locked = true;
        for (const sql of MIGRATIONS) {
            await runMigration((q) => client.query(q), sql);
        }
    } finally {
        if (locked) {
            await client
                .query('SELECT pg_advisory_unlock($1)', [
                    SCHEMA_MIGRATION_LOCK_ID,
                ])
                .catch(() => {});
        }
        client.release();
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
