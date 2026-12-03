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
const SYNC_MS = 5000;
const BACKOFF_START_MS = 3000;
const BACKOFF_MAX_MS = 60000;
const HEALTHY_MS = 60000;
const KILL_GRACE_MS = 8000;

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

  const proc = spawn(process.execPath, ['index.js'], {
    cwd: ROOT,
    env: process.env,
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
  if (!url) return;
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
      })
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const result = await response.json();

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
  } catch (error) {
    if (!linkBroken) {
      linkBroken = true;
      log(`panel unreachable: ${error.message}`);
    }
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
else log('PANEL_URL is not set — supervising the bot locally only');

startBot('boot');
setTimeout(sync, 1500);
setInterval(sync, SYNC_MS);
