#!/usr/bin/env bash
# ==============================================================================
# server-security.sh — Universal baseline VPS hardening (Ubuntu / Debian)
#
# What it does:
#   1. System upgrade (apt full-upgrade, deferring reboot until the end)
#   2. Create a sudo user with an auto-generated strong password
#   3. Configure SSH public keys (copy from root and/or paste manually, validated)
#   4. Harden SSH (00-hardening.conf, sshd -t rollback guard, disables root and
#      password login ONLY after verifying a valid authorized_keys file)
#   5. Configure UFW firewall (deny incoming, limit SSH, optional 80/443+HTTP/3)
#   6. Configure Fail2ban (auto-detects backend = systemd on Debian 12 / Ubuntu 24.04)
#   7. Enable unattended security upgrades (non-interactive)
#   8. Configure swap + vm.swappiness=10 (idempotent, with dd fallback)
#   9. Limit systemd-journald log size to 100M
#  10. Run automated self-checks and print a summary with credentials & SSH tests
#
# Usage:
#   sudo bash server-security.sh
# ==============================================================================

set -Eeuo pipefail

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

# --- Global state & cleanup ---------------------------------------------------
TMP_DIR=""
SSH_KEYS_STAGING=""
CHECKS_PASSED=0
CHECKS_WARNED=0
CHECKS_FAILED=0

cleanup() {
  if [[ -n "$TMP_DIR" && -d "$TMP_DIR" ]]; then
    rm -rf "$TMP_DIR"
  fi
}

on_error() {
  local exit_code=$?
  local line_no=$1
  err "Script aborted on line ${line_no} (exit code: ${exit_code})."
  err "Keep your current root session open until you verify SSH access."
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

validate_username() {
  local name="$1"
  if [[ "$name" == "root" ]]; then
    return 1
  fi
  [[ "$name" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]]
}

validate_ssh_key_line() {
  local key_line="$1"
  local tmp_key_file="${TMP_DIR}/check_key.pub"
  key_line="${key_line//$'\r'/}"
  if [[ -z "$key_line" || "$key_line" =~ ^[[:space:]]*# ]]; then
    return 1
  fi
  printf '%s\n' "$key_line" > "$tmp_key_file"
  if ssh-keygen -lf "$tmp_key_file" >/dev/null 2>&1; then
    return 0
  fi
  return 1
}

validate_ssh_key_file() {
  local file_path="$1"
  [[ -s "$file_path" ]] || return 1
  local valid_count=0
  local line=""
  while IFS= read -r line || [[ -n "$line" ]]; do
    if validate_ssh_key_line "$line"; then
      valid_count=$((valid_count + 1))
    fi
  done < "$file_path"
  [[ "$valid_count" -gt 0 ]]
}

generate_strong_password() {
  # 24 characters: guaranteed uppercase, lowercase, digits, and safe symbols.
  # Excludes look-alike characters (0, O, 1, l, I) and shell quotes/slashes.
  local upper="ABCDEFGHJKLMNPQRSTUVWXYZ"
  local lower="abcdefghijkmnopqrstuvwxyz"
  local digits="23456789"
  # Keep '-' at the end so GNU tr treats it as a literal character, not a range.
  local symbols="@#%^*_+=-"
  local all="${upper}${lower}${digits}${symbols}"
  local raw=""
  local pass=""

  pick_from() {
    local charset="$1"
    local count="$2"
    LC_ALL=C tr -dc "$charset" < /dev/urandom | head -c "$count" || true
  }

  raw="$(pick_from "$upper" 4)$(pick_from "$lower" 4)$(pick_from "$digits" 4)$(pick_from "$symbols" 4)$(pick_from "$all" 8)"

  if command -v shuf >/dev/null 2>&1; then
    pass="$(printf '%s' "$raw" | fold -w1 | shuf | tr -d '\n')"
  else
    pass="$raw"
  fi

  if [[ "${#pass}" -lt 20 ]]; then
    pass="$(openssl rand -base64 24 | tr -d '/+=' | head -c 24)"
  fi
  printf '%s' "$pass"
}

is_private_ipv4() {
  local ip="$1"
  [[ "$ip" =~ ^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[0-1])\.|100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\.) ]]
}

detect_public_ip() {
  local ip=""
  # Prefer local routing table first (zero external network calls on standard VPS)
  if command -v ip >/dev/null 2>&1; then
    ip="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src") {print $(i+1); exit}}' || true)"
  fi
  if [[ -z "$ip" ]]; then
    ip="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
  fi
  # Only query an external endpoint if the server is behind NAT (RFC1918/CGNAT)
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

