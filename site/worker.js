/**
 * Msix MD control panel — permanently hosted on Freebuff Sites.
 *
 * The panel itself cannot live next to the bot on a Worker, so this deployment is
 * the control room: it serves the same UI and keeps the state in D1. The bot runs
 * web/agent.js, which pushes its status here and executes the queued commands
 * (pair, unlink, reconnect, restart, test send).
 *
 * Auth: the same PANEL_PASSWORD and the same cookie token scheme as the local
 * panel (sha256 of "msix-panel:<password>"), so one password unlocks both.
 */

import { answer } from './assistant.mjs';

const COOKIE = 'msix_panel';
const MAX_ATTEMPTS = 8;
const WINDOW_MS = 10 * 60 * 1000;

// Per-isolate login throttle. The panel is a personal tool, so this is enough.
const attempts = new Map();

let schemaReady = false;

function defaultSnapshot() {
  return {
    status: 'waiting',
    hasQr: false,
    qrDataUrl: null,
    pairCode: null,
    pairPhone: null,
    me: null,
    lastError: null,
    startedAt: null,
    connectedAt: null,
    lastConnectedAt: null,
    disconnectedAt: null,
    logSeq: 0,
    sessions: 0,
    memoryMb: 0,
    ownerNumber: null,
    botName: 'Msix MD',
    host: '',
    prefix: '.',
    supervisor: null,
    supervisorSeenAt: 0,
    updatedAt: 0
  };
}

function password(env) {
  return env.PANEL_PASSWORD || '5090';
}

// A new pair code cancels the one before it, so a second request inside this
// window is refused. Repeated taps used to make a chain of dead codes.
const PAIR_COOLDOWN_MS = 120000;

// A command that waited while the bot was offline must not fire later. A
// backlog of pair requests is what got the number banned, so anything older
// than this is dropped instead of replayed.
const COMMAND_TTL_MS = 90000;

