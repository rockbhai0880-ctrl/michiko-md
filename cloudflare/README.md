# Run the panel in your own Cloudflare account

The panel that runs today lives on Freebuff hosting. That plan has a small
daily request allowance, and the panel can pause when the allowance is gone
(HTTP 429 or a "hosting allowance" page). A Cloudflare account is free and
allows 100,000 requests a day, so moving the panel there removes that limit.

You need: a Cloudflare account (free), the password `5090`, and about 15
minutes on a phone.

The panel is two files:

- `site/worker.js` — the panel server (login, status, logs, commands).
- `web/assistant.mjs` — the helper chat. `worker.js` imports it.

Both must be uploaded together. Do not rename them.

## 1. Make the database first

1. Open `dash.cloudflare.com` and sign up or log in.
2. In the left menu open **Storage & Databases → D1 SQL Database**.
3. Tap **Create database**. Name it `msix-panel`. Tap **Create**.
4. Open it and copy the **Database ID** if you use the file method below.
   You do not need it for the dashboard method.

The panel makes its own tables on the first request. You do not create tables.

## 2. Make the worker (dashboard method)

1. Open **Workers & Pages → Create → Workers → Start with Hello World**.
2. Name it `msix-panel`. Tap **Deploy**.
3. Tap **Edit code**. Delete the sample code.
4. Paste all of `site/worker.js`.
5. Use **Add module** (or the file list) to add `assistant.mjs`, and paste
   all of `web/assistant.mjs` into it. The import path in `worker.js` is
   `./assistant.mjs`, so the file name must be exactly that.
6. Tap **Deploy**.

## 3. Add the database and the password to the worker

1. Open the worker → **Settings → Bindings** (or **Variables**).
2. Add a **D1 database** binding. Variable name: `DB`. Pick `msix-panel`.
3. Add a **Secret** (not a plain variable). Name: `PANEL_PASSWORD`,
   value: `5090`.
4. Save and deploy again.

Open the worker address, for example
`https://msix-panel.<your-name>.workers.dev`. The login page must appear.

## 4. Point the bot at the new panel

1. Open the worker address, copy it exactly (no trailing slash).
2. On KataBump open **Files → .env** and change one line:

```
PANEL_URL=https://msix-panel.<your-name>.workers.dev
```

3. Keep `PANEL_PASSWORD=5090` the same, then restart the bot in KataBump.

The host line in the panel turns green within about 30 seconds. The old panel
can stay as a backup; the bot only talks to `PANEL_URL`.

## 5. Files method (optional, no dashboard editor)

On a computer you can use Wrangler instead:

```
npx wrangler d1 create msix-panel
```

Copy the printed `database_id` into `cloudflare/wrangler.toml`, then:

```
npx wrangler deploy --config cloudflare/wrangler.toml
npx wrangler secret put PANEL_PASSWORD --config cloudflare/wrangler.toml
```

## Can the public website share the same database?

Yes. One D1 database can hold the panel tables and your website tables, and one
worker can serve both: `worker.js` already sends every non-`/api/` request to
the static files in `web/public`, so your public pages can sit there.

The simple rule:

- **One worker, one database, two jobs** — fewer parts, one bill, one place to
  look. Good for a small personal site.
- **Two workers, two databases** — more work to deploy, but a fault in the
  website cannot stop the panel. Use this only when the site gets real traffic.

For now keep one worker and one D1 database.