detect_ssh_service() {
  if systemctl list-unit-files --type=service 2>/dev/null | grep -q '^ssh\.service'; then
    printf 'ssh'
  elif systemctl list-unit-files --type=service 2>/dev/null | grep -q '^sshd\.service'; then
    printf 'sshd'
  else
    printf 'ssh'
  fi
}

check_port_spec() {
  local spec="$1"
  # Allowed formats: 8080, 8080/tcp, 51820/udp, 3000:3010/tcp
  [[ "$spec" =~ ^[0-9]{1,5}(:[0-9]{1,5})?(/(tcp|udp))?$ ]]
}

record_check() {
  local status="$1"
  local label="$2"
  local detail="${3:-}"

  case "$status" in
    OK)
      CHECKS_PASSED=$((CHECKS_PASSED + 1))
      ok "${label}${detail:+ — $detail}"
      ;;
    WARN)
      CHECKS_WARNED=$((CHECKS_WARNED + 1))
      warn "${label}${detail:+ — $detail}"
      ;;
    FAIL)
      CHECKS_FAILED=$((CHECKS_FAILED + 1))
      err "${label}${detail:+ — $detail}"
      ;;
  esac
}

# --- Preflight checks ---------------------------------------------------------
preflight_checks() {
  if [[ "${EUID}" -ne 0 ]]; then
    err "Run this script as root or with sudo: sudo bash $0"
    exit 1
  fi

  if [[ ! -r /dev/tty ]]; then
    err "Interactive terminal (/dev/tty) not available. Run directly in an SSH session."
    exit 1
  fi

  if [[ ! -f /etc/os-release ]]; then
    err "/etc/os-release not found — cannot detect OS."
    exit 1
  fi

  # shellcheck disable=SC1091
  . /etc/os-release
  OS_ID="${ID:-unknown}"
  OS_PRETTY="${PRETTY_NAME:-$OS_ID}"

  case "$OS_ID" in
    ubuntu|debian) ;;
    *)
      err "Only Ubuntu and Debian are supported (detected: ${OS_PRETTY})."
      exit 1
      ;;
  esac

  if ! command -v apt-get >/dev/null 2>&1; then
    err "apt-get not found."
    exit 1
  fi

  TMP_DIR="$(mktemp -d)"
  chmod 700 "$TMP_DIR"
  SSH_KEYS_STAGING="${TMP_DIR}/authorized_keys"
  : > "$SSH_KEYS_STAGING"
  chmod 600 "$SSH_KEYS_STAGING"
}

