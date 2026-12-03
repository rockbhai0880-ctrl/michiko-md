#!/usr/bin/env bash
#
# One-shot setup for an Oracle Cloud (Ubuntu 22.04/24.04) instance.
#
#   sudo APP_DIR=/opt/msix PANEL_PORT=3000 ./deploy/oracle-setup.sh
#
# The repo must already be in APP_DIR (git clone it there first).

set -euo pipefail

APP_DIR="${APP_DIR:-/opt/msix}"
PANEL_PORT="${PANEL_PORT:-3000}"
NODE_MAJOR="${NODE_MAJOR:-22}"
APP_USER="${APP_USER:-ubuntu}"

if [ "$(id -u)" -ne 0 ]; then
  echo "Run this with sudo." >&2
  exit 1
fi

if [ ! -f "$APP_DIR/package.json" ]; then
  echo "No package.json in $APP_DIR — clone the repo there first." >&2
  exit 1
fi

echo "==> Installing system packages"
apt-get update -y
DEBIAN_FRONTEND=noninteractive apt-get install -y \
  curl ca-certificates git build-essential iptables-persistent

echo "==> Installing Node.js ${NODE_MAJOR}"
if ! command -v node >/dev/null 2>&1 || [ "$(node -v | cut -c2- | cut -d. -f1)" -lt 20 ]; then
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash -
  apt-get install -y nodejs
fi
node -v
npm -v

echo "==> Installing dependencies"
# npm install (not ci) so the added qrcode dependency is resolved.
chown -R "$APP_USER":"$APP_USER" "$APP_DIR"
sudo -u "$APP_USER" bash -c "cd '$APP_DIR' && npm install --omit=dev"

if [ ! -f "$APP_DIR/.env" ]; then
  echo "==> Creating .env from template — EDIT IT before starting the bot"
  cp "$APP_DIR/.env.example" "$APP_DIR/.env"
  chown "$APP_USER":"$APP_USER" "$APP_DIR/.env"
  chmod 600 "$APP_DIR/.env"
fi

echo "==> Allowing TCP ${PANEL_PORT} through the instance firewall"
# Oracle's Ubuntu images end their INPUT chain with a REJECT rule, which is why
# opening the port in the OCI console alone is not enough.
iptables -C INPUT -p tcp --dport "$PANEL_PORT" -j ACCEPT 2>/dev/null || \
  iptables -I INPUT 1 -p tcp --dport "$PANEL_PORT" -j ACCEPT
netfilter-persistent save

echo "==> Disabling sleep so the bot never suspends"
# Mask the sleep targets so nothing can suspend/hibernate the instance.
systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target || true

if command -v loginctl >/dev/null 2>&1; then
  loginctl enable-linger "$APP_USER" || true
fi

echo "==> Installing systemd units and timers"
chmod +x "$APP_DIR/deploy/keepalive.sh"
install -m 644 "$APP_DIR/deploy/msix.service" /etc/systemd/system/msix.service
install -m 644 "$APP_DIR/deploy/msix-keepalive.service" /etc/systemd/system/msix-keepalive.service
install -m 644 "$APP_DIR/deploy/msix-keepalive.timer" /etc/systemd/system/msix-keepalive.timer
install -m 644 "$APP_DIR/deploy/msix-update.service" /etc/systemd/system/msix-update.service
install -m 644 "$APP_DIR/deploy/msix-update.timer" /etc/systemd/system/msix-update.timer
systemctl daemon-reload
systemctl enable msix
systemctl restart msix
systemctl enable --now msix-keepalive.timer
if grep -q '^AUTO_UPDATE=true' "$APP_DIR/.env" 2>/dev/null; then
  systemctl enable --now msix-update.timer
else
  echo "    AUTO_UPDATE is off — daily update timer not enabled"
fi

sleep 3
systemctl --no-pager --full status msix | head -n 20 || true

cat <<EOF

Done.

  Panel:   http://<instance-public-ip>:${PANEL_PORT}
  Logs:    journalctl -u msix -f
  Restart: systemctl restart msix

Reminders:
  * Also open TCP ${PANEL_PORT} in the OCI Security List / NSG for the subnet.
  * Set BOT_OWNER_NUMBER and PANEL_PASSWORD in ${APP_DIR}/.env, then
    systemctl restart msix.
  * Sleep is masked; a keepalive timer pings the panel every 5 minutes so an
    idle Always Free instance is not reclaimed.
  * Set AUTO_UPDATE=true in .env to enable the daily fast-forward update
    (systemctl list-timers msix-update.timer to confirm it).
  * For HTTPS, put nginx or Caddy in front and only expose 80/443.
EOF
