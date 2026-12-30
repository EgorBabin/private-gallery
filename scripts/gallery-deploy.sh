#!/usr/bin/env bash
# ==============================================================================
# gallery-deploy.sh — Install, update, back up, restore, and inspect Private Gallery
#
# Usage:
#   bash gallery-deploy.sh                    — interactive menu
#   bash gallery-deploy.sh install            — install Docker, clone repo, prepare .env, start
#   bash gallery-deploy.sh update             — optional backup, git pull, pull/build, up -d, prune
#   bash gallery-deploy.sh backup             — PostgreSQL dump to ~/backups/ with gzip verification & rotation
#   bash gallery-deploy.sh restore [file]     — restore PostgreSQL from a verified backup
#   bash gallery-deploy.sh backup-s3          — trigger an immediate PostgreSQL backup to S3 via photo-worker
#   bash gallery-deploy.sh restore-s3 [name]  — download/decrypt backup from S3 via photo-worker and restore safely
#   bash gallery-deploy.sh status             — check containers, healthchecks, Caddy logs, .env perms, disk
#
# Notes:
#   - Run as a regular sudo user (e.g. created by server-security.sh), NOT as root.
#   - On first install it copies .env.example to .env (mode 600), auto-generates
#     SESSION_SECRET, PG_PASSWORD, REDIS_PASSWORD, VAPID_ENCRYPTION_KEY, and
#     DB_BACKUP_ENCRYPTION_KEY, and opens .env in your editor so you can fill in
#     domain/S3/OAuth settings.
# ==============================================================================

set -Eeuo pipefail

# --- Default configuration (overridable via environment variables) ------------
REPO_URL="${REPO_URL:-https://github.com/EgorBabin/private-gallery.git}"
BACKUP_DIR="${BACKUP_DIR:-${HOME}/backups}"
BACKUP_KEEP="${BACKUP_KEEP:-14}"

detect_default_project_dir() {
  local script_dir=""
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if [[ -f "${script_dir}/../docker-compose.yaml" ]]; then
    (cd "${script_dir}/.." && pwd)
  else
    printf '%s' "${HOME}/private-gallery"
  fi
}