# --- Interactive prompts ------------------------------------------------------
collect_inputs() {
  section "Server hardening configuration (${OS_PRETTY})"

  # 1. Username
  USERNAME=""
  while true; do
    prompt_read "New sudo username (lowercase letters, digits, '-' or '_')" USERNAME "deploy"
    if validate_username "$USERNAME"; then
      break
    fi
    warn "Invalid username '${USERNAME}'. Use lowercase letters, digits, '-' or '_' (not 'root')."
  done

  USER_EXISTS=false
  RESET_PASSWORD=true
  if id "$USERNAME" >/dev/null 2>&1; then
    USER_EXISTS=true
    warn "User '${USERNAME}' already exists."
    if ! prompt_yes_no "Generate and set a new strong sudo password for '${USERNAME}'?" "n"; then
      RESET_PASSWORD=false
    fi
  fi

  GENERATED_PASSWORD=""
  if [[ "$RESET_PASSWORD" == true ]]; then
    GENERATED_PASSWORD="$(generate_strong_password)"
  fi

  # 2. Public IP and ~/.ssh/config alias
  local detected_ip=""
  detected_ip="$(detect_public_ip)"
  prompt_read "Server IP address (used for final SSH verification commands)" SERVER_IP "$detected_ip"
  prompt_read "Short alias for your local ~/.ssh/config" SSH_ALIAS "$(hostname -s 2>/dev/null || echo my-vps)"

  # 3. SSH public keys
  section "SSH key setup for user '${USERNAME}'"
  local root_keys_valid=false
  if [[ -s /root/.ssh/authorized_keys ]] && validate_ssh_key_file /root/.ssh/authorized_keys; then
    root_keys_valid=true
    info "Found existing SSH key(s) in /root/.ssh/authorized_keys:"
    ssh-keygen -lf /root/.ssh/authorized_keys 2>/dev/null | sed 's/^/    /' || true
  fi

  local existing_user_keys=false
  if [[ "$USER_EXISTS" == true && -s "/home/${USERNAME}/.ssh/authorized_keys" ]] && validate_ssh_key_file "/home/${USERNAME}/.ssh/authorized_keys"; then
    existing_user_keys=true
    info "User '${USERNAME}' already has valid SSH key(s):"
    ssh-keygen -lf "/home/${USERNAME}/.ssh/authorized_keys" 2>/dev/null | sed 's/^/    /' || true
    cat "/home/${USERNAME}/.ssh/authorized_keys" >> "$SSH_KEYS_STAGING"
    printf '\n' >> "$SSH_KEYS_STAGING"
  fi

  local need_manual_key=false
  if [[ "$root_keys_valid" == true ]]; then
    printf "\nChoose SSH key source for '%s':\n" "$USERNAME" >/dev/tty
    printf "  1) Copy key(s) from /root/.ssh/authorized_keys (recommended)\n" >/dev/tty
    printf "  2) Paste a public SSH key manually\n" >/dev/tty
    printf "  3) Copy root key(s) AND add another key manually\n" >/dev/tty
    local key_choice=""
    while true; do
      prompt_read "Choice (1/2/3)" key_choice "1"
      case "$key_choice" in
        1)
          cat /root/.ssh/authorized_keys >> "$SSH_KEYS_STAGING"
          printf '\n' >> "$SSH_KEYS_STAGING"
          break
          ;;
        2)
          : > "$SSH_KEYS_STAGING"
          need_manual_key=true
          break
          ;;
        3)
          cat /root/.ssh/authorized_keys >> "$SSH_KEYS_STAGING"
          printf '\n' >> "$SSH_KEYS_STAGING"
          need_manual_key=true
          break
          ;;
        *) warn "Please enter 1, 2, or 3." ;;
      esac
    done
  elif [[ "$existing_user_keys" == true ]]; then
    if prompt_yes_no "Add another public SSH key manually?" "n"; then
      need_manual_key=true
    fi
  else
    warn "No valid SSH keys found in /root/.ssh/authorized_keys."
    info "A public SSH key is required before disabling password login so you cannot lock yourself out."
    info "Get your public key on your local machine:"
    printf "    Windows PowerShell: type \$env:USERPROFILE\\.ssh\\id_ed25519.pub\n" >/dev/tty
    printf "    Linux / macOS:      cat ~/.ssh/id_ed25519.pub\n" >/dev/tty
    printf "    Generate a new key: ssh-keygen -t ed25519 -a 100 -C \"laptop\"\n\n" >/dev/tty
    need_manual_key=true
  fi

  if [[ "$need_manual_key" == true ]]; then
    local pasted_key=""
    while true; do
      prompt_read "Paste your public SSH key (starts with ssh-ed25519 / ssh-rsa / ecdsa-...)" pasted_key ""
      if validate_ssh_key_line "$pasted_key"; then
        printf '%s\n' "${pasted_key//$'\r'/}" >> "$SSH_KEYS_STAGING"
        ok "SSH key validated and added."
        if ! prompt_yes_no "Add another public SSH key?" "n"; then
          break
        fi
      else
        warn "That line does not look like a valid OpenSSH public key. Paste the entire single line."
      fi
    done
  fi

  # Remove blank lines, comments, and duplicates, then verify
  awk 'NF && $1 !~ /^#/ && !seen[$0]++' "$SSH_KEYS_STAGING" > "${SSH_KEYS_STAGING}.clean"
  mv "${SSH_KEYS_STAGING}.clean" "$SSH_KEYS_STAGING"
  chmod 600 "$SSH_KEYS_STAGING"

  if ! validate_ssh_key_file "$SSH_KEYS_STAGING"; then
    err "No valid SSH public keys collected. Aborting to prevent lockout."
    exit 1
  fi

  # 4. Firewall (UFW)
  section "Firewall (UFW)"
  OPEN_WEB_PORTS=true
  if ! prompt_yes_no "Open web ports 80/tcp, 443/tcp, and 443/udp (HTTP/HTTPS/HTTP3)?" "y"; then
    OPEN_WEB_PORTS=false
  fi

  EXTRA_PORTS=()
  local extra_ports_raw=""
  prompt_read "Extra ports to allow (space-separated, e.g. '8080/tcp 51820/udp', Enter to skip)" extra_ports_raw ""
  if [[ -n "$extra_ports_raw" ]]; then
    local extra_ports_tokens=()
    read -r -a extra_ports_tokens <<< "$extra_ports_raw"
    local p=""
    for p in "${extra_ports_tokens[@]}"; do
      if check_port_spec "$p"; then
        EXTRA_PORTS+=("$p")
      else
        warn "Skipping invalid port spec '${p}'."
      fi
    done
  fi

  # 5. Unattended upgrades
  section "Automatic security updates"
  ENABLE_AUTO_REBOOT=true
  if ! prompt_yes_no "Enable automatic 04:00 reboot when kernel updates require it?" "y"; then
    ENABLE_AUTO_REBOOT=false
  fi

  # 6. Swap
  section "Swap file"
  CONFIGURE_SWAP=false
  SWAP_SIZE=""
  if swapon --show --noheadings | grep -q .; then
    info "Swap is already active on this server:"
    swapon --show | sed 's/^/    /'
    if prompt_yes_no "Keep existing swap unchanged?" "y"; then
      CONFIGURE_SWAP=false
    else
      warn "To replace existing swap, disable it manually with swapoff after this script. Skipping swap step."
      CONFIGURE_SWAP=false
    fi
  else
    local ram_mb=""
    ram_mb="$(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo 2>/dev/null || echo 1024)"
    local default_swap="1G"
    if [[ "$ram_mb" -le 2048 ]]; then
      default_swap="2G"
    fi
    info "Detected RAM: ~${ram_mb} MB."
    while true; do
      prompt_read "Swap size (e.g. 1G, 2G, or 0 to skip)" SWAP_SIZE "$default_swap"
      if [[ "$SWAP_SIZE" == "0" || "${SWAP_SIZE,,}" == "no" || "${SWAP_SIZE,,}" == "skip" ]]; then
        CONFIGURE_SWAP=false
        break
      elif [[ "$SWAP_SIZE" =~ ^[0-9]+[GM]$ ]]; then
        CONFIGURE_SWAP=true
        break
      else
        warn "Use a size like 1G, 2G, 512M, or 0."
      fi
    done
  fi

  # Confirmation summary
  section "Planned changes"
  printf "  OS:                %s\n" "$OS_PRETTY"
  printf "  User:              %s (%s)\n" "$USERNAME" "$([[ "$USER_EXISTS" == true ]] && echo "existing" || echo "will be created")"
  printf "  Sudo password:     %s\n" "$([[ "$RESET_PASSWORD" == true ]] && echo "auto-generated (shown at the end)" || echo "unchanged")"
  printf "  SSH keys:          %d valid key(s)\n" "$(wc -l < "$SSH_KEYS_STAGING")"
  printf "  SSH hardening:     PermitRootLogin=no, PasswordAuth=no, AllowUsers=%s\n" "$USERNAME"
  printf "  UFW firewall:      OpenSSH (limit)%s%s\n" \
    "$([[ "$OPEN_WEB_PORTS" == true ]] && echo ", 80/tcp, 443/tcp, 443/udp" || echo "")" \
    "$([[ "${#EXTRA_PORTS[@]}" -gt 0 ]] && echo ", ${EXTRA_PORTS[*]}" || echo "")"
  printf "  Fail2ban:          sshd jail (auto-detected backend)\n"
  printf "  Security updates:  unattended-upgrades (04:00 auto-reboot: %s)\n" "$([[ "$ENABLE_AUTO_REBOOT" == true ]] && echo "yes" || echo "no")"
  printf "  Swap:              %s\n" "$([[ "$CONFIGURE_SWAP" == true ]] && echo "${SWAP_SIZE} + vm.swappiness=10" || echo "skip")"
  printf "  Journald:          SystemMaxUse=100M\n\n"

  if ! prompt_yes_no "Apply these settings now?" "y"; then
    info "Cancelled by user. No changes were made."
    exit 0
  fi
}

