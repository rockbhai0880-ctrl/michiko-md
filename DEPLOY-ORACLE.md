# Deploying your own bot on Oracle Cloud

This repo has been converted to **your** ownership:

- `config.js` is now plain, readable, and reads everything from `.env`.
- `BOT_OWNER_NUMBER` is the one and only owner (the original author's number was
  hardcoded in three places; all three now come from that variable).
- The self-updater is disabled, so nothing downloads over your code.
- Auto-join to the upstream author's group/channels is off by default.
- All third-party API keys are empty by default — bring your own.
- A **web panel** handles linking WhatsApp (QR or pair code) and shows live status/logs.

---

## 1. Create the instance

In the OCI console: **Compute → Instances → Create instance**

| Setting | Value |
|---|---|
| Image | Canonical Ubuntu 24.04 (or 22.04) |
| Shape | **VM.Standard.A1.Flex** — Always Free, up to 4 OCPU / 24 GB |
| Boot volume | 50 GB is plenty |

The Always Free `VM.Standard.E2.1.Micro` (1 GB RAM) also works, but Baileys +
`sharp` + `ffmpeg` are comfortable only on the A1 shape. If A1 capacity is
unavailable, retry later or pick a different availability domain.

## 2. Open the ports — both places

1. **OCI console:** VCN → Security Lists (or the instance's NSG) → add an ingress
   rule: source `0.0.0.0/0`, TCP, destination port `3000` (or `80`/`443`).
2. **Inside the VM:** Oracle's Ubuntu images ship an iptables `REJECT` rule that
   blocks everything anyway. `deploy/oracle-setup.sh` adds the exception for you;
   do it by hand with:

```bash
sudo iptables -I INPUT 1 -p tcp --dport 3000 -j ACCEPT
sudo netfilter-persistent save
```

## 3. Put the code on the instance

```bash
sudo apt-get update && sudo apt-get install -y git
sudo mkdir -p /opt/msix && sudo chown $USER:$USER /opt/msix
git clone <your-fork-url> /opt/msix
cd /opt/msix
```

## 4. Configure

```bash
cp .env.example .env
nano .env
```

At minimum:

```env
BOT_OWNER_NUMBER=255611292342      # your WhatsApp number, digits only
PANEL_PASSWORD=5090                    # the single admin password
```

Then lock the file down: `chmod 600 .env`.

## 5. Install and run

```bash
sudo APP_DIR=/opt/msix PANEL_PORT=3000 bash deploy/oracle-setup.sh
```

That installs Node 22, runs `npm install --omit=dev`, opens the firewall port,
installs the systemd unit, and starts the service.

Useful commands:

```bash
systemctl status msix
journalctl -u msix -f          # live logs
systemctl restart msix         # after editing .env
```

The bot runs as the `ubuntu` user out of `/opt/msix`, restarts automatically,
and is capped at 1.5 GB RAM.

## 6. Link WhatsApp from the panel

Open `http://<instance-public-ip>:3000`, log in with `PANEL_PASSWORD`, then pick
one:

- **QR** — the panel shows the QR code (it refreshes itself). WhatsApp on your
  phone → **Linked devices → Link a device** → scan.
- **Pair code** — type your number in the form and press *Pair*. A code like
  `ABCD-1234` appears; enter it under **Link with phone number**.

The pairing is written to `database/session/`, so restarts keep you logged in.
The panel also has *New QR*, *Unlink device*, *Start bot*, *Stop bot* and
*Restart bot*.

**Start bot / Stop bot** talk to the host supervisor (`web/supervisor.js`), the
systemd service. It starts the bot at boot and brings it back whenever it exits,
and it keeps polling the panel even while the bot is down — so those buttons
work when the bot is offline. *Restart bot* is a soft socket restart while the
bot is up, and a full start when it is down.

## 7. HTTPS (recommended)

Port 3000 over plain HTTP means your panel password crosses the network in
clear text. Put Caddy in front for automatic certificates:

```bash
sudo apt-get install -y caddy
sudo tee /etc/caddy/Caddyfile >/dev/null <<'EOF'
bot.example.com {
    reverse_proxy 127.0.0.1:3000
}
EOF
sudo systemctl restart caddy
```

Then point a DNS record at the instance IP and close port 3000 in the OCI
Security List, keeping only 80 and 443. With nginx instead, use
`proxy_pass http://127.0.0.1:3000;` plus `proxy_buffering off;` so the live log
stream keeps flowing.

## 8. Backups

The only state worth keeping is `database/` (session + settings + economy data):

```bash
tar czf ~/msix-$(date +%F).tar.gz -C /opt/msix database .env
```

Losing `database/session` just means re-scanning the QR code — not a disaster,
but it is annoying.

## 9. Uptime: no sleep, auto-restart, auto-update

`deploy/oracle-setup.sh` now also:

- masks `sleep.target`, `suspend.target`, `hibernate.target` and
  `hybrid-sleep.target`, so nothing can suspend the instance;
- installs `msix-keepalive.timer`, which calls `http://127.0.0.1:3000/api/ping?work=1`
  every 5 minutes. The request burns a little CPU, which keeps an idle Always
  Free instance from being reclaimed, and doubles as a liveness check;
- installs `msix-update.timer` (daily, around 04:30) when `AUTO_UPDATE=true`.

The systemd unit runs `web/supervisor.js`, not `index.js`, and uses
`Restart=always` with `StartLimitIntervalSec=0`. The supervisor:

- starts the bot (its child process) at boot, so it comes up on its own after a
  reboot;
- restarts it 3 s after any exit or crash, backing off to 60 s if it keeps
  crashing;
- polls the hosted panel, so **Start bot** / **Stop bot** work even while the bot
  is down (it is the only process still running then).

**Stop bot** pauses auto start until **Start bot** is pressed. Editing `.env`
still means `systemctl restart msix` — that restarts the supervisor and its bot.

> Already deployed the old unit (which ran `index.js`)? Reinstall it once:
>
> ```bash
> cd /opt/msix && git pull
> sudo install -m 644 deploy/msix.service /etc/systemd/system/msix.service
> sudo systemctl daemon-reload && sudo systemctl restart msix
> ```

Auto-update only fast-forwards from **your** fork (`UPDATE_REPO`) and refuses to
run when the working tree has local changes, so uncommitted edits are never lost.

```bash
systemctl list-timers 'msix-*'
node /opt/msix/updater.js     # update by hand
```

## Notes

- To customise commands, edit `main.js`. It is still the upstream obfuscated
  build, so readable copies are in `analysis/deobfuscated/` — start there, and
  replace `main.js` only after you have tested your edited copy.
- The panel has no user accounts: one shared password, one owner. Do not expose
  it publicly without HTTPS.
- `SESSION_ID` in `.env` is optional and only useful for moving an existing
  login between hosts. Leave it empty for a fresh panel pairing.
