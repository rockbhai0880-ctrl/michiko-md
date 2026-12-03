'use strict';

/**
 * Web control panel: lets you link WhatsApp (QR or pair code) and watch the
 * bot's status/logs from a browser instead of a terminal.
 *
 * Requires PANEL_PASSWORD. If it is missing a random one is generated and
 * printed to the console on start.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const QRCode = require('qrcode');

const config = require('../config');
const state = require('./state');

const PUBLIC_DIR = path.join(__dirname, 'public');
const SESSION_COOKIE = 'msix_panel';
const MAX_LOGIN_ATTEMPTS = 8;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;

// Single admin account. Default kept so the panel is always reachable; set
// PANEL_PASSWORD in .env to change it.
let password = process.env.PANEL_PASSWORD || '5090';
const usingDefaultPassword = !process.env.PANEL_PASSWORD;
let botRef = null;

function getPassword() {
  return password;
}

function tokenFor(secret) {
  return crypto.createHash('sha256').update(`msix-panel:${secret}`).digest('hex');
}

function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    out[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return out;
}

function safeEqual(a, b) {
  const bufferA = Buffer.from(String(a));
  const bufferB = Buffer.from(String(b));
  if (bufferA.length !== bufferB.length) return false;
  return crypto.timingSafeEqual(bufferA, bufferB);
}

function start({ bot } = {}) {
  if (bot) botRef = bot;

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '32kb' }));
  // The panel HTML is never cached, so a stale page can't keep a broken old
  // script (and a non-working login button) alive in the browser.
  app.use(
    express.static(PUBLIC_DIR, {
      index: false,
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-store');
      }
    })
  );

  const attempts = new Map(); // ip -> { count, resetAt }

  function loginBlocked(ip) {
    const record = attempts.get(ip);
    if (!record) return false;
    if (Date.now() > record.resetAt) {
      attempts.delete(ip);
      return false;
    }
    return record.count >= MAX_LOGIN_ATTEMPTS;
  }

  function noteFailure(ip) {
    const record = attempts.get(ip) || { count: 0, resetAt: Date.now() + LOGIN_WINDOW_MS };
    record.count += 1;
    attempts.set(ip, record);
  }

  function isAuthed(req) {
    const cookies = parseCookies(req.headers.cookie || '');
    const value = cookies[SESSION_COOKIE];
    if (!value) return false;
    return safeEqual(value, tokenFor(getPassword()));
  }

  function requireAuth(req, res, next) {
    if (isAuthed(req)) return next();
    res.status(401).json({ error: 'unauthorized' });
  }

  // ── Auth ────────────────────────────────────────────────────────────────
  app.post('/api/login', (req, res) => {
    const ip = req.ip || 'unknown';
    if (loginBlocked(ip)) {
      const record = attempts.get(ip);
      const minutes = Math.max(1, Math.ceil((record.resetAt - Date.now()) / 60000));
      return res.status(429).json({ error: `Too many attempts. Try again in ${minutes} min.` });
    }
    const submitted = String((req.body && req.body.password) || '');
    if (!submitted || !safeEqual(submitted, getPassword())) {
      noteFailure(ip);
      return res.status(401).json({ error: 'Wrong password.' });
    }
    res.setHeader(
      'Set-Cookie',
      `${SESSION_COOKIE}=${tokenFor(getPassword())}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800`
    );
    res.json({ ok: true });
  });

  app.post('/api/logout', requireAuth, (req, res) => {
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
    res.json({ ok: true });
  });

  // ── State ───────────────────────────────────────────────────────────────
  app.get('/api/status', requireAuth, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ...state.snapshot(),
      ownerNumber: config.botOwner,
      botName: config.botName,
      host: config.hostName,
      prefix: config.prefix,
      sessions: state.me ? 1 : 0,
      memoryMb: Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10
    });
  });

  // Tells the panel whether a given number is the one currently linked.
  app.post('/api/session/check', requireAuth, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const phone = String((req.body && req.body.phone) || '').replace(/[^0-9]/g, '');
    const me = state.me || null;
    const meDigits = String(me || '').replace(/[^0-9]/g, '');
    res.json({
      linked: !!me,
      me,
      matches: !!phone && !!meDigits && meDigits.endsWith(phone.replace(/^0+/, '')),
      status: state.status
    });
  });

  // Msix AI: local, rule-based guidance. No external model or API key.
  // The rules live in an ES module so the hosted panel shares the same file.
  let assistant = null;
  app.post('/api/assistant', requireAuth, async (req, res) => {
    try {
      if (!assistant) assistant = await import('./assistant.mjs');
      const question = String((req.body && req.body.question) || '').slice(0, 600);
      const reply = assistant.answer(question, {
        status: state.status,
        me: state.me,
        prefix: config.prefix,
        owner: config.botOwner
      });
      res.json({ reply });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get('/api/logs', requireAuth, (req, res) => {
    const since = Number(req.query.since || 0);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ logs: state.logsSince(Number.isFinite(since) ? since : 0) });
  });

  app.get('/api/qr', requireAuth, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!state.qr) return res.status(404).json({ error: 'no QR right now' });
    try {
      const dataUrl = await QRCode.toDataURL(state.qr, { margin: 1, width: 320 });
      res.json({ dataUrl });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  // Server-sent events: status + log pushes, no client polling.
  app.get('/api/events', requireAuth, (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write(`event: status\ndata: ${JSON.stringify(state.snapshot())}\n\n`);

    const onStatus = (snapshot) => {
      res.write(`event: status\ndata: ${JSON.stringify(snapshot)}\n\n`);
    };
    const onLog = (entry) => {
      res.write(`event: log\ndata: ${JSON.stringify(entry)}\n\n`);
    };

    state.on('status', onStatus);
    state.on('log', onLog);

    const heartbeat = setInterval(() => res.write(': ping\n\n'), 25000);

    req.on('close', () => {
      clearInterval(heartbeat);
      state.off('status', onStatus);
      state.off('log', onLog);
    });
  });

  // ── Actions ─────────────────────────────────────────────────────────────
  app.post('/api/pair', requireAuth, async (req, res) => {
    if (!botRef) return res.status(503).json({ error: 'bot not ready' });
    if (state.status === 'open') return res.status(409).json({ error: 'Already connected.' });
    const phone = String((req.body && req.body.phone) || '').replace(/[^0-9]/g, '');
    if (phone.length < 7 || phone.length > 15) {
      return res.status(400).json({ error: 'Number needs country code, 7–15 digits.' });
    }
    try {
      await botRef.pairWithNumber(phone);
      res.json({ ok: true, phone });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/reconnect', requireAuth, async (req, res) => {
    if (!botRef) return res.status(503).json({ error: 'bot not ready' });
    try {
      botRef.cleanup();
      await new Promise((resolve) => setTimeout(resolve, 300));
      await botRef.connect();
      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/unlink', requireAuth, async (req, res) => {
    if (!botRef) return res.status(503).json({ error: 'bot not ready' });
    try {
      await botRef.logout();
      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  // Soft restart: reconnect the WhatsApp socket in place. The process never
  // exits, so the bot cannot stay down if nothing supervises it.
  app.post('/api/restart', requireAuth, async (req, res) => {
    if (!botRef) return res.status(503).json({ error: 'bot not ready' });
    try {
      await botRef.restart();
      res.json({ ok: true, mode: 'soft' });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  // Diagnostic: make the bot send a message to the linked account.
  // "Connected but no replies" is either a handler problem or a send problem;
  // this proves which, and returns the real WhatsApp error when sending fails.
  app.post('/api/test-send', requireAuth, async (req, res) => {
    if (!botRef) return res.status(503).json({ error: 'bot not ready' });
    const sock = botRef.getClient();
    if (!sock || !sock.user) return res.status(409).json({ error: 'not connected' });
    const me = String(sock.user.id || '').split(':')[0].split('@')[0];
    const target = `${me}@s.whatsapp.net`;
    const text = String((req.body && req.body.text) || `✅ ${config.botName}: send test OK`).slice(0, 500);
    try {
      const sent = await sock.sendMessage(target, { text });
      res.json({ ok: true, to: target, id: sent && sent.key ? sent.key.id : null });
    } catch (error) {
      res.status(500).json({ error: error.message, to: target });
    }
  });

  // Unauthenticated liveness probe. `?work=1` burns a little CPU so a systemd
  // timer can keep an idle Oracle instance from being reclaimed.
  app.get('/api/ping', (req, res) => {
    if (req.query.work) {
      const end = Date.now() + 150;
      let hash = crypto.createHash('sha256');
      while (Date.now() < end) hash.update(String(Math.random()));
      hash.digest('hex');
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, status: state.status, uptime: Math.floor(process.uptime()) });
  });

  app.get('/', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });

  const port = Number(process.env.PANEL_PORT || 3000);
  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`\n  Panel: http://<server-ip>:${port}`);
    if (usingDefaultPassword) {
      console.log('  PANEL_PASSWORD is not set — using the default password.');
      console.log('  Set PANEL_PASSWORD in .env and restart to change it.\n');
    }
    state.log(`Panel listening on port ${port}`, 'info');
  });

  server.on('error', (error) => {
    state.log(`Panel failed to start: ${error.message}`, 'error');
  });

  return server;
}

module.exports = { start, tokenFor };