# --- Execution steps ----------------------------------------------------------
step_update_system() {
  section "1/9. Updating system packages"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -y
  apt-get -y \
    -o Dpkg::Options::="--force-confdef" \
    -o Dpkg::Options::="--force-confold" \
    full-upgrade
  apt-get -y autoremove
  # Ensure openssl and ca-certificates exist; install sudo only if missing
  # (avoids conflicting with native sudo-rs on Ubuntu 26.04+)
  apt-get -y install openssl ca-certificates
  if ! command -v sudo >/dev/null 2>&1; then
    apt-get -y install sudo
  fi
  ok "System packages updated."
}

step_setup_user() {
  section "2/9. Configuring user '${USERNAME}'"
  if ! id "$USERNAME" >/dev/null 2>&1; then
    adduser --disabled-password --gecos "" "$USERNAME"
    ok "User '${USERNAME}' created."
  else
    info "User '${USERNAME}' already exists."
  fi

  if [[ "$RESET_PASSWORD" == true ]]; then
    # printf is a bash builtin, so the password never appears in process args
    printf '%s:%s\n' "$USERNAME" "$GENERATED_PASSWORD" | chpasswd
    ok "Set a new strong sudo password for '${USERNAME}'."
  fi

  usermod -aG sudo "$USERNAME"
  ok "User '${USERNAME}' added to the sudo group."
}

