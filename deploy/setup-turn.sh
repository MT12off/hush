#!/usr/bin/env bash
#
# Install coturn on a fresh Debian/Ubuntu box and wire it up for Hush.
#
#   sudo bash deploy/setup-turn.sh turn.example.com
#
# The hostname must already point at this machine (an A record). Afterwards the
# script prints the two environment variables to paste into Render:
#
#   TURN_URLS=...
#   TURN_SECRET=...
#
# It is safe to re-run: the existing secret is kept unless --new-secret is given.

set -euo pipefail

DOMAIN="${1:-}"
NEW_SECRET="${2:-}"
CONF=/etc/turnserver.conf
REALM="${DOMAIN}"

if [[ -z "$DOMAIN" ]]; then
  echo "usage: sudo bash deploy/setup-turn.sh <turn-hostname> [--new-secret]" >&2
  echo "example: sudo bash deploy/setup-turn.sh turn.example.com" >&2
  exit 1
fi

if [[ "$(id -u)" -ne 0 ]]; then
  echo "run this with sudo" >&2
  exit 1
fi

if ! command -v apt-get >/dev/null; then
  echo "this script targets Debian/Ubuntu (apt-get not found)" >&2
  exit 1
fi

echo "==> installing coturn"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq coturn ca-certificates curl openssl >/dev/null

echo "==> making sure the service is allowed to start"
# Debian ships coturn disabled by default.
if [[ -f /etc/default/coturn ]]; then
  sed -i 's/^#\?TURNSERVER_ENABLED=.*/TURNSERVER_ENABLED=1/' /etc/default/coturn
else
  echo 'TURNSERVER_ENABLED=1' > /etc/default/coturn
fi

echo "==> working out the network layout"
PUBLIC_IP="$(curl -fsS --max-time 8 https://api.ipify.org || true)"
LOCAL_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
EXTERNAL_LINE=""
if [[ -n "$PUBLIC_IP" && -n "$LOCAL_IP" && "$PUBLIC_IP" != "$LOCAL_IP" ]]; then
  EXTERNAL_LINE="external-ip=${PUBLIC_IP}/${LOCAL_IP}"
  echo "    behind NAT: public ${PUBLIC_IP}, local ${LOCAL_IP}"
else
  echo "    public IP: ${PUBLIC_IP:-unknown}"
fi

# Reuse the secret so re-running doesn't silently break a live deployment.
SECRET=""
if [[ "$NEW_SECRET" != "--new-secret" && -f "$CONF" ]]; then
  SECRET="$(sed -n 's/^static-auth-secret=//p' "$CONF" | head -n1)"
fi
if [[ -z "$SECRET" ]]; then
  SECRET="$(openssl rand -hex 32)"
  echo "==> generated a new shared secret"
else
  echo "==> keeping the existing shared secret"
fi

echo "==> writing ${CONF}"
cat > "$CONF" <<EOF
# Managed by Hush deploy/setup-turn.sh on $(date -u +%Y-%m-%dT%H:%M:%SZ)
listening-port=3478
fingerprint
use-auth-secret
static-auth-secret=${SECRET}
realm=${REALM}
server-name=${REALM}
${EXTERNAL_LINE}

# Relay ports — these must be reachable from the internet too.
min-port=49160
max-port=49200

# Hush never uses the telnet CLI or multicast.
no-cli
no-multicast-peers
no-loopback-peers
stale-nonce=600
total-quota=1200
user-quota=12

# Logs (journalctl -u coturn)
log-file=stdout
simple-log

# TLS on 5349 is optional but makes the relay look like ordinary HTTPS.
# Add cert/pkey paths, then add turns:host:5349?transport=tcp to TURN_URLS.
# tls-listening-port=5349
# cert=/etc/letsencrypt/live/${REALM}/fullchain.pem
# pkey=/etc/letsencrypt/live/${REALM}/privkey.pem
EOF

# coturn drops to the "turnserver" user, so it must be able to read the secret.
if id turnserver >/dev/null 2>&1; then
  chown root:turnserver "$CONF"
fi
chmod 640 "$CONF"

echo "==> opening the firewall"
if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q "Status: active"; then
  ufw allow 3478/udp  >/dev/null
  ufw allow 3478/tcp  >/dev/null
  ufw allow 5349/tcp  >/dev/null
  ufw allow 49160:49200/udp >/dev/null
  echo "    ufw rules added"
else
  echo "    ufw is inactive — make sure your provider's firewall allows:"
  echo "      3478/udp, 3478/tcp, 5349/tcp, 49160-49200/udp"
fi

echo "==> starting coturn"
systemctl enable coturn >/dev/null 2>&1 || true
systemctl restart coturn
sleep 1
if ! systemctl is-active --quiet coturn; then
  echo "coturn failed to start — see: journalctl -u coturn -n 50" >&2
  exit 1
fi

cat <<EOF

==============================================================================
coturn is running on ${DOMAIN} (${PUBLIC_IP:-unknown}).

Paste these into Render → hush-signal-mt12off → Environment, then Redeploy:

TURN_URLS=turn:${DOMAIN}:3478?transport=udp,turn:${DOMAIN}:3478?transport=tcp
TURN_SECRET=${SECRET}

Then, from the project folder on your machine, verify it:

  npm run turn:check
  npm run test:turn

Add TSH (TLS, port 5349) later if you want the relay to look like normal HTTPS
traffic: point cert/pkey at your Let's Encrypt files and add
turns:${DOMAIN}:5349?transport=tcp to TURN_URLS.
==============================================================================
EOF
