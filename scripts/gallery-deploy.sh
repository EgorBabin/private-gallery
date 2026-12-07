#!/usr/bin/env bash
# ==============================================================================
# gallery-deploy.sh — Install, update, back up, and inspect Private Gallery
#
# Usage:
#   bash gallery-deploy.sh           — interactive menu
#   bash gallery-deploy.sh install   — install Docker, clone repo, prepare .env, start
#   bash gallery-deploy.sh update    — optional backup, git pull, build --pull, up -d, prune
#   bash gallery-deploy.sh backup    — PostgreSQL dump to ~/backups/ with gzip verification
#   bash gallery-deploy.sh status    — check containers, Caddy logs, .env perms, disk, backups
#
# Notes:
#   - Run as a regular sudo user (e.g. created by server-security.sh), NOT as root.
#   - The script does NOT prompt for .env application secrets: on first install it
#     copies .env.example to .env (mode 600), auto-generates SESSION_SECRET and
#     PG_PASSWORD, and opens .env in nano so you can fill in your own settings.
# ==============================================================================

set -Eeuo pipefail

# --- Default configuration (overridable via environment variables) ------------
REPO_URL="${REPO_URL:-https://github.com/EgorBabin/private-gallery.git}"
BACKUP_DIR="${BACKUP_DIR:-${HOME}/backups}"

detect_default_project_dir() {
  local script_dir=""
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if [[ -f "${script_dir}/../docker-compose.yaml" ]]; then
    (cd "${script_dir}/.." && pwd)
  else
    printf '%s' "${HOME}/private-gallery"
  fi
}

PROJECT_DIR="${PROJECT_DIR:-$(detect_default_project_dir)}"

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
GENERATED_SESSION_SECRET=""
GENERATED_PG_PASSWORD=""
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