step_setup_ssh_keys() {
  section "3/9. Installing SSH authorized_keys"
  local user_home=""
  user_home="$(getent passwd "$USERNAME" | cut -d: -f6)"
  if [[ -z "$user_home" || ! -d "$user_home" ]]; then
    err "Home directory not found for user '${USERNAME}'."
    exit 1
  fi

  local ssh_dir="${user_home}/.ssh"
  local auth_keys="${ssh_dir}/authorized_keys"

  mkdir -p "$ssh_dir"
  chmod 700 "$ssh_dir"
  install -m 600 -o "$USERNAME" -g "$USERNAME" "$SSH_KEYS_STAGING" "$auth_keys"
  chown "${USERNAME}:${USERNAME}" "$ssh_dir"

  if ! validate_ssh_key_file "$auth_keys"; then
    err "Critical error: ${auth_keys} failed validation! Aborting before SSH hardening."
    exit 1
  fi

  ok "SSH keys installed in ${auth_keys} (mode 600)."
}

step_harden_ssh() {
  section "4/9. Hardening SSH"
  local user_home=""
  user_home="$(getent passwd "$USERNAME" | cut -d: -f6)"
  local auth_keys="${user_home}/.ssh/authorized_keys"

  # Final anti-lockout guard
  if ! validate_ssh_key_file "$auth_keys"; then
    err "Stop: '${USERNAME}' has no valid SSH key. Refusing to disable root/password login."
    exit 1
  fi

  local sshd_main="/etc/ssh/sshd_config"
  local sshd_dir="/etc/ssh/sshd_config.d"
  local hardening_file="${sshd_dir}/00-hardening.conf"
  local backup_main="${TMP_DIR}/sshd_config.bak"

  mkdir -p "$sshd_dir"
  cp "$sshd_main" "$backup_main"

  if ! grep -Eq '^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config\.d/\*\.conf' "$sshd_main"; then
    warn "Include /etc/ssh/sshd_config.d/*.conf not found in ${sshd_main} — prepending it."
    {
      printf 'Include /etc/ssh/sshd_config.d/*.conf\n\n'
      cat "$backup_main"
    } > "$sshd_main"
  fi

  cat > "$hardening_file" <<EOF
# Managed by server-security.sh
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
AllowUsers ${USERNAME}
MaxAuthTries 3
LoginGraceTime 30
X11Forwarding no
EOF
  chmod 644 "$hardening_file"

  # Ubuntu 24.04 / 26.04 socket-activated ssh.socket may not have /run/sshd yet
  mkdir -p /run/sshd
  chmod 0755 /run/sshd

  if ! sshd -t; then
    err "sshd -t failed! Rolling back SSH configuration changes..."
    rm -f "$hardening_file"
    cp "$backup_main" "$sshd_main"
    exit 1
  fi

  local ssh_svc=""
  ssh_svc="$(detect_ssh_service)"
  systemctl daemon-reload 2>/dev/null || true
  if systemctl is-active --quiet "${ssh_svc}.service" 2>/dev/null; then
    systemctl reload "${ssh_svc}.service" 2>/dev/null || systemctl restart "${ssh_svc}.service"
  elif systemctl is-active --quiet "${ssh_svc}.socket" 2>/dev/null; then
    systemctl restart "${ssh_svc}.socket"
  else
    systemctl restart "${ssh_svc}.service"
  fi
  ok "SSH hardening applied (${hardening_file}); service '${ssh_svc}' reloaded."
}

