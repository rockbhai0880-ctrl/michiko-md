'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const DATA_DIR = path.join(__dirname, '..', 'database');
const META_FILE = path.join(DATA_DIR, '.panel-meta.json');

/**
 * Shared state between the bot (index.js) and the web panel (web/panel.js).
 * Nothing secret is stored here — only what the dashboard renders.
 *
 * Connection timestamps are also written to database/.panel-meta.json so the
 * panel can still say "last connected 2h ago" after the bot restarts.
 */
class BotState extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(0);
    this.status = 'starting'; // starting | waiting | pairing | connecting | open | closed
    this.qr = null;
    this.pairCode = null;
    this.pairPhone = null;
    this.me = null;
    this.lastError = null;
    this.startedAt = Date.now();
    this.logs = [];
    this.logSeq = 0;
    this.connectedAt = null; // when the current session came online
    this.lastConnectedAt = null; // last successful link (survives restarts)
    this.disconnectedAt = null; // when the last session dropped
    this.loadMeta();
  }

  loadMeta() {
    try {
      const meta = JSON.parse(fs.readFileSync(META_FILE, 'utf-8'));
      if (!meta || typeof meta !== 'object') return;
      if (meta.lastConnectedAt) this.lastConnectedAt = meta.lastConnectedAt;
      if (meta.disconnectedAt) this.disconnectedAt = meta.disconnectedAt;
      if (meta.me) this.me = meta.me;
    } catch {
      /* first run — no metadata yet */
    }
  }

  saveMeta() {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(
        META_FILE,
        JSON.stringify(
          {
            me: this.me || null,
            lastConnectedAt: this.lastConnectedAt || null,
            disconnectedAt: this.disconnectedAt || null
          },
          null,
          2
        ),
        'utf-8'
      );
    } catch {
      /* panel metadata is best-effort only */
    }
  }

  /** Called by index.js when the WhatsApp socket comes online. */
  markConnected(me) {
    const now = Date.now();
    this.connectedAt = now;
    this.lastConnectedAt = now;
    this.disconnectedAt = null;
    if (me) this.me = me;
    this.saveMeta();
  }

  /** Called by index.js when the WhatsApp socket closes. */
  markDisconnected() {
    if (this.connectedAt) this.disconnectedAt = Date.now();
    this.connectedAt = null;
    this.saveMeta();
  }

  log(message, level = 'info') {
    const entry = { seq: ++this.logSeq, t: Date.now(), level, message: String(message) };
    this.logs.push(entry);
    if (this.logs.length > 300) this.logs.shift();
    this.emit('log', entry);
  }

  set(patch) {
    Object.assign(this, patch);
    this.emit('status', this.snapshot());
  }

  /** Public view: never includes the raw QR payload. */
  snapshot() {
    return {
      status: this.status,
      hasQr: !!this.qr,
      pairCode: this.pairCode,
      pairPhone: this.pairPhone,
      me: this.me,
      lastError: this.lastError,
      startedAt: this.startedAt,
      uptime: Math.floor((Date.now() - this.startedAt) / 1000),
      connectedAt: this.connectedAt,
      lastConnectedAt: this.lastConnectedAt,
      disconnectedAt: this.disconnectedAt,
      logSeq: this.logSeq,
      sessions: this.me ? 1 : 0,
      memoryMb: Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10
    };
  }

  logsSince(seq) {
    return this.logs.filter((entry) => entry.seq > seq);
  }
}

module.exports = new BotState();
