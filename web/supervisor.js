'use strict';

/**
 * Always-on host supervisor for Msix MD.
 *
 * The bot process (index.js) also runs the panel agent, so when the process
 * dies nothing is left to report it — and the panel can only queue commands.
 * This small process fixes that:
 *
 *   • auto start — starts the bot at boot and brings it back whenever it exits;
 *   • manual start/stop — polls the hosted panel itself, so the “Start bot”
 *     and “Stop bot” buttons work even while the bot is down.
 *
 * It is the systemd entry point (deploy/msix.service):
 *
 *   ExecStart=/usr/bin/node web/supervisor.js
 */

const path = require('path');
const { spawn } = require('child_process');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const ROOT = path.join(__dirname, '..');
// Keep the total request count low: the hosting plan has a daily allowance and
// a 5 s poll from both the bot and this process used all of it.
// 30 s, not 15 s: with the bot agent and the open panel page, 15 s came close
// to the free 20,000 requests a day. Start/stop is still quick enough.
const SYNC_MS = 30000;
const BACKOFF_START_MS = 3000;
const BACKOFF_MAX_MS = 60000;
const HEALTHY_MS = 60000;
const KILL_GRACE_MS = 8000;
// The bot's own agent pushes a snapshot every few seconds (and a heartbeat
// every 60 s). If the process stays alive but stops reporting for this long, it
// is hung — a plain exit-only restart would never notice it.
const REPORT_TIMEOUT_MS = 150000;
// A request that never answers must not freeze the supervisor: without a
// timeout the sync stays busy and the panel goes silent for good.
const SYNC_TIMEOUT_MS = 15000;

function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  if (timer.unref) timer.unref();
  return controller.signal;
}

/**
 * Node flags for the bot process only. A capped V8 heap keeps the process well
 * under a small host's memory limit: V8 collects garbage early instead of
 * growing until the host sends SIGKILL. The supervisor itself stays tiny.
 */
function botNodeArgs() {
  const heapMb = Number(process.env.NODE_HEAP_MB || 180);
  const args = [];
  if (Number.isFinite(heapMb) && heapMb >= 96) {
    args.push(`--max-old-space-size=${Math.round(heapMb)}`);
  }
  args.push('index.js');
  return args;
}

function panelUrl() {
  const raw = String(process.env.PANEL_URL || '').trim();
  if (!/^https?:\/\/\S+$/i.test(raw)) return null;
  return raw.replace(/\/+$/, '');
}

function panelKey() {
  return String(process.env.PANEL_PASSWORD || '5090');
}

function log(message) {
  console.log(`[supervisor] ${new Date().toISOString()} ${message}`);
}

const url = panelUrl();
const startedAt = Date.now();

let child = null;
let autostart = true;
let spawnedAt = 0;
let backoff = BACKOFF_START_MS;
let restartTimer = null;
let stopping = false;
let linkBroken = false;
let botReportedAt = 0; // last time the panel received a bot snapshot
let panelAnsweredAt = 0; // last successful sync (never judge a hang blind)
let hungRestarts = 0;
let syncBusy = false;

function clearRestartTimer() {
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = null;
}

function startBot(reason) {
  autostart = true;
  if (child) {
    log(`start requested (${reason}) — bot is already running (pid ${child.pid})`);
    return false;
  }
  clearRestartTimer();
  spawnedAt = Date.now();
  log(`starting bot (${reason})`);

  const proc = spawn(process.execPath, botNodeArgs(), {
    cwd: ROOT,
    // MSIX_SUPERVISED stops index.js from spawning a second supervisor.
    env: { ...process.env, MSIX_SUPERVISED: '1' },
    stdio: 'inherit'
  });
  child = proc;

  proc.on('error', (error) => {
    log(`could not start the bot: ${error.message}`);
    if (child === proc) child = null;
  });

  proc.on('exit', (code, signal) => {
    if (child === proc) child = null;
    log(`bot exited (code ${code}, signal ${signal || 'none'})`);
    if (stopping || !autostart) return;
    // A bot that stayed up for a while starts again quickly; a crash loop
    // backs off instead of hammering the CPU.
    if (Date.now() - spawnedAt > HEALTHY_MS) backoff = BACKOFF_START_MS;
    const wait = backoff;
    backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    log(`restarting the bot in ${Math.round(wait / 1000)}s (auto start)`);
    clearRestartTimer();
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (autostart && !stopping) startBot('auto start');
    }, wait);
  });

  return true;
}