step_setup_ufw() {
  section "5/9. Configuring UFW firewall"
  export DEBIAN_FRONTEND=noninteractive
  apt-get -y install ufw

  ufw default deny incoming
  ufw default allow outgoing

  if ufw app list 2>/dev/null | grep -qw 'OpenSSH'; then
    ufw limit OpenSSH
  else
    ufw limit 22/tcp
  fi

  if [[ "$OPEN_WEB_PORTS" == true ]]; then
    ufw allow 80/tcp
    ufw allow 443/tcp
    ufw allow 443/udp
  fi

  local p=""
  for p in "${EXTRA_PORTS[@]}"; do
    ufw allow "$p"
  done

  ufw --force enable
  ok "UFW firewall enabled."
}

step_setup_fail2ban() {
  section "6/9. Configuring Fail2ban"
  export DEBIAN_FRONTEND=noninteractive
  apt-get -y install fail2ban

  local use_systemd_backend=false
  if [[ ! -f /var/log/auth.log ]] || ! systemctl is-active --quiet rsyslog 2>/dev/null; then
    use_systemd_backend=true
    info "Using Fail2ban backend = systemd (standard on Ubuntu 24.04/26.04 and Debian 12+)."
    apt-get -y install python3-systemd || warn "Could not install python3-systemd; falling back to default systemd backend."
  fi

  if [[ "$use_systemd_backend" == true ]]; then
    cat > /etc/fail2ban/jail.local <<'EOF'
[DEFAULT]
bantime = 1h
findtime = 10m
maxretry = 5

[sshd]
enabled = true
backend = systemd
EOF
  else
    cat > /etc/fail2ban/jail.local <<'EOF'
[DEFAULT]
bantime = 1h
findtime = 10m
maxretry = 5

[sshd]
enabled = true
EOF
  fi

  systemctl enable --now fail2ban
  systemctl restart fail2ban
  sleep 2
  ok "Fail2ban started."
}

step_setup_unattended_upgrades() {
  section "7/9. Configuring unattended security upgrades"
  export DEBIAN_FRONTEND=noninteractive
  apt-get -y install unattended-upgrades

  cat > /etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF

  if [[ "$ENABLE_AUTO_REBOOT" == true ]]; then
    cat > /etc/apt/apt.conf.d/52unattended-reboot <<'EOF'
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "04:00";
EOF
  else
    rm -f /etc/apt/apt.conf.d/52unattended-reboot
  fi

  ok "Unattended security upgrades configured."
}

