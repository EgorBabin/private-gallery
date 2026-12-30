#!/usr/bin/env bash
set -euo pipefail

: "${POSTGRES_USER:?POSTGRES_USER is required}"
: "${POSTGRES_DB:?POSTGRES_DB is required}"
: "${APP_INIT_USERNAME:?APP_INIT_USERNAME is required}"

trim() {
  local val="$1"
  val="${val#"${val%%[![:space:]]*}"}"
  val="${val%"${val##*[![:space:]]}"}"
  printf '%s' "$val"
}

username="$(trim "$APP_INIT_USERNAME")"
if [ -z "$username" ]; then
  echo "ERROR: APP_INIT_USERNAME must not be empty" >&2
  exit 1
fi

role="$(trim "${APP_INIT_ROLE:-user}")"
role="${role,,}"
case "$role" in
  user|editor|admin) ;;
  *)
    echo "ERROR: APP_INIT_ROLE must be one of user, editor, admin (got: '${role}')" >&2
    exit 1
    ;;
esac

is_active="$(trim "${APP_INIT_IS_ACTIVE:-true}")"
is_active="${is_active,,}"
case "$is_active" in
  true|false) ;;
  *)
    echo "ERROR: APP_INIT_IS_ACTIVE must be 'true' or 'false' (got: '${is_active}')" >&2
    exit 1
    ;;
esac

telegram_id="$(trim "${APP_INIT_TG_ID:-}")"

# Normalize APP_INIT_EMAIL (trim, drop blanks, lowercase) into a comma-separated list
emails_csv=""
if [ -n "${APP_INIT_EMAIL:-}" ]; then
  IFS=',' read -r -a _emails <<< "$APP_INIT_EMAIL"
  for e in "${_emails[@]}"; do
    e="$(trim "$e")"
    e="${e,,}"
    if [ -z "$e" ]; then
      continue
    fi
    if [ -z "$emails_csv" ]; then
      emails_csv="$e"
    else
      emails_csv="${emails_csv},${e}"
    fi
  done
fi

psql -v ON_ERROR_STOP=1 \
  -U "$POSTGRES_USER" \
  -d "$POSTGRES_DB" \
  -v username="$username" \
  -v emails_csv="$emails_csv" \
  -v is_active="$is_active" \
  -v role="$role" \
  -v telegram_id="$telegram_id" <<'SQL'
INSERT INTO public.users (username, email, created_at, is_active, role, telegramID)
VALUES (
  :'username',
  CASE
    WHEN :'emails_csv' = '' THEN ARRAY[]::text[]
    ELSE string_to_array(:'emails_csv', ',')
  END,
  now(),
  :'is_active'::boolean,
  :'role',
  NULLIF(:'telegram_id', '')
)
ON CONFLICT (username) DO UPDATE
  SET email = EXCLUDED.email,
      is_active = EXCLUDED.is_active,
      role = EXCLUDED.role,
      telegramID = EXCLUDED.telegramID;
SQL

# Optional least-privilege non-superuser DB role for runtime backend/photo-worker
app_db_user="$(trim "${PG_APP_USER:-}")"
app_db_password="${PG_APP_PASSWORD:-}"
if [ -n "$app_db_user" ] && [ "$app_db_user" != "$POSTGRES_USER" ]; then
  if [[ ! "$app_db_user" =~ ^[a-z_][a-z0-9_]{0,62}$ ]]; then
    echo "ERROR: PG_APP_USER must match ^[a-z_][a-z0-9_]{0,62}$" >&2
    exit 1
  fi
  if [ -z "$app_db_password" ]; then
    echo "ERROR: PG_APP_PASSWORD is required when PG_APP_USER is set" >&2
    exit 1
  fi

  PG_APP_PASSWORD="$app_db_password" psql -v ON_ERROR_STOP=1 \
    -U "$POSTGRES_USER" \
    -d "$POSTGRES_DB" \
    -v pg_db="$POSTGRES_DB" \
    -v app_user="$app_db_user" <<'SQL'
\getenv app_password PG_APP_PASSWORD
SELECT format(
  'CREATE ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD %L',
  :'app_user',
  :'app_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'app_user')
\gexec

SELECT format(
  'ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD %L',
  :'app_user',
  :'app_password'
)
\gexec

GRANT CONNECT ON DATABASE :"pg_db" TO :"app_user";
GRANT USAGE, CREATE ON SCHEMA public TO :"app_user";

SELECT format('ALTER TABLE public.%I OWNER TO %I', tablename, :'app_user')
FROM pg_tables
WHERE schemaname = 'public' AND tableowner <> :'app_user'
\gexec

SELECT format('ALTER SEQUENCE public.%I OWNER TO %I', sequencename, :'app_user')
FROM pg_sequences
WHERE schemaname = 'public' AND sequenceowner <> :'app_user'
\gexec

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO :"app_user";
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO :"app_user";
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO :"app_user";
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO :"app_user";
SQL
fi
