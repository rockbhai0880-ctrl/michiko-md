'use strict';

/**
 * Remote panel agent.
 *
 * The panel can run permanently on Freebuff Sites (site/worker.js), but it cannot
 * reach this machine. So this agent does the reverse: it pushes the bot's state
 * to PANEL_URL every few seconds and executes the commands the panel queues.
 *
 *   PANEL_URL=https://msix-panel-xxxx.freebuff.site
 *   PANEL_PASSWORD=5090   (also authenticates the agent)
 *
 * It is a no-op when PANEL_URL is empty, so nothing changes without opt-in.
 */

const QRCode = require('qrcode');

const config = require('../config');
const state = require('./state');

// The hosting plan counts every request. A 5 s push from the bot and from the
// supervisor used 34,000 requests a day and used up the whole allowance, which
// returns HTTP 429 and blinds the panel. The bot pushes every 15 s (5,760 a day),
// the supervisor every 30 s and the panel page every 30 s. Together that stays
// near 14,400 a day, well under the 20,000 limit.
const SYNC_MS = 15000;
const HEARTBEAT_MS = 60000;
const MAX_LOGS_PER_SYNC = 100;
// A request that never answers must not freeze the agent: without a timeout
// the busy flag stays set and the panel goes silent while the bot still runs.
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function panelUrl() {
  const raw = String(process.env.PANEL_URL || '').trim();
  if (!/^https?:\/\/\S+$/i.test(raw)) return null;
  return raw.replace(/\/+$/, '');
}

function start({ bot } = {}) {
  const url = panelUrl();
  if (!url) {
    state.log('PANEL_URL not set — permanent panel agent off', 'info');
    return null;
  }

  const key = String(process.env.PANEL_PASSWORD || '5090');
  let sentLogSeq = 0;
  let lastFingerprint = '';
  let lastPush = 0;
  let busy = false;
  let linkBroken = false;
  let qrCache = { qr: null, dataUrl: null };

  async function qrDataUrl() {
    if (!state.qr) return null;
    if (qrCache.qr === state.qr) return qrCache.dataUrl;
    try {
      const dataUrl = await QRCode.toDataURL(state.qr, { margin: 1, width: 320 });
      qrCache = { qr: state.qr, dataUrl };
      return dataUrl;
    } catch {
      return null;
    }
  }

  async function buildSnapshot() {
    return {
      ...state.snapshot(),
      qrDataUrl: await qrDataUrl(),
      ownerNumber: config.botOwner,
      botName: config.botName,
      host: config.hostName,
      prefix: config.prefix
    };
  }

  async function runCommand(command) {
    switch (command.type) {
      case 'pair': {
        const phone = String((command.payload && command.payload.phone) || '');
        await bot.pairWithNumber(phone);
        return;
      }
      case 'unlink': {
        await bot.logout();
        return;
      }
      case 'reconnect': {
        bot.cleanup();
        await sleep(300);
        await bot.connect();
        return;
      }
      case 'restart': {
        await bot.restart();
        return;
      }
      case 'test-send': {
        const sock = bot.getClient();
        if (!sock || !sock.user) throw new Error('not connected');
        const me = String(sock.user.id || '').split(':')[0].split('@')[0];
        const text = String((command.payload && command.payload.text) || `✅ ${config.botName}: send test OK`).slice(0, 500);
        await sock.sendMessage(`${me}@s.whatsapp.net`, { text });
        return;
      }
      default:
        throw new Error(`unknown command: ${command.type}`);
    }
  }

  async function sync() {
    if (busy) return;
    busy = true;
    try {
      const snapshot = await buildSnapshot();
      const fingerprint = JSON.stringify({ ...snapshot, uptime: 0, memoryMb: 0, logSeq: 0 });
      const pushState = fingerprint !== lastFingerprint || Date.now() - lastPush > HEARTBEAT_MS;
      const logs = state.logsSince(sentLogSeq).slice(-MAX_LOGS_PER_SYNC);

      // The worker only hands this agent the bot's own commands; start/stop
      // belong to the host supervisor (web/supervisor.js).
      const body = { role: 'bot' };
      if (pushState) body.snapshot = snapshot;
      if (logs.length) body.logs = logs;

      const response = await fetch(`${url}/api/agent/sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key}`
        },
        body: JSON.stringify(body),
        signal: timeoutSignal(SYNC_TIMEOUT_MS)
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const result = await response.json();

      if (linkBroken) {
        linkBroken = false;
        state.log('Permanent panel reconnected', 'success');
      }
      if (pushState) {
        lastFingerprint = fingerprint;
        lastPush = Date.now();
      }
      if (logs.length) sentLogSeq = logs[logs.length - 1].seq;

      for (const command of result.commands || []) {
        try {
          await runCommand(command);
          state.log(`Panel command: ${command.type} ok`, 'success');
        } catch (error) {
          state.log(`Panel command ${command.type} failed: ${error.message}`, 'error');
        }
      }
    } catch (error) {
      if (!linkBroken) {
        linkBroken = true;
        state.log(`Permanent panel unreachable: ${error.message}`, 'warning');
      }
    } finally {
      busy = false;
    }
  }

  state.log(`Permanent panel agent on: ${url}`, 'info');
  setTimeout(sync, 2000);
  setInterval(sync, SYNC_MS);
  return { sync };
}

module.exports = { start };