# Wrapper for docker: if the current SSH session has not picked up the docker
# group yet, transparently falls back to sudo docker during the initial run.
run_docker() {
  if docker info >/dev/null 2>&1; then
    docker "$@"
  else
    DOCKER_NEEDS_RELOGIN=true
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

# Replace a secret key in .env ONLY if it is empty or a template placeholder
set_env_secret_if_placeholder() {
  local env_file="$1"
  local key="$2"
  local secret_val="$3"
  local tmp_file=""
  local replaced="0"

  local env_dir=""
  env_dir="$(dirname "$env_file")"
  tmp_file="$(mktemp "${env_dir}/.env.tmp.XXXXXX")"
  TMP_FILES+=("$tmp_file")
  chmod 600 "$tmp_file"

  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    if [[ "$line" =~ ^[[:space:]]*${key}[[:space:]]*=(.*)$ ]]; then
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
    else
      printf '%s\n' "$line" >> "$tmp_file"
    fi
  done < "$env_file"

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
  section "2/5. Docker group permissions"
  if id -nG "$USER" | grep -qw docker; then
    ok "User '${USER}' is already in the docker group."
  else
    info "Adding '${USER}' to the docker group (note: docker group grants passwordless root-equivalent access)."
    sudo usermod -aG docker "$USER"
    DOCKER_NEEDS_RELOGIN=true
    ok "User '${USER}' added to the docker group."
    info "This session will run docker via sudo; reconnect over SSH afterward to use docker directly."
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

step_prepare_env() {
  section "4/5. Preparing .env (manual configuration)"
  local env_file="${PROJECT_DIR}/.env"
  local env_example="${PROJECT_DIR}/.env.example"

  if [[ -f "$env_file" ]]; then
    chmod 600 "$env_file"
    ok "${env_file} already exists — preserving it (mode 600 verified)."
    warn "Remember: PG_PASSWORD cannot simply be changed in .env after PostgreSQL initializes its volume."
    if prompt_yes_no "Open ${env_file} in editor to review settings?" "n"; then
      "${EDITOR:-nano}" "$env_file" </dev/tty >/dev/tty
    fi
    return 0
  fi

  if [[ ! -f "$env_example" ]]; then
    err "${env_example} not found in ${PROJECT_DIR}."
    exit 1
  fi

  install -m 600 "$env_example" "$env_file"

  GENERATED_SESSION_SECRET="$(openssl rand -hex 32)"
  GENERATED_PG_PASSWORD="$(openssl rand -hex 32)"

  local session_set=false
  local pg_set=false
  if set_env_secret_if_placeholder "$env_file" "SESSION_SECRET" "$GENERATED_SESSION_SECRET"; then
    session_set=true
  fi
  if set_env_secret_if_placeholder "$env_file" "PG_PASSWORD" "$GENERATED_PG_PASSWORD"; then
    pg_set=true
  fi

  ok "Created ${env_file} from .env.example (mode 600)."
  if [[ "$session_set" == true ]]; then
    ok "Generated and populated SESSION_SECRET in .env."
  else
    warn "SESSION_SECRET was not auto-populated — paste manually: ${GENERATED_SESSION_SECRET}"
  fi
  if [[ "$pg_set" == true ]]; then
    ok "Generated and populated PG_PASSWORD in .env (before first DB init)."
  else
    warn "PG_PASSWORD was not auto-populated — paste manually: ${GENERATED_PG_PASSWORD}"
  fi
  unset GENERATED_SESSION_SECRET GENERATED_PG_PASSWORD

  printf "\n${C_BOLD}Review and fill in these values manually in %s:${C_RESET}\n" "$env_file"
  printf "  - SERVER_NAME, LE_EMAIL, FRONTEND_URL, VITE_NAME, VITE_DOMAIN\n"
  printf "  - S3_BUCKET, S3_REGION, S3_ENDPOINT, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_PUBLIC_ORIGIN\n"
  printf "  - APP_INIT_USERNAME, APP_INIT_EMAIL, APP_INIT_ROLE, APP_INIT_TG_ID\n"
  printf "  - GOOGLE_* / YANDEX_* / TG_BOT_TOKEN, TG_CHAT_ID\n\n"

  if prompt_yes_no "Open ${env_file} in nano right now?" "y"; then
    if ! command -v nano >/dev/null 2>&1 && [[ -z "${EDITOR:-}" ]]; then
      sudo DEBIAN_FRONTEND=noninteractive apt-get install -y nano
    fi
    "${EDITOR:-nano}" "$env_file" </dev/tty >/dev/tty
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
  local line=""
  while IFS= read -r line; do
    [[ -z "$line" ]] && continue
    total_cnt=$((total_cnt + 1))
    if ! printf '%s' "$line" | grep -Eiq '\b(up|running)\b'; then
      bad_cnt=$((bad_cnt + 1))
    fi
  done < <(cd "$PROJECT_DIR" && run_docker compose ps -a --format '{{.Name}}: {{.State}} ({{.Status}})' 2>/dev/null || true)

  if [[ "$total_cnt" -eq 0 ]]; then
    record_check WARN "Containers" "no containers running"
  elif [[ "$bad_cnt" -eq 0 ]]; then
    record_check OK "Containers" "all ${total_cnt} are Up/Running"
  else
    record_check FAIL "Containers" "${bad_cnt} of ${total_cnt} not running (check docker compose logs)"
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
    run_docker compose up -d --build
  )
  ok "Containers built and started."
  info "Waiting 5 seconds for services to initialize..."
  sleep 5
  verify_compose_health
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

  info "Rebuilding images with fresh base layers (--pull)..."
  (
    cd "$PROJECT_DIR"
    run_docker compose build --pull
    run_docker compose up -d
  )

  section "Cleaning up old Docker images and build cache"
  info "Disk usage BEFORE cleanup:"
  df -h / | sed 's/^/    /'
  run_docker image prune -f
  run_docker builder prune -f
  info "Disk usage AFTER cleanup:"
  df -h / | sed 's/^/    /'

  sleep 3
  verify_compose_health
  info "Tip: once a month run 'sudo apt update && sudo apt upgrade' to keep Docker itself patched."
}

cmd_backup() {
  require_non_root
  if [[ ! -d "$PROJECT_DIR" ]]; then
    err "Project directory ${PROJECT_DIR} not found."
    exit 1
  fi

  section "PostgreSQL backup"
  mkdir -p "$BACKUP_DIR"
  chmod 700 "$BACKUP_DIR"

  if ! (cd "$PROJECT_DIR" && run_docker compose ps --status running --services 2>/dev/null | grep -qx 'postgres'); then
    err "Container 'postgres' is not running — cannot create backup."
    exit 1
  fi

  local ts=""
  ts="$(date +%F_%H%M%S)"
  local backup_file="${BACKUP_DIR}/gallery-${ts}.sql.gz"

  info "Dumping database to ${backup_file}..."
  if ! (
    umask 077
    set -o pipefail
    cd "$PROJECT_DIR"
    run_docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB"' | gzip > "$backup_file"
  ); then
    rm -f "$backup_file"
    err "Backup failed! Partial file removed."
    exit 1
  fi

  chmod 600 "$backup_file"

  if ! gzip -t "$backup_file" 2>/dev/null || [[ ! -s "$backup_file" ]]; then
    rm -f "$backup_file"
    err "Archive integrity check (gzip -t) failed! Corrupt file removed."
    exit 1
  fi

  local size=""
  size="$(du -h "$backup_file" | awk '{print $1}')"
  ok "Backup created and verified: ${backup_file} (${size})"

  local server_ip=""
  server_ip="$(detect_public_ip)"
  printf "\n  Copy the backup off-server from your local machine:\n"
  printf "    scp %s@%s:%s .\n" "$USER" "${server_ip:-<SERVER_IP>}" "$backup_file"
  printf "  Tip: keep a copy off-server and test restoring from a backup at least once.\n\n"
}

cmd_status() {
  require_non_root
  if [[ ! -d "$PROJECT_DIR" ]]; then
    err "Project directory ${PROJECT_DIR} not found. Run 'bash $0 install'."
    exit 1
  fi

  verify_compose_health

  if [[ -d "$BACKUP_DIR" ]]; then
    local latest_backup=""
    latest_backup="$(ls -1t "${BACKUP_DIR}"/gallery-*.sql.gz 2>/dev/null | head -n 1 || true)"
    if [[ -n "$latest_backup" ]]; then
      info "Latest backup: ${latest_backup} ($(du -h "$latest_backup" | awk '{print $1}'))"
    else
      warn "No backups found in ${BACKUP_DIR}."
    fi
  else
    warn "Backup directory ${BACKUP_DIR} does not exist yet."
  fi
}

print_usage() {
  cat <<EOF
Usage: bash $0 [command]

Commands:
  install   Install Docker, clone Private Gallery, prepare .env, and start containers
  update    Optional DB backup, git pull, docker compose build --pull, up -d, and prune
  backup    Dump PostgreSQL database to ${BACKUP_DIR}/ with gzip integrity check
  status    Check containers, Caddy logs, .env permissions, disk usage, and backups
  help      Show this help message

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
  printf "  3) backup  — Back up PostgreSQL database\n" >/dev/tty
  printf "  4) status  — Health & status check\n" >/dev/tty
  printf "  0) Exit\n\n" >/dev/tty

  local choice=""
  while true; do
    prompt_read "Choose an action (1-4, 0)" choice "1"
    case "$choice" in
      1) cmd_install; break ;;
      2) cmd_update; break ;;
      3) cmd_backup; break ;;
      4) cmd_status; break ;;
      0) exit 0 ;;
      *) warn "Enter a number from 0 to 4." ;;
    esac
  done
}

main() {
  local subcmd="${1:-}"
  case "$subcmd" in
    "")             interactive_menu ;;
    install)        cmd_install ;;
    update)         cmd_update ;;
    backup)         cmd_backup ;;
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
