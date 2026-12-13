# Run the bot on KataBump (phone only, no computer)

KataBump is a host for Node.js bots. It has a web dashboard, a web file
manager and a console. You need no computer and no terminal.

The WhatsApp bot runs on KataBump. The panel at
`https://msixmd.freebuff.site` stays the control room. The bot talks to the
panel by itself, so the panel works from any host.

## 1. Make the account and the server

1. Open `katabump.com` in your phone browser.
2. Tap **Get started for free**. Sign up with your email or Discord.
3. Tap **Create a server**, choose **Node.js**, give it a name, then **Create**.
4. Open the server. Sign in at `control.katabump.com` if the dashboard asks.

## 2. Upload the code

1. Take the file `msix-katabump.zip` from this chat (about 2 MB).
2. In your server, open the **Files** tab.
3. Tap **Upload** and pick the ZIP file. Wait for it to finish.
4. Open the ZIP menu and tap **Unarchive** (or "Extract").
5. Delete the ZIP file after that.
6. Check that you see `package.json`, `index.js` and `web` in the folder. They
   must be at the top level, not inside another folder.

## 3. Set the start file

1. Open the **Startup** tab.
2. In **Startup Command** put:

```
node /home/container/web/supervisor.js
```

3. In **JS FILE** put:

```
web/supervisor.js
```

4. Leave **ADDITIONAL NODE PACKAGES** empty. That field is only for npm package
   names. A line like `BOT_OWNER_NUMBER=...` there makes npm fail with
   `EINVALIDTAGNAME` and the bot never starts.

The supervisor starts the bot, restarts it when it stops, and keeps answering
the panel's Start bot and Stop bot buttons even when the bot is down.

## 4. Set the environment variables

KataBump has no variable fields. It reads them from a file named `.env` in the
top folder, next to `package.json`.

The ZIP already contains this file, so after you extract it the settings are
there. Check it first:

1. Open the **Files** tab.
2. Look for `.env` (with the dot) next to `package.json`.
3. If it is there, open it and check the lines below. If it is not there, tap
   **New File**, name it `.env`, and put these lines in it:

```
BOT_OWNER_NUMBER=255611292342
PANEL_PASSWORD=5090
PANEL_URL=https://msixmd.freebuff.site
PANEL_LOCAL=false
TIMEZONE=Africa/Lagos
HOST_NAME=KataBump
AUTO_UPDATE=false
NODE_HEAP_MB=180
SEND_MIN_GAP_MS=700
SEND_MAX_PER_MINUTE=20
LINK_PREVIEW_HQ=false
STATUS_AUTOREACT=false
SILENCE_RECONNECT_MIN=45
SILENCE_RECONNECT_MAX=3
QUIET_HOURS_FROM=1
QUIET_HOURS_TO=6
```

The last four lines control the silence reconnect: if the link says
`connected` but no message arrives for 45 minutes, the bot reconnects once. It
does not do this between 01:00 and 06:00 local time, and it tries no more than
three times in an hour.

`NODE_HEAP_MB=180` caps the bot's memory. On the free plan (308 MB) keep it
between 150 and 180. `SEND_MIN_GAP_MS` and `SEND_MAX_PER_MINUTE` slow the
outgoing messages a little, so the account does not look automated. They do not
change any command in the menu. Leave `STATUS_AUTOREACT=false`: reading and
reacting to every status is a common reason for a ban.

No spaces around `=`. No quotes. `PANEL_LOCAL=false` turns the local panel off:
the port on a shared host is not ours, and the hosted panel already does that
job.

If the file manager refuses the name `.env`, upload the file instead, or ask
for help — the name must be exactly `.env`.

## 5. Start it

1. Tap **Start**.
2. Watch the **Console**. The first start installs the modules. It can take
   several minutes.
3. Wait for `[supervisor]` lines and then the bot's own lines.
4. Open the panel. The host line under the banner turns green and reads
   `Host: KataBump · connected`.

If the host line stays red, the server did not get the variables. Check the
console: `PANEL_PASSWORD is not set` or `Panel: http://<server-ip>:3000` means
the `.env` file is missing or is not in the top folder.

## 6. Link your WhatsApp

1. Open `https://msixmd.freebuff.site` on your phone.
2. The host agent now shows **online**.
3. Type your number, tap **Get Pairing Code**. The code appears in the panel in
   about 10 seconds.
4. On WhatsApp: **Settings → Linked devices → Link with phone number** and type
   the code.
5. The panel shows **connected**. Send `.menu` to test it.

## Free plan limits

The free plan gives 308 MB RAM. The bot runs with a 180 MB heap cap, so it stays
under that limit. If the console still shows the process killed for memory
(`Killed`, exit code 137), lower `NODE_HEAP_MB` to 150, or move to the
**Starter** plan (about 1.50 €/month, 1512 MB RAM).

The free plan also has no backups and needs a renewal every 4 days. If you lose
the disk, you pair the phone again — nothing else breaks.

## The old Oracle machine

It is not used any more. Leave it off. Two copies with the same WhatsApp login
cause error 428, so do not start it again while KataBump runs.
