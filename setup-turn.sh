#!/usr/bin/env bash
# setup-turn.sh - install and configure a self-hosted coturn STUN/TURN server on Ubuntu/Debian.
#
# Usage (as root):
#   TURN_DOMAIN=turn.example.com VPS_IP=203.0.113.10 SSL_EMAIL=you@example.com bash setup-turn.sh
#
# Optional:
#   TURN_SECRET=<64 hex chars>  Shared secret for TURN REST API credentials.
#                               If omitted, the script generates one on the first run,
#                               stores it in /etc/coturn-auth-secret, and reuses it.
#
# The script is safe to run again: existing certificate, secret and firewall rules are kept.

set -euo pipefail

TURN_DOMAIN="${TURN_DOMAIN:-}"
VPS_IP="${VPS_IP:-}"
SSL_EMAIL="${SSL_EMAIL:-}"
TURN_SECRET="${TURN_SECRET:-}"

SECRET_FILE="/etc/coturn-auth-secret"
CONF_FILE="/etc/turnserver.conf"
DEFAULT_FILE="/etc/default/coturn"
CERT_DIR="/etc/letsencrypt/live/${TURN_DOMAIN}"
DEPLOY_HOOK="/etc/letsencrypt/renewal-hooks/deploy/restart-coturn.sh"

