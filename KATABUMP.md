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
2. In **JS FILE** put:

```
web/supervisor.js
```

The supervisor starts the bot, restarts it when it stops, and keeps answering
the panel's Start bot and Stop bot buttons even when the bot is down.

## 4. Set the environment variables

Still in the **Startup** tab, add these. The password is your panel password.

| Name | Value |
|---|---|
| `BOT_OWNER_NUMBER` | `255611292342` |
| `PANEL_PASSWORD` | `5090` |
| `PANEL_URL` | `https://msixmd.freebuff.site` |
| `PANEL_LOCAL` | `false` |
| `TIMEZONE` | `Africa/Lagos` |
| `HOST_NAME` | `KataBump` |
| `AUTO_UPDATE` | `false` |

`PANEL_LOCAL=false` turns the local panel off. The port on a shared host is not
ours, and the hosted panel already does that job.

## 5. Start it

1. Tap **Start**.
2. Watch the **Console**. The first start installs the modules. It can take
   several minutes.
3. Wait for `[supervisor]` lines and then the bot's own lines.

## 6. Link your WhatsApp

1. Open `https://msixmd.freebuff.site` on your phone.
2. The host agent now shows **online**.
3. Type your number, tap **Get Pairing Code**. The code appears in the panel in
   about 10 seconds.
4. On WhatsApp: **Settings → Linked devices → Link with phone number** and type
   the code.
5. The panel shows **connected**. Send `.menu` to test it.

## Free plan limits

The free plan gives 308 MB RAM. This bot used about 250 MB on the old host, so
the free plan is small. If the console shows the process killed for memory
(`Killed`, exit code 137), move to the **Starter** plan (about 1.50 €/month,
1512 MB RAM).

The free plan also has no backups and needs a renewal every 4 days. If you lose
the disk, you pair the phone again — nothing else breaks.

## The old Oracle machine

It is not used any more. Leave it off. Two copies with the same WhatsApp login
cause error 428, so do not start it again while KataBump runs.