async function tokenFor(secret) {
  const data = new TextEncoder().encode(`msix-panel:${secret}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function safeEqual(a, b) {
  const left = String(a);
  const right = String(b);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}

function cookieValue(header, name) {
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) return decodeURIComponent(part.slice(index + 1).trim());
  }
  return null;
}

async function isAuthed(request, env) {
  const value = cookieValue(request.headers.get('cookie'), COOKIE);
  if (!value) return false;
  return safeEqual(value, await tokenFor(password(env)));
}

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...headers
    }
  });
}

async function schema(env) {
  if (schemaReady) return;
  await env.DB.batch([
    env.DB.prepare(
      'CREATE TABLE IF NOT EXISTS panel_status (id INTEGER PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL)'
    ),
    env.DB.prepare(
      'CREATE TABLE IF NOT EXISTS panel_logs (seq INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER NOT NULL, level TEXT NOT NULL, message TEXT NOT NULL)'
    ),
    env.DB.prepare(
      'CREATE TABLE IF NOT EXISTS panel_commands (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, payload TEXT, status TEXT NOT NULL, created_at INTEGER NOT NULL)'
    )
  ]);
  schemaReady = true;
}

async function readStatus(env) {
  const row = await env.DB.prepare('SELECT data, updated_at FROM panel_status WHERE id = 1').first();
  if (!row) return defaultSnapshot();
  try {
    const parsed = JSON.parse(row.data);
    return { ...defaultSnapshot(), ...parsed, updatedAt: row.updated_at };
  } catch {
    return defaultSnapshot();
  }
}

async function writeStatus(env, data) {
  await env.DB.prepare(
    'INSERT INTO panel_status (id, data, updated_at) VALUES (1, ?, ?) ' +
      'ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at'
  )
    .bind(JSON.stringify(data), Date.now())
    .run();
}

// Change the saved fields without touching updated_at: resetting the panel
// must not make a dead agent look alive for the next 90 seconds.
async function patchStatus(env, patch) {
  const current = await readStatus(env);
  delete current.updatedAt;
  await env.DB.prepare('UPDATE panel_status SET data = ? WHERE id = 1')
    .bind(JSON.stringify({ ...current, ...patch }))
    .run();
}

function withDerived(snapshot) {
  const now = Date.now();
  const alive = !!(snapshot.updatedAt && now - snapshot.updatedAt < 90000);
  // The host supervisor is the separate always-on process (web/supervisor.js).
  // While it reports, the panel can start the bot even when the bot is down.
  const supervisorOnline = !!(snapshot.supervisorSeenAt && now - snapshot.supervisorSeenAt < 90000);
  // Either process proves a host is connected: the supervisor while the bot is
  // down, or the bot's own agent while it runs. The panel says which one.
  const hostName = (snapshot.host && String(snapshot.host).trim()) || null;
  const hostOnline = alive || supervisorOnline;
  const hostKind = supervisorOnline ? 'supervisor' : alive ? 'bot' : null;
  const uptime = alive && snapshot.startedAt
    ? Math.max(0, Math.floor((now - snapshot.startedAt) / 1000))
    : 0;
  return {
    ...snapshot,
    // Never claim a device is linked on the strength of an old snapshot: the
    // agent that pushed it can only be assumed alive while it keeps checking in.
    reportedStatus: snapshot.status,
    status: alive
      ? snapshot.status
      : (snapshot.status === 'logged_out' ? 'logged_out' : 'offline'),
    uptime,
    sessions: alive && snapshot.me ? 1 : 0,
    botOnline: alive,
    agentSeenAt: snapshot.updatedAt || null,
    supervisorOnline,
    supervisorSeenAt: snapshot.supervisorSeenAt || null,
    hostOnline,
    hostName,
    hostKind,
    botRunning: supervisorOnline && snapshot.supervisor ? !!snapshot.supervisor.running : null,
    autoStart: supervisorOnline && snapshot.supervisor ? snapshot.supervisor.autostart !== false : null
  };
}

// Numbers arrive from different clients (and cached pages): strip a country
// code that was typed twice (255255… → 255…), leading zeros and punctuation,
// so WhatsApp never gets a number that cannot pair.
function normalizePhone(value, dial = '255') {
  const code = String(dial || '255').replace(/[^0-9]/g, '') || '255';
  let digits = String(value || '').replace(/[^0-9]/g, '').replace(/^0+/, '');
  while (digits.length > code.length && digits.startsWith(code + code)) {
    digits = digits.slice(code.length);
  }
  // A local number typed without the country code (0611292342 → 611292342)
  // still needs it, or WhatsApp never pairs it. The selector picked the dial
  // code, so a number that does not start with it is a local number.
  if (!digits.startsWith(code) && digits.length <= 11) digits = code + digits;
  return digits;
}

async function enqueue(env, type, payload) {
  await env.DB.prepare(
    'INSERT INTO panel_commands (type, payload, status, created_at) VALUES (?, ?, ?, ?)'
  )
    .bind(type, JSON.stringify(payload || {}), 'pending', Date.now())
    .run();
}

function blocked(ip) {
  const record = attempts.get(ip);
  if (!record) return false;
  if (Date.now() > record.resetAt) {
    attempts.delete(ip);
    return false;
  }
  return record.count >= MAX_ATTEMPTS;
}

function noteFailure(ip) {
  const record = attempts.get(ip) || { count: 0, resetAt: Date.now() + WINDOW_MS };
  record.count += 1;
  attempts.set(ip, record);
}

async function bodyOf(request) {
  try {
    return (await request.json()) || {};
  } catch {
    return {};
  }
}

async function agentSync(request, env) {
  const header = request.headers.get('authorization') || '';
  const bearer = header.replace(/^Bearer\s+/i, '').trim();
  if (!safeEqual(bearer, password(env))) return json({ error: 'unauthorized' }, 401);

  const body = await bodyOf(request);
  const now = Date.now();
  const role = body.role === 'supervisor' ? 'supervisor' : 'bot';

  // The host supervisor reports whether the bot process is up. Keep it in its
  // own fields: a bot heartbeat rewrites the snapshot, and would otherwise
  // erase the only thing that can start it again.
  if (body.supervisor && typeof body.supervisor === 'object') {
    await patchStatus(env, {
      supervisor: {
        running: !!body.supervisor.running,
        pid: body.supervisor.pid || null,
        autostart: body.supervisor.autostart !== false,
        since: Number(body.supervisor.since) || null
      },
      supervisorSeenAt: now
    });
  }

  if (body.snapshot && typeof body.snapshot === 'object') {
    // Store the raw snapshot: staleness is derived when it is read, never
    // saved, or a heartbeat would overwrite the real status with 'offline'.
    const current = await readStatus(env);
    await writeStatus(env, {
      ...defaultSnapshot(),
      ...body.snapshot,
      supervisor: current.supervisor || null,
      supervisorSeenAt: current.supervisorSeenAt || 0
    });
  }

  if (Array.isArray(body.logs) && body.logs.length) {
    const statements = body.logs
      .filter((entry) => entry && entry.message)
      .slice(-100)
      .map((entry) =>
        env.DB.prepare('INSERT INTO panel_logs (t, level, message) VALUES (?, ?, ?)').bind(
          Number(entry.t) || now,
          String(entry.level || 'info').slice(0, 16),
          String(entry.message).slice(0, 2000)
        )
      );
    if (statements.length) await env.DB.batch(statements);
  }

  // Each process gets only the commands it can actually run: queueing
  // "start bot" behind a dead bot would leave it there forever.
  const types = role === 'supervisor'
    ? ['start-bot', 'stop-bot', 'hard-restart']
    : ['pair', 'unlink', 'reconnect', 'restart', 'test-send'];
  const pending = await env.DB.prepare(
    `SELECT id, type, payload, created_at FROM panel_commands WHERE status = 'pending' AND type IN (${types
      .map(() => '?')
      .join(',')}) ORDER BY id LIMIT 10`
  )
    .bind(...types)
    .all();

  // Drop stale commands, and keep only the newest pair request: a new code
  // cancels the one before it, so replaying older ones only makes dead codes.
  const rows = pending.results || [];
  const fresh = rows.filter((row) => now - Number(row.created_at || 0) <= COMMAND_TTL_MS);
  const newestPair = fresh.filter((row) => row.type === 'pair').pop() || null;
  const kept = fresh.filter((row) => row.type !== 'pair' || row === newestPair);
  const dropped = rows.filter((row) => !kept.includes(row)).map((row) => row.id);

  const commands = kept.map((row) => ({
    id: row.id,
    type: row.type,
    payload: (() => {
      try {
        return JSON.parse(row.payload || '{}');
      } catch {
        return {};
      }
    })()
  }));

  if (commands.length) {
    await env.DB.batch(
      commands.map((command) =>
        env.DB.prepare("UPDATE panel_commands SET status = 'done' WHERE id = ?").bind(command.id)
      )
    );
  }
  if (dropped.length) {
    await env.DB.batch(
      dropped.map((id) =>
        env.DB.prepare("UPDATE panel_commands SET status = 'expired' WHERE id = ?").bind(id)
      )
    );
  }

  // When the last bot snapshot arrived. The supervisor uses it as a watchdog:
  // a bot that is alive but silent is hung, and only a new process fixes it.
  const seen = await env.DB.prepare('SELECT updated_at FROM panel_status WHERE id = 1').first();
  return json({ ok: true, commands, botSeenAt: seen ? Number(seen.updated_at) || 0 : 0 });
}

async function handleApi(request, env, url) {
  const path = url.pathname;
  const method = request.method;
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';

  if (path === '/api/ping') {
    return json({ ok: true, status: 'remote', uptime: 0 });
  }

  if (path === '/api/agent/sync') {
    if (method !== 'POST') return json({ error: 'method not allowed' }, 405);
    await schema(env);
    return agentSync(request, env);
  }

  if (path === '/api/login' && method === 'POST') {
    if (blocked(ip)) {
      const record = attempts.get(ip);
      const minutes = Math.max(1, Math.ceil((record.resetAt - Date.now()) / 60000));
      return json({ error: `Too many attempts. Try again in ${minutes} min.` }, 429);
    }
    const body = await bodyOf(request);
    const submitted = String(body.password || '');
    if (!submitted || !safeEqual(submitted, password(env))) {
      noteFailure(ip);
      return json({ error: 'Wrong password.' }, 401);
    }
    return json({ ok: true }, 200, {
      'Set-Cookie': `${COOKIE}=${await tokenFor(password(env))}; HttpOnly; SameSite=Lax; Path=/; Secure; Max-Age=604800`
    });
  }

  await schema(env);

  if (path === '/api/logout' && method === 'POST') {
    if (!(await isAuthed(request, env))) return json({ error: 'unauthorized' }, 401);
    return json({ ok: true }, 200, { 'Set-Cookie': `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Secure; Max-Age=0` });
  }

  if (!(await isAuthed(request, env))) return json({ error: 'unauthorized' }, 401);

  if (path === '/api/status' && method === 'GET') {
    const snapshot = withDerived(await readStatus(env));
    return json({ ...snapshot, agentMode: 'remote' });
  }

  if (path === '/api/logs' && method === 'GET') {
    const since = Number(url.searchParams.get('since') || 0);
    const rows = await env.DB.prepare(
      'SELECT seq, t, level, message FROM panel_logs WHERE seq > ? ORDER BY seq LIMIT 300'
    )
      .bind(Number.isFinite(since) ? since : 0)
      .all();
    return json({ logs: rows.results || [] });
  }

  if (path === '/api/qr' && method === 'GET') {
    const snapshot = await readStatus(env);
    if (!snapshot.qrDataUrl) return json({ error: 'no QR right now' }, 404);
    return json({ dataUrl: snapshot.qrDataUrl });
  }

  if (path === '/api/session/check' && method === 'POST') {
    const snapshot = withDerived(await readStatus(env));
    const body = await bodyOf(request);
    const phone = normalizePhone(body.phone, String(body.dial || '255'));
    const me = snapshot.me || null;
    const meDigits = String(me || '').replace(/[^0-9]/g, '');
    return json({
      linked: !!me && snapshot.botOnline,
      me,
      online: snapshot.botOnline,
      matches: !!phone && !!meDigits && meDigits.endsWith(phone.replace(/^0+/, '')),
      status: snapshot.status
    });
  }

  if (path === '/api/assistant' && method === 'POST') {
    const snapshot = await readStatus(env);
    const body = await bodyOf(request);
    const question = String(body.question || '').slice(0, 600);
    return json({
      reply: answer(question, {
        status: snapshot.status,
        me: snapshot.me,
        prefix: snapshot.prefix,
        owner: snapshot.ownerNumber
      })
    });
  }

  if (path === '/api/pair' && method === 'POST') {
    const body = await bodyOf(request);
    const dial = String(body.dial || '255').replace(/[^0-9]/g, '') || '255';
    const phone = normalizePhone(body.phone, dial);
    if (phone.length < 7 || phone.length > 15) {
      return json({ error: 'Number needs country code, 7–15 digits.' }, 400);
    }
    const snapshot = withDerived(await readStatus(env));
    if (snapshot.botOnline && snapshot.status === 'open') {
      return json({ error: 'Already connected.' }, 409);
    }
    // One waiting request is enough. Clicking again must not stack codes that
    // would then fire one after another and confuse the phone — but a request
    // for a different number still goes through.
    const pendingPairs = await env.DB.prepare(
      "SELECT payload FROM panel_commands WHERE status = 'pending' AND type = 'pair' ORDER BY id DESC LIMIT 20"
    ).all();
    const alreadyQueued = (pendingPairs.results || []).some((row) => {
      try {
        return normalizePhone(JSON.parse(row.payload || '{}').phone, dial) === phone;
      } catch {
        return false;
      }
    });
    if (alreadyQueued) {
      return json({ ok: true, phone, agentOnline: snapshot.botOnline, queued: !snapshot.botOnline, alreadyQueued: true });
    }
    const lastPair = await env.DB.prepare(
      "SELECT created_at FROM panel_commands WHERE type = 'pair' ORDER BY id DESC LIMIT 1"
    ).first();
    const sinceLast = lastPair ? Date.now() - Number(lastPair.created_at || 0) : Infinity;
    if (sinceLast < PAIR_COOLDOWN_MS) {
      return json({
        ok: true,
        phone,
        cooldown: true,
        waitSec: Math.ceil((PAIR_COOLDOWN_MS - sinceLast) / 1000),
        agentOnline: snapshot.botOnline
      });
    }
    // Drop the old "linked" snapshot kept from a previous session. Without
    // this the page keeps showing a device the phone has already unlinked, and
    // a new code could never be requested.
    await patchStatus(env, {
      status: 'waiting',
      me: null,
      pairCode: null,
      pairPhone: null,
      qr: null,
      qrDataUrl: null,
      hasQr: false,
      lastError: null
    });
    await enqueue(env, 'pair', { phone });
    return json({ ok: true, phone, agentOnline: snapshot.botOnline, queued: !snapshot.botOnline });
  }

  if (path === '/api/unlink' && method === 'POST') {
    // Reflect the unlink at once instead of after the next agent heartbeat
    // (updated_at is preserved, so this never pretends the agent is online).
    await patchStatus(env, {
      status: 'waiting',
      me: null,
      pairCode: null,
      pairPhone: null,
      qr: null,
      qrDataUrl: null,
      hasQr: false,
      lastError: null
    });
    await enqueue(env, 'unlink', {});
    return json({ ok: true });
  }

  if (path === '/api/reconnect' && method === 'POST') {
    await enqueue(env, 'reconnect', {});
    return json({ ok: true });
  }

  if (path === '/api/restart' && method === 'POST') {
    const snapshot = withDerived(await readStatus(env));
    // Soft restart only means something while the process is alive; when it is
    // down this is a start request for the always-on host supervisor.
    if (!snapshot.botOnline) {
      await enqueue(env, 'start-bot', {});
      return json({ ok: true, mode: 'start', supervisorOnline: snapshot.supervisorOnline });
    }
    await enqueue(env, 'restart', {});
    return json({ ok: true, mode: 'soft' });
  }

  if (path === '/api/bot/start' && method === 'POST') {
    const snapshot = withDerived(await readStatus(env));
    await enqueue(env, 'start-bot', {});
    return json({
      ok: true,
      supervisorOnline: snapshot.supervisorOnline,
      botRunning: snapshot.botRunning,
      queued: !snapshot.supervisorOnline
    });
  }

  if (path === '/api/bot/stop' && method === 'POST') {
    const snapshot = withDerived(await readStatus(env));
    await enqueue(env, 'stop-bot', {});
    return json({ ok: true, supervisorOnline: snapshot.supervisorOnline, queued: !snapshot.supervisorOnline });
  }

  if (path === '/api/test-send' && method === 'POST') {
    const body = await bodyOf(request);
    await enqueue(env, 'test-send', { text: String(body.text || '').slice(0, 500) });
    return json({ ok: true });
  }

  return json({ error: 'not found' }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    try {
      if (url.pathname.startsWith('/api/')) {
        return await handleApi(request, env, url);
      }
      return await env.ASSETS.fetch(request);
    } catch (error) {
      return json({ error: error && error.message ? error.message : 'server error' }, 500);
    }
  }
};