step_setup_swap() {
  section "8/9. Configuring Swap"
  if [[ "$CONFIGURE_SWAP" != true ]]; then
    info "Swap step skipped."
    return 0
  fi

  local swapfile="/swapfile"
  if [[ -f "$swapfile" ]]; then
    warn "${swapfile} already exists — skipping file creation."
  else
    if ! fallocate -l "$SWAP_SIZE" "$swapfile" 2>/dev/null; then
      warn "fallocate failed on this filesystem — creating swap via dd..."
      local count_mb=1024
      if [[ "$SWAP_SIZE" =~ ^([0-9]+)G$ ]]; then
        count_mb=$(( BASH_REMATCH[1] * 1024 ))
      elif [[ "$SWAP_SIZE" =~ ^([0-9]+)M$ ]]; then
        count_mb="${BASH_REMATCH[1]}"
      fi
      dd if=/dev/zero of="$swapfile" bs=1M count="$count_mb" status=progress
    fi
    chmod 600 "$swapfile"
    mkswap "$swapfile" >/dev/null
  fi

  if ! swapon --show=NAME --noheadings | grep -qx "$swapfile"; then
    if ! swapon "$swapfile"; then
      warn "Could not enable swap (may be restricted by VPS virtualization). Removing ${swapfile}."
      rm -f "$swapfile"
      return 0
    fi
  fi

  if ! grep -Eq '^[[:space:]]*/swapfile[[:space:]]' /etc/fstab; then
    printf '/swapfile none swap sw 0 0\n' >> /etc/fstab
  fi

  printf 'vm.swappiness=10\n' > /etc/sysctl.d/99-swap.conf
  sysctl -p /etc/sysctl.d/99-swap.conf >/dev/null || true
  ok "Swap (${SWAP_SIZE}) and vm.swappiness=10 configured."
}

step_setup_journald() {
  section "9/9. Limiting systemd-journald log size"
  mkdir -p /etc/systemd/journald.conf.d
  printf '[Journal]\nSystemMaxUse=100M\n' > /etc/systemd/journald.conf.d/size.conf
  systemctl restart systemd-journald
  ok "systemd-journald capped at 100M."
}

# --- Verification & final summary ---------------------------------------------
run_verification() {
  section "Self-verification checks"

  if id -nG "$USERNAME" 2>/dev/null | grep -qw sudo; then
    record_check OK "User & sudo" "'${USERNAME}' is in the sudo group"
  else
    record_check FAIL "User & sudo" "'${USERNAME}' is not in sudo"
  fi

  local user_home=""
  user_home="$(getent passwd "$USERNAME" | cut -d: -f6)"
  local auth_keys="${user_home}/.ssh/authorized_keys"
  local perm=""
  perm="$(stat -c '%a' "$auth_keys" 2>/dev/null || echo '???')"
  if validate_ssh_key_file "$auth_keys" && [[ "$perm" == "600" ]]; then
    record_check OK "SSH authorized_keys" "$(wc -l < "$auth_keys") key(s), mode ${perm}"
  else
    record_check FAIL "SSH authorized_keys" "check ${auth_keys} (mode: ${perm})"
  fi

  local sshd_effective=""
  sshd_effective="$(sshd -T 2>/dev/null || true)"
  check_sshd_opt() {
    local opt="$1"
    local expected="$2"
    local actual=""
    actual="$(printf '%s\n' "$sshd_effective" | awk -v k="$opt" '$1==k {$1=""; sub(/^ /,""); print; exit}')"
    if [[ "$actual" == "$expected" ]]; then
      record_check OK "SSH ${opt}" "$actual"
    else
      record_check FAIL "SSH ${opt}" "expected '${expected}', got '${actual:-<empty>}' (check earlier directives in /etc/ssh/sshd_config and /etc/ssh/sshd_config.d/)"
    fi
  }
  check_sshd_opt "permitrootlogin" "no"
  check_sshd_opt "passwordauthentication" "no"
  check_sshd_opt "kbdinteractiveauthentication" "no"
  check_sshd_opt "pubkeyauthentication" "yes"
  check_sshd_opt "allowusers" "$USERNAME"
  check_sshd_opt "maxauthtries" "3"

  if ufw status 2>/dev/null | grep -q '^Status: active'; then
    record_check OK "UFW firewall" "active"
  else
    record_check FAIL "UFW firewall" "not active"
  fi

  if fail2ban-client status sshd >/dev/null 2>&1; then
    record_check OK "Fail2ban (sshd)" "running"
  else
    record_check FAIL "Fail2ban (sshd)" "not running (inspect: journalctl -u fail2ban -n 30)"
  fi

  if [[ -f /etc/apt/apt.conf.d/20auto-upgrades ]] && unattended-upgrade --dry-run >/dev/null 2>&1; then
    record_check OK "Unattended-upgrades" "enabled and passed dry-run"
  else
    record_check WARN "Unattended-upgrades" "verify manually: sudo unattended-upgrade --dry-run --debug"
  fi

  local swap_total=""
  swap_total="$(free -h | awk '/^Swap:/ {print $2}')"
  if swapon --show --noheadings | grep -q .; then
    local swappiness=""
    swappiness="$(sysctl -n vm.swappiness 2>/dev/null || echo '?')"
    record_check OK "Swap" "${swap_total}, vm.swappiness=${swappiness}"
  elif [[ "$CONFIGURE_SWAP" == true ]]; then
    record_check WARN "Swap" "not active (may be restricted by VPS host)"
  else
    record_check OK "Swap" "skipped by user"
  fi

  if systemctl is-active --quiet systemd-journald && grep -q 'SystemMaxUse=100M' /etc/systemd/journald.conf.d/size.conf 2>/dev/null; then
    record_check OK "Journald" "active, capped at 100M"
  else
    record_check WARN "Journald" "check /etc/systemd/journald.conf.d/size.conf"
  fi

  printf "\nVerification summary: ${C_GREEN}OK=%d${C_RESET}, ${C_YELLOW}WARN=%d${C_RESET}, ${C_RED}FAIL=%d${C_RESET}\n" \
    "$CHECKS_PASSED" "$CHECKS_WARNED" "$CHECKS_FAILED"
}