resolve_abs_path() {
  local target="$1"
  [[ -n "$target" ]] || return 0
  if [[ "$target" == "~" ]]; then
    target="$HOME"
  elif [[ "$target" == "~/"* ]]; then
    target="${HOME}/${target#\~/}"
  fi
  if command -v realpath >/dev/null 2>&1; then
    if realpath -m -- "$target" 2>/dev/null; then
      return 0
    fi
    if [[ -e "$target" ]] && realpath -- "$target" 2>/dev/null; then
      return 0
    fi
  fi
  if [[ -d "$target" ]]; then
    (cd -- "$target" && pwd -P)
  else
    local dir_part=""
    local base_part=""
    dir_part="$(dirname -- "$target")"
    base_part="$(basename -- "$target")"
    if [[ -d "$dir_part" ]]; then
      printf '%s/%s\n' "$(cd -- "$dir_part" && pwd -P)" "$base_part"
    elif [[ "$target" == /* ]]; then
      printf '%s\n' "$target"
    else
      printf '%s/%s\n' "$(pwd -P)" "$target"
    fi
  fi
}

PROJECT_DIR="$(resolve_abs_path "${PROJECT_DIR:-$(detect_default_project_dir)}")"

# --- Colors & logging ---------------------------------------------------------
if [[ -t 1 ]]; then
  C_RESET='\033[0m'
  C_BOLD='\033[1m'
  C_RED='\033[0;31m'
  C_GREEN='\033[0;32m'
  C_YELLOW='\033[1;33m'
  C_BLUE='\033[0;34m'
  C_CYAN='\033[0;36m'
else
  C_RESET='' C_BOLD='' C_RED='' C_GREEN='' C_YELLOW='' C_BLUE='' C_CYAN=''
fi

info()    { printf "${C_BLUE}[INFO]${C_RESET} %s\n" "$*"; }
ok()      { printf "${C_GREEN}[ OK ]${C_RESET} %s\n" "$*"; }
warn()    { printf "${C_YELLOW}[WARN]${C_RESET} %s\n" "$*"; }
err()     { printf "${C_RED}[ERR ]${C_RESET} %s\n" "$*" >&2; }
section() { printf "\n${C_BOLD}${C_CYAN}==> %s${C_RESET}\n" "$*"; }

# --- Global state -------------------------------------------------------------
TMP_FILES=()
DOCKER_NEEDS_RELOGIN=false
CHECKS_PASSED=0
CHECKS_WARNED=0
CHECKS_FAILED=0

cleanup() {
  local f=""
  for f in "${TMP_FILES[@]:-}"; do
    if [[ -n "$f" && -f "$f" ]]; then
      rm -f "$f"
    fi
  done
}

on_error() {
  local exit_code=$?
  local line_no=$1
  err "Script aborted on line ${line_no} (exit code: ${exit_code})."
  exit "$exit_code"
}
trap cleanup EXIT
trap 'on_error $LINENO' ERR

# --- Helper functions ---------------------------------------------------------
prompt_read() {
  local prompt_text="$1"
  local var_name="$2"
  local default_val="${3:-}"
  local input=""

  if [[ -n "$default_val" ]]; then
    printf "%s [%s]: " "$prompt_text" "$default_val" >/dev/tty
  else
    printf "%s: " "$prompt_text" >/dev/tty
  fi

  IFS= read -r input </dev/tty || true
  if [[ -z "$input" ]]; then
    input="$default_val"
  fi
  printf -v "$var_name" '%s' "$input"
}

prompt_yes_no() {
  local prompt_text="$1"
  local default_ans="${2:-y}"
  local hint="[Y/n]"
  [[ "${default_ans,,}" == "n" ]] && hint="[y/N]"

  local answer=""
  while true; do
    printf "%s %s: " "$prompt_text" "$hint" >/dev/tty
    IFS= read -r answer </dev/tty || true
    answer="${answer:-$default_ans}"
    case "${answer,,}" in
      y|yes) return 0 ;;
      n|no)  return 1 ;;
      *) warn "Please enter y (yes) or n (no)." ;;
    esac
  done
}

open_in_editor() {
  local target_file="$1"
  local editor_str="${EDITOR:-nano}"
  local editor_cmd=()
  read -r -a editor_cmd <<< "$editor_str"

  if [[ "${#editor_cmd[@]}" -eq 0 ]]; then
    editor_cmd=(nano)
  fi
  if [[ "${editor_cmd[0]}" == "nano" ]] && ! command -v nano >/dev/null 2>&1; then
    sudo DEBIAN_FRONTEND=noninteractive apt-get install -y nano
  fi

  "${editor_cmd[@]}" "$target_file" </dev/tty >/dev/tty
}

record_check() {
  local status="$1"
  local label="$2"
  local detail="${3:-}"
  case "$status" in
    OK)   CHECKS_PASSED=$((CHECKS_PASSED + 1)); ok "${label}${detail:+ — $detail}" ;;
    WARN) CHECKS_WARNED=$((CHECKS_WARNED + 1)); warn "${label}${detail:+ — $detail}" ;;
    FAIL) CHECKS_FAILED=$((CHECKS_FAILED + 1)); err "${label}${detail:+ — $detail}" ;;
  esac
}

is_private_ipv4() {
  local ip="$1"
  [[ "$ip" =~ ^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[0-1])\.|100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\.) ]]
}

detect_public_ip() {
  local ip=""
  if command -v ip >/dev/null 2>&1; then
    ip="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src") {print $(i+1); exit}}' || true)"
  fi
  if [[ -z "$ip" ]]; then
    ip="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
  fi
  if [[ -z "$ip" ]] || is_private_ipv4 "$ip"; then
    if command -v curl >/dev/null 2>&1; then
      local ext_ip=""
      ext_ip="$(curl -4 -fsS --max-time 3 https://api.ipify.org 2>/dev/null || true)"
      if [[ "$ext_ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
        ip="$ext_ip"
      fi
    fi
  fi
  printf '%s' "$ip"
}

require_non_root() {
  if [[ "${EUID}" -eq 0 ]]; then
    err "Do not run gallery-deploy.sh as root."
    err "Sign in as your regular sudo user (e.g. ssh deploy@<ip>) and run: bash $0"
    exit 1
  fi
  if ! command -v sudo >/dev/null 2>&1; then
    err "sudo not found. Run server-security.sh first."
    exit 1
  fi
}

# Wrapper for docker: uses docker directly if the user has permissions,
# otherwise transparently runs via sudo docker.
run_docker() {
  if docker info >/dev/null 2>&1; then
    docker "$@"
  else
    sudo docker "$@"
  fi
}

# Safely read a key from .env without executing shell code (never uses source)
read_env_value() {
  local env_file="$1"
  local key="$2"
  [[ -f "$env_file" ]] || return 0
  awk -v k="$key" '
    { sub(/\r$/, "") }
    /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
    {
      idx = index($0, "=")
      if (idx == 0) next
      name = substr($0, 1, idx - 1)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", name)
      if (name == k) {
        val = substr($0, idx + 1)
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", val)
        if (val ~ /^".*"$/ || val ~ /^'\''.*'\''$/) {
          val = substr(val, 2, length(val) - 2)
        } else {
          sub(/(^|[[:space:]]+)#.*$/, "", val)
          gsub(/[[:space:]]+$/, "", val)
        }
        print val
        exit
      }
    }
  ' "$env_file"
}

# Populate a secret key in .env ONLY if it is missing, commented-out empty, empty,
# or still a template placeholder. Preserves any existing real user-configured secret.
ensure_env_secret() {
  local env_file="$1"
  local key="$2"
  local secret_val="$3"
  local tmp_file=""
  local replaced="0"
  local found_active="0"
  local has_active="0"
  local env_dir=""
  env_dir="$(dirname "$env_file")"

  # Pre-check whether an active (uncommented) assignment already exists anywhere
  # in the file so a commented `# KEY=` above it is NEVER uncommented into a duplicate.
  if grep -Eq "^[[:space:]]*${key}[[:space:]]*=" "$env_file"; then
    has_active="1"
  fi

  tmp_file="$(mktemp "${env_dir}/.env.tmp.XXXXXX")"
  TMP_FILES+=("$tmp_file")
  chmod 600 "$tmp_file"

  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    if [[ "$line" =~ ^[[:space:]]*${key}[[:space:]]*=(.*)$ ]]; then
      found_active="1"
      local current_val="${BASH_REMATCH[1]}"
      local trimmed="${current_val#"${current_val%%[![:space:]]*}"}"
      trimmed="${trimmed%"${trimmed##*[![:space:]]}"}"
      trimmed="${trimmed#\"}"
      trimmed="${trimmed%\"}"
      trimmed="${trimmed#\'}"
      trimmed="${trimmed%\'}"

      if [[ -z "$trimmed" || "${trimmed,,}" =~ ^(change|replace|your|example|secret|password|todo|xxx|<) ]]; then
        printf '%s=%s\n' "$key" "$secret_val" >> "$tmp_file"
        replaced="1"
      else
        printf '%s\n' "$line" >> "$tmp_file"
      fi
    elif [[ "$has_active" == "0" && "$replaced" == "0" && "$found_active" == "0" && "$line" =~ ^[[:space:]]*#[[:space:]]*${key}[[:space:]]*=[[:space:]]*$ ]]; then
      printf '%s=%s\n' "$key" "$secret_val" >> "$tmp_file"
      found_active="1"
      replaced="1"
    else
      printf '%s\n' "$line" >> "$tmp_file"
    fi
  done < "$env_file"

  if [[ "$found_active" == "0" ]]; then
    printf '\n%s=%s\n' "$key" "$secret_val" >> "$tmp_file"
    replaced="1"
  fi

  mv "$tmp_file" "$env_file"
  chmod 600 "$env_file"

  [[ "$replaced" == "1" ]]
}

# --- Install steps ------------------------------------------------------------
step_install_docker() {
  section "1/5. Checking and installing Docker"

  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    ok "Docker already installed: $(docker -v)"
    ok "Docker Compose: $(docker compose version)"
  else
    if [[ ! -f /etc/os-release ]]; then
      err "/etc/os-release not found — cannot detect OS."
      exit 1
    fi
    # shellcheck disable=SC1091
    . /etc/os-release
    local os_id="${ID:-}"
    local codename="${UBUNTU_CODENAME:-${VERSION_CODENAME:-}}"

    case "$os_id" in
      ubuntu|debian) ;;
      *)
        err "Only Ubuntu and Debian are supported (detected: ${PRETTY_NAME:-$os_id})."
        exit 1
        ;;
    esac

    if [[ -z "$codename" ]]; then
      err "Could not detect release codename (VERSION_CODENAME) in /etc/os-release."
      exit 1
    fi

    # Prevent APT Signed-By conflicts if a legacy docker.list already exists on the host
    if [[ -f /etc/apt/sources.list.d/docker.list ]]; then
      warn "Legacy /etc/apt/sources.list.d/docker.list detected — moving to /etc/apt/docker.list.bak to avoid Signed-By conflicts."
      sudo mv /etc/apt/sources.list.d/docker.list /etc/apt/docker.list.bak
    fi

    info "Installing official Docker CE for ${os_id} (${codename})..."
    sudo DEBIAN_FRONTEND=noninteractive apt-get update -y
    sudo DEBIAN_FRONTEND=noninteractive apt-get install -y ca-certificates curl git openssl
    sudo install -m 0755 -d /etc/apt/keyrings
    sudo curl -fsSL "https://download.docker.com/linux/${os_id}/gpg" -o /etc/apt/keyrings/docker.asc
    sudo chmod a+r /etc/apt/keyrings/docker.asc

    local arch=""
    arch="$(dpkg --print-architecture)"
    sudo tee /etc/apt/sources.list.d/docker.sources >/dev/null <<EOF
Types: deb
URIs: https://download.docker.com/linux/${os_id}
Suites: ${codename}
Components: stable
Architectures: ${arch}
Signed-By: /etc/apt/keyrings/docker.asc
EOF

    sudo DEBIAN_FRONTEND=noninteractive apt-get update -y
    sudo DEBIAN_FRONTEND=noninteractive apt-get install -y \
      docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
    ok "Docker installed: $(docker -v)"
  fi

  sudo systemctl enable --now docker
  if systemctl is-enabled --quiet docker && systemctl is-active --quiet docker; then
    ok "Docker service is enabled and active."
  else
    err "Docker service failed to start."
    exit 1
  fi
}

step_setup_docker_group() {
  section "2/5. Docker permissions"
  if id -nG "$USER" | grep -qw docker; then
    ok "User '${USER}' is already in the docker group."
    return 0
  fi

  warn "Adding '${USER}' to the 'docker' group grants passwordless root-equivalent access on this host"
  warn "(bypassing the sudo password created by server-security.sh if your SSH key is compromised)."
  if prompt_yes_no "Add '${USER}' to the 'docker' group anyway? (No = safer, uses 'sudo docker')" "n"; then
    sudo usermod -aG docker "$USER"
    DOCKER_NEEDS_RELOGIN=true
    ok "User '${USER}' added to the docker group."
    info "This session will run docker via sudo; reconnect over SSH afterward to use docker directly."
  else
    ok "Keeping '${USER}' out of the docker group (commands will run via 'sudo docker')."
  fi
}

step_clone_repo() {
  section "3/5. Private Gallery repository"
  if ! command -v git >/dev/null 2>&1; then
    sudo DEBIAN_FRONTEND=noninteractive apt-get update -y
    sudo DEBIAN_FRONTEND=noninteractive apt-get install -y git
  fi

  if [[ -d "${PROJECT_DIR}/.git" ]]; then
    ok "Repository already exists at ${PROJECT_DIR}."
    if prompt_yes_no "Pull latest changes (git pull --ff-only)?" "y"; then
      git -C "$PROJECT_DIR" pull --ff-only
      ok "Repository updated."
    fi
  elif [[ -d "$PROJECT_DIR" ]]; then
    err "Directory ${PROJECT_DIR} exists but is not a git repository. Please resolve it manually."
    exit 1
  else
    info "Cloning ${REPO_URL} -> ${PROJECT_DIR}..."
    git clone "$REPO_URL" "$PROJECT_DIR"
    ok "Repository cloned."
  fi
}

ensure_runtime_secrets_in_env() {
  local env_file="$1"
  local include_pg="${2:-false}"
  local secret_val=""

  secret_val="$(openssl rand -hex 32)"
  if ensure_env_secret "$env_file" "SESSION_SECRET" "$secret_val"; then
    ok "Generated and populated SESSION_SECRET in .env."
  fi

  if [[ "$include_pg" == "true" ]]; then
    secret_val="$(openssl rand -hex 32)"
    if ensure_env_secret "$env_file" "PG_PASSWORD" "$secret_val"; then
      ok "Generated and populated PG_PASSWORD in .env (before first DB init)."
    fi
  fi

  secret_val="$(openssl rand -hex 32)"
  if ensure_env_secret "$env_file" "REDIS_PASSWORD" "$secret_val"; then
    ok "Generated and populated REDIS_PASSWORD in .env."
  fi

  secret_val="$(openssl rand -hex 32)"
  if ensure_env_secret "$env_file" "VAPID_ENCRYPTION_KEY" "$secret_val"; then
    ok "Generated and populated VAPID_ENCRYPTION_KEY in .env."
  fi

  secret_val="$(openssl rand -hex 32)"
  if ensure_env_secret "$env_file" "DB_BACKUP_ENCRYPTION_KEY" "$secret_val"; then
    ok "Generated and populated DB_BACKUP_ENCRYPTION_KEY in .env."
  fi

  unset secret_val
}

step_prepare_env() {
  section "4/5. Preparing .env (manual configuration)"
  local env_file="${PROJECT_DIR}/.env"
  local env_example="${PROJECT_DIR}/.env.example"

  if [[ -f "$env_file" ]]; then
    chmod 600 "$env_file"
    ok "${env_file} already exists — preserving it (mode 600 verified)."
    ensure_runtime_secrets_in_env "$env_file" "false"
    warn "Remember: PG_PASSWORD cannot simply be changed in .env after PostgreSQL initializes its volume."
    if prompt_yes_no "Open ${env_file} in editor to review settings?" "n"; then
      open_in_editor "$env_file"
      chmod 600 "$env_file"
    fi
    return 0
  fi

  if [[ ! -f "$env_example" ]]; then
    err "${env_example} not found in ${PROJECT_DIR}."
    exit 1
  fi

  install -m 600 "$env_example" "$env_file"
  ensure_runtime_secrets_in_env "$env_file" "true"

  ok "Created ${env_file} from .env.example (mode 600)."

  local key=""
  for key in SESSION_SECRET PG_PASSWORD REDIS_PASSWORD VAPID_ENCRYPTION_KEY DB_BACKUP_ENCRYPTION_KEY; do
    local current=""
    current="$(read_env_value "$env_file" "$key")"
    if [[ -z "$current" || "${current,,}" =~ ^(change|replace|your|example|secret|password|todo|xxx|<) ]]; then
      warn "${key} could not be auto-populated — generate manually with: openssl rand -hex 32"
    fi
  done

  printf "\n${C_BOLD}Review and fill in these values manually in %s:${C_RESET}\n" "$env_file"
  printf "  - SERVER_NAME, LE_EMAIL, FRONTEND_URL, APP_NAME, DEFAULT_LANGUAGE, VITE_DOMAIN\n"
  printf "  - S3_BUCKET, S3_REGION, S3_ENDPOINT, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_PUBLIC_ORIGIN\n"
  printf "  - APP_INIT_USERNAME, APP_INIT_EMAIL, APP_INIT_ROLE, APP_INIT_TG_ID\n"
  printf "  - GOOGLE_* / YANDEX_* / TG_BOT_TOKEN (and optional TG_CHAT_ID for alerts)\n\n"

  if prompt_yes_no "Open ${env_file} in editor right now?" "y"; then
    open_in_editor "$env_file"
    chmod 600 "$env_file"
  else
    info "You can edit it later with: nano ${env_file}"
  fi
}

check_dns_before_launch() {
  local env_file="${PROJECT_DIR}/.env"
  local server_name=""
  server_name="$(read_env_value "$env_file" "SERVER_NAME")"

  if [[ -z "$server_name" ]]; then
    warn "SERVER_NAME is empty in .env — skipping DNS A-record check."
    return 0
  fi

  local domain="${server_name#http://}"
  domain="${domain#https://}"
  domain="${domain%%/*}"
  domain="${domain%%:*}"

  if [[ "$domain" == "example.com" ]]; then
    warn "SERVER_NAME is still set to the placeholder 'example.com' in .env."
    return 0
  fi

  if [[ "$domain" == "localhost" || "$domain" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    info "SERVER_NAME=${domain} (local address or IP — skipping DNS check)."
    return 0
  fi

  local server_ip=""
  server_ip="$(detect_public_ip)"
  local resolved_ips=""
  resolved_ips="$(getent ahostsv4 "$domain" 2>/dev/null | awk '{print $1}' | sort -u | tr '\n' ' ' || true)"

  if [[ -n "$server_ip" && " ${resolved_ips} " == *" ${server_ip} "* ]]; then
    ok "DNS A-record ${domain} -> ${server_ip} matches this server's IP."
  else
    warn "DNS A-record for '${domain}' (${resolved_ips:-not found}) does NOT match this server's IP (${server_ip:-unknown})."
    warn "Caddy will not be able to issue a Let's Encrypt certificate until the A-record propagates."
  fi
}

# Wait until all running services pass their Docker healthchecks (up to 45s)
wait_for_compose_healthy() {
  local max_wait="${1:-45}"
  local elapsed=0
  info "Waiting for containers and healthchecks (up to ${max_wait}s)..."

  while (( elapsed < max_wait )); do
    local starting_cnt=0
    local bad_cnt=0
    local total_cnt=0
    local name="" state="" health="" status=""

    while IFS='|' read -r name state health status; do
      [[ -z "$name" ]] && continue
      total_cnt=$((total_cnt + 1))
      if [[ "$state" != "running" ]]; then
        bad_cnt=$((bad_cnt + 1))
      elif [[ "$health" == "unhealthy" ]]; then
        bad_cnt=$((bad_cnt + 1))
      elif [[ "$health" == "starting" ]]; then
        starting_cnt=$((starting_cnt + 1))
      fi
    done < <(cd "$PROJECT_DIR" && run_docker compose ps -a --format '{{.Name}}|{{.State}}|{{.Health}}|{{.Status}}' 2>/dev/null || true)

    if (( total_cnt > 0 && bad_cnt == 0 && starting_cnt == 0 )); then
      return 0
    fi
    sleep 3
    elapsed=$((elapsed + 3))
  done
  return 0
}

verify_compose_health() {
  section "Health check for Private Gallery"
  CHECKS_PASSED=0
  CHECKS_WARNED=0
  CHECKS_FAILED=0

  local env_file="${PROJECT_DIR}/.env"
  if [[ -f "$env_file" ]]; then
    local perm=""
    perm="$(stat -c '%a' "$env_file" 2>/dev/null || echo '???')"
    if [[ "$perm" == "600" ]]; then
      record_check OK ".env permissions" "600"
    else
      record_check WARN ".env permissions" "currently ${perm}, recommended: chmod 600 ${env_file}"
    fi

    local s3_origin=""
    s3_origin="$(read_env_value "$env_file" "S3_PUBLIC_ORIGIN")"
    if [[ -z "$s3_origin" ]]; then
      record_check WARN "S3_PUBLIC_ORIGIN" "not set — Caddy CSP falls back to wildcard 'https:' (set S3_PUBLIC_ORIGIN in .env)"
    elif [[ "$s3_origin" == */ ]]; then
      record_check WARN "S3_PUBLIC_ORIGIN" "ends with trailing '/' ('${s3_origin}') — remove trailing slash for clean CSP origin matching"
    else
      record_check OK "S3_PUBLIC_ORIGIN" "$s3_origin"
    fi

    local redis_pw=""
    redis_pw="$(read_env_value "$env_file" "REDIS_PASSWORD")"
    if [[ -z "$redis_pw" ]]; then
      record_check WARN "REDIS_PASSWORD" "empty — Redis authentication is disabled"
    else
      record_check OK "REDIS_PASSWORD" "configured"
    fi
  else
    record_check FAIL ".env file" "missing in ${PROJECT_DIR}"
  fi

  if systemctl is-active --quiet docker; then
    record_check OK "Docker service" "$(docker -v)"
  else
    record_check FAIL "Docker service" "not active"
  fi

  info "Container status (docker compose ps -a):"
  (
    cd "$PROJECT_DIR"
    run_docker compose ps -a
  )

  local total_cnt=0
  local bad_cnt=0
  local starting_cnt=0
  local name="" state="" health="" status=""
  while IFS='|' read -r name state health status; do
    [[ -z "$name" ]] && continue
    total_cnt=$((total_cnt + 1))
    if [[ "$state" != "running" ]]; then
      bad_cnt=$((bad_cnt + 1))
      err "  ${name}: state=${state} (${status})"
    elif [[ "$health" == "unhealthy" ]]; then
      bad_cnt=$((bad_cnt + 1))
      err "  ${name}: health=unhealthy (${status})"
    elif [[ "$health" == "starting" ]]; then
      starting_cnt=$((starting_cnt + 1))
      warn "  ${name}: health=starting (${status})"
    fi
  done < <(cd "$PROJECT_DIR" && run_docker compose ps -a --format '{{.Name}}|{{.State}}|{{.Health}}|{{.Status}}' 2>/dev/null || true)

  if [[ "$total_cnt" -eq 0 ]]; then
    record_check WARN "Containers" "no containers running"
  elif [[ "$bad_cnt" -gt 0 ]]; then
    record_check FAIL "Containers" "${bad_cnt} of ${total_cnt} unhealthy or stopped (check docker compose logs)"
  elif [[ "$starting_cnt" -gt 0 ]]; then
    record_check WARN "Containers" "${starting_cnt} of ${total_cnt} still starting (re-run status shortly)"
  else
    record_check OK "Containers" "all ${total_cnt} running and healthy"
  fi

  if (cd "$PROJECT_DIR" && run_docker compose config --services 2>/dev/null | grep -qx 'caddy'); then
    local caddy_err=""
    caddy_err="$(cd "$PROJECT_DIR" && run_docker compose logs --tail=50 caddy 2>&1 | grep -Ei 'error|failed|acme.*fail' | tail -n 3 || true)"
    if [[ -n "$caddy_err" ]]; then
      record_check WARN "Caddy logs" "errors/warnings detected (inspect: docker compose logs -f caddy)"
      printf '%s\n' "$caddy_err" | sed 's/^/    /'
    else
      record_check OK "Caddy logs" "no obvious errors in the last 50 lines"
    fi
  fi

  local disk_line=""
  disk_line="$(df -h / | awk 'NR==2 {print $3 " used of " $2 " (" $5 ")"}')"
  record_check OK "Disk (/)" "$disk_line"

  printf "\nVerification summary: ${C_GREEN}OK=%d${C_RESET}, ${C_YELLOW}WARN=%d${C_RESET}, ${C_RED}FAIL=%d${C_RESET}\n" \
    "$CHECKS_PASSED" "$CHECKS_WARNED" "$CHECKS_FAILED"
}