function stopBot(reason) {
  autostart = false;
  clearRestartTimer();
  if (!child) {
    log(`stop requested (${reason}) — bot is already stopped`);
    return false;
  }
  const proc = child;
  log(`stopping bot (${reason})`);
  try {
    proc.kill('SIGTERM');
  } catch {
    /* already gone */
  }
  // Never leave a half-dead bot behind: force it after the grace period.
  setTimeout(() => {
    if (child === proc) {
      try {
        proc.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }
  }, KILL_GRACE_MS).unref();
  return true;
}

/**
 * Restart a bot that is alive but stopped reporting. It emits a snapshot every
 * few seconds, so silence means the socket or the event loop is stuck and only
 * a new process fixes it. Deliberate stops have no child, so they are safe.
 */
function watchdog() {
  if (!child || !autostart || stopping) return;
  // If the panel itself has been unreachable, we have no evidence of a hang.
  if (!panelAnsweredAt || Date.now() - panelAnsweredAt > SYNC_MS * 3) return;
  // Counting from the spawn too gives a freshly started bot a full grace
  // period before it can be judged silent.
  const lastSign = Math.max(botReportedAt, spawnedAt);
  if (Date.now() - lastSign < REPORT_TIMEOUT_MS) return;

  hungRestarts += 1;
  log(
    `bot has not reported for ${Math.round((Date.now() - lastSign) / 1000)}s — restarting the hung process (watchdog #${hungRestarts})`
  );
  const proc = child;
  // SIGKILL on purpose: a hung process may not run its SIGTERM handler.
  try {
    proc.kill('SIGKILL');
  } catch {
    /* already gone */
  }
}

function hardRestart(reason) {
  autostart = true;
  if (!child) {
    startBot(reason);
    return;
  }
  log(`hard restart (${reason})`);
  const proc = child;
  try {
    proc.kill('SIGTERM');
  } catch {
    /* ignore */
  }
  setTimeout(() => {
    if (child === proc) {
      try {
        proc.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }
  }, KILL_GRACE_MS).unref();
}

async function runCommand(command) {
  switch (command.type) {
    case 'start-bot':
      startBot('panel');
      return;
    case 'stop-bot':
      stopBot('panel');
      return;
    case 'hard-restart':
      hardRestart('panel');
      return;
    default:
      log(`ignoring unknown supervisor command: ${command.type}`);
  }
}

async function sync() {
  if (!url || syncBusy) return;
  syncBusy = true;
  try {
    const response = await fetch(`${url}/api/agent/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${panelKey()}`
      },
      body: JSON.stringify({
        role: 'supervisor',
        supervisor: {
          running: !!child,
          pid: child ? child.pid : null,
          autostart,
          since: startedAt
        }
      }),
      signal: timeoutSignal(SYNC_TIMEOUT_MS)
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const result = await response.json();
    panelAnsweredAt = Date.now();
    if (Number.isFinite(result.botSeenAt)) botReportedAt = result.botSeenAt;

    if (linkBroken) {
      linkBroken = false;
      log('panel reachable again');
    }
    for (const command of result.commands || []) {
      try {
        await runCommand(command);
        log(`panel command: ${command.type} ok`);
      } catch (error) {
        log(`panel command ${command.type} failed: ${error.message}`);
      }
    }
    watchdog();
  } catch (error) {
    if (!linkBroken) {
      linkBroken = true;
      log(`panel unreachable: ${error.message}`);
    }
  } finally {
    syncBusy = false;
  }
}

function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log(`${signal} — shutting down`);
  clearRestartTimer();
  if (child) {
    try {
      child.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  }
  setTimeout(() => process.exit(0), 2000).unref();
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

if (url) log(`panel agent on: ${url}`);
else
  log(
    'PANEL_URL is not set — supervising the bot locally only. ' +
      'Create a file named .env next to package.json (see KATABUMP.md).'
  );

startBot('boot');
setTimeout(sync, 1500);
setInterval(sync, SYNC_MS);