log() { printf '\n[setup-turn] %s\n' "$*"; }
fail() { printf '\n[setup-turn] ERROR: %s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------------------
# 1. Validate input
# ---------------------------------------------------------------------------
[[ "${EUID}" -eq 0 ]] || fail "Run this script as root (use sudo or log in as root)."
[[ -n "${TURN_DOMAIN}" ]] || fail "TURN_DOMAIN is required (for example turn.example.com)."
[[ -n "${VPS_IP}" ]] || fail "VPS_IP is required (the public IPv4 address of this server)."
[[ -n "${SSL_EMAIL}" ]] || fail "SSL_EMAIL is required (used for the Let's Encrypt certificate)."

[[ "${TURN_DOMAIN}" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ && "${TURN_DOMAIN}" == *.* ]] \
    || fail "TURN_DOMAIN does not look like a domain name."
[[ "${VPS_IP}" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || fail "VPS_IP must be an IPv4 address."
[[ "${SSL_EMAIL}" =~ ^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$ ]] \
    || fail "SSL_EMAIL does not look like an email address."

if [[ -n "${TURN_SECRET}" ]]; then
    [[ "${TURN_SECRET}" =~ ^[0-9a-fA-F]{64}$ ]] \
        || fail "TURN_SECRET must be 64 hex characters (generate with: openssl rand -hex 32)."
fi

# ---------------------------------------------------------------------------
# 2. Install packages
# ---------------------------------------------------------------------------
log "Installing coturn, certbot and ufw"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y coturn certbot ufw openssl

# ---------------------------------------------------------------------------
# 3. Firewall (UFW rules are idempotent: repeats are skipped)
# ---------------------------------------------------------------------------
log "Configuring UFW firewall"
ufw allow 22/tcp comment "SSH"
ufw allow 80/tcp comment "HTTP for certbot"
ufw allow 3478/tcp comment "STUN/TURN TCP"
ufw allow 3478/udp comment "STUN/TURN UDP"
ufw allow 5349/tcp comment "TURNS TLS TCP"
ufw allow 5349/udp comment "TURNS TLS UDP"
ufw allow 49152:65535/udp comment "WebRTC relay UDP range"
ufw --force enable

# ---------------------------------------------------------------------------
# 4. Let's Encrypt certificate
# ---------------------------------------------------------------------------
log "Requesting Let's Encrypt certificate for ${TURN_DOMAIN}"
certbot certonly --standalone \
    -d "${TURN_DOMAIN}" \
    --non-interactive \
    --agree-tos \
    -m "${SSL_EMAIL}" \
    --keep-until-expiring

[[ -f "${CERT_DIR}/fullchain.pem" && -f "${CERT_DIR}/privkey.pem" ]] \
    || fail "Certificate files were not found in ${CERT_DIR}."

# Give coturn (through the ssl-cert group) read access to the certificate,
# without making the private key world-readable.
grant_cert_access() {
    groupadd -f ssl-cert
    chgrp ssl-cert /etc/letsencrypt/live
    chmod 750 /etc/letsencrypt/live
    chgrp -R ssl-cert /etc/letsencrypt/archive
    find /etc/letsencrypt/archive -type d -exec chmod 750 {} +
    find /etc/letsencrypt/archive -type f -exec chmod 640 {} +
}

COTURN_USER="$(systemctl show -p User --value coturn.service 2>/dev/null || true)"
COTURN_USER="${COTURN_USER:-turnserver}"
log "Using coturn service user: ${COTURN_USER}"
grant_cert_access
if id "${COTURN_USER}" >/dev/null 2>&1; then
    usermod -aG ssl-cert "${COTURN_USER}"
else
    echo "[setup-turn] WARNING: user ${COTURN_USER} not found; coturn may not read the certificate." >&2
fi

# ---------------------------------------------------------------------------
# 5. Certbot deploy hook: fix permissions and restart coturn after renewal
# ---------------------------------------------------------------------------
log "Installing certbot deploy hook ${DEPLOY_HOOK}"
mkdir -p "$(dirname "${DEPLOY_HOOK}")"
cat > "${DEPLOY_HOOK}" <<'HOOK'
#!/usr/bin/env bash
# Runs after each successful certificate renewal (including the first issue).
set -euo pipefail
groupadd -f ssl-cert
chgrp ssl-cert /etc/letsencrypt/live
chmod 750 /etc/letsencrypt/live
chgrp -R ssl-cert /etc/letsencrypt/archive
find /etc/letsencrypt/archive -type d -exec chmod 750 {} +
find /etc/letsencrypt/archive -type f -exec chmod 640 {} +
systemctl restart coturn.service
HOOK
chmod 755 "${DEPLOY_HOOK}"

# ---------------------------------------------------------------------------
# 6. Shared secret for TURN REST API credentials
# ---------------------------------------------------------------------------
log "Preparing TURN shared secret"
if [[ -n "${TURN_SECRET}" ]]; then
    printf '%s' "${TURN_SECRET}" > "${SECRET_FILE}"
elif [[ -s "${SECRET_FILE}" ]]; then
    TURN_SECRET="$(cat "${SECRET_FILE}")"
else
    TURN_SECRET="$(openssl rand -hex 32)"
    printf '%s' "${TURN_SECRET}" > "${SECRET_FILE}"
fi
chmod 600 "${SECRET_FILE}"
[[ "${TURN_SECRET}" =~ ^[0-9a-fA-F]{64}$ ]] \
    || fail "The secret in ${SECRET_FILE} is not 64 hex characters. Remove that file and run again."

# ---------------------------------------------------------------------------
# 7. Enable coturn service
# ---------------------------------------------------------------------------
log "Enabling coturn in ${DEFAULT_FILE}"
touch "${DEFAULT_FILE}"
if grep -qE '^#?TURNSERVER_ENABLED=' "${DEFAULT_FILE}"; then
    sed -i -E 's/^#?TURNSERVER_ENABLED=.*/TURNSERVER_ENABLED=1/' "${DEFAULT_FILE}"
else
    printf '\nTURNSERVER_ENABLED=1\n' >> "${DEFAULT_FILE}"
fi

# ---------------------------------------------------------------------------
# 8. Write /etc/turnserver.conf
# ---------------------------------------------------------------------------
log "Writing ${CONF_FILE}"
cat > "${CONF_FILE}" <<EOF
# Managed by setup-turn.sh.
# STUN/TURN listening ports
listening-port=3478
tls-listening-port=5349
min-port=49152
max-port=65535

# Public address and realm
external-ip=${VPS_IP}
realm=${TURN_DOMAIN}
server-name=${TURN_DOMAIN}

# TURN REST API credentials (time-limited, HMAC-SHA1)
use-auth-secret
static-auth-secret=${TURN_SECRET}
lt-cred-mech

# TLS certificate (Let's Encrypt)
cert=/etc/letsencrypt/live/${TURN_DOMAIN}/fullchain.pem
pkey=/etc/letsencrypt/live/${TURN_DOMAIN}/privkey.pem
fingerprint
no-tlsv1
no-tlsv1_1

# Hardening
no-cli
no-loopback-peers
no-multicast-peers
EOF
chmod 600 "${CONF_FILE}"

# ---------------------------------------------------------------------------
# 9. Start coturn and verify
# ---------------------------------------------------------------------------
log "Starting coturn"
systemctl daemon-reload
systemctl enable coturn.service >/dev/null
systemctl restart coturn.service
sleep 2

if ! systemctl is-active --quiet coturn.service; then
    journalctl -u coturn.service -n 40 --no-pager || true
    fail "coturn failed to start. Read the log above."
fi

log "coturn is active"
if command -v ss >/dev/null 2>&1; then
    ss -lntup | grep -E ':(3478|5349)\b' || echo "[setup-turn] WARNING: ports 3478/5349 are not listening yet." >&2
fi

log "Done. Copy these values into Vercel (Project -> Settings -> Environment Variables), then redeploy:"
printf 'TURN_DOMAIN=%s\nTURN_SERVER_IP=%s\nTURN_SECRET=%s\n' "${TURN_DOMAIN}" "${VPS_IP}" "${TURN_SECRET}"