print_final_summary() {
  local display_ip="${SERVER_IP:-<SERVER_IP>}"

  printf "\n${C_BOLD}======================================================================${C_RESET}\n"
  printf "${C_BOLD}${C_GREEN}  SERVER HARDENING COMPLETE${C_RESET}\n"
  printf "${C_BOLD}======================================================================${C_RESET}\n"
  printf "  Server IP:      %s\n" "$display_ip"
  printf "  Username:       %s\n" "$USERNAME"
  if [[ -n "$GENERATED_PASSWORD" ]]; then
    printf "  Sudo password:  ${C_BOLD}${C_YELLOW}%s${C_RESET}\n" "$GENERATED_PASSWORD"
    printf "  ${C_YELLOW}Save this password in your password manager now — it is NOT stored on disk!${C_RESET}\n"
    unset GENERATED_PASSWORD
  fi
  printf "${C_BOLD}----------------------------------------------------------------------${C_RESET}\n"
  printf "  Optional entry for your local ~/.ssh/config:\n\n"
  cat <<EOF
    Host ${SSH_ALIAS}
      HostName ${display_ip}
      User ${USERNAME}
      IdentityFile ~/.ssh/id_ed25519
EOF
  printf "\n${C_BOLD}----------------------------------------------------------------------${C_RESET}\n"
  printf "  ${C_BOLD}${C_RED}IMPORTANT: Do NOT close this terminal until you test in a NEW window:${C_RESET}\n\n"
  cat <<EOF
    1) Verify key login and sudo:
       ssh ${USERNAME}@${display_ip}
       sudo whoami                         # expected output: root

    2) Verify root and password login are rejected:
       ssh root@${display_ip}              # should be denied
       ssh -o PubkeyAuthentication=no -o PreferredAuthentications=password ${USERNAME}@${display_ip}
EOF
  printf "${C_BOLD}======================================================================${C_RESET}\n"

  if [[ -f /var/run/reboot-required ]]; then
    printf "\n"
    warn "/var/run/reboot-required detected — system updates require a reboot."
    warn "Test SSH access in a NEW terminal window first!"
    if prompt_yes_no "Have you verified SSH login and want to reboot now?" "n"; then
      info "Rebooting server..."
      reboot
    else
      info "Reboot postponed. Run 'sudo reboot' when ready."
    fi
  fi
}

main() {
  preflight_checks
  collect_inputs
  step_update_system
  step_setup_user
  step_setup_ssh_keys
  step_harden_ssh
  step_setup_ufw
  step_setup_fail2ban
  step_setup_unattended_upgrades
  step_setup_swap
  step_setup_journald
  run_verification
  print_final_summary
}

main "$@"