migrate_caddy_volume_ownership() {
  # When upgrading from older root-owned Caddy volumes to non-root UID 1000,
  # ensure /data and /config are writable by UID 1000 before starting caddy.
  # Override cap_drop:[ALL] from docker-compose.yaml with CHOWN + DAC_OVERRIDE.
  (
    cd "$PROJECT_DIR"
    if run_docker compose config --services 2>/dev/null | grep -qx 'caddy'; then
      info "Ensuring Caddy volume ownership (/data, /config -> 1000:1000)..."
      if ! run_docker compose run --rm --no-deps --user 0 \
        --cap-add CHOWN --cap-add DAC_OVERRIDE \
        --entrypoint sh caddy \
        -c 'chown -R 1000:1000 /data /config'; then
        err "Failed to migrate Caddy volume ownership (/data, /config -> 1000:1000)."
        return 1
      fi
    fi
  )
}

step_launch_compose() {
  section "5/5. Starting Private Gallery"
  check_dns_before_launch

  if ! prompt_yes_no "Have you finished editing .env and want to run 'docker compose up -d --build' now?" "y"; then
    info "Launch postponed. Once ${PROJECT_DIR}/.env is ready, run:"
    printf "    cd %s && docker compose up -d --build\n" "$PROJECT_DIR"
    return 0
  fi

  (
    cd "$PROJECT_DIR"
    run_docker compose pull --ignore-buildable
    run_docker compose up -d --build --remove-orphans
  )
  ok "Containers built and started."
  wait_for_compose_healthy 45
  verify_compose_health
}

prune_old_backups() {
  if ! [[ "$BACKUP_KEEP" =~ ^[1-9][0-9]*$ ]]; then
    return 0
  fi
  local backups=()
  local f=""
  while IFS= read -r f; do
    [[ -n "$f" ]] && backups+=("$f")
  done < <(ls -1t -- "${BACKUP_DIR}"/gallery-*.sql.gz 2>/dev/null || true)

  if (( "${#backups[@]}" > BACKUP_KEEP )); then
    local removed=0
    local i=""
    for (( i = BACKUP_KEEP; i < ${#backups[@]}; i++ )); do
      rm -f -- "${backups[$i]}"
      removed=$((removed + 1))
    done
    info "Rotated old backups: removed ${removed} file(s), kept latest ${BACKUP_KEEP}."
  fi
}

# --- Subcommands --------------------------------------------------------------
cmd_install() {
  require_non_root
  step_install_docker
  step_setup_docker_group
  step_clone_repo
  step_prepare_env
  step_launch_compose

  printf "\n${C_BOLD}======================================================================${C_RESET}\n"
  printf "${C_BOLD}${C_GREEN}  PRIVATE GALLERY SETUP COMPLETE${C_RESET}\n"
  printf "${C_BOLD}======================================================================${C_RESET}\n"
  if [[ "$DOCKER_NEEDS_RELOGIN" == true ]]; then
    warn "Reconnect over SSH (exit and log in again) so 'docker' works without sudo."
  fi
  cat <<EOF
  Useful commands:
    All logs:       cd ${PROJECT_DIR} && docker compose logs -f --tail=200
    Caddy TLS logs: cd ${PROJECT_DIR} && docker compose logs -f caddy
    Update app:     bash ${PROJECT_DIR}/scripts/gallery-deploy.sh update
    Backup DB:      bash ${PROJECT_DIR}/scripts/gallery-deploy.sh backup
    Backup DB (S3): bash ${PROJECT_DIR}/scripts/gallery-deploy.sh backup-s3
    Restore DB:     bash ${PROJECT_DIR}/scripts/gallery-deploy.sh restore
    Restore (S3):   bash ${PROJECT_DIR}/scripts/gallery-deploy.sh restore-s3
    Check status:   bash ${PROJECT_DIR}/scripts/gallery-deploy.sh status
EOF
  printf "${C_BOLD}======================================================================${C_RESET}\n"
}

cmd_update() {
  require_non_root
  if [[ ! -d "${PROJECT_DIR}/.git" ]]; then
    err "Repository not found at ${PROJECT_DIR}. Run 'bash $0 install' first."
    exit 1
  fi

  section "Updating Private Gallery (${PROJECT_DIR})"

  if [[ -n "$(git -C "$PROJECT_DIR" status --porcelain --untracked-files=no)" ]]; then
    err "Uncommitted changes in tracked files inside ${PROJECT_DIR}. Check 'git status' first."
    exit 1
  fi

  if prompt_yes_no "Create a PostgreSQL backup before updating (recommended)?" "y"; then
    cmd_backup
  fi

  info "Pulling latest code (git pull --ff-only)..."
  git -C "$PROJECT_DIR" pull --ff-only

  local env_file="${PROJECT_DIR}/.env"
  if [[ -f "$env_file" ]]; then
    ensure_runtime_secrets_in_env "$env_file" "false"
  fi

  info "Pulling updated service images (postgres, redis) and rebuilding app images (--pull)..."
  (
    cd "$PROJECT_DIR"
    run_docker compose pull --ignore-buildable
    run_docker compose build --pull
  )

  migrate_caddy_volume_ownership

  (
    cd "$PROJECT_DIR"
    run_docker compose up -d --remove-orphans
  )

  section "Cleaning up old Docker images and build cache"
  info "Disk usage BEFORE cleanup:"
  df -h / | sed 's/^/    /'
  run_docker image prune -f
  run_docker builder prune -f
  info "Disk usage AFTER cleanup:"
  df -h / | sed 's/^/    /'

  wait_for_compose_healthy 45
  verify_compose_health
  info "Tip: once a month run 'sudo apt update && sudo apt upgrade' to keep Docker itself patched."
}

drop_postgres_database() {
  local target_db="$1"
  [[ -n "$target_db" ]] || return 0
  (
    cd "$PROJECT_DIR"
    run_docker compose exec -T -e TARGET_DB="$target_db" postgres sh -eu <<'EOS'
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d template1 -v target_db="$TARGET_DB" <<'SQL'
SELECT format('DROP DATABASE IF EXISTS %I WITH (FORCE)', :'target_db')
\gexec
SQL
EOS
  )
}

cmd_backup() {
  require_non_root
  if [[ ! -d "$PROJECT_DIR" ]]; then
    err "Project directory ${PROJECT_DIR} not found."
    exit 1
  fi

  section "PostgreSQL backup"
  # Resolve BACKUP_DIR once to a canonical absolute path BEFORE any cd "$PROJECT_DIR"
  BACKUP_DIR="$(resolve_abs_path "$BACKUP_DIR")"
  mkdir -p -- "$BACKUP_DIR"
  BACKUP_DIR="$(resolve_abs_path "$BACKUP_DIR")"
  chmod 700 -- "$BACKUP_DIR"

  if ! (cd "$PROJECT_DIR" && run_docker compose ps --status running --services 2>/dev/null | grep -qx 'postgres'); then
    err "Container 'postgres' is not running — cannot create backup."
    exit 1
  fi

  # Serialize backup creation and rotation with flock when available
  local lock_file="${BACKUP_DIR}/.backup.lock"
  local lock_fd=""
  if command -v flock >/dev/null 2>&1; then
    (umask 077 && touch -- "$lock_file")
    chmod 600 -- "$lock_file" 2>/dev/null || true
    exec {lock_fd}>"$lock_file"
    info "Acquiring backup lock (${lock_file})..."
    flock -x "$lock_fd"
  else
    warn "flock not found — proceeding without backup serialization lock."
  fi

  # Best-effort check for active background jobs (public.jobs data is excluded from SQL dumps)
  local active_jobs_count=""
  active_jobs_count="$(
    cd "$PROJECT_DIR" && run_docker compose exec -T postgres sh -c \
      'psql -Atq -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT count(*) FROM public.jobs"' 2>/dev/null \
      | tr -dc '0-9' || true
  )"
  if [[ -n "$active_jobs_count" && "$active_jobs_count" != "0" ]]; then
    warn "Notice: ${active_jobs_count} background job(s) currently exist in public.jobs."
    warn "Because public.jobs rows are excluded from SQL dumps, wait for active uploads/transcodes/reorders to finish for a consistent snapshot (or run Admin -> S3 Reconcile after restore)."
    warn "Reminder: SQL backups only cover PostgreSQL metadata; back up S3 bucket objects separately."
  else
    info "Reminder: SQL backups only cover PostgreSQL metadata; back up S3 bucket objects separately."
  fi

  # Write dump into a unique hidden temp file outside the gallery-*.sql.gz glob
  local tmp_backup=""
  tmp_backup="$(umask 077 && (mktemp --suffix=.sql.gz "${BACKUP_DIR}/.tmp-gallery-XXXXXX" 2>/dev/null || mktemp "${BACKUP_DIR}/.tmp-gallery-XXXXXX"))"
  TMP_FILES+=("$tmp_backup")

  info "Dumping database to temporary archive (excluding ephemeral session/jobs data)..."
  if ! (
    umask 077
    set -o pipefail
    cd "$PROJECT_DIR"
    run_docker compose exec -T postgres sh -c \
      'pg_dump --clean --if-exists --no-owner --no-privileges --exclude-table-data=public.session --exclude-table-data=public.jobs -U "$POSTGRES_USER" "$POSTGRES_DB"' \
      | gzip > "$tmp_backup"
  ); then
    rm -f -- "$tmp_backup"
    if [[ -n "$lock_fd" ]]; then
      flock -u "$lock_fd" 2>/dev/null || true
      exec {lock_fd}>&-
    fi
    err "Backup failed! Partial temporary file removed."
    exit 1
  fi

  chmod 600 -- "$tmp_backup"

  if ! gzip -t -- "$tmp_backup" 2>/dev/null || [[ ! -s "$tmp_backup" ]]; then
    rm -f -- "$tmp_backup"
    if [[ -n "$lock_fd" ]]; then
      flock -u "$lock_fd" 2>/dev/null || true
      exec {lock_fd}>&-
    fi
    err "Archive integrity check (gzip -t) failed! Corrupt temporary file removed."
    exit 1
  fi

  # Atomically publish verified archive without overwriting any existing backup
  local ts=""
  ts="$(date +%F_%H%M%S)"
  local backup_file="${BACKUP_DIR}/gallery-${ts}.sql.gz"
  if [[ -e "$backup_file" ]] || ! mv -n -- "$tmp_backup" "$backup_file" || [[ -e "$tmp_backup" ]]; then
    local ns_suffix=""
    ns_suffix="$(date +%N 2>/dev/null | tr -cd '0-9' || true)"
    backup_file="${BACKUP_DIR}/gallery-${ts}-${ns_suffix:-0}-$$.sql.gz"
    if [[ -e "$backup_file" ]] || ! mv -n -- "$tmp_backup" "$backup_file" || [[ -e "$tmp_backup" ]]; then
      rm -f -- "$tmp_backup"
      if [[ -n "$lock_fd" ]]; then
        flock -u "$lock_fd" 2>/dev/null || true
        exec {lock_fd}>&-
      fi
      err "Failed to publish backup atomically without overwriting '${backup_file}'."
      exit 1
    fi
  fi
  chmod 600 -- "$backup_file"

  local size=""
  size="$(du -h -- "$backup_file" | awk '{print $1}')"
  ok "Backup created and verified: ${backup_file} (${size})"
  prune_old_backups

  if [[ -n "$lock_fd" ]]; then
    flock -u "$lock_fd" 2>/dev/null || true
    exec {lock_fd}>&-
  fi

  warn "Security note: ${backup_file} is NOT encrypted and contains user emails, audit logs, and app_settings (VAPID keys)."
  printf "  Encrypt before storing off-server (recommended):\n"
  printf "    gpg --symmetric --cipher-algo AES256 %q\n" "$backup_file"
  local server_ip=""
  server_ip="$(detect_public_ip)"
  printf "\n  Copy the backup off-server from your local machine:\n"
  printf "    scp %s@%s:%q .\n" "$USER" "${server_ip:-<SERVER_IP>}" "$backup_file"
  printf "  Restore command:\n"
  printf "    bash %q/scripts/gallery-deploy.sh restore %q\n\n" "$PROJECT_DIR" "$backup_file"
}

cmd_restore() {
  require_non_root
  if [[ ! -d "$PROJECT_DIR" ]]; then
    err "Project directory ${PROJECT_DIR} not found."
    exit 1
  fi

  section "PostgreSQL restore"
  # Resolve BACKUP_DIR and backup_file to canonical absolute paths ONCE before any cd "$PROJECT_DIR"
  BACKUP_DIR="$(resolve_abs_path "$BACKUP_DIR")"
  local backup_file="${1:-}"

  if [[ -z "$backup_file" ]]; then
    if [[ -d "$BACKUP_DIR" ]]; then
      local latest=""
      latest="$(ls -1t -- "${BACKUP_DIR}"/gallery-*.sql.gz 2>/dev/null | head -n 1 || true)"
      if [[ -n "$latest" ]]; then
        info "Available backups in ${BACKUP_DIR}:"
        ls -1t -- "${BACKUP_DIR}"/gallery-*.sql.gz 2>/dev/null | head -n 10 | sed 's/^/    /' || true
      fi
      prompt_read "Path to .sql.gz backup file to restore" backup_file "$latest"
    else
      prompt_read "Path to .sql.gz backup file to restore" backup_file ""
    fi
  fi

  if [[ -n "$backup_file" ]]; then
    backup_file="$(resolve_abs_path "$backup_file")"
  fi

  if [[ -z "$backup_file" || ! -f "$backup_file" ]]; then
    err "Backup file not found: '${backup_file}'."
    exit 1
  fi

  if [[ "$backup_file" == *.gpg ]]; then
    err "Encrypted .gpg file detected. Decrypt first with: gpg -d '${backup_file}' > restored.sql.gz"
    exit 1
  fi

  if ! gzip -t -- "$backup_file" 2>/dev/null || [[ ! -s "$backup_file" ]]; then
    err "Archive integrity check (gzip -t) failed for '${backup_file}'."
    exit 1
  fi

  if ! (cd "$PROJECT_DIR" && run_docker compose ps --status running --services 2>/dev/null | grep -qx 'postgres'); then
    err "Container 'postgres' is not running. Start it with: cd ${PROJECT_DIR} && docker compose up -d postgres"
    exit 1
  fi

  local pg_db=""
  pg_db="$(
    cd "$PROJECT_DIR" && run_docker compose exec -T postgres sh -c 'printf "%s" "${POSTGRES_DB:-}"' 2>/dev/null || true
  )"
  if [[ -z "$pg_db" ]]; then
    err "Could not determine POSTGRES_DB from running 'postgres' container."
    exit 1
  fi
  local staging_db="${pg_db}_restore_tmp"
  local prev_db="${pg_db}_prev_bak"
  if (( ${#staging_db} > 63 )); then
    err "Database name '${pg_db}' is too long for safe staging rename ('${staging_db}' exceeds PostgreSQL 63-byte identifier limit)."
    exit 1
  fi

  warn "This will restore '${backup_file}' into staging DB '${staging_db}', verify it, and atomically swap it into '${pg_db}'!"
  if ! prompt_yes_no "Proceed with staging restore and atomic database swap?" "n"; then
    info "Restore cancelled."
    return 0
  fi

  info "Step 1/5. Creating clean staging database '${staging_db}'..."
  if ! (
    cd "$PROJECT_DIR"
    run_docker compose exec -T -e STAGING_DB="$staging_db" postgres sh -eu <<'EOS'
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d template1 \
  -v staging_db="$STAGING_DB" -v pg_user="$POSTGRES_USER" <<'SQL'
SELECT format('DROP DATABASE IF EXISTS %I WITH (FORCE)', :'staging_db')
\gexec
SELECT format('CREATE DATABASE %I WITH OWNER = %I TEMPLATE = template0', :'staging_db', :'pg_user')
\gexec
SQL
EOS
  ); then
    err "Failed to prepare staging database '${staging_db}'. Live database '${pg_db}' was NOT modified."
    exit 1
  fi

  info "Step 2/5. Importing '${backup_file}' into staging database '${staging_db}'..."
  if ! (
    cd "$PROJECT_DIR"
    set +e
    gunzip -c -- "$backup_file" | run_docker compose exec -T -e STAGING_DB="$staging_db" postgres sh -c \
      'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$STAGING_DB"'
    pipe_status=("${PIPESTATUS[@]}")
    gunzip_rc="${pipe_status[0]:-1}"
    psql_rc="${pipe_status[1]:-1}"
    if [[ "$psql_rc" -ne 0 ]]; then
      err "PostgreSQL import (psql) failed with exit code ${psql_rc} (gunzip exit code: ${gunzip_rc})."
      exit "$psql_rc"
    fi
    if [[ "$gunzip_rc" -ne 0 ]]; then
      err "Decompression (gunzip) failed with exit code ${gunzip_rc}."
      exit "$gunzip_rc"
    fi
    exit 0
  ); then
    err "Staging import failed! Cleaning up '${staging_db}'. Live database '${pg_db}' was NOT modified."
    drop_postgres_database "$staging_db" || true
    exit 1
  fi

  # Re-apply optional least-privilege PG_APP_USER ownership and grants on the STAGING DB
  # because pg_dump --clean --no-owner --no-privileges recreates tables owned by POSTGRES_USER.
  info "Step 3/5. Applying optional PG_APP_USER ownership/grants and verifying staging schema..."
  if ! (
    cd "$PROJECT_DIR"
    run_docker compose exec -T -e STAGING_DB="$staging_db" postgres bash -euo pipefail <<'EOS'
trim() {
  local val="$1"
  val="${val#"${val%%[![:space:]]*}"}"
  val="${val%"${val##*[![:space:]]}"}"
  printf '%s' "$val"
}

# Verify required core tables exist and are queryable in the staging DB
tables_ok="$(
  psql -v ON_ERROR_STOP=1 -Atq -U "$POSTGRES_USER" -d "$STAGING_DB" -c \
    "SELECT CASE WHEN to_regclass('public.users') IS NOT NULL AND to_regclass('public.cards') IS NOT NULL THEN 'ok' ELSE 'missing' END;"
)"
if [ "$tables_ok" != "ok" ]; then
  echo "ERROR: Required tables public.users and/or public.cards are missing in staging database '${STAGING_DB}'." >&2
  exit 1
fi
psql -v ON_ERROR_STOP=1 -Atq -U "$POSTGRES_USER" -d "$STAGING_DB" \
  -c "SELECT 1 FROM public.users LIMIT 1;" \
  -c "SELECT 1 FROM public.cards LIMIT 1;" >/dev/null

app_user="$(trim "${PG_APP_USER:-}")"
app_pass="${PG_APP_PASSWORD:-}"
if [ -z "$app_user" ] || [ "$app_user" = "$POSTGRES_USER" ]; then
  exit 0
fi
if [[ ! "$app_user" =~ ^[a-z_][a-z0-9_]{0,62}$ ]]; then
  echo "ERROR: Invalid PG_APP_USER identifier: ${app_user}" >&2
  exit 1
fi
if [ -z "$app_pass" ]; then
  echo "ERROR: PG_APP_PASSWORD is required when PG_APP_USER is set" >&2
  exit 1
fi

PG_APP_PASSWORD="$app_pass" psql -v ON_ERROR_STOP=1 \
  -U "$POSTGRES_USER" \
  -d "$STAGING_DB" \
  -v staging_db="$STAGING_DB" \
  -v app_user="$app_user" <<'SQL'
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

GRANT CONNECT ON DATABASE :"staging_db" TO :"app_user";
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

# Verify PG_APP_USER can connect and query core tables on the staging DB
psql -v ON_ERROR_STOP=1 -Atq -U "$app_user" -d "$STAGING_DB" \
  -c "SELECT 1 FROM public.users LIMIT 1;" \
  -c "SELECT 1 FROM public.cards LIMIT 1;" >/dev/null
EOS
  ); then
    err "Staging verification or PG_APP_USER grant setup failed! Cleaning up '${staging_db}'. Live database '${pg_db}' was NOT modified."
    drop_postgres_database "$staging_db" || true
    exit 1
  fi

  ok "Staging database '${staging_db}' verified cleanly (public.users & public.cards intact)."

  info "Step 4/5. Stopping backend and photo-worker and swapping databases atomically..."
  (
    cd "$PROJECT_DIR"
    run_docker compose stop backend photo-worker
  )

  if ! (
    cd "$PROJECT_DIR"
    run_docker compose exec -T \
      -e PG_DB="$pg_db" \
      -e STAGING_DB="$staging_db" \
      -e PREV_DB="$prev_db" \
      postgres bash -euo pipefail <<'EOS'
# Drop any stale backup DB ONLY if the live DB currently exists
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d template1 \
  -v pg_db="$PG_DB" -v prev_db="$PREV_DB" <<'SQL'
SELECT format('DROP DATABASE IF EXISTS %I WITH (FORCE)', :'prev_db')
WHERE EXISTS (SELECT 1 FROM pg_database WHERE datname = :'pg_db')
\gexec
SQL

# Terminate active connections to live DB and staging DB before rename
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d template1 \
  -v pg_db="$PG_DB" -v staging_db="$STAGING_DB" <<'SQL'
SELECT pg_terminate_backend(pid)
FROM pg_stat_activity
WHERE datname IN (:'pg_db', :'staging_db')
  AND pid <> pg_backend_pid();
SQL

# 1) Rename live DB -> prev_bak
if ! psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d template1 \
  -v pg_db="$PG_DB" -v prev_db="$PREV_DB" <<'SQL'
SELECT format('ALTER DATABASE %I RENAME TO %I', :'pg_db', :'prev_db')
\gexec
SQL
then
  echo "ERROR: Failed to rename live database '${PG_DB}' to '${PREV_DB}'." >&2
  exit 1
fi

# 2) Rename staging DB -> live DB (roll back prev_bak -> live DB on failure!)
if ! psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d template1 \
  -v staging_db="$STAGING_DB" -v pg_db="$PG_DB" <<'SQL'
SELECT format('ALTER DATABASE %I RENAME TO %I', :'staging_db', :'pg_db')
\gexec
SQL
then
  echo "ERROR: Failed to promote '${STAGING_DB}' to '${PG_DB}'. Rolling back '${PREV_DB}' -> '${PG_DB}'..." >&2
  psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d template1 \
    -v prev_db="$PREV_DB" -v pg_db="$PG_DB" <<'SQL'
SELECT pg_terminate_backend(pid)
FROM pg_stat_activity
WHERE datname = :'prev_db' AND pid <> pg_backend_pid();
SELECT format('ALTER DATABASE %I RENAME TO %I', :'prev_db', :'pg_db')
\gexec
SQL
  exit 1
fi
EOS
  ); then
    err "Atomic database swap failed (rollback attempted). Leaving backend/photo-worker STOPPED — inspect PostgreSQL state before starting containers!"
    drop_postgres_database "$staging_db" || true
    exit 1
  fi

  ok "Database swapped atomically from '${backup_file}'."
  info "Step 5/5. Starting backend and photo-worker..."
  if ! (
    cd "$PROJECT_DIR"
    run_docker compose up -d
  ); then
    err "Failed to start containers after swap! Previous database preserved as '${prev_db}' for manual rollback."
    exit 1
  fi

  info "Removing previous database snapshot '${prev_db}'..."
  if ! drop_postgres_database "$prev_db"; then
    warn "Could not drop '${prev_db}' automatically — you can drop it manually once you confirm the gallery is healthy."
  fi

  wait_for_compose_healthy 45
  verify_compose_health
}

cmd_backup_s3() {
  require_non_root
  if [[ ! -d "$PROJECT_DIR" ]]; then
    err "Project directory ${PROJECT_DIR} not found."
    exit 1
  fi

  section "PostgreSQL backup to S3 (via photo-worker)"
  if ! (cd "$PROJECT_DIR" && run_docker compose ps --status running --services 2>/dev/null | grep -qx 'postgres'); then
    err "Container 'postgres' is not running — cannot create S3 backup."
    exit 1
  fi
  if ! (cd "$PROJECT_DIR" && run_docker compose ps --status running --services 2>/dev/null | grep -qx 'photo-worker'); then
    err "Container 'photo-worker' is not running — cannot create S3 backup."
    exit 1
  fi

  info "Running pg_dump + gzip + optional AES-256-GCM encryption + S3 upload inside photo-worker..."
  local result_json=""
  if ! result_json="$(cd "$PROJECT_DIR" && run_docker compose exec -T -e DOTENV_CONFIG_QUIET=true -e LOG_LEVEL= photo-worker node scripts/backupS3Cli.js run)"; then
    err "S3 database backup failed! Check photo-worker logs and S3/DB configuration."
    exit 1
  fi

  ok "PostgreSQL S3 backup completed."
  if [[ -n "$result_json" ]]; then
    printf "  %s\n" "$result_json"
  fi
}

cmd_restore_s3() {
  require_non_root
  if [[ ! -d "$PROJECT_DIR" ]]; then
    err "Project directory ${PROJECT_DIR} not found."
    exit 1
  fi

  section "PostgreSQL restore from S3"
  if ! (cd "$PROJECT_DIR" && run_docker compose ps --status running --services 2>/dev/null | grep -qx 'postgres'); then
    err "Container 'postgres' is not running. Start it with: cd ${PROJECT_DIR} && docker compose up -d postgres"
    exit 1
  fi
  if ! (cd "$PROJECT_DIR" && run_docker compose ps --status running --services 2>/dev/null | grep -qx 'photo-worker'); then
    err "Container 'photo-worker' is not running. Start it with: cd ${PROJECT_DIR} && docker compose up -d photo-worker"
    exit 1
  fi

  local file_name="${1:-}"
  if [[ -z "$file_name" ]]; then
    local listing=""
    if ! listing="$(cd "$PROJECT_DIR" && run_docker compose exec -T -e DOTENV_CONFIG_QUIET=true -e LOG_LEVEL= photo-worker node scripts/backupS3Cli.js list)"; then
      err "Failed to list S3 database backups via photo-worker."
      exit 1
    fi
    if [[ -z "$listing" ]]; then
      err "No S3 database backups found."
      exit 1
    fi
    info "Available S3 database backups (newest first):"
    printf '%s\n' "$listing" | head -n 15 | sed 's/^/    /'
    local latest=""
    latest="$(printf '%s\n' "$listing" | head -n 1 | awk -F'\t' '{print $1}')"
    prompt_read "Backup file name in S3 to restore" file_name "$latest"
  fi

  if [[ -z "$file_name" ]] || ! [[ "$file_name" =~ ^gallery-[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{6}\.sql\.gz(\.enc)?$ ]]; then
    err "Invalid S3 backup file name: '${file_name}' (expected gallery-YYYY-MM-DD_HHMMSS.sql.gz[.enc])."
    exit 1
  fi

  local tmp_restore=""
  tmp_restore="$(umask 077 && (mktemp --suffix=.sql.gz "${TMPDIR:-/tmp}/.gallery-s3-restore-XXXXXX" 2>/dev/null || mktemp "${TMPDIR:-/tmp}/.gallery-s3-restore-XXXXXX"))"
  TMP_FILES+=("$tmp_restore")
  chmod 600 -- "$tmp_restore"

  info "Downloading and decrypting '${file_name}' from S3 via photo-worker..."
  if ! (
    umask 077
    cd "$PROJECT_DIR"
    run_docker compose exec -T -e DOTENV_CONFIG_QUIET=true -e LOG_LEVEL= photo-worker node scripts/backupS3Cli.js download "$file_name" - > "$tmp_restore"
  ); then
    rm -f -- "$tmp_restore"
    err "Failed to download or decrypt S3 backup '${file_name}'."
    exit 1
  fi
  chmod 600 -- "$tmp_restore"

  if ! gzip -t -- "$tmp_restore" 2>/dev/null || [[ ! -s "$tmp_restore" ]]; then
    rm -f -- "$tmp_restore"
    err "Downloaded S3 archive failed gzip integrity check."
    exit 1
  fi

  ok "Downloaded and verified '${file_name}' into temporary file."
  cmd_restore "$tmp_restore"
  rm -f -- "$tmp_restore"
}

cmd_status() {
  require_non_root
  if [[ ! -d "$PROJECT_DIR" ]]; then
    err "Project directory ${PROJECT_DIR} not found. Run 'bash $0 install'."
    exit 1
  fi

  BACKUP_DIR="$(resolve_abs_path "$BACKUP_DIR")"
  verify_compose_health

  if [[ -d "$BACKUP_DIR" ]]; then
    local latest_backup=""
    latest_backup="$(ls -1t -- "${BACKUP_DIR}"/gallery-*.sql.gz 2>/dev/null | head -n 1 || true)"
    if [[ -n "$latest_backup" ]]; then
      info "Latest backup: ${latest_backup} ($(du -h -- "$latest_backup" | awk '{print $1}'))"
    else
      warn "No backups found in ${BACKUP_DIR}."
    fi
  else
    warn "Backup directory ${BACKUP_DIR} does not exist yet."
  fi
}

print_usage() {
  cat <<EOF
Usage: bash $0 [command] [args]

Commands:
  install          Install Docker, clone Private Gallery, prepare .env, and start containers
  update           Optional DB backup, git pull, pull/rebuild images, up -d --remove-orphans, and prune
  backup           Dump PostgreSQL database to ${BACKUP_DIR}/ with gzip verification and rotation (keep ${BACKUP_KEEP})
  restore [file]   Stop app containers, restore PostgreSQL from a verified .sql.gz backup, and restart
  backup-s3        Trigger an immediate PostgreSQL backup to S3 via photo-worker
  restore-s3 [fn]  Download/decrypt an S3 backup via photo-worker and restore via safe staging-DB atomic swap
  status           Check containers, healthchecks, Caddy logs, .env permissions, disk usage, and backups
  help             Show this help message

Run without arguments to open the interactive menu.
EOF
}

interactive_menu() {
  if [[ ! -r /dev/tty ]]; then
    print_usage
    exit 1
  fi

  section "Private Gallery — deployment manager"
  printf "  1) install — First-time setup (Docker + repo + .env + launch)\n" >/dev/tty
  printf "  2) update  — Update app and prune old Docker images/cache\n" >/dev/tty
  printf "  3) backup     — Back up PostgreSQL database locally\n" >/dev/tty
  printf "  4) restore    — Restore PostgreSQL database from local backup\n" >/dev/tty
  printf "  5) backup-s3  — Back up PostgreSQL database to S3\n" >/dev/tty
  printf "  6) restore-s3 — Restore PostgreSQL database from S3 backup\n" >/dev/tty
  printf "  7) status     — Health & status check\n" >/dev/tty
  printf "  0) Exit\n\n" >/dev/tty

  local choice=""
  while true; do
    prompt_read "Choose an action (1-7, 0)" choice "1"
    case "$choice" in
      1) cmd_install; break ;;
      2) cmd_update; break ;;
      3) cmd_backup; break ;;
      4) cmd_restore; break ;;
      5) cmd_backup_s3; break ;;
      6) cmd_restore_s3; break ;;
      7) cmd_status; break ;;
      0) exit 0 ;;
      *) warn "Enter a number from 0 to 7." ;;
    esac
  done
}

main() {
  local subcmd="${1:-}"
  shift || true
  case "$subcmd" in
    "")             interactive_menu ;;
    install)        cmd_install ;;
    update)         cmd_update ;;
    backup)         cmd_backup ;;
    restore)        cmd_restore "${1:-}" ;;
    backup-s3)      cmd_backup_s3 ;;
    restore-s3)     cmd_restore_s3 "${1:-}" ;;
    status)         cmd_status ;;
    -h|--help|help) print_usage ;;
    *)
      err "Unknown command: '${subcmd}'."
      print_usage
      exit 1
      ;;
  esac
}

main "$@"
